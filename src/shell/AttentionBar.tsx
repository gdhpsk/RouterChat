// Attention bar (§2.5): the only place for persistent actionable state, stacked above the composer.
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatMessage, Conversation, PendingApproval, PendingQuestion, QueuedInput, QuestionItem, RunState } from "../core/types";
import { fmtCost, folderName } from "../core/format";
import { engine, hasEngine } from "../core/engine";
import { useStore } from "../state/createStore";
import { useApprovals, useConversation, useQuestions, useQueued, useRun, useSettings } from "../state/hooks";
import { convStore, mcpStore, msgStore, runStore } from "../state/stores";
import { openOverlay, openSettings } from "../state/ui";
import { setActive, updateConversation } from "../state/actions";
import { useModel } from "../providers/hooks";
import { Button, Icon, IconButton, Menu, Popover, TextArea, type IconName, type MenuItem } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { classifyFocus, getCommand, runCommand } from "../ui/registry/commands";
import {
  approvalSourceLabel,
  contextTone,
  findSharedFolderConflict,
  needsReview,
  orderAttention,
  splitVisible,
  type AttentionKind,
} from "./model/attention";
import { plural, wsKey } from "./model/common";
import { allowAll, decideApproval, detachFromFolder, locateWorkspace } from "./services";
import { openAgents, openPaneInView } from "./commands";
import { useNeedsYouIds, useNow } from "./hooks";
import { dismissAttention, patchShell, useShell } from "./store";

type Item =
  | { kind: "approval"; key: string; approvals: PendingApproval[] }
  | { kind: "question"; key: string; questions: PendingQuestion[] }
  | { kind: "plan-proposal"; key: string }
  | { kind: "plan-chip"; key: string; done: number; total: number; current?: string }
  | { kind: "computer"; key: string }
  | { kind: "paused"; key: string; run: RunState }
  | { kind: "context"; key: string; ratio: number }
  | { kind: "budget"; key: string; text: string }
  | { kind: "remote"; key: string; deviceName: string }
  | { kind: "shared-folder"; key: string; other: Conversation }
  | { kind: "folder-missing"; key: string; path: string }
  | { kind: "connectors"; key: string; names: string[] }
  | { kind: "queued"; key: string; q: QueuedInput }
  | { kind: "interrupted"; key: string; commands: string[] }
  | { kind: "elsewhere"; key: string; count: number };

const REMOTE_WINDOW_MS = 120_000;
const kbd = (id: string) => effectiveKeys(id)[0];

function latestVia(byId: Record<string, ChatMessage> | undefined): { at: number; name: string } | null {
  if (!byId) return null;
  let best: { at: number; name: string } | null = null;
  for (const id in byId) {
    const m = byId[id];
    if (m.role !== "user" || !m.via) continue;
    if (!best || m.createdAt > best.at) best = { at: m.createdAt, name: m.via.deviceName };
  }
  return best;
}

