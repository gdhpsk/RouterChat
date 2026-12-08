// TuneEditor (§2.8, §4.6.5 slot "tune-editor"): header, "Sending to …" + "Not sent" chips, Instructions (conversation
// mode), Basics, Providers (OpenRouter), Advanced (filtered by scope and support), Raw. Modes:
//  - "conversation": bound to convStore (params, systemPrompt, tools.web) of `convId`
//  - "defaults" / "assistant": controlled through `value` / `onChange`, support shown for `modelRef`
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ModelInfo, ModelRef, ParamState, ProviderKind } from "../core/types";
import { shortModelName } from "../core/format";
import { PARAM_BY_KEY } from "../params/schema";
import { providers, useCatalog, useEndpoints, useModel, type ChatRequest } from "../providers";
import { updateConversation } from "../state/actions";
import { useStore } from "../state/createStore";
import { useSettings } from "../state/hooks";
import { convStore, libraryStore, settingsStore } from "../state/stores";
import {
  Button, Chip, Dialog, Icon, IconButton, Menu, Segmented, Select, Slot, Switch, TextArea, TextField, toast, type MenuItem, type SlotProps,
} from "../ui";
import { previewNextRequest, saveAsDefaults, saveConversationAsAssistant } from "./actions";
import { clearTuneFocus, tuneFocusStore, type TuneSection } from "./focus";
import { InstructionsSection, type InstructionsHandle } from "./InstructionsSection";
import {
  advancedModel, basicSpecs, BASIC_KEYS, DIALECT_LABEL, ENDPOINT_KEYS, extraBodyError, extraBodySet, isSet, isUnknownModel, kindOfProvider,
  maxTokensLimit, normalizedParams, PROVIDER_SECTION_KEYS, resetAll, resetParam, resetParams, responseFormatMode, setParam,
  setResponseFormat, setThinking, thinkingOptions, thinkingValue, UNKNOWN_CAPS_NOTE, valueError, type ResponseFormatMode, type SpecContext,
} from "./model";
import { ParamInput, ParamRow, RowShell } from "./ParamControl";
import { ProvidersSection } from "./ProvidersSection";
import "./tune.css";

export type TuneEditorProps = SlotProps["tune-editor"] & {
  /** pane visibility (conversation mode): gates background refreshes */
  active?: boolean;
};

type Update = (fn: (p: ParamState) => ParamState) => void;

interface Binding {
  mode: TuneEditorProps["mode"];
  convId?: string;
  params: ParamState;
  update: Update;
  modelRef: ModelRef | undefined;
  web?: boolean;
  setWeb?: (v: boolean) => void;
}

// UI state that survives pane remounts / conversation switches
const ui = { advancedOpen: false, rawOpen: false, openGroups: new Set<string>(["Sampling"]) };

/* ───────────────────────── small pieces */

function ChangedTag(p: { n: number; onReset: () => void; label: string }): JSX.Element | null {
  if (!p.n) return null;
  return (
    <span className="tn-changed">
      <span>{p.n} changed</span>
      <button type="button" className="tn-link" onClick={p.onReset} aria-label={`Reset ${p.label}`}>
        Reset
      </button>
    </span>
  );
}

function Section(p: { id: TuneSection; title: string; extra?: ReactNode; right?: ReactNode; children?: ReactNode; open?: boolean; onToggle?: () => void; sectionRef?: (el: HTMLElement | null) => void }): JSX.Element {
  const collapsible = !!p.onToggle;
  const open = !collapsible || p.open !== false;
  return (
    <section className="tn-section" data-section={p.id} ref={p.sectionRef}>
      <div className="tn-section-head">
        {collapsible ? (
          <button type="button" className="tn-section-toggle" aria-expanded={open} onClick={p.onToggle}>
            <Icon name={open ? "chevron-down" : "chevron-right"} size={14} />
            <h3 className="tn-section-title">{p.title}</h3>
            {p.extra}
          </button>
        ) : (
          <>
            <h3 className="tn-section-title">{p.title}</h3>
            {p.extra}
          </>
        )}
        <span className="tn-grow" />
        {p.right}
      </div>
      {open && p.children !== undefined && <div className="tn-section-body">{p.children}</div>}
    </section>
  );
}

