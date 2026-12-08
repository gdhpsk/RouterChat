// Multi-model Compare / Arena grid: renders 2–4 sibling assistant responses sharing a compareGroup side by side,
// streaming in parallel via useLiveMessage, with per-column metrics, copy, and "Continue with this" branch selection.
import { memo, type CSSProperties } from "react";
import type { ChatMessage, Conversation } from "../../core/types";
import { fmtCost, shortModelName } from "../../core/format";
import { setLeaf } from "../../state/actions";
import { useLiveMessage } from "../../state/hooks";
import { Button, Icon, IconButton, ModelBadge, Spinner } from "../../ui";
import { fmtDuration, modelName, providerLabelFor } from "../helpers";
import { ChatMarkdown } from "../markdown/Markdown";
import { copyMessage } from "./actions";
import { ErrorRow } from "./ErrorRow";
import { useNow } from "./hooks";
import { Citations, GeneratedImages, Reasoning } from "./parts";

export interface CompareGroupProps {
  conv: Conversation;
  activeId: string;
  messages: ChatMessage[];
}

function fmtLatency(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return fmtDuration(ms);
}

function WaitingIndicator({ startedAt, provider, status }: { startedAt: number; provider: string; status?: string }): JSX.Element {
  const now = useNow(true, 1000);
  const secs = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <div className="ch-pending" aria-live="polite">
      <Spinner size={12} label="Waiting" />
      <span className="ch-pending-text">
        Waiting for {provider}… {secs}s
      </span>
      {status && <span className="ch-pending-status">{status}</span>}
    </div>
  );
}

const CompareColumn = memo(function CompareColumn({
  conv,
  msg,
  active,
}: {
  conv: Conversation;
  msg: ChatMessage;
  active: boolean;
}) {
  const live = useLiveMessage(msg.pending ? msg.id : undefined);
  const pending = !!msg.pending;
  const content = live?.content ?? msg.content;
  const reasoning = live?.reasoning || msg.reasoning || "";
  const images = live?.images.length ? live.images : msg.images ?? [];
  const annotations = live?.annotations.length ? live.annotations : msg.annotations ?? [];
  const thinkingNow = pending && !content && !!reasoning;
  const waiting = pending && !content && !reasoning && images.length === 0;
  const status = live?.status;

  const ref = msg.stats?.ref;
  const label = ref ? modelName(ref) : msg.stats?.model ? shortModelName(msg.stats.model) : "Model";
  const prov = providerLabelFor(msg.stats?.providerId, ref ?? conv.model);
  const startedAt = live?.startedAt ?? msg.createdAt;
  const thoughtMs =
    !pending && msg.stats?.ttftMs && content
      ? msg.stats.ttftMs
      : live?.firstTokenAt && content
        ? live.firstTokenAt - live.startedAt
        : undefined;
  const reasoningSummary = !!msg.reasoningDetails?.length && msg.reasoningDetails.every((d) => d.type !== "reasoning.text");

  const stats = msg.stats;
  const totalTokens =
    stats && (stats.promptTokens !== undefined || stats.completionTokens !== undefined)
      ? (stats.promptTokens ?? 0) + (stats.completionTokens ?? 0)
      : undefined;
  const tokenBreakdown =
    stats && (stats.promptTokens !== undefined || stats.completionTokens !== undefined)
      ? `${(stats.promptTokens ?? 0).toLocaleString()} prompt → ${(stats.completionTokens ?? 0).toLocaleString()} completion`
      : undefined;

  return (
    <article
      className={`ch-compare-col${active ? " is-active" : ""}${pending ? " ch-streaming" : ""}`}
      data-msg-id={msg.id}
      data-compare-active={active ? "true" : "false"}
      aria-label={`${label} (${prov.label})${active ? ", active branch" : ""}`}
    >
      <header className="ch-compare-head">
        <ModelBadge providerId={prov.id} size={16} />
        <span className="ch-compare-model" title={ref ?? stats?.model ?? label}>
          {label}
        </span>
        <span className="ch-compare-provider" title={prov.label}>
          {prov.label}
        </span>
        {active && (
          <span className="ch-compare-active-badge">
            <Icon name="check" size={12} /> Active
          </span>
        )}
        <span className="ch-compare-head-actions">
          <IconButton
            icon="copy"
            size="xs"
            label={`Copy ${label} response`}
            disabled={!content}
            onClick={() => copyMessage({ ...msg, content })}
          />
        </span>
      </header>

      <div className="ch-compare-body">
        {reasoning && (
          <Reasoning
            msgId={msg.id}
            text={reasoning}
            thinking={thinkingNow}
            thoughtMs={thoughtMs}
            tokens={stats?.reasoningTokens}
            summary={reasoningSummary}
          />
        )}
        {waiting && <WaitingIndicator startedAt={startedAt} provider={prov.label} status={status} />}
        {pending && !waiting && status && <div className="ch-pending-status ch-pending-status--inline">{status}</div>}
        {content && (
          <div data-find-field="content">
            <ChatMarkdown
              text={content}
              msgId={msg.id}
              convId={msg.convId}
              workspace={conv.mode === "workspace" ? conv.workspace ?? null : null}
              streaming={pending}
            />
          </div>
        )}
        {images.length > 0 && <GeneratedImages images={images} />}
        {annotations.length > 0 && <Citations annotations={annotations} />}
        {!pending && (msg.error || msg.errorCode) && <ErrorRow msg={msg} conv={conv} />}
      </div>

      <footer className="ch-compare-foot">
        <div className="ch-compare-metrics">
          {pending ? (
            <span className="ch-compare-metric">Streaming…</span>
          ) : (
            <>
              {stats?.durationMs !== undefined && <span className="ch-compare-metric">{fmtLatency(stats.durationMs)}</span>}
              {totalTokens !== undefined && (
                <span className="ch-compare-metric" title={tokenBreakdown}>
                  {totalTokens.toLocaleString()} tok
                </span>
              )}
              {stats?.cost !== undefined && (
                <span className="ch-compare-metric">{fmtCost(stats.cost, stats.costEstimated)}</span>
              )}
            </>
          )}
        </div>
        <div className="ch-compare-pick">
          {active ? (
            <span className="ch-compare-selected">
              <Icon name="check" size={12} /> Active branch
            </span>
          ) : (
            <Button size="sm" variant="secondary" onClick={() => setLeaf(msg.convId, msg.id)}>
              Continue with this
            </Button>
          )}
        </div>
      </footer>
    </article>
  );
});

export const CompareGroup = memo(function CompareGroup({ conv, activeId, messages }: CompareGroupProps) {
  const cols = Math.max(2, Math.min(4, messages.length));
  const style = { ["--cmp-cols" as string]: String(cols) } as CSSProperties;
  return (
    <div
      className="ch-compare"
      data-compare-group={messages[0]?.compareGroup}
      data-cols={messages.length}
      role="region"
      aria-label={`Model comparison (${messages.length} models)`}
    >
      <div className="ch-compare-grid" style={style}>
        {messages.map((m) => (
          <CompareColumn key={m.id} conv={conv} msg={m} active={m.id === activeId} />
        ))}
      </div>
    </div>
  );
});
