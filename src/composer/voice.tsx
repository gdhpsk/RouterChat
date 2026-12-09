// Voice-to-AI (STT → Active AI → Optional Speech/TTS Reply) & Voice Settings Popover.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelInfo, VoiceSettings } from "../core/types";
import { shortModelName } from "../core/format";
import { fetchBinary, keyStore, providers } from "../providers";
import { useCatalog } from "../providers/hooks";
import { getPath, updateSettings } from "../state/actions";
import { shallowEqual, useStore } from "../state/createStore";
import { useSettings } from "../state/hooks";
import { DEFAULT_VOICE_SETTINGS } from "../storage/settings";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { Popover } from "../ui/Popover";
import { Select, type SelectOption } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { toast } from "../ui/registry/toast";
import {
  VOICE_TTS_SPEEDS,
  VOICE_TTS_VOICES,
  bytesToBase64,
  decodeBase64Text,
  listSttModels,
  listTtsModels,
  multipartBase64,
  pickSpeechTarget,
  pickTranscriber,
  speakWithBrowser,
  stripMarkdownForSpeech,
  synthesizeSpeech,
  utf8ToBase64,
  type SpeechTarget,
  type Transcriber,
} from "./logic/voice";

export type VoicePhase = "idle" | "listening" | "transcribing" | "thinking" | "speaking";

export function effectiveVoiceSettings(v: VoiceSettings | undefined): VoiceSettings {
  return v ? { ...DEFAULT_VOICE_SETTINGS, ...v } : DEFAULT_VOICE_SETTINGS;
}

export function patchVoiceSettings(patch: Partial<VoiceSettings>): void {
  updateSettings((s) => ({
    ...s,
    voice: { ...effectiveVoiceSettings(s.voice), ...patch },
  }));
}

