// Settings ▸ Appearance (§2.13). Changes are written to settings immediately; P99 re-runs applyAppearance on every
// appearance change, so the whole app previews live.
import type { Settings } from "../../core/types";
import { updateSettings } from "../../state/actions";
import { shallowEqual } from "../../state/createStore";
import { useSettings } from "../../state/hooks";
import { Segmented } from "../../ui/Segmented";
import { Select } from "../../ui/Select";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Slider } from "../../ui/Slider";
import { Switch } from "../../ui/Switch";
import { TextField } from "../../ui/TextField";
import { SectionHeader, useDraftText } from "../common";
import { sectionMeta } from "../entries";

const ACCENTS: { value: Settings["accent"]; label: string }[] = [
  { value: "indigo", label: "Indigo" },
  { value: "blue", label: "Blue" },
  { value: "teal", label: "Teal" },
  { value: "orange", label: "Orange" },
  { value: "pink", label: "Pink" },
];

export const FONT_SCALE_MIN = 0.875;
export const FONT_SCALE_MAX = 1.25;

function AccentPicker(p: { value: Settings["accent"]; onChange: (v: Settings["accent"]) => void }): JSX.Element {
  const move = (dir: 1 | -1) => {
    const i = ACCENTS.findIndex((a) => a.value === p.value);
    const next = ACCENTS[(i + dir + ACCENTS.length) % ACCENTS.length];
    p.onChange(next.value);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.st-swatch[data-accent="${next.value}"]`)?.focus());
  };
  return (
    <div className="st-swatches" role="radiogroup" aria-label="Accent colour">
      {ACCENTS.map((a) => {
        const on = a.value === p.value;
        return (
          <button
            key={a.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={a.label}
            title={a.label}
            tabIndex={on ? 0 : -1}
            data-accent={a.value}
            className={`st-swatch${on ? " is-on" : ""}`}
            onClick={() => p.onChange(a.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                e.preventDefault();
                move(1);
              } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                e.preventDefault();
                move(-1);
              }
            }}
          />
        );
      })}
    </div>
  );
}

export default function AppearanceSection(): JSX.Element {
  const s = useSettings(
    (x) => ({
      theme: x.theme,
      accent: x.accent,
      density: x.density,
      fontScale: x.fontScale,
      codeFont: x.codeFont,
      showStats: x.showStats,
      reduceMotion: x.reduceMotion,
      artifactsAutoOpen: x.artifactsAutoOpen,
    }),
    shallowEqual,
  );
  const meta = sectionMeta("appearance")!;
  const codeFont = useDraftText(s.codeFont, (v) => updateSettings({ codeFont: v.trim() }), 500);

  return (
    <div className="st-section">
      <SectionHeader title={meta.title} description={meta.description} />

      <div className="st-preview" aria-hidden="true">
        <div className="st-preview-bubble">How do I reverse a list in Python?</div>
        <div className="st-preview-text">
          Use slicing or the built-in <code className="st-preview-code">reversed()</code>:
        </div>
        <pre className="st-preview-pre">items[::-1]  # new list{"\n"}items.reverse()  # in place</pre>
        <span className="st-preview-accent">Accent</span>
      </div>

      <SettingGroup title="Theme">
        <SettingRow
          id="appearance-theme"
          label="Theme"
          description="System follows Windows' light or dark setting."
          control={
            <Segmented<Settings["theme"]>
              ariaLabel="Theme"
              size="sm"
              value={s.theme}
              onChange={(v) => updateSettings({ theme: v })}
              options={[
                { value: "system", label: "System", icon: "monitor" },
                { value: "light", label: "Light", icon: "sun" },
                { value: "dark", label: "Dark", icon: "moon" },
              ]}
            />
          }
        />
        <SettingRow id="appearance-accent" label="Accent colour" control={<AccentPicker value={s.accent} onChange={(v) => updateSettings({ accent: v })} />} />
        <SettingRow
          id="appearance-density"
          label="Density"
          control={
            <Segmented<Settings["density"]>
              ariaLabel="Density"
              size="sm"
              value={s.density}
              onChange={(v) => updateSettings({ density: v })}
              options={[
                { value: "comfortable", label: "Comfortable" },
                { value: "compact", label: "Compact" },
              ]}
            />
          }
        />
      </SettingGroup>

      <SettingGroup title="Text">
        <SettingRow
          id="appearance-font"
          label="Font size"
          description="Scales all text in the app."
          control={
            <span className="st-slider">
              <Slider
                ariaLabel="Font size"
                min={FONT_SCALE_MIN}
                max={FONT_SCALE_MAX}
                step={0.0625}
                marks={[1]}
                value={s.fontScale}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(v) => updateSettings({ fontScale: Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, v)) })}
              />
            </span>
          }
        />
        <SettingRow
          id="appearance-codefont"
          label="Code font"
          description="Font family for code blocks, paths and the terminal. Empty uses Cascadia Code or Consolas."
          control={
            <TextField
              size="sm"
              monospace
              placeholder="Cascadia Code"
              aria-label="Code font"
              value={codeFont.value}
              onChange={(e) => codeFont.onChange(e.target.value)}
              onBlur={codeFont.onBlur}
              spellCheck={false}
            />
          }
        />
        <SettingRow
          id="appearance-stats"
          label="Message stats"
          description="Tokens, cost and speed under each reply."
          control={
            <Select<Settings["showStats"]>
              ariaLabel="Message stats"
              size="sm"
              value={s.showStats}
              onChange={(v) => updateSettings({ showStats: v })}
              options={[
                { value: "hover", label: "On hover" },
                { value: "always", label: "Always" },
                { value: "never", label: "Never" },
              ]}
            />
          }
        />
      </SettingGroup>

      <SettingGroup title="Motion and panes">
        <SettingRow
          id="appearance-motion"
          label="Reduce motion"
          description="System follows Windows' “Show animations” setting."
          control={
            <Segmented<Settings["reduceMotion"]>
              ariaLabel="Reduce motion"
              size="sm"
              value={s.reduceMotion}
              onChange={(v) => updateSettings({ reduceMotion: v })}
              options={[
                { value: "system", label: "System" },
                { value: "on", label: "On" },
                { value: "off", label: "Off" },
              ]}
            />
          }
        />
        <SettingRow
          id="appearance-artifacts"
          label="Open Artifacts automatically"
          description="Show the Artifacts pane when a reply creates its first artifact."
          control={<Switch checked={s.artifactsAutoOpen} onChange={(v) => updateSettings({ artifactsAutoOpen: v })} ariaLabel="Open Artifacts automatically" />}
        />
      </SettingGroup>
    </div>
  );
}
