// commands/add.mjs — `pi-tick add <id> ...` and the tick intake it shares
// with the extension's `tick_create` LLM tool (extensions/tick/index.ts).
//
// createTick is the single place that validates, builds the schedule,
// persists to the catalog, and optionally enables a new tick. cmdAdd
// (CLI/argv) and tick_create both call it instead of each re-deriving the
// same logic — previously the tool serialized its typed params into argv
// strings, had the core re-parse them, then made a SECOND call
// (`list --json`) just to recover a job object cmdAdd already held in
// memory.

import { isAbsolute } from "node:path";
import { agentAdapter } from "../agents/index.mjs";
import { ensureDataDirs, loadCatalog, saveCatalog, findJob, findJobIgnoreCase, withCatalogLock } from "../catalog.mjs";
import { parseFlags, flagString, flagOptionalString, flagOptionalU32 } from "../argv.mjs";
import { fail } from "../errors.mjs";
import { PiTickError } from "../catalog.mjs";
import { validateId, validatePrompt, validateCwd, validateExecutable, validateWhen, parseWhenTimeout, validateIsolation, validateRetry } from "../validate.mjs";
import { buildSchedule, KIND_INTERVAL, KIND_DAILY, KIND_WEEKLY, KIND_ONCE, KIND_CRON } from "../schedule.mjs";
import { cmdEnableInternal } from "./enable.mjs";

// `scheduleOpts` is in the shape `buildSchedule` already consumes (the same
// shape `parseFlags` produces: minutes/seconds/"offset-minutes"/
// "offset-seconds"/time/days-as-comma-string) — cmdAdd passes its parsed
// `flags` straight through with zero conversion. Callers with a typed,
// camelCase scheduleValue (the tool) convert once via
// `scheduleOptsFromScheduleValue` below.
export function scheduleOptsFromScheduleValue(kind, scheduleValue) {
  const sv = scheduleValue ?? {};
  const opts = {};
  if (kind === KIND_INTERVAL) {
    if (sv.minutes != null) opts.minutes = sv.minutes;
    if (sv.seconds != null) opts.seconds = sv.seconds;
    if (sv.offsetMinutes != null) opts["offset-minutes"] = sv.offsetMinutes;
    if (sv.offsetSeconds != null) opts["offset-seconds"] = sv.offsetSeconds;
  } else if (kind === KIND_DAILY) {
    if (sv.time) opts.time = sv.time;
  } else if (kind === KIND_WEEKLY) {
    if (sv.time) opts.time = sv.time;
    if (Array.isArray(sv.days) && sv.days.length > 0) opts.days = sv.days.join(",");
  } else if (kind === KIND_ONCE) {
    if (sv.at != null) opts.at = sv.at;
  } else if (kind === KIND_CRON) {
    if (sv.expr != null) opts.cron = sv.expr;
  }
  return opts;
}

// Fails when `id` is taken, exactly or differing only by case (macOS APFS is
// case-insensitive, so such ids would share plist/log/active-run paths).
function assertIdFree(catalog, id) {
  if (findJob(catalog, id)) {
    fail(`job '${id}' already exists; use 'pi-tick delete' first`, 4);
  }
  const clash = findJobIgnoreCase(catalog, id);
  if (clash) {
    fail(`job '${id}' conflicts with existing job '${clash.id}' (ids are case-insensitive: they share files on macOS); pick another id`, 4);
  }
}

