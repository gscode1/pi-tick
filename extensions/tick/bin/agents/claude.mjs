// agents/claude.mjs — the `claude` adapter: runs Claude Code headless
// (`claude -p --output-format stream-json`) with the prompt on stdin, and
// reads its stream-json events (see agents/index.mjs for the interface).
//
// The run's outcome comes from the stream's final `result` event: its
// `result` text is the final text, `is_error` or a non-"success" subtype
// fails the run, `usage` (cumulative) and `total_cost_usd` are the run's
// tokens and cost. A run is never retried: claude has no "nothing happened"
// marker that pi-tick could trust.
import { substituteWhenStdout } from "../guard.mjs";
import { renderTranscript as renderPiTranscript } from "./pi.mjs";

// Flags for every run. Permissions: acceptEdits lets the model edit files
// under the cwd; anything else that needs approval (Bash commands, edits
// outside the cwd, MCP tools...) is denied automatically, since there is no
// one to answer a prompt (`--permission-prompts none`). Users widen that with
// allow rules in their user-level ~/.claude/settings.json. Only user settings
// are read (`--setting-sources user`): a repository's .claude/settings.json
// and its hooks cannot change what a scheduled run may do, and no MCP server
// is started unless configured on the command line (`--strict-mcp-config`).
export const CLAUDE_BASE_ARGS = Object.freeze([
  "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
  "--disable-slash-commands", "--permission-mode", "acceptEdits", "--permission-prompts", "none",
  "--setting-sources", "user", "--strict-mcp-config",
]);

// The CLI treats a prompt starting with `/` as a slash command even with
// --disable-slash-commands: it never reaches the model. A single leading space
// makes it plain text (verified against claude 2.1.333).
export function protectPrompt(text) {
  return text.startsWith("/") ? ` ${text}` : text;
}

// Pure. The prompt (with `{{when.stdout}}` filled in) goes to stdin; the
// default-model config is pi's, so only the job's own --model applies.
export function plan(job, { whenStdout = "" } = {}) {
  const prompt = protectPrompt(substituteWhenStdout(String(job.prompt), whenStdout ?? ""));
  const args = [...CLAUDE_BASE_ARGS];
  const effectiveModel = job.model ?? null;
  if (effectiveModel) args.push("--model", effectiveModel);
  return { args, stdin: "prompt", prompt, effectiveModel };
}

export const classify = () => ({ taskflow: false });
export const onOversizedLine = () => null;

// Claude Code sets these in every process it starts; a claude started with
// them (pi-tick run from inside a Claude Code session) thinks it is nested
// and fails to authenticate.
export function env(base) {
  const out = { ...base };
  delete out.CLAUDECODE;
  delete out.AI_AGENT;
  for (const k of Object.keys(out)) if (k.startsWith("CLAUDE_CODE_")) delete out[k];
  return out;
}

// { input, output, cost } from the result event's cumulative usage; input
// counts cache reads and writes too (what the run actually consumed).
export function usage(raw) {
  if (!raw || !raw.usage) return null;
  const u = raw.usage;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  const out = {
    input: n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens),
    output: n(u.output_tokens),
  };
  if (Number.isFinite(raw.cost)) out.cost = raw.cost;
  return out;
}

const SUBTYPE_TEXT = {
  error_max_turns: "max turns reached",
  error_max_budget_usd: "max budget (USD) reached",
  error_during_execution: "error during execution",
};

// "permission denied: Bash (curl -s …), Write" from a result's
// permission_denials, or null.
export function summarizeDenials(denials) {
  if (!Array.isArray(denials) || denials.length === 0) return null;
  const items = denials.map((d) => {
    const name = (d && d.tool_name) || "?";
    const cmd = d && d.tool_input && (d.tool_input.command ?? d.tool_input.file_path);
    if (typeof cmd !== "string" || !cmd) return name;
    return `${name} (${cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd})`;
  });
  return `permission denied: ${items.join(", ")}`;
}

// The error a result event reports, or null for a successful one.
export function resultError(evt, assistantError = null) {
  const subtype = evt.subtype;
  if (!evt.is_error && (!subtype || subtype === "success")) return null;
  const parts = [];
  if (subtype && subtype !== "success") parts.push(SUBTYPE_TEXT[subtype] ? `${subtype}: ${SUBTYPE_TEXT[subtype]}` : subtype);
  if (Array.isArray(evt.errors) && evt.errors.length) parts.push(evt.errors.map(String).join("; "));
  else if (typeof evt.result === "string" && evt.result.trim()) parts.push(evt.result.trim());
  else if (assistantError) parts.push(assistantError);
  const denials = summarizeDenials(evt.permission_denials);
  if (denials) parts.push(denials);
  return parts.join(": ") || "claude reported an error";
}

export const NO_RESULT_ERROR = "claude ended without a result event";

