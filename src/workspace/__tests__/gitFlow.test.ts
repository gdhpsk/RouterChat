import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscardResult, GitStatus } from "../../core/rust";

/* fake Tauri `call`: an in-memory working tree with tracked and untracked files and a backup folder */
const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let tree: Record<string, string> = {};
let backups: Record<string, Record<string, string>> = {};
let failDiscard = false;

function fakeCall(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  calls.push({ cmd, args });
  switch (cmd) {
    case "git_discard": {
      if (failDiscard) return Promise.reject(new Error("fatal: not a git repository"));
      const paths = args.paths as string[];
      const reverted: string[] = [];
      const moved: string[] = [];
      const dir = `C:\\Users\\me\\AppData\\Roaming\\dev.routerchat.desktop\\discarded\\20261206-101500`;
      for (const p of paths) {
        if (p.startsWith("new/")) {
          (backups[dir] ??= {})[p] = tree[p];
          delete tree[p];
          moved.push(p);
        } else {
          tree[p] = "HEAD version";
          reverted.push(p);
        }
      }
      const r: DiscardResult = { reverted, moved, backupDir: moved.length ? dir : null };
      return Promise.resolve(r);
    }
    case "git_restore_discarded": {
      const dir = args.backupDir as string;
      const files = backups[dir];
      if (!files) return Promise.reject(new Error("backup folder not found"));
      const conflicts = Object.keys(files).filter((p) => p in tree);
      if (conflicts.length) return Promise.reject(new Error(`these files exist again: ${conflicts.join(", ")}`));
      Object.assign(tree, files);
      delete backups[dir];
      return Promise.resolve(Object.keys(files));
    }
    case "file_index_invalidate":
      return Promise.resolve(null);
    default:
      return Promise.reject(new Error(`unexpected command ${cmd}`));
  }
}

vi.mock("../../core/tauri", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../core/tauri")>();
  return { ...real, isTauri: () => true, call: (cmd: string, args?: Record<string, unknown>) => fakeCall(cmd, args) };
});

const { discardWithUndo, restoreDiscarded, discardSummary, discardMessage, groupGitFiles, gitDecorations, cleanCommitMessage, commitPrompt, COMMIT_DIFF_LIMIT } = await import("../gitFlow");

type ToastArg = { text: string; tone?: string; action?: { label: string; run: () => void }; durationMs?: number };

