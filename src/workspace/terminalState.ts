// Terminal tab state (pure reducer). Interactive PTY tabs live here; agent background commands are derived from the
// conversation's tool messages and shown as read-only tabs whose process state comes from `list_processes`.
import { listShells, type ShellInfo } from "../core/rust";
import type { ChatMessage, ShellKind } from "../core/types";
import { rootKey } from "./paths";

export type PtyStatus = "starting" | "running" | "exited" | "error";

export interface PtyTab {
  kind: "pty";
  /** stable tab id ("t1", "t2", …) */
  id: string;
  root: string;
  title: string;
  /** shell id passed to pty_open (undefined = default) */
  shell?: string;
  /** set once pty_open resolved */
  ptyId: number | null;
  status: PtyStatus;
  exitCode?: number | null;
  error?: string;
  createdAt: number;
}

/** what `list_processes` reported for an agent command; "gone" = no longer in the registry */
export type ProcState = { running: boolean; seconds: number } | "gone";

export interface AgentTab {
  kind: "agent";
  /** "agent:<process id>" */
  id: string;
  procId: string;
  convId: string;
  msgId: string;
  command: string;
  title: string;
  createdAt: number;
  /** null = not known yet */
  state: ProcState | null;
}

export type TermTab = PtyTab | AgentTab;

export interface TerminalState {
  tabs: PtyTab[];
  /** selected tab per workspace root key (a pty tab id or an agent tab id) */
  active: Record<string, string | null>;
  /** process id → last known state */
  procs: Record<string, ProcState>;
  /** monotonic counter for tab ids and default titles */
  next: number;
}

export const initialTerminalState: TerminalState = { tabs: [], active: {}, procs: {}, next: 1 };

export type TerminalAction =
  | { type: "open"; root: string; title?: string; shell?: string; now: number }
  | { type: "started"; id: string; ptyId: number }
  | { type: "failed"; id: string; error: string }
  | { type: "exited"; id: string; code: number | null }
  | { type: "close"; id: string }
  | { type: "rename"; id: string; title: string }
  | { type: "activate"; root: string; id: string | null }
  | { type: "procs"; list: { id: string; running: boolean; seconds: number }[]; known: string[] }
  | { type: "procStopped"; procId: string };

export const FALLBACK_SHELLS: ShellInfo[] = [
  { id: "powershell", label: "Windows PowerShell", path: "powershell.exe", available: true },
];

/** Default tab label prefix for a shell ID. */
export function shellTabBaseTitle(shell?: string): string {
  switch (shell) {
    case "pwsh":
      return "PowerShell 7";
    case "git-bash":
      return "Git Bash";
    case "cmd":
      return "Command Prompt";
    case "wsl":
      return "WSL";
    default:
      return "PowerShell";
  }
}

/** Loads available shells from Rust, falling back to Windows PowerShell outside Tauri or on error. */
export async function loadAvailableShells(): Promise<ShellInfo[]> {
  try {
    const shells = await listShells();
    const available = shells.filter((s) => s.available);
    return available.length ? available : FALLBACK_SHELLS;
  } catch {
    return FALLBACK_SHELLS;
  }
}

/** Picks the effective default shell ID given the user's `settings.shell` and detected available shells. */
export function resolveDefaultShell(configured: ShellKind | undefined, shells: readonly ShellInfo[]): ShellKind {
  if (configured && shells.some((s) => s.id === configured && s.available)) return configured;
  const first = shells.find((s) => s.available);
  if (first) return first.id as ShellKind;
  return configured ?? "powershell";
}

/** True for the explicit keyboard escape hatch (`Ctrl+Shift+Escape`) that moves focus out of xterm. */
export function isTerminalEscapeKey(e: Pick<KeyboardEvent, "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "key">): boolean {
  return e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.key === "Escape";
}

/** Keys the app handles even when xterm has focus (xterm ignores them so global shortcuts still work). */
export function shouldPassKeyToApp(e: Pick<KeyboardEvent, "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "key" | "code">): boolean {
  if (isTerminalEscapeKey(e)) return true;
  if (e.ctrlKey && (e.code === "Backquote" || e.key === "`")) return true;
  if (e.altKey && !e.ctrlKey && !e.metaKey && (/^Digit[1-7]$/.test(e.code) || /^[1-7]$/.test(e.key))) return true;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (k === "k" || k === "b")) return true;
  if (e.ctrlKey && e.shiftKey && !["c", "v"].includes(k)) return true;
  return false;
}

