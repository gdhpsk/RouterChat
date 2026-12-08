// Auto titles (port of v0.3 maybeTitle / generateTitle) through providers.runUtility and the utility model.
import { updateConversation } from "../state/actions";
import { getConv, settings, type Runtime } from "./runtime";

const TITLE_SYSTEM = "Write a 2-6 word title for a chat that starts with the user's message. Reply with only the title, no quotes or punctuation at the end.";

export function fallbackTitle(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 48);
}

export function cleanTitle(t: string): string {
  return t
    .trim()
    .split("\n")[0]
    .replace(/^["'#*\s]+/, "")
    .replace(/^(title\s*:\s*)/i, "")
    .replace(/^["'#*\s]+|["'.\s*]+$/g, "")
    .slice(0, 80);
}

/** Sets an immediate fallback title and, with settings.autoTitle, asks the utility model for a better one. */
export function maybeTitle(rt: Runtime, convId: string, text: string): void {
  const conv = getConv(convId);
  if (!conv || conv.titleSource !== "default" || !text.trim()) return;
  const fallback = fallbackTitle(text);
  updateConversation(convId, (c) => ({ ...c, title: fallback, titleSource: "auto" }), { touch: false });
  const s = settings();
  if (!s.autoTitle) return;
  const ref = s.utilityModel || conv.model;
  void rt.providers
    .runUtility(ref, TITLE_SYSTEM, [{ role: "user", content: text.slice(0, 2000) }], { maxTokens: 24 })
    .then((t) => {
      const title = cleanTitle(t);
      if (!title) return;
      updateConversation(convId, (c) => (c.title === fallback && c.titleSource === "auto" ? { ...c, title } : c), { touch: false });
    })
    .catch(() => undefined);
}
