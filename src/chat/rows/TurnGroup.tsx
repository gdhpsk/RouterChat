// Turn group (§2.4): "Worked for 1m 12s · 9 steps · $0.14 ▾" — expanded while running, collapsed after unless it
// contains errors or pending approvals; consecutive read-only steps fold into "Read 4 files ▸".
import { memo } from "react";
import type { ChatMessage } from "../../core/types";
import { fmtCost } from "../../core/format";
import { useStore } from "../../state/createStore";
import { useRun } from "../../state/hooks";
import { runStore } from "../../state/stores";
import { Button, Icon, runCommand, Spinner } from "../../ui";
import { fmtDuration } from "../helpers";
import type { FoldStep, TurnChanges, TurnModel, TurnStep } from "../model/groupTurns";
import { foldOpenStore, groupOpenStore, setFoldOpen, setGroupOpen } from "../state";
import { undoTurn } from "./actions";
import { AssistantMessage } from "./AssistantMessage";
import { useNow } from "./hooks";
import { ToolRow } from "./ToolRow";

export const NoticeRow = memo(function NoticeRow({ msg }: { msg: ChatMessage }) {
  return (
    <div className="ch-notice" role="note" data-msg-id={msg.id}>
      <span className="ch-notice-text" data-find-field="content">
        {msg.content}
      </span>
    </div>
  );
});

function FoldRow({ step, convId, runActive }: { step: FoldStep; convId: string; runActive: boolean }): JSX.Element {
  const open = useStore(foldOpenStore, (s) => !!s[step.key]);
  return (
    <div className={`ch-fold${open ? " is-open" : ""}`}>
      <button type="button" className="ch-fold-head" aria-expanded={open} onClick={() => setFoldOpen(step.key, !open)}>
        <span className="ch-tool-status">
          <Icon name="check" size={14} />
        </span>
        <span className="ch-fold-label">{step.label}</span>
        <Icon name="chevron-right" size={12} className="ch-chev" />
      </button>
      {open && (
        <div className="ch-fold-body">
          {step.steps.map((s) => (
            <ToolRow key={s.key} step={s} convId={convId} runActive={runActive} />
          ))}
        </div>
      )}
    </div>
  );
}

function Step({ step, convId, runActive }: { step: TurnStep; convId: string; runActive: boolean }): JSX.Element {
  switch (step.kind) {
    case "text":
      return <AssistantMessage msg={step.msg} isLast={false} compact />;
    case "tool":
      return <ToolRow step={step} convId={convId} runActive={runActive} />;
    case "fold":
      return <FoldRow step={step} convId={convId} runActive={runActive} />;
    case "notice":
      return <NoticeRow msg={step.msg} />;
  }
}

export const TurnGroup = memo(function TurnGroup({ turn, convId }: { turn: TurnModel; convId: string }) {
  const run = useRun(convId);
  const running = !!run && run.turnId === turn.turnId;
  const hasApproval = useStore(runStore, (s) => turn.callIds.some((id) => !!s.approvals[id]));
  const userOpen = useStore(groupOpenStore, (s) => s[turn.key]);
  const now = useNow(running, 1000);
  const open = userOpen ?? (running || hasApproval || turn.hasErrors);
  const steps = turn.toolCount;
  const parts: string[] = [];
  if (running) parts.push(`Working… ${fmtDuration(now - (run?.startedAt ?? turn.startedAt))}`);
  else parts.push(`Worked for ${fmtDuration(turn.endedAt - turn.startedAt)}`);
  parts.push(`${steps.toLocaleString()} step${steps === 1 ? "" : "s"}`);
  if (turn.hasCost) parts.push(fmtCost(turn.cost, turn.costEstimated));
  const activity = running ? run?.activity : undefined;

  return (
    <div className={`ch-group${open ? " is-open" : ""}${running ? " is-running" : ""}`} data-turn={turn.turnId}>
      <button type="button" className="ch-group-head" aria-expanded={open} onClick={() => setGroupOpen(turn.key, !open)}>
        {running ? <Spinner size={12} /> : hasApproval ? <Icon name="shield" size={14} /> : turn.hasErrors ? <span className="ch-tool-glyph-err">!</span> : null}
        <span className="ch-group-title">{parts.join(" · ")}</span>
        {activity && <span className="ch-group-activity">{activity}</span>}
        <Icon name="chevron-down" size={12} className="ch-chev" />
      </button>
      {open && (
        <div className="ch-group-body">
          {turn.steps.map((s) => (
            <Step key={s.key} step={s} convId={convId} runActive={running} />
          ))}
        </div>
      )}
    </div>
  );
});

/** Post-turn footer "4 files changed +48 −12 · Review · Undo turn" (hidden while the turn runs). */
export const ChangesFooter = memo(function ChangesFooter({ turn, convId, changes }: { turn: TurnModel; convId: string; changes: TurnChanges }) {
  const run = useRun(convId);
  if (run && run.turnId === turn.turnId) return null;
  return (
    <div className="ch-changes" role="group" aria-label="Files changed in this turn">
      <Icon name="diff" size={14} />
      <span className="ch-changes-text" title={changes.paths.join("\n")}>
        {changes.files} file{changes.files === 1 ? "" : "s"} changed
      </span>
      <span className="ch-diffstat">
        <span className="ch-add">+{changes.added}</span> <span className="ch-del">−{changes.removed}</span>
      </span>
      <span className="ch-changes-spacer" />
      <Button size="sm" variant="ghost" onClick={() => void runCommand("changes.reviewTurn", turn.turnId)}>
        Review
      </Button>
      <Button size="sm" variant="ghost" icon="undo" onClick={() => void undoTurn(convId, turn.turnId, changes.files)}>
        Undo turn
      </Button>
    </div>
  );
});
