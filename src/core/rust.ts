// TS mirrors of the Rust types (§4.8, remote-control.md §4.2) and typed command wrappers (P01).
// This is the one place TypeScript knows Rust shapes; wave-2 packages import from here.
import { Channel } from "@tauri-apps/api/core";
import { call } from "./tauri";

/* ───────────────────────── existing v0.3 commands */
/** resolve_path / preflight_paths result (snake_case `is_dir` is the v0.3 wire shape). */
export interface Resolved {
  path: string;
  rel: string;
  inside: boolean;
  exists: boolean;
  is_dir: boolean;
}

export interface EnvInfo {
  os: string;
  arch: string;
  shell: string;
  path_sep: string;
}

export interface ShellInfo {
  id: string;
  label: string;
  path: string;
  available: boolean;
}

export interface GitWorktree {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  bare?: boolean;
  detached?: boolean;
}

export type CommandStreamEvent =
  | { t: "chunk"; stream?: "stdout" | "stderr"; text?: string; data?: string }
  | { t: "data"; stream?: "stdout" | "stderr"; text?: string; data?: string }
  | { t: "stdout"; data?: string; text?: string }
  | { t: "stderr"; data?: string; text?: string }
  | { t: "done"; exitCode?: number | null; code?: number | null }
  | { t: "exit"; code?: number | null; exitCode?: number | null };

/* ───────────────────────── workspace (P05) */
export interface GitFile {
  path: string;
  origPath: string | null;
  index: string;
  worktree: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
  added: number | null;
  removed: number | null;
}

export interface GitStatus {
  gitAvailable: boolean;
  isRepo: boolean;
  root: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFile[];
}

export interface GitDiff {
  /** unified diff, capped at 2 MiB */
  text: string;
  truncated: boolean;
}

export interface GitCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  /** unix seconds */
  date: number;
}

export interface GitCommitResult {
  hash: string;
  summary: string;
}

export interface DiscardResult {
  /** tracked paths restored from git */
  reverted: string[];
  /** untracked paths moved to the backup folder */
  moved: string[];
  /** absolute; pass to gitRestoreDiscarded */
  backupDir: string | null;
}

export type PtyEvent = { t: "data"; data: string } | { t: "exit"; code: number | null };

export interface PtyInfo {
  id: number;
  cwd: string;
  shell: string;
  alive: boolean;
  startedAt: number;
}

export interface FilePreview {
  kind: "text" | "image" | "document" | "binary" | "too-large";
  text: string | null;
  dataUrl: string | null;
  language: string | null;
  size: number;
  truncated: boolean;
  pages: number | null;
}

/* ───────────────────────── desktop (P07) */
export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes: string | null;
  date: string | null;
}

export interface AppInfo {
  version: string;
  dataDir: string;
  logDir: string;
  configDir: string;
  webviewVersion: string | null;
}

/* ───────────────────────── net + secrets (P04) */
export interface SecretStatus {
  providerId: string;
  present: boolean;
  hint: string | null;
  origin: string | null;
  backend: "credential-manager" | "file";
}

export type NetAuthStyle = { type: "bearer" } | { type: "header"; name: string } | { type: "none" };

export interface NetRequest {
  id: number;
  method: "GET" | "POST" | string;
  /** http(s) only */
  url: string;
  headers: [string, string][];
  body?: string | null;
  /** decoded and sent as raw bytes; mutually exclusive with body */
  bodyBase64?: string | null;
  /** "text" (default) | "base64" (NetResponse.bodyBase64, 32 MiB cap) */
  responseType?: "text" | "base64" | null;
  auth?: { providerId: string; style: NetAuthStyle } | null;
  framing: "sse" | "sse-lines" | "ndjson" | "none";
  idleTimeoutMs?: number | null;
  connectTimeoutMs?: number | null;
}

export interface NetResponse {
  status: number;
  headers: [string, string][];
  /** text mode; "" in base64 mode */
  body: string;
  bodyBase64?: string | null;
}

export interface SseEvent {
  event?: string;
  data: string;
}

export type NetEvent =
  | { t: "open"; status: number; headers: [string, string][] }
  | { t: "events"; events: SseEvent[] }
  | { t: "comment"; text: string }
  | {
      t: "error";
      status: number | null;
      message: string;
      body: string | null;
      /** serde renames only variant names on tagged enums; accept both spellings */
      retryAfterMs?: number | null;
      retry_after_ms?: number | null;
    }
  | { t: "cancelled" }
  | { t: "end"; bytes: number };

