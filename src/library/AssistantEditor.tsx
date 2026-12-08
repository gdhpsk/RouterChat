// Assistant editor sheet: works on an unsaved draft; Save writes it with upsertAssistant.
import { useMemo, useState } from "react";
import type { AgentMode, Assistant, ChatTools, ParamState } from "../core/types";
import { uid } from "../core/format";
import { AGENT_MODES, MODE_INFO } from "../core/toolinfo";
import { useStore } from "../state/createStore";
import { upsertAssistant } from "../state/library";
import { settingsStore } from "../state/stores";
import { Button } from "../ui/Button";
import { Combo } from "../ui/Combo";
import { IconButton } from "../ui/IconButton";
import { Select } from "../ui/Select";
import { Sheet } from "../ui/Sheet";
import { Switch } from "../ui/Switch";
import { TextArea } from "../ui/TextArea";
import { TextField } from "../ui/TextField";
import { Slot } from "../ui/registry/slots";
import { toast } from "../ui/registry/toastStore";
import { exportAssistants } from "./io";
import { EmojiPicker, Field, confirmDiscard, downloadJson } from "./parts";

const MAX_STARTERS = 4;

export function blankAssistant(): Assistant {
  const t = Date.now();
  return { id: uid(), name: "", emoji: "🤖", description: "", instructions: "", starters: [], createdAt: t, updatedAt: t };
}

/** Editable copy of an assistant (built-ins become a new custom assistant "… (copy)"). */
export function duplicateAssistant(a: Assistant): Assistant {
  const t = Date.now();
  const copy: Assistant = JSON.parse(JSON.stringify(a)) as Assistant;
  delete copy.builtIn;
  return { ...copy, id: uid(), name: `${a.name} (copy)`, createdAt: t, updatedAt: t };
}

type TriState = "inherit" | "on" | "off";
type ConnectorsChoice = "inherit" | "none" | "all" | "pick";

function tri(v: boolean | undefined): TriState {
  return v === undefined ? "inherit" : v ? "on" : "off";
}
function fromTri(v: TriState): boolean | undefined {
  return v === "inherit" ? undefined : v === "on";
}
function connectorsChoice(c: ChatTools["connectors"] | undefined): ConnectorsChoice {
  if (c === undefined) return "inherit";
  if (c === "all") return "all";
  return c.length ? "pick" : "none";
}

const TRI_OPTIONS = [
  { value: "inherit" as const, label: "Chat default" },
  { value: "on" as const, label: "On" },
  { value: "off" as const, label: "Off" },
];

