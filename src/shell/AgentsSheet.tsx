// Agents sheet (§2.3, Ctrl+Shift+A, lazy): every conversation with a run, a pending approval or a pending plan,
// across both modes, grouped Needs you · Running · Paused / error, with inline actions through engine().
import { memo, useMemo } from "react";
import type { ChatMessage } from "../core/types";
import { fmtCost } from "../core/format";
import { engine, hasEngine } from "../core/engine";
import { shallowEqual, useStore } from "../state/createStore";
import { convStore, libraryStore, msgStore, runStore } from "../state/stores";
import { closePage, openOverlay } from "../state/ui";
import { setActive } from "../state/actions";
import { Button, EmptyState, Sheet, StatusDot } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { groupAgents, turnCost, type AgentRow } from "./model/agents";
import { needsReview } from "./model/attention";
import { useElapsed } from "./hooks";
import { decideApproval } from "./services";

const EMPTY: Record<string, ChatMessage> = {};

export default function AgentsSheet({ onClose }: { onClose: () => void }) {
  const convs = useStore(convStore, (s) => s.byId);
  const runs = useStore(runStore, (s) => s.runs);
  const approvals = useStore(runStore, (s) => s.approvals);
  const questions = useStore(runStore, (s) => s.questions);
  const projects = useStore(libraryStore, (s) => s.projects);
  const groups = useMemo(() => groupAgents(convs, runs, approvals, (id) => projects[id]?.name, questions), [convs, runs, approvals, projects, questions]);
  return (
    <Sheet open onClose={onClose} title="Agents" width={480}>
      {groups.length === 0 ? (
        <EmptyState icon="bot" title="No agents running" description={`Start one from a workspace (${effectiveKeys("app.openFolder")[0] ?? "Ctrl+O"}).`} />
      ) : (
        <div className="sh-agents">
          {groups.map((g) => (
            <section key={g.id} className="sh-agents-group" aria-label={g.title}>
              <h3 className="sh-caps">
                {g.title} <span className="sh-count">{g.rows.length}</span>
              </h3>
              <ul>
                {g.rows.map((r) => (
                  <AgentRowView key={r.convId} row={r} onOpen={onClose} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </Sheet>
  );
}

const AgentRowView = memo(function AgentRowView({ row, onOpen }: { row: AgentRow; onOpen: () => void }) {
  const elapsed = useElapsed(row.run && (row.run.status === "running" || row.run.status === "waiting") ? row.run.startedAt : undefined);
  const byId = useStore(msgStore, (s) => s.byConv[row.convId]?.byId ?? EMPTY);
  const cost = useMemo(() => turnCost(Object.values(byId), row.run?.turnId), [byId, row.run?.turnId]);
  const a = row.approval;
  const open = () => {
    closePage();
    void setActive(row.convId);
    onOpen();
  };
  const status = row.status === "paused" ? "idle" : row.status;
  const q = row.question;
  const activity = a
    ? a.title
    : q
      ? q.questions[0]?.question || "Question waiting for your answer"
      : row.planPending
        ? "Plan ready for review"
        : row.run?.status === "error"
          ? row.run.error ?? "Error"
          : row.run?.status === "paused"
            ? row.run.pausedReason === "budget"
              ? "Paused: budget reached"
              : `Paused after ${row.run.step} steps`
            : row.run?.activity ?? "Working…";
  return (
    <li className="sh-agent">
      <div className="sh-agent-main">
        <span className="sh-agent-status">{status !== "idle" ? <StatusDot status={status} /> : <span className="sh-paused-glyph" aria-label="Paused">‖</span>}</span>
        <button type="button" className="sh-agent-title sh-ellipsis" onClick={open}>
          {row.title}
        </button>
        {row.where && <span className="sh-agent-where sh-ellipsis">{row.where}</span>}
      </div>
      <div className="sh-agent-sub">
        <span className="sh-ellipsis">{activity}</span>
        {elapsed && <span>{elapsed}</span>}
        {cost.known && <span>{fmtCost(cost.cost, cost.estimated)}</span>}
        {row.approvals > 1 && <span>{row.approvals} pending</span>}
      </div>
      <div className="sh-agent-actions">
        {a && needsReview(a.preview, a.args) ? (
          <Button size="sm" variant="primary" onClick={() => openOverlay({ kind: "approval-review", callId: a.callId })}>
            Review
          </Button>
        ) : a ? (
          <>
            <Button size="sm" variant="primary" onClick={() => decideApproval(a.callId, "once")}>
              Allow
            </Button>
            <Button size="sm" variant="ghost" onClick={() => decideApproval(a.callId, "deny")}>
              Deny
            </Button>
          </>
        ) : q ? (
          <Button size="sm" variant="primary" onClick={open}>
            Answer
          </Button>
        ) : null}
        {row.run && (row.run.status === "running" || row.run.status === "waiting") && (
          <Button size="sm" variant="ghost" icon="stop" onClick={() => hasEngine() && engine().stop(row.convId)}>
            Stop
          </Button>
        )}
        {row.run?.status === "paused" && row.run.pausedReason !== "budget" && (
          <Button size="sm" variant="ghost" icon="play" onClick={() => hasEngine() && void engine().continue(row.convId)}>
            Continue
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={open}>
          Open
        </Button>
      </div>
    </li>
  );
}, (a, b) => a.onOpen === b.onOpen && shallowEqual(a.row, b.row));
