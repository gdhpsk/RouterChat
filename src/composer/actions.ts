// Conversation edits made from the composer (model, permission, tools, think, image mode). All mutations go
// through P01's actions; nothing here renders.
import type { AgentMode, ChatTools, Conversation, ModelRef, ParamState } from "../core/types";
import { touchWorkspace, updateConversation, updateSettings } from "../state/actions";
import { convStore, settingsStore } from "../state/stores";
import { openOverlay } from "../state/ui";
import { createStore } from "../state/createStore";
import { fullAccessConfirmed } from "./bus";
import { fullAccessSessionKey, needsFullAccessConfirm, nextPermission, toggleConnector } from "./logic/permission";
import { writeThink, type ThinkValue } from "./logic/think";
import { writeImageMode, writeImageOption, K_ASPECT, K_SIZE } from "./logic/imageMode";
import { writeAudioReplyMode, writeAudioVoice, writeSpeechParam, writeVideoParam } from "./logic/modality";

export function getConv(convId: string | null | undefined): Conversation | undefined {
  return convId ? convStore.get().byId[convId] : undefined;
}

/** Effective permission mode (unset = settings default). */
export function agentModeOf(c: Pick<Conversation, "agentMode">): AgentMode {
  return c.agentMode ?? settingsStore.get().defaultAgentMode ?? "ask";
}

export function setConversationModel(convId: string, ref: ModelRef): void {
  updateConversation(convId, (c) => (c.model === ref ? c : { ...c, model: ref }));
}

/* ───────────── permission */

/** Pending Full access explanation (rendered by the composer's FullAccessDialog). */
export const fullAccessPrompt = createStore<{ convId: string } | null>(null);

/** Sets the permission mode; Full access shows the first-time confirmation instead (§2.6). */
export function requestAgentMode(convId: string, mode: AgentMode): void {
  const c = getConv(convId);
  if (!c) return;
  if (mode === "full" && agentModeOf(c) !== "full" && needsFullAccessConfirm(c, settingsStore.get().workspaces, fullAccessConfirmed)) {
    fullAccessPrompt.set({ convId });
    return;
  }
  applyAgentMode(convId, mode);
}

export function applyAgentMode(convId: string, mode: AgentMode): void {
  updateConversation(convId, (c) => (c.agentMode === mode ? c : { ...c, agentMode: mode }));
}

/** Confirmation result of the Full access dialog. */
export function confirmFullAccess(convId: string, dontAskAgain: boolean): void {
  const c = getConv(convId);
  fullAccessPrompt.set(null);
  if (!c) return;
  fullAccessConfirmed.add(fullAccessSessionKey(c));
  if (dontAskAgain && c.mode === "workspace" && c.workspace) {
    const key = c.workspace.toLowerCase();
    if (!settingsStore.get().workspaces.some((w) => w.path.toLowerCase() === key)) touchWorkspace(c.workspace);
    updateSettings((s) => ({ ...s, workspaces: s.workspaces.map((w) => (w.path.toLowerCase() === key ? { ...w, fullAccessConfirmed: true } : w)) }));
  }
  applyAgentMode(convId, "full");
}

/** Shift+Tab: Plan → Read only → Ask first → Auto-edit → Plan (never Full access). */
export function cyclePermission(convId: string): AgentMode | null {
  const c = getConv(convId);
  if (!c) return null;
  const next = nextPermission(agentModeOf(c));
  applyAgentMode(convId, next);
  return next;
}

/* ───────────── tools */

function patchTools(convId: string, fn: (t: ChatTools) => ChatTools): void {
  updateConversation(convId, (c) => {
    const tools = fn(c.tools);
    return tools === c.tools ? c : { ...c, tools };
  });
}

export function setWeb(convId: string, on: boolean): void {
  patchTools(convId, (t) => (t.web === on ? t : { ...t, web: on }));
}

export function toggleWeb(convId: string): boolean {
  const on = !getConv(convId)?.tools.web;
  setWeb(convId, on);
  return on;
}

export function setComputer(convId: string, on: boolean): void {
  patchTools(convId, (t) => (t.computer === on ? t : { ...t, computer: on }));
}

/** Turning computer use on the first time opens the explainer (P09 renders it and enables the tool). */
export function toggleComputer(convId: string): void {
  const c = getConv(convId);
  if (!c) return;
  if (c.tools.computer) {
    setComputer(convId, false);
    return;
  }
  if (!settingsStore.get().computer.explainerSeen) {
    openOverlay({ kind: "computer-explainer", convId });
    return;
  }
  setComputer(convId, true);
}

export function setConnectors(convId: string, connectors: ChatTools["connectors"]): void {
  patchTools(convId, (t) => ({ ...t, connectors }));
}

export function toggleConnectorFor(convId: string, serverId: string): void {
  const servers = settingsStore.get().mcpServers;
  patchTools(convId, (t) => ({ ...t, connectors: toggleConnector(t.connectors, serverId, servers) }));
}

/* ───────────── params */

function patchParams(convId: string, fn: (p: ParamState) => ParamState): void {
  updateConversation(convId, (c) => ({ ...c, params: fn(c.params ?? { enabled: {}, values: {}, extraBody: "" }) }));
}

export function setThink(convId: string, v: ThinkValue): void {
  patchParams(convId, (p) => writeThink(p, v));
}

export function setImageMode(convId: string, on: boolean): void {
  patchParams(convId, (p) => writeImageMode(p, on));
}

export function setImageOption(convId: string, which: "aspect" | "size", value: string | null): void {
  patchParams(convId, (p) => writeImageOption(p, which === "aspect" ? K_ASPECT : K_SIZE, value));
}

export function setSpeechParam(convId: string, which: "voice" | "format" | "speed", value: string | number | null): void {
  patchParams(convId, (p) => writeSpeechParam(p, which, value));
}

export function setVideoParam(convId: string, which: "duration" | "resolution" | "aspectRatio", value: string | null): void {
  patchParams(convId, (p) => writeVideoParam(p, which, value));
}

export function setAudioReplyMode(convId: string, on: boolean): void {
  patchParams(convId, (p) => writeAudioReplyMode(p, on));
}

export function setAudioVoice(convId: string, voice: string | null): void {
  patchParams(convId, (p) => writeAudioVoice(p, voice));
}
