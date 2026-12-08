// Workspace settings sheet (`workspace-settings` slot): name, instructions, default model, default permission and
// connectors for one folder; writes settings.workspaces.
import { useMemo, useState } from "react";
import type { AgentMode, WorkspaceInfo } from "../core/types";
import { folderName } from "../core/format";
import { AGENT_MODES, MODE_INFO } from "../core/toolinfo";
import { useSettings } from "../state/hooks";
import { updateSettings } from "../state/actions";
import { Slot } from "../ui/registry/slots";
import { toast } from "../ui/registry/toastStore";
import { Button, Checkbox, Select, SettingGroup, SettingRow, Sheet, TextArea, TextField } from "../ui";
import { samePath } from "./paths";
import "./workspace.css";

type ConnectorChoice = "default" | "none" | "all" | "custom";

interface Draft {
  name: string;
  instructions: string;
  defaultModel: string | null;
  agentMode: AgentMode | "default";
  connectors: ConnectorChoice;
  selected: string[];
}

function draftOf(w: WorkspaceInfo | undefined, path: string): Draft {
  const c = w?.connectors;
  return {
    name: w?.name ?? folderName(path),
    instructions: w?.instructions ?? "",
    defaultModel: w?.defaultModel ?? null,
    agentMode: w?.defaultAgentMode ?? "default",
    connectors: c === undefined ? "default" : c === "all" ? "all" : c.length === 0 ? "none" : "custom",
    selected: Array.isArray(c) ? c : [],
  };
}

/** Applies a draft to the workspace list (adds the folder when it isn't listed yet). Pure; exported for tests. */
export function applyWorkspaceDraft(list: WorkspaceInfo[], path: string, d: Draft, now: number): WorkspaceInfo[] {
  const existing = list.find((w) => samePath(w.path, path));
  const base: WorkspaceInfo = existing ?? { path, name: folderName(path), lastUsedAt: now };
  const next: WorkspaceInfo = { ...base, name: d.name.trim() || folderName(path) };
  const instructions = d.instructions.trim();
  if (instructions) next.instructions = d.instructions;
  else delete next.instructions;
  if (d.defaultModel) next.defaultModel = d.defaultModel;
  else delete next.defaultModel;
  if (d.agentMode !== "default") next.defaultAgentMode = d.agentMode;
  else delete next.defaultAgentMode;
  if (d.connectors === "default") delete next.connectors;
  else next.connectors = d.connectors === "all" ? "all" : d.connectors === "none" ? [] : d.selected;
  return existing ? list.map((w) => (w === existing ? next : w)) : [...list, next];
}

export function WorkspaceSettingsSheet({ path, onClose }: { path: string; onClose: () => void }): JSX.Element {
  const info = useSettings((s) => s.workspaces.find((w) => samePath(w.path, path)));
  const globalMode = useSettings((s) => s.defaultAgentMode);
  const connectorDefault = useSettings((s) => s.connectorDefaults.workspace);
  const servers = useSettings((s) => s.mcpServers);
  const [d, setD] = useState<Draft>(() => draftOf(info, path));
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));

  const modeOptions = useMemo(
    () => [
      { value: "default" as const, label: `Default (${MODE_INFO[globalMode].label})`, hint: "Settings ▸ Agent" },
      ...AGENT_MODES.map((m) => ({ value: m, label: MODE_INFO[m].label, hint: MODE_INFO[m].hint })),
    ],
    [globalMode],
  );
  const connectorOptions: { value: ConnectorChoice; label: string; hint?: string }[] = [
    { value: "default", label: `Default (${connectorDefault === "all" ? "all connectors" : "none"})`, hint: "Settings ▸ Connectors" },
    { value: "none", label: "None" },
    { value: "all", label: "All enabled connectors" },
    { value: "custom", label: "Selected connectors…", hint: servers.length ? undefined : "No connectors configured" },
  ];

  const save = () => {
    updateSettings((s) => ({ ...s, workspaces: applyWorkspaceDraft(s.workspaces, path, d, Date.now()) }));
    toast.show({ text: "Workspace settings saved", tone: "ok", durationMs: 2500 });
    onClose();
  };

  return (
    <Sheet
      open
      onClose={onClose}
      title="Workspace settings"
      footer={
        <div className="ws-sheet-footer">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save}>
            Save
          </Button>
        </div>
      }
    >
      <div className="ws-settings">
        <p className="ws-mono ws-break ws-muted ws-small">{path}</p>
        <SettingGroup>
          <SettingRow
            label="Name"
            description="Shown in the sidebar and title bar."
            stacked
            control={<TextField value={d.name} onChange={(e) => set("name", e.target.value)} aria-label="Workspace name" placeholder={folderName(path)} />}
          />
          <SettingRow
            label="Instructions"
            description="Added to the agent's system prompt for every session in this folder (after AGENTS.md)."
            stacked
            control={
              <TextArea
                value={d.instructions}
                onChange={(e) => set("instructions", e.target.value)}
                aria-label="Workspace instructions"
                rows={5}
                autoGrow
                maxHeight="40vh"
                placeholder="e.g. Use pnpm. Run the tests before finishing."
              />
            }
          />
          <SettingRow
            label="Default model"
            description="New sessions here start with this model."
            control={
              <Slot
                id="model-chip"
                props={{ convId: null, purpose: "workspace", value: d.defaultModel, onChange: (ref) => set("defaultModel", ref), allowNone: true }}
                fallback={<span className="ws-muted ws-small">{d.defaultModel ?? "Settings default"}</span>}
              />
            }
          />
          <SettingRow
            label="Default permission"
            description={d.agentMode === "default" ? MODE_INFO[globalMode].hint : MODE_INFO[d.agentMode].hint}
            danger={d.agentMode === "full"}
            control={<Select ariaLabel="Default permission" value={d.agentMode} options={modeOptions} onChange={(v) => set("agentMode", v)} width={200} />}
          />
          <SettingRow
            label="Connectors"
            description="MCP servers new sessions in this folder can use."
            control={<Select ariaLabel="Connectors" value={d.connectors} options={connectorOptions} onChange={(v) => set("connectors", v)} width={200} />}
          />
          {d.connectors === "custom" && (
            <div className="ws-settings-connectors" role="group" aria-label="Selected connectors">
              {servers.length === 0 && <span className="ws-muted ws-small">No connectors configured. Add them in Settings ▸ Connectors.</span>}
              {servers.map((srv) => (
                <Checkbox
                  key={srv.id}
                  checked={d.selected.includes(srv.id)}
                  onChange={(v) => set("selected", v ? [...d.selected, srv.id] : d.selected.filter((x) => x !== srv.id))}
                  label={
                    <>
                      {srv.name}
                      {!srv.enabled && <span className="ws-muted ws-small"> · disabled</span>}
                    </>
                  }
                />
              ))}
            </div>
          )}
        </SettingGroup>
      </div>
    </Sheet>
  );
}

/** `workspace-settings` slot component. */
export default function WorkspaceSettingsSlot(p: { path: string; onClose: () => void }): JSX.Element {
  return <WorkspaceSettingsSheet path={p.path} onClose={p.onClose} />;
}
