// run-registry.mjs — tracks which job is currently running and lets
// /tick kill find and terminate it, including any recursively spawned
// child processes (issue #47).
//
// Active-run records live at <dataDir>/active/<jobId>.json, written by
// runJob when a run starts and cleared when it finishes.
//
// `pi-tick run <id>` executes two different ways:
//  - as a subprocess (launchd/cron spawn `node pi-tick.mjs run <id>`):
//    process.pid there is the one-shot runner subprocess.
//  - in-process (the extension's runCli calls dispatch() inside the
//    user's live pi session): process.pid there is the pi SESSION itself.
// Killing the record's `pid` would be correct for the first case and
// catastrophic for the second (it would kill the user's whole session).
// `childPid` — the pid of the actual spawned `pi --mode ...` process — is
// the one thing that's always safe and correct to kill in both cases, so
// killActiveRun targets childPid (and its process group) exclusively, never
// `pid`.
//
// Lifecycle notes (issue #26):
//  - Liveness is verified by pid AND process start time (`ps -o lstart=`),
//    recorded at spawn as `pidStart` (runner) / `childStart` (child). After a
//    crash or reboot a recycled pid has a different start time, so the record
//    is treated as stale instead of "running" / signalled. Records without a
//    start time (older versions, or `ps` unavailable) fall back to pid-only.
//  - A run is live only when the runner pid is alive AND the child (or, if
//    the child leader is gone, its process group) is alive.
//  - Exception: if the runner died (crash, SIGKILL) but the child — verified by
//    pid + recorded start time — is still running, the record is returned with
//    `orphaned: true`, so `kill` and the overlap check still target it. When an
//    orphan's record is finally found dead it is removed and an `orphaned` run
//    record is appended to runs.jsonl (the runner never wrote one).
//  - The `ps`-scan fallback that guessed "running" from command lines was
//    removed: it matched by prefix (`backup` vs `backup-daily`) and even
//    unrelated processes. The active file is the single source of truth.
//  - `pi-tick kill` flags a run through a separate marker file
//    active/<id>.<runId>.kill (never rewriting the active file), carrying the
//    request time. The runner honours it only if the child ended by signal or
//    exited at/after the request.
//
// Retry chains (issue #62, `--retries`): one runJob may spawn several
// attempts. Its record carries `chainId` (the first attempt's runId — the
// chain's one ownership and kill-marker identity), `attempt`, `maxAttempts`
// and `state` ("running" | "retrying", the latter with `retryAt`).
//  - The chain owns the record from its first spawn to its final record,
//    moving between attempts with owner-checked rewrites (transitionActiveRun),
//    never clear-then-write, so the job's slot is never free in between.
//  - Between attempts there is no child: such a record is live while the
//    runner (pid + start time) is. A runner that died mid-wait is reaped like
//    any dead runner: one `orphaned` run record, and nothing is replayed.
//  - `kill` between attempts writes the marker and waits for the runner to
//    cancel the chain. It never signals the runner pid.
import { readFileSync, existsSync, unlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { dataDir, runsFile } from "./paths.mjs";
import { writeAtomic, appendJsonl, ensureFileMode } from "./catalog.mjs";

export function activeRunsDir() {
  return join(dataDir(), "active");
}

export function activeRunPath(jobId) {
  return join(activeRunsDir(), `${jobId}.json`);
}

// `ownerId` is the record's owner id (activeOwnerId): the runId, or for a retry
// chain its chainId (equal to the first attempt's runId).
export function killMarkerPath(jobId, ownerId) {
  return join(activeRunsDir(), `${jobId}.${ownerId}.kill`);
}

// The identity that owns an active record and names its kill marker.
export function activeOwnerId(rec) {
  return rec ? (rec.chainId || rec.runId || null) : null;
}

// A retry chain's record whose runner is alive: it holds the job's slot
// whether or not an attempt's child is running right now. A `state:
// "starting"` record (worktree isolation, before the agent spawns) is live on
// the runner alone too; readActiveRun and killTree handle it.
function isLiveChain(rec) {
  return !!rec && !rec.orphaned && Number.isInteger(rec.maxAttempts) && rec.maxAttempts > 1;
}

// process.kill(pid, 0) throws EPERM when the pid belongs to another user —
// that PROVES the process exists; only ESRCH means "no such pid" (issue
// #54, fixed here in its real home rather than patched in place).
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

// True when any member of process group `pgid` is alive (the child is spawned
// detached, so its pid is its group id and descendants stay in the group).
export function isGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return !!err && err.code === "EPERM";
  }
}

