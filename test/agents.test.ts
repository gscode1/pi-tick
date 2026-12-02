import { test } from "node:test";
import assert from "node:assert/strict";
import { agentAdapter } from "../extensions/tick/bin/agents/index.mjs";
import * as pi from "../extensions/tick/bin/agents/pi.mjs";
import { plan, createRpcLifecycle, protectPromptArg } from "../extensions/tick/bin/agents/pi.mjs";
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
    args: ["--mode", "json", "-p", "--no-session", "--model", "m", "hello"], stdin: "ignore", prompt: "hello", effectiveModel: "m",
  });
  assert.deepEqual(plan({ prompt: "/compact" }, { defaultModel: "d" }), {
    args: ["--mode", "rpc", "--no-session", "--model", "d"], stdin: "rpc", prompt: "/compact", effectiveModel: "d",
  });
  // issue #41 guard lives with the pi argv now
  assert.equal(plan({ prompt: "--help" }, {}).args.at(-1), " --help");
  assert.equal(protectPromptArg("@file"), " @file");
});

test("pi adapter: plan substitutes {{when.stdout}} into the sent text but classifies from the original prompt", () => {
  const p = plan({ prompt: "x {{when.stdout}}" }, { whenStdout: "/tf:evil" });
  assert.equal(p.stdin, "ignore");
  assert.equal(p.prompt, "x /tf:evil");
  assert.equal(plan({ prompt: "{{when.stdout}}" }, { whenStdout: "/danger" }).args.at(-1), " /danger");
  assert.equal(plan({ prompt: "a {{when.stdout}} b" }, {}).prompt, "a  b");
});

test("adapters: classify, usage, onOversizedLine and renderTranscript hooks", () => {
  const piA = agentAdapter("pi");
  const cmd = agentAdapter("command");
  assert.deepEqual(piA.classify({ prompt: "/tf:daily x=1" }), { taskflow: true });
  assert.deepEqual(piA.classify({ prompt: "/compact" }), { taskflow: false });
  assert.deepEqual(cmd.classify({ prompt: "/tf:daily" }), { taskflow: false });
  assert.deepEqual(piA.usage({ input: 3, output: 4 }), { input: 3, output: 4 });
  assert.deepEqual(piA.usage({ inputTokens: 5, outputTokens: 6 }), { input: 5, output: 6 });
  assert.equal(piA.usage(null), null);
  assert.equal(cmd.usage({ input: 1 }), null);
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
  for (const a of [piA, cmd]) {
    assert.deepEqual(a.env(env), env);
    assert.notEqual(a.env(env), env, "env hook returns a copy");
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
  const rpc = createRpcLifecycle({ stdin: isSlashCommand ? "rpc" : "ignore" }, { stdin });
  const send = (evt: object) => rpc.handleLine(JSON.stringify(evt));
  const assistant = (extra: object) => send({ type: "message_end", message: { role: "assistant", content: [], ...extra } });
  return { rpc, stdin, send, assistant };
}
const text = (t: string) => [{ type: "text", text: t }];

test("pi lifecycle: agent_end with willRetry keeps RPC stdin open; the final agent_end closes it", () => {
  const { stdin, send } = lifecycle();
  send({ type: "agent_start" });
  send({ type: "agent_end", willRetry: true });
  assert.equal(stdin.ended, 0);
  send({ type: "agent_start" });
  send({ type: "agent_end" });
  assert.equal(stdin.ended, 1);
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
  const { rpc, assistant } = lifecycle(false);
  assistant({ stopReason: "toolUse", content: text("calling a tool") });
  assistant({ stopReason: "aborted" });
  assistant({ stopReason: "stop", content: text("done") });
  assert.equal(rpc.getFinalError(), null);
  assert.equal(rpc.getFinalText(), "done");
});

test("pi lifecycle: preview is the last assistant message's text, not an earlier one", () => {
  const { rpc, assistant } = lifecycle(false);
  assistant({ stopReason: "toolUse", content: text("Let me check the logs") });
  assistant({ stopReason: "stop", content: [] });
  assert.equal(rpc.getFinalText(), null);
});

test("pi lifecycle: retryAllowed is false for RPC (slash-command) jobs only", () => {
  assert.equal(lifecycle(true).rpc.getRetryFacts().retryAllowed, false);
  assert.equal(lifecycle(false).rpc.getRetryFacts().retryAllowed, true);
});