export function AssistantEditor({ initial, isNew, onClose }: { initial: Assistant; isNew: boolean; onClose: () => void }): JSX.Element {
  const [draft, setDraft] = useState<Assistant>(() => JSON.parse(JSON.stringify(initial)) as Assistant);
  const [touched, setTouched] = useState(false);
  const servers = useStore(settingsStore, (s) => s.mcpServers);
  const defaultParams = useStore(settingsStore, (s) => s.defaultParams);
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(initial), [draft, initial]);
  const nameError = touched && !draft.name.trim() ? "Give the assistant a name" : null;

  const patch = (p: Partial<Assistant>) => setDraft((d) => ({ ...d, ...p }));
  const patchTools = (p: Partial<ChatTools>, remove?: (keyof ChatTools)[]) =>
    setDraft((d) => {
      const tools: Partial<ChatTools> = { ...(d.tools ?? {}), ...p };
      for (const k of remove ?? []) delete tools[k];
      for (const k of Object.keys(p) as (keyof ChatTools)[]) if (tools[k] === undefined) delete tools[k];
      const next: Assistant = { ...d, tools };
      if (!Object.keys(tools).length) delete next.tools;
      return next;
    });

  const close = async () => {
    if (await confirmDiscard(dirty)) onClose();
  };

  const save = () => {
    setTouched(true);
    const name = draft.name.trim();
    if (!name) return;
    const out: Assistant = {
      ...draft,
      name,
      description: draft.description.trim(),
      starters: draft.starters.map((s) => s.trim()).filter(Boolean).slice(0, MAX_STARTERS),
      updatedAt: Date.now(),
    };
    if (!out.emoji) out.emoji = "🤖";
    if (!out.model) delete out.model;
    upsertAssistant(out);
    toast.show({ text: isNew ? `Created "${name}"` : `Saved "${name}"`, tone: "ok", durationMs: 2500 });
    onClose();
  };

  const starters = draft.starters.length ? draft.starters : [];
  const choice = connectorsChoice(draft.tools?.connectors);
  const titleText = isNew ? "New assistant" : `Edit ${initial.name || "assistant"}`;

  return (
    <Sheet
      open
      onClose={() => void close()}
      title={titleText}
      width={600}
      footer={
        <div className="lb-sheet-foot">
          {!isNew && (
            <Button variant="ghost" icon="download" onClick={() => downloadJson(`assistant-${(draft.name || "assistant").replace(/[^\w-]+/g, "-").toLowerCase()}`, exportAssistants([draft]))}>
              Export
            </Button>
          )}
          <span className="lb-grow" />
          <Button variant="ghost" onClick={() => void close()}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} disabled={!draft.name.trim()}>
            {isNew ? "Create assistant" : "Save"}
          </Button>
        </div>
      }
    >
      <div className="lb-form" onKeyDown={(e) => {
        if (e.key === "Enter" && e.ctrlKey) {
          e.preventDefault();
          save();
        }
      }}>
        <Field label="Name" htmlFor="lb-a-name" error={nameError}>
          <div className="lb-name-row">
            <EmojiPicker value={draft.emoji} onChange={(emoji) => patch({ emoji })} />
            <TextField id="lb-a-name" value={draft.name} autoFocus={isNew} invalid={!!nameError} placeholder="e.g. Release notes writer" maxLength={120} onChange={(e) => patch({ name: e.target.value })} onBlur={() => setTouched(true)} />
          </div>
        </Field>
        <Field label="Description" htmlFor="lb-a-desc" hint="Shown in pickers and the Library.">
          <TextField id="lb-a-desc" value={draft.description} placeholder="What is this assistant good at?" maxLength={300} onChange={(e) => patch({ description: e.target.value })} />
        </Field>
        <Field label="Model" hint="Empty: chats use your default chat model.">
          <Slot
            id="model-chip"
            props={{ convId: null, purpose: "assistant", value: draft.model ?? null, allowNone: true, onChange: (ref) => patch({ model: ref ?? undefined }) }}
            fallback={<TextField monospace value={draft.model ?? ""} placeholder="provider:model, e.g. openrouter:openai/gpt-4o" onChange={(e) => patch({ model: e.target.value.trim() || undefined })} aria-label="Model" />}
          />
        </Field>
        <Field label="Instructions" htmlFor="lb-a-instr" hint="Added to the system prompt of every chat with this assistant.">
          <TextArea id="lb-a-instr" value={draft.instructions} autoGrow maxHeight="40vh" rows={8} placeholder="You are…" onChange={(e) => patch({ instructions: e.target.value })} />
        </Field>

        <section className="lb-subsection">
          <div className="lb-subsection-head">
            <h3 className="lb-subsection-title">Parameters</h3>
            <Switch
              size="sm"
              label="Use custom parameters"
              checked={!!draft.params}
              onChange={(on) => {
                if (on) patch({ params: JSON.parse(JSON.stringify(draft.params ?? defaultParams)) as ParamState });
                else
                  setDraft((d) => {
                    const n = { ...d };
                    delete n.params;
                    return n;
                  });
              }}
            />
          </div>
          {draft.params ? (
            <Slot
              id="tune-editor"
              props={{ mode: "assistant", value: draft.params, onChange: (params) => patch({ params }), ...(draft.model ? { modelRef: draft.model } : {}) }}
              fallback={<p className="lb-muted">The parameter editor isn't available right now. The assistant keeps the values copied from your chat defaults.</p>}
            />
          ) : (
            <p className="lb-muted">Off: chats use your default parameters (Settings ▸ Chat defaults).</p>
          )}
        </section>

        <section className="lb-subsection">
          <h3 className="lb-subsection-title">Tools and permissions</h3>
          <div className="lb-grid2">
            <Field label="Web search">
              <Select ariaLabel="Web search" width="full" value={tri(draft.tools?.web)} options={TRI_OPTIONS} onChange={(v) => patchTools({ web: fromTri(v) })} />
            </Field>
            <Field label="Use my computer">
              <Select ariaLabel="Use my computer" width="full" value={tri(draft.tools?.computer)} options={TRI_OPTIONS} onChange={(v) => patchTools({ computer: fromTri(v) })} />
            </Field>
            <Field label="Connectors">
              <Select<ConnectorsChoice>
                ariaLabel="Connectors"
                width="full"
                value={choice}
                options={[
                  { value: "inherit", label: "Chat default" },
                  { value: "none", label: "None" },
                  { value: "all", label: "All enabled" },
                  { value: "pick", label: "Choose…", disabled: !servers.length },
                ]}
                onChange={(v) => {
                  if (v === "inherit") patchTools({}, ["connectors"]);
                  else if (v === "none") patchTools({ connectors: [] });
                  else if (v === "all") patchTools({ connectors: "all" });
                  else patchTools({ connectors: Array.isArray(draft.tools?.connectors) && draft.tools.connectors.length ? draft.tools.connectors : servers.filter((s) => s.enabled).map((s) => s.id).slice(0, 1) });
                }}
              />
            </Field>
            <Field label="Permission default" hint="Workspace sessions, and chats that use connectors or the computer.">
              <Select<AgentMode | "inherit">
                ariaLabel="Permission default"
                width="full"
                value={draft.agentMode ?? "inherit"}
                options={[{ value: "inherit", label: "Default" }, ...AGENT_MODES.map((m) => ({ value: m, label: MODE_INFO[m].label, hint: MODE_INFO[m].hint }))]}
                onChange={(v) =>
                  setDraft((d) => {
                    const n = { ...d };
                    if (v === "inherit") delete n.agentMode;
                    else n.agentMode = v;
                    return n;
                  })
                }
              />
            </Field>
          </div>
          {choice === "pick" && (
            <Field label="Connectors to use">
              <Combo
                multiple
                ariaLabel="Connectors to use"
                value={Array.isArray(draft.tools?.connectors) ? draft.tools.connectors : []}
                options={servers.map((s) => ({ value: s.id, label: s.name, hint: s.enabled ? s.transport : "disabled" }))}
                placeholder="Pick connectors"
                onChange={(v) => patchTools({ connectors: Array.isArray(v) ? v : [v] })}
              />
            </Field>
          )}
        </section>

        <section className="lb-subsection">
          <div className="lb-subsection-head">
            <h3 className="lb-subsection-title">Conversation starters</h3>
            <span className="lb-muted">Shown as chips on a new chat</span>
          </div>
          <div className="lb-starters">
            {starters.map((s, i) => (
              <div key={i} className="lb-starter-row">
                <TextField
                  value={s}
                  placeholder={`Starter ${i + 1}`}
                  aria-label={`Starter ${i + 1}`}
                  maxLength={300}
                  onChange={(e) => patch({ starters: starters.map((x, j) => (j === i ? e.target.value : x)) })}
                />
                <IconButton icon="x" label={`Remove starter ${i + 1}`} size="sm" onClick={() => patch({ starters: starters.filter((_, j) => j !== i) })} />
              </div>
            ))}
            {starters.length < MAX_STARTERS && (
              <Button size="sm" variant="ghost" icon="plus" onClick={() => patch({ starters: [...starters, ""] })}>
                Add starter
              </Button>
            )}
          </div>
        </section>
      </div>
    </Sheet>
  );
}
