// Issue #62 — retries with backoff (`add --retries N --retry-delay <dur>`).
// Retry waits run on an injected clock/sleep (options.now / options.sleep), so
// a 30s backoff costs nothing; kill tests use real stub processes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runJob } from "../extensions/tick/bin/runner.mjs";
import {
  getActiveRun, writeActiveRun, killActiveRun, killMarkerPath, processStart, activeRunPath,
} from "../extensions/tick/bin/run-registry.mjs";
import { loadCatalog, saveCatalog } from "../extensions/tick/bin/catalog.mjs";
import { createTick, cmdAdd } from "../extensions/tick/bin/commands/add.mjs";
import { cmdList, activeStatus } from "../extensions/tick/bin/commands/list.mjs";
import { cmdLog } from "../extensions/tick/bin/commands/log.mjs";
import { cmdShow } from "../extensions/tick/bin/commands/show.mjs";
import { cmdRun } from "../extensions/tick/bin/commands/run.mjs";
import { diagnoseJob } from "../extensions/tick/bin/commands/doctor.mjs";
import { createRpcLifecycle } from "../extensions/tick/bin/agents/pi.mjs";
import { attemptRetryable, retryDelayFor, retryPolicy } from "../extensions/tick/bin/retry.mjs";

let tempDir: string;
let savedDataDir: string | undefined;

before(() => {
  tempDir = mkdtempSync(join(tmpdir(), "pi-tick-retries-"));
  savedDataDir = process.env.PI_TICK_DATA_DIR;
  process.env.PI_TICK_DATA_DIR = tempDir;
});
after(() => {
  if (savedDataDir === undefined) delete process.env.PI_TICK_DATA_DIR;
  else process.env.PI_TICK_DATA_DIR = savedDataDir;
  rmSync(tempDir, { recursive: true, force: true });
});

const quiet = { write: () => true };
const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor(fn: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await realSleep(10); }
  return fn();
}
function capture() {
  const out: string[] = [];
  return { out, text: () => out.join(""), stream: { write: (c: unknown) => { out.push(String(c)); return true; } } as any };
}
const runs = (jobId: string) => {
  const f = join(tempDir, "runs.jsonl");
  return existsSync(f)
    ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.jobId === jobId)
    : [];
};

// ── mock children ──
type Behaviour = { lines?: unknown[]; code?: number | null; signal?: string | null; asyncSpawnError?: boolean; throws?: boolean; hang?: boolean };
function mockChild(b: Behaviour) {
  const child: any = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = (sig: string) => {
    if (child.closed) return;
    child.closed = true;
    child.emit("close", null, sig);
  };
  setTimeout(() => {
    if (b.asyncSpawnError) {
      child.emit("error", Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT" }));
      child.closed = true;
      child.emit("close", -2, null);
      return;
    }
    for (const l of b.lines ?? []) child.stdout.emit("data", Buffer.from((typeof l === "string" ? l : JSON.stringify(l)) + "\n"));
    if (b.hang) return;
    // pi ends every one-shot run with agent_end; without it the run fails.
    child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "agent_end" }) + "\n"));
    child.closed = true;
    child.emit("close", b.code ?? 0, b.signal ?? null);
  }, 5);
  return child;
}
// spawnFn that plays `seq` in order (the last entry repeats) and counts spawns.
function spawner(seq: Behaviour[]) {
  const s = { count: 0, fn: (_exe: string, _args: string[]) => {
    const b = seq[Math.min(s.count, seq.length - 1)];
    s.count++;
    if (b.throws) throw new Error("spawn EACCES");
    return mockChild(b);
  } };
  return s;
}
// Injected clock: sleep advances it instantly; `onSleep` runs on every sleep.
function fakeClock(onSleep?: (ms: number) => void | Promise<void>) {
  const c = {
    t: Date.parse("2026-12-01T10:00:00.000Z"),
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      if (onSleep) await onSleep(ms);
      c.t += ms;
      await new Promise((r) => setImmediate(r));
    },
  };
  return c;
}
function opts(extra: Record<string, unknown> = {}) {
  return {
    nodePath: process.execPath,
    transcriptsDir: join(tempDir, "runs"), // where show/transcripts look
    logsDir: join(tempDir, "logs"),
    envPath: process.env.PATH,
    stderr: quiet,
    retryPollMs: 1e9, // one sleep per wait: c.slept is the backoff schedule
    ...extra,
  };
}
let seq = 0;
function job(over: Record<string, unknown> = {}) {
  const j: any = {
    id: `r${++seq}`, prompt: "p", cwd: tmpdir(), enabled: true, model: null,
    schedule: { kind: "daily", value: { time: "09:00" } },
    createdAt: "x", updatedAt: "x", lastRun: null, retries: 2, retryDelayMs: 1000, ...over,
  };
  const cat = loadCatalog();
  cat.jobs.push(j);
  saveCatalog(cat);
  return j;
}
const catJob = (id: string) => loadCatalog().jobs.find((j: any) => j.id === id);
// An --on-complete script that appends each record's runId to a file.
function counterHook(name: string) {
  const out = join(tempDir, `${name}.calls`);
  const p = join(tempDir, `${name}.sh`);
  writeFileSync(p, `#!/bin/sh\n${process.execPath} -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).runId))' >> ${out}\n`, { mode: 0o755 });
  return { path: p, calls: () => (existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean) : []) };
}

