// Settings ▸ Keyboard (§2.12, §2.13): every registry command with its effective keys (several per command),
// click-to-record, conflict warnings, per-command and global reset. `external` commands (desktop.quickAsk) edit their
// own setting and are left out of conflict detection.
import { useMemo, useRef, useState } from "react";
import { updateSettings } from "../../state/actions";
import { useSettings } from "../../state/hooks";
import { confirm } from "../../state/ui";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { Icon } from "../../ui/icons";
import { IconButton } from "../../ui/IconButton";
import { KeyRecorder } from "../../ui/KeyRecorder";
import { TextField } from "../../ui/TextField";
import { defaultKeys, getCommand, useCommands, type CommandDef } from "../../ui/registry/commands";
import { commandsBoundTo, findConflicts } from "../../ui/registry/keymap";
import { normalizeAcceleratorString } from "../../ui/registry/accelerator";
import { SectionHeader } from "../common";
import { sectionMeta } from "../entries";
import { editKeys, isCustomized, overrideFor, withBinding, type Bindings } from "../keyboard/bindings";
import { QuickAskRecorder } from "../QuickAskRecorder";

const SECTION_ORDER = ["General", "Conversation", "Composer", "Models", "Workspace", "View", "Library", "Prompts", "Remote", "Settings", "Developer"];

function keysOf(def: CommandDef, b: Bindings): string[] {
  if (Object.prototype.hasOwnProperty.call(b, def.id) && b[def.id] !== undefined) {
    const v = b[def.id];
    if (v === null) return [];
    const out: string[] = [];
    for (const k of Array.isArray(v) ? v : [v]) {
      const n = normalizeAcceleratorString(k);
      if (n && !out.includes(n)) out.push(n);
    }
    return out;
  }
  return defaultKeys(def);
}

function setKeys(def: CommandDef, keys: string[]): void {
  updateSettings((s) => ({ ...s, keybindings: withBinding(s.keybindings, def.id, overrideFor(defaultKeys(def), keys)) }));
}

function CommandRow({ def, bindings }: { def: CommandDef; bindings: Bindings }): JSX.Element {
  const keys = keysOf(def, bindings);
  const [adding, setAdding] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const startAdding = () => {
    setAdding(true);
    // focus the newly mounted auto-recording recorder (last one in the row)
    requestAnimationFrame(() => {
      const btns = rowRef.current?.querySelectorAll<HTMLButtonElement>(".ui-keyrec-btn");
      btns?.[btns.length - 1]?.focus();
    });
  };
  const custom = isCustomized(bindings, def.id);

  if (def.external) {
    return (
      <div className="st-kb-row" data-anchor={`kb-${def.id}`}>
        <div className="st-kb-text">
          <span className="st-kb-title">{def.title}</span>
          <span className="st-muted">Global shortcut, works from any app</span>
        </div>
        <QuickAskRecorder />
      </div>
    );
  }

  const conflictsFor = (k: string) => commandsBoundTo(k, def.id).map((d) => d.title);
  const slots = adding ? [...keys, null] : keys;

  return (
    <div className="st-kb-row" data-anchor={`kb-${def.id}`} ref={rowRef}>
      <div className="st-kb-text">
        <span className="st-kb-title">{def.title}</span>
        {def.slash && <span className="st-muted ui-mono">/{def.slash.name}</span>}
      </div>
      <div className="st-kb-keys">
        {slots.length === 0 && <span className="st-muted">No shortcut</span>}
        {slots.map((k, i) => {
          const isNewSlot = adding && i === slots.length - 1;
          const others = k ? conflictsFor(k) : [];
          return (
            <span key={`${k ?? "new"}-${i}`} className="st-kb-key">
              <KeyRecorder
                value={k}
                autoRecord={isNewSlot}
                onCancel={isNewSlot ? () => setAdding(false) : undefined}
                ariaLabel={`${def.title} shortcut ${i + 1}`}
                onChange={(accel) => {
                  setAdding(false);
                  setKeys(def, editKeys(keys, i, accel));
                }}
              />
              {others.length > 0 && (
                <span className="st-field-warn" role="note">
                  <Icon name="warning" size={12} /> Also {others.join(", ")}
                </span>
              )}
            </span>
          );
        })}
        {!adding && <IconButton icon="plus" size="xs" label={`Add another shortcut for ${def.title}`} onClick={startAdding} />}
        {custom && <IconButton icon="undo" size="xs" label={`Reset ${def.title} to default`} onClick={() => setKeys(def, defaultKeys(def))} />}
      </div>
    </div>
  );
}

