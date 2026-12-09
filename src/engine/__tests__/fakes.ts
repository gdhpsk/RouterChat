// Test doubles for the engine: a scripted ProvidersApi and a fake Rust `call()`.
import type { DecisionResult, Dialect, EmbeddingResult, GeneratedAudio, GeneratedVideo, MessageStats, RerankResult, ToolCall } from "../../core/types";
import type { ChatRequest, ProvidersApi, RunModelArgs, RunModelResult, WireRequest } from "../../providers/types";

export interface Step {
  content?: string;
  reasoning?: string;
  images?: string[];
  audio?: GeneratedAudio[];
  videos?: GeneratedVideo[];
  decision?: DecisionResult;
  embedding?: EmbeddingResult;
  rerank?: RerankResult;
  toolCalls?: ToolCall[];
  meta?: Partial<MessageStats>;
  /** thrown after the deltas */
  error?: Error;
  /** wait until aborted, then throw AbortError (after emitting the deltas) */
  hang?: boolean;
  /** resolves before deltas are emitted */
  gate?: Promise<void>;
}

export function abortError(): Error {
  const e = new Error("The operation was aborted.");
  e.name = "AbortError";
  return e;
}

export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

export function tc(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

export interface FakeProviders extends ProvidersApi {
  requests: ChatRequest[];
  steps: Step[];
  utility: { ref: string; system: string; content: string }[];
  utilityReply: string;
  hasKey: Record<string, boolean | null>;
  contextLength?: number;
  dialect?: Dialect;
}

export function fakeProviders(steps: Step[] = []): FakeProviders {
  const p: FakeProviders = {
    requests: [],
    steps,
    utility: [],
    utilityReply: "Summary of the conversation",
    hasKey: {},
    async init() {},
    async runModel(a: RunModelArgs): Promise<RunModelResult> {
      p.requests.push(a.request);
      const step = p.steps.shift() ?? { content: "ok" };
      if (step.gate) await step.gate;
      if (a.signal.aborted) throw abortError();
      a.onMeta({ ref: a.request.ref, providerId: a.request.providerId, provider: "Fake" });
      if (step.reasoning) a.onDelta({ reasoning: step.reasoning });
      if (step.content) {
        const half = Math.ceil(step.content.length / 2);
        a.onDelta({ content: step.content.slice(0, half) });
        if (step.content.length > half) a.onDelta({ content: step.content.slice(half) });
      }
      if (step.toolCalls) a.onDelta({ toolCalls: step.toolCalls });
      if (step.images?.length) a.onDelta({ images: step.images });
      if (step.audio?.length) a.onDelta({ audio: step.audio });
      if (step.videos?.length) a.onDelta({ videos: step.videos });
      if (step.decision) a.onDelta({ decision: step.decision });
      if (step.embedding) a.onDelta({ embedding: step.embedding });
      if (step.rerank) a.onDelta({ rerank: step.rerank });
      if (step.hang) {
        await new Promise<void>((resolve) => {
          if (a.signal.aborted) return resolve();
          a.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        throw abortError();
      }
      if (step.error) throw step.error;
      a.onMeta({ promptTokens: 10, completionTokens: 5, cost: 0.01, finishReason: step.toolCalls ? "tool_calls" : "stop", ...(step.meta ?? {}) });
      return { request: { model: a.request.modelId }, response: { ok: true } };
    },
    async runUtility(ref, system, messages) {
      p.utility.push({ ref, system, content: messages.map((m) => m.content).join("\n") });
      return p.utilityReply;
    },
    buildChatRequest(args) {
      const { providerId, modelId } = p.parseModelRef(args.ref);
      return {
        ref: args.ref,
        providerId,
        modelId,
        model: undefined,
        dialect: p.dialect ?? "openai-chat",
        system: args.system,
        messages: args.messages.filter((m) => !m.pending && !m.notice),
        tools: args.tools,
        params: {},
        passthrough: {},
        extraBody: {},
        stream: args.stream ?? true,
        dropped: [],
        ...(args.convId ? { convId: args.convId } : {}),
      };
    },
    previewWire(req): WireRequest {
      return { url: "https://fake.test/v1/chat/completions", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: req.modelId }), framing: "sse", auth: null, debugBody: { model: req.modelId, tools: req.tools.map((t) => t.name) } };
    },
    parseModelRef(ref) {
      const i = ref.indexOf(":");
      return i < 0 ? { providerId: "openrouter", modelId: ref } : { providerId: ref.slice(0, i), modelId: ref.slice(i + 1) };
    },
    formatModelRef: (a, b) => `${a}:${b}`,
    getModel: () => (p.contextLength ? ({ caps: { contextLength: p.contextLength } } as never) : undefined),
    getProviderDef: () => undefined,
    listProviderDefs: () => [],
    providerHasKey: (id) => (id in p.hasKey ? p.hasKey[id] : true),
    async reloadCatalog() {},
    async loadEndpoints() {},
    async account() {
      return null;
    },
    async setKey() {
      return { ok: true };
    },
    async deleteKey() {},
    async rebindKey() {
      return { ok: true };
    },
    keyBackend: () => null,
    estimateCost: () => undefined,
    registerDialect() {},
  };
  return p;
}

export interface CallRecord {
  cmd: string;
  args: Record<string, unknown>;
}

export type Handler = (args: Record<string, unknown>) => unknown;

export interface FakeCall {
  <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  calls: CallRecord[];
  handlers: Record<string, Handler>;
  named(cmd: string): CallRecord[];
}

const isAbs = (p: string) => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");

export function fakeCall(handlers: Record<string, Handler> = {}): FakeCall {
  const defaults: Record<string, Handler> = {
    paths_exist: (a) => (a.paths as string[]).map(() => true),
    preflight_paths: (a) =>
      (a.paths as string[]).map((p) => {
        const root = String(a.root);
        const inside = !isAbs(p) ? !p.startsWith("..") : p.toLowerCase().startsWith(root.toLowerCase());
        return { path: isAbs(p) ? p : `${root}\\${p}`, rel: p, inside, exists: true, is_dir: false };
      }),
    env_info: () => ({ os: "windows", arch: "x86_64", shell: "PowerShell", path_sep: "\\" }),
    project_instructions: () => null,
    file_preview: () => ({ kind: "text", text: "old line\n", size: 9, truncated: false }),
    list_processes: () => [],
    mcp_status: () => [],
    mcp_disconnect: () => null,
    mcp_logs: () => "",
    run_command: (a) => ({ text: `$ ${String(a.command)}\n(exit code 0)`, meta: { exit_code: 0, timed_out: false, seconds: 0.1 } }),
    kill_command: () => ({ text: "stopped" }),
    read_file: (a) => ({ text: `1: contents of ${String(a.path)}` }),
    list_directory: () => ({ text: "a.txt\nb.txt" }),
    write_file: (a) => ({ text: `Wrote ${String(a.path)}`, meta: { path: `${String(a.root)}\\${String(a.path)}`, created: true, previous: null, after: String(a.content ?? "") } }),
    edit_file: (a) => ({ text: `Edited ${String(a.path)}`, meta: { path: `${String(a.root)}\\${String(a.path)}`, created: false, previous: "old line\n", after: "new line\n" } }),
    undo_write: () => null,
    restore_backup: () => null,
    undo_move: () => null,
    app_info: () => {
      throw new Error("not in desktop");
    },
  };
  const fn = (async (cmd: string, args: Record<string, unknown> = {}) => {
    fn.calls.push({ cmd, args });
    const h = fn.handlers[cmd] ?? defaults[cmd];
    if (!h) throw new Error(`fake call: no handler for ${cmd}`);
    return h(args);
  }) as FakeCall;
  fn.calls = [];
  fn.handlers = { ...handlers };
  fn.named = (cmd) => fn.calls.filter((c) => c.cmd === cmd);
  return fn;
}

/** Resolves after pending microtasks and one macrotask. */
export const flush = () => new Promise((r) => setTimeout(r, 0));

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 2));
  }
}