function GroupBlock(p: { group: string; changed: number; forceOpen: boolean; onReset: () => void; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(ui.openGroups.has(p.group));
  const shown = p.forceOpen || open;
  const toggle = () => {
    const next = !shown;
    if (next) ui.openGroups.add(p.group);
    else ui.openGroups.delete(p.group);
    setOpen(next);
  };
  return (
    <div className={`tn-group${shown ? " is-open" : ""}`}>
      <div className="tn-group-head">
        <button type="button" className="tn-group-toggle" aria-expanded={shown} onClick={toggle}>
          <Icon name={shown ? "chevron-down" : "chevron-right"} size={14} />
          <span>{p.group}</span>
        </button>
        <span className="tn-grow" />
        <ChangedTag n={p.changed} onReset={p.onReset} label={`${p.group} parameters`} />
      </div>
      {shown && <div className="tn-group-body">{p.children}</div>}
    </div>
  );
}

function SaveAssistantDialog(p: { open: boolean; defaultName: string; onClose: () => void; onSave: (name: string) => void }): JSX.Element | null {
  const [name, setName] = useState(p.defaultName);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (p.open) setName(p.defaultName);
  }, [p.open, p.defaultName]);
  const save = () => {
    if (!name.trim()) return;
    p.onSave(name.trim());
  };
  return (
    <Dialog
      open={p.open}
      onClose={p.onClose}
      size="sm"
      title="Save as assistant"
      description="Saves this chat's model, instructions, Tune values and web search setting as a reusable assistant."
      initialFocusRef={inputRef as React.RefObject<HTMLElement>}
      footer={
        <>
          <Button variant="ghost" onClick={p.onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim()} onClick={save}>
            Save assistant
          </Button>
        </>
      }
    >
      <TextField
        ref={inputRef}
        value={name}
        placeholder="Assistant name"
        aria-label="Assistant name"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            save();
          }
        }}
      />
    </Dialog>
  );
}

/* ───────────────────────── request summary */

interface RequestSummary {
  req?: ChatRequest;
  error?: string;
}

