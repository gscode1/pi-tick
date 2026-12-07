// ─── claude agent ───────────────────────────────────────────────────────
// Unit tests run against real captured `claude -p --output-format
// stream-json --verbose` streams (test/fixtures/claude/, claude 2.1.333,
// user-specific data stripped); no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { agentAdapter } from "../extensions/tick/bin/agents/index.mjs";
import {
  plan, createLifecycle, toChatEvents, summarizeDenials, NO_RESULT_ERROR, CLAUDE_POLICY_ARGS,
} from "../extensions/tick/bin/agents/claude.mjs";
import { augmentedPath, resolveAgentBinary } from "../extensions/tick/bin/bin-resolve.mjs";
import { runJob } from "../extensions/tick/bin/runner.mjs";
import { createTick } from "../extensions/tick/bin/commands/add.mjs";
import { cmdShow } from "../extensions/tick/bin/commands/show.mjs";
import { cmdLog } from "../extensions/tick/bin/commands/log.mjs";
import { diagnoseJob } from "../extensions/tick/bin/commands/doctor.mjs";
import { tempDir } from "./_helpers.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "claude");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const quiet = { write() { return true; } };
function capture() {
  const out: string[] = [];
  return { out, stream: { write: (c: string) => { out.push(String(c)); return true; } } as any };
}

// Feeds a fixture through the lifecycle, line by line as the runner does.
function replay(name: string) {
  const rpc = createLifecycle({ stdin: "prompt" }, {});
  for (const line of fixture(name).split("\n")) if (line.trim()) rpc.handleLine(line);
  return rpc;
}
const events = (name: string) => fixture(name).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

test("claude adapter: registered with its static facts", () => {
  const a = agentAdapter("claude");
  assert.deepEqual([a.id, a.binaryName, a.pinPath, a.supportsModel], ["claude", "claude", false, true]);
  assert.equal(a.lifecycle, createLifecycle);
  assert.throws(() => agentAdapter("nope"), /expected pi, command, claude/);
});

