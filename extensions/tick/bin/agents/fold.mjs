// agents/fold.mjs — the one lifecycle for the agents @gscode1/agent-adapters
// parses (pi, claude, agy). The package's fold reads the stream; an adapter
// adds only what is pi-tick's own: its outcome rules (`finalError`), stdin
// handling while the run goes on (`onEvent`, `clear`) and whether a failed
// run may be retried. See agents/index.mjs for the lifecycle interface.
import { agents } from "@gscode1/agent-adapters";

// `plan.prompt` is the package's Command.stdin: written once, then stdin is
// closed, except for plan.stdin "rpc" (the adapter closes it later).
export function createFoldLifecycle(agent, plan, child, {
  finalError, finalText = (p) => p.final.trim() || null, onEvent = () => {}, clear = () => {}, retryAllowed = false,
  authoritative = true,
}) {
  const fold = agents[agent].fold();
  // pi-tick's retry rule: ANY stdout line that is not a JSON event may hide
  // one (the package's tornLine counts only lines that start with "{").
  let parseComplete = true;
  const parsed = () => fold.parsed();
  return {
    writePrompt(text) {
      if (!child || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(String(text));
        if (plan.stdin !== "rpc") child.stdin.end();
      } catch { /* pipe already gone; the runner's 'error' listener handles async EPIPE */ }
    },
    handleLine(line) {
      const evt = fold.push(String(line));
      if (evt === null) parseComplete &&= !String(line).trim();
      else try { onEvent(evt); } catch { parseComplete = false; }
    },
    clear,
    getFinalText: () => finalText(parsed()),
    getFinalError: () => finalError(parsed()),
    // The agent's own end event reported the error: it is the run's error
    // even on a non-zero exit (stderr then holds only diagnostics). Not for
    // pi (`authoritative: false`), whose stderr explains a non-zero exit.
    finalErrorIsAuthoritative: () => {
      const p = parsed();
      return authoritative && p.completed && finalError(p) !== null;
    },
    // { input, output, cost } (cost null when not reported), or null.
    getUsage: () => parsed().usage,
    getSessionId: () => parsed().sessionId ?? null,
    getRetryFacts: () => {
      const p = parsed();
      // toolSeen undefined means "not reported": a tool may have run.
      return { toolEvidence: p.toolSeen !== false, parseComplete: parseComplete && !p.tornLine, retryAllowed };
    },
  };
}
