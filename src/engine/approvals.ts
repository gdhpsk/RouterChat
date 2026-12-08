// Approval queue (§3.4): PendingApproval with previews (command, diff, outside paths, computer action, JSON),
// decide(), always-allow keys, cancellation on stop.
import type { ApprovalPreview, ApprovalRisk, ApprovalSource, Conversation, Decision, PendingApproval } from "../core/types";
import { capHunks, diffStats, lineDiff } from "../core/diff";
import { describeComputerAction, toolRisk, toolTitle } from "../core/toolinfo";
import { addApproval, patchRun, removeApproval, updateConversation } from "../state/actions";
import { runStore } from "../state/stores";
import { applyEdits, normalizeEdits } from "./tools/local";
import type { McpToolRef } from "./tools/mcp";
import type { Runtime } from "./runtime";

const MAX_ARGS = 16 * 1024;
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

export function clip(s: string, max = MAX_ARGS): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export function approvalTitle(name: string, args: Record<string, unknown>, mcp?: McpToolRef): string {
  if (name === "run_command") return `Run command: ${String(args.command ?? "").trim()}`;
  const t = toolTitle(name, args, mcp ? { serverName: mcp.server.name, toolTitle: mcp.tool.title ?? mcp.tool.annotations?.title } : undefined);
  return t.target ? `${t.verb}: ${t.target}` : t.verb;
}

interface FilePreviewOut {
  kind: string;
  text?: string | null;
  truncated?: boolean;
}

async function readCurrent(rt: Runtime, root: string, path: string): Promise<string | null> {
  try {
    const p = await rt.call<FilePreviewOut>("file_preview", { root, path, maxBytes: PREVIEW_MAX_BYTES, pages: null });
    if (p?.kind === "text" && typeof p.text === "string" && !p.truncated) return p.text;
    return null; // binary, document or too large: no diff
  } catch {
    return ""; // the file doesn't exist yet
  }
}

/** Builds the approval preview for a call. Never throws. */
export async function buildPreview(rt: Runtime, conv: Conversation, name: string, args: Record<string, unknown>, outside: string[]): Promise<ApprovalPreview | undefined> {
  try {
    const root = conv.workspace;
    if (name === "run_command") return { kind: "command", command: String(args.command ?? ""), cwd: typeof args.cwd === "string" && args.cwd ? args.cwd : undefined };
    if (name === "computer") return { kind: "computer", description: describeComputerAction(args) };
    if ((name === "write_file" || name === "edit_file") && root && typeof args.path === "string") {
      const before = await readCurrent(rt, root, args.path);
      if (before !== null) {
        const after = name === "write_file" ? String(args.content ?? "") : applyEdits(before, normalizeEdits(args));
        if (after !== null) {
          const full = lineDiff(before, after);
          const st = diffStats(full);
          return { kind: "diff", path: args.path, hunks: capHunks(full, 600), added: st.added, removed: st.removed };
        }
      }
    }
    if (outside.length) return { kind: "paths", paths: outside };
    if (name === "delete_path" || name === "make_directory") return { kind: "paths", paths: [String(args.path ?? "")] };
    if (name === "move_path") return { kind: "paths", paths: [String(args.from ?? ""), String(args.to ?? "")] };
    return { kind: "json", json: clip(JSON.stringify(args, null, 2)) };
  } catch {
    return undefined;
  }
}

export interface ApprovalAsk {
  convId: string;
  msgId: string;
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  rawArgs: string;
  source: ApprovalSource;
  reason: string;
  outside: string[];
  preview?: ApprovalPreview;
  canAlways: boolean;
  alwaysKey: string;
  mcp?: McpToolRef;
  risk?: ApprovalRisk;
}

/**
 * Adds a PendingApproval and waits for decide() (or "cancelled" when the run stops). Sets the run to "waiting"
 * while pending and back to "running" after.
 */
export function requestApproval(rt: Runtime, ask: ApprovalAsk, signal: AbortSignal): Promise<Decision | "cancelled"> {
  const approval: PendingApproval = {
    callId: ask.callId,
    convId: ask.convId,
    msgId: ask.msgId,
    toolName: ask.toolName,
    source: ask.source,
    title: approvalTitle(ask.toolName, ask.args, ask.mcp),
    reason: ask.reason,
    risk: ask.risk ?? toolRisk(ask.toolName, ask.args),
    outside: ask.outside,
    args: clip(ask.rawArgs || "{}"),
    canAlways: ask.canAlways,
    alwaysKey: ask.alwaysKey,
    createdAt: rt.now(),
  };
  if (ask.preview) approval.preview = ask.preview;
  return new Promise<Decision | "cancelled">((resolve) => {
    let settled = false;
    const finish = (d: Decision | "cancelled", by: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      rt.pending.delete(ask.callId);
      removeApproval(ask.callId);
      const st = runStore.get();
      const stillWaiting =
        Object.values(st.approvals).some((a) => a.convId === ask.convId) ||
        Object.values(st.questions ?? {}).some((q) => q.convId === ask.convId);
      if (!stillWaiting) patchRun(ask.convId, { status: "running" });
      rt.emit({ type: "approval:remove", convId: ask.convId, callId: ask.callId, outcome: d, by });
      if (d === "always" && ask.canAlways && ask.alwaysKey) {
        updateConversation(ask.convId, (c) => ((c.alwaysAllow ?? []).includes(ask.alwaysKey) ? c : { ...c, alwaysAllow: [...(c.alwaysAllow ?? []), ask.alwaysKey] }), { touch: false });
      }
      resolve(d);
    };
    const onAbort = () => finish("cancelled", "stop");
    if (signal.aborted) return finish("cancelled", "stop");
    signal.addEventListener("abort", onAbort, { once: true });
    rt.pending.set(ask.callId, { convId: ask.convId, resolve: finish });
    addApproval(approval);
    patchRun(ask.convId, { status: "waiting", activity: approval.title });
    rt.emit({ type: "approval:add", approval });
  });
}

/** false when the call is no longer pending. "always" falls back to "once" when always-allow isn't offered. */
export function decide(rt: Runtime, callId: string, decision: Decision, by = "desktop"): boolean {
  const p = rt.pending.get(callId);
  if (!p) return false;
  let d = decision;
  if (d === "always" && !runStore.get().approvals[callId]?.canAlways) d = "once";
  p.resolve(d, by);
  return true;
}

export function cancelApprovals(rt: Runtime, convId: string, by = "stop"): void {
  for (const [, p] of [...rt.pending]) if (p.convId === convId) p.resolve("cancelled", by);
}
