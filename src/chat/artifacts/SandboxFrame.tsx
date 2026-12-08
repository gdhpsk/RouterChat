// Sandboxed preview frame (§2.9 isolation): content is registered with artifact_put and loaded from the
// rcart origin in <iframe sandbox="allow-scripts"> — never allow-same-origin. Outside Tauri (plain browser
// dev) it falls back to srcdoc, which is equally origin-less.
import { useEffect, useState } from "react";
import { artifactPut } from "../../core/rust";
import { errorText, isTauri } from "../../core/tauri";
import { InlineError, Spinner } from "../../ui";

export function SandboxFrame(p: { id: string; version: number; html: string | null; title: string; className?: string; error?: string | null }): JSX.Element {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const tauri = isTauri();
  useEffect(() => {
    setErr(null);
    if (!tauri || p.html === null) {
      setUrl(null);
      return;
    }
    let alive = true;
    setUrl(null);
    artifactPut(p.id, p.version, p.html, "text/html")
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch((e: unknown) => {
        if (alive) setErr(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [tauri, p.id, p.version, p.html]);

  if (p.error) return <InlineError message={p.error} />;
  if (err) return <InlineError message={`Couldn't load the preview: ${err}`} />;
  if (p.html === null) return <div className="ar-frame-loading"><Spinner size={16} label="Preparing preview" /></div>;
  if (!tauri)
    return <iframe className={`ar-frame${p.className ? ` ${p.className}` : ""}`} sandbox="allow-scripts" referrerPolicy="no-referrer" title={p.title} srcDoc={p.html} />;
  if (!url) return <div className="ar-frame-loading"><Spinner size={16} label="Preparing preview" /></div>;
  return <iframe key={url} className={`ar-frame${p.className ? ` ${p.className}` : ""}`} sandbox="allow-scripts" referrerPolicy="no-referrer" title={p.title} src={url} />;
}