function useAttentionItems(convId: string): Item[] {
  const conv = useConversation(convId);
  const approvals = useApprovals(convId);
  const questions = useQuestions(convId);
  const run = useRun(convId);
  const queued = useQueued(convId);
  const model = useModel(conv?.model);
  const defaultMode = useSettings((s) => s.defaultAgentMode);
  const budget = useSettings((s) => s.budget);
  const dismissed = useShell((s) => s.dismissed);
  const missing = useShell((s) => (conv?.workspace ? s.folders[wsKey(conv.workspace)] === false : false));
  const interrupted = useShell((s) => s.interrupted);
  const spend = useShell((s) => s.spend);
  const needs = useNeedsYouIds();
  const runs = useStore(runStore, (s) => s.runs);
  const convs = useStore(convStore, (s) => s.byId);
  const via = useStore(msgStore, (s) => latestVia(s.byConv[convId]?.byId), (a, b) => a?.at === b?.at);
  const now = useNow(30_000, !!via);
  const mcpStates = useStore(mcpStore, (s) => s.states);
  const servers = useSettings((s) => s.mcpServers);

  return useMemo(() => {
    const out: Item[] = [];
    if (!conv) return out;
    if (approvals.length) out.push({ kind: "approval", key: `approval:${approvals[0].callId}`, approvals });
    if (questions.length) out.push({ kind: "question", key: `question:${questions[0].callId}`, questions });
    if (conv.plan?.status === "pending") out.push({ kind: "plan-proposal", key: `plan:${conv.plan.msgId}` });
    if (conv.tools.computer) out.push({ kind: "computer", key: "computer" });
    if (conv.mode === "workspace" && conv.workspace && missing) out.push({ kind: "folder-missing", key: `missing:${wsKey(conv.workspace)}`, path: conv.workspace });
    if (run && /^Connectors starting/i.test(run.activity ?? "")) {
      const sel = conv.tools.connectors;
      const names = servers
        .filter((s) => s.enabled && (sel === "all" || sel.includes(s.id)) && mcpStates[s.id]?.status === "connecting")
        .map((s) => s.name);
      out.push({ kind: "connectors", key: `connectors:${run.turnId}`, names });
    }
    if (run?.status === "paused") out.push({ kind: "paused", key: `paused:${run.turnId}`, run });
    if (spend && (budget.dailyUsd !== null || budget.monthlyUsd !== null)) {
      let text = "";
      if (budget.dailyUsd !== null && spend.day >= budget.dailyUsd) text = `Today's spend ${fmtCost(spend.day, spend.estimated)} of ${fmtCost(budget.dailyUsd)}`;
      else if (budget.monthlyUsd !== null && spend.month >= budget.monthlyUsd) text = `This month's spend ${fmtCost(spend.month, spend.estimated)} of ${fmtCost(budget.monthlyUsd)}`;
      const key = `budget:${new Date().toDateString()}`;
      if (text && !dismissed[key]) out.push({ kind: "budget", key, text });
    }
    const shared = findSharedFolderConflict(convId, convs, runs, defaultMode);
    if (shared && !dismissed[`shared:${shared.id}`]) out.push({ kind: "shared-folder", key: `shared:${shared.id}`, other: shared });
    const ctxLen = model?.caps.contextLength ?? model?.context_length;
    if (ctxLen && conv.lastContextTokens / ctxLen >= 0.85) {
      const key = `context:${convId}:${Math.floor((conv.lastContextTokens / ctxLen) * 20)}`;
      if (!dismissed[key]) out.push({ kind: "context", key, ratio: conv.lastContextTokens / ctxLen });
    }
    if (via && now - via.at < REMOTE_WINDOW_MS && !dismissed[`remote:${via.at}`]) out.push({ kind: "remote", key: `remote:${via.at}`, deviceName: via.name });
    for (const q of queued) out.push({ kind: "queued", key: `queued:${q.id}`, q });
    if (interrupted.length && !dismissed.interrupted) out.push({ kind: "interrupted", key: "interrupted", commands: interrupted });
    const others = needs.filter((id) => id !== convId).length;
    if (others) out.push({ kind: "elsewhere", key: "elsewhere", count: others });
    if (conv.todos?.length && conv.plan?.status !== "pending") {
      const done = conv.todos.filter((t) => t.status === "completed").length;
      const cur = conv.todos.find((t) => t.status === "in_progress")?.content;
      out.push({ kind: "plan-chip", key: "plan-chip", done, total: conv.todos.length, current: cur });
    }
    return orderAttention(out);
  }, [conv, approvals, questions, run, queued, model, defaultMode, budget, dismissed, missing, interrupted, spend, needs, runs, convs, via, now, mcpStates, servers, convId]);
}

export const AttentionBar = memo(function AttentionBar({ convId }: { convId: string }) {
  const items = useAttentionItems(convId);
  const [expanded, setExpanded] = useState(false);
  const { visible, hidden } = splitVisible(items, expanded);
  if (!items.length) return null;
  return (
    <div className="sh-attention" data-rc-focus="attention" role="region" aria-label="Needs attention">
      {visible.map((it) => (
        <AttentionRow key={it.key} item={it} convId={convId} />
      ))}
      {(hidden > 0 || (expanded && items.length > 2)) && (
        <button type="button" className="sh-att-more" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded ? "Show less" : `+${hidden} more`}
        </button>
      )}
    </div>
  );
});

