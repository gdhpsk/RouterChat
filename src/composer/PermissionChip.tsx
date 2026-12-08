// Permission chip (§2.6): Plan · divider "Permission" · Read only · Ask first · Auto-edit · Full access.
import { memo } from "react";
import type { AgentMode } from "../core/types";
import { MODE_INFO } from "../core/toolinfo";
import { Icon } from "../ui/icons";
import { Menu, type MenuItem } from "../ui/Menu";
import { requestAgentMode } from "./actions";
import { permissionTone } from "./logic/permission";

const HINTS: Record<AgentMode, string> = {
  plan: "Reads and proposes a plan; changes nothing",
  "read-only": "Looks and searches; no edits or commands",
  ask: "Reads freely; asks before edits and commands",
  "auto-edit": "Edits without asking; commands still ask",
  full: "Never asks. Edits files and runs commands",
};

export const PermissionChip = memo(function PermissionChip({ convId, mode }: { convId: string; mode: AgentMode }): JSX.Element {
  const item = (m: AgentMode): MenuItem => ({
    id: m,
    type: "radio",
    group: m === "plan" ? "workflow" : "perm",
    label: MODE_INFO[m].label,
    hint: HINTS[m],
    checked: mode === m,
    danger: m === "full",
    kbd: undefined,
    onSelect: () => requestAgentMode(convId, m),
  });
  const items: MenuItem[] = [
    item("plan"),
    { id: "sep", type: "separator" },
    { id: "hdr", type: "header", label: "Permission" },
    item("read-only"),
    item("ask"),
    item("auto-edit"),
    item("full"),
  ];
  const tone = permissionTone(mode);
  return (
    <Menu
      items={items}
      placement="top-start"
      width={300}
      trigger={
        <button
          type="button"
          className={`cp-chip cp-perm cp-perm--${tone}`}
          title={`${MODE_INFO[mode].label}: ${HINTS[mode]} · Shift+Tab in an empty composer to cycle`}
          data-mode={mode}
        >
          <Icon name={mode === "plan" ? "plan" : mode === "read-only" ? "eye" : mode === "full" ? "unlock" : "shield"} size={14} />
          <span className="cp-chip-label">{MODE_INFO[mode].label}</span>
          <Icon name="chevron-down" size={12} className="cp-chip-caret" />
        </button>
      }
    />
  );
});
