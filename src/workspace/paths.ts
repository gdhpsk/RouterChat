// Path helpers for the workspace panes (pure). Windows first: comparisons are case-insensitive and both separators
// are accepted; display paths keep the root's own separator.

/** "C:\x", "\\server\share", "/x" */
export function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || /^[\\/]{2}/.test(p) || p.startsWith("/");
}

/** forward slashes, no "./" prefix, no trailing slash ("." stays ".") */
export function normRel(p: string): string {
  let s = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/\/+$/, "");
  return s === "" ? "." : s;
}

function normAbs(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** same folder/file regardless of case, separators and trailing separators */
export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normAbs(a) === normAbs(b);
}

/** case-insensitive key for maps keyed by a root */
export function rootKey(root: string): string {
  return normAbs(root);
}

function sepOf(root: string): string {
  return root.includes("\\") || /^[a-zA-Z]:/.test(root) ? "\\" : "/";
}

/** absolute path of a workspace-relative path (absolute input is returned unchanged) */
export function joinPath(root: string, rel: string): string {
  if (isAbsolutePath(rel)) return rel;
  const r = normRel(rel);
  const base = root.replace(/[\\/]+$/, "");
  if (r === ".") return root;
  const sep = sepOf(root);
  return base + sep + r.replace(/\//g, sep);
}

/** workspace-relative path (forward slashes) of an absolute or relative path; null when it is outside the root */
export function toRel(root: string, p: string): string | null {
  if (!isAbsolutePath(p)) {
    const r = normRel(p);
    return r.startsWith("../") || r === ".." ? null : r;
  }
  const base = normAbs(root);
  const full = normAbs(p);
  if (full === base) return ".";
  if (!full.startsWith(base + "/")) return null;
  // keep the original casing of the tail
  const tail = p.replace(/\\/g, "/").replace(/\/+$/, "").slice(base.length + 1);
  return normRel(tail);
}

/** last segment */
export function baseName(p: string): string {
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  return i >= 0 ? t.slice(i + 1) || t : t;
}

/** parent of a relative path ("a/b/c" → "a/b", "a" → ".") */
export function parentRel(rel: string): string {
  const r = normRel(rel);
  const i = r.lastIndexOf("/");
  return i < 0 ? "." : r.slice(0, i);
}

/** every ancestor folder of a relative path, outermost first, without "." ("a/b/c.ts" → ["a", "a/b"]) */
export function ancestorsOf(rel: string): string[] {
  const parts = normRel(rel).split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** display form with backslashes (Windows) for a relative path */
export function displayRel(rel: string, root?: string): string {
  return root && sepOf(root) === "\\" ? rel.replace(/\//g, "\\") : rel;
}

/**
 * Maps a git path (relative to the repository top `gitRoot`, forward slashes) to a path relative to the workspace root.
 * The workspace may be the repository itself or a folder inside it. Returns null for paths outside the workspace.
 */
export function gitPathToWorkspace(gitRoot: string | null, wsRoot: string, gitPath: string): string | null {
  if (!gitRoot) return normRel(gitPath);
  if (samePath(gitRoot, wsRoot)) return normRel(gitPath);
  const prefix = toRel(gitRoot, wsRoot);
  if (prefix === null) return null;
  if (prefix === ".") return normRel(gitPath);
  const g = normRel(gitPath);
  const lp = prefix.toLowerCase() + "/";
  return g.toLowerCase().startsWith(lp) ? g.slice(lp.length) : null;
}

/** inverse of gitPathToWorkspace: workspace-relative → repository-relative */
export function workspaceToGitPath(gitRoot: string | null, wsRoot: string, rel: string): string {
  if (!gitRoot || samePath(gitRoot, wsRoot)) return normRel(rel);
  const prefix = toRel(gitRoot, wsRoot);
  if (!prefix || prefix === ".") return normRel(rel);
  return `${prefix}/${normRel(rel)}`;
}
