// Knowledge chunking (pure): heading-aware chunks of ~800 tokens (tokens = chars / 4, like estimateTokens).
import type { KnowledgeChunk } from "../core/types";

export interface ChunkPiece {
  text: string;
  tokens: number;
  /** heading path in effect where the chunk starts ("Setup › Windows"), or the PDF page ("Page 3") */
  heading?: string;
}

export interface ChunkOptions {
  /** preferred chunk size (default 800 tokens) */
  targetTokens?: number;
  /** hard upper bound for any chunk (default target × 1.25) */
  maxTokens?: number;
  /** a heading starts a new chunk only when the current one has at least this many tokens (default target / 4) */
  minTokens?: number;
}

export const CHUNK_TARGET_TOKENS = 800;

/** chars / 4, rounded up (same rule as src/search estimateTokens) */
export function tokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}

interface HeadingBlock {
  kind: "heading";
  level: number;
  title: string;
  line: string;
}
interface ParaBlock {
  kind: "para";
  text: string;
}
interface PageBlock {
  kind: "page";
  label: string;
}
type Block = HeadingBlock | ParaBlock | PageBlock;

const ATX = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** page markers written by the Rust PDF extractor ("--- Page 3 of 12 ---") */
const PAGE = /^-{3}\s*Page\s+(\d+)(?:\s+of\s+\d+)?\s*-{3}\s*$/i;
const MAX_HEADING_CHARS = 200;

function clampHeading(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > MAX_HEADING_CHARS ? `${t.slice(0, MAX_HEADING_CHARS - 1)}…` : t;
}

/** Splits normalised text into heading, page-marker and paragraph blocks (fenced code stays one paragraph). */
function toBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const out: Block[] = [];
  let para: string[] = [];
  let fence: string | null = null;
  const flushPara = () => {
    const t = para.join("\n").replace(/^\n+|\s+$/g, "");
    if (t.trim()) out.push({ kind: "para", text: t });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      para.push(line);
      const m = FENCE.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
        fence = null;
        flushPara();
      }
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      flushPara();
      fence = f[1];
      para.push(line);
      continue;
    }
    const page = PAGE.exec(line.trim());
    if (page) {
      flushPara();
      out.push({ kind: "page", label: `Page ${page[1]}` });
      continue;
    }
    const h = ATX.exec(line);
    if (h) {
      flushPara();
      const title = clampHeading(h[2]);
      out.push({ kind: "heading", level: h[1].length, title, line: `${h[1]} ${title}` });
      continue;
    }
    // setext heading: a text line followed by === or --- (only when the text line stands alone)
    const next = lines[i + 1];
    if (next !== undefined && para.length === 0 && line.trim() && /^ {0,3}(=+|-+)[ \t]*$/.test(next) && !/^ {0,3}[-*+] /.test(line)) {
      const level = next.trim()[0] === "=" ? 1 : 2;
      const title = clampHeading(line);
      out.push({ kind: "heading", level, title, line: `${"#".repeat(level)} ${title}` });
      i++;
      continue;
    }
    if (!line.trim()) {
      flushPara();
      continue;
    }
    para.push(line);
  }
  flushPara();
  return out;
}

/** Hard-splits text that is longer than `limit` characters: by lines, then sentences, then at a word boundary. */
export function splitLong(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let cur = "";
  const push = () => {
    if (cur.trim()) out.push(cur.replace(/\s+$/, ""));
    cur = "";
  };
  const addUnit = (unit: string, sep: string) => {
    if (!cur) cur = unit;
    else if (cur.length + sep.length + unit.length <= limit) cur += sep + unit;
    else {
      push();
      cur = unit;
    }
  };
  const hardCut = (s: string) => {
    let rest = s;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf(" ", limit);
      if (cut < limit * 0.6) cut = limit;
      const piece = rest.slice(0, cut);
      addUnit(piece, " ");
      push();
      rest = rest.slice(cut).replace(/^\s+/, "");
    }
    if (rest) addUnit(rest, " ");
  };
  for (const line of text.split("\n")) {
    if (line.length <= limit) {
      addUnit(line, "\n");
      continue;
    }
    const sentences = line.split(/(?<=[.!?。！？])\s+/);
    for (const s of sentences) {
      if (s.length <= limit) addUnit(s, " ");
      else hardCut(s);
    }
  }
  push();
  return out;
}

/**
 * Heading-aware chunking.
 * - A Markdown heading (ATX or setext) starts a new chunk once the current chunk has `minTokens`; small sections
 *   are merged so a file with many short sections doesn't explode into tiny chunks.
 * - Paragraphs are packed up to `targetTokens`; a paragraph larger than `maxTokens` is split by lines, sentences,
 *   then words. Every chunk is ≤ `maxTokens` and non-empty.
 * - `heading` is the heading path in effect where the chunk starts (or "Page N" for extracted PDFs).
 */
