import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitWorktree } from "../../core/rust";

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let worktrees: GitWorktree[] = [];
let failCmd: string | null = null;

function fakeCall(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
  calls.push({ cmd, args });
  if (failCmd === cmd) return Promise.reject(new Error(`failed ${cmd}`));
  switch (cmd) {
    case "git_worktree_list":
      return Promise.resolve([...worktrees]);
    case "git_worktree_add": {
      const branch = args.branch as string;
      const wt: GitWorktree = {
        path: `C:\\repo-wt-${branch.replace(/\//g, "-")}`,
        branch,
        head: "abcdef1234567890",
        isMain: false,
      };
      worktrees.push(wt);
      return Promise.resolve(wt);
    }
    case "git_worktree_remove": {
      const path = args.path as string;
      worktrees = worktrees.filter((w) => w.path !== path);
      return Promise.resolve(null);
    }
    default:
      return Promise.reject(new Error(`unexpected command ${cmd}`));
  }
}

vi.mock("../../core/tauri", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../core/tauri")>();
  return { ...real, isTauri: () => true, call: (cmd: string, args?: Record<string, unknown>) => fakeCall(cmd, args) };
});

const { loadWorktrees, addWorktree, removeWorktree } = await import("../gitFlow");

type ToastArg = { text: string; tone?: string; action?: { label: string; run: () => void }; durationMs?: number };

function makeUi(answer = true) {
  const toasts: ToastArg[] = [];
  const confirms: { title: string; message: string }[] = [];
  return {
    toasts,
    confirms,
    api: {
      confirm: async (o: { title: string; message: string }) => {
        confirms.push(o);
        return answer;
      },
      toast: (o: ToastArg) => void toasts.push(o),
    },
  };
}

beforeEach(() => {
  calls.length = 0;
  failCmd = null;
  worktrees = [
    { path: "C:\\repo", branch: "main", head: "1111111", isMain: true },
    { path: "C:\\repo-feat", branch: "feat/ui", head: "2222222", isMain: false },
  ];
});

describe("git worktree flow", () => {
  it("lists worktrees via git_worktree_list", async () => {
    const list = await loadWorktrees("C:\\repo");
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ branch: "main", isMain: true });
    expect(calls[0]).toEqual({ cmd: "git_worktree_list", args: { root: "C:\\repo" } });
  });

  it("adds a worktree and offers opening a new session right away", async () => {
    const u = makeUi();
    const opened: GitWorktree[] = [];
    const created = await addWorktree("C:\\repo", "  feat/auth  ", true, u.api, (wt) => opened.push(wt));

    expect(created).toMatchObject({ branch: "feat/auth", isMain: false });
    expect(calls[0]).toEqual({
      cmd: "git_worktree_add",
      args: { root: "C:\\repo", branch: "feat/auth", path: null, createBranch: true },
    });
    expect(u.toasts[0]).toMatchObject({ tone: "ok" });
    expect(u.toasts[0].action?.label).toBe("Open session");
    u.toasts[0].action?.run();
    expect(opened).toEqual([created]);
  });

  it("ignores blank branch names and reports add errors", async () => {
    const u = makeUi();
    expect(await addWorktree("C:\\repo", "   ", true, u.api)).toBeNull();
    expect(calls).toHaveLength(0);

    failCmd = "git_worktree_add";
    expect(await addWorktree("C:\\repo", "feat/fail", false, u.api)).toBeNull();
    expect(u.toasts[0]).toMatchObject({ tone: "danger" });
    expect(u.toasts[0].text).toContain("failed git_worktree_add");
  });

  it("confirms and removes a non-main worktree, refusing main or cancelled removal", async () => {
    const main = worktrees[0];
    const feat = worktrees[1];

    const uMain = makeUi(true);
    expect(await removeWorktree("C:\\repo", main, uMain.api)).toBe(false);
    expect(calls).toHaveLength(0);

    const uCancel = makeUi(false);
    expect(await removeWorktree("C:\\repo", feat, uCancel.api)).toBe(false);
    expect(uCancel.confirms).toHaveLength(1);
    expect(calls).toHaveLength(0);

    const uOk = makeUi(true);
    expect(await removeWorktree("C:\\repo", feat, uOk.api)).toBe(true);
    expect(calls[0]).toEqual({
      cmd: "git_worktree_remove",
      args: { root: "C:\\repo", path: "C:\\repo-feat", force: null },
    });
    expect(uOk.toasts[0]).toMatchObject({ tone: "ok" });
    expect(worktrees.map((w) => w.path)).toEqual(["C:\\repo"]);
  });

  it("reports worktree remove errors", async () => {
    failCmd = "git_worktree_remove";
    const u = makeUi(true);
    expect(await removeWorktree("C:\\repo", worktrees[1], u.api)).toBe(false);
    expect(u.toasts[0]).toMatchObject({ tone: "danger" });
    expect(u.toasts[0].text).toContain("failed git_worktree_remove");
  });
});