/* ───────────────────────── remote (P06, remote-control.md §4.2 + §4.9) */
export type IfaceKind = "lan" | "tailscale" | "virtual" | "loopback";

export interface RemoteConfig {
  bind: string[];
  port: number;
  requireConfirm: boolean;
  allowAlways: boolean;
  allowEscalation: boolean;
  readOnlyCanStop: boolean;
  keepAwake: boolean;
  extraHosts: string[];
  behindProxy: boolean;
  idleExpiryDays: number;
  maxDevices: number;
}

export interface RemoteUrl {
  label: string;
  url: string;
  kind: IfaceKind;
}

export interface ClientInfo {
  connId: number;
  deviceId: string;
  deviceName: string;
  ip: string;
  since: number;
}

export interface RemoteStatus {
  running: boolean;
  listening: string[];
  urls: RemoteUrl[];
  clients: ClientInfo[];
  bridgeReady: boolean;
  pairingOpenUntil: number | null;
  error: string | null;
}

export interface DeviceInfo {
  id: string;
  name: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
  lastIp: string;
  readOnly: boolean;
  online: boolean;
}

export interface Pairing {
  url: string;
  code: string;
  qrSvg: string;
  expiresAt: number;
}

export interface NetIface {
  name: string;
  ip: string;
  kind: IfaceKind;
}

export interface AuditEntry {
  ts: number;
  device: string;
  ip: string;
  action: string;
  detail: string;
}

/* ───────────────────────── wrappers: existing commands */
export const resolvePath = (root: string, path: string) => call<Resolved>("resolve_path", { root, path });
export const envInfo = () => call<EnvInfo>("env_info");
export const listShells = () => call<ShellInfo[]>("list_shells");
export const projectInstructions = (root: string) => call<string | null>("project_instructions", { root });

/* ───────────────────────── wrappers: workspace (P05) */
export const gitStatus = (root: string) => call<GitStatus>("git_status", { root });
export const gitDiff = (root: string, o: { path?: string; staged: boolean; context?: number }) =>
  call<GitDiff>("git_diff", { root, path: o.path ?? null, staged: o.staged, context: o.context ?? null });
export const gitStage = (root: string, paths: string[]) => call<void>("git_stage", { root, paths });
export const gitUnstage = (root: string, paths: string[]) => call<void>("git_unstage", { root, paths });
export const gitDiscard = (root: string, paths: string[]) => call<DiscardResult>("git_discard", { root, paths });
export const gitRestoreDiscarded = (root: string, backupDir: string) => call<string[]>("git_restore_discarded", { root, backupDir });
export const gitCommit = (root: string, message: string) => call<GitCommitResult>("git_commit", { root, message });
export const gitLog = (root: string, limit?: number) => call<GitCommit[]>("git_log", { root, limit: limit ?? null });
export const gitShow = (root: string, path: string, rev: string) => call<string | null>("git_show", { root, path, rev });
export const gitWorktreeList = (root: string) => call<GitWorktree[]>("git_worktree_list", { root });
export const gitWorktreeAdd = (root: string, branch: string, path?: string, createBranch?: boolean) =>
  call<GitWorktree>("git_worktree_add", { root, branch, path: path ?? null, createBranch: createBranch ?? null });
export const gitWorktreeRemove = (root: string, path: string, force?: boolean) =>
  call<void>("git_worktree_remove", { root, path, force: force ?? null });
export const filePreview = (root: string, path: string, o: { maxBytes?: number; pages?: string } = {}) =>
  call<FilePreview>("file_preview", { root, path, maxBytes: o.maxBytes ?? null, pages: o.pages ?? null });
export const pathsExist = (paths: string[]) => call<boolean[]>("paths_exist", { paths });
export const preflightPaths = (root: string, paths: string[]) => call<Resolved[]>("preflight_paths", { root, paths });
export const fileIndexInvalidate = (root: string) => call<void>("file_index_invalidate", { root });

