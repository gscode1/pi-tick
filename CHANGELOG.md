# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- pi, claude and agy runs are now built and parsed by [`@gscode1/agent-adapters`](https://www.npmjs.com/package/@gscode1/agent-adapters) 0.3.0 (pinned; bundled with the installed CLI under `cli/<version>-<hash>/node_modules/`). Its child environment and process-tree kill are used too; outcome rules, exit codes and retries stay pi-tick's own (#111).
- pi: the prompt goes on stdin instead of argv (`pi -p --mode json --no-session`); it no longer shows in `ps`. A prompt starting with `-`, `@` or `/` (when it is not a slash command) still gets a leading space.
- pi: a json-mode run that exits without `agent_end` fails (`model_error`, "pi ended without agent_end"); one whose last message stopped with `length` fails with "response truncated: output token limit reached".
- pi: `tokens` are summed over every assistant message of the run and include the cache fields; pi's reported cost is recorded as `costUsd`. They used to be the last message's, without cache; a pi run without usage now records `{ input: 0, output: 0 }` instead of no `tokens`, and the `inputTokens`/`outputTokens` aliases are no longer read. The preview joins a message's text parts without a separator.
- pi RPC (slash-command) prompts carry `streamingBehavior: "steer"`.
- agy: the prompt goes on stdin as a stream-json user event (`--input-format stream-json ... -p=`), not as `--print=<prompt>`; it no longer shows in `ps`, and a large `{{when.stdout}}` no longer fails as `spawn_error` (`E2BIG`). Tokens are summed over the run's finished response steps. A `SUCCESS` result that carries an error fails the run; a status-only failure reads `ERROR` instead of `status ERROR`.
- claude: `-` and `@` at the start of a prompt get a leading space, like `/`. Tokens and cost are summed over the run's results. Error texts are `<subtype>: <message>` (e.g. `error_max_turns: Reached maximum number of turns (1)`; was `error_max_turns: max turns reached: ...`).
- pi, claude and agy children get the package's environment: every coding agent's nesting variables are removed (`CLAUDECODE`, `CLAUDE_CODE_*`, `PI_CODING_AGENT*`, `PI_SESSION_*`, `CODEX_*`, `ANTIGRAVITY_*`, ...; pi children used to inherit them all), login variables are kept (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_*`, `PI_CODING_AGENT_DIR`), inherited git locations (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, ...) are removed, and `GIT_TERMINAL_PROMPT=0` is set.
- `pi-tick kill` refuses a recorded pid that does not lead its own process group instead of signalling it.

### Fixed
- cron: the baked `PATH` and `PI_TICK_*` overrides moved from the crontab line into `<data>/cron-env/<id>.sh`, which the line sources. With a long `PATH` the line exceeded Debian cron's 1000-character limit and `enable` failed with "command too long". Re-enable cron jobs to pick this up.
- `list`/`kill` and the overlap check no longer mistake a live run for a dead one when they run with another `TZ` than the runner (process start times are now compared in UTC); a false `orphaned` record was logged and a second run could start.
- `--isolate worktree` with `--setup`: files the agent creates inside a directory that setup created are now committed (they were dropped along with setup's own files).
- `doctor` (and `list`) look for a claude or agy binary on the `PATH` baked into the scheduler entry, not this shell's, so a binary the scheduled run cannot find is reported as `missing-agent`.
- Worktree cleanup no longer trusts a `.git` file the agent rewrote: it deletes a worktree's admin dir only when that dir points back at the worktree (it could delete any directory under a parent named `worktrees`).

## [0.5.0] - 2026-12-03

### Added
- `pi-tick add --agent claude`: runs Claude Code headless (`claude -p --output-format stream-json`, prompt on stdin, `--permission-mode acceptEdits --permission-prompts none`, `--setting-sources user --strict-mcp-config`, `--no-session-persistence`, optional `--model`). Anything beyond edits in `cwd` needs a user-level allow rule in `~/.claude/settings.json`. Claude Code's nesting variables (`CLAUDECODE`, `AI_AGENT`, `CLAUDE_CODE_*`) are removed from its environment; a prompt starting with `/` gets a leading space so the CLI does not swallow it. The final `result` event decides the outcome (`is_error`, `error_max_turns` etc. fail the run with that error; denied tools are named), tokens and `total_cost_usd` are recorded. Not retried once started. CLI-only. See README "Agents".
- `pi-tick add --agent agy`: runs the Antigravity CLI headless (`agy --print=<prompt> --output-format stream-json --disable-slash-commands --mode accept-edits`, optional `--model`). The prompt travels in argv (visible in `ps`; an oversized one fails as `spawn_error`). agy has no permission restriction (`always-proceed`, like pi). The final `result` event decides the outcome (a non-`SUCCESS` status fails the run with its error); tokens are recorded, there is no cost. Each run's saved conversation is deleted afterwards (`agy conversations clean --yes <id>`, best effort, failures noted on stderr and in the transcript). Not retried once started. CLI-only. See README "Agents".
- Agent adapters may define an optional `afterRun` hook, awaited once per attempt after the child exits (agy's conversation cleanup).
- Run records (and `lastRun`) gain an optional `costUsd` (claude jobs); `log` and `show` print it.
- `enable` adds the job's agent binary directory to the baked `PATH`; `doctor` reports a `missing-agent` problem when a claude or agy job's binary is not on `PATH`.

### Changed
- `pi-tick config set/unset` no longer overwrites an invalid `config.json` with defaults (it now fails and leaves the file alone), keeps keys written by a newer pi-tick, and takes a lock (#94).
- Unknown flags (`--enable`, `--retry`, `--timeout`) and extra positionals (`add --prompt summarize the git log`, `--enabled false`) are now usage errors (exit 2) instead of being silently ignored; so is a value on a boolean flag other than `true`/`false` (`run --manual=1` used to be a scheduler run that consumed a one-shot) (#89).
- `once`: `--at` in the second occurrence of a repeated DST fall-back hour is refused, since the scheduler would fire at the first occurrence and the run would be rejected as early (#93).
- `--minutes`/`--seconds` (and offsets) now accept only plain decimal integers and a total of at most 2147483647s; `1e20`, `0x5` or `40000000` minutes no longer render an invalid plist (#91).

### Fixed
- `pi-tick delete` no longer removes the worktree of a run that is still in flight (the run used to fail with a misleading "git not found" and save no branch) (#85).
- A `--isolate worktree` run now holds the job's slot from the start, while its worktree is created, so a second run is refused and `kill`/`list` see the first (#85).
- Worktree cleanup no longer runs a repo-wide `git worktree prune`, which unregistered the user's own linked worktrees whose directory was temporarily absent; only pi-tick's own registration is removed (#85).
- The 7-day retention sweep no longer deletes a worktree that was kept because its work could not be saved to a branch (#85).
- Transcripts: a stderr chunk arriving in the middle of a stdout JSON line no longer splices into it (which made `show` drop that turn); stderr is now written only as whole lines at stdout line boundaries (#87).
- `show` no longer throws on a corrupt or too-new `jobs.json` when viewing a pi run; `show`/`log` find the run record of transcripts older than the last 5000 runs; a single over-long tool-result line now gets a `…(truncated)` marker (#87).
- `help`: the `show --raw | jq` example strips the `event: ` prefix; `readTail` stats the open file descriptor instead of the path (#87).
- A stop or `pi-tick kill` that arrived while the `--when` guard was running no longer starts the agent when the guard still passes: the run is recorded `guard_failed` (#86).
- Output from a background descendant after the agent exited no longer relabels the finished run `idle_timeout` or `output_cap` (#86).
- NUL bytes in `--when` guard output are dropped instead of making the spawn fail (`spawn_error`, retried every attempt) (#86).
- A lock held longer than 5 s (a stalled fsync, a slow `crontab`) is no longer reaped while its owner process is alive, which could lose a concurrent catalog or crontab update (#94).
- The first-use creation of an empty `jobs.json` can no longer replace a catalog another process just wrote (#94).
- The install lock gives up after 30 s but only became reapable after 60 s, so installs failed for up to a minute after a crash; it is now reapable after 20 s (#94).
- `pi-tick kill` rejects ids that are not valid job ids (such as `../x`) (#94).
- `--help`/`-h` after a subcommand (`pi-tick delete a1 --help`) now prints help instead of running the command (#89).
- Prototype member names (`pi-tick constructor`, `add --agent constructor`) are now rejected as unknown subcommands/agents (#89).
- cron: the `PATH` computed at `enable` is now baked into the crontab line (as launchd already did), so scheduled runs find tools under `~/.cargo/bin`, linuxbrew, npm-global or version-manager dirs (#92).
- cron: BusyBox's `crontab -l` message for a missing crontab ("can't open ... No such file") counts as empty, so `enable`/`delete` work on a fresh Alpine account (#92).
- cron: a backslash right before `%` in a path no longer lets cron see a bare `%`, and a newline in the node, CLI or logs path is refused instead of breaking the crontab line (#92).
- Next/previous fire times (`list`, `doctor`) for calendar-form intervals are correct inside the repeated DST hour (#93).
- `list` no longer drops leftover seconds at one hour or more (`3630s` shows `1h 30s`, not `1h`) (#93).
- The install no longer deletes your own files named like old pi-tick files (e.g. an `--on-complete` script `callback.mjs`) on every session start; the old flat layout is removed only on the first install into the versioned layout (#95).
- `doctor` and `list` no longer flag a job overdue right after a run longer than its interval finishes; the overdue baseline now includes the last run's finish time (#95).
- The CLI now waits for stdout/stderr to flush before exiting, so large output piped on macOS (`pi-tick list --json | jq`, `show --raw | ...`) is no longer truncated at 64 KiB; an early-closed reader (`| head`) no longer errors or hangs (#88).
- `delete` with a wrong-case id (`Foo` for `foo`) no longer removes the real job's launchd plist on case-insensitive APFS: it refuses naming the real id, and orphan plist cleanup only matches exact on-disk file names (#90).
- `--isolate worktree`: files created by `--setup` (e.g. a copied `.env`) are now unstaged before the run's commit, so they stay out of the branch even when the agent staged them itself with `git add -A` (#84).
- Slash-command (RPC) jobs: a rejected prompt (`response` with `success:false`, e.g. no API key) now fails the run with pi's error instead of recording exit 0 (#83).
- RPC stdin is now closed on `agent_settled` rather than the first `agent_end`, so follow-up work pi queues after a turn is no longer cut off; a final `agent_end` closes it after a 1s grace for pi versions without `agent_settled` (#83).
- `extension_ui_request` dialogs (select/confirm/input/editor) are answered as cancelled instead of hanging until the wall timeout (#83).
- A slash prompt with leading whitespace is sent left-trimmed, matching the mode decision, so it invokes the command (#83).
- The stderr error signature now prefers a line containing "error"/"No API key" over a trailing path line (#83).
- launchd interval jobs shorter than 10s now set `ThrottleInterval`, so `--seconds 5..9` fires at the requested cadence instead of being throttled to ~10s (#91).

## [0.4.0] - 2026-12-02

### Added
- `pi-tick add --retries N [--retry-delay <dur>]` (`N` 0–5, delay 1s–1h, default 30s, doubled per retry up to 1h; daily, weekly and once jobs): re-runs a failed attempt inside the same run, but only when it cannot have changed anything — the agent never spawned, or a pi run failed with a fully parsed event stream showing no tool call. Timeouts, kills, signals, guard/setup failures and command jobs that started are never retried. The `--when` guard, `--isolate` worktree and `--setup` run once per chain; `--timeout-ms` is one budget for all attempts and waits. Each attempt gets its own transcript and run record (`chainId`, `attempt`, `finalAttempt`); only the final one updates `lastRun` and fires `--on-complete`. `list` shows `retrying 2/4 at HH:MM` while waiting, `kill` cancels the wait, `log`/`show` label attempts. CLI-only (#62).

### Changed
- A `jobs.json` whose `version` is newer than this pi-tick supports is now refused (exit 1, "update pi-tick") instead of being loaded and possibly rewritten with fields dropped; missing, equal or lower versions load as before.
- The CLI install is now atomic and versioned: `session_start`, `npm run sync` and `npm run install:cli` share one installer that writes the code to `~/.pi/agent/tick/cli/<version>-<hash>/` and switches a `cli/current` symlink in one step. `~/.pi/agent/tick/pi-tick.mjs` becomes a small stable shim (same path, so plists, crontab entries and your `pi-tick` symlink keep working), so a scheduled run can no longer load modules from two versions (#32).
- The installer refuses to downgrade: a checkout whose `package.json` version is older than the installed one is skipped. Same version with different content (a dev checkout) still installs; identical content is a no-op.
- Old versions are pruned (the current and the previous one are kept), and the old flat layout is removed on first install, but only the files pi-tick itself used to install there (a fixed list); your own files (e.g. an `--on-complete` script `.mjs`), `jobs.json`, `runs.jsonl`, `logs/`, `runs/` and the rest of your data are untouched.
- A session start that skips the install because the installed CLI is newer now says so.

### Fixed
- launchd: a failed `bootstrap` is retried up to 3 times (300 ms apart) before the previous plist is restored, covering `bootout` completing asynchronously (error 5) (#32).

## [0.3.0] - 2026-11-25

### Added
- `pi-tick add --isolate worktree --base <ref> [--worktree-dir <abs path>] [--setup '<shell cmd>'] [--setup-timeout SECONDS]`: every run gets a fresh detached git worktree of `--base`, runs the agent there (`PI_TICK_WORKTREE` and `PI_TICK_SOURCE_CWD` in its, `--setup`'s and `--on-complete`'s environment), then commits what changed (`git add -A`, `--no-verify`, as `pi-tick`) to branch `tick/<jobId>/<runId>` whatever the outcome (failure, timeout, kill included) and removes the worktree. No changes, no branch. The run record gains `isolate`, `baseRef`, `baseSha`, `branch`, `diffstat` (and `worktreeError`), so `--on-complete` receives the branch. A worktree that cannot be created is `worktree_failed`, a failing `--setup` (300s default limit) is `setup_failed`; neither starts the agent. Files `--setup` leaves untracked (a copied `.env`, `node_modules`) are not committed. The `--when` guard runs first, in `cwd`, so skipped runs cost nothing. `tick/*` branches are never deleted by pi-tick. CLI-only (#67).
- Worktree root: `--worktree-dir`, else `pi-tick config set worktree-dir <abs path>`, else `<dataDir>/worktrees`; the runner appends `<jobId>/<runId>`.
- `pi-tick show <id> --diff [--run-id <id>]` prints the diff of the latest run's branch; `show` prints a job's isolation settings; `pi-tick log` gains a `branch` column when a shown run has one; `pi-tick delete` removes leftover worktree directories and prints how to remove the kept branches; a finished run sweeps leftovers older than 7 days.
- `doctor` flags isolated jobs whose `cwd` is not a git work tree, whose `--base` no longer resolves, or whose configured worktree root is missing or not writable, and reports a `worktree_failed` or `setup_failed` last run as `failing`.
- `pi-tick add --when '<shell cmd>' [--when-timeout SECONDS]`: a guard that runs before each fire (cwd = the job's, 60s default limit). Exit 0 runs the agent; exit 1 records the run as `skipped` (no agent, no transcript, no `--on-complete`); any other exit, a signal, a spawn error or a timeout records `guard_failed`. The guard's stdout (64 KiB cap) replaces `{{when.stdout}}` in a pi prompt as literal text, and is in `PI_TICK_WHEN_STDOUT` for command jobs and `--on-complete`. CLI-only (#66).
- `pi-tick run --manual` runs the guard; `--no-when` bypasses it.
- `pi-tick log` hides `skipped` runs by default with a count of how many; `--all` shows them.
- `doctor` reports a job whose last run was `guard_failed` as `failing`; `skipped` and `guard_failed` count as fires, so guarded jobs are not flagged `overdue`. `pi-tick show` prints a job's guard.
- `pi-tick doctor [id] [--fix] [--json]` finds enabled jobs that silently stopped firing: a missing, unloaded or changed launchd/cron entry, a baked node, CLI, pi, `cwd` or `--on-complete` path that no longer exists (e.g. after an nvm or mise node upgrade), a missed expected fire, or a failing last run. `--fix` re-registers the repairable ones with freshly resolved paths. Also `/tick doctor` (#61).
- `pi-tick list` shows `stale` or `overdue` for enabled jobs doctor would flag.
- On `session_start`, the extension shows one notice when tick jobs need attention.
- `enable` records what it registered (`registration` in `jobs.json`), and both backends gain a read-only `status(id)`.

### Fixed
- Runner: the SIGTERM/SIGINT handlers now stay installed for the whole run, so a termination between phases is recorded as `terminated` instead of killing the runner without a record (#70). SIGHUP/SIGQUIT also terminate and record the run, and a late SIGTERM no longer relabels a cleanly exited run as `terminated`.
- Runner: stdout lines over 1 MB no longer lose `agent_end` (RPC slash-command jobs hung until the wall timeout); false taskflow-failure detection on successful runs; `/tf` quoted arguments with spaces and multi-line prompts. A runner that dies with a live child leaves the run tracked (orphaned), so `kill` and overlap checks still work (#68).
- Backends: a failed launchd re-register restores the previous plist; `enable` on an enabled job and `doctor --fix` skip jobs with an active run; `enable` re-validates `cwd` and `--on-complete`; `PI_TICK_*` overrides are baked into the plist/crontab line; cron crontab edits are serialized and `delete` always unregisters; ids differing only by case are rejected (#68).
- CLI and schedule: daily/weekly next/previous fire no longer leaks a DST shift to other days (wrong `list` times, false `doctor` overdue); `doctor --fix <id>` keeps the id; `log <id>`/`--failed` scan the full history and `--limit` must be an integer; prototype keys such as `--days constructor` are rejected; `show` falls back to the catalog agent; the mise node fallback picks the highest version (#68).

### Docs
- README brought up to date with 0.2.x: agent adapters, `kill`, `show --run-id`, `add` runtime-limit/`--agent`/`--on-complete` flags, `tick_create` runtime args, run `reason` values, token-limit failures on pi 1.1+, log rotation, test count.

## [0.2.1] - 2026-11-22

### Changed
- Tested against pi 1.6: `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` are now dev dependencies at `^1.6.0` (the lockfile had pinned pi 0.79.5), so tests and Renovate track current pi.
- With pi 1.1 or later, a run whose reply is cut off at the model's output token limit is recorded as failed: `pi -p` now exits 1 there and pi's warning becomes the run error. Earlier pi versions exited 0 and the run was recorded as a success.
- `pi-tick run --manual` prints a notice on stderr when it is still waiting for an `--on-complete` callback after a second, instead of looking hung for up to 30s.

### Fixed
- `pi-tick add --on-complete` rejects a path that does not exist, is not a file, or is not executable, instead of only failing later in `logs/<id>.callback.log`.

### Docs
- README: a prompt starting with `--` needs the `--prompt='--foo'` form.

## [0.2.0] - 2026-11-22

### Added
- `pi-tick add --agent command`: run the prompt as a `/bin/sh` command line with no model; exit code decides success and the last stdout line is the summary. CLI-only, not exposed to `tick_create`.
- `pi-tick add --on-complete <abs path>`: run an executable after each run with the run record on stdin. Starts after the run is recorded and inactive, 30s limit, output in `logs/<id>.callback.log` (pruned with the other job logs). CLI-only.
- `scripts/install.mjs` (`npm run install:cli`): install the CLI from a source checkout without opening a pi session.

### Changed
- Jobs run with `PWD` set to the job's cwd.
- Internal: pi invocation (argv plan and RPC/JSON event lifecycle) moved from `runner.mjs` into an agent adapter, `bin/agents/pi.mjs`, behind `agentAdapter()` in `bin/agents/index.mjs`. No behaviour change. Adapter layout adapted from the [samwei12/pi-tick](https://github.com/samwei12/pi-tick) fork (MIT).

### Fixed
- Slash-command (RPC) jobs: `agent_end` with `willRetry` no longer closes pi's stdin, so pi's own retry can finish the run.
- A run whose last assistant message stopped with `aborted` or `toolUse` is now recorded as `model_error` (only `error` was before), when pi exits 0.
- `lastRun.finalTextPreview` now always reflects the last assistant message; a final message with no text no longer shows an earlier message's text.
- Prompts starting with `-` or `@` (e.g. `-x foo`, `--help`, `@file`) are now delivered to pi as the message instead of being parsed as options or file arguments (#41).

## [0.1.6] - 2026-11-12

### Changed
- Interval offsets are rendered as calendar entries on launchd and cron (no more extra hourly runs on launchd; cron now supports offsets); intervals a backend can't express are rejected at add time. `next-fire` accounts for offsets (#24, #27).
- A second run of a job that is already running is refused (manual: exit 5; scheduler: exit 0 with a note). `pi-tick run` stopped by SIGTERM/SIGINT records `terminated` (#26).
- `runs.jsonl` rotates to `runs.jsonl.1` above 10 MB; `show` reads at most the last 32 MB of a transcript (#31).

### Fixed
- Runtime limits (`--timeout-ms`, `--idle-timeout-ms`, `--kill-grace-ms`, `--max-output-bytes`) reject empty, non-integer and out-of-range values; timer delays are capped at 2^31-1 ms so huge values no longer fire after ~1 ms (#20).
- The runner no longer crashes with EPIPE when pi closes stdin early on slash-command jobs, parses a final stdout line without a trailing newline, and records `spawn_error` only when the child never started (#21).
- Catalog lock: stale-lock reaping is serialized and identity-checked, and a holder only releases its own lock, so concurrent runs no longer lose catalog updates (#22).
- The test suite no longer writes run records into the real `~/.pi/agent/tick/runs.jsonl`; tests refuse to use a data directory under the real `~/.pi` (#23).
- One-shot jobs only run within 1 minute before to 24 hours after their time; missed slots are recorded as `once_missed` and their scheduler entry removed, so they no longer fire a year later (#25).
- A corrupt `config.json` no longer breaks runs or consumes one-shot jobs (#29).
- `kill` stops the whole process group; the runner no longer hangs on descendants holding stdout; run detection no longer matches prefixed ids or reused PIDs (#26).
- CLI: bare `--model` and bare schedule flags are rejected, boolean flags no longer swallow the job id, `--` ends options, a failed `add --enabled` is rolled back, and `/tick` commands show CLI errors instead of false success; `--cwd` must be a directory (#28).
- Size-based transcript pruning keeps the newest transcript; transcripts are ordered by their start time; `LOG_RETENTION_DAYS=0` no longer deletes the current log (#31).
- `log` no longer warns about a malformed first line, and multi-byte characters at read boundaries are preserved (#30).

## [0.1.5] - 2026-11-12

### Changed
- Runs that end because the model returned an error (Pi exits 0) are now recorded as failed: `reason: "model_error"`, exit code 1, with the error message (#13).
- Runs stopped with `pi-tick kill` are recorded as `reason: "killed"` (exit code 143) instead of `signal` (#16).
- `pi-tick run <id> --manual` now runs disabled jobs; scheduler-triggered runs still skip them (#15).

### Fixed
- `delete` removes a disabled job's `.plist.disabled` file on launchd, and `delete <id>` cleans up orphaned plist files for that id (#14).

## [0.1.4] - 2026-11-12

### Added
- `--timeout-ms 0` (and `timeoutMs: 0`) disables the per-job wall-clock
  timeout. The default remains 30 minutes.

### Fixed
- `scripts/sync-cli.mjs` now syncs every bundle file (via `listBundleFiles()`),
  not a hand-maintained subset, so the dev sync no longer leaves the installed
  CLI stale.
- Execute the Pi launcher directly so Homebrew shell wrappers, npm shebang
  entry points, and native executables work under launchd and cron. Arguments
  remain separate and are never interpolated into a shell command.

Thanks to @arjunprakash027 (launcher fix) and @gosvig123 (sync-cli and timeout opt-out) for the original implementations.

## [0.1.3] - 2026-10-02

### Added
- One-shot (`once`) schedules with absolute, minute-precision ISO-8601 timestamps.
- Atomic at-most-once claiming for externally triggered one-shot jobs.

Thanks to @vicgarcia for the original implementation.

## [0.1.2] - 2026-07-22

### Changed
- Schedule construction, validation, normalization, and next-fire calculation
  now live in one deep Schedule module shared by CLI callers and both scheduler
  backends.
- Schedule behavior tests now live in a dedicated test module.

## [0.1.1] - 2026-07-22

### Fixed
- Synchronous process spawn failures are now recorded in `runs.jsonl` and the
  job's `lastRun`, so they remain visible through `pi-tick log`.
- Failed transcript setup now marks the run as failed and no longer reports a
  transcript path unless the file exists.

## [0.1.0] - 2026-07-15

### Added
- **Linux / cron backend.** `pi-tick` now runs on Linux via the user's
  crontab, alongside the existing macOS launchd backend. `enable` /
  `disable` / `delete` dispatch to whichever backend is active
  (override with `PI_TICK_BACKEND=launchd|cron` for testing). Minimum
  interval is platform-aware: 5s on darwin, 60s on cron (cron's
  smallest unit is one minute).
- **`/tick kill <id>`** and **`pi-tick kill <id>`** — terminate a
  running job and everything it recursively spawned (SIGTERM, then
  SIGKILL after a configurable grace period).
- **`/tick enable <id>`** and **`/tick disable <id>`** slash commands
  — the CLI verbs already existed; they're now reachable from inside
  a Pi session, not just the terminal.
- **Per-job runtime controls**: `--timeout-ms`, `--idle-timeout-ms`,
  `--max-output-bytes`, `--kill-grace-ms` on `pi-tick add` / `tick_create`,
  so a job can override the default 30-minute wall-clock cap, opt into
  an idle timeout, cap transcript size, or tune the SIGTERM→SIGKILL
  grace period.
- **Interval start offset (phase)** — `--offset-minutes` /
  `--offset-seconds` stagger an interval job's first fire so two jobs
  of the same cadence don't race. Not supported on the cron backend
  (cron has no phase primitive).
- **Transcript persistence.** Every run writes a per-job JSONL copy of
  `pi`'s full event stream to `runs/<jobId>/<timestamp>_<runId>.jsonl`,
  retained for 7 days or 500 MB per job (oldest-first), whichever comes
  first.
- **`pi-tick show <id> [--run N] [--tail M] [--raw] [--no-meta]`** —
  chat-style transcript viewer: user prompt, agent thinking, tool
  calls/results, and the final answer, with verbose JSON stripped.
  `--raw` emits one event per line for `jq` pipelines. Renders partial
  transcripts correctly for runs interrupted mid-turn (timeout, kill,
  output cap).
- **`pi-tick transcripts <id> [--limit N]`** — list transcript files
  for a job, newest first.
- **`pi-tick log --failed`** / **`--since <dur>`** — filter recent
  runs by exit status or recency (composable).
- **`pi-tick config`** subcommand for tick-scoped settings. Today:
  `default-model`, applied at run time when a job doesn't pin one.
- Prompts starting with `/tf:` or `/tf run` (saved taskflows) now run
  through Pi's RPC mode with only the taskflow tool enabled, so a
  scheduled run invokes the saved flow deterministically instead of
  letting an unconstrained model turn pick the wrong first tool.
- Run-record enrichment: `runs.jsonl` and `jobs.json`'s `lastRun` carry
  `transcriptPath`, `transcriptBytes`, `finalTextPreview`, and the
  effective model used.

### Changed
- `/tick list` and `pi-tick list` schedule/timestamp columns now show
  humanized durations (`every 5m`, `every 1h 30m`) and local time
  instead of raw seconds and UTC.
- The macOS-specific plist + launchctl code moved to
  `extensions/tick/bin/backends/launchd.mjs`; `pi-tick.mjs` now
  dispatches through a shared backend port (`register` / `unregister`
  / `unregisterAndDelete` / `listRegistered`, uniformly async) so a
  third backend has one shape to satisfy.
- `tick-core.mjs` (catalog I/O, validation, the run controller,
  formatters, the dispatcher) was split into `catalog.mjs`,
  `runner.mjs`, `transcript-view.mjs`, and `run-registry.mjs`, each
  scoped to one concern; the standalone CLI bundle synced to
  `~/.pi/agent/tick/` is now derived from that file set instead of
  hand-listed, so a future module split can't silently break a
  launchd/cron-fired run.
- `pi-tick.mjs` no longer blanket re-exports tick-core's internals —
  only `dispatch` and `PiTickError`, what the CLI wrapper itself needs.
- The per-job default timeout/idle-timeout/max-output-bytes/kill-grace
  values now live in one place (`RUNTIME_DEFAULTS` in `catalog.mjs`)
  instead of two drifting copies.
- The output cap (`--max-output-bytes`) is disabled by default; opt in
  per job.

### Fixed
- launchctl spawn failures (missing/non-executable binary) now surface
  the real OS error instead of a generic "unknown error".
- Scheduled jobs get a robust `PATH` baked into the plist/crontab entry
  at enable time, so tools resolved interactively (Homebrew, `~/.local/bin`,
  version-manager shims) are still found when launchd/cron fires with a
  minimal environment.
- `extractStderrSignature` scans bottom-up so a startup warning
  (e.g. `ExperimentalWarning`) printed before the real exception no
  longer masks it in the run record's `error` field.
- `--max-output-bytes` enforcement is byte-accurate (was previously
  capping by character count, which could write more bytes than the
  cap allowed and corrupt a multi-byte character split across a chunk
  boundary).
- The escalation (SIGTERM→SIGKILL) timer is cleared on a fast child
  exit, preventing an event-loop leak.
- `cmdEnableInternal`'s rollback path handles both the sync (launchd)
  and async (cron) `unregister` return shape.
- The catalog lock's stale-lock timeout now sits safely below the
  acquire timeout, so a contender arriving just after a crash doesn't
  time out for no reason.
- The cron backend's `register` no longer throws when `opts.logsDir`
  is omitted; it falls back to the default logs directory.

