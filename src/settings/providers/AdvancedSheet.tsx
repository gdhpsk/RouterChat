// Provider ▸ Advanced sheet: label, base URL (moving the key needs secret_rebind's native confirm), dialect, headers,
// manual and hidden models. Also used to create custom endpoints and second instances ("+ Add provider").
import { useMemo, useState } from "react";
import type { Dialect, ProviderConfig } from "../../core/types";
import { providers } from "../../providers";
import { keyStore } from "../../providers/keys";
import type { ProviderDef } from "../../providers/types";
import { originOf } from "../../providers/util";
import { updateSettings } from "../../state/actions";
import { confirm } from "../../state/ui";
import { Button } from "../../ui/Button";
import { InlineError } from "../../ui/InlineError";
import { Select } from "../../ui/Select";
import { Sheet } from "../../ui/Sheet";
import { TextArea } from "../../ui/TextArea";
import { TextField } from "../../ui/TextField";
import { toast } from "../../ui/registry/toastStore";
import { errText } from "../common";
import { effectiveBaseUrl, forbiddenHeaders, isCancelled, needsRebind, parseHeadersJson, parseLines, providerBadges, validateBaseUrl } from "./providerInfo";

const DIALECT_LABEL: Record<Dialect, string> = {
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  anthropic: "Anthropic Messages",
  gemini: "Google Gemini",
  decisions: "OpenRouter Decisions",
  speech: "Text-to-Speech (Speech)",
  transcription: "Speech-to-Text (Transcription)",
  embeddings: "Embeddings",
  rerank: "Rerank",
  video: "Video Generation",
  image: "Image Generation",
};

/** OpenRouter attribution headers get their own fields (moved here from v0.3's general settings) */
const OR_TITLE = "X-Title";
const OR_REFERER = "HTTP-Referer";

interface Draft {
  label: string;
  baseUrl: string;
  dialect: Dialect | "";
  headers: string;
  title: string;
  referer: string;
  manual: string;
  hidden: string;
}

function draftOf(cfg: ProviderConfig, isOpenRouter: boolean): Draft {
  const headers = { ...(cfg.headers ?? {}) };
  let title = "";
  let referer = "";
  if (isOpenRouter) {
    title = headers[OR_TITLE] ?? "";
    referer = headers[OR_REFERER] ?? "";
    delete headers[OR_TITLE];
    delete headers[OR_REFERER];
  }
  return {
    label: cfg.label,
    baseUrl: cfg.baseUrl ?? "",
    dialect: cfg.dialect ?? "",
    headers: Object.keys(headers).length ? JSON.stringify(headers, null, 2) : "",
    title,
    referer,
    manual: (cfg.manualModels ?? []).join("\n"),
    hidden: (cfg.hiddenModels ?? []).join("\n"),
  };
}

export interface AdvancedSheetProps {
  cfg: ProviderConfig;
  def: ProviderDef;
  /** creating a provider: it is added to settings on Save */
  isNew?: boolean;
  onClose: () => void;
  /** after a successful save */
  onSaved?: (cfg: ProviderConfig) => void;
}

