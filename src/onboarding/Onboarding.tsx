// First-run onboarding (§2.14): Welcome · Connect a provider · Pick your default model · How will you use it?
// Full-window page (`uiStore.page {kind:"onboarding", step}`), skippable at every step. Lazy chunk.
import { useEffect, useMemo, useState } from "react";
import type { ConvMode, ModelInfo, ModelRef } from "../core/types";
import { fmtTokens, perMillion, shortModelName } from "../core/format";
import { catalogStore, curatedModels, keyStore, providers, useCatalog, type CuratedModel } from "../providers";
import { newConversation, touchWorkspace, updateSettings } from "../state/actions";
import { useStore } from "../state/createStore";
import { useSettings, useUi } from "../state/hooks";
import { closePage, openPage, pickModel, setView } from "../state/ui";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { Icon, type IconName } from "../ui/icons";
import { InlineError } from "../ui/InlineError";
import { openExternal } from "../ui/openExternal";
import { Switch } from "../ui/Switch";
import { toast } from "../ui/registry/toastStore";
import { KeyField, KeyStatusLine } from "../settings/providers/KeyField";
import { accountLine, KEY_EMPTY, type KeyFieldState } from "../settings/providers/keyState";
import { quickAskErrorText } from "../settings/QuickAskRecorder";
import { applyModelChoice, clampStep, finishSettings, localLabel, ONBOARDING_STEPS, providerStepView, QUICK_ASK_DEFAULT, type DetectedLocal } from "./logic";
import "./onboarding.css";

const OR = "openrouter";
const OR_KEY_URL = "https://openrouter.ai/settings/keys";

function goto(step: number): void {
  openPage({ kind: "onboarding", step: clampStep(step) });
}

function skipAll(): void {
  updateSettings({ onboardingDone: true });
  closePage();
}

/** true after `ms` (skeletons never flash for fast loads, §2.15b) */
function useDelayed(ms: number): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setOn(true), ms);
    return () => clearTimeout(t);
  }, [ms]);
  return on;
}

/* ───────────────────────── step 1: welcome */

function ModeCard(p: { icon: IconName; title: string; text: string }): JSX.Element {
  return (
    <div className="ob-mode">
      <span className="ob-mode-icon">
        <Icon name={p.icon} size={20} />
      </span>
      <span className="ob-mode-title">{p.title}</span>
      <span className="ob-mode-text">{p.text}</span>
    </div>
  );
}

function Welcome(): JSX.Element {
  return (
    <div className="ob-step">
      <h1 className="ob-hero">RouterChat: every model, one app.</h1>
      <p className="ob-sub">Chat with any model from OpenRouter, the big labs or your own PC, and let agents work in your folders.</p>
      <div className="ob-modes">
        <ModeCard icon="message" title="Chat" text="Talk to any model. Add web search, connectors or your computer only when you need them." />
        <ModeCard icon="folder" title="Workspace" text="An agent works in a folder: reads, edits and runs commands, asking you before it changes anything." />
      </div>
      <div className="ob-actions">
        <Button size="lg" variant="primary" iconRight="chevron-right" autoFocus onClick={() => goto(1)}>
          Get started
        </Button>
      </div>
    </div>
  );
}

/* ───────────────────────── step 2: connect a provider */

function useDetectedLocals(): DetectedLocal[] {
  const configs = useSettings((s) => s.providers);
  const status = useCatalog((s) => s.status);
  return useMemo(
    () =>
      configs
        .filter((c) => c.enabled && providers.getProviderDef(c.kind)?.local && status[c.id]?.online === true)
        .map((c) => ({ id: c.id, label: c.label, count: status[c.id]?.count ?? 0 })),
    [configs, status],
  );
}

