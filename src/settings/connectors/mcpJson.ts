// MCP server config helpers for Settings ▸ Connectors (port of legacy mcp.ts parseMcpJson/toMcpJson/MCP_EXAMPLES,
// with v1's per-server approval policy instead of `autoApprove`).
import type { McpApprovalPolicy, McpServerConfig } from "../../core/types";
import { uid } from "../../core/format";

export const APPROVAL_OPTIONS: { value: McpApprovalPolicy; label: string; hint: string }[] = [
  { value: "ask", label: "Ask before running", hint: "Every tool call needs your approval" },
  { value: "read-free", label: "Run read-only tools freely", hint: "Tools the server marks read-only run without asking; others ask" },
  { value: "all-free", label: "Run all freely", hint: "Never ask (Plan and Read only modes still only allow read-only tools)" },
];

export interface McpExample {
  id: "filesystem" | "github" | "browser" | "fetch";
  label: string;
  description: string;
  json: string;
}

export const MCP_EXAMPLES: McpExample[] = [
  {
    id: "filesystem",
    label: "Filesystem",
    description: "Read and write files in a folder you choose",
    json: `{ "mcpServers": { "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\\\Users\\\\you\\\\Documents"] } } }`,
  },
  {
    id: "github",
    label: "GitHub",
    description: "Issues, pull requests and code search (remote server)",
    json: `{ "mcpServers": { "github": { "url": "https://api.githubcopilot.com/mcp/", "headers": { "Authorization": "Bearer YOUR_GITHUB_TOKEN" } } } }`,
  },
  {
    id: "browser",
    label: "Browser",
    description: "Drive a real browser with Playwright",
    json: `{ "mcpServers": { "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp@latest"] } } }`,
  },
  {
    id: "fetch",
    label: "Fetch (Python/uv)",
    description: "Fetch web pages as Markdown",
    json: `{ "mcpServers": { "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] } } }`,
  },
];

type Raw = Record<string, unknown>;

function isObj(v: unknown): v is Raw {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function strRecord(v: unknown): Record<string, string> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (val !== null && val !== undefined && typeof val !== "object") out[k] = String(val);
  return Object.keys(out).length ? out : undefined;
}

function policyOf(raw: Raw): McpApprovalPolicy {
  const a = raw.approval;
  if (a === "ask" || a === "read-free" || a === "all-free") return a;
  return raw.autoApprove === true ? "all-free" : "ask";
}

/**
 * Parses an `mcpServers` config (Claude Desktop / Cursor / VS Code `servers` / `mcp.servers`, an array of servers, or a
 * single server object). Throws with a user-facing message when nothing usable is found.
 */
export function parseMcpJson(text: string, makeId: () => string = uid): McpServerConfig[] {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(`That isn't valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  let map: unknown;
  if (Array.isArray(v)) {
    map = Object.fromEntries(v.filter(isObj).map((x, i) => [typeof x.name === "string" && x.name ? x.name : `server-${i + 1}`, x]));
  } else if (isObj(v)) {
    map = v.mcpServers ?? v.servers ?? v["mcp.servers"] ?? (isObj(v.mcp) ? (v.mcp as Raw).servers : undefined) ?? (v.command || v.url ? { [typeof v.name === "string" ? v.name : "server"]: v } : v);
  }
  if (!isObj(map)) throw new Error("No servers found in that JSON");
  const out: McpServerConfig[] = [];
  for (const [name, raw] of Object.entries(map)) {
    if (!isObj(raw)) continue;
    const urlRaw = raw.url ?? raw.serverUrl ?? raw.httpUrl;
    const url = typeof urlRaw === "string" ? urlRaw.trim() : undefined;
    if (raw.type === "sse")
      throw new Error(`"${name}" uses the legacy SSE transport, which isn't supported; use its Streamable HTTP URL (often ending in /mcp).`);
    const transport: "stdio" | "http" = url ? "http" : "stdio";
    if (transport === "stdio" && (typeof raw.command !== "string" || !raw.command.trim())) throw new Error(`"${name}" has neither "command" nor "url"`);
    const s: McpServerConfig = {
      id: makeId(),
      name: name.trim() || "server",
      enabled: raw.disabled !== true && raw.enabled !== false,
      transport,
      approval: policyOf(raw),
    };
    if (transport === "stdio") {
      s.command = String(raw.command).trim();
      if (Array.isArray(raw.args)) s.args = raw.args.map(String);
      const env = strRecord(raw.env);
      if (env) s.env = env;
      if (typeof raw.cwd === "string" && raw.cwd.trim()) s.cwd = raw.cwd.trim();
    } else {
      s.url = url;
      const headers = strRecord(raw.headers);
      if (headers) s.headers = headers;
    }
    const timeout = Number(raw.timeoutSeconds ?? raw.timeout);
    if (Number.isFinite(timeout) && timeout > 0) s.timeoutSeconds = Math.round(timeout);
    out.push(s);
  }
  if (!out.length) throw new Error("No servers found in that JSON");
  return out;
}

