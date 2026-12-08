// "Unseen activity" dot on the inspector toggle (§2.2 item 9): a pane badge changed while the inspector was closed.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { getPanes, type PaneDef } from "../ui/registry/panes";

function signature(panes: readonly PaneDef[], convId: string | null): string {
  let s = "";
  for (const p of panes) {
    if (!p.badge) continue;
    let v: string | number | null = null;
    try {
      v = p.badge(convId);
    } catch {
      v = null;
    }
    s += `${p.id}=${v ?? ""};`;
  }
  return s;
}

export function useUnseenPaneActivity(mode: "chat" | "workspace", convId: string | null, inspectorOpen: boolean): boolean {
  const subscribe = useCallback(
    (fn: () => void) => {
      const uns = getPanes(mode)
        .filter((p) => p.subscribe)
        .map((p) => (p.subscribe as (f: () => void) => () => void)(fn));
      return () => uns.forEach((u) => u());
    },
    [mode],
  );
  const get = useCallback(() => signature(getPanes(mode), convId), [mode, convId]);
  const sig = useSyncExternalStore(subscribe, get, get);
  const seen = useRef<{ key: string; sig: string } | null>(null);
  const key = `${mode}|${convId ?? ""}`;
  // switching conversation/mode or having the inspector open marks everything as seen
  if (!seen.current || seen.current.key !== key || inspectorOpen) seen.current = { key, sig };
  useEffect(() => {
    if (inspectorOpen) seen.current = { key, sig };
  }, [inspectorOpen, key, sig]);
  return seen.current.sig !== sig;
}