function ConnectProvider(p: { chosenLocal: string | null; onChooseLocal: (id: string | null) => void }): JSX.Element {
  const online = useUi((s) => s.online);
  const secret = useStore(keyStore, (s) => s.statuses[OR]);
  const known = useStore(keyStore, (s) => s.known);
  const account = useCatalog((s) => s.accounts[OR]);
  const locals = useDetectedLocals();
  const [key, setKey] = useState<KeyFieldState>(KEY_EMPTY);
  const [changing, setChanging] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  const stored = secret?.present === true;
  const hasStoredKey = known ? stored : null;
  const showField = !stored || changing;
  const view = providerStepView({ online, key, hasStoredKey, locals });

  const retry = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      if (stored) {
        const a = await providers.account(OR);
        setKey({ kind: "valid", account: a });
      } else {
        await providers.reloadCatalog(OR);
        const st = catalogStore.get().status[OR];
        if (st?.error) throw new Error(st.error);
        setKey(KEY_EMPTY);
      }
    } catch (e) {
      setRetryError(e instanceof Error ? e.message : String(e));
    } finally {
      setRetrying(false);
    }
  };

  const next = () => goto(2);

  return (
    <div className="ob-step">
      <h1 className="ob-title">Connect OpenRouter</h1>
      <p className="ob-sub">One key gives you 300+ models from every major lab.</p>

      <div className="ob-panel">
        <span className="ob-label">API key</span>
        {showField ? (
          <KeyField
            providerId={OR}
            label="OpenRouter"
            size="lg"
            autoFocus
            placeholder="sk-or-v1-…"
            onState={setKey}
            onStored={() => setChanging(false)}
            onCancel={stored ? () => setChanging(false) : undefined}
          />
        ) : (
          <div className="ob-keysaved">
            <span className="ob-keysaved-text">
              <Icon name="check" size={14} /> Key saved <span className="ui-mono">{secret?.hint ? `••••${secret.hint}` : ""}</span>
              {accountLine(key.kind === "valid" ? key.account : account) ? ` · ${accountLine(key.kind === "valid" ? key.account : account)}` : ""}
            </span>
            <Button size="sm" variant="ghost" onClick={() => setChanging(true)}>
              Change
            </Button>
          </div>
        )}
        {!showField && key.kind === "unverified" && <KeyStatusLine state={key} />}
        <div className="ob-keyfoot">
          <Button size="sm" variant="ghost" iconRight="external" onClick={() => void openExternal(OR_KEY_URL)}>
            Get a key
          </Button>
          <span className="ob-muted">
            {stored && secret?.backend === "file" ? (
              <span className="ob-warn">
                <Icon name="warning" size={12} /> Stored in a local file — not protected
              </span>
            ) : (
              "Stored in Windows Credential Manager"
            )}
          </span>
        </div>
      </div>

      {view.unreachable && (
        <div className="ob-banner" role="alert">
          <Icon name="wifi" size={16} />
          <div className="ob-banner-text">
            <strong>Can't reach OpenRouter.</strong> {retryError ?? (online ? "Your key is saved; RouterChat will check it when the connection is back." : "You seem to be offline.")}
          </div>
          <Button size="sm" icon="refresh" loading={retrying} onClick={() => void retry()}>
            Retry
          </Button>
          {view.actions.includes("continue-local") ? (
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                p.onChooseLocal(p.chosenLocal ?? locals[0]?.id ?? null);
                next();
              }}
            >
              Continue with local models
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={next}>
              Skip for now
            </Button>
          )}
        </div>
      )}

      {locals.length > 0 && (
        <div className="ob-locals">
          <span className="ob-label">Found on this PC</span>
          {locals.map((l) => (
            <button
              key={l.id}
              type="button"
              className={`ob-local${p.chosenLocal === l.id ? " is-on" : ""}`}
              aria-pressed={p.chosenLocal === l.id}
              onClick={() => p.onChooseLocal(p.chosenLocal === l.id ? null : l.id)}
            >
              <Icon name={p.chosenLocal === l.id ? "check" : "cpu"} size={14} />
              {localLabel(l)}
            </button>
          ))}
        </div>
      )}

      <p className="ob-muted ob-center">Other providers (OpenAI, Anthropic, Google, Groq, any OpenAI-compatible server) can be added later in Settings ▸ Providers.</p>

      <div className="ob-actions">
        <Button variant="ghost" onClick={() => goto(0)}>
          Back
        </Button>
        {!view.unreachable &&
          (view.actions.includes("continue") ? (
            <Button variant="primary" iconRight="chevron-right" onClick={next} disabled={key.kind === "validating"}>
              Continue
            </Button>
          ) : (
            <Button variant="secondary" onClick={next}>
              Skip for now
            </Button>
          ))}
      </div>
    </div>
  );
}

/* ───────────────────────── step 3: default model */

function priceText(m: ModelInfo | undefined): string {
  if (!m) return "";
  if (m.local) return "Free · runs on this PC";
  if (m.free) return "Free";
  const parts: string[] = [];
  if (m.price?.input !== undefined) parts.push(`${perMillion(m.price.input)} in`);
  if (m.price?.output !== undefined) parts.push(`${perMillion(m.price.output)} out`);
  return parts.join(" · ");
}

