// Title-bar RemoteBadge (remote-control.md §10, SPEC §2.17): grey "Remote" when idle, green "Remote · 2" with
// connected devices, amber "Pairing 9:41" while a pairing ticket is open. The popover lists devices and offers
// Pair a device / Stop remote / Settings…. Also hosts the reconnect dialog for known devices on a new IP (§4.9).
import "./remote.css";
import { useEffect, useRef, useState } from "react";
import { useStore } from "../state/createStore";
import { openOverlay, openSettings } from "../state/ui";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { Icon } from "../ui/icons";
import { Popover } from "../ui/Popover";
import { Tooltip } from "../ui/Tooltip";
import { setRemoteEnabled } from "./bridge";
import { answerReconnect, attachBridge, refreshStatus } from "./runtime";
import { connectedDevices, remoteStore } from "./store";

/** Rust reports epoch ms; tolerate seconds. */
export function toMs(t: number | null | undefined): number | null {
  if (!t) return null;
  return t < 1e12 ? t * 1000 : t;
}

export function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function Badge(): JSX.Element {
  const status = useStore(remoteStore, (s) => s.status);
  const error = useStore(remoteStore, (s) => s.error);
  const busy = useStore(remoteStore, (s) => s.busy);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const until = toMs(status?.pairingOpenUntil);
  const now = useNow(!!until);
  const pairing = !!until && until > now;
  const devices = connectedDevices(status);
  const failed = !!(error || status?.error) && !status?.running;

  useEffect(() => {
    void attachBridge().then(refreshStatus);
  }, []);

  let tone: "neutral" | "ok" | "warn" | "danger" = "neutral";
  let label = "Remote";
  if (failed) {
    tone = "danger";
    label = "Remote · error";
  } else if (pairing) {
    tone = "warn";
    label = "Pairing";
  } else if (devices.length) {
    tone = "ok";
    label = `Remote · ${devices.length}`;
  } else if (busy && !status?.running) label = "Remote…";

  const tip = failed
    ? `Remote control isn't running: ${error ?? status?.error ?? ""}`
    : devices.length
      ? `Connected: ${devices.map((d) => d.name).join(", ")}`
      : pairing
        ? "A pairing code is open"
        : status?.running
          ? "Remote control is on · no devices connected"
          : "Remote control is starting";

  return (
    <>
      <Tooltip content={tip} side="bottom">
        <button
          ref={ref}
          type="button"
          className="rm-badge"
          data-tone={tone}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={`${label}. ${tip}`}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name={failed ? "warning" : "phone"} size={14} />
          <span>{label}</span>
          {pairing && until && <span className="rm-badge-time">{fmtCountdown(until - now)}</span>}
        </button>
      </Tooltip>
      <Popover open={open} onOpenChange={setOpen} anchorRef={ref} placement="bottom-end" label="Remote control">
        <div className="rm-pop">
          <div className="rm-pop-head">
            <Icon name="phone" size={16} />
            <span>Remote control</span>
          </div>
          <div className="rm-pop-sub">
            {failed
              ? `Not running: ${error ?? status?.error ?? "unknown error"}`
              : status?.running
                ? `Listening on ${status.listening.join(" and ")}`
                : "Starting…"}
          </div>
          {devices.length > 0 ? (
            <ul className="rm-pop-list" aria-label="Connected devices">
              {devices.map((d) => (
                <li key={d.id} className="rm-pop-item">
                  <span className="rm-online is-on" aria-hidden />
                  <span>{d.name}</span>
                  <span className="rm-dim">{d.ip}</span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="rm-pop-sub">No devices connected.</div>
          )}
          <div className="rm-pop-actions">
            <Button
              size="sm"
              variant="primary"
              icon="qr"
              onClick={() => {
                setOpen(false);
                openOverlay({ kind: "custom", id: "remote-pair" });
              }}
            >
              Pair a device
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon="stop"
              onClick={() => {
                setOpen(false);
                setRemoteEnabled(false);
              }}
            >
              Stop remote
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="settings"
              onClick={() => {
                setOpen(false);
                openSettings("remote");
              }}
            >
              Settings…
            </Button>
          </div>
        </div>
      </Popover>
    </>
  );
}

/** "Pixel 8 reconnected from a new address (192.168.1.23) · Allow · Revoke" (SPEC §2.17). */
export function ReconnectDialog(): JSX.Element | null {
  const list = useStore(remoteStore, (s) => s.reconnects);
  // "Later" hides the dialog; the request stays listed in Settings ▸ Remote control until answered
  const [later, setLater] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const req = list.find((r) => !later.includes(`${r.deviceId}|${r.newIp}`)) ?? null;
  if (!req) return null;
  const answer = (allow: boolean) => {
    setBusy(true);
    answerReconnect(req.deviceId, allow).finally(() => setBusy(false));
  };
  return (
    <Dialog
      open
      modal
      size="sm"
      onClose={() => setLater((l) => [...l, `${req.deviceId}|${req.newIp}`])}
      title="Device on a new address"
      description={`${req.deviceName} reconnected from a new address (${req.newIp}).`}
      footer={
        <div className="rm-footer">
          <Button variant="danger" disabled={busy} onClick={() => answer(false)}>
            Revoke
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => answer(true)}>
            Allow
          </Button>
        </div>
      }
    >
      <p className="rm-confirm-meta">
        It was last connected from {req.oldIp || "another address"}. Allow it if you moved networks. If you don't recognise this, revoke it: the
        device has to pair again.
      </p>
    </Dialog>
  );
}

export default function RemoteBadge(): JSX.Element {
  return (
    <ErrorBoundary region="remote-badge" compact>
      <Badge />
      <ReconnectDialog />
    </ErrorBoundary>
  );
}
