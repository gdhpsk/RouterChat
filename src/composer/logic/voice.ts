// Voice-to-AI helpers: STT (OpenRouter / OpenAI / Groq), TTS (OpenRouter / OpenAI / Browser SpeechSynthesis),
// markdown stripping for natural speech, and multipart/base64 wire encoding.
import type { ModelInfo, ModelRef, ProviderConfig } from "../../core/types";
import { fetchBinary } from "../../providers";

export interface Transcriber {
  providerId: string;
  url: string;
  model: string;
  ref: ModelRef;
  label: string;
  mode: "json" | "multipart";
}

export interface SpeechTarget {
  providerId: string;
  url: string;
  model: string;
  ref: ModelRef;
  label: string;
}

export interface VoiceModelOption {
  ref: ModelRef;
  providerId: string;
  model: string;
  label: string;
  providerLabel: string;
}

export const VOICE_TTS_VOICES = ["alloy", "nova", "coral", "ash", "echo", "sage", "shimmer"] as const;
export const VOICE_TTS_SPEEDS = [0.75, 1, 1.25, 1.5] as const;

const DEFAULT_BASE: Partial<Record<ProviderConfig["kind"], string>> = {
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
  groq: "https://api.groq.com/openai/v1",
};

const DEFAULT_STT_MODEL: Partial<Record<ProviderConfig["kind"], string>> = {
  groq: "whisper-large-v3-turbo",
  openai: "gpt-4o-mini-transcribe",
  openrouter: "openai/whisper-1",
};

const BUILTIN_STT_MODELS: Partial<Record<ProviderConfig["kind"], readonly { id: string; label: string }[]>> = {
  openai: [
    { id: "gpt-4o-mini-transcribe", label: "GPT-4o Mini Transcribe" },
    { id: "whisper-1", label: "Whisper v1" },
  ],
  groq: [
    { id: "whisper-large-v3-turbo", label: "Whisper Large v3 Turbo" },
    { id: "whisper-large-v3", label: "Whisper Large v3" },
  ],
};

const BUILTIN_TTS_MODELS: Partial<Record<ProviderConfig["kind"], readonly { id: string; label: string }[]>> = {
  openai: [
    { id: "gpt-4o-mini-tts", label: "GPT-4o Mini TTS" },
    { id: "tts-1", label: "TTS-1" },
    { id: "tts-1-hd", label: "TTS-1 HD" },
  ],
};

function baseUrlOf(c: ProviderConfig): string | null {
  const raw = c.baseUrl || DEFAULT_BASE[c.kind];
  return raw ? raw.replace(/\/+$/, "") : null;
}

function parseRef(ref: string): { providerId: string; modelId: string } | null {
  const idx = ref.indexOf(":");
  if (idx <= 0 || idx === ref.length - 1) return null;
  return { providerId: ref.slice(0, idx), modelId: ref.slice(idx + 1) };
}

function makeTranscriber(cfg: ProviderConfig, modelId: string): Transcriber | null {
  const base = baseUrlOf(cfg);
  if (!base) return null;
  return {
    providerId: cfg.id,
    url: `${base}/audio/transcriptions`,
    model: modelId,
    ref: `${cfg.id}:${modelId}`,
    label: cfg.label,
    mode: cfg.kind === "openrouter" ? "json" : "multipart",
  };
}

/**
 * Resolves the active Speech-to-Text transcriber across OpenRouter, OpenAI, and Groq.
 * - Uses `preferredRef` if its provider is enabled & keyed.
 * - Otherwise prefers catalog transcription models on enabled keyed providers (groq → openai → openrouter, preferring openai/whisper-1 on OpenRouter).
 * - Falls back to built-in defaults (groq → openai → openrouter).
 */
export function pickTranscriber(
  cfgs: readonly ProviderConfig[],
  hasKey: (id: string) => boolean | null,
  catalogModels?: readonly ModelInfo[],
  preferredRef?: ModelRef | null,
): Transcriber | null {
  const keyed = cfgs.filter((c) => c.enabled && hasKey(c.id) === true);
  if (!keyed.length) return null;

  if (preferredRef) {
    const parsed = parseRef(preferredRef);
    if (parsed) {
      const cfg = keyed.find((c) => c.id === parsed.providerId);
      if (cfg) {
        const t = makeTranscriber(cfg, parsed.modelId);
        if (t) return t;
      }
    }
  }

  const byId = new Map(keyed.map((c) => [c.id, c]));
  const sttCatalog = (catalogModels ?? []).filter((m) => byId.has(m.providerId) && m.caps.output.includes("transcription"));

  for (const kind of ["groq", "openai", "openrouter"] as const) {
    for (const c of keyed) {
      if (c.kind !== kind) continue;
      const fromCatalog = sttCatalog.filter((m) => m.providerId === c.id);
      if (fromCatalog.length) {
        const preferred =
          kind === "openrouter"
            ? fromCatalog.find((m) => m.id === "openai/whisper-1") ?? fromCatalog[0]
            : fromCatalog.find((m) => m.id === DEFAULT_STT_MODEL[kind]) ?? fromCatalog[0];
        const t = makeTranscriber(c, preferred.id);
        if (t) return t;
      }
      const defModel = DEFAULT_STT_MODEL[kind];
      if (defModel) {
        const t = makeTranscriber(c, defModel);
        if (t) return t;
      }
    }
  }

  if (sttCatalog.length) {
    const first = sttCatalog[0];
    const cfg = byId.get(first.providerId);
    if (cfg) return makeTranscriber(cfg, first.id);
  }
  return null;
}

