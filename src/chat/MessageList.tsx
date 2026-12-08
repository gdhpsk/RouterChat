// Message list of one conversation: turn grouping → VirtualList (dynamic heights, stick-to-bottom), "Jump to
// latest ↓" pill, search-jump flash, find-in-chat navigation, version pager data, perf marks.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, Conversation } from "../core/types";
import { childIndex } from "../core/tree";
import { useStore } from "../state/createStore";
import { usePath, useUi } from "../state/hooks";
import { msgStore } from "../state/stores";
import { ErrorBoundary, Icon, isNearBottom, VirtualList, type VirtualListHandle } from "../ui";
import { applyFindHighlights, clearFindHighlights, hitElement, revealRange } from "./find/domHighlight";
import { findInPath, type FindHit } from "./model/findInPath";
import { groupTurns, type ChatItem, type ChatModel } from "./model/groupTurns";
import { perfMark } from "./perf/perf";
import { AssistantMessage } from "./rows/AssistantMessage";
import { CompareGroup } from "./rows/CompareGroup";
import { ChangesFooter, NoticeRow, TurnGroup } from "./rows/TurnGroup";
import { UserMessage } from "./rows/UserMessage";
import { SummaryRow, SystemRow } from "./rows/misc";
import { findStore, reasoningOpenStore, setActiveList, setFoldOpen, setGroupOpen, siblingStore, useFind } from "./state";

const FLASH_MS = 1200;

function estimate(item: ChatItem): number {
  switch (item.kind) {
    case "user":
      return 56 + Math.ceil(item.msg.content.length / 70) * 22 + (item.msg.attachments?.length ? 96 : 0);
    case "assistant": {
      const m = item.msg;
      return 64 + Math.ceil((m.content?.length ?? 0) / 90) * 24 + (m.images?.length ? 240 : 0) + (m.content.includes("```") ? 60 : 0);
    }
    case "compare": {
      const maxLen = item.messages.reduce((n, m) => Math.max(n, m.content?.length ?? 0), 0);
      return 120 + Math.ceil(maxLen / 60) * 24;
    }
    case "group":
      return 44;
    case "changes":
      return 44;
    case "summary":
      return 48;
    default:
      return 36;
  }
}

/** Version-pager labels ("2/3") for path messages whose parent has several children. */
function useSiblingLabels(byId: Record<string, ChatMessage> | undefined, path: ChatMessage[]): void {
  useEffect(() => {
    if (!byId) return;
    const kids = childIndex(byId);
    const next: Record<string, string> = {};
    for (const m of path) {
      const sibs = kids.get(m.parentId ?? "");
      if (sibs && sibs.length > 1) {
        const i = sibs.findIndex((x) => x.id === m.id);
        if (i >= 0) next[m.id] = `${i + 1}/${sibs.length}`;
      }
    }
    siblingStore.set((prev) => {
      const keys = Object.keys(next);
      if (keys.length === Object.keys(prev).length && keys.every((k) => prev[k] === next[k])) return prev;
      return next;
    });
  }, [byId, path]);
}

/** call id of a tool-title hit */
function callIdOf(path: ChatMessage[], hit: FindHit): string | undefined {
  return hit.field === "tool" ? path[hit.msgIndex]?.toolCalls?.[hit.part]?.id : undefined;
}

/** Opens the group / fold that contains a message (and a tool call) so a hit becomes visible. */
function revealInGroups(model: ChatModel, msgId: string, callId?: string): void {
  const key = model.groupOfMsg.get(msgId);
  if (!key) return;
  setGroupOpen(key, true);
  if (!callId) return;
  const turn = model.turns.get(key);
  for (const s of turn?.steps ?? []) if (s.kind === "fold" && s.steps.some((x) => x.call.id === callId)) setFoldOpen(s.key, true);
}

