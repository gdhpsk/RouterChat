// Daily / monthly spend check before each model call (settings.budget). Spend comes from the usage store once per
// day/month (queryUsage), then is kept current in memory as the engine records usage.
import { localDay } from "../core/format";
import { queryUsage } from "../state/actions";
import { settings, type Runtime } from "./runtime";

export interface BudgetStatus {
  over: boolean;
  which?: "daily" | "monthly";
  spent: number;
  limit: number;
  action: "warn" | "block";
}

interface Cache {
  day: string;
  month: string;
  daySpend: number;
  monthSpend: number;
  loadedAt: number;
}

const RELOAD_MS = 10 * 60_000;

export class Budget {
  private cache: Cache | null = null;
  private loading: Promise<Cache> | null = null;
  private warned = new Set<string>();

  constructor(private rt: Runtime) {}

  private async load(): Promise<Cache> {
    const now = this.rt.now();
    const day = localDay(now);
    const month = day.slice(0, 7);
    const c = this.cache;
    if (c && c.day === day && now - c.loadedAt < RELOAD_MS) return c;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let daySpend = 0;
      let monthSpend = 0;
      try {
        const rows = await queryUsage(`${month}-01`, day);
        for (const r of rows) {
          monthSpend += r.cost || 0;
          if (r.day === day) daySpend += r.cost || 0;
        }
      } catch {
        /* storage unavailable: treat as no spend */
      }
      const next: Cache = { day, month, daySpend, monthSpend, loadedAt: this.rt.now() };
      this.cache = next;
      return next;
    })().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Adds a recorded cost to the in-memory totals (no-op until loaded). */
  addSpend(cost: number | undefined): void {
    if (!cost || !this.cache) return;
    const day = localDay(this.rt.now());
    if (day !== this.cache.day) {
      this.cache = null;
      return;
    }
    this.cache.daySpend += cost;
    this.cache.monthSpend += cost;
  }

  /** null when no limit is configured. */
  async check(): Promise<BudgetStatus | null> {
    const b = settings().budget;
    if (!b || (b.dailyUsd == null && b.monthlyUsd == null)) return null;
    const c = await this.load();
    const action = b.action === "block" ? "block" : "warn";
    if (b.dailyUsd != null && c.daySpend >= b.dailyUsd) return { over: true, which: "daily", spent: c.daySpend, limit: b.dailyUsd, action };
    if (b.monthlyUsd != null && c.monthSpend >= b.monthlyUsd) return { over: true, which: "monthly", spent: c.monthSpend, limit: b.monthlyUsd, action };
    return { over: false, spent: c.daySpend, limit: b.dailyUsd ?? b.monthlyUsd ?? 0, action };
  }

  /** true once per day and limit: the caller shows the warning. */
  shouldWarn(st: BudgetStatus): boolean {
    const key = `${st.which}|${this.cache?.day ?? ""}`;
    if (this.warned.has(key)) return false;
    this.warned.add(key);
    return true;
  }
}

export function budgetText(st: BudgetStatus): string {
  const f = (n: number) => `$${n.toFixed(2)}`;
  return st.which === "monthly" ? `This month's spend ${f(st.spent)} of ${f(st.limit)}` : `Today's spend ${f(st.spent)} of ${f(st.limit)}`;
}
