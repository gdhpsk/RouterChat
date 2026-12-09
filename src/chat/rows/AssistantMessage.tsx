// Assistant message (§2.4): full width, no header; footer model · tokens · $cost · tok/s with Copy ·
// Regenerate · ⋯; version pager; pending state "Waiting for {provider}… Ns" + provider status; streaming via
// useLiveMessage with block-memoized Markdown; reasoning disclosure; errors as ErrorRow.
import { lazy, memo, Suspense, useState } from "react";
import type { ChatMessage, ToolCall } from "../../core/types";
import { fmtCost } from "../../core/format";
import { parseMcpToolName, toolTitle } from "../../core/toolinfo";
import { createStore, useStore } from "../../state/createStore";
import { useConversation, useLiveMessage, useRun, useSettings } from "../../state/hooks";
import { Icon, IconButton, Menu, Spinner, type MenuItem } from "../../ui";
import { fmtBytes, fmtDuration, providerLabelFor, statsParts } from "../helpers";
import { ChatMarkdown } from "../markdown/Markdown";
import { retrySecondsFromStatus } from "../model/errors";
import { patchMessage } from "../../state/actions";
import {
  branch,
  continueRun,
  copyMessage,
  cycleSpeechRate,
  deleteWithUndo,
  readAloud,
  readAloudStore,
  regenerate,
  showRaw,
  stopReadAloud,
} from "./actions";
import { ErrorRow } from "./ErrorRow";
import { useNow } from "./hooks";
import { InlineEditor } from "./InlineEditor";
import { AudioBlock, VideoBlock } from "./MediaBlocks";
import { Citations, GeneratedImages, Logprobs, Reasoning, VersionPager } from "./parts";
import { rewindItems } from "./UserMessage";

export const loadDecisionCard = () => import("./DecisionCard");
export const loadModalityCards = () => import("./ModalityCards");

const DecisionCard = lazy(() => loadDecisionCard().then((m) => ({ default: m.DecisionCard })));
const EmbeddingCard = lazy(() => loadModalityCards().then((m) => ({ default: m.EmbeddingCard })));
const RerankCard = lazy(() => loadModalityCards().then((m) => ({ default: m.RerankCard })));

/** messages whose token probabilities are shown */
const logprobStore = createStore<Record<string, boolean>>({});

function LiveToolCalls({ calls }: { calls: ToolCall[] }): JSX.Element | null {
  if (!calls.length) return null;
  return (
    <div className="ch-live-tools">
      {calls.map((c, i) => {
        const name = c.function.name || "tool";
        const mcp = parseMcpToolName(name);
        const label = mcp ? `${mcp.tool} · ${mcp.server}` : toolTitle(name, {}).verb;
        return (
          <div key={c.id || i} className="ch-live-tool">
            <Spinner size={12} />
            <span className="ch-live-tool-name">{label}</span>
            <span className="ch-live-tool-size">writing {fmtBytes(c.function.arguments.length)}…</span>
          </div>
        );
      })}
    </div>
  );
}

function PendingLine({ startedAt, provider, status, thinking }: { startedAt: number; provider: string; status?: string; thinking: boolean }): JSX.Element {
  const now = useNow(true, 1000);
  const secs = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <div className="ch-pending" aria-live="polite">
      {thinking ? (
        <span className="ch-shimmer">Thinking…</span>
      ) : (
        <>
          <span className="ch-typing" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span className="ch-pending-text">
            Waiting for {provider}… {secs}s
          </span>
        </>
      )}
      {status && <span className="ch-pending-status">{status}</span>}
    </div>
  );
}

export interface AssistantMessageProps {
  msg: ChatMessage;
  isLast: boolean;
  /** inside a turn group (intermediate text): smaller, no footer */
  compact?: boolean;
  enter?: boolean;
}

