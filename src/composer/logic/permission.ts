// Permission chip rules (pure): Shift+Tab cycle, chip visibility (harness), tones, Full access confirmation.
import type { AgentMode, ChatTools, ConvMode, McpServerConfig, WorkspaceInfo } from "../../core/types";

/** Shift+Tab order. Full access is never part of the cycle (it is chosen from the menu, with a confirm). */
export const PERMISSION_CYCLE: readonly AgentMode[] = ["plan", "read-only", "ask", "auto-edit"];

/** Next mode for Shift+Tab: Plan → Read only → Ask first → Auto-edit → Plan; from Full access back to Plan. */
export function nextPermission(mode: AgentMode | undefined): AgentMode {
  if (mode === "full") return "plan";
  // undefined = the default ("ask first")
  const i = PERMISSION_CYCLE.indexOf(mode ?? "ask");
  return PERMISSION_CYCLE[(Math.max(0, i) + 1) % PERMISSION_CYCLE.length];
}

/** Shift+Tab cycles only in an empty composer (otherwise it moves focus as usual). */
export function canCyclePermission(text: string, attachmentCount: number): boolean {
  return text.length === 0 && attachmentCount === 0;
}

/** Ids of the MCP servers a conversation's `tools.connectors` resolves to: configured AND enabled (connection state is irrelevant). */
export function resolveConnectors(connectors: ChatTools["connectors"] | undefined, servers: readonly McpServerConfig[]): string[] {
  const enabled = servers.filter((s) => s.enabled);
  if (connectors === "all") return enabled.map((s) => s.id);
  if (!Array.isArray(connectors) || !connectors.length) return [];
  return enabled.filter((s) => connectors.includes(s.id)).map((s) => s.id);
}

/** §3.4 rule 5: the agent harness is on in Workspace mode, with computer use, or with ≥ 1 configured+enabled connector. */
export function harnessActive(conv: { mode: ConvMode; tools: ChatTools }, servers: readonly McpServerConfig[]): boolean {
  if (conv.mode === "workspace") return true;
  if (conv.tools.computer) return true;
  return resolveConnectors(conv.tools.connectors, servers).length > 0;
}

/** The permission chip: always in Workspace mode; in Chat mode only when an acting tool (connectors or computer) is on. */
export function showPermissionChip(conv: { mode: ConvMode; tools: ChatTools }, servers: readonly McpServerConfig[]): boolean {
  return harnessActive(conv, servers);
}

export type PermissionTone = "neutral" | "info" | "danger";

/** Plan / Read only / Ask first neutral; Auto-edit info; Full access danger (filled). */
export function permissionTone(mode: AgentMode): PermissionTone {
  if (mode === "auto-edit") return "info";
  if (mode === "full") return "danger";
  return "neutral";
}

/**
 * Whether choosing Full access needs the explanation dialog: once per workspace (unless "Don't ask again" stored
 * `fullAccessConfirmed`), once per chat in Chat mode (`confirmedChats` is the in-memory set for this session).
 */
export function needsFullAccessConfirm(
  conv: { id: string; mode: ConvMode; workspace?: string },
  workspaces: readonly WorkspaceInfo[],
  confirmedChats: ReadonlySet<string>,
): boolean {
  if (conv.mode === "workspace" && conv.workspace) {
    const key = conv.workspace.toLowerCase();
    const info = workspaces.find((w) => w.path.toLowerCase() === key);
    if (info?.fullAccessConfirmed) return false;
    return !confirmedChats.has(`ws:${key}`);
  }
  return !confirmedChats.has(conv.id);
}

/** Key under which a confirmation (without "Don't ask again") is remembered for this session. */
export function fullAccessSessionKey(conv: { id: string; mode: ConvMode; workspace?: string }): string {
  return conv.mode === "workspace" && conv.workspace ? `ws:${conv.workspace.toLowerCase()}` : conv.id;
}

/** Toggle one connector in a conversation's selection ("all" expands to the enabled servers first). */
export function toggleConnector(current: ChatTools["connectors"], id: string, servers: readonly McpServerConfig[]): string[] {
  const list = current === "all" ? servers.filter((s) => s.enabled).map((s) => s.id) : [...(current ?? [])];
  const i = list.indexOf(id);
  if (i >= 0) list.splice(i, 1);
  else list.push(id);
  return list;
}
