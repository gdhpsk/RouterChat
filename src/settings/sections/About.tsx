// Settings ▸ About (§2.13): version, updates (P07 commands), channel, release notes, licenses, logs, setup again.
import { useState } from "react";
import type { Settings } from "../../core/types";
import { appInfo, checkUpdate, installUpdate, type UpdateInfo } from "../../core/rust";
import { flushPersistence, runBeforeQuitHooks, updateSettings } from "../../state/actions";
import { useSettings, useUi } from "../../state/hooks";
import { openPage, setUpdateAvailable } from "../../state/ui";
import { Button } from "../../ui/Button";
import { Disclosure } from "../../ui/Disclosure";
import { Icon } from "../../ui/icons";
import { InlineError } from "../../ui/InlineError";
import { openExternal } from "../../ui/openExternal";
import { Select } from "../../ui/Select";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { SimpleMarkdown } from "../../ui/SimpleMarkdown";
import { Switch } from "../../ui/Switch";
import { runCommand } from "../../ui/registry/commands";
import { errText, openFolder, SectionHeader, useAsync } from "../common";
import { sectionMeta } from "../entries";

export const RELEASES_URL = "https://github.com/gdhpsk/RouterChat/releases";

const LICENSES: { name: string; license: string }[] = [
  { name: "Tauri and its plugins", license: "MIT or Apache-2.0" },
  { name: "React, React DOM", license: "MIT" },
  { name: "react-markdown, remark-gfm, remark-math, rehype-katex", license: "MIT" },
  { name: "KaTeX", license: "MIT" },
  { name: "Mermaid", license: "MIT" },
  { name: "highlight.js, lowlight", license: "BSD-3-Clause, MIT" },
  { name: "xterm.js", license: "MIT" },
  { name: "Sucrase", license: "MIT" },
  { name: "idb-keyval", license: "Apache-2.0" },
  { name: "reqwest, tokio, axum, serde", license: "MIT or Apache-2.0" },
  { name: "portable-pty", license: "MIT" },
  { name: "keyring", license: "MIT or Apache-2.0" },
  { name: "Inter, Cascadia Code (fonts, when installed)", license: "SIL Open Font License 1.1" },
];

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "none"; at: number }
  | { kind: "available"; info: Pick<UpdateInfo, "version"> & Partial<UpdateInfo> }
  | { kind: "installing" }
  | { kind: "error"; message: string };

function friendlyUpdateError(e: unknown): string {
  const t = errText(e);
  if (/not configured|pubkey|placeholder/i.test(t)) return "Updates aren't configured for this build.";
  if (/not allowed|not found|unknown command|command .* not/i.test(t)) return "Update checks aren't available in this build.";
  return t;
}

async function restartToUpdate(): Promise<void> {
  // P07's command flushes and runs the before-quit hooks first; fall back to doing that here
  if (await runCommand("app.installUpdate")) return;
  await runBeforeQuitHooks();
  await flushPersistence();
  await installUpdate();
}

