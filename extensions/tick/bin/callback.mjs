// callback.mjs — the optional `--on-complete <executable>` hook of a job, and
// the global `config set on-failure <executable>` hook, which runs the same way
// but only after a failed run (see startHooks in runner.mjs). After a run
// is recorded (runs.jsonl + job.lastRun) and the run is no longer active,
// the executable is spawned in the job's cwd with the run record as one JSON
// line on stdin. Its stdout/stderr are appended to
// <logsDir>/<jobId>.callback.log, which pruneLogs ages out and rotates like
// the scheduler logs. A callback never retries the job or changes its
// recorded outcome; it is killed (with its process group) after
// CALLBACK_TIMEOUT_MS, or when `signal` aborts (the runner is being
// terminated). When the job has a `--when` guard that passed, its
// stdout is in the callback's environment as PI_TICK_WHEN_STDOUT. For a
// worktree-isolated job (`--isolate worktree`) the record carries `branch` and
// `diffstat`, and PI_TICK_WORKTREE (already removed by then) and
// PI_TICK_SOURCE_CWD are set.
//
// CLI-only (`pi-tick add --on-complete`, `pi-tick config`): the tick_create
// tool has no field for either, so a model cannot make pi-tick run an arbitrary executable.
import { spawn } from "node:child_process";
import { openSync, closeSync, writeSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const CALLBACK_TIMEOUT_MS = 30_000;

export function callbackLogPath(logsDir, jobId) {
  return join(logsDir, `${jobId}.callback.log`);
}

// Resolves once the callback has exited, failed to start, timed out, or was
// aborted. Never rejects.
export function runCallback(job, record, { executable = job.onComplete, label = "on-complete", logsDir, stderr = process.stderr, timeoutMs = CALLBACK_TIMEOUT_MS, spawnFn = spawn, whenStdout = null, extraEnv = {}, signal = null } = {}) {
  if (!executable || !logsDir) return Promise.resolve(null);
  const logPath = callbackLogPath(logsDir, job.id);
  let fd;
  try {
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    fd = openSync(logPath, "a", 0o600);
    writeSync(fd, `--- ${new Date().toISOString()} run ${record.runId} (${record.reason}, exit ${record.exitCode})\n`);
  } catch (err) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
    stderr.write(`pi-tick: ${label} log: ${err.message}\n`);
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let child;
    try {
      const env = { ...process.env };
      delete env.PI_TICK_WHEN_STDOUT;
      delete env.PI_TICK_WORKTREE;
      delete env.PI_TICK_SOURCE_CWD;
      if (whenStdout !== null) env.PI_TICK_WHEN_STDOUT = whenStdout;
      Object.assign(env, extraEnv);
      child = spawnFn(executable, [], { cwd: job.cwd, env, detached: true, stdio: ["pipe", fd, fd] });
    } catch (err) {
      try { writeSync(fd, `${label}: ${err.message}\n`); } catch { /* ignore */ }
      closeSync(fd);
      stderr.write(`pi-tick: ${label}: ${err.message}\n`);
      resolve(err.message);
      return;
    }
    let finished = false;
    const finish = (status) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try { writeSync(fd, `${label}: ${status}\n`); } catch { /* ignore */ }
      try { closeSync(fd); } catch { /* ignore */ }
      resolve(status);
    };
    const kill = (status) => {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      finish(status);
    };
    const onAbort = () => kill("terminated");
    const timer = setTimeout(() => kill("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort);
    child.stdin?.on("error", () => {});
    child.on("error", (err) => finish(err.message));
    child.on("exit", (code, sig) => finish(sig ? `killed by ${sig}` : `exit ${code}`));
    child.stdin?.end(JSON.stringify(record) + "\n");
  });
}