export const MessageList = memo(function MessageList({ conv }: { conv: Conversation }) {
  const convId = conv.id;
  const path = usePath(convId);
  const byId = useStore(msgStore, (s) => s.byConv[convId]?.byId);
  const model = useMemo(() => groupTurns(path, byId), [path, byId]);
  const modelRef = useRef(model);
  modelRef.current = model;
  const pathRef = useRef(path);
  pathRef.current = path;
  const mountedAt = useRef(Date.now());
  const animated = useRef(new Set<string>());
  const handle = useRef<VirtualListHandle | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [showJump, setShowJump] = useState(false);
  useSiblingLabels(byId, path);

  useLayoutEffect(() => {
    perfMark("chat-first-paint", { convId, items: model.items.length });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId]);

  const scroller = () => wrapRef.current?.querySelector<HTMLElement>(".ui-vlist") ?? null;

  const scrollToMsg = useCallback((msgId: string, align: "start" | "center" | "end" = "center") => {
    const idx = modelRef.current.indexOfMsg.get(msgId);
    if (idx === undefined || !handle.current) return false;
    handle.current.scrollToIndex(idx, align);
    return true;
  }, []);

  useEffect(() => {
    const h = handle.current;
    if (!h) return;
    setActiveList({ convId, handle: h, scrollToMsg });
    return () => setActiveList(null);
  }, [convId, scrollToMsg]);

  // make the scroller focusable so clicks put keyboard focus "in the messages" (Esc rule, PageUp/PageDown)
  useEffect(() => {
    const sc = scroller();
    if (sc && !sc.hasAttribute("tabindex")) sc.tabIndex = -1;
  });

  // jump pill: visible when the user scrolled away from the bottom
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    let raf = 0;
    const onScroll = (e: Event) => {
      const el = e.target as HTMLElement;
      if (!el.classList?.contains("ui-vlist")) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setShowJump(!isNearBottom(el.scrollTop, el.clientHeight, el.scrollHeight, 80)));
    };
    wrap.addEventListener("scroll", onScroll, true);
    return () => {
      cancelAnimationFrame(raf);
      wrap.removeEventListener("scroll", onScroll, true);
    };
  }, []);

  // search jump (uiStore.highlight): scroll + flash --accent-soft for 1.2 s
  const highlight = useUi((s) => s.highlight);
  useEffect(() => {
    if (!highlight || highlight.convId !== convId) return;
    if (!model.indexOfMsg.has(highlight.msgId)) return;
    revealInGroups(model, highlight.msgId);
    scrollToMsg(highlight.msgId, "center");
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flash = () => {
      const el = wrapRef.current?.querySelector(`[data-msg-id="${CSS.escape(highlight.msgId)}"]`);
      if (!el) {
        if (++tries < 20) timer = setTimeout(flash, 50);
        return;
      }
      el.classList.add("ch-flash");
      timer = setTimeout(() => el.classList.remove("ch-flash"), FLASH_MS);
    };
    timer = setTimeout(flash, 30);
    return () => {
      if (timer) clearTimeout(timer);
    };
    // only when a new highlight arrives (or the target appears after loading)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlight?.at, highlight?.msgId, convId, model.indexOfMsg.has(highlight?.msgId ?? "")]);

  // find in chat: recompute hits when the query or the path changes
  const findOpen = useFind((s) => s.open);
  const query = useFind((s) => s.query);
  const reasoningOpen = useStore(reasoningOpenStore, (s) => s);
  useEffect(() => {
    if (!findOpen) {
      clearFindHighlights();
      return;
    }
    const hits = findInPath(path, query, { reasoningOpen: (id) => !!reasoningOpen[id] });
    findStore.set((s) => {
      // keep the current hit when it still exists (streaming appends must not jump)
      const cur = s.hits[s.index];
      let index = hits.length ? 0 : -1;
      if (cur) {
        const same = hits.findIndex((h) => h.msgId === cur.msgId && h.field === cur.field && h.part === cur.part && h.start === cur.start);
        if (same >= 0) index = same;
      }
      return { ...s, hits, index };
    });
  }, [findOpen, query, path, reasoningOpen]);

  // find: scroll to the current hit and paint highlights (also after scrolling mounts new rows)
  const findIndex = useFind((s) => s.index);
  const hits = useFind((s) => s.hits);
  const paint = useCallback(
    (reveal: boolean) => {
      const root = wrapRef.current;
      if (!root) return;
      const s = findStore.get();
      if (!s.open || !s.query.trim()) {
        clearFindHighlights();
        return;
      }
      const hit = s.hits[s.index];
      let current: { el: Element; ordinal: number } | null = null;
      if (hit) {
        const callId = callIdOf(pathRef.current, hit);
        const el = hitElement(root, hit, callId);
        if (el) {
          let ordinal = 0;
          for (let i = s.index - 1; i >= 0; i--) {
            const h = s.hits[i];
            if (h.msgId !== hit.msgId || h.field !== hit.field || h.part !== hit.part) break;
            ordinal++;
          }
          current = { el, ordinal };
        }
      }
      const range = applyFindHighlights(root, s.query, current);
      const sc = scroller();
      if (reveal && range && sc) revealRange(sc, range);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    if (!findOpen) return;
    const hit = hits[findIndex];
    if (!hit) {
      paint(false);
      return;
    }
    revealInGroups(modelRef.current, hit.msgId, callIdOf(pathRef.current, hit));
    scrollToMsg(hit.msgId, "center");
    const t1 = setTimeout(() => paint(true), 60);
    const t2 = setTimeout(() => paint(false), 250);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [findOpen, findIndex, hits, paint, scrollToMsg]);

  useEffect(() => {
    if (!findOpen) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => paint(false));
    };
    wrap.addEventListener("scroll", onScroll, true);
    return () => {
      cancelAnimationFrame(raf);
      wrap.removeEventListener("scroll", onScroll, true);
      clearFindHighlights();
    };
  }, [findOpen, paint]);

  const render = useCallback(
    (item: ChatItem, index: number) => {
      const m = modelRef.current;
      // only messages created after mount animate in, and only on their first mount (not when re-windowed)
      const enter = (it: ChatMessage) => {
        if (it.createdAt <= mountedAt.current || animated.current.has(it.id)) return false;
        animated.current.add(it.id);
        return true;
      };
      let body: JSX.Element;
      switch (item.kind) {
        case "user":
          body = <UserMessage msg={item.msg} mode={conv.mode} enter={enter(item.msg)} />;
          break;
        case "assistant":
          body = <AssistantMessage msg={item.msg} isLast={item.msg.id === m.lastAssistantId} enter={enter(item.msg)} />;
          break;
        case "compare":
          body = <CompareGroup conv={conv} activeId={item.activeId} messages={item.messages} />;
          break;
        case "notice":
          body = <NoticeRow msg={item.msg} />;
          break;
        case "summary":
          body = <SummaryRow msg={item.msg} />;
          break;
        case "system":
          body = <SystemRow msg={item.msg} />;
          break;
        case "group":
          body = <TurnGroup turn={item.turn} convId={convId} />;
          break;
        case "changes":
          body = item.turn.changes ? <ChangesFooter turn={item.turn} convId={convId} changes={item.turn.changes} /> : <></>;
          break;
      }
      return (
        <div className={`ch-row ch-row--${item.kind}${index === 0 ? " ch-row--first" : ""}${index === m.items.length - 1 ? " ch-row--last" : ""}`}>
          <ErrorBoundary region="message" compact>
            {body}
          </ErrorBoundary>
        </div>
      );
    },
    [conv, convId],
  );

  const getKey = useCallback((item: ChatItem) => item.key, []);

  return (
    <div className="ch-list-wrap" ref={wrapRef} data-rc-focus="messages">
      <VirtualList
        items={model.items}
        getKey={getKey}
        render={render}
        estimate={estimate}
        stickToBottom
        className="ch-list"
        ariaLabel="Messages"
        role="log"
        handleRef={handle}
      />
      {showJump && (
        <button
          type="button"
          className="ch-jump"
          onClick={() => {
            handle.current?.scrollToBottom();
            setShowJump(false);
          }}
        >
          Jump to latest <Icon name="chevron-down" size={14} />
        </button>
      )}
    </div>
  );
});
