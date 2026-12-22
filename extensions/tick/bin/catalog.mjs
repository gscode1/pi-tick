import { readFileSync, writeFileSync, appendFileSync, statSync, mkdirSync, unlinkSync, renameSync, existsSync, chmodSync, readdirSync, openSync, closeSync, writeSync, fsyncSync, rmSync, linkSync, lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, isAbsolute } from "node:path";
import {
  dataDir,
  jobsFile,
  runsFile,
  logsDir,
  JOB_LOG_FILES,
  transcriptsDir,
  configFile,
} from "./paths.mjs";

export const SCHEDULE_VERSION = 1;

export class PiTickError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
    this.name = "PiTickError";
  }
}

export const TRANSCRIPT_DIR_NAME = "runs";

export const TRANSCRIPT_FINAL_TEXT_PREVIEW = 200;
export const TRANSCRIPT_PRUNE_THROTTLE_MS = 60 * 60 * 1000;

// Defaults for the per-job runtime controls (issue #61). A job's catalog
// entry stores `null` for a control it doesn't override (see cmdAdd in
// tick-core.mjs) so the runner's default can change in a future release
// without rewriting every job; this is the one place that default lives.
// Both the runner (applying them to a run) and tick-core's `cmdKill`
// (falling back for --grace-ms) read from here — previously each kept its
// own copy and three of the four in tick-core had silently gone dead.
export const RUNTIME_DEFAULTS = {
  timeoutMs: 30 * 60 * 1000,   // wall-clock cap; SIGTERM then SIGKILL
  idleTimeoutMs: 0,            // no-stdout/no-stderr cap; 0 = off
  maxOutputBytes: 0,           // transcript cap; 0 = disabled
  killGraceMs: 5000,           // delay between SIGTERM and SIGKILL
};



export function transcriptJobDir(jobId) {
  return join(transcriptsDir(), jobId);
}

// Active-run liveness tracking (activeRunsDir, isPidAlive, writeActiveRun,
// readActiveRun, findRunningProcess, getActiveRun, clearActiveRun) and
// killActiveRun (issue #47, /tick kill) live in run-registry.mjs — not
// here. That module imports writeAtomic from this one; keeping the
// liveness/kill concern out of catalog.mjs (which now means "jobs CRUD +
// lock") avoids re-spreading the grab-bag that issue #43 consolidated.

export function cleanupJobArtifacts(id, { stderr }) {
  for (const p of JOB_LOG_FILES.map((suffix) => join(logsDir(), `${id}${suffix}`))) {
    try { unlinkSync(p); } catch (err) {
      if (err && err.code === "ENOENT") continue;
      stderr.write(`pi-tick: delete: ${err.message}\n`);
    }
  }
  try { rmSync(transcriptJobDir(id), { recursive: true, force: true }); } catch (err) {
    if (err && err.code === "ENOENT") return;
    stderr.write(`pi-tick: delete: ${err.message}\n`);
  }
}

export function safeTimestamp(iso) {
  return iso.replace(/[:.]/g, "-");
}

export function transcriptPathFor(jobId, startedAtIso, runId) {
  return join(transcriptJobDir(jobId), `${safeTimestamp(startedAtIso)}_${runId}.jsonl`);
}

export function ensureDataDirs() {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  mkdirSync(logsDir(), { recursive: true, mode: 0o700 });
  mkdirSync(transcriptsDir(), { recursive: true, mode: 0o700 });
  createEmptyCatalog();
}

// No-clobber create: a plain existsSync+writeAtomic would let a first-use
// process replace a catalog another process had just filled under the lock.
// The tmp file is hard-linked into place (fails with EEXIST if jobs.json
// exists) so readers never see a partial file either.
function createEmptyCatalog() {
  if (existsSync(jobsFile())) return;
  const tmp = `${jobsFile()}.${process.pid}.init.tmp`;
  writeAtomic(tmp, { version: SCHEDULE_VERSION, jobs: [] });
  try {
    linkSync(tmp, jobsFile());
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  } finally {
    try { unlinkSync(tmp); } catch { /* */ }
  }
}


