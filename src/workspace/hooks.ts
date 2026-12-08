// React hooks for the workspace panes.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useStore } from "../state/createStore";
import { convStore, msgStore } from "../state/stores";
import { ensureMessages } from "../state/actions";
import { pathsExist } from "../core/rust";
import { isTauri } from "../core/tauri";
import type { ChatMessage } from "../core/types";
import { rootKey } from "./paths";
import { gitStore, termStore, wsStore, type GitEntry, type TreeState, type WsUiState } from "./store";
import { sessionChangesFor, type SessionChanges } from "./sessionChanges";
import type { TerminalState } from "./terminalState";

/** workspace folder of a conversation (null for chats without a folder) */
export function useWorkspaceRoot(convId: string | null): string | null {
  return useStore(convStore, (s) => (convId ? s.byId[convId]?.workspace ?? null : null));
}

/** loads the conversation's messages (they are normally loaded already for the active conversation) */
export function useConvMessages(convId: string | null): Readonly<Record<string, ChatMessage>> | undefined {
  useEffect(() => {
    if (convId) void ensureMessages(convId).catch(() => {});
  }, [convId]);
  return useStore(msgStore, (s) => (convId ? s.byConv[convId]?.byId : undefined));
}

export function useSessionChanges(convId: string | null): SessionChanges {
  const byId = useConvMessages(convId);
  return useMemo(() => sessionChangesFor(byId), [byId]);
}

export function useWsUi<S>(selector: (s: WsUiState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(wsStore, selector, equal);
}

const EMPTY_TREE: TreeState = { nodes: {}, expanded: [] };

export function useTree(root: string | null): TreeState {
  const k = root ? rootKey(root) : "";
  const sel = useCallback((s: WsUiState) => (k ? s.trees[k] ?? EMPTY_TREE : EMPTY_TREE), [k]);
  return useStore(wsStore, sel);
}

export function useGit(root: string | null): GitEntry | undefined {
  const k = root ? rootKey(root) : "";
  const sel = useCallback((s: Record<string, GitEntry>) => (k ? s[k] : undefined), [k]);
  return useStore(gitStore, sel);
}

export function useTerminal<S>(selector: (s: TerminalState) => S, equal?: (a: S, b: S) => boolean): S {
  return useStore(termStore, selector, equal);
}

/**
 * Does the folder exist? Checked on mount, when the root changes and on window focus while `active`.
 * null = unknown (still checking, or outside the desktop app).
 */
export function useFolderExists(root: string | null, active: boolean): boolean | null {
  const [state, setState] = useState<{ root: string | null; exists: boolean | null }>({ root, exists: null });
  useEffect(() => {
    if (!root || !isTauri()) return;
    let alive = true;
    const check = () => {
      void pathsExist([root])
        .then((r) => {
          if (alive) setState({ root, exists: r[0] ?? null });
        })
        .catch(() => {
          if (alive) setState({ root, exists: null });
        });
    };
    check();
    if (!active) return () => {
      alive = false;
    };
    window.addEventListener("focus", check);
    return () => {
      alive = false;
      window.removeEventListener("focus", check);
    };
  }, [root, active]);
  return state.root === root ? state.exists : null;
}

/** Calls `fn` on window focus (throttled) while `enabled`. */
export function useOnWindowFocus(fn: () => void, enabled: boolean, minIntervalMs = 2_000): void {
  useEffect(() => {
    if (!enabled) return;
    let last = 0;
    const h = () => {
      const t = Date.now();
      if (t - last < minIntervalMs) return;
      last = t;
      fn();
    };
    window.addEventListener("focus", h);
    return () => window.removeEventListener("focus", h);
  }, [fn, enabled, minIntervalMs]);
}
