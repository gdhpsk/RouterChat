// Artifact detection from fenced blocks (pure; §2.9).
// Candidates: html, svg, mermaid, markdown/md (≥ 40 lines), jsx/tsx (React), and any fence ≥ 80 lines (code).
import type { Artifact, ArtifactType } from "../../core/types";
import { hashKey } from "../model/hash";
import { splitMarkdown } from "../markdown/split";

export const MARKDOWN_MIN_LINES = 40;
export const CODE_MIN_LINES = 80;

export interface FenceCandidate {
  type: ArtifactType;
  /** fence language label (lower case) */
  language: string;
  title: string;
  /** title came from the info string or the document (<title>, # heading): used to link versions */
  explicitTitle: boolean;
}

export interface ArtifactCandidate extends FenceCandidate {
  /** 0-based index among the message's top-level fences */
  index: number;
  content: string;
}

const HTML_LANGS = new Set(["html", "htm", "xhtml"]);
const MD_LANGS = new Set(["markdown", "md", "mdx"]);
const REACT_LANGS = new Set(["jsx", "tsx"]);

const TYPE_LABEL: Record<ArtifactType, string> = {
  html: "HTML",
  svg: "SVG",
  mermaid: "Mermaid",
  markdown: "Markdown",
  code: "Code",
  react: "React",
};

export function typeLabel(t: ArtifactType): string {
  return TYPE_LABEL[t];
}

const LANG_NAMES: Record<string, string> = {
  ts: "TypeScript", typescript: "TypeScript", js: "JavaScript", javascript: "JavaScript", py: "Python", python: "Python",
  rs: "Rust", rust: "Rust", go: "Go", java: "Java", cpp: "C++", c: "C", cs: "C#", csharp: "C#", rb: "Ruby", ruby: "Ruby",
  php: "PHP", sql: "SQL", sh: "Shell", bash: "Bash", powershell: "PowerShell", ps1: "PowerShell", json: "JSON", yaml: "YAML",
  yml: "YAML", css: "CSS", scss: "SCSS", kotlin: "Kotlin", swift: "Swift", xml: "XML",
};

/** Count lines without allocating an array. */
export function lineCount(s: string): number {
  if (!s) return 0;
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  if (s.endsWith("\n")) n--;
  return n;
}

