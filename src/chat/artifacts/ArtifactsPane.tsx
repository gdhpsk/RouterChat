// Artifacts pane (§2.9, inspector pane "artifacts", wide): title, type badge, version pager, Preview | Code,
// Copy, Save as…, Save to workspace, Open in browser, Fullscreen. Previews run in the rcart sandbox.
import { useEffect, useMemo, useState } from "react";
import type { Artifact, ArtifactType } from "../../core/types";
import { artifactDrop } from "../../core/rust";
import { copyText, safeFilename } from "../../core/format";
import { isTauri } from "../../core/tauri";
import { deleteArtifact } from "../../state/actions";
import { shallowEqual, useStore } from "../../state/createStore";
import { useConversation, useUi } from "../../state/hooks";
import { artifactStore } from "../../state/stores";
import { confirm, openArtifact, setInspector } from "../../state/ui";
import { Badge, EmptyState, ErrorBoundary, IconButton, Menu, Segmented, Select, toast, type MenuItem, type PaneProps } from "../../ui";
import { CodeBlock } from "../markdown/CodeBlock";
import { openInBrowser, saveTextAs, suggestedFileName, writeWorkspaceFile } from "../markdown/codeActions";
import { ChatMarkdown } from "../markdown/Markdown";
import { useTheme } from "../markdown/MermaidBlock";
import { typeLabel } from "./detect";
import { artifactsOf } from "./list";
import { artifactExt, hasPreview, previewDocument } from "./preview";
import { SandboxFrame } from "./SandboxFrame";
import "./artifacts.css";

/** grammar for the Code tab (mermaid shows its source, never the diagram) */
function codeLang(type: ArtifactType, language: string | undefined): string {
  switch (type) {
    case "react":
      return language || "jsx";
    case "svg":
      return "xml";
    case "html":
      return "html";
    case "markdown":
      return "markdown";
    case "mermaid":
      return "text";
    default:
      return language || "";
  }
}

function Preview({ a, version, theme }: { a: Artifact; version: number; theme: "dark" | "light" }): JSX.Element {
  const v = a.versions[version];
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setHtml(null);
    setError(null);
    previewDocument(a.type, v.content, v.language, theme)
      .then((doc) => alive && setHtml(doc))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [a.type, v.content, v.language, theme]);
  if (a.type === "markdown")
    return (
      <div className="ar-markdown">
        <ChatMarkdown text={v.content} />
      </div>
    );
  return <SandboxFrame id={`${a.id}-${theme}`} version={version + 1} html={html} error={error} title={`Preview of ${a.title}`} />;
}

