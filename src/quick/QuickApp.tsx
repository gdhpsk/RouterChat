/**
 * Quick-ask window UI (SPEC §2.16). Talks to the main window only through `quick:*` events (the quick window
 * has no app-command permissions); hides itself with `getCurrentWindow().hide()`.
 * Must not import src/state or P10: it is a separate, small bundle.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ModelRef } from "../core/types";
import { emitTo, isTauri, listen } from "../core/tauri";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { Select, type SelectOption } from "../ui/Select";
import { SimpleMarkdown } from "../ui/SimpleMarkdown";
import { Spinner } from "../ui/Spinner";
import { TextArea } from "../ui/TextArea";
import { layerStack } from "../ui/registry/layerStack";
import {
  QUICK_ASK,
  QUICK_DELTA,
  QUICK_DONE,
  QUICK_HELLO,
  QUICK_OPEN,
  QUICK_STATE,
  QUICK_STOP,
  modelLabel,
  type QuickAskPayload,
  type QuickDeltaPayload,
  type QuickDonePayload,
  type QuickOpenPayload,
  type QuickStatePayload,
  type QuickStopPayload,
} from "./protocol";
import { initialQuickState, quoteClipboardText, reduceQuick, type QuickState } from "./state";

const MODEL_KEY = "routerchat.quick.model";

function readStoredModel(): string | null {
  try {
    return localStorage.getItem(MODEL_KEY);
  } catch {
    return null;
  }
}

function hideWindow(): void {
  if (isTauri()) void getCurrentWindow().hide().catch(() => {});
}

export function QuickApp(p: { sendOnEnter: boolean }): JSX.Element {
  const [models, setModels] = useState<{ list: ModelRef[]; labels: Record<string, string>; fallback: ModelRef | null }>({
    list: [],
    labels: {},
    fallback: null,
  });
  const [model, setModel] = useState<ModelRef | null>(() => readStoredModel());
  const [text, setText] = useState("");
  const [state, setState] = useState<QuickState>(initialQuickState);
  const [clipNotice, setClipNotice] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const dismissedConvRef = useRef<string | null>(null);
  const clipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const flashClipNotice = useCallback((msg: string) => {
    setClipNotice(msg);
    if (clipTimerRef.current) clearTimeout(clipTimerRef.current);
    clipTimerRef.current = setTimeout(() => {
      clipTimerRef.current = null;
      setClipNotice(null);
    }, 2500);
  }, []);

  useEffect(() => {
    return () => {
      if (clipTimerRef.current) clearTimeout(clipTimerRef.current);
    };
  }, []);

  // events from the main window
  useEffect(() => {
    const offs = [
      listen<QuickStatePayload>(QUICK_STATE, (s) => {
        if (!s || !Array.isArray(s.models)) return;
        setModels({ list: s.models, labels: s.labels ?? {}, fallback: s.model ?? null });
      }),
      listen<QuickDeltaPayload>(QUICK_DELTA, (d) => {
        if (d?.convId && d.convId === dismissedConvRef.current) return;
        setState((st) => reduceQuick(st, { type: "delta", payload: d }));
      }),
      listen<QuickDonePayload>(QUICK_DONE, (d) => {
        if (d?.convId && d.convId === dismissedConvRef.current) return;
        setState((st) => reduceQuick(st, { type: "done", payload: d }));
      }),
    ];
    // ask for the model list (and any answer still streaming) once the listeners are in place
    void Promise.all(offs).then(() => emitTo("main", QUICK_HELLO, {}).catch(() => {}));
    return () => {
      for (const o of offs) void o.then((off) => off()).catch(() => {});
    };
  }, []);

  // Esc hides (unless a popover/menu is open: Esc closes that first); refocus the input when shown again
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || layerStack.isAnyOpen()) return;
      e.preventDefault();
      hideWindow();
    };
    const onFocus = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.select();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("focus", onFocus);
    inputRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // keep the newest text in view while streaming, unless the user scrolled up
  useLayoutEffect(() => {
    const el = answerRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [state.answer, state.turns.length, state.question]);

  const effectiveModel: ModelRef | null = useMemo(() => {
    if (model && models.list.includes(model)) return model;
    return models.fallback ?? models.list[0] ?? null;
  }, [model, models]);

  const options: SelectOption<string>[] = useMemo(
    () => models.list.map((m) => ({ value: m, label: modelLabel(m, models.labels), hint: m === models.fallback ? "Default" : undefined })),
    [models],
  );

  const pickModel = (m: string) => {
    setModel(m);
    try {
      localStorage.setItem(MODEL_KEY, m);
    } catch {
      /* private mode */
    }
  };

  const busy = state.phase === "waiting" || state.phase === "streaming";

  const send = useCallback(() => {
    const q = text.trim();
    const cur = stateRef.current;
    if (!q || cur.phase === "waiting" || cur.phase === "streaming") return;
    const convId = cur.convId;
    dismissedConvRef.current = null;
    const payload: QuickAskPayload = {
      text: q,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(convId ? { convId } : {}),
    };
    setState((st) => reduceQuick(st, { type: "ask", question: q, convId }));
    setText("");
    stick.current = true;
    emitTo("main", QUICK_ASK, payload).catch((e: unknown) =>
      setState((st) => reduceQuick(st, { type: "done", payload: { convId: convId ?? "", error: e instanceof Error ? e.message : String(e) } })),
    );
  }, [text, effectiveModel]);

  const stop = useCallback(() => {
    const cur = stateRef.current;
    if (cur.phase !== "waiting" && cur.phase !== "streaming") return;
    const payload: QuickStopPayload = cur.convId ? { convId: cur.convId } : {};
    void emitTo("main", QUICK_STOP, payload).catch(() => {});
  }, []);

  const newThread = useCallback(() => {
    const cur = stateRef.current;
    if (cur.convId) {
      dismissedConvRef.current = cur.convId;
      if (cur.phase === "waiting" || cur.phase === "streaming") {
        const payload: QuickStopPayload = { convId: cur.convId };
        void emitTo("main", QUICK_STOP, payload).catch(() => {});
      }
    }
    setState((st) => reduceQuick(st, { type: "reset" }));
    setClipNotice(null);
    inputRef.current?.focus();
  }, []);

  const pasteClipboard = useCallback(async () => {
    try {
      const reader = navigator.clipboard?.readText;
      if (typeof reader !== "function") {
        flashClipNotice("Clipboard unavailable");
        return;
      }
      const clip = await navigator.clipboard.readText();
      if (!clip.trim()) {
        flashClipNotice("Clipboard is empty");
        return;
      }
      setText((prev) => quoteClipboardText(prev, clip));
      inputRef.current?.focus();
    } catch {
      flashClipNotice("Couldn't read clipboard");
    }
  }, [flashClipNotice]);

  const openInApp = useCallback(() => {
    const convId = stateRef.current.convId;
    if (!convId) return;
    const payload: QuickOpenPayload = { convId };
    void emitTo("main", QUICK_OPEN, payload).catch(() => {});
    hideWindow();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    const wantsSend = p.sendOnEnter ? !e.shiftKey && !e.ctrlKey : e.ctrlKey;
    if (wantsSend) {
      e.preventDefault();
      send();
    }
  };

  const hasThread = state.phase !== "idle" || !!state.convId || state.turns.length > 0;

  return (
    <div className="qk-root">
      <header className="qk-head" data-tauri-drag-region>
        <div className="qk-model">
          {options.length > 0 && effectiveModel ? (
            <Select ariaLabel="Model" size="sm" value={effectiveModel} options={options} onChange={pickModel} />
          ) : (
            <span className="qk-muted" data-tauri-drag-region>
              Quick ask
            </span>
          )}
        </div>
        <div className="qk-drag" data-tauri-drag-region />
        <Button variant="ghost" size="sm" icon="plus" disabled={!hasThread} onClick={newThread} title="Start a new quick ask thread">
          New
        </Button>
        <IconButton icon="external" label="Open in app" size="sm" disabled={!state.convId} onClick={openInApp} />
        <IconButton icon="x" label="Close" kbd="Esc" size="sm" onClick={hideWindow} />
      </header>

      <div className="qk-input">
        <TextArea
          ref={inputRef}
          className="qk-textarea"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={state.convId ? "Ask a follow-up…" : "Ask anything…"}
          aria-label={state.convId ? "Ask a follow-up" : "Ask anything"}
          autoGrow
          maxHeight="30vh"
          rows={1}
          spellCheck
        />
        <div className="qk-input-actions">
          <IconButton icon="paperclip" label="Paste clipboard" size="sm" onClick={() => void pasteClipboard()} />
          {busy ? (
            <Button variant="secondary" size="sm" icon="stop" onClick={stop}>
              Stop
            </Button>
          ) : (
            <IconButton icon="send" label="Send" size="sm" disabled={!text.trim()} onClick={send} />
          )}
        </div>
      </div>

      <div
        className="qk-answer"
        ref={answerRef}
        aria-live="polite"
        aria-busy={busy}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {state.turns.map((turn, idx) => (
          <div key={idx} className="qk-turn">
            {turn.question && <p className="qk-question">{turn.question}</p>}
            {turn.answer && <SimpleMarkdown className="qk-markdown" text={turn.answer} />}
          </div>
        ))}
        {state.question && <p className="qk-question">{state.question}</p>}
        {state.phase === "waiting" && !state.answer && (
          <div className="qk-status">
            <Spinner size={14} /> Thinking…
          </div>
        )}
        {state.answer && <SimpleMarkdown className="qk-markdown" text={state.answer} />}
        {state.error && (
          <div className="qk-error" role="alert">
            <Icon name="error" size={14} /> <span>{state.error}</span>
          </div>
        )}
        {state.phase === "idle" && state.turns.length === 0 && (
          <p className="qk-hint">
            {p.sendOnEnter ? "Enter to send · Shift+Enter for a new line" : "Ctrl+Enter to send"} · Esc to close
          </p>
        )}
      </div>

      <footer className="qk-foot">
        <span className="qk-muted">
          {clipNotice ?? (busy ? "Answering…" : state.convId ? "Follow up below or open in RouterChat" : "")}
        </span>
        <Button variant="ghost" size="sm" iconRight="external" disabled={!state.convId} onClick={openInApp}>
          Open in app
        </Button>
      </footer>
    </div>
  );
}