// Process start time as `ps` prints it (second resolution), or null when the
// process does not exist or `ps` is unavailable. `ps` prints local time, so TZ
// is pinned: a reader with another TZ than the runner would otherwise see a
// different string and reap a live run. `localTime` is only for records from
// pi-tick <= 0.5.0, which stored the caller's local time.
export function processStart(pid, { localTime = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const env = { ...process.env, LC_ALL: "C" };
    if (!localTime) env.TZ = "UTC";
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env });
    if (r.status !== 0 || !r.stdout) return null;
    const t = r.stdout.trim().replace(/\s+/g, " ");
    return t || null;
  } catch {
    return null;
  }
}

// pid is alive and (when a start time was recorded) still the same process.
// An unverifiable start (ps failed) is trusted: pid liveness alone, as before.
function pidMatches(pid, start) {
  if (!isPidAlive(pid)) return false;
  return !start || startMatches(pid, start);
}

// Recorded start time equals the process's current one (or `ps` failed).
function startMatches(pid, start) {
  const now = processStart(pid);
  if (now === null || now === start) return true;
  return processStart(pid, { localTime: true }) === start;
}

// Child state for a record: stale (pid recycled), or alive via the leader or
// via surviving group members when the leader itself is gone. (While any group
// member lives the kernel does not recycle the group id as a pid.)
function childState(rec) {
  const pid = rec.childPid;
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, stale: false };
  if (isPidAlive(pid)) {
    if (rec.childStart && !startMatches(pid, rec.childStart)) return { alive: false, stale: true };
    return { alive: true, stale: false };
  }
  return { alive: isGroupAlive(pid), stale: false };
}

function removeActiveFiles(jobId, ownerId) {
  try { unlinkSync(activeRunPath(jobId)); } catch { /* best effort */ }
  if (ownerId) { try { unlinkSync(killMarkerPath(jobId, ownerId)); } catch { /* best effort */ } }
}

// A run whose runner died without writing a run record: log it as `orphaned`.
// For a retry chain this is the chain's last record (the attempt that was
// running, or the one a dead waiter never started): nothing replays it.
function recordOrphan(rec) {
  try {
    const now = new Date().toISOString();
    const waiting = rec.state === "retrying";
    appendJsonl(runsFile(), {
      runId: rec.runId, jobId: rec.jobId, triggerKind: rec.triggerKind || "external",
      startedAt: rec.startedAt || now, finishedAt: now, exitCode: 1, reason: "orphaned",
      error: waiting
        ? `runner exited during a retry wait; attempt ${rec.attempt ?? "?"} was not started`
        : "runner exited without recording the run",
      model: null,
      ...(rec.chainId ? { chainId: rec.chainId, attempt: Number.isInteger(rec.attempt) ? rec.attempt : 1, finalAttempt: true } : {}),
    });
    ensureFileMode(runsFile(), 0o600);
  } catch { /* best effort */ }
}

// The raw record when the runner that wrote it is still the same live
// process (child state NOT checked), or — flagged `orphaned` — when the runner
// is gone but its child is verifiably still running; stale/corrupt files are
// removed (a dead runner's record is logged as `orphaned` in runs.jsonl).
function readOwnedRecord(jobId) {
  const p = activeRunPath(jobId);
  if (!existsSync(p)) return null;
  let rec = null;
  try {
    rec = JSON.parse(readFileSync(p, "utf8"));
    if (rec && rec.jobId === jobId) {
      if (pidMatches(rec.pid, rec.pidStart)) return rec;
      // Only trust an orphaned child whose start time was recorded (and, in
      // childState, matches): never signal a recycled pid.
      if (rec.childStart && childState(rec).alive) return { ...rec, orphaned: true };
    }
  } catch { /* stale/corrupt */ }
  // Whoever removes the file logs the orphan, so concurrent readers don't both.
  let removed = false;
  try { unlinkSync(p); removed = true; } catch { /* already gone */ }
  removeActiveFiles(jobId, activeOwnerId(rec));
  if (removed && rec && rec.jobId === jobId && rec.runId) recordOrphan(rec);
  return null;
}

