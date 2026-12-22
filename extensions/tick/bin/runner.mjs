import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync, readdirSync, unlinkSync, renameSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
  appendJsonl, ensureFileMode, safeTimestamp,
  withCatalogLock, loadCatalog, saveCatalog, findJob,
  TRANSCRIPT_FINAL_TEXT_PREVIEW, TRANSCRIPT_PRUNE_THROTTLE_MS,
  RUNTIME_DEFAULTS,
} from "./catalog.mjs";
import { writeActiveRun, transitionActiveRun, clearActiveRun, readKillRequest, processStart } from "./run-registry.mjs";
import { retryPolicy, retryDelayFor, attemptRetryable } from "./retry.mjs";
import { runsFile, JOB_LOG_FILES } from "./paths.mjs";
import { transcriptStartMs } from "./format.mjs";
import { agentAdapter } from "./agents/index.mjs";
import { runCallback } from "./callback.mjs";
import { runGuard } from "./guard.mjs";
import {
  ISOLATE_WORKTREE, worktreeRoot, worktreeRootCandidates, setupTimeoutSeconds, WORKTREE_RETENTION_DAYS,
  createWorktree, snapshotUntracked, finalizeWorktree, removeWorktree, cleanupWorktreeLeftovers,
  markWorktreeKept,
} from "./worktree.mjs";

export const TRANSCRIPT_RETENTION_DAYS = 7;
export const TRANSCRIPT_MAX_BYTES_PER_JOB = 500 * 1024 * 1024;
// Non-numeric / negative values fall back to the default. 0 is valid (prune
// every log except one touched recently; see LOG_CURRENT_GRACE_MS).
export function parseRetentionDays(raw, dflt) {
  if (raw === undefined || !/^\s*\d+(\.\d+)?\s*$/.test(raw)) return dflt;
  return Number(raw);
}
export const LOG_RETENTION_DAYS = parseRetentionDays(process.env.PI_TICK_LOG_RETENTION_DAYS, 7);
// A log modified this recently is never age-pruned: with a retention of 0 the
// run that is finishing right now would otherwise delete its own log.
export const LOG_CURRENT_GRACE_MS = 60 * 60 * 1000;
export const LOG_MAX_BYTES_PER_FILE = parseInt(process.env.PI_TICK_LOG_MAX_BYTES || `${50 * 1024 * 1024}`, 10);

export function pruneTranscripts(jobId, transcriptsDir, { now = Date.now(), stderr, maxBytes = TRANSCRIPT_MAX_BYTES_PER_JOB, keep = [] } = {}) {
  const dir = join(transcriptsDir, jobId);
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const full = join(dir, f);
      try {
        const st = statSync(full);
        return { path: full, mtime: st.mtime, size: st.size };
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const ageCutoff = now - TRANSCRIPT_RETENTION_DAYS * 86400_000;
  for (const e of entries) {
    if (e.mtime.getTime() < ageCutoff) {
      try { unlinkSync(e.path); } catch (err) {
        stderr?.write(`pi-tick: prune: ${err.message}\n`);
      }
    }
  }

  const remaining = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const full = join(dir, f);
      try {
        const st = statSync(full);
        return { name: f, path: full, mtime: st.mtime, size: st.size };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    // Oldest first by the start time in the filename (mtime as fallback).
    .sort((a, b) => (transcriptStartMs(a.name, a.mtime.getTime()) - transcriptStartMs(b.name, b.mtime.getTime()))
      || (a.mtime.getTime() - b.mtime.getTime()));

  // Never delete the newest transcript (the run that was just recorded; it
  // may alone exceed the cap) or any path in `keep` (e.g. job.lastRun's).
  const protectedPaths = new Set(keep);
  if (remaining.length > 0) protectedPaths.add(remaining[remaining.length - 1].path);

  let total = remaining.reduce((s, e) => s + e.size, 0);
  for (const e of remaining) {
    if (total <= maxBytes) break;
    if (protectedPaths.has(e.path)) continue;
    try {
      unlinkSync(e.path);
      total -= e.size;
    } catch (err) {
      stderr?.write(`pi-tick: prune: ${err.message}\n`);
    }
  }
}

export function pruneLogs(jobId, logsDir, { now = Date.now(), stderr, retentionDays = LOG_RETENTION_DAYS } = {}) {
  const ageCutoff = now - retentionDays * 86400_000;
  const maxBytes = Number.isSafeInteger(LOG_MAX_BYTES_PER_FILE) ? LOG_MAX_BYTES_PER_FILE : 50 * 1024 * 1024;
  for (const suffix of JOB_LOG_FILES) {
    const p = join(logsDir, `${jobId}${suffix}`);
    try {
      const st = statSync(p);
      if (st.mtime.getTime() < ageCutoff && st.mtime.getTime() < now - LOG_CURRENT_GRACE_MS) {
        unlinkSync(p);
      } else if (st.size > maxBytes && !suffix.endsWith(".1")) {
        renameSync(p, `${p}.1`);
      }
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      stderr?.write(`pi-tick: prune logs: ${err.message}\n`);
    }
  }
}

const NAMED_ERROR_RE = /^\s*(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|EvalError|URIError|AssertionError|SystemError)\s*:/;

export function extractStderrSignature(stderrBuf) {
  if (!stderrBuf) return null;
  const lines = stderrBuf.split("\n");
  // Named-error match stays top-down: it's unambiguous, so the first
  // Error:/TypeError:/etc. line found is the signature regardless of
  // position.
  for (const line of lines) {
    if (NAMED_ERROR_RE.test(line)) return line.trim();
  }
  // Fallback: scan bottom-up. Node prints ExperimentalWarning and similar
  // startup notices at the TOP of stderr before the actual crash; a
  // top-down fallback scan picked up the warning and masked the real
  // failure (issue #51). The actual exception/throw is always at or near
  // the end of the buffer. A line that names the failure ("error", "No API
  // key") wins over a trailing usage/docs-path line (issue #83).
  const meaningful = lines.map((l) => l.trim()).filter((l) => !/^at\s/.test(l) && /\b(?:error|no api key)\b/i.test(l));
  if (meaningful.length > 0) return meaningful[meaningful.length - 1];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^\s*at\s/.test(line)) continue;
    if (!/[a-zA-Z0-9]/.test(trimmed)) continue;
    return trimmed;
  }
  return null;
}

