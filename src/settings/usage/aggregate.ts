// Usage aggregation and CSV export (Settings ▸ Usage, §2.13). Pure functions over UsageRow[] (§3.3 `usage` store).
import type { UsageRow } from "../../core/types";

/** "YYYY-MM-DD" + n days (calendar arithmetic in UTC, so DST never skips or repeats a day). */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const t = Date.UTC(y, (m || 1) - 1, d || 1) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** whole days from `a` to `b` (b - a) */
export function daysBetween(a: string, b: string): number {
  const p = (s: string) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, (m || 1) - 1, d || 1);
  };
  return Math.round((p(b) - p(a)) / 86_400_000);
}

/** first day of the month of `day` */
export function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

export interface UsageTotals {
  cost: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  /** any part of the cost was estimated */
  estimated: boolean;
}

export interface UsageBucket extends UsageTotals {
  key: string;
}

export interface DayBucket {
  day: string;
  cost: number;
  requests: number;
  tokens: number;
  estimated: boolean;
}

export interface UsageAggregate {
  from: string;
  to: string;
  total: UsageTotals;
  /** every day in [from, to], zero-filled, oldest first */
  byDay: DayBucket[];
  /** sorted by cost desc, then requests desc */
  byModel: UsageBucket[];
  byProvider: UsageBucket[];
  /** key "" = no project */
  byProject: UsageBucket[];
}

function emptyTotals(): UsageTotals {
  return { cost: 0, requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, estimated: false };
}

function addRow(t: UsageTotals, r: UsageRow): void {
  t.cost += r.cost || 0;
  t.requests += r.requests || 0;
  t.promptTokens += r.promptTokens || 0;
  t.completionTokens += r.completionTokens || 0;
  t.cachedTokens += r.cachedTokens || 0;
  t.reasoningTokens += r.reasoningTokens || 0;
  t.estimated = t.estimated || !!r.estimated;
}

function bucketsOf(map: Map<string, UsageBucket>): UsageBucket[] {
  return [...map.values()].sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.key.localeCompare(b.key));
}

function inRange(day: string, from: string, to: string): boolean {
  return day >= from && day <= to;
}

/** Aggregates rows with `from <= day <= to` (inclusive, "YYYY-MM-DD"). */
export function aggregateUsage(rows: readonly UsageRow[], from: string, to: string): UsageAggregate {
  const total = emptyTotals();
  const days = new Map<string, DayBucket>();
  const n = Math.max(0, daysBetween(from, to));
  for (let i = 0; i <= n; i++) {
    const d = addDays(from, i);
    days.set(d, { day: d, cost: 0, requests: 0, tokens: 0, estimated: false });
  }
  const models = new Map<string, UsageBucket>();
  const providers = new Map<string, UsageBucket>();
  const projects = new Map<string, UsageBucket>();
  const into = (map: Map<string, UsageBucket>, key: string, r: UsageRow) => {
    let b = map.get(key);
    if (!b) {
      b = { key, ...emptyTotals() };
      map.set(key, b);
    }
    addRow(b, r);
  };
  for (const r of rows) {
    if (!inRange(r.day, from, to)) continue;
    addRow(total, r);
    const d = days.get(r.day);
    if (d) {
      d.cost += r.cost || 0;
      d.requests += r.requests || 0;
      d.tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
      d.estimated = d.estimated || !!r.estimated;
    }
    into(models, r.ref, r);
    into(providers, r.providerId || (r.ref.includes(":") ? r.ref.slice(0, r.ref.indexOf(":")) : "openrouter"), r);
    into(projects, r.projectId ?? "", r);
  }
  return { from, to, total, byDay: [...days.values()], byModel: bucketsOf(models), byProvider: bucketsOf(providers), byProject: bucketsOf(projects) };
}

/** Spend over [from, to] (inclusive). */
export function spendBetween(rows: readonly UsageRow[], from: string, to: string): { cost: number; estimated: boolean } {
  let cost = 0;
  let estimated = false;
  for (const r of rows) {
    if (!inRange(r.day, from, to)) continue;
    cost += r.cost || 0;
    estimated = estimated || !!r.estimated;
  }
  return { cost, estimated };
}

/** earliest day with a usage row, or null */
export function firstUsageDay(rows: readonly UsageRow[]): string | null {
  let min: string | null = null;
  for (const r of rows) if (min === null || r.day < min) min = r.day;
  return min;
}

/* ───────────────────────── CSV */

export const USAGE_CSV_HEADER = [
  "day", "model", "provider", "project", "requests", "prompt_tokens", "completion_tokens", "cached_tokens", "reasoning_tokens", "cost_usd", "estimated",
] as const;

/** RFC 4180 field; values that a spreadsheet would run as a formula get a leading apostrophe. */
export function csvField(v: string | number | boolean): string {
  let s = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** cost with at most 6 decimals and no float noise ("0.000123", "12.5") */
export function fmtCsvCost(n: number): string {
  if (!Number.isFinite(n) || n === 0) return "0";
  return String(Math.round(n * 1e6) / 1e6);
}

/**
 * CSV of usage rows, oldest day first, then model. CRLF line ends (Excel on Windows).
 * `projectName` maps project ids to names (unknown ids are written as the id; no project = empty).
 */
export function usageCsv(rows: readonly UsageRow[], projectName: (id: string) => string | undefined = () => undefined): string {
  const sorted = [...rows].sort((a, b) => a.day.localeCompare(b.day) || a.ref.localeCompare(b.ref) || (a.projectId ?? "").localeCompare(b.projectId ?? ""));
  const lines = [USAGE_CSV_HEADER.join(",")];
  for (const r of sorted) {
    const project = r.projectId ? projectName(r.projectId) ?? r.projectId : "";
    lines.push(
      [
        csvField(r.day),
        csvField(r.ref),
        csvField(r.providerId),
        csvField(project),
        csvField(r.requests || 0),
        csvField(r.promptTokens || 0),
        csvField(r.completionTokens || 0),
        csvField(r.cachedTokens || 0),
        csvField(r.reasoningTokens || 0),
        fmtCsvCost(r.cost || 0),
        r.estimated ? "yes" : "no",
      ].join(","),
    );
  }
  return lines.join("\r\n") + "\r\n";
}

/** "$0.00", "$0.0012", "$12.40" — small amounts keep two significant digits */
export function fmtUsd(n: number, estimated = false): string {
  const p = estimated ? "~$" : "$";
  if (!Number.isFinite(n) || n === 0) return `${p}0.00`;
  const abs = Math.abs(n);
  if (abs >= 1) return `${p}${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (abs >= 0.01) return `${p}${n.toFixed(2)}`;
  if (abs < 0.0001) return `<${p}0.0001`;
  return `${p}${n.toPrecision(2).replace(/0+$/, "")}`;
}

/** nice upper bound for a chart axis (1, 2, 5 × 10^k) */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) if (m * base >= v) return m * base;
  return 10 * base;
}