function Row(p: { kind: AttentionKind; tone?: "warn" | "danger" | "info" | "neutral"; icon: IconName; children: ReactNode; actions?: ReactNode; onDismiss?: () => void }) {
  return (
    <div className={`sh-att-item sh-att-item--${p.tone ?? "neutral"}`} data-kind={p.kind}>
      <Icon name={p.icon} size={14} className="sh-att-icon" />
      <div className="sh-att-text">{p.children}</div>
      {p.actions && <div className="sh-att-actions">{p.actions}</div>}
      {p.onDismiss && <IconButton icon="x" label="Dismiss" size="xs" onClick={p.onDismiss} />}
    </div>
  );
}

function AttentionRow({ item, convId }: { item: Item; convId: string }) {
  switch (item.kind) {
    case "approval":
      return <ApprovalCard approvals={item.approvals} convId={convId} />;
    case "question":
      return <QuestionCard questions={item.questions} />;
    case "plan-proposal":
      return <PlanProposalRow convId={convId} />;
    case "plan-chip":
      return (
        <button type="button" className="sh-att-chip" onClick={() => openPaneInView("plan")}>
          <Icon name="list-check" size={14} />
          <span>
            Plan {item.done}/{item.total}
            {item.current ? ` · ${item.current}` : ""}
          </span>
          <Icon name="chevron-right" size={12} />
        </button>
      );
    case "computer":
      return (
        <Row kind="computer" tone="warn" icon="monitor" actions={<Button size="sm" variant="ghost" onClick={() => updateConversation(convId, (c) => ({ ...c, tools: { ...c.tools, computer: false } }), { touch: false })}>Turn off</Button>}>
          <strong>Controlling your screen</strong> · move the mouse to the top-left corner or press Esc in RouterChat to stop
        </Row>
      );
    case "folder-missing":
      return (
        <Row
          kind="folder-missing"
          tone="warn"
          icon="warning"
          actions={
            <>
              <Button size="sm" onClick={() => void locateWorkspace(item.path)}>
                Locate…
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void detachFromFolder(convId)}>
                Detach to chat
              </Button>
            </>
          }
        >
          <strong>Folder not found</strong> · {item.path}
        </Row>
      );
    case "connectors":
      return (
        <Row kind="connectors" icon="plug" actions={<Button size="sm" variant="ghost" onClick={() => hasEngine() && engine().skipConnectorWait(convId)}>Send without them</Button>}>
          Connectors starting…{item.names.length ? ` (${item.names.join(", ")})` : ""}
        </Row>
      );
    case "paused":
      if (item.run.pausedReason === "budget") {
        return (
          <Row kind="paused" tone="warn" icon="warning" actions={<Button size="sm" onClick={() => openSettings("usage")}>Budget settings</Button>}>
            Paused: spending budget reached
          </Row>
        );
      }
      if (item.run.pausedReason === "max-steps" || !item.run.error) {
        return (
          <Row
            kind="paused"
            tone="info"
            icon="play"
            actions={
              <>
                <Button size="sm" variant="primary" onClick={() => hasEngine() && void engine().continue(convId)}>
                  Continue
                </Button>
                <Button size="sm" variant="ghost" onClick={() => openSettings("agent", "maxAgentSteps")}>
                  Raise limit…
                </Button>
              </>
            }
          >
            Paused after {plural(item.run.step, "step")}
          </Row>
        );
      }
      return (
        <Row
          kind="paused"
          tone="warn"
          icon="warning"
          actions={
            <Button size="sm" variant="primary" onClick={() => hasEngine() && void engine().continue(convId)}>
              Continue
            </Button>
          }
        >
          {item.run.error}
        </Row>
      );
    case "budget":
      return (
        <Row kind="budget" tone="warn" icon="chart" actions={<Button size="sm" variant="ghost" onClick={() => openSettings("usage")}>Settings</Button>} onDismiss={() => dismissAttention(item.key)}>
          {item.text}
        </Row>
      );
    case "shared-folder":
      return (
        <Row kind="shared-folder" tone="warn" icon="workspace" actions={<Button size="sm" variant="ghost" onClick={() => void setActive(item.other.id)}>Open it</Button>} onDismiss={() => dismissAttention(item.key)}>
          Another session is editing this folder ("{item.other.title || "New chat"}")
        </Row>
      );
    case "context":
      return (
        <Row
          kind="context"
          tone={contextTone(item.ratio) === "danger" ? "danger" : "warn"}
          icon="database"
          actions={<Button size="sm" onClick={() => hasEngine() && void engine().compact(convId)}>Compact</Button>}
          onDismiss={() => dismissAttention(item.key)}
        >
          Context {Math.round(item.ratio * 100)}% full
        </Row>
      );
    case "remote":
      return (
        <Row
          kind="remote"
          tone="info"
          icon="phone"
          actions={
            <Button size="sm" variant="ghost" onClick={() => (getCommand("remote.settings") ? void runCommand("remote.settings") : openSettings("remote"))}>
              Disconnect…
            </Button>
          }
          onDismiss={() => dismissAttention(item.key)}
        >
          Remote session from {item.deviceName}
        </Row>
      );
    case "queued":
      return (
        <Row kind="queued" icon="history" onDismiss={() => hasEngine() && engine().cancelQueued(convId, item.q.id)}>
          Queued: <span className="sh-quote">'{item.q.text.length > 80 ? `${item.q.text.slice(0, 80)}…` : item.q.text}'</span>
        </Row>
      );
    case "interrupted":
      return (
        <Row
          kind="interrupted"
          icon="terminal"
          actions={
            <Button size="sm" variant="ghost" onClick={() => openOverlay({ kind: "json", title: "Stopped background commands", data: item.commands })}>
              Show
            </Button>
          }
          onDismiss={() => {
            dismissAttention("interrupted");
            patchShell({ interrupted: [] });
          }}
        >
          {plural(item.commands.length, "background command")} stopped when RouterChat closed
        </Row>
      );
    case "elsewhere":
      return (
        <Row kind="elsewhere" tone="warn" icon="bell" actions={<Button size="sm" variant="ghost" onClick={openAgents}>Review</Button>}>
          {plural(item.count, "other chat")} {item.count === 1 ? "needs" : "need"} you
        </Row>
      );
  }
}

