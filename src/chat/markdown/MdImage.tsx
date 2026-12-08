// Images in chat Markdown (§2.4 "Remote images", §3.10): data:/blob:/rcblob: render directly; http(s) images
// are click-to-load placeholders fetched through Rust (net_fetch, base64) into a blob URL for this session.
import { useState } from "react";
import { errorText } from "../../core/tauri";
import { fetchBinary } from "../../providers";
import { useBlobUrl } from "../../state/hooks";
import { openOverlay } from "../../state/ui";
import { Icon, Spinner } from "../../ui";

/** session cache: remote URL → object URL */
const loaded = new Map<string, string>();

function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Load a remote image through Rust; resolves with a blob: URL. */
export async function loadRemoteImage(url: string): Promise<string> {
  const hit = loaded.get(url);
  if (hit) return hit;
  const r = await fetchBinary(url);
  if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
  if (!r.mime.startsWith("image/")) throw new Error(`Not an image (${r.mime})`);
  const obj = URL.createObjectURL(base64ToBlob(r.base64, r.mime));
  loaded.set(url, obj);
  return obj;
}

function RemoteImage({ src, alt }: { src: string; alt: string }): JSX.Element {
  const [state, setState] = useState<{ kind: "idle" } | { kind: "loading" } | { kind: "ok"; url: string } | { kind: "error"; msg: string }>(() => {
    const hit = loaded.get(src);
    return hit ? { kind: "ok", url: hit } : { kind: "idle" };
  });
  if (state.kind === "ok")
    return (
      <img
        className="md-img"
        src={state.url}
        alt={alt}
        title={alt || src}
        onClick={() => openOverlay({ kind: "lightbox", src: state.url })}
      />
    );
  const load = () => {
    setState({ kind: "loading" });
    loadRemoteImage(src)
      .then((url) => setState({ kind: "ok", url }))
      .catch((e: unknown) => setState({ kind: "error", msg: errorText(e) }));
  };
  return (
    <span className="md-img-remote" title={src}>
      <Icon name="image" size={14} />
      <span className="md-img-remote-text">
        {alt ? `${alt} · ` : ""}Image from {hostOf(src)}
      </span>
      {state.kind === "loading" ? (
        <Spinner size={12} label="Loading image" />
      ) : (
        <button type="button" className="md-img-remote-load" onClick={load}>
          {state.kind === "error" ? "Retry" : "Load"}
        </button>
      )}
      {state.kind === "error" && <span className="md-img-remote-err">{state.msg}</span>}
    </span>
  );
}

function BlobImage({ src, alt }: { src: string; alt: string }): JSX.Element {
  const url = useBlobUrl(src);
  if (!url) return <span className="md-img-pending">{alt || "image"}</span>;
  return <img className="md-img" src={url} alt={alt} onClick={() => openOverlay({ kind: "lightbox", src: url })} />;
}

export function MdImage({ src, alt, title }: { src: string; alt: string; title?: string }): JSX.Element {
  if (!src) return <span className="md-img-pending">{alt || "image"}</span>;
  if (/^https?:/i.test(src)) return <RemoteImage src={src} alt={alt} />;
  if (/^rcblob:/i.test(src)) return <BlobImage src={src} alt={alt} />;
  if (/^(data:image\/|blob:)/i.test(src))
    return <img className="md-img" src={src} alt={alt} title={title} onClick={() => openOverlay({ kind: "lightbox", src })} />;
  return <span className="md-img-pending">{alt || "image"}</span>;
}