/** title= / filename= / file= in the info string, or a path-like second token ("tsx src/App.tsx"). */
export function titleFromInfo(info: string | undefined): string | null {
  if (!info) return null;
  const kv = /(?:^|\s)(?:title|filename|file|name)\s*=\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(info);
  if (kv) return (kv[1] ?? kv[2] ?? kv[3] ?? "").trim() || null;
  const tokens = info.trim().split(/\s+/).slice(1);
  const path = tokens.find((t) => !t.includes("=") && /[./\\]/.test(t) && /[A-Za-z0-9]/.test(t) && !/^[{(]/.test(t));
  return path ? path.replace(/^["']|["']$/g, "") : null;
}

function docTitle(type: ArtifactType, code: string): string | null {
  if (type === "html") {
    const m = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(code);
    if (m) return m[1].trim() || null;
  }
  if (type === "markdown") {
    const m = /^#{1,2}\s+(.{1,120})$/m.exec(code);
    if (m) return m[1].trim() || null;
  }
  if (type === "react") {
    const m = /export\s+default\s+(?:function|class)\s+([A-Z][A-Za-z0-9_]*)/.exec(code) ?? /function\s+([A-Z][A-Za-z0-9_]*)\s*\(/.exec(code);
    if (m) return m[1];
  }
  return null;
}

function fallbackTitle(type: ArtifactType, lang: string): string {
  switch (type) {
    case "html":
      return "HTML page";
    case "svg":
      return "SVG image";
    case "mermaid":
      return "Diagram";
    case "markdown":
      return "Document";
    case "react":
      return "React component";
    default:
      return LANG_NAMES[lang] ? `${LANG_NAMES[lang]} code` : "Code";
  }
}

/** Is a fence with this language / content an artifact candidate? */
export function fenceCandidate(lang: string | undefined, info: string | undefined, code: string): FenceCandidate | null {
  const l = (lang ?? "").toLowerCase();
  const lines = lineCount(code);
  let type: ArtifactType | null = null;
  if (HTML_LANGS.has(l)) type = "html";
  else if (l === "svg" || (l === "xml" && /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(code))) type = "svg";
  else if (l === "mermaid" || l === "mmd") type = "mermaid";
  else if (MD_LANGS.has(l) && lines >= MARKDOWN_MIN_LINES) type = "markdown";
  else if (REACT_LANGS.has(l)) type = "react";
  else if (lines >= CODE_MIN_LINES) type = "code";
  if (!type || !code.trim()) return null;
  const fromInfo = titleFromInfo(info);
  const fromDoc = fromInfo ? null : docTitle(type, code);
  const title = fromInfo ?? fromDoc ?? fallbackTitle(type, l);
  return { type, language: l, title, explicitTitle: !!(fromInfo ?? fromDoc) };
}

/** Lookup key of one artifact version (message + language + content). */
export function versionKey(msgId: string, language: string | undefined, content: string): string {
  return hashKey(`${msgId}\u0000${(language ?? "").toLowerCase()}\u0000${content}`);
}

/** Stable artifact id for a fence of a message. */
export function artifactIdFor(msgId: string, language: string | undefined, content: string): string {
  return `art-${versionKey(msgId, language, content)}`;
}

/** Code of a fenced block text (opening + body + optional closing line), with the fence indentation removed. */
export function fenceBody(blockText: string): { info: string; code: string } {
  const lines = blockText.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[i] ?? "");
  if (!open) return { info: "", code: blockText };
  const indent = open[1].length;
  const marker = open[2];
  const body: string[] = [];
  for (let k = i + 1; k < lines.length; k++) {
    const l = lines[k];
    const close = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(l);
    if (close && close[2][0] === marker[0] && close[2].length >= marker.length) break;
    body.push(indent ? l.replace(new RegExp(`^ {0,${indent}}`), "") : l);
  }
  // drop trailing blank lines that belong to the gap after an unclosed fence
  while (body.length && !body[body.length - 1].trim() && body.length > 1) body.pop();
  return { info: open[3].trim(), code: body.join("\n") };
}

/** All artifact candidates among the top-level fences of a finished message. */
export function detectArtifacts(content: string): ArtifactCandidate[] {
  if (!content || (!content.includes("```") && !content.includes("~~~"))) return [];
  const { blocks } = splitMarkdown(content, { final: true });
  const out: ArtifactCandidate[] = [];
  let index = 0;
  for (const b of blocks) {
    if (b.kind !== "fence") continue;
    const { info, code } = fenceBody(b.text);
    const c = fenceCandidate(b.lang, info, code);
    if (c) out.push({ ...c, index, content: code });
    index++;
  }
  return out;
}

/** Index of all artifact versions by versionKey (memoized per artifact map identity). */
const indexMemo = new WeakMap<Record<string, Artifact>, Map<string, { id: string; version: number }>>();
export function artifactIndex(byId: Record<string, Artifact>): Map<string, { id: string; version: number }> {
  let idx = indexMemo.get(byId);
  if (idx) return idx;
  idx = new Map();
  for (const a of Object.values(byId)) {
    a.versions.forEach((v, i) => {
      idx!.set(versionKey(v.msgId, v.language, v.content), { id: a.id, version: i });
    });
  }
  indexMemo.set(byId, idx);
  return idx;
}

export interface UpsertPlan {
  /** artifact to write (new or with an appended version) */
  artifact: Artifact;
  created: boolean;
  version: number;
}

/**
 * Decide how a candidate enters the store: existing version → nothing; an explicit title matching an
 * artifact of the same conversation and type → new version of it; otherwise a new artifact.
 */
export function planUpsert(
  byId: Record<string, Artifact>,
  convId: string,
  msgId: string,
  c: Omit<ArtifactCandidate, "index">,
  now: number,
): UpsertPlan | { existing: { id: string; version: number } } {
  const key = versionKey(msgId, c.language, c.content);
  const hit = artifactIndex(byId).get(key);
  if (hit) return { existing: hit };
  const version = { content: c.content, language: c.language, msgId, createdAt: now };
  if (c.explicitTitle) {
    let best: Artifact | null = null;
    for (const a of Object.values(byId)) {
      if (a.convId !== convId || a.type !== c.type || a.title !== c.title) continue;
      if (!best || a.updatedAt > best.updatedAt) best = a;
    }
    if (best) {
      const artifact: Artifact = { ...best, versions: [...best.versions, version], updatedAt: now };
      return { artifact, created: false, version: artifact.versions.length - 1 };
    }
  }
  const artifact: Artifact = {
    id: artifactIdFor(msgId, c.language, c.content),
    convId,
    title: c.title,
    type: c.type,
    versions: [version],
    createdAt: now,
    updatedAt: now,
  };
  return { artifact, created: true, version: 0 };
}