// Only meaningful for jobs whose prompt is a taskflow prompt (the caller
// checks); requires a real failure structure — a "Taskflow ... failed" header
// line or an explicit Failed at:/Reason:/Error: line — not just the words.
export function extractTaskflowFailure(text) {
  if (!text || !/taskflow/i.test(text) || !/failed/i.test(text)) return null;
  const error = text.match(/^\s*(?:[-*]\s*)?(?:error|reason|cause):\s*(.+)$/im)?.[1]?.trim();
  const failedAt = text.match(/^\s*(?:[-*]\s*)?(?:failed at|halted at):\s*`?([^`\n]+)`?/im)?.[1]?.trim();
  const header = /^[\s#*_>-]*taskflow\b[^\n]*\bfailed\b/im.test(text);
  if (!error && !failedAt && !header) return null;
  return error || (failedAt ? `taskflow failed at ${failedAt}` : "taskflow failed");
}

// ─── Phase: run controls (wall/idle/output-cap timers + kill escalation) ──
// Encapsulates the kill-reason bookkeeping and the SIGTERM→SIGKILL
// escalation so the rest of runJob only ever calls killChild(reason) /
// resetIdleTimer() / getKillReason() — the timer trio (issue: these three
// timers used to live inline, interleaved with the RPC and streaming code).
// Node clamps setTimeout delays above 2^31-1 ms to 1 ms (TimeoutOverflowWarning),
// which would fire a timer almost immediately. Validation rejects such values
// on the way in, but a legacy catalog entry may still hold one, so every delay
// is clamped here: an absurdly long limit behaves as "~24.8 days" rather than
// "1 ms". (Clamp rather than disable: the user asked for a limit.)
const MAX_TIMER_MS = 2147483647;

// After the child process exits, how long to keep reading its stdout/stderr
// before giving up on them (a descendant may hold the pipes open) — issue #26.
export const STREAM_DRAIN_MS = 2000;
// Longest stdout line (UTF-16 chars) parsed as an event. pi's agent_end /
// message_end events carry the whole conversation and can exceed 1MB.
const MAX_LINE_CHARS = 64 * 1024 * 1024;
const clampDelay = (ms) => Math.min(ms, MAX_TIMER_MS);

function createRunControls(child, { timeoutMs, idleTimeoutMs, killGraceMs }) {
  let killed = false;
  let killReason = null;
  let escalationTimer = null;
  let idleTimer = null;
  let wallTimer = null;
  let exited = false;

  // Signal the child's whole process group (it's spawned detached, so its
  // pid doubles as its process-group id) so any descendants IT spawned die
  // too (issue #47) — not just the immediate pi process. Always also
  // signals child.kill directly: harmless if the group signal already hit
  // the same pid, and it's the only thing that works against the mocked
  // children used in tests (no real OS pid to form a group from).
  const signalChildTree = (sig) => {
    if (Number.isInteger(child.pid)) {
      try { process.kill(-child.pid, sig); } catch { /* no such group */ }
    }
    try { child.kill(sig); } catch { /* already dead */ }
  };

  const killChild = (reason) => {
    if (killed || exited) return;
    killed = true;
    killReason = reason;
    // Arm the escalation timer BEFORE signalling: a child that closes
    // synchronously inside the signal call runs clearAll(), which must see
    // (and clear) this timer or it fires later and re-signals a dead child.
    escalationTimer = setTimeout(() => signalChildTree("SIGKILL"), clampDelay(killGraceMs));
    signalChildTree("SIGTERM");
  };

  const clearIdleTimer = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };

  const resetIdleTimer = () => {
    if (idleTimeoutMs <= 0 || exited) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => killChild("idle_timeout"), clampDelay(idleTimeoutMs));
  };

  const armWallTimer = () => {
    if (timeoutMs <= 0) return;
    wallTimer = setTimeout(() => killChild("timeout"), clampDelay(timeoutMs));
  };

  const clearAll = () => {
    if (wallTimer) clearTimeout(wallTimer);
    clearIdleTimer();
    if (escalationTimer) clearTimeout(escalationTimer);
  };

  // The child process has exited: the wall/idle limits no longer apply (a
  // run that already finished must not be relabelled `timeout` while a
  // lingering descendant keeps a pipe open). The SIGKILL escalation stays
  // armed so descendants that ignored SIGTERM still get killed. Late output
  // from such a descendant must not re-arm the idle timer or trip the output
  // cap either, hence `exited`.
  const onChildExit = () => {
    exited = true;
    if (wallTimer) { clearTimeout(wallTimer); wallTimer = null; }
    clearIdleTimer();
  };

  // Last-resort SIGKILL of the whole group, used at finalization when the run
  // was killed/timed out so a TERM-ignoring descendant can't outlive it.
  const forceKillGroup = () => signalChildTree("SIGKILL");

  return { killChild, resetIdleTimer, armWallTimer, clearAll, onChildExit, forceKillGroup, getKillReason: () => killReason };
}

// Issue #56 — chunk.toString("utf8") + char-count slicing had two bugs: a
// multi-byte UTF-8 character straddling a chunk boundary corrupted into
// U+FFFD, and capping by character count on a multi-byte string wrote more
// bytes than maxOutputBytes allows (the cap is a byte cap). `budget` is a
// shared mutable byte counter across stdout+stderr (the cap is combined,
// not per-stream) — capped on the raw buffer via chunk.subarray (byte-
// accurate); decoder.end() flushes on a cap so a partial multi-byte
// character isn't silently dropped.
function decodeWithCap(chunk, decoder, budget, maxOutputBytes) {
  let toDecode = chunk;
  let capped = false;
  if (maxOutputBytes > 0 && budget.bytes + chunk.length > maxOutputBytes) {
    const room = Math.max(0, maxOutputBytes - budget.bytes);
    toDecode = chunk.subarray(0, room);
    budget.bytes = maxOutputBytes;
    capped = true;
  } else {
    budget.bytes += chunk.length;
  }
  const text = capped ? decoder.write(toDecode) + decoder.end() : decoder.write(toDecode);
  return { text, capped };
}

// ─── Phase: run record ──────────────────────────────────────────────────
// Pure: classify how the run ended (spawn error, kill, signal, transcript
// write failure, taskflow failure, clean exit, or a failed exit) and shape
// the record written to runs.jsonl / job.lastRun.
function buildRunRecord({
  runId, jobId, triggerKind, startedAt, finishedAt,
  code, signal, spawnErr, killReason, transcriptWriteError,
  stderrBuf, finalText, finalError, effectiveModel,
  transcriptPath, transcriptBytes, agent = "pi", taskflow = false, usage = null, errorFromFinalText = false,
  finalErrorAuthoritative = false,
}) {
  let exitCode = typeof code === "number" ? code : 1;
  let error = null;
  let reason;

  if (spawnErr) {
    exitCode = 1;
    reason = "spawn_error";
    error = `spawn failed: ${spawnErr.message}`;
  } else if (killReason) {
    // "killed" = `pi-tick kill` (user-requested); "terminated" = the runner
    // process itself received SIGTERM/SIGINT; the rest are runner-imposed
    // limits. Exit code is 124 for limits, 143 (SIGTERM convention) for
    // kills and terminations.
    exitCode = killReason === "killed" || killReason === "terminated" ? 143 : 124;
    reason = killReason;
    error = killReason;
  } else if (transcriptWriteError) {
    exitCode = 1;
    reason = "exit_code";
    error = `transcript write failed: ${transcriptWriteError.message}`;
  } else if (signal) {
    reason = "signal";
    error = `killed by ${signal}`;
  } else if (exitCode === 0 && finalError) {
    // pi exits 0 even when the model call itself failed (issue #13).
    exitCode = 1;
    reason = "model_error";
    error = finalError.slice(0, 200);
  } else if (exitCode === 0) {
    // Taskflow failures are reported in the agent's final text (adapter.classify
    // says which jobs are taskflows).
    const taskflowFailure = taskflow ? extractTaskflowFailure(finalText) : null;
    if (taskflowFailure) {
      exitCode = 1;
      reason = "taskflow_failed";
      error = taskflowFailure.slice(0, 200);
    } else {
      reason = "exit_code";
    }
  } else if (finalErrorAuthoritative && finalError) {
    // The agent's own outcome report (claude's result event) says why it
    // failed; its stderr holds only diagnostics.
    reason = "model_error";
    error = finalError.slice(0, 200);
  } else {
    reason = "exit_code";
    const sig = extractStderrSignature(stderrBuf);
    // Command jobs often report failures on stdout; fall back to its last line.
    const fallback = stderrBuf.trim().split("\n").pop() || (errorFromFinalText ? finalText : "") || "";
    error = (sig || fallback).slice(0, 200) || null;
  }

  const record = {
    runId, jobId, triggerKind, startedAt, finishedAt, exitCode, reason, error, model: effectiveModel,
  };
  if (agent !== "pi") record.agent = agent;
  if (usage) record.tokens = { input: usage.input, output: usage.output };
  if (usage && Number.isFinite(usage.cost)) record.costUsd = usage.cost;
  if (transcriptPath) {
    record.transcriptPath = transcriptPath;
    if (transcriptBytes != null) record.transcriptBytes = transcriptBytes;
  }
  if (finalText) {
    record.finalTextPreview = finalText.length > TRANSCRIPT_FINAL_TEXT_PREVIEW
      ? finalText.slice(0, TRANSCRIPT_FINAL_TEXT_PREVIEW) + "…"
      : finalText;
  }
  return record;
}

// runJob's result carries the --on-complete callback's promise as a
// non-enumerable `callback` (resolves to its status, or null when the job
// has none). runJob itself does not wait for it; a caller that is about to
// exit (cmdRun) must.
function withCallback(result, callback) {
  Object.defineProperty(result, "callback", { value: callback, enumerable: false });
  return result;
}

// ─── Phase: catalog bookkeeping + prune trigger ────────────────────────
// Called by finishRun only, i.e. once per runJob with the final record.
// Records the run on job.lastRun under the catalog lock, then — throttled
// per-job via lastPrunedAt (TRANSCRIPT_PRUNE_THROTTLE_MS) so high-frequency
// jobs don't pay the readdirSync/statSync cost every run — sweeps stale
// transcripts/logs for this job.
async function updateLastRunAndPrune(jobId, record, { transcriptPath, finishedAt, transcriptsDir, logsDir, stderr, configWorktreeRoot = null }) {
  let pruneOk = false;
  let j = null;
  try {
    await withCatalogLock(async () => {
      const cat = loadCatalog();
      j = findJob(cat, jobId);
      if (j) {
        if (record.reason === "skipped") {
          // A guard skip is a fire, but must not replace lastRun: it would
          // mask a previous failure. doctor/list read lastSkippedAt too.
          j.lastSkippedAt = record.startedAt;
        } else {
          j.lastRun = {
            startedAt: record.startedAt,
            finishedAt: record.finishedAt,
            exitCode: record.exitCode,
            reason: record.reason,
            error: record.error,
          };
          if (transcriptPath) j.lastRun.transcriptPath = transcriptPath;
          if (record.tokens) j.lastRun.tokens = record.tokens;
          if (record.costUsd != null) j.lastRun.costUsd = record.costUsd;
          if (record.agent) j.lastRun.agent = record.agent;
          if (record.branch) j.lastRun.branch = record.branch;
          // Only a retry chain's final record gets here; say which attempt it was.
          if (record.attempt > 1) j.lastRun.attempt = record.attempt;
          if (record.finalTextPreview) j.lastRun.finalTextPreview = record.finalTextPreview;
        }
        j.updatedAt = finishedAt;

        const nowMs = Date.now();
        const lastPrunedMs = j.lastPrunedAt && Number.isFinite(Date.parse(j.lastPrunedAt))
          ? Date.parse(j.lastPrunedAt) : 0;
        if (nowMs - lastPrunedMs >= TRANSCRIPT_PRUNE_THROTTLE_MS) {
          j.lastPrunedAt = new Date(nowMs).toISOString();
          pruneOk = true;
        }

        saveCatalog(cat);
      }
    });
    if (!j || pruneOk) {
      const pruneNowMs = Date.now();
      try { pruneTranscripts(jobId, transcriptsDir, { now: pruneNowMs, stderr }); } catch (err) {
        stderr.write(`pi-tick: prune failed: ${err.message}\n`);
      }
      try { pruneLogs(jobId, logsDir, { now: pruneNowMs, stderr }); } catch (err) {
        stderr.write(`pi-tick: prune logs failed: ${err.message}\n`);
      }
      // Worktrees are removed right after each run; only a crashed run leaves
      // one behind. `tick/*` branches are never pruned.
      if (j && j.isolate === ISOLATE_WORKTREE) {
        try {
          cleanupWorktreeLeftovers(j, worktreeRootCandidates(j, configWorktreeRoot), {
            olderThanMs: WORKTREE_RETENTION_DAYS * 86400_000, now: pruneNowMs, stderr,
          });
        } catch (err) {
          stderr.write(`pi-tick: prune worktrees failed: ${err.message}\n`);
        }
      }
    }
  } catch (err) {
    stderr.write(`pi-tick: lastRun update failed: ${err && err.message ? err.message : err}\n`);
  }
}

function appendRunRecord(record) {
  try { appendJsonl(runsFile(), record); } catch { /* best effort */ }
  try { ensureFileMode(runsFile(), 0o600); } catch { /* best effort */ }
}

