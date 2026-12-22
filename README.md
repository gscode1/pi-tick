# Pi Tick

> Persistent scheduled agent tasks for [Pi](https://pi.dev), backed by
> launchd (macOS) or cron (Linux).

Register a prompt + a schedule, and `pi-tick` fires it via your OS's
native scheduler. The runner spawns `pi` in a fresh session (or, with
[`--agent`](#agents), Claude Code, the Antigravity CLI or a plain
[shell command](#command-jobs---agent-command)), captures
the full event stream as a per-run **transcript**, and writes a
`RunRecord` to `runs.jsonl`. Prompts starting with `/` use Pi RPC mode
so slash commands execute as commands, not model-interpreted text. Jobs
persist across restarts, and the machine doesn't need to be awake
exactly on time — the scheduler owns the timer.

## What it does

- One-time install via `pi install npm:pi-tick`.
- Use the `pi-tick` CLI to register a job (prompt + cwd + schedule) and to
  browse past runs (table, chat-style view, or raw JSONL for piping to `jq`).
- Use the `/tick` slash command inside Pi to list, run, and delete jobs.
- Use the `tick_create` / `tick_list` / `tick_delete` LLM tools to schedule
  from inside an agent session.
- launchd or cron fires the job at the scheduled time; the runner streams the full
  transcript, writes a `RunRecord` to `runs.jsonl`, and updates `lastRun` on
  the catalog. Transcripts are kept for 7 days or 500 MB per job, whichever
  comes first.

## Install

```sh
# 1. Install the package
pi install npm:pi-tick

# 2. One-time CLI symlink (so you can run `pi-tick` from the terminal)
ln -s ~/.pi/agent/tick/pi-tick.mjs ~/.local/bin/pi-tick
chmod +x ~/.pi/agent/tick/pi-tick.mjs
#    From a source checkout you can instead run `npm run install:cli`
#    (scripts/install.mjs): it syncs the CLI without opening a pi session
#    and symlinks it into ~/.local/bin (override with PI_TICK_BIN_DIR).

# 3. macOS TCC pre-flight: launchd-spawned processes can't show TCC dialogs.
#    Run any job once interactively with `/tick run <id>` to answer any
#    permission prompts (e.g. "node wants to access ~/Documents"). After
#    that, launchd-fired runs work.
```

> **Why the pre-flight dance?** A `~/Library/LaunchAgents/`-spawned process
> cannot present TCC (Transparency, Consent, and Control) dialogs. macOS
> denies the access by default. Run the job once interactively, answer any
> prompts, and the answer is cached for the (binary, resource) pair.

## Quick start

```sh
# 1. Create a draft job (disabled by default — nothing fires yet)
pi-tick add nightly-recap \
  --prompt "Summarize today's git log and write to .scratch/recap.md" \
  --cwd ~/code/myproject \
  --kind daily --time 02:00

# 2. Test it once via the runner (manual trigger)
pi-tick run nightly-recap --manual

# 3. Enable the schedule (registers a launchd plist)
pi-tick enable nightly-recap

# 4. Inspect
pi-tick list
pi-tick log nightly-recap --limit 10

# 5. Remove (unload + delete)
pi-tick disable nightly-recap   # if it was enabled
pi-tick delete nightly-recap
```

## Commands

### Terminal: `pi-tick`

| Command | Purpose |
|---|---|
| `pi-tick add <id> ...` | Create a job in the catalog. **Disabled by default** — pass `--enabled` to also register a launchd plist. |
| `pi-tick list [--json]` | Print all jobs as a table (or JSON). An enabled job shows `stale` or `overdue` instead of `scheduled` when `doctor` would flag it. |
| `pi-tick delete <id>` | Remove a job (also unloads its plist if enabled). For a worktree-isolated job, also removes leftover worktree directories; its `tick/<id>/*` branches are kept and listed with the command to delete them. |
| `pi-tick enable <id>` | Register / re-register the launchd plist. Idempotent; skips re-registering a job that is currently running. |
| `pi-tick disable <id>` | Unload the plist and rename it to `.plist.disabled`. |
| `pi-tick run <id> [--manual [--no-when]]` | Fire a job. With `--manual` it runs even if the job is disabled (and runs its `--when` guard; `--no-when` bypasses it); without it (scheduler path) disabled jobs are skipped with exit 0. Only one run per job at a time: a start while the job is already running is refused (exit 5 with `--manual`, exit 0 from the scheduler). SIGTERM/SIGINT to the runner kills pi's process tree and records the run as `terminated` (exit 143). |
| `pi-tick kill <id> [--grace-ms N]` | Terminate a running job's process group: SIGTERM, then SIGKILL after the grace period (default 5s). The run is recorded as `killed` (exit 143). A job waiting to retry (`--retries`) is cancelled instead: its next attempt never starts. |
| `pi-tick log [id] [--limit N] [--failed] [--since <dur>] [--all]` | Tail the run log. `--failed` keeps only non-zero exits; `--since` keeps runs in the last `<dur>` (`30s`/`5m`/`2h`/`1d`). `skipped` runs (a `--when` guard found nothing to do) are hidden, with a count; `--all` shows them. |
| `pi-tick transcripts <id> [--limit N]` | List transcript files for a job, newest first. |
| `pi-tick show <id> [--run N\|--run-id <id>] [--tail M] [--raw] [--no-meta]` | Chat-style view of a transcript (default: latest). `--run N` picks the Nth most recent; `--run-id` picks a run shown by `pi-tick log`. `--tail M` keeps the last M assistant turns. `--raw` emits JSONL events, one per line (`event:` prefix for `jq` pipelines). `--no-meta` skips the run header. |
| `pi-tick show <id> --diff [--run-id <id>]` | Print `git diff <baseSha>..<branch>` for the job's most recent run that produced a branch (or the named run). See [Worktree isolation](#worktree-isolation---isolate-worktree). |
| `pi-tick config <set\|get\|unset> <key> [value]` | Read or write tick-scoped config. Keys: `default-model` (see below), `worktree-dir` (an absolute path; see [Worktree isolation](#worktree-isolation---isolate-worktree)) and `on-failure` (an executable; see [Failure hook](#failure-hook-config-set-on-failure)). |
| `pi-tick doctor [id] [--fix] [--json]` | Find enabled jobs that silently stopped firing (see below). Exits 1 when any job needs attention. |
| `pi-tick help` | Print usage. |

Flags for `add`:
- `--prompt "..."` — required (≤ 16 KB). A prompt that itself starts with `--`
  must use the `=` form, `--prompt='--foo bar'`; otherwise `--foo` is read as a
  flag. Prompts starting with `-` or `@` reach pi unchanged (#41).
- `--cwd <abs path>` — required, must exist
- `--kind interval|daily|weekly|once|cron` — required (or omit it and pass `--cron`)
- `--minutes N --seconds N` — for `interval` (min total 5s; see "Interval support" below)
- `--offset-minutes N --offset-seconds N` — optional phase for `interval` (see "Interval support")
- `--at ISO-8601` — for `once`; absolute future timestamp with `:00` seconds (an optional `.000` is accepted; other fractional seconds are not)
- `--time HH:MM` — for `daily` and `weekly` (24h)
- `--days mon,wed,fri` — for `weekly` (comma-separated, case-insensitive)
- `--cron "<5-field expr>"` — for `cron` (see [Cron expressions](#cron-expressions)); implies `--kind cron`
- `--model <id>` — optional, passed to `pi` / `claude` / `agy` as `--model` (rejected for command jobs)
- `--agent pi|command|claude|agy` — optional, default `pi`; see [Agents](#agents) and [Command jobs](#command-jobs---agent-command). CLI-only.
- `--on-complete <abs path>` — optional executable run after each run; see [Completion hook](#completion-hook---on-complete). CLI-only.
- `--when "<shell cmd>"` — optional guard run before each fire; see [Guard commands](#guard-commands---when). CLI-only.
- `--when-timeout SECONDS` — optional, with `--when`; default 60.
- `--isolate worktree` — optional; run each fire in its own git worktree and keep the result on a branch. Needs `--base`; see [Worktree isolation](#worktree-isolation---isolate-worktree). CLI-only.
- `--base <ref>` — required with `--isolate`: the branch, tag or commit each worktree is cut from.
- `--worktree-dir <abs path>` — optional, with `--isolate`: root for this job's worktrees.
- `--setup "<shell cmd>"` — optional, with `--isolate`: prepares each fresh worktree (`npm ci`, copy `.env`).
- `--setup-timeout SECONDS` — optional, with `--setup`; default 300.
- `--retries N` — optional, `0`–`5` (default `0`, off): re-run a failed attempt that cannot have changed anything; `daily`, `weekly`, `cron` and `once` jobs only. See [Retries](#retries---retries). CLI-only.
- `--retry-delay <dur>` — optional, with `--retries`: wait before the first retry, `1s`–`1h` (`30s`, `5m`, `1h`); default `30s`, doubled per retry up to 1h.
- `--enabled` — also register the schedule (launchd plist / crontab entry) in the same call

Runtime limits (all optional, in ms/bytes; `0` disables where allowed):

| Flag | Default | Effect |
|---|---|---|
| `--timeout-ms N` | 30 min | Wall-clock cap; the run is recorded as `timeout` (exit 124). With `--retries` it is one budget for all attempts and the waits between them. |
| `--idle-timeout-ms N` | off | Cap on time with no stdout/stderr output (`idle_timeout`). |
| `--max-output-bytes N` | off | Transcript size cap; the child is killed when exceeded. |
| `--kill-grace-ms N` | 5000 | Delay between SIGTERM and SIGKILL (must be ≥ 1). |

### Default model

Every job run resolves its `--model` flag by precedence:

1. `--model` on the job (set via `pi-tick add --model <id>`).
2. The tick-scoped default (`pi-tick config set default-model <id>`).
3. **Nothing** — `pi` uses its own global default (from `~/.pi/agent/settings.json`).

This lives in `~/.pi/agent/tick/config.json` so it doesn't touch pi's global
settings. A missing or empty `config.json` is treated as "no tick default".
`config set` and `config unset` refuse to touch a `config.json` that is not a
valid JSON object (fix or delete it first) and leave keys they don't know alone.
Example:

```sh
pi-tick config set default-model MiniMax-M3
pi-tick config get default-model     # prints MiniMax-M3
pi-tick config unset default-model   # back to step 3
```

### Agents

Each job runs through an agent adapter (`extensions/tick/bin/agents/`):

- `pi` (default) — runs `pi --mode json` (or `--mode rpc` for `/slash`
  prompts) with the job's prompt and model.
- `command` — runs the prompt as a shell command line, no model (below).
- `claude` — runs Claude Code headless (below).
- `agy` — runs the Antigravity CLI headless (below).

### Claude Code jobs (`--agent claude`)

`pi-tick add <id> --agent claude --prompt "..." [--model <id>] ...` runs

```sh
claude -p --output-format stream-json --verbose --no-session-persistence \
  --disable-slash-commands --permission-mode acceptEdits --permission-prompts none \
  --setting-sources user --strict-mcp-config [--model <id>]
```

in the job's `cwd`, with the prompt on stdin (it never appears in argv or
`ps`). `claude` is looked up on `PATH` at run time (it is not pinned in the
job like `pi`); `enable` bakes its directory and node's into the scheduled
job's `PATH`, and `run`/`doctor` report a missing `claude` binary.

- **Permissions.** `acceptEdits` lets the model read and edit files under the
  job's `cwd`. Anything else that would need approval — Bash commands, edits
  outside `cwd`, web fetches, MCP tools — is denied automatically
  (`--permission-prompts none`: nobody can answer a prompt in a scheduled
  run); the model is told and carries on. pi-tick passes no `--allowedTools`.
  To grant more, add allow rules to your **user-level**
  `~/.claude/settings.json`, e.g.
  `{"permissions": {"allow": ["Bash(git status:*)", "Bash(npm test:*)"]}}`.
  Scope them: a bare `Write` or `Bash` rule is not limited to `cwd`.
  Denied tools are listed in `pi-tick show` and in the error of a failed run.
- **Settings.** `--setting-sources user --strict-mcp-config`: only
  `~/.claude/settings.json` applies. A repository's `.claude/settings.json`,
  its hooks and its `.mcp.json` are ignored, so a checked-out repo cannot
  change what a scheduled run may do; the trade-off is that project-level
  permissions, hooks and MCP servers you rely on interactively are not
  available either (user-level hooks such as `SessionStart` still run).
- **Environment.** `CLAUDECODE`, `AI_AGENT` and every `CLAUDE_CODE_*`
  variable are removed from the child's environment: a `claude` started with
  them (e.g. `pi-tick run` from inside a Claude Code session) believes it is
  nested and fails to authenticate.
- **Prompts.** The CLI swallows a prompt that starts with `/` as a slash
  command even with `--disable-slash-commands`, so pi-tick prepends a single
  space to such a prompt (also after `{{when.stdout}}` substitution); `-x` and
  `@file` need no protection on stdin.
- **Outcome.** The stream's final `result` event decides: its text is the run
  summary; `is_error` or a subtype other than `success` (`error_max_turns`,
  `error_max_budget_usd`, `error_during_execution`) fails the run with that
  error (`model_error`), as does a stream with no `result` event. Tokens are
  the result's cumulative usage (cache reads and writes count as input), and
  `total_cost_usd` is recorded as `costUsd` (shown by `log` and `show`).
- **Model.** `--model` is passed through (`sonnet`, `opus`, a full model id);
  without it claude uses its own default. `config set default-model` is pi's
  and does not apply to claude jobs.
- **No retries.** With `--retries`, only a claude that never started (spawn
  failure) is retried: nothing in its stream proves a failed run changed
  nothing.
- **Idle timeout.** claude prints nothing while a tool runs (no heartbeat), so
  `--idle-timeout-ms` can kill a run during a long Bash command; prefer
  `--timeout-ms`.

### Antigravity jobs (`--agent agy`)

`pi-tick add <id> --agent agy --prompt "..." [--model <id>] ...` runs

```sh
agy --print=<prompt> --output-format stream-json --disable-slash-commands \
  --mode accept-edits [--model <id>]
```

in the job's `cwd`, stdin closed. `agy` is looked up on `PATH` at run time
like `claude`; `enable` bakes its directory into the scheduled job's `PATH`,
and `run`/`doctor` report a missing `agy` binary (`missing-agent`).

- **No permission restriction.** agy reports `permission_mode
  "always-proceed"` even in `accept-edits` mode (and with `--sandbox`): the
  model runs shell commands, fetches URLs and writes files anywhere your user
  can, without asking — the same trust level as a `pi` job. Only schedule
  prompts you would run unattended in that `cwd`.
- **The checkout can run code.** agy loads hooks (`.agents/hooks.json`), MCP
  servers (`.agents/mcp_config.json`) and plugins (`.agents/plugins/`) from
  the job's `cwd` and runs their commands without a trust prompt, whatever the
  model does (checked with agy 1.5.25 and 1.6.2). agy has no option to turn
  this off, so only point an agy job at a repo whose contents you trust; use
  `--agent claude` otherwise, which ignores the repo's settings and MCP
  servers.
- **Prompt in argv.** agy reads the prompt only from its command line, so it
  is visible in `ps` to other local users while the run lasts; do not put
  secrets in it. It is passed as one `--print=<prompt>` argument, so a prompt
  starting with `-`, `@` or `/` is plain text. The OS limits argv size: `add`
  caps prompts at 16 KiB, but a large `{{when.stdout}}` substitution can still
  exceed the limit; the run then fails as `spawn_error` (`E2BIG`).
- **Conversations.** Every agy run saves a conversation. After the run
  (success, failure or kill) pi-tick deletes it with
  `agy conversations clean --yes <conversation id>` (10 s limit), and then
  removes `~/.gemini/antigravity-cli/brain/<conversation id>`, the transcript
  and tool output that command leaves behind. A failed
  cleanup does not change the run's outcome; it is noted on pi-tick's stderr
  and at the end of the transcript. agy's own cwd → last-conversation cache
  (`~/.gemini/antigravity-cli/cache/last_conversations.json`) is not touched.
- **Outcome.** The stream's final `result` event decides: its `response` is
  the run summary; a status other than `SUCCESS` fails the run with its error
  (`model_error`, e.g. an unknown `--model`), as does a stream with no
  `result` event. Tokens are the result's usage (cache reads count as input,
  thinking as output). agy reports no cost, so agy runs have no `costUsd`.
- **Model.** `--model` is passed through (see `agy models`); without it agy
  uses its own default. `config set default-model` is pi's and does not apply.
- **No retries.** As for claude, only an agy that never started is retried.
- **Idle timeout.** agy prints nothing while a tool runs (no heartbeat);
  prefer `--timeout-ms` over a tight `--idle-timeout-ms`.

### Command jobs (`--agent command`)

`pi-tick add <id> --agent command --prompt "<shell command line>" ...` runs the
prompt with `/bin/sh -c` in `--cwd`, with no model. Command jobs share
schedules, timeouts, kill, the run log and transcripts with pi jobs:

- The exit code decides success.
- The last non-empty stdout line becomes the run summary (`finalTextPreview`),
  and the error text when the command fails with nothing on stderr.
- `pi-tick show` prints the output verbatim.
- `--model` is rejected.

Command jobs are CLI-only: the `tick_create` tool cannot choose an agent, so a
model cannot schedule a shell command.

### Completion hook (`--on-complete`)

`pi-tick add <id> --on-complete /abs/path/to/executable ...` runs that
executable after every run of the job, in the job's cwd, with the run record
(the `runs.jsonl` line) as JSON on stdin.

- It starts after the run is recorded and no longer active, so it cannot
  block `pi-tick kill` or the next run.
- It never changes the run's recorded outcome. It is killed with its process
  group after 30s.
- SIGTERM/SIGINT to the runner while the callback is running kills it too
  (`on-complete: terminated` in its log). When the signal ended the run itself,
  the callback still starts and the runner waits for it before exiting; a
  second signal kills it.
- The path must exist and be executable when the job is added.
- `pi-tick run --manual` waits for it before exiting and, if it is still
  running after a second, says so on stderr.
- Its stdout/stderr go to `logs/<id>.callback.log`, which is rotated and aged
  out with the scheduler logs and removed by `pi-tick delete`.

Like command jobs, it is CLI-only: `tick_create` has no field for it.

### Failure hook (`config set on-failure`)

```sh
pi-tick config set on-failure /abs/path/to/executable
pi-tick config unset on-failure
```

One executable for all jobs, run after every run that ends with a non-zero
exit code (`model_error`, `timeout`, `killed`, `setup_failed`, ...). It works
like `--on-complete` (record on stdin, job's cwd, 30s limit, same log file,
never changes the outcome) and runs in addition to a job's own one.

- With `--retries` it runs once, for the final attempt.
- It runs when a `--when` guard itself fails (`guard_failed`), not when the
  guard skips the run.
- It only sees runs. A job that never starts one (the scheduler did not fire,
  a missing `cwd` or agent binary, a missed one-shot) does not trigger it; run
  `pi-tick doctor` on a schedule for those.
- The record includes `finalTextPreview`, the start of the agent's answer.
  Mind that before forwarding it to an outside service.
- The path must exist and be executable when it is set.

### Guard commands (`--when`)

Many scheduled runs have nothing to do. `--when` adds a cheap shell check
that runs before the agent, so an idle tick costs no `pi` spawn and no tokens:

```sh
pi-tick add triage \
  --when 'out=$(gh issue list --label new --json number,title -q ".[] | \"#\(.number) \(.title)\""); [ -n "$out" ] && echo "$out"' \
  --prompt "Triage these issues: {{when.stdout}}" \
  --cwd ~/code/app --kind interval --minutes 5 --enabled
```

The guard must signal "nothing to do" with its exit status: here `[ -n "$out" ]`
fails on an empty list, so `echo` is not reached and the guard exits 1. Before
each fire the runner runs the command with `/bin/sh -c` in the job's
cwd (60s limit; `--when-timeout SECONDS` changes it). Its exit status decides:

| Guard exit | Run recorded as | Agent |
|---|---|---|
| `0` | normal run | spawned; the guard's stdout is available to it |
| `1` | `skipped` (exit code 0) | not spawned, no transcript, no `--on-complete` |
| anything else, a signal, a failure to start, or the timeout | `guard_failed` (exit code 1, with the reason in `error`) | not spawned, no `--on-complete` |

Using the guard's stdout:

- In a pi prompt, `{{when.stdout}}` is replaced by the stdout (trailing
  newline trimmed). It is inserted as literal text and not expanded again, so
  stdout containing `{{...}}` is safe. A prompt of a job with no guard (or run
  with `--no-when`) gets an empty string.
- For `--agent command` jobs and `--on-complete`, stdout is never pasted into
  command text. It is in the environment as `PI_TICK_WHEN_STDOUT`.
- stdout is capped at 64 KiB (a marker line is appended when it is cut); only
  a short stderr tail is kept, in `error` of a `guard_failed` record.

Other behavior:

- `pi-tick run <id> --manual` runs the guard too; `--no-when` runs the agent
  anyway (`{{when.stdout}}` is empty). `--no-when` requires `--manual`.
- While the guard runs the job counts as running: an overlapping tick is
  refused and `pi-tick kill` stops the guard.
- A `skipped` or `guard_failed` run is a fire as far as `list` and `doctor`
  are concerned, so a guarded job that is mostly idle is not reported as
  `overdue`. A skip does not replace the job's last run, so an earlier failure
  stays visible. `doctor` does report a job whose last run was `guard_failed`
  (`failing`), since its agent never runs.
- `pi-tick log` hides `skipped` rows by default (`--all` shows them);
  `guard_failed` rows are always shown. `pi-tick show` prints the guard.
- Like `--agent command` and `--on-complete`, it is CLI-only: `tick_create`
  has no field for it.

### Worktree isolation (`--isolate worktree`)

By default the agent runs in the job's `cwd`: the same checkout you work in.
`--isolate worktree` gives every run its own git worktree instead, so a bad
run costs you a branch to delete rather than a damaged working tree, two jobs
on one repo cannot collide, and what a run changed is a diff to review.

```sh
pi-tick add nightly-deps --isolate worktree --base main \
  --setup 'npm ci' \
  --prompt "Update outdated deps and fix what breaks" \
  --cwd ~/code/myproject --kind daily --time 02:00 --enabled
```

For each fire the runner:

1. runs the `--when` guard, if any, exactly as without isolation, in the job's
   `cwd`. `skipped` and `guard_failed` runs never create a worktree;
2. resolves `--base` to a commit and creates a detached worktree of it at
   `<root>/<jobId>/<runId>` (`git worktree add --detach`). If that fails the
   run is recorded as `worktree_failed` and no agent is started;
3. runs `--setup` there (see below). A non-zero exit, a signal or the timeout
   records `setup_failed`, removes the worktree and starts no agent;
4. runs the agent with the worktree as its working directory. If the job's
   `cwd` is a subdirectory of the repository, the agent starts in the same
   subdirectory of the worktree. The environment has `PI_TICK_WORKTREE` (the
   worktree root) and `PI_TICK_SOURCE_CWD` (the job's `cwd`); `--setup` and
   `--on-complete` get them too;
5. whatever the outcome (success, failure, timeout, `pi-tick kill`, runner
   SIGTERM), stages everything (`git add -A`), commits it with
   `git commit --no-verify` as `pi-tick <pi-tick@localhost>` (message
   `pi-tick: <jobId> run <runId> (<reason>)`) and creates the branch
   `tick/<jobId>/<runId>` at HEAD. Commits the agent made itself are kept and
   the branch points at the final HEAD. A run that changed nothing and
   committed nothing gets **no branch**. Git hooks and commit signing are off
   for pi-tick's own git calls;
6. removes the worktree.

The run record then says what happened (see the tables below), and
`--on-complete` receives it on stdin, so a hook can open a PR from `branch`.
`pi-tick show <id> --diff` prints the diff of the latest branch,
`pi-tick log` shows the branch next to the run, and
`pi-tick run <id> --manual` prints it on stderr.

**Where worktrees live.** The root is, in order of precedence, the job's
`--worktree-dir`, the global `pi-tick config set worktree-dir <abs path>`, or
`<dataDir>/worktrees` (follows `PI_TICK_DATA_DIR`). The runner always appends
`<jobId>/<runId>`, so runs never share a directory. Reasons to override: a
monorepo layout, a bigger volume, or macOS TCC: a root under `~/Documents`
or `~/Desktop` needs the same one-time interactive run (`pi-tick run <id>
--manual`) as any other protected folder, because launchd cannot show the
permission dialog.

**Setup.** A fresh worktree has the tracked files of `--base` and nothing
else: no `node_modules`, no `.env`. `--setup` is a shell command run via
`/bin/sh -c` in the worktree (300s limit, or `--setup-timeout SECONDS`),
before the agent:

```sh
--setup 'npm ci'
--setup 'cp "$PI_TICK_SOURCE_CWD/.env" .env && npm ci'
```

Untracked files that exist after setup (a copied `.env`, an installed
dependency directory that `.gitignore` does not cover) are **not** committed:
only what the agent changes afterwards is. Setup output is not kept; on
failure the last stderr line is in the run's `error`.

**Cleanup and retention.** The worktree is removed right after each run, so
nothing accumulates. Only a runner that was killed hard (SIGKILL, power loss)
leaves one behind; the next run of that job sweeps leftover directories older
than 7 days, and `pi-tick delete` removes them all (except the worktree of a
run that is still in flight, which finishes and removes it itself). If the
final commit or branch cannot be created, the worktree is kept so the work is
not lost, and `worktreeError` in the run record names its path; the sweep
never removes such a worktree. pi-tick only ever unregisters its own
worktrees, never your other linked ones.

**`tick/*` branches are never deleted by pi-tick**: not by retention, not by
`pi-tick delete`, which instead prints the command that removes them. Review,
merge or delete them yourself:

```sh
git -C ~/code/myproject branch --list 'tick/nightly-deps/*'
git -C ~/code/myproject branch -D $(git -C ~/code/myproject for-each-ref --format='%(refname:short)' refs/heads/tick/nightly-deps/)
```

`add` checks that `cwd` is inside a git work tree, that `--base` resolves to a
commit, that `--worktree-dir` is absolute and that the job id can be part of
a branch name. `doctor` reports an isolated job (status `stale`) whose `cwd`
is no longer a repository, whose `--base` no longer resolves, or whose
configured root (the job's, else the config's) is missing or not writable
(the default root is created on demand), and (status `failing`) one whose last
run was `worktree_failed` or `setup_failed`.

Like `--agent command`, `--on-complete` and `--when`, isolation is CLI-only:
`tick_create` has no field for it. Command jobs honour it too (they run in the
worktree).

### Retries (`--retries`)

`pi-tick add <id> --retries N [--retry-delay <dur>] ...` re-runs a failed
attempt up to `N` more times (`0`–`5`), waiting `--retry-delay` (`1s`–`1h`,
default `30s`) before the first retry and twice as long before each next one,
capped at 1h. It is for transient failures such as a rate-limited or
overloaded model:

```sh
pi-tick add nightly-recap --prompt "Summarize today's commits" --cwd ~/code/app \
  --kind daily --time 02:00 --retries 3 --retry-delay 1m   # waits 1m, 2m, 4m
```

**Only attempts that cannot have changed anything are retried:**

- the agent never started (spawn failure), for every agent;
- a pi run that failed (non-zero exit or a model error) whose event stream
  was read completely and shows no tool call or tool result at any point —
  including turns that pi itself retried. A stdout line that could not be
  parsed, or output still arriving when the run was cut off, counts as
  "maybe a tool ran".

Never retried: successes, `timeout`, `idle_timeout`, `output_cap`, `killed`,
`terminated`, signals, transcript write failures, `taskflow_failed`, slash
command jobs (`/name`: their handler can act without tools), an
`--agent command`, `--agent claude` or `--agent agy` job that started, and `guard_failed` / `worktree_failed` /
`setup_failed`.

All attempts are one run of the job, inside the same runner process: one
scheduler fire (a `once` job is consumed once), one slot (a fire that comes
during the wait is refused as "already running"), the `--when` guard and the
`--isolate` worktree and `--setup` are done once and shared, and
`pi-tick run --manual` exits with the last attempt's code. Each attempt has
its own transcript and its own `runs.jsonl` record with its own `runId`
(see the fields below); `pi-tick log` labels them `1 (retried)` …
`3 (final)`. Only the last attempt updates `lastRun` and fires
`--on-complete`.

`--timeout-ms` is **one budget for the whole chain**, counted from the first
attempt's start and including the waits: a retry whose wait would end past
it is not started, and a later attempt gets only what is left.

While waiting, `pi-tick list` shows the job as `retrying 2/4 at 14:05` (the
attempt it will start, of how many at most, local time). `pi-tick kill <id>`
cancels the wait: the attempt that never started is recorded as `killed`
(SIGTERM to the runner: `terminated`) and is the chain's final record. If the
runner dies while waiting (reboot, SIGKILL), the job is recorded once as
`orphaned` and nothing is retried later; a machine that sleeps through the
wait retries when it wakes (unless that is past the `--timeout-ms` budget, recorded as `timeout`). Interval jobs cannot use retries: their next fire
is the retry.

Like `--on-complete`, retries are CLI-only: `tick_create` has no field for
them. `pi-tick show <id>` prints a job's retry setting.

### Silent-stop detection (`doctor`)

`enable` bakes absolute paths into the scheduler entry, so a node upgrade via
nvm or mise, a moved repo, or a hand-edited plist/crontab can stop a job
without any error. `pi-tick doctor` checks every enabled job (or one `id`):

| Status | Meaning |
|---|---|
| `stale` | The launchd/cron entry is missing, not loaded, differs from what `enable` registered, or a baked path is gone: node, the stable CLI, pi, `cwd`, `--on-complete`. For `--isolate worktree` jobs also: `cwd` is not a git work tree, `--base` no longer resolves, or a configured worktree root is missing or not writable. |
| `overdue` | The last run started before the previous expected fire. Calendar jobs get 10 minutes of grace; interval jobs tolerate one missed fire; plain launchd `StartInterval` jobs (no fixed phase) are overdue after two intervals plus 5 minutes. cron does not catch up after sleep, so a fire missed while asleep shows as `overdue`. |
| `failing` | The last run failed, including a `guard_failed` run (its `--when` guard crashed or timed out) and a `worktree_failed` / `setup_failed` run (the worktree or its `--setup` failed, so the agent never ran). A `skipped` run is healthy. |

`--fix` re-runs `enable` for jobs a fresh registration can repair (missing,
unloaded or changed entry, missing node or pi): it re-resolves node and pi
and rewrites the entry. Missing `cwd` or `--on-complete` must be fixed by
hand. On `session_start` the extension shows one notice when any job needs
attention.

### Inside a Pi session: `/tick`

| Command | Purpose |
|---|---|
| `/tick list` | Show all jobs (plain-text table). |
| `/tick run <id>` | Fire a job manually, even if disabled. The `RunRecord` is marked `triggerKind: "manual"`. |
| `/tick kill <id>` | Terminate a running job's process tree. |
| `/tick enable <id>` | Register the job with the active backend (launchd/cron) so it starts firing. |
| `/tick disable <id>` | Unregister the job from the backend without deleting it. |
| `/tick delete <id>` | Delete a job. |
| `/tick log [id]` | List recent runs. |
| `/tick show <id>` | Chat-style view of a job's latest transcript. |
| `/tick doctor [id]` | Check enabled jobs for silent stops (see above). |

Argument completion works for all of these.

### LLM-callable tools

| Tool | Args | Returns |
|---|---|---|
| `tick_create` | `jobId, prompt, cwd, scheduleKind, scheduleValue, enabled?, model?, timeoutMs?, idleTimeoutMs?, maxOutputBytes?, killGraceMs?` | The new job (JSON). `scheduleKind=once` uses `scheduleValue.at`; `scheduleKind=cron` uses `scheduleValue.expr`; interval/daily/weekly remain recurring. |
| `tick_list` | — | The catalog as a JSON array. |
| `tick_delete` | `jobId` | Confirmation. |

`tick_create` always creates pi jobs: `agent`, `onComplete`, `when` and the
isolation options are CLI-only, so a model can neither schedule a shell
command nor attach a hook or a guard, nor choose where its runs happen.

The LLM can create-and-enable in one call by passing `enabled: true` to
`tick_create`. It cannot enable or disable existing jobs — to do that, the
agent must `tick_delete` and `tick_create` a new one with `enabled: true`.
This is intentional: a misbehaving prompt cannot enable a job the user
hasn't already approved by creating.

## How it works

```
LLM tool    ──┐
slash cmd   ──┼──►  extensions/tick/index.ts  ──spawn──►  pi-tick.mjs  ──spawn──►  pi or /bin/sh (agent adapter)
terminal    ──┘                            │
                                          ├─► jobs.json       (mode 0600)
                                          ├─► runs.jsonl      (mode 0600)
                                          ├─► runs/<jobId>/   (per-run JSONL transcripts, mode 0600)
                                          └─► ~/Library/LaunchAgents/dev.pi.tick.<id>.plist
                                                                                  ▲
                                            launchd ── fires at scheduled time ────┘
                                                       (runs `node pi-tick.mjs run <id>`)
```

**One runner, three callers.** The CLI is the source of truth — it owns the
catalog, the run log, the plist template, and the launchctl calls. The
extension's slash commands and LLM tools shell out to the same CLI.

**The `pi-tick.mjs` "stable" path.** `~/.pi/agent/tick/pi-tick.mjs` is a tiny
shim that never changes location, so launchd plists, crontab lines and your
`~/.local/bin/pi-tick` symlink stay valid forever. The extension's
`session_start` handler installs the bundled `bin/` tree into a versioned
directory, `~/.pi/agent/tick/cli/<version>-<hash>/`, and atomically repoints
the `cli/current` symlink at it; the shim resolves `current` once per process,
so a scheduled run never mixes files from two versions. An install whose
package version is older than the installed one is skipped (no downgrades from
an old checkout); the newest previous version dir is kept for a run still
loading from it and older ones are deleted. Existing plists pick up a new
version automatically. `session_start`, `npm run sync` and `npm run install:cli`
all use the same installer (`extensions/tick/install-bundle.mjs`).

## Platform notes

### macOS (launchd)

- **A user must be logged in.** `~/Library/LaunchAgents/` jobs only run
  in a logged-in user session (any session; the screen can be locked).
  A Mac that's asleep with no one logged in will not fire scheduled jobs.
- **No admin / sudo required.** `~/Library/LaunchAgents/` and per-user
  `launchctl` commands do not require elevation.
- **The Mac will not wake from sleep for a scheduled fire.** launchd has
  no wake-the-machine flag. What happens to a missed fire depends on the
  schedule kind:
  - `daily`, `weekly`, `once`, `cron` and calendar-form intervals use
    `StartCalendarInterval`. A fire that falls while the Mac is asleep
    runs **once when it wakes**; several missed fires are coalesced into
    one. One-shot jobs more than 24h late are not run (see
    [One-shot schedules](#one-shot-schedules)).
  - Plain intervals use `StartInterval`. A fire due during sleep is
    skipped; the next one runs on schedule.
  - If the Mac was **powered off**, missed fires are not replayed.

  Unlike cron, which skips missed fires on suspend. If "fire even when
  asleep" is needed, that's a `pmset schedule` problem, out of scope here.
- **TCC pre-flight is required.** See the install step above. Without it,
  a launchd-fired run that needs to touch `~/Documents` or similar will
  be silently denied.
- **`launchctl bootstrap` requires a GUI session domain.** We use
  `gui/<uid>` where `uid` is `process.getuid()`. If the user is in a
  remote or non-GUI session, this won't work — but our use case assumes
  a normal desktop session.

### Interval support

Neither launchd's `StartInterval` nor cron can express "every N minutes
from a given phase" in general, so pi-tick renders only what it can do
exactly and rejects the rest with a clear error at `add` / `enable` time.

| Backend | No offset | With offset (`--offset-minutes`) |
|---|---|---|
| launchd | any interval ≥ 5s (`StartInterval`) | calendar form only (below); offset must be whole minutes and smaller than the interval |
| cron | 1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30 minutes (`*/N`) or 1, 2, 3, 4, 6, 8, 12, 24 hours (`0 */H`) | calendar form only (below) |

Calendar form: an interval of N minutes where 60 is divisible by N (minute
list every hour), or of H whole hours where 24 is divisible by H (hour list
at a fixed minute). Examples: `every 2h +1h` fires at 01:00, 03:00, ...;
`every 1h +30m` fires at :30; `every 3h +30m` fires at 00:30, 03:30, ....
With an offset launchd gets `StartCalendarInterval` only (never together
with `StartInterval`). Without an offset launchd jobs count from load/last
run, so the "next fire" shown is an approximation; calendar-form jobs show
the real next wall-clock time.

### Cron expressions

`--kind cron` takes a standard 5-field cron expression — minute, hour,
day-of-month, month, day-of-week — for schedules the simpler kinds cannot
express, like weekday hour windows:

```sh
pi-tick add meeting-followup --prompt "..." --cwd ~/project \
  --cron "0 8-22 * * 1-5" --enabled   # weekdays, hourly 08:00–22:00
```

| Example | Meaning |
|---|---|
| `0 8-22 * * 1-5` | weekdays, every hour 08:00–22:00 |
| `0 */3 * * *` | every 3 hours (00:00, 03:00, ...) |
| `0 */3 * * 1-5` | every 3 hours on weekdays |
| `30 9 * * 1-5` | weekdays at 09:30 |
| `0 10,14,17 * * 1-5` | weekdays at 10:00, 14:00, 17:00 |
| `30 9,14 * * 1,3,5` | Mon/Wed/Fri at 09:30 and 14:30 |

Each field accepts `*`, a single value, a comma list, a range `a-b`, and
steps `*/n` or `a-b/n`. Values are numeric only (1–2 digits, no `MON`/`JAN`
names; steps must be within `1..max` of the field); a single value with a step
must be written as a range (`5/15` → `5-59/15`). Weekday `0` and `7` both mean
Sunday and deduplicate. Ranges must not wrap (`5-1` is rejected), and
expressions that can never fire (e.g. `0 0 31 2 *`, Feb 31) are rejected at
add time.

Day-of-month / day-of-week follow standard (Vixie) cron semantics: when
**both** fields are restricted (neither starts with `*`), a day matches when
**either** matches — `0 9 13 * 5` fires on the 13th **and** every Friday.
When one starts with `*` (including `*/n`), the two fields are **ANDed**:
a plain `*` matches every day, while `*/n` keeps its stepped values, so on the
cron backend `0 9 */2 * 5` fires on odd-numbered Fridays only.

On launchd the expression expands to `StartCalendarInterval` entries
(`0 8-22 * * 1-5` → 5 weekdays × 15 hours = 75 dicts); full-range fields
become wildcards. Expansions beyond **1024 entries** are rejected at add
time — narrow the fields instead — as are intersections of a `*/n` day step
with a restricted other day field (such as `0 9 */2 * 5`), since launchd's
`StartCalendarInterval` always ORs `Day` and `Weekday`. On the cron backend
the expression is written to the crontab unchanged. `pi-tick list` displays
the expression and computes the real next fire from it.

### Linux (cron)

- **User crontab, not system.** `pi-tick` adds entries to the **user's**
  crontab via `crontab -` (no `sudo` needed). Your other crontab
  entries are preserved; pi-tick's entries are marked with a
  `# pi-tick: <jobId>` comment so we only touch our own lines.
- **Minute granularity.** Cron's smallest unit is one minute. The
  minimum interval on Linux is **60 seconds** (vs. 5 seconds on
  macOS). Sub-minute cadences (e.g. `--seconds 30`) are rejected with
  a clear error at `pi-tick add` time, as are intervals that cron
  cannot render faithfully (see "Interval support" below).
- **Standard cron service must be running.** Most Linux distributions
  run `cron`/`crond` by default. If `crontab -l` returns "no crontab
  for \<user\>" the daemon is up but you have no entries yet; that's
  fine — `pi-tick` will create the first one (BusyBox's "can't open ...
  No such file" is treated the same way). `enable` bakes the `PATH` it
  sees (and any `PI_TICK_*` overrides) into
  `~/.pi/agent/tick/cron-env/<id>.sh`, which the crontab line sources,
  since cron's own `PATH` is minimal.
- **No wake from suspend.** Cron (like launchd) does not wake the
  machine. If you suspend your laptop, scheduled fires are missed.
  Same as `pmset schedule` — out of scope here.
- **Output goes to log files.** Each pi-tick crontab line appends to
  `~/.pi/agent/tick/logs/<id>.out.log` and `.err.log`, mirroring the
  macOS launchd behavior.

## One-shot schedules

A one-shot job uses an absolute ISO-8601 timestamp and minute precision:

```sh
pi-tick add reminder \
  --prompt "Do the thing" \
  --cwd ~/project \
  --kind once \
  --at 2027-01-22T15:30:00Z \
  --enabled
```

The scheduler backend uses calendar fields and may technically match the same
month/day/time in a later year. The first external invocation atomically marks
the job consumed and disables it before starting Pi, so duplicate or stale
invocations cannot run the prompt again. Manual runs (allowed even after
consumption) do not consume or re-enable the schedule. Failed external runs remain consumed by design.

Add one-shot jobs from a shell whose time zone is the system's. The calendar
fields are computed in the shell's `TZ`, while launchd and cron fire in the
system time zone, so with a different `TZ` the job fires at the wrong time or
is skipped.

## Backends

`pi-tick` dispatches to one of two backends based on `process.platform`:

| Platform | Backend | Min interval | Schedule files |
|---|---|---:|---|
| macOS (`darwin`) | launchd | 5s | `~/Library/LaunchAgents/dev.pi.tick.<id>.plist` |
| Everything else | user crontab | 60s | the user's crontab (entries tagged `# pi-tick: <id>`) |

Override for testing with `PI_TICK_BACKEND=launchd` or
`PI_TICK_BACKEND=cron`. The active backend is reported in the
`pi-tick help` output.

## Default-disabled safety

A new job does not start firing until you explicitly enable it. This is
deliberate:

```sh
# User runs this once, intending just to "try it out"
pi-tick add my-test --prompt "..." --cwd /tmp --kind daily --time 09:00

# They've now created a job in the catalog with enabled=false. Nothing fires.
pi-tick list
# → my-test  no  daily  daily @ 09:00  --  never

pi-tick enable my-test   # explicit, intentional
```

The extra step is one command for legitimate users and prevents the
"register an autonomous job that does X" class of mistake. The LLM can
still create-and-enable in one call by passing `enabled: true` to
`tick_create`.

## Data layout

```
~/.pi/agent/tick/                         # data dir, created on first session_start
├── jobs.json                             # the catalog (mode 0600)
├── runs.jsonl                            # append-only audit log (mode 0600; rotates to runs.jsonl.1 above 10 MB)
├── config.json                           # tick-scoped config (default-model, worktree-dir, on-failure)
├── pi-tick.mjs                           # stable shim; plists/crontab/symlinks point here (mode 0755)
├── cli/                                  # installed CLI code (replaced on upgrade; not user data)
│   ├── current -> 0.3.0-1a2b3c4d5e6f     # atomically swapped symlink
│   └── 0.3.0-1a2b3c4d5e6f/               # <version>-<content hash>; mirrors extensions/tick/bin/
├── runs/                                 # per-job transcripts (mode 0700)
│   └── nightly-recap/                    # one dir per job
│       └── 2026-06-15T02-00-04-123Z_7c8a1234.jsonl
├── worktrees/                            # --isolate worktree runs (default root; removed after each run)
│   └── nightly-deps/7c8a1234/            # <jobId>/<runId>
└── logs/                                 # scheduler + hook output (mode 0700)
    ├── nightly-recap.out.log
    ├── nightly-recap.err.log
    └── nightly-recap.callback.log        # --on-complete and on-failure output

~/Library/LaunchAgents/
└── dev.pi.tick.<jobId>.plist             # one per enabled job (macOS)
```

**Log retention:** each per-job log file (`.out.log`, `.err.log`,
`.callback.log`) is deleted once older than 7 days, and rotated to `<file>.1`
when larger than 50 MB. Override with `PI_TICK_LOG_RETENTION_DAYS` and
`PI_TICK_LOG_MAX_BYTES`. `PI_TICK_*` overrides set when you run `enable`
(`PI_TICK_DATA_DIR`, `PI_TICK_LOG_*`, `PI_TICK_RUNS_MAX_BYTES`, …) are baked
into the plist / crontab line, so scheduled runs see them; re-run `enable`
after changing them.

### `jobs.json`

```json
{
  "version": 1,
  "jobs": [
    {
      "id": "nightly-recap",
      "prompt": "Summarize today's git log…",
      "cwd": "/Users/me/code/myproject",
      "schedule": { "kind": "daily", "value": { "time": "02:00" } },
      "enabled": true,
      "model": "claude-sonnet-4-5",
      "piPath": "/Users/me/.local/share/mise/installs/node/25.9.0/bin/pi",
      "createdAt": "2026-06-15T08:12:33.000Z",
      "updatedAt": "2026-06-15T08:12:47.000Z",
      "lastRun": {
        "startedAt": "2026-06-15T02:00:04.123Z",
        "finishedAt": "2026-06-15T02:00:47.890Z",
        "exitCode": 0,
        "error": null,
        "tokens": { "input": 1234, "output": 567 },
        "transcriptPath": "/Users/me/.pi/agent/tick/runs/nightly-recap/2026-06-15T02-00-04-123Z_7c8a1234.jsonl",
        "finalTextPreview": "Done. Wrote .scratch/recap.md."
      }
    }
  ]
}
```

**Field rules:**

- `id` — `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`. Used as the plist label suffix.
- `prompt` — non-empty, ≤ 16 KB.
- `cwd` — absolute path; must exist at create-time.
- `schedule` — one of `interval` (≥ 5s on launchd, ≥ 60s on cron), `daily` (HH:MM), `weekly` (days + HH:MM), `cron` (5-field `expr`), `once` (ISO-8601 `at`).
- `enabled` — boolean. **Default `false` on `add`.**
- `model` — optional; passed to `pi` as `--model`.
- `piPath` — internal; set by `enable` after resolving `which pi`.
- `nodePath` — internal; the node binary `enable` baked into the entry.
- `registration` — internal; `{ backend, fingerprint, registeredAt }` written
  by `enable`. `fingerprint` hashes the rendered plist or cron line so
  `doctor` can detect an entry that changed since. Jobs enabled before
  `doctor` existed have none; re-enable them to record one.
- `agent` — optional; `"command"` for command jobs. Absent means pi.
- `onComplete` — optional; absolute path of the `--on-complete` executable.
- `when`, `whenTimeout` — optional; the `--when` guard command and its limit
  in seconds (absent means 60).
- `isolate`, `base`, `worktreeDir`, `setup`, `setupTimeout` — optional;
  `--isolate worktree` and its `--base`, `--worktree-dir`, `--setup` and
  `--setup-timeout` (seconds; absent means 300). `isolate` and `base` are set
  together; the others only when given.
- `timeoutMs`, `idleTimeoutMs`, `maxOutputBytes`, `killGraceMs` — runtime
  limits; `null` means the runner's default.
- `lastSkippedAt` — written when a `--when` guard skips a run. A skip never
  replaces `lastRun`, so it cannot hide an earlier failure; `doctor` counts it
  as the job's latest fire.
- `lastRun` — written by the runner; `null` until first run. Carries the
  same fields as a `RunRecord` (see below) plus `transcriptPath` and
  `finalTextPreview` so a fresh `pi-tick show <id>` can render the latest
  transcript without re-scanning `runs.jsonl`.
- `version` — always `1` in Phase 1.

### `runs.jsonl`

One JSON object per line, append-only:

```json
{"runId":"7c8a1234","jobId":"nightly-recap","triggerKind":"external","startedAt":"2026-06-15T02:00:04.123Z","finishedAt":"2026-06-15T02:00:47.890Z","exitCode":0,"reason":"exit_code","error":null,"model":"claude-sonnet-4-5","tokens":{"input":1234,"output":567},"transcriptPath":"/Users/me/.pi/agent/tick/runs/nightly-recap/2026-06-15T02-00-04-123Z_7c8a1234.jsonl","transcriptBytes":12083,"finalTextPreview":"Done. Wrote .scratch/recap.md."}
```

- `triggerKind` — `"external"` (launchd/cron) or `"manual"` (`/tick run` or `pi-tick run --manual`; `pi-tick run` without `--manual` is `"external"`).
- `reason` — why the run ended: `exit_code`, `signal`, `spawn_error`,
  `model_error`, `taskflow_failed`, `timeout`, `idle_timeout`, `killed`,
  `terminated`, `output_cap`, `once_missed`, `skipped`, `guard_failed`,
  `worktree_failed` or `setup_failed`. `skipped` and `guard_failed` come from
  a `--when` guard (`skipped` has exit code 0); `worktree_failed` and
  `setup_failed` from `--isolate worktree`. None of these four has a
  transcript, and no agent ran. `error` holds the message (≤ 200 chars) when
  `exitCode` is non-zero.
- `agent` — present only for non-pi jobs (`"command"`).
- Jobs with `--retries` add `chainId` (the first attempt's `runId`, shared by
  all attempts of one run), `attempt` (1-based) and `finalAttempt` (`false`
  for a failure that was retried). Records without them are a single, final
  attempt. A retry wait cancelled by `kill` writes a final record with no
  transcript for the attempt that never started. `job.lastRun` gets
  `attempt` when the final attempt was not the first.
- Worktree-isolated jobs (`--isolate worktree`) add, to every run that got as
  far as creating (or trying to create) a worktree, failed runs included:

  | Field | Meaning |
  |---|---|
  | `isolate` | `"worktree"`. |
  | `baseRef` | The `--base` as given. |
  | `baseSha` | The commit it resolved to for this run (`null` if it did not resolve). |
  | `branch` | `tick/<jobId>/<runId>`, or `null` when the run changed and committed nothing. |
  | `diffstat` | `{ filesChanged, insertions, deletions }` of `git diff --shortstat baseSha..branch`; `null` without a branch. |
  | `worktreeError` | Only when committing, branching or removing the worktree failed. The run's own outcome is unchanged and the record is still written. |

  `job.lastRun` carries `branch` too.
- A pi run counts as failed (`model_error`) when pi exits 0 but the last
  assistant message stopped with `error`, `aborted` or `toolUse`. With pi
  1.1+, a reply cut off at the model's output token limit makes `pi` exit 1,
  so the run is recorded as failed with pi's warning as the error.
- `tokens` — `{ input, output }` from the final `message_end` event. Anthropic-style cache fields (`cacheRead`, `cacheWrite`) are dropped from the record; the raw JSONL transcript preserves them.
- `transcriptPath` / `transcriptBytes` — pointer to the full event stream
  in `runs/<jobId>/`. Survives even if the transcript file is later pruned.
- `finalTextPreview` — the last assistant `message_end` text, truncated to
  200 chars with `…` if longer. Lets `pi-tick log` show the agent's
  answer without opening the transcript.

### Transcripts (`runs/<jobId>/*.jsonl`)

Every fire writes the full `pi --mode json` event stream to
`runs/<jobId>/<safeTimestamp>_<runId>.jsonl` (mode 0600). `safeTimestamp`
replaces `:` and `.` with `-` to keep the name portable
(`2026-06-15T02-00-04-123Z_7c8a1234.jsonl`); `runId` is 8 random hex chars.

`pi-tick show <id>` renders a transcript readably (user prompt, agent
thinking, tool calls, tool results, final answer — like reading a pi
session). `pi-tick show <id> --raw` emits the events one per line
prefixed with `event: ` for piping to `jq`.

**Retention** is 7 days or 500 MB per job, whichever comes first. The
runner prunes automatically on each fire; older files are deleted
oldest-first, and the size cap is enforced by total bytes in
`runs/<jobId>/`.

## Uninstall

Three steps per job, then remove the package:

```sh
pi-tick disable <id> && pi-tick delete <id>   # for each job
rm -rf ~/.pi/agent/tick
rm ~/.local/bin/pi-tick
pi remove npm:pi-tick
```

## Limitations

This is Phase 1. The following are explicitly deferred:

- **`/loop <interval> <prompt>`** — Phase 2.
- **In-pi poller** for jobs that should fire while a pi session is alive.
- **Windows** — Windows Task Scheduler support is deferred.
- **`update` command** — use `delete` + `add` instead.
- **`dry-run`, `uninstall`, `status --plist`** — Phase 1.1.
- **`tick_update`, `tick_enable`, `tick_disable` LLM tools** — Phase 1.1.
- **Per-job tool allow/deny**, **session continuation** — Phase 2.
- **SQLite store** — JSON files only, for ≤ 100 jobs and ≤ 10k runs.

## Reading past runs

```sh
# Recent runs for a job (default: last 10)
pi-tick log nightly-recap

# All runs
pi-tick log nightly-recap --limit 0

# Only failures in the last hour
pi-tick log nightly-recap --failed --since 1h

# Chat-style view of the latest run
pi-tick show nightly-recap

# Just the last 2 turns, no header
pi-tick show nightly-recap --tail 2 --no-meta

# Raw JSONL for jq pipelines
pi-tick show nightly-recap --raw | grep '"type":"message_end"' \
  | sed 's/^event: //' | jq '.message.usage'
```

## Development

```sh
# Run the cross-platform test suite (Linux CI)
npm test

# Run the macOS-only launchd integration smoke test
npm run test:macos
```

Tests use Node's built-in `node:test` runner and run against pi 1.6
(`@earendil-works/pi-coding-agent` / `pi-ai` dev dependencies).
The launchctl and `pi` calls are stubbed via PATH overrides; the test
suite does not touch the user's real data dir or LaunchAgents.

The current suite has **533 tests** across the CLI, catalog, extension,
backends, runner, and transcript behavior (the macOS-only launchd smoke test
is run separately via `npm run test:macos`).

## License

MIT
