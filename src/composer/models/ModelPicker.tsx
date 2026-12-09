// Full model picker (§2.10; lazy chunk). Facets, virtualized family table with "via" route chips, details pane
// with OpenRouter endpoints, favorites and "set as default". Serves every pickModel(purpose) call.
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Endpoint, ModelInfo, ModelPurpose, ModelRef } from "../../core/types";
import { fmtTokens, perMillion, shortModelName } from "../../core/format";
import { providers, refreshLocal } from "../../providers";
import { useCatalog, useEndpoints } from "../../providers/hooks";
import { updateSettings } from "../../state/actions";
import { useSettings } from "../../state/hooks";
import { uiStore } from "../../state/stores";
import { closeOverlay, openSettings } from "../../state/ui";
import { shallowEqual } from "../../state/createStore";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Checkbox } from "../../ui/Switch";
import { Dialog } from "../../ui/Dialog";
import { Icon } from "../../ui/icons";
import { InlineError } from "../../ui/InlineError";
import { ModelBadge } from "../../ui/ModelBadge";
import { Select } from "../../ui/Select";
import { Skeleton } from "../../ui/Skeleton";
import { VirtualList, type VirtualListHandle } from "../../ui/VirtualList";
import { highlightMatch } from "../../ui/highlight";
import { toast } from "../../ui/registry/toast";
import { setConversationModel } from "../actions";
import { toggleFavorite, providerLabel } from "./ModelChip";
import type { ModelPickerOverlay } from "./ModelPickerHost";
import {
  CAP_FACETS, MODALITY_TABS, buildFamilyRows, contextOf, customRefFromQuery, familyOf, filterModels, modalityCounts, modelModalityBadges, parseScopedQuery, providerCounts, sortRows,
  type CapFacet, type FamilyRow, type ModalityFacet, type SortDir, type SortKey,
} from "./rank";
import "./models.css";

const PURPOSE: Record<ModelPurpose, { title: string; action: string }> = {
  conversation: { title: "Choose a model", action: "Use in this chat" },
  "default-chat": { title: "Default model for Chat", action: "Set as Chat default" },
  "default-workspace": { title: "Default model for Workspace", action: "Set as Workspace default" },
  assistant: { title: "Model for this assistant", action: "Use for assistant" },
  utility: { title: "Utility model for titles & compaction", action: "Use as utility model" },
  workspace: { title: "Default model for this folder", action: "Use for this folder" },
  onboarding: { title: "Pick your default model", action: "Use this model" },
};

const PRICE_OPTIONS = [
  { value: "any", label: "Any price" },
  { value: "0", label: "Free only" },
  { value: "0.5", label: "≤ $0.50 / M in" },
  { value: "1", label: "≤ $1 / M in" },
  { value: "3", label: "≤ $3 / M in" },
  { value: "10", label: "≤ $10 / M in" },
];
const CONTEXT_OPTIONS = [
  { value: "any", label: "Any context" },
  { value: "32000", label: "≥ 32k" },
  { value: "128000", label: "≥ 128k" },
  { value: "200000", label: "≥ 200k" },
  { value: "1000000", label: "≥ 1M" },
];

const COLUMNS: { key: SortKey; label: string; cls: string; defaultDir: SortDir }[] = [
  { key: "name", label: "Name", cls: "mp-col-name", defaultDir: "asc" },
  { key: "context", label: "Context", cls: "mp-col-num", defaultDir: "desc" },
  { key: "input", label: "$ in", cls: "mp-col-num", defaultDir: "asc" },
  { key: "output", label: "$ out", cls: "mp-col-num", defaultDir: "asc" },
  { key: "released", label: "Released", cls: "mp-col-date", defaultDir: "desc" },
];

const ROW_H = 44;

function released(m: ModelInfo): string {
  if (!m.created) return "—";
  const ms = m.created > 1e12 ? m.created : m.created * 1000;
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short" });
}

function price(m: ModelInfo, which: "input" | "output"): string {
  if (m.local) return "local";
  if (m.free) return "free";
  return perMillion(m.price?.[which]);
}

