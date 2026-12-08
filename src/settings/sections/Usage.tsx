// Settings ▸ Usage (§2.13, O6): spend today / 7 d / 30 d, daily chart, breakdowns by model, provider and project,
// most expensive chats, CSV export, budget and provider balances. Data: queryUsage() rows (§3.3 usage store).
import { useMemo, useState } from "react";
import type { Settings, UsageRow } from "../../core/types";
import { downloadBlob, fmtTokens, localDay, relativeTime, shortModelName } from "../../core/format";
import { providers, useCatalog } from "../../providers";
import { kvGet, kvSet, queryUsage, setActive, updateSettings } from "../../state/actions";
import { useStore } from "../../state/createStore";
import { useSettings } from "../../state/hooks";
import { convStore, libraryStore } from "../../state/stores";
import { closePage } from "../../state/ui";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { InlineError } from "../../ui/InlineError";
import { NumberField } from "../../ui/NumberField";
import { Segmented } from "../../ui/Segmented";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Skeleton } from "../../ui/Skeleton";
import { SectionHeader, useAsync } from "../common";
import { sectionMeta } from "../entries";
import { addDays, aggregateUsage, firstUsageDay, fmtUsd, monthStart, spendBetween, usageCsv, type UsageBucket } from "../usage/aggregate";
import { BarChart } from "../usage/BarChart";

const SINCE_KEY = "usage:since";
type Range = "7" | "30" | "90" | "all";

function fmtDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}

async function loadUsage(): Promise<{ rows: UsageRow[]; since: string }> {
  const today = localDay();
  const rows = await queryUsage("0000-01-01", "9999-12-31");
  let since = await kvGet<string>(SINCE_KEY).catch(() => undefined);
  if (!since) {
    since = firstUsageDay(rows) ?? today;
    void kvSet(SINCE_KEY, since).catch(() => undefined);
  }
  return { rows, since };
}

