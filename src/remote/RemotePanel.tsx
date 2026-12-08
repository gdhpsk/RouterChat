// Settings ▸ Remote control (remote-control.md §10 + §6.6 exact warning copy + §7 guidance). Registered by
// startRemoteBridge() as settings section "remote" (lazy).
import "./remote.css";
import { useEffect, useMemo, useState } from "react";
import { copyText, relativeTime } from "../core/format";
import type { NetIface } from "../core/rust";
import type { RemoteSettings } from "../core/types";
import { errorText } from "../core/tauri";
import { updateSettings } from "../state/actions";
import { useStore } from "../state/createStore";
import { useSettings } from "../state/hooks";
import { confirm, openOverlay } from "../state/ui";
import { Button } from "../ui/Button";
import { Disclosure } from "../ui/Disclosure";
import { EmptyState } from "../ui/EmptyState";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { InlineError } from "../ui/InlineError";
import { NumberField } from "../ui/NumberField";
import { SettingGroup, SettingRow } from "../ui/SettingRow";
import { Spinner } from "../ui/Spinner";
import { Checkbox, Switch } from "../ui/Switch";
import { TextArea } from "../ui/TextArea";
import { TextField } from "../ui/TextField";
import { toast } from "../ui/registry/toastStore";
import { ENABLE_WARNING, markWarningAcknowledged, setRemoteEnabled } from "./bridge";
import {
  answerReconnect,
  attachBridge,
  refreshAudit,
  refreshDevices,
  refreshInterfaces,
  refreshStatus,
  restart,
  revokeAll,
  revokeDevice,
  setDevice,
} from "./runtime";
import { remoteStore, type RemoteDeviceInfo } from "./store";

const ESCALATION_WARNING = "A paired device could then let the agent run commands or control your screen without asking.";
const ALL_INTERFACES_WARNING = "This also listens on virtual and VPN adapters.";
const PUBLIC_WARNING = "Anyone on the internet can reach the pairing page. Protect it with Cloudflare Access or keep pairing closed.";

const KIND_LABEL: Record<NetIface["kind"], string> = { lan: "Wi-Fi / LAN", tailscale: "Tailscale", virtual: "Virtual adapter", loopback: "This PC only" };

function setRemote(patch: Partial<RemoteSettings>): void {
  updateSettings((s) => ({ ...s, remote: { ...s.remote, ...patch } }));
}

/** A hostname that isn't private/LAN/tailnet (used for the public-exposure warning). */
export function isPublicHost(h: string): boolean {
  const host = h.trim().toLowerCase().replace(/:\d+$/, "");
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".home.arpa") || host.endsWith(".ts.net")) return false;
  if (/^(10\.|127\.|192\.168\.|169\.254\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return false;
  return true;
}

/** Normalises the extra-hosts textarea: one host per line, no scheme or path, de-duplicated. */
export function parseHosts(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    let h = raw.trim().toLowerCase();
    if (!h) continue;
    h = h.replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "");
    if (!/^[a-z0-9.\-:[\]]+$/.test(h) || h.length > 253) continue;
    if (!out.includes(h)) out.push(h);
  }
  return out.slice(0, 20);
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const same = d.toDateString() === today.toDateString();
  return same ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const ACTION_TEXT: Record<string, string> = {
  "server-start": "Remote control started",
  "server-stop": "Remote control stopped",
  "pairing-open": "Pairing opened",
  "pair-pending": "Asked to pair",
  "pair-failed": "Pairing failed",
  "pairing-burned": "Pairing code burned",
  "pair-denied": "Pairing denied",
  paired: "Paired",
  connect: "Connected",
  disconnect: "Disconnected",
  revoked: "Revoked",
  "device-update": "Device changed",
  "reconnect-held": "New address, waiting for you",
  "reconnect-allowed": "New address allowed",
  "rate-limited": "Rate limited",
  "too-large": "Message too large",
  "chat.send": "Sent",
  "chat.new": "New chat",
  "approval.decide": "Approval",
  "question.answer": "Answered question",
  "plan.decide": "Plan",
  "chat.stop": "Stopped",
  "tool.kill": "Killed command",
  "tool.undo": "Undid change",
  "conv.update": "Changed chat",
};

