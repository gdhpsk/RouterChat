// API keys: wrappers for the Rust secret_* commands (Credential Manager, origin-bound) and v0.3 key migration.
import { invoke } from "@tauri-apps/api/core";
import type { ProviderConfig, ProviderId } from "../core/types";
import { createStore } from "../state/createStore";
import type { ProviderDefImpl } from "./defs";
import { baseUrlOf, resolveProvider } from "./lookup";
import { getDeps, providerConfigs, updateSettings } from "./runtime";
import type { WireRequest } from "./types";
import { originOf } from "./util";

/** Mirror of the Rust SecretStatus (camelCase). */
export interface SecretStatus {
  providerId: ProviderId;
  present: boolean;
  hint: string | null;
  origin: string | null;
  backend: "credential-manager" | "file";
}

export interface SecretBackend {
  status(providerIds: ProviderId[]): Promise<SecretStatus[]>;
  set(providerId: ProviderId, origin: string, key: string): Promise<SecretStatus>;
  remove(providerId: ProviderId): Promise<void>;
  rebind(providerId: ProviderId, origin: string): Promise<SecretStatus>;
}

function normStatus(s: Partial<SecretStatus> & { provider_id?: string }): SecretStatus {
  return {
    providerId: s.providerId ?? s.provider_id ?? "",
    present: s.present === true,
    hint: s.hint ?? null,
    origin: s.origin ?? null,
    backend: s.backend === "file" ? "file" : "credential-manager",
  };
}

export const tauriSecrets: SecretBackend = {
  async status(providerIds) {
    const r = await invoke<SecretStatus[]>("secret_status", { providerIds });
    return (r ?? []).map(normStatus);
  },
  async set(providerId, origin, key) {
    return normStatus(await invoke<SecretStatus>("secret_set", { providerId, origin, key }));
  },
  async remove(providerId) {
    await invoke<void>("secret_delete", { providerId });
  },
  async rebind(providerId, origin) {
    return normStatus(await invoke<SecretStatus>("secret_rebind", { providerId, origin }));
  },
};

let secrets: SecretBackend = tauriSecrets;

export function setSecretBackend(b: SecretBackend): SecretBackend {
  const prev = secrets;
  secrets = b;
  return prev;
}

export interface KeyState {
  /** first secret_status round trip finished */
  known: boolean;
  statuses: Record<ProviderId, SecretStatus>;
  /** the v0.3 key could not be moved to Credential Manager (kept in legacy settings, used as a fallback) */
  migrationError: string | null;
}

export const keyStore = createStore<KeyState>({ known: false, statuses: {}, migrationError: null });

export function resetKeyState(): void {
  keyStore.set({ known: false, statuses: {}, migrationError: null });
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Loads secret_status for the given (default: all configured) providers. Marks key status as known even on failure. */
export async function refreshKeyStatus(ids?: ProviderId[]): Promise<void> {
  const list = ids ?? providerConfigs().map((p) => p.id);
  if (!list.length) {
    keyStore.set((s) => (s.known ? s : { ...s, known: true }));
    return;
  }
  try {
    const res = await secrets.status(list);
    keyStore.set((s) => {
      const statuses = { ...s.statuses };
      for (const id of list) delete statuses[id];
      for (const st of res) if (st.providerId) statuses[st.providerId] = st;
      return { ...s, known: true, statuses };
    });
  } catch {
    keyStore.set((s) => (s.known ? s : { ...s, known: true }));
  }
}

function keyless(def: ProviderDefImpl): boolean {
  return def.auth.type === "none" || !!def.keyOptional || !!def.local;
}

/** null until the first secret_status round trip finished; keyless (local / keyOptional) providers → true. */
export function providerHasKey(providerId: ProviderId): boolean | null {
  const r = resolveProvider(providerId);
  if (r && keyless(r.def)) return true;
  const st = keyStore.get();
  if (r?.def.kind === "openrouter" && legacyKeyFor(r.cfg)) return true;
  if (!st.known) return null;
  return st.statuses[providerId]?.present === true;
}

export function keyBackend(providerId: ProviderId): "credential-manager" | "file" | null {
  const s = keyStore.get().statuses[providerId];
  return s?.present ? s.backend : null;
}

export function keyHint(providerId: ProviderId): string | undefined {
  const s = keyStore.get().statuses[providerId];
  return s?.present ? s.hint ?? undefined : undefined;
}

function setStatus(st: SecretStatus): void {
  keyStore.set((s) => ({ ...s, statuses: { ...s.statuses, [st.providerId]: st } }));
  mirrorHint(st.providerId, st.present ? st.hint ?? undefined : undefined);
}

/** Mirrors the key hint into ProviderConfig.keyHint for instant UI on next start. */
function mirrorHint(providerId: ProviderId, hint: string | undefined): void {
  const cfg = providerConfigs().find((p) => p.id === providerId);
  if (!cfg || cfg.keyHint === hint) return;
  updateSettings((s) => ({ ...s, providers: s.providers.map((p) => (p.id === providerId ? { ...p, keyHint: hint } : p)) }));
}

/** Stores a key bound to the origin of the provider's base URL. */
export async function storeKey(providerId: ProviderId, key: string): Promise<SecretStatus> {
  const r = resolveProvider(providerId);
  if (!r) throw new Error(`Unknown provider "${providerId}"`);
  const origin = originOf(r.baseUrl);
  if (!origin) throw new Error("Set a valid base URL before adding a key.");
  const st = await secrets.set(providerId, origin, key.trim());
  setStatus(st);
  return st;
}

export async function removeKey(providerId: ProviderId): Promise<void> {
  await secrets.remove(providerId);
  setStatus({ providerId, present: false, hint: null, origin: null, backend: "credential-manager" });
}

/** Moves the stored key to a new origin (Rust shows a native confirm). "cancelled" when the user declines. */
export async function rebindStoredKey(providerId: ProviderId, origin: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const st = await secrets.rebind(providerId, originOf(origin) || origin);
    setStatus(st);
    return { ok: true };
  } catch (e) {
    const msg = errText(e);
    return { ok: false, error: /cancel/i.test(msg) ? "cancelled" : msg };
  }
}

