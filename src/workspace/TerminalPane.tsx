// Inspector ▸ Terminal (§2.7): interactive shell tabs (ConPTY + xterm.js) in the workspace root, and the agent's
// background commands as read-only tabs with live output and Stop.
import { useEffect, useMemo, useRef, useState } from "react";
import type { PaneProps } from "../ui/registry/panes";
import { Button, EmptyState, Icon, IconButton, Menu, StatusDot, type MenuItem } from "../ui";
import { runCommand } from "../ui/registry/commands";
import { toast } from "../ui/registry/toastStore";
import type { ShellInfo } from "../core/rust";
import { errorText } from "../core/tauri";
import { useSettings } from "../state/hooks";
import { FolderMissing, NoFolder } from "./common";
import { useConvMessages, useFolderExists, useTerminal, useWorkspaceRoot } from "./hooks";
import { rootKey } from "./paths";
import { commandOutput, killCommand } from "./rustExtra";
import { pollProcsOnce, termDispatch, watchProcs } from "./store";
import {
  FALLBACK_SHELLS,
  agentCommandsMemo,
  agentTabs,
  commandOutputBody,
  commandOutputStatus,
  isAgentRunning,
  loadAvailableShells,
  resolveDefaultShell,
  stripAnsi,
  tabsForRoot,
  type AgentTab,
  type PtyTab,
} from "./terminalState";
import { attachTerminal, closeTerminal, focusTerminal, openTerminal, restartTerminal, terminalSelection } from "./terminalSessions";
import "./workspace.css";

export default function TerminalPane({ convId, active }: PaneProps): JSX.Element {
  const root = useWorkspaceRoot(convId);
  if (!root) return <NoFolder what="The terminal" />;
  return <TerminalForRoot key={rootKey(root)} root={root} convId={convId} active={active} />;
}

function sendToChat(text: string): void {
  const t = text.replace(/\s+$/, "");
  if (!t.trim()) {
    toast.show({ text: "Select some terminal output first", tone: "warn" });
    return;
  }
  void runCommand("composer.insert", "```\n" + t + "\n```\n").then((ok) => {
    if (!ok) toast.show({ text: "Open a conversation to send output to it", tone: "warn" });
  });
}

function TerminalForRoot({ root, convId, active }: { root: string; convId: string | null; active: boolean }): JSX.Element {
  const exists = useFolderExists(root, active);
  const k = rootKey(root);
  const ptyTabs = useTerminal((s) => s.tabs);
  const procs = useTerminal((s) => s.procs);
  const activeId = useTerminal((s) => s.active[k] ?? null);
  const byId = useConvMessages(convId);
  const cmds = agentCommandsMemo(byId);
  const mine = useMemo(() => tabsForRoot(ptyTabs, root), [ptyTabs, root]);
  const agents = useMemo(() => (convId ? agentTabs(procs, convId, cmds) : []), [convId, cmds, procs]);
  const all: (PtyTab | AgentTab)[] = useMemo(() => [...mine, ...agents], [mine, agents]);
  const selected = all.find((t) => t.id === activeId) ?? all[all.length - 1] ?? null;
  const configuredShell = useSettings((s) => s.shell);
  const [shells, setShells] = useState<ShellInfo[]>(FALLBACK_SHELLS);

  useEffect(() => {
    let alive = true;
    void loadAvailableShells().then((list) => {
      if (alive) setShells(list);
    });
    return () => {
      alive = false;
    };
  }, []);

  // process states: poll while visible
  useEffect(() => {
    if (!active) return;
    return watchProcs();
  }, [active]);

  if (exists === false) return <FolderMissing root={root} convId={convId} />;

  const defaultShell = resolveDefaultShell(configuredShell, shells);
  const newTab = (shellId?: string) => void openTerminal(root, { shell: shellId ?? defaultShell });

  const shellMenuItems: MenuItem[] = shells.map((sh) => ({
    id: sh.id,
    label: sh.label,
    icon: "terminal",
    badge: sh.id === defaultShell ? "Default" : undefined,
    onSelect: () => newTab(sh.id),
  }));

  const sendSelection = () => {
    if (!selected) return;
    if (selected.kind === "pty") sendToChat(terminalSelection(selected.id));
    else sendToChat(window.getSelection()?.toString() ?? "");
  };

  return (
    <div className="ws-pane ws-terminal">
      <div className="ws-term-tabs" role="tablist" aria-label="Terminals">
        <div className="ws-term-tablist">
          {all.map((t) => (
            <TabButton key={t.id} tab={t} selected={selected?.id === t.id} onSelect={() => termDispatch({ type: "activate", root, id: t.id })} />
          ))}
        </div>
        <div className="ws-term-new-group">
          <IconButton icon="plus" label={`New terminal (${shells.find((s) => s.id === defaultShell)?.label ?? defaultShell})`} size="sm" onClick={() => newTab()} />
          <Menu
            items={shellMenuItems}
            placement="bottom-end"
            trigger={<IconButton icon="chevron-down" label="Choose shell for new terminal" size="sm" />}
          />
        </div>
        <IconButton icon="reply" label="Send selection to chat" size="sm" onClick={sendSelection} disabled={!selected} />
      </div>
      <div className="ws-term-body">
        {!selected ? (
          <EmptyState
            icon="terminal"
            title="No terminals"
            description="Commands the agent runs show up here."
            actions={
              <Button variant="primary" icon="terminal" onClick={() => newTab()}>
                New terminal
              </Button>
            }
          />
        ) : selected.kind === "pty" ? (
          <PtyView key={selected.id} tab={selected} active={active} />
        ) : (
          <AgentView key={selected.id} tab={selected} active={active} toolOutput={byId?.[selected.msgId]?.content ?? ""} />
        )}
      </div>
    </div>
  );
}

