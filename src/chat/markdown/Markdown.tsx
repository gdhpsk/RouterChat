// Chat Markdown (P10, internal): block-memoized incremental rendering (performance.md §4.1, SPEC §3.6).
// Closed blocks run the full pipeline once (gfm + math + highlight) and are cached in a module LRU keyed by
// msgId:blockStart:hash; the streaming tail renders as plain code inside an unclosed fence, otherwise gfm only.
import { memo, useEffect, useMemo, useReducer, useRef, type ComponentProps, type ReactElement, type ReactNode } from "react";
import Markdown, { type Components, type ExtraProps, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { openExternal, safeLinkUrl } from "../../ui";
import { hashKey } from "../model/hash";
import { CodeBlock } from "./CodeBlock";
import { MdContext, type MdContextValue } from "./context";
import { MdImage } from "./MdImage";
import { Lru } from "./lru";
import { katexFailed, katexReady, loadKatex, looksLikeMath, normalizeMath, onKatexLoaded, rehypeFor } from "./runtime";
import { splitMarkdown, type MdBlockInfo, type MdTail, type SplitResult } from "./split";
import "./markdown.css";
import "./hljs.css";

export { MdContext, useMdContext, type MdContextValue } from "./context";

/* ───────────── hast helpers */
export interface HNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HNode[];
  data?: { meta?: string | null };
}

export function hastText(n: HNode | undefined): string {
  if (!n) return "";
  if (n.type === "text") return n.value ?? "";
  let s = "";
  for (const c of n.children ?? []) s += hastText(c);
  return s;
}

function classList(n: HNode | undefined): string[] {
  const c = n?.properties?.className;
  return Array.isArray(c) ? c.map(String) : typeof c === "string" ? c.split(/\s+/) : [];
}

/* ───────────── url policy: links http/https/mailto/#; images https/http (click-to-load), data:image, blob:, rcblob: */
export const urlTransform: UrlTransform = (url, key) => {
  const u = url.trim();
  if (key === "src") return /^(https?:|data:image\/|blob:|rcblob:)/i.test(u) ? u : "";
  if (u.startsWith("#")) return u;
  return safeLinkUrl(u) ?? "";
};

/* ───────────── element components */
function Link({ href, children, title }: ComponentProps<"a"> & ExtraProps): JSX.Element {
  const safe = href ? safeLinkUrl(href) : null;
  if (!safe) return <span className="md-link-dead">{children}</span>;
  return (
    <a
      className="md-link"
      href={safe}
      title={title || safe}
      onClick={(e) => {
        e.preventDefault();
        void openExternal(safe);
      }}
    >
      {children}
    </a>
  );
}

function Table({ children }: ComponentProps<"table"> & ExtraProps): JSX.Element {
  return (
    <div className="md-table-wrap">
      <table className="md-table">{children}</table>
    </div>
  );
}

function InlineCode({ className, children }: ComponentProps<"code"> & ExtraProps): JSX.Element {
  const cls = className ?? "";
  if (cls.includes("math-inline")) return <code className="md-math md-math-inline">{children}</code>;
  return <code className="md-code">{children}</code>;
}

function Pre({ node }: ComponentProps<"pre"> & ExtraProps): JSX.Element {
  const pre = node as unknown as HNode | undefined;
  const codeEl = pre?.children?.find((c) => c.type === "element" && c.tagName === "code");
  const cls = classList(codeEl);
  let code = hastText(codeEl);
  if (code.endsWith("\n")) code = code.slice(0, -1);
  if (cls.includes("math-display")) return <div className="md-math md-math-display">{code}</div>;
  const lang = (cls.find((c) => c.startsWith("language-")) ?? "").slice(9).toLowerCase();
  const meta = codeEl?.data?.meta ?? "";
  return <CodeBlock code={code} lang={lang} info={[lang, meta].filter(Boolean).join(" ")} />;
}

function Img({ src, alt, title }: ComponentProps<"img"> & ExtraProps): JSX.Element {
  return <MdImage src={typeof src === "string" ? src : ""} alt={alt ?? ""} title={title} />;
}

const COMPONENTS: Components = { pre: Pre, code: InlineCode, a: Link, img: Img, table: Table };

