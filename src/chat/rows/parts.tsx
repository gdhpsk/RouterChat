// Small pieces shared by message rows: attachments, generated images, citations, logprobs, version pager,
// reasoning disclosure, image thumbnails.
import { memo } from "react";
import type { Annotation, Attachment, TokenLogprob } from "../../core/types";
import { downloadBlob } from "../../core/format";
import { useStore } from "../../state/createStore";
import { selectSibling } from "../../state/actions";
import { useBlobUrl } from "../../state/hooks";
import { openOverlay } from "../../state/ui";
import { blobObjectUrl, isBlobRef } from "../../storage/blobs";
import { Icon, IconButton, openExternal, safeLinkUrl } from "../../ui";
import { fmtDuration } from "../helpers";
import { reasoningOpenStore, setReasoningOpen, siblingStore } from "../state";

/** Opens the lightbox for a BlobRef / URL (resolving blob refs to an object URL first). */
export function openImage(ref: string): void {
  if (isBlobRef(ref)) void blobObjectUrl(ref).then((u) => u && openOverlay({ kind: "lightbox", src: u }));
  else openOverlay({ kind: "lightbox", src: ref });
}

export const Thumb = memo(function Thumb({ src, full, alt, className }: { src: string; full?: string; alt: string; className?: string }) {
  const url = useBlobUrl(src);
  return (
    <button type="button" className={`ch-thumb${className ? ` ${className}` : ""}`} onClick={() => openImage(full ?? src)} title={alt} aria-label={`Open image ${alt}`}>
      {url ? <img src={url} alt={alt} loading="lazy" decoding="async" /> : <span className="ch-thumb-ph" />}
    </button>
  );
});

export const Attachments = memo(function Attachments({ items }: { items: Attachment[] }) {
  if (!items.length) return null;
  return (
    <div className="ch-attachments">
      {items.map((a) =>
        a.kind === "image" && (a.thumbRef || a.dataUrl) ? (
          <Thumb key={a.id} src={a.thumbRef ?? (a.dataUrl as string)} full={a.dataUrl ?? a.thumbRef} alt={a.name} />
        ) : (
          <span key={a.id} className="ch-file-chip" title={`${a.mime} · ${(a.size / 1024).toFixed(1)} KB${a.path ? ` · ${a.path}` : ""}`}>
            <Icon name={a.kind === "image" ? "image" : a.kind === "audio" ? "headphones" : a.kind === "video" ? "video" : "file"} size={14} />
            <span className="ch-file-kind">{a.kind.toUpperCase()}</span>
            <span className="ch-file-name">{a.path ?? a.name}</span>
          </span>
        ),
      )}
    </div>
  );
});

function GeneratedImage({ src, index }: { src: string; index: number }): JSX.Element {
  const url = useBlobUrl(src);
  const save = async () => {
    if (!url) return;
    const blob = await (await fetch(url)).blob();
    const ext = (blob.type.split("/")[1] ?? "png").replace("jpeg", "jpg").replace(/\+.*$/, "");
    downloadBlob(`image-${index + 1}.${ext}`, blob);
  };
  return (
    <figure className="ch-genimg">
      <button type="button" className="ch-genimg-open" onClick={() => openImage(src)} aria-label={`Open generated image ${index + 1}`}>
        {url ? <img src={url} alt={`Generated image ${index + 1}`} decoding="async" /> : <span className="ch-thumb-ph ch-genimg-ph" />}
      </button>
      <figcaption className="ch-genimg-actions">
        <IconButton icon="download" size="xs" label="Save image" onClick={() => void save()} disabled={!url} />
      </figcaption>
    </figure>
  );
}

export const GeneratedImages = memo(function GeneratedImages({ images }: { images: string[] }) {
  if (!images.length) return null;
  return (
    <div className="ch-genimgs">
      {images.map((src, i) => (
        <GeneratedImage key={`${i}:${src.slice(0, 64)}`} src={src} index={i} />
      ))}
    </div>
  );
});

