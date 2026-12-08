// Quick ask helper (P07): creates a non-activated Chat-mode conversation and sends the text to it.
import type { MessageVia, ModelRef } from "../core/types";
import { EngineError } from "../core/engine";
import { newConversation } from "../state/actions";
import type { Runtime } from "./runtime";

export async function askQuick(rt: Runtime, text: string, opts: { model?: ModelRef; via?: MessageVia } = {}): Promise<{ convId: string; messageId: string }> {
  if (!text.trim()) throw new EngineError("invalid", "Type a question first.");
  const conv = newConversation({ mode: "chat", ...(opts.model ? { model: opts.model } : {}) }, { activate: false });
  const r = await rt.api.send(conv.id, { text, ...(opts.via ? { via: opts.via } : {}) });
  if ("queued" in r && r.queued) throw new EngineError("busy", "The quick-ask conversation is busy.");
  return { convId: conv.id, messageId: (r as { messageId: string }).messageId };
}
