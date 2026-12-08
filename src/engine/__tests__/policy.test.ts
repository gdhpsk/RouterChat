import { describe, expect, it } from "vitest";
import type { McpServerConfig, McpTool } from "../../core/types";
import { alwaysKeyFor, applyEdits, commandAllowed, isUnsafePrefixCommand, localNeedsApproval, localToolsForMode, normalizeEdits } from "../tools/local";
import { collectMcpTools, formatMcpResult, mcpCanAlways, mcpNeedsApproval, selectedServers, type McpToolRef } from "../tools/mcp";
import { computerNeedsApproval, pruneScreenshots } from "../tools/computer";
import { expandCommand, parseCommandFile } from "../commands";
import { buildTranscript } from "../compact";
import { parseMentions } from "../mentions";
import { cleanTitle } from "../titles";

const server = (approval: McpServerConfig["approval"], enabled = true): McpServerConfig => ({ id: "s", name: "srv", enabled, transport: "stdio", command: "x", approval });
const ref = (approval: McpServerConfig["approval"], readOnly: boolean): McpToolRef => ({
  fn: "mcp__srv__t",
  server: server(approval),
  tool: { name: "t", annotations: readOnly ? { readOnlyHint: true } : {} } as McpTool,
});

describe("local approval policy (§3.4 table)", () => {
  const o = { alwaysAllow: [] as string[], commandAllow: [] as string[] };
  it("ask: edits, deletes, moves, commands and fetches ask; reads don't", () => {
    expect(localNeedsApproval("write_file", {}, "ask", false, o)).toBeTruthy();
    expect(localNeedsApproval("delete_path", {}, "ask", false, o)).toBe("deletes files");
    expect(localNeedsApproval("move_path", {}, "ask", false, o)).toBeTruthy();
    expect(localNeedsApproval("run_command", { command: "ls" }, "ask", false, o)).toBeTruthy();
    expect(localNeedsApproval("fetch_url", { url: "https://x" }, "ask", false, o)).toBeTruthy();
    expect(localNeedsApproval("read_file", {}, "ask", false, o)).toBeNull();
  });
  it("auto-edit: commands and outside paths ask; edits don't", () => {
    expect(localNeedsApproval("write_file", {}, "auto-edit", false, o)).toBeNull();
    expect(localNeedsApproval("run_command", { command: "ls" }, "auto-edit", false, o)).toBeTruthy();
    expect(localNeedsApproval("delete_path", {}, "auto-edit", true, o)).toBeTruthy();
    expect(localNeedsApproval("fetch_url", {}, "auto-edit", false, o)).toBeNull();
  });
  it("full never asks; plan/read-only ask only for outside reads", () => {
    expect(localNeedsApproval("run_command", { command: "rm -rf /" }, "full", true, o)).toBeNull();
    expect(localNeedsApproval("read_file", {}, "plan", true, o)).toBeTruthy();
    expect(localNeedsApproval("read_file", {}, "read-only", false, o)).toBeNull();
  });
  it("tool sets per mode", () => {
    expect(localToolsForMode("plan")).toContain("propose_plan");
    expect(localToolsForMode("plan")).not.toContain("write_file");
    expect(localToolsForMode("read-only")).not.toContain("run_command");
    expect(localToolsForMode("ask")).toContain("run_command");
    expect(localToolsForMode("ask")).not.toContain("propose_plan");
  });
  it("always keys and command prefixes", () => {
    expect(alwaysKeyFor("run_command", { command: "  NPM test" })).toBe("run_command:npm");
    expect(alwaysKeyFor("write_file", {})).toBe("write_file");
    expect(commandAllowed("npm test -- --watch", ["npm test"], [])).toBe(true);
    expect(commandAllowed("npm testing", ["npm test"], [])).toBe(false);
    expect(commandAllowed("npm test && del x", ["npm test"], [])).toBe(false);
    expect(commandAllowed("npm run x", [], ["run_command:npm"])).toBe(true);
    expect(commandAllowed("npm run x | tee log", [], ["run_command:npm"])).toBe(false);
    expect(commandAllowed("anything; really", [], ["run_command"])).toBe(true);
  });
  it("hardens prefix auto-approval against PowerShell scriptblocks, inline/encoded flags and iex", () => {
    const blocked: [string, string[], string[]][] = [
      // PowerShell scriptblocks
      ["powershell { whoami }", ["powershell"], ["run_command:powershell"]],
      ["pwsh -NoProfile { Get-Process }", ["pwsh"], ["run_command:pwsh"]],
      ["Get-ChildItem | ForEach-Object { Remove-Item $_ }", ["Get-ChildItem"], ["run_command:get-childitem"]],
      // Encoded / inline command flags
      ["powershell -enc SQBFAFgA", ["powershell"], ["run_command:powershell"]],
      ["powershell -EncodedCommand SQBFAFgA", ["powershell"], ["run_command:powershell"]],
      ["pwsh -Command Get-ChildItem", ["pwsh"], ["run_command:pwsh"]],
      ["pwsh -c Get-ChildItem", ["pwsh"], ["run_command:pwsh"]],
      ["powershell -c whoami", ["powershell"], ["run_command:powershell"]],
      ["powershell.exe -NoProfile -c dir", ["powershell.exe"], ["run_command:powershell.exe"]],
      // Python / Node inline execution
      ['python -c "import os"', ["python"], ["run_command:python"]],
      ['python3 -c "print(1)"', ["python3"], ["run_command:python3"]],
      ['python3 -u -c "print(1)"', ["python3"], ["run_command:python3"]],
      ['node -e "process.exit(1)"', ["node"], ["run_command:node"]],
      ['node --eval "console.log(1)"', ["node"], ["run_command:node"]],
      ['node --eval=console.log(1)', ["node"], ["run_command:node"]],
      // Git config execution vectors
      ["git -c core.sshCommand=evil fetch", ["git"], ["run_command:git"]],
      ["git --config core.pager=evil log", ["git"], ["run_command:git"]],
      ["git --config=core.pager=evil log", ["git"], ["run_command:git"]],
      // Invoke-Expression / iex
      ["Invoke-Expression $payload", ["Invoke-Expression"], ["run_command:invoke-expression"]],
      ["iex $payload", ["iex"], ["run_command:iex"]],
      ["IEX (New-Object Net.WebClient)", ["iex"], ["run_command:iex"]],
    ];
    for (const [cmd, allow, always] of blocked) {
      expect(isUnsafePrefixCommand(cmd), cmd).toBe(true);
      expect(commandAllowed(cmd, allow, []), `commandAllow: ${cmd}`).toBe(false);
      expect(commandAllowed(cmd, [], always), `alwaysAllow: ${cmd}`).toBe(false);
      expect(localNeedsApproval("run_command", { command: cmd }, "ask", false, { commandAllow: allow, alwaysAllow: always }), `ask: ${cmd}`).toBeTruthy();
      // Full access still runs without prompting
      expect(localNeedsApproval("run_command", { command: cmd }, "full", false, { commandAllow: [], alwaysAllow: [] }), `full: ${cmd}`).toBeNull();
    }

    // Benign commands remain auto-approved by prefix rules
    expect(commandAllowed("python script.py", ["python"], [])).toBe(true);
    expect(commandAllowed("python3 -m pytest", [], ["run_command:python3"])).toBe(true);
    expect(commandAllowed("node index.js", [], ["run_command:node"])).toBe(true);
    expect(commandAllowed("node --experimental-vm-modules test.js", [], ["run_command:node"])).toBe(true);
    expect(commandAllowed("git -C subdir status", ["git"], [])).toBe(true);
    expect(commandAllowed("git commit -m fix", [], ["run_command:git"])).toBe(true);
    expect(commandAllowed("echo prefix", [], ["run_command:echo"])).toBe(true);
  });
  it("edit preview application mirrors edit_file", () => {
    const e = normalizeEdits({ old_string: "a", new_string: "b" });
    expect(applyEdits("xa", e)).toBe("xb");
    expect(applyEdits("aa", e)).toBeNull(); // not unique
    expect(applyEdits("aa", normalizeEdits({ edits: [{ old_string: "a", new_string: "b", replace_all: true }] }))).toBe("bb");
    expect(applyEdits("zz", e)).toBeNull();
  });
});