export const AssistantMessage = memo(function AssistantMessage({ msg, isLast, compact, enter }: AssistantMessageProps) {
  const conv = useConversation(msg.convId);
  const live = useLiveMessage(msg.pending ? msg.id : undefined);
  const run = useRun(msg.convId);
  const showStats = useSettings((s) => s.showStats);
  const developer = useSettings((s) => s.developerMode);
  const showLogprobs = useStore(logprobStore, (s) => !!s[msg.id]);
  const speaking = useStore(readAloudStore, (s) => s.msgId === msg.id);
  const speechRate = useStore(readAloudStore, (s) => s.rate);
  const [editing, setEditing] = useState(false);
  const [animate] = useState(!!enter);

  const pending = !!msg.pending;
  const content = live?.content ?? msg.content;
  const reasoning = live?.reasoning || msg.reasoning || "";
  const images = live?.images.length ? live.images : msg.images ?? [];
  const audio = live?.audio.length ? live.audio : msg.audio ?? [];
  const videos = live?.videos.length ? live.videos : msg.videos ?? [];
  const decision = live?.decision ?? msg.decision;
  const embedding = live?.embedding ?? msg.embedding;
  const rerank = live?.rerank ?? msg.rerank;
  const annotations = live?.annotations.length ? live.annotations : msg.annotations ?? [];
  const liveCalls = pending ? live?.toolCalls ?? [] : [];
  const hasOutput =
    !!content ||
    liveCalls.length > 0 ||
    images.length > 0 ||
    audio.length > 0 ||
    videos.length > 0 ||
    !!decision ||
    !!embedding ||
    !!rerank;
  const thinkingNow = pending && !content && !!reasoning;
  const waiting = pending && !hasOutput && !reasoning;
  const status = live?.status;
  const retryIn = pending ? retrySecondsFromStatus(status) : null;
  const provider = providerLabelFor(msg.stats?.providerId, msg.stats?.ref ?? conv?.model).label;
  const startedAt = live?.startedAt ?? run?.startedAt ?? msg.createdAt;
  const reasoningSummary = !!msg.reasoningDetails?.length && msg.reasoningDetails.every((d) => d.type !== "reasoning.text");
  const thoughtMs = !pending && msg.stats?.ttftMs && content ? msg.stats.ttftMs : live?.firstTokenAt && content ? live.firstTokenAt - live.startedAt : undefined;

  const footerVisible = !pending && !compact && !editing;
  const stats = footerVisible && showStats !== "never" ? statsParts(msg, fmtCost) : [];
  const busy = !!run;

  const menu: MenuItem[] = [];
  if (footerVisible) {
    if (developer) menu.push({ id: "edit", label: "Edit text", icon: "edit", disabled: busy, onSelect: () => setEditing(true) });
    if (isLast) menu.push({ id: "continue", label: "Continue", icon: "play", disabled: busy, onSelect: () => void continueRun(msg.convId) });
    menu.push({ id: "branch", label: "Branch to new chat", icon: "branch", onSelect: () => branch(msg.convId, msg.id) });
    menu.push(rewindItems(msg.convId, msg.id, conv?.mode ?? "chat"));
    if (msg.hasDebug) menu.push({ id: "raw", label: "View raw request/response", icon: "code", onSelect: () => void showRaw(msg.id) });
    if (msg.logprobs?.length)
      menu.push({
        id: "lp",
        type: "toggle",
        label: "Show token probabilities",
        checked: showLogprobs,
        onSelect: () => logprobStore.set((s) => ({ ...s, [msg.id]: !s[msg.id] })),
      });
    if (content)
      menu.push({
        id: "read",
        label: speaking ? "Stop reading" : "Read aloud",
        icon: speaking ? "stop" : "volume",
        onSelect: () => (speaking ? stopReadAloud() : readAloud(msg.id, content)),
      });
    menu.push({ id: "sep", type: "separator" }, { id: "delete", label: "Delete", icon: "trash", danger: true, disabled: busy, onSelect: () => deleteWithUndo(msg.convId, msg.id) });
  }

  const cls = [
    "ch-msg",
    "ch-msg--assistant",
    compact ? "ch-msg--step" : "",
    pending ? "ch-streaming" : "",
    animate ? "ch-enter" : "",
    isLast || showStats === "always" || speaking ? "ch-foot-pinned" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={cls} data-msg-id={msg.id}>
      {reasoning && (
        <Reasoning msgId={msg.id} text={reasoning} thinking={thinkingNow} thoughtMs={thoughtMs} tokens={msg.stats?.reasoningTokens} summary={reasoningSummary} />
      )}
      {waiting && <PendingLine startedAt={startedAt} provider={provider} status={retryIn !== null ? undefined : status} thinking={false} />}
      {pending && !waiting && status && retryIn === null && <div className="ch-pending-status ch-pending-status--inline">{status}</div>}
      {pending && retryIn !== null && <ErrorRow msg={msg} conv={conv} retryInSeconds={retryIn} />}
      {editing ? (
        <InlineEditor
          initial={msg.content}
          primaryLabel="Save"
          onPrimary={(t) => {
            setEditing(false);
            // Developer "Edit text" patches the reply in place (no new version, nothing is sent)
            patchMessage(msg.convId, msg.id, { content: t }, { persist: "now" });
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        content && (
          <div data-find-field="content">
            <ChatMarkdown text={content} msgId={msg.id} convId={msg.convId} workspace={conv?.mode === "workspace" ? conv.workspace ?? null : null} streaming={pending} />
          </div>
        )
      )}
      <LiveToolCalls calls={liveCalls} />
      {images.length > 0 && <GeneratedImages images={images} />}
      {audio.length > 0 && <AudioBlock audio={audio} messageText={content} />}
      {videos.length > 0 && <VideoBlock videos={videos} />}
      {decision && (
        <Suspense fallback={null}>
          <DecisionCard decision={decision} />
        </Suspense>
      )}
      {embedding && (
        <Suspense fallback={null}>
          <EmbeddingCard embedding={embedding} />
        </Suspense>
      )}
      {rerank && (
        <Suspense fallback={null}>
          <RerankCard rerank={rerank} />
        </Suspense>
      )}
      {annotations.length > 0 && <Citations annotations={annotations} />}
      {!pending && (msg.error || msg.errorCode) && <ErrorRow msg={msg} conv={conv} />}
      {showLogprobs && msg.logprobs?.length ? <Logprobs tokens={msg.logprobs} /> : null}
      {footerVisible && (
        <div className="ch-foot">
          <VersionPager convId={msg.convId} msgId={msg.id} />
          {content && <IconButton icon="copy" size="xs" label="Copy" onClick={() => copyMessage(msg)} />}
          <IconButton icon="refresh" size="xs" label="Regenerate" disabled={busy} onClick={() => void regenerate(msg.convId, msg.id)} />
          <Menu items={menu} placement="bottom-start" trigger={<IconButton icon="more-horizontal" size="xs" label="More actions" />} />
          {speaking && (
            <span className="ch-read-controls" role="group" aria-label="Read aloud controls">
              <button type="button" className="ch-read-btn ch-read-stop" onClick={stopReadAloud} aria-label="Stop reading aloud" title="Stop reading">
                <Icon name="stop" size={12} />
                <span>Stop</span>
              </button>
              <button
                type="button"
                className="ch-read-btn ch-read-rate"
                onClick={() => cycleSpeechRate()}
                aria-label={`Speech speed ${speechRate}x`}
                title="Cycle speech speed"
              >
                {speechRate}x
              </button>
            </span>
          )}
          {stats.length > 0 && (
            <span className="ch-stats" title={msg.stats?.model}>
              {stats.join(" · ")}
            </span>
          )}
          {msg.stats?.durationMs !== undefined && stats.length === 0 && showStats !== "never" && (
            <span className="ch-stats">{fmtDuration(msg.stats.durationMs)}</span>
          )}
        </div>
      )}
    </div>
  );
});