// The job's live active run, or null. Live = runner alive and the child (or
// its process group) alive. A record whose child is gone but whose runner is
// still finalizing is reported as not running, but not deleted.
// A retry chain is live for as long as its runner is: between attempts
// (`state: "retrying"`, or an attempt just ended) it has no child at all.
export function readActiveRun(jobId) {
  const rec = readOwnedRecord(jobId);
  if (!rec) return null;
  if (isLiveChain(rec) || rec.state === "starting") return rec;
  const st = childState(rec);
  if (st.stale) { removeActiveFiles(jobId, activeOwnerId(rec)); return null; }
  return st.alive ? rec : null;
}

export function writeActiveRun(jobId, rec) {
  mkdirSync(activeRunsDir(), { recursive: true, mode: 0o700 });
  writeAtomic(activeRunPath(jobId), rec);
}

// Owner-checked rewrite of the active record (an atomic replace, so the file
// never disappears in between): writes `rec` when the job has no record, a
// stale one, or one owned by `ownerId`. Returns false, writing nothing, when a
// different live run owns the slot.
export function transitionActiveRun(jobId, ownerId, rec) {
  let cur = null;
  try { cur = JSON.parse(readFileSync(activeRunPath(jobId), "utf8")); } catch { /* missing/corrupt */ }
  if (cur && cur.jobId === jobId && activeOwnerId(cur) !== ownerId) {
    const live = readOwnedRecord(jobId); // reaps (and logs) a dead owner's record
    if (live && activeOwnerId(live) !== ownerId) return false;
  }
  writeActiveRun(jobId, rec);
  return true;
}

