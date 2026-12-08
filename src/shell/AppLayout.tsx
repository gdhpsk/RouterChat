// AppLayout (§4.7): title bar, sidebar / icon rail, main column (chat view + attention bar + composer), inspector,
// pages (Settings / Library / Onboarding replace sidebar + main), OverlayHost, ToastHost, palette, Agents sheet.
import { lazy, Suspense, useState, type ReactNode } from "react";
import { useIsEmpty, useSettings, useUi } from "../state/hooks";
import { setNotice } from "../state/ui";
import { updateSettings } from "../state/actions";
import { Button, EmptyState, ErrorBoundary, Icon, InlineError, Skeleton } from "../ui";
import { ToastHost } from "../ui/registry/toast";
import { effectiveKeys } from "../ui/registry/keymap";
import { AttentionBar } from "./AttentionBar";
import { Inspector } from "./Inspector";
import { OverlayHost } from "./OverlayHost";
import { Rail } from "./Rail";
import { Sidebar } from "./Sidebar";
import { TitleBar } from "./TitleBar";
import { useShellEffects } from "./effects";
import { useBreakpoint } from "./hooks";
import { recentWorkspaces } from "./model/newTarget";
import { newInView, newInWorkspace, openFolderFlow } from "./services";
import { patchShell, useShell } from "./store";

const AgentsSheet = lazy(() => import("./AgentsSheet"));
/** lazy (keeps the entry small); preloaded on idle by useShellEffects so Ctrl+K opens instantly */
const CommandPalette = lazy(() => import("./CommandPalette").then((m) => ({ default: m.CommandPalette })));

export interface AppLayoutProps {
  /** <ChatView/> (P10) */
  chatView: ReactNode;
  /** <ComposerArea/> (P11) */
  composer: ReactNode;
  /** <SettingsPage/> (P12, lazy) */
  settingsPage: ReactNode;
  /** <LibraryPage/> (P14, lazy) */
  libraryPage: ReactNode;
  /** <Onboarding/> (P12, lazy) */
  onboarding: ReactNode;
  /** <ModelPickerHost/> (P11). Custom overlays (e.g. remote pairing) come from registerOverlay (§4.6.7) */
  overlays?: ReactNode;
}

const kbd = (id: string) => effectiveKeys(id)[0];

export function AppLayout(p: AppLayoutProps): JSX.Element {
  useShellEffects();
  const bp = useBreakpoint();
  const pageKind = useUi((s) => s.page.kind);
  const sidebarOpen = useUi((s) => s.sidebar.open);
  const railOpen = useShell((s) => s.railOpen);
  const agentsOpen = useShell((s) => s.agentsOpen);
  const paletteOpen = useUi((s) => s.palette.open);
  const pageNode = pageKind === "settings" ? p.settingsPage : pageKind === "library" ? p.libraryPage : pageKind === "onboarding" ? p.onboarding : null;
  const onPage = pageKind !== "app";
  return (
    <div className="sh-app" data-bp={bp}>
      <ErrorBoundary region="titlebar" compact>
        <TitleBar compact={bp === "narrow"} />
      </ErrorBoundary>
      <div className="sh-body">
        <div className="sh-shell" hidden={onPage}>
          {bp === "narrow" ? (
            <ErrorBoundary region="rail" compact>
              <Rail />
            </ErrorBoundary>
          ) : (
            sidebarOpen && (
              <ErrorBoundary region="sidebar">
                <Sidebar />
              </ErrorBoundary>
            )
          )}
          {bp === "narrow" && railOpen && (
            <>
              <div className="sh-scrim sh-scrim--rail" aria-hidden="true" onClick={() => patchShell({ railOpen: false })} />
              <ErrorBoundary region="sidebar">
                <Sidebar overlay onNavigate={() => patchShell({ railOpen: false })} />
              </ErrorBoundary>
            </>
          )}
          <div className="sh-work">
            <MainColumn chatView={p.chatView} composer={p.composer} />
            <ErrorBoundary region="inspector">
              <Inspector bp={bp} />
            </ErrorBoundary>
          </div>
        </div>
        {onPage && (
          <div className="sh-page">
            <ErrorBoundary region={`page:${pageKind}`}>
              <Suspense fallback={<PageLoading />}>{pageNode}</Suspense>
            </ErrorBoundary>
          </div>
        )}
      </div>
      <ErrorBoundary region="overlays" compact>
        <OverlayHost />
      </ErrorBoundary>
      {p.overlays && (
        <ErrorBoundary region="overlays:app" compact>
          {p.overlays}
        </ErrorBoundary>
      )}
      {paletteOpen && (
        <ErrorBoundary region="palette" compact>
          <Suspense fallback={null}>
            <CommandPalette />
          </Suspense>
        </ErrorBoundary>
      )}
      {agentsOpen && (
        <ErrorBoundary region="agents" compact>
          <Suspense fallback={null}>
            <AgentsSheet onClose={() => patchShell({ agentsOpen: false })} />
          </Suspense>
        </ErrorBoundary>
      )}
      <ToastHost />
    </div>
  );
}

