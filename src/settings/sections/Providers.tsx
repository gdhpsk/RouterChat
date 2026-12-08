// Settings ▸ Providers (§2.13, §3.5 item 6, providers.md §9.1): provider cards, "+ Add provider", local servers.
import { useMemo, useState } from "react";
import type { ProviderConfig, ProviderKind } from "../../core/types";
import { keyStore, providers, suggestProviderId, useCatalog } from "../../providers";
import type { ProviderDef } from "../../providers/types";
import { updateSettings } from "../../state/actions";
import { useStore } from "../../state/createStore";
import { useSettings } from "../../state/hooks";
import { Button } from "../../ui/Button";
import { EmptyState } from "../../ui/EmptyState";
import { Menu, type MenuItem } from "../../ui/Menu";
import { SettingGroup } from "../../ui/SettingRow";
import { SectionHeader } from "../common";
import { sectionMeta } from "../entries";
import { AdvancedSheet } from "../providers/AdvancedSheet";
import { ProviderCard } from "../providers/ProviderCard";
import { providerRank, sortProviders } from "../providers/providerInfo";

const CUSTOM_KINDS: ProviderKind[] = ["openai-compatible", "anthropic-compatible"];

function scrollToProvider(id: string): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`[data-anchor="provider-${CSS.escape(id)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.classList.add("is-flash");
    setTimeout(() => el.classList.remove("is-flash"), 1600);
    el.querySelector<HTMLInputElement>("input[type=password]")?.focus({ preventScroll: true });
  });
}

export default function ProvidersSection(): JSX.Element {
  const configs = useSettings((s) => s.providers);
  const statuses = useCatalog((s) => s.status);
  const keys = useStore(keyStore, (s) => s.statuses);
  const [creating, setCreating] = useState<{ cfg: ProviderConfig; def: ProviderDef } | null>(null);
  const meta = sectionMeta("providers")!;
  const defs = useMemo(() => providers.listProviderDefs(), []);
  const defOf = (kind: ProviderKind) => defs.find((d) => d.kind === kind);

  const cards = useMemo(() => {
    const out: { cfg: ProviderConfig; def: ProviderDef; rank: number }[] = [];
    for (const cfg of configs) {
      const def = defs.find((d) => d.kind === cfg.kind);
      if (!def) continue;
      const local = !!def.local;
      const st = statuses[cfg.id];
      const keyOk = local || def.auth.type === "none" || !!def.keyOptional || keys[cfg.id]?.present === true;
      out.push({ cfg, def, rank: providerRank({ enabled: cfg.enabled, local, connected: keyOk && !st?.error }) });
    }
    return sortProviders(out);
  }, [configs, defs, statuses, keys]);

  const cloud = cards.filter((c) => !c.def.local);
  const locals = cards.filter((c) => c.def.local);
  const configuredIds = new Set(configs.map((c) => c.id));
  const missingLocal = defs.filter((d) => d.local && !configs.some((c) => c.kind === d.kind));

  const addBuiltIn = (def: ProviderDef) => {
    const cfg: ProviderConfig = { id: def.kind, kind: def.kind, label: def.label, enabled: true };
    updateSettings((s) => (s.providers.some((p) => p.id === cfg.id) ? s : { ...s, providers: [...s.providers, cfg] }));
    if (def.local) void providers.reloadCatalog(cfg.id).catch(() => undefined);
    scrollToProvider(cfg.id);
  };

  const startCustom = (def: ProviderDef, label: string) => {
    const id = suggestProviderId(label);
    setCreating({ cfg: { id, kind: def.kind, label, enabled: true }, def });
  };

  const builtInCloud = defs.filter((d) => !d.local && !CUSTOM_KINDS.includes(d.kind));
  const menu: MenuItem[] = [
    { id: "h-vendors", type: "header", label: "Providers" },
    ...builtInCloud
      .filter((d) => !configuredIds.has(d.kind))
      .map<MenuItem>((d) => ({ id: `add-${d.kind}`, label: d.label, onSelect: () => addBuiltIn(d) })),
    ...(missingLocal.length ? [{ id: "h-local", type: "header" as const, label: "Local servers" }] : []),
    ...missingLocal.map<MenuItem>((d) => ({ id: `add-${d.kind}`, label: d.label, hint: d.defaultBaseUrl, onSelect: () => addBuiltIn(d) })),
    { id: "sep", type: "separator" },
    ...CUSTOM_KINDS.map((k) => defOf(k))
      .filter((d): d is ProviderDef => !!d)
      .map<MenuItem>((d) => ({
        id: `custom-${d.kind}`,
        label: `${d.label} endpoint…`,
        hint: d.kind === "openai-compatible" ? "vLLM, llama.cpp, LiteLLM, Jan, LocalAI" : "Gateways that speak the Messages API",
        onSelect: () => startCustom(d, d.kind === "openai-compatible" ? "Custom OpenAI" : "Custom Anthropic"),
      })),
    {
      id: "second",
      type: "submenu",
      label: "Second instance of…",
      items: builtInCloud
        .filter((d) => configuredIds.has(d.kind))
        .map<MenuItem>((d) => ({ id: `second-${d.kind}`, label: d.label, onSelect: () => startCustom(d, `${d.label} (2)`) })),
      disabled: !builtInCloud.some((d) => configuredIds.has(d.kind)),
    },
  ];

  return (
    <div className="st-section">
      <SectionHeader
        title={meta.title}
        description={meta.description}
        actions={
          <Menu
            items={menu}
            searchable
            width={300}
            placement="bottom-end"
            trigger={
              <Button size="sm" variant="primary" icon="plus">
                Add provider
              </Button>
            }
          />
        }
      />

      <div data-anchor="providers-add" className="st-anchor" />
      <SettingGroup title="Cloud providers">
        <div className="st-cards" data-anchor="providers-list">
          {cloud.length === 0 && (
            <EmptyState compact icon="cloud" title="No cloud providers yet" description="Add OpenRouter for 300+ models with one key, or connect a provider directly." />
          )}
          {cloud.map((c) => (
            <ProviderCard key={c.cfg.id} cfg={c.cfg} def={c.def} />
          ))}
        </div>
        <div data-anchor="providers-headers" className="st-anchor st-hint st-pad">
          OpenRouter attribution (X-Title, HTTP-Referer) and extra request headers are under each provider's Advanced.
        </div>
      </SettingGroup>

      <SettingGroup title="Local servers" description="Ollama and LM Studio are detected automatically when they run on this PC. Local models cost $0.">
        <div className="st-cards" data-anchor="providers-local">
          {locals.map((c) => (
            <ProviderCard key={c.cfg.id} cfg={c.cfg} def={c.def} />
          ))}
          {missingLocal.map((d) => (
            <div key={d.kind} className="st-card st-card--ghost">
              <div className="st-card-head">
                <span className="st-card-name">{d.label}</span>
                <span className="st-muted">Not detected at {d.defaultBaseUrl}</span>
                <span className="st-grow" />
                <Button size="sm" variant="secondary" onClick={() => addBuiltIn(d)}>
                  Add anyway
                </Button>
              </div>
            </div>
          ))}
        </div>
      </SettingGroup>

      {creating && <AdvancedSheet cfg={creating.cfg} def={creating.def} isNew onClose={() => setCreating(null)} onSaved={(cfg) => scrollToProvider(cfg.id)} />}
    </div>
  );
}