test("claude adapter: plan sends the prompt on stdin with the fixed flags; only the job's --model applies", () => {
  assert.deepEqual(plan({ prompt: "hello", model: "sonnet" }, { defaultModel: "pi-default" }), {
    args: ["-p", "--output-format", "stream-json", "--verbose", ...CLAUDE_POLICY_ARGS, "--model", "sonnet", "--no-session-persistence"],
    stdin: "prompt", prompt: "hello", env: {}, effectiveModel: "sonnet",
  });
  const p = plan({ prompt: "hello" }, { defaultModel: "pi-default" });
  assert.equal(p.effectiveModel, null);
  assert.ok(!p.args.includes("--model"));
  for (const f of ["-p", "--disable-slash-commands", "--no-session-persistence", "--strict-mcp-config"]) assert.ok(p.args.includes(f), f);
  assert.deepEqual(p.args.slice(p.args.indexOf("--permission-mode"), p.args.indexOf("--permission-mode") + 2), ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(p.args.slice(p.args.indexOf("--setting-sources"), p.args.indexOf("--setting-sources") + 2), ["--setting-sources", "user"]);
  // argv never carries the prompt: `-x` / `@file` are just text on stdin
  assert.ok(!plan({ prompt: "-x @README.md" }, {}).args.includes("-x @README.md"));
});

test("claude adapter: a leading '/', '-' or '@' gets a space so the CLI does not swallow it as a slash command", () => {
  assert.equal(plan({ prompt: "/help me" }, {}).prompt, " /help me");
  assert.equal(plan({ prompt: "-x" }, {}).prompt, " -x");
  assert.equal(plan({ prompt: "@file" }, {}).prompt, " @file");
  assert.equal(plan({ prompt: "{{when.stdout}} done" }, { whenStdout: "/danger" }).prompt, " /danger done");
  assert.equal(plan({ prompt: "check {{when.stdout}}" }, { whenStdout: "x" }).prompt, "check x");
  assert.equal(plan({ prompt: "a/b" }, {}).prompt, "a/b");
});

test("claude adapter: env strips Claude Code's nesting variables, keeps its logins and copies the rest", () => {
  const base = {
    CLAUDECODE: "1", AI_AGENT: "claude-code", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SSE_PORT: "1", CLAUDE_CONFIG_DIR: "/c", PATH: "/bin",
    CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1",
  };
  const out = agentAdapter("claude").env(base);
  assert.deepEqual(out, { CLAUDE_CONFIG_DIR: "/c", PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", GIT_TERMINAL_PROMPT: "0" });
  assert.equal(base.CLAUDECODE, "1", "input untouched");
});

test("claude lifecycle: a successful run with tool use (fixture success-tool)", () => {
  const rpc = replay("success-tool.jsonl");
  assert.equal(rpc.getFinalText(), "The working directory is `/tmp/fixture/repo`.\n\ndone");
  assert.equal(rpc.getFinalError(), null);
  assert.equal(rpc.finalErrorIsAuthoritative(), false);
  assert.deepEqual(rpc.getRetryFacts(), { toolEvidence: true, parseComplete: true, retryAllowed: false });
  const u = rpc.getUsage();
  const raw = events("success-tool.jsonl").find((e) => e.type === "result");
  assert.equal(u.input, raw.usage.input_tokens + raw.usage.cache_creation_input_tokens + raw.usage.cache_read_input_tokens);
  assert.equal(u.output, raw.usage.output_tokens);
  assert.equal(u.cost, raw.total_cost_usd);
});

test("claude lifecycle: is_error with subtype success is a model error (fixture model-error)", () => {
  const rpc = replay("model-error.jsonl");
  assert.match(rpc.getFinalError(), /^There's an issue with the selected model \(no-such-model-xyz\)/);
  assert.equal(rpc.finalErrorIsAuthoritative(), true);
  assert.equal(rpc.getRetryFacts().toolEvidence, false);
});

test("claude lifecycle: error_max_turns maps the subtype into the error (fixture max-turns)", () => {
  const rpc = replay("max-turns.jsonl");
  assert.equal(rpc.getFinalError(), "error_max_turns: Reached maximum number of turns (1)");
  assert.equal(rpc.getFinalText(), null);
  assert.equal(rpc.getRetryFacts().toolEvidence, true);
});

test("claude lifecycle: a denied tool does not fail the run (fixture permission-denied)", () => {
  const rpc = replay("permission-denied.jsonl");
  assert.equal(rpc.getFinalError(), null);
  assert.match(rpc.getFinalText(), /curl\*\*: Denied/);
  const raw = events("permission-denied.jsonl").find((e) => e.type === "result");
  assert.equal(summarizeDenials(raw.permission_denials), "permission denied: Bash (curl -s https://example.com | head -c 100)");
  // ...but it is named in an error the run fails with
  const failed = createLifecycle({}, {});
  failed.handleLine(JSON.stringify({ ...raw, subtype: "error_during_execution", is_error: true, result: "" }));
  assert.equal(failed.getFinalError(), "error_during_execution: permission denied: Bash");
});

test("claude lifecycle: a stream without a result event fails; the last assistant text is the preview (fixture killed)", () => {
  const rpc = replay("killed.jsonl");
  assert.equal(rpc.getFinalError(), NO_RESULT_ERROR);
  assert.equal(rpc.finalErrorIsAuthoritative(), false);
  assert.equal(rpc.getUsage(), null);
  assert.equal(rpc.getRetryFacts().toolEvidence, true);
  const bad = createLifecycle({}, {});
  bad.handleLine("not json");
  assert.equal(bad.getRetryFacts().parseComplete, false);
});

test("claude lifecycle: writePrompt writes the prompt and closes stdin; a dead pipe does not throw", () => {
  const written: string[] = [];
  let ended = 0;
  createLifecycle({}, { stdin: { destroyed: false, write: (s: string) => written.push(s), end: () => { ended++; } } }).writePrompt(" /x");
  assert.deepEqual([written, ended], [[" /x"], 1]);
  const dead = { destroyed: false, write: () => { throw Object.assign(new Error("EPIPE"), { code: "EPIPE" }); }, end() {} };
  assert.doesNotThrow(() => createLifecycle({}, { stdin: dead }).writePrompt("x"));
  assert.doesNotThrow(() => createLifecycle({}, { stdin: null }).writePrompt("x"));
});

test("claude transcript: chat view shows tool calls, results and the final text once", () => {
  const out = agentAdapter("claude").renderTranscript({ events: events("success-tool.jsonl"), lines: [] });
  assert.match(out, /→ Bash: \{"command":"pwd"/);
  assert.match(out, /^ {4}\/tmp\/fixture\/repo$/m);
  assert.equal(out.match(/The working directory is/g)?.length, 1);
  const denied = agentAdapter("claude").renderTranscript({ events: events("permission-denied.jsonl"), lines: [] });
  assert.match(denied, /\(permission denied: Bash \(curl/);
  const maxTurns = agentAdapter("claude").renderTranscript({ events: events("max-turns.jsonl"), lines: [] });
  assert.match(maxTurns, /\(claude: error_max_turns: Reached maximum number of turns/);
  // --tail 1: only the last assistant message (the result note)
  const tail = agentAdapter("claude").renderTranscript({ events: events("permission-denied.jsonl"), lines: [], tailTurns: 1 });
  assert.ok(!tail.includes("→ Write:"));
  assert.ok(toChatEvents(events("success-tool.jsonl")).every((e: any) => e.type === "message_end"));
});

test("bin-resolve: augmentedPath puts extra agent dirs right after the tool dirs", () => {
  const p = augmentedPath("/usr/bin", { extraDirs: ["/opt/agent/bin"] }).split(":");
  assert.ok(p.includes("/opt/agent/bin"));
  // Compare with a fallback dir that is never a tool dir: /opt/homebrew/bin is
  // node's own dir on Homebrew Macs and would come first.
  assert.ok(p.indexOf("/opt/agent/bin") < p.indexOf(join(homedir(), ".local", "share", "mise", "shims")));
  assert.equal(augmentedPath("/usr/bin"), augmentedPath("/usr/bin", { extraDirs: [] }));
});

// ─── through the runner, with a stub `claude` replaying a fixture ───────
async function claudeJob(id: string, prompt: string, fixtureName: string, { exit = 0, stderrFixture = null as string | null } = {}) {
  const dir = realpathSync(tempDir("tick-claude-"));
  process.env.PI_TICK_DATA_DIR = dir;
  const job = await createTick({ jobId: id, prompt, cwd: dir, agent: "claude",
    scheduleKind: "interval", scheduleOpts: { minutes: "10" } }, { stdout: quiet });
  const stub = join(dir, "claude");
  writeFileSync(stub, [
    "#!/bin/sh",
    `cat > '${join(dir, "stdin.txt")}'`,
    `printf '%s\\n' "$@" > '${join(dir, "argv.txt")}'`,
    `env > '${join(dir, "env.txt")}'`,
    `cat '${join(FIXTURES, fixtureName)}'`,
    stderrFixture ? `cat '${join(FIXTURES, stderrFixture)}' >&2` : "",
    `exit ${exit}`,
  ].join("\n"));
  chmodSync(stub, 0o755);
  const options = { executable: stub, transcriptsDir: join(dir, "runs"), logsDir: join(dir, "logs"), stderr: quiet };
  mkdirSync(options.logsDir, { recursive: true });
  return { dir, job, options };
}

test("claude runJob: success records tokens, costUsd and the final text; prompt on stdin, nesting env stripped", async () => {
  const saved = { CLAUDECODE: process.env.CLAUDECODE, CLAUDE_CODE_X: process.env.CLAUDE_CODE_X };
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_CODE_X = "1";
  try {
    const { dir, job, options } = await claudeJob("cl-ok", "/look around", "success-tool.jsonl");
    assert.equal(job.agent, "claude");
    const r = await runJob(job, "manual", options);
    assert.equal(r.exitCode, 0);
    assert.equal(r.reason, "exit_code");
    assert.equal(r.error, null);
    assert.equal(r.finalTextPreview, "The working directory is `/tmp/fixture/repo`.\n\ndone");
    assert.ok(r.tokens.input > 0 && r.tokens.output > 0);
    assert.equal(typeof r.costUsd, "number");
    assert.equal(readFileSync(join(dir, "stdin.txt"), "utf8"), " /look around");
    const argv = readFileSync(join(dir, "argv.txt"), "utf8").trim().split("\n");
    assert.deepEqual(argv, ["-p", "--output-format", "stream-json", "--verbose", ...CLAUDE_POLICY_ARGS, "--no-session-persistence"]);
    const childEnv = readFileSync(join(dir, "env.txt"), "utf8");
    assert.doesNotMatch(childEnv, /^(CLAUDECODE|CLAUDE_CODE_X)=/m);
    const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").pop()!);
    assert.equal(rec.agent, "claude");
    assert.equal(rec.costUsd, r.costUsd);

    const show = capture();
    cmdShow(["cl-ok"], { stdout: show.stream, stderr: quiet });
    assert.match(show.out.join(""), new RegExp(`\\$${r.costUsd.toFixed(4).replace(".", "\\.")}`));
    assert.match(show.out.join(""), /→ Bash:/);
    const log = capture();
    cmdLog(["cl-ok"], { stdout: log.stream, stderr: quiet });
    assert.match(log.out.join(""), new RegExp(`${r.tokens.input}/${r.tokens.output} \\$`));
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("claude runJob: a non-zero exit reports the result event's error, not stderr", async () => {
  const { job, options } = await claudeJob("cl-model", "hi", "model-error.jsonl", { exit: 1, stderrFixture: "model-error.stderr" });
  const r = await runJob(job, "manual", options);
  assert.equal(r.exitCode, 1);
  assert.equal(r.reason, "model_error");
  assert.match(r.error, /^There's an issue with the selected model/);
});

test("claude runJob: error_max_turns fails the run with the mapped subtype", async () => {
  const { job, options } = await claudeJob("cl-turns", "hi", "max-turns.jsonl", { exit: 1 });
  const r = await runJob(job, "manual", options);
  assert.equal(r.exitCode, 1);
  assert.match(r.error, /^error_max_turns: Reached maximum number of turns/);
});

test("claude runJob: exit 0 without a result event fails", async () => {
  const { job, options } = await claudeJob("cl-cut", "hi", "killed.jsonl", { exit: 0 });
  const r = await runJob(job, "manual", options);
  assert.equal(r.exitCode, 1);
  assert.equal(r.reason, "model_error");
  assert.equal(r.error, NO_RESULT_ERROR);
});

test("claude runJob: a failed run is never retried", async () => {
  const { dir, options } = await claudeJob("cl-r", "hi", "model-error.jsonl", { exit: 1 });
  const job = await createTick({ jobId: "cl-r2", prompt: "hi", cwd: dir, agent: "claude",
    scheduleKind: "daily", scheduleOpts: { time: "09:00" }, retries: 2 }, { stdout: quiet });
  const r = await runJob(job, "manual", { ...options, sleep: async () => {} });
  assert.equal(r.exitCode, 1);
  assert.equal(r.attempt ?? 1, 1);
});

test("doctor: a claude job whose binary is not on PATH is reported", () => {
  const job = {
    id: "dj", prompt: "p", cwd: "/tmp", schedule: { kind: "daily", value: { time: "09:00" } }, enabled: true,
    nodePath: process.execPath, piPath: null, agent: "claude",
    registration: { backend: "fake", fingerprint: "abc", registeredAt: new Date().toISOString() },
    lastRun: { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), exitCode: 0 },
  };
  const backend = { name: "fake", status: () => ({ registered: true, loaded: true, fingerprint: "abc", paths: { nodePath: process.execPath, cliPath: process.execPath, cwd: "/tmp" } }) };
  const savedPath = process.env.PATH;
  const stubDir = tempDir("tick-claude-bin-");
  try {
    writeFileSync(join(stubDir, "claude"), "#!/bin/sh\n");
    chmodSync(join(stubDir, "claude"), 0o755);
    process.env.PATH = `${stubDir}:/usr/bin:/bin`;
    assert.ok(!diagnoseJob(job, { backend, running: false }).problems.some((p: any) => p.code === "missing-agent"));
    process.env.PATH = "/usr/bin:/bin";
    if (resolveAgentBinary("claude") === null) {
      const p = diagnoseJob(job, { backend, running: false }).problems.find((x: any) => x.code === "missing-agent");
      assert.match(p.message, /^claude not found on PATH; install Claude Code/);
    }
    // The scheduled run's PATH (baked into the entry) decides, not this shell's.
    const baked = (envPath: string) => ({ ...backend, status: () => ({ ...backend.status(), paths: { ...backend.status().paths, envPath } }) });
    assert.ok(!diagnoseJob(job, { backend: baked(`${stubDir}:/usr/bin:/bin`), running: false }).problems.some((p: any) => p.code === "missing-agent"));
    process.env.PATH = `${stubDir}:/usr/bin:/bin`;
    if (resolveAgentBinary("claude", "/usr/bin:/bin") === null) {
      assert.ok(diagnoseJob(job, { backend: baked("/usr/bin:/bin"), running: false }).problems.some((p: any) => p.code === "missing-agent"),
        "on this shell's PATH only: the scheduled run will not find it");
    }
  } finally {
    process.env.PATH = savedPath;
  }
});
