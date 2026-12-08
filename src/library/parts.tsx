// Shared bits of the Library page and editors (lazy chunk).
import { useRef, useState, type ReactNode } from "react";
import { downloadBlob, localDay } from "../core/format";
import { confirm, openOverlay } from "../state/ui";
import { Icon } from "../ui/icons";
import { Popover } from "../ui/Popover";
import { TextField } from "../ui/TextField";
import { toast } from "../ui/registry/toastStore";
import "./library.css";

/** Small fixed emoji set for assistants and projects (§5 P14). */
export const EMOJI_CHOICES = [
  "🤖", "✨", "🧠", "💡", "📝", "✍️", "📚", "🎓", "🔍", "🧪", "🧩", "🛠️", "💻", "🗄️", "📊", "📈",
  "🌐", "🗣️", "🎨", "🎵", "📷", "🎬", "🧭", "🗂️", "📁", "📦", "🚀", "⚙️", "🔒", "⚖️", "🩺", "💬",
  "🧾", "🏠", "🌱", "☕", "🐞", "🔧", "📅", "⭐",
];

/** Project colours (data values rendered as a dot; the stylesheet never hard-codes them). */
export const PROJECT_COLORS: { value: string; label: string }[] = [
  { value: "#6366f1", label: "Indigo" },
  { value: "#3b82f6", label: "Blue" },
  { value: "#14b8a6", label: "Teal" },
  { value: "#22c55e", label: "Green" },
  { value: "#eab308", label: "Yellow" },
  { value: "#e8772e", label: "Orange" },
  { value: "#ef4444", label: "Red" },
  { value: "#e0529c", label: "Pink" },
  { value: "#8b5cf6", label: "Violet" },
  { value: "#64748b", label: "Slate" },
];

export function EmojiPicker({ value, onChange, label = "Choose an emoji" }: { value: string; onChange: (v: string) => void; label?: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref} type="button" className="lb-emoji-btn" aria-label={`${label} (current: ${value || "none"})`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span aria-hidden="true">{value || "·"}</span>
      </button>
      <Popover open={open} onOpenChange={setOpen} anchorRef={ref} placement="bottom-start" width={292} label={label}>
        <div className="lb-emoji-pop">
          <div className="lb-emoji-grid" role="listbox" aria-label="Emoji">
            {EMOJI_CHOICES.map((e) => (
              <button
                key={e}
                type="button"
                role="option"
                aria-selected={e === value}
                className={`lb-emoji-cell${e === value ? " is-on" : ""}`}
                onClick={() => {
                  onChange(e);
                  setOpen(false);
                  ref.current?.focus();
                }}
              >
                {e}
              </button>
            ))}
          </div>
          <form
            className="lb-emoji-custom"
            onSubmit={(ev) => {
              ev.preventDefault();
              const v = [...custom.trim()].slice(0, 4).join("");
              if (!v) return;
              onChange(v);
              setCustom("");
              setOpen(false);
              ref.current?.focus();
            }}
          >
            <TextField size="sm" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Or type any emoji" aria-label="Custom emoji" />
          </form>
        </div>
      </Popover>
    </>
  );
}

export function ColorSwatches({ value, onChange }: { value: string | undefined; onChange: (v: string | undefined) => void }): JSX.Element {
  return (
    <div className="lb-swatches" role="radiogroup" aria-label="Colour">
      <button type="button" role="radio" aria-checked={!value} className={`lb-swatch lb-swatch--none${!value ? " is-on" : ""}`} title="No colour" onClick={() => onChange(undefined)}>
        <Icon name="x" size={12} />
      </button>
      {PROJECT_COLORS.map((c) => (
        <button
          key={c.value}
          type="button"
          role="radio"
          aria-checked={value === c.value}
          aria-label={c.label}
          title={c.label}
          className={`lb-swatch${value === c.value ? " is-on" : ""}`}
          style={{ background: c.value }}
          onClick={() => onChange(c.value)}
        />
      ))}
    </div>
  );
}

/** Field wrapper with a label above the control. */
export function Field({ label, hint, error, children, htmlFor, right }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode; htmlFor?: string; right?: ReactNode }): JSX.Element {
  return (
    <div className={`lb-field${error ? " has-error" : ""}`}>
      <div className="lb-field-head">
        <label className="lb-field-label" htmlFor={htmlFor}>
          {label}
        </label>
        {right}
      </div>
      {children}
      {error ? (
        <div className="lb-field-error" role="alert">
          {error}
        </div>
      ) : (
        hint && <div className="lb-field-hint">{hint}</div>
      )}
    </div>
  );
}

/** Page header of a tab: title, description and actions. */
export function TabHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }): JSX.Element {
  return (
    <header className="lb-tab-head">
      <div className="lb-tab-titles">
        <h2 className="lb-tab-title">{title}</h2>
        {description && <p className="lb-tab-desc">{description}</p>}
      </div>
      {actions && <div className="lb-tab-actions">{actions}</div>}
    </header>
  );
}

export function SearchField({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }): JSX.Element {
  return (
    <TextField
      className="lb-search"
      size="sm"
      icon="search"
      type="search"
      value={value}
      placeholder={placeholder}
      aria-label={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && value) {
          e.preventDefault();
          onChange("");
        }
      }}
    />
  );
}

/** Opens a file chooser for a JSON file and returns its text (null when cancelled). */
export function chooseJsonFile(): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/json,.json";
    let settled = false;
    const done = (v: { name: string; text: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    input.addEventListener("change", () => {
      const f = input.files?.[0];
      if (!f) return done(null);
      f.text().then(
        (text) => done({ name: f.name, text }),
        () => done(null),
      );
    });
    input.addEventListener("cancel", () => done(null));
    input.click();
  });
}

export function downloadJson(prefix: string, json: string): void {
  downloadBlob(`${prefix}-${localDay()}.json`, new Blob([json], { type: "application/json" }));
}

/** Toast after an import: counts, plus "Show details" for rejected items. */
export function reportImport(noun: string, imported: number, errors: string[]): void {
  if (!imported && errors.length) {
    toast.show({ text: `Nothing imported: ${errors[0]}`, tone: "danger", ...(errors.length > 1 ? { action: { label: "Show details", run: () => openOverlay({ kind: "json", title: "Import problems", data: errors }) } } : {}) });
    return;
  }
  const text = `Imported ${imported.toLocaleString()} ${noun}${imported === 1 ? "" : "s"}${errors.length ? ` · ${errors.length.toLocaleString()} skipped` : ""}`;
  toast.show({
    text,
    tone: errors.length ? "warn" : "ok",
    ...(errors.length ? { action: { label: "Show details", run: () => openOverlay({ kind: "json", title: "Import problems", data: errors }) } } : {}),
  });
}

/** Asks before discarding unsaved editor changes. */
export async function confirmDiscard(dirty: boolean): Promise<boolean> {
  if (!dirty) return true;
  return confirm({ title: "Discard changes?", message: "Your edits haven't been saved.", confirmLabel: "Discard", danger: true });
}

/** Undo toast for a deletion. */
export function undoToast(text: string, undo: () => void): void {
  toast.show({ text, action: { label: "Undo", run: undo }, durationMs: 6000 });
}

/** Scrolls an element into view and flashes it (deep links from settings search and commands). */
export function flashElement(id: string): void {
  requestAnimationFrame(() => {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("lb-flash");
    void el.offsetWidth;
    el.classList.add("lb-flash");
    setTimeout(() => el.classList.remove("lb-flash"), 1600);
  });
}
