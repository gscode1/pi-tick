// agents/pi.mjs — the pi adapter: argv for a job's pi invocation, the
// RPC/JSON event lifecycle that tracks its outcome, and the other pi-specific
// hooks of the adapter interface (see agents/index.mjs). runner.mjs owns
// process lifetime, timers and storage.
import { substituteWhenStdout } from "../guard.mjs";
import { prettyPrintTranscript } from "../transcript-view.mjs";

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

// pi's CLI parser has no `--` end-of-options marker: a positional argument
// starting with `-` is read as an (unknown) option and one starting with `@`
// as a file to attach (issue #41). A single leading space makes pi take the
// token as the message; pi passes argv messages through untrimmed, and a
// leading space is harmless to the model.
export function protectPromptArg(prompt) {
  return /^[-@]/.test(prompt) ? ` ${prompt}` : prompt;
}

// ─── Phase: spawn plan ──────────────────────────────────────────────────
// Pure: which pi invocation mode a job runs under and the argv that follow
// from it. Slash-command jobs run via pi's RPC mode (stdin "rpc": the prompt
// is written as a JSON line and stdin stays open until the turn ends);
// everything else (including saved taskflows — /tf itself expands to a model
// turn, and unconstrained scheduled runs often pick the wrong first tool)
// runs as a one-shot prompt (stdin "ignore").
//
// The prompt is the job's with `{{when.stdout}}` filled in (empty without a
// guard). Which mode the job runs in is decided from the ORIGINAL job.prompt
// only, so guard output (possibly from untrusted data) can never turn a prompt
// into a slash command or a taskflow call; the substituted text only supplies
// the text that is sent.
//
// Returns { args, stdin, prompt, effectiveModel }.
export function plan(job, { defaultModel, whenStdout = "" } = {}) {
  const promptText = substituteWhenStdout(job.prompt, whenStdout ?? "");
  const tfBase = taskflowPrompt(job.prompt);
  const tfPrompt = tfBase && (taskflowPrompt(promptText) ?? tfBase);
  const isSlashCommand = !tfBase && job.prompt.trimStart().startsWith("/");
  const args = isSlashCommand ? ["--mode", "rpc", "--no-session"] : ["--mode", "json", "-p", "--no-session"];
  const effectiveModel = job.model ?? defaultModel ?? null;
  if (effectiveModel) args.push("--model", effectiveModel);
  if (tfPrompt) args.push("--tools", "taskflow");
  if (!isSlashCommand) {
    let text = tfPrompt || promptText;
    // A non-slash prompt must not become one through the inserted text.
    if (!tfPrompt && text.trimStart().startsWith("/")) text = ` ${text}`;
    args.push(protectPromptArg(text));
  }
  return { args, stdin: isSlashCommand ? "rpc" : "ignore", prompt: promptText, effectiveModel };
}

// ─── Other adapter hooks ────────────────────────────────────────────────

// Run-mode facts about a job, from its original prompt: whether it is a
// saved-taskflow invocation, whose final text may carry a failure report.
export function classify(job) {
  return { taskflow: isTaskflowPrompt(job.prompt) };
}