function Breakdown(p: { title: string; buckets: UsageBucket[]; label: (key: string) => string; total: number }): JSX.Element {
  const [all, setAll] = useState(false);
  const list = all ? p.buckets : p.buckets.slice(0, 8);
  return (
    <div className="st-breakdown">
      <h3 className="st-breakdown-title">{p.title}</h3>
      {p.buckets.length === 0 ? (
        <div className="st-hint">Nothing in this period.</div>
      ) : (
        <table className="st-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col" className="st-num">Requests</th>
              <th scope="col" className="st-num">Tokens</th>
              <th scope="col" className="st-num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {list.map((b) => (
              <tr key={b.key}>
                <th scope="row" className="st-ellipsis" title={b.key || undefined}>
                  <span className="st-share" style={{ width: `${p.total > 0 ? Math.max(2, (b.cost / p.total) * 100) : 0}%` }} aria-hidden="true" />
                  <span className="st-share-label">{p.label(b.key)}</span>
                </th>
                <td className="st-num">{b.requests.toLocaleString()}</td>
                <td className="st-num">{fmtTokens(b.promptTokens + b.completionTokens)}</td>
                <td className="st-num">{fmtUsd(b.cost, b.estimated)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {p.buckets.length > 8 && (
        <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)}>
          {all ? "Show fewer" : `Show all ${p.buckets.length}`}
        </Button>
      )}
    </div>
  );
}

function BudgetRows({ rows, today }: { rows: UsageRow[]; today: string }): JSX.Element {
  const budget = useSettings((s) => s.budget);
  const set = (patch: Partial<Settings["budget"]>) => updateSettings((s) => ({ ...s, budget: { ...s.budget, ...patch } }));
  const day = spendBetween(rows, today, today).cost;
  const month = spendBetween(rows, monthStart(today), today).cost;
  const meter = (spent: number, cap: number | null) =>
    cap && cap > 0 ? (
      <span className={`st-meter${spent >= cap ? " is-over" : spent >= cap * 0.8 ? " is-near" : ""}`} role="meter" aria-valuemin={0} aria-valuemax={cap} aria-valuenow={spent} aria-label="Spent of budget">
        <span className="st-meter-fill" style={{ width: `${Math.min(100, (spent / cap) * 100)}%` }} />
      </span>
    ) : null;
  return (
    <SettingGroup title="Budget" description="Checked before every model call. Local models are free and never blocked.">
      <SettingRow
        id="usage-budget"
        label="Daily limit"
        description={budget.dailyUsd ? `${fmtUsd(day)} of ${fmtUsd(budget.dailyUsd)} spent today` : "No daily limit"}
        control={
          <span className="st-inline">
            {meter(day, budget.dailyUsd)}
            <span className="st-unit">$</span>
            <NumberField ariaLabel="Daily limit in US dollars" size="sm" min={0} step={1} placeholder="None" value={budget.dailyUsd} onChange={(v) => set({ dailyUsd: v && v > 0 ? v : null })} />
          </span>
        }
      />
      <SettingRow
        id="usage-budget-monthly"
        label="Monthly limit"
        description={budget.monthlyUsd ? `${fmtUsd(month)} of ${fmtUsd(budget.monthlyUsd)} spent this month` : "No monthly limit"}
        control={
          <span className="st-inline">
            {meter(month, budget.monthlyUsd)}
            <span className="st-unit">$</span>
            <NumberField ariaLabel="Monthly limit in US dollars" size="sm" min={0} step={5} placeholder="None" value={budget.monthlyUsd} onChange={(v) => set({ monthlyUsd: v && v > 0 ? v : null })} />
          </span>
        }
      />
      <SettingRow
        id="usage-budget-action"
        label="When a limit is reached"
        description={budget.action === "block" ? "New requests to paid models are blocked until the next day or month." : "You see a warning; requests still go through."}
        control={
          <Segmented<Settings["budget"]["action"]>
            ariaLabel="When a limit is reached"
            size="sm"
            value={budget.action}
            onChange={(v) => set({ action: v })}
            options={[
              { value: "warn", label: "Warn" },
              { value: "block", label: "Block" },
            ]}
          />
        }
      />
    </SettingGroup>
  );
}

function Balances(): JSX.Element {
  const configs = useSettings((s) => s.providers);
  const accounts = useCatalog((s) => s.accounts);
  const [loading, setLoading] = useState(false);
  const withAccount = configs.filter((c) => c.enabled && providers.getProviderDef(c.kind)?.account && providers.providerHasKey(c.id) === true);
  const refresh = async () => {
    setLoading(true);
    // failures just omit the balance (§2.15b)
    await Promise.allSettled(withAccount.map((c) => providers.account(c.id)));
    setLoading(false);
  };
  return (
    <SettingGroup title="Provider balances">
      <div data-anchor="usage-balances" className="st-anchor st-pad">
        {withAccount.length === 0 ? (
          <div className="st-hint">No connected provider reports a balance.</div>
        ) : (
          <ul className="st-list">
            {withAccount.map((c) => {
              const a = accounts[c.id];
              return (
                <li key={c.id} className="st-list-row">
                  <span className="st-model-name">{c.label}</span>
                  <span className="st-grow" />
                  <span className="st-muted">
                    {typeof a?.balanceUsd === "number" ? `Balance ${fmtUsd(a.balanceUsd)}` : a?.label ? a.label : "Balance unavailable"}
                    {typeof a?.limitUsd === "number" ? ` · Limit ${fmtUsd(a.limitUsd)}` : ""}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {withAccount.length > 0 && (
          <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={() => void refresh()}>
            Refresh balances
          </Button>
        )}
      </div>
    </SettingGroup>
  );
}

function ExpensiveChats(): JSX.Element {
  const top = useStore(
    convStore,
    (s) =>
      Object.values(s.byId)
        .filter((c) => !c.incognito && c.totalCost > 0)
        .sort((a, b) => b.totalCost - a.totalCost)
        .slice(0, 10),
    (a, b) => a.length === b.length && a.every((c, i) => c === b[i]),
  );
  return (
    <SettingGroup title="Most expensive chats">
      <div data-anchor="usage-chats" className="st-anchor st-pad">
        {top.length === 0 ? (
          <div className="st-hint">No chats with a recorded cost yet.</div>
        ) : (
          <ul className="st-list">
            {top.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className="st-list-row st-list-button"
                  onClick={() => {
                    void setActive(c.id);
                    closePage();
                  }}
                >
                  <span className="st-model-text">
                    <span className="st-model-name">{c.title || "Untitled"}</span>
                    <span className="st-muted">
                      {c.mode === "workspace" ? "Workspace" : "Chat"} · {relativeTime(c.updatedAt)} · {fmtTokens(c.totalTokens)} tokens
                    </span>
                  </span>
                  <span className="st-grow" />
                  <span className="st-cost">{fmtUsd(c.totalCost)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </SettingGroup>
  );
}

export default function UsageSection(): JSX.Element {
  const meta = sectionMeta("usage")!;
  const data = useAsync(loadUsage);
  const [range, setRange] = useState<Range>("30");
  const configs = useSettings((s) => s.providers);
  const projects = useStore(libraryStore, (s) => s.projects);
  const now = localDay();

  const rows = data.data?.rows ?? [];
  const since = data.data?.since ?? now;
  const chart = useMemo(() => aggregateUsage(rows, addDays(now, -29), now), [rows, now]);
  const from = range === "all" ? (firstUsageDay(rows) ?? now) : addDays(now, -(Number(range) - 1));
  const agg = useMemo(() => aggregateUsage(rows, from, now), [rows, from, now]);
  const sums = useMemo(
    () => ({
      today: spendBetween(rows, now, now),
      week: spendBetween(rows, addDays(now, -6), now),
      month30: spendBetween(rows, addDays(now, -29), now),
    }),
    [rows, now],
  );

  const providerLabel = (id: string) => configs.find((c) => c.id === id)?.label ?? id;
  const modelLabel = (ref: string) => providers.getModel(ref)?.name ?? shortModelName(ref);
  const projectLabel = (id: string) => (id ? projects[id]?.name ?? "Deleted project" : "No project");

  const exportCsv = () => {
    const csv = usageCsv(rows, (id) => projects[id]?.name);
    downloadBlob(`routerchat-usage-${now}.csv`, new Blob(["﻿", csv], { type: "text/csv;charset=utf-8" }));
  };

  return (
    <div className="st-section">
      <SectionHeader
        title={meta.title}
        description={data.status === "ready" ? `Tracking started on ${fmtDay(since)}. Costs marked ~ are estimates.` : meta.description}
        actions={
          <Button size="sm" icon="download" disabled={!rows.length} onClick={exportCsv} data-anchor="usage-csv">
            Export CSV
          </Button>
        }
      />

      {data.status === "loading" && !data.data && <Skeleton rows={6} />}
      {data.status === "error" && <InlineError message={`Couldn't load usage: ${data.error}`} onRetry={data.reload} />}

      {data.status !== "error" && data.data && (
        <>
          <div className="st-stats" data-anchor="usage-summary">
            <div className="st-stat">
              <span className="st-stat-label">Today</span>
              <span className="st-stat-value">{fmtUsd(sums.today.cost, sums.today.estimated)}</span>
            </div>
            <div className="st-stat">
              <span className="st-stat-label">Last 7 days</span>
              <span className="st-stat-value">{fmtUsd(sums.week.cost, sums.week.estimated)}</span>
            </div>
            <div className="st-stat">
              <span className="st-stat-label">Last 30 days</span>
              <span className="st-stat-value">{fmtUsd(sums.month30.cost, sums.month30.estimated)}</span>
            </div>
          </div>

          {rows.length === 0 ? (
            <EmptyState icon="chart" title="No usage yet" description={`Tracking started on ${fmtDay(since)}. Chats from before v1 have no usage history.`} />
          ) : (
            <>
              <div data-anchor="usage-chart" className="st-anchor">
                <BarChart days={chart.byDay} />
              </div>
              <div className="st-breakdown-head" data-anchor="usage-breakdown">
                <h2 className="st-subtitle">Breakdown</h2>
                <Segmented<Range>
                  ariaLabel="Breakdown period"
                  size="sm"
                  value={range}
                  onChange={setRange}
                  options={[
                    { value: "7", label: "7 days" },
                    { value: "30", label: "30 days" },
                    { value: "90", label: "90 days" },
                    { value: "all", label: "All" },
                  ]}
                />
              </div>
              <div className="st-muted st-pad-b">
                {fmtUsd(agg.total.cost, agg.total.estimated)} · {agg.total.requests.toLocaleString()} requests · {fmtTokens(agg.total.promptTokens)} in / {fmtTokens(agg.total.completionTokens)} out
                {agg.total.cachedTokens ? ` · ${fmtTokens(agg.total.cachedTokens)} cached` : ""}
              </div>
              <div className="st-breakdowns">
                <Breakdown title="By model" buckets={agg.byModel} label={modelLabel} total={agg.total.cost} />
                <Breakdown title="By provider" buckets={agg.byProvider} label={providerLabel} total={agg.total.cost} />
                <Breakdown title="By project" buckets={agg.byProject} label={projectLabel} total={agg.total.cost} />
              </div>
            </>
          )}

          <ExpensiveChats />
          <BudgetRows rows={rows} today={now} />
          <Balances />
        </>
      )}
    </div>
  );
}
