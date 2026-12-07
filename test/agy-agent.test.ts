// ─── agy agent ──────────────────────────────────────────────────────────
// Unit tests run against real captured `agy --print=... --output-format
// stream-json` streams (the stream is the same with the prompt on stdin) (test/fixtures/agy/, agy 1.5.20, paths and
// conversation ids replaced); no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, realpathSync, existsSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { agentAdapter } from "../extensions/tick/bin/agents/index.mjs";
import {
  plan, createLifecycle, toChatEvents, afterRun, NO_RESULT_ERROR, AGY_POLICY_ARGS,
} from "../extensions/tick/bin/agents/agy.mjs";
import { resolveAgentBinary } from "../extensions/tick/bin/bin-resolve.mjs";
import { runJob } from "../extensions/tick/bin/runner.mjs";
import { createTick } from "../extensions/tick/bin/commands/add.mjs";
import { cmdShow } from "../extensions/tick/bin/commands/show.mjs";
import { cmdLog } from "../extensions/tick/bin/commands/log.mjs";
import { diagnoseJob } from "../extensions/tick/bin/commands/doctor.mjs";
import { tempDir } from "./_helpers.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agy");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const quiet = { write() { return true; } };
function capture() {
  const out: string[] = [];
  return { out, stream: { write: (c: string) => { out.push(String(c)); return true; } } as any };
}
function replay(name: string) {
  const rpc = createLifecycle();
  for (const line of fixture(name).split("\n")) if (line.trim()) rpc.handleLine(line);
  return rpc;
}
const events = (name: string) => fixture(name).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const SUCCESS_ID = "00000000-0000-4000-8000-0000000000a1";

test("agy adapter: registered with its static facts", () => {
  const a = agentAdapter("agy");
  assert.deepEqual([a.id, a.binaryName, a.pinPath, a.supportsModel], ["agy", "agy", false, true]);
  assert.equal(a.lifecycle, createLifecycle);
  assert.equal(a.afterRun, afterRun);
  assert.throws(() => agentAdapter("nope"), /expected pi, command, claude, agy/);
  assert.deepEqual(a.env({ A: "1", ANTIGRAVITY_CSRF_TOKEN: "x" }), { A: "1", GIT_TERMINAL_PROMPT: "0" });
});

// The prompt as agy reads it from stdin (one stream-json user event).
const sent = (line: string) => {
  assert.ok(line.endsWith("}\n"));
  return JSON.parse(line).message.content;
};

test("agy adapter: plan puts the prompt in one JSON line on stdin; only the job's --model applies", () => {
  const withModel = plan({ prompt: "hello", model: "gemini-x" }, { defaultModel: "pi-default" });
  assert.deepEqual({ ...withModel, prompt: JSON.parse(withModel.prompt) }, {
    args: ["--input-format", "stream-json", "--output-format", "stream-json", ...AGY_POLICY_ARGS, "--model", "gemini-x", "-p="],
    stdin: "prompt", prompt: { event: "user", message: { role: "user", content: "hello" } }, env: {}, effectiveModel: "gemini-x",
  });
  const p = plan({ prompt: "hello" }, { defaultModel: "pi-default" });
  assert.equal(p.effectiveModel, null);
  assert.ok(!p.args.includes("--model"));
  assert.deepEqual(p.args.slice(p.args.indexOf("--mode"), p.args.indexOf("--mode") + 2), ["--mode", "accept-edits"]);
  for (const hazard of ["-x", "@README.md", "/help", "a\nb \"q\" ü"]) {
    assert.equal(sent(plan({ prompt: hazard }, {}).prompt), hazard);
    assert.ok(!plan({ prompt: hazard }, {}).args.includes(hazard));
  }
  assert.equal(sent(plan({ prompt: "check {{when.stdout}}" }, { whenStdout: "x" }).prompt), "check x");
});

test("agy lifecycle: a successful run with tool steps (fixture success-tool)", () => {
  const rpc = replay("success-tool.jsonl");
  assert.equal(rpc.getFinalText(), "PWD=/tmp/fixture/plain COMMIT=no");
  assert.equal(rpc.getFinalError(), null);
  assert.equal(rpc.finalErrorIsAuthoritative(), false);
  assert.equal(rpc.getSessionId(), SUCCESS_ID);
  assert.deepEqual(rpc.getRetryFacts(), { toolEvidence: true, parseComplete: true, retryAllowed: false });
  // The finished response steps: input with cache reads, output without the
  // thinking tokens counted twice; no cost.
  assert.deepEqual(rpc.getUsage(), { input: 32782, output: 704, cost: null });
});

