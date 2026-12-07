// agents/agy.mjs — the `agy` adapter: runs the Antigravity CLI headless
// (`agy --input-format stream-json --output-format stream-json -p=`, the
// package's command, with the prompt as a JSON line on stdin) and reads its
// event stream (see agents/index.mjs for the interface).
//
// The run's outcome comes from the stream's `result` event, read by the
// package (@gscode1/agent-adapters): its `response` is the final text, a
// status other than SUCCESS fails the run, the finished response steps hold
// the tokens (agy reports no cost). A run is never retried.
//
// Every run creates a saved agy conversation; afterRun deletes it again
// (`agy conversations clean --yes <id>`), best effort.
import { agents } from "@gscode1/agent-adapters";
import { cleanAgyConversation } from "@gscode1/agent-adapters/proc";
import { substituteWhenStdout } from "../guard.mjs";
import { createFoldLifecycle } from "./fold.mjs";
import { renderTranscript as renderPiTranscript } from "./pi.mjs";

// pi-tick's policy. `accept-edits` is agy's least permissive non-interactive
// mode, yet it reports permission_mode "always-proceed": agy runs shell
// commands and writes anywhere without asking (no restriction, like pi).
export const AGY_POLICY_ARGS = Object.freeze(["--disable-slash-commands", "--mode", "accept-edits"]);

// Pure. The prompt travels inside a JSON line, so one starting with `-`, `@`
// or `/` is never read as a flag, file reference or command. The
// default-model config is pi's; only the job's own --model applies.
export function plan(job, { whenStdout = "" } = {}) {
  const effectiveModel = job.model ?? null;
  const cmd = agents.agy.command({
    sessionId: "", resume: false, noSession: true, args: [...AGY_POLICY_ARGS],
    prompt: substituteWhenStdout(String(job.prompt), whenStdout ?? ""),
    ...(effectiveModel ? { model: effectiveModel } : {}),
  });
  return { args: cmd.args, stdin: "prompt", prompt: cmd.stdin, env: cmd.env, effectiveModel };
}

export const classify = () => ({ taskflow: false });
export const onOversizedLine = () => null;

export const NO_RESULT_ERROR = "agy ended without a result event";

// The package's verdict, or no result event (killed, crashed: the last
// streamed response text is then the preview).
export function createLifecycle(plan, child) {
  // pi-tick's own rule, not the package's: a SUCCESS result that carries an
  // error string fails the run.
  let resultError = null;
  return createFoldLifecycle("agy", plan, child, {
    onEvent: (evt) => {
      if (evt.event !== "result" || !evt.result) return;
      const err = evt.result.error;
      resultError = typeof err === "string" && err.trim() ? err.trim() : null;
    },
    finalError: (p) => (!p.completed ? NO_RESULT_ERROR : p.error ?? resultError),
  });
}

// Deletes the run's saved conversation. Never throws; resolves to a note
// (string) when the cleanup did not happen, else null.
export async function afterRun({ lifecycle, executable, env, cwd, timeoutMs }) {
  const id = lifecycle && typeof lifecycle.getSessionId === "function" ? lifecycle.getSessionId() : null;
  if (!id) return null;
  const why = await cleanAgyConversation(id, { bin: executable, cwd, env, ...(timeoutMs ? { timeoutMs } : {}) });
  return why && `could not delete agy conversation ${id}: ${why}`;
}

const textBlock = (text) => ({ type: "text", text });

// agy's events in the pi shape prettyPrintTranscript renders: each
// agent_response step's text deltas as one assistant message, each finished
// tool step as a tool call plus its output, and the result's error.
export function toChatEvents(events) {
  const out = [];
  const texts = new Map(); // step_index -> { text, done }
  const order = [];         // step_index in first-seen order, with kind
  const tools = new Map();  // step_index -> last tool step_update
  let result = null;
  for (const evt of events) {
    if (!evt || typeof evt !== "object") continue;
    if (evt.event === "step_update" && evt.step_update) {
      const s = evt.step_update;
      if (s.step_type === "agent_response" && typeof s.text_delta === "string") {
        if (!texts.has(s.step_index)) { texts.set(s.step_index, ""); order.push(["text", s.step_index]); }
        texts.set(s.step_index, texts.get(s.step_index) + s.text_delta);
      } else if (s.step_type === "tool") {
        if (!tools.has(s.step_index)) order.push(["tool", s.step_index]);
        tools.set(s.step_index, s);
      }
    } else if (evt.event === "result" && evt.result) {
      result = evt.result;
    }
  }
  let lastShownText = null;
  for (const [kind, idx] of order) {
    if (kind === "text") {
      const t = texts.get(idx).trim();
      if (!t) continue;
      out.push({ type: "message_end", message: { role: "assistant", content: [textBlock(t)] } });
      lastShownText = t;
    } else {
      const s = tools.get(idx);
      const info = s.tool_info ?? {};
      out.push({ type: "message_end", message: { role: "assistant", content: [{ type: "tool_use", name: s.tool_name ?? info.name ?? "?", input: info.parameters ?? {} }] } });
      const output = typeof info.output === "string" && info.output.trim() ? info.output.trim() : (s.state === "DONE" ? "(no output)" : "(running)");
      out.push({ type: "message_end", message: { role: "toolResult", content: [textBlock(output)] } });
      lastShownText = null;
    }
  }
  if (result) {
    const notes = [];
    const text = typeof result.response === "string" ? result.response.trim() : "";
    if (text && text !== lastShownText) notes.push(textBlock(text));
    const err = agents.agy.parse(JSON.stringify({ event: "result", result })).error;
    if (err) notes.push(textBlock(`(agy: ${err})`));
    if (notes.length) out.push({ type: "message_end", message: { role: "assistant", content: notes } });
  }
  return out;
}

// `pi-tick show`: chat view; --tail counts assistant messages as turns.
export function renderTranscript({ events, tailTurns = null }) {
  return renderPiTranscript({ events: toChatEvents(events), tailTurns });
}
