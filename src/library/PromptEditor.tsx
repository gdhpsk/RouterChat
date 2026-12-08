// Prompt template editor sheet: name, body with variable hints and preview, tags, description, shortcut (checked
// against registered slash commands).
import { useMemo, useState } from "react";
import type { PromptTemplate } from "../core/types";
import { uid } from "../core/format";
import { parseTemplate, type TemplateVar } from "../core/templates";
import { useStore } from "../state/createStore";
import { upsertPrompt } from "../state/library";
import { libraryStore } from "../state/stores";
import { Button } from "../ui/Button";
import { Combo } from "../ui/Combo";
import { Segmented } from "../ui/Segmented";
import { Sheet } from "../ui/Sheet";
import { SimpleMarkdown } from "../ui/SimpleMarkdown";
import { TextArea } from "../ui/TextArea";
import { TextField } from "../ui/TextField";
import { toast } from "../ui/registry/toastStore";
import { insertPrompt } from "./actions";
import { Field, confirmDiscard } from "./parts";
import { collectTags, normalizeShortcut, normalizeTag, shortcutTakenByPrompt, validateShortcut } from "./prompts";

export function blankPrompt(): PromptTemplate {
  const t = Date.now();
  return { id: uid(), name: "", body: "", tags: [], createdAt: t, updatedAt: t };
}

export function duplicatePrompt(p: PromptTemplate): PromptTemplate {
  const t = Date.now();
  const copy: PromptTemplate = { ...p, id: uid(), name: `${p.name} (copy)`, tags: [...p.tags], createdAt: t, updatedAt: t };
  delete copy.shortcut;
  delete copy.lastUsedAt;
  delete copy.useCount;
  return copy;
}

function describeVar(v: TemplateVar): string {
  if (v.builtin === "clipboard") return "clipboard text";
  if (v.builtin === "selection") return "selected text";
  if (v.builtin === "date") return "today's date";
  if (v.options?.length) return v.options.join(" | ");
  if (v.default !== undefined) return `default: ${v.default || "empty"}`;
  return "you fill it in";
}

/** Preview text: built-ins shown as their meaning, other variables as their default/first option or ‹name›. */
export function previewBody(body: string): string {
  return body.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_w, inner: string) => {
    const [v] = parseTemplate(`{{${inner}}}`);
    if (!v) return _w;
    if (v.builtin === "date") return new Date().toLocaleDateString();
    if (v.builtin) return `‹${v.builtin}›`;
    if (v.default) return v.default;
    if (v.options?.length) return v.options[0];
    return `‹${v.name}›`;
  });
}

const HELP = "Variables: {{name}}, {{name:default}}, {{name|option a|option b}}, plus {{clipboard}}, {{selection}} and {{date}}.";

