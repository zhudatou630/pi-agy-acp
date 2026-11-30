// MCP relay for pi-web subagents; pi-web owns execution and pushes completion reports.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isSubagentTool, isTerminal } from "./mirror.ts";
import type { AcpSession } from "./runtime.ts";

/** pi-web's host bridge (lib/subagent-bridge.ts there). Absent in the pi TUI. */
const BRIDGE_KEY = Symbol.for("pi-web.subagent-bridge.v2");
const TOOL = "subagent";
const RESULT = "get_subagent_result";
const ABORT = "abort_subagent";
const CLI = fileURLToPath(new URL("./pi-agent.mjs", import.meta.url));
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

interface BridgeRun { run: { sessionId: string; profile: string; description: string; status: string }; details: Record<string, any>; text: string }
interface Available { profiles: { name: string; description: string; model?: string; thinking?: string; inheritContext: boolean }[]; models: string[] }
interface Bridge {
  version: 2;
  available(parentSessionId: string): Available | null;
  start(r: { parentSessionId: string; parentToolCallId: string; profile: string; task: string; description: string; model?: string; thinking?: string }): Promise<BridgeRun>;
  resume(r: { parentSessionId: string; parentToolCallId: string; sessionId: string; task: string }): Promise<BridgeRun>;
  result(r: { parentSessionId: string; sessionId: string; waitMs?: number }): Promise<{ text: string; details?: Record<string, any> }>;
  abort(r: { parentSessionId: string; sessionId: string }): Promise<{ text: string; details: Record<string, any> }>;
}

