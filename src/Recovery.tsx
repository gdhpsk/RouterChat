// Full-window bootstrap recovery and migration progress views (SPEC §2.15b, §5 P99).
import { useState } from "react";
import { downloadBlob, localDay } from "./core/format";
import { openDataDir } from "./core/rust";
import {
  BootstrapError,
  exportRawBackup,
  isMigrationPaused,
  resetDatabase,
  retryMigration,
  skipMigration,
} from "./state/actions";
import { Button } from "./ui/Button";
import { Icon } from "./ui/icons";
import { InlineError } from "./ui/InlineError";

export function MigrationProgress({ done, total }: { done: number; total: number }): JSX.Element {
  const pct = total > 0 ? Math.min(100, Math.max(0, Math.round((done / total) * 100))) : 0;
  return (
    <div className="rc-boot" role="status" aria-live="polite">
      <div className="rc-boot-card">
        <div className="rc-boot-head">
          <span className="rc-boot-icon rc-boot-icon--info" aria-hidden="true">
            <Icon name="sparkles" size={16} />
          </span>
          <div>
            <h1 className="rc-boot-title">Upgrading your chats…</h1>
            <p className="rc-boot-sub">
              {done} of {total} — please keep RouterChat open while your history upgrades.
            </p>
          </div>
        </div>
        <div className="rc-boot-bar" role="progressbar" aria-valuenow={done} aria-valuemin={0} aria-valuemax={total}>
          <div className="rc-boot-bar-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>
    </div>
  );
}

export interface RecoveryProps {
  error: unknown;
  onRetry: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown startup error.");
}

function errorDetails(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const parts = [`${error.name}: ${error.message}`];
  if (error instanceof BootstrapError) parts.push(`Code: ${error.code}`);
  if (error.stack) parts.push(error.stack);
  if (error instanceof BootstrapError && error.cause instanceof Error) {
    parts.push(`Caused by: ${error.cause.name}: ${error.cause.message}`);
    if (error.cause.stack) parts.push(error.cause.stack);
  }
  return parts.join("\n\n");
}

export function Recovery({ error, onRetry }: RecoveryProps): JSX.Element {
  const migrationError = error instanceof BootstrapError && error.code === "migration_failed";
  const paused = isMigrationPaused(error);
  const [busy, setBusy] = useState<"retry" | "skip" | "export" | "reset" | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);

  const handleRetry = async () => {
    setBusy("retry");
    setStatus(null);
    try {
      if (migrationError) await retryMigration();
      onRetry();
    } catch (e) {
      setStatus({ tone: "danger", text: `Retry failed: ${errorMessage(e)}` });
      setBusy(null);
    }
  };

  const handleSkip = async () => {
    setBusy("skip");
    setStatus(null);
    try {
      await skipMigration();
      onRetry();
    } catch (e) {
      setStatus({ tone: "danger", text: `Couldn't skip upgrade: ${errorMessage(e)}` });
      setBusy(null);
    }
  };

  const handleOpenData = async () => {
    setStatus(null);
    try {
      await openDataDir();
    } catch (e) {
      setStatus({ tone: "danger", text: `Couldn't open data folder: ${errorMessage(e)}` });
    }
  };

  const handleExport = async () => {
    setBusy("export");
    setStatus(null);
    try {
      const blob = await exportRawBackup();
      const name = `routerchat-raw-backup-${localDay()}.json`;
      downloadBlob(name, blob);
      setStatus({ tone: "ok", text: `Downloaded raw backup (${name}).` });
    } catch (e) {
      setStatus({ tone: "danger", text: `Export failed: ${errorMessage(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const handleReset = async () => {
    setBusy("reset");
    setStatus(null);
    try {
      const res = await resetDatabase({ backup: true });
      setConfirmReset(false);
      if (res.backupPath) {
        setStatus({ tone: "ok", text: `Backup saved to ${res.backupPath}. Starting fresh…` });
      }
      onRetry();
    } catch (e) {
      setStatus({ tone: "danger", text: `Start fresh failed: ${errorMessage(e)}` });
      setBusy(null);
    }
  };

  const title = migrationError ? "Upgrade paused" : "RouterChat couldn't open its data.";
  const subtitle = migrationError
    ? paused
      ? "Upgrading your v0.3 history failed twice, so automatic retry is paused. Your old data is untouched."
      : "Your old data is untouched. You can retry the upgrade, skip it for now, or export a raw backup."
    : "Local storage could not be initialized. You can retry, inspect your data folder, export a raw backup, or start fresh.";

  return (
    <div className="rc-boot" role="alert">
      <div className="rc-boot-card">
        <div className="rc-boot-head">
          <span className={`rc-boot-icon${migrationError ? " rc-boot-icon--warn" : ""}`} aria-hidden="true">
            <Icon name="warning" size={16} />
          </span>
          <div>
            <h1 className="rc-boot-title">{title}</h1>
            <p className="rc-boot-sub">{subtitle}</p>
          </div>
        </div>

        <InlineError message={errorMessage(error)} details={errorDetails(error)} />

        <div className="rc-boot-actions">
          <Button variant="primary" icon="refresh" loading={busy === "retry"} disabled={busy !== null} onClick={() => void handleRetry()}>
            Retry
          </Button>
          {migrationError && (
            <Button variant="secondary" loading={busy === "skip"} disabled={busy !== null} onClick={() => void handleSkip()}>
              Skip for now
            </Button>
          )}
          <Button variant="secondary" icon="folder-open" disabled={busy !== null} onClick={() => void handleOpenData()}>
            Open data folder
          </Button>
          <Button variant="secondary" icon="download" loading={busy === "export"} disabled={busy !== null} onClick={() => void handleExport()}>
            Export raw backup
          </Button>
          {!confirmReset && (
            <Button variant="ghost" icon="trash" disabled={busy !== null} onClick={() => setConfirmReset(true)}>
              Start fresh (keeps a backup)
            </Button>
          )}
        </div>

        {confirmReset && (
          <div className="rc-boot-confirm">
            <p className="rc-boot-confirm-text">
              Start fresh will save a raw JSON backup to your data folder and then delete and recreate the local database.
              Your settings and saved API keys are kept.
            </p>
            <div className="rc-boot-actions">
              <Button variant="danger" loading={busy === "reset"} disabled={busy !== null} onClick={() => void handleReset()}>
                Confirm start fresh
              </Button>
              <Button variant="ghost" disabled={busy !== null} onClick={() => setConfirmReset(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {status && <p className={`rc-boot-note rc-boot-note--${status.tone}`}>{status.text}</p>}
      </div>
    </div>
  );
}
