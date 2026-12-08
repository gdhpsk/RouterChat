// ErrorRow (§2.4 table): text and actions by errorCode; partial text of an interrupted reply stays above it.
import { memo } from "react";
import type { ChatMessage, Conversation } from "../../core/types";
import { useUi } from "../../state/hooks";
import { openSettings } from "../../state/ui";
import { Button, Icon, openExternal } from "../../ui";
import { providerOfMessage } from "../helpers";
import { ACTION_LABELS, errorRowModel, type ErrorAction } from "../model/errors";
import { compactAndRetry, continueRun, regenerate, showRaw, stopRun, switchModelAndRetry } from "./actions";

export const ErrorRow = memo(function ErrorRow({ msg, conv, retryInSeconds }: { msg: ChatMessage; conv: Conversation | undefined; retryInSeconds?: number | null }) {
  const online = useUi((s) => s.online);
  const prov = providerOfMessage(msg, conv);
  const model = errorRowModel({
    code: msg.errorCode ?? (retryInSeconds !== undefined && retryInSeconds !== null ? "rate_limit" : undefined),
    message: msg.error,
    provider: prov.label,
    local: prov.local,
    url: prov.url,
    online,
    hasDebug: !!msg.hasDebug,
    retryInSeconds,
    hasBillingUrl: !!prov.billingUrl,
  });
  const convId = msg.convId;
  const run = (a: ErrorAction) => {
    switch (a) {
      case "retry":
        return void regenerate(convId, msg.id);
      case "cancel":
        return void stopRun(convId);
      case "switch-model":
        return void switchModelAndRetry(convId, msg.id);
      case "add-credits":
        return void (prov.billingUrl && openExternal(prov.billingUrl));
      case "compact-retry":
        return void compactAndRetry(convId, msg.id);
      case "provider-settings":
        return openSettings("providers", prov.id);
      case "usage-settings":
        return openSettings("usage");
      case "continue":
        return void continueRun(convId);
      case "view-raw":
        return void showRaw(msg.id);
    }
  };
  const label = (a: ErrorAction) =>
    a === "retry" && msg.errorCode === "rate_limit" ? "Retry now" : a === "provider-settings" && msg.errorCode === "auth" ? "Open provider settings" : ACTION_LABELS[a];
  return (
    <div className={`ch-error ch-error--${model.tone}`} role={model.tone === "neutral" ? undefined : "alert"}>
      <Icon name={model.tone === "neutral" ? "stop" : model.tone === "warn" ? "warning" : "error"} size={14} className="ch-error-icon" />
      <span className="ch-error-text">{model.text}</span>
      <span className="ch-error-actions">
        {model.actions.map((a, i) => (
          <Button key={a} size="sm" variant={i === 0 && model.tone !== "neutral" ? "secondary" : "ghost"} onClick={() => run(a)}>
            {label(a)}
          </Button>
        ))}
      </span>
    </div>
  );
});
