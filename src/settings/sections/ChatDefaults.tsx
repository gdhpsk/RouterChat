// Settings ▸ Chat defaults (§2.13): default instructions, web search, Tune values (P15's tune-editor slot), assistant.
import { useMemo } from "react";
import type { ParamState } from "../../core/types";
import { updateSettings } from "../../state/actions";
import { useStore } from "../../state/createStore";
import { useSettings } from "../../state/hooks";
import { libraryStore } from "../../state/stores";
import { openLibrary } from "../../state/ui";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Select";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Switch } from "../../ui/Switch";
import { TextArea } from "../../ui/TextArea";
import { Slot } from "../../ui/registry/slots";
import { SectionHeader, useDraftText } from "../common";
import { sectionMeta } from "../entries";

const NONE = "__none__";

export default function ChatDefaultsSection(): JSX.Element {
  const prompt = useSettings((s) => s.defaultSystemPrompt);
  const web = useSettings((s) => s.defaultTools.web);
  const params = useSettings((s) => s.defaultParams);
  const assistantId = useSettings((s) => s.defaultAssistantId);
  const chatModel = useSettings((s) => s.defaultModels.chat);
  const assistants = useStore(libraryStore, (s) => s.assistants);
  const meta = sectionMeta("chat-defaults")!;
  const draft = useDraftText(prompt, (v) => updateSettings({ defaultSystemPrompt: v }));

  const options = useMemo(() => {
    const list = Object.values(assistants).sort((a, b) => Number(!!a.builtIn) - Number(!!b.builtIn) || a.name.localeCompare(b.name));
    return [
      { value: NONE, label: "None" },
      ...list.map((a) => ({ value: a.id, label: `${a.emoji} ${a.name}`, hint: a.builtIn ? "Built-in" : undefined, group: a.builtIn ? "Built-in" : "Yours" })),
    ];
  }, [assistants]);
  const missing = assistantId !== null && !assistants[assistantId];

  return (
    <div className="st-section">
      <SectionHeader title={meta.title} description={meta.description} />

      <SettingGroup title="Instructions">
        <SettingRow
          id="chatdefaults-instructions"
          stacked
          label="Default instructions"
          description="Sent as the system prompt of new chats. Each chat can change it in Tune ▸ Instructions; assistants and projects add their own."
          control={
            <TextArea
              autoGrow
              maxHeight="40vh"
              rows={4}
              aria-label="Default instructions"
              placeholder="e.g. Answer concisely. Use British English."
              value={draft.value}
              onChange={(e) => draft.onChange(e.target.value)}
              onBlur={draft.onBlur}
            />
          }
        />
      </SettingGroup>

      <SettingGroup title="Tools">
        <SettingRow
          id="chatdefaults-web"
          label="Web search in new chats"
          description="New chats start with Web search on. You can still toggle it per chat from the composer's + menu."
          control={<Switch checked={web} onChange={(v) => updateSettings((s) => ({ ...s, defaultTools: { ...s.defaultTools, web: v } }))} ariaLabel="Web search in new chats" />}
        />
      </SettingGroup>

      <SettingGroup title="Parameters" description="Starting values for temperature, max tokens, reasoning and the rest. Only enabled parameters are sent.">
        <div data-anchor="chatdefaults-tune" className="st-anchor st-pad">
          <Slot
            id="tune-editor"
            props={{ mode: "defaults", value: params, modelRef: chatModel, onChange: (p: ParamState) => updateSettings({ defaultParams: p }) }}
            fallback={<div className="st-hint">The parameter editor isn't available in this build.</div>}
          />
        </div>
      </SettingGroup>

      <SettingGroup title="Assistant">
        <SettingRow
          id="chatdefaults-assistant"
          label="Default assistant"
          description={missing ? "The chosen assistant no longer exists; new chats start without one." : "New chats start with this assistant's model, instructions and tools."}
          control={
            <span className="st-inline">
              <Select
                ariaLabel="Default assistant"
                size="sm"
                value={assistantId && !missing ? assistantId : NONE}
                onChange={(v) => updateSettings({ defaultAssistantId: v === NONE ? null : v })}
                options={options}
              />
              <Button size="sm" variant="ghost" onClick={() => openLibrary("assistants")}>
                Manage
              </Button>
            </span>
          }
        />
      </SettingGroup>
    </div>
  );
}
