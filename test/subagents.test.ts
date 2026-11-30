// agy calls the pi-web subagent bridge through the real MCP relay.
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import { SubagentHost } from "../src/subagents.ts";
import { createSession, lastText, runtime, setupEnv } from "./helpers.ts";

const env = setupEnv("subagents");
after(async () => { await runtime()?.shutdown(); });

const globals = globalThis as any;
const bridgeKey = Symbol.for("pi-web.subagent-bridge.v2");
const allowed = new Set<string>();
const calls: { method: string; request: any }[] = [];
const details = { kind: "pi-web-subagent", sessionId: "child-1", status: "queued" };
const started = (description: string, text: string) => ({
  run: { sessionId: "child-1", profile: "explore", description, status: "queued" }, details, text,
});
const startText = "Subagent started in background. Session ID: child-1. Its unread result will be delivered automatically.";
const resumeText = "Subagent resumed in background. Session ID: child-1. Its unread result will be delivered automatically.";
let failStart = false;
const bridge = globals[bridgeKey] = {
  version: 2,
  available: (id: string) => (allowed.has(id) ? { profiles: [{ name: "explore", description: "Read code", inheritContext: false }], models: ["claude/opus"] } : null),
  start: async (request: any) => {
    calls.push({ method: "start", request });
    if (failStart) return { ...started(request.description, "Subagent child-1 failed: queue is full"), run: { sessionId: "child-1", profile: "explore", description: request.description, status: "failed" } };
    return started(request.description, startText);
  },
  resume: async (request: any) => {
    calls.push({ method: "resume", request });
    return started("review a.ts", resumeText);
  },
  result: async (request: any) => {
    calls.push({ method: "result", request });
    return { text: request.waitMs ? "report of child-1: looks fine" : "Subagent child-1 is still running", details };
  },
  abort: async (request: any) => {
    calls.push({ method: "abort", request });
    if (request.sessionId === "foreign") throw new Error("Subagent does not belong to this session");
    return { text: "Subagent child-1 is already completed", details };
  },
};

/** session/new requests from `from` on (the catalog probe opens throwaway ones too). */
const news = (from: number) => env.frames().slice(from).filter((f) => f.method === "session/new");
const card = (session: any, id: string) => session.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === id);

function assertStarted(session: any, text: string) {
  const result = card(session, "call_sub");
  assert.equal(result.details.kind, "pi-web-subagent", "pi-web links the card to the child session");
  assert.equal(result.details.sessionId, "child-1");
  const out = result.content[0].text;
  assert.ok(out.startsWith(text), "relay preserves the host's start/resume text");
  assert.match(out, /Agent ID: child-1/);
  assert.match(out, /do not wait, poll, or run commands/i);
  assert.match(out, /abort_subagent.*confirm the agent has stopped/i);
  assert.match(out, /resume: "child-1"/);
  assert.doesNotMatch(out, /pi-agent|--socket/);
  assert.ok(!session.messages.some((m: any) => m.role === "toolResult" && m.toolName === "agy_bash"));
}

test("agy starts a pi-web subagent through its MCP tool", async () => {
  const { session } = await createSession(env);
  const sid = session.sessionManager.getSessionId();
  allowed.add(sid);
  const from = env.frames().length;
  await session.prompt("SCRIPT:subagent");

  assert.deepEqual(news(from).map((f) => f.params.mcpServers[0]?.name).filter(Boolean), ["pi"], "only the chat's session gets it, not the catalog probe");
  const tools = env.frames().findLast((f) => f.mcpTools).mcpTools;
  assert.deepEqual(tools.map((t: any) => t.name), ["subagent", "get_subagent_result", "abort_subagent"]);
  assert.match(tools[0].description, /Only call this when the user explicitly asks/);
  assert.match(tools[0].description, /Agent resume/);
  assert.deepEqual(tools[0].inputSchema.properties.subagent_type.enum, ["explore"]);
  assert.deepEqual(tools[0].inputSchema.properties.model.enum, ["claude/opus"]);
  assert.deepEqual(Object.keys(tools[1].inputSchema.properties), ["agent_id", "wait"]);
  assert.match(tools[1].description, /do not poll/i);
  assert.deepEqual(Object.keys(tools[2].inputSchema.properties), ["agent_id"]);

  assert.deepEqual(calls.findLast((c) => c.method === "start")!.request, {
    parentSessionId: sid, parentToolCallId: "call_sub", profile: "explore", task: "review a.ts", description: "review a.ts", model: "claude/opus",
  });
  const call = session.messages.flatMap((m: any) => (m.role === "assistant" ? m.content : [])).find((c: any) => c.id === "call_sub");
  assert.equal(call.arguments.title, "pi agent: review a.ts");
  assertStarted(session, startText);
});

