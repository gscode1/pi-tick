// commands/show.mjs — `pi-tick show <id> [--run N|--run-id <id>] [--tail M] [--raw] [--no-meta]`.

import { parseFlags } from "../argv.mjs";
import { fail } from "../errors.mjs";
import { findJob, loadCatalog, loadConfig } from "../catalog.mjs";
import { gitSync, worktreeRoot } from "../worktree.mjs";
import { validateId } from "../validate.mjs";
import { retryLine } from "../retry.mjs";
import { readTail, compareNewestFirst, tailRunLines } from "../format.mjs";
import {
  listTranscriptFiles, parseTranscriptFilename, findRunRecord,
  formatRunHeader, prettyPrintTranscript,
} from "../transcript-view.mjs";

// Upper bound on how much of a transcript `show` loads into memory. Larger
// transcripts are tailed (the newest SHOW_MAX_BYTES), with a note.
export const SHOW_MAX_BYTES = 32 * 1024 * 1024;
function showMaxBytes() {
  const n = Number(process.env.PI_TICK_SHOW_MAX_BYTES);
  return Number.isSafeInteger(n) && n > 0 ? n : SHOW_MAX_BYTES;
}

// `show <id> --diff [--run-id <id>]`: the diff of the job's most recent
// isolated run that produced a branch (or of the named run), i.e.
// `git diff <baseSha>..<branch>` in the job's cwd.
function showDiff(id, runId, { stdout, stderr }) {
  let job;
  try { job = findJob(loadCatalog(), id); } catch (err) { fail(`failed to read catalog: ${err.message}`, 1); }
  if (!job) fail(`no such job: ${id}`, 4);
  let rec = null;
  let named = null;
  for (const line of tailRunLines(Infinity)) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.jobId !== id) continue;
    if (runId !== null && r.runId === runId) named = r;
    if (r.branch && r.baseSha && (runId === null || r.runId === runId)) rec = r;
  }
  if (!rec) {
    if (runId !== null) {
      fail(named ? `run ${runId} of job '${id}' has no branch (the agent changed nothing)` : `no run '${runId}' for job '${id}'`, 4);
    }
    stdout.write(job.isolate
      ? `(no run of job '${id}' has produced a branch yet; runs that change nothing leave none)\n`
      : `(job '${id}' is not worktree-isolated; --diff needs a job added with --isolate worktree)\n`);
    return 0;
  }
  const r = gitSync(["diff", "--no-ext-diff", `${rec.baseSha}..${rec.branch}`, "--"], { cwd: job.cwd });
  if (!r.ok) fail(`cannot diff ${rec.branch} in ${job.cwd}: ${r.message} (was the branch deleted?)`, 1);
  stderr.write(`pi-tick: run ${rec.runId}: ${rec.branch} (base ${rec.baseRef ?? "?"} ${String(rec.baseSha).slice(0, 12)}) in ${job.cwd}\n`);
  stdout.write(r.stdout);
  if (r.stdout === "") stdout.write("(empty diff)\n");
  return 0;
}

export function isolationLine(job, configRoot = null) {
  if (!job?.isolate) return null;
  const parts = [`isolation: ${job.isolate} (base ${job.base})`];
  parts.push(`root ${worktreeRoot(job, configRoot)}`);
  if (job.setup) parts.push(`setup '${job.setup}' (timeout ${job.setupTimeout ?? 300}s)`);
  return parts.join(", ");
}

