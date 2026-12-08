// Settings ▸ General (§2.13): startup mode, sending, titles, utility model, notifications, tray, autostart, quick ask.
import type { ConvMode } from "../../core/types";
import { updateSettings } from "../../state/actions";
import { shallowEqual } from "../../state/createStore";
import { useSettings } from "../../state/hooks";
import { NumberField } from "../../ui/NumberField";
import { Segmented } from "../../ui/Segmented";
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
  }), shallowEqual);
  const meta = sectionMeta("general")!;
  const notify = (patch: Partial<typeof s.notifications>) => updateSettings((x) => ({ ...x, notifications: { ...x.notifications, ...patch } }));
  const desktop = (patch: Partial<{ closeToTray: boolean; launchAtLogin: boolean }>) => updateSettings((x) => ({ ...x, desktop: { ...x.desktop, ...patch } }));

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
