// Which key does what in the composer (pure), §2.6 "Send" and §2.5 approval shortcuts.

export type SendKey =
  /** Enter without modifiers */
  | "enter"
  | "shift-enter"
  | "ctrl-enter"
  | "ctrl-shift-enter"
  /** the Send (↑) button */
  | "button"
  /** the "Queue ↵" button shown next to Stop */
  | "queue-button";

export interface SendState {
  /** the conversation has a run (running or waiting for approval) */
  running: boolean;
  /** an approval of this conversation is pending */
  approvalPending: boolean;
  /** no text (after trim) and no attachments */
  empty: boolean;
  /** settings.sendOnEnter */
  sendOnEnter: boolean;
  /** sending is blocked (folder missing, no key) */
  blocked?: boolean;
}

export type WhenBusy = "reject" | "queue" | "interrupt";

export type SendDecision =
  | { action: "send"; whenBusy: WhenBusy }
  /** leave the event alone: the keymap's approval.allow (Ctrl+Enter, empty composer) handles it */
  | { action: "passthrough" }
  /** insert a newline (default textarea behaviour) */
  | { action: "newline" }
  /** swallow the key, do nothing */
  | { action: "none" };

/**
 * - Enter (send-on-Enter): send; while running or waiting → queue.
 * - Ctrl+Enter: while running → stop and send now (interrupt); with an approval pending and an EMPTY composer it is
 *   `approval.allow` (passthrough); with text it never decides an approval (§2.5).
 * - Send-with-Ctrl+Enter setting: Enter is a newline, Ctrl+Enter sends (queue while busy), Ctrl+Shift+Enter interrupts.
 * - The Queue button always queues.
 */
export function decideSend(key: SendKey, s: SendState): SendDecision {
  const busy = s.running || s.approvalPending;
  if (key === "shift-enter") return { action: "newline" };
  if ((key === "ctrl-enter" || key === "ctrl-shift-enter") && s.empty) {
    return s.approvalPending && key === "ctrl-enter" ? { action: "passthrough" } : { action: "none" };
  }
  if (s.empty) return key === "enter" && !s.sendOnEnter ? { action: "newline" } : { action: "none" };
  if (s.blocked) return key === "enter" && !s.sendOnEnter ? { action: "newline" } : { action: "none" };
  switch (key) {
    case "enter":
      if (!s.sendOnEnter) return { action: "newline" };
      return { action: "send", whenBusy: busy ? "queue" : "reject" };
    case "ctrl-enter":
      if (s.sendOnEnter) return { action: "send", whenBusy: s.running ? "interrupt" : busy ? "queue" : "reject" };
      return { action: "send", whenBusy: busy ? "queue" : "reject" };
    case "ctrl-shift-enter":
      return { action: "send", whenBusy: s.running ? "interrupt" : busy ? "queue" : "reject" };
    case "button":
      return { action: "send", whenBusy: busy ? "queue" : "reject" };
    case "queue-button":
      return { action: "send", whenBusy: busy ? "queue" : "reject" };
  }
}

/** Maps a keydown to a SendKey (null = not a send key). IME composition never sends. */
export function sendKeyOf(e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing?: boolean }): SendKey | null {
  if (e.key !== "Enter" || e.isComposing || e.altKey) return null;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.shiftKey) return "ctrl-shift-enter";
  if (ctrl) return "ctrl-enter";
  if (e.shiftKey) return "shift-enter";
  return "enter";
}