/** Opens a ConPTY terminal; `onEvent` receives data/exit through a Tauri Channel. Resolves with the pty id. */
export function ptyOpen(root: string, o: { cwd?: string; shell?: string; cols: number; rows: number }, onEvent: (e: PtyEvent) => void): Promise<number> {
  const ch = new Channel<PtyEvent>();
  ch.onmessage = onEvent;
  return call<number>("pty_open", { root, cwd: o.cwd ?? null, shell: o.shell ?? null, cols: o.cols, rows: o.rows, onEvent: ch });
}
export const ptyWrite = (id: number, data: string) => call<void>("pty_write", { id, data });
export const ptyResize = (id: number, cols: number, rows: number) => call<void>("pty_resize", { id, cols, rows });
export const ptyKill = (id: number) => call<void>("pty_kill", { id });
export const ptyList = () => call<PtyInfo[]>("pty_list");

/* ───────────────────────── wrappers: desktop (P07) */
export const appInfo = () => call<AppInfo>("app_info");
export const openDataDir = () => call<void>("open_data_dir");
export const checkUpdate = () => call<UpdateInfo | null>("desktop_check_update");
export const installUpdate = () => call<void>("desktop_install_update");
export const writeTemp = (name: string, content: string) => call<string>("desktop_write_temp", { name, content });
export const backupWrite = (name: string, content: string) => call<string>("backup_write", { name, content });
export const artifactPut = (id: string, version: number, content: string, mime: string) => call<string>("artifact_put", { id, version, content, mime });
export const artifactDrop = (id: string) => call<void>("artifact_drop", { id });
export const desktopQuit = () => call<void>("desktop_quit");
export const desktopNotify = (title: string, body: string) => call<void>("desktop_notify", { title, body });
export const desktopSetAttention = (count: number, flash: boolean) => call<void>("desktop_set_attention", { count, flash });
export const desktopSetCloseToTray = (enabled: boolean) => call<void>("desktop_set_close_to_tray", { enabled });
export const desktopSetTrayState = (remoteEnabled: boolean) => call<void>("desktop_set_tray_state", { remoteEnabled });
export const desktopSetQuickHotkey = (accelerator: string | null) => call<void>("desktop_set_quick_hotkey", { accelerator });
export const desktopShowMain = () => call<void>("desktop_show_main");
export const desktopToggleQuick = (show?: boolean) => call<void>("desktop_toggle_quick", { show: show ?? null });
export const desktopSetAutostart = (enabled: boolean) => call<void>("desktop_set_autostart", { enabled });

/* ───────────────────────── wrappers: secrets (P04) */
export const secretStatus = (providerIds: string[]) => call<SecretStatus[]>("secret_status", { providerIds });

/* ───────────────────────── wrappers: remote (P06) */
export const remoteStart = (config: RemoteConfig) => call<RemoteStatus>("remote_start", { config });
export const remoteStop = () => call<void>("remote_stop");
export const remoteStatus = () => call<RemoteStatus>("remote_status");
export const remoteUpdateConfig = (config: RemoteConfig) => call<RemoteStatus>("remote_update_config", { config });
export const remoteInterfaces = () => call<NetIface[]>("remote_interfaces");
export const remoteOpenPairing = (urlBase: string, readOnly: boolean, ttlSecs?: number) =>
  call<Pairing>("remote_open_pairing", { urlBase, ttlSecs: ttlSecs ?? null, readOnly });
export const remoteClosePairing = () => call<void>("remote_close_pairing");
export const remoteConfirmDevice = (pendingId: string, allow: boolean, readOnly: boolean) => call<void>("remote_confirm_device", { pendingId, allow, readOnly });
export const remoteConfirmReconnect = (deviceId: string, allow: boolean) => call<void>("remote_confirm_reconnect", { deviceId, allow });
export const remoteDevices = () => call<DeviceInfo[]>("remote_devices");
export const remoteSetDevice = (deviceId: string, o: { name?: string; readOnly?: boolean }) =>
  call<void>("remote_set_device", { deviceId, name: o.name ?? null, readOnly: o.readOnly ?? null });
export const remoteRevoke = (deviceId: string) => call<void>("remote_revoke", { deviceId });
export const remoteRevokeAll = () => call<void>("remote_revoke_all");
export const remoteAudit = (limit?: number) => call<AuditEntry[]>("remote_audit", { limit: limit ?? null });
