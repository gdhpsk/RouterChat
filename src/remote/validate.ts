// Hand-written request guards (remote-control.md §6.3, §9.6 + SPEC §4.9). Rust checks only `id` and `type`;
// every payload is validated here before a handler runs. Pure: no store or Tauri imports.
import type { AgentMode } from "../core/types";
import { LIMITS, RemoteFault, type ConvPatch, type RequestKind, type RequestMap, type UploadAttachment } from "./protocol";

const AGENT_MODES: readonly AgentMode[] = ["plan", "read-only", "ask", "auto-edit", "full"];
const ATT_KINDS = ["image", "pdf", "audio", "text"] as const;

type Obj = Record<string, unknown>;

function bad(message: string): never {
  throw new RemoteFault("bad_request", message);
}

function obj(v: unknown, what = "payload"): Obj {
  if (!v || typeof v !== "object" || Array.isArray(v)) bad(`${what} must be an object`);
  return v as Obj;
}

function str(o: Obj, key: string, max: number, opts: { optional?: boolean; nonEmpty?: boolean } = {}): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    bad(`${key} is required`);
  }
  if (typeof v !== "string") bad(`${key} must be a string`);
  if (v.length > max) throw new RemoteFault("too_large", `${key} is too long (max ${max.toLocaleString()} characters)`);
  if (opts.nonEmpty && !v.trim()) bad(`${key} must not be empty`);
  return v;
}

function reqStr(o: Obj, key: string, max: number, nonEmpty = true): string {
  return str(o, key, max, { nonEmpty }) as string;
}

function id(o: Obj, key: string, optional = false): string | undefined {
  const v = str(o, key, LIMITS.id, { optional, nonEmpty: true });
  if (v !== undefined && /[\u0000-\u001f]/.test(v)) bad(`${key} is not a valid id`);
  return v;
}

function reqId(o: Obj, key: string): string {
  return id(o, key) as string;
}

function int(o: Obj, key: string, min: number, max: number): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) bad(`${key} must be an integer`);
  if (v < min || v > max) bad(`${key} must be between ${min} and ${max}`);
  return v;
}

function bool(o: Obj, key: string): boolean | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") bad(`${key} must be true or false`);
  return v;
}

function oneOf<T extends string>(o: Obj, key: string, values: readonly T[], optional = false): T | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (optional) return undefined;
    bad(`${key} is required`);
  }
  if (typeof v !== "string" || !(values as readonly string[]).includes(v)) bad(`${key} must be one of: ${values.join(", ")}`);
  return v as T;
}

function onlyKeys(o: Obj, allowed: readonly string[], what: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${what}: "${k}" can't be changed remotely`);
}

/** Decoded byte size of a base64 data URL (header excluded). */
export function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return 0;
  const head = dataUrl.slice(0, comma);
  const body = dataUrl.length - comma - 1;
  if (!/;base64$/i.test(head)) return body;
  let pad = 0;
  if (dataUrl.endsWith("==")) pad = 2;
  else if (dataUrl.endsWith("=")) pad = 1;
  return Math.max(0, Math.floor((body * 3) / 4) - pad);
}

function mimeOf(dataUrl: string): string {
  const m = /^data:([^;,]*)/i.exec(dataUrl);
  return (m?.[1] ?? "").toLowerCase();
}

const KIND_CAP: Record<UploadAttachment["kind"], number> = {
  image: LIMITS.imageBytes,
  pdf: LIMITS.pdfBytes,
  audio: LIMITS.audioBytes,
  text: LIMITS.textAttachment,
};

function fmtMb(n: number): string {
  return n >= 1024 * 1024 ? `${Math.round(n / (1024 * 1024))} MB` : `${Math.round(n / 1024)} KB`;
}

export function validateAttachments(v: unknown): UploadAttachment[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) bad("attachments must be a list");
  if (v.length > LIMITS.attachments) throw new RemoteFault("too_large", `At most ${LIMITS.attachments} attachments per message`);
  return v.map((raw, i) => {
    const a = obj(raw, `attachments[${i}]`);
    const kind = oneOf(a, "kind", ATT_KINDS) as UploadAttachment["kind"];
    const name = reqStr(a, "name", LIMITS.attName);
    const mime = reqStr(a, "mime", LIMITS.attMime, false).toLowerCase();
    const dataUrl = str(a, "dataUrl", LIMITS.dataUrl, { optional: true });
    const text = str(a, "text", LIMITS.textAttachment, { optional: true });
    if (dataUrl === undefined && text === undefined) bad(`${name}: no content`);
    if (dataUrl !== undefined) {
      if (!/^data:[^,]*,/i.test(dataUrl)) bad(`${name}: not a data URL`);
      const m = mimeOf(dataUrl);
      if (kind === "image" && !m.startsWith("image/")) bad(`${name}: not an image`);
      if (kind === "pdf" && m !== "application/pdf") bad(`${name}: not a PDF`);
      if (kind === "audio" && !m.startsWith("audio/")) bad(`${name}: not an audio file`);
      if (m === "image/svg+xml" || m === "text/html") bad(`${name}: this file type isn't accepted`);
      const bytes = dataUrlBytes(dataUrl);
      if (bytes > KIND_CAP[kind]) throw new RemoteFault("too_large", `${name} is too large (max ${fmtMb(KIND_CAP[kind])})`);
    }
    if (kind !== "text" && dataUrl === undefined) bad(`${name}: missing file data`);
    const out: UploadAttachment = { kind, name: name.replace(/[\u0000-\u001f]/g, " ").trim() || "file", mime };
    if (dataUrl !== undefined) out.dataUrl = dataUrl;
    if (text !== undefined) out.text = text;
    return out;
  });
}

