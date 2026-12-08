// MCP: connection manager (port of v0.3 App.tsx 241–310) writing mcpStore, tool collection per conversation,
// the §3.4 approval policy and result formatting (port of v0.3 mcp.ts).
import type { AgentMode, ChatTools, McpServerConfig, McpServerState, McpTool } from "../../core/types";
import { mcpFnName } from "../../core/toolinfo";
import { mcpStore, settingsStore } from "../../state/stores";
import type { ToolDef } from "../../providers/types";
import { errText, type CallFn } from "../runtime";

export interface McpToolRef {
  fn: string;
  server: McpServerConfig;
  tool: McpTool;
}

/** Config fields that matter to the backend (changes trigger a reconnect). */
export function connectKey(s: McpServerConfig): string {
  return JSON.stringify([s.name, s.transport, s.command, s.args, s.env, s.cwd, s.url, s.headers]);
}

export function backendConfig(s: McpServerConfig): Record<string, unknown> {
  return { transport: s.transport, command: s.command ?? null, args: s.args ?? [], env: s.env ?? {}, cwd: s.cwd ?? null, url: s.url ?? null, headers: s.headers ?? {} };
}

function setState(id: string, st: McpServerState | null): void {
  mcpStore.set((s) => {
    const states = { ...s.states };
    if (st) states[id] = st;
    else delete states[id];
    return { states };
  });
}

function patchState(id: string, patch: Partial<McpServerState>): void {
  const cur = mcpStore.get().states[id];
  if (!cur) return;
  setState(id, { ...cur, ...patch });
}

function toolsFrom(v: unknown): McpTool[] {
  return Array.isArray(v) ? (v.filter((t) => t && typeof t === "object" && typeof (t as McpTool).name === "string") as McpTool[]) : [];
}

/** Keeps one connection per enabled server, reconnects when a server's config changes, polls status every 5 s. */
export class McpManager {
  private keys = new Map<string, string>();
  private poll: ReturnType<typeof setInterval> | null = null;
  private unsub: (() => void) | null = null;
  private lastServers: McpServerConfig[] | null = null;

  constructor(private call: CallFn) {}

  start(): void {
    if (this.unsub) return;
    this.unsub = settingsStore.subscribe(() => {
      const servers = settingsStore.get().mcpServers;
      if (servers !== this.lastServers) this.reconcile();
    });
    this.reconcile();
  }

