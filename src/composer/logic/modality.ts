// Pure helpers for multimodal composer controls: primary modality detection, placeholders,
// speech / video / audio-reply param editing, and Decisions API rubric presets.
import type { DecisionQuestion, DecisionRubric, ModelInfo, ParamState } from "../../core/types";

export type PrimaryModality =
  | "decisions"
  | "rerank"
  | "embeddings"
  | "transcription"
  | "speech"
  | "video"
  | "image"
  | "audio"
  | "text";

/** Detects the primary output modality of a model (matching OpenRouter dialect selection order). */
export function primaryModalityOf(model: ModelInfo | undefined, hasDecisionRubric = false): PrimaryModality {
  const out = model?.caps.output;
  if (out) {
    if (out.includes("decisions")) return "decisions";
    if (out.includes("rerank")) return "rerank";
    if (out.includes("embeddings")) return "embeddings";
    if (out.includes("transcription")) return "transcription";
    if (out.includes("speech")) return "speech";
    if (out.includes("video") && !out.includes("text")) return "video";
    if (out.includes("image") && !out.includes("text")) return "image";
    if (out.includes("audio") && out.includes("text")) return "audio";
    if (out.includes("audio")) return "audio";
  }
  if (hasDecisionRubric && model?.providerId === "openrouter") return "decisions";
  return "text";
}

/** Whether the model is a chat model that can also emit audio replies alongside text. */
export function supportsAudioReply(model: ModelInfo | undefined): boolean {
  const out = model?.caps.output;
  return !!out && out.includes("audio") && out.includes("text");
}

/** Modality-aware composer textarea placeholder. */
export function modalityPlaceholder(modality: PrimaryModality, modelLabel: string): string {
  switch (modality) {
    case "decisions":
      return "Add text, audio, image, or video to evaluate against the rubric…";
    case "rerank":
      return "Enter search query to rank candidate documents…";
    case "embeddings":
      return "Enter text (or one line per item) to generate vector embeddings…";
    case "transcription":
      return "Attach or record audio to transcribe (optional prompt hint)…";
    case "speech":
      return "Enter text to synthesize into spoken audio…";
    case "video":
      return "Describe the video scene to generate (optional reference image)…";
    case "image":
      return "Describe the image to generate…";
    case "audio":
      return `Message ${modelLabel} (text or spoken audio reply)…`;
    case "text":
    default:
      return `Message ${modelLabel}…`;
  }
}

/* ───────────────────────── Speech params */

export const K_SPEECH_VOICE = "speech.voice";
export const K_SPEECH_FORMAT = "speech.format";
export const K_SPEECH_SPEED = "speech.speed";

export const SPEECH_VOICES = ["alloy", "nova", "coral", "ash", "echo", "sage", "shimmer", "onyx", "fable", "ballad", "verse"] as const;
export const SPEECH_FORMATS = ["mp3", "wav", "opus", "flac"] as const;
export const SPEECH_SPEEDS = [0.75, 1, 1.25, 1.5] as const;

export interface SpeechParamView {
  voice: string;
  format: string;
  speed: number;
}

export function readSpeechParams(p: ParamState): SpeechParamView {
  const voice = p.enabled?.[K_SPEECH_VOICE] && typeof p.values?.[K_SPEECH_VOICE] === "string" && p.values[K_SPEECH_VOICE] ? String(p.values[K_SPEECH_VOICE]) : "alloy";
  const format = p.enabled?.[K_SPEECH_FORMAT] && typeof p.values?.[K_SPEECH_FORMAT] === "string" && p.values[K_SPEECH_FORMAT] ? String(p.values[K_SPEECH_FORMAT]) : "mp3";
  const rawSpeed = p.enabled?.[K_SPEECH_SPEED] ? Number(p.values?.[K_SPEECH_SPEED]) : 1;
  const speed = Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : 1;
  return { voice, format, speed };
}

export function writeSpeechParam(p: ParamState, which: "voice" | "format" | "speed", value: string | number | null): ParamState {
  const key = which === "voice" ? K_SPEECH_VOICE : which === "format" ? K_SPEECH_FORMAT : K_SPEECH_SPEED;
  const enabled = { ...p.enabled, [key]: value !== null };
  const values = value !== null ? { ...p.values, [key]: value } : p.values;
  return { ...p, enabled, values };
}

/* ───────────────────────── Video params */

export const K_VIDEO_DURATION = "video_config.duration";
export const K_VIDEO_RESOLUTION = "video_config.resolution";
export const K_VIDEO_ASPECT = "video_config.aspect_ratio";

export const VIDEO_DURATIONS = ["4", "6", "8"] as const;
export const VIDEO_RESOLUTIONS = ["480p", "720p", "1080p"] as const;
export const VIDEO_ASPECTS = ["16:9", "9:16", "1:1"] as const;