test("agy lifecycle: status ERROR is an authoritative model error; no conversation to delete (fixture model-error)", () => {
  const rpc = replay("model-error.jsonl");
  assert.match(rpc.getFinalError(), /^invalid model selection \(--model "no-such-model-xyz"/);
  assert.equal(rpc.finalErrorIsAuthoritative(), true);
  assert.equal(rpc.getSessionId(), null);
  assert.equal(rpc.getRetryFacts().toolEvidence, false);
});

test("agy lifecycle: an interrupted run reports its error and keeps the conversation id (fixture interrupted)", () => {
  const rpc = replay("interrupted.jsonl");
  assert.equal(rpc.getFinalError(), "interrupted");
  assert.equal(rpc.getSessionId(), "00000000-0000-4000-8000-0000000000a2");
  assert.equal(rpc.getRetryFacts().toolEvidence, true);
});

test("agy lifecycle: no result event fails; streamed text is the preview", () => {
  const rpc = createLifecycle();
  for (const line of fixture("success-tool.jsonl").split("\n").filter((l) => l.trim() && !l.includes('"event":"result"'))) rpc.handleLine(line);
  assert.equal(rpc.getFinalError(), NO_RESULT_ERROR);
  assert.equal(rpc.finalErrorIsAuthoritative(), false);
  assert.equal(rpc.getFinalText(), "PWD=/tmp/fixture/plain COMMIT=no");
  assert.equal(rpc.getSessionId(), SUCCESS_ID);
  const bad = createLifecycle();
  bad.handleLine("not json");
  assert.equal(bad.getRetryFacts().parseComplete, false);
  // SUCCESS with an error string still fails
  const odd = createLifecycle();
  odd.handleLine(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "x", error: "boom" } }));
  assert.equal(odd.getFinalError(), "boom");
});