let writeAtomicCounter = 0;
export function writeAtomic(path, obj) {
  const tmp = `${path}.${process.pid}.${writeAtomicCounter++}.tmp`;
  const data = JSON.stringify(obj, null, 2);
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

// runs.jsonl rotation (issue #31): once the file exceeds this size it is
// renamed to `<path>.1` (a single generation; an older .1 is overwritten).
// Readers (tailRunLines in format.mjs) consult both files.
export const RUNS_MAX_BYTES = 10 * 1024 * 1024;
const ROTATE_LOCK_STALE_MS = 30_000;

function runsMaxBytes() {
  const n = Number(process.env.PI_TICK_RUNS_MAX_BYTES);
  return Number.isSafeInteger(n) && n > 0 ? n : RUNS_MAX_BYTES;
}

// Rotate under a tiny exclusive lock file so two appenders that both saw an
// oversized file cannot rename twice (the second rename would clobber .1 with
// the fresh, nearly empty file). The size is re-checked inside the lock. An
// appender that already has the old file open just appends to the rotated
// copy, so no line is lost. If the lock is held, skip: the other process is
// rotating.
function rotateIfLarge(path, maxBytes) {
  let size;
  try { size = statSync(path).size; } catch { return; }
  if (size <= maxBytes) return;
  const lock = `${path}.rotate.lock`;
  let fd;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch (err) {
    if (err && err.code === "EEXIST") {
      try {
        if (Date.now() - statSync(lock).mtimeMs > ROTATE_LOCK_STALE_MS) unlinkSync(lock);
      } catch { /* */ }
    }
    return;
  }
  try {
    closeSync(fd);
    try {
      if (statSync(path).size > maxBytes) renameSync(path, `${path}.1`);
    } catch { /* best effort */ }
  } finally {
    try { unlinkSync(lock); } catch { /* */ }
  }
}

export function appendJsonl(path, obj) {
  const data = JSON.stringify(obj);
  rotateIfLarge(path, runsMaxBytes());
  // Open with mode 0600 so a newly created file is never briefly
  // world-readable (previously created with the umask default, then chmodded).
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, data + "\n");
  } finally {
    closeSync(fd);
  }
}

export function ensureFileMode(path, mode) {
  try {
    const s = statSync(path);
    if ((s.mode & 0o777) !== mode) {
      chmodSync(path, mode);
    }
  } catch {
  }
}

export function loadCatalog() {
  ensureDataDirs();
  const raw = readFileSync(jobsFile(), "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.jobs)) {
    throw new Error(`catalog at ${jobsFile()} is malformed: missing 'jobs' array`);
  }
  // A catalog written by a newer pi-tick may use fields this code would
  // silently drop on the next save. Refuse rather than downgrade it.
  if (typeof parsed.version === "number" && parsed.version > SCHEDULE_VERSION) {
    throw new PiTickError(
      `catalog at ${jobsFile()} is version ${parsed.version}, newer than this pi-tick supports (${SCHEDULE_VERSION}); update pi-tick (this may be an older checkout or install)`,
      1,
    );
  }
  return parsed;
}

export function saveCatalog(catalog) {
  writeAtomic(jobsFile(), catalog);
}

export function findJob(catalog, id) {
  return catalog.jobs.find((j) => j.id === id) || null;
}

// An existing job whose id equals `id` ignoring case. macOS (APFS) is
// case-insensitive by default, so `Nightly` and `nightly` would share their
// plist/log/active-run/transcript paths.
export function findJobIgnoreCase(catalog, id) {
  const lower = String(id).toLowerCase();
  return catalog.jobs.find((j) => String(j.id).toLowerCase() === lower) || null;
}

// Claim a one-shot job before spawning Pi. The catalog lock makes this
// compare-and-set safe when cron/launchd delivers duplicate or concurrent
// invocations. Returning a copy keeps callers from accidentally mutating the
// catalog outside the lock.
export async function claimOnceJob(id, { missed = false } = {}) {
  let claimed = null;
  await withCatalogLock(async () => {
    const catalog = loadCatalog();
    const job = findJob(catalog, id);
    if (!job || job.schedule?.kind !== "once" || !job.enabled || job.onceConsumedAt) return;
    const consumedAt = new Date().toISOString();
    job.enabled = false;
    job.onceConsumedAt = consumedAt;
    // `missed`: the slot passed beyond the grace window, so the job is retired
    // without running (issue #25). onceMissedAt lets list/show tell it apart.
    if (missed) job.onceMissedAt = consumedAt;
    job.updatedAt = consumedAt;
    saveCatalog(catalog);
    claimed = JSON.parse(JSON.stringify(job));
  });
  return claimed;
}

