// @mention attachment (port of v0.3 App.tsx 858–875): Workspace mode with settings.attachMentions attaches the
// mentioned files' contents so the model sees them right away.
import type { Attachment } from "../core/types";
import { uid } from "../core/format";
import type { CallFn } from "./runtime";

const MAX_MENTIONS = 10;

export function parseMentions(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
    const p = m[1].replace(/[),.;:!?]+$/, "");
    if (p && !p.endsWith("/") && !p.endsWith("\\")) out.add(p);
  }
  return [...out].slice(0, MAX_MENTIONS);
}

/** Text or image attachments for the @mentions in `text`; unreadable mentions stay plain text. Skips names already attached. */
export async function mentionAttachments(call: CallFn, root: string, text: string, existing: Attachment[] = []): Promise<Attachment[]> {
  const have = new Set(existing.map((a) => (a.path ?? a.name).replace(/\\/g, "/").toLowerCase()));
  const out: Attachment[] = [];
  for (const p of parseMentions(text)) {
    if (have.has(p.replace(/\\/g, "/").toLowerCase())) continue;
    try {
      const r = await call<{ text: string }>("read_file", { root, path: p, offset: null, limit: 1500, allowOutside: false, pages: null, maxChars: null });
      const body = String(r?.text ?? "");
      out.push({ id: uid(), kind: "text", name: p, mime: "text/plain", text: body, size: body.length, path: p });
    } catch {
      try {
        const r = await call<{ text: string; images?: string[] }>("view_image", { root, path: p, allowOutside: false });
        const img = r?.images?.[0];
        if (img) out.push({ id: uid(), kind: "image", name: p, mime: img.slice(5, img.indexOf(";")) || "image/png", dataUrl: img, size: img.length, path: p });
      } catch {
        /* not a readable file: leave the mention as plain text */
      }
    }
  }
  return out;
}