const failLine = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "no" }], stopReason: "error", errorMessage: "overloaded" } };
const okLine = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } };

// ─── policy ──────────────────────────────────────────────────────────────

test("retry policy: delay doubles per retry, capped at 1h; out-of-range catalog values are clamped; intervals never retry", () => {
  const p = retryPolicy({ retries: 5, retryDelayMs: 30_000, schedule: { kind: "daily" } });
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => retryDelayFor(p, n)), [30_000, 60_000, 120_000, 240_000, 480_000]);
  assert.equal(retryDelayFor(retryPolicy({ retries: 3, retryDelayMs: 40 * 60_000 }), 2), 3_600_000);
  assert.deepEqual(retryPolicy({ retries: 3 }), { retries: 3, delayMs: 30_000 });
  assert.deepEqual(retryPolicy({ retries: 99, retryDelayMs: 1 }), { retries: 5, delayMs: 1000 });
  assert.equal(retryPolicy({ retries: 3, schedule: { kind: "interval" } }).retries, 0);
  assert.equal(retryPolicy({}).retries, 0);
});

test("attemptRetryable: only never-spawned or adapter-approved, observed tool-free failures", () => {
  const facts = { spawned: true, toolEvidence: false, parseComplete: true, forcedDrain: false, transcriptError: false, retryAllowed: true };
  const r = (reason: string, exitCode = 1) => ({ reason, exitCode });
  assert.equal(attemptRetryable(r("exit_code"), facts), true);
  assert.equal(attemptRetryable(r("model_error"), facts), true);
  assert.equal(attemptRetryable(r("exit_code", 0), facts), false, "success");
  for (const reason of ["timeout", "idle_timeout", "killed", "terminated", "signal", "output_cap", "taskflow_failed"]) {
    assert.equal(attemptRetryable(r(reason, 124), facts), false, reason);
  }
  assert.equal(attemptRetryable(r("exit_code"), { ...facts, toolEvidence: true }), false);
  assert.equal(attemptRetryable(r("exit_code"), { ...facts, parseComplete: false }), false);
  assert.equal(attemptRetryable(r("exit_code"), { ...facts, forcedDrain: true }), false);
  assert.equal(attemptRetryable(r("exit_code"), { ...facts, transcriptError: true }), false);
  // retryAllowed comes from the adapter: false for pi slash commands, command jobs, new agents.
  assert.equal(attemptRetryable(r("exit_code"), { ...facts, retryAllowed: false }), false);
  assert.equal(attemptRetryable(r("exit_code"), { ...facts, retryAllowed: undefined }), false);
  assert.equal(attemptRetryable(r("spawn_error"), { ...facts, spawned: false, retryAllowed: false }), true);
  assert.equal(attemptRetryable(r("spawn_error"), { ...facts, spawned: false }), true);
  assert.equal(attemptRetryable(r("spawn_error"), facts), false, "a spawn_error record of a child that existed");
});