// Tracks the stream: final text and outcome from the last `result` event,
// tool evidence from assistant `tool_use` blocks. writePrompt writes the
// prompt to stdin and closes it.
export function createLifecycle(_plan, child) {
  let sawResult = false;
  let finalText = null;
  let lastAssistantText = null;
  let assistantError = null;
  let error = null;
  let lastUsage = null;
  let toolEvidence = false;
  let parseComplete = true;

  const handleEvent = (evt) => {
    if (!evt || typeof evt !== "object") return;
    if (evt.type === "assistant" && evt.message) {
      const content = Array.isArray(evt.message.content) ? evt.message.content : [];
      for (const c of content) {
        if (c && c.type === "tool_use") toolEvidence = true;
        if (c && c.type === "text" && typeof c.text === "string" && c.text.trim()) lastAssistantText = c.text.trim();
      }
      if (evt.error) assistantError = String(evt.error);
    } else if (evt.type === "result") {
      sawResult = true;
      finalText = typeof evt.result === "string" && evt.result.trim() ? evt.result.trim() : null;
      if (evt.usage || Number.isFinite(evt.total_cost_usd)) lastUsage = { usage: evt.usage ?? null, cost: evt.total_cost_usd };
      if (Array.isArray(evt.permission_denials) && evt.permission_denials.length) toolEvidence = true;
      error = resultError(evt, assistantError);
    }
  };

  return {
    writePrompt(prompt) {
      if (!child || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(String(prompt));
        child.stdin.end();
      } catch { /* pipe already gone; the runner's 'error' listener handles async EPIPE */ }
    },
    handleLine(line) {
      let evt;
      try { evt = JSON.parse(line); } catch { parseComplete = false; return; }
      try { handleEvent(evt); } catch { parseComplete = false; }
    },
    clear() {},
    // Without a result event (killed, crashed) the last assistant text is
    // the best preview there is.
    getFinalText: () => (sawResult ? finalText : lastAssistantText),
    getFinalError: () => (sawResult ? error : NO_RESULT_ERROR),
    // A result event's error is the run's error even when claude exits
    // non-zero (its stderr then holds only diagnostics).
    finalErrorIsAuthoritative: () => sawResult && error !== null,
    getLastUsage: () => lastUsage,
    getRetryFacts: () => ({ toolEvidence, parseComplete, retryAllowed: false }),
  };
}

// claude's events in the pi shape prettyPrintTranscript renders: one
// assistant message per message id (claude streams each content block as its
// own `assistant` event), tool results as toolResult messages, and the result
// event's text when it is not already the last thing shown, plus its error
// and permission denials.
export function toChatEvents(events) {
  const out = [];
  let current = null; // the assistant message being assembled
  let lastShownText = null;
  const flush = () => { if (current) { out.push({ type: "message_end", message: current }); current = null; } };
  const textOf = (content) => (typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((p) => p && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n")
      : "");
  for (const evt of events) {
    if (!evt || typeof evt.type !== "string") continue;
    if (evt.type === "assistant" && evt.message) {
      const id = evt.message.id ?? null;
      if (!current || current.id !== id) { flush(); current = { role: "assistant", id, content: [] }; }
      for (const c of Array.isArray(evt.message.content) ? evt.message.content : []) {
        if (!c) continue;
        if (c.type === "thinking" && !(typeof c.thinking === "string" && c.thinking.trim())) continue;
        if (c.type === "text" && typeof c.text === "string") lastShownText = c.text.trim();
        if (c.type === "tool_use") lastShownText = null;
        current.content.push(c);
      }
    } else if (evt.type === "user" && evt.message) {
      flush();
      const content = Array.isArray(evt.message.content) ? evt.message.content : [evt.message.content];
      const results = content.filter((c) => c && c.type === "tool_result");
      if (results.length) {
        for (const r of results) {
          out.push({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: textOf(r.content) || "(no output)" }] } });
        }
        lastShownText = null;
      } else {
        const t = textOf(content);
        if (t) out.push({ type: "message_end", message: { role: "user", content: [{ type: "text", text: t }] } });
      }
    } else if (evt.type === "result") {
      flush();
      const notes = [];
      const text = typeof evt.result === "string" ? evt.result.trim() : "";
      if (text && text !== lastShownText) notes.push({ type: "text", text });
      const err = resultError(evt);
      if (err) notes.push({ type: "text", text: `(claude: ${err})` });
      else {
        const denials = summarizeDenials(evt.permission_denials);
        if (denials) notes.push({ type: "text", text: `(${denials})` });
      }
      if (notes.length) out.push({ type: "message_end", message: { role: "assistant", content: notes } });
      lastShownText = null;
    }
  }
  flush();
  return out;
}

// `pi-tick show`: chat view; --tail counts assistant messages as turns.
export function renderTranscript({ events, tailTurns = null }) {
  return renderPiTranscript({ events: toChatEvents(events), tailTurns });
}
