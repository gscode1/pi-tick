// commands/help.mjs — `pi-tick help` / `pi-tick --help` / bare `pi-tick`.

import { getBackend } from "../backends/index.mjs";
import { getMinIntervalSeconds } from "../backend-info.mjs";

export const HELP = `pi-tick — persistent scheduled agent tasks for Pi

Backend: ${getBackend().name} (override with PI_TICK_BACKEND=launchd|cron)
Minimum interval: ${getMinIntervalSeconds()}s (cron cannot express sub-minute)


Usage:
  pi-tick add <id> --prompt "..." --cwd <path> --kind <interval|daily|weekly|once|cron> \\
                   [--minutes N] [--seconds N] [--at ISO-8601] \\
                   [--offset-minutes N] [--offset-seconds N] \\
                   [--time HH:MM] [--days mon,wed,fri] [--cron "<5-field expr>"] \\
                   [--agent pi|command|claude|agy] [--model <id>] [--on-complete <abs path>] [--enabled] \\
                   [--when "<shell cmd>"] [--when-timeout SECONDS] \\
                   [--isolate worktree --base <ref> [--worktree-dir <abs path>] \\
                    [--setup "<shell cmd>"] [--setup-timeout SECONDS]] \\
                   [--retries N [--retry-delay <dur>]] \\
                   [--timeout-ms N] [--idle-timeout-ms N] \\
                   [--max-output-bytes N] [--kill-grace-ms N]
  pi-tick list [--json]
  pi-tick delete <id>
  pi-tick enable <id>
  pi-tick disable <id>
  pi-tick run <id> [--manual [--no-when]]   (--manual runs even if disabled)
  pi-tick kill <id> [--grace-ms N]
  pi-tick log [id] [--limit N] [--failed] [--since <dur>] [--all]
  pi-tick transcripts <id> [--limit N]
  pi-tick show <id> [--run N|--run-id <id>] [--tail M] [--raw] [--no-meta]
  pi-tick show <id> --diff [--run-id <id>]   (diff of an isolated run's branch)
  pi-tick config <set|get|unset> <key> [value]   (keys: default-model, worktree-dir, on-failure)
  pi-tick doctor [id] [--fix] [--json]
  pi-tick help

Interval offsets (--offset-minutes) need whole minutes smaller than the
interval, on a divisor of 60 minutes or an hour count dividing 24 (e.g. 2h +1h).
cron also needs one of those for plain intervals; launchd accepts any >= 5s.

--kind cron takes a standard 5-field expression (minute hour day-of-month
month day-of-week). Each field: *, a value, a list (a,b), a range (a-b),
or a step (*/n, a-b/n); numeric only. Weekday 0 or 7 = Sunday. When both
day-of-month and day-of-week are restricted, either matches (OR); when one
starts with * (incl. */n), the two are ANDed, as in standard cron.
--cron alone implies --kind cron. Examples:
  --cron "0 8-22 * * 1-5"     weekdays, hourly 08:00-22:00
  --cron "0 */3 * * *"        every 3 hours
  --cron "30 9 * * 1-5"       weekdays at 09:30
  --cron "0 10,14,17 * * 1-5" weekdays at 10:00, 14:00, 17:00
On launchd the expression expands to StartCalendarInterval entries
(max 1024; wider expressions and */n day-step intersections with the
other day field, which launchd cannot AND, are rejected at add time).

Jobs are disabled by default; pass --enabled to schedule them.

--agent command runs --prompt as a /bin/sh command line with no model; the
exit code decides success and the last stdout line is the run summary.
--agent claude runs Claude Code headless (claude -p, prompt on stdin,
acceptEdits, user settings only, not retried once started); see README.
--agent agy runs the Antigravity CLI headless (agy --print=<prompt>, prompt
in argv, no permission restriction, conversation deleted after the run, not
retried once started); see README.

--on-complete runs an executable after each run is recorded, with the run
record as JSON on stdin (30s limit). Output: logs/<id>.callback.log.

--when runs a shell command (cwd = the job's, 60s limit, or --when-timeout)
before each fire: exit 0 runs the agent, exit 1 records the run as
"skipped" (no agent, no tokens), any other exit, a signal or a timeout
records "guard_failed". The guard's stdout (64 KiB cap) replaces
{{when.stdout}} in a pi prompt, and is in $PI_TICK_WHEN_STDOUT for command
jobs and --on-complete. "run --manual" runs the guard; --no-when bypasses it.
"log" hides skipped runs unless --all.

--isolate worktree gives every run its own git worktree of --base (a detached
checkout under <worktree root>/<id>/<runId>; root = --worktree-dir, else
"config set worktree-dir", else ~/.pi/agent/tick/worktrees). The agent runs
there; --setup (cwd = the worktree, 300s limit or --setup-timeout) prepares it
(npm ci, copying .env from $PI_TICK_SOURCE_CWD). Afterwards the changes are
committed to branch tick/<id>/<runId> (none if nothing changed) and the
worktree is removed; the run record gains branch and diffstat, --on-complete
receives them, and "show <id> --diff" prints the diff. A run whose worktree or
setup fails is recorded as "worktree_failed" / "setup_failed" without running
the agent. Branches are never deleted by pi-tick.

--retries N (0-5, default 0; daily, weekly, cron and once jobs only) re-runs a
failed attempt inside the same run after --retry-delay (1s-1h, default 30s,
doubled per retry up to 1h). Only attempts that cannot have changed anything
are retried: the agent never started, or a pi run that failed without a single
tool call. Timeouts, kills, signals, guard/setup failures and --agent command/claude/agy
runs that started are never retried. The --when guard, the worktree and
--setup run once; --timeout-ms is one budget for all attempts and waits (a
retry that would not start before it ends is skipped). Each attempt has its
own run record (attempt, finalAttempt) and transcript; only the last one
updates "list" and fires --on-complete. "list" shows "retrying 2/4 at HH:MM"
while waiting; "kill" cancels the wait.

  pi-tick doctor        # find enabled jobs that silently stopped: missing or
                        # changed scheduler entry, node/pi/cwd/--on-complete
                        # path gone (e.g. after an nvm/mise upgrade), missed
                        # fires, failing last run. Exits 1 if any need attention.
  pi-tick doctor --fix  # re-register repairable jobs with fresh node/pi paths

  pi-tick kill <id>  # terminate a running job and everything it spawned;
                     # sends SIGTERM, then SIGKILL after the grace period
                     # (default 5s) if it's still alive

Transcripts: every run writes a per-job JSONL record of pi's full event
stream under ~/.pi/agent/tick/runs/<id>/. Retention is 7 days or 500MB
per job, whichever comes first.

  pi-tick log <id>             # tabular list of recent runs
  pi-tick log <id> --failed    # only non-zero exit
  pi-tick log <id> --since 1h  # only runs in the last hour (s/m/h/d)
  pi-tick transcripts <id>     # list transcript files for a job
  pi-tick show <id>            # chat-style view of the latest transcript
  pi-tick show <id> --raw      # JSONL events, one per line ('event:' prefix)
  pi-tick show <id> --tail 3   # only the last 3 assistant turns
  pi-tick show <id> --run-id abc123  # show a specific run from 'pi-tick log'
  pi-tick show <id> --no-meta  # skip the run header

The chat view renders the user prompt, the agent's thinking, tool calls
and results, and the final answer — like reading a pi session, with
verbose JSON metadata stripped. Pipe --raw output to jq to filter events:
  pi-tick show <id> --raw | sed 's/^event: //' | jq 'select(.type == "message_end")'
`;

export function cmdHelp(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  stdout.write(HELP);
  return 0;
}
