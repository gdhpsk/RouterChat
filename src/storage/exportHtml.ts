// Self-contained HTML export (lazy chunk: react-dom/server + react-markdown). Never statically imported.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ChatMessage, Conversation } from "../core/types";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `
:root{color-scheme:light dark;--bg:#ffffff;--fg:#1c1c1f;--muted:#6b6b75;--line:#e4e4e8;--bubble:#f1f1f4;--code:#f6f6f8;--accent:#5b5bd6}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--fg:#ececf0;--muted:#9a9aa5;--line:#2c2c31;--bubble:#222226;--code:#1c1c20;--accent:#8b8bf0}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 "Segoe UI",system-ui,-apple-system,sans-serif}
main{max-width:820px;margin:0 auto;padding:32px 20px 64px}
h1.title{font-size:1.6em;margin:0 0 4px}.meta{color:var(--muted);font-size:.85em;margin-bottom:28px}
.msg{margin:18px 0}.role{font-size:.75em;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:4px}
.user .body{background:var(--bubble);border-radius:14px;padding:10px 14px;margin-left:15%}
.tool{border:1px solid var(--line);border-radius:10px;padding:8px 12px;font-size:.9em}
.tool summary{cursor:pointer;color:var(--muted)}
.system{color:var(--muted);font-size:.85em;text-align:center}
.reasoning{border-left:3px solid var(--line);padding-left:10px;color:var(--muted);font-size:.9em}
.error{color:#c0392b;font-size:.9em}
pre{background:var(--code);border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow:auto;font:13px/1.45 Consolas,"Cascadia Code",monospace}
code{font-family:Consolas,"Cascadia Code",monospace;font-size:.92em}:not(pre)>code{background:var(--code);padding:1px 4px;border-radius:4px}
table{border-collapse:collapse;margin:8px 0}th,td{border:1px solid var(--line);padding:4px 8px}
img{max-width:100%;border-radius:8px}audio,video{max-width:100%;border-radius:8px;margin:6px 0}a{color:var(--accent)}blockquote{margin:0;padding-left:12px;border-left:3px solid var(--line);color:var(--muted)}
.att{display:inline-block;font-size:.8em;color:var(--muted);border:1px solid var(--line);border-radius:6px;padding:1px 6px;margin:2px 4px 2px 0}
.modality{border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:8px 0;font-size:.9em}
`;

function md(text: string): string {
  return renderToStaticMarkup(
    createElement(Markdown, {
      remarkPlugins: [remarkGfm],
      skipHtml: true,
      urlTransform: (url: string) => (/^(https?:|mailto:|data:image\/|#)/i.test(url) ? url : ""),
      children: text,
    }),
  );
}

function renderMessage(m: ChatMessage): string {
  if (m.notice) return `<div class="msg system">${esc(m.content)}</div>`;
  if (m.role === "tool") {
    const body = m.content.length > 20000 ? m.content.slice(0, 20000) + `\n… [${m.content.length} chars]` : m.content;
    const imgs = (m.toolImages ?? []).filter((s) => s.startsWith("data:image/")).map((s) => `<img src="${esc(s)}" alt="">`).join("");
    return `<div class="msg tool"><details><summary>Tool result${m.toolName ? ` · ${esc(m.toolName)}` : ""}</summary><pre>${esc(body)}</pre>${imgs}</details></div>`;
  }
  const parts: string[] = [];
  const label = m.summary ? "Summary" : m.role === "assistant" ? `Assistant${m.stats?.model ? ` · ${m.stats.model}` : ""}` : m.role[0].toUpperCase() + m.role.slice(1);
  parts.push(`<div class="role">${esc(label)}</div>`);
  if (m.reasoning) parts.push(`<details class="reasoning"><summary>Reasoning</summary>${md(m.reasoning)}</details>`);
  const atts = (m.attachments ?? [])
    .map((a) => (a.kind === "image" && a.dataUrl?.startsWith("data:image/") ? `<img src="${esc(a.dataUrl)}" alt="${esc(a.name)}">` : `<span class="att">${esc(a.name)}</span>`))
    .join("");
  if (atts) parts.push(`<div>${atts}</div>`);
  const body = [m.content ? md(m.content) : ""];
  for (const t of m.toolCalls ?? []) body.push(`<pre>${esc(`// tool call: ${t.function.name}\n${t.function.arguments}`)}</pre>`);
  for (const img of m.images ?? []) if (img.startsWith("data:image/")) body.push(`<img src="${esc(img)}" alt="">`);
  for (const a of m.audio ?? []) {
    const src = /^(data:audio\/|https?:\/\/)/i.test(a.ref) ? `<audio controls src="${esc(a.ref)}"></audio>` : `<div class="att">Audio (${esc(a.mime)})</div>`;
    const tr = a.transcript ? `<div class="meta">${esc(a.transcript)}</div>` : "";
    body.push(`<div class="modality">${src}${tr}</div>`);
  }
  for (const v of m.videos ?? []) {
    const poster = v.posterRef && /^(data:image\/|https?:\/\/)/i.test(v.posterRef) ? ` poster="${esc(v.posterRef)}"` : "";
    const src = /^(data:video\/|https?:\/\/)/i.test(v.ref) ? `<video controls${poster} src="${esc(v.ref)}"></video>` : `<div class="att">Video (${esc(v.mime)})</div>`;
    body.push(`<div class="modality">${src}</div>`);
  }
  if (m.decision) {
    const rows = Object.entries(m.decision.answers)
      .map(([k, ans]) => {
        const val = ans.type === "score" ? String(ans.score) : ans.type === "noul" ? String(ans.noul) : ans.choice;
        const conf = ans.confidence !== undefined ? `${Math.round(ans.confidence * 100)}%` : "";
        return `<tr><td>${esc(k)}</td><td>${esc(val)}</td><td>${esc(conf)}</td></tr>`;
      })
      .join("");
    body.push(`<div class="modality"><strong>Decision evaluation</strong><table><thead><tr><th>Question</th><th>Answer</th><th>Confidence</th></tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  if (m.embedding) {
    body.push(`<div class="modality"><strong>Embeddings</strong> · ${m.embedding.items.length} vector${m.embedding.items.length === 1 ? "" : "s"} (${m.embedding.dimensions}d)</div>`);
  }
  if (m.rerank) {
    const rows = m.rerank.results
      .map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.relevanceScore.toFixed(3))}</td><td>${esc(r.document)}</td></tr>`)
      .join("");
    body.push(`<div class="modality"><strong>Reranked results</strong><table><thead><tr><th>#</th><th>Score</th><th>Document</th></tr></thead><tbody>${rows}</tbody></table></div>`);
  }
  if (m.error) body.push(`<div class="error">${esc(m.error)}</div>`);
  parts.push(`<div class="body">${body.join("")}</div>`);
  return `<div class="msg ${m.role}">${parts.join("")}</div>`;
}

export async function renderConversationHtml(c: Conversation, path: ChatMessage[]): Promise<string> {
  const date = new Date(c.updatedAt).toLocaleString();
  const body = path.map(renderMessage).join("\n");
  const sys = c.systemPrompt.trim() ? `<div class="msg system"><details><summary>Instructions</summary><pre>${esc(c.systemPrompt)}</pre></details></div>` : "";
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(c.title)}</title><style>${CSS}</style></head>
<body><main><h1 class="title">${esc(c.title)}</h1><div class="meta">${esc(c.model)} · ${esc(date)} · exported from RouterChat</div>
${sys}
${body}
</main></body></html>`;
}
