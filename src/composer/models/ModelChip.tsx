// Model chip + popover (§2.6, §2.10): short name, warning badge when the model doesn't fit, popover with search,
// Favorites, Recent, Suggested, per-row badges and "Browse all models…". Also registered as the `model-chip` slot.
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { ModelInfo, ModelPurpose, ModelRef } from "../../core/types";
import { fmtTokens, perMillion, shortModelName } from "../../core/format";
import { useCatalog, useModel } from "../../providers/hooks";
import { providers, refreshLocal, curatedModels } from "../../providers";
import { useConversation, useSettings } from "../../state/hooks";
import { updateSettings } from "../../state/actions";
import { openOverlay, pickModel } from "../../state/ui";
import { shallowEqual } from "../../state/createStore";
import { Icon } from "../../ui/icons";
import { InlineError } from "../../ui/InlineError";
import { Kbd } from "../../ui/Kbd";
import { ModelBadge } from "../../ui/ModelBadge";
import { Popover } from "../../ui/Popover";
import type { Placement } from "../../ui/position";
import { Skeleton } from "../../ui/Skeleton";
import { highlightMatch } from "../../ui/highlight";
import { useEvent } from "../../ui/hooks";
import { effectiveKeys } from "../../ui/registry/keymap";
import { harnessActive } from "../logic/permission";
import { fitTags, modelFit, type FitNeeds } from "../logic/modelFit";
import {
  MODALITY_TABS, customRefFromQuery, matchesModality, modalityCounts, modelModalityBadges, parseScopedQuery, popoverSections,
  type ModalityFacet,
} from "./rank";
import { setConversationModel } from "../actions";
import "./models.css";

export interface ModelChipProps {
  convId: string | null;
  purpose?: ModelPurpose;
  value?: ModelRef | null;
  onChange?: (ref: ModelRef | null) => void;
  /** utility model: "Same as chat" (null) */
  allowNone?: boolean;
  /** composer only: an image is attached (vision fit) */
  hasImages?: boolean;
  /** composer only: incremented to open the popover (Ctrl+M) */
  openSignal?: number;
  placement?: Placement;
}

const EMPTY_SERVERS: never[] = [];

/** Which refs the provider labels belong to (id → label). */
function useProviderLabels(): Record<string, string> {
  return useSettings(
    (s) => {
      const out: Record<string, string> = {};
      for (const p of s.providers) out[p.id] = p.label;
      return out;
    },
    shallowEqual,
  );
}

export function providerLabel(labels: Record<string, string>, id: string): string {
  return labels[id] ?? id;
}