/** Resolves a Speech/TTS endpoint target when `preferredRef` is configured on an enabled keyed provider. */
export function pickSpeechTarget(
  cfgs: readonly ProviderConfig[],
  hasKey: (id: string) => boolean | null,
  _catalogModels?: readonly ModelInfo[],
  preferredRef?: ModelRef | null,
): SpeechTarget | null {
  if (!preferredRef) return null;
  const parsed = parseRef(preferredRef);
  if (!parsed) return null;
  const cfg = cfgs.find((c) => c.id === parsed.providerId && c.enabled && hasKey(c.id) === true);
  if (!cfg) return null;
  const base = baseUrlOf(cfg);
  if (!base) return null;
  return {
    providerId: cfg.id,
    url: `${base}/audio/speech`,
    model: parsed.modelId,
    ref: `${cfg.id}:${parsed.modelId}`,
    label: cfg.label,
  };
}

/** Selectable STT models across enabled keyed providers (OpenRouter catalog, OpenAI, Groq). */
export function listSttModels(
  cfgs: readonly ProviderConfig[],
  hasKey: (id: string) => boolean | null,
  catalogModels: readonly ModelInfo[] = [],
): VoiceModelOption[] {
  const out: VoiceModelOption[] = [];
  const seen = new Set<ModelRef>();
  const add = (cfg: ProviderConfig, id: string, label: string) => {
    const ref: ModelRef = `${cfg.id}:${id}`;
    if (seen.has(ref)) return;
    seen.add(ref);
    out.push({ ref, providerId: cfg.id, model: id, label, providerLabel: cfg.label });
  };

  for (const cfg of cfgs) {
    if (!cfg.enabled || hasKey(cfg.id) !== true) continue;
    const cat = catalogModels.filter((m) => m.providerId === cfg.id && m.caps.output.includes("transcription"));
    if (cfg.kind === "openrouter") {
      for (const m of cat) add(cfg, m.id, m.name || m.id);
      if (!cat.length) add(cfg, "openai/whisper-1", "Whisper v1");
    } else {
      for (const b of BUILTIN_STT_MODELS[cfg.kind] ?? []) add(cfg, b.id, b.label);
      for (const m of cat) add(cfg, m.id, m.name || m.id);
    }
  }
  return out;
}

/** Selectable Speech/TTS models across enabled keyed providers (OpenRouter catalog, OpenAI). */
export function listTtsModels(
  cfgs: readonly ProviderConfig[],
  hasKey: (id: string) => boolean | null,
  catalogModels: readonly ModelInfo[] = [],
): VoiceModelOption[] {
  const out: VoiceModelOption[] = [];
  const seen = new Set<ModelRef>();
  const add = (cfg: ProviderConfig, id: string, label: string) => {
    const ref: ModelRef = `${cfg.id}:${id}`;
    if (seen.has(ref)) return;
    seen.add(ref);
    out.push({ ref, providerId: cfg.id, model: id, label, providerLabel: cfg.label });
  };

  for (const cfg of cfgs) {
    if (!cfg.enabled || hasKey(cfg.id) !== true) continue;
    const cat = catalogModels.filter((m) => m.providerId === cfg.id && m.caps.output.includes("speech"));
    if (cfg.kind === "openrouter") {
      for (const m of cat) add(cfg, m.id, m.name || m.id);
    } else {
      for (const b of BUILTIN_TTS_MODELS[cfg.kind] ?? []) add(cfg, b.id, b.label);
      for (const m of cat) add(cfg, m.id, m.name || m.id);
    }
  }
  return out;
}