/** Adds parsed servers; a server with the same name (case-insensitive) replaces the existing one but keeps its id. */
export function mergeServers(existing: readonly McpServerConfig[], parsed: readonly McpServerConfig[]): { servers: McpServerConfig[]; added: number; replaced: number } {
  const next = [...existing];
  let added = 0;
  let replaced = 0;
  for (const p of parsed) {
    const i = next.findIndex((s) => s.name.toLowerCase() === p.name.toLowerCase());
    if (i >= 0) {
      next[i] = { ...p, id: next[i].id };
      replaced++;
    } else {
      next.push(p);
      added++;
    }
  }
  return { servers: next, added, replaced };
}

/** Claude-Desktop-style JSON of the configured servers (includes env and headers: the user copies their own config). */
export function toMcpJson(servers: readonly McpServerConfig[]): string {
  return JSON.stringify(
    {
      mcpServers: Object.fromEntries(
        servers.map((s) => [
          s.name,
          s.transport === "http"
            ? { url: s.url, ...(s.headers && Object.keys(s.headers).length ? { headers: s.headers } : {}), ...(s.enabled ? {} : { disabled: true }) }
            : {
                command: s.command,
                args: s.args ?? [],
                ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}),
                ...(s.cwd ? { cwd: s.cwd } : {}),
                ...(s.enabled ? {} : { disabled: true }),
              },
        ]),
      ),
    },
    null,
    2,
  );
}

/** "KEY=value" (env) or "Name: value" (headers) per line */
export function recordToLines(m: Record<string, string> | undefined, sep: "=" | ": "): string {
  return Object.entries(m ?? {})
    .map(([k, v]) => `${k}${sep}${v}`)
    .join("\n");
}

export function linesToRecord(text: string, sep: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(sep);
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (!k) continue;
    out[k] = line.slice(i + 1).trim();
  }
  return out;
}

/** one-line summary: "npx -y @modelcontextprotocol/server-github" or the URL */
export function serverSummary(s: Pick<McpServerConfig, "transport" | "url" | "command" | "args">): string {
  return s.transport === "http" ? s.url ?? "" : [s.command ?? "", ...(s.args ?? [])].filter(Boolean).join(" ");
}

export interface ServerDraft {
  id: string;
  name: string;
  enabled: boolean;
  transport: "stdio" | "http";
  command: string;
  args: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
  approval: McpApprovalPolicy;
  timeoutSeconds: number | null;
}

export function blankDraft(makeId: () => string = uid): ServerDraft {
  return { id: makeId(), name: "", enabled: true, transport: "stdio", command: "", args: "", env: "", cwd: "", url: "", headers: "", approval: "ask", timeoutSeconds: null };
}

export function toDraft(s: McpServerConfig): ServerDraft {
  return {
    id: s.id,
    name: s.name,
    enabled: s.enabled,
    transport: s.transport,
    command: s.command ?? "",
    args: (s.args ?? []).join("\n"),
    env: recordToLines(s.env, "="),
    cwd: s.cwd ?? "",
    url: s.url ?? "",
    headers: recordToLines(s.headers, ": "),
    approval: s.approval,
    timeoutSeconds: s.timeoutSeconds ?? null,
  };
}

/** Validates and converts a form draft. `taken` = lower-case names of the other servers. */
export function fromDraft(d: ServerDraft, taken: readonly string[]): { ok: true; server: McpServerConfig } | { ok: false; error: string } {
  const name = d.name.trim();
  if (!name) return { ok: false, error: "Give the connector a name." };
  if (taken.includes(name.toLowerCase())) return { ok: false, error: `A connector named "${name}" already exists.` };
  if (d.transport === "stdio" && !d.command.trim()) return { ok: false, error: "Enter the command that starts the server (e.g. npx, uvx, node, python)." };
  if (d.transport === "http" && !/^https?:\/\/\S+$/i.test(d.url.trim())) return { ok: false, error: "Enter the server's http(s) URL." };
  const s: McpServerConfig = { id: d.id, name, enabled: d.enabled, transport: d.transport, approval: d.approval };
  if (d.transport === "stdio") {
    s.command = d.command.trim();
    s.args = d.args
      .split(/\r?\n/)
      .map((a) => a.trim())
      .filter(Boolean);
    const env = linesToRecord(d.env, "=");
    if (Object.keys(env).length) s.env = env;
    if (d.cwd.trim()) s.cwd = d.cwd.trim();
  } else {
    s.url = d.url.trim();
    const headers = linesToRecord(d.headers, ":");
    if (Object.keys(headers).length) s.headers = headers;
  }
  if (d.timeoutSeconds && d.timeoutSeconds > 0) s.timeoutSeconds = Math.round(d.timeoutSeconds);
  return { ok: true, server: s };
}
