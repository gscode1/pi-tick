// agents/claude.mjs — the `claude` adapter: runs Claude Code headless
// (`claude -p --output-format stream-json`) with the prompt on stdin, and
// reads its stream-json events (see agents/index.mjs for the interface).
//
// The run's outcome comes from the stream's `result` events, read by the
// package (@gscode1/agent-adapters): their texts are the final text,
// `is_error` or a non-"success" subtype fails the run, and their usage and
// per-model cost are the run's tokens and cost.
import { agents } from "@gscode1/agent-adapters";
import { substituteWhenStdout } from "../guard.mjs";
import { createFoldLifecycle } from "./fold.mjs";
import { renderTranscript as renderPiTranscript } from "./pi.mjs";

// pi-tick's policy for every run (the package adds the stream and session
// flags). Permissions: acceptEdits lets the model edit files under the cwd;
// anything else that needs approval (Bash commands, edits outside the cwd,
// MCP tools...) is denied automatically, since there is no one to answer a
// prompt (`--permission-prompts none`). Users widen that with allow rules in
// their user-level ~/.claude/settings.json. Only user settings are read
// (`--setting-sources user`): a repository's .claude/settings.json and its
// hooks cannot change what a scheduled run may do, and no MCP server is
// started unless configured on the command line (`--strict-mcp-config`).
// The CLI treats a prompt starting with `/` as a slash command even with
// --disable-slash-commands; the package's protect() puts a space before it.
export const CLAUDE_POLICY_ARGS = Object.freeze([
  "--disable-slash-commands", "--permission-mode", "acceptEdits", "--permission-prompts", "none",
  "--setting-sources", "user", "--strict-mcp-config",
]);

// Pure. The prompt (with `{{when.stdout}}` filled in) goes to stdin; the
// default-model config is pi's, so only the job's own --model applies.
export function plan(job, { whenStdout = "" } = {}) {
  const effectiveModel = job.model ?? null;
  const cmd = agents.claude.command({
    sessionId: "", resume: false, noSession: true, args: [...CLAUDE_POLICY_ARGS],
    prompt: substituteWhenStdout(String(job.prompt), whenStdout ?? ""),
    ...(effectiveModel ? { model: effectiveModel } : {}),
  });
  return { args: cmd.args, stdin: "prompt", prompt: cmd.stdin, env: cmd.env, effectiveModel };
}

export const classify = () => ({ taskflow: false });
export const onOversizedLine = () => null;

// "permission denied: Bash (curl -s …), Write" from a result's
// permission_denials, or null. For the transcript; the run's error names
// the refused tools only (the package reports no command text).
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

export const NO_RESULT_ERROR = "claude ended without a result event";

// The package's verdict, with the refused tools when the run failed.
function runError(p) {
  if (!p.completed) return NO_RESULT_ERROR;
  if (!p.error) return null;
  // The package words a subtype without any text as "<subtype>:".
  const error = p.error.replace(/:$/, "");
  return p.denied.length ? `${error}: permission denied: ${p.denied.join(", ")}` : error;
}

// The outcome comes from the package's fold of the stream (all `result`
// events; without one, killed or crashed, the last assistant text is the
// preview). A run is never retried: claude has no "nothing happened" marker
// that pi-tick could trust.
export function createLifecycle(plan, child) {
  return createFoldLifecycle("claude", plan, child, { finalError: runError });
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
      // This one result's error, in the package's words.
      const err = agents.claude.parse(JSON.stringify(evt)).error?.replace(/:$/, "");
      const denials = summarizeDenials(evt.permission_denials);
      if (err) notes.push({ type: "text", text: `(claude: ${denials ? `${err}: ${denials}` : err})` });
      else if (denials) notes.push({ type: "text", text: `(${denials})` });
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
