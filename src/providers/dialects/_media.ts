// Shared binary, WAV, multipart, header, and usage helpers for modality dialects.
import type { ChatMessage, MessageStats } from "../../core/types";
import { isPlainObject } from "../../params/state";
import type { ChatRequest, DialectAdapter, ParserOut, ProviderContext, StreamParser } from "../types";
import { asNumber, asRecord } from "../util";

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (!clean) return new Uint8Array(0);
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (!bytes.length) return "";
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function decodeUtf8Base64(b64: string): string {
  if (!b64) return "";
  try {
    return new TextDecoder().decode(base64ToBytes(b64));
  } catch {
    return "";
  }
}

export function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Wraps raw 16-bit signed little-endian PCM bytes with a 44-byte RIFF/WAVE header (default 24 kHz mono). */
export function pcm16ToWavBytes(pcm: Uint8Array, sampleRate = 24000, channels = 1): Uint8Array {
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const buf = new Uint8Array(44 + pcm.length);
  const dv = new DataView(buf.buffer);
  // "RIFF"
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  dv.setUint32(4, 36 + pcm.length, true);
  // "WAVE"
  buf.set([0x57, 0x41, 0x56, 0x45], 8);
  // "fmt "
  buf.set([0x66, 0x6d, 0x74, 0x20], 12);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, byteRate, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bitsPerSample, true);
  // "data"
  buf.set([0x64, 0x61, 0x74, 0x61], 36);
  dv.setUint32(40, pcm.length, true);
  buf.set(pcm, 44);
  return buf;
}

/** Detects whether bytes start with a known audio container magic header (WAV, MP3, FLAC, OGG). */
export function detectAudioMagic(bytes: Uint8Array): string | null {
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45) {
    return "audio/wav";
  }
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return "audio/mpeg";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "audio/mpeg";
  if (bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return "audio/flac";
  if (bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return "audio/ogg";
  return null;
}

export function mimeForAudioFormat(fmt: string | undefined): string {
  switch ((fmt ?? "").toLowerCase()) {
    case "mp3":
    case "mpeg":
      return "audio/mpeg";
    case "flac":
      return "audio/flac";
    case "opus":
    case "ogg":
      return "audio/ogg";
    case "aac":
      return "audio/aac";
    case "webm":
      return "audio/webm";
    case "wav":
    case "pcm":
    case "pcm16":
    default:
      return "audio/wav";
  }
}

export function detectAudioMime(bytes: Uint8Array, fallbackFormat?: string): string {
  return detectAudioMagic(bytes) ?? mimeForAudioFormat(fallbackFormat);
}

export function audioFormatFromMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes("wav")) return "wav";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("flac")) return "flac";
  if (m.includes("ogg") || m.includes("opus")) return "ogg";
  if (m.includes("webm")) return "webm";
  if (m.includes("mp4") || m.includes("m4a")) return "mp4";
  return m.split("/")[1]?.split(";")[0] ?? "wav";
}

export function lastUserMessage(req: ChatRequest): ChatMessage | undefined {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    if (req.messages[i].role === "user") return req.messages[i];
  }
  return undefined;
}

export function bodyPassthrough(pt: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(pt)) if (!k.startsWith("$")) out[k] = v;
  return out;
}

export function dialectHeaders(
  req: ChatRequest,
  ctx: ProviderContext,
  contentType = "application/json",
  accept = "application/json",
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    ...(ctx.def.staticHeaders ?? {}),
    ...(ctx.cfg.headers ?? {}),
  };
  if (contentType) headers["Content-Type"] = contentType;
  const extra = req.passthrough.$headers;
  if (isPlainObject(extra)) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && v !== "") headers[k] = String(v);
    }
  }
  return headers;
}

export function usageFrom(u: unknown): Partial<MessageStats> {
  const r = asRecord(u);
  if (!r) return {};
  const m: Partial<MessageStats> = {};
  const prompt = asNumber(r.prompt_tokens) ?? asNumber(r.input_tokens) ?? asNumber(r.total_tokens);
  const completion = asNumber(r.completion_tokens) ?? asNumber(r.output_tokens);
  if (prompt !== undefined) m.promptTokens = prompt;
  if (completion !== undefined) m.completionTokens = completion;
  if (typeof r.cost === "number") m.cost = r.cost;
  return m;
}

export interface MultipartField {
  name: string;
  value?: string;
  file?: { filename: string; contentType: string; bytes: Uint8Array };
}

/** Builds an RFC 7578 multipart/form-data payload encoded as base64 for WireRequest.bodyBase64. */
export function buildMultipartFormData(fields: MultipartField[]): { contentType: string; bodyBase64: string } {
  const boundary = `----RouterChatBoundary${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const esc = (s: string) => s.replace(/["\r\n]/g, "_");
  for (const f of fields) {
    if (f.file) {
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="${esc(f.name)}"; filename="${esc(f.file.filename)}"\r\nContent-Type: ${f.file.contentType || "application/octet-stream"}\r\n\r\n`;
      parts.push(enc.encode(head), f.file.bytes, enc.encode("\r\n"));
    } else if (f.value !== undefined) {
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="${esc(f.name)}"\r\n\r\n${f.value}\r\n`;
      parts.push(enc.encode(head));
    }
  }
  parts.push(enc.encode(`--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    bodyBase64: bytesToBase64(concatBytes(parts)),
  };
}

/** Minimal StreamParser shim for non-streaming adapters. */
export function nonStreamingParser(parseResponse: DialectAdapter["parseResponse"], req: ChatRequest): StreamParser {
  return {
    push(ev): ParserOut[] {
      const data = ev.data.trim();
      if (!data || data === "[DONE]") return [];
      try {
        return parseResponse(JSON.parse(data), req);
      } catch {
        return [];
      }
    },
    end: () => [],
  };
}
