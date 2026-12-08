// "Getting started" checklist card for the sidebar footer (§2.14): dismissible, hides after 7 days or when complete.
// Ticks are remembered in settings.dismissedTips ("getting-started:<id>"); the first-shown time lives in kv.
import { useEffect, useMemo, useState } from "react";
import { kvGet, kvSet, updateSettings } from "../state/actions";
import { useStore } from "../state/createStore";
import { useSettings, useUi } from "../state/hooks";
import { convStore } from "../state/stores";
import { openSettings, requestComposerFocus, setPalette } from "../state/ui";
import { Icon } from "../ui/icons";
import { IconButton } from "../ui/IconButton";
import { runCommand } from "../ui/registry/commands";
import { CHECKLIST, checklistDone, checklistVisible, tipKey, TIP_DISMISSED, type ChecklistId } from "./logic";
import "./onboarding.css";

const SINCE_KEY = "getting-started:since";

function addTips(ids: string[]): void {
  updateSettings((s) => {
    const add = ids.filter((t) => !s.dismissedTips.includes(t));
    return add.length ? { ...s, dismissedTips: [...s.dismissedTips, ...add] } : s;
  });
}

function act(id: ChecklistId): void {
  switch (id) {
    case "send":
      requestComposerFocus();
      break;
    case "workspace":
      void runCommand("app.openFolder");
      break;
    case "connector":
      openSettings("connectors");
      break;
    case "phone":
      void runCommand("remote.pair").then((ok) => {
        if (!ok) openSettings("remote");
      });
      break;
    case "palette":
      addTips([tipKey("palette")]);
      setPalette(true);
      break;
  }
}

export function GettingStartedImpl(): JSX.Element | null {
  const onboardingDone = useSettings((s) => s.onboardingDone);
  const tips = useSettings((s) => s.dismissedTips);
  const connectors = useSettings((s) => s.mcpServers.length);
  const remoteOn = useSettings((s) => s.remote.enabled);
  const paletteOpen = useUi((s) => s.palette.open);
  const anySent = useStore(convStore, (s) => Object.values(s.byId).some((c) => c.messageCount > 0));
  const anyWorkspace = useStore(convStore, (s) => Object.values(s.byId).some((c) => c.mode === "workspace"));
  const [since, setSince] = useState<number | null | undefined>(undefined);

  useEffect(() => {
    if (!onboardingDone) return;
    let live = true;
    kvGet<number>(SINCE_KEY)
      .then((v) => {
        if (!live) return;
        if (typeof v === "number") setSince(v);
        else {
          const now = Date.now();
          setSince(now);
          void kvSet(SINCE_KEY, now).catch(() => undefined);
        }
      })
      .catch(() => live && setSince(null));
    return () => {
      live = false;
    };
  }, [onboardingDone]);

  const done = useMemo(() => checklistDone({ tips, anySent, anyWorkspace, connectors, remoteOn }), [tips, anySent, anyWorkspace, connectors, remoteOn]);

  // remember ticks (deleting the chat later doesn't un-tick "Send a message") and the palette being opened
  useEffect(() => {
    if (!onboardingDone) return;
    const missing = (Object.keys(done) as ChecklistId[]).filter((id) => done[id] && !tips.includes(tipKey(id))).map(tipKey);
    if (paletteOpen && !tips.includes(tipKey("palette"))) missing.push(tipKey("palette"));
    if (missing.length) addTips(missing);
  }, [done, tips, paletteOpen, onboardingDone]);

  if (!onboardingDone || since === undefined) return null;
  if (!checklistVisible({ tips, since, now: Date.now(), done })) return null;
  const count = CHECKLIST.filter((c) => done[c.id]).length;

  return (
    <section className="ob-gs" aria-label="Getting started">
      <header className="ob-gs-head">
        <span className="ob-gs-title">Getting started</span>
        <span className="ob-muted">
          {count} of {CHECKLIST.length}
        </span>
        <span className="ob-grow" />
        <IconButton icon="x" size="xs" label="Dismiss getting started" onClick={() => addTips([TIP_DISMISSED])} />
      </header>
      <div className="ob-gs-bar" aria-hidden="true">
        <span style={{ width: `${(count / CHECKLIST.length) * 100}%` }} />
      </div>
      <ul className="ob-gs-list">
        {CHECKLIST.map((c) => (
          <li key={c.id}>
            <button type="button" className={`ob-gs-item${done[c.id] ? " is-done" : ""}`} onClick={() => act(c.id)} aria-label={`${c.label}${done[c.id] ? " (done)" : ""}`}>
              <Icon name={done[c.id] ? "check" : "dot"} size={14} />
              <span>{c.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
