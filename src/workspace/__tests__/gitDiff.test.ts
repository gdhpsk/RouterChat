import { describe, expect, it } from "vitest";
import fixture from "./fixtures/git-diff.diff?raw";
import { parseUnifiedDiff } from "../../core/diff";
import type { DiffLine } from "../../core/types";

/** hunk body lines of each file in raw unified diff text (what parseUnifiedDiff must reproduce) */
function rawBodies(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let cur: string[] | null = null;
  let inHunk = false;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = [];
      inHunk = false;
      const m = / b\/(.+)$/.exec(line);
      out.set(m ? m[1] : line, cur);
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!cur || !inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) cur.push(line);
  }
  return out;
}

/** DiffLine[] back to unified body lines */
function toBody(lines: DiffLine[]): string[] {
  return lines.filter((l) => l.type !== "gap").map((l) => (l.type === "add" ? "+" : l.type === "del" ? "-" : " ") + l.text);
}

describe("unified diff parsing (git_diff fixture)", () => {
  const files = parseUnifiedDiff(fixture);

  it("finds every file with its path", () => {
    expect(files.map((f) => f.path)).toEqual(["src/mcp.ts", "README.md", "old.txt", "docs/a b.md"]);
  });

  it("round-trips the hunk bodies", () => {
    const raw = rawBodies(fixture);
    for (const f of files) expect(toBody(f.hunks)).toEqual(raw.get(f.path));
  });

  it("counts additions and removals", () => {
    const counts = Object.fromEntries(files.map((f) => [f.path, [f.added, f.removed]]));
    expect(counts).toEqual({ "src/mcp.ts": [5, 2], "README.md": [3, 0], "old.txt": [0, 2], "docs/a b.md": [1, 1] });
  });

  it("numbers lines from the hunk headers and marks later hunks with a gap row", () => {
    const mcp = files[0].hunks;
    const firstAdd = mcp.find((l) => l.type === "add");
    expect(firstAdd).toMatchObject({ text: 'import { listen } from "@tauri-apps/api/event";', b: 2 });
    const gaps = mcp.filter((l) => l.type === "gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0].text).toContain("export async function connect");
    const thrown = mcp.find((l) => l.type === "del" && l.text.includes("not connected"));
    expect(thrown?.a).toBe(42);
    const readme = files[1].hunks;
    expect(readme.map((l) => l.b)).toEqual([1, 2, 3]);
  });

  it("ignores 'No newline at end of file' markers", () => {
    const last = files[3].hunks;
    expect(last.some((l) => l.text.includes("No newline"))).toBe(false);
  });
});