export function catalogLockPath() {
  return jobsFile() + ".lock";
}

const ACQUIRE_TIMEOUT_MS = 10_000;
// Catalog mutations take well under 1ms, so a lock held longer than this is
// almost certainly abandoned by a crashed process, not legitimate contention.
// Must stay comfortably below ACQUIRE_TIMEOUT_MS: a contender that arrives
// after a crash needs the stale-lock reap to fire before its own deadline,
// or it times out for no reason (see issue #52).
const STALE_LOCK_MS = 5_000;
const RETRY_INTERVAL_MS = 50;
// A lock whose owner pid is still alive is never reaped for age alone (a
// holder stalled on fsync or a slow `crontab` would lose its lock mid
// read-modify-write). The cap covers a crashed owner whose pid was recycled.
const LIVE_OWNER_MAX_MS = 10 * 60_000;

// Lock design (issue #22).
//
// Acquire is `openSync(lockPath, "wx")` and we write a unique owner token
// (`pid:uuid`) into the file.
//
// Stale reaping must not let two waiters that both judged the same lock
// stale destroy each other's *fresh* lock. A bare unlink after a stale stat
// is a check-then-act race. So reaping is serialized by a second short-lived
// mutex (`<lock>.reap`, also `wx`): only its holder may reap. Under it, the
// reaper re-stats the lock and, if it is still stale, renames it to a unique
// name and verifies (ino + mtime) that it moved the very file it judged
// stale. While the stale lock exists no `wx` acquire can succeed, so the only
// way the file could change underneath us is its own (resumed) holder
// releasing it; in that vanishingly rare case the identity check fails and
// we put the file back with `link` (no-clobber) rather than delete it.
// A crashed reaper leaves `<lock>.reap` behind; it is removed by age the same
// way (it is held for microseconds, so staleMs is very generous).
//
// Release only unlinks the lock if it still contains our token, so a holder
// that was reaped (e.g. after a long suspend) cannot delete the lock of
// whoever acquired it afterwards.