// ─── Phase: completion (the one finalizer) ──────────────────────────────
// Every runJob ends here exactly once, whatever ended it: a guard skip or
// failure, a worktree/setup failure, the last agent attempt, or a retry wait
// that was cancelled. `record` is the run's FINAL record (a retry chain's
// earlier, non-final attempts are only appended to runs.jsonl). In order:
//   1. worktree isolation is finalized (branch + removal), once per chain;
//   2. the record is appended to runs.jsonl;
//   3. job.lastRun is updated (job.lastSkippedAt for a guard skip);
//   4. the job's slot is released (`ownerId` owns the active record);
//   5. the hooks start (startHooks): --on-complete, and the global on-failure
//      hook when the run failed.
// The slot is released only after lastRun is current, so the job is never
// "not running" with a stale lastRun; the hooks start last so a slow
// one cannot hold the slot or delay `pi-tick kill`/concurrency checks.
async function finishRun(job, record, { ownerId, iso = null, transcriptPath = null, transcriptBytes = null, options, hooks = {} }) {
  const { transcriptsDir, logsDir, stderr = process.stderr, worktreeDir } = options;
  // Retry-chain fields only on a chain's records: a job without --retries
  // writes exactly the record it always did (no chainId = attempt 1, final).
  if (record.chainId) record.finalAttempt = true;
  // Commit what the agent left to a branch and remove the worktree before
  // the record is written, so the record (and --on-complete) carry it. The
  // branch is named after this final record's runId (tick/<id>/<runId>), as
  // for any run; a retry chain's worktree directory keeps its first runId.
  if (iso) await finalizeIsolation(job, iso, record, { runId: record.runId, stderr });
  appendRunRecord(record);
  await updateLastRunAndPrune(job.id, record, {
    transcriptPath, finishedAt: record.finishedAt, transcriptsDir, logsDir, stderr, configWorktreeRoot: worktreeDir ?? null,
  });
  clearActiveRun(job.id, ownerId);
  return withCallback({
    exitCode: record.exitCode, reason: record.reason, error: record.error,
    startedAt: record.startedAt, finishedAt: record.finishedAt, runId: record.runId,
    transcriptPath, transcriptBytes, tokens: record.tokens, finalTextPreview: record.finalTextPreview,
    ...(record.costUsd != null ? { costUsd: record.costUsd } : {}),
    ...(record.chainId ? { attempt: record.attempt } : {}),
    ...(record.isolate ? { branch: record.branch ?? null, diffstat: record.diffstat ?? null } : {}),
  }, startHooks(job, record, options, hooks));
}