export function ArtifactsPane({ convId }: PaneProps): JSX.Element {
  const list = useStore(artifactStore, (s) => artifactsOf(s.byId, convId), shallowEqual);
  const sel = useUi((s) => s.artifact, shallowEqual);
  const view = useUi((s) => s.view);
  const fullscreen = useUi((s) => s.inspector.fullscreen);
  const conv = useConversation(convId);
  const theme = useTheme();
  const [tab, setTab] = useState<"preview" | "code">("preview");

  const current = useMemo(() => list.find((a) => a.id === sel.id) ?? list[0], [list, sel.id]);
  const version = current ? Math.min(sel.id === current.id && sel.version !== null ? sel.version : current.versions.length - 1, current.versions.length - 1) : 0;
  useEffect(() => {
    if (current && !hasPreview(current.type)) setTab("code");
  }, [current]);

  if (!current) {
    return (
      <div className="ar-pane ar-pane--empty">
        <EmptyState icon="artifact" title="No artifacts yet" description="Code, documents and diagrams the model creates appear here." />
      </div>
    );
  }

  const v = current.versions[version];
  const lang = v.language || artifactExt(current.type, v.language);
  const ext = artifactExt(current.type, v.language) || undefined;
  const fileName = suggestedFileName(current.title, ext ?? lang);
  const showPreview = hasPreview(current.type) && tab === "preview";
  const workspace = conv?.mode === "workspace" ? conv.workspace : undefined;

  const saveToWorkspace = async () => {
    if (!workspace) return;
    const ok = await confirm({
      title: "Save to workspace?",
      message: `Writes ${fileName} into ${workspace}. An existing file with that name is replaced.`,
      confirmLabel: "Save",
    });
    if (ok) await writeWorkspaceFile(workspace, fileName, v.content);
  };
  const browser = async () => {
    const base = safeFilename(current.title).replace(/\.[a-z0-9]+$/i, "") || "artifact";
    if (current.type === "svg") return openInBrowser(`${base}.svg`, v.content);
    if (current.type === "markdown" || current.type === "code") return openInBrowser(fileName, v.content);
    const doc = await previewDocument(current.type, v.content, v.language, "light");
    if (doc) await openInBrowser(`${base}.html`, doc);
  };
  const remove = async () => {
    const ok = await confirm({ title: "Delete artifact?", message: `"${current.title}" and its ${current.versions.length} version(s) are removed. The messages keep their code.`, confirmLabel: "Delete", danger: true });
    if (!ok) return;
    deleteArtifact(current.id);
    if (isTauri()) {
      for (const k of [current.id, `${current.id}-dark`, `${current.id}-light`]) {
        void artifactDrop(k).catch(() => undefined);
      }
    }
  };

  const menu: MenuItem[] = [
    { id: "save", label: "Save as…", icon: "download", onSelect: () => void saveTextAs(v.content, fileName) },
  ];
  if (workspace) menu.push({ id: "ws", label: "Save to workspace…", icon: "folder", onSelect: () => void saveToWorkspace() });
  menu.push({ id: "browser", label: "Open in browser", icon: "external", onSelect: () => void browser() }, { id: "sep", type: "separator" }, { id: "del", label: "Delete artifact", icon: "trash", danger: true, onSelect: () => void remove() });

  return (
    <div
      className={`ar-pane${fullscreen ? " is-fullscreen" : ""}`}
      onKeyDown={(e) => {
        if (e.key === "Escape" && fullscreen && !e.defaultPrevented) {
          e.preventDefault();
          setInspector(view, { fullscreen: false });
        }
      }}
    >
      <div className="ar-head">
        {list.length > 1 ? (
          <Select
            size="sm"
            ariaLabel="Artifact"
            value={current.id}
            width={220}
            onChange={(id) => openArtifact(id, null)}
            options={list.map((a) => ({ value: a.id, label: a.title, hint: typeLabel(a.type) }))}
          />
        ) : (
          <span className="ar-title" title={current.title}>
            {current.title}
          </span>
        )}
        <Badge tone="accent">{typeLabel(current.type)}</Badge>
        {current.versions.length > 1 && (
          <span className="ar-pager" role="group" aria-label={`Version ${version + 1} of ${current.versions.length}`}>
            <IconButton icon="chevron-left" size="xs" label="Previous version" disabled={version <= 0} onClick={() => openArtifact(current.id, version - 1)} />
            <span className="ar-pager-label">
              v{version + 1}/{current.versions.length}
            </span>
            <IconButton
              icon="chevron-right"
              size="xs"
              label="Next version"
              disabled={version >= current.versions.length - 1}
              onClick={() => openArtifact(current.id, version + 1)}
            />
          </span>
        )}
        <span className="ar-spacer" />
        {hasPreview(current.type) && (
          <Segmented
            size="sm"
            ariaLabel="Preview or code"
            value={tab}
            onChange={setTab}
            options={[
              { value: "preview", label: "Preview" },
              { value: "code", label: "Code" },
            ]}
          />
        )}
        <IconButton
          icon="copy"
          size="xs"
          label="Copy"
          onClick={() => void copyText(v.content).then(() => toast.show({ text: "Copied", tone: "ok", durationMs: 1500 }))}
        />
        <IconButton icon="download" size="xs" label="Save as…" onClick={() => void saveTextAs(v.content, fileName)} />
        <IconButton icon="external" size="xs" label="Open in browser" onClick={() => void browser()} />
        <IconButton
          icon={fullscreen ? "minimize" : "fullscreen"}
          size="xs"
          label={fullscreen ? "Exit full screen" : "Full screen"}
          active={fullscreen}
          onClick={() => setInspector(view, { fullscreen: !fullscreen })}
        />
        <Menu items={menu} placement="bottom-end" trigger={<IconButton icon="more-horizontal" size="xs" label="More artifact actions" />} />
      </div>
      <div className="ar-body">
        <ErrorBoundary region="artifact-preview" key={`${current.id}:${version}:${tab}`}>
          {showPreview ? (
            <Preview a={current} version={version} theme={theme} />
          ) : (
            <div className="ar-code">
              <CodeBlock code={v.content} lang={codeLang(current.type, v.language)} info="" />
            </div>
          )}
        </ErrorBoundary>
      </div>
    </div>
  );
}

export default ArtifactsPane;
