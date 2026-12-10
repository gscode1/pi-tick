// retry.mjs — the `--retries N --retry-delay <dur>` policy (issue #62):
// bounds, parsing, the backoff schedule and which run outcomes may be
// retried. Pure; runner.mjs owns the retry loop itself.
//
// A retry re-runs the agent inside the same runner process (one chain = one
// slot, one cancellation identity); it is never a second scheduler fire.

import { fail } from "./errors.mjs";

export const RETRY_MAX = 5;
export const RETRY_DELAY_DEFAULT_MS = 30_000;
export const RETRY_DELAY_MIN_MS = 1_000;
export const RETRY_DELAY_MAX_MS = 60 * 60 * 1000;

// Schedule kinds that may retry. An interval job's next fire is its retry.
export const RETRY_KINDS = ["daily", "weekly", "once", "cron"];

// `--retries`: a plain integer 0..RETRY_MAX (0 = off).
export function parseRetries(raw) {
  if (raw === true) fail(`--retries requires a value`, 2);
  const str = String(raw);
  if (!/^\d+$/.test(str) || Number(str) > RETRY_MAX) {
    fail(`--retries must be an integer from 0 to ${RETRY_MAX} (got '${raw}')`, 2);
  }
  return Number(str);
}

// `--retry-delay`: <integer><s|m|h>, 1s..1h. Returns milliseconds.
export function parseRetryDelay(raw) {
  if (raw === true) fail(`--retry-delay requires a value`, 2);
  const str = String(raw);
  const m = /^(\d+)([smh])$/.exec(str);
  const ms = m ? Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2]] : NaN;
  if (!Number.isSafeInteger(ms) || ms < RETRY_DELAY_MIN_MS || ms > RETRY_DELAY_MAX_MS) {
    fail(`--retry-delay must be a whole number followed by s, m or h, from 1s to 1h (got '${raw}')`, 2);
  }
  return ms;
}

// The policy a job runs under: { retries, delayMs }. Defensive against a
// hand-edited catalog: out-of-range values are clamped, and anything that is
// not a retryable schedule kind gets no retries.
export function retryPolicy(job) {
  const kind = job?.schedule?.kind;
  const allowed = kind === undefined || RETRY_KINDS.includes(kind);
  const retries = allowed && Number.isInteger(job?.retries) && job.retries > 0 ? Math.min(job.retries, RETRY_MAX) : 0;
  const raw = Number.isFinite(job?.retryDelayMs) ? job.retryDelayMs : RETRY_DELAY_DEFAULT_MS;
  const delayMs = Math.min(Math.max(raw, RETRY_DELAY_MIN_MS), RETRY_DELAY_MAX_MS);
  return { retries, delayMs };
}

// Wait before retry number `retry` (1-based): the base delay doubled for each
// earlier retry, capped at RETRY_DELAY_MAX_MS.
export function retryDelayFor(policy, retry) {
  return Math.min(policy.delayMs * 2 ** Math.max(0, retry - 1), RETRY_DELAY_MAX_MS);
}

// "30s", "5m", "1h", or seconds when not a whole minute/hour.
export function formatRetryDelay(ms) {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

// One line describing a job's retry policy, or null when it has none.
export function retryLine(job) {
  const { retries, delayMs } = retryPolicy(job);
  if (retries === 0) return null;
  return `retries: ${retries} (delay ${formatRetryDelay(delayMs)}, doubling up to ${formatRetryDelay(RETRY_DELAY_MAX_MS)}; only attempts that ran no tools)`;
}

// Whether a finished attempt may be retried. `record` is the attempt's run
// record; `facts` is what the runner observed about the child:
//   spawned        the child process existed (false for both spawn-error paths)
//   toolEvidence   the agent's event stream showed a tool call or result
//   parseComplete  every stdout line was parsed (none malformed or dropped)
//   forcedDrain    the streams were cut off before they closed
//   transcriptError  a transcript write failed
//   retryAllowed   the adapter's say (lifecycle.getRetryFacts): false for a run
//                  whose output cannot rule out a side effect, e.g. a command
//                  job, or a pi slash-command job whose handler can act
//                  without tools
// Rule: retry only when no side effect can have happened. A child that never
// spawned is always safe. Otherwise an adapter-approved run is safe when it
// failed (non-zero exit or a model error) with a fully observed, tool-free
// event stream. Limits, kills, signals and successes are never retried.
export function attemptRetryable(record, facts) {
  if (!record || record.exitCode === 0) return false;
  if (facts.transcriptError) return false; // would only fail the same way again
  if (record.reason === "spawn_error") return facts.spawned === false;
  if (facts.retryAllowed !== true) return false;
  if (record.reason !== "exit_code" && record.reason !== "model_error") return false;
  if (facts.forcedDrain) return false;
  return facts.spawned === true && facts.parseComplete === true && facts.toolEvidence === false;
}