/* live tail: no highlight, no math, no image loading */
function LivePre({ node }: ComponentProps<"pre"> & ExtraProps): JSX.Element {
  const codeEl = (node as unknown as HNode | undefined)?.children?.find((c) => c.tagName === "code");
  return (
    <pre className="md-pre md-pre-live">
      <code>{hastText(codeEl)}</code>
    </pre>
  );
}
function LiveImg({ alt }: ComponentProps<"img"> & ExtraProps): JSX.Element {
  return <span className="md-img-pending">{alt || "image"}</span>;
}
const LIVE_COMPONENTS: Components = { pre: LivePre, code: InlineCode, a: Link, img: LiveImg, table: Table };

const GFM = [remarkGfm];
const GFM_MATH: NonNullable<Options["remarkPlugins"]> = [remarkGfm, [remarkMath, { singleDollarTextMath: true }]];

/* ───────────── parsed block cache (module LRU of 300 elements) */
const blockCache = new Lru<string, ReactElement>(300);

function renderBlock(text: string, hasMath: boolean): ReactElement {
  const math = hasMath && looksLikeMath(text);
  return Markdown({
    children: math ? normalizeMath(text) : text,
    remarkPlugins: math ? GFM_MATH : GFM,
    rehypePlugins: rehypeFor(math),
    components: COMPONENTS,
    skipHtml: true,
    urlTransform,
  });
}

function useKatexFor(needed: boolean): boolean {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const ready = katexReady();
  useEffect(() => {
    if (!needed || ready || katexFailed()) return;
    const off = onKatexLoaded(bump);
    void loadKatex();
    return off;
  }, [needed, ready]);
  return ready;
}

const MdBlock = memo(
  function MdBlock({ block, msgId }: { block: MdBlockInfo; msgId: string | null }) {
    const needsMath = block.hasMath && looksLikeMath(block.text);
    const katex = useKatexFor(needsMath);
    const key = `${msgId ?? "-"}:${block.start}:${hashKey(block.text)}:${needsMath && katex ? "k" : ""}`;
    let el = blockCache.get(key);
    if (!el) {
      el = renderBlock(block.text, block.hasMath);
      blockCache.set(key, el);
    }
    return <div className="md-block">{el}</div>;
  },
  (a, b) => a.msgId === b.msgId && a.block.start === b.block.start && a.block.text === b.block.text,
);

function LiveTail({ tail }: { tail: MdTail }): JSX.Element {
  if (tail.inFence) {
    return (
      <div className="md-codeblock md-codeblock-live">
        <div className="md-code-head">
          <span className="md-code-lang">{tail.lang || "text"}</span>
        </div>
        <pre className="md-pre">
          <code>{tail.code ?? ""}</code>
        </pre>
      </div>
    );
  }
  return (
    <div className="md-block md-tail">
      {Markdown({ children: tail.text, remarkPlugins: GFM, components: LIVE_COMPONENTS, skipHtml: true, urlTransform })}
    </div>
  );
}

export interface ChatMarkdownProps {
  text: string;
  /** message id (cache keys, artifact cards); null for ad-hoc text */
  msgId?: string | null;
  convId?: string | null;
  workspace?: string | null;
  /** still streaming: the last unfinished block is rendered with the live-tail rules */
  streaming?: boolean;
  className?: string;
}

/** Markdown for chat messages and Markdown artifacts. */
export const ChatMarkdown = memo(function ChatMarkdown({ text, msgId = null, convId = null, workspace = null, streaming = false, className }: ChatMarkdownProps): JSX.Element {
  const prev = useRef<SplitResult | null>(null);
  const split = useMemo(() => {
    const r = splitMarkdown(text, { final: !streaming, prev: streaming ? prev.current : null });
    prev.current = r;
    return r;
  }, [text, streaming]);
  const ctx = useMemo<MdContextValue>(() => ({ msgId, convId, workspace, final: !streaming }), [msgId, convId, workspace, streaming]);
  return (
    <MdContext.Provider value={ctx}>
      <div className={`md${className ? ` ${className}` : ""}`}>
        {split.blocks.map((b) => (
          <MdBlock key={b.start} block={b} msgId={msgId} />
        ))}
        {split.tail && <LiveTail tail={split.tail} />}
      </div>
    </MdContext.Provider>
  );
});

/** Simple inline renderer for short text that should still get Markdown (notices, summaries). */
export function MarkdownText({ text }: { text: string }): ReactNode {
  return <ChatMarkdown text={text} />;
}
