// Compaction (§3.3 tree "Compact"): summarises the visible path with the utility model into a summary message that
// becomes a NEW ROOT (parentId null) and the leaf; the old branch stays reachable through the root version pager.
// "Compact and retry": when the path ends in a context_length error, the last user message is summarised away, then
// re-sent under the summary.
import type { ChatMessage } from "../core/types";
import { EngineError } from "../core/engine";
import { uid } from "../core/format";
import { appendMessage, ensureMessages, getPath, patchRun, setRun } from "../state/actions";
import { runStore } from "../state/stores";
import { toast } from "../ui/registry/toastStore";
import { contextLengthOf } from "./request";
import { startTurn } from "./turn";
import { errText, getConv, isAbort, settings, type ActiveRun, type Runtime } from "./runtime";

const COMPACT_SYSTEM = "You summarise conversations so that work can continue from the summary alone. Reply with the summary only.";
const COMPACT_INSTRUCTION =
  "Write a detailed summary of the conversation above so that work can continue from it alone. Include: the user's goals and requests, key decisions, important facts and findings, files read or changed (with paths) and what changed, commands run and their outcomes, current state, unresolved problems, and the next steps. Use headings and bullet points. Reply with the summary only.";
const DEFAULT_CONTEXT = 32_000;
const TOOL_RESULT_CHARS = 2_000;

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}… [${s.length - n} more characters]` : s;
}

export function messageToTranscript(m: ChatMessage): string {
  if (m.summary) return `### Summary of the earlier conversation\n${m.content}`;
  if (m.role === "user") {
    const atts = (m.attachments ?? []).map((a) => (a.text ? `[attached file ${a.name}]\n${clip(a.text, 4000)}` : `[attached ${a.kind} ${a.name}]`));
    return [`### User`, m.content, ...atts].filter(Boolean).join("\n");
  }
  if (m.role === "assistant") {
    const calls = (m.toolCalls ?? []).map((tc) => `[called ${tc.function.name} ${clip(tc.function.arguments, 500)}]`);
    return [`### Assistant`, m.content, ...calls, m.error ? `[error: ${m.error}]` : ""].filter(Boolean).join("\n");
  }
  if (m.role === "tool") return `### Tool result (${m.toolName ?? "tool"}${m.toolStatus && m.toolStatus !== "ok" ? `, ${m.toolStatus}` : ""})\n${clip(m.content, TOOL_RESULT_CHARS)}`;
  return `### System\n${m.content}`;
}

/** Transcript within `maxChars`: keeps the start (25 %) and the most recent part (75 %). */
export function buildTranscript(msgs: ChatMessage[], maxChars: number): string {
  const full = msgs.map(messageToTranscript).join("\n\n");
  if (full.length <= maxChars) return full;
  const head = Math.floor(maxChars * 0.25);
  const tail = maxChars - head;
  return `${full.slice(0, head)}\n\n[… ${full.length - maxChars} characters of the middle of the conversation omitted …]\n\n${full.slice(full.length - tail)}`;
}