export interface VideoParamView {
  duration: string | null;
  resolution: string | null;
  aspectRatio: string | null;
}

export function readVideoParams(p: ParamState): VideoParamView {
  const readStr = (k: string) => (p.enabled?.[k] && p.values?.[k] !== undefined && p.values?.[k] !== null && String(p.values[k]).trim() ? String(p.values[k]) : null);
  return {
    duration: readStr(K_VIDEO_DURATION),
    resolution: readStr(K_VIDEO_RESOLUTION),
    aspectRatio: readStr(K_VIDEO_ASPECT),
  };
}

export function writeVideoParam(p: ParamState, which: "duration" | "resolution" | "aspectRatio", value: string | null): ParamState {
  const key = which === "duration" ? K_VIDEO_DURATION : which === "resolution" ? K_VIDEO_RESOLUTION : K_VIDEO_ASPECT;
  const enabled = { ...p.enabled, [key]: value !== null };
  const values = value !== null ? { ...p.values, [key]: value } : p.values;
  return { ...p, enabled, values };
}

/* ───────────────────────── Audio-output chat params */

export const K_MODALITIES = "modalities";
export const K_AUDIO_VOICE = "audio.voice";

export function isAudioReplyMode(p: ParamState): boolean {
  if (!p.enabled?.[K_MODALITIES]) return false;
  const v = p.values?.[K_MODALITIES];
  return Array.isArray(v) && v.includes("audio");
}

export function writeAudioReplyMode(p: ParamState, on: boolean): ParamState {
  const enabled: Record<string, boolean> = { ...p.enabled, [K_MODALITIES]: on };
  const values = { ...p.values };
  if (on) {
    values[K_MODALITIES] = ["text", "audio"];
  } else {
    enabled[K_AUDIO_VOICE] = false;
  }
  return { ...p, enabled, values };
}

export function readAudioVoice(p: ParamState): string {
  if (p.enabled?.[K_AUDIO_VOICE] && typeof p.values?.[K_AUDIO_VOICE] === "string" && p.values[K_AUDIO_VOICE]) {
    return String(p.values[K_AUDIO_VOICE]);
  }
  return "alloy";
}

export function writeAudioVoice(p: ParamState, voice: string | null): ParamState {
  const enabled = { ...p.enabled, [K_AUDIO_VOICE]: voice !== null };
  const values = voice !== null ? { ...p.values, [K_AUDIO_VOICE]: voice } : p.values;
  return { ...p, enabled, values };
}

/* ───────────────────────── Decisions API rubric presets */

export interface DecisionPreset {
  id: string;
  name: string;
  description: string;
  questions: Record<string, DecisionQuestion>;
}