export const Citations = memo(function Citations({ annotations }: { annotations: Annotation[] }) {
  const cites = annotations.filter((a) => a.url_citation?.url && safeLinkUrl(a.url_citation.url));
  if (!cites.length) return null;
  const seen = new Set<string>();
  const unique = cites.filter((a) => {
    const u = a.url_citation!.url;
    if (seen.has(u)) return false;
    seen.add(u);
    return true;
  });
  return (
    <div className="ch-citations" aria-label="Sources">
      {unique.map((a, i) => {
        const c = a.url_citation!;
        let host = c.url;
        try {
          host = new URL(c.url).hostname.replace(/^www\./, "");
        } catch {
          /* keep raw */
        }
        return (
          <a
            key={c.url}
            className="ch-citation"
            href={c.url}
            title={c.title || c.url}
            onClick={(e) => {
              e.preventDefault();
              void openExternal(c.url);
            }}
          >
            <span className="ch-citation-n">{i + 1}</span>
            <span className="ch-citation-title">{c.title || host}</span>
            <span className="ch-citation-host">{host}</span>
          </a>
        );
      })}
    </div>
  );
});

export const Logprobs = memo(function Logprobs({ tokens }: { tokens: TokenLogprob[] }) {
  return (
    <div className="ch-logprobs" aria-label="Token probabilities">
      {tokens.map((t, i) => {
        const p = Math.max(0, Math.min(1, Math.exp(t.logprob)));
        const tip = [`${JSON.stringify(t.token)}  p=${(p * 100).toFixed(2)}%`, ...(t.top_logprobs ?? []).map((a) => `  ${JSON.stringify(a.token)}  ${(Math.exp(a.logprob) * 100).toFixed(2)}%`)].join("\n");
        return (
          <span
            key={i}
            className="ch-lp-token"
            style={{ background: `color-mix(in srgb, color-mix(in srgb, var(--ok) ${Math.round(p * 100)}%, var(--danger)) 30%, transparent)` }}
            title={tip}
          >
            {t.token}
          </span>
        );
      })}
    </div>
  );
});

/** ‹ 2/3 › on messages whose parent has more than one child. */
export const VersionPager = memo(function VersionPager({ convId, msgId }: { convId: string; msgId: string }) {
  const label = useStore(siblingStore, (s) => s[msgId]);
  if (!label) return null;
  const [i, n] = label.split("/").map(Number);
  return (
    <span className="ch-pager" role="group" aria-label={`Version ${i} of ${n}`}>
      <IconButton icon="chevron-left" size="xs" label="Previous version" kbd="Alt+Left" disabled={i <= 1} onClick={() => selectSibling(convId, msgId, "prev")} />
      <span className="ch-pager-label">
        {i}/{n}
      </span>
      <IconButton icon="chevron-right" size="xs" label="Next version" kbd="Alt+Right" disabled={i >= n} onClick={() => selectSibling(convId, msgId, "next")} />
    </span>
  );
});

/** "Thought for 6s ▸" disclosure; shimmer "Thinking…" while reasoning streams. */
export const Reasoning = memo(function Reasoning(p: { msgId: string; text: string; thinking: boolean; thoughtMs?: number; tokens?: number; summary?: boolean }) {
  const open = useStore(reasoningOpenStore, (s) => s[p.msgId]) ?? false;
  const label = p.thinking ? "Thinking…" : p.thoughtMs && p.thoughtMs >= 1000 ? `Thought for ${fmtDuration(p.thoughtMs)}` : p.summary ? "Reasoning summary" : "Thought process";
  return (
    <div className={`ch-reasoning${open ? " is-open" : ""}`}>
      <button type="button" className="ch-reasoning-toggle" aria-expanded={open} onClick={() => setReasoningOpen(p.msgId, !open)}>
        <Icon name="brain" size={14} />
        <span className={p.thinking ? "ch-shimmer" : undefined}>{label}</span>
        {!p.thinking && p.tokens ? <span className="ch-reasoning-meta">· {p.tokens.toLocaleString()} tokens</span> : null}
        <Icon name="chevron-right" size={12} className="ch-chev" />
      </button>
      {open && p.text && <div className="ch-reasoning-body">{p.text}</div>}
    </div>
  );
});
