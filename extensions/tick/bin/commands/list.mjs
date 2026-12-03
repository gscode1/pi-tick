// commands/list.mjs — `pi-tick list [--json]`.

import { ensureDataDirs, loadCatalog } from "../catalog.mjs";
import { parseFlags } from "../argv.mjs";
import { fail } from "../errors.mjs";
import { getActiveRun } from "../run-registry.mjs";
import { formatLocal, durationSeconds } from "../format.mjs";
import { formatSchedule, formatNextFire, printTable } from "../display.mjs";
import { diagnoseJob } from "./doctor.mjs";

// "stale" (scheduler entry or a baked path is broken) or "overdue" (missed
// its last expected fire) when `pi-tick doctor` would flag the job.
function enabledStatus(job) {
  const { status } = diagnoseJob(job, { running: false });
  return status === "stale" || status === "overdue" ? status : "scheduled";
}

// Status of a job with an active run: "running", or for a retry chain
// (--retries) waiting between two attempts, "retrying 2/4 at HH:MM" (the
// attempt it will start, of how many at most, and when; local time).
export function activeStatus(active) {
  if (active.state !== "retrying") return "running";
  const d = new Date(active.retryAt);
  const pad = (n) => String(n).padStart(2, "0");
  const at = Number.isNaN(d.getTime()) ? "" : ` at ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `retrying ${active.attempt ?? "?"}/${active.maxAttempts ?? "?"}${at}`;
}

export function cmdList(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const flags = parseFlags(argv, { flags: ["json"], positionals: 0 });
  const wantJson = flags.json === true || flags.json === "true";

  ensureDataDirs();
  let catalog;
  try {
    catalog = loadCatalog();
  } catch (err) {
    fail(`failed to read catalog: ${err.message}`, 1);
  }

  if (wantJson) {
    stdout.write(JSON.stringify(catalog.jobs, null, 2) + "\n");
    return 0;
  }

  if (catalog.jobs.length === 0) {
    stdout.write("(no jobs)\n");
    return 0;
  }

  // Header + rows.
  const headers = ["id", "enabled", "status", "kind", "schedule", "next-fire", "runner-finished", "runner-exit", "duration"];
  const rows = catalog.jobs.map((j) => {
    const active = getActiveRun(j.id);
    const enabled = j.enabled ? "yes" : "no";
    const status = active ? activeStatus(active) : (j.enabled ? enabledStatus(j) : (j.onceMissedAt ? "missed" : "disabled"));
    const sched = formatSchedule(j.schedule);
    const next = j.enabled ? formatLocal(formatNextFire(j.schedule)) : "--";
    const lastFinished = active ? "--" : (j.lastRun ? formatLocal(j.lastRun.finishedAt) : "never");
    const exit = active ? "--" : (j.lastRun ? String(j.lastRun.exitCode) : "--");
    // A retry chain counts from its first attempt.
    const activeSince = active && (active.chainStartedAt || active.startedAt);
    const duration = active
      ? (activeSince ? `${durationSeconds(activeSince, new Date().toISOString())}s` : active.durationText || "--")
      : (j.lastRun ? `${durationSeconds(j.lastRun.startedAt, j.lastRun.finishedAt)}s` : "--");
    return [j.id, enabled, status, j.schedule.kind, sched, next, lastFinished, exit, duration];
  });

  printTable([headers, ...rows], { stdout });
  return 0;
}
