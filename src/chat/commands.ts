// P10 commands (§4.6.2): chat.copyLast, chat.prevVersion, chat.nextVersion, chat.regenerateLast, chat.continue,
// chat.jumpLatest, chat.find (Ctrl+F), pane.artifacts (Alt+6); dev: /perf-seed <n>, perf HUD toggle.
import type { ChatMessage } from "../core/types";
import { copyText } from "../core/format";
import { getPath, selectSibling, setActive } from "../state/actions";
import { openPane, registerCommands, toast, type CommandDef } from "../ui";
import { continueRun, regenerate } from "./rows/actions";
import { getActiveList, openFind, siblingStore } from "./state";

function lastAssistant(path: ChatMessage[]): ChatMessage | undefined {
  for (let i = path.length - 1; i >= 0; i--) if (path[i].role === "assistant" && !path[i].pending) return path[i];
  return undefined;
}

/** focused message with a version pager, else the last such message on the path */
function versionTarget(convId: string): string | undefined {
  const labels = siblingStore.get();
  const focused = typeof document !== "undefined" ? document.activeElement?.closest("[data-msg-id]")?.getAttribute("data-msg-id") : null;
  if (focused && labels[focused]) return focused;
  const path = getPath(convId);
  for (let i = path.length - 1; i >= 0; i--) if (labels[path[i].id]) return path[i].id;
  return undefined;
}

export function chatCommandDefs(): CommandDef[] {
  const defs: CommandDef[] = [
    {
      id: "chat.copyLast",
      title: "Copy last reply",
      section: "Conversation",
      icon: "copy",
      keys: "Ctrl+Shift+C",
      when: (c) => !!c.activeConvId,
      run: async (c) => {
        const m = c.activeConvId ? lastAssistant(getPath(c.activeConvId)) : undefined;
        if (!m?.content) {
          toast.show({ text: "Nothing to copy yet", tone: "neutral" });
          return;
        }
        await copyText(m.content);
        toast.show({ text: "Copied last reply", tone: "ok", durationMs: 1500 });
      },
    },
    {
      id: "chat.prevVersion",
      title: "Previous version of message",
      section: "Conversation",
      icon: "chevron-left",
      keys: "Alt+Left",
      allowInInput: false,
      when: (c) => !!c.activeConvId,
      run: (c) => {
        const id = c.activeConvId && versionTarget(c.activeConvId);
        if (c.activeConvId && id) selectSibling(c.activeConvId, id, "prev");
      },
    },
    {
      id: "chat.nextVersion",
      title: "Next version of message",
      section: "Conversation",
      icon: "chevron-right",
      keys: "Alt+Right",
      allowInInput: false,
      when: (c) => !!c.activeConvId,
      run: (c) => {
        const id = c.activeConvId && versionTarget(c.activeConvId);
        if (c.activeConvId && id) selectSibling(c.activeConvId, id, "next");
      },
    },
    {
      id: "chat.regenerateLast",
      title: "Regenerate last reply",
      section: "Conversation",
      icon: "refresh",
      keywords: ["retry", "again"],
      when: (c) => !!c.activeConvId && !c.running,
      run: async (c) => {
        const m = c.activeConvId ? lastAssistant(getPath(c.activeConvId)) : undefined;
        if (c.activeConvId && m) await regenerate(c.activeConvId, m.id);
      },
    },
    {
      id: "chat.continue",
      title: "Continue generating",
      section: "Conversation",
      icon: "play",
      keywords: ["resume", "generate from history"],
      when: (c) => !!c.activeConvId && !c.running,
      run: async (c) => {
        if (c.activeConvId) await continueRun(c.activeConvId);
      },
    },
    {
      id: "chat.jumpLatest",
      title: "Jump to latest message",
      section: "Conversation",
      icon: "chevron-down",
      when: (c) => !!c.activeConvId,
      run: () => getActiveList()?.handle.scrollToBottom(),
    },
    {
      id: "chat.find",
      title: "Find in chat",
      section: "Conversation",
      icon: "search",
      keys: "Ctrl+F",
      allowInInput: true,
      run: () => openFind(),
    },
    {
      id: "pane.artifacts",
      title: "Artifacts pane",
      section: "View",
      icon: "artifact",
      keys: "Alt+6",
      run: () => openPane("artifacts"),
    },
  ];
  if (import.meta.env.DEV) {
    defs.push(
      {
        id: "dev.perfSeed",
        title: "Developer: Seed performance fixtures",
        section: "Developer",
        icon: "database",
        slash: { name: "perf-seed", hint: "Create perf fixture chats (dev only)", args: "<n>" },
        run: async (_c, arg) => {
          const n = Math.max(1, Math.min(20_000, Number.parseInt(arg ?? "", 10) || 1000));
          toast.show({ text: `Seeding ${n.toLocaleString()} messages…`, durationMs: 2000 });
          const { seedPerfFixtures } = await import("../storage/fixtures");
          const r = await seedPerfFixtures(n);
          await setActive(r.bigConvId);
          toast.show({ text: `Seeded ${n.toLocaleString()} messages and ${r.smallConvIds.length.toLocaleString()} chats`, tone: "ok" });
        },
      },
      {
        id: "dev.perfHud",
        title: "Developer: Toggle perf HUD",
        section: "Developer",
        icon: "chart",
        run: () => {
          const on = localStorage.getItem("rcPerf") === "1";
          if (on) localStorage.removeItem("rcPerf");
          else localStorage.setItem("rcPerf", "1");
          toast.show({ text: on ? "Perf HUD off (reload to apply)" : "Perf HUD on (reload to apply)" });
        },
      },
    );
  }
  return defs;
}

export function registerChatCommands(): () => void {
  return registerCommands(chatCommandDefs());
}
