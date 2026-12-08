// Tune ▸ Providers (OpenRouter only): endpoint table (sort; Pin first / Prefer / Ignore → provider.order / provider.ignore)
// and the routing row (Fallbacks, Data policy, ZDR, Max price…).
import { useMemo, useState } from "react";
import type { Endpoint, ModelRef, ParamState } from "../core/types";
import { fmtTokens, perMillion } from "../core/format";
import { PARAM_BY_KEY } from "../params/schema";
import { providers, useEndpoints } from "../providers";
import { Badge, Button, IconButton, InlineError, Menu, Select, Skeleton, Switch, type MenuItem } from "../ui";
import {
  ENDPOINT_SORTS, endpointRouting, isSet, perM, pinFirst, resetParam, setParam, sortEndpoints, toggleIgnore, togglePrefer, type EndpointSort,
} from "./model";
import { ParamInput, RowShell } from "./ParamControl";

let lastSort: EndpointSort = "price";

function fmtLatency(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  return ms >= 10_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 1000).toFixed(1)}s`;
}

function fmtPct(v: number | null | undefined): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  // OpenRouter reports uptime as a percentage (0–100); tolerate 0–1 fractions
  const pct = v <= 1 ? v * 100 : v;
  return `${pct >= 99.95 ? 100 : pct.toFixed(pct >= 99 ? 1 : 0)}%`;
}

function priceText(e: Endpoint): string {
  const i = perM(e.pricing?.prompt);
  const o = perM(e.pricing?.completion);
  if (i === 0 && o === 0) return "free";
  const short = (n: number | undefined) => perMillion(n).replace(/\/M$/, "").replace(/^\$/, "");
  return `${short(i)}/${short(o)}`;
}

function EndpointRow(p: { e: Endpoint; state: ParamState; update: (fn: (s: ParamState) => ParamState) => void }): JSX.Element {
  const { e } = p;
  const r = endpointRouting(p.state, e.tag);
  const items: MenuItem[] = [
    { id: "pin", label: r.pinned ? "Unpin" : "Pin first", hint: "Try this provider first", icon: "pin", onSelect: () => p.update((s) => pinFirst(s, e.tag)) },
    {
      id: "prefer",
      label: r.position >= 0 && !r.pinned ? `Remove from preferred (#${r.position + 1})` : "Prefer",
      hint: "Add to the provider order",
      icon: "star",
      onSelect: () => p.update((s) => togglePrefer(s, e.tag)),
    },
    { id: "ignore", label: r.ignored ? "Stop ignoring" : "Ignore", hint: "Never route to this provider", icon: "eye-off", danger: !r.ignored, onSelect: () => p.update((s) => toggleIgnore(s, e.tag)) },
  ];
  const degraded = typeof e.status === "number" && e.status < 0;
  const quant = e.quantization && e.quantization !== "unknown" ? e.quantization : null;
  return (
    <div className={`tn-ep-row${r.pinned ? " is-pinned" : ""}${r.ignored ? " is-ignored" : ""}`} role="row" title={e.tag}>
      <span className="tn-ep-name" role="cell">
        <span className="tn-ep-title">
          {r.pinned ? <span className="tn-ep-mark" aria-label="Pinned first">★</span> : r.position > 0 ? <span className="tn-ep-mark">#{r.position + 1}</span> : null}
          {e.provider_name}
        </span>
        <span className="tn-ep-tags">
          {quant && <Badge>{quant}</Badge>}
          {e.service_tier && <Badge tone="accent">{e.service_tier}</Badge>}
          {degraded && <Badge tone="warn">degraded</Badge>}
          {r.ignored && <Badge tone="danger">ignored</Badge>}
        </span>
      </span>
      <span className="tn-ep-num tn-ep-ctx" role="cell">{fmtTokens(e.context_length)}</span>
      <span className="tn-ep-num" role="cell">{priceText(e)}</span>
      <span className="tn-ep-num tn-ep-ttft" role="cell">{fmtLatency(e.latency_last_30m)}</span>
      <span className="tn-ep-num tn-ep-tps" role="cell">{typeof e.throughput_last_30m === "number" ? Math.round(e.throughput_last_30m).toLocaleString() : "—"}</span>
      <span className="tn-ep-num tn-ep-up" role="cell">{fmtPct(e.uptime_last_30m ?? e.uptime_last_1d)}</span>
      <span className="tn-ep-act" role="cell">
        <Menu items={items} placement="bottom-end" trigger={<IconButton icon="more-horizontal" label={`Routing for ${e.provider_name}`} size="xs" />} />
      </span>
    </div>
  );
}

const DATA_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "deny", label: "Deny training" },
  { value: "allow", label: "Allow" },
];

