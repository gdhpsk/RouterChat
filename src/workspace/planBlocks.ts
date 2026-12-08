// Plan proposal helpers (pure): split Markdown into commentable blocks and build the feedback text.

export interface PlanBlock {
  /** Markdown of the block */
  text: string;
  kind: "heading" | "item" | "paragraph" | "code" | "table" | "quote" | "rule";
}

const ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(```|~~~)/;
const TABLE = /^\s*\|/;
const QUOTE = /^\s*>/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/**
 * Splits a plan into blocks a user can comment on: headings, list items (with their indented continuation lines and
 * nested items), paragraphs, fenced code, tables, quotes. Blank lines separate paragraphs.
 */
export function splitPlanBlocks(markdown: string): PlanBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: PlanBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const buf = [line];
      i++;
      while (i < lines.length) {
        buf.push(lines[i]);
        if (lines[i].trim().startsWith(fence[1])) {
          i++;
          break;
        }
        i++;
      }
      out.push({ text: buf.join("\n"), kind: "code" });
      continue;
    }
    if (HEADING.test(line)) {
      out.push({ text: line, kind: "heading" });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ text: line, kind: "rule" });
      i++;
      continue;
    }
    if (TABLE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && TABLE.test(lines[i])) buf.push(lines[i++]);
      out.push({ text: buf.join("\n"), kind: "table" });
      continue;
    }
    if (QUOTE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) buf.push(lines[i++]);
      out.push({ text: buf.join("\n"), kind: "quote" });
      continue;
    }
    if (ITEM.test(line)) {
      const indent = line.length - line.trimStart().length;
      const buf = [line];
      i++;
      // continuation: indented lines deeper than the bullet (nested items, wrapped text) until a blank line or sibling
      while (i < lines.length && lines[i].trim()) {
        const l = lines[i];
        const ind = l.length - l.trimStart().length;
        if (ind <= indent && (ITEM.test(l) || HEADING.test(l) || FENCE.test(l) || TABLE.test(l))) break;
        if (ind <= indent && !ITEM.test(l)) {
          // lazy continuation of the item text
          buf.push(l);
          i++;
          continue;
        }
        buf.push(l);
        i++;
      }
      out.push({ text: dedent(buf, indent), kind: "item" });
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !ITEM.test(lines[i]) && !HEADING.test(lines[i]) && !FENCE.test(lines[i]) && !TABLE.test(lines[i]) && !QUOTE.test(lines[i]))
      buf.push(lines[i++]);
    out.push({ text: buf.join("\n"), kind: "paragraph" });
  }
  return out;
}

function dedent(lines: string[], n: number): string {
  if (!n) return lines.join("\n");
  return lines.map((l) => (l.slice(0, n).trim() === "" ? l.slice(n) : l.trimStart())).join("\n");
}

/** first line of a block without Markdown markers, for quoting in feedback */
export function blockExcerpt(b: PlanBlock, max = 120): string {
  const first = (b.text.split("\n").find((l) => l.trim() && !FENCE.test(l)) ?? b.text).trim();
  const plain = first.replace(ITEM, "").replace(/^#{1,6}\s+/, "").replace(/^>\s?/, "").replace(/[*_`]/g, "").trim();
  return plain.length > max ? plain.slice(0, max - 1) + "…" : plain;
}

/** Feedback text sent with Revise / Approve: one quoted entry per commented block, then the general note. */
export function buildPlanFeedback(blocks: PlanBlock[], comments: Record<number, string>, general = ""): string {
  const parts: string[] = [];
  const idx = Object.keys(comments)
    .map(Number)
    .filter((i) => comments[i]?.trim() && blocks[i])
    .sort((a, b) => a - b);
  for (const i of idx) parts.push(`On "${blockExcerpt(blocks[i])}":\n${comments[i].trim()}`);
  if (general.trim()) parts.push(idx.length ? `Overall:\n${general.trim()}` : general.trim());
  return parts.join("\n\n");
}