// Starts the job's --on-complete and, for a failed run, the global on-failure
// hook (`config set on-failure`), side by side. Resolves to the --on-complete
// status once both have ended. A guard outcome gets no --on-complete (no agent
// ran, nothing to hand over), but a broken guard is a failure.
function startHooks(job, record, { logsDir, stderr = process.stderr, onFailure = null }, { onComplete = true, whenStdout = null, extraEnv = {} }) {
  const common = { logsDir, stderr, whenStdout, extraEnv };
  return Promise.all([
    onComplete ? runLiveCallback(job, record, common) : null,
    onFailure && record.exitCode !== 0 ? runLiveCallback(job, record, { ...common, executable: onFailure, label: "on-failure" }) : null,
  ]).then(([status]) => status);
}

// runCallback as a live run: the callback is detached and its time limit is a
// timer in this process, so if a signal took the runner down by the default
// action the callback would be left running with no limit.
function runLiveCallback(job, record, options) {
  const abort = new AbortController();
  const finished = runCallback(job, record, { ...options, signal: abort.signal });
  const handle = { terminate: () => abort.abort(), finished };
  liveRuns.add(handle);
  syncSignalHandlers();
  return finished.finally(() => {
    liveRuns.delete(handle);
    syncSignalHandlers();
  });
}

// Records a run that ended before any agent was spawned (guard skip/failure,
// worktree/setup failure). No agent attempt was made, so it carries no
// retry-chain fields.
function recordWithoutAgent(job, record, options, hooks) {
  return finishRun(job, record, { ownerId: record.runId, options, hooks });
}

// ─── Phase: guard (`--when`) ────────────────────────────────────────────
// Runs the job's guard before anything else. Resolves to
//   { run: true, stdout }                     the agent should run, or
//   { run: false, result }                    `skipped` / `guard_failed` was
//                                             recorded; `result` is runJob's.
// While the guard runs the job has an active-run record (its child is the
// guard), so an overlapping tick is refused and `pi-tick kill` reaches it.
async function runGuardPhase(job, { runId, startedAt, triggerKind, env, agent, options }) {
  const { guardSpawnFn } = options;
  let guardChild = null;
  let terminated = false;
  let markFinished;
  const finished = new Promise((r) => { markFinished = r; });
  const handle = {
    terminate: () => {
      terminated = true;
      if (guardChild && Number.isInteger(guardChild.pid)) {
        try { process.kill(-guardChild.pid, "SIGKILL"); } catch { /* already gone */ }
      }
    },
    finished,
  };
  liveRuns.add(handle);
  syncSignalHandlers();
  try {
    const guard = await runGuard(job, {
      env,
      spawnFn: guardSpawnFn ?? spawn,
      onSpawn: (child) => {
        guardChild = child;
        if (!Number.isInteger(child.pid)) return;
        try {
          writeActiveRun(job.id, {
            jobId: job.id, runId, startedAt, pid: process.pid, childPid: child.pid,
            pidStart: processStart(process.pid), childStart: processStart(child.pid),
          });
        } catch { /* best effort */ }
      },
    });
    // A stop/kill that arrived while the guard ran must not start the agent,
    // even though the guard itself passed.
    const killed = readKillRequest(job.id, runId) !== null;
    if (guard.outcome === "pass" && !terminated && !killed) return { run: true, stdout: guard.stdout };

    const finishedAt = new Date().toISOString();
    const skipped = guard.outcome === "skip";
    const record = {
      runId, jobId: job.id, triggerKind, startedAt, finishedAt,
      exitCode: skipped ? 0 : 1,
      reason: skipped ? "skipped" : "guard_failed",
      error: skipped ? null : (terminated ? "guard terminated" : killed ? "guard killed" : guard.error),
      model: null,
    };
    if (agent !== "pi") record.agent = agent;
    return { run: false, result: await recordWithoutAgent(job, record, options, { onComplete: false }) };
  } finally {
    // Idempotent: also covers the pass path, where the agent's own active
    // record (same runId) replaces this one.
    clearActiveRun(job.id, runId);
    liveRuns.delete(handle);
    syncSignalHandlers();
    markFinished();
  }
}

// ─── Phase: worktree isolation (`--isolate worktree`) ───────────────────
// Runs after the guard (skipped/guard_failed runs never create a worktree):
// resolves --base to a sha, creates a detached worktree for this run, then
// runs the job's --setup command in it. Resolves to
//   { ok: true, wt, excludes }   the agent runs in wt.cwd, or
//   { ok: false, result }        `worktree_failed` / `setup_failed` was
//                                recorded and the worktree removed.
// The setup child is the run's active child (like the guard's), so
// `pi-tick kill` reaches it; a runner SIGTERM kills it and the failure is
// recorded before the process exits.
async function runIsolationPhase(job, { runId, startedAt, triggerKind, env, agent, options, whenStdout }) {
  const { guardSpawnFn, stderr = process.stderr, worktreeDir: configRoot = null } = options;
  const root = worktreeRoot(job, configRoot);
  let setupChild = null;
  let terminated = false;
  let markFinished;
  const finished = new Promise((r) => { markFinished = r; });
  const handle = {
    terminate: () => {
      terminated = true;
      if (setupChild && Number.isInteger(setupChild.pid)) {
        try { process.kill(-setupChild.pid, "SIGKILL"); } catch { /* already gone */ }
      }
    },
    finished,
  };
  liveRuns.add(handle);
  syncSignalHandlers();
  // Hold the job's slot from the start: creating a worktree can take long, and
  // without a record a second run would start and later overwrite this one's.
  // On success the record stays and the agent's own replaces it (same runId).
  const startingRec = { jobId: job.id, runId, startedAt, pid: process.pid, pidStart: processStart(process.pid), state: "starting" };
  try { writeActiveRun(job.id, startingRec); } catch { /* best effort */ }
  let handedOver = false;
  let wt = null;
  let baseSha = null;
  const fail = async (reason, error) => {
    if (wt && wt.ok) await removeWorktree(job.cwd, wt.dir);
    const record = {
      runId, jobId: job.id, triggerKind, startedAt, finishedAt: new Date().toISOString(),
      exitCode: 1, reason, error: String(error).slice(0, 200), model: null,
      isolate: ISOLATE_WORKTREE, baseRef: job.base ?? null, baseSha, branch: null, diffstat: null,
    };
    if (agent !== "pi") record.agent = agent;
    const extraEnv = isolationEnv(job, wt && wt.ok ? wt.dir : null);
    return { ok: false, result: await recordWithoutAgent(job, record, options, { whenStdout, extraEnv }) };
  };
  try {
    wt = await createWorktree(job, { runId, root });
    baseSha = wt.baseSha ?? null;
    if (!wt.ok) return await fail("worktree_failed", wt.error);

    const excludes = [];
    if (job.setup) {
      if (terminated) return await fail("setup_failed", "setup terminated");
      const setupEnv = { ...env, ...isolationEnv(job, wt.dir), PWD: wt.cwd };
      const setup = await runGuard(job, {
        command: job.setup, cwd: wt.cwd, label: "setup", exit1Skips: false,
        timeoutMs: setupTimeoutSeconds(job) * 1000,
        env: setupEnv,
        spawnFn: guardSpawnFn ?? spawn,
        onSpawn: (child) => {
          setupChild = child;
          if (!Number.isInteger(child.pid)) return;
          try {
            writeActiveRun(job.id, { ...startingRec, childPid: child.pid, childStart: processStart(child.pid) });
          } catch { /* best effort */ }
        },
      });
      if (setup.outcome !== "pass") {
        const killed = readKillRequest(job.id, runId) !== null;
        return await fail("setup_failed", terminated ? "setup terminated" : killed ? "setup killed" : setup.error);
      }
      // What setup left behind (node_modules, a copied .env) is not the
      // run's work: keep it out of the commit.
      excludes.push(...await snapshotUntracked(wt.dir));
    }
    if (terminated) return await fail("setup_failed", "terminated before the agent started");
    handedOver = true;
    return { ok: true, wt, excludes };
  } catch (err) {
    return await fail("worktree_failed", err && err.message ? err.message : err);
  } finally {
    if (!handedOver) clearActiveRun(job.id, runId);
    liveRuns.delete(handle);
    syncSignalHandlers();
    markFinished();
  }
}

