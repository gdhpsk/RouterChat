// One parameter row: label (help on hover), JSON path (hover / Developer mode), support note, the control, ↺ reset.
// Unset = Auto (not sent); set = accent left rule + reset. No enable checkboxes (ParamState.enabled stays the storage model).
import type { ReactNode } from "react";
import type { ParamState } from "../core/types";
import { fmtTokens } from "../core/format";
import type { ParamSpec } from "../params/schema";
import { toList } from "../params/state";
import { Button, Combo, Icon, IconButton, NumberField, Segmented, Slider, TextArea, TextField, Tooltip } from "../ui";
import { isSet, jsonPath, listOf, optionsFor, partialText, resetParam, routingNote, setList, setParam, valueError, type OptionsContext, type VisibleSpec } from "./model";

export interface ParamRowProps {
  item: VisibleSpec;
  state: ParamState;
  update: (fn: (p: ParamState) => ParamState) => void;
  options: Omit<OptionsContext, "state">;
  developer: boolean;
  /** override of the slider's maximum (max tokens) */
  max?: number;
  /** override of the visible label */
  label?: string;
  endpointsForNotes?: OptionsContext["endpoints"];
}

/** Shared row chrome used by generic params and the Basics' custom controls. */
export function RowShell(p: {
  label: string;
  help?: string;
  path?: string;
  developer?: boolean;
  set: boolean;
  onReset?: () => void;
  note?: ReactNode;
  warn?: ReactNode;
  error?: string | null;
  badge?: ReactNode;
  children: ReactNode;
  id?: string;
}): JSX.Element {
  return (
    <div className={`tn-row${p.set ? " is-set" : ""}`} data-param={p.id}>
      <div className="tn-row-head">
        <span className="tn-row-label">{p.label}</span>
        {p.help && (
          <Tooltip content={<span className="tn-help-tip">{p.help}</span>} side="left">
            <span className="tn-help" tabIndex={0} aria-label={`About ${p.label}`}>
              <Icon name="info" size={12} />
            </span>
          </Tooltip>
        )}
        {p.badge}
        {p.path && <span className={`tn-path${p.developer ? " is-shown" : ""}`}>{p.path}</span>}
        <span className="tn-grow" />
        {p.set && p.onReset && <IconButton icon="undo" label={`Reset ${p.label} to Auto`} size="xs" onClick={p.onReset} />}
      </div>
      <div className="tn-row-control">{p.children}</div>
      {p.warn && <div className="tn-row-warn">{p.warn}</div>}
      {p.note && <div className="tn-row-note">{p.note}</div>}
      {p.error && (
        <div className="tn-row-error" role="alert">
          {p.error}
        </div>
      )}
    </div>
  );
}

function decimalsOf(step: number | undefined): number {
  return (String(step ?? 1).split(".")[1] ?? "").length;
}

function fmtNumber(v: number, spec: ParamSpec): string {
  if (spec.kind === "int") return Math.round(v).toLocaleString();
  const d = Math.min(3, Math.max(decimalsOf(spec.step), 1));
  return v.toFixed(d).replace(/0+$/, "").replace(/\.$/, "");
}

