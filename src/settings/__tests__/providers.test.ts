import { describe, expect, it } from "vitest";
import { accountLine, keyFieldReducer, keyFieldValue, KEY_EMPTY, looksUnreachable, pendingSubmission, type KeyFieldState } from "../providers/keyState";
import {
  effectiveBaseUrl, forbiddenHeaders, isCancelled, needsRebind, parseHeadersJson, parseLines, providerBadges, providerHealth, providerRank, validateBaseUrl,
} from "../providers/providerInfo";

function submit(s: KeyFieldState): { state: KeyFieldState; seq: number } {
  const next = keyFieldReducer(s, { type: "submit" });
  const p = pendingSubmission(next);
  return { state: next, seq: p ? p.seq : -1 };
}

describe("key field state machine", () => {
  it("empty → editing → validating → valid", () => {
    let s = keyFieldReducer(KEY_EMPTY, { type: "input", value: "sk-or-v1-abc" });
    expect(s).toEqual({ kind: "editing", value: "sk-or-v1-abc" });
    const r = submit(s);
    expect(r.state.kind).toBe("validating");
    s = keyFieldReducer(r.state, { type: "result", seq: r.seq, ok: true, account: { label: "laptop", balanceUsd: 12.4 } });
    expect(s).toEqual({ kind: "valid", account: { label: "laptop", balanceUsd: 12.4 } });
    expect(keyFieldValue(s)).toBe(""); // write-only: the key is never shown again
  });

  it("validating → invalid keeps the typed value for correction", () => {
    const r = submit(keyFieldReducer(KEY_EMPTY, { type: "input", value: "bad" }));
    const s = keyFieldReducer(r.state, { type: "result", seq: r.seq, ok: false, error: "OpenRouter rejected the key." });
    expect(s).toEqual({ kind: "invalid", value: "bad", error: "OpenRouter rejected the key." });
    expect(keyFieldValue(s)).toBe("bad");
    // typing again goes back to editing
    expect(keyFieldReducer(s, { type: "input", value: "bad2" }).kind).toBe("editing");
  });

  it("saved but not verified → unverified", () => {
    const r = submit(keyFieldReducer(KEY_EMPTY, { type: "input", value: "k" }));
    const s = keyFieldReducer(r.state, { type: "result", seq: r.seq, ok: true, error: "Saved, but couldn't verify the key: network error" });
    expect(s.kind).toBe("unverified");
    expect(looksUnreachable(s.kind === "unverified" ? s.error : "")).toBe(true);
  });

  it("ignores stale results after the user typed again", () => {
    const r = submit(keyFieldReducer(KEY_EMPTY, { type: "input", value: "first" }));
    const typed = keyFieldReducer(r.state, { type: "input", value: "second" });
    const s = keyFieldReducer(typed, { type: "result", seq: r.seq, ok: true });
    expect(s).toEqual({ kind: "editing", value: "second" });
  });

  it("a second submit while validating is ignored; empty submit stays empty", () => {
    const r = submit(keyFieldReducer(KEY_EMPTY, { type: "input", value: "k" }));
    expect(keyFieldReducer(r.state, { type: "submit" })).toBe(r.state);
    expect(keyFieldReducer(KEY_EMPTY, { type: "submit" })).toBe(KEY_EMPTY);
    expect(keyFieldReducer(KEY_EMPTY, { type: "input", value: "  \n" })).toBe(KEY_EMPTY);
  });

  it("strips pasted line breaks and resets", () => {
    const s = keyFieldReducer(KEY_EMPTY, { type: "input", value: "sk-1\r\n" });
    expect(keyFieldValue(s)).toBe("sk-1");
    expect(keyFieldReducer(s, { type: "reset" })).toBe(KEY_EMPTY);
  });

  it("summarises the account", () => {
    expect(accountLine({ label: "laptop", balanceUsd: 12.4, freeTier: false })).toBe('"laptop" · Balance $12.40 · no free tier');
    expect(accountLine(null)).toBe("");
  });
});