export default function ModelPicker({ overlay }: { overlay: ModelPickerOverlay }): JSX.Element {
  const meta = PURPOSE[overlay.purpose] ?? PURPOSE.conversation;
  const models = useCatalog((s) => s.models);
  const byRef = useCatalog((s) => s.byRef);
  const ready = useCatalog((s) => s.ready);
  const statuses = useCatalog((s) => s.status);
  const favorites = useSettings((s) => s.favorites);
  const familyRoutes = useSettings((s) => s.familyRoutes);
  const preferDirect = useSettings((s) => s.preferDirect);
  const defaults = useSettings((s) => s.defaultModels, shallowEqual);
  const labels = useSettings(
    (s) => {
      const out: Record<string, string> = {};
      for (const p of s.providers) if (p.enabled) out[p.id] = p.label;
      return out;
    },
    shallowEqual,
  );

  const [query, setQuery] = useState("");
  const [modality, setModality] = useState<ModalityFacet>("all");
  const [provFilter, setProvFilter] = useState<string[]>([]);
  const [caps, setCaps] = useState<CapFacet[]>([]);
  const [maxPrice, setMaxPrice] = useState("any");
  const [minCtx, setMinCtx] = useState("any");
  const [favOnly, setFavOnly] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: "relevance", dir: "asc" });
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  /** family → route chosen in this dialog (before it's remembered on pick) */
  const [routeOverride, setRouteOverride] = useState<Record<string, ModelRef>>({});
  const listRef = useRef<VirtualListHandle>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void refreshLocal();
  }, []);

  const providerIds = useMemo(() => Object.keys(statuses), [statuses]);
  const counts = useMemo(() => providerCounts(models), [models]);
  const modCounts = useMemo(() => modalityCounts(models), [models]);
  const visibleModalityTabs = useMemo(
    () => MODALITY_TABS.filter((t) => t.id === "all" || t.id === "text" || t.id === modality || modCounts[t.id] > 0),
    [modCounts, modality],
  );
  const { models: matched, scores } = useMemo(
    () =>
      filterModels(
        models,
        { query, providers: provFilter, caps, modality, maxPrice: maxPrice === "any" ? null : Number(maxPrice), minContext: minCtx === "any" ? null : Number(minCtx), favoritesOnly: favOnly },
        { providerIds, favorites },
      ),
    [models, query, provFilter, caps, modality, maxPrice, minCtx, favOnly, providerIds, favorites],
  );
  const rows = useMemo(() => {
    const built = buildFamilyRows(matched, { familyRoutes: { ...familyRoutes, ...routeOverride }, preferDirect });
    return sortRows(built, sort.key, sort.dir, { scores, favorites });
  }, [matched, familyRoutes, routeOverride, preferDirect, sort, scores, favorites]);
  const custom = useMemo(() => customRefFromQuery(query, byRef, providerIds), [query, byRef, providerIds]);
  const sq = parseScopedQuery(query, providerIds);

  // initial selection: the current model's family
  const didInit = useRef(false);
  useEffect(() => {
    if (didInit.current || !rows.length) return;
    didInit.current = true;
    const cur = overlay.current ? byRef[overlay.current] : undefined;
    const key = cur ? familyOf(cur) : rows[0].key;
    const i = rows.findIndex((r) => r.key === key);
    setSelectedKey(i >= 0 ? key : rows[0].key);
    if (cur && i >= 0 && !routeOverride[key]) setRouteOverride((o) => ({ ...o, [key]: cur.ref }));
    if (i > 0) requestAnimationFrame(() => listRef.current?.scrollToIndex(i, "center"));
  }, [rows, overlay.current, byRef, routeOverride]);

  const selIndex = rows.findIndex((r) => r.key === selectedKey);
  const selected: FamilyRow | undefined = selIndex >= 0 ? rows[selIndex] : undefined;

  const select = (i: number) => {
    const r = rows[Math.max(0, Math.min(rows.length - 1, i))];
    if (!r) return;
    setSelectedKey(r.key);
    listRef.current?.scrollToIndex(rows.indexOf(r), "center");
  };

  const choose = (ref: ModelRef) => {
    const m = byRef[ref];
    if (m) {
      const fam = familyOf(m);
      const routes = rows.find((r) => r.key === fam)?.routes ?? [];
      if (routes.length > 1 && familyRoutes[fam] !== ref) updateSettings((s) => ({ ...s, familyRoutes: { ...s.familyRoutes, [fam]: ref } }));
    }
    if (overlay.purpose === "conversation" && overlay.convId) setConversationModel(overlay.convId, ref);
    overlay.onPick?.(ref);
    if (uiStore.get().overlay === overlay) closeOverlay();
  };

  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      select(selIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      select(selIndex - 1);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      select(selIndex + 10);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      select(selIndex - 10);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (selected) choose(selected.primary.ref);
      else if (custom) choose(custom);
    }
  };

  useEffect(() => {
    if (selectedKey && !rows.some((r) => r.key === selectedKey) && rows.length) setSelectedKey(rows[0].key);
  }, [rows, selectedKey]);

  const pickRoute = (row: FamilyRow, ref: ModelRef) => {
    setRouteOverride((o) => ({ ...o, [row.key]: ref }));
    setSelectedKey(row.key);
  };

  const sortBy = (key: SortKey, defaultDir: SortDir) =>
    setSort((s) => (s.key === key ? (s.dir === defaultDir ? { key, dir: defaultDir === "asc" ? "desc" : "asc" } : { key: "relevance", dir: "asc" }) : { key, dir: defaultDir }));

  const enabledProviders = useMemo(
    () => Object.keys(labels).filter((id) => statuses[id]).sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0) || labels[a].localeCompare(labels[b])),
    [labels, statuses, counts],
  );
  const failed = Object.entries(statuses).filter(([, st]) => st.error && !st.count);

  return (
    <Dialog
      open
      onClose={closeOverlay}
      title={meta.title}
      size="xl"
      initialFocusRef={inputRef}
      footer={
        <div className="mp-foot">
          <span className="mp-foot-count">
            {rows.length.toLocaleString()} {rows.length === 1 ? "model" : "models"}
            {models.length !== rows.length ? ` of ${new Set(models.map(familyOf)).size.toLocaleString()}` : ""}
          </span>
          <button
            type="button"
            className="mp-link"
            onClick={() => {
              closeOverlay();
              openSettings("providers");
            }}
          >
            Connect more providers…
          </button>
          <span className="mp-grow" />
          <Button variant="secondary" onClick={closeOverlay}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!selected && !custom} onClick={() => (selected ? choose(selected.primary.ref) : custom && choose(custom))}>
            {meta.action}
          </Button>
        </div>
      }
    >
      <div className="mp-picker">
        <div className="mp-search">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder={`Search ${models.length ? models.length.toLocaleString() + " " : ""}models… (type "anthropic:" to scope to a provider)`}
            aria-label="Search models"
            spellCheck={false}
          />
          {query && (
            <button type="button" className="mp-search-clear" aria-label="Clear search" onClick={() => setQuery("")}>
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
        <div className="mp-mod-tabs" role="tablist" aria-label="Output modalities">
          {visibleModalityTabs.map((t) => {
            const active = modality === t.id;
            const c = modCounts[t.id];
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`mp-mod-tab${active ? " is-active" : ""}`}
                onClick={() => setModality(t.id)}
              >
                <Icon name={t.icon} size={12} />
                <span>{t.label}</span>
                <span className="mp-mod-count">{c.toLocaleString()}</span>
              </button>
            );
          })}
        </div>
        <div className="mp-body">
          <aside className="mp-facets" aria-label="Filters">
            <div className="mp-facet-head">Providers</div>
            {enabledProviders.map((id) => {
              const st = statuses[id];
              return (
                <div key={id} className="mp-facet-row">
                  <Checkbox
                    checked={provFilter.includes(id) || sq.provider === id}
                    onChange={(v) => setProvFilter((f) => (v ? [...f, id] : f.filter((x) => x !== id)))}
                    label={
                      <span className="mp-facet-label">
                        <ModelBadge providerId={id} size={16} />
                        <span className="mp-facet-name">{labels[id]}</span>
                        <span className="mp-facet-count">{st?.loading && !counts[id] ? "…" : (counts[id] ?? 0)}</span>
                      </span>
                    }
                  />
                  {st?.error && (
                    <button
                      type="button"
                      className="mp-link is-danger"
                      title={st.error}
                      onClick={() => {
                        closeOverlay();
                        openSettings("providers");
                      }}
                    >
                      Fix
                    </button>
                  )}
                </div>
              );
            })}
            <div className="mp-facet-head">Capabilities</div>
            {CAP_FACETS.map((c) => (
              <div key={c.id} className="mp-facet-row">
                <Checkbox checked={caps.includes(c.id)} onChange={(v) => setCaps((cs) => (v ? [...cs, c.id] : cs.filter((x) => x !== c.id)))} label={c.label} />
              </div>
            ))}
            <div className="mp-facet-row">
              <Checkbox checked={favOnly} onChange={setFavOnly} label="Favorites" />
            </div>
            <div className="mp-facet-head">Max price</div>
            <Select value={maxPrice} options={PRICE_OPTIONS} onChange={setMaxPrice} size="sm" ariaLabel="Maximum input price" width="full" />
            <div className="mp-facet-head">Min context</div>
            <Select value={minCtx} options={CONTEXT_OPTIONS} onChange={setMinCtx} size="sm" ariaLabel="Minimum context length" width="full" />
          </aside>

          <section className="mp-results" aria-label="Models">
            <div className="mp-thead" role="row">
              {COLUMNS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  role="columnheader"
                  className={`mp-th ${c.cls}${sort.key === c.key ? " is-sorted" : ""}`}
                  aria-sort={sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                  onClick={() => sortBy(c.key, c.defaultDir)}
                >
                  {c.label}
                  {sort.key === c.key && <Icon name="chevron-down" size={12} className={sort.dir === "asc" ? "mp-sort-asc" : "mp-sort-desc"} />}
                </button>
              ))}
            </div>
            {!ready && !models.length ? (
              <div className="mp-state">
                <Skeleton rows={8} height={ROW_H - 8} />
              </div>
            ) : !models.length && failed.length ? (
              <div className="mp-state">
                <InlineError message={`Couldn't load models: ${failed[0][1].error ?? "unknown error"}`} onRetry={() => void providers.reloadCatalog()} />
              </div>
            ) : !rows.length ? (
              <div className="mp-state mp-empty">
                {custom ? (
                  <button type="button" className="mp-custom" onClick={() => choose(custom)}>
                    Use model id <code>{custom}</code>
                  </button>
                ) : (
                  <span>No models match these filters.</span>
                )}
              </div>
            ) : (
              <VirtualList
                handleRef={listRef}
                className="mp-rows"
                items={rows}
                rowHeight={ROW_H}
                role="listbox"
                ariaLabel="Models"
                getKey={(r) => r.key}
                render={(r) => (
                  <ResultRow
                    row={r}
                    selected={r.key === selectedKey}
                    fav={r.routes.some((m) => favorites.includes(m.ref))}
                    current={overlay.current ?? null}
                    labels={labels}
                    query={sq.text}
                    onSelect={setSelectedKey}
                    onChoose={choose}
                    onRoute={pickRoute}
                  />
                )}
              />
            )}
            {custom && rows.length > 0 && (
              <button type="button" className="mp-custom" onClick={() => choose(custom)}>
                Use model id <code>{custom}</code>
              </button>
            )}
          </section>

          <aside className="mp-details" aria-label="Model details">
            {selected ? (
              <Details
                row={selected}
                labels={labels}
                fav={favorites.includes(selected.primary.ref)}
                action={meta.action}
                defaults={defaults}
                onChoose={choose}
                onRoute={pickRoute}
              />
            ) : (
              <div className="mp-details-empty">Select a model to see its details.</div>
            )}
          </aside>
        </div>
      </div>
    </Dialog>
  );
}