// Env of everything that runs for an isolated job: where its worktree is and
// where the job's own checkout is.
function isolationEnv(job, worktreeDir) {
  return worktreeDir ? { PI_TICK_WORKTREE: worktreeDir, PI_TICK_SOURCE_CWD: job.cwd } : {};
}

// Commits the run's work to a branch and removes the worktree; the outcome is
// stored on `record` (always the same fields, so a run's record says what
// happened to its worktree). Never throws: a failure here is `worktreeError`,
// and the run record is still written. When the work could not be saved the
// worktree is kept (its path is in the error) rather than lost.
async function finalizeIsolation(job, iso, record, { runId, stderr }) {
  let fin;
  try {
    fin = await finalizeWorktree(job, { dir: iso.wt.dir, baseSha: iso.wt.baseSha, runId, reason: record.reason, excludes: iso.excludes });
  } catch (err) {
    fin = { branch: null, diffstat: null, error: err && err.message ? err.message : String(err), keep: true };
  }
  let error = fin.error;
  if (fin.keep) {
    error = `${error}; worktree kept at ${iso.wt.dir}`;
    markWorktreeKept(iso.wt.dir);
  } else {
    try {
      if (!await removeWorktree(job.cwd, iso.wt.dir)) error = `${error ? `${error}; ` : ""}worktree not removed: ${iso.wt.dir}`;
    } catch (err) {
      error = `${error ? `${error}; ` : ""}worktree not removed: ${err && err.message ? err.message : err}`;
    }
  }
  record.isolate = ISOLATE_WORKTREE;
  record.baseRef = job.base ?? null;
  record.baseSha = iso.wt.baseSha;
  record.branch = fin.branch;
  record.diffstat = fin.diffstat;
  if (error) {
    record.worktreeError = error.slice(0, 500);
    stderr.write(`pi-tick: worktree: ${record.worktreeError}\n`);
  }
}

