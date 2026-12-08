// P16 entry (§4.7): startRemoteBridge(). Entry-reachable, so it only holds registrations and a settings watcher;
// the bridge itself (runtime.ts) and every remote UI (badge, pair dialog, settings panel) are lazy chunks.
import { createElement, lazy, Suspense, type ComponentType } from "react";
import type { RemoteSettings } from "../core/types";
import { updateSettings } from "../state/actions";
import { useSettings } from "../state/hooks";
import { settingsStore } from "../state/stores";
import { confirm, openOverlay, openSettings } from "../state/ui";
import { registerCommands, type CommandDef } from "../ui/registry/commands";
import { registerOverlay } from "../ui/registry/overlays";
import { registerSettingsSection, type SettingsEntry } from "../ui/registry/settingsSections";
import { registerSlot } from "../ui/registry/slots";

/** remote-control.md §6.6 (exact copy) */
export const ENABLE_WARNING =
  "Remote access lets paired devices read your chats and run the agent on this PC, including approving commands. Only pair devices you own. Traffic on your local network is not encrypted. On networks you don't fully trust, use Tailscale instead.";

/** settings.dismissedTips key: the enable warning was acknowledged once */
export const WARNING_ACK = "rm:enable-warning";

type Runtime = typeof import("./runtime");
let runtimeP: Promise<Runtime> | null = null;
/** Loads the bridge runtime chunk (once). */
export function loadRemoteRuntime(): Promise<Runtime> {
  runtimeP ??= import("./runtime");
  return runtimeP;
}

/** Asks once (with the §6.6 warning) before remote control is turned on from outside the settings panel. */
async function acknowledgeWarning(): Promise<boolean> {
  if (settingsStore.get().dismissedTips.includes(WARNING_ACK)) return true;
  const ok = await confirm({ title: "Turn on remote control?", message: ENABLE_WARNING, confirmLabel: "Turn on" });
  if (ok) markWarningAcknowledged();
  return ok;
}

export function markWarningAcknowledged(): void {
  updateSettings((s) => (s.dismissedTips.includes(WARNING_ACK) ? s : { ...s, dismissedTips: [...s.dismissedTips, WARNING_ACK] }));
}

export function setRemoteEnabled(enabled: boolean): void {
  updateSettings((s) => (s.remote.enabled === enabled ? s : { ...s, remote: { ...s.remote, enabled } }));
}

async function toggleRemote(): Promise<void> {
  const on = settingsStore.get().remote.enabled;
  if (!on && !(await acknowledgeWarning())) return;
  setRemoteEnabled(!on);
}

async function pairDevice(): Promise<void> {
  if (!settingsStore.get().remote.enabled && !(await acknowledgeWarning())) return;
  openOverlay({ kind: "custom", id: "remote-pair" });
}

/* ───────────────────────── lazy UI */

const LazyPanel = lazy(() => import("./RemotePanel"));
const LazyPair = lazy(() => import("./PairDialog"));
const LazyBadge = lazy(() => import("./RemoteBadge"));

function PairOverlay(p: { props?: Record<string, unknown>; onClose: () => void }): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(LazyPair, p));
}

function PanelSection(p: { anchor?: string }): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(LazyPanel, p));
}

/** Title-bar slot: nothing while remote control is off; the badge chunk loads only when it's on. */
function RemoteBadgeSlot(): JSX.Element | null {
  const on = useSettings((s) => s.remote.enabled);
  if (!on) return null;
  return createElement(Suspense, { fallback: null }, createElement(LazyBadge));
}

const ENTRIES: SettingsEntry[] = [
  { label: "Remote access", description: "Use RouterChat from your phone or another computer", keywords: ["phone", "mobile", "remote", "lan", "wifi"], anchor: "remote-enable" },
  { label: "Pair a device", description: "QR code or short code", keywords: ["qr", "pair", "code", "phone"], anchor: "remote-pair" },
  { label: "Paired devices", description: "Rename, view only, revoke", keywords: ["devices", "revoke", "phone"], anchor: "remote-devices" },
  { label: "Permissions for remote devices", description: "Always allow, Full access, Stop", keywords: ["always allow", "full access", "computer use", "escalation"], anchor: "remote-permissions" },
  { label: "Network", description: "Addresses, port, keep this PC awake", keywords: ["port", "address", "interface", "tailscale", "awake", "sleep"], anchor: "remote-network" },
  { label: "Access from anywhere", description: "Tailscale, Cloudflare Tunnel, reverse proxy", keywords: ["tailscale", "cloudflare", "proxy", "internet", "hostname"], anchor: "remote-anywhere" },
  { label: "Remote activity", description: "Pairing, connections, approvals", keywords: ["audit", "log", "activity"], anchor: "remote-activity" },
];

/**
 * Registers the remote settings section, commands, the `remote-badge` slot and the `remote-pair` overlay, and starts
 * the bridge whenever settings.remote.enabled is on (now or later). Returns a cleanup function.
 */
export function startRemoteBridge(): () => void {
  const undo: (() => void)[] = [];
  undo.push(
    registerSettingsSection({
      id: "remote",
      title: "Remote control",
      icon: "phone",
      order: 120,
      component: PanelSection as ComponentType<{ anchor?: string }>,
      entries: ENTRIES,
    }),
  );
  undo.push(registerOverlay("remote-pair", PairOverlay));
  undo.push(registerSlot("remote-badge", RemoteBadgeSlot as ComponentType<Record<string, never>>));

  const commands: CommandDef[] = [
    {
      id: "remote.toggle",
      title: "Remote control: turn on or off",
      section: "Remote",
      icon: "phone",
      keywords: ["remote", "phone", "mobile", "server", "start", "stop"],
      run: () => toggleRemote(),
    },
    {
      id: "remote.pair",
      title: "Remote control: pair a device",
      section: "Remote",
      icon: "qr",
      keywords: ["remote", "phone", "pair", "qr", "connect"],
      run: () => pairDevice(),
    },
    {
      id: "remote.settings",
      title: "Remote control settings",
      section: "Remote",
      icon: "settings",
      keywords: ["remote", "phone", "devices"],
      run: () => openSettings("remote"),
      slash: { name: "remote", hint: "Remote control: pair a phone, devices, permissions" },
    },
  ];
  undo.push(registerCommands(commands));

  // settings → server (start/stop/update), loading the runtime only when needed
  let prevR: RemoteSettings = settingsStore.get().remote;
  let disposed = false;
  if (prevR.enabled) void loadRemoteRuntime().then((rt) => { if (!disposed) void rt.applySettings(null, prevR); });
  undo.push(
    settingsStore.subscribe(() => {
      const r = settingsStore.get().remote;
      if (r === prevR) return;
      const old = prevR;
      prevR = r;
      if (!r.enabled && !old.enabled && !runtimeP) return;
      void loadRemoteRuntime().then((rt) => { if (!disposed) void rt.applySettings(old, r); });
    }),
  );

  return () => {
    disposed = true;
    for (const u of undo.splice(0).reverse()) u();
    if (runtimeP) void runtimeP.then((rt) => rt.detachBridge());
  };
}