/* ───────────────────────── rows */

const ResultRow = memo(function ResultRow(p: {
  row: FamilyRow;
  selected: boolean;
  fav: boolean;
  current: ModelRef | null;
  labels: Record<string, string>;
  query: string;
  onSelect: (key: string) => void;
  onChoose: (ref: ModelRef) => void;
  onRoute: (row: FamilyRow, ref: ModelRef) => void;
}) {
  const m = p.row.primary;
  const ctx = contextOf(m);
  const isCurrent = p.row.routes.some((r) => r.ref === p.current);
  const modBadges = modelModalityBadges(m);
  return (
    <div
      role="option"
      aria-selected={p.selected}
      className={`mp-tr${p.selected ? " is-selected" : ""}${isCurrent ? " is-current" : ""}`}
      onClick={() => p.onSelect(p.row.key)}
      onDoubleClick={() => p.onChoose(m.ref)}
    >
      <div className="mp-col-name">
        <span className="mp-tr-star" aria-hidden="true">
          {p.fav ? <Icon name="star-filled" size={12} /> : null}
        </span>
        <span className="mp-tr-main">
          <span className="mp-tr-name" title={m.name}>
            {p.query ? highlightMatch(m.name, p.query) : m.name}
            {isCurrent && <Icon name="check" size={12} className="mp-tr-check" />}
            {modBadges.map((b) => (
              <span key={b.id} className="mp-mod-badge" data-mod={b.id}>
                {b.label}
              </span>
            ))}
          </span>
          <span className="mp-vias">
            {p.row.routes.length > 1 && <span className="mp-via-label">via</span>}
            {p.row.routes.map((r) => (
              <button
                key={r.ref}
                type="button"
                className={`mp-via${r.ref === m.ref ? " is-on" : ""}`}
                title={`${providerLabel(p.labels, r.providerId)} · ${r.ref}`}
                tabIndex={-1}
                onClick={(e) => {
                  e.stopPropagation();
                  p.onRoute(p.row, r.ref);
                }}
              >
                {providerLabel(p.labels, r.providerId)}
              </button>
            ))}
            {m.local && <span className="mp-tag">local</span>}
          </span>
        </span>
      </div>
      <div className="mp-col-num">{ctx ? fmtTokens(ctx) : "—"}</div>
      <div className="mp-col-num">{price(m, "input")}</div>
      <div className="mp-col-num">{price(m, "output")}</div>
      <div className="mp-col-date">{released(m)}</div>
    </div>
  );
});

