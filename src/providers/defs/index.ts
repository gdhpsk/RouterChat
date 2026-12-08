import type { ProviderKind } from "../../core/types";
import type { ProviderDefImpl } from "./_shared";
import { anthropicDef } from "./anthropic";
import { cerebrasDef } from "./cerebras";
import { customAnthropicDef } from "./custom-anthropic";
import { customOpenAIDef } from "./custom-openai";
import { deepseekDef } from "./deepseek";
import { fireworksDef } from "./fireworks";
import { googleDef } from "./google";
import { groqDef } from "./groq";
import { lmstudioDef } from "./lmstudio";
import { mistralDef } from "./mistral";
import { ollamaDef } from "./ollama";
import { openaiDef } from "./openai";
import { openrouterDef } from "./openrouter";
import { togetherDef } from "./together";
import { xaiDef } from "./xai";

/** All 15 built-in provider definitions, in display order. */
export const PROVIDER_DEFS: readonly ProviderDefImpl[] = [
  openrouterDef, openaiDef, anthropicDef, googleDef, xaiDef, groqDef, deepseekDef, mistralDef, togetherDef, fireworksDef,
  cerebrasDef, ollamaDef, lmstudioDef, customOpenAIDef, customAnthropicDef,
];

export const DEF_BY_KIND: Readonly<Record<ProviderKind, ProviderDefImpl>> = Object.fromEntries(PROVIDER_DEFS.map((d) => [d.kind, d])) as Record<
  ProviderKind,
  ProviderDefImpl
>;

export type { ProviderDefImpl } from "./_shared";
