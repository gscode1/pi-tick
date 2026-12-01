// agents/pi.mjs — the pi adapter: argv for a job's pi invocation and the
// RPC/JSON event lifecycle that tracks its outcome. Moved verbatim from
// runner.mjs; runner.mjs owns process lifetime, timers and storage.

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
// from it. Slash-command jobs run via pi's RPC mode; everything else
// (including saved taskflows — /tf itself expands to a model turn, and
// unconstrained scheduled runs often pick the wrong first tool) runs as a
// one-shot prompt.
//
// `promptText` is the prompt with `{{when.stdout}}` filled in. Which mode the
// job runs in is decided from the ORIGINAL job.prompt only, so guard output
// (possibly from untrusted data) can never turn a prompt into a slash command
// or a taskflow call; promptText only supplies the text that is sent.
export function buildRunArgs(job, { defaultModel, promptText = job.prompt }) {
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
  return { isSlashCommand, args, effectiveModel };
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
// `agent_end` closes stdin directly; a `response`/prompt event with no
// subsequent `agent_start` within 250ms (a command that never dispatched
// to the agent, e.g. a built-in slash command) falls back to closing it
// too. Also tracks usage/final-text from message_end events, which the
// run record needs.
//
// For retries (issue #62) it also latches, for the WHOLE child lifetime:
//  - tool evidence (eventShowsTool): never reset by a new turn or by an
//    agent_end with willRetry, since pi's own retry does not undo a tool call;
//  - whether every line parsed: a line that is not JSON may hide an event, so
//    "no tool evidence" can no longer be trusted.
export function createRpcLifecycle({ isSlashCommand, child }) {
  let agentStarted = false;
  let closeTimer = null;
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

  const handleEvent = (evt) => {
    if (!evt || typeof evt.type !== "string") return;
    if (!toolEvidence && eventShowsTool(evt)) toolEvidence = true;
    if (evt.type === "agent_start") {
      agentStarted = true;
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    }
    // pi emits agent_end with willRetry when it is about to retry the turn
    // (e.g. after a transient provider error); closing stdin then would cut
    // the retry off. Only the final agent_end closes it.
    if (evt.type === "agent_end" && !evt.willRetry) closeStdin();
    if (evt.type === "response" && evt.command === "prompt" && isSlashCommand) {
      closeTimer = setTimeout(() => {
        if (!agentStarted) closeStdin();
      }, 250);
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
          child.stdin.write(`${JSON.stringify({ type: "prompt", message: prompt })}\n`);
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
    },
    getLastUsage: () => lastUsage,
    getFinalText: () => finalText,
    getFinalError: () => finalError,
    // { toolEvidence, parseComplete }: see the notes above createRpcLifecycle.
    getRetryFacts: () => ({ toolEvidence, parseComplete }),
  };
}