/** Strips markdown formatting & code fences so TTS reads clean natural prose. */
export function stripMarkdownForSpeech(md: string): string {
  if (!md) return "";
  return md
    // remove fenced code blocks
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    // images: keep alt text if present, else drop
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    // links: keep link label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // bare URLs
    .replace(/https?:\/\/\S+/g, "")
    // inline code: keep inner text
    .replace(/`([^`]+)`/g, "$1")
    // headings, blockquotes, list bullets, horizontal rules
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*([-*_]){3,}\s*$/gm, " ")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    // table dividers & pipes
    .replace(/^\s*\|?[-:\s|]+\|?\s*$/gm, " ")
    .replace(/\|/g, " ")
    // bold / italic / strikethrough markers
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])([*_])([^*_\n]+)\2(?=[\s.,!?;:)]|$)/g, "$1$3")
    // strip simple HTML tags
    .replace(/<[^>]+>/g, " ")
    // normalize whitespace
    .replace(/\r?\n+/g, ". ")
    .replace(/\.\s*\./g, ".")
    .replace(/\s+/g, " ")
    .trim();
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function decodeBase64Text(b64: string): string {
  return new TextDecoder().decode(base64ToBytes(b64));
}

/** multipart/form-data body (file + fields) as base64. */
export function multipartBase64(fields: Record<string, string>, file: { name: string; mime: string; bytes: Uint8Array }, boundary: string): string {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.mime}\r\n\r\n`));
  parts.push(file.bytes);
  parts.push(enc.encode(`\r\n--${boundary}--\r\n`));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.length;
  }
  return bytesToBase64(all);
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/** Calls POST /audio/speech via fetchBinary and returns a playable URL (blob or remote URL) with revoke cleanup. */
export async function synthesizeSpeech(
  target: SpeechTarget,
  text: string,
  opts: { voice?: string; speed?: number } = {},
  signal?: AbortSignal,
): Promise<{ blobUrl: string; revoke: () => void }> {
  if (signal?.aborted) throw abortError();
  const payload = {
    model: target.model,
    input: text,
    voice: opts.voice || "alloy",
    response_format: "mp3",
    speed: opts.speed ?? 1,
  };
  const res = await fetchBinary(target.url, {
    providerId: target.providerId,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    bodyBase64: utf8ToBase64(JSON.stringify(payload)),
  });
  if (signal?.aborted) throw abortError();

  if (res.status < 200 || res.status >= 300) {
    const raw = res.base64 ? decodeBase64Text(res.base64) : "";
    let msg = raw.slice(0, 200);
    try {
      const j = JSON.parse(raw) as { error?: { message?: string } | string };
      msg = typeof j.error === "string" ? j.error : (j.error?.message ?? msg);
    } catch {
      /* not JSON */
    }
    throw new Error(`${target.label}: ${msg || `HTTP ${res.status}`}`);
  }

  const isJson = res.mime.includes("json") || res.base64.startsWith("ey");
  if (isJson) {
    try {
      const parsed = JSON.parse(decodeBase64Text(res.base64)) as {
        url?: string;
        audio_url?: string;
        data?: string;
        mime?: string;
        audio?: { url?: string; audio_url?: string; data?: string; mime?: string };
      };
      const directUrl = parsed.url ?? parsed.audio_url ?? parsed.audio?.url ?? parsed.audio?.audio_url;
      if (directUrl) {
        return { blobUrl: directUrl, revoke: () => {} };
      }
      const b64Data = parsed.data ?? parsed.audio?.data;
      if (b64Data) {
        if (b64Data.startsWith("http://") || b64Data.startsWith("https://") || b64Data.startsWith("data:")) {
          return { blobUrl: b64Data, revoke: () => {} };
        }
        const audioMime = parsed.mime ?? parsed.audio?.mime ?? "audio/mpeg";
        const blob = new Blob([new Uint8Array(base64ToBytes(b64Data))], { type: audioMime });
        const blobUrl = URL.createObjectURL(blob);
        return { blobUrl, revoke: () => URL.revokeObjectURL(blobUrl) };
      }
    } catch {
      /* fall through to binary */
    }
  }

  if (!res.base64) throw new Error(`${target.label}: Empty audio response`);
  const audioMime = res.mime.startsWith("audio/") ? res.mime : "audio/mpeg";
  const blob = new Blob([new Uint8Array(base64ToBytes(res.base64))], { type: audioMime });
  const blobUrl = URL.createObjectURL(blob);
  return { blobUrl, revoke: () => URL.revokeObjectURL(blobUrl) };
}

/** Promise wrapper around window.speechSynthesis that respects AbortSignal. */
export function speakWithBrowser(text: string, speed = 1, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
      reject(new Error("Browser speech synthesis is unavailable."));
      return;
    }
    const clean = text.trim();
    if (!clean) {
      resolve();
      return;
    }
    synth.cancel();
    const utt = new SpeechSynthesisUtterance(clean);
    utt.rate = Math.min(2, Math.max(0.5, speed || 1));
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      try {
        synth.cancel();
      } catch {
        /* ignore */
      }
      finish();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    utt.onend = () => finish();
    utt.onerror = (ev) => {
      if (signal?.aborted || ev.error === "canceled" || ev.error === "interrupted") finish();
      else finish(new Error(`Speech synthesis error: ${ev.error}`));
    };
    synth.speak(utt);
  });
}
