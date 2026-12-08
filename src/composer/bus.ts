// Requests from commands (keyboard, palette, other packages via runCommand) to the mounted composer.
// A request waits until a composer handles it (e.g. "composer.insert" while a page is open).
import { createStore } from "../state/createStore";

export type ComposerRequest =
  | { kind: "insert"; text: string }
  | { kind: "replyTool"; callId: string }
  | { kind: "attach" }
  | { kind: "modelPopover" }
  | { kind: "connectors" }
  | { kind: "focus" };

export interface ComposerBusState {
  seq: number;
  /** the conversation the request is for (null = whichever composer is mounted) */
  convId: string | null;
  req: ComposerRequest | null;
}

export const composerBus = createStore<ComposerBusState>({ seq: 0, convId: null, req: null });

export function requestComposer(req: ComposerRequest, convId: string | null = null): void {
  composerBus.set((s) => ({ seq: s.seq + 1, convId, req }));
}

/** Marks the current request handled (only when it is still `seq`). */
export function consumeComposerRequest(seq: number): void {
  composerBus.set((s) => (s.seq === seq && s.req ? { ...s, req: null } : s));
}

/* ───────────── session-only composer memory */

/** Full access was explained for these chats / workspaces in this session (§2.6). */
export const fullAccessConfirmed = new Set<string>();