test("a start that already failed returns only the failure, without delivery guidance", async () => {
  const { session } = await createSession(env);
  allowed.add(session.sessionManager.getSessionId());
  failStart = true;
  try { await session.prompt("SCRIPT:subagent"); } finally { failStart = false; }
  assert.equal(card(session, "call_sub").content[0].text, "Subagent child-1 failed: queue is full");
});

test("a follow-up resumes the finished agent and links its own card", async () => {
  const { session } = await createSession(env);
  const sid = session.sessionManager.getSessionId();
  allowed.add(sid);
  await session.prompt("SCRIPT:subagent resume");
  assert.deepEqual(calls.findLast((c) => c.method === "resume")!.request, {
    parentSessionId: sid, parentToolCallId: "call_sub", sessionId: "child-1", task: "and now the tests",
  });
  assertStarted(session, resumeText);
});

test("result and abort use the token's parent session and do not link their cards", async () => {
  const { session } = await createSession(env);
  const parentSessionId = session.sessionManager.getSessionId();
  allowed.add(parentSessionId);
  const from = calls.length;
  await session.prompt("SCRIPT:subagent tools");
  assert.deepEqual(calls.slice(from), [
    { method: "result", request: { parentSessionId, sessionId: "child-1" } },
    { method: "result", request: { parentSessionId, sessionId: "child-1", waitMs: 120_000 } },
    { method: "abort", request: { parentSessionId, sessionId: "child-1" } },
    { method: "abort", request: { parentSessionId, sessionId: "foreign" } },
  ]);
  for (const [id, text] of [
    ["call_result", "Subagent child-1 is still running"],
    ["call_wait_result", "report of child-1: looks fine"],
    ["call_abort", "Subagent child-1 is already completed"],
    ["call_foreign", "Subagent does not belong to this session"],
  ]) {
    const result = card(session, id);
    assert.equal(result.details.kind, undefined, `${id} is not a subagent parent card`);
    assert.equal(result.details.sessionId, undefined);
    assert.equal(result.content[0].text, text);
    assert.equal(result.isError, id === "call_foreign");
  }
});

test("a session pi-web does not let delegate gets no MCP server", async () => {
  const { session } = await createSession(env);
  const from = env.frames().length;
  await session.prompt("SCRIPT:subagent");
  assert.deepEqual(news(from).map((f) => f.params.mcpServers), [[]]);
  assert.equal(lastText(session), "no pi tool");
});

test("a pi-web host with only the v1 bridge gets no MCP server", async () => {
  const v1 = Symbol.for("pi-web.subagent-bridge.v1");
  globals[v1] = { version: 1, available: bridge.available };
  delete globals[bridgeKey];
  try {
    const { session } = await createSession(env);
    allowed.add(session.sessionManager.getSessionId());
    const from = env.frames().length;
    await session.prompt("SCRIPT:subagent");
    assert.deepEqual(news(from).map((f) => f.params.mcpServers), [[]]);
    assert.equal(lastText(session), "no pi tool");
  } finally {
    delete globals[v1];
    globals[bridgeKey] = bridge;
  }
});

test("on a fresh install the socket's directory is created", () => {
  const home = `${env.root}/fresh/home`;
  allowed.add("fresh");
  const host = new SubagentHost(home, new Map(), () => {});
  assert.equal(host.mcpServers("fresh")[0].name, "pi");
  assert.ok(fs.existsSync(home));
});