export function ProvidersSection(p: {
  modelRef: ModelRef;
  modelName: string;
  state: ParamState;
  update: (fn: (s: ParamState) => ParamState) => void;
  developer: boolean;
}): JSX.Element {
  const { state, update } = p;
  const eps = useEndpoints(p.modelRef);
  const [sort, setSortState] = useState<EndpointSort>(lastSort);
  const [showPrice, setShowPrice] = useState(() => ["prompt", "completion", "request", "image"].some((k) => isSet(state, `provider.max_price.${k}`)));
  const setSort = (s: EndpointSort) => {
    lastSort = s;
    setSortState(s);
  };
  const sorted = useMemo(() => (eps.data ? sortEndpoints(eps.data, sort) : []), [eps.data, sort]);
  const sortLabel = ENDPOINT_SORTS.find((s) => s.value === sort)?.label ?? sort;
  const sortItems: MenuItem[] = ENDPOINT_SORTS.map((s) => ({ id: s.value, type: "radio", group: "sort", label: `Sort by ${s.label}`, checked: s.value === sort, onSelect: () => setSort(s.value) }));

  const fallbacksOn = !isSet(state, "provider.allow_fallbacks") || state.values["provider.allow_fallbacks"] !== false;
  const dataVal = isSet(state, "provider.data_collection") ? String(state.values["provider.data_collection"]) : "auto";
  const zdrOn = isSet(state, "provider.zdr") && state.values["provider.zdr"] === true;
  const priceKeys = ["provider.max_price.prompt", "provider.max_price.completion", "provider.max_price.request", "provider.max_price.image"];
  const priceSet = priceKeys.filter((k) => isSet(state, k)).length;

  let body: JSX.Element;
  if (eps.status === "error") {
    body = <InlineError message={`Couldn't load providers: ${eps.error ?? "unknown error"}`} onRetry={() => void providers.loadEndpoints(p.modelRef, true)} />;
  } else if (!eps.data) {
    body = <Skeleton rows={4} />;
  } else if (!eps.data.length) {
    body = <div className="tn-muted tn-pad">No provider endpoints are listed for {p.modelName}.</div>;
  } else {
    body = (
      <div className="tn-ep" role="table" aria-label={`Providers serving ${p.modelName}`}>
        <div className="tn-ep-row tn-ep-headrow" role="row">
          <span role="columnheader">Provider</span>
          <span className="tn-ep-num tn-ep-ctx" role="columnheader">Ctx</span>
          <span className="tn-ep-num" role="columnheader" title="USD per million input / output tokens">$in/out</span>
          <span className="tn-ep-num tn-ep-ttft" role="columnheader" title="Time to first token (last 30 min)">TTFT</span>
          <span className="tn-ep-num tn-ep-tps" role="columnheader" title="Tokens per second (last 30 min)">tok/s</span>
          <span className="tn-ep-num tn-ep-up" role="columnheader" title="Uptime (last 30 min)">Up</span>
          <span role="columnheader" aria-label="Actions" />
        </div>
        {sorted.map((e) => (
          <EndpointRow key={`${e.tag}|${e.name}`} e={e} state={state} update={update} />
        ))}
      </div>
    );
  }

  return (
    <div className="tn-providers">
      <div className="tn-ep-bar">
        <span className="tn-muted">
          {eps.data ? `${eps.data.length} serving · ` : ""}
          <Menu items={sortItems} placement="bottom-end" trigger={<button type="button" className="tn-link">sorted by {sortLabel} ▾</button>} />
        </span>
        <span className="tn-grow" />
        <IconButton icon="refresh" label="Reload providers" size="xs" onClick={() => void providers.loadEndpoints(p.modelRef, true)} />
      </div>
      {body}
      <div className="tn-routing">
        <span className="tn-routing-item" title="Use backup providers when the preferred ones are unavailable">
          <span>Fallbacks</span>
          <Switch size="sm" checked={fallbacksOn} ariaLabel="Allow fallbacks" onChange={(v) => update((s) => (v ? resetParam(s, "provider.allow_fallbacks") : setParam(s, "provider.allow_fallbacks", false)))} />
        </span>
        <span className="tn-routing-item" title={PARAM_BY_KEY["provider.data_collection"]?.help}>
          <span>Data policy</span>
          <Select
            size="sm"
            ariaLabel="Data policy"
            value={dataVal}
            options={DATA_OPTIONS}
            onChange={(v) => update((s) => (v === "auto" ? resetParam(s, "provider.data_collection") : setParam(s, "provider.data_collection", v)))}
          />
        </span>
        <span className="tn-routing-item" title={PARAM_BY_KEY["provider.zdr"]?.help}>
          <span>ZDR</span>
          <Switch size="sm" checked={zdrOn} ariaLabel="Zero data retention" onChange={(v) => update((s) => (v ? setParam(s, "provider.zdr", true) : resetParam(s, "provider.zdr")))} />
        </span>
        <Button size="sm" variant="ghost" iconRight={showPrice ? "chevron-down" : "chevron-right"} onClick={() => setShowPrice((x) => !x)} aria-expanded={showPrice}>
          {priceSet ? `Max price (${priceSet})` : "Max price…"}
        </Button>
      </div>
      {showPrice && (
        <div className="tn-maxprice">
          {priceKeys.map((k) => {
            const spec = PARAM_BY_KEY[k];
            if (!spec) return null;
            return (
              <RowShell key={k} id={k} label={spec.label} help={spec.help} set={isSet(state, k)} onReset={() => update((s) => resetParam(s, k))} developer={p.developer} path={spec.path.join(".")}>
                <ParamInput spec={spec} state={state} update={update} options={{ endpoints: eps.data, orProviders: [], models: [] }} />
              </RowShell>
            );
          })}
        </div>
      )}
    </div>
  );
}
