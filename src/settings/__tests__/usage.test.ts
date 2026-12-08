import { describe, expect, it } from "vitest";
import type { UsageRow } from "../../core/types";
import { addDays, aggregateUsage, csvField, daysBetween, firstUsageDay, fmtCsvCost, fmtUsd, monthStart, niceMax, spendBetween, usageCsv } from "../usage/aggregate";

function row(day: string, ref: string, cost: number, extra: Partial<UsageRow> = {}): UsageRow {
  const providerId = ref.slice(0, ref.indexOf(":"));
  return {
    key: `${day}|${ref}|${extra.projectId ?? ""}`,
    day,
    ref,
    providerId,
    requests: 1,
    promptTokens: 100,
    completionTokens: 50,
    cachedTokens: 0,
    reasoningTokens: 0,
    cost,
    estimated: false,
    ...extra,
  };
}

const rows: UsageRow[] = [
  row("2026-12-01", "openrouter:openai/gpt-5", 0.5, { requests: 3 }),
  row("2026-12-01", "anthropic:claude-sonnet-4-5", 1.25, { projectId: "p1" }),
  row("2026-12-03", "openrouter:openai/gpt-5", 0.25, { projectId: "p1", estimated: true }),
  row("2026-12-05", "ollama:llama3", 0, { requests: 7, promptTokens: 1000 }),
  row("2026-11-20", "openrouter:openai/gpt-5", 9, {}),
];

describe("day arithmetic", () => {
  it("adds days across month, year and DST boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
    expect(addDays("2026-03-29", 1)).toBe("2026-03-30"); // EU DST switch
    expect(daysBetween("2026-12-01", "2026-12-31")).toBe(30);
    expect(monthStart("2026-12-17")).toBe("2026-12-01");
  });
});

describe("aggregateUsage", () => {
  const agg = aggregateUsage(rows, "2026-12-01", "2026-12-07");

  it("totals only rows inside the range", () => {
    expect(agg.total.cost).toBeCloseTo(2.0);
    expect(agg.total.requests).toBe(3 + 1 + 1 + 7);
    expect(agg.total.promptTokens).toBe(100 + 100 + 100 + 1000);
    expect(agg.total.estimated).toBe(true);
  });

  it("zero-fills every day oldest first", () => {
    expect(agg.byDay.map((d) => d.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"]);
    expect(agg.byDay[0].cost).toBeCloseTo(1.75);
    expect(agg.byDay[1].cost).toBe(0);
    expect(agg.byDay[2].estimated).toBe(true);
    expect(agg.byDay[4].tokens).toBe(1050);
  });

  it("groups by model sorted by cost", () => {
    expect(agg.byModel.map((b) => b.key)).toEqual(["anthropic:claude-sonnet-4-5", "openrouter:openai/gpt-5", "ollama:llama3"]);
    expect(agg.byModel[1].cost).toBeCloseTo(0.75);
    expect(agg.byModel[1].requests).toBe(4);
  });

  it("groups by provider", () => {
    expect(agg.byProvider.map((b) => [b.key, Math.round(b.cost * 100)])).toEqual([
      ["anthropic", 125],
      ["openrouter", 75],
      ["ollama", 0],
    ]);
  });

  it("groups by project with '' for no project", () => {
    const p = Object.fromEntries(agg.byProject.map((b) => [b.key, Math.round(b.cost * 100)]));
    expect(p).toEqual({ p1: 150, "": 50 });
  });

  it("spendBetween and firstUsageDay", () => {
    expect(spendBetween(rows, "2026-11-01", "2026-11-30").cost).toBe(9);
    expect(spendBetween(rows, "2026-12-03", "2026-12-03")).toEqual({ cost: 0.25, estimated: true });
    expect(firstUsageDay(rows)).toBe("2026-11-20");
    expect(firstUsageDay([])).toBeNull();
  });
});

describe("CSV export", () => {
  it("writes a header, sorted rows, project names and CRLF", () => {
    const csv = usageCsv(rows, (id) => (id === "p1" ? "Client, Inc." : undefined));
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("day,model,provider,project,requests,prompt_tokens,completion_tokens,cached_tokens,reasoning_tokens,cost_usd,estimated");
    expect(lines[1]).toBe("2026-11-20,openrouter:openai/gpt-5,openrouter,,1,100,50,0,0,9,no");
    expect(lines[2]).toBe('2026-12-01,anthropic:claude-sonnet-4-5,anthropic,"Client, Inc.",1,100,50,0,0,1.25,no');
    expect(lines[4]).toBe('2026-12-03,openrouter:openai/gpt-5,openrouter,"Client, Inc.",1,100,50,0,0,0.25,yes');
    expect(lines[lines.length - 1]).toBe("");
    expect(lines.length).toBe(rows.length + 2);
  });

  it("escapes quotes and neutralises formulas", () => {
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvField("-cmd")).toBe("'-cmd");
    expect(csvField("a\nb")).toBe('"a\nb"');
    expect(csvField(12)).toBe("12");
  });

  it("formats costs without float noise", () => {
    expect(fmtCsvCost(0.1 + 0.2)).toBe("0.3");
    expect(fmtCsvCost(0.0000004)).toBe("0");
    expect(fmtCsvCost(0.0001234)).toBe("0.000123");
    expect(fmtCsvCost(0)).toBe("0");
  });

  it("uses the project id when the name is unknown", () => {
    const csv = usageCsv([row("2026-12-01", "openai:gpt-5", 1, { projectId: "gone" })]);
    expect(csv.split("\r\n")[1]).toContain(",gone,");
  });
});

describe("formatting helpers", () => {
  it("fmtUsd", () => {
    expect(fmtUsd(0)).toBe("$0.00");
    expect(fmtUsd(12.4)).toBe("$12.40");
    expect(fmtUsd(0.05)).toBe("$0.05");
    expect(fmtUsd(0.0012)).toBe("$0.0012");
    expect(fmtUsd(0.0012, true)).toBe("~$0.0012");
    expect(fmtUsd(0.00001)).toBe("<$0.0001");
  });
  it("niceMax", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(0.3)).toBeCloseTo(0.5);
    expect(niceMax(1.7)).toBe(2);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(23)).toBe(25);
  });
});