function ModelCard(p: { card: CuratedModel; model: ModelInfo | undefined; selected: boolean; onPick: () => void }): JSX.Element {
  const ctx = p.model?.caps.contextLength ?? p.model?.context_length;
  return (
    <button type="button" className={`ob-model${p.selected ? " is-on" : ""}`} aria-pressed={p.selected} onClick={p.onPick}>
      <span className="ob-model-kind">
        {p.card.title}
        {p.selected && <Icon name="check" size={14} />}
      </span>
      <span className="ob-model-name">{p.model?.name ?? shortModelName(p.card.ref ?? "")}</span>
      <span className="ob-model-meta">
        {[priceText(p.model), ctx ? `${fmtTokens(ctx)} context` : ""].filter(Boolean).join(" · ")}
        {p.model?.local && <Badge tone="neutral">Local</Badge>}
      </span>
    </button>
  );
}

function PickModel(p: { chosenLocal: string | null }): JSX.Element {
  const models = useCatalog((s) => s.models);
  const ready = useCatalog((s) => s.ready);
  const status = useCatalog((s) => s.status);
  const byRef = useCatalog((s) => s.byRef);
  const defaults = useSettings((s) => s.defaultModels);
  const [picked, setPicked] = useState<ModelRef | null>(null);
  const [retrying, setRetrying] = useState(false);
  const late = useDelayed(300);

  const cards = useMemo(() => {
    const list = curatedModels().filter((c) => c.ref);
    if (p.chosenLocal) list.sort((a, b) => Number(b.id === "local") - Number(a.id === "local"));
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models, p.chosenLocal]);
  const curatedRefs = useMemo(() => cards.map((c) => c.ref), [cards]);
  const loading = !ready || Object.values(status).some((s) => s.loading && !s.count);
  const errors = Object.entries(status)
    .filter(([, s]) => s.error)
    .map(([id, s]) => `${id}: ${s.error}`);
  const failed = !loading && !retrying && cards.length === 0 && errors.length > 0;

  const choose = (ref: ModelRef) => {
    setPicked(ref);
    updateSettings((s) => applyModelChoice(s, ref, curatedRefs));
  };

  // a local server chosen on the previous step preselects the Local card
  useEffect(() => {
    if (picked || !p.chosenLocal) return;
    const local = cards.find((c) => c.id === "local");
    if (local?.ref) choose(local.ref);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, p.chosenLocal]);

  const retry = async () => {
    setRetrying(true);
    await providers.reloadCatalog().catch(() => undefined);
    setRetrying(false);
  };

  const current = picked ?? (cards.some((c) => c.ref === defaults.chat) ? defaults.chat : null);

  return (
    <div className="ob-step ob-step--wide">
      <h1 className="ob-title">Pick your default model</h1>
      <p className="ob-sub">New chats and workspaces start with it. You can switch per chat any time (Ctrl+M); these six become your favorites.</p>

      {failed ? (
        <div className="ob-panel">
          <InlineError message="Couldn't load the model list." details={errors.join("\n")} onRetry={() => void retry()} />
        </div>
      ) : cards.length === 0 ? (
        loading || retrying ? (
          <div className="ob-models" aria-busy="true" aria-label="Loading models">
            {late && Array.from({ length: 6 }, (_, i) => <div key={i} className="ob-model ob-model--skeleton" />)}
          </div>
        ) : (
          <div className="ob-panel ob-muted">No models are available yet. Connect a provider, or pick a model later from the composer.</div>
        )
      ) : (
        <div className="ob-models" role="group" aria-label="Suggested models">
          {cards.map((c) => (
            <ModelCard key={c.id} card={c} model={c.ref ? byRef[c.ref] : undefined} selected={!!c.ref && c.ref === current} onPick={() => c.ref && choose(c.ref)} />
          ))}
        </div>
      )}

      <div className="ob-center">
        <Button
          variant="ghost"
          icon="search"
          onClick={() => {
            void pickModel("onboarding", current ? { current } : undefined).then((ref) => ref && choose(ref));
          }}
        >
          Browse all…
        </Button>
      </div>

      <div className="ob-actions">
        <Button variant="ghost" onClick={() => goto(1)}>
          Back
        </Button>
        {failed && (
          <Button variant="secondary" onClick={() => goto(3)}>
            Skip
          </Button>
        )}
        {!failed && (
          <Button variant={current ? "primary" : "secondary"} iconRight="chevron-right" onClick={() => goto(3)}>
            {current ? "Continue" : "Skip for now"}
          </Button>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── step 4: how will you use it */

function finish(startupMode: ConvMode): void {
  updateSettings((s) => finishSettings(s, { startupMode, quickAsk: s.desktop.quickAskHotkey !== null }));
}

function HowToUse(): JSX.Element {
  const hotkey = useSettings((s) => s.desktop.quickAskHotkey);
  const qaError = useUi((s) => s.desktop.quickAskError);
  const [busy, setBusy] = useState(false);

  const justChat = () => {
    finish("chat");
    setView("chat");
    closePage();
  };

  const workInFolder = async () => {
    setBusy(true);
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ directory: true, multiple: false, title: "Choose a folder for the agent" });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      touchWorkspace(path);
      finish("workspace");
      newConversation({ mode: "workspace", workspace: path }, { activate: true });
      closePage();
    } catch (e) {
      toast.show({ text: `Couldn't open the folder picker: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const setQuick = (on: boolean) => updateSettings((s) => ({ ...s, desktop: { ...s.desktop, quickAskHotkey: on ? s.desktop.quickAskHotkey ?? QUICK_ASK_DEFAULT : null } }));

  return (
    <div className="ob-step">
      <h1 className="ob-title">How will you use it?</h1>
      <div className="ob-choices">
        <button type="button" className="ob-choice" onClick={justChat}>
          <Icon name="message" size={20} />
          <span className="ob-choice-title">Just chat</span>
          <span className="ob-muted">Ask questions, write, translate, brainstorm.</span>
        </button>
        <button type="button" className="ob-choice" onClick={() => void workInFolder()} disabled={busy}>
          <Icon name="folder-open" size={20} />
          <span className="ob-choice-title">Work in a folder</span>
          <span className="ob-muted">Choose folder… An agent reads, edits and runs commands there with your approval.</span>
        </button>
      </div>
      <p className="ob-muted ob-center">Switch any time with the Chat / Workspace toggle.</p>

      <div className="ob-panel ob-quick">
        <div className="ob-quick-row">
          <div>
            <div className="ob-quick-title">Quick ask from anywhere with {hotkey ?? QUICK_ASK_DEFAULT}</div>
            <div className="ob-muted">A small window to ask a model without leaving the app you're in.</div>
          </div>
          <Switch checked={hotkey !== null} onChange={setQuick} label="Quick ask from anywhere" />
        </div>
        {hotkey && qaError && (
          <div className="ob-warn" role="alert">
            <Icon name="warning" size={12} /> {quickAskErrorText(qaError)}. Pick another shortcut later in Settings ▸ General.
          </div>
        )}
      </div>

      <div className="ob-actions">
        <Button variant="ghost" onClick={() => goto(2)}>
          Back
        </Button>
      </div>
    </div>
  );
}

/* ───────────────────────── page */

const STEP_NAMES = ["Welcome", "Connect a provider", "Pick your default model", "How will you use it?"];

export function OnboardingImpl(): JSX.Element {
  const page = useUi((s) => s.page);
  const step = clampStep(page.kind === "onboarding" ? page.step : 0);
  const [chosenLocal, setChosenLocal] = useState<string | null>(null);

  return (
    <div className="ob-page">
      <header className="ob-top">
        <ol className="ob-dots" aria-label={`Step ${step + 1} of ${ONBOARDING_STEPS}: ${STEP_NAMES[step]}`}>
          {STEP_NAMES.map((n, i) => (
            <li key={n} className={`ob-dot${i === step ? " is-current" : i < step ? " is-done" : ""}`} aria-current={i === step ? "step" : undefined}>
              <span className="sr-only">{n}</span>
            </li>
          ))}
        </ol>
        <Button size="sm" variant="ghost" onClick={skipAll}>
          Skip
        </Button>
      </header>
      <main className="ob-main">
        <ErrorBoundary key={step} region={`onboarding:${step}`}>
          {step === 0 && <Welcome />}
          {step === 1 && <ConnectProvider chosenLocal={chosenLocal} onChooseLocal={setChosenLocal} />}
          {step === 2 && <PickModel chosenLocal={chosenLocal} />}
          {step === 3 && <HowToUse />}
        </ErrorBoundary>
      </main>
    </div>
  );
}
