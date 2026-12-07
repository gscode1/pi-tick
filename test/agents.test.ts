import { test } from "node:test";
import assert from "node:assert/strict";
import { agentAdapter } from "../extensions/tick/bin/agents/index.mjs";
import * as pi from "../extensions/tick/bin/agents/pi.mjs";
import { plan, createRpcLifecycle, NO_RESULT_ERROR } from "../extensions/tick/bin/agents/pi.mjs";
import { listBundleFiles } from "../extensions/tick/bundle.mjs";

test("agentAdapter: jobs without an agent use the pi adapter", () => {
  for (const id of [undefined, null, "pi"]) {
    const a = agentAdapter(id as any);
    assert.equal(a.id, "pi");
    assert.equal(a.plan, plan);
    assert.equal(a.lifecycle, createRpcLifecycle);
  }
});

test("agentAdapter: unknown agent throws", () => {
  assert.throws(() => agentAdapter("nope"), /unknown agent: nope/);
});

test("pi adapter: plan picks argv and the stdin mode from the job", () => {
  assert.deepEqual(plan({ prompt: "hello", model: "m" }, {}), {
    args: ["-p", "--mode", "json", "--model", "m", "--no-session"], stdin: "prompt", prompt: "hello", env: {}, effectiveModel: "m",
  });
  const rpc = plan({ prompt: "/compact" }, { defaultModel: "d" });
  assert.deepEqual({ ...rpc, prompt: JSON.parse(rpc.prompt) }, {
    args: ["--mode", "rpc", "--model", "d", "--no-session"], stdin: "rpc", env: {}, effectiveModel: "d",
    prompt: { type: "prompt", message: "/compact", streamingBehavior: "steer" },
  });
  assert.ok(rpc.prompt.endsWith("}\n"));
  // issue #41: the stdin prompt is protected too
  assert.equal(plan({ prompt: "--help" }, {}).prompt, " --help");
  assert.equal(plan({ prompt: "@file" }, {}).prompt, " @file");
});

test("pi adapter: plan substitutes {{when.stdout}} into the sent text but classifies from the original prompt", () => {
  const p = plan({ prompt: "x {{when.stdout}}" }, { whenStdout: "/tf:evil" });
  assert.equal(p.stdin, "prompt");
  assert.equal(p.prompt, "x /tf:evil");
  assert.equal(plan({ prompt: "{{when.stdout}}" }, { whenStdout: "/danger" }).prompt, " /danger");
  assert.equal(plan({ prompt: "{{when.stdout}}" }, { whenStdout: "  /danger" }).prompt, "   /danger");
  assert.equal(plan({ prompt: "a {{when.stdout}} b" }, {}).prompt, "a  b");
});

test("adapters: classify, onOversizedLine and renderTranscript hooks", () => {
  const piA = agentAdapter("pi");
  const cmd = agentAdapter("command");
  assert.deepEqual(piA.classify({ prompt: "/tf:daily x=1" }), { taskflow: true });
  assert.deepEqual(piA.classify({ prompt: "/compact" }), { taskflow: false });
  assert.deepEqual(cmd.classify({ prompt: "/tf:daily" }), { taskflow: false });
  assert.equal(cmd.lifecycle({}, {}).getUsage(), null);
  assert.equal(piA.onOversizedLine('{"type":"agent_end","messages":[' + "x".repeat(10)), '{"type":"agent_end"}');
  assert.equal(piA.onOversizedLine('{"type":"message_end"'), null);
  assert.equal(cmd.onOversizedLine('{"type":"agent_end"'), null);
  assert.equal(cmd.renderTranscript({ events: [], lines: ["a", "  ", "b"] }), "a\nb");
  assert.equal(pi.renderTranscript({ events: [] }), "");
});

test("adapters: static facts the commands rely on", () => {
  const piA = agentAdapter("pi");
  const cmd = agentAdapter("command");
  assert.deepEqual([piA.binaryName, piA.pinPath, piA.supportsModel], ["pi", true, true]);
  assert.deepEqual([cmd.binaryName, cmd.pinPath, cmd.supportsModel], [null, false, false]);
  const env = { A: "1" };
  assert.deepEqual(cmd.env(env), env);
  assert.notEqual(cmd.env(env), env, "env hook returns a copy");
  // The agents get the package's agentEnv(): nesting markers and inherited
  // git locations go, logins stay.
  for (const id of ["pi", "claude", "agy"]) {
    const out = agentAdapter(id).env({ A: "1", CLAUDECODE: "1", PI_SESSION_ID: "s", GIT_DIR: "/x", CLAUDE_CODE_OAUTH_TOKEN: "t" });
    assert.deepEqual(out, { A: "1", CLAUDE_CODE_OAUTH_TOKEN: "t", GIT_TERMINAL_PROMPT: "0" }, id);
  }
});

