// Settings ▸ Data & storage (§2.13, §3.3): storage use and persistence, export (v2 backup / v0.3-compatible), import,
// debug data, search index, delete all, data and backups folders.
import { useRef, useState } from "react";
import { downloadBlob, localDay } from "../../core/format";
import { appInfo, openDataDir } from "../../core/rust";
import {
  clearDebugData, deleteAllConversations, exportAll, flushPersistence, importFile, rebuildSearchIndex, requestPersistentStorage, storagePersisted, storageUsage,
} from "../../state/actions";
import { confirm } from "../../state/ui";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Checkbox } from "../../ui/Switch";
import { InlineError } from "../../ui/InlineError";
import { SettingGroup, SettingRow } from "../../ui/SettingRow";
import { Spinner } from "../../ui/Spinner";
import { toast } from "../../ui/registry/toastStore";
import { errText, fmtBytes, joinPath, openFolder, SectionHeader, useAsync } from "../common";
import { sectionMeta } from "../entries";

function useBusy(): [string | null, (id: string, fn: () => Promise<void>) => Promise<void>] {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (id: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(id);
    try {
      await fn();
    } catch (e) {
      toast.show({ text: errText(e), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };
  return [busy, run];
}

export default function DataSection(): JSX.Element {
  const meta = sectionMeta("data")!;
  const usage = useAsync(storageUsage);
  const persisted = useAsync(storagePersisted);
  const [busy, run] = useBusy();
  const [replace, setReplace] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const doExport = (compatible: boolean) =>
    run(compatible ? "export-compat" : "export", async () => {
      await flushPersistence().catch(() => undefined);
      const blob = await exportAll(compatible ? { compatible: true } : undefined);
      downloadBlob(`routerchat-${compatible ? "v0.3-export" : "backup"}-${localDay()}.json`, blob);
      toast.show({ text: compatible ? "Exported conversations in the v0.3 format" : "Backup saved", tone: "ok" });
    });

  const doImport = (file: File) =>
    run("import", async () => {
      const r = await importFile(file, { replaceLibrary: replace });
      const parts = [
        `${r.conversations} chat${r.conversations === 1 ? "" : "s"}`,
        r.assistants ? `${r.assistants} assistant${r.assistants === 1 ? "" : "s"}` : "",
        r.prompts ? `${r.prompts} prompt${r.prompts === 1 ? "" : "s"}` : "",
        r.projects ? `${r.projects} project${r.projects === 1 ? "" : "s"}` : "",
      ].filter(Boolean);
      toast.show({ text: `Imported ${parts.join(", ")}${r.skipped ? ` · ${r.skipped} skipped` : ""}`, tone: "ok" });
      usage.reload();
    });

  const protect = () =>
    run("persist", async () => {
      const ok = await requestPersistentStorage();
      persisted.reload();
      toast.show(
        ok
          ? { text: "Your chats are protected from automatic cleanup", tone: "ok" }
          : { text: "Windows didn't grant protection. Keep a backup with Export all.", tone: "warn" },
      );
    });

  const u = usage.data;

  return (
    <div className="st-section">
      <SectionHeader title={meta.title} description={meta.description} />

      <SettingGroup title="Storage">
        <SettingRow
          id="data-storage"
          label="Storage used"
          description={
            usage.status === "error" ? (
              <InlineError message={`Couldn't measure storage: ${usage.error}`} onRetry={usage.reload} />
            ) : u ? (
              `Chats ${fmtBytes(u.chats)} · Images and files ${fmtBytes(u.blobs)} · Debug data ${fmtBytes(u.debug)}`
            ) : (
              "Measuring…"
            )
          }
          control={u ? <span className="st-stat-value st-stat-value--sm">{fmtBytes(u.total)}</span> : usage.status === "loading" ? <Spinner size={14} label="Measuring" /> : null}
        />
        <SettingRow
          id="data-persist"
          label={persisted.data ? "Protected from automatic cleanup" : "May be cleared by Windows under disk pressure"}
          description={persisted.data ? "Windows won't remove RouterChat's data to free space." : "Ask Windows to keep RouterChat's data even when the disk is nearly full."}
          control={
            persisted.data ? (
              <Badge tone="ok">Protected</Badge>
            ) : (
              <Button size="sm" loading={busy === "persist"} disabled={persisted.status === "loading"} onClick={() => void protect()}>
                Request protection
              </Button>
            )
          }
        />
      </SettingGroup>

      <SettingGroup title="Backup">
        <SettingRow
          id="data-export"
          label="Export all"
          description="Full backup: every chat with all versions, projects, assistants, prompts, memory, artifacts, usage and settings (without keys or secrets)."
          control={
            <Button size="sm" variant="primary" icon="download" loading={busy === "export"} onClick={() => void doExport(false)}>
              Export all
            </Button>
          }
        />
        <SettingRow
          id="data-export-compat"
          label="Export compatible"
          description="RouterChat 0.3 format, conversations only. Message versions and library data are not included."
          control={
            <Button size="sm" loading={busy === "export-compat"} onClick={() => void doExport(true)}>
              Export compatible
            </Button>
          }
        />
        <SettingRow
          id="data-import"
          label="Import"
          description="RouterChat 0.3, 1.0-linear and full backup files. Imported chats are added next to yours."
          control={
            <span className="st-inline">
              <Checkbox checked={replace} onChange={setReplace} label="Replace library items" />
              <Button size="sm" icon="upload" loading={busy === "import"} onClick={() => fileRef.current?.click()}>
                Import…
              </Button>
              <input
                ref={fileRef}
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) void doImport(f);
                }}
              />
            </span>
          }
        />
      </SettingGroup>

      <SettingGroup title="Maintenance">
        <SettingRow
          id="data-debug"
          label="Clear debug data"
          description="Deletes stored raw requests and responses (“View raw request”). Chats are not affected."
          control={
            <Button
              size="sm"
              loading={busy === "debug"}
              onClick={() =>
                void confirm({ title: "Clear debug data?", message: "Raw requests and responses of past messages are deleted.", confirmLabel: "Clear" }).then(
                  (ok) => {
                    if (ok)
                      void run("debug", async () => {
                        await clearDebugData();
                        usage.reload();
                        toast.show({ text: "Debug data cleared", tone: "ok" });
                      });
                  },
                )
              }
            >
              Clear
            </Button>
          }
        />
        <SettingRow
          id="data-search"
          label="Rebuild search index"
          description="Use this if message search misses results."
          control={
            <Button
              size="sm"
              loading={busy === "search"}
              onClick={() =>
                void run("search", async () => {
                  await rebuildSearchIndex();
                  toast.show({ text: "Search index rebuilt", tone: "ok" });
                })
              }
            >
              Rebuild
            </Button>
          }
        />
        <SettingRow
          id="data-folder"
          label="Data folder"
          description="Where RouterChat keeps its database, logs and backups."
          control={
            <span className="st-inline">
              <Button size="sm" icon="folder-open" onClick={() => void openDataDir().catch((e) => toast.show({ text: errText(e), tone: "danger" }))}>
                Open data folder
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void appInfo()
                    .then((i) => openFolder(joinPath(i.dataDir, "backups")))
                    .catch((e) => toast.show({ text: errText(e), tone: "danger" }))
                }
              >
                Backups folder
              </Button>
            </span>
          }
        />
      </SettingGroup>

      <SettingGroup title="Danger zone">
        <SettingRow
          id="data-delete"
          danger
          label="Delete all chats"
          description="Deletes every conversation, message, artifact and debug record. Projects, assistants, prompts, memory and settings stay. This can't be undone."
          control={
            <Button
              size="sm"
              variant="danger-solid"
              loading={busy === "delete"}
              onClick={() =>
                void confirm({
                  title: "Delete all chats?",
                  message: "Every conversation is deleted from this PC. Export a backup first if you might need them. Type DELETE to confirm.",
                  confirmLabel: "Delete all chats",
                  danger: true,
                  requireText: "DELETE",
                }).then(
                  (ok) => {
                    if (ok)
                      void run("delete", async () => {
                        await deleteAllConversations();
                        usage.reload();
                        toast.show({ text: "All chats deleted" });
                      });
                  },
                )
              }
            >
              Delete all chats…
            </Button>
          }
        />
      </SettingGroup>
    </div>
  );
}
