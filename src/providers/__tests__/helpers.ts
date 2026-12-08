// Shared test helpers: SSE framing (mirrors the Rust "sse-lines" framer), fake deps / net / secrets backends.
import type { MessageStats, Settings, StreamDelta, ToolCall } from "../../core/types";
import type { SecretBackend, SecretStatus } from "../keys";
import type { NetBackend, NetEvent, NetRequest, NetResponse, SseEvent } from "../transport";
import type { ParserOut, ProvidersDeps, StreamParser } from "../types";

export type Framed = { kind: "event"; ev: SseEvent } | { kind: "comment"; text: string };

/** Frames recorded SSE text like Rust's SseLines framer: each data: line is an event, ':' lines are comments, [DONE] dropped. */
export function frameSse(text: string): Framed[] {
  const out: Framed[] = [];
  let event: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line) continue;
    if (line.startsWith(":")) {
      out.push({ kind: "comment", text: line.slice(1).trim() });
      continue;
    }
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      const data = line.slice(5).replace(/^ /, "");
      if (data.trim() === "[DONE]") continue;
      out.push({ kind: "event", ev: event ? { event, data } : { data } });
      event = undefined;
    }
  }
  return out;
}

export interface Accumulated {
  content: string;
  reasoning: string;
  reasoningDetails: unknown[];
  images: string[];
  toolCalls: ToolCall[];
  annotations: unknown[];
  meta: Partial<MessageStats>;
  statuses: string[];
}

export function emptyAcc(): Accumulated {
  return { content: "", reasoning: "", reasoningDetails: [], images: [], toolCalls: [], annotations: [], meta: {}, statuses: [] };
}

export function applyOut(acc: Accumulated, outs: ParserOut[]): Accumulated {
  for (const o of outs) {
    if ("delta" in o) applyDelta(acc, o.delta);
    else if ("meta" in o) Object.assign(acc.meta, o.meta);
    else acc.statuses.push(o.status);
  }
  return acc;
}

export function applyDelta(acc: Accumulated, d: StreamDelta): void {
  if (d.content) acc.content += d.content;
  if (d.reasoning) acc.reasoning += d.reasoning;
  if (d.reasoningDetails) acc.reasoningDetails.push(...d.reasoningDetails);
  if (d.images) acc.images.push(...d.images);
  if (d.toolCalls) acc.toolCalls = d.toolCalls;
  if (d.annotations) acc.annotations.push(...d.annotations);
}

/** Runs a whole fixture through a parser (comments go to parser.comment when present). */
export function runFixture(parser: StreamParser & { comment?: (t: string) => ParserOut[] }, text: string): Accumulated {
  const acc = emptyAcc();
  for (const f of frameSse(text)) {
    if (f.kind === "comment") applyOut(acc, parser.comment ? parser.comment(f.text) : []);
    else applyOut(acc, parser.push(f.ev));
  }
  applyOut(acc, parser.end());
  return acc;
}

/* ───────────── fake deps */

export interface FakeDeps {
  deps: ProvidersDeps;
  settings(): Settings;
  update(fn: (s: Settings) => Settings): void;
  kv: Map<string, unknown>;
  online: boolean[];
  legacy: { key: string };
}