/* ───────────────────────── details */

function CapsBadges({ m }: { m: ModelInfo }) {
  const out: { label: string; on: boolean }[] = [
    { label: "Tools", on: m.caps.tools },
    { label: "Vision", on: m.caps.input.includes("image") },
    { label: "PDF", on: m.caps.input.includes("pdf") || m.caps.input.includes("file") },
    { label: "Audio in", on: m.caps.input.includes("audio") },
    { label: "Video in", on: m.caps.input.includes("video") },
    { label: "Reasoning", on: m.caps.reasoning !== null },
    { label: "Image output", on: m.caps.output.includes("image") },
    { label: "Video output", on: m.caps.output.includes("video") },
    { label: "Speech (TTS)", on: m.caps.output.includes("speech") },
    { label: "Transcription (STT)", on: m.caps.output.includes("transcription") },
    { label: "Audio output", on: m.caps.output.includes("audio") },
    { label: "Decisions", on: m.caps.output.includes("decisions") },
    { label: "Embeddings", on: m.caps.output.includes("embeddings") },
    { label: "Rerank", on: m.caps.output.includes("rerank") },
    { label: "Structured", on: m.caps.structured !== null },
    { label: "Web search", on: m.caps.webSearch !== null },
  ];
  return (
    <div className="mp-badges">
      {out
        .filter((b) => b.on)
        .map((b) => (
          <Badge key={b.label} tone="neutral">
            {b.label}
          </Badge>
        ))}
      {m.caps.source === "default" && <Badge tone="warn">Unknown capabilities</Badge>}
    </div>
  );
}

