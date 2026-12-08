import { describe, expect, it } from "vitest";
import { flattenTree, gitLetter, rowIndexOf, visibleFolders, type DirEntry, type DirNode } from "../tree";
import { ancestorsOf, baseName, gitPathToWorkspace, isAbsolutePath, joinPath, normRel, parentRel, samePath, toRel, workspaceToGitPath } from "../paths";

const f = (path: string, ignored = false): DirEntry => ({ name: baseName(path), path, is_dir: false, size: 10, ignored });
const d = (path: string, ignored = false): DirEntry => ({ name: baseName(path), path, is_dir: true, size: 0, ignored });
const ready = (...entries: DirEntry[]): DirNode => ({ status: "ready", entries });

describe("flattenTree", () => {
  const nodes: Record<string, DirNode> = {
    ".": ready(d("src"), d("node_modules", true), f("README.md"), f(".env", true)),
    src: ready(d("src/core"), f("src/main.ts")),
    "src/core": ready(f("src/core/types.ts")),
  };

  it("emits only the root level when nothing is expanded", () => {
    const rows = flattenTree(nodes, new Set());
    expect(rows.map((r) => (r.kind === "entry" ? r.entry.path : r.kind))).toEqual(["src", "node_modules", "README.md", ".env"]);
    expect(rows.every((r) => r.depth === 0)).toBe(true);
  });

  it("walks expanded folders depth-first with depth and expanded flags", () => {
    const rows = flattenTree(nodes, new Set(["src", "src/core"]));
    expect(rows.map((r) => (r.kind === "entry" ? `${r.depth}:${r.entry.path}` : r.kind))).toEqual([
      "0:src",
      "1:src/core",
      "2:src/core/types.ts",
      "1:src/main.ts",
      "0:node_modules",
      "0:README.md",
      "0:.env",
    ]);
    const src = rows[0];
    expect(src.kind === "entry" && src.expanded).toBe(true);
  });

  it("does not show children of a collapsed folder even when they are loaded", () => {
    const rows = flattenTree(nodes, new Set(["src/core"]));
    expect(rows.some((r) => r.kind === "entry" && r.entry.path === "src/core/types.ts")).toBe(false);
  });

  it("shows loading, error and empty rows for expanded folders", () => {
    const n: Record<string, DirNode> = {
      ".": ready(d("a"), d("b"), d("c")),
      a: { status: "loading" },
      b: { status: "error", error: "Access is denied" },
      c: ready(),
    };
    const rows = flattenTree(n, new Set(["a", "b", "c"]));
    expect(rows.map((r) => r.kind)).toEqual(["entry", "loading", "entry", "error", "entry", "empty"]);
    const a = rows[0];
    expect(a.kind === "entry" && a.loading).toBe(true);
    expect(rows[3].kind === "error" && rows[3].path).toBe("b");
    expect(rows[1].depth).toBe(1);
  });

  it("keeps previous entries visible while a folder reloads", () => {
    const n: Record<string, DirNode> = { ".": { status: "loading", entries: [f("x.ts")] } };
    expect(flattenTree(n, new Set()).map((r) => r.kind)).toEqual(["entry"]);
  });

  it("a missing root listing is a single loading row", () => {
    expect(flattenTree({}, new Set())).toEqual([{ kind: "loading", key: ".\u0000loading", depth: 0 }]);
  });

  it("hides ignored entries on request", () => {
    const rows = flattenTree(nodes, new Set(["src"]), { hideIgnored: true });
    expect(rows.map((r) => (r.kind === "entry" ? r.entry.path : r.kind))).toEqual(["src", "src/core", "src/main.ts", "README.md"]);
  });

  it("caps the number of rows", () => {
    const many = ready(...Array.from({ length: 50 }, (_, i) => f(`f${i}.txt`)));
    expect(flattenTree({ ".": many }, new Set(), { maxRows: 10 })).toHaveLength(10);
  });

  it("finds rows by path case-insensitively and lists visible folders", () => {
    const rows = flattenTree(nodes, new Set(["src", "src/core"]));
    expect(rowIndexOf(rows, "SRC/core/Types.ts")).toBe(2);
    expect(rowIndexOf(rows, "nope")).toBe(-1);
    expect(visibleFolders(nodes, new Set(["src", "src/core"]))).toEqual([".", "src", "src/core"]);
    // a folder expanded under a collapsed parent is not visible
    expect(visibleFolders(nodes, new Set(["src/core"]))).toEqual(["."]);
  });

  it("produces unique keys", () => {
    const rows = flattenTree({ ".": ready(d("a"), d("b")), a: ready(), b: { status: "loading" } }, new Set(["a", "b"]));
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });
});

describe("gitLetter", () => {
  const base = { index: ".", worktree: ".", untracked: false, conflicted: false };
  it("maps porcelain codes", () => {
    expect(gitLetter({ ...base, worktree: "M" })).toBe("M");
    expect(gitLetter({ ...base, index: "A" })).toBe("A");
    expect(gitLetter({ ...base, worktree: "D" })).toBe("D");
    expect(gitLetter({ ...base, index: "R" })).toBe("R");
    expect(gitLetter({ ...base, untracked: true })).toBe("?");
    expect(gitLetter({ ...base, conflicted: true, index: "U", worktree: "U" })).toBe("U");
    expect(gitLetter({ ...base, worktree: "T" })).toBe("M");
  });
});

describe("paths", () => {
  it("joins and relativises Windows paths case-insensitively", () => {
    expect(joinPath("C:\\code\\app", "src/main.ts")).toBe("C:\\code\\app\\src\\main.ts");
    expect(joinPath("C:\\code\\app\\", ".")).toBe("C:\\code\\app\\");
    expect(joinPath("/home/u/app", "a/b")).toBe("/home/u/app/a/b");
    expect(toRel("C:\\Code\\App", "c:\\code\\app\\Src\\Main.ts")).toBe("Src/Main.ts");
    expect(toRel("C:\\code\\app", "C:\\code\\app-other\\x")).toBeNull();
    expect(toRel("C:\\code\\app", "C:\\code\\app")).toBe(".");
    expect(toRel("C:\\code\\app", "..\\x")).toBeNull();
    expect(toRel("C:\\code\\app", ".\\src\\x.ts")).toBe("src/x.ts");
    expect(isAbsolutePath("\\\\server\\share\\x")).toBe(true);
    expect(isAbsolutePath("src/x")).toBe(false);
    expect(samePath("C:\\A\\b\\", "c:/a/B")).toBe(true);
    expect(normRel("./a//b/")).toBe("a/b");
    expect(parentRel("a/b/c")).toBe("a/b");
    expect(parentRel("a")).toBe(".");
    expect(ancestorsOf("a/b/c.ts")).toEqual(["a", "a/b"]);
  });

  it("maps git paths when the workspace is a subfolder of the repository", () => {
    expect(gitPathToWorkspace("C:\\repo", "C:\\repo", "src/a.ts")).toBe("src/a.ts");
    expect(gitPathToWorkspace("C:/repo", "C:\\repo\\packages\\web", "packages/web/src/a.ts")).toBe("src/a.ts");
    expect(gitPathToWorkspace("C:/repo", "C:\\repo\\packages\\web", "packages/api/x.ts")).toBeNull();
    expect(workspaceToGitPath("C:/repo", "C:\\repo\\packages\\web", "src/a.ts")).toBe("packages/web/src/a.ts");
  });
});
