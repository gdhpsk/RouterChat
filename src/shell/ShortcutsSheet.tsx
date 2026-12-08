// Shortcut cheat sheet (Ctrl+/), lazy. Lists every registered command with a binding, grouped by section.
import { useMemo, useState } from "react";
import { openSettings } from "../state/ui";
import { Button, Kbd, Sheet, TextField } from "../ui";
import { useCommands, type CommandDef } from "../ui/registry/commands";
import { effectiveKeys } from "../ui/registry/keymap";
import { useSettings } from "../state/hooks";

const SECTION_ORDER: CommandDef["section"][] = ["General", "View", "Conversation", "Composer", "Models", "Workspace", "Library", "Prompts", "Settings", "Remote", "Developer"];

export default function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const commands = useCommands();
  // re-render when bindings change
  const bindings = useSettings((s) => s.keybindings);
  const quick = useSettings((s) => s.desktop.quickAskHotkey);
  const [q, setQ] = useState("");
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const by = new Map<string, { id: string; title: string; keys: string[] }[]>();
    for (const c of commands) {
      const keys = c.id === "desktop.quickAsk" ? (quick ? [quick] : []) : effectiveKeys(c.id);
      if (!keys.length) continue;
      if (needle && !c.title.toLowerCase().includes(needle) && !keys.some((k) => k.toLowerCase().includes(needle))) continue;
      const list = by.get(c.section) ?? [];
      list.push({ id: c.id, title: c.title, keys });
      by.set(c.section, list);
    }
    return SECTION_ORDER.filter((s) => by.has(s)).map((s) => ({ section: s, items: (by.get(s) ?? []).sort((a, b) => a.title.localeCompare(b.title)) }));
    // bindings participate through effectiveKeys
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commands, q, bindings, quick]);
  return (
    <Sheet
      open
      onClose={onClose}
      title="Keyboard shortcuts"
      width={460}
      footer={
        <Button
          variant="ghost"
          icon="keyboard"
          onClick={() => {
            onClose();
            openSettings("keyboard");
          }}
        >
          Customize in Settings
        </Button>
      }
    >
      <div className="sh-keys">
        <TextField icon="search" placeholder="Filter shortcuts" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter shortcuts" />
        {groups.map((g) => (
          <section key={g.section} className="sh-keys-group">
            <h3 className="sh-caps">{g.section}</h3>
            <ul>
              {g.items.map((it) => (
                <li key={it.id} className="sh-keys-row">
                  <span>{it.title}</span>
                  <span className="sh-keys-keys">
                    {it.keys.map((k) => (
                      <Kbd key={k} keys={k} />
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
        <section className="sh-keys-group">
          <h3 className="sh-caps">Esc</h3>
          <p className="sh-muted sh-small">
            Esc closes the topmost menu or dialog, then leaves a page, closes the find bar, or leaves the composer (your text is kept). While a reply is
            running, press Esc twice to stop it.
          </p>
        </section>
        {!groups.length && <p className="sh-muted">No shortcuts match "{q}".</p>}
      </div>
    </Sheet>
  );
}
