// Project editor sheet (also the "project-editor" slot): name, emoji, colour, instructions, default model and
// assistant, knowledge files (add from disk or pasted text, remove, token totals with whole-file vs retrieval).
import { useMemo, useRef, useState } from "react";
import type { KnowledgeFile, Project } from "../core/types";
import { fmtTokens, uid } from "../core/format";
import { isTauri } from "../core/tauri";
import { useModel } from "../providers/hooks";
import { useStore } from "../state/createStore";
import { deleteProject, upsertProject } from "../state/library";
import { convStore, libraryStore, settingsStore } from "../state/stores";
import { confirm } from "../state/ui";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Select } from "../ui/Select";
import { Sheet } from "../ui/Sheet";
import { TextArea } from "../ui/TextArea";
import { TextField } from "../ui/TextField";
import { Tooltip } from "../ui/Tooltip";
import { Slot } from "../ui/registry/slots";
import { toast } from "../ui/registry/toastStore";
import { listAssistants, startChatInProject } from "./actions";
import { knowledgeFit } from "./chunk";
import { addKnowledgeFromPaths, attachFilesToProject, discardDraftKnowledge, formatBytes, knowledgeTotals, pickKnowledgeFiles, removeKnowledgeFile, storeKnowledge } from "./knowledge";
import { ColorSwatches, EmojiPicker, Field, confirmDiscard } from "./parts";
import "./library.css";

export function blankProject(): Project {
  const t = Date.now();
  return { id: uid(), name: "", emoji: "📁", instructions: "", knowledge: [], createdAt: t, updatedAt: t };
}

function withoutKnowledge(p: Project): Partial<Project> {
  const n: Partial<Project> = { ...p };
  delete n.knowledge;
  return n;
}

function contextOf(info: { context_length?: number; top_provider?: { context_length?: number | null } } | undefined): number | undefined {
  return info?.context_length ?? info?.top_provider?.context_length ?? undefined;
}

export function ProjectEditor({ projectId, onClose }: { projectId: string | null; onClose: () => void }): JSX.Element | null {
  const stored = useStore(libraryStore, (s) => (projectId ? s.projects[projectId] : undefined));
  const loaded = useStore(libraryStore, (s) => s.loaded);
  const [initial] = useState<Project>(() => (stored ? (JSON.parse(JSON.stringify(stored)) as Project) : blankProject()));
  if (projectId && !stored && loaded) {
    return <MissingProject onClose={onClose} />;
  }
  return <ProjectForm initial={initial} isNew={!stored} onClose={onClose} />;
}

function MissingProject({ onClose }: { onClose: () => void }): JSX.Element {
  return (
    <Sheet open onClose={onClose} title="Project not found" footer={<Button onClick={onClose}>Close</Button>}>
      <p className="lb-muted">This project was deleted.</p>
    </Sheet>
  );
}