export const ModelChip = memo(function ModelChip(p: ModelChipProps): JSX.Element {
  const purpose: ModelPurpose = p.purpose ?? (p.convId ? "conversation" : "default-chat");
  const convMode = purpose === "conversation" && !!p.convId;
  const conv = useConversation(convMode ? p.convId : null);
  const servers = useSettings((s) => s.mcpServers ?? EMPTY_SERVERS);
  const ref: ModelRef | null = convMode ? (conv?.model ?? null) : (p.value ?? null);
  const model = useModel(ref);
  const ready = useCatalog((s) => s.ready);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  const needs: FitNeeds = useMemo(
    () => ({
      tools: convMode ? (conv ? harnessActive(conv, servers) : false) : purpose === "workspace" || purpose === "default-workspace",
      images: !!p.hasImages,
    }),
    [convMode, conv, servers, purpose, p.hasImages],
  );
  // before the catalog is ready: stored ref's short name, no caps badges, no warning (§2.15b)
  const fit = ready ? modelFit(model, needs) : { noTools: false, noVision: false };
  const warn = fit.noTools || fit.noVision;

  const lastSignal = useRef(p.openSignal ?? 0);
  useEffect(() => {
    if (p.openSignal !== undefined && p.openSignal !== lastSignal.current) {
      lastSignal.current = p.openSignal;
      setOpen(true);
    }
  }, [p.openSignal]);

  const pick = useEvent((r: ModelRef | null) => {
    setOpen(false);
    if (convMode && p.convId) {
      if (r) setConversationModel(p.convId, r);
      p.onChange?.(r);
    } else p.onChange?.(r);
    requestAnimationFrame(() => btnRef.current?.focus({ preventScroll: true }));
  });

  const browse = useEvent(() => {
    setOpen(false);
    if (convMode && p.convId) {
      openOverlay({ kind: "model-picker", convId: p.convId, purpose: "conversation", ...(ref ? { current: ref } : {}) });
      return;
    }
    void pickModel(purpose, ref ? { current: ref } : undefined).then((r) => {
      if (r) p.onChange?.(r);
    });
  });

  const label = ref ? shortModelName(ref, model?.name) : p.allowNone ? "Same as chat" : "Choose a model";
  const switchKey = effectiveKeys("model.switch")[0];
  const title = warn
    ? fit.noTools
      ? "This model can't use tools"
      : "This model can't see images"
    : ref
      ? `${model?.name ?? ref} · change model${switchKey ? ` (${switchKey})` : ""}`
      : "Choose a model";

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`cp-chip mp-chip${warn ? " is-warn" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen((o) => !o)}
      >
        {ref ? <ModelBadge providerId={model?.providerId ?? ref.split(":")[0]} size={16} /> : <Icon name="cpu" size={14} />}
        <span className="cp-chip-label">{label}</span>
        {warn && <Icon name="warning" size={12} className="mp-chip-warn" />}
        <Icon name="chevron-down" size={12} className="cp-chip-caret" />
      </button>
      <Popover open={open} onOpenChange={setOpen} anchorRef={btnRef} placement={p.placement ?? (convMode ? "top-start" : "bottom-start")} width={420} label="Choose a model" className="mp-popover">
        <ModelPopoverBody current={ref} needs={needs} allowNone={!!p.allowNone} onPick={pick} onBrowse={browse} />
      </Popover>
    </>
  );
});

/* ───────────────────────── popover body */

interface BodyProps {
  current: ModelRef | null;
  needs: FitNeeds;
  allowNone: boolean;
  onPick: (ref: ModelRef | null) => void;
  onBrowse: () => void;
}

type Entry = { kind: "none" } | { kind: "model"; m: ModelInfo; section: string } | { kind: "custom"; ref: ModelRef };

function ModelPopoverBody({ current, needs, allowNone, onPick, onBrowse }: BodyProps): JSX.Element {
  const models = useCatalog((s) => s.models);
  const byRef = useCatalog((s) => s.byRef);
  const ready = useCatalog((s) => s.ready);
  const statuses = useCatalog((s) => s.status);
  const favorites = useSettings((s) => s.favorites);
  const recent = useSettings((s) => s.recentModels);
  const labels = useProviderLabels();
  const [q, setQ] = useState("");
  const [modality, setModality] = useState<ModalityFacet>("all");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void refreshLocal();
  }, []);

  const providerIds = useMemo(() => Object.keys(statuses), [statuses]);
  const modCounts = useMemo(() => modalityCounts(models), [models]);
  const visibleModTabs = useMemo(
    () => MODALITY_TABS.filter((t) => t.id === "all" || t.id === "text" || t.id === modality || modCounts[t.id] > 0),
    [modCounts, modality],
  );
  const hasNonText = visibleModTabs.length > 2;
  const scopedModels = useMemo(
    () => (modality === "all" ? models : models.filter((m) => matchesModality(m, modality))),
    [models, modality],
  );
  const scopedByRef = useMemo(() => {
    if (modality === "all") return byRef;
    const out: Record<ModelRef, ModelInfo> = {};
    for (const m of scopedModels) out[m.ref] = m;
    return out;
  }, [modality, byRef, scopedModels]);
  const suggested = useMemo(() => (needs.tools ? curatedModels().filter((c) => c.id === "coding" || c.id === "smartest" || c.id === "fast").map((c) => c.ref) : []), [needs.tools, models]); // eslint-disable-line react-hooks/exhaustive-deps
  const sections = useMemo(
    () => popoverSections(scopedModels, scopedByRef, { query: q, favorites, recent, needsTools: needs.tools && (modality === "all" || modality === "text"), suggested, providerIds }),
    [scopedModels, scopedByRef, q, favorites, recent, needs.tools, modality, suggested, providerIds],
  );
  const custom = useMemo(() => customRefFromQuery(q, byRef, providerIds), [q, byRef, providerIds]);
  const entries = useMemo(() => {
    const out: Entry[] = [];
    if (allowNone && !q && modality === "all") out.push({ kind: "none" });
    for (const s of sections) for (const m of s.models) out.push({ kind: "model", m, section: s.id });
    if (custom) out.push({ kind: "custom", ref: custom });
    return out;
  }, [sections, allowNone, q, modality, custom]);

  useEffect(() => setActive(0), [q, modality]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (e: Entry | undefined) => {
    if (!e) return;
    if (e.kind === "none") onPick(null);
    else if (e.kind === "custom") onPick(e.ref);
    else onPick(e.m.ref);
  };

  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(entries.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(entries[active]);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      setActive((i) => Math.min(entries.length - 1, i + 8));
    } else if (e.key === "PageUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 8));
    }
  };

  const failed = Object.entries(statuses).filter(([, st]) => st.error && st.count === 0);
  const sq = parseScopedQuery(q, providerIds);
  let idx = 0;
  const listId = "mp-popover-list";

  return (
    <div className="mp-pop">
      <div className="mp-pop-search">
        <Icon name="search" size={14} />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
          placeholder="Search models…"
          aria-label="Search models"
          aria-controls={listId}
          aria-activedescendant={entries.length ? `${listId}-${active}` : undefined}
          role="combobox"
          aria-expanded
          autoFocus
          spellCheck={false}
        />
      </div>
      {hasNonText && (
        <div className="mp-mod-tabs mp-mod-tabs--pop" role="tablist" aria-label="Output modalities">
          {visibleModTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={modality === t.id}
              className={`mp-mod-tab${modality === t.id ? " is-active" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setModality(t.id)}
            >
              <span>{t.label}</span>
              <span className="mp-mod-count">{modCounts[t.id]}</span>
            </button>
          ))}
        </div>
      )}
      <div className="mp-pop-list" ref={listRef} id={listId} role="listbox" aria-label="Models">
        {!ready && !models.length ? (
          <Skeleton rows={5} height={28} />
        ) : !models.length && failed.length ? (
          <div className="mp-pop-error">
            <InlineError message={`Couldn't load models: ${failed[0][1].error ?? "unknown error"}`} onRetry={() => void providers.reloadCatalog()} />
          </div>
        ) : (
          <>
            {allowNone && !q && (
              <PopRow idx={idx++} active={active} onHover={setActive} onPick={() => onPick(null)} selected={current === null} listId={listId}>
                <span className="mp-row-name">Same as chat</span>
                <span className="mp-row-meta">uses the conversation's model</span>
              </PopRow>
            )}
            {sections.map((s) => (
              <div key={s.id} role="group" aria-label={s.title}>
                <div className="mp-pop-head">{s.id === "results" && sq.provider ? `${providerLabel(labels, sq.provider)} models` : s.title}</div>
                {s.models.map((m) => {
                  const i = idx++;
                  return (
                    <ModelPopRow
                      key={`${s.id}:${m.ref}`}
                      idx={i}
                      m={m}
                      active={active}
                      onHover={setActive}
                      selected={m.ref === current}
                      fav={favorites.includes(m.ref)}
                      tags={fitTags(m, needs)}
                      provider={providerLabel(labels, m.providerId)}
                      query={sq.text}
                      onPick={() => onPick(m.ref)}
                      listId={listId}
                    />
                  );
                })}
              </div>
            ))}
            {custom && (
              <PopRow idx={idx++} active={active} onHover={setActive} onPick={() => onPick(custom)} selected={false} listId={listId}>
                <span className="mp-row-name">
                  Use model id <code>{custom}</code>
                </span>
              </PopRow>
            )}
            {q && !entries.length && <div className="mp-pop-empty">No models match "{q}".</div>}
          </>
        )}
      </div>
      <button type="button" className="mp-pop-foot" onClick={onBrowse}>
        <span>Browse all {models.length ? `${models.length.toLocaleString()} ` : ""}models…</span>
        {effectiveKeys("model.browse")[0] && <Kbd keys={effectiveKeys("model.browse")[0]} />}
      </button>
    </div>
  );
}