export const DECISION_PRESETS: readonly DecisionPreset[] = [
  {
    id: "audio-mix",
    name: "Audio Mix Evaluation",
    description: "Evaluate mix balance, vocal clarity, mastering readiness, and top issue",
    questions: {
      overall_quality: {
        type: "score",
        instructions: "Rate the overall production and mix quality of the audio.",
        criteria: [
          "0 — Unusable or severely distorted",
          "1 — Rough demo with major balance flaws",
          "2 — Listenable but noticeably muddy or harsh",
          "3 — Solid mix with minor tonal or level issues",
          "4 — Polished commercial-grade mix",
          "5 — Reference-level clarity, punch, and depth",
        ],
      },
      low_end_balance: {
        type: "score",
        instructions: "Evaluate kick, sub, and bass clarity and low-end control.",
        criteria: [
          "0 — Boomy, undefined, or missing low end",
          "1 — Uneven or muddy bass translation",
          "2 — Well-controlled low end with slight overlap",
          "3 — Tight, punchy, well-defined low end",
        ],
      },
      vocal_clarity: {
        type: "score",
        instructions: "Rate lead vocal intelligibility, presence, and placement in the mix.",
        criteria: [
          "0 — Buried or severely masked",
          "1 — Audible but inconsistent or harsh",
          "2 — Clear and balanced across most sections",
          "3 — Crisp, natural, and locked into the pocket",
        ],
      },
      ready_for_mastering: {
        type: "noul",
        instructions: "Is this mix ready to be sent directly to mastering without further mix revisions?",
      },
      biggest_issue: {
        type: "choice",
        instructions: "Identify the single biggest issue holding this mix back.",
        criteria: {
          none: "No major issues — mix is well balanced",
          muddy_low_mids: "Muddy low-mids or frequency masking",
          harsh_highs: "Harsh high frequencies or sibilance",
          buried_vocals: "Vocals sit too low or lack clarity",
          weak_dynamics: "Over-compressed or lifeless dynamics",
          stereo_imbalance: "Narrow, cluttered, or imbalanced stereo image",
        },
      },
    },
  },
  {
    id: "content-quality",
    name: "Content Quality",
    description: "Check writing clarity, tone, and publication readiness",
    questions: {
      clarity: {
        type: "score",
        instructions: "How clear, well-structured, and easy to follow is the content?",
        criteria: [
          "0 — Confusing or disorganized",
          "1 — Understandable but wordy or vague",
          "2 — Clear and logical",
          "3 — Crisp, compelling, and effortless to read",
        ],
      },
      tone: {
        type: "choice",
        instructions: "Classify the dominant tone of the piece.",
        criteria: {
          professional: "Clear, authoritative, and professional",
          conversational: "Warm, friendly, and approachable",
          technical: "Dense, precise, and specialist-oriented",
          promotional: "Sales-heavy or overly hype-driven",
          inconsistent: "Tone shifts awkwardly between sections",
        },
      },
      ready_to_publish: {
        type: "noul",
        instructions: "Is this content ready to publish as-is without editorial revision?",
      },
    },
  },
  {
    id: "code-review",
    name: "Code Review",
    description: "Score correctness, maintainability, merge safety, and primary risk",
    questions: {
      correctness: {
        type: "score",
        instructions: "Rate logical correctness, edge-case handling, and type safety.",
        criteria: [
          "0 — Contains obvious bugs or broken logic",
          "1 — Works for happy path but misses key edge cases",
          "2 — Correct with minor nitpicks",
          "3 — Thorough, defensive, and rock-solid",
        ],
      },
      maintainability: {
        type: "score",
        instructions: "Rate readability, modularity, naming, and long-term maintainability.",
        criteria: [
          "0 — Tangled, duplicated, or hard to follow",
          "1 — Acceptable but could be simplified",
          "2 — Clean and well-organized",
          "3 — Idiomatic, concise, and self-documenting",
        ],
      },
      safe_to_merge: {
        type: "noul",
        instructions: "Is this change safe to merge into main without blocking fixes?",
      },
      primary_risk: {
        type: "choice",
        instructions: "What is the primary risk introduced by this code?",
        criteria: {
          none: "Low risk / no significant concerns",
          logic_bug: "Logic bug or unhandled edge case",
          security: "Security, auth, or injection vulnerability",
          performance: "Performance regression or memory leak",
          breaking_change: "Backwards-incompatible API or contract change",
        },
      },
    },
  },
  {
    id: "yes-no",
    name: "Yes / No Check",
    description: "Single binary pass/fail evaluation",
    questions: {
      passes: {
        type: "noul",
        instructions: "Does the provided input pass the required criteria?",
      },
    },
  },
];

export function cloneDecisionPreset(presetId: string): DecisionRubric {
  const found = DECISION_PRESETS.find((p) => p.id === presetId) ?? DECISION_PRESETS[0];
  return {
    presetId: found.id,
    name: found.name,
    questions: JSON.parse(JSON.stringify(found.questions)) as Record<string, DecisionQuestion>,
  };
}

/** Parses and validates a JSON string into a questions map or full DecisionRubric. */
export function parseRubricJson(raw: string): { ok: true; questions: Record<string, DecisionQuestion> } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Rubric JSON must be an object of questions (or { questions: {...} })." };
  }
  const obj = parsed as Record<string, unknown>;
  const src = obj.questions && typeof obj.questions === "object" && !Array.isArray(obj.questions)
    ? (obj.questions as Record<string, unknown>)
    : obj;
  const out: Record<string, DecisionQuestion> = {};
  for (const [key, val] of Object.entries(src)) {
    const cleanKey = key.trim();
    if (!cleanKey || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const q = val as Record<string, unknown>;
    const instructions = typeof q.instructions === "string" ? q.instructions : "";
    if (q.type === "noul") {
      out[cleanKey] = { type: "noul", instructions };
    } else if (q.type === "score") {
      const criteria = Array.isArray(q.criteria) ? q.criteria.map(String) : ["Low", "Medium", "High"];
      out[cleanKey] = { type: "score", instructions, criteria };
    } else if (q.type === "choice") {
      const criteria: Record<string, string> = {};
      if (q.criteria && typeof q.criteria === "object" && !Array.isArray(q.criteria)) {
        for (const [ck, cv] of Object.entries(q.criteria as Record<string, unknown>)) {
          if (ck.trim()) criteria[ck.trim()] = String(cv ?? "");
        }
      }
      if (!Object.keys(criteria).length) criteria.option_a = "Option A";
      out[cleanKey] = { type: "choice", instructions, criteria };
    } else {
      return { ok: false, error: `Question "${cleanKey}" has unsupported type "${String(q.type)}". Use "score", "noul", or "choice".` };
    }
  }
  if (!Object.keys(out).length) {
    return { ok: false, error: "Add at least one question (score, noul, or choice)." };
  }
  return { ok: true, questions: out };
}