function validatePatch(v: unknown): ConvPatch {
  const p = obj(v, "patch");
  onlyKeys(p, ["title", "model", "agentMode", "pinned", "archived", "tools"], "patch");
  const out: ConvPatch = {};
  const title = str(p, "title", LIMITS.title, { optional: true, nonEmpty: true });
  if (title !== undefined) out.title = title.replace(/[\u0000-\u001f]/g, " ").trim();
  const model = str(p, "model", LIMITS.model, { optional: true, nonEmpty: true });
  if (model !== undefined) out.model = model.trim();
  const agentMode = oneOf(p, "agentMode", AGENT_MODES, true);
  if (agentMode !== undefined) out.agentMode = agentMode;
  const pinned = bool(p, "pinned");
  if (pinned !== undefined) out.pinned = pinned;
  const archived = bool(p, "archived");
  if (archived !== undefined) out.archived = archived;
  if (p.tools !== undefined && p.tools !== null) {
    const t = obj(p.tools, "patch.tools");
    onlyKeys(t, ["web", "computer"], "patch.tools");
    const tools: NonNullable<ConvPatch["tools"]> = {};
    const web = bool(t, "web");
    if (web !== undefined) tools.web = web;
    const computer = bool(t, "computer");
    if (computer !== undefined) tools.computer = computer;
    out.tools = tools;
  }
  return out;
}

function validateQuestionAnswers(v: unknown): Record<string, string | string[]> | null {
  if (v === null) return null;
  const o = obj(v, "answers");
  const keys = Object.keys(o);
  if (keys.length > 16) throw new RemoteFault("too_large", "Too many answers");
  const out: Record<string, string | string[]> = {};
  for (const k of keys) {
    if (!k.trim() || k.length > LIMITS.id) bad("Invalid question id");
    const val = o[k];
    if (typeof val === "string") {
      if (val.length > 4000) throw new RemoteFault("too_large", `Answer for "${k}" is too long`);
      out[k] = val;
    } else if (Array.isArray(val)) {
      if (val.length > 16) throw new RemoteFault("too_large", `Too many selections for "${k}"`);
      const arr: string[] = [];
      for (const item of val) {
        if (typeof item !== "string") bad(`Answer items for "${k}" must be strings`);
        if (item.length > 4000) throw new RemoteFault("too_large", `Answer item for "${k}" is too long`);
        arr.push(item);
      }
      out[k] = arr;
    } else {
      bad(`Answer for "${k}" must be a string or list of strings`);
    }
  }
  return out;
}

type Validator<K extends RequestKind> = (o: Obj) => RequestMap[K];