export default function AboutSection(): JSX.Element {
  const meta = sectionMeta("about")!;
  const info = useAsync(appInfo);
  const banner = useUi((s) => s.update);
  const channel = useSettings((s) => s.desktop.updateChannel);
  const auto = useSettings((s) => s.desktop.checkUpdates);
  const [upd, setUpd] = useState<UpdateState>(banner ? { kind: "available", info: banner } : { kind: "idle" });
  const setDesktop = (patch: Partial<Settings["desktop"]>) => updateSettings((s) => ({ ...s, desktop: { ...s.desktop, ...patch } }));

  const check = async () => {
    setUpd({ kind: "checking" });
    try {
      const r = await checkUpdate();
      if (r) {
        setUpd({ kind: "available", info: r });
        setUpdateAvailable({ version: r.version, notes: r.notes ?? undefined });
      } else setUpd({ kind: "none", at: Date.now() });
    } catch (e) {
      setUpd({ kind: "error", message: friendlyUpdateError(e) });
    }
  };

  const install = async () => {
    setUpd({ kind: "installing" });
    try {
      await restartToUpdate();
    } catch (e) {
      setUpd({ kind: "error", message: friendlyUpdateError(e) });
    }
  };

  const available = upd.kind === "available" ? upd.info : null;

  return (
    <div className="st-section">
      <SectionHeader title={meta.title} description={meta.description} />

      <div className="st-about">
        <Icon name="sparkles" size={20} />
        <div>
          <div className="st-about-name">RouterChat</div>
          <div className="st-muted" data-anchor="about-version">
            {info.data ? `Version ${info.data.version}` : info.status === "error" ? "Version unavailable" : "Version …"}
            {info.data?.webviewVersion ? ` · WebView2 ${info.data.webviewVersion}` : ""}
          </div>
        </div>
      </div>

      <SettingGroup title="Updates">
        <SettingRow
          id="about-updates"
          label={available ? `RouterChat ${available.version} is available` : "Check for updates"}
          description={
            upd.kind === "none"
              ? "You're up to date."
              : upd.kind === "checking"
                ? "Checking…"
                : upd.kind === "installing"
                  ? "Downloading the update. RouterChat restarts when it's installed."
                  : available
                    ? "Your chats are saved before RouterChat restarts."
                    : "Updates come from GitHub Releases."
          }
          control={
            available || upd.kind === "installing" ? (
              <Button size="sm" variant="primary" loading={upd.kind === "installing"} onClick={() => void install()}>
                Restart to update
              </Button>
            ) : (
              <Button size="sm" loading={upd.kind === "checking"} onClick={() => void check()}>
                Check for updates
              </Button>
            )
          }
        />
        {upd.kind === "error" && (
          <div className="st-pad">
            <InlineError message={upd.message} onRetry={() => void check()} />
          </div>
        )}
        {available?.notes && (
          <div className="st-pad st-notes">
            <SimpleMarkdown text={available.notes} />
          </div>
        )}
        <SettingRow
          id="about-auto"
          label="Check automatically"
          description="Look for updates when RouterChat starts."
          control={<Switch checked={auto} onChange={(v) => setDesktop({ checkUpdates: v })} ariaLabel="Check for updates automatically" />}
        />
        <SettingRow
          id="about-channel"
          label="Update channel"
          description={channel === "beta" ? "Beta builds arrive earlier and may have rough edges." : "Stable releases only."}
          control={
            <Select<Settings["desktop"]["updateChannel"]>
              ariaLabel="Update channel"
              size="sm"
              value={channel}
              onChange={(v) => setDesktop({ updateChannel: v })}
              options={[
                { value: "stable", label: "Stable" },
                { value: "beta", label: "Beta" },
              ]}
            />
          }
        />
        <SettingRow
          id="about-notes"
          label="Release notes"
          control={
            <Button size="sm" variant="secondary" iconRight="external" onClick={() => void openExternal(RELEASES_URL)}>
              Open on GitHub
            </Button>
          }
        />
      </SettingGroup>

      <SettingGroup title="Help">
        <SettingRow
          id="about-logs"
          label="Logs folder"
          description="Useful when reporting a problem."
          control={
            <Button size="sm" icon="folder-open" disabled={!info.data} onClick={() => info.data && void openFolder(info.data.logDir)}>
              Open logs folder
            </Button>
          }
        />
        <SettingRow
          id="about-setup"
          label="Run setup again"
          description="Shows the first-run setup: provider, default model and how you use RouterChat. Nothing is reset."
          control={
            <Button size="sm" onClick={() => openPage({ kind: "onboarding", step: 0 })}>
              Run setup
            </Button>
          }
        />
      </SettingGroup>

      <SettingGroup title="Licenses">
        <div className="st-pad" data-anchor="about-licenses">
          <Disclosure title="Open-source components">
            <ul className="st-licenses">
              {LICENSES.map((l) => (
                <li key={l.name}>
                  <span>{l.name}</span>
                  <span className="st-muted">{l.license}</span>
                </li>
              ))}
            </ul>
          </Disclosure>
        </div>
      </SettingGroup>
    </div>
  );
}
