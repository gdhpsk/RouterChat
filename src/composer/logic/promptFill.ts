// Prompt-template fill form state machine (pure). Built-in variables ({{date}}, {{clipboard}}, {{selection}})
// are resolved when the form opens; the user fills the remaining ones (Tab / Shift+Tab move, Enter inserts).
import type { TemplateVar } from "../../core/templates";
import { fillTemplate, parseTemplate } from "../../core/templates";

export interface FillField {
  name: string;
  value: string;
  options?: string[];
  placeholder?: string;
}

export interface FillState {
  templateId: string | null;
  body: string;
  fields: FillField[];
  /** values of built-in variables, resolved at open */
  builtins: Record<string, string>;
  /** focused field */
  index: number;
}

export interface FillContext {
  clipboard?: string;
  /** window.getSelection() captured when the form opened */
  selection?: string;
  /** YYYY-MM-DD; defaults inside fillTemplate */
  date?: string;
}

export type FillStart = { kind: "form"; state: FillState } | { kind: "done"; text: string };

/** Opens the form, or returns the final text right away when the template has nothing to fill. */
export function startFill(body: string, ctx: FillContext = {}, templateId: string | null = null): FillStart {
  const vars: TemplateVar[] = parseTemplate(body);
  const builtins: Record<string, string> = {};
  const fields: FillField[] = [];
  for (const v of vars) {
    if (v.builtin) {
      const val = v.builtin === "clipboard" ? ctx.clipboard : v.builtin === "selection" ? ctx.selection : ctx.date;
      if (val !== undefined) builtins[v.name] = val;
      continue;
    }
    const f: FillField = { name: v.name, value: v.default ?? v.options?.[0] ?? "" };
    if (v.options?.length) f.options = v.options;
    if (v.default) f.placeholder = v.default;
    fields.push(f);
  }
  const state: FillState = { templateId, body, fields, builtins, index: 0 };
  if (!fields.length) return { kind: "done", text: finishFill(state) };
  return { kind: "form", state };
}

export type FillAction =
  | { type: "next" }
  | { type: "prev" }
  | { type: "focus"; index: number }
  | { type: "set"; index: number; value: string };

export function fillReducer(s: FillState, a: FillAction): FillState {
  const n = s.fields.length;
  if (!n) return s;
  switch (a.type) {
    case "next":
      return { ...s, index: (s.index + 1) % n };
    case "prev":
      return { ...s, index: (s.index - 1 + n) % n };
    case "focus":
      return a.index >= 0 && a.index < n && a.index !== s.index ? { ...s, index: a.index } : s;
    case "set": {
      if (a.index < 0 || a.index >= n || s.fields[a.index].value === a.value) return s;
      const fields = s.fields.map((f, i) => (i === a.index ? { ...f, value: a.value } : f));
      return { ...s, fields };
    }
  }
}

/** The filled text (all fields + built-ins substituted). */
export function finishFill(s: FillState): string {
  const values: Record<string, string> = { ...s.builtins };
  for (const f of s.fields) values[f.name] = f.value;
  return fillTemplate(s.body, values);
}
