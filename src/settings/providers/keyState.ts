// Write-only API key field state machine (Settings ▸ Providers cards and onboarding step 2).
// empty → editing → validating → valid | invalid | unverified. The key itself is never shown again once stored.
import type { AccountInfo } from "../../providers/types";

export type KeyFieldState =
  | { kind: "empty" }
  | { kind: "editing"; value: string }
  | { kind: "validating"; value: string; seq: number }
  /** stored and accepted by the provider */
  | { kind: "valid"; account: AccountInfo | null }
  /** rejected (auth) or could not be stored; the field keeps the typed value for correction */
  | { kind: "invalid"; value: string; error: string }
  /** stored, but the provider could not be reached to check it (offline, timeout, server error) */
  | { kind: "unverified"; error: string; account: AccountInfo | null };

export type KeyFieldEvent =
  | { type: "input"; value: string }
  | { type: "submit" }
  | { type: "result"; seq: number; ok: boolean; error?: string; account?: AccountInfo | null }
  | { type: "reset" };

export const KEY_EMPTY: KeyFieldState = { kind: "empty" };

let seqCounter = 0;

/** pending value of the field (what the input shows) */
export function keyFieldValue(s: KeyFieldState): string {
  return s.kind === "editing" || s.kind === "validating" || s.kind === "invalid" ? s.value : "";
}

export function keyFieldReducer(state: KeyFieldState, ev: KeyFieldEvent): KeyFieldState {
  switch (ev.type) {
    case "input": {
      const value = ev.value.replace(/[\r\n\t]/g, "");
      if (!value.trim()) return state.kind === "valid" || state.kind === "unverified" ? state : KEY_EMPTY;
      return { kind: "editing", value };
    }
    case "submit": {
      const value = keyFieldValue(state).trim();
      if (!value) return state.kind === "editing" ? KEY_EMPTY : state;
      if (state.kind === "validating") return state;
      return { kind: "validating", value, seq: ++seqCounter };
    }
    case "result": {
      // stale results (the user typed again, or reset) are ignored
      if (state.kind !== "validating" || state.seq !== ev.seq) return state;
      if (!ev.ok) return { kind: "invalid", value: state.value, error: ev.error || "The key was not accepted." };
      if (ev.error) return { kind: "unverified", error: ev.error, account: ev.account ?? null };
      return { kind: "valid", account: ev.account ?? null };
    }
    case "reset":
      return KEY_EMPTY;
  }
}

/** The submit action for a state: the value to send and the seq the result must carry, or null. */
export function pendingSubmission(state: KeyFieldState): { value: string; seq: number } | null {
  return state.kind === "validating" ? { value: state.value, seq: state.seq } : null;
}

/** Heuristic: the error text of a setKey "saved but couldn't verify" result or a network failure. */
export function looksUnreachable(error: string | undefined): boolean {
  if (!error) return false;
  return /couldn't verify|could not verify|network|timed? ?out|timeout|unreachable|offline|connect|dns|resolve/i.test(error);
}

/** one-line summary of an account (balance · label · free tier) for the key row; never throws */
export function accountLine(a: AccountInfo | null | undefined): string {
  if (!a) return "";
  const parts: string[] = [];
  if (a.label) parts.push(`"${a.label}"`);
  if (typeof a.balanceUsd === "number") parts.push(`Balance $${a.balanceUsd.toFixed(2)}`);
  if (typeof a.limitUsd === "number") parts.push(`Limit $${a.limitUsd.toFixed(2)}`);
  if (a.freeTier === true) parts.push("free tier");
  else if (a.freeTier === false) parts.push("no free tier");
  return parts.join(" · ");
}
