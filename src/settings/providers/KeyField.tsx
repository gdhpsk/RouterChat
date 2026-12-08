// Write-only API key input with validation through providers.setKey (shared by provider cards and onboarding step 2).
import { useEffect, useReducer, useRef, type ClipboardEvent } from "react";
import type { ProviderId } from "../../core/types";
import { providers } from "../../providers";
import type { AccountInfo } from "../../providers/types";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/Spinner";
import { TextField } from "../../ui/TextField";
import { errText } from "../common";
import { accountLine, keyFieldReducer, keyFieldValue, KEY_EMPTY, pendingSubmission, type KeyFieldState } from "./keyState";
import "../settings.css";

export interface KeyFieldProps {
  providerId: ProviderId;
  label: string;
  placeholder?: string;
  /** autofocus the input */
  autoFocus?: boolean;
  /** shown under the input while empty */
  optional?: boolean;
  onState?: (s: KeyFieldState) => void;
  /** called after a key was stored (valid or unverified) */
  onStored?: (account: AccountInfo | null) => void;
  onCancel?: () => void;
  size?: "sm" | "md" | "lg";
}

/** Runs setKey for the validating state and feeds the result back. */
export function useKeyField(providerId: ProviderId, onState?: (s: KeyFieldState) => void, onStored?: (a: AccountInfo | null) => void) {
  const [state, dispatch] = useReducer(keyFieldReducer, KEY_EMPTY);
  const cbs = useRef({ onState, onStored });
  cbs.current = { onState, onStored };
  const pending = pendingSubmission(state);
  useEffect(() => {
    if (!pending) return;
    let live = true;
    providers.setKey(providerId, pending.value).then(
      (r) => {
        if (!live) return;
        dispatch({ type: "result", seq: pending.seq, ok: r.ok, error: r.error, account: r.account ?? null });
        if (r.ok) cbs.current.onStored?.(r.account ?? null);
      },
      (e) => live && dispatch({ type: "result", seq: pending.seq, ok: false, error: errText(e) }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending?.seq, providerId]);
  useEffect(() => {
    cbs.current.onState?.(state);
  }, [state]);
  return { state, dispatch };
}

export function KeyStatusLine({ state }: { state: KeyFieldState }): JSX.Element | null {
  switch (state.kind) {
    case "validating":
      return (
        <div className="st-keyline" role="status">
          <Spinner size={12} /> Checking the key…
        </div>
      );
    case "valid": {
      const extra = accountLine(state.account);
      return (
        <div className="st-keyline st-keyline--ok" role="status">
          <Icon name="check" size={14} /> Valid{extra ? ` · ${extra}` : ""}
        </div>
      );
    }
    case "unverified":
      return (
        <div className="st-keyline st-keyline--warn" role="status">
          <Icon name="warning" size={14} /> {state.error}
        </div>
      );
    case "invalid":
      return (
        <div className="st-keyline st-keyline--danger" role="alert">
          <Icon name="error" size={14} /> {state.error}
        </div>
      );
    default:
      return null;
  }
}

export function KeyField(p: KeyFieldProps): JSX.Element {
  const { state, dispatch } = useKeyField(p.providerId, p.onState, p.onStored);
  const value = keyFieldValue(state);
  const busy = state.kind === "validating";

  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text").trim();
    if (!text) return;
    e.preventDefault();
    const input = e.currentTarget;
    const before = input.value.slice(0, input.selectionStart ?? input.value.length);
    const after = input.value.slice(input.selectionEnd ?? input.value.length);
    dispatch({ type: "input", value: (before + text + after).trim() });
    // validate on paste (§2.14)
    queueMicrotask(() => dispatch({ type: "submit" }));
  };

  return (
    <div className="st-keyfield">
      <form
        className="st-inline st-grow"
        onSubmit={(e) => {
          e.preventDefault();
          dispatch({ type: "submit" });
        }}
      >
        <TextField
          className="st-grow"
          size={p.size ?? "sm"}
          type="password"
          monospace
          autoComplete="off"
          spellCheck={false}
          autoFocus={p.autoFocus}
          placeholder={p.placeholder ?? "Paste your API key"}
          aria-label={`${p.label} API key`}
          invalid={state.kind === "invalid"}
          value={value}
          disabled={busy}
          onChange={(e) => dispatch({ type: "input", value: e.target.value })}
          onPaste={onPaste}
        />
        <Button type="submit" size={p.size === "lg" ? "md" : "sm"} variant="primary" loading={busy} disabled={!value.trim() || busy}>
          Save
        </Button>
        {p.onCancel && (
          <Button size={p.size === "lg" ? "md" : "sm"} variant="ghost" onClick={p.onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </form>
      <KeyStatusLine state={state} />
      {p.optional && state.kind === "empty" && <div className="st-hint">Optional for this provider.</div>}
    </div>
  );
}