describe("MCP policy", () => {
  it("ask always asks, even for readOnlyHint tools and in full mode", () => {
    expect(mcpNeedsApproval(ref("ask", true), "ask", [])).toBeTruthy();
    expect(mcpNeedsApproval(ref("ask", true), "full", [])).toBeTruthy();
    expect(mcpNeedsApproval(ref("ask", false), "full", ["mcp__srv__t"])).toBeTruthy();
    expect(mcpCanAlways(ref("ask", false))).toBe(false);
  });
  it("read-free runs readOnlyHint tools only; full skips the rest", () => {
    expect(mcpNeedsApproval(ref("read-free", true), "ask", [])).toBeNull();
    expect(mcpNeedsApproval(ref("read-free", false), "ask", [])).toBeTruthy();
    expect(mcpNeedsApproval(ref("read-free", false), "full", [])).toBeNull();
    expect(mcpNeedsApproval(ref("read-free", false), "ask", ["mcp__srv__t"])).toBeNull();
  });
  it("all-free never asks, but counts as read-free in plan/read-only", () => {
    expect(mcpNeedsApproval(ref("all-free", false), "ask", [])).toBeNull();
    expect(mcpNeedsApproval(ref("all-free", true), "plan", [])).toBeNull();
    expect(mcpNeedsApproval(ref("all-free", false), "read-only", [])).toBeTruthy();
  });
  it("selection and collection", () => {
    const a = { ...server("ask"), id: "a" };
    const b = { ...server("ask", false), id: "b" };
    expect(selectedServers("all", [a, b]).map((s) => s.id)).toEqual(["a"]);
    expect(selectedServers(["b"], [a, b])).toEqual([]);
    expect(selectedServers([], [a])).toEqual([]);
    const tools = collectMcpTools([a], { a: { status: "connected", tools: [{ name: "r", annotations: { readOnlyHint: true } }, { name: "w" }] } }, "plan");
    expect(tools.defs.map((d) => d.name)).toEqual(["mcp__srv__r"]);
    expect(collectMcpTools([a], { a: { status: "connecting", tools: [{ name: "r" }] } }, "ask").defs).toEqual([]);
  });
  it("formats results with images", () => {
    const r = formatMcpResult({ content: [{ type: "text", text: "hi" }, { type: "image", mimeType: "image/png", data: "AAA" }], isError: true });
    expect(r).toEqual({ text: "hi\n[image image/png attached below]", images: ["data:image/png;base64,AAA"], isError: true });
    expect(formatMcpResult({ structuredContent: { a: 1 } }).text).toContain('"a": 1');
  });
});