test("tool evidence is latched for the child's whole lifetime, across willRetry and later turns", () => {
  const evidence = [
    { type: "tool_execution_start", toolName: "bash" },
    { type: "tool_execution_end", toolName: "bash" },
    { type: "message_update", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "tool_use", name: "bash" }] } },
    { type: "message_end", message: { role: "assistant", content: [], stopReason: "toolUse" } },
    { type: "message_end", message: { role: "toolResult", content: [] } },
    { type: "message_start", message: { role: "tool", content: [] } },
  ];
  for (const e of evidence) {
    const rpc = createRpcLifecycle({ stdin: "ignore" }, {});
    rpc.handleLine(JSON.stringify({ type: "agent_start" }));
    rpc.handleLine(JSON.stringify(e));
    rpc.handleLine(JSON.stringify({ type: "agent_end", willRetry: true }));
    rpc.handleLine(JSON.stringify({ type: "agent_start" }));
    rpc.handleLine(JSON.stringify(failLine));
    rpc.handleLine(JSON.stringify({ type: "agent_end" }));
    assert.deepEqual(rpc.getRetryFacts(), { toolEvidence: true, parseComplete: true, retryAllowed: true }, JSON.stringify(e));
  }
  const clean = createRpcLifecycle({ stdin: "ignore" }, {});
  clean.handleLine(JSON.stringify(failLine));
  assert.deepEqual(clean.getRetryFacts(), { toolEvidence: false, parseComplete: true, retryAllowed: true });
  clean.handleLine("not json");
  assert.deepEqual(clean.getRetryFacts(), { toolEvidence: false, parseComplete: false, retryAllowed: true });
});

// ─── runJob chains ───────────────────────────────────────────────────────