function PageLoading() {
  return (
    <div className="sh-page-loading">
      <Skeleton rows={6} />
    </div>
  );
}

/* ───────────────────────── main column */

function MainColumn({ chatView, composer }: { chatView: ReactNode; composer: ReactNode }) {
  const activeId = useUi((s) => s.activeId);
  const view = useUi((s) => s.view);
  // empty-state centering is decided by messageCount (never by the loaded path, §4.7)
  const isEmpty = useIsEmpty(activeId);
  if (!activeId) {
    return (
      <main className="sh-main sh-main--first">
        <NoticeCard />
        <FirstUse view={view} />
      </main>
    );
  }
  return (
    <main className={`sh-main${isEmpty ? " sh-main--empty" : ""}`}>
      <NoticeCard />
      <div className="sh-chat">
        <ErrorBoundary region="chat">{chatView}</ErrorBoundary>
      </div>
      <div className="sh-dock">
        <ErrorBoundary region="attention" compact>
          <AttentionBar convId={activeId} />
        </ErrorBoundary>
        <EscHint />
        <ErrorBoundary region="composer">{composer}</ErrorBoundary>
      </div>
    </main>
  );
}

function EscHint() {
  const armed = useShell((s) => s.escArmedAt !== null);
  if (!armed) return null;
  return (
    <div className="sh-esc-hint" role="status" aria-live="assertive">
      Press <kbd>Esc</kbd> again to stop
    </div>
  );
}

function FirstUse({ view }: { view: "chat" | "workspace" }) {
  const workspaces = useSettings((s) => s.workspaces);
  if (view === "chat")
    return (
      <div className="sh-first">
        <EmptyState
          icon="message"
          title="No chats yet"
          actions={
            <Button variant="primary" icon="plus" kbd={kbd("app.newInView")} onClick={() => newInView()}>
              Start a chat
            </Button>
          }
        />
      </div>
    );
  const recent = recentWorkspaces(workspaces);
  return (
    <div className="sh-first">
      <EmptyState
        icon="folder-open"
        title="Open a folder to let an agent work in it"
        description="The agent can read, edit and run commands in that folder. You approve what it does."
        actions={
          <div className="sh-first-actions">
            <Button variant="primary" icon="folder-open" kbd={kbd("app.openFolder")} onClick={() => void openFolderFlow()}>
              Open folder…
            </Button>
            {recent.length > 0 && (
              <div className="sh-first-recent">
                <div className="sh-caps">Recent folders</div>
                {recent.map((r) => (
                  <button key={r.path} type="button" className="sh-first-folder" title={r.path} onClick={() => newInWorkspace(r.path)}>
                    <Icon name="folder" size={14} />
                    <span className="sh-ellipsis">{r.name}</span>
                    <span className="sh-muted sh-ellipsis">{r.path}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        }
      />
    </div>
  );
}

/* ───────────────────────── "What's new" notice */

const QUICK_ASK_SUGGESTED = "Ctrl+Alt+Space";

function NoticeCard() {
  const notice = useUi((s) => s.notice);
  const hotkey = useSettings((s) => s.desktop.quickAskHotkey);
  const quickError = useUi((s) => s.desktop.quickAskError);
  const [offered, setOffered] = useState(false);
  if (!notice) return null;
  return (
    <section className="sh-notice" aria-label={notice.title}>
      <div className="sh-notice-head">
        <Icon name="sparkles" size={16} />
        <h2 className="sh-notice-title">{notice.title}</h2>
      </div>
      {notice.lines.length > 0 && (
        <ul className="sh-notice-lines">
          {notice.lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
      {offered && quickError && <InlineError message={`Quick ask shortcut: ${quickError}`} />}
      <div className="sh-notice-actions">
        {(hotkey === null || offered) && (
          <Button
            icon="zap"
            disabled={hotkey !== null}
            onClick={() => {
              setOffered(true);
              updateSettings((s) => ({ ...s, desktop: { ...s.desktop, quickAskHotkey: QUICK_ASK_SUGGESTED } }));
            }}
          >
            {hotkey !== null && !quickError ? `Quick ask is on (${hotkey})` : `Quick ask from anywhere (${QUICK_ASK_SUGGESTED})`}
          </Button>
        )}
        <Button variant="primary" onClick={() => setNotice(null)}>
          Got it
        </Button>
      </div>
    </section>
  );
}
