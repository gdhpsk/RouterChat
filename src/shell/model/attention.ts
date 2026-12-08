// Attention bar model (§2.5): item ordering, the approval-shortcut focus rule and shared-folder detection. Pure.
import type { AgentMode, Conversation, RunState } from "../../core/types";
import { effectiveAgentMode, isActiveRun, WRITE_MODES, wsKey } from "./common";

export type AttentionKind =
  | "approval"
  | "question"
  | "plan-proposal"
  | "computer"
  | "folder-missing"
  | "connectors"
  | "paused"
  | "budget"
  | "shared-folder"
  | "context"
  | "remote"
  | "queued"
  | "interrupted"
  | "elsewhere"
  | "plan-chip";

/**
 * Display priority, most urgent first. Decisions the run is blocked on come first (approval, question, plan), then the
 * safety strip for computer use, then states that block sending (folder missing, connectors), then warnings,
 * informational rows and finally the passive plan chip.
 */
export const ATTENTION_PRIORITY: readonly AttentionKind[] = [
  "approval",
  "question",
  "plan-proposal",
  "computer",
  "folder-missing",
  "connectors",
  "paused",
  "budget",
  "shared-folder",
  "context",
  "remote",
  "queued",
  "interrupted",
  "elsewhere",
  "plan-chip",
];

const RANK = new Map(ATTENTION_PRIORITY.map((k, i) => [k, i]));

export interface AttentionKeyed {
  kind: AttentionKind;
  key: string;
}

/** stable sort by priority; items of the same kind keep their input order (e.g. queued messages oldest first) */
export function orderAttention<T extends AttentionKeyed>(items: readonly T[]): T[] {
  return items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => (RANK.get(a.it.kind) ?? 99) - (RANK.get(b.it.kind) ?? 99) || a.i - b.i)
    .map((x) => x.it);
}

/** max 2 visible; "+N more" expands (§2.5) */
export function splitVisible<T>(items: readonly T[], expanded: boolean, max = 2): { visible: T[]; hidden: number } {
  if (expanded || items.length <= max) return { visible: [...items], hidden: 0 };
  return { visible: items.slice(0, max), hidden: items.length - max };
}

export type FocusKind = "composer" | "composer-empty" | "messages" | "attention" | "input" | "other";

/**
 * §2.5: approval shortcuts fire only when an approval is visible AND focus is on the attention bar, the message list,
 * document.body, or an EMPTY composer. With text in the composer (or any other input/control) they do nothing.
 */
export function approvalShortcutAllowed(o: { hasApproval: boolean; focus: FocusKind; focusIsBody: boolean }): boolean {
  if (!o.hasApproval) return false;
  switch (o.focus) {
    case "attention":
    case "messages":
    case "composer-empty":
      return true;
    case "other":
      return o.focusIsBody;
    default:
      return false;
  }
}

/**
 * Shared folder (§2.5): another conversation with the same workspace (case-insensitive) is running in a write-capable
 * permission mode. Returns the first such conversation (most recently started run first), or null.
 */
export function findSharedFolderConflict(
  convId: string,
  convs: Readonly<Record<string, Conversation>>,
  runs: Readonly<Record<string, RunState>>,
  defaultAgentMode: AgentMode,
): Conversation | null {
  const me = convs[convId];
  if (!me || me.mode !== "workspace" || !me.workspace) return null;
  const key = wsKey(me.workspace);
  let best: { c: Conversation; t: number } | null = null;
  for (const id in runs) {
    if (id === convId) continue;
    const run = runs[id];
    if (!isActiveRun(run)) continue;
    const c = convs[id];
    if (!c || c.mode !== "workspace" || !c.workspace || wsKey(c.workspace) !== key) continue;
    if (!WRITE_MODES.has(effectiveAgentMode(c, defaultAgentMode))) continue;
    if (!best || run.startedAt > best.t) best = { c, t: run.startedAt };
  }
  return best?.c ?? null;
}

/** context ratio thresholds shared by the title-bar ring and the attention item */
export function contextTone(ratio: number): "neutral" | "warn" | "danger" {
  if (ratio >= 0.95) return "danger";
  if (ratio >= 0.85) return "warn";
  return "neutral";
}

/** "Allow all N" needs a confirmation when any pending call executes commands or touches paths outside the workspace */
export function allowAllNeedsConfirm(approvals: readonly { risk: string; outside: readonly string[] }[]): boolean {
  return approvals.some((a) => a.risk === "exec" || a.outside.length > 0);
}

/** "Run command: npm test" + "(in routerchat\\)" for command previews with a cwd */
export function approvalSourceLabel(source: { kind: "agent" } | { kind: "mcp"; serverName: string } | { kind: "computer" } | { kind: "custom" }): string {
  switch (source.kind) {
    case "agent":
      return "Agent";
    case "mcp":
      return `MCP · ${source.serverName}`;
    case "computer":
      return "Computer use";
    default:
      return "Custom tool";
  }
}

/** whether an approval preview is long enough to deserve the Review sheet */
export function needsReview(preview: { kind: string; hunks?: readonly unknown[]; command?: string; json?: string; paths?: readonly string[] } | undefined, args: string): boolean {
  if (!preview) return args.length > 400;
  switch (preview.kind) {
    case "diff":
      return true;
    case "command":
      return (preview.command ?? "").length > 160 || (preview.command ?? "").includes("\n");
    case "json":
      return (preview.json ?? "").length > 400;
    case "paths":
      return (preview.paths?.length ?? 0) > 4;
    default:
      return false;
  }
}