export function chunkText(raw: string, opts: ChunkOptions = {}): ChunkPiece[] {
  const target = Math.max(50, opts.targetTokens ?? CHUNK_TARGET_TOKENS);
  const max = Math.max(target, opts.maxTokens ?? Math.round(target * 1.25));
  const min = Math.min(target, opts.minTokens ?? Math.round(target / 4));
  const maxChars = max * 4;
  const targetChars = target * 4;
  const text = raw
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[ \t]+$/gm, "");
  if (!text.trim()) return [];

  const blocks = toBlocks(text);
  const out: ChunkPiece[] = [];
  const stack: { level: number; title: string }[] = [];
  let page: string | undefined;
  let parts: string[] = [];
  let chars = 0;
  let heading: string | undefined;

  const headingPath = (): string | undefined => {
    if (stack.length) return stack.map((h) => h.title).join(" › ");
    return page;
  };
  const flush = () => {
    if (!parts.length) return;
    const body = parts.join("\n\n");
    if (body.trim()) {
      const piece: ChunkPiece = { text: body, tokens: tokenCount(body) };
      if (heading) piece.heading = heading;
      out.push(piece);
    }
    parts = [];
    chars = 0;
    heading = undefined;
  };
  const add = (t: string) => {
    if (!parts.length) heading = headingPath();
    parts.push(t);
    chars += (parts.length > 1 ? 2 : 0) + t.length;
  };
  const fits = (t: string, limit: number) => chars + (parts.length ? 2 : 0) + t.length <= limit;

  for (const b of blocks) {
    if (b.kind === "page") {
      page = b.label;
      continue;
    }
    if (b.kind === "heading") {
      if (chars >= min * 4) flush();
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
      stack.push({ level: b.level, title: b.title });
      if (!fits(b.line, maxChars)) flush();
      if (!parts.length) heading = headingPath();
      parts.push(b.line);
      chars += (parts.length > 1 ? 2 : 0) + b.line.length;
      continue;
    }
    const para = b.text;
    if (para.length > maxChars) {
      // too large for any chunk: emit pieces of ~target size (the last one keeps accumulating)
      const pieces = splitLong(para, targetChars);
      for (let i = 0; i < pieces.length; i++) {
        if (!fits(pieces[i], targetChars) && parts.length) flush();
        add(pieces[i]);
        if (i < pieces.length - 1) flush();
      }
      continue;
    }
    if (parts.length && !fits(para, targetChars)) {
      // a lone heading line shouldn't be left behind as its own chunk
      const onlyHeadings = parts.every((p) => ATX.test(p));
      if (!(onlyHeadings && fits(para, maxChars))) flush();
    }
    add(para);
  }
  flush();

  // fold a tiny trailing chunk into the previous one when that stays within bounds
  if (out.length > 1) {
    const last = out[out.length - 1];
    const prev = out[out.length - 2];
    if (last.tokens < min && prev.text.length + 2 + last.text.length <= maxChars) {
      const merged = `${prev.text}\n\n${last.text}`;
      out.splice(out.length - 2, 2, { ...prev, text: merged, tokens: tokenCount(merged) });
    }
  }
  return out;
}

/** Builds stored chunks for one knowledge file (ids are `<fileId>:<index>`). */
export function buildChunks(projectId: string, fileId: string, text: string, opts?: ChunkOptions): KnowledgeChunk[] {
  return chunkText(text, opts).map((p, index) => {
    const c: KnowledgeChunk = { id: `${fileId}:${index}`, projectId, fileId, index, text: p.text, tokens: p.tokens };
    if (p.heading) c.heading = p.heading;
    return c;
  });
}

/** Whole-file vs retrieval (§3.4: whole files when the total is ≤ 30 % of the model context). */
export const KNOWLEDGE_WHOLE_FRACTION = 0.3;
export const KNOWLEDGE_RETRIEVAL_FRACTION = 0.15;

export interface KnowledgeFit {
  mode: "whole" | "retrieval" | "unknown" | "empty";
  /** token budget for whole-file injection (30 % of the context), when the context is known */
  wholeBudget?: number;
  /** token budget for retrieved passages (15 % of the context) */
  retrievalBudget?: number;
}

export function knowledgeFit(totalTokens: number, contextLength: number | null | undefined): KnowledgeFit {
  if (totalTokens <= 0) return { mode: "empty" };
  if (!contextLength || contextLength <= 0) return { mode: "unknown" };
  const wholeBudget = Math.floor(contextLength * KNOWLEDGE_WHOLE_FRACTION);
  const retrievalBudget = Math.floor(contextLength * KNOWLEDGE_RETRIEVAL_FRACTION);
  return { mode: totalTokens <= wholeBudget ? "whole" : "retrieval", wholeBudget, retrievalBudget };
}