function Copyable({ text }: { text: string }): JSX.Element {
  return (
    <div className="rm-cmd">
      <code>{text}</code>
      <IconButton icon="copy" label="Copy command" size="sm" onClick={() => void copyText(text).then(() => toast.show("Copied"))} />
    </div>
  );
}

function DeviceRow({ d }: { d: RemoteDeviceInfo }): JSX.Element {
  const [name, setName] = useState(d.name);
  useEffect(() => setName(d.name), [d.name]);
  const commitName = () => {
    const n = name.trim();
    if (!n || n === d.name) {
      setName(d.name);
      return;
    }
    setDevice(d.id, { name: n.slice(0, 64) }).catch((e) => toast.show({ text: `Couldn't rename: ${errorText(e)}`, tone: "danger" }));
  };
  const revoke = async () => {
    const ok = await confirm({ title: `Revoke ${d.name}?`, message: "It's signed out at once and has to pair again to use RouterChat.", confirmLabel: "Revoke", danger: true });
    if (ok) revokeDevice(d.id).catch((e) => toast.show({ text: `Couldn't revoke: ${errorText(e)}`, tone: "danger" }));
  };
  return (
    <li className="rm-device">
      <span className={`rm-online${d.online ? " is-on" : ""}`} aria-label={d.online ? "Online" : "Offline"} role="img" />
      <div className="rm-device-main">
        <TextField
          size="sm"
          className="rm-name-input"
          aria-label="Device name"
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") setName(d.name);
          }}
        />
        <div className="rm-device-meta">
          {d.online ? "Online now" : `Last seen ${relativeTime(d.lastSeenAt)}`} · {d.lastIp || "unknown address"} · paired {new Date(d.createdAt).toLocaleDateString()}
        </div>
      </div>
      <div className="rm-device-actions">
        <Switch
          size="sm"
          checked={!!d.trustAnyIp}
          label="Trust any IP"
          onChange={(v) => setDevice(d.id, { trustAnyIp: v }).catch((e) => toast.show({ text: `Couldn't change the device: ${errorText(e)}`, tone: "danger" }))}
        />
        <Switch
          size="sm"
          checked={d.readOnly}
          label="View only"
          onChange={(v) => setDevice(d.id, { readOnly: v }).catch((e) => toast.show({ text: `Couldn't change the device: ${errorText(e)}`, tone: "danger" }))}
        />
        <Button size="sm" variant="danger" onClick={() => void revoke()}>
          Revoke
        </Button>
      </div>
    </li>
  );
}

