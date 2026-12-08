// PairDialog (remote-control.md §6.2, §10): registered as overlay "remote-pair". QR (Rust SVG inserted as a data: image,
// so no markup is injected), address dropdown, short code, countdown, "Pair as view-only", and the confirmation view
// when a device asks to pair. Pairing is open only while this dialog shows.
import "./remote.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../core/format";
import type { Pairing, RemoteUrl } from "../core/rust";
import { errorText } from "../core/tauri";
import { useStore } from "../state/createStore";
import { openSettings } from "../state/ui";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Switch";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/icons";
import { InlineError } from "../ui/InlineError";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";
import { toast } from "../ui/registry/toastStore";
import { fmtCountdown, toMs } from "./RemoteBadge";
import { closePairing, confirmDevice, ensureRunning, openPairing, refreshStatus, restart, setPairDialogOpen } from "./runtime";
import { remoteStore } from "./store";

const KIND_LABEL: Record<RemoteUrl["kind"], string> = { lan: "Wi-Fi / LAN", tailscale: "Tailscale", virtual: "Virtual adapter", loopback: "This PC only" };

/** Preferred address for the QR: LAN, then Tailscale, then anything but loopback. */
export function preferredUrl(urls: RemoteUrl[]): string | null {
  const pick = urls.find((u) => u.kind === "lan") ?? urls.find((u) => u.kind === "tailscale") ?? urls.find((u) => u.kind !== "loopback") ?? urls[0];
  return pick ? pick.url : null;
}

/** "Mozilla/5.0 (Linux; Android 14; Pixel 8) … Chrome/131…" → "Chrome on Android". */
export function shortAgent(ua: string): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iOS/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || ua.slice(0, 60);
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function baseOf(url: string): string {
  const i = url.indexOf("#");
  return (i >= 0 ? url.slice(0, i) : url).replace(/\/+$/, "");
}