function bridge(): Bridge | undefined {
  const b = (globalThis as any)[BRIDGE_KEY];
  return b?.version === 2 ? b : undefined;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** One per pi process (lives on the runtime): the socket agy's helper processes connect to. */
export class SubagentHost {
  readonly socket: string;
  private server: net.Server | undefined;
  /** MCP server token → the pi session it was started for. */
  private readonly tokens = new Map<string, string>();
  private readonly sessions: Map<string, AcpSession>;
  private readonly log: (kind: string, data: unknown) => void;

  constructor(home: string, sessions: Map<string, AcpSession>, log: (kind: string, data: unknown) => void) {
    this.socket = path.join(home, `agents-${process.pid}.sock`);
    this.sessions = sessions;
    this.log = log;
  }

  /** `mcpServers` for session/new or session/resume: ours where pi-web lets this pi session delegate. */
  mcpServers(piSessionId: string | undefined): any[] {
    const b = bridge();
    if (!b || !piSessionId || !b.available(piSessionId)) return [];
    this.listen();
    const token = crypto.randomUUID();
    this.tokens.set(token, piSessionId);
    return [{ name: "pi", command: process.execPath, args: [CLI, "mcp", this.socket], env: [{ name: "PI_AGY_MCP_TOKEN", value: token }] }];
  }

  private listen(): void {
    if (this.server) return;
    fs.mkdirSync(path.dirname(this.socket), { recursive: true }); // a fresh install has no home yet
    fs.rmSync(this.socket, { force: true }); // left by a crashed process with our pid
    const server = net.createServer((c) => this.connection(c));
    server.on("error", (err) => {
      this.log("agents-socket", String(err));
      if (this.server === server) this.server = undefined; // the next session tries again
    });
    server.listen(this.socket);
    server.unref();
    process.once("exit", () => fs.rmSync(this.socket, { force: true }));
    this.server = server;
  }

  private connection(c: net.Socket): void {
    c.on("error", () => {});
    let piSessionId: string | undefined;
    readline.createInterface({ input: c }).on("line", (line) => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return c.destroy(); }
      if (piSessionId) return void this.mcp(c, piSessionId, msg);
      // the first line says who is calling
      if (typeof msg?.mcp === "string" && this.tokens.has(msg.mcp)) {
        piSessionId = this.tokens.get(msg.mcp);
        this.tokens.delete(msg.mcp); // one relay per token: a captured one is useless afterwards
      } else c.destroy();
    });
  }

  private async mcp(c: net.Socket, piSessionId: string, msg: any): Promise<void> {
    if (msg?.id === undefined || typeof msg.method !== "string") return; // notifications
    const send = (body: object) => { if (!c.destroyed) c.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body }) + "\n"); };
    switch (msg.method) {
      case "initialize":
        return send({ result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pi", version: "1" } } });
      case "ping":
        return send({ result: {} });
      case "tools/list": {
        // shortcut: read when agy starts the server; profile or model changes apply from the next session/resume
        const available = bridge()?.available(piSessionId);
        return send({ result: { tools: available ? [toolSpec(available), resultSpec, abortSpec] : [] } });
      }
      case "tools/call":
        return send({ result: await this.call(piSessionId, msg.params ?? {}) });
      default:
        return send({ error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }

  private async call(parentSessionId: string, params: any): Promise<object> {
    const reply = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
    const b = bridge();
    const { name } = params;
    if (name !== TOOL && name !== RESULT && name !== ABORT) return reply(`Unknown tool: ${name}`, true);
    if (!b) return reply("Pi Web sub-agents are not available here.", true);
    const args = params.arguments ?? {};
    try {
      if (name === RESULT || name === ABORT) {
        const sessionId = str(args.agent_id);
        if (!sessionId) return reply("agent_id is required.", true);
        const request = { parentSessionId, sessionId };
        const result = name === ABORT ? await b.abort(request)
          : await b.result(args.wait === true ? { ...request, waitMs: 120_000 } : request);
        return reply(result.text);
      }

      const prompt = str(args.prompt);
      const resume = str(args.resume);
      if (!prompt) return reply("prompt is required.", true);
      if (resume && (args.model || args.thinking)) return reply("resume keeps the agent's model and thinking; omit model and thinking, or start a new agent.", true);
      const meta = params._meta ?? {};
      const acp = this.sessions.get(meta["antigravity.google/root_conversation_id"] ?? meta["antigravity.google/conversation_id"]);
      // agy announces the card before it calls MCP, one call at a time.
      const card = acp && [...acp.tools.values()].reverse().find((t) => isSubagentTool(t.name) && !t.subagent && !isTerminal(t));
      const parentToolCallId = card?.id ?? `agy-${crypto.randomUUID()}`;
      const started = resume
        ? await b.resume({ parentSessionId, parentToolCallId, sessionId: resume, task: prompt })
        : await b.start({
          parentSessionId,
          parentToolCallId,
          profile: str(args.subagent_type) ?? "general-purpose",
          task: prompt,
          description: str(args.description) ?? "",
          ...(str(args.model) ? { model: str(args.model) } : {}),
          ...(str(args.thinking) ? { thinking: str(args.thinking) } : {}),
        });
      if (card) card.subagent = started.details;
      const id = started.run.sessionId;
      if (started.run.status === "failed") return reply(started.text, true); // nothing will be delivered
      return reply([
        started.text,
        `Agent ID: ${id}`,
        "Pi Web automatically delivers background completion reports as messages, even across turns. Do not wait, poll, or run commands for the agent. Continue other work or end this turn.",
        "Never redo delegated work yourself. If you need to take over, call abort_subagent and confirm the agent has stopped before doing the work.",
        `To continue the agent later, call ${TOOL} with resume: "${id}".`,
      ].join("\n"));
    } catch (err) {
      return reply(err instanceof Error ? err.message : String(err), true);
    }
  }
}

const agentId = { type: "string", description: "ID of the pi subagent." };
const resultSpec = {
  name: RESULT,
  description: "Pi Web delivers reports automatically. Use this only to read the full text of a truncated report or check status; do not poll.",
  inputSchema: {
    type: "object",
    properties: { agent_id: agentId, wait: { type: "boolean", description: "If true, wait up to 120 seconds for a result; otherwise return immediately." } },
    required: ["agent_id"],
  },
};
const abortSpec = {
  name: ABORT,
  description: "Request that a pi subagent stop. Confirm it has stopped before taking over its work.",
  inputSchema: { type: "object", properties: { agent_id: agentId }, required: ["agent_id"] },
};

function toolSpec(a: Available): object {
  const types = a.profiles.map((p) => {
    const extra = [p.model && `default model ${p.model}`, p.thinking && `default thinking ${p.thinking}`, p.inheritContext ? "sees this conversation's text" : "sees only your prompt"].filter(Boolean);
    return `- ${p.name}: ${p.description} (${extra.join("; ")})`;
  });
  const names = a.profiles.map((p) => p.name);
  return {
    name: TOOL,
    description: [
      "Delegate a task to a pi agent: a separate pi session, inspectable by the user, that can use another model (Claude, GPT, ...).",
      "Only call this when the user explicitly asks for a pi agent or a model from pi. Never delegate on your own; a request for a subagent that does not mention pi is not for this tool.",
      "It returns the agent ID; Pi Web delivers the report automatically when the agent finishes.",
      "Pi Web's \"Agent resume\" means calling this tool with resume set to the agent ID.",
      "",
      "Agent types:",
      ...types,
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The complete task. Unless the type sees this conversation, include the goal, file paths and what to focus on." },
        description: { type: "string", description: "Short label shown to the user." },
        subagent_type: { type: "string", enum: names, description: `Agent type. ${names.includes("general-purpose") ? "Default: general-purpose." : "Required."}` },
        model: { type: "string", ...(a.models.length ? { enum: a.models } : {}), description: "Pass only when the user names a model; otherwise the type's default is used. New agents only." },
        thinking: { type: "string", enum: THINKING, description: "Pass only when the user names a thinking level. New agents only." },
        resume: { type: "string", description: "Id of a finished agent to continue with a new prompt. It keeps its model and settings." },
      },
      required: ["prompt"],
    },
  };
}
