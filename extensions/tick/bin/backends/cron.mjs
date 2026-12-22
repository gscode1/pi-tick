// backends/cron.mjs — Linux user-crontab backend.
//
// One crontab entry per job, written atomically by piping to
// `crontab -`. Each pi-tick entry is preceded by a comment marker
// `# pi-tick: <id>` so we can find and remove our entries without
// clobbering the user's other crontab entries.
//
// Crontab format reminder:
//   # ┌── min (0-59)
//   # │  ┌── hour (0-23)
//   # │  │  ┌── day of month (1-31)
//   # │  │  │  ┌── month (1-12)
//   # │  │  │  │  ┌── day of week (0-6, Sun=0)
//   # │  │  │  │  │
//   *  *  *  *  *  command
//
// Cron's smallest unit is 1 minute; sub-minute intervals are rejected
// (see issue 22). Non-multiple-of-60 seconds are also rejected for
// the same reason.

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { logsDir as defaultLogsDir, dataDir } from "../paths.mjs";
import { withFileLock } from "../catalog.mjs";
import { resolveScheduleFields, intervalCalendarForm, CALENDAR_INTERVAL_HINT } from "../schedule.mjs";
import { parseCronExpr } from "../cron-expr.mjs";

// Cron weekday numbering is identical to launchd: Sun=0..Sat=6. Schedule
// interpretation (hour/minute/weekdays/offset) is shared with the launchd
// backend via resolveScheduleFields, in ../schedule.mjs.

const COMMENT_PREFIX = "# pi-tick: ";
const MIN_INTERVAL_SECONDS = 60; // cron has 1-minute granularity

function labelFor(jobId) {
  return `pi-tick:${jobId}`;
}

// Returns an error string when cron cannot render this interval faithfully.
function intervalError(fields) {
  if (fields.totalSeconds < MIN_INTERVAL_SECONDS) {
    return `interval ${fields.totalSeconds}s is below the cron minimum of ${MIN_INTERVAL_SECONDS}s`;
  }
  if (fields.totalSeconds % 60 !== 0) {
    return `interval ${fields.totalSeconds}s is not a whole number of minutes; cron cannot express sub-minute cadences`;
  }
  const form = intervalCalendarForm(fields.totalSeconds, fields.offsetSeconds);
  if (form.error) {
    return `cron cannot render this interval faithfully: ${form.error} (cron supports ${CALENDAR_INTERVAL_HINT.replace("supported with an offset: ", "")}; offsets must be whole minutes smaller than the interval)`;
  }
  return null;
}

// The env (PATH, PI_TICK_* overrides) of a job's runs lives in a file the
// crontab line sources: inline, a long PATH pushes the line past Debian cron's
// 1000-character limit and `crontab -` refuses the whole crontab.
export function envFilePath(jobId) {
  return join(dataDir(), "cron-env", `${jobId}.sh`);
}