// Keeps the runner-level termination handlers installed for the whole of a
// run. Each phase (guard, isolation, agent) registers its own handle, but
// removes it when it ends; between two phases (and between spawning the agent
// and registering its handle, which waits on synchronous `ps` calls) no handle
// would exist, handlers would be uninstalled, and a SIGTERM landing there
// would kill the runner by the default action instead of recording the run as
// `terminated`. The hold never delays exit itself: the phase handles do that.
//
// One runJob is one run of the job, start to finish: with `--retries` that
// is a chain of up to N+1 agent attempts made inside this call (never a new
// scheduler fire and never a second runJob). It resolves once, with the final
// attempt's outcome.
export async function runJob(job, trigger, options) {
  const hold = { terminate() {}, finished: Promise.resolve() };
  liveRuns.add(hold);
  syncSignalHandlers();
  try {
    return await runJobInner(job, trigger, options);
  } finally {
    liveRuns.delete(hold);
    syncSignalHandlers();
  }
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const newRunId = () => randomBytes(4).toString("hex");

// How often a retry wait looks for a `pi-tick kill` marker.
export const RETRY_POLL_MS = 500;

async function runJobInner(job, trigger, options) {
  const { stderr = process.stderr, envPath, defaultModel } = options;

  const adapter = agentAdapter(job.agent);
  const startedAt = new Date().toISOString();
  // The first attempt's runId is also the chain's id: the one identity that
  // owns the job's active record and names its kill marker for the whole
  // runJob, however many attempts it makes (and the id of the guard/setup
  // phases, the worktree and its branch).
  const runId = newRunId();
  const chainId = runId;
  const triggerKind = trigger || "external";

  // PWD matches cwd so shells and tools that trust $PWD see the job's directory.
  const env = { ...process.env, PWD: job.cwd, CONTEXT_MODE_BRIDGE_DEPTH: process.env.CONTEXT_MODE_BRIDGE_DEPTH || "1" };
  if (envPath) env.PATH = envPath;
  delete env.PI_TICK_WHEN_STDOUT;
  delete env.PI_TICK_WORKTREE;
  delete env.PI_TICK_SOURCE_CWD;

  // --when guard (skipped by `run --manual --no-when`): exit 0 runs the
  // agent with the guard's stdout; anything else ends the run here, before a
  // transcript is opened or an agent is spawned. Runs once per chain: a retry
  // reuses its stdout and never re-evaluates it.
  let whenStdout = null;
  if (job.when && !options.skipGuard) {
    const phase = await runGuardPhase(job, { runId, startedAt, triggerKind, env, agent: adapter.id, options });
    if (!phase.run) return phase.result;
    whenStdout = phase.stdout;
  }
  if (whenStdout !== null) env.PI_TICK_WHEN_STDOUT = whenStdout;
  // The adapter decides how the prompt is built and delivered ({{when.stdout}}
  // substitution included) and what run mode it is in; see agents/index.mjs.
  const plan = adapter.plan(job, { defaultModel, whenStdout: whenStdout ?? "" });
  const { taskflow: isTaskflow } = adapter.classify(job);
  const { effectiveModel } = plan;
  // options.executable is the agent's binary as `run` resolved it; direct
  // callers may omit it.
  const executable = options.executable ?? adapter.resolve(job);

  // --isolate worktree: after the guard (a skipped run costs nothing), a
  // fresh detached worktree of --base plus the optional --setup command. The
  // agent then runs there; see finalizeIsolation for what happens after.
  // Created (and set up) once per chain: every attempt runs in the same
  // worktree, and finishRun finalizes it once.
  let iso = null;
  let runCwd = job.cwd;
  if (job.isolate === ISOLATE_WORKTREE) {
    const phase = await runIsolationPhase(job, { runId, startedAt, triggerKind, env, agent: adapter.id, options, whenStdout });
    if (!phase.ok) return phase.result;
    iso = phase;
    runCwd = phase.wt.cwd;
    env.PWD = runCwd;
    Object.assign(env, isolationEnv(job, phase.wt.dir));
  }
  const isoEnv = iso ? isolationEnv(job, iso.wt.dir) : {};

  // ── Attempts ──────────────────────────────────────────────────────────
  // Without --retries this loop runs once. With it, a failed attempt that is
  // safe to repeat (retry.mjs: attemptRetryable) is followed, after a backoff
  // wait, by another one in this same process: same slot, same guard result,
  // same worktree. See README "Retries".
  const policy = retryPolicy(job);
  const maxAttempts = policy.retries + 1;
  // Injectable for tests: the clock and sleep that drive retry waits and the
  // chain's timeout budget.
  const now = typeof options.now === "function" ? options.now : Date.now;
  const sleepFn = typeof options.sleep === "function" ? options.sleep : realSleep;
  const pollMs = Number.isFinite(options.retryPollMs) && options.retryPollMs > 0 ? options.retryPollMs : RETRY_POLL_MS;
  const timeoutMs = Number.isFinite(job.timeoutMs) ? job.timeoutMs : RUNTIME_DEFAULTS.timeoutMs;
  const pidStart = maxAttempts > 1 ? processStart(process.pid) : null;

  // One termination handle for the whole chain (CLI entry only; see
  // enableTerminationHandling): a runner SIGTERM kills the attempt that is
  // running, or cancels the wait between two attempts. `finished` resolves
  // once the final record is written, so the signal handler can wait for it
  // before exiting.
  const chain = { terminated: false, current: null, wake: null };
  let markFinished;
  const finished = new Promise((r) => { markFinished = r; });
  const handle = {
    terminate: () => {
      chain.terminated = true;
      if (chain.current) chain.current();
      if (chain.wake) chain.wake();
    },
    finished,
  };
  liveRuns.add(handle);
  syncSignalHandlers();

  // Why the chain must stop instead of starting (or waiting for) an attempt.
  const cancelReason = () => (chain.terminated ? "terminated" : readKillRequest(job.id, chainId) !== null ? "killed" : null);

  const ctx = {
    job, adapter, chainId, triggerKind, env: adapter.env(env), runCwd, executable, plan, effectiveModel, isTaskflow,
    options, chain, maxAttempts, pidStart, chainStartedAt: startedAt,
  };

  try {
    // --timeout-ms is ONE wall-clock budget for the whole chain, counted from
    // the first spawn and including the waits between attempts (0 = no limit).
    let deadline = null;
    let att = { runId, attempt: 1, startedAt };
    let final = null;
    for (;;) {
      const t = now();
      if (timeoutMs > 0 && deadline === null) deadline = t + clampDelay(timeoutMs);
      const wallMs = timeoutMs > 0 ? Math.max(1, deadline - t) : 0;
      const out = await runAttempt(ctx, { ...att, wallMs });

      // Retry? Only a safe failure, with attempts left, no kill/termination
      // pending, and a wait that ends before the timeout budget does. The
      // slot is moved to `retrying` BEFORE the attempt is recorded as
      // non-final, with an owner-checked rewrite: it is never free in between.
      let next = null;
      if (att.attempt < maxAttempts && attemptRetryable(out.record, out.facts) && cancelReason() === null) {
        const retryAt = now() + retryDelayFor(policy, att.attempt);
        if (deadline === null || retryAt < deadline) next = { runId: newRunId(), attempt: att.attempt + 1, retryAt };
      }
      if (next) {
        let held = false;
        try {
          held = transitionActiveRun(job.id, chainId, {
            jobId: job.id, runId: next.runId, chainId, triggerKind,
            startedAt: new Date().toISOString(), chainStartedAt: startedAt,
            pid: process.pid, pidStart, childPid: null, childStart: null,
            state: "retrying", attempt: next.attempt, maxAttempts, retryAt: new Date(next.retryAt).toISOString(),
          });
        } catch { /* cannot hold the slot: do not retry */ }
        if (!held) next = null;
      }
      if (!next) { final = out; break; }

      // A non-final failure: history only. No lastRun, no --on-complete, the
      // worktree stays for the next attempt.
      out.record.finalAttempt = false;
      appendRunRecord(out.record);
      stderr.write(`pi-tick: job '${job.id}' attempt ${att.attempt}/${maxAttempts} failed (${out.record.error || out.record.reason}); retrying at ${new Date(next.retryAt).toISOString()}\n`);

      // Wait until retryAt (an absolute time: a machine that slept through it
      // retries on wake), polling for `pi-tick kill` and runner termination.
      const wake = new Promise((r) => { chain.wake = r; });
      while (cancelReason() === null && now() < next.retryAt) {
        await Promise.race([sleepFn(Math.min(pollMs, next.retryAt - now())), wake]);
      }
      chain.wake = null;
      // Checked again right before spawning: a kill may land during the last
      // sleep, and a late wake may be past the timeout budget.
      let cancelled = cancelReason();
      if (cancelled === null && deadline !== null && now() >= deadline) cancelled = "timeout";
      if (cancelled !== null) {
        // The pending attempt never started: a terminal record of its own
        // (no child, no transcript), not a rewrite of the last failure.
        const stamp = new Date().toISOString();
        const record = {
          runId: next.runId, jobId: job.id, triggerKind, startedAt: stamp, finishedAt: stamp,
          exitCode: cancelled === "timeout" ? 124 : 143, reason: cancelled,
          error: `${cancelled} during retry wait; attempt ${next.attempt}/${maxAttempts} not started`,
          model: effectiveModel, chainId, attempt: next.attempt,
        };
        if (adapter.id !== "pi") record.agent = adapter.id;
        final = { record, transcriptPath: null, transcriptBytes: null };
        break;
      }
      att = { runId: next.runId, attempt: next.attempt, startedAt: new Date().toISOString() };
    }

    return await finishRun(job, final.record, {
      ownerId: chainId, iso, transcriptPath: final.transcriptPath, transcriptBytes: final.transcriptBytes, options,
      hooks: { whenStdout, extraEnv: isoEnv },
    });
  } finally {
    // Safety net: whatever happened above, a chain never leaves its slot held.
    if (maxAttempts > 1 || iso) clearActiveRun(job.id, chainId);
    liveRuns.delete(handle);
    syncSignalHandlers();
    markFinished();
  }
}

// ─── Phase: one agent attempt ───────────────────────────────────────────
// Spawns the agent once, with its own transcript, streams, RPC lifecycle and
// idle timer, and resolves when it has ended and its output is read:
//   { record, transcriptPath, transcriptBytes, facts }
// `record` is the attempt's run record (not yet written anywhere) and `facts`
// what retry.mjs's attemptRetryable needs to know about the child. Never
// rejects. `wallMs` is what is left of the chain's --timeout-ms (0 = no limit).
function runAttempt(ctx, { runId, attempt, startedAt, wallMs }) {
  const {
    job, adapter, chainId, triggerKind, env, runCwd, executable, plan, effectiveModel, isTaskflow,
    options, chain, maxAttempts, pidStart, chainStartedAt,
  } = ctx;
  const { transcriptsDir, spawnFn = spawn, stderr = process.stderr } = options;
  const drainMs = Number.isFinite(options.drainMs) ? options.drainMs : STREAM_DRAIN_MS;
  const chainFields = maxAttempts > 1 ? { chainId, attempt } : {};

  let transcriptStream = null;
  let transcriptPath = null;
  let transcriptWriteError = null;
  try {
    const tDir = join(transcriptsDir, job.id);
    mkdirSync(tDir, { recursive: true, mode: 0o700 });
    transcriptPath = join(tDir, `${safeTimestamp(startedAt)}_${runId}.jsonl`);
    transcriptStream = createWriteStream(transcriptPath, { flags: "w", mode: 0o600 });
    transcriptStream.on("error", (err) => {
      transcriptWriteError = err;
      stderr.write(`pi-tick: transcript write failed: ${err.message}\n`);
    });
  } catch (err) {
    transcriptWriteError = err;
    stderr.write(`pi-tick: cannot open transcript ${transcriptPath || "(unknown)"}: ${err.message}\n`);
  }

  let child;
  try {
    // Execute Pi directly so the OS handles shell wrappers, shebangs, and binaries.
    child = spawnFn(executable, plan.args, {
      cwd: runCwd,
      stdio: [plan.stdin === "ignore" ? "ignore" : "pipe", "pipe", "pipe"],
      env,
      // detached makes the child its own process-group leader, so /tick
      // kill (issue #47) can signal -child.pid to reach every descendant
      // the child itself spawned, not just the immediate pi process.
      detached: true,
    });
  } catch (err) {
    // The child never existed (thrown spawn failure).
    return (async () => {
      if (transcriptStream) await new Promise(r => transcriptStream.end(r));
      const finishedAt = new Date().toISOString();
      const existingTranscriptPath = transcriptPath && existsSync(transcriptPath) ? transcriptPath : null;
      const transcriptBytes = existingTranscriptPath ? 0 : null;
      const record = buildRunRecord({
        runId, jobId: job.id, triggerKind, startedAt, finishedAt,
        spawnErr: err, stderrBuf: "", finalText: "", effectiveModel, agent: adapter.id,
        errorFromFinalText: adapter.errorFallbackFromFinalText,
        transcriptPath: existingTranscriptPath, transcriptBytes,
      });
      Object.assign(record, chainFields);
      return {
        record, transcriptPath: existingTranscriptPath, transcriptBytes,
        facts: { spawned: false, toolEvidence: false, parseComplete: true, forcedDrain: false, transcriptError: !!transcriptWriteError, retryAllowed: false },
      };
    })();
  }

  // Record the run as active only once the child actually exists. `pid`
  // is THIS process (the runner) — for an in-process call from the
  // extension that's the user's whole pi session, never safe to kill.
  // `childPid` is the actual spawned pi process and is what /tick kill
  // targets (run-registry.mjs's killActiveRun never touches `pid`).
  // `pidStart`/`childStart` (ps start times) let readers tell a recycled pid
  // from the original process (issue #26).
  // A retry chain's record also says so (chainId/attempt/maxAttempts/state):
  // it stays owned by the chain between attempts, so a later attempt rewrites
  // it with an owner check instead of taking the slot unconditionally.
  try {
    const activeRec = {
      jobId: job.id, runId, startedAt, pid: process.pid, childPid: child.pid,
      pidStart: pidStart ?? processStart(process.pid), childStart: Number.isInteger(child.pid) ? processStart(child.pid) : null,
      ...(maxAttempts > 1 ? { chainId, triggerKind, chainStartedAt, state: "running", attempt, maxAttempts } : {}),
    };
    if (attempt === 1) writeActiveRun(job.id, activeRec);
    else transitionActiveRun(job.id, chainId, activeRec);
  } catch { /* best effort */ }

  let stderrBuf = "";
  // pi may close stdin or exit before reading the prompt; without a listener
  // the resulting EPIPE is an uncaught exception (crashing the runner or, on
  // the in-process path, the user's pi session). Benign pipe errors are
  // ignored; anything else is kept in stderrBuf.
  if (child.stdin) {
    child.stdin.on("error", (err) => {
      if (err && (err.code === "EPIPE" || err.code === "ECONNRESET")) return;
      stderrBuf = (stderrBuf + `stdin error: ${err && err.message}\n`).slice(-16384);
    });
  }
  const rpc = adapter.lifecycle(plan, child);
  // The lifecycle owns stdin: it writes the prompt (and, depending on
  // plan.stdin, closes stdin or keeps it open until the turn finishes; see
  // createRpcLifecycle in agents/pi.mjs for why).
  rpc.writePrompt(plan.prompt);

  // Issue #48 — trigger is always passed explicitly by callers now (cmdRun
  // reads --manual, not process.env). "external" only covers direct
  // runJob() callers (tests) that don't pass a trigger at all.
  let spawnErr = null;
  let lineBuf = "";
  let lineOverflow = false; // current line exceeded MAX_LINE_CHARS: dropping the rest of it
  let droppedLine = false;  // some stdout line was dropped unparsed (see noteOverflow)

  const controls = createRunControls(child, {
    timeoutMs: wallMs,
    idleTimeoutMs: Number.isFinite(job.idleTimeoutMs) ? job.idleTimeoutMs : RUNTIME_DEFAULTS.idleTimeoutMs,
    killGraceMs: Number.isFinite(job.killGraceMs) ? job.killGraceMs : RUNTIME_DEFAULTS.killGraceMs,
  });
  const maxOutputBytes = Number.isFinite(job.maxOutputBytes) ? job.maxOutputBytes : RUNTIME_DEFAULTS.maxOutputBytes;

  // A line past MAX_LINE_CHARS can't be parsed within bounded memory: drop it,
  // but the adapter may still recognise something that matters from its head
  // (pi: the agent_end end-of-turn marker, so RPC stdin gets closed instead of
  // the job hanging to the wall timeout).
  // Starts mid-line when called from the streaming path; the rest of the line
  // is skipped until its newline (lineOverflow).
  const noteOverflow = (head) => {
    const synthetic = adapter.onOversizedLine(head);
    if (synthetic) rpc.handleLine(synthetic);
    lineOverflow = true;
    droppedLine = true;
    lineBuf = "";
  };

  const outputBudget = { bytes: 0 };
  const stderrDecoder = new StringDecoder("utf8");
  const stdoutDecoder = new StringDecoder("utf8");

  // stdout and stderr share one transcript file. A stderr chunk landing inside
  // an unfinished stdout JSON line would corrupt it, so stderr is held back and
  // written only as whole lines while stdout sits at a line boundary.
  let stdoutMidLine = false;
  let stderrPending = "";
  const writeTranscript = (s) => {
    if (s.length > 0 && transcriptStream && !transcriptWriteError) transcriptStream.write(s);
  };
  const flushStderr = () => {
    const nl = stderrPending.lastIndexOf("\n");
    if (stdoutMidLine || nl === -1) return;
    writeTranscript(stderrPending.slice(0, nl + 1));
    stderrPending = stderrPending.slice(nl + 1);
  };

  child.stderr.on("data", (chunk) => {
    const { text: s, capped } = decodeWithCap(chunk, stderrDecoder, outputBudget, maxOutputBytes);
    if (capped) controls.killChild("output_cap");
    stderrBuf = (stderrBuf + s).slice(-16384);
    stderrPending += s;
    flushStderr();
    if (chunk.length > 0) controls.resetIdleTimer();
  });

  child.stdout.on("data", (chunk) => {
    const { text: s, capped } = decodeWithCap(chunk, stdoutDecoder, outputBudget, maxOutputBytes);
    if (capped) controls.killChild("output_cap");
    if (s.length > 0) {
      writeTranscript(s);
      stdoutMidLine = !s.endsWith("\n");
      flushStderr();
    }
    let rest = s;
    let nlIdx;
    // Only the new chunk is scanned for newlines (rescanning the accumulated
    // line each time is quadratic for a multi-MB line).
    while ((nlIdx = rest.indexOf("\n")) !== -1) {
      const piece = rest.slice(0, nlIdx);
      rest = rest.slice(nlIdx + 1);
      if (lineOverflow) { lineOverflow = false; lineBuf = ""; continue; }
      const line = lineBuf + piece;
      lineBuf = "";
      if (line.length > MAX_LINE_CHARS) { noteOverflow(line); lineOverflow = false; continue; }
      if (!line.trim()) continue;
      rpc.handleLine(line);
    }
    if (rest && !lineOverflow) {
      lineBuf += rest;
      if (lineBuf.length > MAX_LINE_CHARS) noteOverflow(lineBuf);
    }
    if (chunk.length > 0) controls.resetIdleTimer();
  });

  controls.armWallTimer();
  controls.resetIdleTimer();

  // Runner-level termination reaches this attempt through the chain's handle.
  // A signal arriving after the child exited (stream drain, catalog-lock wait)
  // must not signal a reaped pid or relabel a clean exit as terminated.
  let childDone = false;
  chain.current = () => { if (!childDone) controls.killChild("terminated"); };

  return new Promise((resolve) => {
    let exitInfo = null;      // { code, signal, at } from the child's 'exit'
    let drainTimer = null;
    let finalized = false;

    // Single finalization path, reached from 'close' (all pipes drained) or,
    // for a child that exited while a descendant still holds a pipe open,
    // from the drain timer (`forced`). `finalized` makes it exactly-once.
    const finalize = async (code, signal, forced = false) => {
      if (finalized) return;
      finalized = true;
      childDone = true;
      chain.current = null;
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      const exitedAt = exitInfo ? exitInfo.at : Date.now();
      // Stop reading: a lingering descendant must not keep the runner alive.
      for (const s of [child.stdout, child.stderr]) {
        try { if (s && typeof s.destroy === "function") s.destroy(); } catch { /* already closed */ }
      }
      const killReasonSoFar = controls.getKillReason();
      if (killReasonSoFar) controls.forceKillGroup();
      controls.clearAll();
      rpc.clear();

      // Flush the decoder and parse a final line lacking a trailing newline.
      lineBuf += stdoutDecoder.end();
      if (lineBuf.length > MAX_LINE_CHARS) noteOverflow(lineBuf);
      else if (!lineOverflow && lineBuf.trim()) rpc.handleLine(lineBuf);
      lineBuf = "";

      if (stderrPending) writeTranscript((stdoutMidLine ? "\n" : "") + stderrPending + (stderrPending.endsWith("\n") ? "" : "\n"));
      // Adapter post-run cleanup (agy: delete the saved conversation). Best
      // effort: a note goes to the transcript and stderr, never the record.
      if (typeof adapter.afterRun === "function") {
        let note = null;
        try {
          note = await adapter.afterRun({ lifecycle: rpc, executable, env, cwd: runCwd });
        } catch (err) {
          note = `${adapter.id} post-run cleanup failed: ${err && err.message}`;
        }
        if (note) {
          const line = `pi-tick: ${note}\n`;
          stderr.write(line);
          if (transcriptStream && !transcriptWriteError) transcriptStream.write(line);
        }
      }

      if (transcriptStream) {
        await new Promise(r => transcriptStream.end(r));
        transcriptStream = null;
      }

      const finishedAt = new Date().toISOString();

      let transcriptBytes = null;
      if (transcriptPath && existsSync(transcriptPath)) {
        try { transcriptBytes = statSync(transcriptPath).size; } catch { /* best effort */ }
      }

      // Timeout/idle/output-cap/terminated reasons win; otherwise a kill
      // marker written by `pi-tick kill` (run-registry.mjs) means the user
      // stopped the run — but only if the child ended by signal or exited
      // after the request, so a clean exit that finished BEFORE the kill
      // was requested stays a normal result.
      let killReason = killReasonSoFar;
      if (!killReason) {
        const requestedAt = readKillRequest(job.id, chainId);
        if (requestedAt !== null && (signal || exitedAt >= requestedAt)) killReason = "killed";
      }
      const record = buildRunRecord({
        runId, jobId: job.id, triggerKind, startedAt, finishedAt,
        code, signal, spawnErr, killReason, transcriptWriteError,
        stderrBuf, finalText: rpc.getFinalText(), finalError: rpc.getFinalError(), effectiveModel,
        usage: adapter.usage(rpc.getLastUsage()),
        transcriptPath, transcriptBytes, agent: adapter.id, taskflow: isTaskflow,
        errorFromFinalText: adapter.errorFallbackFromFinalText,
        finalErrorAuthoritative: typeof rpc.finalErrorIsAuthoritative === "function" && rpc.finalErrorIsAuthoritative(),
      });
      Object.assign(record, chainFields);

      const seen = rpc.getRetryFacts();
      resolve({
        record, transcriptPath, transcriptBytes,
        facts: {
          spawned: !spawnErr,
          toolEvidence: seen.toolEvidence,
          parseComplete: seen.parseComplete && !droppedLine,
          forcedDrain: forced,
          transcriptError: !!transcriptWriteError,
          retryAllowed: seen.retryAllowed === true,
        },
      });
    };

    child.on("error", (err) => {
      // Only a child that never spawned (no pid) is a spawn failure; later
      // errors (e.g. a failed kill()) must not mask the real exit status.
      if (!child.pid) spawnErr = err;
    });
    // 'exit' fires when the process ends even if a descendant still holds
    // stdout/stderr open (then 'close' would wait for it). Stop the wall/idle
    // timers now, give the pipes a short drain window, then finalize.
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal, at: Date.now() };
      childDone = true;
      controls.onChildExit();
      if (!finalized && !drainTimer) {
        drainTimer = setTimeout(() => finalize(code, signal, true), drainMs);
      }
    });
    child.on("close", (code, signal) => finalize(code, signal));
  });
}