export async function createTick(params, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const id = String(params.jobId);
  validateId(id);
  const prompt = String(params.prompt);
  validatePrompt(prompt);
  const cwd = String(params.cwd);
  validateCwd(cwd);
  const kind = String(params.scheduleKind);
  const enabled = params.enabled === true;
  const model = params.model ? String(params.model) : null;
  let agent;
  try { agent = agentAdapter(params.agent == null ? "pi" : String(params.agent)).id; }
  catch (err) { fail(err.message, 2); }
  if (model && !agentAdapter(agent).supportsModel) fail(`${agent} jobs take no --model`, 2);
  const onComplete = params.onComplete == null ? null : params.onComplete;
  if (onComplete !== null && (typeof onComplete !== "string" || !isAbsolute(onComplete))) {
    fail(`--on-complete must be an absolute path to an executable`, 2);
  }
  if (onComplete !== null) validateExecutable(onComplete);
  const when = params.when == null ? null : params.when;
  if (when !== null) validateWhen(when);
  if (params.whenTimeout != null && when === null) fail(`--when-timeout requires --when`, 2);
  const whenTimeout = params.whenTimeout == null ? null : parseWhenTimeout(params.whenTimeout);
  const isolation = validateIsolation({
    isolate: params.isolate, base: params.base, worktreeDir: params.worktreeDir,
    setup: params.setup, setupTimeout: params.setupTimeout, cwd, jobId: id,
  });

  // Runtime controls arrive as plain numbers here (CLI flags are parsed by
  // the caller, the tool's params are already numbers) — reuse
  // flagOptionalU32's validation via a synthetic flags-shaped object so
  // both paths enforce the same non-negative-integer contract.
  const rt = {
    "timeout-ms": params.timeoutMs,
    "idle-timeout-ms": params.idleTimeoutMs,
    "max-output-bytes": params.maxOutputBytes,
    "kill-grace-ms": params.killGraceMs,
  };
  const timeoutMs = flagOptionalU32(rt, "timeout-ms", { allowZero: true });
  const idleTimeoutMs = flagOptionalU32(rt, "idle-timeout-ms", { allowZero: true });
  const maxOutputBytes = flagOptionalU32(rt, "max-output-bytes", { allowZero: true });
  const killGraceMs = flagOptionalU32(rt, "kill-grace-ms", { allowZero: false });

  const schedule = buildSchedule(kind, params.scheduleOpts ?? {});
  // After buildSchedule, so an unknown kind is reported as such.
  const retry = validateRetry({ retries: params.retries, retryDelay: params.retryDelay, kind: schedule.kind });

  // Cheap pre-check outside the lock so we don't acquire+release on a
  // fast-fail duplicate. We re-check under the lock below.
  ensureDataDirs();
  {
    assertIdFree(loadCatalog(), id);
  }

  const now = new Date().toISOString();
  const job = {
    id,
    prompt,
    cwd,
    schedule,
    enabled: false,
    ...(kind === KIND_ONCE ? { onceConsumedAt: null } : {}),
    model,
    ...(agent !== "pi" ? { agent } : {}),
    ...(onComplete ? { onComplete } : {}),
    ...(when !== null ? { when } : {}),
    ...(whenTimeout !== null ? { whenTimeout } : {}),
    ...isolation,
    ...retry,
    piPath: null,
    nodePath: null,
    createdAt: now,
    updatedAt: now,
    lastRun: null,
    // Runtime controls. `null` means "fall back to the runner's default";
    // storing null (rather than the resolved number) lets the runner's
    // default change in a future release without rewriting every job
    // (issue #55 — this used to evaluate DEFAULT_* eagerly at creation
    // time, baking today's default into the catalog forever).
    timeoutMs,
    idleTimeoutMs,
    maxOutputBytes,
    killGraceMs,
  };

  await withCatalogLock(async () => {
    const catalog = loadCatalog();
    // Re-check under the lock: another process may have raced between
    // the pre-check and the wrap.
    assertIdFree(catalog, id);
    catalog.jobs.push(job);
    saveCatalog(catalog);
  });

  if (!enabled) {
    stdout.write(`added job '${id}' (disabled; use 'pi-tick enable ${id}' to schedule)\n`);
    return job;
  }

  // Lock is released by now. cmdEnableInternal re-acquires it on its own
  // when it runs; we must NOT call it inside the wrap above or it would
  // self-deadlock (EEXIST on the second acquire).
  try {
    await cmdEnableInternal(id, { skipCatalogExistsCheck: true, stdout, stderr });
  } catch (err) {
    // Enabling failed: roll the catalog entry back so a retry does not hit
    // "already exists". Done under the catalog lock, and only removes the
    // entry we just wrote (matched by createdAt) and that is still disabled,
    // so a pre-existing or concurrently re-created job is never touched.
    let rollbackError = null;
    try {
      await withCatalogLock(async () => {
        const catalog = loadCatalog();
        const cur = findJob(catalog, id);
        if (cur && cur.createdAt === job.createdAt && cur.enabled !== true) {
          catalog.jobs = catalog.jobs.filter((j) => j !== cur && j.id !== id);
          saveCatalog(catalog);
        }
      });
    } catch (e) {
      rollbackError = e;
    }
    const reason = err && err.message ? err.message : String(err);
    const code = err instanceof PiTickError ? err.code : 1;
    if (rollbackError) {
      fail(`job '${id}' was created but could not be enabled: ${reason} (rollback failed: ${rollbackError.message}; run 'pi-tick delete ${id}')`, code);
    }
    fail(`job '${id}' was not created: enabling failed: ${reason}`, code);
  }
  return findJob(loadCatalog(), id) || job;
}