function stringValue(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** The control for a spec (no row chrome). */
export function ParamInput(p: { spec: ParamSpec; state: ParamState; update: ParamRowProps["update"]; options: Omit<OptionsContext, "state">; max?: number }): JSX.Element {
  const { spec, state, update } = p;
  const key = spec.key;
  const set = isSet(state, key);
  const value = state.values[key];
  const setV = (v: unknown) => update((s) => setParam(s, key, v));
  const reset = () => update((s) => resetParam(s, key));

  switch (spec.kind) {
    case "number":
    case "int": {
      const max = p.max ?? spec.max;
      const min = spec.min;
      const num = typeof value === "number" ? value : parseFloat(String(value));
      const cur = set && Number.isFinite(num) ? num : typeof spec.default === "number" ? spec.default : min ?? 0;
      const ranged = min !== undefined && max !== undefined;
      const wide = ranged && max - min > 1000;
      const step = spec.step ?? (spec.kind === "int" ? 1 : 0.01);
      const round = (v: number) => (spec.kind === "int" ? Math.round(v) : Number(v.toFixed(decimalsOf(step))));
      const field = (
        <NumberField
          value={set && Number.isFinite(num) ? num : null}
          onChange={(v) => (v === null ? reset() : setV(round(v)))}
          min={min}
          max={max}
          step={step}
          placeholder="Auto"
          size="sm"
          ariaLabel={spec.label}
        />
      );
      if (!ranged) return <div className="tn-num">{field}</div>;
      return (
        <div className={`tn-num${set ? "" : " is-auto"}`}>
          <Slider
            value={Math.min(max, Math.max(min, cur))}
            onChange={(v) => setV(round(v))}
            min={min}
            max={max}
            step={step}
            ariaLabel={spec.label}
            format={(v) => (set ? (key === "max_tokens" ? `${fmtTokens(v)} / ${fmtTokens(max)}` : fmtNumber(v, spec)) : key === "max_tokens" ? `Auto / ${fmtTokens(max)}` : "Auto")}
          />
          {wide && field}
        </div>
      );
    }
    case "bool": {
      const v: "auto" | "on" | "off" = !set ? "auto" : value === false ? "off" : "on";
      const autoLabel = typeof spec.default === "boolean" && (spec.key === "stream" || spec.key === "usage.include") ? `Auto (${spec.default ? "on" : "off"})` : "Auto";
      return (
        <Segmented<"auto" | "on" | "off">
          size="sm"
          ariaLabel={spec.label}
          value={v}
          onChange={(x) => (x === "auto" ? reset() : setV(x === "on"))}
          options={[
            { value: "auto", label: autoLabel, title: "Not sent: the provider's default applies" },
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
          ]}
        />
      );
    }
    case "select": {
      const opts = optionsFor(spec, { ...p.options, state });
      const cur = set ? stringValue(value) : "";
      return (
        <Combo
          value={cur}
          onChange={(v) => {
            const s = Array.isArray(v) ? v[0] ?? "" : v;
            if (s === "") reset();
            else setV(s);
          }}
          options={opts}
          allowCustom={spec.allowCustom}
          placeholder={`Auto${spec.default !== undefined && spec.default !== "" ? ` · e.g. ${stringValue(spec.default)}` : ""}`}
          size="sm"
          ariaLabel={spec.label}
        />
      );
    }
    case "multiselect":
    case "list": {
      const opts = optionsFor(spec, { ...p.options, state });
      return (
        <Combo
          multiple
          ordered={spec.ordered}
          value={listOf(state, key)}
          onChange={(v) => update((s) => setList(s, key, Array.isArray(v) ? v : toList(v, key === "stop")))}
          options={opts}
          allowCustom={spec.allowCustom}
          placeholder={spec.placeholder ?? "Auto"}
          size="sm"
          ariaLabel={spec.label}
        />
      );
    }
    case "text":
      return (
        <TextField
          size="sm"
          value={set ? stringValue(value) : ""}
          placeholder={spec.placeholder ? `Auto · ${spec.placeholder}` : "Auto"}
          aria-label={spec.label}
          onChange={(e) => (e.target.value === "" ? reset() : setV(e.target.value))}
        />
      );
    case "textarea":
      return (
        <TextArea
          rows={spec.rows ?? 3}
          autoGrow
          maxHeight="16rem"
          value={set ? stringValue(value) : ""}
          placeholder={spec.placeholder ? `Auto · ${spec.placeholder}` : "Auto"}
          aria-label={spec.label}
          onChange={(e) => (e.target.value === "" ? reset() : setV(e.target.value))}
        />
      );
    case "json": {
      const text = set ? stringValue(value) : "";
      const err = set ? valueError(spec, text) : null;
      return (
        <div className="tn-json">
          {spec.templates && spec.templates.length > 0 && (
            <div className="tn-json-templates">
              {spec.templates.map((t) => (
                <Button key={t.label} size="sm" variant="ghost" onClick={() => setV(t.value)}>
                  {t.label}
                </Button>
              ))}
            </div>
          )}
          <TextArea
            monospace
            spellCheck={false}
            rows={Math.min(spec.rows ?? 5, 8)}
            autoGrow
            maxHeight="22rem"
            invalid={!!err}
            value={text}
            placeholder={spec.templates?.length ? "Auto · pick a template or paste JSON" : "Auto · JSON"}
            aria-label={spec.label}
            onChange={(e) => (e.target.value.trim() === "" ? reset() : setV(e.target.value))}
          />
        </div>
      );
    }
  }
}

/** A generic parameter row (Advanced and leftover Basics). */
export function ParamRow(p: ParamRowProps): JSX.Element {
  const { spec, support } = p.item;
  const set = isSet(p.state, spec.key);
  const partial = partialText(support);
  const routing = routingNote(p.state, spec.key, p.endpointsForNotes ?? p.options.endpoints);
  const err = set ? valueError(spec, p.state.values[spec.key]) : null;
  const unsupported = support.level === "no" ? "Not supported by this model — it won't be sent" : null;
  return (
    <RowShell
      id={spec.key}
      label={p.label ?? spec.label}
      help={spec.help}
      path={jsonPath(spec)}
      developer={p.developer}
      set={set}
      onReset={() => p.update((s) => resetParam(s, spec.key))}
      badge={partial ? <span className="tn-partial">{partial}</span> : undefined}
      warn={unsupported ?? routing}
      error={err}
    >
      <ParamInput spec={spec} state={p.state} update={p.update} options={p.options} max={p.max} />
    </RowShell>
  );
}
