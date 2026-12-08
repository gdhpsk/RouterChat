// Line diffs (P01, pure). lineDiff/diffStats are a port of v0.3 agent.ts; parseUnifiedDiff reads `git diff` output.
import type { DiffLine } from "./types";

const gapText = (n: number) => `${n} unchanged line${n > 1 ? "s" : ""}`;

/** Line diff: common prefix/suffix trimmed, then an LCS on the changed middle (bounded). */
export function lineDiff(before: string, after: string, context = 3): DiffLine[] {
  if (before === "") {
    // new file: everything is an addition (ignore the empty line after a trailing newline)
    const lines = after.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    return lines.map((t, i) => ({ type: "add" as const, text: t, b: i + 1 }));
  }
  const A = before.replace(/\r\n/g, "\n").split("\n");
  const B = after.replace(/\r\n/g, "\n").split("\n");
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a = A.slice(pre, A.length - suf);
  const b = B.slice(pre, B.length - suf);
  const mid: DiffLine[] = [];
  if (a.length * b.length <= 250_000) {
    const n = a.length;
    const m = b.length;
    const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        mid.push({ type: "ctx", text: a[i], a: pre + i + 1, b: pre + j + 1 });
        i++;
        j++;
      } else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) {
        // removals before additions, like a normal unified diff
        mid.push({ type: "del", text: a[i], a: pre + i + 1 });
        i++;
      } else {
        mid.push({ type: "add", text: b[j], b: pre + j + 1 });
        j++;
      }
    }
  } else {
    a.forEach((t, i) => mid.push({ type: "del", text: t, a: pre + i + 1 }));
    b.forEach((t, j) => mid.push({ type: "add", text: t, b: pre + j + 1 }));
  }
  const full: DiffLine[] = [
    ...A.slice(0, pre).map((t, i) => ({ type: "ctx" as const, text: t, a: i + 1, b: i + 1 })),
    ...mid,
    ...A.slice(A.length - suf).map((t, i) => ({ type: "ctx" as const, text: t, a: A.length - suf + i + 1, b: B.length - suf + i + 1 })),
  ];
  // collapse unchanged runs beyond `context` lines from a change
  const keep = full.map(() => false);
  full.forEach((l, i) => {
    if (l.type !== "ctx") for (let k = Math.max(0, i - context); k <= Math.min(full.length - 1, i + context); k++) keep[k] = true;
  });
  const out: DiffLine[] = [];
  let skipped = 0;
  full.forEach((l, i) => {
    if (keep[i]) {
      if (skipped) out.push({ type: "gap", text: gapText(skipped) });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped && out.length) out.push({ type: "gap", text: gapText(skipped) });
  return out;
}

export function diffStats(d: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of d) {
    if (l.type === "add") added++;
    else if (l.type === "del") removed++;
  }
  return { added, removed };
}

/** Cap a diff for storage/display (≤ `max` lines; a trailing gap row says how many were cut). */
export function capHunks(d: DiffLine[], max = 600): DiffLine[] {
  if (d.length <= max) return d;
  const out = d.slice(0, max - 1);
  out.push({ type: "gap", text: `${d.length - (max - 1)} more diff lines not shown` });
  return out;
}

function stripPrefix(p: string): string {
  let s = p.trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  if (s.startsWith("a/") || s.startsWith("b/")) s = s.slice(2);
  return s;
}

/** Parse unified diff text (one or many files) into display hunks. */
export function parseUnifiedDiff(text: string): { path: string; hunks: DiffLine[]; added: number; removed: number }[] {
  const out: { path: string; hunks: DiffLine[]; added: number; removed: number }[] = [];
  let cur: { path: string; hunks: DiffLine[]; added: number; removed: number } | null = null;
  let a = 0;
  let b = 0;
  let inHunk = false;
  let oldPath = "";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = (path: string) => {
    cur = { path, hunks: [], added: 0, removed: 0 };
    out.push(cur);
    inHunk = false;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(line);
      start(m ? m[2] : line.slice(11));
      oldPath = m ? m[1] : "";
      continue;
    }
    if (!inHunk && line.startsWith("--- ")) {
      oldPath = line.slice(4) === "/dev/null" ? "" : stripPrefix(line.slice(4));
      if (!cur) start(oldPath);
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      const p = line.slice(4);
      const path = p.trim() === "/dev/null" ? oldPath : stripPrefix(p);
      if (!cur) start(path);
      else (cur as { path: string }).path = path || (cur as { path: string }).path;
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (h) {
      if (!cur) start(oldPath || "");
      const c = cur as unknown as { hunks: DiffLine[] };
      a = parseInt(h[1], 10);
      b = parseInt(h[3], 10);
      const label = h[5].trim();
      if (c.hunks.length || a > 1 || b > 1) c.hunks.push({ type: "gap", text: label ? `@@ ${label}` : `@@ line ${b}` });
      inHunk = true;
      continue;
    }
    if (!cur) continue;
    const c = cur as unknown as { hunks: DiffLine[]; added: number; removed: number };
    if (!inHunk) continue;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    if (line.startsWith("+")) {
      c.hunks.push({ type: "add", text: line.slice(1), b: b++ });
      c.added++;
    } else if (line.startsWith("-")) {
      c.hunks.push({ type: "del", text: line.slice(1), a: a++ });
      c.removed++;
    } else if (line.startsWith(" ") || line === "") {
      c.hunks.push({ type: "ctx", text: line.slice(1), a: a++, b: b++ });
    } else {
      inHunk = false;
    }
  }
  // drop the trailing empty context line produced by a final newline
  const lastFile = out[out.length - 1];
  if (lastFile && text.endsWith("\n")) {
    const last = lastFile.hunks[lastFile.hunks.length - 1];
    if (last && last.type === "ctx" && last.text === "") lastFile.hunks.pop();
  }
  return out;
}
