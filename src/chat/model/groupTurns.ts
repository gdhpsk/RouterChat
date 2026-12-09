// Turn grouping model for the message list (pure; §2.4 "Turn grouping", §5 P10).
// Messages sharing a turnId render as one block. A turn that used tools becomes a group row
// (header + steps), followed by its final assistant text at full size and an optional changes footer.
import type { ChatMessage, DiffLine, ToolCall } from "../../core/types";
import { READ_ONLY_TOOLS } from "../../core/toolinfo";

/** Tools whose ok results are file changes counted in the post-turn footer (checkpoint set, §3.4). */
export const CHECKPOINT_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "delete_path", "move_path"]);
/** Tools that fold into "Read 4 files ▸" when consecutive and successful. */
export const FOLDABLE_TOOLS: ReadonlySet<string> = new Set([...READ_ONLY_TOOLS, "command_output"]);

export interface ToolStep {
  kind: "tool";
  key: string;
  call: ToolCall;
  /** assistant message that made the call */
  assistant: ChatMessage;
  result?: ChatMessage;
}
export interface TextStep {
  kind: "text";
  key: string;
  msg: ChatMessage;
}
export interface NoticeStep {
  kind: "notice";
  key: string;
  msg: ChatMessage;
}
export interface FoldStep {
  kind: "fold";
  key: string;
  steps: ToolStep[];
  label: string;
}
export type TurnStep = ToolStep | TextStep | NoticeStep | FoldStep;

export interface TurnChanges {
  files: number;
  added: number;
  removed: number;
  paths: string[];
  toolMsgIds: string[];
}

export interface TurnModel {
  /** turnId (or a synthetic key for legacy messages without one) */
  turnId: string;
  /** unique row key suffix (equals turnId unless the same turn was split by an unrelated row) */
  key: string;
  /** non-user messages of the turn in path order */
  messages: ChatMessage[];
  /** group content (only when usedTools) */
  steps: TurnStep[];
  /** final assistant text rendered after the group at full size */
  final: ChatMessage | null;
  usedTools: boolean;
  /** number of tool calls */
  toolCount: number;
  callIds: string[];
  startedAt: number;
  endedAt: number;
  /** sum of assistant stats.cost */
  cost: number;
  costEstimated: boolean;
  hasCost: boolean;
  hasErrors: boolean;
  changes: TurnChanges | null;
}

export type ChatItem =
  | { kind: "user"; key: string; msg: ChatMessage }
  | { kind: "assistant"; key: string; msg: ChatMessage; turnId: string; inToolTurn: boolean }
  | { kind: "compare"; key: string; compareGroup: string; activeId: string; messages: ChatMessage[]; turnId: string }
  | { kind: "notice"; key: string; msg: ChatMessage }
  | { kind: "summary"; key: string; msg: ChatMessage }
  | { kind: "system"; key: string; msg: ChatMessage }
  | { kind: "group"; key: string; turn: TurnModel }
  | { kind: "changes"; key: string; turn: TurnModel };

export interface ChatModel {
  items: ChatItem[];
  /** message id → index of the row that shows it */
  indexOfMsg: Map<string, number>;
  /** message id → turn key of the group containing it (tool turns only) */
  groupOfMsg: Map<string, string>;
  turns: Map<string, TurnModel>;
  /** last assistant message on the path (footer always visible) */
  lastAssistantId: string | null;
}

interface Draft {
  turnId: string;
  startedAt: number | null;
  messages: ChatMessage[];
}

const nonEmpty = (s: string | undefined) => !!s && s.trim().length > 0;

function diffStatsOf(lines: DiffLine[] | undefined): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  if (lines) for (const l of lines) l.type === "add" ? added++ : l.type === "del" ? removed++ : 0;
  return { added, removed };
}

