// Incremental Markdown block splitter (pure; performance.md §4.1, SPEC §3.6).
// A block closes at a blank line outside fenced code and outside $$ / \[ math (unless a list or an
// indented code block continues after it), and right after a top-level fence closes. While streaming only
// complete lines (ending in "\n") drive decisions, so a half-written "```" never closes anything.
// Closed blocks never change again; each call scans only from the end of the last closed block.

export interface MdBlockInfo {
  /** offset in the message text (stable key) */
  start: number;
  end: number;
  text: string;
  kind: "fence" | "math" | "other";
  /** fences: first word of the info string */
  lang?: string;
  /** fences: the whole info string */
  info?: string;
  /** may contain inline or display math (KaTeX needed) */
  hasMath: boolean;
}

export interface MdTail {
  start: number;
  text: string;
  /** inside an unclosed code fence: render as plain <pre> */
  inFence: boolean;
  lang?: string;
  /** code inside the unclosed fence (after the opening line) */
  code?: string;
  inMath: boolean;
}

export interface SplitResult {
  source: string;
  blocks: MdBlockInfo[];
  /** end offset of the last closed block */
  stableEnd: number;
  /** unfinished trailing block (streaming only) */
  tail: MdTail | null;
  final: boolean;
}

interface Fence {
  char: string;
  len: number;
  indent: number;
  lang: string;
  info: string;
  /** offset of the opening fence line */
  lineStart: number;
  /** inside a list block (does not close the block) */
  nested: boolean;
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^\s{0,3}([-*+]|\d{1,9}[.)])(\s|$)/;
const INDENTED = /^( {4}|\t)/;
const MATH_HINT = /\$|\\\(|\\\[/;
const REF_DEF = /^ {0,3}\[[^\]\n]+\]:\s*\S/m;

function parseFenceOpen(line: string): { char: string; len: number; indent: number; lang: string; info: string } | null {
  const m = FENCE_OPEN.exec(line);
  if (!m) return null;
  const marker = m[2];
  const info = m[3].trim();
  // backtick fences may not contain backticks in the info string
  if (marker[0] === "`" && info.includes("`")) return null;
  const lang = (info.split(/\s+/)[0] ?? "").replace(/^\{\.?|\}$/g, "").replace(/^\./, "").toLowerCase();
  return { char: marker[0], len: marker.length, indent: m[1].length, lang, info };
}

function closesFence(line: string, f: Fence): boolean {
  const m = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[2][0] === f.char && m[2].length >= f.len;
}

/** "$$" occurrences outside inline code spans. */
function countDisplayMath(line: string): number {
  const stripped = line.replace(/`[^`]*`/g, "");
  let n = 0;
  let i = stripped.indexOf("$$");
  while (i !== -1) {
    n++;
    i = stripped.indexOf("$$", i + 2);
  }
  return n;
}

function opensBracketMath(line: string): boolean {
  const i = line.lastIndexOf("\\[");
  return i !== -1 && line.indexOf("\\]", i) === -1;
}

function makeBlock(source: string, start: number, end: number, kind: MdBlockInfo["kind"], fence?: Fence): MdBlockInfo {
  const text = source.slice(start, end);
  const b: MdBlockInfo = { start, end, text, kind, hasMath: kind !== "fence" && MATH_HINT.test(text) };
  if (fence) {
    b.lang = fence.lang;
    b.info = fence.info;
  }
  return b;
}

/**
 * Split `text` into closed blocks and an unfinished tail. Pass the previous result for the same message as
 * `prev` to scan only the new part (O(delta)); `final` treats the end of the text as complete.
 */
export function splitMarkdown(text: string, opts: { final?: boolean; prev?: SplitResult | null } = {}): SplitResult {
  const final = !!opts.final;
  // reference-style links / footnotes span blocks: render the finished message as one document
  if (final && REF_DEF.test(text)) {
    const blocks = text.trim() ? [makeBlock(text, 0, text.length, "other")] : [];
    return { source: text, blocks, stableEnd: text.length, tail: null, final };
  }

  let blocks: MdBlockInfo[] = [];
  let pos = 0;
  const prev = opts.prev;
  if (prev && !prev.final && prev.stableEnd <= text.length && text.startsWith(prev.source.slice(0, prev.stableEnd))) {
    blocks = prev.blocks.slice();
    pos = prev.stableEnd;
  }

  let blockStart = pos;
  let fence: Fence | null = null;
  let math = false;
  let hasContent = false;
  let isList = false;
  let isIndentedCode = false;
  let pendingBlank = false;

  const emit = (end: number, kind: MdBlockInfo["kind"], f?: Fence) => {
    if (end > blockStart && text.slice(blockStart, end).trim()) blocks.push(makeBlock(text, blockStart, end, kind, f));
    blockStart = end;
    hasContent = false;
    isList = false;
    isIndentedCode = false;
    pendingBlank = false;
    math = false;
  };
  const kindOf = (end: number): MdBlockInfo["kind"] => (/^\s*(\$\$|\\\[)/.test(text.slice(blockStart, end)) ? "math" : "other");

  let lineStart = pos;
  while (lineStart < text.length) {
    const nl = text.indexOf("\n", lineStart);
    const complete = nl !== -1;
    if (!complete && !final) break; // incomplete last line: stays in the tail
    const lineEnd = complete ? nl : text.length;
    const next = complete ? nl + 1 : text.length;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");

    if (fence) {
      if (closesFence(line, fence)) {
        const f = fence;
        fence = null;
        if (!f.nested) emit(next, "fence", f);
      }
      lineStart = next;
      continue;
    }

    if (math) {
      if (countDisplayMath(line) % 2 === 1 || line.includes("\\]")) math = false;
      lineStart = next;
      continue;
    }

    if (line.trim() === "") {
      if (hasContent) {
        if (isList || isIndentedCode) pendingBlank = true;
        else emit(next, kindOf(next));
      }
      lineStart = next;
      continue;
    }

    if (pendingBlank) {
      const continues = (isList && (LIST_ITEM.test(line) || /^\s{2,}\S/.test(line))) || (isIndentedCode && INDENTED.test(line));
      if (continues) pendingBlank = false;
      else emit(lineStart, "other");
    }

    const fo = parseFenceOpen(line);
    if (fo) {
      const nested = isList && hasContent && fo.indent >= 1;
      if (!nested && hasContent) emit(lineStart, "other");
      if (!nested) blockStart = lineStart;
      fence = { ...fo, lineStart, nested };
      hasContent = true;
      lineStart = next;
      continue;
    }

    if (!hasContent) {
      isList = LIST_ITEM.test(line);
      isIndentedCode = !isList && INDENTED.test(line);
    }
    hasContent = true;
    if (countDisplayMath(line) % 2 === 1 || opensBracketMath(line)) math = true;
    lineStart = next;
  }

  if (final) {
    if (fence && !fence.nested) emit(text.length, "fence", fence);
    else if (text.length > blockStart) emit(text.length, kindOf(text.length));
    return { source: text, blocks, stableEnd: text.length, tail: null, final };
  }

  const stableEnd = blockStart;
  let tail: MdTail | null = null;
  if (text.length > stableEnd && text.slice(stableEnd).trim()) {
    const t = text.slice(stableEnd);
    tail = { start: stableEnd, text: t, inFence: false, inMath: math };
    if (fence && !fence.nested) {
      const afterOpen = text.indexOf("\n", fence.lineStart);
      tail.inFence = true;
      tail.lang = fence.lang;
      tail.code = afterOpen === -1 ? "" : text.slice(afterOpen + 1);
    } else {
      // an incomplete line that opens a fence ("```py" while streaming)
      const lastLine = t.slice(t.lastIndexOf("\n") + 1);
      const of = parseFenceOpen(lastLine);
      if (of && !t.slice(0, t.length - lastLine.length).trim()) {
        tail.inFence = true;
        tail.lang = of.lang;
        tail.code = "";
      }
    }
  }
  return { source: text, blocks, stableEnd, tail, final };
}
