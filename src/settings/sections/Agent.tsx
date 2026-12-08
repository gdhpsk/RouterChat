// Settings ▸ Agent (§2.13): permission mode, steps, default shell, lifecycle hooks, project instruction files,
// mentions, global instructions, auto-approved command prefixes, screenshot retention and the workspace folder list.
import { useEffect, useMemo, useState } from "react";
import { listShells, type ShellInfo } from "../../core/rust";
import type { AgentMode, ShellKind } from "../../core/types";
import { folderName, relativeTime } from "../../core/format";
import { AGENT_MODES, MODE_INFO } from "../../core/toolinfo";
import { updateSettings } from "../../state/actions";
import { useSettings } from "../../state/hooks";
import { confirm } from "../../state/ui";
import { Button } from "../../ui/Button";
import { Chip } from "../../ui/Chip";
import { IconButton } from "../../ui/IconButton";
import { NumberField } from "../../ui/NumberField";
import { Select, type SelectOption } from "../../ui/Select";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Switch } from "../../ui/Switch";
import { TextArea } from "../../ui/TextArea";
import { TextField } from "../../ui/TextField";
import { SectionHeader, useDraftText } from "../common";
import { sectionMeta } from "../entries";

const KNOWN_SHELL_LABELS: Record<ShellKind, string> = {
  powershell: "Windows PowerShell",
  pwsh: "PowerShell 7 (pwsh)",
  "git-bash": "Git Bash",
  cmd: "Command Prompt",
  wsl: "WSL",
};

export const FALLBACK_AGENT_SHELLS: ShellInfo[] = [
  { id: "powershell", label: "Windows PowerShell", path: "powershell.exe", available: true },
];

function isShellKind(id: string): id is ShellKind {
  return id in KNOWN_SHELL_LABELS;
}

/** Builds Select options from detected shells (only available shells, plus the current value if not yet detected). */
export function shellSelectOptions(shells: readonly ShellInfo[], current?: ShellKind): SelectOption<ShellKind>[] {
  const available = shells.filter((s) => s.available && isShellKind(s.id));
  const list = available.length ? available : FALLBACK_AGENT_SHELLS;
  const opts: SelectOption<ShellKind>[] = list.map((s) => ({ value: s.id as ShellKind, label: s.label }));
  if (current && !opts.some((o) => o.value === current)) {
    opts.push({ value: current, label: KNOWN_SHELL_LABELS[current] ?? current, hint: "Not detected" });
  }
  return opts;
}

const HOOKS_EXAMPLE = `{
  "PreToolUse":  [{ "matcher": "run_command", "command": "node scripts/check.js" }],
  "PostToolUse": [{ "matcher": "edit_file",   "command": "npx prettier --write" }],
  "TurnEnd":     [{ "command": "npm test" }]
}`;

