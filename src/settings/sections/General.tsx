// Settings ▸ General (§2.13): startup mode, sending, titles, utility model, voice, notifications, tray, autostart, quick ask.
import { useMemo } from "react";
import type { ConvMode, VoiceSettings } from "../../core/types";
import { shortModelName } from "../../core/format";
import { keyStore, providers } from "../../providers";
import { useCatalog } from "../../providers/hooks";
import { updateSettings } from "../../state/actions";
import { shallowEqual, useStore } from "../../state/createStore";
import { useSettings } from "../../state/hooks";
import { DEFAULT_VOICE_SETTINGS } from "../../storage/settings";
import { VOICE_TTS_SPEEDS, VOICE_TTS_VOICES, listSttModels, listTtsModels } from "../../composer/logic/voice";
import { NumberField } from "../../ui/NumberField";
import { Segmented } from "../../ui/Segmented";
import { Select, type SelectOption } from "../../ui/Select";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Switch } from "../../ui/Switch";
import { ModelField, SectionHeader } from "../common";
import { sectionMeta } from "../entries";
import { QuickAskRecorder } from "../QuickAskRecorder";

type Startup = ConvMode | "last";

export default function GeneralSection(): JSX.Element {
  const s = useSettings((x) => ({
    startupMode: x.startupMode,
    sendOnEnter: x.sendOnEnter,
    autoTitle: x.autoTitle,
    utilityModel: x.utilityModel,
    notifications: x.notifications,
    closeToTray: x.desktop.closeToTray,
    launchAtLogin: x.desktop.launchAtLogin,
    remoteOn: x.remote.enabled,
    developerMode: x.developerMode,
    providers: x.providers,
    voice: x.voice,
  }), shallowEqual);
  const catalogModels = useCatalog((c) => c.models);
  const keyState = useStore(keyStore, (k) => k);
  const voice: VoiceSettings = useMemo(
    () => (s.voice ? { ...DEFAULT_VOICE_SETTINGS, ...s.voice } : DEFAULT_VOICE_SETTINGS),
    [s.voice],
  );
  const hasKey = (id: string) => providers.providerHasKey(id);
  const sttOptions = useMemo<SelectOption<string>[]>(() => {
    const list = listSttModels(s.providers, hasKey, catalogModels);
    const out: SelectOption<string>[] = [{ value: "__auto__", label: "Auto (best keyed provider)" }];
    for (const m of list) out.push({ value: m.ref, label: shortModelName(m.ref, m.label), hint: m.providerLabel, group: m.providerLabel });
    if (voice.sttModel && !out.some((o) => o.value === voice.sttModel)) {
      out.push({ value: voice.sttModel, label: shortModelName(voice.sttModel) });
    }
    return out;
  }, [s.providers, catalogModels, keyState, voice.sttModel]); // eslint-disable-line react-hooks/exhaustive-deps
  const ttsOptions = useMemo<SelectOption<string>[]>(() => {
    const list = listTtsModels(s.providers, hasKey, catalogModels);
    const out: SelectOption<string>[] = [{ value: "__browser__", label: "Browser built-in speech", hint: "Free, local" }];
    for (const m of list) out.push({ value: m.ref, label: shortModelName(m.ref, m.label), hint: m.providerLabel, group: m.providerLabel });
    if (voice.ttsModel && !out.some((o) => o.value === voice.ttsModel)) {
      out.push({ value: voice.ttsModel, label: shortModelName(voice.ttsModel) });
    }
    return out;
  }, [s.providers, catalogModels, keyState, voice.ttsModel]); // eslint-disable-line react-hooks/exhaustive-deps
  const ttsVoiceOptions = useMemo<SelectOption<string>[]>(() => {
    const out: SelectOption<string>[] = VOICE_TTS_VOICES.map((v) => ({ value: v, label: v }));
    if (voice.ttsVoice && !out.some((o) => o.value === voice.ttsVoice)) {
      out.push({ value: voice.ttsVoice, label: voice.ttsVoice });
    }
    return out;
  }, [voice.ttsVoice]);

  const meta = sectionMeta("general")!;
  const notify = (patch: Partial<typeof s.notifications>) => updateSettings((x) => ({ ...x, notifications: { ...x.notifications, ...patch } }));
  const desktop = (patch: Partial<{ closeToTray: boolean; launchAtLogin: boolean }>) => updateSettings((x) => ({ ...x, desktop: { ...x.desktop, ...patch } }));
  const patchVoice = (patch: Partial<VoiceSettings>) =>
    updateSettings((x) => ({ ...x, voice: { ...DEFAULT_VOICE_SETTINGS, ...x.voice, ...patch } }));

  return (
    <div className="st-section">
      <SectionHeader title={meta.title} description={meta.description} />

      <SettingGroup title="Start and send">
        <SettingRow
          id="general-startup"
          label="Startup mode"
          description="What RouterChat opens with."
          control={
            <Segmented<Startup>
              ariaLabel="Startup mode"
              size="sm"
              value={s.startupMode}
              onChange={(v) => updateSettings({ startupMode: v })}
              options={[
                { value: "chat", label: "Chat" },
                { value: "workspace", label: "Workspace" },
                { value: "last", label: "Last used" },
              ]}
            />
          }
        />
        <SettingRow
          id="general-send"
          label="Send with Enter"
          description={s.sendOnEnter ? "Enter sends, Shift+Enter adds a new line." : "Ctrl+Enter sends, Enter adds a new line."}
          control={<Switch checked={s.sendOnEnter} onChange={(v) => updateSettings({ sendOnEnter: v })} ariaLabel="Send with Enter" />}
        />
        <SettingRow
          id="general-autotitle"
          label="Auto-title chats"
          description="Names new chats from their first message with a small extra request."
          control={<Switch checked={s.autoTitle} onChange={(v) => updateSettings({ autoTitle: v })} ariaLabel="Auto-title chats" />}
        />
        <SettingRow
          id="general-utility"
          label="Utility model for titles & compaction"
          description="Used for titles, conversation summaries and commit messages. “Same as chat” uses each conversation's model."
          control={<ModelField purpose="utility" value={s.utilityModel} allowNone onChange={(ref) => updateSettings({ utilityModel: ref })} />}
        />
      </SettingGroup>

      <SettingGroup title="Voice & Talk-to-AI" description="Speak to any model via speech-to-text, with optional spoken replies.">
        <SettingRow
          id="general-voice-autosend"
          label="Talk to AI (auto-send voice)"
          description="Automatically send transcribed voice messages to the active model."
          control={<Switch checked={voice.autoSend} onChange={(v) => patchVoice({ autoSend: v })} ariaLabel="Talk to AI (auto-send voice)" />}
        />
        <SettingRow
          id="general-voice-autospeak"
          label="Speak AI replies aloud"
          description="Read assistant responses aloud after you send a voice message."
          control={<Switch checked={voice.autoSpeak} onChange={(v) => patchVoice({ autoSpeak: v })} ariaLabel="Speak AI replies aloud" />}
        />
        <SettingRow
          id="general-voice-continuous"
          label="Hands-free loop"
          description="Automatically start listening again after the AI finishes speaking."
          control={
            <Switch
              checked={voice.continuous}
              disabled={!voice.autoSend || !voice.autoSpeak}
              onChange={(v) => patchVoice({ continuous: v })}
              ariaLabel="Hands-free loop"
            />
          }
        />
        <SettingRow
          id="general-voice-stt"
          label="Speech-to-Text (STT) model"
          description="Model used to transcribe your microphone recording."
          control={
            <Select
              size="sm"
              ariaLabel="Speech-to-Text model"
              width={220}
              value={voice.sttModel ?? "__auto__"}
              options={sttOptions}
              onChange={(v) => patchVoice({ sttModel: v === "__auto__" ? null : v })}
            />
          }
        />
        <SettingRow
          id="general-voice-tts"
          label="Text-to-Speech (TTS) model"
          description="Voice engine used to read replies aloud."
          control={
            <Select
              size="sm"
              ariaLabel="Text-to-Speech model"
              width={220}
              value={voice.ttsModel ?? "__browser__"}
              options={ttsOptions}
              onChange={(v) => patchVoice({ ttsModel: v === "__browser__" ? null : v })}
            />
          }
        />
        <SettingRow
          id="general-voice-tts-voice"
          label="Speech voice & speed"
          description="Voice persona and playback speed for spoken replies."
          control={
            <span className="st-inline">
              <Select
                size="sm"
                ariaLabel="Speech voice"
                width={120}
                value={voice.ttsVoice}
                options={ttsVoiceOptions}
                onChange={(v) => patchVoice({ ttsVoice: v })}
              />
              <Select
                size="sm"
                ariaLabel="Speech speed"
                width={84}
                value={String(voice.ttsSpeed)}
                options={VOICE_TTS_SPEEDS.map((sp) => ({ value: String(sp), label: sp === 1 ? "1.0×" : `${sp}×` }))}
                onChange={(v) => patchVoice({ ttsSpeed: Number(v) })}
              />
            </span>
          }
        />
      </SettingGroup>

      <SettingGroup title="Notifications" description="Shown only while RouterChat is not the focused window.">
        <SettingRow
          id="general-notify-approvals"
          label="Notify when approval is needed"
          control={<Switch checked={s.notifications.approvals} onChange={(v) => notify({ approvals: v })} ariaLabel="Notify when approval is needed" />}
        />
        <SettingRow
          id="general-notify-finished"
          label="Notify when a long run finishes"
          description="Runs shorter than this many seconds don't notify."
          control={
            <span className="st-inline">
              <NumberField
                ariaLabel="Minimum run length in seconds"
                size="sm"
                min={0}
                max={3600}
                step={5}
                value={s.notifications.minRunSeconds}
                onChange={(v) => notify({ minRunSeconds: v ?? 0 })}
              />
              <span className="st-unit">s</span>
              <Switch checked={s.notifications.runFinished} onChange={(v) => notify({ runFinished: v })} ariaLabel="Notify when a long run finishes" />
            </span>
          }
        />
        <SettingRow
          id="general-notify-sound"
          label="Notification sound"
          control={<Switch checked={s.notifications.sound} onChange={(v) => notify({ sound: v })} ariaLabel="Notification sound" />}
        />
      </SettingGroup>

      <SettingGroup title="Windows">
        <SettingRow
          id="general-tray"
          label="Close to tray"
          description={
            s.remoteOn
              ? "Always on while remote control is enabled, so your phone keeps working."
              : "The close button hides RouterChat to the tray. Running agents keep working; quit from the tray menu."
          }
          control={<Switch checked={s.closeToTray || s.remoteOn} disabled={s.remoteOn} onChange={(v) => desktop({ closeToTray: v })} ariaLabel="Close to tray" />}
        />
        <SettingRow
          id="general-autostart"
          label="Launch at login"
          description="Start RouterChat in the background when you sign in to Windows."
          control={<Switch checked={s.launchAtLogin} onChange={(v) => desktop({ launchAtLogin: v })} ariaLabel="Launch at login" />}
        />
        <SettingRow
          id="general-quickask"
          label="Quick-ask hotkey"
          description="Opens a small ask window from any app. Click to record a shortcut; Backspace clears it."
          control={<QuickAskRecorder />}
        />
      </SettingGroup>

      <SettingGroup title="Advanced">
        <SettingRow
          id="general-dev"
          label="Developer mode"
          description="Adds role insert, assistant prefill and generate-from-history to the composer's ⋯ menu."
          control={<Switch checked={s.developerMode} onChange={(v) => updateSettings({ developerMode: v })} ariaLabel="Developer mode" />}
        />
      </SettingGroup>
    </div>
  );
}
