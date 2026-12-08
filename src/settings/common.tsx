// Small shared pieces for the settings sections (P12). Only imported by lazy section chunks.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ModelPurpose, ModelRef } from "../core/types";
import { shortModelName } from "../core/format";
import { pickModel } from "../state/ui";
import { Button } from "../ui/Button";
import { Slot } from "../ui/registry/slots";
import { toast } from "../ui/registry/toastStore";

export function SectionHeader(p: { title: string; description?: ReactNode; actions?: ReactNode }): JSX.Element {
  return (
    <header className="st-head">
      <div className="st-head-text">
        <h1 className="st-title">{p.title}</h1>
        {p.description && <p className="st-desc">{p.description}</p>}
      </div>
      {p.actions && <div className="st-head-actions">{p.actions}</div>}
    </header>
  );
}

/** Fallback when no `model-chip` slot is registered (P11): a button that opens the full picker. */
function ModelButton(p: { purpose: ModelPurpose; value: ModelRef | null; onChange: (ref: ModelRef | null) => void; allowNone?: boolean }): JSX.Element {
  return (
    <span className="st-inline">
      <Button
        size="sm"
        iconRight="chevron-down"
        onClick={() => {
          void pickModel(p.purpose, p.value ? { current: p.value } : undefined).then((ref) => {
            if (ref) p.onChange(ref);
          });
        }}
      >
        {p.value ? shortModelName(p.value) : p.allowNone ? "Same as chat" : "Choose a model"}
      </Button>
      {p.allowNone && p.value && (
        <Button size="sm" variant="ghost" onClick={() => p.onChange(null)}>
          Use chat model
        </Button>
      )}
    </span>
  );
}

/** Model chooser rendered through P11's `model-chip` slot (controlled), with a plain picker button as fallback. */
export function ModelField(p: { purpose: ModelPurpose; value: ModelRef | null; onChange: (ref: ModelRef | null) => void; allowNone?: boolean }): JSX.Element {
  return (
    <Slot
      id="model-chip"
      props={{ convId: null, purpose: p.purpose, value: p.value, onChange: p.onChange, allowNone: p.allowNone }}
      fallback={<ModelButton {...p} />}
    />
  );
}

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 KB";
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  if (i === 0) return `${Math.round(v).toLocaleString()} bytes`;
  return `${v.toLocaleString(undefined, { maximumFractionDigits: v >= 100 ? 0 : 1 })} ${units[i]}`;
}

export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Opens a folder in Explorer (opener plugin); shows a toast when it fails. */
export async function openFolder(path: string): Promise<void> {
  try {
    const { openPath } = await import("@tauri-apps/plugin-opener");
    await openPath(path);
  } catch (e) {
    toast.show({ text: `Couldn't open ${path}: ${errText(e)}`, tone: "danger" });
  }
}

/** Joins Windows-style paths without doubling separators. */
export function joinPath(dir: string, name: string): string {
  const sep = dir.includes("/") && !dir.includes("\\") ? "/" : "\\";
  return dir.replace(/[\\/]+$/, "") + sep + name;
}

export interface AsyncState<T> {
  status: "loading" | "ready" | "error";
  data?: T;
  error?: string;
  reload: () => void;
}

/** Runs `fn` on mount (and on reload); ignores results after unmount or a newer reload. */
export function useAsync<T>(fn: () => Promise<T>, deps: readonly unknown[] = []): AsyncState<T> {
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; data?: T; error?: string }>({ status: "loading" });
  const [nonce, setNonce] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, status: "loading" }));
    fnRef.current().then(
      (data) => live && setState({ status: "ready", data }),
      (e) => live && setState({ status: "error", error: errText(e) }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce, ...deps]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

/**
 * Text edited locally and committed to settings after a pause (and on blur), so typing in long fields doesn't write the
 * settings object on every keystroke. External changes replace the draft while the field isn't focused.
 */
export function useDraftText(value: string, commit: (v: string) => void, delayMs = 400): { value: string; onChange: (v: string) => void; onBlur: () => void } {
  const [draft, setDraft] = useState(value);
  const draftRef = useRef(value);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    if (!dirty.current) {
      draftRef.current = value;
      setDraft(value);
    }
  }, [value]);
  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (dirty.current) {
      dirty.current = false;
      commitRef.current(draftRef.current);
    }
  }, []);
  useEffect(() => () => flush(), [flush]);
  return {
    value: draft,
    onChange: (v: string) => {
      dirty.current = true;
      draftRef.current = v;
      setDraft(v);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, delayMs);
    },
    onBlur: flush,
  };
}
