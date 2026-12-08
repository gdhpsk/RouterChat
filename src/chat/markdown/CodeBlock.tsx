// Fenced code block (closed blocks only): lazy highlight, idle auto-detect for unlabelled fences, collapse
// > 40 lines, wrap toggle, and the §1.3 C7 actions (copy, save as, apply to file, insert into composer,
// run in terminal, open as artifact). Mermaid fences render as diagrams.
import { memo, useEffect, useMemo, useReducer, useState } from "react";
import { copyText } from "../../core/format";
import { openArtifact, openOverlay } from "../../state/ui";
import { Button, IconButton, Menu, runCommand, toast, type MenuItem } from "../../ui";
import { FenceArtifactCard } from "../artifacts/ArtifactCard";
import { fenceCandidate, lineCount, titleFromInfo } from "../artifacts/detect";
import { ensureArtifact } from "../artifacts/sync";
import { autoDetector, detectWhenIdle } from "./autodetect";
import { isShellLang, saveTextAs, suggestedFileName } from "./codeActions";
import { ensureLanguage, grammarFor, grammarVersion, highlightCode, highlightRegistered, lowlight } from "./highlight";
import { useMdContext } from "./context";
import { MermaidBlock } from "./MermaidBlock";

export const COLLAPSE_LINES = 40;
const HIGHLIGHT_MAX_CHARS = 50_000;
const HIGHLIGHT_MAX_LINES = 2000;

export const CodeBlock = memo(function CodeBlock({ code, lang, info }: { code: string; lang: string; info: string }): JSX.Element {
  const ctx = useMdContext();
  if (lang === "mermaid" && ctx.final) return <MermaidFence code={code} info={info} />;
  return <PlainCodeBlock code={code} lang={lang} info={info} />;
});

function MermaidFence({ code, info }: { code: string; info: string }): JSX.Element {
  const ctx = useMdContext();
  const openAsArtifact =
    ctx.convId && ctx.msgId
      ? () => {
          const r = ensureArtifact(ctx.convId as string, ctx.msgId as string, "mermaid", info, code, "mermaid");
          if (r) openArtifact(r.id, r.version);
        }
      : undefined;
  return (
    <>
      <MermaidBlock code={code} onOpenArtifact={openAsArtifact} />
      {ctx.convId && ctx.msgId && <FenceArtifactCard convId={ctx.convId} msgId={ctx.msgId} lang="mermaid" info={info} code={code} />}
    </>
  );
}

function PlainCodeBlock({ code, lang, info }: { code: string; lang: string; info: string }): JSX.Element {
  const ctx = useMdContext();
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [forceHighlight, setForceHighlight] = useState(false);
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => lineCount(code), [code]);
  const tooBig = code.length > HIGHLIGHT_MAX_CHARS || lines > HIGHLIGHT_MAX_LINES;
  const canHighlight = !tooBig || forceHighlight;
  const grammar = grammarFor(lang);
  const [auto, setAuto] = useState<string | null | undefined>(() => (lang ? undefined : autoDetector.peek(code)));

  // labelled fence: load its grammar on demand, then re-render this block only
  useEffect(() => {
    if (!grammar || !canHighlight || lowlight.registered(grammar)) return;
    let alive = true;
    void ensureLanguage(lang).then(() => alive && bump());
    return () => {
      alive = false;
    };
  }, [grammar, lang, canHighlight]);

  // unlabelled fence: idle auto-detect once the block is closed (never on the streaming tail)
  useEffect(() => {
    if (lang || !ctx.final || !canHighlight || auto !== undefined) return;
    let alive = true;
    void detectWhenIdle(code).then((l) => alive && setAuto(l));
    return () => {
      alive = false;
    };
  }, [lang, code, ctx.final, canHighlight, auto]);

  const gv = grammarVersion();
  const nodes = useMemo(() => {
    if (!canHighlight) return null;
    if (lang) return highlightCode(code, lang);
    if (auto) return highlightRegistered(code, auto);
    return null;
    // gv: re-highlight after a grammar finished loading
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, lang, auto, canHighlight, gv]);

  const title = useMemo(() => titleFromInfo(info), [info]);
  const collapsible = ctx.final && lines > COLLAPSE_LINES;
  const collapsed = collapsible && !expanded;
  const label = lang || (auto ? `${auto}` : "text");
  const isCandidate = useMemo(() => ctx.final && !!ctx.msgId && !!fenceCandidate(lang, info, code), [ctx.final, ctx.msgId, lang, info, code]);

  const doCopy = () => {
    void copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  const menu: MenuItem[] = [
    { id: "save", label: "Save as…", icon: "download", onSelect: () => void saveTextAs(code, suggestedFileName(title, lang)) },
  ];
  if (ctx.workspace)
    menu.push({
      id: "apply",
      label: "Apply to workspace file…",
      icon: "diff",
      onSelect: () => openOverlay({ kind: "custom", id: "chat-apply-file", props: { root: ctx.workspace, code, path: title ?? "" } }),
    });
  menu.push({ id: "insert", label: "Insert into composer", icon: "reply", onSelect: () => void runCommand("composer.insert", code) });
  if (ctx.workspace && isShellLang(lang))
    menu.push({
      id: "run",
      label: "Run in terminal",
      icon: "terminal",
      onSelect: () =>
        void runCommand("terminal.run", code).then((ok) => {
          if (!ok) toast.show({ text: "The terminal isn't available here", tone: "warn" });
        }),
    });
  if (ctx.convId && ctx.msgId)
    menu.push({
      id: "artifact",
      label: "Open as artifact",
      icon: "artifact",
      onSelect: () => {
        const r = ensureArtifact(ctx.convId as string, ctx.msgId as string, lang, info, code, lang === "html" ? "html" : lang === "svg" ? "svg" : "code");
        if (r) openArtifact(r.id, r.version);
      },
    });
  menu.push({ id: "sep", type: "separator" }, { id: "wrap", type: "toggle", label: "Wrap lines", checked: wrap, onSelect: () => setWrap((w) => !w) });

  return (
    <>
      <div className={`md-codeblock${wrap ? " is-wrapped" : ""}${collapsed ? " is-collapsed" : ""}`}>
        <div className="md-code-head">
          <span className="md-code-lang">{label}</span>
          {title && (
            <span className="md-code-title" title={title}>
              {title}
            </span>
          )}
          <span className="md-code-spacer" />
          {tooBig && !forceHighlight && (
            <Button size="sm" variant="ghost" onClick={() => setForceHighlight(true)}>
              Highlight
            </Button>
          )}
          <IconButton icon={copied ? "check" : "copy"} size="xs" label={copied ? "Copied" : "Copy code"} onClick={doCopy} />
          <IconButton icon="split" size="xs" label={wrap ? "Don't wrap lines" : "Wrap lines"} active={wrap} onClick={() => setWrap((w) => !w)} />
          <Menu items={menu} placement="bottom-end" trigger={<IconButton icon="more-horizontal" size="xs" label="More code actions" />} />
        </div>
        <pre className="md-pre" tabIndex={0}>
          <code className={nodes ? "hljs" : undefined}>{nodes ?? code}</code>
        </pre>
        {collapsible && (
          <button type="button" className="md-code-expand" onClick={() => setExpanded((e) => !e)} aria-expanded={expanded}>
            {expanded ? "Show less" : `Show all ${lines.toLocaleString()} lines`}
          </button>
        )}
      </div>
      {isCandidate && ctx.convId && ctx.msgId && <FenceArtifactCard convId={ctx.convId} msgId={ctx.msgId} lang={lang} info={info} code={code} />}
    </>
  );
}