test("command adapter: plan keeps the prompt as shell text, stdin ignored, never retried once run", () => {
  const p = agentAdapter("command").plan({ prompt: "echo {{when.stdout}}" }, { whenStdout: "x" });
  assert.deepEqual(p, { args: ["-c", "echo {{when.stdout}}"], stdin: "ignore", prompt: "echo {{when.stdout}}", effectiveModel: null });
  assert.equal(agentAdapter("command").lifecycle(p, {}).getRetryFacts().retryAllowed, false);
});

test("bundle manifest ships the agents/ adapters to the stable CLI", () => {
  const files = listBundleFiles();
  assert.ok(files.includes("agents/index.mjs"));
  assert.ok(files.includes("agents/pi.mjs"));
});

// ─── pi lifecycle outcome rules ─────────────────────────────────────────
function lifecycle(isSlashCommand = true) {
  const stdin = { destroyed: false, ended: 0, write() {}, end() { this.ended++; } };
  const rpc = createRpcLifecycle({ stdin: isSlashCommand ? "rpc" : "prompt" }, { stdin });
  const send = (evt: object) => rpc.handleLine(JSON.stringify(evt));
  const assistant = (extra: object) => send({ type: "message_end", message: { role: "assistant", content: [], ...extra } });
  return { rpc, stdin, send, assistant };
}
const text = (t: string) => [{ type: "text", text: t }];

test("pi lifecycle: agent_end (even with willRetry) keeps RPC stdin open; agent_settled closes it", () => {
  const { stdin, send } = lifecycle();
  send({ type: "agent_start" });
  send({ type: "agent_end", willRetry: true });
  assert.equal(stdin.ended, 0);
  send({ type: "agent_start" });
  send({ type: "agent_end" });
  assert.equal(stdin.ended, 0, "agent_end alone does not close stdin synchronously");
  send({ type: "agent_settled" });
  assert.equal(stdin.ended, 1);
});

test("pi lifecycle: without agent_settled a final agent_end closes stdin after a grace; a new agent_start cancels it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = lifecycle();
  a.send({ type: "agent_start" });
  a.send({ type: "agent_end" });
  t.mock.timers.tick(500);
  assert.equal(a.stdin.ended, 0);
  a.send({ type: "agent_start" }); // queued follow-up
  t.mock.timers.tick(5000);
  assert.equal(a.stdin.ended, 0, "follow-up work cancelled the fallback close");
  a.send({ type: "agent_end" });
  t.mock.timers.tick(1000);
  assert.equal(a.stdin.ended, 1);
  const b = lifecycle();
  b.send({ type: "agent_end", willRetry: true });
  t.mock.timers.tick(5000);
  assert.equal(b.stdin.ended, 0, "willRetry never arms the fallback");
});

test("pi lifecycle: a rejected prompt response fails the run and closes stdin", () => {
  const { rpc, stdin, send } = lifecycle();
  send({ type: "response", command: "prompt", success: false, error: "No API key found for anthropic" });
  assert.equal(rpc.getFinalError(), "No API key found for anthropic");
  assert.equal(stdin.ended, 1);
  const ok = lifecycle();
  ok.send({ type: "response", command: "prompt", success: true });
  assert.equal(ok.rpc.getFinalError(), null);
  ok.rpc.clear();
});

test("pi lifecycle: extension_ui_request dialogs are answered as cancelled; fire-and-forget ones are not", () => {
  const writes: string[] = [];
  const stdin = { destroyed: false, write: (s: string) => { writes.push(s); }, end() {} };
  const rpc = createRpcLifecycle({ stdin: "rpc" }, { stdin });
  for (const method of ["select", "confirm", "input", "editor"]) {
    rpc.handleLine(JSON.stringify({ type: "extension_ui_request", id: `id-${method}`, method }));
  }
  rpc.handleLine(JSON.stringify({ type: "extension_ui_request", id: "n1", method: "notify", message: "hi" }));
  rpc.handleLine(JSON.stringify({ type: "extension_ui_request", id: "n2", method: "setStatus" }));
  assert.deepEqual(writes.map((w) => JSON.parse(w)), ["select", "confirm", "input", "editor"].map((m) => (
    { type: "extension_ui_response", id: `id-${m}`, cancelled: true })));
  assert.ok(writes.every((w) => w.endsWith("\n")));
});