export function AdvancedSheet(p: AdvancedSheetProps): JSX.Element {
  const isOR = p.def.kind === "openrouter";
  const [d, setD] = useState<Draft>(() => draftOf(p.cfg, isOR));
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<Draft>) => {
    setD((x) => ({ ...x, ...patch }));
    setError(null);
  };

  const urlRequired = !p.def.defaultBaseUrl;
  const urlError = validateBaseUrl(d.baseUrl, urlRequired);
  const headersParsed = useMemo(() => parseHeadersJson(d.headers), [d.headers]);
  const badHeaders = headersParsed.ok ? forbiddenHeaders(headersParsed.value) : [];
  const newUrl = effectiveBaseUrl({ baseUrl: d.baseUrl }, p.def.defaultBaseUrl);
  const badges = providerBadges({ baseUrl: newUrl, backend: null });

  const save = async () => {
    if (urlError) return setError(urlError);
    if (!headersParsed.ok) return setError(`Headers: ${headersParsed.error}`);
    if (badHeaders.length) return setError(`Don't set ${badHeaders.join(", ")} here; the key field handles authentication.`);
    const label = d.label.trim() || p.def.label;
    const headers: Record<string, string> = { ...headersParsed.value };
    if (isOR) {
      if (d.title.trim()) headers[OR_TITLE] = d.title.trim();
      if (d.referer.trim()) headers[OR_REFERER] = d.referer.trim();
    }
    const next: ProviderConfig = { ...p.cfg, label };
    const setOpt = <K extends keyof ProviderConfig>(k: K, v: ProviderConfig[K] | undefined) => {
      if (v === undefined) delete next[k];
      else next[k] = v;
    };
    setOpt("baseUrl", d.baseUrl.trim() ? d.baseUrl.trim().replace(/\/+$/, "") : undefined);
    setOpt("dialect", d.dialect || undefined);
    setOpt("headers", Object.keys(headers).length ? headers : undefined);
    const manual = parseLines(d.manual);
    const hidden = parseLines(d.hidden);
    setOpt("manualModels", manual.length ? manual : undefined);
    setOpt("hiddenModels", hidden.length ? hidden : undefined);

    setSaving(true);
    try {
      if (!p.isNew) {
        const oldUrl = effectiveBaseUrl(p.cfg, p.def.defaultBaseUrl);
        const keyPresent = keyStore.get().statuses[p.cfg.id]?.present === true;
        if (needsRebind(oldUrl, newUrl, keyPresent)) {
          // Rust shows a native "Send your key to <origin>?" dialog; declining keeps the old URL
          const r = await providers.rebindKey(p.cfg.id, originOf(newUrl));
          if (!r.ok) {
            if (isCancelled(r.error)) {
              setD((x) => ({ ...x, baseUrl: p.cfg.baseUrl ?? "" }));
              setNote(`Base URL not changed: your key stays with ${originOf(oldUrl) || "the old server"}.`);
            } else setError(r.error ?? "Couldn't move the key to the new address.");
            return;
          }
        }
      }
      updateSettings((s) => {
        if (p.isNew) {
          if (s.providers.some((x) => x.id === next.id)) return s;
          return { ...s, providers: [...s.providers, next] };
        }
        return { ...s, providers: s.providers.map((x) => (x.id === next.id ? next : x)) };
      });
      p.onSaved?.(next);
      p.onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    const local = !!p.def.local;
    const ok = await confirm({
      title: local ? `Disable ${p.cfg.label}?` : `Remove ${p.cfg.label}?`,
      message: local
        ? "Local servers are detected automatically, so RouterChat turns this one off instead of removing it."
        : "Its stored key is deleted too. Chats that use its models keep their history but can't send until you pick another model.",
      confirmLabel: local ? "Disable" : "Remove",
      danger: true,
    });
    if (!ok) return;
    if (local) {
      updateSettings((s) => ({ ...s, providers: s.providers.map((x) => (x.id === p.cfg.id ? { ...x, enabled: false } : x)) }));
    } else {
      if (keyStore.get().statuses[p.cfg.id]?.present) await providers.deleteKey(p.cfg.id).catch(() => undefined);
      updateSettings((s) => ({ ...s, providers: s.providers.filter((x) => x.id !== p.cfg.id) }));
      toast.show({ text: `${p.cfg.label} removed` });
    }
    p.onClose();
  };

  return (
    <Sheet
      open
      onClose={p.onClose}
      title={p.isNew ? `Add ${p.def.label}` : `${p.cfg.label} · Advanced`}
      footer={
        <div className="st-sheet-footer">
          {!p.isNew && (
            <Button variant="danger" size="sm" onClick={() => void remove()}>
              {p.def.local ? "Disable" : "Remove provider"}
            </Button>
          )}
          <span className="st-grow" />
          <Button size="sm" variant="ghost" onClick={p.onClose}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" loading={saving} onClick={() => void save()}>
            {p.isNew ? "Add provider" : "Save"}
          </Button>
        </div>
      }
    >
      <div className="st-form">
        <label className="st-field">
          <span className="st-field-label">Name</span>
          <TextField size="sm" value={d.label} placeholder={p.def.label} onChange={(e) => set({ label: e.target.value })} />
        </label>
        <label className="st-field">
          <span className="st-field-label">Base URL{urlRequired ? "" : " (optional)"}</span>
          <TextField
            size="sm"
            monospace
            spellCheck={false}
            value={d.baseUrl}
            placeholder={p.def.defaultBaseUrl || "http://localhost:8000/v1"}
            invalid={!!urlError && !!d.baseUrl}
            onChange={(e) => {
              set({ baseUrl: e.target.value });
              setNote(null);
            }}
          />
          <span className="st-hint">
            {urlError && d.baseUrl ? urlError : p.def.defaultBaseUrl ? `Empty uses ${p.def.defaultBaseUrl}.` : "Include the version path, e.g. /v1."}
            {!p.isNew && " Changing the server asks Windows to confirm before your key is sent there."}
          </span>
          {badges.some((b) => b.id === "unencrypted") && <span className="st-field-warn">Unencrypted: requests and your key travel over plain http.</span>}
          {note && <span className="st-field-warn">{note}</span>}
        </label>
        {p.def.dialects.length > 1 && (
          <div className="st-field">
            <span className="st-field-label">API format</span>
            <Select<Dialect | "">
              ariaLabel="API format"
              size="sm"
              width="full"
              value={d.dialect}
              onChange={(v) => set({ dialect: v })}
              options={[{ value: "", label: `Automatic (${DIALECT_LABEL[p.def.dialects[0]]})` }, ...p.def.dialects.map((x) => ({ value: x, label: DIALECT_LABEL[x] }))]}
            />
          </div>
        )}
        {isOR && (
          <>
            <label className="st-field">
              <span className="st-field-label">X-Title (app name shown on openrouter.ai)</span>
              <TextField size="sm" value={d.title} placeholder="RouterChat" onChange={(e) => set({ title: e.target.value })} />
            </label>
            <label className="st-field">
              <span className="st-field-label">HTTP-Referer (app URL for attribution, optional)</span>
              <TextField size="sm" value={d.referer} placeholder="https://example.com" onChange={(e) => set({ referer: e.target.value })} />
            </label>
          </>
        )}
        <label className="st-field">
          <span className="st-field-label">{isOR ? "Extra headers" : "Headers"} (JSON object, sent with every request)</span>
          <TextArea
            monospace
            rows={3}
            spellCheck={false}
            value={d.headers}
            placeholder='{ "X-Custom": "value" }'
            invalid={!headersParsed.ok || badHeaders.length > 0}
            onChange={(e) => set({ headers: e.target.value })}
          />
          {!headersParsed.ok && <span className="st-field-error">{headersParsed.error}</span>}
          <span className="st-hint">Stored in settings as plain text and replaced by “&lt;redacted&gt;” in exports.</span>
        </label>
        <label className="st-field">
          <span className="st-field-label">Extra model ids (one per line)</span>
          <TextArea monospace rows={3} spellCheck={false} value={d.manual} placeholder="my-model-7b" onChange={(e) => set({ manual: e.target.value })} />
          <span className="st-hint">For servers that don't list their models, or to add ones the list leaves out.</span>
        </label>
        <label className="st-field">
          <span className="st-field-label">Hidden model ids (one per line)</span>
          <TextArea monospace rows={2} spellCheck={false} value={d.hidden} onChange={(e) => set({ hidden: e.target.value })} />
        </label>
        {error && <InlineError message={error} />}
      </div>
    </Sheet>
  );
}
