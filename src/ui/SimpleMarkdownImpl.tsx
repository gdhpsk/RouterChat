/** Lazy chunk behind SimpleMarkdown: react-markdown + remark-gfm with safe links and no remote images. */
import { memo, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { openExternal, safeLinkUrl } from "./openExternal";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function onLinkClick(e: MouseEvent<HTMLAnchorElement>, href: string | null): void {
  e.preventDefault();
  if (href) void openExternal(href);
}

const components: Components = {
  a({ href, children, title }) {
    const url = safeLinkUrl(href);
    if (!url) return <span className="ui-md-badlink">{children as ReactNode}</span>;
    return (
      <a href={url} title={title ?? url} rel="noreferrer noopener" onClick={(e) => onLinkClick(e, url)}>
        {children as ReactNode}
      </a>
    );
  },
  img({ src, alt }) {
    // never load remote images here: show the alt text as a link instead
    const url = safeLinkUrl(typeof src === "string" ? src : null);
    const label = alt?.trim() || "Image";
    if (!url) return <span className="ui-md-img">[{label}]</span>;
    return (
      <a className="ui-md-img" href={url} title={url} rel="noreferrer noopener" onClick={(e) => onLinkClick(e, url)}>
        [{label}
        {hostOf(url) ? ` · ${hostOf(url)}` : ""}]
      </a>
    );
  },
  table({ children }) {
    return (
      <div className="ui-md-table-wrap">
        <table>{children as ReactNode}</table>
      </div>
    );
  },
};

function urlTransform(url: string): string {
  // relative links and anchors are dropped; only absolute safe URLs survive
  return safeLinkUrl(url) ?? "";
}

function SimpleMarkdownImpl({ text, className }: { text: string; className: string }): JSX.Element {
  return (
    <div className={className}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components} urlTransform={urlTransform}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

export default memo(SimpleMarkdownImpl);
