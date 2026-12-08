// Shared hook over engine().contextBreakdown(convId) for Tune's inherited list and Info ▸ Context.
// Refreshes when the pane is active and: the conversation's prompt-relevant fields change, the library / settings /
// connectors change, or the engine reports message:done / turn:end for this conversation. Debounced; cached per conv.
import { useCallback, useEffect, useRef, useState } from "react";
import { engine, hasEngine, type ContextBreakdown } from "../core/engine";
import type { Conversation, Settings } from "../core/types";
import { convStore, libraryStore, mcpStore, settingsStore } from "../state/stores";

const cache = new Map<string, ContextBreakdown>();
const MAX_CACHE = 20;

function remember(convId: string, b: ContextBreakdown): void {
  cache.delete(convId);
  cache.set(convId, b);
  while (cache.size > MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
}

/** Conversation fields that change the assembled system prompt, tools or message tokens. */
export function convPromptKey(c: Conversation | undefined): string {
  if (!c) return "";
  return [
    c.model, c.mode, c.workspace ?? "", c.projectId ?? "", c.assistantId ?? "", c.agentMode ?? "", c.systemPrompt,
    JSON.stringify(c.tools), c.messageCount, c.currentLeafId ?? "", c.todos?.length ?? 0, c.plan?.status ?? "",
  ].join("\u0001");
}

function settingsKey(s: Settings): unknown[] {
  return [s.agentInstructions, s.loadProjectInstructions, s.workspaces, s.memoryEnabled, s.computer, s.mcpServers, s.providers];
}

function sameList(a: unknown[], b: unknown[]): boolean {
  return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
}

export interface ContextBreakdownState {
  data: ContextBreakdown | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export function useContextBreakdown(convId: string | null, active: boolean): ContextBreakdownState {
  const [data, setData] = useState<ContextBreakdown | null>(() => (convId ? cache.get(convId) ?? null : null));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;

  const load = useCallback(() => {
    if (!convId) return;
    if (!hasEngine()) {
      setError(null);
      setLoading(false);
      return;
    }
    const req = ++reqRef.current;
    staleRef.current = false;
    setLoading(true);
    engine()
      .contextBreakdown(convId)
      .then((b) => {
        if (req !== reqRef.current) return;
        remember(convId, b);
        setData(b);
        setError(null);
      })
      .catch((e: unknown) => {
        if (req !== reqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (req === reqRef.current) setLoading(false);
      });
  }, [convId]);

  const schedule = useCallback(
    (delay = 300) => {
      if (!activeRef.current) {
        staleRef.current = true;
        return;
      }
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        load();
      }, delay);
    },
    [load],
  );

  // conversation switch: show the cached value at once, then refresh
  useEffect(() => {
    reqRef.current++;
    setData(convId ? cache.get(convId) ?? null : null);
    setError(null);
    setLoading(false);
    staleRef.current = true;
  }, [convId]);

  // becoming active (or switching conversation while active) refreshes when stale
  useEffect(() => {
    if (active && convId && staleRef.current) schedule(0);
  }, [active, convId, schedule]);

  // store-driven invalidation
  useEffect(() => {
    if (!convId) return;
    let convKey = convPromptKey(convStore.get().byId[convId]);
    let lib = libraryStore.get();
    let sk = settingsKey(settingsStore.get());
    let mcp = mcpStore.get();
    const offs = [
      convStore.subscribe(() => {
        const k = convPromptKey(convStore.get().byId[convId]);
        if (k !== convKey) {
          convKey = k;
          schedule();
        }
      }),
      libraryStore.subscribe(() => {
        const l = libraryStore.get();
        if (l.projects !== lib.projects || l.assistants !== lib.assistants || l.memory !== lib.memory) schedule();
        lib = l;
      }),
      settingsStore.subscribe(() => {
        const k = settingsKey(settingsStore.get());
        if (!sameList(k, sk)) {
          sk = k;
          schedule();
        }
      }),
      mcpStore.subscribe(() => {
        const m = mcpStore.get();
        if (m !== mcp) {
          mcp = m;
          schedule(800);
        }
      }),
    ];
    let offEngine: (() => void) | null = null;
    if (hasEngine()) {
      offEngine = engine().on((e) => {
        if ((e.type === "message:done" || e.type === "turn:end") && e.convId === convId) schedule(150);
      });
    }
    return () => {
      for (const o of offs) o();
      offEngine?.();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [convId, schedule]);

  const refresh = useCallback(() => load(), [load]);
  return { data: convId ? data : null, loading, error, refresh };
}
