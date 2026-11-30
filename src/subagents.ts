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
const TOOL = "Agent";
const RESULT = "get_subagent_result";
const STEER = "steer_subagent";
const ABORT = "abort_subagent";
const CLI = fileURLToPath(new URL("./pi-agent.mjs", import.meta.url));
const DEFAULT_WAIT_MS = 120_000;
const MAX_WAIT_MS = 170_000; // agy's MCP deadline is 180 seconds

interface BridgeRun { run: { sessionId: string; profile: string; description: string; status: string }; details: Record<string, any>; text: string }
interface Available { profiles: { name: string; description: string; model?: string; thinking?: string; inheritContext: boolean }[]; models: string[] }
interface Bridge {
  version: 2;
  available(parentSessionId: string): Available | null;
  start(r: { parentSessionId: string; parentToolCallId: string; profile?: string; task: string; description: string; model?: string; thinking?: string; inputFiles?: string[]; isolation?: string }): Promise<BridgeRun>;
  resume(r: { parentSessionId: string; parentToolCallId: string; sessionId: string; task: string; description?: string; model?: string; thinking?: string; inputFiles?: string[]; isolation?: string }): Promise<BridgeRun>;
  result(r: { parentSessionId: string; sessionId: string; waitMs?: number; signal?: AbortSignal }): Promise<{ text: string; details?: Record<string, any> }>;
  steer(r: { parentSessionId: string; sessionId: string; message: string }): Promise<{ text: string }>;
  abort(r: { parentSessionId: string; sessionId: string }): Promise<{ text: string; details: Record<string, any> }>;
}

function bridge(): Bridge | undefined {
  const b = (globalThis as any)[BRIDGE_KEY];
  return b?.version === 2 ? b : undefined;
}

/** A name per pi session: agy suffixes a name it already knows with a fresh hash, so a shared "pi" made tool names change across agy restarts. */
export const serverName = (piSessionId: string) => `pi_${crypto.createHash("sha256").update(piSessionId).digest("hex").slice(0, 16)}`;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** One per pi process (lives on the runtime): the socket agy's helper processes connect to. */
export class SubagentHost {
  readonly socket: string;
  private server: net.Server | undefined;
  /** MCP server token → the pi session it was started for, and back. */
  private readonly tokens = new Map<string, string>();
  private readonly tokenOf = new Map<string, string>();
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
    // one token per pi session: agy suffixes the tool names of a server whose config changed
    let token = this.tokenOf.get(piSessionId);
    if (!token) {
      token = crypto.randomUUID();
      this.tokenOf.set(piSessionId, token);
      this.tokens.set(token, piSessionId);
    }
    return [{ name: serverName(piSessionId), command: process.execPath, args: [CLI, "mcp", this.socket], env: [{ name: "PI_AGY_MCP_TOKEN", value: token }] }];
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
      if (typeof msg?.mcp === "string" && this.tokens.has(msg.mcp)) piSessionId = this.tokens.get(msg.mcp);
      else c.destroy();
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
        return send({ result: { tools: available ? [toolSpec(available), resultSpec, steerSpec, abortSpec] : [] } });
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
    if (name !== TOOL && name !== RESULT && name !== STEER && name !== ABORT) return reply(`Unknown tool: ${name}`, true);
    if (!b) return reply("Pi Web sub-agents are not available here.", true);
    const args = params.arguments ?? {};
    const meta = params._meta ?? {};
    // agy's own subagents call with their leaf conversation id; their root is our session
    const found = [meta["antigravity.google/conversation_id"], meta["antigravity.google/root_conversation_id"]].map((id) => this.sessions.get(id)).filter((s) => !!s);
    const acp = found[0];
    try {
      // agy routes tool names process-wide, so a session can reach another session's server: only serve a proven owner
      if (!acp || found.some((s) => s.owner?.sessionId() !== parentSessionId)) return reply("This pi tool belongs to another session; use the one listed in your own tools.", true);
      if (name !== TOOL) {
        const sessionId = str(args.agent_id);
        if (!sessionId) return reply("agent_id is required.", true);
        const request = { parentSessionId, sessionId };
        if (name === ABORT) return reply((await b.abort(request)).text);
        if (name === STEER) {
          const { message } = args;
          if (typeof message !== "string" || !message.trim()) return reply("Steering message is required", true);
          return reply((await b.steer({ ...request, message })).text);
        }
        const timeoutMs = args.timeout_ms === undefined ? DEFAULT_WAIT_MS : args.timeout_ms;
        if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return reply("timeout_ms must be a number of at least 1.", true);
        // Stop cancels the turn: end the wait unconsumed so the report is still delivered later
        const wait = { waitMs: Math.min(timeoutMs, MAX_WAIT_MS), signal: acp?.activeTurn?.abort.signal };
        const { text, details } = await b.result(args.wait === true ? { ...request, ...wait } : request);
        return reply(text, details?.status === "failed");
      }

      const prompt = str(args.prompt);
      const resume = str(args.resume);
      const description = str(args.description);
      const inputFiles = args.input_files;
      if (!prompt) return reply("prompt is required.", true);
      if (inputFiles !== undefined && (!Array.isArray(inputFiles) || inputFiles.some((file: unknown) => typeof file !== "string"))) {
        return reply("input_files must be an array of strings.", true);
      }
      // pi-web applies Agent's own rules (default profile, what resume may not change)
      const options = {
        ...(inputFiles ? { inputFiles } : {}),
        ...(str(args.isolation) ? { isolation: str(args.isolation) } : {}),
        ...(str(args.model) ? { model: str(args.model) } : {}),
        ...(str(args.thinking) ? { thinking: str(args.thinking) } : {}),
      };
      // agy announces the card before it calls MCP, one call at a time.
      const card = acp && [...acp.tools.values()].reverse().find((t) => isSubagentTool(t.name) && !t.subagent && !isTerminal(t));
      const parentToolCallId = card?.id ?? `agy-${crypto.randomUUID()}`;
      const request = { parentSessionId, parentToolCallId, task: prompt };
      const started = resume
        ? await b.resume({ ...request, ...options, sessionId: resume, ...(description ? { description } : {}) })
        : await b.start({ ...request, ...options, profile: str(args.subagent_type), description: description ?? "" });
      if (card) card.subagent = started.details;
      const id = started.run.sessionId;
      if (started.run.status === "failed") return reply(started.text, true); // nothing will be delivered
      return reply([
        started.text,
        "Pi Web automatically delivers background completion reports as messages, even across turns. Do not wait, poll, or run commands for the agent. Continue other work or end this turn.",
        "Never redo delegated work yourself. If you need to take over, call abort_subagent and confirm the agent has stopped before doing the work.",
        `To continue the agent later, call ${TOOL} with resume: "${id}".`,
      ].join("\n"));
    } catch (err) {
      return reply(err instanceof Error ? err.message : String(err), true);
    }
  }
}