// Build a single cron line for a job. Returns { line, envText } or { error }.
// `envText` is the content of envFilePath(job.id), or "" when the line has none.
export function buildCronLine(job, opts) {
  const s = job.schedule;
  // Accept either a string path or a function returning one; fall back to
  // the default data dir's logs/ if neither is given.
  const logsPath = typeof opts.logsDir === "function" ? opts.logsDir()
    : (opts.logsDir || defaultLogsDir());
  let schedule;
  if (s.kind === "interval") {
    const fields = resolveScheduleFields(s);
    const err = intervalError(fields);
    if (err) return { error: err };
    const minutes = fields.totalSeconds / 60;
    if (fields.offsetSeconds === 0) {
      if (minutes === 1) schedule = "* * * * *";
      else if (minutes < 60) schedule = `*/${minutes} * * * *`;
      else if (minutes === 60) schedule = "0 * * * *";
      else schedule = `0 */${minutes / 60} * * *`;
    } else {
      const form = intervalCalendarForm(fields.totalSeconds, fields.offsetSeconds);
      schedule = `${form.minutes.join(",")} ${form.hours ? form.hours.join(",") : "*"} * * *`;
    }
  } else if (s.kind === "daily") {
    if (typeof s.value.time !== "string" || !/^\d{2}:\d{2}$/.test(s.value.time)) {
      return { error: `daily schedule requires time in HH:MM format (got ${JSON.stringify(s.value.time)})` };
    }
    const fields = resolveScheduleFields(s);
    schedule = `${fields.minute} ${fields.hour} * * *`;
  } else if (s.kind === "weekly") {
    if (typeof s.value.time !== "string" || !/^\d{2}:\d{2}$/.test(s.value.time)) {
      return { error: `weekly schedule requires time in HH:MM format (got ${JSON.stringify(s.value.time)})` };
    }
    const fields = resolveScheduleFields(s);
    schedule = `${fields.minute} ${fields.hour} * * ${fields.weekdays.join(",")}`;
  } else if (s.kind === "once") {
    const fields = resolveScheduleFields(s);
    schedule = `${fields.minute} ${fields.hour} ${fields.day} ${fields.month} *`;
  } else if (s.kind === "cron") {
    // Pass the validated expression through unchanged (whitespace-normalized):
    // cron renders it natively, and rewriting `*/n` as an explicit list would
    // drop the field's star flag and flip Vixie cron's DOM/DOW AND semantics
    // to OR. Weekday 7 (Sunday) is accepted by cron as-is.
    try { schedule = parseCronExpr(s.value?.expr).expr; } catch (err) { return { error: err.message }; }
  } else {
    return { error: `unknown schedule kind: ${s.kind}` };
  }

  const outLog = join(logsPath, `${job.id}.out.log`);
  const errLog = join(logsPath, `${job.id}.err.log`);
  // Crontab runs in a minimal env; use absolute paths and quote them.
  // We intentionally invoke pi-tick.mjs via the node binary: cron
  // has no shebang-resolution guarantee.
  // StandardOutPath equivalent: append stdout+stderr to per-job log.
  // PI_TICK_* overrides set at enable time (see enable.mjs) go into the env
  // file, since cron's env has none of them. So does PATH (opts.envPath), baked
  // like launchd does: cron's own PATH is /usr/bin:/bin, so tools from version
  // managers would be missing.
  const envText = Object.entries({ ...opts.envVars, ...(opts.envPath ? { PATH: opts.envPath } : {}) })
    .filter(([, v]) => v !== undefined && v !== "" && !/\0/.test(String(v)))
    .map(([k, v]) => `export ${k}=${shQuote(v)}\n`)
    .join("");
  const envPrefix = envText ? `. ${quote(envFilePath(job.id))} && ` : "";
  // The env file can hold a newline; a path on the crontab line cannot, so refuse.
  const badPath = [opts.nodePath, opts.cliPath, logsPath, job.id].find((p) => /[\r\n\0]/.test(String(p)));
  if (badPath !== undefined) return { error: `path contains a newline, which a crontab line cannot hold: ${JSON.stringify(badPath)}` };
  const cmd = `${envPrefix}${quote(opts.nodePath)} ${quote(opts.cliPath)} run ${quote(job.id)} >> ${quote(outLog)} 2>> ${quote(errLog)}`;
  const line = `${schedule} ${cmd}`;
  return { line, envText };
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// What register stores and status compares: the line and the env it sources.
function entryFingerprint(line, envText) {
  return fingerprint(envText ? `${line}\n${envText}` : line);
}

// The env file a crontab line sources, or "" (none, or missing).
function readEnvText(jobId, line) {
  if (!line.includes(quote(envFilePath(jobId)))) return "";
  try { return readFileSync(envFilePath(jobId), "utf8"); } catch { return ""; }
}

// The PATH an env file sets, or null.
function envPathOf(envText) {
  const m = envText.match(/^export PATH='((?:[^']|'\\'')*)'$/m);
  return m ? m[1].replace(/'\\''/g, "'") : null;
}

function writeEnvFile(jobId, envText) {
  const p = envFilePath(jobId);
  if (!envText) { rmSync(p, { force: true }); return; }
  mkdirSync(join(dataDir(), "cron-env"), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, envText, { mode: 0o600 });
  renameSync(tmp, p);
}

function quote(s) {
  // Wrap in single quotes; escape any single quote inside. Also escape
  // `%` because cron interprets a bare `%` in a crontab line as a
  // newline + stdin delimiter (so `/opt/%node` would silently truncate
  // the command). `\%` is a literal `%` to cron. Cron strips the backslash
  // of `\%` but a `\\` pair swallows the next backslash, so a literal
  // backslash right before `%` would turn `\\%` back into a bare `%`. Closing
  // and reopening the quotes between them (`\''\%`) keeps it off the `%`.
  return `'${String(s).replace(/'/g, `'\\''`).replace(/\\(?=%)/g, `\\''`).replace(/%/g, "\\%")}'`;
}

export function fingerprint(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// The node and CLI paths of a cron command (`[VAR='v' ...] 'node' 'cli' run`),
// undoing quote()'s escaping. Returns nulls for a hand-edited line we can't parse.
export function parseCronPaths(line) {
  const m = line.match(/'((?:[^']|'\\''|'')*)' '((?:[^']|'\\''|'')*)' run\b/);
  const unq = (w) => w.replace(/\\''\\%|'\\''|\\%/g, (t) => (t === "'\\''" ? "'" : t === "\\%" ? "%" : "\\%"));
  return { nodePath: m ? unq(m[1]) : null, cliPath: m ? unq(m[2]) : null, cwd: null };
}

function readCrontab() {
  const bin = process.env.PI_TICK_CRONTAB || "crontab";
  const res = spawnSync(bin, ["-l"], { encoding: "utf8" });
  if (res.status === 0) return res.stdout || "";
  // crontab -l exits non-zero when the user has no crontab (e.g. never
  // installed one). That's "empty", not an error. BusyBox words it
  // "can't open '<user>': No such file or directory".
  if (res.status === 1 && /no crontab|can't open .*no such file/i.test((res.stderr || "") + (res.stdout || ""))) {
    return "";
  }
  return null; // real error
}

// register/unregister read-modify-write the whole crontab, so concurrent
// invocations (e.g. two `enable`s) would lose each other's edits. Serialize
// them with a lock file in the data dir (same scheme as the catalog lock).
function withCrontabLock(fn) {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  return withFileLock(join(dataDir(), "crontab.lock"), fn, { what: "crontab" });
}

function writeCrontab(content) {
  const bin = process.env.PI_TICK_CRONTAB || "crontab";
  return new Promise((resolve) => {
    const child = spawn(bin, ["-"], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    child.on("error", (err) => resolve({ ok: false, error: err.message }));
    child.on("close", (code) => {
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: `crontab exited ${code}: ${stderr.trim()}` });
    });
    child.stdin.end(content);
  });
}

// True when `line` is the pi-tick run command for `jobId` (`... run 'id' ...`;
// the quotes are optional so hand-edited lines still match).
function isOurCommand(line, jobId) {
  const id = jobId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\brun\\s+'?${id}'?(\\s|$)`).test(line);
}

