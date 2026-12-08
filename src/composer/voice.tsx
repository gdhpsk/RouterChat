// Voice dictation (S, C13): MediaRecorder → multipart upload through Rust (fetchBinary / net_fetch) to the
// OpenAI-compatible /audio/transcriptions endpoint of a provider that has a key (OpenAI or Groq).
import { useEffect, useRef, useState } from "react";
import { fetchBinary, keyStore, providers } from "../providers";
import { useStore } from "../state/createStore";
import { useSettings } from "../state/hooks";
import { IconButton } from "../ui/IconButton";
import { toast } from "../ui/registry/toast";
import { multipartBase64, pickTranscriber, type Transcriber } from "./logic/voice";

function decodeBase64Text(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function transcribe(t: Transcriber, blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const boundary = `----RouterChat${Math.random().toString(16).slice(2)}`;
  const mime = blob.type || "audio/webm";
  const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm";
  const body = multipartBase64({ model: t.model, response_format: "json" }, { name: `dictation.${ext}`, mime, bytes }, boundary);
  const res = await fetchBinary(t.url, { providerId: t.providerId, method: "POST", headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` }, bodyBase64: body });
  const text = decodeBase64Text(res.base64);
  if (res.status < 200 || res.status >= 300) {
    let msg = text.slice(0, 200);
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string };
      msg = typeof j.error === "string" ? j.error : (j.error?.message ?? msg);
    } catch {
      /* not JSON */
    }
    throw new Error(`${t.label}: ${msg || `HTTP ${res.status}`}`);
  }
  try {
    const j = JSON.parse(text) as { text?: string };
    return (j.text ?? "").trim();
  } catch {
    return text.trim();
  }
}

export function VoiceButton({ onText }: { onText: (text: string) => void }): JSX.Element | null {
  const cfgs = useSettings((s) => s.providers);
  useStore(keyStore, (s) => s);
  const target = pickTranscriber(cfgs, (id) => providers.providerHasKey(id));
  const [state, setState] = useState<"idle" | "recording" | "busy">("idle");
  const rec = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);

  useEffect(
    () => () => {
      try {
        rec.current?.stop();
      } catch {
        /* already stopped */
      }
      stream.current?.getTracks().forEach((t) => t.stop());
    },
    [],
  );

  if (!target || typeof MediaRecorder === "undefined" || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;

  const start = async () => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.current = s;
      const r = new MediaRecorder(s);
      const chunks: Blob[] = [];
      r.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      r.onstop = () => {
        s.getTracks().forEach((t) => t.stop());
        stream.current = null;
        const blob = new Blob(chunks, { type: r.mimeType || "audio/webm" });
        if (!blob.size) {
          setState("idle");
          return;
        }
        setState("busy");
        transcribe(target, blob)
          .then((text) => {
            if (text) onText(text);
          })
          .catch((e) => toast.show({ text: `Dictation failed: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" }))
          .finally(() => setState("idle"));
      };
      rec.current = r;
      r.start();
      setState("recording");
    } catch (e) {
      toast.show({ text: `Microphone unavailable: ${e instanceof Error ? e.message : String(e)}`, tone: "warn" });
      setState("idle");
    }
  };

  const stop = () => {
    try {
      rec.current?.stop();
    } catch {
      setState("idle");
    }
    rec.current = null;
  };

  return (
    <IconButton
      icon="mic"
      size="sm"
      label={state === "recording" ? "Stop dictation" : state === "busy" ? "Transcribing…" : `Dictate (${target.label})`}
      active={state === "recording"}
      disabled={state === "busy"}
      className={`cp-mic${state === "recording" ? " is-recording" : ""}`}
      onClick={() => (state === "recording" ? stop() : void start())}
    />
  );
}
