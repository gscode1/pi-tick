// agents/command.mjs — the `command` adapter: run the job's prompt as a
// /bin/sh command line, with no model. The exit code decides success; the
// last non-empty stdout line becomes the run's final text (finalTextPreview)
// and the fallback error text, so a script can print a one-line summary.
// stdout and stderr go to the transcript verbatim.
//
// CLI-only (`pi-tick add --agent command`): the tick_create tool does not
// expose an agent choice, so a model can never schedule a shell command.
export const COMMAND_SHELL = "/bin/sh";

// The prompt is shell text: `{{when.stdout}}` is not substituted into it (a
// guard's output reaches the script only through $PI_TICK_WHEN_STDOUT).
export function plan(job) {
  return { args: ["-c", String(job.prompt)], stdin: "ignore", prompt: job.prompt, effectiveModel: null };
}

export const classify = () => ({ taskflow: false });
export const usage = () => null;
export const onOversizedLine = () => null;

// A script's output is not agent events: show it verbatim.
export function renderTranscript({ lines }) {
  return lines.filter((l) => l.trim()).join("\n");
}

export function createLifecycle() {
  let last = null;
  return {
    writePrompt() {},
    clear() {},
    handleLine(line) {
      const t = String(line).trim();
      if (t) last = t.slice(0, 2000);
    },
    getFinalText: () => last,
    getLastUsage: () => null,
    getFinalError: () => null,
    // A script's output says nothing about what it did, so a command job is
    // only retried when it never spawned (retry.mjs: attemptRetryable).
    getRetryFacts: () => ({ toolEvidence: false, parseComplete: true, retryAllowed: false }),
  };
}
