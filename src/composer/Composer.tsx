// The composer for one conversation (§2.6). ComposerArea (index) mounts it keyed by the active conversation, so
// local state (text, attachments, modes) resets on switch and drafts are restored from P01.
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { AgentMode, Conversation } from "../core/types";
import { EngineError, engine, hasEngine } from "../core/engine";
import { folderName, shortModelName } from "../core/format";
import { isTauri, call } from "../core/tauri";
import { pathsExist } from "../core/rust";
import { hasTemplateVars, parseTemplate } from "../core/templates";
import { providers, curatedModels, catalogStore, keyStore } from "../providers";
import { useCatalog, useModel, useProviderHasKey } from "../providers/hooks";
import { getPath, loadDraft, saveDraft, setDecisionRubric } from "../state/actions";
import { markPromptUsed } from "../state/library";
import { shallowEqual, useStore } from "../state/createStore";
import { useApprovals, useConversation, useIsEmpty, useRun, useSettings, useUi } from "../state/hooks";
import { libraryStore, mcpStore, settingsStore } from "../state/stores";
import { openSettings, pickModel } from "../state/ui";
import { IconButton } from "../ui/IconButton";
import { Icon } from "../ui/icons";
import { Button } from "../ui/Button";
import { ModelBadge } from "../ui/ModelBadge";
import { useEvent } from "../ui/hooks";
import { fuzzyScore } from "../ui/fuzzy";
import { useCommands, runCommand } from "../ui/registry/commands";
import { toast } from "../ui/registry/toast";
import { composerBus, consumeComposerRequest, type ComposerRequest } from "./bus";
import {
  agentModeOf,
  setAudioReplyMode,
  setAudioVoice,
  setComputer,
  setConnectors,
  setConversationModel,
  setImageMode,
  setImageOption,
  setSpeechParam,
  setVideoParam,
  setWeb,
  toggleConnectorFor,
} from "./actions";
import { audioBlobToPending, filesToPending, pickFolderContext, revokePending } from "./attach";
import { harnessActive } from "./logic/permission";
import {
  COMPARE_MAX_MODELS,
  COMPARE_MIN_MODELS,
  COMPARE_OFF,
  addCompareModel,
  canCompare,
  exitCompare,
  removeCompareModel,
  shouldSubmitCompare,
  submitNormalMessage,
  toggleCompare,
  type CompareState,
} from "./logic/compare";
import { fitHint, modelFit, suggestFit } from "./logic/modelFit";
import { decideSend, sendKeyOf, type WhenBusy } from "./logic/send";
import { buildSlashItems, filterSlashItems, slashNameOf, type SlashItem } from "./logic/slash";
import { applyMention, applySlash, detectTrigger, insertAt, type Trigger } from "./logic/trigger";
import { fillReducer, finishFill, startFill, type FillAction, type FillState } from "./logic/promptFill";
import { isImageMode, readImageOption, K_ASPECT, K_SIZE } from "./logic/imageMode";
import {
  cloneDecisionPreset,
  isAudioReplyMode,
  modalityPlaceholder,
  primaryModalityOf,
  readAudioVoice,
  readSpeechParams,
  readVideoParams,
  supportsAudioReply,
} from "./logic/modality";
import { ModelChip } from "./models/ModelChip";
import { PermissionChip } from "./PermissionChip";
import { PlusMenu } from "./PlusMenu";
import { ThinkChip } from "./ThinkChip";
import { TokensRow, type PendingAttachment } from "./TokensRow";
import { DevMenu, DropOverlay, FolderMissingCard, NoKeyCard, PromptFillBar, SuggestList, type SuggestItem } from "./parts";
import { VoiceControls, VoiceTalkBar, useVoiceTalk } from "./voice";

const DecisionRubric = lazy(() => import("./DecisionRubric"));
const RerankDocs = lazy(() => import("./RerankDocs"));

type ComposerMode =
  | { kind: "normal" }
  /** ↑ in an empty composer: editing the last user message (Save & resend creates a sibling version) */
  | { kind: "edit"; msgId: string }
  /** answering a custom tool call */
  | { kind: "tool"; callId: string; name: string }
  /** Developer: insert as assistant / system without generating */
  | { kind: "role"; role: "assistant" | "system" };

interface SuggestState {
  trigger: Trigger;
  slash?: SlashItem[];
  paths?: string[];
  index: number;
  loading: boolean;
}

const EMPTY_SERVERS: never[] = [];
const MENTION_DEBOUNCE_MS = 60;
const DRAFT_DEBOUNCE_MS = 500;

function engineErrorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function Composer({ convId }: { convId: string }): JSX.Element | null {
  const conv = useConversation(convId);
  if (!conv) return null;
  return <ComposerInner conv={conv} />;
}