function ProjectForm({ initial, isNew, onClose }: { initial: Project; isNew: boolean; onClose: () => void }): JSX.Element {
  const [draft, setDraft] = useState<Project>(initial);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [paste, setPaste] = useState<{ name: string; text: string } | null>(null);
  /** files added in this session (their chunks are discarded if a new project is cancelled) */
  const added = useRef<string[]>([]);
  const assistantsMap = useStore(libraryStore, (s) => s.assistants);
  const assistants = useMemo(() => listAssistants(assistantsMap), [assistantsMap]);
  const chatDefault = useStore(settingsStore, (s) => s.defaultModels.chat);
  const chats = useStore(convStore, (s) => Object.values(s.byId).filter((c) => c.projectId === initial.id && !c.incognito).length);
  const modelRef = draft.defaultModel ?? chatDefault;
  const ctx = contextOf(useModel(modelRef));
  const totals = knowledgeTotals(draft.knowledge);
  const fit = knowledgeFit(totals.tokens, ctx);

  const nameError = touched && !draft.name.trim() ? "Give the project a name" : null;
  const dirty = JSON.stringify(withoutKnowledge(draft)) !== JSON.stringify(withoutKnowledge(initial)) || (isNew && added.current.length > 0);

  const patch = (p: Partial<Project>) => setDraft((d) => ({ ...d, ...p }));

  const addFiles = (files: KnowledgeFile[]) => {
    if (!files.length) return;
    added.current.push(...files.map((f) => f.id));
    setDraft((d) => ({ ...d, knowledge: [...d.knowledge, ...files] }));
    // a saved project gets them right away (the chunks are already stored)
    if (!isNew) attachFilesToProject(initial.id, files);
  };

  const onAddFiles = async () => {
    if (!isTauri()) {
      toast.show({ text: "Adding files needs the desktop app. Paste the text instead.", tone: "warn" });
      return;
    }
    let paths: string[];
    try {
      paths = await pickKnowledgeFiles();
    } catch (e) {
      toast.show({ text: `Couldn't open the file dialog: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" });
      return;
    }
    if (!paths.length) return;
    setBusy(`Reading ${paths.length === 1 ? "1 file" : `${paths.length} files`}…`);
    try {
      const r = await addKnowledgeFromPaths(draft.id, paths, (done, total, name) => {
        if (name) setBusy(total > 1 ? `Reading ${name} (${done + 1} of ${total})…` : `Reading ${name}…`);
      });
      addFiles(r.files);
      if (r.errors.length) toast.show({ text: r.errors.length === 1 ? `Couldn't add ${r.errors[0]}` : `${r.errors.length} files couldn't be added: ${r.errors.join("; ")}`, tone: "danger", durationMs: 8000 });
      if (r.truncated.length) toast.show({ text: `Only the first part of ${r.truncated.join(", ")} was added (size limit).`, tone: "warn", durationMs: 8000 });
      else if (r.files.length) toast.show({ text: `Added ${r.files.length === 1 ? r.files[0].name : `${r.files.length} files`}`, tone: "ok", durationMs: 2500 });
    } finally {
      setBusy(null);
    }
  };

  const onAddPasted = async () => {
    if (!paste) return;
    const text = paste.text.trim();
    if (!text) return;
    const name = paste.name.trim() || `Pasted text ${draft.knowledge.length + 1}`;
    setBusy(`Adding ${name}…`);
    try {
      const f = await storeKnowledge(draft.id, { name: /\.[a-z0-9]+$/i.test(name) ? name : `${name}.md`, text, mime: "text/markdown" });
      addFiles([f]);
      setPaste(null);
    } catch (e) {
      toast.show({ text: `Couldn't add the text: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const onRemove = async (f: KnowledgeFile) => {
    setDraft((d) => ({ ...d, knowledge: d.knowledge.filter((k) => k.id !== f.id) }));
    try {
      await removeKnowledgeFile(draft.id, f.id);
    } catch (e) {
      toast.show({ text: `Couldn't remove ${f.name}: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" });
    }
  };

  const save = (): Project | null => {
    setTouched(true);
    const name = draft.name.trim();
    if (!name) return null;
    // knowledge: a saved project may have changed underneath (files are applied immediately), keep the store's list
    const live = libraryStore.get().projects[draft.id];
    const out: Project = { ...draft, name, knowledge: live && !isNew ? live.knowledge : draft.knowledge, updatedAt: Date.now() };
    if (!out.defaultModel) delete out.defaultModel;
    if (!out.defaultAssistantId) delete out.defaultAssistantId;
    if (!out.color) delete out.color;
    upsertProject(out);
    added.current = [];
    return out;
  };

  const close = async () => {
    if (!(await confirmDiscard(dirty))) return;
    if (isNew && added.current.length) void discardDraftKnowledge(draft.id, added.current);
    onClose();
  };

  const onDelete = async () => {
    const ok = await confirm({
      title: `Delete "${initial.name}"?`,
      message: `Its ${draft.knowledge.length ? "knowledge files and " : ""}project memory are deleted. ${chats ? `Its ${chats.toLocaleString()} chat${chats === 1 ? " stays" : "s stay"} in your history, outside any project.` : ""}`.trim(),
      confirmLabel: "Delete project",
      danger: true,
    });
    if (!ok) return;
    deleteProject(initial.id);
    toast.show({ text: `Deleted "${initial.name}"` });
    onClose();
  };

  return (
    <Sheet
      open
      onClose={() => void close()}
      title={isNew ? "New project" : `Edit ${initial.name || "project"}`}
      width={620}
      footer={
        <div className="lb-sheet-foot">
          {!isNew && (
            <Button variant="danger" icon="trash" onClick={() => void onDelete()}>
              Delete
            </Button>
          )}
          {!isNew && (
            <Button
              variant="ghost"
              icon="message"
              onClick={() => {
                if (save()) {
                  onClose();
                  startChatInProject(initial.id);
                }
              }}
            >
              New chat
            </Button>
          )}
          <span className="lb-grow" />
          <Button variant="ghost" onClick={() => void close()}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!!busy}
            onClick={() => {
              const out = save();
              if (!out) return;
              toast.show({ text: isNew ? `Created "${out.name}"` : `Saved "${out.name}"`, tone: "ok", durationMs: 2500 });
              onClose();
            }}
          >
            {isNew ? "Create project" : "Save"}
          </Button>
        </div>
      }
    >
      <div className="lb-form">
        <Field label="Name" htmlFor="lb-pr-name" error={nameError}>
          <div className="lb-name-row">
            <EmojiPicker value={draft.emoji ?? ""} onChange={(emoji) => patch({ emoji })} />
            <TextField id="lb-pr-name" value={draft.name} autoFocus={isNew} invalid={!!nameError} placeholder="e.g. Thesis, Acme launch" maxLength={120} onChange={(e) => patch({ name: e.target.value })} onBlur={() => setTouched(true)} />
          </div>
        </Field>
        <Field label="Colour">
          <ColorSwatches
            value={draft.color}
            onChange={(color) =>
              setDraft((d) => {
                const n = { ...d };
                if (color) n.color = color;
                else delete n.color;
                return n;
              })
            }
          />
        </Field>
        <Field label="Instructions" htmlFor="lb-pr-instr" hint="Added to the system prompt of every chat in this project.">
          <TextArea id="lb-pr-instr" value={draft.instructions} autoGrow maxHeight="40vh" rows={6} placeholder="Context, tone, what to focus on…" onChange={(e) => patch({ instructions: e.target.value })} />
        </Field>
        <div className="lb-grid2">
          <Field label="Default model" hint="Empty: your default chat model.">
            <Slot
              id="model-chip"
              props={{ convId: null, purpose: "default-chat", value: draft.defaultModel ?? null, allowNone: true, onChange: (ref) => patch({ defaultModel: ref ?? undefined }) }}
              fallback={<TextField monospace value={draft.defaultModel ?? ""} placeholder="provider:model" aria-label="Default model" onChange={(e) => patch({ defaultModel: e.target.value.trim() || undefined })} />}
            />
          </Field>
          <Field label="Default assistant">
            <Select
              ariaLabel="Default assistant"
              width="full"
              value={draft.defaultAssistantId ?? ""}
              options={[{ value: "", label: "None" }, ...assistants.map((a) => ({ value: a.id, label: `${a.emoji} ${a.name}` }))]}
              onChange={(v) => patch({ defaultAssistantId: v || undefined })}
            />
          </Field>
        </div>

        <section className="lb-subsection" aria-labelledby="lb-pr-know">
          <div className="lb-subsection-head">
            <h3 className="lb-subsection-title" id="lb-pr-know">
              Knowledge
            </h3>
            <div className="lb-inline-actions">
              <Button size="sm" variant="ghost" icon="edit" disabled={!!busy} onClick={() => setPaste(paste ? null : { name: "", text: "" })}>
                Paste text
              </Button>
              <Button size="sm" variant="secondary" icon="paperclip" loading={!!busy} disabled={!!busy} onClick={() => void onAddFiles()}>
                Add files…
              </Button>
            </div>
          </div>
          <p className="lb-muted">Text, Markdown, code, PDF, Word, PowerPoint and Excel files. Chats in this project can use them.</p>
          {busy && (
            <p className="lb-busy" role="status">
              {busy}
            </p>
          )}
          {paste && (
            <div className="lb-paste">
              <TextField value={paste.name} placeholder="Name (e.g. Style guide)" aria-label="Name of the pasted text" onChange={(e) => setPaste({ ...paste, name: e.target.value })} />
              <TextArea value={paste.text} rows={6} autoGrow maxHeight="30vh" placeholder="Paste text here" aria-label="Pasted text" onChange={(e) => setPaste({ ...paste, text: e.target.value })} />
              <div className="lb-inline-actions">
                <Button size="sm" variant="ghost" onClick={() => setPaste(null)}>
                  Cancel
                </Button>
                <Button size="sm" variant="primary" disabled={!paste.text.trim() || !!busy} onClick={() => void onAddPasted()}>
                  Add text
                </Button>
              </div>
            </div>
          )}
          {draft.knowledge.length > 0 ? (
            <>
              <ul className="lb-files" aria-label="Knowledge files">
                {draft.knowledge.map((f) => (
                  <li key={f.id} className="lb-file">
                    <span className="lb-file-name" title={f.path ?? f.name}>
                      {f.name}
                    </span>
                    <span className="lb-file-meta">
                      {formatBytes(f.size)} · {fmtTokens(f.tokens)} tokens · {f.chunkCount.toLocaleString()} {f.chunkCount === 1 ? "part" : "parts"}
                    </span>
                    <IconButton icon="trash" size="sm" label={`Remove ${f.name}`} onClick={() => void onRemove(f)} />
                  </li>
                ))}
              </ul>
              <div className="lb-fit">
                <span>
                  {draft.knowledge.length.toLocaleString()} {draft.knowledge.length === 1 ? "file" : "files"} · {fmtTokens(totals.tokens)} tokens
                </span>
                <FitBadge fit={fit} context={ctx} />
              </div>
            </>
          ) : (
            !paste && <p className="lb-empty-line">No files yet.</p>
          )}
        </section>
      </div>
    </Sheet>
  );
}

function FitBadge({ fit, context }: { fit: ReturnType<typeof knowledgeFit>; context: number | undefined }): JSX.Element | null {
  if (fit.mode === "empty") return null;
  if (fit.mode === "unknown")
    return (
      <Tooltip content="The default model's context size isn't known yet, so it's decided when you send.">
        <span>
          <Badge>Whole files or best passages</Badge>
        </span>
      </Tooltip>
    );
  if (fit.mode === "whole")
    return (
      <Tooltip content={`Fits in 30 % of the model's ${fmtTokens(context)}-token context: every file is sent in full with each message.`}>
        <span>
          <Badge tone="ok">Whole files</Badge>
        </span>
      </Tooltip>
    );
  return (
    <Tooltip content={`More than 30 % of the model's ${fmtTokens(context)}-token context: the most relevant passages (up to ${fmtTokens(fit.retrievalBudget)} tokens) are sent with each message.`}>
      <span>
        <Badge tone="info">Best passages</Badge>
      </span>
    </Tooltip>
  );
}

/** Slot "project-editor" (§4.6.5): rendered by the shell (sidebar ⋯ ▸ Edit project, New project). */
export default function ProjectEditorSlot({ projectId, onClose }: { projectId: string | null; onClose: () => void }): JSX.Element | null {
  return <ProjectEditor projectId={projectId} onClose={onClose} />;
}