describe("computer", () => {
  it("observe actions are free; others ask unless full or always-allowed", () => {
    expect(computerNeedsApproval({ action: "screenshot" }, "ask", [])).toBeNull();
    expect(computerNeedsApproval({ action: "left_click", coordinate: [1, 2] }, "ask", [])).toContain("(1, 2)");
    expect(computerNeedsApproval({ action: "type", text: "x" }, "full", [])).toBeNull();
    expect(computerNeedsApproval({ action: "type", text: "x" }, "ask", ["computer"])).toBeNull();
  });
  it("prunes old screenshots from the request", () => {
    const shot = (id: string) => ({ id, convId: "c", parentId: null, seq: 0, role: "tool" as const, content: "s", createdAt: 0, toolName: "computer", toolImages: ["rcblob:x"] });
    const out = pruneScreenshots([shot("1"), shot("2"), shot("3")], 2);
    expect(out.map((m) => !!m.toolImages)).toEqual([false, true, true]);
  });
});

describe("helpers", () => {
  it("user command files", () => {
    const c = parseCommandFile("Fix-Issue.md", "---\ndescription: Fix a GitHub issue\nargument-hint: <number>\n---\nFix issue $ARGUMENTS and add a test.", "workspace", "x");
    expect(c).toMatchObject({ name: "fix-issue", description: "Fix a GitHub issue", argumentHint: "<number>" });
    expect(expandCommand(c!, "42")).toBe("Fix issue 42 and add a test.");
    const d = parseCommandFile("plain.md", "# Explain\nExplain the code.", "global", "y");
    expect(d?.description).toBe("Explain");
    expect(expandCommand(d!, "focus on x")).toBe("# Explain\nExplain the code.\n\nfocus on x");
    expect(parseCommandFile("empty.md", "---\na: b\n---\n", "global", "z")).toBeNull();
  });
  it("transcripts keep the start and the end", () => {
    const msgs = Array.from({ length: 50 }, (_, i) => ({ id: String(i), convId: "c", parentId: null, seq: i, role: "user" as const, content: `message ${i} ${"x".repeat(100)}`, createdAt: 0 }));
    const t = buildTranscript(msgs, 2000);
    expect(t.length).toBeLessThan(2200);
    expect(t).toContain("message 0");
    expect(t).toContain("message 49");
    expect(t).toContain("omitted");
  });
  it("mentions and titles", () => {
    expect(parseMentions("look at @src/a.ts, and @docs/ and @b.md.")).toEqual(["src/a.ts", "b.md"]);
    expect(cleanTitle('"Title: Fixing the build."')).toBe("Fixing the build");
  });
});