test("agy afterRun: deletes exactly the run's conversation; failures become a note, never a throw", async () => {
  const dir = realpathSync(tempDir("tick-agy-clean-"));
  const argvFile = join(dir, "argv.txt");
  const bin = join(dir, "agy");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\ncase "$MODE" in fail) echo 'error: not found' >&2; exit 1;; slow) exec sleep 5;; esac\n`);
  chmodSync(bin, 0o755);
  const rpc = replay("success-tool.jsonl");
  const run = (mode: string, extra = {}) => afterRun({ lifecycle: rpc, executable: bin, env: { ...process.env, MODE: mode }, cwd: dir, ...extra });
  assert.equal(await run("ok"), null);
  assert.deepEqual(readFileSync(argvFile, "utf8").trim().split("\n"), ["conversations", "clean", "--yes", SUCCESS_ID]);
  // no id (bad model run): nothing is run — `clean --yes` without an id would match everything
  rmSync(argvFile);
  assert.equal(await afterRun({ lifecycle: replay("model-error.jsonl"), executable: bin }), null);
  // an id that is not plainly one is refused before any spawn
  for (const id of ["--all", "-y", "a b", "x"]) {
    const odd = createLifecycle();
    odd.handleLine(JSON.stringify({ event: "init", conversation_id: id }));
    assert.match(await afterRun({ lifecycle: odd, executable: bin }), /^could not delete agy conversation .*: not a conversation id/, id);
  }
  assert.ok(!existsSync(argvFile));
  assert.equal(await run("fail"), `could not delete agy conversation ${SUCCESS_ID}: error: not found`);
  assert.match(await run("slow", { timeoutMs: 50 }), /timed out after 50ms/);
  assert.match(await afterRun({ lifecycle: rpc, executable: join(dir, "missing") }), /ENOENT/);
});

test("agy transcript: chat view shows tool calls with output, the response once, and errors", () => {
  const out = agentAdapter("agy").renderTranscript({ events: events("success-tool.jsonl"), lines: [] });
  assert.match(out, /→ run_command: \{"CommandLine":"pwd/);
  assert.match(out, /→ write_to_file:|→ write_file:/);
  assert.equal(out.match(/PWD=\/tmp\/fixture\/plain COMMIT=no/g)?.length, 1);
  const err = agentAdapter("agy").renderTranscript({ events: events("model-error.jsonl"), lines: [] });
  assert.match(err, /\(agy: invalid model selection/);
  const killed = agentAdapter("agy").renderTranscript({ events: events("interrupted.jsonl"), lines: [] });
  assert.match(killed, /→ run_command: \{"CommandLine":"sleep 120"\}/);
  assert.match(killed, /\(running\)/);
  assert.match(killed, /\(agy: interrupted\)/);
  assert.ok(toChatEvents(events("success-tool.jsonl")).every((e: any) => e.type === "message_end"));
});

// ─── through the runner, with a stub `agy` replaying a fixture ──────────
async function agyJob(id: string, prompt: string, fixtureName: string, { exit = 0, stderrFixture = null as string | null, cleanExit = 0, model = undefined as string | undefined } = {}) {
  const dir = realpathSync(tempDir("tick-agy-"));
  process.env.PI_TICK_DATA_DIR = dir;
  const job = await createTick({ jobId: id, prompt, cwd: dir, agent: "agy", model,
    scheduleKind: "interval", scheduleOpts: { minutes: "10" } }, { stdout: quiet });
  const stub = join(dir, "agy");
  writeFileSync(stub, [
    "#!/bin/sh",
    `if [ "$1" = conversations ]; then printf '%s\\n' "$@" > '${join(dir, "clean-argv.txt")}'; echo 'error: clean failed' >&2; exit ${cleanExit}; fi`,
    `printf '%s\\n' "$@" > '${join(dir, "argv.txt")}'`,
    `cat > '${join(dir, "stdin.txt")}'`,
    `cat '${join(FIXTURES, fixtureName)}'`,
    stderrFixture ? `cat '${join(FIXTURES, stderrFixture)}' >&2` : "",
    `exit ${exit}`,
  ].join("\n"));
  chmodSync(stub, 0o755);
  const errs = capture();
  const options = { executable: stub, transcriptsDir: join(dir, "runs"), logsDir: join(dir, "logs"), stderr: errs.stream };
  mkdirSync(options.logsDir, { recursive: true });
  return { dir, job, options, errs };
}

test("agy runJob: success records tokens and the final text, then deletes the conversation", async () => {
  const { dir, job, options, errs } = await agyJob("agy-ok", "-x @f /look", "success-tool.jsonl");
  assert.equal(job.agent, "agy");
  const r = await runJob(job, "manual", options);
  assert.equal(r.exitCode, 0);
  assert.equal(r.reason, "exit_code");
  assert.equal(r.error, null);
  assert.equal(r.finalTextPreview, "PWD=/tmp/fixture/plain COMMIT=no");
  assert.ok(r.tokens.input > 0 && r.tokens.output > 0);
  assert.equal(r.costUsd, undefined);
  assert.deepEqual(readFileSync(join(dir, "argv.txt"), "utf8").trim().split("\n"), ["--input-format", "stream-json", "--output-format", "stream-json", ...AGY_POLICY_ARGS, "-p="]);
  assert.equal(sent(readFileSync(join(dir, "stdin.txt"), "utf8")), "-x @f /look");
  assert.deepEqual(readFileSync(join(dir, "clean-argv.txt"), "utf8").trim().split("\n"), ["conversations", "clean", "--yes", SUCCESS_ID]);
  assert.equal(errs.out.join(""), "");
  const rec = JSON.parse(readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").pop()!);
  assert.equal(rec.agent, "agy");
  assert.equal(rec.costUsd, undefined);

  const show = capture();
  cmdShow(["agy-ok"], { stdout: show.stream, stderr: quiet });
  assert.match(show.out.join(""), /→ run_command:/);
  assert.doesNotMatch(show.out.join(""), /\$\d/);
  const log = capture();
  cmdLog(["agy-ok"], { stdout: log.stream, stderr: quiet });
  assert.match(log.out.join(""), new RegExp(`${r.tokens.input}/${r.tokens.output}(?! \\$)`));
});

test("agy runJob: a failed cleanup is noted in stderr and the transcript, the run still succeeds", async () => {
  const { dir, job, options, errs } = await agyJob("agy-clean", "hi", "success-tool.jsonl", { cleanExit: 1 });
  const r = await runJob(job, "manual", options);
  assert.equal(r.exitCode, 0);
  assert.equal(r.error, null);
  const note = `pi-tick: could not delete agy conversation ${SUCCESS_ID}: error: clean failed\n`;
  assert.equal(errs.out.join(""), note);
  assert.ok(readFileSync(r.transcriptPath, "utf8").endsWith(note));
  assert.ok(existsSync(join(dir, "clean-argv.txt")));
});

test("agy runJob: a bad model (exit 1, result ERROR) reports the result's error; nothing to clean", async () => {
  const { dir, job, options } = await agyJob("agy-model", "hi", "model-error.jsonl", { exit: 1, stderrFixture: "model-error.stderr", model: "no-such-model-xyz" });
  const r = await runJob(job, "manual", options);
  assert.equal(r.exitCode, 1);
  assert.equal(r.reason, "model_error");
  assert.match(r.error, /^invalid model selection/);
  assert.deepEqual(readFileSync(join(dir, "argv.txt"), "utf8").trim().split("\n").slice(-3), ["--model", "no-such-model-xyz", "-p="]);
  assert.ok(!existsSync(join(dir, "clean-argv.txt")));
});

test("agy runJob: an interrupted stream fails with its error and is never retried", async () => {
  const { dir, options } = await agyJob("agy-int", "hi", "interrupted.jsonl", { exit: 1 });
  const job = await createTick({ jobId: "agy-int2", prompt: "hi", cwd: dir, agent: "agy",
    scheduleKind: "daily", scheduleOpts: { time: "09:00" }, retries: 2 }, { stdout: quiet });
  const r = await runJob(job, "manual", { ...options, sleep: async () => {} });
  assert.equal(r.exitCode, 1);
  assert.equal(r.reason, "model_error");
  assert.equal(r.error, "interrupted");
  assert.equal(r.attempt ?? 1, 1);
  assert.ok(existsSync(join(dir, "clean-argv.txt")), "the interrupted run's conversation is deleted too");
});

test("agy runJob: a prompt too large for argv reaches agy whole on stdin", async () => {
  // add caps the prompt at 16 KiB, but {{when.stdout}} (up to 64 KiB, any
  // number of times) can push it past the OS argv limit; stdin has none.
  const { dir, job, options } = await agyJob("agy-big", "{{when.stdout}}", "success-tool.jsonl");
  const prompt = "x".repeat(4 * 1024 * 1024);
  const r = await runJob({ ...job, prompt }, "manual", options);
  assert.equal(r.exitCode, 0, r.error ?? "");
  assert.equal(sent(readFileSync(join(dir, "stdin.txt"), "utf8")), prompt);
});

test("doctor: an agy job whose binary is not on PATH is reported", () => {
  const job = {
    id: "dj", prompt: "p", cwd: "/tmp", schedule: { kind: "daily", value: { time: "09:00" } }, enabled: true,
    nodePath: process.execPath, piPath: null, agent: "agy",
    registration: { backend: "fake", fingerprint: "abc", registeredAt: new Date().toISOString() },
    lastRun: { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), exitCode: 0 },
  };
  const backend = { name: "fake", status: () => ({ registered: true, loaded: true, fingerprint: "abc", paths: { nodePath: process.execPath, cliPath: process.execPath, cwd: "/tmp" } }) };
  const savedPath = process.env.PATH;
  const stubDir = tempDir("tick-agy-bin-");
  try {
    writeFileSync(join(stubDir, "agy"), "#!/bin/sh\n");
    chmodSync(join(stubDir, "agy"), 0o755);
    process.env.PATH = `${stubDir}:/usr/bin:/bin`;
    assert.ok(!diagnoseJob(job, { backend, running: false }).problems.some((p: any) => p.code === "missing-agent"));
    process.env.PATH = "/usr/bin:/bin";
    if (resolveAgentBinary("agy") === null) {
      const p = diagnoseJob(job, { backend, running: false }).problems.find((x: any) => x.code === "missing-agent");
      assert.match(p.message, /^agy not found on PATH; install the Antigravity CLI/);
    }
  } finally {
    process.env.PATH = savedPath;
  }
});