function readToken(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function ownerAlive(token) {
  const pid = Number.parseInt(token ?? "", 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function isStale(path, st, staleMs) {
  const age = Date.now() - st.mtimeMs;
  if (age <= staleMs) return false;
  return age > LIVE_OWNER_MAX_MS || !ownerAlive(readToken(path));
}

// Returns true if the caller should retry acquiring immediately.
function tryReapStale(path, staleMs) {
  const reapPath = path + ".reap";
  let rfd;
  try {
    rfd = openSync(reapPath, "wx", 0o600);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try {
      const st = statSync(reapPath);
      if (st.mtimeMs + staleMs < Date.now()) {
        const tmp = `${reapPath}.stale.${process.pid}.${randomUUID()}`;
        renameSync(reapPath, tmp);
        try { unlinkSync(tmp); } catch { /* */ }
      }
    } catch { /* */ }
    return false;
  }
  try {
    let st;
    try { st = statSync(path); } catch (e) {
      if (e.code === "ENOENT") return true;
      throw e;
    }
    if (!isStale(path, st, staleMs)) return true; // fresh now, or owner alive
    const tmp = `${path}.stale.${process.pid}.${randomUUID()}`;
    try { renameSync(path, tmp); } catch (e) {
      if (e.code === "ENOENT") return true;
      throw e;
    }
    let moved;
    try { moved = lstatSync(tmp); } catch { return true; }
    if (moved.ino === st.ino && moved.mtimeMs === st.mtimeMs) {
      try { unlinkSync(tmp); } catch { /* */ }
    } else {
      // Not the file we judged stale: restore without clobbering a new lock.
      try { linkSync(tmp, path); } catch { /* someone already re-acquired */ }
      try { unlinkSync(tmp); } catch { /* */ }
    }
    return true;
  } finally {
    try { closeSync(rfd); } catch { /* */ }
    try { unlinkSync(reapPath); } catch { /* */ }
  }
}

export async function withCatalogLock(fn, opts = {}) {
  ensureDataDirs();
  return withFileLock(catalogLockPath(), fn, opts);
}

// The same lock scheme for any other file in the data dir (e.g. the cron
// backend's crontab read-modify-write). `opts.what` names it in the timeout error.
export async function withFileLock(lockPath, fn, opts = {}) {
  const acquireMs = opts.acquireMs ?? ACQUIRE_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? STALE_LOCK_MS;
  const retryMs = opts.retryMs ?? RETRY_INTERVAL_MS;
  const deadline = Date.now() + acquireMs;
  const token = `${process.pid}:${randomUUID()}`;
  let fd = -1;
  const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  while (true) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      try { writeSync(fd, token); } catch { /* ownership unverifiable; release will skip */ }
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let st;
      try {
        st = statSync(lockPath);
      } catch (e) {
        if (e.code === "ENOENT") continue;
        throw e;
      }
      if (isStale(lockPath, st, staleMs) && tryReapStale(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new PiTickError(`could not acquire ${opts.what ?? "catalog"} lock`, 1);
      }
      await sleepAsync(retryMs);
    }
  }
  try {
    return await fn();
  } finally {
    try { closeSync(fd); } catch { /* */ }
    // Only remove the lock if it is still ours.
    if (readToken(lockPath) === token) {
      try { unlinkSync(lockPath); } catch { /* */ }
    }
  }
}

let configWarned = false;
// Test hook: lets a test observe the once-per-process warning again.
export function resetConfigWarning() { configWarned = false; }

// A corrupt config.json must never break runs or consume one-shot jobs
// (issue #29). Default: fall back to defaults and warn once on stderr.
// `strict: true` (used by `pi-tick config get`) throws instead so the problem
// is reported rather than hidden behind defaults.
export function loadConfig({ stderr = process.stderr, strict = false } = {}) {
  let parsed;
  try {
    parsed = readConfigObject();
  } catch (err) {
    if (strict) throw err;
    if (!configWarned) {
      configWarned = true;
      try { stderr.write(`pi-tick: warning: ${err.message}; using defaults\n`); } catch { /* */ }
    }
    return { defaultModel: null, worktreeDir: null, onFailure: null };
  }
  // Be lenient: drop junk fields, keep `defaultModel` if it's a non-empty
  // string and `worktreeDir` / `onFailure` if they are absolute paths.
  const dm = typeof parsed.defaultModel === "string" && parsed.defaultModel.length > 0
    ? parsed.defaultModel
    : null;
  const wd = typeof parsed.worktreeDir === "string" && isAbsolute(parsed.worktreeDir)
    ? parsed.worktreeDir
    : null;
  const of = typeof parsed.onFailure === "string" && isAbsolute(parsed.onFailure)
    ? parsed.onFailure
    : null;
  return { defaultModel: dm, worktreeDir: wd, onFailure: of };
}

// The raw parsed config.json ({} when missing), unknown keys included.
// Throws PiTickError when the file is not a JSON object.
function readConfigObject() {
  const p = configFile();
  if (!existsSync(p)) return {};
  let parsed;
  let problem = null;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) problem = "expected a JSON object";
  } catch (err) {
    problem = err && err.message ? err.message : String(err);
  }
  if (problem) throw new PiTickError(`config file ${p} is invalid (${problem})`, 1);
  return parsed;
}

// Read-modify-write of config.json under a lock, on the raw object so keys
// this version does not know (written by a newer pi-tick) survive. An invalid
// file is an error, not silently replaced by defaults: that would lose the
// user's other settings.
export async function updateConfig(mutate) {
  ensureDataDirs();
  return withFileLock(configFile() + ".lock", () => {
    saveConfig(mutate(readConfigObject()));
  }, { what: "config" });
}

export function saveConfig(cfg) {
  writeAtomic(configFile(), cfg);
}

// Weekday numbering, next-fire date math (nextDailyAt/nextWeeklyAt), and
// general display formatters (formatLocal/durationSeconds/tailLines) used
// to live here — this module's own scope had crept to "jobs CRUD + lock
// + date math + formatters + file utilities". They now live in
// schedule.mjs and format.mjs, which also retires the import-cycle
// workaround that used to keep formatters here so transcript-view.mjs
// wouldn't have to depend on tick-core.mjs (issue #58).