function useRequestSummary(modelRef: ModelRef | undefined, params: ParamState, web: boolean, model: ModelInfo | undefined): RequestSummary {
  const configs = useSettings((s) => s.providers);
  // `model` and `configs` are dependencies only: they invalidate the summary when the catalog entry or provider settings change
  return useMemo(() => {
    if (!modelRef) return {};
    try {
      return { req: providers.buildChatRequest({ ref: modelRef, system: "", messages: [], params, webSearch: web, tools: [] }) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [modelRef, params, web, model, configs]);
}

/* ───────────────────────── body */

function TuneBody(p: { b: Binding; active: boolean }): JSX.Element {
  const { b } = p;
  const params = b.params;
  const update = b.update;
  const conversation = b.mode === "conversation" && !!b.convId;
  const configs = useSettings((s) => s.providers);
  const developer = useSettings((s) => s.developerMode);
  const ref = b.modelRef;
  const parsed = useMemo(() => (ref ? providers.parseModelRef(ref) : null), [ref, configs]);
  const kind: ProviderKind | undefined = parsed ? kindOfProvider(parsed.providerId, configs) : undefined;
  const providerLabel = parsed ? configs.find((c) => c.id === parsed.providerId)?.label ?? (kind ? providers.getProviderDef(kind)?.label : undefined) ?? parsed.providerId : "";
  const model = useModel(ref);
  const isOR = kind === "openrouter";
  const eps = useEndpoints(isOR ? ref : null);
  const endpoints = isOR ? eps.data : null;
  const orProviders = useCatalog((s) => s.orProviders);
  const allModels = useCatalog((s) => s.models);
  const fallbackModels = useMemo(() => (parsed ? allModels.filter((m) => m.providerId === parsed.providerId) : []), [allModels, parsed]);
  const options = useMemo(() => ({ endpoints, orProviders, models: fallbackModels }), [endpoints, orProviders, fallbackModels]);
  const ctx: SpecContext = useMemo(() => ({ kind, model, endpoints }), [kind, model, endpoints]);
  const summary = useRequestSummary(ref, params, !!b.web, model);
  const unknown = !!ref && isUnknownModel(model);
  const modelName = ref ? shortModelName(ref, model?.name) : "";

  const [query, setQuery] = useState("");
  const [showUnsupported, setShowUnsupported] = useState(false);
  const [advOpen, setAdvOpen] = useState(ui.advancedOpen);
  const [rawOpen, setRawOpen] = useState(ui.rawOpen || extraBodySet(params.extraBody));
  const [saveOpen, setSaveOpen] = useState(false);
  const sections = useRef<Partial<Record<TuneSection, HTMLElement | null>>>({});
  const instrRef = useRef<InstructionsHandle>(null);

  const toggleAdv = () => {
    ui.advancedOpen = !advOpen;
    setAdvOpen(!advOpen);
  };
  const toggleRaw = () => {
    ui.rawOpen = !rawOpen;
    setRawOpen(!rawOpen);
  };

  // focus requests ("pane.tune instructions", chat.editInstructions)
  const focusReq = useStore(tuneFocusStore, (s) => s);
  useEffect(() => {
    if (!focusReq || !conversation || !p.active) return;
    const sec = focusReq.section;
    if (sec === "advanced" && !advOpen) toggleAdv();
    if (sec === "raw" && !rawOpen) toggleRaw();
    const req = focusReq;
    // wait two frames so a just-opened section is rendered and laid out; the request is cleared once handled
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => {
        sections.current[sec]?.scrollIntoView({ block: "start", behavior: "smooth" });
        if (sec === "instructions") instrRef.current?.focus();
        clearTuneFocus(req);
      });
    });
    return () => cancelAnimationFrame(id);
  }, [focusReq, conversation, p.active]);

  const adv = useMemo(() => advancedModel(params, ctx, { query, showUnsupported }), [params, ctx, query, showUnsupported]);
  const basics = useMemo(() => basicSpecs(params, ctx), [params, ctx]);
  const hasBasic = (k: string) => basics.some((x) => x.spec.key === k);
  const basicItem = (k: string) => basics.find((x) => x.spec.key === k);

  const basicKeys = BASIC_KEYS.filter((k) => hasBasic(k));
  const basicChanged = basicKeys.filter((k) => isSet(params, k)).length;
  const providerKeys = [...ENDPOINT_KEYS, ...PROVIDER_SECTION_KEYS];
  const providerChanged = providerKeys.filter((k) => isSet(params, k)).length;
  const rawSet = extraBodySet(params.extraBody);
  const rawError = extraBodyError(params.extraBody);

  /* header menu */
  const resetEverything = () => {
    const prev = params;
    update(() => resetAll());
    toast.show({ text: "All parameters reset to Auto", action: { label: "Undo", run: () => update(() => prev) } });
  };
  const menuItems: MenuItem[] = [];
  if (conversation && b.convId) {
    const convId = b.convId;
    menuItems.push(
      { id: "save-assistant", label: "Save as assistant…", icon: "bot", onSelect: () => setSaveOpen(true) },
      {
        id: "save-default",
        label: "Save as default for new chats",
        icon: "check",
        onSelect: () => saveAsDefaults(params, convStore.get().byId[convId]?.systemPrompt),
      },
      { id: "sep1", type: "separator" },
      {
        id: "my-defaults",
        label: "Reset to my defaults",
        icon: "history",
        onSelect: () => {
          const prev = params;
          update(() => normalizedParams(settingsStore.get().defaultParams));
          toast.show({ text: "Parameters reset to your defaults", action: { label: "Undo", run: () => update(() => prev) } });
        },
      },
      { id: "reset-all", label: "Reset all", icon: "undo", onSelect: resetEverything },
      { id: "sep2", type: "separator" },
      { id: "preview", label: "Preview next request", icon: "code", onSelect: () => void previewNextRequest(convId) },
    );
  } else {
    menuItems.push({ id: "reset-all", label: "Reset all", icon: "undo", onSelect: resetEverything });
  }

  /* ───── Basics */
  const basicRows: ReactNode[] = [];
  const temp = basicItem("temperature");
  if (temp) {
    const max = kind === "anthropic" || kind === "anthropic-compatible" ? 1 : temp.spec.max;
    basicRows.push(
      <RowShell
        key="temperature"
        id="temperature"
        label="Creativity (temperature)"
        help={temp.spec.help}
        path="temperature"
        developer={developer}
        set={isSet(params, "temperature")}
        onReset={() => update((s) => resetParam(s, "temperature"))}
        badge={temp.support.level === "partial" ? <span className="tn-partial">{`${temp.support.supported}/${temp.support.total} providers`}</span> : undefined}
      >
        <ParamInput spec={temp.spec} state={params} update={update} options={options} max={max} />
      </RowShell>,
    );
  }
  const maxTok = basicItem("max_tokens");
  if (maxTok) {
    basicRows.push(
      <RowShell
        key="max_tokens"
        id="max_tokens"
        label="Max response length"
        help={maxTok.spec.help}
        path="max_tokens"
        developer={developer}
        set={isSet(params, "max_tokens")}
        onReset={() => update((s) => resetParam(s, "max_tokens"))}
      >
        <ParamInput spec={maxTok.spec} state={params} update={update} options={options} max={maxTokensLimit(model, endpoints)} />
      </RowShell>,
    );
  }
  if (hasBasic("reasoning.effort") || hasBasic("reasoning.enabled")) {
    const tv = thinkingValue(params);
    const caps = model?.caps?.reasoning;
    const warn = tv === "off" && caps && !caps.canDisable ? "This model always thinks; Off may be ignored." : null;
    basicRows.push(
      <RowShell
        key="thinking"
        id="thinking"
        label="Thinking"
        help={PARAM_BY_KEY["reasoning.effort"]?.help}
        path="reasoning.effort / reasoning.enabled"
        developer={developer}
        set={tv !== "auto"}
        onReset={() => update((s) => setThinking(s, "auto"))}
        warn={warn}
      >
        <Segmented size="sm" fullWidth ariaLabel="Thinking" value={tv} options={thinkingOptions(tv)} onChange={(v) => update((s) => setThinking(s, v))} />
      </RowShell>,
    );
  }
  const rf = basicItem("response_format");
  if (rf) {
    const mode = responseFormatMode(params);
    const raw = params.values["response_format"];
    const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? "", null, 2);
    const err = mode === "schema" ? valueError(rf.spec, text) : null;
    basicRows.push(
      <RowShell
        key="response_format"
        id="response_format"
        label="Response format"
        help={rf.spec.help}
        path="response_format"
        developer={developer}
        set={isSet(params, "response_format")}
        onReset={() => update((s) => resetParam(s, "response_format"))}
        error={err}
      >
        <Segmented<ResponseFormatMode>
          size="sm"
          ariaLabel="Response format"
          value={mode}
          onChange={(m) => update((s) => setResponseFormat(s, m))}
          options={[
            { value: "text", label: "Text", title: "Plain text (not sent)" },
            { value: "json", label: "JSON", title: '{"type":"json_object"}' },
            { value: "schema", label: "Schema…", title: "Strict JSON schema" },
          ]}
        />
        {mode === "schema" && (
          <TextArea
            className="tn-schema"
            monospace
            spellCheck={false}
            autoGrow
            rows={6}
            maxHeight="22rem"
            invalid={!!err}
            value={text}
            aria-label="Response format JSON schema"
            onChange={(e) => update((s) => (e.target.value.trim() ? setParam(s, "response_format", e.target.value) : resetParam(s, "response_format")))}
          />
        )}
      </RowShell>,
    );
  }
  const engineItem = basicItem("plugin.web.engine");
  if (conversation && b.setWeb) {
    const webDropped = summary.req?.dropped.find((d) => d.key === "web");
    const engineVal = isSet(params, "plugin.web.engine") ? String(params.values["plugin.web.engine"]) : "";
    const engineOpts = [{ value: "", label: "Auto" }, ...(engineItem?.spec.options ?? []).map((o) => ({ value: o, label: o.charAt(0).toUpperCase() + o.slice(1), hint: engineItem?.spec.optionHelp?.[o] }))];
    if (engineVal && !engineOpts.some((o) => o.value === engineVal)) engineOpts.push({ value: engineVal, label: engineVal, hint: undefined });
    basicRows.push(
      <RowShell
        key="web"
        id="web"
        label="Web search"
        help="Ground answers in live web results. Same switch as the composer's Web toggle."
        set={!!b.web || isSet(params, "plugin.web.engine")}
        onReset={isSet(params, "plugin.web.engine") ? () => update((s) => resetParam(s, "plugin.web.engine")) : undefined}
        warn={b.web && webDropped ? webDropped.reason : null}
      >
        <div className="tn-web">
          <Switch checked={!!b.web} onChange={(v) => b.setWeb?.(v)} ariaLabel="Web search" size="sm" />
          {engineItem && (
            <span className="tn-web-engine">
              <span className="tn-muted">engine</span>
              <Select size="sm" ariaLabel="Search engine" value={engineVal} options={engineOpts} onChange={(v) => update((s) => (v === "" ? resetParam(s, "plugin.web.engine") : setParam(s, "plugin.web.engine", v)))} />
            </span>
          )}
        </div>
      </RowShell>,
    );
  } else if (engineItem) {
    basicRows.push(<ParamRow key="plugin.web.engine" item={engineItem} label="Web search engine" state={params} update={update} options={options} developer={developer} />);
  }
  const handled = new Set(["temperature", "max_tokens", "reasoning.effort", "reasoning.enabled", "response_format", "plugin.web.engine"]);
  for (const it of basics) {
    if (handled.has(it.spec.key)) continue;
    basicRows.push(<ParamRow key={it.spec.key} item={it} state={params} update={update} options={options} developer={developer} />);
  }

  /* ───── header pieces */
  const dropped = summary.req?.dropped ?? [];
  const dialect = summary.req ? DIALECT_LABEL[summary.req.dialect] ?? summary.req.dialect : null;

  return (
    <div className={`tn-editor tn-mode-${b.mode}`}>
      <div className="tn-head">
        {conversation && b.convId ? (
          <span className="tn-assistant">
            <Slot
              id="assistant-picker"
              props={{ convId: b.convId }}
              fallback={
                <>
                  <span className="tn-muted">Assistant:</span>
                  <AssistantName convId={b.convId} />
                </>
              }
            />
          </span>
        ) : (
          <span className="tn-muted">{b.mode === "defaults" ? "Default values for new chats" : "Assistant values"}</span>
        )}
        <span className="tn-grow" />
        <Menu items={menuItems} placement="bottom-end" trigger={<IconButton icon="more-horizontal" label="Tune actions" size="sm" />} />
      </div>

      <div className="tn-sending">
        {ref ? (
          <div className="tn-sending-line">
            <span className="tn-muted">{conversation ? "Sending to" : "Support shown for"}</span> <strong>{providerLabel}</strong>
            <span className="tn-dot">·</span>
            <span className="tn-mono" title={ref}>
              {parsed?.modelId ?? ref}
            </span>
            {dialect && (
              <>
                <span className="tn-dot">·</span>
                <span>{dialect}</span>
              </>
            )}
          </div>
        ) : (
          <div className="tn-muted">No model selected. Common parameters are shown.</div>
        )}
        {dropped.length > 0 && (
          <div className="tn-dropped">
            <span className="tn-muted">Not sent:</span>
            {dropped.map((d) => (
              <Chip
                key={d.key}
                size="xs"
                tone="warn"
                title={`${d.reason}${PARAM_BY_KEY[d.key] ? " · click × to reset" : ""}`}
                onRemove={PARAM_BY_KEY[d.key] ? () => update((s) => resetParam(s, d.key)) : undefined}
              >
                {d.key}
              </Chip>
            ))}
          </div>
        )}
        {summary.error && <div className="tn-row-error">{summary.error}</div>}
        {unknown && <div className="tn-note">{UNKNOWN_CAPS_NOTE}</div>}
      </div>

      {conversation && b.convId && (
        <Section id="instructions" title="Instructions" sectionRef={(el) => {
            sections.current.instructions = el;
          }}>
          <InstructionsSection ref={instrRef} convId={b.convId} active={p.active} />
        </Section>
      )}

      {basicRows.length > 0 && (
        <Section
          id="basics"
          title="Basics"
          sectionRef={(el) => {
            sections.current.basics = el;
          }}
          right={<ChangedTag n={basicChanged} label="basics" onReset={() => update((s) => resetParams(s, basicKeys))} />}
        >
          {basicRows}
        </Section>
      )}

      {isOR && ref && (
        <Section
          id="providers"
          title={`Providers (${providerLabel})`}
          sectionRef={(el) => {
            sections.current.providers = el;
          }}
          right={<ChangedTag n={providerChanged} label="provider routing" onReset={() => update((s) => resetParams(s, providerKeys))} />}
        >
          <ProvidersSection modelRef={ref} modelName={modelName} state={params} update={update} developer={developer} />
        </Section>
      )}

      <Section
        id="advanced"
        title="Advanced"
        extra={<span className="tn-count">({adv.total})</span>}
        open={advOpen || !!query.trim()}
        onToggle={toggleAdv}
        sectionRef={(el) => {
            sections.current.advanced = el;
          }}
        right={<ChangedTag n={adv.changed} label="advanced parameters" onReset={() => update((s) => resetParams(s, adv.groups.flatMap((g) => g.items.map((i) => i.spec.key))))} />}
      >
        <div className="tn-filter">
          <TextField size="sm" icon="search" value={query} placeholder="Filter parameters" aria-label="Filter parameters" onChange={(e) => setQuery(e.target.value)} suffix={query ? <IconButton icon="x" label="Clear filter" size="xs" onClick={() => setQuery("")} /> : undefined} />
        </div>
        {adv.groups.length === 0 && <div className="tn-muted tn-pad">{query.trim() ? "No parameters match." : "No advanced parameters for this model."}</div>}
        {adv.groups.map((g) => (
          <GroupBlock key={g.group} group={g.group} changed={g.changed} forceOpen={!!query.trim()} onReset={() => update((s) => resetParams(s, g.items.map((i) => i.spec.key)))}>
            {g.items.map((it) => (
              <ParamRow key={it.spec.key} item={it} state={params} update={update} options={options} developer={developer} />
            ))}
          </GroupBlock>
        ))}
        {(adv.hidden > 0 || showUnsupported) && !query.trim() && (
          <button type="button" className="tn-link tn-pad" onClick={() => setShowUnsupported((x) => !x)}>
            {showUnsupported ? "Hide unsupported parameters" : `Show ${adv.hidden} unsupported parameter${adv.hidden === 1 ? "" : "s"}`}
          </button>
        )}
      </Section>

      <Section
        id="raw"
        title="Raw"
        open={rawOpen}
        onToggle={toggleRaw}
        sectionRef={(el) => {
            sections.current.raw = el;
          }}
        right={<ChangedTag n={rawSet ? 1 : 0} label="extra body" onReset={() => update((s) => ({ ...s, extraBody: resetAll().extraBody }))} />}
      >
        <RowShell id="extraBody" label="Extra body JSON" set={rawSet} help="Raw JSON deep-merged into the request last — use it for any parameter not listed above. Set a key to null to remove it." onReset={() => update((s) => ({ ...s, extraBody: resetAll().extraBody }))} error={rawError}>
          <TextArea
            monospace
            spellCheck={false}
            autoGrow
            rows={5}
            maxHeight="24rem"
            invalid={!!rawError}
            value={params.extraBody}
            placeholder='{ "max_completion_tokens": 1000 }'
            aria-label="Extra body JSON"
            onChange={(e) => {
              const v = e.target.value;
              update((s) => ({ ...s, extraBody: v }));
            }}
          />
        </RowShell>
        {conversation && b.convId && (
          <div className="tn-raw-actions">
            <Button size="sm" icon="code" onClick={() => void previewNextRequest(b.convId)}>
              Preview next request
            </Button>
          </div>
        )}
      </Section>

      {conversation && b.convId && (
        <SaveAssistantDialog
          open={saveOpen}
          defaultName={convStore.get().byId[b.convId]?.title ?? ""}
          onClose={() => setSaveOpen(false)}
          onSave={(name) => {
            setSaveOpen(false);
            if (b.convId) saveConversationAsAssistant(b.convId, name);
          }}
        />
      )}
    </div>
  );
}