function Details(p: {
  row: FamilyRow;
  labels: Record<string, string>;
  fav: boolean;
  action: string;
  defaults: { chat: ModelRef; workspace: ModelRef };
  onChoose: (ref: ModelRef) => void;
  onRoute: (row: FamilyRow, ref: ModelRef) => void;
}) {
  const m = p.row.primary;
  const ctx = contextOf(m);
  const maxOut = m.caps.maxOutput ?? m.top_provider?.max_completion_tokens ?? undefined;
  const params = m.caps.params ?? null;
  const setDefault = (which: "chat" | "workspace") => {
    updateSettings((s) => ({ ...s, defaultModels: { ...s.defaultModels, [which]: m.ref } }));
    toast.show({ text: `${shortModelName(m.ref, m.name)} is now the default for ${which === "chat" ? "Chat" : "Workspace"}`, tone: "ok" });
  };
  return (
    <div className="mp-det">
      <div className="mp-det-head">
        <ModelBadge providerId={m.providerId} size={24} />
        <div className="mp-det-title">
          <div className="mp-det-name">{m.name}</div>
          <code className="mp-det-ref">{m.ref}</code>
        </div>
        <button type="button" className={`mp-star${p.fav ? " is-on" : ""}`} aria-pressed={p.fav} aria-label={p.fav ? "Remove from favorites" : "Add to favorites"} onClick={() => toggleFavorite(m.ref)}>
          <Icon name={p.fav ? "star-filled" : "star"} size={16} />
        </button>
      </div>
      {p.row.routes.length > 1 && (
        <div className="mp-det-routes">
          <span className="mp-det-label">Route</span>
          {p.row.routes.map((r) => (
            <button key={r.ref} type="button" className={`mp-via${r.ref === m.ref ? " is-on" : ""}`} onClick={() => p.onRoute(p.row, r.ref)} title={r.ref}>
              {providerLabel(p.labels, r.providerId)} · {price(r, "input")}
            </button>
          ))}
        </div>
      )}
      <div className="mp-det-actions">
        <Button variant="primary" size="sm" onClick={() => p.onChoose(m.ref)}>
          {p.action}
        </Button>
        <Button variant="secondary" size="sm" disabled={p.defaults.chat === m.ref} onClick={() => setDefault("chat")}>
          {p.defaults.chat === m.ref ? "Chat default" : "Set as default for Chat"}
        </Button>
        <Button variant="secondary" size="sm" disabled={p.defaults.workspace === m.ref} onClick={() => setDefault("workspace")}>
          {p.defaults.workspace === m.ref ? "Workspace default" : "Set as default for Workspace"}
        </Button>
      </div>
      <dl className="mp-det-facts">
        <dt>Provider</dt>
        <dd>{providerLabel(p.labels, m.providerId)}</dd>
        <dt>Context</dt>
        <dd>{ctx ? `${ctx.toLocaleString()} tokens` : "—"}</dd>
        {maxOut ? (
          <>
            <dt>Max output</dt>
            <dd>{maxOut.toLocaleString()} tokens</dd>
          </>
        ) : null}
        <dt>Price</dt>
        <dd>
          {m.local ? "Local · $0" : m.free ? "Free" : `${perMillion(m.price?.input)} in · ${perMillion(m.price?.output)} out`}
          {m.price?.cacheRead !== undefined ? ` · ${perMillion(m.price.cacheRead)} cached` : ""}
        </dd>
        <dt>Released</dt>
        <dd>{released(m)}</dd>
      </dl>
      <CapsBadges m={m} />
      {m.description && <p className="mp-det-desc">{m.description}</p>}
      {params && params.length > 0 && (
        <div className="mp-det-section">
          <div className="mp-det-label">Supported parameters</div>
          <div className="mp-det-params">{params.join(" · ")}</div>
        </div>
      )}
      {m.providerId === "openrouter" && <EndpointsTable ref_={m.ref} />}
    </div>
  );
}

