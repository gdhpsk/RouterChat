import { lazy, Suspense } from "react";

const Impl = lazy(() => import("./SimpleMarkdownImpl"));

/**
 * Safe small Markdown for non-chat surfaces (quick ask, plan proposal, library previews, notices):
 * react-markdown + remark-gfm, skipHtml, links open via opener (http/https/mailto only), https images
 * not loaded (alt text link), no highlight/math. react-markdown is lazy-loaded; until it arrives the
 * text shows as plain pre-wrapped text (no flash of nothing).
 */
export function SimpleMarkdown(p: { text: string; className?: string }): JSX.Element {
  const cls = `ui-md${p.className ? ` ${p.className}` : ""}`;
  return (
    <Suspense fallback={<div className={`${cls} ui-md--plain`}>{p.text}</div>}>
      <Impl text={p.text} className={cls} />
    </Suspense>
  );
}