// ─── Runner-level termination (CLI entry only) ──────────────────────────
// `pi-tick run` as a standalone process must not orphan the detached pi
// child (and leave a stale active file) when launchd/cron/the user sends the
// runner SIGTERM/SIGINT/SIGHUP/SIGQUIT. The signal handlers are process-global, so they are
// opt-in: only the CLI entry (pi-tick.mjs) calls enableTerminationHandling().
// When runJob runs in-process inside the user's pi session (the extension),
// nothing is enabled and the session's own signal handling is untouched.
// Even when enabled, the handlers exist only while at least one child (an
// --on-complete callback included) is running (syncSignalHandlers adds/removes them).
const liveRuns = new Set();
let terminationEnabled = false;
let terminating = false;
let installedHandlers = null;

// 128 + signal number. SIGHUP (terminal closed on `run --manual`) and SIGQUIT
// must also stop the detached child, or it would outlive the runner unlimited.
const TERMINATION_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 };

function onTerminationSignal(sig) {
  // A repeated signal also reaches a callback that started after the first.
  for (const h of [...liveRuns]) h.terminate();
  if (terminating) return;
  terminating = true;
  const allFinished = () => Promise.all([...liveRuns].map((h) => h.finished));
  // Twice: a terminated run starts its --on-complete just before it finishes,
  // and that callback (e.g. a failure notification) still gets its time.
  allFinished().then(allFinished).finally(() => {
    process.exit(TERMINATION_EXIT_CODES[sig] ?? 143);
  });
}

function syncSignalHandlers() {
  const want = terminationEnabled && liveRuns.size > 0;
  if (want && !installedHandlers) {
    installedHandlers = Object.fromEntries(Object.keys(TERMINATION_EXIT_CODES).map((sig) => [sig, () => onTerminationSignal(sig)]));
    for (const [sig, fn] of Object.entries(installedHandlers)) process.on(sig, fn);
  } else if (!want && installedHandlers) {
    for (const [sig, fn] of Object.entries(installedHandlers)) process.removeListener(sig, fn);
    installedHandlers = null;
    terminating = false; // every run is done; a later run may be terminated again
  }
}

export function enableTerminationHandling() {
  terminationEnabled = true;
}