/* ───────────────────────── approval card */

function ApprovalPreview({ a }: { a: PendingApproval }) {
  const p = a.preview;
  if (!p) return null;
  switch (p.kind) {
    case "command":
      return <pre className="sh-att-pre">{p.command}</pre>;
    case "diff": {
      const lines = p.hunks.filter((l) => l.type !== "gap").slice(0, 8);
      return (
        <div className="sh-att-diff">
          <div className="sh-att-diff-head">
            <span className="sh-ellipsis">{p.path}</span>
            <span className="sh-add">+{p.added}</span> <span className="sh-del">−{p.removed}</span>
          </div>
          <pre className="sh-att-pre">
            {lines.map((l, i) => (
              <span key={i} className={l.type === "add" ? "sh-add" : l.type === "del" ? "sh-del" : undefined}>
                {l.type === "add" ? "+ " : l.type === "del" ? "- " : "  "}
                {l.text}
                {"\n"}
              </span>
            ))}
          </pre>
        </div>
      );
    }
    case "paths":
      return (
        <ul className="sh-att-paths">
          {p.paths.slice(0, 4).map((x) => (
            <li key={x}>{x}</li>
          ))}
          {p.paths.length > 4 && <li>+{p.paths.length - 4} more</li>}
        </ul>
      );
    case "computer":
      return <div className="sh-att-desc">{p.description}</div>;
    case "json":
      return <pre className="sh-att-pre">{p.json.length > 400 ? `${p.json.slice(0, 400)}…` : p.json}</pre>;
  }
}

