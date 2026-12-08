import { describe, expect, it } from "vitest";
import type { ChatMessage, DiffLine } from "../types";
import { childrenOf, deepestLeaf, descendantsOf, isOnPath, pathTo, reparentOnDelete, siblingInfo } from "../tree";
import { capHunks, diffStats, lineDiff, parseUnifiedDiff } from "../diff";
import { fillTemplate, parseTemplate } from "../templates";
import { MODE_INFO, isComputerTool, isLocalTool, isMcpTool, mcpFnName, parseArgs, parseMcpToolName, toolRisk, toolTitle } from "../toolinfo";
import { fmtCost, fmtTokens, folderName, localDay, perMillion, safeFilename, shortModelName, uid } from "../format";
import golden from "./linediff.golden.json";

const msg = (id: string, parentId: string | null, seq: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  convId: "c",
  parentId,
  seq,
  role: seq % 2 ? "assistant" : "user",
  content: id,
  createdAt: seq,
  ...extra,
});

function tree(list: ChatMessage[]): Record<string, ChatMessage> {
  return Object.fromEntries(list.map((m) => [m.id, m]));
}

describe("tree", () => {
  // u1 → a1 → u2 → a2 ; regenerate a2 → a2b (sibling) ; edit-resend u2 → u2b → a3
  const base = tree([msg("u1", null, 0), msg("a1", "u1", 1), msg("u2", "a1", 2), msg("a2", "u2", 3), msg("a2b", "u2", 4), msg("u2b", "a1", 5), msg("a3", "u2b", 6)]);

  it("pathTo walks parents root → leaf", () => {
    expect(pathTo(base, "a2").map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(pathTo(base, "a3").map((m) => m.id)).toEqual(["u1", "a1", "u2b", "a3"]);
    expect(pathTo(base, null)).toEqual([]);
    expect(pathTo(base, "missing")).toEqual([]);
  });

  it("guards against cycles", () => {
    const cyc = tree([msg("x", "y", 0), msg("y", "x", 1)]);
    expect(pathTo(cyc, "x").length).toBe(2);
  });

  it("regenerate creates a sibling under the same parent", () => {
    expect(childrenOf(base, "u2").map((m) => m.id)).toEqual(["a2", "a2b"]);
    expect(siblingInfo(base, "a2b")).toEqual({ index: 1, count: 2, ids: ["a2", "a2b"] });
  });

  it("edit-resend creates a sibling user message", () => {
    expect(childrenOf(base, "a1").map((m) => m.id)).toEqual(["u2", "u2b"]);
  });

  it("deepestLeaf follows the highest-seq child", () => {
    expect(deepestLeaf(base, "u2")).toBe("a2b");
    expect(deepestLeaf(base, "u1")).toBe("a3");
    expect(deepestLeaf(base, "a3")).toBe("a3");
  });

  it("reparentOnDelete moves children to the deleted message's parent", () => {
    const after = reparentOnDelete(base, "u2");
    expect(after.u2).toBeUndefined();
    expect(after.a2.parentId).toBe("a1");
    expect(after.a2b.parentId).toBe("a1");
    expect(base.a2.parentId).toBe("u2"); // input untouched
    expect(childrenOf(after, "a1").map((m) => m.id)).toEqual(["a2", "a2b", "u2b"]);
  });

  it("compaction summary is a new root with root-level versions", () => {
    const t = { ...base, s: msg("s", null, 7, { role: "user", summary: true }) };
    expect(pathTo(t, "s").map((m) => m.id)).toEqual(["s"]);
    expect(childrenOf(t, null).map((m) => m.id)).toEqual(["u1", "s"]);
    expect(siblingInfo(t, "s")).toEqual({ index: 1, count: 2, ids: ["u1", "s"] });
    expect(deepestLeaf(t, "u1")).toBe("a3");
  });

  it("isOnPath and descendantsOf", () => {
    expect(isOnPath(base, "a3", "u2b")).toBe(true);
    expect(isOnPath(base, "a3", "u2")).toBe(false);
    expect(descendantsOf(base, "u2").sort()).toEqual(["a2", "a2b"]);
  });
});

describe("diff", () => {
  it("lineDiff matches the v0.3 implementation (golden outputs)", () => {
    for (const g of golden as { before: string; after: string; context?: number; expected: DiffLine[] }[]) {
      expect(lineDiff(g.before, g.after, g.context ?? 3)).toEqual(g.expected);
    }
  });

  it("diffStats and capHunks", () => {
    const d = lineDiff("a\nb\nc", "a\nx\ny\nc");
    expect(diffStats(d)).toEqual({ added: 2, removed: 1 });
    const big = lineDiff("", Array.from({ length: 1000 }, (_, i) => `l${i}`).join("\n"));
    const capped = capHunks(big, 600);
    expect(capped.length).toBe(600);
    expect(capped[599].type).toBe("gap");
  });

  it("parseUnifiedDiff reads git output", () => {
    const text = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 111..222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,3 @@",
      " keep",
      "-old",
      "+new",
      " tail",
      "@@ -10,2 +10,3 @@ function f() {",
      " x",
      "+y",
      " z",
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const files = parseUnifiedDiff(text);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts", "new.txt"]);
    expect(files[0].added).toBe(2);
    expect(files[0].removed).toBe(1);
    expect(files[0].hunks.filter((h) => h.type === "gap").length).toBe(1);
    expect(files[0].hunks.find((h) => h.type === "del")).toEqual({ type: "del", text: "old", a: 2 });
    expect(files[1].hunks).toEqual([
      { type: "add", text: "hello", b: 1 },
      { type: "add", text: "world", b: 2 },
    ]);
  });
});

describe("templates", () => {
  it("parses every syntax in order, once per name", () => {
    const vars = parseTemplate("Hi {{name}}, lang {{ lang:English }}, tone {{tone|formal|casual}}. {{clipboard}} {{date}} {{selection}} {{name}}");
    expect(vars).toEqual([
      { name: "name" },
      { name: "lang", default: "English" },
      { name: "tone", options: ["formal", "casual"] },
      { name: "clipboard", builtin: "clipboard" },
      { name: "date", builtin: "date" },
      { name: "selection", builtin: "selection" },
    ]);
  });

  it("defaults may contain colons; later occurrences fill a missing default", () => {
    expect(parseTemplate("{{url:http://x:8080}}")).toEqual([{ name: "url", default: "http://x:8080" }]);
    expect(parseTemplate("{{a}} {{a:z}}")).toEqual([{ name: "a", default: "z" }]);
  });

  it("fills values, defaults, first option and builtins", () => {
    const body = "{{name}}|{{lang:English}}|{{tone|formal|casual}}|{{clipboard}}|{{missing}}";
    expect(fillTemplate(body, { name: "Ada", clipboard: "CLIP" })).toBe("Ada|English|formal|CLIP|");
    expect(fillTemplate(body, { name: "Ada", lang: "French", tone: "casual" })).toBe("Ada|French|casual||");
    expect(fillTemplate("{{date}}", {})).toBe(localDay());
    expect(fillTemplate("{{date}}", { date: "tomorrow" })).toBe("tomorrow");
    expect(fillTemplate("{{Name}}", { name: "case" })).toBe("case");
    expect(fillTemplate("no vars {single}", {})).toBe("no vars {single}");
  });
});

describe("toolinfo", () => {
  it("modes include plan", () => {
    expect(MODE_INFO.plan.label).toBe("Plan");
    expect(MODE_INFO.full.risk).toBe("danger");
  });
  it("classifies tools", () => {
    expect(isLocalTool("read_file")).toBe(true);
    expect(isLocalTool("propose_plan")).toBe(true);
    expect(isMcpTool("mcp__gh__x")).toBe(true);
    expect(isComputerTool("computer")).toBe(true);
    expect(parseMcpToolName("mcp__github__create__issue")).toEqual({ server: "github", tool: "create__issue" });
    expect(parseMcpToolName("read_file")).toBeNull();
    expect(mcpFnName("my server", "do.it")).toBe("mcp__my_server__do_it");
    expect(mcpFnName("s", "x".repeat(80)).length).toBe(64);
  });
  it("titles and risks", () => {
    expect(toolTitle("read_file", { path: "src\\a.ts", pages: "1-3" })).toEqual({ verb: "Read", target: "src/a.ts · pages 1-3" });
    expect(toolTitle("run_command", { command: "npm test", background: true })).toEqual({ verb: "Start", target: "npm test" });
    expect(toolTitle("move_path", { from: "a", to: "b" })).toEqual({ verb: "Move", target: "a → b" });
    expect(toolTitle("computer", { action: "left_click", coordinate: [1.4, 2.6] })).toEqual({ verb: "Click", target: "(1, 3)" });
    expect(toolTitle("mcp__github__create_issue", { title: "Bug" })).toEqual({ verb: "create_issue", target: "github · Bug" });
    expect(toolTitle("mcp__github__create_issue", {}, { serverName: "GitHub", toolTitle: "Create issue" })).toEqual({ verb: "Create issue", target: "GitHub" });
    expect(toolRisk("write_file", {})).toBe("write");
    expect(toolRisk("run_command", {})).toBe("exec");
    expect(toolRisk("fetch_url", {})).toBe("network");
    expect(toolRisk("computer", { action: "screenshot" })).toBe("read");
    expect(toolRisk("computer", { action: "type" })).toBe("computer");
    expect(toolRisk("mcp__a__b", {})).toBe("external");
    expect(toolRisk("read_file", {})).toBe("read");
  });
  it("parseArgs", () => {
    expect(parseArgs("")).toEqual({ args: {} });
    expect(parseArgs('{"a":1}')).toEqual({ args: { a: 1 } });
    expect(parseArgs("[1]")).toEqual({ args: {} });
    expect(parseArgs("{oops").error).toMatch(/Invalid JSON/);
  });
});

describe("format", () => {
  it("fmtCost", () => {
    expect(fmtCost(undefined)).toBe("");
    expect(fmtCost(0)).toBe("$0");
    expect(fmtCost(0.012)).toBe("$0.012");
    expect(fmtCost(0.01, true)).toBe("~$0.01");
    expect(fmtCost(0.21)).toBe("$0.21");
    expect(fmtCost(12.4)).toBe("$12.40");
    expect(fmtCost(0.0012)).toBe("$0.0012");
  });
  it("fmtTokens", () => {
    expect(fmtTokens(950)).toBe("950");
    expect(fmtTokens(1200)).toBe("1.2k");
    expect(fmtTokens(3_400_000)).toBe("3.4M");
    expect(fmtTokens(2000)).toBe("2k");
    expect(fmtTokens(null)).toBe("—");
  });
  it("paths, names, prices", () => {
    expect(folderName("C:\\code\\app\\")).toBe("app");
    expect(folderName("/home/u/proj")).toBe("proj");
    expect(shortModelName("openrouter:anthropic/claude-sonnet-4.5")).toBe("claude-sonnet-4.5");
    expect(shortModelName("ollama:llama3.2:3b")).toBe("llama3.2:3b");
    expect(shortModelName("x", "OpenAI: GPT-4o")).toBe("GPT-4o");
    expect(perMillion(3)).toBe("$3/M");
    expect(perMillion(0.15)).toBe("$0.15/M");
    expect(perMillion(0)).toBe("free");
    expect(perMillion(undefined)).toBe("—");
    expect(safeFilename('a/b:c*?"<>|')).toBe("a_b_c_");
    expect(uid()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
