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
    return started(request.description ?? "review a.ts", resumeText);
  },
  result: async (request: any) => {
    calls.push({ method: "result", request });
    if (request.sessionId === "failed") return { text: "Subagent failed", details: { ...details, status: "failed" } };
    return { text: request.waitMs ? "report of child-1: looks fine" : "Subagent child-1 is still running", details };
  },
  steer: async (request: any) => {
    calls.push({ method: "steer", request });
    if (request.sessionId === "finished") throw new Error("Subagent already finished");
    return { text: `Steering message sent to ${request.sessionId}.` };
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

  assert.deepEqual(news(from).map((f) => f.params.mcpServers[0]?.name).filter(Boolean).map((n) => /^pi_[0-9a-f]{16}$/.test(n)), [true], "only the chat's session gets it, not the catalog probe");
  const tools = env.frames().findLast((f) => f.mcpTools).mcpTools;
  assert.deepEqual(tools.map((t: any) => t.name), ["Agent", "get_subagent_result", "steer_subagent", "abort_subagent"]);
  assert.match(tools[0].description, /Only call this when the user explicitly asks/);
  assert.match(tools[0].description, /180 seconds/);
  assert.deepEqual(tools[0].inputSchema.required, ["prompt", "description"]);
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties).sort(), ["description", "input_files", "isolation", "model", "prompt", "resume", "subagent_type", "thinking"]);
  assert.match(tools[0].inputSchema.properties.subagent_type.description, /explore/);
  assert.match(tools[0].inputSchema.properties.model.description, /claude\/opus/);
  assert.deepEqual(Object.keys(tools[1].inputSchema.properties), ["agent_id", "wait", "timeout_ms"]);
  assert.match(tools[1].description, /do not poll/i);
  assert.deepEqual(Object.keys(tools[2].inputSchema.properties), ["agent_id", "message"]);
  assert.deepEqual(tools[2].inputSchema.required, ["agent_id", "message"]);
  assert.deepEqual(Object.keys(tools[3].inputSchema.properties), ["agent_id"]);

  assert.deepEqual(calls.findLast((c) => c.method === "start")!.request, {
    parentSessionId: sid, parentToolCallId: "call_sub", profile: "explore", task: "review a.ts", description: "review a.ts", model: "claude/opus",
    inputFiles: ["a.ts", "notes.txt"], isolation: "worktree",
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
    parentSessionId: sid, parentToolCallId: "call_sub", sessionId: "child-1", task: "and now the tests", description: "review tests", inputFiles: [],
  });
  assertStarted(session, resumeText);
});

test("Agent relays its options and lets pi-web apply Agent's own rules; only malformed input_files stop here", async () => {
  const { session } = await createSession(env);
  const parentSessionId = session.sessionManager.getSessionId();
  allowed.add(parentSessionId);
  const from = calls.length;
  await session.prompt("SCRIPT:subagent invalid");
  const sent = calls.slice(from).map((c) => [c.method, c.request]);
  const resumed = (id: string, extra: object) => ["resume", { parentSessionId, parentToolCallId: id, task: "and now the tests", sessionId: "child-1", ...extra }];
  assert.deepEqual(sent, [
    resumed("call_resume_model", { model: "claude/opus" }),
    resumed("call_resume_thinking", { thinking: "high" }),
    resumed("call_resume_files", { inputFiles: ["a.ts"] }),
    resumed("call_resume_isolation", { isolation: "worktree" }),
    resumed("call_resume_both", { inputFiles: ["a.ts"], isolation: "worktree" }),
    ["start", { parentSessionId, parentToolCallId: "call_no_profile", task: "review a.ts", profile: undefined, description: "" }],
  ]);
  assert.equal(card(session, "call_invalid_files").isError, true);
  assert.equal(card(session, "call_invalid_files").content[0].text, "input_files must be an array of strings.");
});

