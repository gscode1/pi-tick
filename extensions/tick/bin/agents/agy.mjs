// agents/agy.mjs — the `agy` adapter: runs the Antigravity CLI headless
// (`agy --print=<prompt> --output-format stream-json`) and reads its
// event stream (see agents/index.mjs for the interface).
//
// agy takes the prompt only from argv (stdin is not read in print mode), so
// the prompt is visible in `ps` and bounded by the OS argv limits; an
// oversized prompt fails to spawn (E2BIG) and is recorded as spawn_error.
// The run's outcome comes from the stream's final `result` event: its
// `response` is the final text, a status other than SUCCESS fails the run,
// `usage` holds the tokens (agy reports no cost). A run is never retried.
//
// Every run creates a saved agy conversation; afterRun deletes it again
// (`agy conversations clean --yes <id>`, then the `brain/<id>` directory that
// command leaves behind), best effort.
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { substituteWhenStdout } from "../guard.mjs";
import { renderTranscript as renderPiTranscript } from "./pi.mjs";

// Flags after the prompt. `accept-edits` is agy's least permissive
// non-interactive mode, yet it reports permission_mode "always-proceed": agy
// runs shell commands and writes anywhere without asking (no restriction,
// like pi).
export const AGY_BASE_ARGS = Object.freeze([
  "--output-format", "stream-json", "--disable-slash-commands", "--mode", "accept-edits",
]);

// Pure. `--print=<prompt>` is a single argv element, so a prompt starting
// with `-`, `@` or `/` is never read as a flag, file reference or command.
// The default-model config is pi's; only the job's own --model applies.
export function plan(job, { whenStdout = "" } = {}) {
  const prompt = substituteWhenStdout(String(job.prompt), whenStdout ?? "");
  const args = [`--print=${prompt}`, ...AGY_BASE_ARGS];
  const effectiveModel = job.model ?? null;
  if (effectiveModel) args.push("--model", effectiveModel);
  return { args, stdin: "ignore", prompt, effectiveModel };
}

export const classify = () => ({ taskflow: false });
export const onOversizedLine = () => null;
export const env = (base) => ({ ...base });

// { input, output } from the result event's usage: input counts cache
// reads, output counts thinking tokens. No cost.
export function usage(raw) {
  if (!raw) return null;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  return {
    input: n(raw.input_tokens) + n(raw.cache_read_tokens),
    output: n(raw.output_tokens) + n(raw.thinking_tokens),
  };
}

// The error a result event reports, or null for a successful one.
export function resultError(result) {
  const err = typeof result.error === "string" && result.error.trim() ? result.error.trim() : null;
  if (result.status !== "SUCCESS") return err ?? `status ${result.status ?? "missing"}`;
  return err;
}

export const NO_RESULT_ERROR = "agy ended without a result event";

// A conversation id pi-tick may pass to `agy conversations clean`: without
// an id that command matches every conversation, so anything that is not
// plainly one id is refused.
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
export const isConversationId = (id) => typeof id === "string" && CONVERSATION_ID.test(id);

// Tracks the stream: conversation id from `init` (or the result), tool
// evidence from `tool` steps, final text and outcome from the `result`
// event. The prompt is in argv; there is nothing to write.
export function createLifecycle() {
  let sawResult = false;
  let finalText = null;
  let error = null;
  let lastUsage = null;
  let toolEvidence = false;
  let parseComplete = true;
  let conversationId = null;
  const deltas = new Map(); // agent_response step_index -> text so far

  const handleEvent = (evt) => {
    if (!evt || typeof evt !== "object") return;
    if (evt.event === "init") {
      if (isConversationId(evt.conversation_id)) conversationId = evt.conversation_id;
    } else if (evt.event === "step_update" && evt.step_update) {
      const s = evt.step_update;
      if (s.step_type === "tool") toolEvidence = true;
      if (s.step_type === "agent_response" && typeof s.text_delta === "string") {
        deltas.set(s.step_index, (deltas.get(s.step_index) ?? "") + s.text_delta);
      }
    } else if (evt.event === "result" && evt.result) {
      const r = evt.result;
      sawResult = true;
      if (!conversationId && isConversationId(r.conversation_id)) conversationId = r.conversation_id;
      finalText = typeof r.response === "string" && r.response.trim() ? r.response.trim() : null;
      lastUsage = r.usage ?? null;
      error = resultError(r);
    }
  };

  const lastDelta = () => {
    const keys = [...deltas.keys()].filter((k) => deltas.get(k).trim());
    if (!keys.length) return null;
    return deltas.get(keys[keys.length - 1]).trim();
  };

  return {
    writePrompt() {},
    handleLine(line) {
      let evt;
      try { evt = JSON.parse(line); } catch { parseComplete = false; return; }
      try { handleEvent(evt); } catch { parseComplete = false; }
    },
    clear() {},
    // Without a result event (killed, crashed) the last streamed response
    // text is the best preview there is.
    getFinalText: () => (sawResult ? finalText : lastDelta()),
    getFinalError: () => (sawResult ? error : NO_RESULT_ERROR),
    // A result event's error is the run's error even on a non-zero exit
    // (agy exits 1 and repeats it on stderr).
    finalErrorIsAuthoritative: () => sawResult && error !== null,
    getLastUsage: () => lastUsage,
    getRetryFacts: () => ({ toolEvidence, parseComplete, retryAllowed: false }),
    getConversationId: () => conversationId,
  };
}

export const CLEANUP_TIMEOUT_MS = 10_000;

// Where agy keeps a conversation's transcript and tool output. `clean` deletes
// the conversation but not this directory (seen with agy 1.5.25 and 1.6.2).
export const brainDir = (id, env = process.env) => join(env.HOME || homedir(), ".gemini", "antigravity-cli", "brain", id);

// Deletes the run's saved conversation. Never throws; resolves to a note
// (string) when the cleanup did not happen, else null.
export async function afterRun({ lifecycle, executable, env: childEnv, cwd, execFileFn = execFile, timeoutMs = CLEANUP_TIMEOUT_MS }) {
  const id = lifecycle && typeof lifecycle.getConversationId === "function" ? lifecycle.getConversationId() : null;
  if (!isConversationId(id)) return null;
  const note = await cleanConversation(id, { executable, childEnv, cwd, execFileFn, timeoutMs });
  // After `clean`, and also when it failed: the transcript must not stay.
  try {
    await rm(brainDir(id, childEnv), { recursive: true, force: true });
  } catch (err) {
    return note ?? `could not delete agy conversation ${id}: ${err.message}`;
  }
  return note;
}

function cleanConversation(id, { executable, childEnv, cwd, execFileFn, timeoutMs }) {
  return new Promise((resolve) => {
    try {
      execFileFn(executable, ["conversations", "clean", "--yes", id], {
        cwd, env: childEnv, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
      }, (err, _stdout, stderr) => {
        if (!err) return resolve(null);
        const why = err.killed ? `timed out after ${timeoutMs}ms` : (String(stderr || "").trim().split("\n").pop() || err.message);
        resolve(`could not delete agy conversation ${id}: ${why}`);
      });
    } catch (err) {
      resolve(`could not delete agy conversation ${id}: ${err.message}`);
    }
  });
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
    const err = resultError(result);
    if (err) notes.push(textBlock(`(agy: ${err})`));
    if (notes.length) out.push({ type: "message_end", message: { role: "assistant", content: notes } });
  }
  return out;
}

// `pi-tick show`: chat view; --tail counts assistant messages as turns.
export function renderTranscript({ events, tailTurns = null }) {
  return renderPiTranscript({ events: toChatEvents(events), tailTurns });
}