/** id the next "open" action will create */
export function nextTabId(s: TerminalState): string {
  return `t${s.next}`;
}

export function terminalReducer(s: TerminalState, a: TerminalAction): TerminalState {
  switch (a.type) {
    case "open": {
      const id = nextTabId(s);
      const k = rootKey(a.root);
      const count = s.tabs.filter((t) => rootKey(t.root) === k).length;
      const base = shellTabBaseTitle(a.shell);
      const tab: PtyTab = {
        kind: "pty",
        id,
        root: a.root,
        title: a.title?.trim() || (count ? `${base} ${count + 1}` : base),
        ...(a.shell ? { shell: a.shell } : {}),
        ptyId: null,
        status: "starting",
        createdAt: a.now,
      };
      return { ...s, tabs: [...s.tabs, tab], active: { ...s.active, [k]: id }, next: s.next + 1 };
    }
    case "started":
      return patchTab(s, a.id, (t) => (t.status === "starting" ? { ...t, ptyId: a.ptyId, status: "running" } : { ...t, ptyId: a.ptyId }));
    case "failed":
      return patchTab(s, a.id, (t) => ({ ...t, status: "error", error: a.error }));
    case "exited":
      return patchTab(s, a.id, (t) => (t.status === "error" ? t : { ...t, status: "exited", exitCode: a.code }));
    case "close": {
      const tab = s.tabs.find((t) => t.id === a.id);
      if (!tab) return s;
      const k = rootKey(tab.root);
      const same = s.tabs.filter((t) => rootKey(t.root) === k);
      const idx = same.findIndex((t) => t.id === a.id);
      const tabs = s.tabs.filter((t) => t.id !== a.id);
      let active = s.active;
      if (s.active[k] === a.id) {
        const rest = same.filter((t) => t.id !== a.id);
        const pick = rest[Math.min(idx, rest.length - 1)] ?? null;
        active = { ...s.active, [k]: pick ? pick.id : null };
      }
      return { ...s, tabs, active };
    }
    case "rename": {
      const title = a.title.trim();
      return title ? patchTab(s, a.id, (t) => ({ ...t, title })) : s;
    }
    case "activate": {
      const k = rootKey(a.root);
      return s.active[k] === a.id ? s : { ...s, active: { ...s.active, [k]: a.id } };
    }
    case "procs": {
      const procs: Record<string, ProcState> = {};
      const seen = new Set<string>();
      for (const p of a.list) {
        procs[p.id] = { running: p.running, seconds: p.seconds };
        seen.add(p.id);
      }
      // processes we knew about that the registry no longer has
      for (const id of a.known) if (!seen.has(id)) procs[id] = "gone";
      for (const id in s.procs) if (!(id in procs) && s.procs[id] === "gone") procs[id] = "gone";
      return sameProcs(s.procs, procs) ? s : { ...s, procs };
    }
    case "procStopped": {
      const cur = s.procs[a.procId];
      if (cur === "gone" || (cur && !cur.running)) return s;
      return { ...s, procs: { ...s.procs, [a.procId]: { running: false, seconds: cur ? cur.seconds : 0 } } };
    }
  }
}

function patchTab(s: TerminalState, id: string, fn: (t: PtyTab) => PtyTab): TerminalState {
  let changed = false;
  const tabs = s.tabs.map((t) => {
    if (t.id !== id) return t;
    const n = fn(t);
    if (n !== t) changed = true;
    return n;
  });
  return changed ? { ...s, tabs } : s;
}

function sameProcs(a: Record<string, ProcState>, b: Record<string, ProcState>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    const x = a[k];
    const y = b[k];
    if (x === y) continue;
    if (x === "gone" || y === "gone" || !y) return false;
    if (x.running !== y.running || Math.floor(x.seconds) !== Math.floor(y.seconds)) return false;
  }
  return true;
}

