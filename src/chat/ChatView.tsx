// ChatView (§4.7): the active conversation's message list, or its empty state when useIsEmpty(activeId)
// (never derived from the path, which is [] while loading); skeleton after 300 ms while loading; InlineError
// on load failure. Every region is wrapped in an ErrorBoundary.
import { lazy, Suspense, useMemo } from "react";
import { downloadBlob } from "../core/format";
import { ensureMessages, exportRawBackup } from "../state/actions";
import { useStore } from "../state/createStore";
import { msgStore } from "../state/stores";
import { useConversation, useIsEmpty, useMessagesStatus, useUi } from "../state/hooks";
import { Button, ErrorBoundary, InlineError, Skeleton, toast } from "../ui";
import { EmptyChat, EmptyWorkspace, NoFolders } from "./EmptyStates";
import { FindBar } from "./find/FindBar";
import { perfEnabled, perfMark } from "./perf/perf";
import "./chat.css";

const PerfHud = lazy(() => import("./perf/PerfHud").then((m) => ({ default: m.PerfHud })));

/** The message list (rows, Markdown, highlighting) is its own chunk, preloaded by registerChat() at startup so the
 *  entry stays small; until it resolves the list shows the (delayed) skeleton, so nothing flashes. */
export const loadMessageList = () => import("./MessageList");
const MessageList = lazy(() => loadMessageList().then((m) => ({ default: m.MessageList })));

function LoadError({ convId, error }: { convId: string; error?: string }): JSX.Element {
  return (
    <div className="ch-load-error">
      <InlineError message="Couldn't load this chat" details={error} onRetry={() => void ensureMessages(convId)} />
      <Button
        size="sm"
        variant="ghost"
        icon="download"
        onClick={() =>
          void exportRawBackup()
            .then((b) => downloadBlob(`routerchat-raw-backup-${new Date().toISOString().slice(0, 10)}.json`, b))
            .catch((e: unknown) => toast.show({ text: `Export failed: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" }))
        }
      >
        Export raw
      </Button>
    </div>
  );
}

function ConversationView({ convId }: { convId: string }): JSX.Element | null {
  const conv = useConversation(convId);
  const empty = useIsEmpty(convId);
  const status = useMessagesStatus(convId);
  const error = useStore(msgStore, (s) => s.byConv[convId]?.error);
  if (!conv) return null;
  if (empty) {
    return (
      <ErrorBoundary region="chat-empty">
        {conv.mode === "workspace" ? <EmptyWorkspace conv={conv} /> : <EmptyChat convId={convId} />}
      </ErrorBoundary>
    );
  }
  if (status === "error") return <LoadError convId={convId} error={error} />;
  if (status !== "ready") {
    return (
      <div className="ch-loading">
        <Skeleton rows={6} delayMs={300} />
      </div>
    );
  }
  return (
    <ErrorBoundary region="chat-list">
      <Suspense
        fallback={
          <div className="ch-loading">
            <Skeleton rows={6} delayMs={300} />
          </div>
        }
      >
        <MessageList conv={conv} />
      </Suspense>
    </ErrorBoundary>
  );
}

/** Active conversation's message list, or its empty state (§2.15). */
export function ChatView(): JSX.Element {
  const activeId = useUi((s) => s.activeId);
  const view = useUi((s) => s.view);
  // "chat-switch" mark for the perf HUD (measured to the list's first paint)
  useMemo(() => perfMark("chat-switch", { convId: activeId }), [activeId]);
  const hud = import.meta.env.DEV && perfEnabled();
  return (
    <div className="ch-view">
      <FindBar />
      {activeId ? <ConversationView key={activeId} convId={activeId} /> : view === "workspace" ? <NoFolders /> : <EmptyChat convId={null} />}
      {hud && (
        <Suspense fallback={null}>
          <PerfHud />
        </Suspense>
      )}
    </div>
  );
}
