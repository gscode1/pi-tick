// commands/delete.mjs — `pi-tick delete <id>`.

import { ensureDataDirs, loadCatalog, findJob, findJobIgnoreCase, withCatalogLock, saveCatalog, cleanupJobArtifacts, loadConfig } from "../catalog.mjs";
import { ISOLATE_WORKTREE, worktreeRootCandidates, cleanupWorktreeLeftovers, listTickBranches } from "../worktree.mjs";
import { getActiveRun, activeOwnerId } from "../run-registry.mjs";
import { parseFlags } from "../argv.mjs";
import { fail } from "../errors.mjs";
import { validateId } from "../validate.mjs";
import { existsSync } from "node:fs";
import { activeBackend } from "../backend-info.mjs";
import { exactPlistFiles } from "../backends/launchd.mjs";

export async function cmdDelete(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const flags = parseFlags(argv, { flags: [], positionals: 1 });
  const pos = flags._;
  if (pos.length < 1) fail(`delete requires a job id`, 2);
  const id = pos[0];
  validateId(id);

  ensureDataDirs();
  let pre;
  try {
    pre = loadCatalog();
  } catch (err) {
    fail(`failed to read catalog: ${err.message}`, 1);
  }
  const preJob = findJob(pre, id);
  if (!preJob) {
    // Orphan cleanup (launchd): no catalog entry, but plist files for exactly
    // this id remain (e.g. from an older delete). Remove only those.
    const backend = activeBackend();
    // Job ids are case-sensitive but default APFS is not: `Foo` must never
    // clean up (or be mistaken for) job `foo`'s files.
    const similar = findJobIgnoreCase(pre, id);
    if (similar) fail(`no such job '${id}'; did you mean '${similar.id}'? (ids are case-sensitive; nothing deleted)`, 1);
    if (backend.name === "launchd" && exactPlistFiles(id).length > 0) {
      const r = await backend.unregisterAndDelete(id);
      if (!r.ok) fail(r.error, 1);
      stdout.write(`no such job '${id}' in catalog; removed orphan launchd plist file(s)\n`);
      return 0;
    }
    stderr.write(`pi-tick: no such job: ${id}\n`);
    return 0;
  }

  // Slow backend call: OUTSIDE the lock (see commands/enable.mjs for why).
  // Always run: launchd leaves a .plist.disabled that unregisterAndDelete also
  // removes, and cron may still hold an entry for a catalog-disabled job (a
  // one-shot whose self-unregister failed). Both are idempotent when nothing
  // is registered (cron does not even rewrite the crontab).
  const r = await activeBackend().unregisterAndDelete(id);
  if (!r.ok) {
    // A disabled job has nothing live to protect; don't let an unreadable
    // crontab block deleting it.
    if (preJob.enabled) fail(r.error, 1);
    stderr.write(`pi-tick: warning: could not clean up scheduler entry for '${id}': ${r.error}\n`);
  }

  await withCatalogLock(async () => {
    const catalog = loadCatalog();
    const job = findJob(catalog, id);
    if (!job) {
      // Concurrent delete already removed it; nothing to do.
      return;
    }
    catalog.jobs = catalog.jobs.filter((j) => j.id !== id);
    saveCatalog(catalog);
  });

  // Sweep logs + transcripts. Runs unconditionally — including for
  // disabled jobs (where the backend unregister was skipped) — so
  // no per-job artifacts survive a delete on either backend.
  cleanupJobArtifacts(id, { stderr });

  // Worktree-isolated jobs: remove leftover worktree directories of crashed
  // runs. The `tick/<id>/*` branches are the job's output and are never
  // deleted here; say how to remove them.
  let keptBranches = [];
  if (preJob.isolate === ISOLATE_WORKTREE) {
    let configRoot = null;
    try { configRoot = loadConfig({ stderr }).worktreeDir; } catch { /* default roots */ }
    try {
      // A run still in flight keeps its worktree (the directory is named
      // after the run's owner id) and removes it itself when it finishes.
      const live = getActiveRun(id);
      cleanupWorktreeLeftovers(preJob, worktreeRootCandidates(preJob, configRoot), { stderr, skipRunId: live ? activeOwnerId(live) : null });
    } catch (err) {
      stderr.write(`pi-tick: delete: worktree cleanup: ${err.message}\n`);
    }
    keptBranches = existsSync(preJob.cwd) ? listTickBranches(preJob.cwd, id) : [];
  }

  stdout.write(`deleted job '${id}'\n`);
  if (keptBranches.length > 0) {
    const repo = `'${preJob.cwd.replace(/'/g, "'\\''")}'`;
    stdout.write(`kept ${keptBranches.length} branch(es) tick/${id}/* in ${preJob.cwd}; remove them with:\n`);
    stdout.write(`  git -C ${repo} for-each-ref --format='%(refname:short)' refs/heads/tick/${id}/ | xargs git -C ${repo} branch -D\n`);
  }
  return 0;
}
