// Derived values (pure, memoized). Hook forms live in hooks.ts.
import type { ConvMode, Conversation, Settings } from "../core/types";
import { folderName } from "../core/format";
import { convStore, runStore, type ConvState, type LibraryState, type RunStoreState } from "./stores";

export interface SidebarGroup {
  id: string;
  kind: "project" | "pinned" | "date" | "workspace" | "archived";
  title: string;
  subtitle?: string;
  convIds: string[];
  collapsible: boolean;
  workspacePath?: string;
  projectId?: string;
}

export type ConvStatus = "idle" | "running" | "needs-you" | "unread" | "error";

const byUpdated = (a: Conversation, b: Conversation) => b.updatedAt - a.updatedAt;
const wsKey = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();

function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Date bucket for the Chat view: today, yesterday, previous 7 days, then by month. */
export function dateBucket(ts: number, now = Date.now()): { id: string; title: string } {
  const today = startOfDay(now);
  if (ts >= today) return { id: "today", title: "Today" };
  if (ts >= today - 86_400_000) return { id: "yesterday", title: "Yesterday" };
  if (ts >= today - 7 * 86_400_000) return { id: "week", title: "Previous 7 days" };
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return {
    id: `m-${d.getFullYear()}-${d.getMonth() + 1}`,
    title: d.toLocaleDateString([], sameYear ? { month: "long" } : { month: "long", year: "numeric" }),
  };
}

let memo: { args: unknown[]; result: SidebarGroup[] } | null = null;

/** Sidebar groups for a view (§2.3). Memoized on argument identity. `opts.tag` filters by tag. */
export function selectSidebarGroups(
  view: ConvMode,
  convs: ConvState,
  settings: Settings,
  lib: LibraryState,
  runs: RunStoreState,
  opts: { showArchived: boolean; tag?: string | null; now?: number },
): SidebarGroup[] {
  const args = [view, convs, settings, lib, runs, opts.showArchived, opts.tag ?? null];
  if (memo && memo.args.length === args.length && memo.args.every((a, i) => Object.is(a, args[i]))) return memo.result;
  const now = opts.now ?? Date.now();
  const tag = opts.tag ? opts.tag.toLowerCase() : null;
  const list = Object.values(convs.byId).filter((c) => c.mode === view && (!tag || (c.tags ?? []).some((t) => t.toLowerCase() === tag)));
  const active = list.filter((c) => !c.archived).sort(byUpdated);
  const groups: SidebarGroup[] = [];
  if (view === "chat") {
    const projects = Object.values(lib.projects)
      .filter((p) => !p.archived)
      .sort((a, b) => a.name.localeCompare(b.name));
    const inProject = new Set<string>();
    for (const p of projects) {
      const ids = active.filter((c) => c.projectId === p.id).map((c) => c.id);
      for (const id of ids) inProject.add(id);
      groups.push({ id: `project:${p.id}`, kind: "project", title: `${p.emoji ? p.emoji + " " : ""}${p.name}`, convIds: ids, collapsible: true, projectId: p.id });
    }
    const rest = active.filter((c) => !inProject.has(c.id));
    const pinned = rest.filter((c) => c.pinned);
    if (pinned.length) groups.push({ id: "pinned", kind: "pinned", title: "Pinned", convIds: pinned.map((c) => c.id), collapsible: false });
    const byBucket = new Map<string, SidebarGroup>();
    for (const c of rest) {
      if (c.pinned) continue;
      const b = dateBucket(c.updatedAt, now);
      let g = byBucket.get(b.id);
      if (!g) {
        g = { id: `date:${b.id}`, kind: "date", title: b.title, convIds: [], collapsible: false };
        byBucket.set(b.id, g);
        groups.push(g);
      }
      g.convIds.push(c.id);
    }
  } else {
    const known = new Map<string, { path: string; name: string; pinned: boolean; lastUsedAt: number }>();
    for (const w of settings.workspaces) known.set(wsKey(w.path), { path: w.path, name: w.name || folderName(w.path), pinned: !!w.pinned, lastUsedAt: w.lastUsedAt });
    for (const c of active) {
      if (!c.workspace) continue;
      const k = wsKey(c.workspace);
      if (!known.has(k)) known.set(k, { path: c.workspace, name: folderName(c.workspace), pinned: false, lastUsedAt: c.updatedAt });
    }
    const ordered = [...known.entries()].sort((a, b) => (a[1].pinned === b[1].pinned ? b[1].lastUsedAt - a[1].lastUsedAt : a[1].pinned ? -1 : 1));
    for (const [k, w] of ordered) {
      groups.push({
        id: `ws:${k}`,
        kind: "workspace",
        title: w.name,
        subtitle: w.path,
        convIds: active.filter((c) => c.workspace && wsKey(c.workspace) === k).map((c) => c.id),
        collapsible: true,
        workspacePath: w.path,
      });
    }
    const loose = active.filter((c) => !c.workspace);
    if (loose.length) groups.push({ id: "ws:none", kind: "workspace", title: "No folder", convIds: loose.map((c) => c.id), collapsible: true });
  }
  if (opts.showArchived) {
    const archived = list.filter((c) => c.archived).sort(byUpdated);
    groups.push({ id: "archived", kind: "archived", title: "Archived", convIds: archived.map((c) => c.id), collapsible: true });
  }
  memo = { args, result: groups };
  return groups;
}

/** Status from explicit state (pure; used by convStatus and tests). */
export function statusOf(conv: Conversation | undefined, runs: RunStoreState, convId: string): ConvStatus {
  for (const k in runs.approvals) if (runs.approvals[k].convId === convId) return "needs-you";
  if (runs.questions) {
    for (const k in runs.questions) if (runs.questions[k].convId === convId) return "needs-you";
  }
  if (conv?.plan?.status === "pending") return "needs-you";
  const run = runs.runs[convId];
  if (run && (run.status === "running" || run.status === "waiting")) return "running";
  if (run?.status === "error") return "error";
  if (conv?.unread) return "unread";
  if (!run && conv?.lastError) return "error";
  return "idle";
}

/** non-reactive read from runStore + convStore (needs-you = pending approval or plan.status "pending") */
export function convStatus(convId: string): ConvStatus {
  return statusOf(convStore.get().byId[convId], runStore.get(), convId);
}

let countsMemo: { convs: ConvState; runs: RunStoreState; result: Record<ConvMode, number> } | null = null;

export function needsYouCounts(): Record<ConvMode, number> {
  const convs = convStore.get();
  const runs = runStore.get();
  if (countsMemo && countsMemo.convs === convs && countsMemo.runs === runs) return countsMemo.result;
  const result: Record<ConvMode, number> = { chat: 0, workspace: 0 };
  const seen = new Set<string>();
  for (const k in runs.approvals) {
    const id = runs.approvals[k].convId;
    if (seen.has(id)) continue;
    seen.add(id);
    const c = convs.byId[id];
    if (c) result[c.mode]++;
  }
  if (runs.questions) {
    for (const k in runs.questions) {
      const id = runs.questions[k].convId;
      if (seen.has(id)) continue;
      seen.add(id);
      const c = convs.byId[id];
      if (c) result[c.mode]++;
    }
  }
  for (const id in convs.byId) {
    const c = convs.byId[id];
    if (!seen.has(id) && c.plan?.status === "pending") {
      seen.add(id);
      result[c.mode]++;
    }
  }
  countsMemo = { convs, runs, result };
  return result;
}
