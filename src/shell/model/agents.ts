// Agents sheet model (§2.3): one row per conversation with a run, a pending approval, a pending question or a pending plan. Pure.
import type { ChatMessage, Conversation, PendingApproval, PendingQuestion, RunState } from "../../core/types";
import { folderName } from "../../core/format";

export type AgentGroupId = "needs-you" | "running" | "paused";

export const AGENT_GROUP_TITLES: Record<AgentGroupId, string> = {
  "needs-you": "Needs you",
  running: "Running",
  paused: "Paused / error",
};

export interface AgentRow {
  convId: string;
  title: string;
  mode: Conversation["mode"];
  /** workspace folder name or project name */
  where?: string;
  status: "needs-you" | "running" | "paused" | "error";
  run?: RunState;
  /** first pending approval of this conversation (oldest) */
  approval?: PendingApproval;
  approvals: number;
  /** first pending question of this conversation (oldest) */
  question?: PendingQuestion;
  questions: number;
  planPending: boolean;
  /** sort key: run start, approval/question time or last update */
  since: number;
}

export interface AgentGroup {
  id: AgentGroupId;
  title: string;
  rows: AgentRow[];
}

export function groupAgents(
  convs: Readonly<Record<string, Conversation>>,
  runs: Readonly<Record<string, RunState>>,
  approvals: Readonly<Record<string, PendingApproval>>,
  projectName?: (id: string) => string | undefined,
  questions?: Readonly<Record<string, PendingQuestion>>,
): AgentGroup[] {
  const byConv = new Map<string, PendingApproval[]>();
  for (const k in approvals) {
    const a = approvals[k];
    const list = byConv.get(a.convId);
    if (list) list.push(a);
    else byConv.set(a.convId, [a]);
  }
  const qByConv = new Map<string, PendingQuestion[]>();
  if (questions) {
    for (const k in questions) {
      const q = questions[k];
      const list = qByConv.get(q.convId);
      if (list) list.push(q);
      else qByConv.set(q.convId, [q]);
    }
  }
  const ids = new Set<string>([...Object.keys(runs), ...byConv.keys(), ...qByConv.keys()]);
  for (const id in convs) if (convs[id].plan?.status === "pending") ids.add(id);
  const groups: Record<AgentGroupId, AgentRow[]> = { "needs-you": [], running: [], paused: [] };
  for (const id of ids) {
    const c = convs[id];
    if (!c) continue;
    const run = runs[id];
    const pend = (byConv.get(id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    const qPend = (qByConv.get(id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    const planPending = c.plan?.status === "pending";
    let status: AgentRow["status"];
    if (pend.length || qPend.length || planPending) status = "needs-you";
    else if (run && (run.status === "running" || run.status === "waiting")) status = "running";
    else if (run?.status === "error") status = "error";
    else if (run?.status === "paused") status = "paused";
    else continue;
    const where = c.mode === "workspace" && c.workspace ? folderName(c.workspace) : c.projectId ? projectName?.(c.projectId) : undefined;
    const row: AgentRow = {
      convId: id,
      title: c.title || "New chat",
      mode: c.mode,
      status,
      approvals: pend.length,
      questions: qPend.length,
      planPending,
      since: run?.startedAt ?? pend[0]?.createdAt ?? qPend[0]?.createdAt ?? c.updatedAt,
    };
    if (where) row.where = where;
    if (run) row.run = run;
    if (pend[0]) row.approval = pend[0];
    if (qPend[0]) row.question = qPend[0];
    const g: AgentGroupId = status === "needs-you" ? "needs-you" : status === "running" ? "running" : "paused";
    groups[g].push(row);
  }
  const out: AgentGroup[] = [];
  for (const id of ["needs-you", "running", "paused"] as AgentGroupId[]) {
    const rows = groups[id].sort((a, b) => (id === "needs-you" ? a.since - b.since : b.since - a.since));
    if (rows.length) out.push({ id, title: AGENT_GROUP_TITLES[id], rows });
  }
  return out;
}

/** cost of a turn so far = sum of its assistant messages' stats.cost; `estimated` when any part was estimated */
export function turnCost(messages: Iterable<ChatMessage>, turnId: string | undefined): { cost: number; estimated: boolean; known: boolean } {
  let cost = 0;
  let estimated = false;
  let known = false;
  if (!turnId) return { cost, estimated, known };
  for (const m of messages) {
    if (m.turnId !== turnId || m.role !== "assistant" || m.stats?.cost === undefined) continue;
    cost += m.stats.cost;
    known = true;
    if (m.stats.costEstimated) estimated = true;
  }
  return { cost, estimated, known };
}

/** conversations that need the user (pending approval, question or plan), oldest request first */
export function needsYouIds(
  convs: Readonly<Record<string, Conversation>>,
  approvals: Readonly<Record<string, PendingApproval>>,
  questions?: Readonly<Record<string, PendingQuestion>>,
): string[] {
  const first = new Map<string, number>();
  for (const k in approvals) {
    const a = approvals[k];
    if (!convs[a.convId]) continue;
    const t = first.get(a.convId);
    if (t === undefined || a.createdAt < t) first.set(a.convId, a.createdAt);
  }
  if (questions) {
    for (const k in questions) {
      const q = questions[k];
      if (!convs[q.convId]) continue;
      const t = first.get(q.convId);
      if (t === undefined || q.createdAt < t) first.set(q.convId, q.createdAt);
    }
  }
  for (const id in convs) {
    const p = convs[id].plan;
    if (p?.status === "pending" && !first.has(id)) first.set(id, p.createdAt);
  }
  return [...first.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}
