// Inspector ▸ Plan (§2.7): the agent's todo list and the plan proposal (Markdown) with Approve & run ▾, Revise and
// per-block comments that are sent back as feedback.
import { useMemo, useState } from "react";
import type { PaneProps } from "../ui/registry/panes";
import type { PlanProposal, Todo } from "../core/types";
import { errorText } from "../core/tauri";
import { relativeTime } from "../core/format";
import { useConversation } from "../state/hooks";
import { Badge, Button, EmptyState, Icon, IconButton, Menu, SimpleMarkdown, TextArea, type MenuItem } from "../ui";
import { toast } from "../ui/registry/toastStore";
import { SectionHeader } from "./common";
import { maybeEngine } from "./engineEvents";
import { buildPlanFeedback, splitPlanBlocks } from "./planBlocks";
import "./workspace.css";

export default function PlanPane({ convId }: PaneProps): JSX.Element {
  const conv = useConversation(convId);
  const todos = conv?.todos ?? [];
  const plan = conv?.plan;
  if (!conv || (!todos.length && !plan)) {
    return (
      <EmptyState
        icon="plan"
        title="No plan yet"
        description="Switch to Plan mode (Shift+Tab in an empty composer) to have the agent propose one."
        actions={
          conv?.mode === "workspace" && conv.agentMode !== "plan" ? (
            <Button
              icon="plan"
              onClick={() => {
                const eng = maybeEngine();
                if (eng && convId) void eng.runSlash(convId, "/plan").catch((e) => toast.show({ text: errorText(e), tone: "danger" }));
              }}
            >
              Switch to Plan mode
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <div className="ws-pane ws-plan">
      <div className="ws-scroll">
        {plan && convId && <PlanProposalView key={`${plan.msgId}|${plan.createdAt}`} convId={convId} plan={plan} />}
        {todos.length > 0 && <TodoSection todos={todos} />}
      </div>
    </div>
  );
}

/* ───────────────────────── todos */

function TodoSection({ todos }: { todos: Todo[] }): JSX.Element {
  const done = todos.filter((t) => t.status === "completed").length;
  return (
    <section className="ws-section" aria-label="Tasks">
      <SectionHeader title="Tasks" meta={`${done}/${todos.length}`} />
      <ul className="ws-todos" role="list">
        {todos.map((t, i) => (
          <li key={i} className={`ws-todo ws-todo--${t.status}`}>
            <span className="ws-todo-box" role="img" aria-label={t.status === "completed" ? "Done" : t.status === "in_progress" ? "In progress" : "Pending"}>
              {t.status === "completed" ? <Icon name="check" size={12} /> : t.status === "in_progress" ? <span className="ws-todo-dot" /> : null}
            </span>
            <span className="ws-todo-text">{t.content}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ───────────────────────── plan proposal */

const STATUS: Record<PlanProposal["status"], { label: string; tone: "warn" | "ok" | "info" | "neutral" }> = {
  pending: { label: "Waiting for you", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
  revised: { label: "Revision requested", tone: "info" },
  rejected: { label: "Rejected", tone: "neutral" },
};

function PlanProposalView({ convId, plan }: { convId: string; plan: PlanProposal }): JSX.Element {
  const blocks = useMemo(() => splitPlanBlocks(plan.markdown), [plan.markdown]);
  const [comments, setComments] = useState<Record<number, string>>({});
  const [editing, setEditing] = useState<number | null>(null);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [general, setGeneral] = useState("");
  const [busy, setBusy] = useState<"approve" | "revise" | null>(null);
  const pending = plan.status === "pending";
  const commentCount = Object.values(comments).filter((c) => c.trim()).length;
  const st = STATUS[plan.status];

  const approve = async (mode: "ask" | "auto-edit") => {
    const eng = maybeEngine();
    if (!eng) return;
    setBusy("approve");
    try {
      const fb = buildPlanFeedback(blocks, comments, general);
      await eng.approvePlan(convId, mode, fb || undefined);
    } catch (e) {
      toast.show({ text: `Couldn't start the plan: ${errorText(e)}`, tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const revise = async () => {
    const eng = maybeEngine();
    if (!eng) return;
    const fb = buildPlanFeedback(blocks, comments, general);
    if (!fb) {
      setReviseOpen(true);
      return;
    }
    setBusy("revise");
    try {
      await eng.revisePlan(convId, fb);
      setComments({});
      setGeneral("");
      setReviseOpen(false);
    } catch (e) {
      toast.show({ text: `Couldn't send the feedback: ${errorText(e)}`, tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const approveItems: MenuItem[] = [
    { id: "ask", label: "Approve & run · Ask first", hint: "Asks before editing files or running commands", icon: "shield", onSelect: () => void approve("ask") },
    { id: "auto", label: "Approve & run · Auto-edit", hint: "Edits files freely; asks before commands", icon: "zap", onSelect: () => void approve("auto-edit") },
  ];

  return (
    <section className="ws-section ws-plan-proposal" aria-label="Plan proposal">
      <SectionHeader
        title="Plan"
        meta={
          <>
            <Badge tone={st.tone}>{st.label}</Badge> <span className="ws-muted ws-small">{relativeTime(plan.createdAt)}</span>
          </>
        }
      />
      <div className="ws-plan-body">
        {blocks.map((b, i) => (
          <div key={i} className={`ws-plan-block${comments[i]?.trim() ? " has-comment" : ""}`}>
            <div className="ws-plan-block-main">
              {b.kind === "rule" ? <hr className="ws-plan-rule" /> : <SimpleMarkdown text={b.text} className="ws-plan-md" />}
              {pending && b.kind !== "rule" && (
                <span className="ws-plan-block-actions">
                  <IconButton icon="message" label={comments[i] ? "Edit comment" : "Comment on this line"} size="xs" active={!!comments[i]} onClick={() => setEditing(editing === i ? null : i)} />
                </span>
              )}
            </div>
            {pending && (editing === i || comments[i]) && (
              <div className="ws-plan-comment">
                {editing === i ? (
                  <TextArea
                    autoFocus
                    rows={2}
                    autoGrow
                    maxHeight="30vh"
                    aria-label="Comment"
                    placeholder="What should change here?"
                    value={comments[i] ?? ""}
                    onChange={(e) => setComments((c) => ({ ...c, [i]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" || (e.key === "Enter" && e.ctrlKey)) {
                        e.preventDefault();
                        e.stopPropagation();
                        setEditing(null);
                      }
                    }}
                    onBlur={() => setEditing(null)}
                  />
                ) : (
                  <button type="button" className="ws-plan-comment-text" onClick={() => setEditing(i)}>
                    <Icon name="message" size={12} /> {comments[i]}
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
      {pending && (
        <div className="ws-plan-actions">
          {reviseOpen && (
            <TextArea
              autoFocus
              rows={3}
              autoGrow
              maxHeight="30vh"
              aria-label="Feedback for the plan"
              placeholder="What should the agent change in the plan?"
              value={general}
              onChange={(e) => setGeneral(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.ctrlKey) {
                  e.preventDefault();
                  void revise();
                }
              }}
            />
          )}
          <div className="ws-plan-buttons">
            {commentCount > 0 && <span className="ws-muted ws-small">{commentCount} comment{commentCount === 1 ? "" : "s"} will be sent</span>}
            <span className="ws-grow" />
            <Button size="sm" onClick={() => void revise()} loading={busy === "revise"} disabled={busy === "approve"}>
              {reviseOpen || commentCount ? "Send feedback" : "Revise"}
            </Button>
            <span className="ws-split-btn">
              <Button size="sm" variant="primary" icon="play" onClick={() => void approve("ask")} loading={busy === "approve"} disabled={busy === "revise"}>
                Approve & run
              </Button>
              <Menu items={approveItems} placement="bottom-end" trigger={<IconButton icon="chevron-down" label="More ways to run" size="sm" variant="secondary" disabled={!!busy} />} />
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
