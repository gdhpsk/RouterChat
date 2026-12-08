// Escalation clamps for remote devices (SPEC §3.4 "Remote clamps", §4.9). Pure.
// Applied AFTER defaults are resolved (assistant, project, workspace, settings): a device without
// allowEscalation never ends up with Full access or computer use, whatever the defaults say.
import type { AgentMode, ChatTools } from "../core/types";

export interface EscalationCaps {
  allowEscalation: boolean;
}

/** The fields a clamp may change. */
export interface Clampable {
  agentMode?: AgentMode;
  tools: ChatTools;
}

/** true when the conversation exceeds what a device with these caps may run. */
export function needsClamp(c: Clampable, caps: EscalationCaps): boolean {
  if (caps.allowEscalation) return false;
  return c.agentMode === "full" || !!c.tools?.computer;
}

/** `agentMode` full → ask, `tools.computer` → false for a device without allowEscalation. Returns `c` itself when nothing changes. */
export function clampForDevice<T extends Clampable>(c: T, caps: EscalationCaps): T {
  if (!needsClamp(c, caps)) return c;
  const next: T = { ...c };
  if (next.agentMode === "full") next.agentMode = "ask";
  if (next.tools?.computer) next.tools = { ...next.tools, computer: false };
  return next;
}

/** Plan approval from a device: "approve-auto" means Auto-edit, which exceeds Ask, so it needs allowEscalation. */
export function planApprovalMode(decision: "approve-ask" | "approve-auto", caps: EscalationCaps): "ask" | "auto-edit" {
  if (decision === "approve-auto" && caps.allowEscalation) return "auto-edit";
  return "ask";
}

/** Can a device set this agent mode directly (conv.update / chat.new)? */
export function modeAllowed(mode: AgentMode, caps: EscalationCaps): boolean {
  return mode !== "full" || caps.allowEscalation;
}