export async function cmdAdd(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const flags = parseFlags(argv, { flags: ["prompt","cwd","kind","enabled","model","agent","on-complete","when","when-timeout","isolate","base","worktree-dir","setup","setup-timeout","retries","retry-delay","timeout-ms","idle-timeout-ms","max-output-bytes","kill-grace-ms","minutes","seconds","offset-minutes","offset-seconds","time","days","at","cron"], positionals: 1 });
  const pos = flags._;
  if (pos.length < 1) fail(`add requires a job id`, 2);
  const id = pos[0];
  const prompt = flagString(flags, "prompt");
  const cwd = flagString(flags, "cwd");
  // `--cron "<expr>"` alone implies --kind cron; an explicit different kind
  // with --cron is a mistake worth surfacing rather than silently ignoring.
  const kind = flags.kind === undefined && flags.cron !== undefined ? KIND_CRON : flagString(flags, "kind");
  if (flags.cron !== undefined && kind !== KIND_CRON) fail(`--cron requires --kind cron (got --kind ${kind})`, 2);
  const enabled = flags.enabled === true || flags.enabled === "true";
  const model = flagOptionalString(flags, "model");
  const agent = flagOptionalString(flags, "agent");
  const onComplete = flagOptionalString(flags, "on-complete");
  const when = flagOptionalString(flags, "when");
  // A bare `--when-timeout` is `true`; createTick's parseWhenTimeout rejects it.
  const whenTimeout = flags["when-timeout"];
  const isolate = flagOptionalString(flags, "isolate");
  const base = flagOptionalString(flags, "base");
  const worktreeDir = flagOptionalString(flags, "worktree-dir");
  const setup = flagOptionalString(flags, "setup");
  // Bare `--setup-timeout` is `true`; validateIsolation rejects it.
  const setupTimeout = flags["setup-timeout"];
  // Raw values (a bare flag is `true`); createTick's validateRetry rejects those.
  const retries = flags.retries;
  const retryDelay = flags["retry-delay"];
  // A bare value flag becomes `true`, which downstream validators would
  // coerce (Number(true) === 1) or stringify; reject it up front.
  for (const name of ["minutes", "seconds", "offset-minutes", "offset-seconds", "time", "days", "at", "cron"]) {
    if (flags[name] === true) fail(`--${name} requires a value`, 2);
  }
  if (kind === KIND_CRON) {
    for (const other of ["minutes", "seconds", "offset-minutes", "offset-seconds", "time", "days", "at"]) {
      if (flags[other] !== undefined) fail(`--${other} cannot be combined with --kind cron / --cron`, 2);
    }
  }

  await createTick({
    jobId: id,
    prompt,
    cwd,
    scheduleKind: kind,
    scheduleOpts: flags,
    enabled,
    model,
    // CLI-only: the tick_create tool never passes an agent, onComplete,
    // when, isolation or retries (see agents/command.mjs, callback.mjs,
    // guard.mjs, worktree.mjs and retry.mjs).
    agent,
    onComplete,
    when,
    whenTimeout,
    isolate,
    base,
    worktreeDir,
    setup,
    setupTimeout,
    retries,
    retryDelay,
    // Raw flag values (string, `true` for a bare flag, or undefined) —
    // createTick is the single place that runs them through
    // flagOptionalU32's validation, for both this CLI path and the tool.
    timeoutMs: flags["timeout-ms"],
    idleTimeoutMs: flags["idle-timeout-ms"],
    maxOutputBytes: flags["max-output-bytes"],
    killGraceMs: flags["kill-grace-ms"],
  }, { stdout, stderr });

  return 0;
}
