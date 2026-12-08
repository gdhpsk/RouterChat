// UI state of the desktop remote surfaces (badge, pair dialog, settings panel, reconnect dialog).
// Only the remote runtime writes it; components read it with useStore. Lazy-loaded with the runtime.
import { createStore } from "../state/createStore";
import type { AuditEntry, DeviceInfo, NetIface, RemoteStatus } from "../core/rust";
import type { PairRequest, ReconnectRequest } from "./protocol";

export interface PairEvent {
  kind: "paired" | "burned" | "denied" | "failed";
  device: string;
  detail: string;
  at: number;
}

export interface RemoteDeviceInfo extends DeviceInfo {
  trustAnyIp?: boolean;
}

export interface RemoteUiState {
  status: RemoteStatus | null;
  /** start/stop in progress */
  busy: boolean;
  /** last start/stop error (status.error is Rust's own) */
  error: string | null;
  devices: RemoteDeviceInfo[];
  /** newest first, ≤ 200 */
  audit: AuditEntry[];
  interfaces: NetIface[];
  /** device waiting for desktop confirmation (only while the pair dialog is open) */
  pairRequest: PairRequest | null;
  pairDialogOpen: boolean;
  pairEvent: PairEvent | null;
  /** known devices asking to reconnect from a new address (§4.9) */
  reconnects: ReconnectRequest[];
  /** live remote subscriptions (diagnostics) */
  clients: number;
}

export const remoteStore = createStore<RemoteUiState>({
  status: null,
  busy: false,
  error: null,
  devices: [],
  audit: [],
  interfaces: [],
  pairRequest: null,
  pairDialogOpen: false,
  pairEvent: null,
  reconnects: [],
  clients: 0,
});

export function patchRemote(p: Partial<RemoteUiState> | ((s: RemoteUiState) => Partial<RemoteUiState>)): void {
  remoteStore.set((s) => ({ ...s, ...(typeof p === "function" ? p(s) : p) }));
}

/** Distinct devices with a live connection. */
export function connectedDevices(status: RemoteStatus | null): { id: string; name: string; ip: string; since: number }[] {
  if (!status?.running) return [];
  const seen = new Map<string, { id: string; name: string; ip: string; since: number }>();
  for (const c of status.clients ?? []) if (!seen.has(c.deviceId)) seen.set(c.deviceId, { id: c.deviceId, name: c.deviceName, ip: c.ip, since: c.since });
  return [...seen.values()];
}
