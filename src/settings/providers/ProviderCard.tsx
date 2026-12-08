// One provider card (§3.5 item 6, providers.md §9.1): status, badges, write-only key, balance, models, Advanced.
import { useState } from "react";
import type { ProviderConfig } from "../../core/types";
import { catalogStore, keyStore, providers, useCatalog, useProviderHasKey, useProviderStatus } from "../../providers";
import type { AccountInfo, ProviderDef } from "../../providers/types";
import { updateSettings } from "../../state/actions";
import { useStore } from "../../state/createStore";
import { confirm } from "../../state/ui";
import { Badge } from "../../ui/Badge";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/icons";
import { openExternal } from "../../ui/openExternal";
import { StatusDot } from "../../ui/StatusDot";
import { Switch } from "../../ui/Switch";
import { Tooltip } from "../../ui/Tooltip";
import { errText } from "../common";
import { AdvancedSheet } from "./AdvancedSheet";
import { KeyField, KeyStatusLine } from "./KeyField";
import type { KeyFieldState } from "./keyState";
import { effectiveBaseUrl, HEALTH_LABEL, healthDot, providerBadges, providerHealth } from "./providerInfo";

function balanceLine(a: AccountInfo | null | undefined): string {
  if (!a) return "";
  const parts: string[] = [];
  if (typeof a.balanceUsd === "number") parts.push(`Balance $${a.balanceUsd.toFixed(2)}`);
  if (typeof a.usageUsd === "number") parts.push(`Used $${a.usageUsd.toFixed(2)}`);
  if (a.limitUsd === null) parts.push("No key limit");
  else if (typeof a.limitUsd === "number") parts.push(`Limit $${a.limitUsd.toFixed(2)}`);
  if (a.freeTier) parts.push("Free tier");
  if (!parts.length && a.label) parts.push(a.label);
  return parts.join(" · ");
}