/* ───────────── v0.3 key migration */

const OPENROUTER_ORIGIN = "https://openrouter.ai";

function legacyKeyFor(cfg: ProviderConfig): string {
  const deps = getDeps();
  if (!deps || cfg.kind !== "openrouter") return "";
  if (!keyStore.get().migrationError) return "";
  try {
    return deps.legacyApiKey() || "";
  } catch {
    return "";
  }
}

/**
 * Moves the v0.3 OpenRouter key into Credential Manager (once). On success the legacy copy is cleared;
 * on failure it is kept (and used as a fallback for OpenRouter requests) and `migrationError` is set.
 */
export async function migrateLegacyKey(): Promise<{ migrated: boolean; error?: string }> {
  const deps = getDeps();
  if (!deps) return { migrated: false };
  let key = "";
  try {
    key = (deps.legacyApiKey() || "").trim();
  } catch {
    key = "";
  }
  if (!key) return { migrated: false };
  const cfg = providerConfigs().find((p) => p.kind === "openrouter") ?? { id: "openrouter", kind: "openrouter" as const, label: "OpenRouter", enabled: true };
  const r = resolveProvider(cfg.id);
  const origin = r ? originOf(r.baseUrl) || OPENROUTER_ORIGIN : OPENROUTER_ORIGIN;
  try {
    const st = await secrets.set(cfg.id, origin, key);
    setStatus(st);
    deps.clearLegacyApiKey();
    keyStore.set((s) => ({ ...s, migrationError: null }));
    return { migrated: true };
  } catch (e) {
    const msg = `Couldn't move your OpenRouter key to Windows Credential Manager: ${errText(e)}`;
    keyStore.set((s) => ({ ...s, migrationError: msg }));
    return { migrated: false, error: msg };
  }
}

/* ───────────── auth for outgoing requests */

/**
 * Final auth for a wire request: keyOptional providers without a stored key are sent without auth;
 * the unmigrated v0.3 OpenRouter key (migration failed) is sent as a header to the OpenRouter origin only.
 */
export function applyAuth(wire: WireRequest, cfg: ProviderConfig, def: ProviderDefImpl): WireRequest {
  if (!wire.auth) return wire;
  if (def.auth.type === "none") return { ...wire, auth: null };
  const st = keyStore.get();
  const status = st.statuses[cfg.id];
  if (def.kind === "openrouter" && !status?.present) {
    const legacy = legacyKeyFor(cfg);
    if (legacy && originOf(wire.url) === OPENROUTER_ORIGIN) {
      return { ...wire, auth: null, headers: { ...wire.headers, Authorization: `Bearer ${legacy}` } };
    }
  }
  if ((def.keyOptional || def.local) && st.known && !status?.present) return { ...wire, auth: null };
  return wire;
}

/** Origin a provider's key is bound to (from its current base URL). */
export function providerOrigin(cfg: ProviderConfig, def: ProviderDefImpl): string {
  return originOf(baseUrlOf(cfg, def));
}
