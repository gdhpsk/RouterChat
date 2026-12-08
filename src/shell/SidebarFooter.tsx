// Sidebar footer (§2.3): update banner, Getting started card, account chip, Library and Settings entries.
import { useEffect, useMemo, useState } from "react";
import { fmtCost } from "../core/format";
import { useStore } from "../state/createStore";
import { useSettings, useUi } from "../state/hooks";
import { convStore } from "../state/stores";
import { kvGet, kvSet, updateSettings } from "../state/actions";
import { openLibrary, openSettings, requestComposerFocus, setPalette } from "../state/ui";
import { useCatalog } from "../providers/hooks";
import { Button, Icon, IconButton, Kbd } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { getCommand, runCommand } from "../ui/registry/commands";
import { installUpdateFlow, openFolderFlow } from "./services";
import { patchShell, useShell } from "./store";

const kbd = (id: string) => effectiveKeys(id)[0];

export function SidebarFooter({ onNavigate }: { onNavigate?: () => void } = {}) {
  return (
    <div className="sh-side-footer">
      <UpdateBanner />
      <GettingStarted />
      <AccountChip onNavigate={onNavigate} />
      <button
        type="button"
        className="sh-foot-btn"
        onClick={() => {
          openLibrary();
          onNavigate?.();
        }}
      >
        <Icon name="book" size={16} />
        <span>Library</span>
      </button>
      <button
        type="button"
        className="sh-foot-btn"
        onClick={() => {
          openSettings();
          onNavigate?.();
        }}
      >
        <Icon name="settings" size={16} />
        <span>Settings</span>
        {kbd("app.settings") && <Kbd keys={kbd("app.settings") as string} />}
      </button>
    </div>
  );
}

/* ───────────────────────── update banner (P07 sets uiStore.update) */

function UpdateBanner() {
  const update = useUi((s) => s.update);
  const dismissed = useShell((s) => s.updateDismissed);
  const [busy, setBusy] = useState(false);
  if (!update || dismissed === update.version) return null;
  return (
    <div className="sh-update" role="status">
      <Icon name="download" size={14} />
      <span className="sh-update-text">Update {update.version} ready</span>
      <Button
        size="sm"
        variant="primary"
        loading={busy}
        onClick={() => {
          setBusy(true);
          void installUpdateFlow().finally(() => setBusy(false));
        }}
      >
        Restart to update
      </Button>
      <Button size="sm" variant="ghost" onClick={() => patchShell({ updateDismissed: update.version })}>
        Later
      </Button>
    </div>
  );
}

/* ───────────────────────── Getting started (first week) */

const GS_DISMISS = "getting-started";
const GS_SINCE_KEY = "shell.gettingStartedSince";
const WEEK = 7 * 86_400_000;

export const TIP_PALETTE = "gs:palette";
export const TIP_REMOTE = "gs:remote";

function GettingStarted() {
  const onboarded = useSettings((s) => s.onboardingDone);
  const tips = useSettings((s) => s.dismissedTips);
  const hasWorkspace = useSettings((s) => s.workspaces.length > 0);
  const hasConnector = useSettings((s) => s.mcpServers.length > 0);
  const remoteOn = useSettings((s) => s.remote.enabled);
  const sentMessage = useStore(convStore, (s) => {
    for (const id in s.byId) if (s.byId[id].messageCount > 0) return true;
    return false;
  });
  const [since, setSince] = useState<number | null>(null);
  const dismissed = tips.includes(GS_DISMISS);
  useEffect(() => {
    if (!onboarded || dismissed) return;
    let alive = true;
    void kvGet<number>(GS_SINCE_KEY)
      .then((t) => {
        if (!alive) return;
        if (typeof t === "number") setSince(t);
        else {
          const now = Date.now();
          setSince(now);
          void kvSet(GS_SINCE_KEY, now).catch(() => {});
        }
      })
      .catch(() => alive && setSince(Date.now()));
    return () => {
      alive = false;
    };
  }, [onboarded, dismissed]);
  const steps = useMemo(
    () => [
      { id: "send", label: "Send a message", done: sentMessage, run: () => requestComposerFocus() },
      { id: "ws", label: "Try a workspace", done: hasWorkspace, run: () => void openFolderFlow() },
      { id: "conn", label: "Add a connector", done: hasConnector, run: () => openSettings("connectors") },
      {
        id: "phone",
        label: "Pair your phone",
        done: remoteOn || tips.includes(TIP_REMOTE),
        run: () => {
          if (getCommand("remote.pair")) void runCommand("remote.pair");
          else openSettings("remote");
          markTip(TIP_REMOTE);
        },
      },
      { id: "palette", label: "Learn Ctrl+K", done: tips.includes(TIP_PALETTE), run: () => setPalette(true, "") },
    ],
    [sentMessage, hasWorkspace, hasConnector, remoteOn, tips],
  );
  if (!onboarded || dismissed || since === null || Date.now() - since > WEEK) return null;
  const done = steps.filter((s) => s.done).length;
  if (done === steps.length) return null;
  return (
    <section className="sh-gs" aria-label="Getting started">
      <div className="sh-gs-head">
        <span className="sh-caps">Getting started</span>
        <span className="sh-gs-count">
          {done}/{steps.length}
        </span>
        <IconButton icon="x" label="Dismiss getting started" size="xs" onClick={() => markTip(GS_DISMISS)} />
      </div>
      <ul className="sh-gs-list">
        {steps.map((s) => (
          <li key={s.id}>
            <button type="button" className={`sh-gs-item${s.done ? " is-done" : ""}`} onClick={s.run} disabled={s.done}>
              <Icon name={s.done ? "check" : "dot"} size={12} />
              <span>{s.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function markTip(id: string): void {
  updateSettings((s) => (s.dismissedTips.includes(id) ? s : { ...s, dismissedTips: [...s.dismissedTips, id] }));
}

/* ───────────────────────── account chip */

function AccountChip({ onNavigate }: { onNavigate?: () => void }) {
  const online = useUi((s) => s.online);
  const providers = useSettings((s) => s.providers);
  const accounts = useCatalog((s) => s.accounts);
  const modelCount = useCatalog((s) => s.models.length);
  const enabled = providers.filter((p) => p.enabled);
  const primary = enabled.find((p) => p.id === "openrouter" && accounts[p.id]) ?? enabled.find((p) => accounts[p.id]?.balanceUsd != null) ?? enabled[0];
  const acct = primary ? accounts[primary.id] : null;
  let text: string;
  if (!online) text = modelCount > 0 ? "Offline · using cached models" : "Offline · no cached models";
  else if (!primary) text = "Connect a provider";
  else {
    const bal = acct?.balanceUsd != null ? ` ${fmtCost(acct.balanceUsd)}` : "";
    const more = enabled.length > 1 ? ` · ${enabled.length} providers` : "";
    text = `${primary.label}${bal}${more}`;
  }
  return (
    <button
      type="button"
      className={`sh-account${online ? "" : " is-offline"}`}
      onClick={() => {
        openSettings(primary ? "usage" : "providers");
        onNavigate?.();
      }}
      title={
        online
          ? "Usage and balances"
          : modelCount > 0
            ? "No connection · cloud providers are unavailable; local models still work"
            : "No connection · no cached models available"
      }
    >
      <span className={`sh-account-dot${online ? (primary ? " is-on" : "") : " is-offline"}`} aria-hidden="true" />
      <span className="sh-ellipsis">{text}</span>
    </button>
  );
}
