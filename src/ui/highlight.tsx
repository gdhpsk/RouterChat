import type { ReactNode } from "react";
import { fuzzyMatch } from "./fuzzy";

/** Wrap the fuzzy-matched characters of `text` in <mark class="ui-hl">; plain text when nothing matches. */
export function highlightMatch(text: string, query: string): ReactNode {
  if (!query.trim()) return text;
  const m = fuzzyMatch(query, text);
  if (!m || !m.positions.length) return text;
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  const pos = m.positions;
  while (i < pos.length) {
    let j = i;
    while (j + 1 < pos.length && pos[j + 1] === pos[j] + 1) j++;
    const start = pos[i];
    const end = pos[j] + 1;
    if (start > last) out.push(text.slice(last, start));
    out.push(
      <mark key={start} className="ui-hl">
        {text.slice(start, end)}
      </mark>,
    );
    last = end;
    i = j + 1;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}