async function transcribeAudio(t: Transcriber, blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mime = (blob.type || "audio/webm").split(";")[0].trim() || "audio/webm";
  let res: { status: number; mime: string; base64: string };

  if (t.mode === "json") {
    const payload = {
      model: t.model,
      file: `data:${mime};base64,${bytesToBase64(bytes)}`,
      response_format: "json",
    };
    res = await fetchBinary(t.url, {
      providerId: t.providerId,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      bodyBase64: utf8ToBase64(JSON.stringify(payload)),
    });
  } else {
    const boundary = `----RouterChat${Math.random().toString(16).slice(2)}`;
    const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : mime.includes("wav") ? "wav" : "webm";
    const body = multipartBase64({ model: t.model, response_format: "json" }, { name: `dictation.${ext}`, mime, bytes }, boundary);
    res = await fetchBinary(t.url, {
      providerId: t.providerId,
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      bodyBase64: body,
    });
  }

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

function playAudioUrl(url: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const audio = new Audio(url);
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      audio.onended = null;
      audio.onerror = null;
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      try {
        audio.pause();
        audio.src = "";
      } catch {
        /* ignore */
      }
      finish();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    audio.onended = () => finish();
    audio.onerror = () => finish(new Error("Audio playback failed."));
    void audio.play().catch((e: unknown) => {
      if (signal.aborted) finish();
      else finish(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

export interface UseVoiceTalkArgs {
  convId: string;
  model: ModelInfo | undefined;
  running: boolean;
  currentLeafId: string | null;
  onText: (text: string) => void;
  onSendVoice: (text: string) => void | Promise<void>;
  onAttachAudio: (blob: Blob, sendNow: boolean) => void | Promise<void>;
}

export interface VoiceTalkHandle {
  phase: VoicePhase;
  supported: boolean;
  canRecord: boolean;
  isTranscriptionModel: boolean;
  target: Transcriber | null;
  ttsTarget: SpeechTarget | null;
  voice: VoiceSettings;
  sttOptions: ReturnType<typeof listSttModels>;
  ttsOptions: ReturnType<typeof listTtsModels>;
  startListening: () => void;
  stopListening: () => void;
  toggleListening: () => void;
  stopSpeaking: () => void;
  endVoiceTalk: () => void;
}

export function useVoiceTalk(args: UseVoiceTalkArgs): VoiceTalkHandle {
  const cfgs = useSettings((s) => s.providers, shallowEqual);
  const rawVoice = useSettings((s) => s.voice, shallowEqual);
  const voice = useMemo(() => effectiveVoiceSettings(rawVoice), [rawVoice]);
  const catalogModels = useCatalog((s) => s.models);
  const keyState = useStore(keyStore, (s) => s);

  const hasKey = useCallback((id: string) => providers.providerHasKey(id), [keyState]); // eslint-disable-line react-hooks/exhaustive-deps
  const target = useMemo(
    () => pickTranscriber(cfgs, hasKey, catalogModels, voice.sttModel),
    [cfgs, hasKey, catalogModels, voice.sttModel],
  );
  const ttsTarget = useMemo(
    () => pickSpeechTarget(cfgs, hasKey, catalogModels, voice.ttsModel),
    [cfgs, hasKey, catalogModels, voice.ttsModel],
  );
  const sttOptions = useMemo(() => listSttModels(cfgs, hasKey, catalogModels), [cfgs, hasKey, catalogModels]);
  const ttsOptions = useMemo(() => listTtsModels(cfgs, hasKey, catalogModels), [cfgs, hasKey, catalogModels]);

  const isTranscriptionModel = !!args.model?.caps.output.includes("transcription");
  const supported =
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia;
  const canRecord = supported && (!!target || isTranscriptionModel);

  const [phase, setPhase] = useState<VoicePhase>("idle");
  const recRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const speakAbortRef = useRef<AbortController | null>(null);
  const revokeRef = useRef<(() => void) | null>(null);
  const waitingRef = useRef(false);
  const sawRunningRef = useRef(false);
  const prevLeafRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const targetRef = useRef(target);
  targetRef.current = target;
  const ttsTargetRef = useRef(ttsTarget);
  ttsTargetRef.current = ttsTarget;
  const isTranscriptionRef = useRef(isTranscriptionModel);
  isTranscriptionRef.current = isTranscriptionModel;
  const callbacksRef = useRef(args);
  callbacksRef.current = args;

  const stopPlayback = useCallback(() => {
    if (speakAbortRef.current) {
      speakAbortRef.current.abort();
      speakAbortRef.current = null;
    }
    if (revokeRef.current) {
      revokeRef.current();
      revokeRef.current = null;
    }
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
  }, []);

  const stopRecorder = useCallback((discard: boolean) => {
    const r = recRef.current;
    recRef.current = null;
    if (r) {
      if (discard) {
        r.onstop = null;
        r.ondataavailable = null;
      }
      try {
        if (r.state !== "inactive") r.stop();
      } catch {
        /* already stopped */
      }
    }
    if (discard && streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      waitingRef.current = false;
      stopRecorder(true);
      stopPlayback();
    };
  }, [stopRecorder, stopPlayback]);

  const startListening = useCallback(() => {
    if (!supported) {
      toast.show({ text: "Microphone recording is not supported in this environment.", tone: "warn" });
      return;
    }
    if (!targetRef.current && !isTranscriptionRef.current) {
      toast.show({ text: "Connect OpenRouter, OpenAI, or Groq to use speech-to-text.", tone: "warn" });
      return;
    }
    stopPlayback();
    waitingRef.current = false;
    sawRunningRef.current = false;

    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((s) => {
        if (!mountedRef.current) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = s;
        const r = new MediaRecorder(s);
        const chunks: Blob[] = [];
        r.ondataavailable = (e) => {
          if (e.data.size) chunks.push(e.data);
        };
        r.onstop = () => {
          s.getTracks().forEach((t) => t.stop());
          streamRef.current = null;
          if (!mountedRef.current) return;
          const blob = new Blob(chunks, { type: r.mimeType || "audio/webm" });
          if (!blob.size) {
            setPhase("idle");
            return;
          }
          // When active model is a Transcription model, attach recorded audio directly (or auto-send to transcribe)
          if (isTranscriptionRef.current) {
            setPhase("idle");
            void callbacksRef.current.onAttachAudio(blob, voiceRef.current.autoSend);
            return;
          }
          const stt = targetRef.current;
          if (!stt) {
            setPhase("idle");
            return;
          }
          setPhase("transcribing");
          transcribeAudio(stt, blob)
            .then((transcript) => {
              if (!mountedRef.current) return;
              if (!transcript) {
                setPhase("idle");
                return;
              }
              const v = voiceRef.current;
              if (v.autoSend) {
                prevLeafRef.current = callbacksRef.current.currentLeafId;
                waitingRef.current = v.autoSpeak;
                sawRunningRef.current = false;
                setPhase(v.autoSpeak ? "thinking" : "idle");
                void callbacksRef.current.onSendVoice(transcript);
              } else {
                setPhase("idle");
                callbacksRef.current.onText(transcript);
              }
            })
            .catch((e) => {
              if (!mountedRef.current) return;
              toast.show({ text: `Dictation failed: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" });
              setPhase("idle");
            });
        };
        recRef.current = r;
        r.start();
        setPhase("listening");
      })
      .catch((e) => {
        toast.show({ text: `Microphone unavailable: ${e instanceof Error ? e.message : String(e)}`, tone: "warn" });
        setPhase("idle");
      });
  }, [supported, stopPlayback]);

  const stopListening = useCallback(() => {
    stopRecorder(false);
  }, [stopRecorder]);

  const toggleListening = useCallback(() => {
    if (phase === "listening") stopListening();
    else if (phase === "idle" || phase === "speaking") startListening();
  }, [phase, startListening, stopListening]);

  const stopSpeaking = useCallback(() => {
    stopPlayback();
    waitingRef.current = false;
    setPhase("idle");
  }, [stopPlayback]);

  const endVoiceTalk = useCallback(() => {
    waitingRef.current = false;
    sawRunningRef.current = false;
    stopRecorder(true);
    stopPlayback();
    setPhase("idle");
  }, [stopRecorder, stopPlayback]);

  // Watch active run & latest assistant reply to auto-speak in Talk-to-AI mode
  useEffect(() => {
    if (!waitingRef.current) return;
    if (args.running) {
      sawRunningRef.current = true;
      setPhase("thinking");
      return;
    }
    const path = getPath(args.convId);
    const last = path[path.length - 1];
    const hasNewReply = !!last && last.id !== prevLeafRef.current && last.role === "assistant" && !last.pending;
    if (!hasNewReply && !sawRunningRef.current) return;

    waitingRef.current = false;
    sawRunningRef.current = false;

    if (!last || last.role !== "assistant" || last.error || !voiceRef.current.autoSpeak) {
      setPhase("idle");
      return;
    }
    // If model already returned native audio clips, skip duplicate TTS
    if (last.audio?.length) {
      setPhase("idle");
      return;
    }
    const spoken = stripMarkdownForSpeech(last.content);
    if (!spoken) {
      setPhase("idle");
      return;
    }

    const ac = new AbortController();
    speakAbortRef.current = ac;
    setPhase("speaking");

    const runSpeak = async () => {
      const tts = ttsTargetRef.current;
      const v = voiceRef.current;
      if (tts) {
        const { blobUrl, revoke } = await synthesizeSpeech(tts, spoken, { voice: v.ttsVoice, speed: v.ttsSpeed }, ac.signal);
        if (ac.signal.aborted) {
          revoke();
          return;
        }
        revokeRef.current = revoke;
        try {
          await playAudioUrl(blobUrl, ac.signal);
        } finally {
          revoke();
          if (revokeRef.current === revoke) revokeRef.current = null;
        }
      } else {
        await speakWithBrowser(spoken, v.ttsSpeed, ac.signal);
      }
    };

    void runSpeak()
      .then(() => {
        if (!mountedRef.current || ac.signal.aborted) return;
        speakAbortRef.current = null;
        if (voiceRef.current.continuous && voiceRef.current.autoSend) {
          startListening();
        } else {
          setPhase("idle");
        }
      })
      .catch((e) => {
        if (!mountedRef.current || ac.signal.aborted) return;
        speakAbortRef.current = null;
        toast.show({ text: `Speech playback failed: ${e instanceof Error ? e.message : String(e)}`, tone: "warn" });
        setPhase("idle");
      });
  }, [args.running, args.currentLeafId, args.convId, startListening]);

  return {
    phase,
    supported,
    canRecord,
    isTranscriptionModel,
    target,
    ttsTarget,
    voice,
    sttOptions,
    ttsOptions,
    startListening,
    stopListening,
    toggleListening,
    stopSpeaking,
    endVoiceTalk,
  };
}

/* ───────────────────────── Status bar above the composer */

export function VoiceTalkBar({ voiceTalk }: { voiceTalk: VoiceTalkHandle }): JSX.Element | null {
  const { phase, target, isTranscriptionModel, stopListening, stopSpeaking, endVoiceTalk } = voiceTalk;
  if (phase === "idle") return null;

  const modelLabel = target ? shortModelName(target.ref) : "STT";
  const label =
    phase === "listening"
      ? isTranscriptionModel
        ? "Recording audio to transcribe…"
        : "Voice Talk · Listening…"
      : phase === "transcribing"
        ? `Transcribing via ${modelLabel}…`
        : phase === "thinking"
          ? "Voice Talk · AI thinking…"
          : "Speaking reply…";

  return (
    <div className={`cp-voice-bar is-${phase}`} role="status" aria-live="polite">
      <Icon name={phase === "speaking" ? "volume" : phase === "listening" ? "mic" : "waveform"} size={14} className="cp-voice-bar-icon" />
      <span className="cp-voice-bar-text">{label}</span>
      <div className="cp-voice-bar-actions">
        {phase === "listening" && (
          <Button size="sm" variant="primary" onClick={stopListening}>
            Done
          </Button>
        )}
        {phase === "speaking" && (
          <Button size="sm" variant="secondary" onClick={stopSpeaking}>
            Stop speaking
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={endVoiceTalk}>
          End voice talk
        </Button>
      </div>
    </div>
  );
}

/* ───────────────────────── Composer toolbar controls (Mic + Talk-to-AI Popover) */

export function VoiceControls({ voiceTalk }: { voiceTalk: VoiceTalkHandle }): JSX.Element | null {
  const [popOpen, setPopOpen] = useState(false);
  const [customVoice, setCustomVoice] = useState("");
  const settingsBtnRef = useRef<HTMLButtonElement>(null);

  const { phase, canRecord, isTranscriptionModel, target, voice, sttOptions, ttsOptions, toggleListening, startListening, endVoiceTalk } = voiceTalk;
  const isCustomVoice = !(VOICE_TTS_VOICES as readonly string[]).includes(voice.ttsVoice);

  useEffect(() => {
    if (popOpen) setCustomVoice(isCustomVoice ? voice.ttsVoice : "");
  }, [popOpen, isCustomVoice, voice.ttsVoice]);

  if (!canRecord) return null;

  const talkActive = voice.autoSend || voice.autoSpeak;
  const sttSelectOptions: SelectOption<string>[] = [
    { value: "__auto__", label: "Auto (best keyed provider)", hint: target ? shortModelName(target.ref) : undefined },
    ...sttOptions.map((o) => ({ value: o.ref, label: shortModelName(o.ref, o.label), hint: o.providerLabel, group: o.providerLabel })),
  ];
  const ttsSelectOptions: SelectOption<string>[] = [
    { value: "__browser__", label: "Browser built-in speech", hint: "Free, local" },
    ...ttsOptions.map((o) => ({ value: o.ref, label: shortModelName(o.ref, o.label), hint: o.providerLabel, group: o.providerLabel })),
  ];
  const voiceSelectOptions: SelectOption<string>[] = [
    ...VOICE_TTS_VOICES.map((v) => ({ value: v, label: v })),
    { value: "__custom__", label: isCustomVoice ? `Custom (${voice.ttsVoice})` : "Custom voice ID…" },
  ];

  const micLabel =
    phase === "listening"
      ? "Stop recording"
      : phase === "transcribing"
        ? "Transcribing…"
        : isTranscriptionModel
          ? "Record audio to transcribe"
          : voice.autoSend
            ? `Talk to AI (${target ? shortModelName(target.ref) : "STT"})`
            : `Dictate (${target ? target.label : "STT"})`;

  return (
    <span className="cp-voice-group">
      <IconButton
        icon="mic"
        size="sm"
        label={micLabel}
        active={phase === "listening"}
        disabled={phase === "transcribing" || phase === "thinking"}
        className={`cp-mic${phase === "listening" ? " is-recording" : ""}`}
        onClick={toggleListening}
      />
      <IconButton
        ref={settingsBtnRef}
        icon="headphones"
        size="sm"
        label={talkActive ? "Talk-to-AI voice settings (active)" : "Talk-to-AI voice settings"}
        active={talkActive || popOpen}
        className={`cp-voice-btn${talkActive ? " is-active" : ""}`}
        onClick={() => setPopOpen((o) => !o)}
      />
      <Popover
        open={popOpen}
        onOpenChange={setPopOpen}
        anchorRef={settingsBtnRef}
        placement="top-end"
        width={320}
        label="Voice & Talk-to-AI settings"
        className="cp-voice-pop"
      >
        <div className="cp-voice-pop-head">
          <Icon name="headphones" size={14} />
          <span>Voice &amp; Talk-to-AI</span>
        </div>

        <div className="cp-voice-toggles">
          <div className="cp-voice-row">
            <div className="cp-voice-row-text">
              <span className="cp-voice-row-label">Talk to AI (auto-send voice)</span>
              <span className="cp-voice-row-hint">Send spoken transcript straight to the active model</span>
            </div>
            <Switch
              size="sm"
              checked={voice.autoSend}
              ariaLabel="Talk to AI (auto-send voice)"
              onChange={(v) => patchVoiceSettings({ autoSend: v })}
            />
          </div>
          <div className="cp-voice-row">
            <div className="cp-voice-row-text">
              <span className="cp-voice-row-label">Speak AI replies aloud</span>
              <span className="cp-voice-row-hint">Read responses back after a voice message</span>
            </div>
            <Switch
              size="sm"
              checked={voice.autoSpeak}
              ariaLabel="Speak AI replies aloud"
              onChange={(v) => patchVoiceSettings({ autoSpeak: v })}
            />
          </div>
          <div className="cp-voice-row">
            <div className="cp-voice-row-text">
              <span className="cp-voice-row-label">Hands-free loop</span>
              <span className="cp-voice-row-hint">Listen again automatically after each reply</span>
            </div>
            <Switch
              size="sm"
              checked={voice.continuous}
              disabled={!voice.autoSend || !voice.autoSpeak}
              ariaLabel="Hands-free loop (listen after reply)"
              onChange={(v) => patchVoiceSettings({ continuous: v })}
            />
          </div>
        </div>

        <div className="cp-voice-fields">
          <label className="cp-voice-field">
            <span className="cp-voice-field-label">Speech-to-Text (STT) model</span>
            <Select
              size="sm"
              width="full"
              ariaLabel="Speech-to-Text model"
              value={voice.sttModel ?? "__auto__"}
              options={sttSelectOptions}
              onChange={(v) => patchVoiceSettings({ sttModel: v === "__auto__" ? null : v })}
            />
          </label>
          <label className="cp-voice-field">
            <span className="cp-voice-field-label">Text-to-Speech (TTS) model</span>
            <Select
              size="sm"
              width="full"
              ariaLabel="Text-to-Speech model"
              value={voice.ttsModel ?? "__browser__"}
              options={ttsSelectOptions}
              onChange={(v) => patchVoiceSettings({ ttsModel: v === "__browser__" ? null : v })}
            />
          </label>
          <div className="cp-voice-split">
            <label className="cp-voice-field">
              <span className="cp-voice-field-label">Voice</span>
              <Select
                size="sm"
                width="full"
                ariaLabel="TTS voice"
                value={isCustomVoice ? "__custom__" : voice.ttsVoice}
                options={voiceSelectOptions}
                onChange={(v) => {
                  if (v === "__custom__") {
                    const next = customVoice.trim() || voice.ttsVoice;
                    setCustomVoice(next);
                  } else {
                    setCustomVoice("");
                    patchVoiceSettings({ ttsVoice: v });
                  }
                }}
              />
            </label>
            <div className="cp-voice-field">
              <span className="cp-voice-field-label">Speed</span>
              <div className="cp-voice-speeds" role="radiogroup" aria-label="Speech speed">
                {VOICE_TTS_SPEEDS.map((sp) => (
                  <button
                    key={sp}
                    type="button"
                    role="radio"
                    aria-checked={voice.ttsSpeed === sp}
                    className={`cp-voice-speed${voice.ttsSpeed === sp ? " is-active" : ""}`}
                    onClick={() => patchVoiceSettings({ ttsSpeed: sp })}
                  >
                    {sp === 1 ? "1.0×" : `${sp}×`}
                  </button>
                ))}
              </div>
            </div>
          </div>
          {(isCustomVoice || customVoice !== "") && (
            <input
              className="cp-lib-search"
              value={customVoice}
              placeholder="Custom voice ID (e.g. elevenlabs voice)"
              aria-label="Custom voice ID"
              onChange={(e) => {
                setCustomVoice(e.target.value);
                if (e.target.value.trim()) patchVoiceSettings({ ttsVoice: e.target.value.trim() });
              }}
            />
          )}
        </div>

        <div className="cp-voice-pop-foot">
          {phase === "idle" ? (
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                if (!voice.autoSend) patchVoiceSettings({ autoSend: true, autoSpeak: true });
                setPopOpen(false);
                startListening();
              }}
            >
              <Icon name="mic" size={14} /> Start voice talk
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setPopOpen(false);
                endVoiceTalk();
              }}
            >
              End voice talk
            </Button>
          )}
        </div>
      </Popover>
    </span>
  );
}

/** Backwards-compatible standalone VoiceButton wrapper. */
export function VoiceButton({ onText }: { onText: (text: string) => void }): JSX.Element | null {
  const voiceTalk = useVoiceTalk({
    convId: "",
    model: undefined,
    running: false,
    currentLeafId: null,
    onText,
    onSendVoice: onText,
    onAttachAudio: () => {},
  });
  return <VoiceControls voiceTalk={voiceTalk} />;
}
