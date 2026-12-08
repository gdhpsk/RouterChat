// Voice dictation helpers (pure): which provider transcribes, multipart body encoding.
import type { ProviderConfig } from "../../core/types";

export interface Transcriber {
  providerId: string;
  url: string;
  model: string;
  label: string;
}

const TRANSCRIBERS: Partial<Record<ProviderConfig["kind"], { base: string; model: string }>> = {
  openai: { base: "https://api.openai.com/v1", model: "gpt-4o-mini-transcribe" },
  groq: { base: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo" },
};

/** First enabled transcription-capable provider whose key is present. */
export function pickTranscriber(cfgs: readonly ProviderConfig[], hasKey: (id: string) => boolean | null): Transcriber | null {
  for (const kind of ["groq", "openai"] as const) {
    for (const c of cfgs) {
      if (c.kind !== kind || !c.enabled || hasKey(c.id) !== true) continue;
      const t = TRANSCRIBERS[kind];
      if (!t) continue;
      const base = (c.baseUrl || t.base).replace(/\/+$/, "");
      return { providerId: c.id, url: `${base}/audio/transcriptions`, model: t.model, label: c.label };
    }
  }
  return null;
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
  let bin = "";
  for (let i = 0; i < all.length; i += 0x8000) bin += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return btoa(bin);
}