// Time (ms since epoch) at which `pi-tick kill` flagged this run, or null.
// `ownerId`: see killMarkerPath.
export function readKillRequest(jobId, ownerId) {
  try {
    const t = JSON.parse(readFileSync(killMarkerPath(jobId, ownerId), "utf8")).requestedAt;
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

// `list` shows a job as running iff it has a live active record (no ps
// fallback — see the notes at the top).
export function getActiveRun(jobId) {
  return readActiveRun(jobId);
}

// Releases the job's slot if `ownerId` (a runId, or a retry chain's chainId)
// owns it; another run's record is left alone. The owner's kill marker goes
// either way.
export function clearActiveRun(jobId, ownerId) {
  let rec = null;
  try { rec = JSON.parse(readFileSync(activeRunPath(jobId), "utf8")); } catch { /* missing/corrupt */ }
  if (!rec || activeOwnerId(rec) === ownerId) removeActiveFiles(jobId, ownerId);
  else if (ownerId) { try { unlinkSync(killMarkerPath(jobId, ownerId)); } catch { /* none */ } }
}

// Flags the run owned by `ownerId` as user-killed. The marker is a separate
// file, written only if the active file still belongs to that owner (re-read
// right before), and dropped again if the run vanished while writing — so a
// kill can never resurrect a stale active record.
function writeKillMarker(jobId, ownerId) {
  const current = readOwnedRecord(jobId);
  if (!current || activeOwnerId(current) !== ownerId) return;
  try {
    mkdirSync(activeRunsDir(), { recursive: true, mode: 0o700 });
    writeFileSync(killMarkerPath(jobId, ownerId), JSON.stringify({ requestedAt: Date.now() }), { mode: 0o600 });
    const after = readOwnedRecord(jobId);
    if (!after || activeOwnerId(after) !== ownerId) {
      try { unlinkSync(killMarkerPath(jobId, ownerId)); } catch { /* gone */ }
    }
  } catch { /* best effort */ }
}

// Signal a pid's whole process group (it was spawned with `detached: true`,
// so its own pid doubles as its process-group id) — this reaches any
// descendants the child itself spawned, not just the immediate process.
// Falls back to signaling the lone pid when the group signal fails (no
// such group, EPERM, or — in tests — a pid that was never a real process).
function signalProcessTree(pid, sig) {
  try {
    process.kill(-pid, sig);
  } catch {
    try { process.kill(pid, sig); } catch { /* already dead */ }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Find the job's active run and terminate its process tree: SIGTERM to the
// group, then — after `graceMs` — SIGKILL to the group if ANYTHING in it is
// still alive (the leader may be gone while a TERM-ignoring descendant
// lingers). Returns quickly if nothing is alive any more.
export async function killActiveRun(jobId, opts) {
  const res = await killTree(jobId, opts);
  // An orphaned run (its runner died) has no one to clean up after it: once its
  // child is dead this removes the record and logs the run as `orphaned`.
  if (res.ok) readOwnedRecord(jobId);
  return res;
}

async function killTree(jobId, { graceMs = 5000, pollMs = 100 } = {}) {
  let rec = readActiveRun(jobId);
  if (!rec) {
    // Runner finalizing with a dead child, or no run at all.
    return { ok: false, error: `no active run for job '${jobId}'` };
  }

  // A retry chain: flag it BEFORE looking for a child, because between
  // attempts there is none. The runner polls for the marker while it waits
  // and re-checks right before spawning; it cancels the chain and releases
  // the slot. The runner pid is never signalled (in-process it is the user's
  // pi session). If the wake wins the race and an attempt's child appears,
  // fall through and kill that child like any other run.
  const chain = isLiveChain(rec);
  if (chain) {
    const owner = activeOwnerId(rec);
    writeKillMarker(jobId, owner);
    const first = rec;
    const next = first.state === "retrying" ? first.attempt : (first.attempt ?? 1) + 1;
    const waitUntil = Date.now() + graceMs;
    while (!childState(rec).alive) {
      const cur = readOwnedRecord(jobId);
      if (!cur || cur.orphaned || activeOwnerId(cur) !== owner) {
        // The chain is over. If no further attempt was possible it was just
        // finishing: report that like any already-finished run.
        return next > first.maxAttempts
          ? { ok: true, alreadyDead: true }
          : { ok: true, retryCancelled: true, attempt: next, maxAttempts: first.maxAttempts };
      }
      rec = cur;
      if (childState(rec).alive) break;
      if (Date.now() >= waitUntil) {
        // The marker stays: the runner honours it at its next poll.
        return { ok: true, retryCancelled: true, pending: true, attempt: next, maxAttempts: first.maxAttempts };
      }
      await sleep(pollMs);
    }
  }

  const pid = rec.childPid;
  if (rec.state === "starting" && !childState(rec).alive) {
    return { ok: false, error: `run for '${jobId}' is still starting (no agent or setup process yet); retry in a moment` };
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      ok: false,
      error: `active run for '${jobId}' has no recorded child pid (started before this pi-tick version); wait for it to finish`,
    };
  }

  const treeAlive = () => isPidAlive(pid) || isGroupAlive(pid);
  if (!treeAlive()) {
    // An orphan is reaped (and logged) by killActiveRun; a chain's record is
    // its runner's to release (it is flagged above and will not retry).
    if (!rec.orphaned && !chain) clearActiveRun(jobId, activeOwnerId(rec));
    return { ok: true, pid, alreadyDead: true, ...(rec.orphaned && { orphaned: true }) };
  }

  // Flag the run as user-killed BEFORE signalling: the runner reads the
  // marker when the child exits (the SIGTERM goes to the child, so the runner
  // can't otherwise tell a kill from an ordinary failure). A chain was flagged
  // above; its earlier request time is kept.
  if (!chain) writeKillMarker(jobId, activeOwnerId(rec));

  signalProcessTree(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    if (!treeAlive()) return { ok: true, pid, signal: "SIGTERM", ...(rec.orphaned && { orphaned: true }) };
  }
  if (treeAlive()) {
    signalProcessTree(pid, "SIGKILL");
    // SIGKILL can't be blocked, but the kernel reaping the process and
    // liveness reflecting that aren't instantaneous — give it a short,
    // bounded moment so callers see an accurate "it's dead" result.
    const killDeadline = Date.now() + Math.min(graceMs, 1000);
    while (treeAlive() && Date.now() < killDeadline) {
      await sleep(pollMs);
    }
    return { ok: true, pid, signal: "SIGKILL", ...(rec.orphaned && { orphaned: true }) };
  }
  return { ok: true, pid, signal: "SIGTERM", ...(rec.orphaned && { orphaned: true }) };
}