export function fakeDeps(partial: Partial<Settings> = {}, legacyKey = ""): FakeDeps {
  let s = {
    providers: [{ id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true, headers: { "X-Title": "RouterChat" } }],
    enrichFromOpenRouter: true,
    hiddenModels: [],
    preferDirect: true,
    utilityModel: null,
    defaultModels: { chat: "openrouter:openai/gpt-4o-mini", workspace: "openrouter:anthropic/claude-sonnet-4.5" },
    familyRoutes: {},
    ...partial,
  } as unknown as Settings;
  const listeners = new Set<() => void>();
  const kv = new Map<string, unknown>();
  const online: boolean[] = [];
  const legacy = { key: legacyKey };
  const update = (fn: (x: Settings) => Settings) => {
    const next = fn(s);
    if (next === s) return;
    s = next;
    for (const l of [...listeners]) l();
  };
  const deps: ProvidersDeps = {
    getSettings: () => s,
    updateSettings: update,
    subscribeSettings(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async kvGet<T>(key: string) {
      return kv.get(key) as T | undefined;
    },
    async kvSet(key, value) {
      kv.set(key, value);
    },
    legacyApiKey: () => legacy.key,
    clearLegacyApiKey: () => {
      legacy.key = "";
    },
    setOnline: (v) => online.push(v),
  };
  return { deps, settings: () => s, update, kv, online, legacy };
}

/* ───────────── fake net */

export type FakeReply =
  | { status: number; body?: unknown; headers?: [string, string][] }
  | { stream: NetEvent[] }
  | { throws: string };

export interface FakeNet {
  backend: NetBackend;
  requests: NetRequest[];
  cancelled: number[];
  probes: string[][];
}

/** Routes requests by a handler; streams emit their events asynchronously, then the command resolves. */
export function fakeNet(handler: (req: NetRequest, n: number) => FakeReply, probe: (url: string) => boolean = () => false): FakeNet {
  const requests: NetRequest[] = [];
  const cancelled: number[] = [];
  const probes: string[][] = [];
  const cancelHooks = new Map<number, () => void>();
  const backend: NetBackend = {
    async stream(req, onEvent) {
      requests.push(req);
      const reply = handler(req, requests.length);
      if ("throws" in reply) throw reply.throws;
      const events: NetEvent[] =
        "stream" in reply ? reply.stream : [{ t: "open", status: reply.status, headers: reply.headers ?? [] }, { t: "error", status: reply.status, message: `HTTP ${reply.status}`, body: JSON.stringify(reply.body ?? {}) }];
      let stop = false;
      cancelHooks.set(req.id, () => {
        stop = true;
        onEvent({ t: "cancelled" });
      });
      for (const ev of events) {
        await Promise.resolve();
        if (stop) return;
        onEvent(ev);
      }
    },
    async fetch(req): Promise<NetResponse> {
      requests.push(req);
      const reply = handler(req, requests.length);
      if ("throws" in reply) throw reply.throws;
      if ("stream" in reply) throw "stream reply for fetch";
      const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
      return { status: reply.status, headers: reply.headers ?? [["content-type", "application/json"]], body, bodyBase64: req.responseType === "base64" ? btoa(body) : null };
    },
    async cancel(id) {
      cancelled.push(id);
      const h = cancelHooks.get(id);
      if (h) h();
      return !!h;
    },
    async probe(urls) {
      probes.push(urls);
      return urls.map(probe);
    },
  };
  return { backend, requests, cancelled, probes };
}

/** SSE text → NetEvent list (open, one events batch per data line, comments, end). */
export function sseToNetEvents(text: string, status = 200): NetEvent[] {
  const out: NetEvent[] = [{ t: "open", status, headers: [["content-type", "text/event-stream"]] }];
  for (const f of frameSse(text)) out.push(f.kind === "comment" ? { t: "comment", text: f.text } : { t: "events", events: [f.ev] });
  out.push({ t: "end", bytes: text.length });
  return out;
}

/* ───────────── fake secrets */

export function fakeSecrets(present: Record<string, string> = {}, opts: { gate?: Promise<void>; failSet?: boolean } = {}): SecretBackend & { store: Map<string, { key: string; origin: string }> } {
  const store = new Map<string, { key: string; origin: string }>();
  for (const [id, key] of Object.entries(present)) store.set(id, { key, origin: "" });
  const status = (id: string): SecretStatus => {
    const e = store.get(id);
    return { providerId: id, present: !!e, hint: e ? `…${e.key.slice(-4)}` : null, origin: e?.origin ?? null, backend: "credential-manager" };
  };
  return {
    store,
    async status(ids) {
      if (opts.gate) await opts.gate;
      return ids.map(status);
    },
    async set(id, origin, key) {
      if (opts.failSet) throw "keyring unavailable";
      store.set(id, { key, origin });
      return status(id);
    },
    async remove(id) {
      store.delete(id);
    },
    async rebind(id, origin) {
      const e = store.get(id);
      if (!e) throw "no key";
      e.origin = origin;
      return status(id);
    },
  };
}

export function json(status: number, body: unknown, headers: [string, string][] = []): FakeReply {
  return { status, body, headers };
}