function ui(answer = true) {
  const toasts: ToastArg[] = [];
  const confirms: { title: string; message: string }[] = [];
  let changed = 0;
  return {
    toasts,
    confirms,
    get changed() {
      return changed;
    },
    api: {
      confirm: async (o: { title: string; message: string }) => {
        confirms.push(o);
        return answer;
      },
      toast: (o: ToastArg) => void toasts.push(o),
      changed: () => void changed++,
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  tree = { "src/a.ts": "edited", "new/b.ts": "untracked 1", "new/c.ts": "untracked 2" };
  backups = {};
  failDiscard = false;
});

describe("discard → restore flow", () => {
  it("confirms with the file list, discards, and offers Undo that restores the backup", async () => {
    const u = ui();
    const r = await discardWithUndo("C:\\repo", ["src/a.ts", "new/b.ts", "new/c.ts"], u.api);
    expect(u.confirms[0].title).toBe("Discard changes to 3 files?");
    expect(u.confirms[0].message).toContain("• new/b.ts");
    expect(r?.moved).toEqual(["new/b.ts", "new/c.ts"]);
    expect(tree).toEqual({ "src/a.ts": "HEAD version" });
    expect(calls.map((c) => c.cmd)).toEqual(["git_discard", "file_index_invalidate"]);
    expect(calls[0].args).toEqual({ root: "C:\\repo", paths: ["src/a.ts", "new/b.ts", "new/c.ts"] });
    expect(u.changed).toBe(1);

    const t = u.toasts[0];
    expect(t.text).toBe("Moved 2 untracked files to backup · reverted 1 file");
    expect(t.action?.label).toBe("Undo");

    t.action?.run();
    await flush();
    expect(calls.find((c) => c.cmd === "git_restore_discarded")?.args).toEqual({ root: "C:\\repo", backupDir: r?.backupDir });
    expect(tree["new/b.ts"]).toBe("untracked 1");
    expect(tree["new/c.ts"]).toBe("untracked 2");
    expect(u.toasts[1]).toMatchObject({ text: "Restored 2 files", tone: "ok" });
    expect(u.changed).toBe(2);
  });

  it("reports restore conflicts instead of overwriting", async () => {
    const u = ui();
    const r = await discardWithUndo("C:\\repo", ["new/b.ts"], u.api);
    tree["new/b.ts"] = "created again";
    const restored = await restoreDiscarded("C:\\repo", r?.backupDir ?? "", u.api);
    expect(restored).toBeNull();
    expect(tree["new/b.ts"]).toBe("created again");
    expect(u.toasts[1].tone).toBe("danger");
    expect(u.toasts[1].text).toContain("new/b.ts");
  });

  it("does nothing when the user cancels", async () => {
    const u = ui(false);
    expect(await discardWithUndo("C:\\repo", ["src/a.ts"], u.api)).toBeNull();
    expect(calls).toHaveLength(0);
    expect(tree["src/a.ts"]).toBe("edited");
  });

  it("tracked-only discards get a plain confirmation toast without Undo", async () => {
    const u = ui();
    await discardWithUndo("C:\\repo", ["src/a.ts"], u.api);
    expect(u.confirms[0].title).toBe("Discard changes to src/a.ts?");
    expect(u.toasts[0]).toMatchObject({ text: "Reverted 1 file", tone: "ok" });
    expect(u.toasts[0].action).toBeUndefined();
  });

  it("shows git errors", async () => {
    failDiscard = true;
    const u = ui();
    expect(await discardWithUndo("C:\\repo", ["src/a.ts"], u.api)).toBeNull();
    expect(u.toasts[0]).toMatchObject({ tone: "danger" });
    expect(u.toasts[0].text).toContain("not a git repository");
  });

  it("summaries and long lists", () => {
    expect(discardSummary({ reverted: [], moved: ["a"], backupDir: "x" })).toBe("Moved 1 untracked file to backup");
    expect(discardSummary({ reverted: [], moved: [], backupDir: null })).toBe("Nothing to discard");
    const msg = discardMessage(Array.from({ length: 20 }, (_, i) => `f${i}`));
    expect(msg).toContain("…and 8 more");
  });
});

describe("git grouping", () => {
  const status: GitStatus = {
    gitAvailable: true,
    isRepo: true,
    root: "C:/repo",
    branch: "main",
    upstream: "origin/main",
    ahead: 1,
    behind: 0,
    files: [
      { path: "web/src/a.ts", origPath: null, index: "M", worktree: "M", staged: true, unstaged: true, untracked: false, conflicted: false, added: 3, removed: 1 },
      { path: "web/new.ts", origPath: null, index: ".", worktree: ".", staged: false, unstaged: false, untracked: true, conflicted: false, added: null, removed: null },
      { path: "api/x.ts", origPath: null, index: "A", worktree: ".", staged: true, unstaged: false, untracked: false, conflicted: false, added: 5, removed: 0 },
      { path: "web/c.ts", origPath: null, index: "U", worktree: "U", staged: false, unstaged: true, untracked: false, conflicted: true, added: null, removed: null },
    ],
  };

  it("splits staged and unstaged (a partly staged file is in both) and maps workspace paths", () => {
    const g = groupGitFiles(status, "C:\\repo\\web");
    expect(g.staged.map((r) => [r.file.path, r.letter, r.rel])).toEqual([
      ["api/x.ts", "A", null],
      ["web/src/a.ts", "M", "src/a.ts"],
    ]);
    expect(g.changes.map((r) => [r.file.path, r.letter])).toEqual([
      ["web/c.ts", "U"],
      ["web/new.ts", "?"],
      ["web/src/a.ts", "M"],
    ]);
    expect(groupGitFiles({ ...status, isRepo: false }, "C:\\repo")).toEqual({ staged: [], changes: [] });
  });

  it("decorates tree paths and their folders", () => {
    const d = gitDecorations(status, "C:\\repo\\web");
    expect(d.files.get("src/a.ts")).toBe("M");
    expect(d.files.get("new.ts")).toBe("?");
    expect(d.files.has("api/x.ts")).toBe(false);
    expect(d.dirs.has("src")).toBe(true);
  });
});

describe("commit message helpers", () => {
  it("cleans model output", () => {
    expect(cleanCommitMessage("```\nFix reconnect loop.\n\nRetry once before failing\n```")).toBe("Fix reconnect loop\n\nRetry once before failing");
    expect(cleanCommitMessage('Commit message: "Add tests."')).toBe("Add tests");
    expect(cleanCommitMessage("Update docs\n\n\n\n- more")).toBe("Update docs\n\n- more");
  });
  it("caps the staged diff", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `+line ${i}`).join("\n");
    const p = commitPrompt(big, false);
    expect(p.length).toBeLessThan(COMMIT_DIFF_LIMIT + 200);
    expect(p).toContain("truncated");
    expect(commitPrompt("+a", false)).not.toContain("truncated");
  });
});