export function ProviderCard({ cfg, def }: { cfg: ProviderConfig; def: ProviderDef }): JSX.Element {
  const status = useProviderStatus(cfg.id);
  const hasKey = useProviderHasKey(cfg.id);
  const secret = useStore(keyStore, (s) => s.statuses[cfg.id]);
  const account = useCatalog((s) => s.accounts[cfg.id]);
  const [changing, setChanging] = useState(false);
  const [lastCheck, setLastCheck] = useState<KeyFieldState | null>(null);
  const [testing, setTesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  const local = !!def.local;
  const keyless = def.auth.type === "none" || local;
  const keyPresent = secret?.present === true;
  const baseUrl = effectiveBaseUrl(cfg, def.defaultBaseUrl);
  const backend = keyPresent ? secret.backend : null;
  const badges = providerBadges({ baseUrl, backend, local });
  const health = providerHealth({ enabled: cfg.enabled, local, keyOptional: !!def.keyOptional || keyless, hasKey, status });
  const count = status?.count ?? 0;

  const setEnabled = (v: boolean) => updateSettings((s) => ({ ...s, providers: s.providers.map((x) => (x.id === cfg.id ? { ...x, enabled: v } : x)) }));

  const test = async () => {
    setTesting(true);
    setLastCheck({ kind: "validating", value: "", seq: -1 });
    try {
      if (def.account) {
        const a = await providers.account(cfg.id);
        setLastCheck({ kind: "valid", account: a });
      } else {
        await providers.reloadCatalog(cfg.id);
        const st = catalogStore.get().status[cfg.id];
        setLastCheck(st?.error ? { kind: "invalid", value: "", error: st.error } : { kind: "valid", account: null });
      }
    } catch (e) {
      setLastCheck({ kind: "invalid", value: "", error: errText(e) });
    } finally {
      setTesting(false);
    }
  };

  const removeKey = async () => {
    const ok = await confirm({
      title: `Remove the ${cfg.label} key?`,
      message: "It is deleted from Windows Credential Manager. You can add it again any time.",
      confirmLabel: "Remove key",
      danger: true,
    });
    if (!ok) return;
    await providers.deleteKey(cfg.id).catch(() => undefined);
    setLastCheck(null);
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      await providers.reloadCatalog(cfg.id);
      if (def.account && keyPresent) await providers.account(cfg.id).catch(() => null);
    } finally {
      setRefreshing(false);
    }
  };

  const statusText =
    health === "ok"
      ? count
        ? `${count.toLocaleString()} model${count === 1 ? "" : "s"}`
        : HEALTH_LABEL.ok
      : health === "offline"
        ? `Not running at ${baseUrl}`
        : HEALTH_LABEL[health];
  const balance = balanceLine(account);

  return (
    <article className={`st-card st-provider${cfg.enabled ? "" : " is-disabled"}`} data-anchor={`provider-${cfg.id}`} aria-label={cfg.label}>
      <header className="st-card-head">
        <StatusDot status={healthDot(health)} label={HEALTH_LABEL[health]} />
        <div className="st-card-title">
          <span className="st-card-name">{cfg.label}</span>
          {cfg.label !== def.label && <span className="st-muted">{def.label}</span>}
          {badges.map((b) => (
            <Tooltip key={b.id} content={b.title}>
              <span className="st-badge-wrap" tabIndex={0}>
                <Badge tone={b.tone}>{b.label}</Badge>
              </span>
            </Tooltip>
          ))}
        </div>
        <span className="st-card-status">{statusText}</span>
        <Switch checked={cfg.enabled} onChange={setEnabled} ariaLabel={`Enable ${cfg.label}`} />
      </header>

      {status?.error && health === "error" && <div className="st-card-error">{status.error}</div>}

      {!keyless && cfg.enabled && (
        <div className="st-card-row">
          {keyPresent && !changing ? (
            <div className="st-keyrow">
              <span className="st-keymask">
                <Icon name="key" size={14} />
                <span className="ui-mono">{secret.hint ? `••••${secret.hint}` : "••••••••"}</span>
              </span>
              <span className="st-muted">{backend === "file" ? "stored in a local file" : "in Windows Credential Manager"}</span>
              <span className="st-grow" />
              <Button size="sm" variant="ghost" onClick={() => setChanging(true)}>
                Change
              </Button>
              <Button size="sm" variant="ghost" loading={testing} onClick={() => void test()}>
                Test
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void removeKey()}>
                Remove
              </Button>
            </div>
          ) : (
            <KeyField
              providerId={cfg.id}
              label={cfg.label}
              optional={!!def.keyOptional}
              autoFocus={changing}
              onCancel={keyPresent ? () => setChanging(false) : undefined}
              onState={(s) => {
                if (s.kind !== "editing" && s.kind !== "empty") setLastCheck(s);
              }}
              onStored={() => setChanging(false)}
            />
          )}
          {keyPresent && !changing && lastCheck && <KeyStatusLine state={lastCheck} />}
          {!keyPresent && hasKey === true && !def.keyOptional && (
            <div className="st-hint">Using the key from RouterChat 0.3. Save it again here to store it in Credential Manager.</div>
          )}
        </div>
      )}

      {balance && <div className="st-card-row st-muted">{balance}</div>}

      <footer className="st-card-foot">
        {def.keyUrl && !keyless && (
          <Button size="sm" variant="ghost" iconRight="external" onClick={() => void openExternal(def.keyUrl!)}>
            Get a key
          </Button>
        )}
        {local && <span className="st-muted ui-mono st-card-url">{baseUrl}</span>}
        <span className="st-grow" />
        <Button size="sm" variant="ghost" icon="refresh" loading={refreshing} disabled={!cfg.enabled} onClick={() => void refresh()}>
          Refresh models
        </Button>
        <Button size="sm" variant="ghost" icon="sliders" onClick={() => setAdvanced(true)}>
          Advanced
        </Button>
      </footer>

      {advanced && <AdvancedSheet cfg={cfg} def={def} onClose={() => setAdvanced(false)} />}
    </article>
  );
}