test("result, steer and abort use the token's parent session and do not link their cards", async () => {
  const { session } = await createSession(env);
  const parentSessionId = session.sessionManager.getSessionId();
  allowed.add(parentSessionId);
  const from = calls.length;
  await session.prompt("SCRIPT:subagent tools");
  const made = calls.slice(from);
  // a wait carries the ACP turn's signal, which Stop aborts (runtime.cancel)
  for (const c of made) {
    if (c.request.waitMs) assert.ok(c.request.signal instanceof AbortSignal, "wait gets the turn's signal");
    delete c.request.signal;
  }
  assert.deepEqual(made, [
    { method: "result", request: { parentSessionId, sessionId: "child-1" } },
    { method: "result", request: { parentSessionId, sessionId: "child-1", waitMs: 120_000 } },
    { method: "result", request: { parentSessionId, sessionId: "child-1", waitMs: 500 } },
    { method: "result", request: { parentSessionId, sessionId: "child-1", waitMs: 170_000 } },
    { method: "result", request: { parentSessionId, sessionId: "failed" } },
    { method: "steer", request: { parentSessionId, sessionId: "child-1", message: "Check the tests too" } },
    { method: "steer", request: { parentSessionId, sessionId: "finished", message: "Check the tests too" } },
    { method: "abort", request: { parentSessionId, sessionId: "child-1" } },
    { method: "abort", request: { parentSessionId, sessionId: "foreign" } },
  ]);
  for (const [id, text, isError = false] of [
    ["call_result", "Subagent child-1 is still running"],
    ["call_wait_result", "report of child-1: looks fine"],
    ["call_short_result", "report of child-1: looks fine"],
    ["call_capped_result", "report of child-1: looks fine"],
    ["call_invalid_timeout", "timeout_ms must be a number of at least 1.", true],
    ["call_failed_result", "Subagent failed", true],
    ["call_steer", "Steering message sent to child-1."],
    ["call_steer_finished", "Subagent already finished", true],
    ["call_empty_steer", "Steering message is required", true],
    ["call_abort", "Subagent child-1 is already completed"],
    ["call_foreign", "Subagent does not belong to this session", true],
  ] as const) {
    const result = card(session, id);
    assert.equal(result.details.kind, "pi-web-subagent-followup", `${id} is not a subagent parent card`);
    assert.equal(result.details.sessionId, undefined);
    assert.equal(result.content[0].text, text);
    assert.equal(result.isError, isError);
  }
  const title = (id: string) => session.messages.flatMap((m: any) => (m.role === "assistant" ? m.content : [])).find((c: any) => c.id === id).arguments.title;
  assert.deepEqual(["call_result", "call_steer", "call_abort"].map(title), ["pi agent: get result", "pi agent: steer", "pi agent: stop"]);
});

test("a call from another session, or from one we cannot place, is refused", async () => {
  const { session: owner } = await createSession(env);
  allowed.add(owner.sessionManager.getSessionId());
  await owner.prompt("SCRIPT:text"); // its ACP session holds a server whose relay has not connected yet
  const { session } = await createSession(env);
  allowed.add(session.sessionManager.getSessionId());
  for (const script of ["SCRIPT:subagent foreign", "SCRIPT:subagent stranger", "SCRIPT:subagent foreignroot", "SCRIPT:subagent agychild"]) {
    const from = calls.length;
    const seen = session.messages.length;
    await session.prompt(script);
    const result = session.messages.slice(seen).find((m: any) => m.role === "toolResult" && m.toolCallId === "call_sub");
    if (script.endsWith("agychild")) { // agy's own subagent, rooted in this session: served
      assert.deepEqual(calls.slice(from).map((c) => [c.method, c.request.parentSessionId]), [["start", session.sessionManager.getSessionId()]]);
      assert.equal(result.isError, false);
      continue;
    }
    assert.deepEqual(calls.slice(from), [], `${script}: nothing reaches pi-web`);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /belongs to another session/);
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

test("each pi session mounts one fixed config; a fresh install gets the socket's directory", () => {
  const home = `${env.root}/fresh/home`;
  // UUIDv7 ids created within a minute share their first 8 hex digits
  const [a, b] = ["00000000-0000-7000-8000-000000000001", "00000000-0000-7000-8000-000000000002"];
  allowed.add(a).add(b);
  const host = new SubagentHost(home, new Map(), () => {});
  assert.equal(host.mcpServers(a)[0].name, "pi_22f89e6d27b4acfe", "changing this breaks tool names in existing histories");
  assert.ok(fs.existsSync(home));
  assert.notEqual(host.mcpServers(b)[0].name, host.mcpServers(a)[0].name);
  // agy suffixes a server whose config changed, even only its token
  assert.deepEqual(host.mcpServers(a), host.mcpServers(a));
});