function Panel(): JSX.Element {
  const r = useSettings((s) => s.remote);
  const status = useStore(remoteStore, (s) => s.status);
  const busy = useStore(remoteStore, (s) => s.busy);
  const error = useStore(remoteStore, (s) => s.error);
  const devices = useStore(remoteStore, (s) => s.devices);
  const audit = useStore(remoteStore, (s) => s.audit);
  const ifaces = useStore(remoteStore, (s) => s.interfaces);
  const reconnects = useStore(remoteStore, (s) => s.reconnects);
  const [hostsDraft, setHostsDraft] = useState(r.extraHosts.join("\n"));
  useEffect(() => setHostsDraft(r.extraHosts.join("\n")), [r.extraHosts]);

  useEffect(() => {
    void attachBridge().then(() => Promise.all([refreshStatus(), refreshDevices(), refreshAudit(), refreshInterfaces()]));
  }, []);

  const running = !!status?.running;
  const failed = r.enabled && !busy && !running && !!(error || status?.error);

  const toggle = (v: boolean) => {
    if (v) markWarningAcknowledged();
    setRemoteEnabled(v);
  };

  const setEscalation = async (key: "allowAlways" | "allowEscalation", v: boolean) => {
    if (v) {
      const ok = await confirm({
        title: key === "allowAlways" ? "Allow \"Always allow\" from devices?" : "Allow Full access and computer use from devices?",
        message: ESCALATION_WARNING,
        confirmLabel: "Allow",
        danger: true,
      });
      if (!ok) return;
    }
    setRemote({ [key]: v } as Partial<RemoteSettings>);
  };

  // network: known adapters plus any bound address that disappeared
  const allIfaces = r.bind.includes("0.0.0.0");
  const rows = useMemo(() => {
    const list = ifaces.map((i) => ({ ip: i.ip, label: `${KIND_LABEL[i.kind] ?? i.kind} · ${i.name}`, kind: i.kind as string, missing: false }));
    if (!list.some((x) => x.ip === "127.0.0.1")) list.push({ ip: "127.0.0.1", label: "This PC only · loopback", kind: "loopback", missing: false });
    for (const b of r.bind) if (b !== "0.0.0.0" && !list.some((x) => x.ip === b)) list.push({ ip: b, label: "Not found on this PC", kind: "missing", missing: true });
    return list;
  }, [ifaces, r.bind]);
  const toggleBind = (ip: string, on: boolean) => {
    let next = on ? [...r.bind.filter((b) => b !== "0.0.0.0"), ip] : r.bind.filter((b) => b !== ip);
    next = [...new Set(next)];
    if (!next.length) next = ["127.0.0.1"];
    setRemote({ bind: next });
  };
  const setAllInterfaces = async (on: boolean) => {
    if (on) {
      const ok = await confirm({ title: "Listen on all interfaces?", message: ALL_INTERFACES_WARNING, confirmLabel: "Listen on all", danger: true });
      if (ok) setRemote({ bind: ["0.0.0.0"] });
      return;
    }
    const lan = ifaces.find((i) => i.kind === "lan");
    setRemote({ bind: lan ? [lan.ip, "127.0.0.1"] : ["127.0.0.1"] });
  };

  const commitHosts = () => {
    const hosts = parseHosts(hostsDraft);
    setHostsDraft(hosts.join("\n"));
    if (JSON.stringify(hosts) !== JSON.stringify(r.extraHosts)) setRemote({ extraHosts: hosts });
  };
  const publicExposure = r.behindProxy && r.extraHosts.some(isPublicHost);

  const tailscaleIp = ifaces.find((i) => i.kind === "tailscale")?.ip;
  const port = status?.listening[0]?.split(":").pop() ?? String(r.port);

  return (
    <div className="rm-panel">
      <header className="rm-head">
        <div className="rm-head-text">
          <h1 className="rm-title">Remote control</h1>
          <p className="rm-desc">Watch agents, approve actions and keep chatting from your phone or another computer. Everything still runs on this PC.</p>
        </div>
      </header>

      <SettingGroup>
        <SettingRow
          id="remote-enable"
          label="Remote access"
          description={ENABLE_WARNING}
          control={<Switch checked={r.enabled} onChange={toggle} ariaLabel="Remote access" disabled={busy} />}
        />
        {r.enabled && (
          <div className="rm-status" role="status">
            {busy ? (
              <>
                <Spinner size={14} /> <span>Starting…</span>
              </>
            ) : running ? (
              <>
                <span className="rm-online is-on" aria-hidden />
                <span>Listening on {status?.listening.join(" and ")}</span>
              </>
            ) : failed ? null : (
              <span>Not running</span>
            )}
          </div>
        )}
        {failed && <InlineError message={`Remote control isn't running: ${error ?? status?.error}`} onRetry={() => void restart()} />}
        {r.enabled && (
          <SettingRow
            id="remote-pair"
            label="Pair a device"
            description="Shows a QR code and a short code. Pairing stays open only while that window is showing."
            control={
              <Button variant="primary" icon="qr" onClick={() => openOverlay({ kind: "custom", id: "remote-pair" })}>
                Pair a device
              </Button>
            }
          />
        )}
      </SettingGroup>

      {reconnects.length > 0 && (
        <div className="rm-callout rm-callout--warn" role="alert">
          <Icon name="warning" size={16} />
          <div className="rm-grow">
            {reconnects.map((q) => (
              <div key={q.deviceId} className="rm-row">
                <span className="rm-grow">
                  {q.deviceName} reconnected from a new address ({q.newIp})
                </span>
                <Button size="sm" variant="primary" onClick={() => void answerReconnect(q.deviceId, true)}>
                  Allow
                </Button>
                <Button size="sm" variant="danger" onClick={() => void answerReconnect(q.deviceId, false)}>
                  Revoke
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      <SettingGroup title="Devices" description="Paired phones and browsers. Revoking signs a device out at once.">
        <div id="remote-devices" data-anchor="remote-devices">
          {devices.length ? (
            <ul className="rm-devices">
              {devices.map((d) => (
                <DeviceRow key={d.id} d={d} />
              ))}
            </ul>
          ) : (
            <EmptyState
              compact
              icon="phone"
              title="No devices paired yet"
              actions={
                <Button size="sm" icon="qr" onClick={() => openOverlay({ kind: "custom", id: "remote-pair" })}>
                  Pair a phone
                </Button>
              }
            />
          )}
        </div>
        {devices.length > 1 && (
          <SettingRow
            label="Revoke all devices"
            danger
            control={
              <Button
                size="sm"
                variant="danger"
                onClick={async () => {
                  const ok = await confirm({ title: "Revoke all devices?", message: "Every paired device is signed out and has to pair again.", confirmLabel: "Revoke all", danger: true });
                  if (ok) revokeAll().catch((e) => toast.show({ text: `Couldn't revoke: ${errorText(e)}`, tone: "danger" }));
                }}
              >
                Revoke all
              </Button>
            }
          />
        )}
        <SettingRow
          label="Sign devices out after"
          description="A device that isn't used for this long has to pair again."
          control={
            <span className="rm-row">
              <NumberField ariaLabel="Idle days" size="sm" min={1} max={365} value={r.idleExpiryDays} onChange={(v) => v !== null && setRemote({ idleExpiryDays: v })} />
              <span className="rm-dim">days</span>
            </span>
          }
        />
        <SettingRow
          label="Maximum devices"
          control={<NumberField ariaLabel="Maximum devices" size="sm" min={1} max={50} value={r.maxDevices} onChange={(v) => v !== null && setRemote({ maxDevices: v })} />}
        />
      </SettingGroup>

      <SettingGroup title="Permissions for remote devices">
        <div id="remote-permissions" data-anchor="remote-permissions" />
        <SettingRow
          label="Allow “Always allow”"
          description={ESCALATION_WARNING}
          control={<Switch checked={r.allowAlways} onChange={(v) => void setEscalation("allowAlways", v)} ariaLabel="Allow Always allow" />}
        />
        <SettingRow
          label="Allow Full access and computer use"
          description={`Otherwise chats started or continued from a device run in Ask first at most, with computer use off. ${ESCALATION_WARNING}`}
          control={<Switch checked={r.allowEscalation} onChange={(v) => void setEscalation("allowEscalation", v)} ariaLabel="Allow Full access and computer use" />}
        />
        <SettingRow
          label="View-only devices can press Stop"
          description="Stopping only reduces activity."
          control={<Switch checked={r.readOnlyCanStop} onChange={(v) => setRemote({ readOnlyCanStop: v })} ariaLabel="View-only devices can press Stop" />}
        />
        <SettingRow
          label="Ask me before a new device connects"
          description="Each new device waits until you allow it on this PC."
          control={<Switch checked={r.requireConfirm} onChange={(v) => setRemote({ requireConfirm: v })} ariaLabel="Ask me before a new device connects" />}
        />
      </SettingGroup>

      <SettingGroup title="Network" description="Windows may ask whether RouterChat can use the network the first time. Choose Private networks only.">
        <div id="remote-network" data-anchor="remote-network" className="rm-ifaces">
          {!allIfaces &&
            rows.map((x) => (
              <Checkbox
                key={x.ip}
                checked={r.bind.includes(x.ip)}
                onChange={(v) => toggleBind(x.ip, v)}
                label={
                  <span>
                    {x.label} <span className="rm-mono rm-dim">{x.ip}</span>
                  </span>
                }
              />
            ))}
          <Checkbox
            checked={allIfaces}
            onChange={(v) => void setAllInterfaces(v)}
            label={
              <span>
                All interfaces <span className="rm-mono rm-dim">0.0.0.0</span>
              </span>
            }
          />
          {allIfaces && <div className="rm-dim">{ALL_INTERFACES_WARNING}</div>}
        </div>
        <SettingRow
          label="Port"
          description="If it's busy, the next free port up to 10 higher is used."
          control={<NumberField ariaLabel="Port" size="sm" min={1024} max={65535} value={r.port} onChange={(v) => v !== null && setRemote({ port: v })} />}
        />
        <SettingRow
          label="Keep this PC awake while remote is on"
          description="Only while a device is connected or a run is active. The display can still turn off."
          control={<Switch checked={r.keepAwake} onChange={(v) => setRemote({ keepAwake: v })} ariaLabel="Keep this PC awake" />}
        />
      </SettingGroup>

      <div id="remote-anywhere" data-anchor="remote-anywhere">
        <Disclosure title="Access from anywhere">
          <div className="rm-help">
            <div>RouterChat has no cloud relay. To reach this PC away from home, use your own private network or tunnel.</div>
            <h4>Tailscale (recommended)</h4>
            <ol>
              <li>Install Tailscale on this PC and on your phone, signed in to the same tailnet.</li>
              <li>
                Simplest: tick the Tailscale address under Network{tailscaleIp ? ` (${tailscaleIp})` : ""}, then pair through its URL. Traffic is encrypted by
                WireGuard even though the address starts with http://.
              </li>
              <li>
                For HTTPS with a real certificate: keep 127.0.0.1 ticked and run
                <Copyable text={`tailscale serve --bg --https=443 http://127.0.0.1:${port}`} />
                then add your machine's name (for example desk.tailnet-1234.ts.net) to extra hostnames below and turn on Behind a reverse proxy.
              </li>
              <li>Never use tailscale funnel: it publishes RouterChat to the whole internet.</li>
            </ol>
            <h4>Cloudflare Tunnel</h4>
            <ol>
              <li>
                Create a named tunnel:
                <Copyable text="cloudflared tunnel create routerchat" />
                <Copyable text="cloudflared tunnel route dns routerchat rc.example.com" />
                and point its ingress at <span className="rm-mono">http://127.0.0.1:{port}</span>.
              </li>
              <li>Required: put a Cloudflare Access application (email code or SSO) in front of the hostname, so the pairing page isn't open to the internet.</li>
              <li>Add the hostname below and turn on Behind a reverse proxy. Quick tunnels (trycloudflare.com) are public: avoid them.</li>
            </ol>
          </div>
          <SettingRow
            label="Extra allowed hostnames"
            description="One per line, e.g. desk.tailnet-1234.ts.net. Requests for any other name are refused."
            stacked
            control={
              <TextArea
                className="rm-hosts"
                aria-label="Extra allowed hostnames"
                rows={3}
                monospace
                value={hostsDraft}
                onChange={(e) => setHostsDraft(e.target.value)}
                onBlur={commitHosts}
              />
            }
          />
          <SettingRow
            label="Behind a reverse proxy"
            description="Trust forwarded headers from tailscale serve or cloudflared on this PC (loopback only)."
            control={<Switch checked={r.behindProxy} onChange={(v) => setRemote({ behindProxy: v })} ariaLabel="Behind a reverse proxy" />}
          />
          {publicExposure && (
            <div className="rm-callout rm-callout--danger" role="alert">
              <Icon name="warning" size={16} />
              <div>{PUBLIC_WARNING}</div>
            </div>
          )}
        </Disclosure>
      </div>

      <SettingGroup title="Activity" description="Pairing, connections, sends, approvals and stops from remote devices (last 200).">
        <div id="remote-activity" data-anchor="remote-activity">
          {audit.length ? (
            <ul className="rm-activity" aria-label="Remote activity">
              {audit.map((e, i) => (
                <li key={`${e.ts}-${i}`} className="rm-act">
                  <span>{fmtTime(e.ts)}</span>
                  <span className="rm-act-who" title={`${e.device}${e.ip ? ` · ${e.ip}` : ""}`}>
                    {e.device || e.ip || "—"}
                  </span>
                  <span className="rm-act-what">
                    {ACTION_TEXT[e.action] ?? e.action}
                    {e.detail ? ` · ${e.detail}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="rm-empty-note">No remote activity yet.</div>
          )}
        </div>
      </SettingGroup>
    </div>
  );
}

export default function RemotePanel(_p: { anchor?: string }): JSX.Element {
  return (
    <ErrorBoundary region="settings:remote">
      <Panel />
    </ErrorBoundary>
  );
}