export default function KeyboardSection(): JSX.Element {
  const commands = useCommands();
  const bindings = useSettings((s) => s.keybindings);
  const [query, setQuery] = useState("");
  const meta = sectionMeta("keyboard")!;

  const visible = useMemo(() => commands.filter((c) => c.external || !c.hidden || defaultKeys(c).length > 0 || isCustomized(bindings, c.id)), [commands, bindings]);
  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) return visible;
    const words = q.toLowerCase().split(/\s+/);
    return visible.filter((c) => {
      const hay = [c.title, c.id, c.section, keysOf(c, bindings).join(" "), c.slash ? `/${c.slash.name}` : "", ...(c.keywords ?? [])].join(" ").toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [visible, query, bindings]);
  const groups = useMemo(() => {
    const map = new Map<string, CommandDef[]>();
    for (const c of filtered) {
      const list = map.get(c.section) ?? [];
      list.push(c);
      map.set(c.section, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.title.localeCompare(b.title));
    return [...map.entries()].sort((a, b) => SECTION_ORDER.indexOf(a[0]) - SECTION_ORDER.indexOf(b[0]));
  }, [filtered]);
  // findConflicts reads the same bindings source; `bindings` is a dependency so it recomputes on change
  const conflicts = useMemo(() => findConflicts(), [bindings, commands]);
  const customized = Object.keys(bindings).length;

  return (
    <div className="st-section">
      <SectionHeader
        title={meta.title}
        description="Click a shortcut and press the new keys. Esc cancels, Backspace removes it."
        actions={
          <Button
            size="sm"
            variant="ghost"
            disabled={customized === 0}
            data-anchor="keyboard-reset"
            onClick={() => {
              void confirm({ title: "Reset all shortcuts?", message: "Every command goes back to its default keys.", confirmLabel: "Reset all", danger: true }).then(
                (ok) => ok && updateSettings({ keybindings: {} }),
              );
            }}
          >
            Reset all
          </Button>
        }
      />

      {conflicts.length > 0 && (
        <div className="st-callout st-callout--warn" data-anchor="keyboard-conflicts" role="note">
          <Icon name="warning" size={16} />
          <div>
            <strong>
              {conflicts.length} shortcut{conflicts.length === 1 ? " is" : "s are"} used by more than one command.
            </strong>{" "}
            Only the first command that applies runs.
            <ul className="st-conflicts">
              {conflicts.map((c) => (
                <li key={c.keys}>
                  <kbd>{c.keys}</kbd> {c.ids.map((id) => getCommand(id)?.title ?? id).join(" · ")}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className="st-kb-search" data-anchor="keyboard-shortcuts">
        <TextField size="sm" icon="search" placeholder="Search commands or keys" aria-label="Search commands" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>

      {groups.length === 0 ? (
        <EmptyState compact icon="keyboard" title={query ? `No commands match “${query}”` : "No commands registered yet"} />
      ) : (
        groups.map(([section, list]) => (
          <section key={section} className="st-kb-group" aria-label={section}>
            <h2 className="st-kb-group-title">{section}</h2>
            <div className="st-kb-list">
              {list.map((c) => (
                <CommandRow key={c.id} def={c} bindings={bindings} />
              ))}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
