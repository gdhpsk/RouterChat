// Mermaid fence: rendered lazily after the block closes (strict security level), with a source toggle,
// Copy SVG, Save PNG and Open as artifact. Falls back to the rcart sandbox when the CSP blocks Mermaid.
import { useEffect, useState, useSyncExternalStore } from "react";
import { copyText, downloadBlob } from "../../core/format";
import { IconButton, Segmented, Spinner, toast } from "../../ui";
import { SandboxFrame } from "../artifacts/SandboxFrame";
import { hashKey } from "../model/hash";
import { currentTheme, MermaidCspError, mermaidBlockedByCsp, mermaidSandboxHtml, renderMermaidSvg, svgToPng } from "./mermaidRender";

function subscribeTheme(fn: () => void): () => void {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return () => {};
  const mo = new MutationObserver(fn);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => mo.disconnect();
}
export function useTheme(): "dark" | "light" {
  return useSyncExternalStore(subscribeTheme, currentTheme, currentTheme);
}

type State = { kind: "loading" } | { kind: "svg"; svg: string } | { kind: "sandbox"; html: string | null } | { kind: "error"; message: string };

export function MermaidBlock(p: { code: string; onOpenArtifact?: () => void }): JSX.Element {
  const theme = useTheme();
  const [view, setView] = useState<"diagram" | "source">("diagram");
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let alive = true;
    const sandbox = () => {
      setState({ kind: "sandbox", html: null });
      void mermaidSandboxHtml(p.code, theme).then((html) => alive && setState({ kind: "sandbox", html }));
    };
    if (mermaidBlockedByCsp()) {
      sandbox();
      return () => {
        alive = false;
      };
    }
    setState((s) => (s.kind === "svg" ? s : { kind: "loading" }));
    renderMermaidSvg(p.code)
      .then((svg) => alive && setState({ kind: "svg", svg }))
      .catch((e: unknown) => {
        if (!alive) return;
        if (e instanceof MermaidCspError) sandbox();
        else setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      alive = false;
    };
  }, [p.code, theme]);

  const svg = state.kind === "svg" ? state.svg : null;
  return (
    <div className="md-codeblock md-mermaid">
      <div className="md-code-head">
        <span className="md-code-lang">mermaid</span>
        <span className="md-code-spacer" />
        <Segmented
          size="sm"
          ariaLabel="Diagram view"
          value={view}
          onChange={setView}
          options={[
            { value: "diagram", label: "Diagram" },
            { value: "source", label: "Source" },
          ]}
        />
        <IconButton
          icon="copy"
          size="xs"
          label={svg && view === "diagram" ? "Copy SVG" : "Copy source"}
          onClick={() => void copyText(svg && view === "diagram" ? svg : p.code).then(() => toast.show({ text: "Copied", tone: "ok", durationMs: 1500 }))}
        />
        {svg && (
          <IconButton
            icon="download"
            size="xs"
            label="Save PNG"
            onClick={() =>
              void svgToPng(svg)
                .then((b) => downloadBlob("diagram.png", b))
                .catch((e: unknown) => toast.show({ text: e instanceof Error ? e.message : String(e), tone: "danger" }))
            }
          />
        )}
        {p.onOpenArtifact && <IconButton icon="artifact" size="xs" label="Open as artifact" onClick={p.onOpenArtifact} />}
      </div>
      {view === "source" ? (
        <pre className="md-pre">
          <code>{p.code}</code>
        </pre>
      ) : state.kind === "loading" ? (
        <div className="md-mermaid-loading">
          <Spinner size={14} label="Rendering diagram" />
        </div>
      ) : state.kind === "error" ? (
        <div className="md-mermaid-error">
          <div className="md-mermaid-error-title">Couldn't render this diagram</div>
          <div className="md-mermaid-error-msg">{state.message}</div>
          <pre className="md-pre">
            <code>{p.code}</code>
          </pre>
        </div>
      ) : state.kind === "sandbox" ? (
        <SandboxFrame id={`mmd-${hashKey(p.code)}-${theme}`} version={1} html={state.html} title="Mermaid diagram" className="md-mermaid-frame" />
      ) : (
        // mermaid output with securityLevel "strict" is sanitized by Mermaid (DOMPurify)
        <div className="md-mermaid-svg" dangerouslySetInnerHTML={{ __html: state.svg }} />
      )}
    </div>
  );
}