/** "Read 4 files", "Read 2 files, searched 3 times", "3 read-only steps". */
export function foldLabel(names: string[]): string {
  const count = (pred: (n: string) => boolean) => names.filter(pred).length;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts: string[] = [];
  const reads = count((n) => n === "read_file" || n === "view_image" || n === "file_info");
  const lists = count((n) => n === "list_directory");
  const searches = count((n) => n === "find_files" || n === "search_text");
  const fetches = count((n) => n === "fetch_url");
  const outputs = count((n) => n === "command_output");
  if (reads) parts.push(`read ${plural(reads, "file", "files")}`);
  if (lists) parts.push(`listed ${plural(lists, "folder", "folders")}`);
  if (searches) parts.push(`searched ${plural(searches, "time", "times")}`);
  if (fetches) parts.push(`fetched ${plural(fetches, "page", "pages")}`);
  if (outputs) parts.push(`checked output ${plural(outputs, "time", "times")}`);
  const other = names.length - reads - lists - searches - fetches - outputs;
  if (!parts.length) parts.push(plural(names.length, "read-only step", "read-only steps"));
  else if (other > 0) parts.push(plural(other, "other step", "other steps"));
  const s = parts.join(", ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A tool step can fold when it is a successful read-only step. */
export function isFoldable(step: ToolStep): boolean {
  return FOLDABLE_TOOLS.has(step.call.function.name) && step.result?.toolStatus === "ok";
}

/** Folds runs of ≥ 2 consecutive foldable tool steps into one FoldStep (read-only fold logic). */
export function foldSteps(steps: TurnStep[]): TurnStep[] {
  const out: TurnStep[] = [];
  let run: ToolStep[] = [];
  const flush = () => {
    if (run.length >= 2) out.push({ kind: "fold", key: `fold:${run[0].key}`, steps: run, label: foldLabel(run.map((s) => s.call.function.name)) });
    else out.push(...run);
    run = [];
  };
  for (const s of steps) {
    if (s.kind === "tool" && isFoldable(s)) run.push(s);
    else {
      flush();
      out.push(s);
    }
  }
  flush();
  return out;
}

/** Files changed by a turn's ok, not-undone checkpoint tool messages; null when none remain. */
export function turnChanges(messages: ChatMessage[]): TurnChanges | null {
  const paths: string[] = [];
  const seen = new Set<string>();
  const ids: string[] = [];
  let added = 0;
  let removed = 0;
  for (const m of messages) {
    if (m.role !== "tool" || !m.toolName || !CHECKPOINT_TOOLS.has(m.toolName)) continue;
    if (m.toolStatus !== "ok" || m.undone) continue;
    const meta = m.toolMeta ?? {};
    const p = String(meta.path ?? meta.to ?? meta.from ?? "");
    ids.push(m.id);
    if (p && !seen.has(p.toLowerCase())) {
      seen.add(p.toLowerCase());
      paths.push(p);
    }
    if (typeof meta.added === "number" || typeof meta.removed === "number") {
      added += typeof meta.added === "number" ? meta.added : 0;
      removed += typeof meta.removed === "number" ? meta.removed : 0;
    } else {
      const d = diffStatsOf(meta.hunks);
      added += d.added;
      removed += d.removed;
    }
  }
  if (!ids.length) return null;
  return { files: Math.max(paths.length, 1), added, removed, paths, toolMsgIds: ids };
}

function endOf(m: ChatMessage): number {
  const d = m.role === "tool" ? m.toolDurationMs : m.stats?.durationMs;
  return m.createdAt + (typeof d === "number" && d > 0 ? d : 0);
}

/** Sibling assistant messages sharing the same compareGroup and parentId (sorted by seq), or null if < 2. */
export function compareSiblings(msg: ChatMessage, byId?: Record<string, ChatMessage>): ChatMessage[] | null {
  if (msg.role !== "assistant" || !msg.compareGroup || !byId) return null;
  const group = msg.compareGroup;
  const parent = msg.parentId;
  const sibs: ChatMessage[] = [];
  for (const k in byId) {
    const x = byId[k];
    if (x.role === "assistant" && x.compareGroup === group && x.parentId === parent) sibs.push(x);
  }
  if (sibs.length < 2) return null;
  sibs.sort((a, b) => a.seq - b.seq);
  return sibs;
}

/** Groups the visible path into list rows. Pure; identical input → structurally identical output. */
export function groupTurns(path: ChatMessage[], byId?: Record<string, ChatMessage>): ChatModel {
  const items: ChatItem[] = [];
  const indexOfMsg = new Map<string, number>();
  const groupOfMsg = new Map<string, string>();
  const turns = new Map<string, TurnModel>();
  const usedKeys = new Set<string>();
  let lastAssistantId: string | null = null;

  const resultByCall = new Map<string, ChatMessage>();
  for (const m of path) {
    if (m.role === "tool" && m.toolCallId) resultByCall.set(m.toolCallId, m);
    if (m.role === "assistant") lastAssistantId = m.id;
  }

  const push = (item: ChatItem, msgIds: string[]) => {
    const idx = items.length;
    items.push(item);
    for (const id of msgIds) indexOfMsg.set(id, idx);
  };
  const uniqueKey = (k: string) => {
    let key = k;
    let n = 2;
    while (usedKeys.has(key)) key = `${k}~${n++}`;
    usedKeys.add(key);
    return key;
  };

  let open: Draft | null = null;
  let currentTurn: string | null = null;
  let currentStart: number | null = null;
  /** call id → turnId of the draft that made the call (open turn only) */
  let openCalls = new Set<string>();

  const emit = (d: Draft) => {
    const msgs = d.messages;
    const assistants = msgs.filter((m) => m.role === "assistant");
    const callIds: string[] = [];
    for (const a of assistants) for (const c of a.toolCalls ?? []) callIds.push(c.id);
    const usedTools = callIds.length > 0 || msgs.some((m) => m.role === "tool");
    let cost = 0;
    let hasCost = false;
    let costEstimated = false;
    let hasErrors = false;
    let endedAt = 0;
    for (const m of msgs) {
      endedAt = Math.max(endedAt, endOf(m));
      if (m.role === "assistant") {
        if (typeof m.stats?.cost === "number") {
          cost += m.stats.cost;
          hasCost = true;
          if (m.stats.costEstimated) costEstimated = true;
        }
        if (m.error) hasErrors = true;
      } else if (m.role === "tool" && m.toolStatus === "error") hasErrors = true;
    }
    const startedAt = d.startedAt ?? (msgs[0]?.createdAt ?? 0);
    const key = uniqueKey(d.turnId);
    const turn: TurnModel = {
      turnId: d.turnId,
      key,
      messages: msgs,
      steps: [],
      final: null,
      usedTools,
      toolCount: callIds.length || msgs.filter((m) => m.role === "tool").length,
      callIds,
      startedAt,
      endedAt: Math.max(endedAt, startedAt),
      cost,
      costEstimated,
      hasCost,
      hasErrors,
      changes: null,
    };
    turns.set(key, turn);

    if (!usedTools) {
      for (const m of msgs) {
        if (m.role === "system") push({ kind: m.notice ? "notice" : "system", key: m.id, msg: m }, [m.id]);
        else {
          const sibs = compareSiblings(m, byId);
          if (sibs) {
            push(
              { kind: "compare", key: uniqueKey(`cmp:${m.compareGroup}`), compareGroup: m.compareGroup as string, activeId: m.id, messages: sibs, turnId: d.turnId },
              sibs.map((s) => s.id),
            );
          } else {
            push({ kind: "assistant", key: m.id, msg: m, turnId: d.turnId, inToolTurn: false }, [m.id]);
          }
        }
      }
      return;
    }

    const last = msgs[msgs.length - 1];
    const final = last && last.role === "assistant" && !last.toolCalls?.length ? last : null;
    const ownCalls = new Set(callIds);
    const steps: TurnStep[] = [];
    for (const m of msgs) {
      if (m === final) continue;
      if (m.role === "assistant") {
        if (
          nonEmpty(m.content) ||
          nonEmpty(m.reasoning) ||
          m.images?.length ||
          m.audio?.length ||
          m.videos?.length ||
          m.decision ||
          m.embedding ||
          m.rerank ||
          m.error
        )
          steps.push({ kind: "text", key: `t:${m.id}`, msg: m });
        for (const c of m.toolCalls ?? []) steps.push({ kind: "tool", key: `c:${c.id}`, call: c, assistant: m, result: resultByCall.get(c.id) });
      } else if (m.role === "tool") {
        if (m.toolCallId && ownCalls.has(m.toolCallId)) continue;
        // orphan result (legacy data): synthesize the call
        const call: ToolCall = { id: m.toolCallId ?? m.id, type: "function", function: { name: m.toolName ?? "tool", arguments: "" } };
        steps.push({ kind: "tool", key: `o:${m.id}`, call, assistant: m, result: m });
      } else if (m.role === "system") {
        steps.push({ kind: "notice", key: `n:${m.id}`, msg: m });
      }
    }
    turn.steps = foldSteps(steps);
    turn.final = final;
    turn.changes = turnChanges(msgs);
    const groupIds = msgs.filter((m) => m !== final).map((m) => m.id);
    push({ kind: "group", key: `g:${key}`, turn }, groupIds);
    for (const id of groupIds) groupOfMsg.set(id, key);
    if (final) push({ kind: "assistant", key: final.id, msg: final, turnId: d.turnId, inToolTurn: true }, [final.id]);
    if (turn.changes) push({ kind: "changes", key: `f:${key}`, turn }, []);
  };

  const close = () => {
    if (open) emit(open);
    open = null;
    openCalls = new Set();
  };

  for (const m of path) {
    if (m.role === "user") {
      close();
      if (m.summary) {
        push({ kind: "summary", key: m.id, msg: m }, [m.id]);
        currentTurn = null;
        currentStart = null;
      } else {
        push({ kind: "user", key: m.id, msg: m }, [m.id]);
        currentTurn = m.turnId ?? m.id;
        currentStart = m.createdAt;
      }
      continue;
    }
    if (m.role === "system") {
      const key = m.turnId ?? currentTurn;
      if (m.notice && open && key === open.turnId) {
        open.messages.push(m);
        continue;
      }
      close();
      push({ kind: m.notice ? "notice" : "system", key: m.id, msg: m }, [m.id]);
      continue;
    }
    if (open && m.role === "tool" && m.toolCallId && openCalls.has(m.toolCallId)) {
      // a result always joins the turn that made the call (custom tool replies carry their own turnId)
      open.messages.push(m);
      continue;
    }
    if (m.role === "tool" && m.toolCallId && resultOwnedElsewhere(m, path)) {
      // a reply to an earlier turn's custom tool starts a new turn; it is shown in the call's row
      close();
      currentTurn = m.turnId ?? m.id;
      currentStart = m.createdAt;
      continue;
    }
    const key = m.turnId ?? currentTurn ?? m.id;
    if (!open || open.turnId !== key) {
      close();
      open = { turnId: key, startedAt: key === currentTurn ? currentStart : null, messages: [] };
      currentTurn = key;
      currentStart = open.startedAt ?? m.createdAt;
    }
    open.messages.push(m);
    if (m.role === "assistant") for (const c of m.toolCalls ?? []) openCalls.add(c.id);
  }
  close();

  return { items, indexOfMsg, groupOfMsg, turns, lastAssistantId };
}

/** true when a tool result answers a call made by an assistant message that is not part of the open turn. */
function resultOwnedElsewhere(m: ChatMessage, path: ChatMessage[]): boolean {
  const id = m.toolCallId;
  if (!id) return false;
  for (const x of path) {
    if (x === m) return false;
    if (x.role === "assistant" && x.toolCalls?.some((c) => c.id === id)) return true;
  }
  return false;
}