/** normalises a typed command prefix ("  npm   test " → "npm test") */
export function normalizePrefix(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

function CommandAllowEditor(): JSX.Element {
  const list = useSettings((s) => s.commandAllow);
  const [text, setText] = useState("");
  const add = () => {
    const v = normalizePrefix(text);
    if (!v) return;
    if (!list.some((x) => x.toLowerCase() === v.toLowerCase())) updateSettings((s) => ({ ...s, commandAllow: [...s.commandAllow, v] }));
    setText("");
  };
  return (
    <div className="st-stack">
      {list.length > 0 ? (
        <div className="st-chips" aria-label="Auto-approved command prefixes">
          {list.map((c) => (
            <Chip key={c} size="sm" onRemove={() => updateSettings((s) => ({ ...s, commandAllow: s.commandAllow.filter((x) => x !== c) }))} title={`Remove ${c}`}>
              <span className="ui-mono">{c}</span>
            </Chip>
          ))}
        </div>
      ) : (
        <div className="st-hint">None yet. “Always allow” on a command approval adds its first word here.</div>
      )}
      <form
        className="st-inline"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <TextField size="sm" monospace placeholder="npm test" aria-label="Command prefix to allow" value={text} onChange={(e) => setText(e.target.value)} />
        <Button type="submit" size="sm" disabled={!normalizePrefix(text)}>
          Add
        </Button>
      </form>
    </div>
  );
}

function Workspaces(): JSX.Element {
  const list = useSettings((s) => s.workspaces);
  if (!list.length) return <div className="st-hint">No folders yet. Open one with Ctrl+O.</div>;
  const sorted = [...list].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastUsedAt - a.lastUsedAt);
  const remove = (path: string) =>
    updateSettings((s) => ({ ...s, workspaces: s.workspaces.filter((w) => w.path.toLowerCase() !== path.toLowerCase()) }));
  return (
    <div className="st-stack">
      <ul className="st-list" aria-label="Workspace folders">
        {sorted.map((w) => (
          <li key={w.path} className="st-list-row">
            <span className="st-model-text">
              <span className="st-model-name">
                {w.name || folderName(w.path)}
                {w.pinned ? " · pinned" : ""}
              </span>
              <span className="st-model-ref ui-mono" title={w.path}>
                {w.path}
              </span>
            </span>
            <span className="st-grow" />
            <span className="st-muted">{relativeTime(w.lastUsedAt)}</span>
            <IconButton icon="x" size="xs" label={`Forget ${w.name || folderName(w.path)}`} onClick={() => remove(w.path)} />
          </li>
        ))}
      </ul>
      <div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void confirm({
              title: "Forget all folders?",
              message: "The folders and their files stay on disk, and their sessions stay in your history. Only the list and per-folder settings are cleared.",
              confirmLabel: "Forget all",
              danger: true,
            }).then((ok) => ok && updateSettings({ workspaces: [] }));
          }}
        >
          Forget all
        </Button>
      </div>
    </div>
  );
}

