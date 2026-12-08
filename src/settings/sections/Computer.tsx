// Settings ▸ Computer use (§2.13): window behaviour, screenshot size and count, settle delay, failsafe, explainer.
import { updateSettings } from "../../state/actions";
import { useSettings } from "../../state/hooks";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/icons";
import { Select } from "../../ui/Select";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Slider } from "../../ui/Slider";
import { Switch } from "../../ui/Switch";
import { toast } from "../../ui/registry/toastStore";
import type { Settings } from "../../core/types";
import { SectionHeader } from "../common";
import { sectionMeta } from "../entries";

const WIDTHS = [1024, 1280, 1366, 1600, 1920];

function widthLabel(w: number): string {
  return `Up to ${w}px wide${w === 1280 ? " (recommended)" : w < 1280 ? " (cheaper)" : " (sharper, more tokens)"}`;
}

type ComputerSettings = Settings["computer"];

export default function ComputerSection(): JSX.Element {
  const c = useSettings((s) => s.computer);
  const meta = sectionMeta("computer")!;
  const set = (patch: Partial<ComputerSettings>) => updateSettings((s) => ({ ...s, computer: { ...s.computer, ...patch } }));
  const widths = WIDTHS.includes(c.maxWidth) ? WIDTHS : [...WIDTHS, c.maxWidth].sort((a, b) => a - b);

  return (
    <div className="st-section">
      <SectionHeader
        title={meta.title}
        description="Turn it on per chat from the composer's + menu (or /computer). The model then sees screenshots and controls the mouse and keyboard."
      />

      <div className="st-callout" data-anchor="computer-failsafe">
        <Icon name="shield" size={16} />
        <div>
          <strong>Emergency stop.</strong> Press Esc in RouterChat, or move the mouse into the top-left corner of the screen, to stop the model at once. In every
          permission mode except Full access it asks before each click or keystroke.
        </div>
      </div>

      <SettingGroup title="Behaviour">
        <SettingRow
          id="computer-hide"
          label="Minimize while working"
          description="RouterChat gets out of the way while the model uses the computer; it comes back to ask for approval and when done."
          control={<Switch checked={c.hideWindow} onChange={(v) => set({ hideWindow: v })} ariaLabel="Minimize while working" />}
        />
        <SettingRow
          id="computer-settle"
          label="Settle delay"
          description="Wait after each action before the next screenshot, so menus and pages finish drawing."
          control={
            <span className="st-slider">
              <Slider ariaLabel="Settle delay" min={0} max={3000} step={100} value={c.settleMs} format={(v) => `${v} ms`} onChange={(v) => set({ settleMs: v })} />
            </span>
          }
        />
      </SettingGroup>

      <SettingGroup title="Screenshots">
        <SettingRow
          id="computer-width"
          label="Max screenshot width"
          description="Screenshots are scaled down to this width before they're sent."
          control={
            <Select
              ariaLabel="Max screenshot width"
              size="sm"
              value={String(c.maxWidth)}
              onChange={(v) => set({ maxWidth: Number(v) })}
              options={widths.map((w) => ({ value: String(w), label: widthLabel(w) }))}
            />
          }
        />
        <SettingRow
          id="computer-keep"
          label="Screenshots sent per request"
          description="Older screenshots in the conversation are left out of the request to save tokens."
          control={
            <span className="st-slider">
              <Slider ariaLabel="Screenshots sent per request" min={1} max={10} step={1} value={c.keepScreens} format={(v) => String(v)} onChange={(v) => set({ keepScreens: v })} />
            </span>
          }
        />
      </SettingGroup>

      <SettingGroup title="Introduction">
        <SettingRow
          id="computer-explainer"
          label="Show explainer again"
          description="The dialog that explains computer use before you turn it on in a chat."
          control={
            <Button
              size="sm"
              disabled={!c.explainerSeen}
              onClick={() => {
                set({ explainerSeen: false });
                toast.show({ text: "The explainer will show the next time you turn on computer use.", tone: "ok" });
              }}
            >
              {c.explainerSeen ? "Show again" : "Will show next time"}
            </Button>
          }
        />
      </SettingGroup>
    </div>
  );
}