function ComposerInner({ conv }: { conv: Conversation }): JSX.Element {
  const convId = conv.id;
  const sendOnEnter = useSettings((s) => s.sendOnEnter);
  const developerMode = useSettings((s) => s.developerMode);
  const servers = useSettings((s) => s.mcpServers ?? EMPTY_SERVERS);
  useSettings((s) => s.defaultAgentMode); // re-render when the default permission changes
  const states = useStore(mcpStore, (s) => s.states);
  const model = useModel(conv.model);
  const ready = useCatalog((s) => s.ready);
  const catalogByRef = useCatalog((s) => s.byRef);
  const providerId = useMemo(() => providers.parseModelRef(conv.model).providerId, [conv.model]);
  const hasKey = useProviderHasKey(providerId);
  const configuredProviders = useSettings((s) => s.providers, shallowEqual);
  const keyState = useStore(keyStore, (s) => s);
  const hasOtherReadyProvider = useMemo(
    () => configuredProviders.some((p) => p.enabled && p.id !== providerId && providers.providerHasKey(p.id) === true),
    [configuredProviders, providerId, keyState],
  );
  const providerLabel = useSettings((s) => s.providers.find((p) => p.id === providerId)?.label ?? providerId);
  const run = useRun(convId);
  const approvals = useApprovals(convId);
  const emptyConv = useIsEmpty(convId);
  const prompts = useStore(libraryStore, (s) => s.prompts);
  const knowledge = useStore(libraryStore, (s) => (conv.projectId ? s.projects[conv.projectId]?.knowledge : undefined));
  const commands = useCommands();
  const focusReq = useUi((s) => s.focusComposer);

  const [text, setText] = useState("");
  const [atts, setAtts] = useState<PendingAttachment[]>([]);
  const [mode, setMode] = useState<ComposerMode>({ kind: "normal" });
  const [suggest, setSuggest] = useState<SuggestState | null>(null);
  const [fill, setFill] = useState<{ state: FillState; title: string } | null>(null);
  const [folderMissing, setFolderMissing] = useState(false);
  const [focused, setFocused] = useState(false);
  const [escHint, setEscHint] = useState(false);
  const [modelSignal, setModelSignal] = useState(0);
  const [connectorsSignal, setConnectorsSignal] = useState(0);
  const [compare, setCompare] = useState<CompareState>(COMPARE_OFF);
  const [rubricOpen, setRubricOpen] = useState(false);
  const [rerankOpen, setRerankOpen] = useState(false);

  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const caretRef = useRef<number | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const attsRef = useRef(atts);
  attsRef.current = atts;
  const compareRef = useRef(compare);
  compareRef.current = compare;
  const dirtyRef = useRef(false);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mentionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mentionSeq = useRef(0);
  const escTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const running = !!run && (run.status === "running" || run.status === "waiting");
  const approvalPending = approvals.length > 0;
  const empty = !text.trim() && atts.length === 0;
  const blocked = folderMissing || hasKey === false;
  const agentMode: AgentMode = agentModeOf(conv);
  const harness = harnessActive(conv, servers);
  const hasImages = atts.some((a) => a.att.kind === "image");
  const canMention = (conv.mode === "workspace" && !!conv.workspace) || !!knowledge?.length;

  /* ───────────── drafts */

  useEffect(() => {
    let alive = true;
    void loadDraft(convId).then((d) => {
      if (alive && d && !dirtyRef.current && !textRef.current) setText(d);
    });
    return () => {
      alive = false;
    };
  }, [convId]);

  const flushDraft = useCallback(() => {
    if (draftTimer.current) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
      if (modeRef.current.kind === "normal") saveDraft(convId, textRef.current);
    }
  }, [convId]);

  const scheduleDraft = (v: string) => {
    if (modeRef.current.kind !== "normal") return;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      draftTimer.current = null;
      saveDraft(convId, v);
    }, DRAFT_DEBOUNCE_MS);
  };

  useEffect(
    () => () => {
      flushDraft();
      if (mentionTimer.current) clearTimeout(mentionTimer.current);
      if (escTimer.current) clearTimeout(escTimer.current);
      revokePending(attsRef.current);
    },
    [flushDraft],
  );

  /* ───────────── caret placement after programmatic text changes */

  useLayoutEffect(() => {
    const c = caretRef.current;
    if (c === null) return;
    caretRef.current = null;
    const ta = taRef.current;
    if (!ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(c, c);
  });

  const setTextAt = (v: string, caret: number) => {
    dirtyRef.current = true;
    caretRef.current = caret;
    setText(v);
    scheduleDraft(v);
  };

  /* ───────────── folder missing (paths_exist on open and window focus) */

  useEffect(() => {
    if (conv.mode !== "workspace" || !conv.workspace || !isTauri()) {
      setFolderMissing(false);
      return;
    }
    const ws = conv.workspace;
    let alive = true;
    const check = () =>
      void pathsExist([ws])
        .then(([ok]) => alive && setFolderMissing(!ok))
        .catch(() => undefined);
    check();
    window.addEventListener("focus", check);
    return () => {
      alive = false;
      window.removeEventListener("focus", check);
    };
  }, [conv.mode, conv.workspace]);

  /* ───────────── focus requests */

  const focus = useCallback(() => taRef.current?.focus({ preventScroll: true }), []);
  const firstFocus = useRef(focusReq);
  useEffect(() => {
    if (focusReq !== firstFocus.current) focus();
  }, [focusReq, focus]);
  useEffect(() => {
    if (typeof document !== "undefined" && (document.activeElement === document.body || document.activeElement === null)) focus();
  }, [focus]);

  /* ───────────── attachments */

  const addFiles = useEvent(async (files: Iterable<File>) => {
    const list = await filesToPending(files, (msg) => toast.show({ text: msg, tone: "warn" }));
    if (list.length) {
      dirtyRef.current = true;
      setAtts((prev) => [...prev, ...list]);
    }
  });

  const removeAttachment = useCallback((id: string) => {
    setAtts((prev) => {
      const gone = prev.filter((a) => a.att.id === id);
      revokePending(gone);
      return prev.filter((a) => a.att.id !== id);
    });
  }, []);

  const addFolderContext = useEvent(async () => {
    try {
      const list = await pickFolderContext((msg) => toast.show({ text: msg, tone: "warn" }));
      if (list.length) setAtts((prev) => [...prev, ...list]);
    } catch (e) {
      toast.show({ text: `Couldn't add folder context: ${engineErrorText(e)}`, tone: "danger" });
    }
  });

  const unsupported = useCallback(
    (a: PendingAttachment) => {
      if (!model || model.caps.source === "default") return false;
      if (a.att.kind === "image") return !model.caps.input.includes("image") && !model.caps.output.includes("decisions");
      if (a.att.kind === "audio") {
        return !model.caps.input.includes("audio") && !model.caps.output.includes("transcription") && !model.caps.output.includes("decisions");
      }
      if (a.att.kind === "video") {
        return !model.caps.input.includes("video") && !model.caps.output.includes("video") && !model.caps.output.includes("decisions");
      }
      return false;
    },
    [model],
  );
  const shownAtts = useMemo(() => atts.map((a) => (unsupported(a) === !!a.unsupported ? a : { ...a, unsupported: unsupported(a) })), [atts, unsupported]);

  /* ───────────── prompt fill / insert */

  const insertSnippet = useEvent((snippet: string) => {
    const ta = taRef.current;
    const cur = textRef.current;
    const s = ta ? ta.selectionStart : cur.length;
    const e = ta ? ta.selectionEnd : cur.length;
    const r = insertAt(cur, s, e, snippet);
    setTextAt(r.text, r.caret);
  });

  const openTemplate = useEvent(async (body: string, templateId: string | null, title: string) => {
    const vars = parseTemplate(body);
    const selection = vars.some((v) => v.builtin === "selection") && typeof window !== "undefined" ? (window.getSelection()?.toString() ?? "") : undefined;
    let clipboard: string | undefined;
    if (vars.some((v) => v.builtin === "clipboard")) {
      try {
        clipboard = await navigator.clipboard.readText();
      } catch {
        clipboard = "";
      }
    }
    const r = startFill(body, { clipboard, selection }, templateId);
    if (templateId) markPromptUsed(templateId);
    if (r.kind === "done") insertSnippet(r.text);
    else setFill({ state: r.state, title });
  });

  const openPromptById = useEvent((id: string) => {
    const t = libraryStore.get().prompts[id];
    if (!t) return;
    void openTemplate(t.body, t.id, t.name);
  });

  const dispatchFill = (a: FillAction) => setFill((f) => (f ? { ...f, state: fillReducer(f.state, a) } : f));
  const submitFill = () => {
    if (!fill) return;
    const out = finishFill(fill.state);
    setFill(null);
    insertSnippet(out);
  };

  /* ───────────── modes */

  const cancelMode = useEvent(() => {
    const m = modeRef.current;
    setMode({ kind: "normal" });
    if (m.kind === "edit") setTextAt("", 0);
    focus();
  });

  const editLast = useEvent((): boolean => {
    const path = getPath(convId);
    for (let i = path.length - 1; i >= 0; i--) {
      const m = path[i];
      if (m.role === "user" && !m.summary && !m.notice) {
        setMode({ kind: "edit", msgId: m.id });
        if (draftTimer.current) clearTimeout(draftTimer.current);
        draftTimer.current = null;
        caretRef.current = m.content.length;
        setText(m.content);
        return true;
      }
    }
    return false;
  });

  const replyTool = useEvent((callId: string, name?: string) => {
    let toolName = name;
    if (!toolName) {
      for (const m of getPath(convId)) for (const tc of m.toolCalls ?? []) if (tc.id === callId) toolName = tc.function.name;
    }
    setMode({ kind: "tool", callId, name: toolName ?? "tool" });
    focus();
  });

  /* ───────────── requests from commands */

  const handleRequest = useEvent((req: ComposerRequest) => {
    switch (req.kind) {
      case "insert":
        if (hasTemplateVars(req.text)) void openTemplate(req.text, null, "Prompt");
        else insertSnippet(req.text);
        break;
      case "replyTool":
        replyTool(req.callId);
        break;
      case "attach":
        fileRef.current?.click();
        break;
      case "modelPopover":
        setModelSignal((n) => n + 1);
        break;
      case "connectors":
        setConnectorsSignal((n) => n + 1);
        break;
      case "focus":
        focus();
        break;
    }
  });

  useEffect(() => {
    const handle = () => {
      const s = composerBus.get();
      if (!s.req || (s.convId && s.convId !== convId)) return;
      const req = s.req;
      consumeComposerRequest(s.seq);
      handleRequest(req);
    };
    handle();
    return composerBus.subscribe(handle);
  }, [convId, handleRequest]);

  /* ───────────── suggestions */

  const projectFiles = useMemo(() => (knowledge ?? []).map((k) => k.name), [knowledge]);

  const updateSuggest = useEvent((value: string, caret: number) => {
    const t = detectTrigger(value, caret, { slash: modeRef.current.kind === "normal", mention: canMention });
    if (!t) {
      mentionSeq.current++;
      if (mentionTimer.current) clearTimeout(mentionTimer.current);
      setSuggest(null);
      return;
    }
    if (t.kind === "slash") {
      const items = filterSlashItems(buildSlashItems(commands, Object.values(prompts), conv.mode), t.query);
      setSuggest({ trigger: t, slash: items, index: 0, loading: false });
      return;
    }
    if (conv.mode === "workspace" && conv.workspace) {
      const root = conv.workspace;
      const seq = ++mentionSeq.current;
      setSuggest((s) => (s && s.trigger.kind === "mention" ? { ...s, trigger: t, loading: true } : { trigger: t, paths: [], index: 0, loading: true }));
      if (mentionTimer.current) clearTimeout(mentionTimer.current);
      mentionTimer.current = setTimeout(() => {
        call<string[]>("list_files_json", { root, query: t.query, limit: 12 })
          .then((paths) => {
            if (seq !== mentionSeq.current) return;
            setSuggest((s) => (s && s.trigger.kind === "mention" ? { ...s, paths, index: 0, loading: false } : s));
          })
          .catch(() => {
            if (seq === mentionSeq.current) setSuggest(null);
          });
      }, MENTION_DEBOUNCE_MS);
      return;
    }
    // Chat with a project: project knowledge file names
    const q = t.query;
    const paths = projectFiles
      .map((n) => ({ n, s: q ? fuzzyScore(q, n) : 0 }))
      .filter((x) => x.s !== null)
      .sort((a, b) => (b.s ?? 0) - (a.s ?? 0))
      .slice(0, 12)
      .map((x) => x.n);
    setSuggest({ trigger: t, paths, index: 0, loading: false });
  });

  const suggestItems: SuggestItem[] = useMemo(() => {
    if (!suggest) return [];
    if (suggest.slash)
      return suggest.slash.map((it) => ({
        key: `${it.kind}:${it.id}`,
        label: it.kind === "command" ? `${it.name}${it.args ? ` ${it.args}` : ""}` : it.name,
        hint: it.hint,
        group: it.group,
        prefix: it.kind === "command" ? "/" : "",
      }));
    return (suggest.paths ?? []).map((p) => ({ key: p, label: p, prefix: "@" }));
  }, [suggest]);

  const pickSuggestion = useEvent((i: number) => {
    const s = suggest;
    if (!s) return;
    const cur = textRef.current;
    if (s.slash) {
      const it = s.slash[i];
      if (!it) return;
      setSuggest(null);
      if (it.kind === "prompt") {
        setTextAt(cur.slice(0, s.trigger.start) + cur.slice(s.trigger.end), s.trigger.start);
        openPromptById(it.id);
        return;
      }
      if (it.args) {
        const r = applySlash(cur, s.trigger, it.name);
        setTextAt(r.text, r.caret);
        return;
      }
      setTextAt("", 0);
      void runSlashText(`/${it.name}`);
      return;
    }
    const path = s.paths?.[i];
    if (!path) return;
    const r = applyMention(cur, s.trigger, path);
    setSuggest(null);
    setTextAt(r.text, r.caret);
    if (path.endsWith("/")) requestAnimationFrame(() => updateSuggest(r.text, r.caret));
  });

  /* ───────────── sending */

  const handleError = useEvent((e: unknown) => {
    if (e instanceof EngineError) {
      switch (e.code) {
        case "unavailable":
          setFolderMissing(true);
          return;
        case "no_key":
          toast.show({ text: `${providerLabel} needs an API key`, tone: "warn", action: { label: "Add key", run: () => openSettings("providers") } });
          return;
        case "busy":
          toast.show({ text: "Still working on the last message. Press Enter to queue.", tone: "warn" });
          return;
        default:
          toast.show({ text: e.message, tone: e.code === "budget" ? "warn" : "danger" });
          return;
      }
    }
    toast.show({ text: `Couldn't send: ${engineErrorText(e)}`, tone: "danger" });
  });

  const runSlashText = useEvent(async (slashText: string): Promise<boolean> => {
    if (hasEngine()) {
      try {
        return await engine().runSlash(convId, slashText);
      } catch (e) {
        handleError(e);
        return true;
      }
    }
    const name = slashNameOf(slashText);
    const def = name ? commands.find((c) => c.slash && c.slash.name.toLowerCase() === name) : undefined;
    if (!def) return false;
    return runCommand(def.id, slashText.replace(/^\s*\/\S+\s*/, ""), { activeConvId: convId });
  });

  const clearComposer = () => {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = null;
    setText("");
    setAtts([]);
    setMode({ kind: "normal" });
    setSuggest(null);
    saveDraft(convId, "");
    dirtyRef.current = true;
  };

  const restore = (t: string, a: PendingAttachment[], m: ComposerMode) => {
    if (textRef.current || attsRef.current.length) {
      revokePending(a);
      return;
    }
    setText(t);
    setAtts(a);
    setMode(m);
    scheduleDraft(t);
  };

  const submit = useEvent(async (whenBusy: WhenBusy) => {
    const raw = textRef.current.replace(/\s+$/, "");
    const pending = attsRef.current;
    const m = modeRef.current;
    const cmp = compareRef.current;
    if (!raw.trim() && !pending.length) return;
    if (!hasEngine()) {
      toast.show({ text: "RouterChat is still starting. Try again in a moment.", tone: "warn" });
      return;
    }
    const eng = engine();
    const attachments = pending.map((p) => p.att);
    clearComposer();
    try {
      if (m.kind === "edit") await eng.editMessage(convId, m.msgId, raw, true);
      else if (m.kind === "tool") await eng.send(convId, { text: raw, role: "tool", toolCallId: m.callId }, { whenBusy });
      else if (m.kind === "role") await eng.send(convId, { text: raw, role: m.role, ...(attachments.length ? { attachments } : {}) }, { whenBusy });
      else {
        if (!attachments.length && slashNameOf(raw.trim()) && (await runSlashText(raw.trim()))) {
          revokePending(pending);
          return;
        }
        await submitNormalMessage(eng, convId, { text: raw, attachments }, cmp, whenBusy);
      }
      revokePending(pending);
    } catch (e) {
      restore(raw, pending, m);
      handleError(e);
    }
  });

  const stop = useEvent(() => {
    if (hasEngine()) engine().stop(convId);
  });

  const generate = useEvent(() => {
    if (!hasEngine()) return;
    engine()
      .continue(convId)
      .catch((e) => handleError(e));
  });

  const sendVoiceText = useEvent(async (voiceText: string) => {
    const clean = voiceText.trim();
    if (!clean) return;
    if (!hasEngine()) {
      toast.show({ text: "RouterChat is still starting. Try again in a moment.", tone: "warn" });
      return;
    }
    try {
      await submitNormalMessage(engine(), convId, { text: clean, attachments: [] }, compareRef.current, running ? "queue" : "reject");
    } catch (e) {
      handleError(e);
    }
  });

  const attachRecordedAudio = useEvent(async (blob: Blob, sendNow: boolean) => {
    try {
      const pending = await audioBlobToPending(blob);
      if (sendNow && hasEngine() && !blocked) {
        const promptText = textRef.current.trim();
        if (promptText) clearComposer();
        await submitNormalMessage(engine(), convId, { text: promptText, attachments: [pending.att] }, compareRef.current, running ? "queue" : "reject");
        return;
      }
      dirtyRef.current = true;
      setAtts((prev) => [...prev, pending]);
      toast.show({ text: "Audio recorded — press Send to transcribe", tone: "ok", durationMs: 2200 });
      focus();
    } catch (e) {
      handleError(e);
    }
  });

  const voiceTalk = useVoiceTalk({
    convId,
    model,
    running,
    currentLeafId: conv.currentLeafId,
    onText: insertSnippet,
    onSendVoice: sendVoiceText,
    onAttachAudio: attachRecordedAudio,
  });

  /* ───────────── keyboard */

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const ne = e.nativeEvent;
    if (ne.isComposing) return;
    if (suggest) {
      const n = suggestItems.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (n) {
          e.preventDefault();
          setSuggest((s) => (s ? { ...s, index: (s.index + (e.key === "ArrowDown" ? 1 : -1) + n) % n } : s));
        }
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.ctrlKey && !e.altKey && !e.shiftKey && n) {
        e.preventDefault();
        pickSuggestion(suggest.index);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        mentionSeq.current++;
        setSuggest(null);
        return;
      }
    }
    if (e.key === "Escape") {
      if (modeRef.current.kind !== "normal") {
        e.preventDefault();
        cancelMode();
        return;
      }
      if (running && !text) {
        setEscHint(true);
        if (escTimer.current) clearTimeout(escTimer.current);
        escTimer.current = setTimeout(() => setEscHint(false), 1200);
      }
      return;
    }
    if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && mode.kind === "normal" && text === "" && atts.length === 0 && !running) {
      if (editLast()) e.preventDefault();
      return;
    }
    const sk = sendKeyOf({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, isComposing: ne.isComposing });
    if (!sk) return;
    const editing = mode.kind !== "normal";
    const d = decideSend(sk, { running: editing ? false : running, approvalPending: editing ? false : approvalPending, empty, sendOnEnter, blocked: mode.kind === "normal" && blocked });
    switch (d.action) {
      case "send":
        e.preventDefault();
        void submit(d.whenBusy);
        return;
      case "none":
        e.preventDefault();
        return;
      case "newline":
      case "passthrough":
        return;
    }
  };

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const v = e.target.value;
    dirtyRef.current = true;
    setText(v);
    scheduleDraft(v);
    updateSuggest(v, e.target.selectionStart);
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  /* ───────────── derived UI */

  const fit = ready ? modelFit(model, { tools: harness, images: hasImages }) : { noTools: false, noVision: false };
  const suggestion = useMemo(() => {
    if (!fit.noTools && !fit.noVision) return undefined;
    const s = settingsStore.get();
    const { byRef, models } = catalogStore.get();
    const curated = curatedModels().map((c) => c.ref);
    return suggestFit(byRef, models, { favorites: s.favorites, recent: s.recentModels, curated, needs: { tools: fit.noTools ? harness : false, images: hasImages }, exclude: conv.model });
  }, [fit.noTools, fit.noVision, harness, hasImages, conv.model]);
  const fitText = fitHint(fit, suggestion, (m) => shortModelName(m.ref, m.name));

  const imageOn = isImageMode(conv.params);
  const imageMode = useMemo(
    () => (imageOn ? { aspect: readImageOption(conv.params, K_ASPECT), size: readImageOption(conv.params, K_SIZE) } : null),
    [imageOn, conv.params],
  );

  const isNativeDecisions = !!model?.caps.output.includes("decisions");
  const isRerank = !!model?.caps.output.includes("rerank");
  const isOpenRouter = providerId === "openrouter";
  const hasRubric = !!conv.decisionRubric && Object.keys(conv.decisionRubric.questions).length > 0;
  const decisionsActive = isNativeDecisions || (isOpenRouter && hasRubric);
  const primaryModality = useMemo(() => primaryModalityOf(model, decisionsActive), [model, decisionsActive]);

  useEffect(() => {
    if (isNativeDecisions) {
      setRubricOpen(true);
      if (!conv.decisionRubric || !Object.keys(conv.decisionRubric.questions).length) {
        setDecisionRubric(convId, cloneDecisionPreset("audio-mix"));
      }
    } else if (!hasRubric) {
      setRubricOpen(false);
    }
  }, [isNativeDecisions, convId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setRerankOpen(isRerank);
  }, [isRerank, conv.model]);

  const speechMode = useMemo(
    () => (primaryModality === "speech" ? readSpeechParams(conv.params) : null),
    [primaryModality, conv.params],
  );
  const videoMode = useMemo(
    () => (primaryModality === "video" ? readVideoParams(conv.params) : null),
    [primaryModality, conv.params],
  );
  const audioReply = useMemo(
    () => (supportsAudioReply(model) ? { enabled: isAudioReplyMode(conv.params), voice: readAudioVoice(conv.params) } : null),
    [model, conv.params],
  );
  const decisionChip = useMemo(() => {
    if (!decisionsActive) return null;
    const count = conv.decisionRubric ? Object.keys(conv.decisionRubric.questions).length : 0;
    const name = conv.decisionRubric?.name || "Rubric";
    return { label: count ? `${name} (${count})` : name, open: rubricOpen, removable: !isNativeDecisions };
  }, [decisionsActive, conv.decisionRubric, rubricOpen, isNativeDecisions]);
  const rerankDocs = conv.rerankDocs ?? [];
  const rerankChip = useMemo(
    () => (isRerank ? { count: rerankDocs.filter((d) => d.trim()).length, open: rerankOpen } : null),
    [isRerank, rerankDocs, rerankOpen],
  );

  const onToolOff = useCallback(
    (which: "web" | "computer" | "connectors" | { connector: string } | "image") => {
      if (which === "web") setWeb(convId, false);
      else if (which === "computer") setComputer(convId, false);
      else if (which === "connectors") setConnectors(convId, []);
      else if (which === "image") setImageMode(convId, false);
      else toggleConnectorFor(convId, which.connector);
    },
    [convId],
  );
  const onImageOption = useCallback((which: "aspect" | "size", v: string | null) => setImageOption(convId, which, v), [convId]);
  const onSpeechOption = useCallback((which: "voice" | "format" | "speed", v: string | number | null) => setSpeechParam(convId, which, v), [convId]);
  const onVideoOption = useCallback((which: "duration" | "resolution" | "aspectRatio", v: string | null) => setVideoParam(convId, which, v), [convId]);
  const onToggleAudioReply = useCallback(() => setAudioReplyMode(convId, !isAudioReplyMode(conv.params)), [convId, conv.params]);
  const onAudioVoice = useCallback((v: string) => setAudioVoice(convId, v), [convId]);
  const onToggleDecisionPanel = useCallback(() => setRubricOpen((o) => !o), []);
  const onDisableDecision = useCallback(() => {
    setDecisionRubric(convId, undefined);
    setRubricOpen(false);
  }, [convId]);
  const onToggleDecisionFromMenu = useCallback(() => {
    if (decisionsActive && !isNativeDecisions) {
      setDecisionRubric(convId, undefined);
      setRubricOpen(false);
    } else {
      if (!conv.decisionRubric || !Object.keys(conv.decisionRubric.questions).length) {
        setDecisionRubric(convId, cloneDecisionPreset("audio-mix"));
      }
      setRubricOpen(true);
    }
  }, [convId, decisionsActive, isNativeDecisions, conv.decisionRubric]);
  const onToggleRerankPanel = useCallback(() => setRerankOpen((o) => !o), []);
  const onAttach = useCallback(() => fileRef.current?.click(), []);

  const compareAllowed = canCompare(conv.mode, harness);
  const onToggleCompare = useCallback(() => {
    setCompare((s) => toggleCompare(s, conv.model));
    focus();
  }, [conv.model, focus]);
  const onAddCompareModel = useEvent(async () => {
    const ref = await pickModel("conversation", { current: conv.model });
    if (!ref) return;
    if (compareRef.current.models.includes(ref)) {
      toast.show({ text: "That model is already in the comparison", tone: "neutral", durationMs: 2000 });
      return;
    }
    setCompare((s) => addCompareModel(s, ref));
    focus();
  });
  const onRemoveCompareModel = useCallback((ref: string) => {
    setCompare((s) => removeCompareModel(s, ref));
  }, []);
  const onExitCompare = useCallback(() => {
    setCompare(exitCompare());
    focus();
  }, [focus]);

  const placeholder =
    mode.kind === "tool"
      ? "Tool result (JSON or text)…"
      : mode.kind === "role"
        ? mode.role === "assistant"
          ? "Assistant message, added without generating…"
          : "System message, added inline…"
        : mode.kind === "edit"
          ? "Edit your message…"
          : shouldSubmitCompare(compare)
            ? `Compare ${compare.models.length} models…`
            : conv.mode === "workspace"
              ? `Ask the agent to do something in ${conv.workspace ? folderName(conv.workspace) : "this folder"}…`
              : modalityPlaceholder(primaryModality, shortModelName(conv.model, model?.name));

  const listId = `cp-suggest-${convId}`;
  const centered = emptyConv && !running;
  const noKey = hasKey === false;
  const lockComposer = noKey && !hasOtherReadyProvider;

  return (
    <div className={`cp-area${centered ? " cp-centered" : ""}`} data-conv-mode={conv.mode}>
      {folderMissing && conv.workspace && <FolderMissingCard path={conv.workspace} />}
      {noKey && (
        <NoKeyCard
          providerLabel={providerLabel}
          hasOtherReady={hasOtherReadyProvider}
          modelChip={lockComposer ? <ModelChip convId={convId} purpose="conversation" openSignal={modelSignal} /> : undefined}
          onSwitchModel={!lockComposer ? () => setModelSignal((n) => n + 1) : undefined}
        />
      )}
      {!lockComposer && <VoiceTalkBar voiceTalk={voiceTalk} />}
      {!lockComposer && (
        <div
          className={`cp-box${focused ? " is-focused" : ""}${mode.kind !== "normal" ? ` is-${mode.kind}` : ""}${compare.active ? " is-compare" : ""}`}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              e.preventDefault();
              focus();
            }
          }}
        >
          {mode.kind !== "normal" && (
            <div className="cp-banner" role="status">
              <Icon name={mode.kind === "edit" ? "edit" : mode.kind === "tool" ? "reply" : "bot"} size={14} />
              <span className="cp-banner-text">
                {mode.kind === "edit"
                  ? "Editing message · Esc to cancel"
                  : mode.kind === "tool"
                    ? `Responding to ${mode.name} · Esc to cancel`
                    : `Inserting as ${mode.role} · Esc to cancel`}
              </span>
              <IconButton icon="x" label="Cancel" size="xs" onClick={cancelMode} />
            </div>
          )}
          {fill && (
            <PromptFillBar
              state={fill.state}
              title={fill.title}
              onSet={(index, value) => dispatchFill({ type: "set", index, value })}
              onFocusField={(index) => dispatchFill({ type: "focus", index })}
              onNext={() => dispatchFill({ type: "next" })}
              onPrev={() => dispatchFill({ type: "prev" })}
              onSubmit={submitFill}
              onCancel={() => {
                setFill(null);
                focus();
              }}
            />
          )}
          {compare.active && (
            <div className="cp-compare" role="region" aria-label="Compare models">
              <Icon name="split" size={14} className="cp-compare-icon" />
              <div className="cp-compare-chips">
                {compare.models.map((ref) => {
                  const info = catalogByRef[ref];
                  const label = shortModelName(ref, info?.name);
                  return (
                    <span key={ref} className="cp-compare-chip" title={info?.name ?? ref}>
                      <ModelBadge providerId={info?.providerId ?? ref.split(":")[0]} size={16} />
                      <span className="cp-compare-name">{label}</span>
                      <button
                        type="button"
                        className="cp-att-x"
                        aria-label={`Remove ${label}`}
                        onClick={() => onRemoveCompareModel(ref)}
                      >
                        <Icon name="x" size={12} />
                      </button>
                    </span>
                  );
                })}
                {compare.models.length < COMPARE_MAX_MODELS && (
                  <button
                    type="button"
                    className="cp-mini-chip cp-compare-add"
                    onClick={() => void onAddCompareModel()}
                  >
                    <Icon name="plus" size={12} /> Add model
                  </button>
                )}
                {compare.models.length < COMPARE_MIN_MODELS && (
                  <span className="cp-compare-hint">Add 1 more model to compare</span>
                )}
              </div>
              <IconButton icon="x" size="xs" label="Exit compare mode" onClick={onExitCompare} />
            </div>
          )}
          {decisionsActive && rubricOpen && (
            <Suspense fallback={null}>
              <DecisionRubric
                convId={convId}
                rubric={conv.decisionRubric}
                isNativeDecisions={isNativeDecisions}
                onCollapse={() => setRubricOpen(false)}
              />
            </Suspense>
          )}
          {isRerank && rerankOpen && (
            <Suspense fallback={null}>
              <RerankDocs
                convId={convId}
                docs={rerankDocs}
                onCollapse={() => setRerankOpen(false)}
              />
            </Suspense>
          )}
          <TokensRow
            attachments={shownAtts}
            onRemoveAttachment={removeAttachment}
            tools={conv.tools}
            servers={servers}
            states={states}
            planning={agentMode === "plan" && harness}
            imageMode={imageMode}
            speechMode={speechMode}
            videoMode={videoMode}
            audioReply={audioReply}
            decisionChip={decisionChip}
            rerankChip={rerankChip}
            onToolOff={onToolOff}
            onImageOption={onImageOption}
            onSpeechOption={onSpeechOption}
            onVideoOption={onVideoOption}
            onToggleAudioReply={onToggleAudioReply}
            onAudioVoice={onAudioVoice}
            onToggleDecision={onToggleDecisionPanel}
            onDisableDecision={onDisableDecision}
            onToggleRerank={onToggleRerankPanel}
          />
          {suggest && (
            <SuggestList
              id={listId}
              title={suggest.slash ? "Commands" : "Files"}
              items={suggestItems}
              index={suggest.index}
              query={suggest.trigger.query}
              loading={suggest.loading}
              onPick={pickSuggestion}
              onHover={(i) => setSuggest((s) => (s ? { ...s, index: i } : s))}
            />
          )}
          <textarea
            ref={taRef}
            className="cp-input"
            value={text}
            rows={1}
            placeholder={placeholder}
            aria-label="Message"
            aria-autocomplete={canMention ? "list" : undefined}
            aria-controls={suggest ? listId : undefined}
            aria-activedescendant={suggest && suggestItems.length ? `${listId}-${suggest.index}` : undefined}
            data-rc-focus="composer"
            data-empty={text.length === 0 && atts.length === 0 ? "true" : "false"}
            spellCheck
            onChange={onChange}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              flushDraft();
              setTimeout(() => {
                if (document.activeElement !== taRef.current) setSuggest(null);
              }, 120);
            }}
            onSelect={(e) => {
              if (suggest) updateSuggest(e.currentTarget.value, e.currentTarget.selectionStart);
            }}
          />
          {fitText && (
            <div className="cp-fit" role="note">
              <Icon name="warning" size={12} />
              <span>{fitText.split(" · ")[0]}</span>
              {suggestion && (
                <button type="button" className="cp-link" onClick={() => setConversationModel(convId, suggestion.ref)}>
                  Switch to {shortModelName(suggestion.ref, suggestion.name)}
                </button>
              )}
            </div>
          )}
          <div className="cp-bar">
            <PlusMenu
              conv={conv}
              model={model}
              servers={servers}
              onAttach={onAttach}
              onFolderContext={addFolderContext}
              onPromptPicked={openPromptById}
              connectorsSignal={connectorsSignal}
              compareActive={compare.active}
              canCompare={compareAllowed}
              onToggleCompare={onToggleCompare}
              canToggleDecision={isOpenRouter && !isNativeDecisions}
              decisionActive={decisionsActive}
              onToggleDecision={onToggleDecisionFromMenu}
            />
            {harness && <PermissionChip convId={convId} mode={agentMode} />}
            <ModelChip convId={convId} purpose="conversation" hasImages={hasImages} openSignal={modelSignal} />
            {ready && model?.caps.reasoning && <ThinkChip convId={convId} caps={model.caps.reasoning} params={conv.params} />}
            <span className="cp-grow" />
            {developerMode && <DevMenu convId={convId} disabled={running} onRole={(role) => setMode({ kind: "role", role })} onReplyTool={replyTool} onGenerate={generate} />}
            <VoiceControls voiceTalk={voiceTalk} />
            {running ? (
              <>
                {approvalPending && <span className="cp-waiting">Waiting for approval…</span>}
                {!empty && (
                  <Button size="sm" variant="secondary" onClick={() => void submit("queue")} title="Send after this turn (Enter)">
                    Queue ↵
                  </Button>
                )}
                {empty && !approvalPending && <span className="cp-esc-hint">{escHint ? "Press Esc again to stop" : "Esc twice to stop"}</span>}
                <IconButton icon="stop" label="Stop" size="sm" className="cp-stop" onClick={stop} kbd="Ctrl+." />
              </>
            ) : (
              <IconButton
                icon="send"
                label={
                  mode.kind === "edit"
                    ? "Save & resend"
                    : shouldSubmitCompare(compare)
                      ? `Compare ${compare.models.length} models`
                      : sendOnEnter
                        ? "Send (Enter)"
                        : "Send (Ctrl+Enter)"
                }
                size="sm"
                className="cp-send"
                disabled={empty || (mode.kind === "normal" && blocked)}
                onClick={() => void submit("reject")}
              />
            )}
          </div>
        </div>
      )}
      <div className={`cp-hint${focused && text === "" && atts.length === 0 && mode.kind === "normal" && !fill && !lockComposer ? " is-on" : ""}`} aria-hidden="true">
        {canMention ? "@ files · " : ""}/ commands · ↑ edit last
      </div>
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void addFiles(Array.from(e.target.files));
          e.target.value = "";
          focus();
        }}
      />
      <DropOverlay enabled={!lockComposer} onFiles={(files) => void addFiles(files)} />
    </div>
  );
}
