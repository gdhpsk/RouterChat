import { describe, expect, it } from "vitest";
import type { McpServerConfig } from "../../core/types";
import { blankDraft, fromDraft, linesToRecord, MCP_EXAMPLES, mergeServers, parseMcpJson, serverSummary, toDraft, toMcpJson } from "../connectors/mcpJson";
import { editKeys, isCustomized, overrideFor, withBinding } from "../keyboard/bindings";

let n = 0;
const ids = () => `id${++n}`;

describe("parseMcpJson", () => {
  it("parses Claude Desktop format with stdio and http servers", () => {
    const s = parseMcpJson(
      JSON.stringify({
        mcpServers: {
          fs: { command: "npx", args: ["-y", "pkg", 3], env: { TOKEN: "x", N: 1 } },
          gh: { url: "https://api.example.com/mcp", headers: { Authorization: "Bearer t" }, disabled: true },
          auto: { command: "node", autoApprove: true },
          pol: { command: "node", approval: "read-free", timeout: 30 },
        },
      }),
      ids,
    );
    expect(s.map((x) => x.name)).toEqual(["fs", "gh", "auto", "pol"]);
    expect(s[0]).toMatchObject({ transport: "stdio", command: "npx", args: ["-y", "pkg", "3"], env: { TOKEN: "x", N: "1" }, enabled: true, approval: "ask" });
    expect(s[1]).toMatchObject({ transport: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer t" }, enabled: false });
    expect(s[2].approval).toBe("all-free");
    expect(s[3].approval).toBe("read-free");
    expect(s[3].timeoutSeconds).toBe(30);
  });

  it("accepts VS Code `servers`, arrays and single objects", () => {
    expect(parseMcpJson('{"servers":{"a":{"command":"x"}}}', ids)[0].name).toBe("a");
    expect(parseMcpJson('[{"name":"b","command":"x"},{"command":"y"}]', ids).map((s) => s.name)).toEqual(["b", "server-2"]);
    expect(parseMcpJson('{"name":"c","url":"https://c/mcp"}', ids)[0]).toMatchObject({ name: "c", transport: "http" });
  });

  it("rejects bad input with helpful messages", () => {
    expect(() => parseMcpJson("{nope", ids)).toThrow(/valid JSON/);
    expect(() => parseMcpJson('{"mcpServers":{"x":{"type":"sse","url":"https://x"}}}', ids)).toThrow(/SSE/);
    expect(() => parseMcpJson('{"mcpServers":{"x":{"args":[]}}}', ids)).toThrow(/neither/);
    expect(() => parseMcpJson('{"mcpServers":{}}', ids)).toThrow(/No servers/);
  });

  it("every example parses", () => {
    for (const ex of MCP_EXAMPLES) expect(parseMcpJson(ex.json, ids).length).toBe(1);
  });

  it("merge replaces by name and keeps the id", () => {
    const existing: McpServerConfig[] = [{ id: "keep", name: "GitHub", enabled: true, transport: "stdio", command: "old", approval: "ask" }];
    const parsed = parseMcpJson('{"mcpServers":{"github":{"command":"new"},"other":{"command":"o"}}}', ids);
    const r = mergeServers(existing, parsed);
    expect(r.added).toBe(1);
    expect(r.replaced).toBe(1);
    expect(r.servers[0]).toMatchObject({ id: "keep", command: "new" });
  });

  it("round-trips through toMcpJson", () => {
    const s = parseMcpJson(MCP_EXAMPLES[1].json, ids);
    const again = parseMcpJson(toMcpJson(s), ids);
    expect(again[0]).toMatchObject({ name: s[0].name, url: s[0].url, headers: s[0].headers });
    expect(serverSummary(again[0])).toBe("https://api.githubcopilot.com/mcp/");
  });
});

describe("server form draft", () => {
  it("validates and converts", () => {
    const d = { ...blankDraft(ids), name: "fs", command: " npx ", args: "-y\n pkg \n", env: "A=1\nbad\nB = two=2" };
    const r = fromDraft(d, []);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.server).toMatchObject({ command: "npx", args: ["-y", "pkg"], env: { A: "1", B: "two=2" } });
    expect(fromDraft({ ...d, name: "" }, []).ok).toBe(false);
    expect(fromDraft(d, ["fs"]).ok).toBe(false);
    expect(fromDraft({ ...d, transport: "http", url: "ftp://x" }, []).ok).toBe(false);
  });

  it("toDraft → fromDraft preserves the server", () => {
    const s: McpServerConfig = { id: "x", name: "h", enabled: false, transport: "http", url: "https://h/mcp", headers: { Authorization: "Bearer a:b" }, approval: "read-free", timeoutSeconds: 60 };
    const r = fromDraft(toDraft(s), []);
    expect(r).toEqual({ ok: true, server: s });
    expect(linesToRecord("Authorization: Bearer a:b", ":")).toEqual({ Authorization: "Bearer a:b" });
  });
});

describe("keybinding overrides", () => {
  it("drops the override when keys equal the defaults", () => {
    expect(overrideFor(["Ctrl+K"], ["ctrl+k"])).toBeUndefined();
    expect(overrideFor(["Ctrl+L", "/"], ["/", "Ctrl+L"])).toBeUndefined();
  });
  it("stores null for unbound and string or array otherwise", () => {
    expect(overrideFor(["Ctrl+K"], [])).toBeNull();
    expect(overrideFor([], [])).toBeUndefined();
    expect(overrideFor(["Ctrl+K"], ["Ctrl+J"])).toBe("Ctrl+J");
    expect(overrideFor([], ["Ctrl+J", "Alt+J"])).toEqual(["Ctrl+J", "Alt+J"]);
  });
  it("edits keys by index", () => {
    expect(editKeys(["Ctrl+L", "/"], 1, null)).toEqual(["Ctrl+L"]);
    expect(editKeys(["Ctrl+L"], 1, "Ctrl+Shift+L")).toEqual(["Ctrl+L", "Ctrl+Shift+L"]);
    expect(editKeys(["Ctrl+L"], 0, "Ctrl+L")).toEqual(["Ctrl+L"]);
    expect(editKeys(["Ctrl+L", "Ctrl+J"], 0, "Ctrl+J")).toEqual(["Ctrl+J"]);
  });
  it("withBinding / isCustomized", () => {
    const b = withBinding({}, "a", null);
    expect(isCustomized(b, "a")).toBe(true);
    expect(isCustomized(withBinding(b, "a", undefined), "a")).toBe(false);
  });
});