/** PTY tabs of one workspace, in creation order */
export function tabsForRoot(tabs: readonly PtyTab[], root: string): PtyTab[] {
  const k = rootKey(root);
  return tabs.filter((t) => rootKey(t.root) === k);
}

/** Agent background commands started in a conversation (from run_command tool messages with toolMeta.background). */
export function agentCommandsOf(byId: Readonly<Record<string, ChatMessage>> | undefined): { procId: string; msgId: string; command: string; createdAt: number; seq: number }[] {
  if (!byId) return [];
  const out: { procId: string; msgId: string; command: string; createdAt: number; seq: number }[] = [];
  for (const id in byId) {
    const m = byId[id];
    if (m.role !== "tool" || m.toolName !== "run_command" || !m.toolMeta?.background) continue;
    const meta = m.toolMeta as Record<string, unknown>;
    const procId = typeof meta.id === "string" && meta.id ? meta.id : m.toolCallId;
    if (!procId) continue;
    out.push({ procId, msgId: m.id, command: typeof meta.command === "string" ? meta.command : "", createdAt: m.createdAt, seq: m.seq });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

const agentMemo = new WeakMap<object, ReturnType<typeof agentCommandsOf>>();

export function agentCommandsMemo(byId: Readonly<Record<string, ChatMessage>> | undefined): ReturnType<typeof agentCommandsOf> {
  if (!byId) return [];
  let r = agentMemo.get(byId);
  if (!r) {
    r = agentCommandsOf(byId);
    agentMemo.set(byId, r);
  }
  return r;
}

function shortCommand(c: string): string {
  const one = c.replace(/\s+/g, " ").trim();
  return one.length > 28 ? one.slice(0, 27).trimEnd() + "…" : one || "Command";
}

/** Read-only agent tabs for a conversation, with their process state. */
export function agentTabs(procs: Readonly<Record<string, ProcState>>, convId: string, cmds: ReturnType<typeof agentCommandsOf>): AgentTab[] {
  return cmds.map((c) => ({
    kind: "agent",
    id: `agent:${c.procId}`,
    procId: c.procId,
    convId,
    msgId: c.msgId,
    command: c.command,
    title: shortCommand(c.command),
    createdAt: c.createdAt,
    state: procs[c.procId] ?? null,
  }));
}

export function isAgentRunning(t: AgentTab): boolean {
  return !!t.state && t.state !== "gone" && t.state.running;
}

/** Pane badge: running PTY tabs of the workspace + running agent commands of the conversation. */
export function runningCount(s: TerminalState, root: string | null, agent: AgentTab[]): number {
  let n = 0;
  if (root) for (const t of tabsForRoot(s.tabs, root)) if (t.status === "running" || t.status === "starting") n++;
  for (const t of agent) if (isAgentRunning(t)) n++;
  return n;
}

/** Strips the "Process … — status / --- full output ---" header that `command_output` puts before the output. */
export function commandOutputBody(text: string): string {
  const lines = text.split("\n");
  if (lines.length >= 2 && /^Process /.test(lines[0]) && /^--- .* ---$/.test(lines[1].trim())) {
    const body = lines.slice(2).join("\n");
    return body.trim() === "(nothing new)" ? "" : body;
  }
  return text;
}

/** "exited with code 1" / "running for 12s" from the command_output header, if present */
export function commandOutputStatus(text: string): { running: boolean; exitCode: number | null } | null {
  const first = text.split("\n", 1)[0] ?? "";
  const m = / — (exited with code (-?\d+|\?)|running for)/.exec(first);
  if (!m) return null;
  if (m[1].startsWith("running")) return { running: true, exitCode: null };
  return { running: false, exitCode: m[2] && m[2] !== "?" ? parseInt(m[2], 10) : null };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/** removes ANSI escape sequences and carriage-return overwrites for plain-text display */
export function stripAnsi(s: string): string {
  return s
    .replace(ANSI, "")
    .split("\n")
    .map((l) => {
      const t = l.endsWith("\r") ? l.slice(0, -1) : l;
      const i = t.lastIndexOf("\r");
      return i >= 0 ? t.slice(i + 1) : t;
    })
    .join("\n");
}