export default function AgentSection(): JSX.Element {
  const mode = useSettings((s) => s.defaultAgentMode);
  const steps = useSettings((s) => s.maxAgentSteps);
  const shell = useSettings((s) => s.shell);
  const hooksEnabled = useSettings((s) => s.hooksEnabled !== false);
  const loadMd = useSettings((s) => s.loadProjectInstructions);
  const mentions = useSettings((s) => s.attachMentions);
  const instructions = useSettings((s) => s.agentInstructions);
  const keepFull = useSettings((s) => s.computer.keepFullScreenshots);
  const meta = sectionMeta("agent")!;
  const draft = useDraftText(instructions, (v) => updateSettings({ agentInstructions: v }));
  const [shells, setShells] = useState<ShellInfo[]>(FALLBACK_AGENT_SHELLS);

  useEffect(() => {
    let alive = true;
    void listShells()
      .then((list) => {
        if (alive && list.length) setShells(list);
      })
      .catch(() => {
        /* outside the desktop app */
      });
    return () => {
      alive = false;
    };
  }, []);

  const shellOptions = useMemo(() => shellSelectOptions(shells, shell), [shells, shell]);
  const selectedShell: ShellKind = shell ?? (shellOptions[0]?.value ?? "powershell");

  return (
    <div className="st-section">
      <SectionHeader title={meta.title} description={meta.description} />

      <SettingGroup title="Permissions">
        <SettingRow
          id="agent-mode"
          label="Default permission mode"
          description={`${MODE_INFO[mode].hint}. Each workspace and session can change it (Shift+Tab in the composer).`}
          danger={mode === "full"}
          control={
            <Select<AgentMode>
              ariaLabel="Default permission mode"
              size="sm"
              value={mode}
              onChange={(v) => updateSettings({ defaultAgentMode: v })}
              options={AGENT_MODES.map((m) => ({ value: m, label: MODE_INFO[m].label, hint: MODE_INFO[m].hint }))}
            />
          }
        />
        <SettingRow
          id="agent-allow"
          stacked
          label="Auto-approved commands"
          description="In Ask first, commands that start with one of these run without asking (e.g. “npm test”, “git status”)."
          control={<CommandAllowEditor />}
        />
        <SettingRow
          id="agent-steps"
          label="Max steps per turn"
          description="The agent pauses after this many model calls in one turn and offers Continue."
          control={
            <NumberField ariaLabel="Max steps per turn" size="sm" min={1} max={500} step={5} value={steps} onChange={(v) => updateSettings({ maxAgentSteps: Math.max(1, Math.min(500, v ?? 50)) })} />
          }
        />
        <SettingRow
          id="agent-shell"
          label="Default shell"
          description="Shell used for agent commands and new integrated terminal tabs."
          control={
            <Select<ShellKind>
              ariaLabel="Default shell"
              size="sm"
              value={selectedShell}
              onChange={(v) => updateSettings({ shell: v })}
              options={shellOptions}
            />
          }
        />
      </SettingGroup>

      <SettingGroup title="Lifecycle hooks">
        <SettingRow
          id="agent-hooks"
          label="Run lifecycle hooks"
          description="Run .routerchat/hooks.json hooks on PreToolUse, PostToolUse, and TurnEnd."
          control={
            <Switch
              checked={hooksEnabled}
              onChange={(v) => updateSettings({ hooksEnabled: v })}
              ariaLabel="Run lifecycle hooks"
            />
          }
        />
        <div className="st-pad st-hooks-hint">
          <div className="st-hint">
            Configure workspace hooks in <code className="ui-mono">.routerchat/hooks.json</code> with arrays for <code className="ui-mono">PreToolUse</code>,{" "}
            <code className="ui-mono">PostToolUse</code>, and <code className="ui-mono">TurnEnd</code>. Each rule takes an optional <code className="ui-mono">matcher</code> and a{" "}
            <code className="ui-mono">command</code> (exit code 2 in <code className="ui-mono">PreToolUse</code> blocks the tool).
          </div>
          <pre className="st-code-hint ui-mono">{HOOKS_EXAMPLE}</pre>
        </div>
      </SettingGroup>

      <SettingGroup title="Context">
        <SettingRow
          id="agent-agentsmd"
          label="Load AGENTS.md / CLAUDE.md"
          description="Adds the folder's project instruction files (AGENTS.md, CLAUDE.md, .cursorrules) to the agent's instructions."
          control={<Switch checked={loadMd} onChange={(v) => updateSettings({ loadProjectInstructions: v })} ariaLabel="Load AGENTS.md / CLAUDE.md" />}
        />
        <SettingRow
          id="agent-mentions"
          label="Attach @mentioned files"
          description="Sends the contents of files you @mention along with the message."
          control={<Switch checked={mentions} onChange={(v) => updateSettings({ attachMentions: v })} ariaLabel="Attach @mentioned files" />}
        />
        <SettingRow
          id="agent-instructions"
          stacked
          label="Global agent instructions"
          description="Added to every Workspace agent's system prompt."
          control={
            <TextArea
              autoGrow
              maxHeight="40vh"
              rows={3}
              aria-label="Global agent instructions"
              placeholder="e.g. Always run the tests after changing code. Prefer TypeScript."
              value={draft.value}
              onChange={(e) => draft.onChange(e.target.value)}
              onBlur={draft.onBlur}
            />
          }
        />
        <SettingRow
          id="agent-screens"
          label="Full-res screenshots kept per chat"
          description="Older computer-use screenshots are replaced by small thumbnails to save space."
          control={
            <NumberField
              ariaLabel="Full-resolution screenshots kept per chat"
              size="sm"
              min={1}
              max={500}
              value={keepFull}
              onChange={(v) => updateSettings((s) => ({ ...s, computer: { ...s.computer, keepFullScreenshots: Math.max(1, Math.min(500, v ?? 20)) } }))}
            />
          }
        />
      </SettingGroup>

      <SettingGroup title="Folders">
        <div data-anchor="agent-folders" className="st-anchor st-pad">
          <Workspaces />
        </div>
      </SettingGroup>
    </div>
  );
}