test("pi lifecycle: writePrompt sends the prompt left-trimmed, matching the slash-mode decision", () => {
  const writes: string[] = [];
  let ended = 0;
  const stdin = { destroyed: false, write: (s: string) => { writes.push(s); }, end() { ended++; } };
  const p = plan({ prompt: "  \n /skill:review now " }, {});
  createRpcLifecycle(p, { stdin }).writePrompt(p.prompt);
  assert.deepEqual(JSON.parse(writes[0]), { type: "prompt", message: "/skill:review now ", streamingBehavior: "steer" });
  assert.equal(ended, 0, "RPC stdin stays open");
  const once = plan({ prompt: "hi" }, {});
  createRpcLifecycle(once, { stdin }).writePrompt(once.prompt);
  assert.deepEqual([writes[1], ended], ["hi", 1]);
});

for (const stopReason of ["aborted", "toolUse"]) {
  test(`pi lifecycle: a final assistant message with stopReason ${stopReason} fails the run`, () => {
    const { rpc, assistant } = lifecycle(false);
    assistant({ stopReason, content: text("partial") });
    assert.equal(rpc.getFinalError(), `run ended with stopReason ${stopReason}`);
  });
}

test("pi lifecycle: errorMessage is the failure text; an error without one stays 'model error'", () => {
  const a = lifecycle(false);
  a.assistant({ stopReason: "aborted", errorMessage: "Request was aborted" });
  assert.equal(a.rpc.getFinalError(), "Request was aborted");
  const b = lifecycle(false);
  b.assistant({ stopReason: "error" });
  assert.equal(b.rpc.getFinalError(), "model error");
});

test("pi lifecycle: an aborted or toolUse message followed by a clean stop succeeds", () => {
  const { rpc, assistant, send } = lifecycle(false);
  assistant({ stopReason: "toolUse", content: text("calling a tool") });
  assistant({ stopReason: "aborted" });
  assistant({ stopReason: "stop", content: text("done") });
  send({ type: "agent_end" });
  assert.equal(rpc.getFinalError(), null);
  assert.equal(rpc.getFinalText(), "done");
});

test("pi lifecycle: preview is the last assistant message's text, not an earlier one", () => {
  const { rpc, assistant } = lifecycle(false);
  assistant({ stopReason: "toolUse", content: text("Let me check the logs") });
  assistant({ stopReason: "stop", content: [] });
  assert.equal(rpc.getFinalText(), null);
});

test("pi lifecycle: a one-shot run without agent_end fails; an RPC run is judged by its messages", () => {
  const once = lifecycle(false);
  once.assistant({ stopReason: "stop", content: text("done") });
  assert.equal(once.rpc.getFinalError(), NO_RESULT_ERROR);
  once.send({ type: "agent_end" });
  assert.equal(once.rpc.getFinalError(), null);
  const rpc = lifecycle(true);
  rpc.assistant({ stopReason: "stop", content: text("done") });
  assert.equal(rpc.rpc.getFinalError(), null);
  rpc.rpc.clear();
});

test("pi lifecycle: length fails the run; usage sums every assistant message with its cache and cost", () => {
  const { rpc, assistant, send } = lifecycle(false);
  const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.5 } };
  assistant({ stopReason: "stop", content: text("a"), usage });
  assistant({ stopReason: "length", content: text("b"), usage });
  send({ type: "agent_end" });
  assert.match(rpc.getFinalError(), /output token limit/);
  assert.deepEqual(rpc.getUsage(), { input: 16, output: 4, cost: 1 });
});

test("pi lifecycle: retryAllowed is false for RPC (slash-command) jobs only", () => {
  assert.equal(lifecycle(true).rpc.getRetryFacts().retryAllowed, false);
  assert.equal(lifecycle(false).rpc.getRetryFacts().retryAllowed, true);
});
