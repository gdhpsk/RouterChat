// contextBreakdown (W11, Info ▸ Context and Tune's inherited list): system prompt parts in assembly order with source
// labels and token estimates, tool schema tokens, message tokens.
import type { ChatMessage } from "../core/types";
import type { ContextBreakdown } from "../core/engine";
import { EngineError } from "../core/engine";
import { ensureMessages, getPath } from "../state/actions";
import { estimateTokens } from "../search/index";
import { buildToolSet } from "./toolset";
import { contextLengthOf } from "./request";
import { systemParts, toContextParts } from "./system";
import { getConv, type Runtime } from "./runtime";

/** Rough per-image cost used for estimates (providers bill images very differently). */
const IMAGE_TOKENS = 800;

export function messageTokens(m: ChatMessage): number {
  if (m.notice || m.pending) return 0;
  let n = estimateTokens(m.content ?? "") + 4;
  for (const tc of m.toolCalls ?? []) n += estimateTokens(tc.function.name) + estimateTokens(tc.function.arguments);
  for (const a of m.attachments ?? []) n += a.text ? estimateTokens(a.text) : a.kind === "image" ? IMAGE_TOKENS : estimateTokens(a.name) + 50;
  n += (m.images?.length ?? 0) * IMAGE_TOKENS + (m.toolImages?.length ?? 0) * IMAGE_TOKENS;
  return n;
}

export async function contextBreakdown(rt: Runtime, convId: string): Promise<ContextBreakdown> {
  const conv = getConv(convId);
  if (!conv) throw new EngineError("not_found", "Conversation not found");
  await ensureMessages(convId);
  const path = getPath(convId);
  const ts = await buildToolSet(rt, conv);
  const contextLength = contextLengthOf(rt, conv.model);
  const parts = toContextParts(await systemParts(rt, conv, ts, path, contextLength));
  const toolsTokens = ts.defs.length ? estimateTokens(JSON.stringify(ts.defs)) : 0;
  const messagesTokens = path.reduce((s, m) => s + messageTokens(m), 0);
  const total = parts.reduce((s, p) => s + p.tokens, 0) + toolsTokens + messagesTokens;
  const out: ContextBreakdown = { parts, toolsTokens, messagesTokens, totalTokens: total };
  if (contextLength) out.contextLength = contextLength;
  return out;
}