test("fail -> retry -> success: distinct runIds/transcripts, slot held while waiting, one lastRun update, one callback", async () => {
  const hook = counterHook("ok");
  const j = job({ onComplete: hook.path });
  const sp = spawner([{ lines: [failLine], code: 0 }, { lines: [okLine], code: 0 }]);
  const seen: any = {};
  const clock = fakeClock(() => {
    seen.active = getActiveRun(j.id);
    seen.lastRun = catJob(j.id).lastRun;
    const out = capture();
    cmdList([], { stdout: out.stream });
    seen.list = out.text();
    seen.runsDuringWait = runs(j.id);
  });
  const res: any = await runJob(j, "external", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
  assert.equal(res.exitCode, 0);
  assert.equal(res.reason, "exit_code");
  assert.equal(res.attempt, 2);
  assert.equal(sp.count, 2);
  assert.deepEqual(clock.slept, [1000]);

  assert.equal(seen.active.state, "retrying");
  assert.equal(seen.active.attempt, 2);
  assert.equal(seen.active.maxAttempts, 3);
  assert.equal(seen.active.childPid, null);
  assert.equal(seen.lastRun, null, "lastRun untouched by a non-final attempt");
  assert.match(seen.list, new RegExp(`${j.id}\\s+yes\\s+retrying 2/3 at \\d\\d:\\d\\d`));
  assert.equal(seen.runsDuringWait.length, 1, "the failed attempt is recorded before the wait");
  assert.equal(seen.runsDuringWait[0].finalAttempt, false);

  const rs = runs(j.id);
  assert.equal(rs.length, 2);
  assert.notEqual(rs[0].runId, rs[1].runId);
  assert.equal(rs[0].chainId, rs[0].runId);
  assert.equal(rs[1].chainId, rs[0].runId);
  assert.deepEqual(rs.map((r) => [r.attempt, r.finalAttempt, r.reason]), [[1, false, "model_error"], [2, true, "exit_code"]]);
  assert.notEqual(rs[0].transcriptPath, rs[1].transcriptPath);
  assert.ok(existsSync(rs[0].transcriptPath) && existsSync(rs[1].transcriptPath));
  assert.equal(res.runId, rs[1].runId);

  const lr = catJob(j.id).lastRun;
  assert.equal(lr.exitCode, 0);
  assert.equal(lr.attempt, 2);
  assert.equal(getActiveRun(j.id), null);
  assert.equal(await res.callback, "exit 0");
  assert.deepEqual(hook.calls(), [rs[1].runId], "--on-complete fires once, for the final attempt");

  // log/show label the attempts.
  const log = capture();
  cmdLog([j.id], { stdout: log.stream });
  assert.match(log.text(), /1 \(retried\)/);
  assert.match(log.text(), /2 \(final\)/);
  const show = capture();
  cmdShow([j.id, "--run-id", rs[0].runId], { stdout: show.stream });
  assert.match(show.text(), /retries: 2 \(delay 1s/);
  assert.match(show.text(), /attempt 1 \(retried\)/);
});

test("exhaustion: N+1 attempts with doubling waits, only the last is final, one callback", async () => {
  const hook = counterHook("exh");
  const j = job({ onComplete: hook.path, retries: 3, retryDelayMs: 2000 });
  const sp = spawner([{ code: 1 }]);
  const clock = fakeClock();
  const res: any = await runJob(j, "manual", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
  assert.equal(sp.count, 4);
  assert.deepEqual(clock.slept, [2000, 4000, 8000]);
  assert.equal(res.exitCode, 1);
  assert.equal(res.attempt, 4);
  const rs = runs(j.id);
  assert.deepEqual(rs.map((r) => [r.attempt, r.finalAttempt]), [[1, false], [2, false], [3, false], [4, true]]);
  assert.equal(new Set(rs.map((r) => r.runId)).size, 4);
  assert.equal(new Set(rs.map((r) => r.chainId)).size, 1);
  assert.equal(catJob(j.id).lastRun.attempt, 4);
  await res.callback;
  assert.equal(hook.calls().length, 1);
});

test("tool evidence prevents a retry, even when it came before a willRetry", async () => {
  const j = job();
  const sp = spawner([{ lines: [
    { type: "agent_start" },
    { type: "tool_execution_start", toolName: "bash" },
    { type: "agent_end", willRetry: true },
    { type: "agent_start" },
    failLine,
    { type: "agent_end" },
  ], code: 0 }]);
  const clock = fakeClock();
  const res: any = await runJob(j, "external", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
  assert.equal(res.reason, "model_error");
  assert.equal(sp.count, 1);
  assert.deepEqual(clock.slept, []);
  assert.deepEqual(runs(j.id).map((r) => [r.attempt, r.finalAttempt]), [[1, true]]);
});

test("a malformed stdout line vetoes a retry", async () => {
  const j = job();
  const sp = spawner([{ lines: ["garbage {", failLine], code: 1 }]);
  const clock = fakeClock();
  await runJob(j, "external", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
  assert.equal(sp.count, 1);
});

test("spawn errors are retried: thrown and async (no pid), for pi and command jobs", async () => {
  for (const agent of [undefined, "command"]) {
    const j = job(agent ? { agent } : {});
    const sp = spawner([{ throws: true }, { asyncSpawnError: true }, { code: 0 }]);
    const clock = fakeClock();
    const res: any = await runJob(j, "external", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
    assert.equal(sp.count, 3, `agent ${agent}`);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(runs(j.id).map((r) => r.reason), ["spawn_error", "spawn_error", "exit_code"]);
  }
});

test("a command job that ran and failed is never retried", async () => {
  const j = job({ agent: "command" });
  const sp = spawner([{ code: 1 }, { code: 0 }]);
  const clock = fakeClock();
  const res: any = await runJob(j, "external", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
  assert.equal(res.exitCode, 1);
  assert.equal(sp.count, 1);
});

test("timeouts and signals are never retried", async () => {
  const t = job({ timeoutMs: 50 });
  const sp = spawner([{ hang: true }]);
  const res: any = await runJob(t, "external", opts({ spawnFn: sp.fn }));
  assert.equal(res.reason, "timeout");
  assert.equal(sp.count, 1);

  const s = job();
  const sp2 = spawner([{ code: null, signal: "SIGSEGV" }]);
  const res2: any = await runJob(s, "external", opts({ spawnFn: sp2.fn }));
  assert.equal(res2.reason, "signal");
  assert.equal(sp2.count, 1);
});

test("--timeout-ms is one budget for the chain: a retry whose wait would cross it is not started", async () => {
  const j = job({ timeoutMs: 5000, retryDelayMs: 3000 });
  const sp = spawner([{ code: 1 }]);
  const clock = fakeClock();
  const res: any = await runJob(j, "external", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
  // attempt 1 at t=0, retry at 3s (< 5s budget), attempt 2; the next retry would be at 3s+6s: past the budget.
  assert.equal(sp.count, 2);
  assert.deepEqual(clock.slept, [3000]);
  assert.equal(res.exitCode, 1);
  assert.deepEqual(runs(j.id).map((r) => [r.attempt, r.finalAttempt]), [[1, false], [2, true]]);
});

test("guard failures are never retried; a passing guard runs once per chain", async () => {
  const g = job({ when: "exit 3" });
  const sp = spawner([{ code: 0 }]);
  const res: any = await runJob(g, "external", opts({ spawnFn: sp.fn }));
  assert.equal(res.reason, "guard_failed");
  assert.equal(sp.count, 0);
  assert.deepEqual(runs(g.id).map((r) => [r.reason, r.chainId, r.attempt]), [["guard_failed", undefined, undefined]]);

  const counter = join(tempDir, "guard.count");
  const once = job({ when: `echo x >> ${counter}` });
  const sp2 = spawner([{ code: 1 }, { code: 0 }]);
  const clock = fakeClock();
  const res2: any = await runJob(once, "external", opts({ spawnFn: sp2.fn, now: clock.now, sleep: clock.sleep }));
  assert.equal(res2.exitCode, 0);
  assert.equal(sp2.count, 2);
  assert.equal(readFileSync(counter, "utf8"), "x\n", "guard ran once for two attempts");
});

test("a job without --retries behaves as before: one attempt, records without chain fields", async () => {
  const j = job({ retries: undefined, retryDelayMs: undefined });
  const sp = spawner([{ code: 1 }]);
  const res: any = await runJob(j, "external", opts({ spawnFn: sp.fn }));
  assert.equal(sp.count, 1);
  assert.equal("attempt" in res, false);
  const [r] = runs(j.id);
  for (const k of ["chainId", "attempt", "finalAttempt"]) assert.equal(k in r, false, k);
  assert.equal("attempt" in catJob(j.id).lastRun, false);
});

// ─── cancellation ────────────────────────────────────────────────────────

test("kill during the wait cancels the chain: terminal record for the unstarted attempt, slot released, one callback", async () => {
  const hook = counterHook("killwait");
  // timeoutMs 0: with the default 30 min budget a 1h wait would not be started.
  const j = job({ onComplete: hook.path, retryDelayMs: 3_600_000, timeoutMs: 0 });
  const sp = spawner([{ code: 1 }]);
  // Real clock: the 1h wait only ends through the kill.
  const p: Promise<any> = runJob(j, "external", opts({ spawnFn: sp.fn, retryPollMs: 10 }));
  assert.ok(await waitFor(() => getActiveRun(j.id)?.state === "retrying"));
  const chainId = getActiveRun(j.id).chainId;
  const k: any = await killActiveRun(j.id, { graceMs: 4000, pollMs: 10 });
  assert.equal(k.ok, true);
  assert.equal(k.retryCancelled, true);
  assert.equal(k.pending, undefined);
  assert.equal(k.attempt, 2);
  const res = await p;
  assert.equal(sp.count, 1);
  assert.equal(res.reason, "killed");
  assert.equal(res.exitCode, 143);
  assert.equal(res.attempt, 2);
  assert.equal(res.transcriptPath, null);
  const rs = runs(j.id);
  assert.deepEqual(rs.map((r) => [r.attempt, r.finalAttempt, r.reason]), [[1, false, "exit_code"], [2, true, "killed"]]);
  assert.match(rs[1].error, /not started/);
  assert.equal(getActiveRun(j.id), null);
  assert.equal(existsSync(killMarkerPath(j.id, chainId)), false);
  assert.equal(catJob(j.id).lastRun.reason, "killed");
  await res.callback;
  assert.deepEqual(hook.calls(), [rs[1].runId]);
});

test("kill racing the wake: the runner re-checks before spawning", async () => {
  const j = job();
  const sp = spawner([{ code: 1 }, { code: 0 }]);
  const clock = fakeClock(() => {
    const a = getActiveRun(j.id);
    // The kill lands as the wait ends: the loop sees retryAt reached.
    writeFileSync(killMarkerPath(j.id, a.chainId), JSON.stringify({ requestedAt: Date.now() }));
  });
  const res: any = await runJob(j, "external", opts({ spawnFn: sp.fn, now: clock.now, sleep: clock.sleep }));
  assert.equal(sp.count, 1, "attempt 2 never spawned");
  assert.equal(res.reason, "killed");
});

// Real stub: the first invocation fails, later ones hang until killed.
function failThenHang() {
  const dir = mkdtempSync(join(tempDir, "stub-"));
  const cnt = join(dir, "count");
  const script = join(dir, "pi");
  writeFileSync(script, `#!/bin/sh\nn=$(cat ${cnt} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${cnt}\nif [ $n -eq 1 ]; then echo boom >&2; exit 1; fi\nexec sleep 30\n`, { mode: 0o755 });
  return { script, count: () => Number(readFileSync(cnt, "utf8")) };
}

test("kill during a later attempt kills its child and ends the chain", async () => {
  const stub = failThenHang();
  const j = job({ killGraceMs: 500 });
  const clock = fakeClock();
  const p: Promise<any> = runJob(j, "manual", opts({ executable: stub.script, now: clock.now, sleep: clock.sleep }));
  assert.ok(await waitFor(() => { const a = getActiveRun(j.id); return a?.attempt === 2 && Number.isInteger(a?.childPid); }));
  const pid = getActiveRun(j.id).childPid;
  const k: any = await killActiveRun(j.id, { graceMs: 2000, pollMs: 20 });
  assert.equal(k.ok, true);
  assert.equal(k.pid, pid);
  const res = await p;
  assert.equal(res.reason, "killed");
  assert.equal(res.attempt, 2);
  assert.ok(!alive(pid));
  assert.equal(stub.count(), 2);
  assert.deepEqual(runs(j.id).map((r) => [r.attempt, r.finalAttempt, r.reason]), [[1, false, "exit_code"], [2, true, "killed"]]);
});

test("kill during the first attempt is never retried", async () => {
  const dir = mkdtempSync(join(tempDir, "stub-"));
  const script = join(dir, "pi");
  writeFileSync(script, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const j = job({ killGraceMs: 500 });
  const clock = fakeClock();
  const p: Promise<any> = runJob(j, "manual", opts({ executable: script, now: clock.now, sleep: clock.sleep }));
  assert.ok(await waitFor(() => Number.isInteger(getActiveRun(j.id)?.childPid)));
  await killActiveRun(j.id, { graceMs: 2000, pollMs: 20 });
  const res = await p;
  assert.equal(res.reason, "killed");
  assert.deepEqual(clock.slept, []);
  assert.equal(runs(j.id).length, 1);
});

// ─── registry ────────────────────────────────────────────────────────────

test("a retrying record is live while its runner is; a dead waiter is reaped once as orphaned, nothing replayed", () => {
  const id = "waiter";
  const base = { jobId: id, runId: "bbbb0002", chainId: "aaaa0001", childPid: null, childStart: null,
    state: "retrying", attempt: 2, maxAttempts: 3, retryAt: new Date(Date.now() + 60_000).toISOString(), startedAt: new Date().toISOString() };
  writeActiveRun(id, { ...base, pid: process.pid, pidStart: processStart(process.pid) });
  assert.equal(getActiveRun(id)?.state, "retrying", "live runner, no child: still active");
  assert.match(activeStatus(getActiveRun(id)), /^retrying 2\/3 at \d\d:\d\d$/);

  // A recycled runner pid (start time differs) or a dead one: reaped.
  writeActiveRun(id, { ...base, pid: process.pid, pidStart: "Thu Jan  1 00:00:00 1970" });
  assert.equal(getActiveRun(id), null);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeActiveRun(id, { ...base, pid: dead, pidStart: null });
  assert.equal(getActiveRun(id), null);
  assert.equal(getActiveRun(id), null);
  assert.equal(existsSync(activeRunPath(id)), false);
  const rs = runs(id);
  assert.equal(rs.length, 2, "one orphaned record per dead record, logged once");
  for (const r of rs) {
    assert.equal(r.reason, "orphaned");
    assert.equal(r.chainId, "aaaa0001");
    assert.equal(r.attempt, 2);
    assert.equal(r.finalAttempt, true);
    assert.match(r.error, /retry wait; attempt 2 was not started/);
  }
});

test("doctor treats a retrying job as running, not overdue", () => {
  const now = new Date(2026, 5, 10, 12, 0);
  const j = {
    id: "doc-retry", prompt: "p", cwd: "/tmp", schedule: { kind: "daily", value: { time: "09:00" } }, enabled: true,
    nodePath: process.execPath, piPath: null, agent: "command", createdAt: "x", updatedAt: "x",
    registration: { backend: "fake", fingerprint: "abc", registeredAt: new Date(now.getTime() - 3 * 86400_000).toISOString() },
    lastRun: { startedAt: new Date(2026, 5, 9, 9, 0, 1).toISOString(), finishedAt: new Date(2026, 5, 9, 9, 1).toISOString(), exitCode: 0 },
  };
  const backend = { name: "fake", status: () => ({ registered: true, loaded: true, fingerprint: "abc", paths: { nodePath: process.execPath, cliPath: process.execPath, cwd: "/tmp" } }) };
  assert.equal(diagnoseJob(j, { backend, now }).status, "overdue", "precondition");
  writeActiveRun(j.id, { jobId: j.id, runId: "r2", chainId: "r1", pid: process.pid, pidStart: processStart(process.pid),
    childPid: null, state: "retrying", attempt: 2, maxAttempts: 2, retryAt: new Date().toISOString() });
  const r = diagnoseJob(j, { backend, now });
  assert.equal(r.running, true);
  assert.equal(r.status, "ok");
});

// ─── cmdRun ──────────────────────────────────────────────────────────────

test("manual `run` returns the chain's final exit code", async () => {
  const j = job({ piPath: "/usr/bin/true", nodePath: process.execPath });
  const clock = fakeClock();
  const ok = spawner([{ code: 1 }, { code: 0 }]);
  assert.equal(await cmdRun([j.id, "--manual"], { stdout: quiet as any, stderr: quiet as any, runOptions: { spawnFn: ok.fn, now: clock.now, sleep: clock.sleep, retryPollMs: 1e9 } }), 0);
  assert.equal(ok.count, 2);
  const bad = spawner([{ code: 7 }]);
  assert.equal(await cmdRun([j.id, "--manual"], { stdout: quiet as any, stderr: quiet as any, runOptions: { spawnFn: bad.fn, now: clock.now, sleep: clock.sleep, retryPollMs: 1e9 } }), 7);
  assert.equal(bad.count, 3);
});

test("an external `once` fire is consumed exactly once across its attempts and unregistered after the last", async () => {
  const stubs = mkdtempSync(join(tempDir, "once-"));
  const launchctl = join(stubs, "launchctl");
  const calls = join(stubs, "launchctl.log");
  writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> ${calls}\nexit 0\n`, { mode: 0o755 });
  const saved = { b: process.env.PI_TICK_BACKEND, l: process.env.PI_TICK_LAUNCHCTL, pl: process.env.PI_TICK_PLIST_DIR };
  process.env.PI_TICK_BACKEND = "launchd";
  process.env.PI_TICK_LAUNCHCTL = launchctl;
  process.env.PI_TICK_PLIST_DIR = join(stubs, "agents");
  mkdirSync(process.env.PI_TICK_PLIST_DIR, { recursive: true });
  try {
    const at = new Date(Math.floor((Date.now() - 60_000) / 60_000) * 60_000).toISOString();
    const j = job({ schedule: { kind: "once", value: { at } }, onceConsumedAt: null, piPath: "/usr/bin/true", nodePath: process.execPath });
    const bootoutsDuringWait: boolean[] = [];
    const clock = fakeClock(() => {
      bootoutsDuringWait.push(existsSync(calls) && /bootout/.test(readFileSync(calls, "utf8")));
    });
    const sp = spawner([{ code: 1 }, { code: 0 }]);
    const runOptions = { spawnFn: sp.fn, now: clock.now, sleep: clock.sleep, retryPollMs: 1e9 };
    assert.equal(await cmdRun([j.id], { stdout: quiet as any, stderr: quiet as any, runOptions }), 0);
    assert.equal(sp.count, 2);
    assert.deepEqual(bootoutsDuringWait, [false], "not unregistered while waiting");
    const consumed = catJob(j.id);
    assert.equal(consumed.enabled, false);
    assert.match(consumed.onceConsumedAt, /^20/);
    assert.match(readFileSync(calls, "utf8"), /bootout/);
    // A second fire of the stale entry runs nothing.
    assert.equal(await cmdRun([j.id], { stdout: quiet as any, stderr: quiet as any, runOptions }), 0);
    assert.equal(sp.count, 2);
    assert.equal(runs(j.id).length, 2);
  } finally {
    for (const [k, v] of [["PI_TICK_BACKEND", saved.b], ["PI_TICK_LAUNCHCTL", saved.l], ["PI_TICK_PLIST_DIR", saved.pl]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// ─── add validation ──────────────────────────────────────────────────────

test("add: --retries/--retry-delay validation and persistence", async () => {
  const base = { prompt: "p", cwd: tmpdir(), scheduleKind: "daily", scheduleOpts: { time: "09:00" } };
  let n = 0;
  const mk = (extra: Record<string, unknown>): Promise<any> => createTick({ ...base, jobId: `v${++n}`, ...extra }, { stdout: quiet as any });
  for (const retries of ["abc", "1.5", "6", "-1", "", true, "1e1", " 2"]) {
    await assert.rejects(mk({ retries }), /--retries/, `retries ${JSON.stringify(retries)}`);
  }
  for (const retryDelay of ["0s", "500ms", "2h", "61m", "1.5s", "30", "", true, "3601s"]) {
    await assert.rejects(mk({ retries: "2", retryDelay }), /--retry-delay/, `delay ${JSON.stringify(retryDelay)}`);
  }
  await assert.rejects(mk({ retryDelay: "30s" }), /--retry-delay requires --retries/);
  await assert.rejects(mk({ retries: "0", retryDelay: "30s" }), /--retry-delay requires --retries/);
  const interval = { scheduleKind: "interval", scheduleOpts: { minutes: 5, seconds: 0 } };
  await assert.rejects(mk({ ...interval, retries: "2" }), /only supported for daily, weekly, once/);
  await assert.rejects(mk({ ...interval, retries: "0" }), /only supported/);
  await assert.rejects(mk({ scheduleKind: "interval", scheduleOpts: { minutes: 5, seconds: 0, offsetMinutes: 1, offsetSeconds: 0 }, retries: "1" }), /only supported/);

  const a = await mk({ retries: "3", retryDelay: "2m" });
  assert.equal(a.retries, 3);
  assert.equal(a.retryDelayMs, 120_000);
  const b = await mk({ retries: "5" });
  assert.equal(b.retries, 5);
  assert.equal("retryDelayMs" in b, false);
  const c = await mk({ retries: "0" });
  assert.equal("retries" in c, false);
  const w = await mk({ scheduleKind: "weekly", scheduleOpts: { time: "09:00", days: "mon" }, retries: "1", retryDelay: "1h" });
  assert.equal(w.retryDelayMs, 3_600_000);

  // CLI path.
  assert.equal(await cmdAdd(["cli-retry", "--prompt", "p", "--cwd", tmpdir(), "--kind", "daily", "--time", "09:00", "--retries", "2", "--retry-delay", "45s"], { stdout: quiet as any }), 0);
  const saved = catJob("cli-retry");
  assert.equal(saved.retries, 2);
  assert.equal(saved.retryDelayMs, 45_000);
  await assert.rejects(cmdAdd(["cli-bad", "--prompt", "p", "--cwd", tmpdir(), "--kind", "daily", "--time", "09:00", "--retries"], { stdout: quiet as any }), /--retries/);
});

test("add: tick_create's typed params cannot set retries (CLI-only)", () => {
  const src = readFileSync(new URL("../extensions/tick/index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /retries|retryDelay|retry-delay/i);
});

test("no kill markers are left behind", () => {
  const dir = join(tempDir, "active");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".kill")) : [];
  assert.deepEqual(files, []);
});