function AssistantName(p: { convId: string }): JSX.Element {
  const id = useStore(convStore, (s) => s.byId[p.convId]?.assistantId);
  const name = useStore(libraryStore, (s) => (id ? s.assistants[id]?.name : undefined));
  return <span>{name ?? "Default"}</span>;
}

/* ───────────────────────── bindings */

function ConversationTune(p: { convId: string; active: boolean; modelOverride?: ModelRef }): JSX.Element {
  const { convId } = p;
  const exists = useStore(convStore, (s) => !!s.byId[convId]);
  const raw = useStore(convStore, (s) => s.byId[convId]?.params);
  const model = useStore(convStore, (s) => s.byId[convId]?.model);
  const web = useStore(convStore, (s) => s.byId[convId]?.tools?.web ?? false);
  const params = normalizedParams(raw);
  const update = useCallback<Update>(
    (fn) =>
      updateConversation(
        convId,
        (c) => {
          const cur = normalizedParams(c.params);
          const next = fn(cur);
          return next === cur ? c : { ...c, params: next };
        },
        { touch: false },
      ),
    [convId],
  );
  const setWeb = useCallback((v: boolean) => updateConversation(convId, (c) => (c.tools.web === v ? c : { ...c, tools: { ...c.tools, web: v } }), { touch: false }), [convId]);
  if (!exists) return <div className="tn-muted tn-pad">This conversation no longer exists.</div>;
  return <TuneBody active={p.active} b={{ mode: "conversation", convId, params, update, modelRef: model ?? p.modelOverride, web, setWeb }} />;
}

function ControlledTune(p: TuneEditorProps): JSX.Element {
  const params = normalizedParams(p.value);
  const latest = useRef(params);
  latest.current = params;
  const onChange = p.onChange;
  const update = useCallback<Update>(
    (fn) => {
      const next = fn(latest.current);
      if (next === latest.current) return;
      latest.current = next;
      onChange?.(next);
    },
    [onChange],
  );
  return <TuneBody active={p.active ?? true} b={{ mode: p.mode, params, update, modelRef: p.modelRef }} />;
}

/** The Tune editor (slot "tune-editor"); also the body of the Tune pane in conversation mode. */
export function TuneEditor(p: TuneEditorProps): JSX.Element {
  if (p.mode === "conversation" && p.convId) return <ConversationTune convId={p.convId} active={p.active ?? true} modelOverride={p.modelRef} />;
  return <ControlledTune {...p} />;
}

export default TuneEditor;