// ponytail: `ours` is preserved for API parity; current callers ignore it.
// Walk lines instead of splitting on blank lines so a crontab without
// blank separators between entries still gets parsed correctly.
function extractEntries(crontabText, jobId) {
  // Returns { ours, theirs }.
  //   ours:   the removed marker+command line-pair for `jobId`, joined with "\n"
  //           (or null if `jobId` was not present). Kept for API parity.
  //   theirs: every surviving line in original order, trailing "" popped.
  const lines = crontabText.split("\n");
  const ours = [];
  const theirs = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trimEnd() === `${COMMENT_PREFIX}${jobId}`) {
      ours.push(lines[i]);
      // Consume the following line only if it is our command for this id; if
      // the user edited or removed it, drop just the marker and keep their line.
      if (i + 1 < lines.length && isOurCommand(lines[i + 1], jobId)) {
        i++;
        ours.push(lines[i]);
      }
      continue;
    }
    theirs.push(lines[i]);
  }
  if (theirs.length > 0 && theirs[theirs.length - 1] === "") theirs.pop();
  return { ours: ours.length ? ours.join("\n") : null, theirs };
}

// The port both backends implement (issue #62): name, minimumIntervalSeconds,
// and label are plain data; register/unregister/unregisterAndDelete/
// listRegistered are uniformly async. buildCronLine is cron-only and lives
// as a standalone export above, for this module's own tests — not on the
// shared port.
export const cronBackend = {
  name: "cron",
  minimumIntervalSeconds: MIN_INTERVAL_SECONDS,
  label: labelFor,
  scheduleError: (schedule) => {
    if (schedule.kind === "cron") {
      // One crontab line per job — no expansion cap here, only syntax.
      try { parseCronExpr(schedule.value?.expr); return null; } catch (err) { return err.message; }
    }
    if (schedule.kind !== "interval") return null;
    return intervalError(resolveScheduleFields(schedule));
  },
  listRegistered: async () => {
    const text = readCrontab();
    if (text === null) return [];
    const ids = new Set();
    for (const line of text.split("\n")) {
      const m = line.match(/^#\s*pi-tick:\s*([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\s*$/);
      if (m) ids.add(m[1]);
    }
    return [...ids];
  },
  register: async (job, opts) => {
    const built = buildCronLine(job, opts);
    if (built.error) return { ok: false, error: built.error };
    return withCrontabLock(async () => {
      const current = readCrontab();
      if (current === null) {
        return { ok: false, error: "failed to read crontab (is `crontab` installed and on PATH?)" };
      }
      const { theirs } = extractEntries(current, job.id);
      const newBlock = `${COMMENT_PREFIX}${job.id}\n${built.line}`;
      // theirs has no trailing newline; append "\n" only when there's at
      // least one surviving line so we don't write a stray blank line.
      const updated = theirs.join("\n") + (theirs.length ? "\n" : "") + newBlock + "\n";
      // Same fallback as buildCronLine: opts.logsDir may be a function, a
      // string, or absent entirely (issue #57 — `register({})` used to throw
      // because mkdirSync(undefined, ...) is a TypeError).
      const logsPath = typeof opts.logsDir === "function" ? opts.logsDir() : (opts.logsDir || defaultLogsDir());
      mkdirSync(logsPath, { recursive: true, mode: 0o700 });
      writeEnvFile(job.id, built.envText);
      const w = await writeCrontab(updated);
      if (!w.ok) return { ok: false, error: w.error };
      return { ok: true, referencePath: `crontab (entry: ${built.line.slice(0, 60)}...)`, fingerprint: entryFingerprint(built.line, built.envText) };
    });
  },
  // Read-only, and synchronous (unlike the rest of the port) so `list` can
  // stay synchronous. cron has no separate "loaded" state.
  status: (jobId) => {
    const text = readCrontab();
    if (text === null) return { registered: false, loaded: null, fingerprint: null, paths: null, error: "failed to read crontab" };
    const lines = text.split("\n");
    const i = lines.findIndex((l) => l.trimEnd() === `${COMMENT_PREFIX}${jobId}`);
    if (i < 0 || i + 1 >= lines.length || !isOurCommand(lines[i + 1], jobId)) {
      return { registered: false, loaded: null, fingerprint: null, paths: null };
    }
    const line = lines[i + 1];
    const envText = readEnvText(jobId, line);
    return {
      registered: true, loaded: true, fingerprint: entryFingerprint(line, envText),
      paths: { ...parseCronPaths(line), envPath: envPathOf(envText) },
    };
  },
  unregister: async (jobId) => withCrontabLock(async () => {
    const current = readCrontab();
    if (current === null) return { ok: false, error: "failed to read crontab" };
    const { ours, theirs } = extractEntries(current, jobId);
    // Nothing of ours to remove: leave the user's crontab untouched.
    if (ours === null) {
      rmSync(envFilePath(jobId), { force: true });
      return { ok: true, referencePath: "crontab (no entry to remove)" };
    }
    // theirs already has the trailing empty line popped; join with "\n".
    // If everything else is empty, write a single trailing newline so
    // crontab doesn't choke on a totally empty file.
    const finalContent = theirs.length === 0 ? "\n" : theirs.join("\n") + "\n";
    const w = await writeCrontab(finalContent);
    if (!w.ok) return { ok: false, error: w.error };
    rmSync(envFilePath(jobId), { force: true });
    return { ok: true, referencePath: "crontab (entry removed)" };
  }),
  unregisterAndDelete: async (jobId) => {
    // Same as unregister: removal from crontab IS the delete.
    return cronBackend.unregister(jobId);
  },
};