  dispose(): void {
    this.unsub?.();
    this.unsub = null;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  reconcile(): void {
    const servers = settingsStore.get().mcpServers ?? [];
    this.lastServers = servers;
    const want = new Map(servers.filter((s) => s.enabled).map((s) => [s.id, s]));
    for (const id of [...this.keys.keys()]) {
      if (want.has(id)) continue;
      this.keys.delete(id);
      this.call("mcp_disconnect", { name: id }).catch(() => undefined);
      setState(id, null);
    }
    // disabled or removed servers that never connected (e.g. error states left behind)
    for (const id of Object.keys(mcpStore.get().states)) if (!want.has(id) && !this.keys.has(id)) setState(id, null);
    for (const s of want.values()) if (this.keys.get(s.id) !== connectKey(s)) void this.connect(s);
  }

  reconnect(serverId: string): void {
    const s = settingsStore.get().mcpServers.find((x) => x.id === serverId);
    if (s && s.enabled) void this.connect(s);
  }

  logs(serverId: string): Promise<string> {
    return this.call<string>("mcp_logs", { name: serverId }).then((t) => (typeof t === "string" ? t : ""));
  }

  private async connect(s: McpServerConfig): Promise<void> {
    const key = connectKey(s);
    this.keys.set(s.id, key);
    setState(s.id, { status: "connecting", tools: mcpStore.get().states[s.id]?.tools ?? [] });
    try {
      const r = await this.call<{ tools?: unknown; serverInfo?: McpServerState["serverInfo"]; instructions?: string } | null>("mcp_connect", {
        name: s.id,
        config: backendConfig(s),
      });
      if (this.keys.get(s.id) !== key) return; // superseded by a newer config
      const st: McpServerState = { status: "connected", tools: toolsFrom(r?.tools) };
      if (r?.serverInfo) st.serverInfo = r.serverInfo;
      if (typeof r?.instructions === "string" && r.instructions) st.instructions = r.instructions;
      setState(s.id, st);
    } catch (e) {
      if (this.keys.get(s.id) !== key) return;
      setState(s.id, { status: "error", error: errText(e), tools: [] });
    }
    this.ensurePolling();
  }

  private ensurePolling(): void {
    const any = Object.values(mcpStore.get().states).some((s) => s.status === "connected");
    if (any && !this.poll) this.poll = setInterval(() => void this.checkStatus(), 5000);
    if (!any && this.poll) {
      clearInterval(this.poll);
      this.poll = null;
    }
  }

  /** Notices crashed servers and tool-list changes. */
  async checkStatus(): Promise<void> {
    try {
      const list = await this.call<{ name: string; alive: boolean; tools_changed: boolean }[]>("mcp_status");
      for (const st of Array.isArray(list) ? list : []) {
        if (mcpStore.get().states[st.name]?.status !== "connected") continue;
        if (!st.alive) patchState(st.name, { status: "error", error: "The server stopped. Check its logs, then reconnect." });
        else if (st.tools_changed) {
          const tools = await this.call<unknown>("mcp_list_tools", { name: st.name });
          patchState(st.name, { tools: toolsFrom(tools) });
        }
      }
    } catch {
      /* not in the desktop app */
    }
    this.ensurePolling();
  }
}

/* ───────────────────────── selection per conversation */

/** Server configs selected by a conversation's `tools.connectors` that are configured AND enabled (§3.4 rule 5). */
export function selectedServers(connectors: ChatTools["connectors"] | undefined, servers: McpServerConfig[]): McpServerConfig[] {
  const enabled = servers.filter((s) => s.enabled);
  if (connectors === "all") return enabled;
  if (!Array.isArray(connectors) || !connectors.length) return [];
  const ids = new Set(connectors);
  return enabled.filter((s) => ids.has(s.id));
}

/** Tool definitions for the connected selected servers (in Plan / Read-only only readOnlyHint tools). */
export function collectMcpTools(servers: McpServerConfig[], states: Record<string, McpServerState>, mode: AgentMode): { refs: McpToolRef[]; defs: ToolDef[] } {
  const refs: McpToolRef[] = [];
  const used = new Set<string>();
  for (const s of servers) {
    const st = states[s.id];
    if (!s.enabled || st?.status !== "connected") continue;
    for (const t of st.tools) {
      if ((mode === "read-only" || mode === "plan") && !t.annotations?.readOnlyHint) continue;
      let fn = mcpFnName(s.name, t.name);
      if (used.has(fn)) fn = mcpFnName(`${s.name}_${s.id.slice(0, 4)}`, t.name);
      used.add(fn);
      refs.push({ fn, server: s, tool: t });
    }
  }
  const defs: ToolDef[] = refs.map((r) => ({
    name: r.fn,
    description: `[MCP server "${r.server.name}"] ${r.tool.title ?? r.tool.annotations?.title ?? r.tool.name}: ${r.tool.description ?? ""}`.slice(0, 1024),
    parameters: normalizeSchema(r.tool.inputSchema),
  }));
  return { refs, defs };
}

function normalizeSchema(s: unknown): object {
  if (!s || typeof s !== "object" || Array.isArray(s)) return { type: "object", properties: {} };
  const out: Record<string, unknown> = { ...(s as Record<string, unknown>) };
  if (out.type !== "object") out.type = "object";
  if (!out.properties || typeof out.properties !== "object") out.properties = {};
  delete out.$schema;
  return out;
}

/**
 * §3.4 MCP approval: every call follows the server's policy (`ask` = always ask; `read-free` = readOnlyHint tools run
 * without asking; `all-free` = never ask). In plan/read-only, `all-free` is treated as `read-free`. `full` mode skips
 * approval only when the policy is not `ask`. A conversation's always-allow applies only when the policy isn't `ask`.
 */
export function mcpNeedsApproval(ref: McpToolRef, mode: AgentMode, alwaysAllow: string[]): string | null {
  let policy = ref.server.approval ?? "ask";
  if ((mode === "plan" || mode === "read-only") && policy === "all-free") policy = "read-free";
  const reason = `uses "${ref.tool.title ?? ref.tool.annotations?.title ?? ref.tool.name}" from the connector ${ref.server.name}${ref.tool.annotations?.destructiveHint ? " (marked destructive)" : ""}`;
  if (policy === "ask") return reason;
  if (policy === "all-free") return null;
  if (policy === "read-free" && ref.tool.annotations?.readOnlyHint) return null;
  if (mode === "full") return null;
  if (alwaysAllow.includes(ref.fn)) return null;
  return reason;
}

/** "Always allow" is offered for an MCP tool only when the server policy isn't "ask". */
export function mcpCanAlways(ref: McpToolRef): boolean {
  return (ref.server.approval ?? "ask") !== "ask";
}

/** MCP CallToolResult → text + images for the model. */
export function formatMcpResult(r: unknown): { text: string; images: string[]; isError: boolean } {
  const res = (r ?? {}) as { content?: unknown; structuredContent?: unknown; isError?: unknown };
  const parts: string[] = [];
  const images: string[] = [];
  for (const raw of Array.isArray(res.content) ? res.content : []) {
    const c = (raw ?? {}) as Record<string, unknown>;
    switch (c.type) {
      case "text":
        parts.push(String(c.text ?? ""));
        break;
      case "image":
        images.push(`data:${String(c.mimeType ?? "image/png")};base64,${String(c.data ?? "")}`);
        parts.push(`[image ${String(c.mimeType ?? "")} attached below]`);
        break;
      case "audio":
        parts.push(`[audio ${String(c.mimeType ?? "")} returned — not shown]`);
        break;
      case "resource": {
        const rs = (c.resource ?? {}) as Record<string, unknown>;
        if (typeof rs.text === "string") parts.push(`--- resource ${String(rs.uri ?? "")} ---\n${rs.text}`);
        else parts.push(`[binary resource ${String(rs.uri ?? "")} (${String(rs.mimeType ?? "unknown type")})]`);
        break;
      }
      case "resource_link":
        parts.push(`[resource link] ${String(c.name ?? "")} ${String(c.uri ?? "")}${c.description ? ` — ${String(c.description)}` : ""}`);
        break;
      default:
        parts.push(JSON.stringify(c));
    }
  }
  if (res.structuredContent !== undefined && (!parts.length || parts.every((p) => !p.trim()))) parts.push(JSON.stringify(res.structuredContent, null, 2));
  let text = parts.join("\n");
  if (text.length > 60_000) text = text.slice(0, 60_000) + `\n[... truncated, ${text.length} chars total]`;
  return { text: text || "(empty result)", images, isError: !!res.isError };
}

/** MCP servers block of the system prompt (with each server's instructions, ≤ 4000 chars). */
export function mcpPrompt(refs: McpToolRef[], states: Record<string, McpServerState>): string {
  if (!refs.length) return "";
  const servers = [...new Map(refs.map((r) => [r.server.id, r.server])).values()];
  const notes = servers
    .map((x) => {
      const ins = states[x.id]?.instructions?.trim();
      return ins ? `<server name="${x.name}">\n${ins.slice(0, 4000)}\n</server>` : "";
    })
    .filter(Boolean);
  return ["<mcp_servers>", `Tools named mcp__<server>__<tool> come from connected MCP servers: ${servers.map((x) => x.name).join(", ")}.`, ...notes, "</mcp_servers>"].join("\n");
}
