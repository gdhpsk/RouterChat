/** Pure helpers for DiffView (unified → split pairing, counts). */
import type { DiffLine } from "../core/types";

export interface SplitRow {
  kind: "ctx" | "change" | "gap";
  left?: DiffLine;
  right?: DiffLine;
}

/** Pair runs of deletions with the following run of additions row by row; context goes on both sides. */
export function toSplitRows(lines: readonly DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.type === "gap") {
      rows.push({ kind: "gap", left: l, right: l });
      i++;
      continue;
    }
    if (l.type === "ctx") {
      rows.push({ kind: "ctx", left: l, right: l });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") dels.push(lines[i++]);
    while (i < lines.length && lines[i].type === "add") adds.push(lines[i++]);
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) rows.push({ kind: "change", left: dels[k], right: adds[k] });
  }
  return rows;
}

export function diffCounts(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.type === "add") added++;
    else if (l.type === "del") removed++;
  }
  return { added, removed };
}