export function PromptEditor({ initial, isNew, onClose }: { initial: PromptTemplate; isNew: boolean; onClose: () => void }): JSX.Element {
  const [draft, setDraft] = useState<PromptTemplate>(() => ({ ...initial, tags: [...initial.tags] }));
  const [view, setView] = useState<"edit" | "preview">("edit");
  const [touched, setTouched] = useState(false);
  const prompts = useStore(libraryStore, (s) => s.prompts);
  const tagOptions = useMemo(() => collectTags(Object.values(prompts)).map((t) => ({ value: t.tag, hint: `${t.count}` })), [prompts]);
  const vars = useMemo(() => parseTemplate(draft.body), [draft.body]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);

  const shortcutError = useMemo(() => {
    const sc = draft.shortcut ?? "";
    if (!normalizeShortcut(sc)) return null;
    const other = shortcutTakenByPrompt(sc, draft.id, Object.values(prompts));
    if (other) return `/${normalizeShortcut(sc)} is already used by the prompt "${other.name}"`;
    return validateShortcut(sc, isNew ? null : draft.id);
  }, [draft.shortcut, draft.id, prompts, isNew]);
  const nameError = touched && !draft.name.trim() ? "Give the prompt a name" : null;
  const bodyError = touched && !draft.body.trim() ? "The prompt is empty" : null;

  const patch = (p: Partial<PromptTemplate>) => setDraft((d) => ({ ...d, ...p }));

  const close = async () => {
    if (await confirmDiscard(dirty)) onClose();
  };

  const commit = (): PromptTemplate | null => {
    setTouched(true);
    if (!draft.name.trim() || !draft.body.trim() || shortcutError) return null;
    const out: PromptTemplate = {
      ...draft,
      name: draft.name.trim(),
      tags: [...new Set(draft.tags.map(normalizeTag).filter(Boolean))],
      updatedAt: Date.now(),
    };
    const sc = normalizeShortcut(draft.shortcut);
    if (sc) out.shortcut = sc;
    else delete out.shortcut;
    const desc = draft.description?.trim();
    if (desc) out.description = desc;
    else delete out.description;
    upsertPrompt(out);
    return out;
  };

  const save = () => {
    const out = commit();
    if (!out) return;
    toast.show({ text: isNew ? `Created "${out.name}"` : `Saved "${out.name}"`, tone: "ok", durationMs: 2500 });
    onClose();
  };

  const saveAndInsert = () => {
    const out = commit();
    if (!out) return;
    onClose();
    // let the prompt command re-register before inserting
    setTimeout(() => void insertPrompt(out.id), 0);
  };

  return (
    <Sheet
      open
      onClose={() => void close()}
      title={isNew ? "New prompt" : `Edit ${initial.name || "prompt"}`}
      width={640}
      footer={
        <div className="lb-sheet-foot">
          <Button variant="ghost" icon="send" onClick={saveAndInsert} disabled={!draft.body.trim() || !draft.name.trim() || !!shortcutError}>
            Save and insert
          </Button>
          <span className="lb-grow" />
          <Button variant="ghost" onClick={() => void close()}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} disabled={!!shortcutError}>
            {isNew ? "Create prompt" : "Save"}
          </Button>
        </div>
      }
    >
      <div
        className="lb-form"
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.ctrlKey) {
            e.preventDefault();
            save();
          }
        }}
      >
        <Field label="Name" htmlFor="lb-p-name" error={nameError}>
          <TextField id="lb-p-name" value={draft.name} autoFocus={isNew} invalid={!!nameError} placeholder="e.g. Summarise a meeting" maxLength={120} onChange={(e) => patch({ name: e.target.value })} onBlur={() => setTouched(true)} />
        </Field>
        <div className="lb-grid2">
          <Field label="Shortcut" htmlFor="lb-p-short" error={shortcutError} hint="Type /name in the composer to insert it.">
            <TextField
              id="lb-p-short"
              monospace
              value={draft.shortcut ?? ""}
              invalid={!!shortcutError}
              placeholder="commit"
              maxLength={33}
              icon="slash"
              onChange={(e) => patch({ shortcut: e.target.value.replace(/\s+/g, "") })}
            />
          </Field>
          <Field label="Tags">
            <Combo
              multiple
              allowCustom
              ariaLabel="Tags"
              value={draft.tags}
              options={tagOptions}
              placeholder="Add tags"
              searchPlaceholder="Find or create a tag"
              onChange={(v) => patch({ tags: (Array.isArray(v) ? v : [v]).map(normalizeTag).filter(Boolean).slice(0, 20) })}
            />
          </Field>
        </div>
        <Field label="Description" htmlFor="lb-p-desc">
          <TextField id="lb-p-desc" value={draft.description ?? ""} placeholder="Optional: shown in lists and the slash menu" maxLength={200} onChange={(e) => patch({ description: e.target.value })} />
        </Field>
        <Field
          label="Prompt"
          htmlFor="lb-p-body"
          error={bodyError}
          right={
            <Segmented<"edit" | "preview">
              size="sm"
              ariaLabel="Prompt view"
              value={view}
              onChange={setView}
              options={[
                { value: "edit", label: "Edit" },
                { value: "preview", label: "Preview" },
              ]}
            />
          }
          hint={view === "edit" ? HELP : undefined}
        >
          {view === "edit" ? (
            <TextArea id="lb-p-body" monospace autoGrow maxHeight="50vh" rows={10} invalid={!!bodyError} value={draft.body} placeholder={"Write a commit message for:\n\n{{changes}}\n\nTone: {{tone|plain|playful}}"} onChange={(e) => patch({ body: e.target.value })} />
          ) : (
            <div className="lb-preview">{draft.body.trim() ? <SimpleMarkdown text={previewBody(draft.body)} /> : <span className="lb-muted">Nothing to preview yet.</span>}</div>
          )}
        </Field>
        {vars.length > 0 && (
          <div className="lb-vars" aria-label="Variables">
            <span className="lb-vars-label">Fill form</span>
            <ul className="lb-vars-list">
              {vars.map((v) => (
                <li key={v.name} className="lb-var">
                  <code className="lb-var-name">{v.name}</code>
                  <span className="lb-var-desc">{describeVar(v)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Sheet>
  );
}