function ApprovalCard({ approvals, convId }: { approvals: PendingApproval[]; convId: string }) {
  const a = approvals[0];
  const allowRef = useRef<HTMLButtonElement>(null);
  const workspace = useStore(convStore, (s) => s.byId[convId]?.workspace);
  // the Allow button receives focus for a new approval, unless the user is typing somewhere
  useEffect(() => {
    const f = classifyFocus(document.activeElement);
    if (f === "composer" || f === "input") return;
    allowRef.current?.focus({ preventScroll: true });
  }, [a.callId]);
  const cwd = a.preview?.kind === "command" ? a.preview.cwd ?? workspace : undefined;
  const review = needsReview(a.preview, a.args);
  return (
    <div className="sh-approval" role="group" aria-label="Approval needed">
      <div className="sh-approval-head">
        <Icon name="shield" size={14} className="sh-warn" />
        <span className="sh-approval-title">{a.title}</span>
        {cwd && <span className="sh-muted">(in {folderName(cwd)}\)</span>}
        <span className="sh-approval-source">{approvalSourceLabel(a.source)}</span>
        {approvals.length > 1 && <span className="sh-muted">1 of {approvals.length}</span>}
      </div>
      {a.reason && <div className="sh-approval-reason">{a.reason}</div>}
      {a.outside.length > 0 && (
        <div className="sh-approval-outside">
          <Icon name="warning" size={12} /> Outside the folder: {a.outside.join(", ")}
        </div>
      )}
      <ApprovalPreview a={a} />
      <div className="sh-approval-actions">
        <Button ref={allowRef} size="sm" variant="primary" kbd={kbd("approval.allow")} onClick={() => decideApproval(a.callId, "once")}>
          Allow
        </Button>
        {a.canAlways && (
          <Button size="sm" onClick={() => decideApproval(a.callId, "always")} title={`Always allow ${a.alwaysKey}`}>
            Always allow{a.alwaysKey.startsWith("run_command:") ? ` ${a.alwaysKey.slice(12)}` : ""}
          </Button>
        )}
        <Button size="sm" variant="ghost" kbd={kbd("approval.deny")} onClick={() => decideApproval(a.callId, "deny")}>
          Deny
        </Button>
        {(review || a.preview?.kind === "diff") && (
          <Button size="sm" variant="ghost" icon="diff" onClick={() => openOverlay({ kind: "approval-review", callId: a.callId })}>
            Review
          </Button>
        )}
        {approvals.length > 1 && (
          <Button size="sm" variant="ghost" onClick={() => void allowAll(convId)}>
            Allow all {approvals.length}
          </Button>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── question card (ask_user) */

function buildQuestionAnswer(q: QuestionItem, selected: string[] | undefined, other: string | undefined): string | string[] | undefined {
  const trimmed = (other ?? "").trim();
  if (q.multiSelect) {
    const vals = [...(selected ?? [])];
    if (trimmed && !vals.includes(trimmed)) vals.push(trimmed);
    return vals.length ? vals : undefined;
  }
  if (trimmed) return trimmed;
  return selected?.[0];
}

function QuestionCard({ questions }: { questions: PendingQuestion[] }) {
  const pq = questions[0];
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});

  useEffect(() => {
    setSelected({});
    setOther({});
  }, [pq.callId]);

  const toggleOption = (q: QuestionItem, label: string) => {
    if (q.multiSelect) {
      setSelected((prev) => {
        const cur = prev[q.id] ?? [];
        const next = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
        return { ...prev, [q.id]: next };
      });
    } else {
      setSelected((prev) => ({ ...prev, [q.id]: prev[q.id]?.[0] === label ? [] : [label] }));
      setOther((prev) => (prev[q.id] ? { ...prev, [q.id]: "" } : prev));
    }
  };

  const setOtherValue = (q: QuestionItem, value: string) => {
    setOther((prev) => ({ ...prev, [q.id]: value }));
    if (!q.multiSelect && value.trim()) {
      setSelected((prev) => (prev[q.id]?.length ? { ...prev, [q.id]: [] } : prev));
    }
  };

  const answers = useMemo(() => {
    const out: Record<string, string | string[]> = {};
    let complete = pq.questions.length > 0;
    for (const q of pq.questions) {
      const val = buildQuestionAnswer(q, selected[q.id], other[q.id]);
      if (val === undefined) complete = false;
      else out[q.id] = val;
    }
    return { out, complete };
  }, [pq.questions, selected, other]);

  const submit = () => {
    if (!answers.complete || !hasEngine()) return;
    engine().answerQuestion(pq.callId, answers.out, "desktop");
  };

  const dismiss = () => {
    if (!hasEngine()) return;
    engine().answerQuestion(pq.callId, null, "desktop");
  };

  return (
    <div className="sh-question" data-kind="question" role="group" aria-label="Question from assistant">
      <div className="sh-question-head">
        <Icon name="message" size={14} className="sh-question-icon" />
        <span className="sh-approval-title">Question</span>
        {questions.length > 1 && <span className="sh-muted">1 of {questions.length}</span>}
      </div>
      <div className="sh-question-list">
        {pq.questions.map((q) => {
          const picked = selected[q.id] ?? [];
          const otherVal = other[q.id] ?? "";
          return (
            <div key={q.id} className="sh-question-item">
              <div className="sh-question-prompt">
                {q.header && <span className="sh-question-badge">{q.header}</span>}
                <span className="sh-question-text">{q.question}</span>
              </div>
              <div
                className="sh-question-options"
                role={q.multiSelect ? "group" : "radiogroup"}
                aria-label={q.header || q.question}
              >
                {q.options.map((opt) => {
                  const active = picked.includes(opt.label);
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      role={q.multiSelect ? "checkbox" : "radio"}
                      aria-checked={active}
                      className={`sh-q-opt${active ? " is-selected" : ""}`}
                      onClick={() => toggleOption(q, opt.label)}
                    >
                      <span className={`sh-q-mark${q.multiSelect ? " is-multi" : ""}`} aria-hidden="true">
                        {active && <Icon name="check" size={12} />}
                      </span>
                      <span className="sh-q-opt-body">
                        <span className="sh-q-opt-label">{opt.label}</span>
                        {opt.description && <span className="sh-q-opt-desc">{opt.description}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
              <input
                type="text"
                className="sh-q-other"
                placeholder="Other…"
                aria-label={`Other answer for ${q.header || q.question}`}
                value={otherVal}
                onChange={(e) => setOtherValue(q, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && answers.complete) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            </div>
          );
        })}
      </div>
      <div className="sh-approval-actions">
        <Button size="sm" variant="primary" disabled={!answers.complete} onClick={submit}>
          Submit
        </Button>
        <Button size="sm" variant="ghost" onClick={dismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}

/* ───────────────────────── plan proposal */

function PlanProposalRow({ convId }: { convId: string }) {
  const [menu, setMenu] = useState(false);
  const [revise, setRevise] = useState(false);
  const [text, setText] = useState("");
  const anchor = useRef<HTMLButtonElement>(null);
  const items: MenuItem[] = [
    { id: "ask", label: "Approve & run · Ask first", onSelect: () => hasEngine() && void engine().approvePlan(convId, "ask") },
    { id: "auto", label: "Approve & run · Auto-edit", onSelect: () => hasEngine() && void engine().approvePlan(convId, "auto-edit") },
  ];
  const send = () => {
    const t = text.trim();
    if (!t || !hasEngine()) return;
    void engine().revisePlan(convId, t);
    setText("");
    setRevise(false);
  };
  return (
    <Row
      kind="plan-proposal"
      tone="info"
      icon="plan"
      actions={
        <>
          <div className="sh-split">
            <Button size="sm" variant="primary" onClick={() => hasEngine() && void engine().approvePlan(convId, "ask")}>
              Approve & run
            </Button>
            <Menu items={items} open={menu} onOpenChange={setMenu} placement="top-end" trigger={<IconButton icon="chevron-down" label="Approve options" size="sm" variant="secondary" />} />
          </div>
          <Button ref={anchor} size="sm" variant="ghost" onClick={() => setRevise(!revise)}>
            Revise…
          </Button>
          <Popover open={revise} onOpenChange={setRevise} anchorRef={anchor} placement="top-end" width={360} label="Revise plan">
            <div className="sh-revise">
              <TextArea
                autoGrow
                maxHeight="200px"
                placeholder="What should change in the plan?"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || !e.shiftKey)) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              <div className="sh-pop-actions">
                <Button size="sm" variant="primary" disabled={!text.trim()} onClick={send}>
                  Send feedback
                </Button>
              </div>
            </div>
          </Popover>
          <Button size="sm" variant="ghost" onClick={() => openPaneInView("plan")}>
            View plan
          </Button>
        </>
      }
    >
      <strong>Plan ready</strong>
    </Row>
  );
}