const agentId = { type: "string", description: "Subagent session ID." };
const resultSpec = {
  name: RESULT,
  description: "Retrieve a subagent's result, e.g. to re-read an earlier one. Unread background results are delivered automatically. wait=true joins within this run. timeout_ms bounds the entire lookup and wait; it does not stop the child. Do not poll.",
  inputSchema: {
    type: "object",
    properties: {
      agent_id: agentId,
      wait: { type: "boolean", description: "Wait until the subagent finishes." },
      // Accept larger values in the schema so the relay can cap them instead of rejecting them.
      timeout_ms: {
        type: "number",
        minimum: 1,
        description: `Maximum wait in milliseconds. Default: ${DEFAULT_WAIT_MS}; values above ${MAX_WAIT_MS} are capped. A timeout does not stop the subagent.`,
      },
    },
    required: ["agent_id"],
  },
};
const steerSpec = {
  name: STEER,
  description: "Send a steering message to a currently running subagent session.",
  inputSchema: {
    type: "object",
    properties: { agent_id: agentId, message: { type: "string", description: "Instruction to inject after the current tool execution." } },
    required: ["agent_id", "message"],
  },
};
const abortSpec = {
  name: ABORT,
  description: "Stop a queued or running subagent you delegated whose task became obsolete or is going wrong. Its transcript stays readable and resumable.",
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
      "Delegate a focused task to a configured subagent. Each subagent runs as a full, inspectable Pi session.",
      "The agy MCP call is limited to 180 seconds, so Agent only runs in the background: the call returns immediately, and unread results reach the parent automatically between turns or in an idle follow-up.",
      "Only call this when the user explicitly asks for a pi agent or a model from pi. Never delegate on your own; a request for a subagent that does not mention pi is not for this tool.",
      "",
      "Available agent types:",
      ...types,
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        subagent_type: { type: "string", description: `Configured agent profile. Available types: ${names.join(", ")}. ${names.some((name) => name.toLowerCase() === "general-purpose") ? "Default: general-purpose." : "Required: general-purpose is disabled."}` },
        prompt: { type: "string", description: "The complete task for the subagent." },
        resume: { type: "string", description: "Existing subagent session ID to continue. Keeps its model, thinking, tools, context, isolation and turn limit; omit create-only options." },
        input_files: { type: "array", items: { type: "string" }, maxItems: 8, description: "UTF-8 text files under the session cwd to include with a new task; their total size is limited to about a quarter of the subagent model's context window. With resume, omit or pass []." },
        description: { type: "string", description: "Short activity label shown in the UI." },
        model: { type: "string", description: `Exact provider/modelId${a.models.length ? ` from: ${a.models.join(", ")}` : ""}. Omit to use the profile's default model; pass only when the user asks for a model. New sessions only; omit with resume.` },
        thinking: { type: "string", description: "Thinking level: off, minimal, low, medium, high, xhigh, or max. Omit to use the profile's default thinking; pass only when the user asks for a level. New sessions only; omit with resume." },
        isolation: { type: "string", description: 'Run a new subagent in an isolated git worktree copy with "worktree". With resume, omit or pass an empty string to keep existing isolation.' },
      },
      required: ["prompt", "description"],
    },
  };
}