const VALIDATORS: { [K in RequestKind]: Validator<K> } = {
  sync: () => ({}),
  "conv.get": (o) => {
    const r: RequestMap["conv.get"] = { convId: reqId(o, "convId") };
    const limit = int(o, "limit", 1, LIMITS.convGetMax);
    if (limit !== undefined) r.limit = limit;
    const before = id(o, "before", true);
    if (before !== undefined) r.before = before;
    return r;
  },
  "msg.full": (o) => ({ convId: reqId(o, "convId"), msgId: reqId(o, "msgId") }),
  "models.list": (o) => {
    const r: RequestMap["models.list"] = {};
    const q = str(o, "query", LIMITS.query, { optional: true });
    if (q !== undefined && q.trim()) r.query = q.trim();
    const limit = int(o, "limit", 1, LIMITS.modelsMax);
    if (limit !== undefined) r.limit = limit;
    return r;
  },
  "files.list": (o) => ({ convId: reqId(o, "convId"), path: str(o, "path", LIMITS.path, { optional: true }) ?? "" }),
  "files.read": (o) => ({ convId: reqId(o, "convId"), path: reqStr(o, "path", LIMITS.path) }),
  "files.search": (o) => ({ convId: reqId(o, "convId"), query: str(o, "query", LIMITS.query, { optional: true }) ?? "" }),
  "chat.send": (o) => {
    const r: RequestMap["chat.send"] = { convId: reqId(o, "convId"), text: str(o, "text", LIMITS.text, { optional: true }) ?? "" };
    const atts = validateAttachments(o.attachments);
    if (atts?.length) r.attachments = atts;
    if (!r.text.trim() && !r.attachments?.length) bad("Nothing to send");
    const cm = str(o, "clientMsgId", LIMITS.id, { optional: true });
    if (cm) r.clientMsgId = cm;
    return r;
  },
  "chat.new": (o) => {
    const r: RequestMap["chat.new"] = { mode: oneOf(o, "mode", ["chat", "workspace"] as const) as "chat" | "workspace" };
    const model = str(o, "model", LIMITS.model, { optional: true });
    if (model?.trim()) r.model = model.trim();
    const ws = str(o, "workspace", LIMITS.path, { optional: true });
    if (ws?.trim()) r.workspace = ws.trim();
    const am = oneOf(o, "agentMode", AGENT_MODES, true);
    if (am) r.agentMode = am;
    const as = id(o, "assistantId", true);
    if (as) r.assistantId = as;
    const pj = id(o, "projectId", true);
    if (pj) r.projectId = pj;
    const text = str(o, "text", LIMITS.text, { optional: true });
    if (text?.trim()) r.text = text;
    const atts = validateAttachments(o.attachments);
    if (atts?.length) r.attachments = atts;
    return r;
  },
  "chat.stop": (o) => ({ convId: reqId(o, "convId") }),
  "chat.regenerate": (o) => {
    const r: RequestMap["chat.regenerate"] = { convId: reqId(o, "convId") };
    const m = id(o, "messageId", true);
    if (m) r.messageId = m;
    return r;
  },
  "chat.continue": (o) => ({ convId: reqId(o, "convId") }),
  "chat.compact": (o) => {
    const r: RequestMap["chat.compact"] = { convId: reqId(o, "convId") };
    const f = str(o, "focus", LIMITS.focus, { optional: true });
    if (f?.trim()) r.focus = f.trim();
    return r;
  },
  "approval.decide": (o) => ({
    callId: reqStr(o, "callId", LIMITS.callId),
    decision: oneOf(o, "decision", ["once", "always", "deny"] as const) as "once" | "always" | "deny",
  }),
  "question.answer": (o) => ({
    callId: reqStr(o, "callId", LIMITS.callId),
    answers: validateQuestionAnswers(o.answers),
  }),
  "tool.kill": (o) => ({ convId: reqId(o, "convId"), callId: reqStr(o, "callId", LIMITS.callId) }),
  "tool.undo": (o) => ({ convId: reqId(o, "convId"), messageId: reqId(o, "messageId") }),
  "conv.update": (o) => {
    const patch = validatePatch(o.patch);
    if (!Object.keys(patch).length) bad("Nothing to change");
    return { convId: reqId(o, "convId"), patch };
  },
  "chat.version": (o) => ({ convId: reqId(o, "convId"), msgId: reqId(o, "msgId"), dir: oneOf(o, "dir", ["prev", "next"] as const) as "prev" | "next" }),
  "plan.decide": (o) => {
    const r: RequestMap["plan.decide"] = {
      convId: reqId(o, "convId"),
      decision: oneOf(o, "decision", ["approve-ask", "approve-auto", "revise"] as const) as RequestMap["plan.decide"]["decision"],
    };
    const f = str(o, "feedback", LIMITS.feedback, { optional: true });
    if (f?.trim()) r.feedback = f.trim();
    return r;
  },
  "blob.get": (o) => {
    const index = int(o, "index", 0, 10_000);
    if (index === undefined) bad("index is required");
    return { convId: reqId(o, "convId"), msgId: reqId(o, "msgId"), slot: oneOf(o, "slot", ["img", "tool", "att"] as const) as "img" | "tool" | "att", index };
  },
};

export function isRequestKind(kind: string): kind is RequestKind {
  return Object.prototype.hasOwnProperty.call(VALIDATORS, kind);
}

/** Validates a forwarded request payload. Throws RemoteFault("bad_request" | "too_large"). */
export function validateRequest<K extends RequestKind>(kind: K, payload: unknown): RequestMap[K];
export function validateRequest(kind: string, payload: unknown): RequestMap[RequestKind];
export function validateRequest(kind: string, payload: unknown): RequestMap[RequestKind] {
  if (!isRequestKind(kind)) bad(`Unknown request "${String(kind).slice(0, 40)}"`);
  const o = payload === undefined || payload === null ? {} : obj(payload);
  return (VALIDATORS[kind] as Validator<RequestKind>)(o);
}

/** Workspace-relative path hygiene for files.* (Rust re-checks the boundary). Returns the normalised path or throws. */
export function safeRelPath(path: string, allowEmpty: boolean): string {
  const p = path.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!p) {
    if (allowEmpty) return "";
    bad("path is required");
  }
  if (/^[a-zA-Z]:/.test(p) || p.startsWith("/") || /[\u0000-\u001f]/.test(p)) throw new RemoteFault("forbidden", "Only paths inside the conversation's folder are allowed");
  if (p.split("/").some((seg) => seg === "..")) throw new RemoteFault("forbidden", "Only paths inside the conversation's folder are allowed");
  return p;
}