// The `tokens` of a run record from the last usage object pi reported
// (`input`/`output`, or `inputTokens`/`outputTokens`).
export function usage(raw) {
  if (!raw) return null;
  return { input: raw.input || raw.inputTokens || 0, output: raw.output || raw.outputTokens || 0 };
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
const FAILED_STOP_REASONS = new Set(["error", "aborted", "toolUse"]);

// Whether a message (assistant or tool-result shaped; see transcript-view.mjs
// for the shapes) shows that a tool was called or answered.
function messageShowsTool(m) {
  if (!m || typeof m !== "object") return false;
  if (m.role === "tool" || m.role === "toolResult") return true;
  if (m.stopReason === "toolUse") return true;
  return Array.isArray(m.content) && m.content.some((p) => p && (p.type === "toolCall" || p.type === "tool_use"));
}

// Whether one event of pi's stream is evidence of tool use: a tool execution
// event, a message carrying a tool call or result (also inside agent_end /
// turn_end summaries), or a streamed tool-call delta.
export function eventShowsTool(evt) {
  if (!evt || typeof evt.type !== "string") return false;
  if (evt.type.startsWith("tool_execution_")) return true;
  if (messageShowsTool(evt.message)) return true;
  if (Array.isArray(evt.messages) && evt.messages.some(messageShowsTool)) return true;
  if (Array.isArray(evt.toolResults) && evt.toolResults.length > 0) return true;
  const delta = evt.assistantMessageEvent;
  return !!delta && typeof delta.type === "string" && /^tool_?call/i.test(delta.type);
}

// ─── Phase: RPC handshake lifecycle ────────────────────────────────────
// Keeps a slash-command job's (--mode rpc) stdin open until the assistant
// turn finishes — closing it right after the prompt only proves pi
// accepted the command, yielding an instant exit 0 with a tiny transcript.
// `agent_settled` (pi: no retry, compaction or queued continuation remains)
// closes stdin; for pi versions that never emit it, a final `agent_end`
// closes it after a short grace unless more work starts. A `response`/prompt
// event with no
// subsequent `agent_start` within 250ms (a command that never dispatched
// to the agent, e.g. a built-in slash command) falls back to closing it
// too. A rejected prompt (`response`/prompt with success:false) fails the run
// and closes stdin, and `extension_ui_request` dialogs are answered as
// cancelled (nobody is there to answer them). Also tracks usage/final-text from message_end events, which the
// run record needs.
//
// For retries (issue #62) it also latches, for the WHOLE child lifetime:
//  - tool evidence (eventShowsTool): never reset by a new turn or by an
//    agent_end with willRetry, since pi's own retry does not undo a tool call;
//  - whether every line parsed: a line that is not JSON may hide an event, so
//    "no tool evidence" can no longer be trusted.
const SETTLE_GRACE_MS = 1000;
const RPC_UI_DIALOGS = new Set(["select", "confirm", "input", "editor"]);

export function createRpcLifecycle(plan, child) {
  const isSlashCommand = plan.stdin === "rpc";
  let agentStarted = false;
  let closeTimer = null;
  let settleTimer = null;
  let lastUsage = null;
  let finalText = null;
  let finalError = null;
  let toolEvidence = false;
  let parseComplete = true;

  const closeStdin = () => {
    if (isSlashCommand && child.stdin && !child.stdin.destroyed) {
      try { child.stdin.end(); } catch { /* pipe already gone */ }
    }
  };

  const cancelSettleTimer = () => {
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
  };

  const handleEvent = (evt) => {
    if (!evt || typeof evt.type !== "string") return;
    if (!toolEvidence && eventShowsTool(evt)) toolEvidence = true;
    if (evt.type === "agent_start") {
      agentStarted = true;
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      cancelSettleTimer();
    }
    // agent_end is not the end of the work: pi can retry (willRetry) or run
    // queued follow-ups after it. pi's real end marker is agent_settled, which
    // closes stdin. Older pi versions never emit it, so a final agent_end
    // (no willRetry) arms a grace timer as a fallback; pi starts any follow-up
    // (agent_start) right after agent_end, which cancels the timer, and
    // agent_settled normally follows within milliseconds.
    if (evt.type === "agent_settled") { cancelSettleTimer(); closeStdin(); }
    if (evt.type === "agent_end" && !evt.willRetry && !settleTimer) {
      settleTimer = setTimeout(() => { settleTimer = null; closeStdin(); }, SETTLE_GRACE_MS);
    }
    if (evt.type === "response" && evt.command === "prompt" && evt.success === false && isSlashCommand) {
      // pi rejected the prompt (no API key, auth, ...) and then exits 0: fail the run.
      finalError = String(evt.error || "prompt rejected");
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      cancelSettleTimer();
      closeStdin();
    } else if (evt.type === "response" && evt.command === "prompt" && isSlashCommand) {
      closeTimer = setTimeout(() => {
        if (!agentStarted) closeStdin();
      }, 250);
    }
    // RPC mode reports hasUI, so dialog methods block until answered; there is
    // no human, so cancel them. Other methods (notify, setStatus, ...) are
    // fire-and-forget and need no reply.
    if (evt.type === "extension_ui_request" && isSlashCommand && evt.id != null && RPC_UI_DIALOGS.has(evt.method)
        && child.stdin && !child.stdin.destroyed) {
      try {
        child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: evt.id, cancelled: true })}\n`);
      } catch { /* pipe already gone */ }
    }
    if (evt.type === "message_end" && evt.message) {
      if (evt.message.usage) lastUsage = evt.message.usage;
      if (evt.message.role === "assistant") {
        // The LAST assistant message decides: an earlier error that a retry
        // recovered from must not fail the run (issue #13).
        // The preview is the last assistant message's text: a final message
        // with no text must not show an earlier message's text as the result.
        // A turn that ended aborted, or still waiting on a tool call, did not
        // finish and fails the run too.
        finalText = null;
        const stop = evt.message.stopReason;
        finalError = FAILED_STOP_REASONS.has(stop)
          ? String(evt.message.errorMessage || (stop === "error" ? "model error" : `run ended with stopReason ${stop}`))
          : null;
      }
      if (evt.message.role === "assistant" && Array.isArray(evt.message.content)) {
        const texts = evt.message.content
          .filter((p) => p && p.type === "text" && typeof p.text === "string")
          .map((p) => p.text);
        if (texts.length > 0) {
          const joined = texts.join("\n").trim();
          if (joined.length > 0) finalText = joined;
        }
      }
    }
  };

  return {
    writePrompt: (prompt) => {
      if (isSlashCommand && child.stdin && !child.stdin.destroyed) {
        try {
          // pi only treats text starting with "/" as a command and the mode was
          // chosen from the left-trimmed prompt, so send it left-trimmed too.
          child.stdin.write(`${JSON.stringify({ type: "prompt", message: String(prompt).trimStart() })}\n`);
        } catch { /* pipe already gone; the 'error' listener handles async EPIPE */ }
      }
    },
    handleLine: (line) => {
      let evt;
      try { evt = JSON.parse(line); } catch { parseComplete = false; return; /* not JSON; ignore */ }
      try { handleEvent(evt); } catch { parseComplete = false; }
    },
    clear: () => {
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      cancelSettleTimer();
    },
    getLastUsage: () => lastUsage,
    getFinalText: () => finalText,
    getFinalError: () => finalError,
    // { toolEvidence, parseComplete, retryAllowed }: see the notes above
    // createRpcLifecycle. A slash-command (RPC) job is never retried: its
    // handler can act without any tool call.
    getRetryFacts: () => ({ toolEvidence, parseComplete, retryAllowed: !isSlashCommand }),
  };
}
