// Interactive ask_user questions: PendingQuestion queue, answerQuestion(), cancelQuestions().
import type { PendingQuestion, QuestionItem, QuestionOption } from "../core/types";
import { addQuestion, patchRun, removeQuestion } from "../state/actions";
import { runStore } from "../state/stores";
import type { Runtime } from "./runtime";

export function parseQuestions(args: Record<string, unknown>): { questions?: QuestionItem[]; error?: string } {
  const raw = args.questions;
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: "ask_user requires 1 to 4 questions in `questions`." };
  }
  if (raw.length > 4) {
    return { error: "ask_user supports at most 4 questions per call." };
  }
  const seenIds = new Set<string>();
  const questions: QuestionItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { error: `Question #${i + 1} must be an object.` };
    }
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : `q${i + 1}`;
    if (seenIds.has(id)) return { error: `Duplicate question id "${id}".` };
    seenIds.add(id);
    const question = typeof o.question === "string" ? o.question.trim() : "";
    if (!question) return { error: `Question "${id}" is missing question text.` };
    if (!Array.isArray(o.options) || o.options.length < 2 || o.options.length > 6) {
      return { error: `Question "${id}" must have between 2 and 6 options.` };
    }
    const options: QuestionOption[] = [];
    for (let j = 0; j < o.options.length; j++) {
      const optRaw = o.options[j];
      if (!optRaw || typeof optRaw !== "object" || Array.isArray(optRaw)) {
        return { error: `Option #${j + 1} of question "${id}" must be an object with a label.` };
      }
      const op = optRaw as Record<string, unknown>;
      const label = typeof op.label === "string" ? op.label.trim() : "";
      if (!label) return { error: `Option #${j + 1} of question "${id}" is missing a label.` };
      const desc = typeof op.description === "string" && op.description.trim() ? op.description.trim() : undefined;
      options.push(desc ? { label, description: desc } : { label });
    }
    const q: QuestionItem = { id, question, options };
    if (typeof o.header === "string" && o.header.trim()) q.header = o.header.trim();
    if (o.multiSelect === true) q.multiSelect = true;
    questions.push(q);
  }
  return { questions };
}

export interface QuestionAsk {
  callId: string;
  convId: string;
  msgId: string;
  questions: QuestionItem[];
}

function hasPendingInteraction(convId: string): boolean {
  const s = runStore.get();
  for (const k in s.approvals) if (s.approvals[k].convId === convId) return true;
  if (s.questions) {
    for (const k in s.questions) if (s.questions[k].convId === convId) return true;
  }
  return false;
}

/**
 * Adds a PendingQuestion to runStore and suspends until answerQuestion() is called or signal aborts.
 */
export function requestQuestion(
  rt: Runtime,
  ask: QuestionAsk,
  signal: AbortSignal,
): Promise<Record<string, string | string[]> | null> {
  const pending: PendingQuestion = {
    callId: ask.callId,
    convId: ask.convId,
    msgId: ask.msgId,
    questions: ask.questions,
    createdAt: rt.now(),
  };
  return new Promise<Record<string, string | string[]> | null>((resolve) => {
    let settled = false;
    const finish = (answers: Record<string, string | string[]> | null, _by: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      rt.pendingQuestions.delete(ask.callId);
      removeQuestion(ask.callId);
      if (!hasPendingInteraction(ask.convId)) patchRun(ask.convId, { status: "running" });
      rt.emit({ type: "question:remove", callId: ask.callId, convId: ask.convId, cancelled: answers === null });
      resolve(answers);
    };
    const onAbort = () => finish(null, "stop");
    if (signal.aborted) return finish(null, "stop");
    signal.addEventListener("abort", onAbort, { once: true });
    rt.pendingQuestions.set(ask.callId, { convId: ask.convId, resolve: finish });
    addQuestion(pending);
    const label = ask.questions[0]?.header || ask.questions[0]?.question || "Waiting for your answer";
    patchRun(ask.convId, { status: "waiting", activity: label.slice(0, 160) });
    rt.emit({ type: "question:add", question: pending });
  });
}

/** Submits answers (or null to cancel/skip) for a pending question call. */
export function answerQuestion(
  rt: Runtime,
  callId: string,
  answers: Record<string, string | string[]> | null,
  by = "desktop",
): boolean {
  const p = rt.pendingQuestions.get(callId);
  if (!p) return false;
  p.resolve(answers, by);
  return true;
}

/** Cancels all pending questions for a conversation (called on stop). */
export function cancelQuestions(rt: Runtime, convId: string, by = "stop"): void {
  for (const [, p] of [...rt.pendingQuestions]) {
    if (p.convId === convId) p.resolve(null, by);
  }
}

/** Formats user answers into both readable text and JSON for the model. */
export function formatQuestionAnswers(questions: QuestionItem[], answers: Record<string, string | string[]>): string {
  const lines = questions.map((q) => {
    const val = answers[q.id];
    const display = Array.isArray(val) ? val.join(", ") : val != null && String(val).trim() ? String(val) : "(no answer)";
    return `- ${q.question} [${q.id}]: ${display}`;
  });
  return `User answered your questions:\n${lines.join("\n")}\n\nJSON:\n${JSON.stringify(answers, null, 2)}`;
}
