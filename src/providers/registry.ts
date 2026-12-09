// Provider registry: definitions, instances, model refs and dialect adapters (providers.md §3.1).
// P03 registers the built-in openai-chat adapter here (lazy chunk, preloaded by init); P99 registers P17's
// adapters with registerDialect().
import { registerDialect } from "./dialects";

registerDialect("openai-chat", () => import("./dialects/openai-chat").then((m) => m.openaiChatAdapter));
registerDialect("decisions", () => import("./dialects/decisions").then((m) => m.decisionsAdapter));
registerDialect("speech", () => import("./dialects/speech").then((m) => m.speechAdapter));
registerDialect("transcription", () => import("./dialects/transcription").then((m) => m.transcriptionAdapter));
registerDialect("embeddings", () => import("./dialects/embeddings").then((m) => m.embeddingsAdapter));
registerDialect("rerank", () => import("./dialects/rerank").then((m) => m.rerankAdapter));
registerDialect("video", () => import("./dialects/video").then((m) => m.videoAdapter));
registerDialect("image", () => import("./dialects/image").then((m) => m.imageAdapter));

export { PROVIDER_DEFS, DEF_BY_KIND } from "./defs";
export type { ProviderDefImpl } from "./defs";
export {
  getProviderDef, listProviderDefs, getProviderConfig, resolveProvider, baseUrlOf, isKnownProviderId, parseModelRef,
  formatModelRef, normalizeRef, suggestProviderId,
} from "./lookup";
export type { ResolvedProvider } from "./lookup";
export {
  registerDialect, registerLoadedDialect, isDialectRegistered, registeredDialects, getLoadedAdapter, loadAdapter, preloadAdapters,
} from "./dialects";