function PopRow(p: { idx: number; active: number; onHover: (i: number) => void; onPick: () => void; selected: boolean; listId: string; children: ReactNode }) {
  return (
    <div
      id={`${p.listId}-${p.idx}`}
      data-idx={p.idx}
      role="option"
      aria-selected={p.selected}
      className={`mp-row${p.idx === p.active ? " is-active" : ""}${p.selected ? " is-current" : ""}`}
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={() => p.idx !== p.active && p.onHover(p.idx)}
      onClick={p.onPick}
    >
      <span className="mp-row-check">{p.selected ? <Icon name="check" size={14} /> : null}</span>
      {p.children}
    </div>
  );
}

const ModelPopRow = memo(function ModelPopRow(p: {
  idx: number;
  m: ModelInfo;
  active: number;
  onHover: (i: number) => void;
  selected: boolean;
  fav: boolean;
  tags: string[];
  provider: string;
  query: string;
  onPick: () => void;
  listId: string;
}) {
  const m = p.m;
  const ctx = m.context_length ?? m.caps.contextLength;
  const price = m.local ? "local" : m.free ? "free" : m.price?.input !== undefined ? `${perMillion(m.price.input).replace("/M", "")}/${perMillion(m.price.output).replace("/M", "")}` : "";
  const modBadges = modelModalityBadges(m);
  return (
    <PopRow idx={p.idx} active={p.active} onHover={p.onHover} onPick={p.onPick} selected={p.selected} listId={p.listId}>
      <ModelBadge providerId={m.providerId} size={16} />
      <span className="mp-row-name" title={`${m.name} · ${m.ref}`}>
        {p.query ? highlightMatch(shortModelName(m.ref, m.name), p.query) : shortModelName(m.ref, m.name)}
      </span>
      {modBadges.map((b) => (
        <span key={b.id} className="mp-mod-badge" data-mod={b.id}>
          {b.label}
        </span>
      ))}
      {p.tags.map((t) => (
        <span key={t} className="mp-tag is-muted">
          {t}
        </span>
      ))}
      <span className="mp-row-meta">
        {ctx ? <span>{fmtTokens(ctx)}</span> : null}
        {price ? <span>{price}</span> : null}
        <span className="mp-row-provider">{p.provider}</span>
      </span>
      <button
        type="button"
        className={`mp-star${p.fav ? " is-on" : ""}`}
        aria-label={p.fav ? "Remove from favorites" : "Add to favorites"}
        aria-pressed={p.fav}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          toggleFavorite(m.ref);
        }}
      >
        <Icon name={p.fav ? "star-filled" : "star"} size={14} />
      </button>
    </PopRow>
  );
});

export function toggleFavorite(ref: ModelRef): void {
  updateSettings((s) => ({ ...s, favorites: s.favorites.includes(ref) ? s.favorites.filter((r) => r !== ref) : [...s.favorites, ref] }));
}
