// agents/pi.mjs — the pi adapter: the package's command for a job's pi
// invocation, the lifecycle that tracks its outcome, and the other
// pi-specific hooks of the adapter interface (see agents/index.mjs).
// runner.mjs owns process lifetime, timers and storage.
import { agents } from "@gscode1/agent-adapters";
import { substituteWhenStdout } from "../guard.mjs";
import { prettyPrintTranscript } from "../transcript-view.mjs";
import { createFoldLifecycle } from "./fold.mjs";

function taskflowPrompt(prompt) {
  const text = String(prompt).trim();
  let name = null;
  let rest = "";
  const shortcut = text.match(/^\/tf:([^\s]+)(?:\s+([\s\S]*))?$/);
  if (shortcut) {
    name = shortcut[1];
    rest = shortcut[2] || "";
  } else {
    const run = text.match(/^\/tf\s+run\s+([^\s]+)(?:\s+([\s\S]*))?$/);
    if (run) {
      name = run[1];
      rest = run[2] || "";
    }
  }
  if (!name) return null;
  const args = {};
  // key=value pairs; a value may be "double quoted" (with \" and \\ escapes),
  // 'single quoted', or a bare run of non-space characters.
  for (const m of rest.matchAll(/(?<!\S)([^\s=]+)=("(?:[^"\\]|\\.)*"|'[^']*'|\S*)/g)) {
    const raw = m[2];
    if (raw.length >= 2 && raw[0] === '"' && raw.endsWith('"')) args[m[1]] = raw.slice(1, -1).replace(/\\(["\\])/g, "$1");
    else if (raw.length >= 2 && raw[0] === "'" && raw.endsWith("'")) args[m[1]] = raw.slice(1, -1);
    else args[m[1]] = raw;
  }
  return `Call the taskflow tool exactly once with ${JSON.stringify({ action: "run", name, args })}. Do not call any other tool. Do not inspect files. Return only the taskflow result.`;
}

// True when the job's prompt is a saved-taskflow invocation (/tf:name or
// /tf run name), i.e. one whose final text may carry a taskflow failure report.
export function isTaskflowPrompt(prompt) {
  return taskflowPrompt(prompt) !== null;
}

// ─── Phase: spawn plan ──────────────────────────────────────────────────
// Pure: which pi invocation mode a job runs under, and the package's command
// for it. Slash-command jobs run via pi's RPC mode (the package's live mode:
// stdin "rpc", the prompt is a JSON line and stdin stays open until the turn
// ends); everything else (including saved taskflows — /tf itself expands to a
// model turn, and unconstrained scheduled runs often pick the wrong first
// tool) runs as a one-shot prompt on stdin (stdin "prompt").
//
// The prompt is the job's with `{{when.stdout}}` filled in (empty without a
// guard). Which mode the job runs in is decided from the ORIGINAL job.prompt
// only, so guard output (possibly from untrusted data) can never turn a prompt
// into a slash command or a taskflow call; the substituted text only supplies
// the text that is sent.
//
// Returns { args, stdin, prompt, env, effectiveModel }; `prompt` is what
// the lifecycle writes to stdin.
export function plan(job, { defaultModel, whenStdout = "" } = {}) {
  const promptText = substituteWhenStdout(job.prompt, whenStdout ?? "");
  const tfBase = taskflowPrompt(job.prompt);
  const tfPrompt = tfBase && (taskflowPrompt(promptText) ?? tfBase);
  const isSlashCommand = !tfBase && job.prompt.trimStart().startsWith("/");
  const effectiveModel = job.model ?? defaultModel ?? null;
  let prompt = tfPrompt || promptText;
  // pi only treats text starting with "/" as a command and the mode was chosen
  // from the left-trimmed prompt, so a command is sent left-trimmed too; a
  // non-slash prompt must not become one through the inserted text (the
  // package's protect() covers only a "/" in the very first column).
  if (isSlashCommand) prompt = prompt.trimStart();
  else if (!tfPrompt && prompt.trimStart().startsWith("/")) prompt = ` ${prompt}`;
  const cmd = agents.pi.command({
    sessionId: "", resume: false, noSession: true, live: isSlashCommand, prompt,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    args: tfPrompt ? ["--tools", "taskflow"] : [],
  });
  return { args: cmd.args, stdin: isSlashCommand ? "rpc" : "prompt", prompt: cmd.stdin, env: cmd.env, effectiveModel };
}

// ─── Other adapter hooks ────────────────────────────────────────────────

// Run-mode facts about a job, from its original prompt: whether it is a
// saved-taskflow invocation, whose final text may carry a failure report.
export function classify(job) {
  return { taskflow: isTaskflowPrompt(job.prompt) };
}

// A stdout line past the runner's size cap is dropped unparsed; the end-of-turn
// marker is still recognised from its head so RPC stdin gets closed instead of
// the job hanging to the wall timeout. Returns a line for the lifecycle, or null.
export function onOversizedLine(head) {
  const endType = /^\s*\{\s*"type"\s*:\s*"(agent_end|agent_settled)"/.exec(head.slice(0, 256))?.[1];
  return endType ? `{"type":"${endType}"}` : null;
}

// What `pi-tick show` prints for a transcript: `events` are its parsed JSON
// lines. With `tailTurns`, only the last N assistant turns (one assistant
// `message_end` each) are kept, from the user prompt that precedes the first
// kept turn if that lies within a few events.
export function renderTranscript({ events, tailTurns = null }) {
  let viewEvents = events;
  if (tailTurns !== null && tailTurns > 0) {
    const turnIdxs = [];
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e && e.type === "message_end" && e.message && e.message.role === "assistant") {
        turnIdxs.push(i);
      }
    }
    if (turnIdxs.length > tailTurns) {
      const start = turnIdxs[turnIdxs.length - tailTurns];
      // Walk back to include the user prompt that triggered this turn, if
      // it lives within a few events.
      let userStart = start;
      for (let j = start - 1; j >= Math.max(0, start - 4); j--) {
        const e = events[j];
        if (e && e.type === "message_end" && e.message && e.message.role === "user") {
          userStart = j;
          break;
        }
      }
      viewEvents = events.slice(userStart);
    }
  }
  return prettyPrintTranscript(viewEvents);
}

// stopReasons of a final assistant message that mean the turn did not finish.
// pi-tick's own rule: the package fails only error and aborted, not a turn
// that ended waiting on a tool call (toolUse).
const FAILED_STOP_REASONS = new Set(["error", "aborted", "toolUse"]);

export const NO_RESULT_ERROR = "pi ended without agent_end";

// ─── Phase: lifecycle ───────────────────────────────────────────────────
// The package's fold reads the stream (agents/fold.mjs); this adds pi-tick's
// outcome rules and, for a slash-command job (--mode rpc), keeps stdin open
// until the assistant turn finishes — closing it right after the prompt only
// proves pi accepted the command, yielding an instant exit 0 with a tiny
// transcript. The package's live.settled() (`agent_settled`: no retry,
// compaction or queued continuation remains; or a rejected prompt) closes
// stdin; for pi versions that never emit it, a final `agent_end` closes it
// after a short grace unless more work starts. A `response`/prompt event with
// no subsequent `agent_start` within 250ms (a command that never dispatched to
// the agent, e.g. a built-in slash command) falls back to closing it too.
// `extension_ui_request` dialogs are answered as cancelled (nobody is there to
// answer them).
//
// Outcome: the LAST assistant message decides (an earlier error that a retry
// recovered from must not fail the run, issue #13); a turn that ended with an
// error, aborted or still waiting on a tool call fails, and so does a one-shot
// run that ended without agent_end. Its text is the preview: a final message
// with no text must not show an earlier message's text as the result.
//
// For retries (issue #62) the package's toolSeen latches tool evidence for the
// whole child lifetime (pi's own retry does not undo a tool call).
const SETTLE_GRACE_MS = 1000;
const RPC_UI_DIALOGS = new Set(["select", "confirm", "input", "editor"]);

export function createRpcLifecycle(plan, child) {
  const isSlashCommand = plan.stdin === "rpc";
  let agentStarted = false;
  let closeTimer = null;
  let settleTimer = null;
  let last = null; // the last assistant message: { stop, errorMessage, hasText }

  const closeStdin = () => {
    if (isSlashCommand && child.stdin && !child.stdin.destroyed) {
      try { child.stdin.end(); } catch { /* pipe already gone */ }
    }
  };
  const cancelCloseTimer = () => {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
  };
  const cancelSettleTimer = () => {
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
  };

  const onEvent = (evt) => {
    if (evt.type === "message_end" && evt.message && evt.message.role === "assistant") {
      const m = evt.message;
      const hasText = Array.isArray(m.content) && m.content.some((p) => p && p.type === "text" && typeof p.text === "string" && p.text.trim());
      last = { stop: m.stopReason, errorMessage: m.errorMessage, hasText };
    }
    if (!isSlashCommand) return;
    if (evt.type === "agent_start") {
      agentStarted = true;
      cancelCloseTimer();
      cancelSettleTimer();
    }
    // agent_end is not the end of the work: pi can retry (willRetry) or run
    // queued follow-ups after it. pi's real end marker is agent_settled.
    // Older pi versions never emit it, so a final agent_end (no willRetry)
    // arms a grace timer as a fallback; pi starts any follow-up (agent_start)
    // right after agent_end, which cancels the timer, and agent_settled
    // normally follows within milliseconds.
    if (agents.pi.live.settled(evt)) {
      cancelCloseTimer();
      cancelSettleTimer();
      closeStdin();
    } else if (evt.type === "response" && evt.command === "prompt") {
      closeTimer = setTimeout(() => {
        if (!agentStarted) closeStdin();
      }, 250);
    }
    if (evt.type === "agent_end" && !evt.willRetry && !settleTimer) {
      settleTimer = setTimeout(() => { settleTimer = null; closeStdin(); }, SETTLE_GRACE_MS);
    }
    // RPC mode reports hasUI, so dialog methods block until answered; there is
    // no human, so cancel them. Other methods (notify, setStatus, ...) are
    // fire-and-forget and need no reply.
    if (evt.type === "extension_ui_request" && evt.id != null && RPC_UI_DIALOGS.has(evt.method)
        && child.stdin && !child.stdin.destroyed) {
      try {
        child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: evt.id, cancelled: true })}\n`);
      } catch { /* pipe already gone */ }
    }
  };

  const finalError = (p) => {
    if (last && FAILED_STOP_REASONS.has(last.stop)) {
      return String(last.errorMessage || (last.stop === "error" ? "model error" : `run ended with stopReason ${last.stop}`));
    }
    // The package's verdict: a rejected RPC prompt, or a cut-off answer (length).
    if (p.error) return p.error;
    return !isSlashCommand && !p.completed ? NO_RESULT_ERROR : null;
  };

  return createFoldLifecycle("pi", plan, child, {
    onEvent,
    finalError,
    finalText: (p) => (last && last.hasText ? p.final.trim() || null : null),
    clear: () => { cancelCloseTimer(); cancelSettleTimer(); },
    // A slash-command (RPC) job is never retried: its handler can act
    // without any tool call.
    retryAllowed: !isSlashCommand,
    authoritative: false,
  });
}