function TabButton({ tab, selected, onSelect }: { tab: PtyTab | AgentTab; selected: boolean; onSelect: () => void }): JSX.Element {
  const running = tab.kind === "pty" ? tab.status === "running" || tab.status === "starting" : isAgentRunning(tab);
  const agentStatus = running ? "running" : tab.kind === "agent" && tab.state !== "gone" && tab.state !== null ? "ok" : "idle";
  return (
    <div className={`ws-term-tab${selected ? " is-selected" : ""}${!running ? " is-ended" : ""}`}>
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        className="ws-term-tab-btn"
        title={tab.kind === "agent" ? `Agent command: ${tab.command}` : tab.title}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === "Delete" && tab.kind === "pty") {
            e.preventDefault();
            closeTerminal(tab.id);
          }
        }}
      >
        <Icon name={tab.kind === "agent" ? "bot" : "terminal"} size={12} />
        <span className="ws-term-tab-title">{tab.title}</span>
        {tab.kind === "agent" && <StatusDot status={agentStatus} label={running ? "Running" : agentStatus === "ok" ? "Finished" : undefined} />}
        {tab.kind === "pty" && tab.status === "error" && <StatusDot status="error" label="Failed to start" />}
      </button>
      {tab.kind === "pty" && (
        <button type="button" className="ws-term-tab-close" aria-label={`Close ${tab.title}`} title="Close (kills the shell)" onClick={() => closeTerminal(tab.id)}>
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  );
}

/* ───────────────────────── interactive PTY */

function PtyView({ tab, active }: { tab: PtyTab; active: boolean }): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    return attachTerminal(tab.id, host);
  }, [tab.id]);
  useEffect(() => {
    if (active) requestAnimationFrame(() => focusTerminal(tab.id));
  }, [active, tab.id]);
  const ended = tab.status === "exited" || tab.status === "error";
  return (
    <div className="ws-term-view">
      <div
        className="ws-term-host"
        ref={hostRef}
        aria-label="Interactive terminal. Press Ctrl+Shift+Escape to leave terminal focus."
      />
      {ended && (
        <div className="ws-term-ended" role="status">
          <span>{tab.status === "error" ? `Couldn't start: ${tab.error ?? "unknown error"}` : `Process exited${tab.exitCode !== null && tab.exitCode !== undefined ? ` with code ${tab.exitCode}` : ""}`}</span>
          <span className="ws-grow" />
          <Button size="sm" icon="refresh" onClick={() => void restartTerminal(tab.id)}>
            Restart
          </Button>
          <Button size="sm" variant="ghost" onClick={() => closeTerminal(tab.id)}>
            Close
          </Button>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── agent background command (read-only) */

function AgentView({ tab, active, toolOutput }: { tab: AgentTab; active: boolean; toolOutput: string }): JSX.Element {
  const [out, setOut] = useState<{ text: string; status: { running: boolean; exitCode: number | null } | null; gone: boolean; error: string | null }>({
    text: "",
    status: null,
    gone: false,
    error: null,
  });
  const [stopping, setStopping] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const running = isAgentRunning(tab);
  const gone = tab.state === "gone" || out.gone;

  // poll the full output every 500 ms while visible and running; one last fetch after it ended
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const r = await commandOutput(tab.procId, true);
        if (!alive) return;
        const status = commandOutputStatus(r.text);
        setOut({ text: stripAnsi(commandOutputBody(r.text)), status, gone: false, error: null });
        if (status && !status.running) {
          termDispatch({ type: "procStopped", procId: tab.procId });
          return;
        }
      } catch (e) {
        if (!alive) return;
        const msg = errorText(e);
        if (/No process with id/i.test(msg)) {
          setOut((o) => ({ ...o, gone: true, error: null }));
          return;
        }
        setOut((o) => ({ ...o, error: msg }));
      }
      if (alive) timer = setTimeout(() => void tick(), 500);
    };
    void tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [active, tab.procId, running]);

  // keep the view pinned to the bottom unless the user scrolled up
  useEffect(() => {
    const el = preRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [out.text]);

  const stop = async () => {
    setStopping(true);
    try {
      await killCommand(tab.procId);
      termDispatch({ type: "procStopped", procId: tab.procId });
    } catch (e) {
      toast.show({ text: `Couldn't stop: ${errorText(e)}`, tone: "danger" });
    } finally {
      setStopping(false);
      void pollProcsOnce();
    }
  };

  const shown = gone && !out.text ? stripAnsi(toolOutput) : out.text;
  const exit = out.status && !out.status.running ? out.status.exitCode : null;
  return (
    <div className="ws-term-view ws-agent-view">
      <div className="ws-agent-head">
        <Icon name="bot" size={14} />
        <span className="ws-mono ws-agent-cmd" title={tab.command}>
          {tab.command || "Background command"}
        </span>
        <span className="ws-grow" />
        <span className="ws-muted ws-small">
          {running ? "Running" : gone ? "No longer tracked" : out.status ? `Exited${exit !== null ? ` · code ${exit}` : ""}` : tab.state === null ? "Checking…" : "Stopped"}
        </span>
        {running && (
          <Button size="sm" variant="danger" icon="stop" loading={stopping} onClick={() => void stop()}>
            Stop
          </Button>
        )}
      </div>
      {out.error && <div className="ws-note ws-small">Couldn't read output: {out.error}</div>}
      {gone && <div className="ws-note ws-small">The process is no longer tracked (finished long ago or RouterChat restarted). Showing the output from when it started.</div>}
      <pre
        ref={preRef}
        className="ws-agent-output"
        tabIndex={0}
        aria-label="Command output"
        aria-live="off"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {shown || (running ? "Waiting for output…" : "(no output)")}
      </pre>
    </div>
  );
}