export default function PairDialog(p: { props?: Record<string, unknown>; onClose: () => void }): JSX.Element {
  const status = useStore(remoteStore, (s) => s.status);
  const pairReq = useStore(remoteStore, (s) => s.pairRequest);
  const pairEvent = useStore(remoteStore, (s) => s.pairEvent);
  const [phase, setPhase] = useState<"starting" | "ready" | "error">("starting");
  const [error, setError] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState(p.props?.readOnly === true);
  const [urlBase, setUrlBase] = useState<string | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [attempt, setAttempt] = useState(0);
  const openedAt = useRef(Date.now());
  const genSeq = useRef(0);

  // pairing stays open only while the dialog is mounted
  useEffect(() => {
    setPairDialogOpen(true);
    return () => {
      setPairDialogOpen(false);
      closePairing();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setPhase("starting");
    void (async () => {
      if (attempt > 0) await restart();
      const ok = await ensureRunning();
      if (!alive) return;
      if (!ok) {
        setError(remoteStore.get().error ?? "Remote control couldn't start.");
        setPhase("error");
        return;
      }
      await refreshStatus();
      if (alive) setPhase("ready");
    })();
    return () => {
      alive = false;
    };
  }, [attempt]);

  const urls = useMemo(() => status?.urls ?? [], [status?.urls]);
  useEffect(() => {
    if (phase !== "ready") return;
    if (urlBase && urls.some((u) => u.url === urlBase)) return;
    setUrlBase(preferredUrl(urls));
  }, [phase, urls, urlBase]);

  const generate = useCallback(async () => {
    if (!urlBase) return;
    const my = ++genSeq.current;
    setLoading(true);
    setError(null);
    try {
      const pr = await openPairing(urlBase, readOnly);
      if (my === genSeq.current) setPairing(pr);
    } catch (e) {
      if (my === genSeq.current) setError(errorText(e));
    } finally {
      if (my === genSeq.current) setLoading(false);
    }
  }, [urlBase, readOnly]);

  useEffect(() => {
    if (phase === "ready" && urlBase) void generate();
  }, [phase, urlBase, generate]);

  // the 5th wrong code burns the ticket: Rust audits "pairing-burned" → new code
  useEffect(() => {
    if (!pairEvent || pairEvent.at < openedAt.current) return;
    if (pairEvent.kind === "burned") {
      setNotice("Too many wrong codes: new code generated");
      void generate();
    } else if (pairEvent.kind === "denied") {
      setNotice(`${pairEvent.device || "The device"} was not allowed. Pairing is still open.`);
      void generate();
    }
  }, [pairEvent?.at]);

  const expiresAt = toMs(pairing?.expiresAt);
  useEffect(() => {
    if (!expiresAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [expiresAt]);
  const expired = !!expiresAt && expiresAt <= now;

  const paired = pairEvent && pairEvent.kind === "paired" && pairEvent.at >= openedAt.current ? pairEvent : null;

  const answer = async (allow: boolean, ro: boolean) => {
    if (!pairReq) return;
    setConfirming(true);
    try {
      await confirmDevice(pairReq.pendingId, allow, ro);
      if (!allow) {
        setNotice(`${pairReq.deviceName} was not allowed.`);
        void generate();
      }
    } catch (e) {
      toast.show({ text: `Couldn't answer the request: ${errorText(e)}`, tone: "danger" });
    } finally {
      setConfirming(false);
    }
  };

  /* ───── confirmation view */
  if (pairReq && !paired) {
    return (
      <Dialog
        open
        modal
        size="sm"
        onClose={() => void answer(false, false)}
        title="Allow this device?"
        footer={
          <div className="rm-footer">
            <Button variant="ghost" disabled={confirming} onClick={() => void answer(false, false)}>
              Deny
            </Button>
            <span className="rm-grow" />
            {!pairReq.readOnly && (
              <Button disabled={confirming} onClick={() => void answer(true, true)}>
                Allow view-only
              </Button>
            )}
            <Button variant="primary" disabled={confirming} loading={confirming} onClick={() => void answer(true, pairReq.readOnly)}>
              {pairReq.readOnly ? "Allow view-only" : "Allow"}
            </Button>
          </div>
        }
      >
        <div className="rm-confirm">
          <span className="rm-confirm-icon">
            <Icon name="phone" size={20} />
          </span>
          <h3 className="rm-confirm-title">{pairReq.deviceName || "Unnamed device"}</h3>
          <div className="rm-confirm-meta">
            {shortAgent(pairReq.userAgent)} · {pairReq.ip}
          </div>
          <div className="rm-dim">Only allow devices you own. You can revoke it later in Settings ▸ Remote control.</div>
        </div>
      </Dialog>
    );
  }

  /* ───── success view */
  if (paired) {
    return (
      <Dialog
        open
        size="sm"
        onClose={p.onClose}
        title="Device paired"
        footer={
          <div className="rm-footer">
            <Button
              onClick={() => {
                openedAt.current = Date.now();
                setNotice(null);
                remoteStore.set((s) => ({ ...s, pairEvent: null }));
                void generate();
              }}
            >
              Pair another
            </Button>
            <Button variant="primary" onClick={p.onClose}>
              Done
            </Button>
          </div>
        }
      >
        <div className="rm-confirm">
          <span className="rm-confirm-icon">
            <Icon name="check" size={20} />
          </span>
          <h3 className="rm-confirm-title">{paired.device || "Your device"} is paired</h3>
          <div className="rm-confirm-meta">{paired.detail === "view-only" ? "It can read chats and stop runs, but not send or approve." : "It can now chat and approve actions from anywhere on this network."}</div>
        </div>
      </Dialog>
    );
  }

  /* ───── QR view */
  const urlOptions = urls.map((u) => ({ value: u.url, label: `${KIND_LABEL[u.kind] ?? u.kind} · ${u.label}`, hint: baseOf(u.url) }));
  return (
    <Dialog
      open
      size="md"
      onClose={p.onClose}
      title="Pair a device"
      description="Scan the code with your phone's camera, or open the address and type the code."
      footer={
        <div className="rm-footer">
          <Checkbox checked={readOnly} onChange={setReadOnly} label="Pair as view-only" />
          <span className="rm-grow" />
          <Button variant="ghost" onClick={() => { p.onClose(); openSettings("remote"); }}>
            Settings
          </Button>
          <Button variant="primary" onClick={p.onClose}>
            Close
          </Button>
        </div>
      }
    >
      {phase === "starting" && (
        <div className="rm-row">
          <Spinner size={16} label="Starting remote control" />
          <span className="rm-dim">Starting remote control…</span>
        </div>
      )}
      {phase === "error" && <InlineError message={error ?? "Remote control couldn't start."} onRetry={() => setAttempt((n) => n + 1)} />}
      {phase === "ready" && (
        <div className="rm-pair">
          <div className={`rm-qr${expired ? " is-expired" : ""}`} aria-busy={loading}>
            {pairing ? <img src={svgDataUrl(pairing.qrSvg)} alt="Pairing QR code" /> : loading ? <Spinner size={20} label="Making a code" /> : null}
          </div>
          <div className="rm-pair-side">
            {urls.length > 1 && (
              <Select ariaLabel="Address" size="sm" width="full" value={urlBase ?? ""} options={urlOptions} onChange={(v) => setUrlBase(v)} />
            )}
            <ol className="rm-steps">
              <li>Open the camera on your phone and scan the code.</li>
              <li>
                Or open <span className="rm-url">{urlBase ? baseOf(urlBase) : "…"}</span> and enter
              </li>
            </ol>
            <div className="rm-code" aria-label="Pairing code">
              {pairing?.code ?? "····-····"}
            </div>
            <div className="rm-row">
              {expired ? (
                <span className="rm-dim">This code expired.</span>
              ) : expiresAt ? (
                <span className="rm-dim">Code expires in {fmtCountdown(expiresAt - now)}</span>
              ) : null}
              <Button size="sm" variant="ghost" icon="refresh" disabled={loading} onClick={() => { setNotice(null); void generate(); }}>
                New code
              </Button>
              {pairing && (
                <Button size="sm" variant="ghost" icon="copy" onClick={() => void copyText(pairing.url).then(() => toast.show("Pairing link copied"))}>
                  Copy link
                </Button>
              )}
            </div>
            {notice && (
              <div className="rm-callout rm-callout--warn" role="status">
                <Icon name="info" size={16} />
                <div>{notice}</div>
              </div>
            )}
            {error && <InlineError message={error} onRetry={() => void generate()} />}
            {status?.urls.every((u) => u.kind === "loopback") && (
              <div className="rm-callout rm-callout--warn">
                <Icon name="warning" size={16} />
                <div>Remote control only listens on this PC. Choose your Wi-Fi address in Settings ▸ Remote control ▸ Network so your phone can reach it.</div>
              </div>
            )}
            <div className="rm-dim">
              Windows may ask whether RouterChat can use the network. Choose <strong>Private networks</strong> only.
            </div>
          </div>
        </div>
      )}
    </Dialog>
  );
}
