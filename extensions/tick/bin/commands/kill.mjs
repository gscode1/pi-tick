// commands/kill.mjs — `pi-tick kill <id> [--grace-ms N]` (issue #47).
// Terminates a job's running process and everything it recursively spawned,
// or cancels a retry chain that is waiting between two attempts (issue #62).
// Looked up via the run-registry's active-run record, not the catalog — a
// run started before a concurrent `pi-tick delete` is still killable.

import { RUNTIME_DEFAULTS } from "../catalog.mjs";
import { parseFlags, flagOptionalU32 } from "../argv.mjs";
import { fail } from "../errors.mjs";
import { validateId } from "../validate.mjs";
import { killActiveRun } from "../run-registry.mjs";

export async function cmdKill(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const flags = parseFlags(argv, { flags: ["grace-ms"], positionals: 1 });
  const pos = flags._;
  if (pos.length < 1) fail(`kill requires a job id`, 2);
  const id = pos[0];
  validateId(id);
  const graceMs = flagOptionalU32(flags, "grace-ms", { allowZero: false }) ?? RUNTIME_DEFAULTS.killGraceMs;

  const result = await killActiveRun(id, { graceMs });
  if (!result.ok) {
    stderr.write(`pi-tick: ${result.error}\n`);
    return 4;
  }
  if (result.alreadyDead) {
    stdout.write(`job '${id}' has no running process (already finished)\n`);
    return 0;
  }
  // A retry chain (--retries) between two attempts: there was no process to
  // kill; the chain is cancelled and its next attempt never starts.
  if (result.retryCancelled) {
    const what = `attempt ${result.attempt}/${result.maxAttempts} will not start`;
    stdout.write(result.pending
      ? `cancelling job '${id}' retries (no process was running; ${what}); the runner has not confirmed yet\n`
      : `cancelled job '${id}' retries (no process was running; ${what})\n`);
    return 0;
  }
  const note = result.orphaned ? "; its runner had already died" : "";
  stdout.write(`killed job '${id}' (pid ${result.pid}, ${result.signal}${note})\n`);
  return 0;
}
