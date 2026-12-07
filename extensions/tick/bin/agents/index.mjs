// agents/index.mjs — adapter registry. An adapter owns everything that is
// specific to one kind of agent; runner.mjs, retry.mjs and the commands drive
// the process and render results through this interface only.
//
// Adapter fields:
//   id              the job's `agent` value ("pi" is the default).
//   binaryName      the executable the agent runs as ("pi"), or null when it
//                   needs none (command). Names it in messages and in
//                   enable/doctor's lookups.
//   binaryHint      how to fix a missing binary (used in messages).
//   pinPath         true when `enable` stores the resolved binary path in the
//                   job (the `piPath` field) and `doctor` checks it. Other
//                   adapters resolve their binary from PATH at run time.
//   supportsModel   whether `--model` / default-model apply to the agent.
//   errorFallbackFromFinalText
//                   a failed run with empty stderr reports the final text as
//                   its error (a command job reports failures on stdout).
//
// Adapter methods:
//   resolve(job, pathEnv?)  absolute path of the executable, or null; PATH
//                   adapters search `pathEnv` (default: this process's PATH).
//   env(env)        the environment the child runs with: returns a new object
//                   (identity for command; the package's agentEnv() for the
//                   agents: no nesting markers or inherited git locations).
//   plan(job, { defaultModel, whenStdout })
//                   pure; returns { args, stdin, prompt, env?, effectiveModel }.
//                   For pi, claude and agy it is the package's command() with
//                   pi-tick's policy flags. `stdin` is how the prompt reaches
//                   the child: "ignore" (argv carries it), "prompt" (written
//                   to stdin, then stdin is closed) or "rpc" (a JSON line;
//                   stdin stays open until the lifecycle closes it). `prompt`
//                   is the text the lifecycle's writePrompt receives; `env`
//                   goes on top of env(env).
//   classify(job)   run-mode facts from the original prompt: { taskflow }.
//   lifecycle(plan, child)
//                   tracks the child's stdout: writePrompt(prompt),
//                   handleLine(line), clear(), getFinalText(),
//                   getFinalError(), getUsage() -> { input, output, cost }
//                   or null (`cost`, USD or null, is the run record's
//                   costUsd), and getRetryFacts() ->
//                   { toolEvidence, parseComplete, retryAllowed }. Only an
//                   adapter that reports retryAllowed may be retried (see
//                   retry.mjs); toolEvidence/parseComplete say whether a side
//                   effect can be ruled out.
//                   Optional: getSessionId() (agy: the conversation id for
//                   afterRun) and finalErrorIsAuthoritative() -> true when
//                   getFinalError() is the run's error even on a non-zero
//                   exit (it then wins over stderr; claude's result event).
//   onOversizedLine(head)
//                   a stdout line past the size cap was dropped unparsed;
//                   returns a line for handleLine() when its head still says
//                   something that matters (an end-of-turn marker), else null.
//   renderTranscript({ events, lines, tailTurns })
//                   the text `pi-tick show` prints: `events` are the parsed
//                   JSON lines, `lines` all non-empty raw lines.
//   afterRun({ lifecycle, executable, env, cwd })
//                   optional; awaited once per attempt after the child has
//                   exited and its output is parsed, before the run is
//                   recorded (agy: deletes the run's saved conversation).
//                   Best effort: resolves to a note string when something
//                   went wrong (the runner appends it to the transcript and
//                   its stderr) or null; must not throw, and should bound
//                   its own time. A throw or rejection is caught and noted.
import { existsSync } from "node:fs";
import { agentEnv } from "@gscode1/agent-adapters/proc";
import { resolvePiPath, resolveAgentBinary } from "../bin-resolve.mjs";
import * as pi from "./pi.mjs";
import * as command from "./command.mjs";
import * as claude from "./claude.mjs";
import * as agy from "./agy.mjs";

const adapters = {
  pi: {
    id: "pi",
    binaryName: "pi",
    binaryHint: "install pi via 'npm i -g @earendil-works/pi-coding-agent' or symlink it into ~/.local/bin",
    pinPath: true,
    supportsModel: true,
    errorFallbackFromFinalText: false,
    resolve: (job) => (job.piPath && existsSync(job.piPath) ? job.piPath : resolvePiPath()),
    env: agentEnv,
    plan: pi.plan,
    classify: pi.classify,
    lifecycle: pi.createRpcLifecycle,
    onOversizedLine: pi.onOversizedLine,
    renderTranscript: pi.renderTranscript,
  },
  command: {
    id: "command",
    binaryName: null,
    binaryHint: null,
    pinPath: false,
    supportsModel: false,
    errorFallbackFromFinalText: true,
    resolve: () => command.COMMAND_SHELL,
    env: (env) => ({ ...env }),
    plan: command.plan,
    classify: command.classify,
    lifecycle: command.createLifecycle,
    onOversizedLine: command.onOversizedLine,
    renderTranscript: command.renderTranscript,
  },
  claude: {
    id: "claude",
    binaryName: "claude",
    binaryHint: "install Claude Code (https://docs.anthropic.com/en/docs/claude-code) so 'claude' is on PATH (e.g. ~/.local/bin/claude)",
    pinPath: false,
    supportsModel: true,
    errorFallbackFromFinalText: false,
    resolve: (_job, pathEnv) => resolveAgentBinary("claude", pathEnv),
    env: agentEnv,
    plan: claude.plan,
    classify: claude.classify,
    lifecycle: claude.createLifecycle,
    onOversizedLine: claude.onOversizedLine,
    renderTranscript: claude.renderTranscript,
  },
  agy: {
    id: "agy",
    binaryName: "agy",
    binaryHint: "install the Antigravity CLI so 'agy' is on PATH (e.g. ~/.local/bin/agy)",
    pinPath: false,
    supportsModel: true,
    errorFallbackFromFinalText: false,
    resolve: (_job, pathEnv) => resolveAgentBinary("agy", pathEnv),
    env: agentEnv,
    plan: agy.plan,
    classify: agy.classify,
    lifecycle: agy.createLifecycle,
    onOversizedLine: agy.onOversizedLine,
    renderTranscript: agy.renderTranscript,
    afterRun: agy.afterRun,
  },
};

export const AGENT_IDS = Object.keys(adapters);

export function agentAdapter(id = "pi") {
  // hasOwn: "constructor"/"__proto__" must not resolve to Object.prototype members.
  const key = id ?? "pi";
  const adapter = Object.hasOwn(adapters, key) ? adapters[key] : undefined;
  if (!adapter) throw new Error(`unknown agent: ${id}; expected ${AGENT_IDS.join(", ")}`);
  return adapter;
}