export async function compact(rt: Runtime, convId: string, focus?: string): Promise<void> {
  const conv = getConv(convId);
  if (!conv) throw new EngineError("not_found", "Conversation not found");
  if (rt.runs.has(convId)) throw new EngineError("busy", "Wait for the current reply to finish, or stop it first.");
  await ensureMessages(convId);
  let path = getPath(convId).filter((m) => !m.pending);
  let retry: ChatMessage | undefined;
  const last = path[path.length - 1];
  if (last?.role === "assistant" && last.errorCode === "context_length") {
    let i = path.length - 1;
    while (i >= 0 && path[i].role !== "user") i--;
    if (i >= 0 && !path[i].summary) {
      retry = path[i];
      path = path.slice(0, i);
    }
  }
  const material = path.filter((m) => !m.notice);
  if (material.length < (retry ? 1 : 2)) {
    if (!retry) throw new EngineError("invalid", "There's nothing to compact yet.");
  }

  const ctrl = new AbortController();
  let finish: (s: string) => void = () => undefined;
  const done = new Promise<string>((r) => (finish = r));
  const turnId = uid();
  const run: ActiveRun = { convId, turnId, ctrl, startedAt: rt.now(), done, finish, commands: new Set(), kind: "compact" };
  rt.runs.set(convId, run);
  setRun(convId, { convId, status: "running", turnId, startedAt: run.startedAt, step: 0, maxSteps: 1, activity: "Compacting…" });
  let ok = false;
  try {
    if (material.length) {
      const ref = settings().utilityModel || conv.model;
      const ctx = contextLengthOf(rt, ref) ?? DEFAULT_CONTEXT;
      const transcript = buildTranscript(material, Math.max(8_000, Math.floor(ctx * 0.6 * 4)));
      const ask = `${transcript}\n\n---\n${COMPACT_INSTRUCTION}${focus?.trim() ? `\nPay special attention to: ${focus.trim()}` : ""}`;
      const text = (await rt.providers.runUtility(ref, COMPACT_SYSTEM, [{ role: "user", content: ask }], { maxTokens: 4096, signal: ctrl.signal })).trim();
      if (!text) throw new Error("The model returned an empty summary");
      const summary = appendMessage(convId, { id: uid(), role: "user", summary: true, content: text, parentId: null, createdAt: rt.now() });
      rt.emit({ type: "message:new", convId, msgId: summary.id, role: "user" });
      const doneText = `Compacted ${material.length} messages into a summary.`;
      rt.emit({ type: "notice", convId, level: "info", text: doneText });
      toast.show({ text: doneText, tone: "ok" });
    }
    if (retry) {
      const m = appendMessage(convId, {
        id: uid(),
        role: "user",
        content: retry.content,
        createdAt: rt.now(),
        ...(retry.attachments?.length ? { attachments: retry.attachments } : {}),
        ...(retry.via ? { via: retry.via } : {}),
        ...(material.length ? {} : { parentId: null }),
      });
      rt.emit({ type: "message:new", convId, msgId: m.id, role: "user" });
    }
    ok = true;
  } catch (e) {
    if (ctrl.signal.aborted || isAbort(e)) return;
    const msg = `Compaction failed: ${errText(e)}`;
    rt.emit({ type: "notice", convId, level: "error", text: msg });
    throw new Error(msg);
  } finally {
    rt.runs.delete(convId);
    setRun(convId, null);
    finish(ok ? "ok" : ctrl.signal.aborted ? "stopped" : "error");
  }
  if (ok && retry) {
    try {
      startTurn(rt, convId);
    } catch (e) {
      toast.show({ text: errText(e), tone: "danger" });
    }
  }
}

/**
 * Mid-turn inline compaction: safely summarises the active conversation path into a new summary root while a turn
 * is already running (without touching rt.runs or clearing RunState). Returns true on success; returns false on
 * abort or error so the caller degrades gracefully without losing data.
 */
export async function compactInline(rt: Runtime, run: ActiveRun): Promise<boolean> {
  const { convId } = run;
  const signal = run.ctrl.signal;
  if (signal.aborted) return false;
  const conv = getConv(convId);
  if (!conv) return false;

  let path = getPath(convId).filter((m) => !m.pending && !m.notice);
  const last = path[path.length - 1];
  if (last?.role === "assistant" && last.errorCode === "context_length") {
    path = path.slice(0, -1);
  }
  if (path.length < 2) return false;

  const prevActivity = runStore.get().runs[convId]?.activity;
  patchRun(convId, { activity: "Auto-compacting context…" });
  try {
    const ref = settings().utilityModel || run.model || conv.model;
    const ctx = contextLengthOf(rt, ref) ?? DEFAULT_CONTEXT;
    const transcript = buildTranscript(path, Math.max(8_000, Math.floor(ctx * 0.6 * 4)));
    const ask = `${transcript}\n\n---\n${COMPACT_INSTRUCTION}`;
    const text = (await rt.providers.runUtility(ref, COMPACT_SYSTEM, [{ role: "user", content: ask }], { maxTokens: 4096, signal })).trim();
    if (!text || signal.aborted) return false;
    const summary = appendMessage(convId, { id: uid(), role: "user", summary: true, content: text, parentId: null, createdAt: rt.now() });
    rt.emit({ type: "message:new", convId, msgId: summary.id, role: "user" });
    rt.emit({ type: "notice", convId, level: "info", text: "Auto-compacted conversation to stay within the context window." });
    return true;
  } catch {
    return false;
  } finally {
    patchRun(convId, { activity: prevActivity });
  }
}