export function cmdShow(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const flags = parseFlags(argv, { flags: ["run","run-id","tail","raw","diff","no-meta"], positionals: 1 });
  const pos = flags._;
  if (pos.length < 1) fail(`show requires a job id`, 2);
  const id = pos[0];
  validateId(id);
  const runId = flags["run-id"] === undefined || flags["run-id"] === true ? null : String(flags["run-id"]);
  const runIdx = flags.run === undefined || flags.run === true ? 0 : Number(flags.run);
  if (runId && flags.run !== undefined) fail(`use either --run or --run-id, not both`, 2);
  if (!Number.isInteger(runIdx) || runIdx < 0) fail(`--run must be a non-negative integer (got '${flags.run}')`, 2);
  let tailTurns = null;
  if (flags.tail !== undefined) {
    tailTurns = flags.tail === true ? 0 : Number(flags.tail);
    if (!Number.isInteger(tailTurns) || tailTurns < 0) {
      fail(`--tail must be a non-negative integer (got '${flags.tail}')`, 2);
    }
  }
  const rawMode = flags.raw === true || flags.raw === "true";
  const noMeta = flags["no-meta"] === true || flags["no-meta"] === "true";

  if (flags.diff === true || flags.diff === "true") return showDiff(id, runId, { stdout, stderr });

  if (!noMeta && !rawMode) {
    let guarded = null;
    let configRoot = null;
    try { guarded = findJob(loadCatalog(), id); } catch { /* no catalog: nothing to show */ }
    if (guarded?.when) stdout.write(`guard (--when): ${guarded.when}${guarded.whenTimeout ? ` (timeout ${guarded.whenTimeout}s)` : ""}\n`);
    if (guarded?.isolate) {
      try { configRoot = loadConfig({ stderr }).worktreeDir; } catch { /* default root */ }
      stdout.write(isolationLine(guarded, configRoot) + "\n");
    }
    const retries = guarded ? retryLine(guarded) : null;
    if (retries) stdout.write(retries + "\n");
  }

  const files = listTranscriptFiles(id).sort(compareNewestFirst);
  if (files.length === 0) {
    stdout.write(`(no transcripts for job '${id}')\n`);
    return 0;
  }
  let file = files[runIdx];
  if (runId) {
    file = files.find((f) => {
      const parsed = parseTranscriptFilename(f.name);
      return parsed && parsed.runId === runId;
    });
    if (!file) fail(`no transcript for job '${id}' with runId '${runId}'`, 4);
  } else if (runIdx >= files.length) {
    fail(`--run ${runIdx} is out of range; only ${files.length} transcript(s) available for '${id}'`, 2);
  }
  const tail = readTail(file.path, { maxBytes: showMaxBytes() });
  const lineSource = tail.lines;
  const truncNote = tail.truncated
    ? `(transcript truncated: showing only the last ${lineSource.length} complete line(s) within ${showMaxBytes()} of ${file.size} bytes; open ${file.path} for the full file)`
    : null;

  if (rawMode) {
    // Emit one event per line for easy piping to `jq`. We tag with `event:`
    // so the user can grep on the prefix. Malformed lines are passed through
    // verbatim with a `raw:` tag so they aren't silently lost.
    if (truncNote) stderr.write(truncNote + "\n");
    for (const line of lineSource) {
      try {
        const evt = JSON.parse(line);
        stdout.write(`event: ${JSON.stringify(evt)}\n`);
      } catch {
        stdout.write(`raw: ${line}\n`);
      }
    }
    return 0;
  }

  const events = [];
  for (const line of lineSource) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* skip non-JSON */ }
  }

  const parsedName = parseTranscriptFilename(file.name);
  const rec = parsedName ? findRunRecord(parsedName.runId) : null;
  if (!noMeta) stdout.write(formatRunHeader(file, rec, id) + "\n");
  if (truncNote) stdout.write(truncNote + "\n");

  // Optionally trim to the last N assistant turns. A "turn" is one
  // assistant `message_end`. We keep everything from the Nth-to-last turn
  // onwards (including the user prompt that precedes it, if any).
  let viewEvents = events;
  if (tailTurns !== null && tailTurns > 0) {
    const turnIdxs = [];
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e && e.type === "message_end" && e.message && e.message.role === "assistant") {
        turnIdxs.push(i);
      }
    }
    if (turnIdxs.length > tailTurns) {
      const start = turnIdxs[turnIdxs.length - tailTurns];
      // Walk back to include the user prompt that triggered this turn, if
      // it lives within a few events.
      let userStart = start;
      for (let j = start - 1; j >= Math.max(0, start - 4); j--) {
        const e = events[j];
        if (e && e.type === "message_end" && e.message && e.message.role === "user") {
          userStart = j;
          break;
        }
      }
      viewEvents = events.slice(userStart);
    }
  }

  // Command jobs store plain script output (which may itself be JSON
  // lines), not agent events: show it verbatim.
  // pi RunRecords carry no `agent`; a corrupt or too-new catalog must not
  // make an old run unviewable, so fall back to pi.
  let agent = rec?.agent;
  if (!agent) {
    try { agent = findJob(loadCatalog(), id)?.agent; } catch { /* treat as pi */ }
  }
  const body = agent === "command"
    ? lineSource.filter((l) => l.trim()).join("\n")
    : prettyPrintTranscript(viewEvents);
  if (body.length === 0) {
    stdout.write("(no renderable content in this transcript)\n");
  } else {
    stdout.write(body);
    if (!body.endsWith("\n")) stdout.write("\n");
  }
  return 0;
}