describe("provider badges", () => {
  const unenc = (url: string) => providerBadges({ baseUrl: url, backend: "credential-manager" }).some((b) => b.id === "unencrypted");

  it("flags http to non-loopback hosts only", () => {
    expect(unenc("http://192.168.1.20:8000/v1")).toBe(true);
    expect(unenc("http://gpu-box.lan/v1")).toBe(true);
    expect(unenc("http://0.0.0.0:11434")).toBe(true);
    expect(unenc("https://api.openai.com/v1")).toBe(false);
    expect(unenc("http://localhost:11434")).toBe(false);
    expect(unenc("http://LOCALHOST:1234/v1")).toBe(false);
    expect(unenc("http://127.0.0.1:1234/v1")).toBe(false);
    expect(unenc("http://127.10.0.3/v1")).toBe(false);
    expect(unenc("http://[::1]:8080/v1")).toBe(false);
    expect(unenc("http://app.localhost/v1")).toBe(false);
    expect(unenc("")).toBe(false);
  });

  it("flags the plaintext key file as Not protected", () => {
    const b = providerBadges({ baseUrl: "https://openrouter.ai/api/v1", backend: "file" });
    expect(b.map((x) => x.label)).toEqual(["Not protected"]);
    expect(providerBadges({ baseUrl: "https://x", backend: null, local: true }).map((x) => x.id)).toEqual(["local"]);
  });
});

describe("provider status and order", () => {
  it("health", () => {
    const base = { enabled: true, local: false, keyOptional: false, hasKey: true, status: { loading: false, count: 10, hasKey: true } };
    expect(providerHealth(base)).toBe("ok");
    expect(providerHealth({ ...base, enabled: false })).toBe("disabled");
    expect(providerHealth({ ...base, hasKey: false })).toBe("no-key");
    expect(providerHealth({ ...base, hasKey: null })).toBe("ok");
    expect(providerHealth({ ...base, status: { ...base.status, error: "401" } })).toBe("error");
    expect(providerHealth({ ...base, local: true, hasKey: false, status: { ...base.status, online: false } })).toBe("offline");
    expect(providerHealth({ ...base, keyOptional: true, hasKey: false })).toBe("ok");
  });

  it("rank: connected, then local, then the rest", () => {
    expect(providerRank({ enabled: true, local: false, connected: true })).toBe(0);
    expect(providerRank({ enabled: true, local: true, connected: true })).toBe(1);
    expect(providerRank({ enabled: true, local: false, connected: false })).toBe(2);
    expect(providerRank({ enabled: false, local: false, connected: true })).toBe(3);
  });
});

describe("advanced sheet helpers", () => {
  it("base URL validation and defaults", () => {
    expect(validateBaseUrl("", false)).toBeNull();
    expect(validateBaseUrl("", true)).toMatch(/base URL/);
    expect(validateBaseUrl("localhost:8000", false)).toMatch(/http/);
    expect(validateBaseUrl("ftp://x", false)).toMatch(/Only/);
    expect(validateBaseUrl("https://user:pw@x.com", false)).toMatch(/credentials/);
    expect(validateBaseUrl("http://localhost:8000/v1", true)).toBeNull();
    expect(effectiveBaseUrl({ baseUrl: "https://x.com/v1/" }, "https://d")).toBe("https://x.com/v1");
    expect(effectiveBaseUrl({}, "https://d/")).toBe("https://d");
  });

  it("rebind only when a key exists and the origin changes", () => {
    expect(needsRebind("https://api.openai.com/v1", "https://api.openai.com/v2", true)).toBe(false);
    expect(needsRebind("https://api.openai.com/v1", "https://gateway.example.com/v1", true)).toBe(true);
    expect(needsRebind("https://api.openai.com/v1", "https://gateway.example.com/v1", false)).toBe(false);
    expect(needsRebind("http://localhost:8000", "http://localhost:8001", true)).toBe(true);
    expect(isCancelled("cancelled")).toBe(true);
    expect(isCancelled("network")).toBe(false);
  });

  it("headers JSON", () => {
    expect(parseHeadersJson("")).toEqual({ ok: true, value: {} });
    expect(parseHeadersJson('{"X-Title":"RouterChat","X-N":5}')).toEqual({ ok: true, value: { "X-Title": "RouterChat", "X-N": "5" } });
    expect(parseHeadersJson("[1]").ok).toBe(false);
    expect(parseHeadersJson("{bad").ok).toBe(false);
    expect(parseHeadersJson('{"Bad Header":"x"}').ok).toBe(false);
    expect(parseHeadersJson('{"X":{"a":1}}').ok).toBe(false);
    expect(forbiddenHeaders({ Authorization: "x", "X-Title": "y" })).toEqual(["Authorization"]);
  });

  it("manual model lines", () => {
    expect(parseLines(" a \n\nb\r\na\n")).toEqual(["a", "b"]);
  });
});