function EndpointsTable({ ref_ }: { ref_: ModelRef }) {
  const ep = useEndpoints(ref_);
  return (
    <div className="mp-det-section">
      <div className="mp-det-label">OpenRouter endpoints</div>
      {ep.status === "error" && !ep.data ? (
        <InlineError message={`Couldn't load endpoints: ${ep.error ?? ""}`} onRetry={() => void providers.loadEndpoints(ref_, true)} />
      ) : !ep.data ? (
        <Skeleton rows={4} height={20} delayMs={0} />
      ) : !ep.data.length ? (
        <div className="mp-det-params">No endpoints listed.</div>
      ) : (
        <table className="mp-ep">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Context</th>
              <th>$ in/out</th>
              <th>Uptime</th>
              <th>tok/s</th>
            </tr>
          </thead>
          <tbody>
            {ep.data.map((e: Endpoint) => (
              <tr key={`${e.tag}:${e.name}`}>
                <td title={e.name}>
                  {e.provider_name}
                  {e.quantization ? <span className="mp-ep-q"> {e.quantization}</span> : null}
                </td>
                <td>{e.context_length ? fmtTokens(e.context_length) : "—"}</td>
                <td>
                  {perMillion(e.pricing?.prompt !== undefined ? Number(e.pricing.prompt) * 1e6 : undefined).replace("/M", "")}/
                  {perMillion(e.pricing?.completion !== undefined ? Number(e.pricing.completion) * 1e6 : undefined).replace("/M", "")}
                </td>
                <td>{e.uptime_last_30m !== null && e.uptime_last_30m !== undefined ? `${Math.round(e.uptime_last_30m)}%` : "—"}</td>
                <td>{e.throughput_last_30m ? Math.round(e.throughput_last_30m) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
