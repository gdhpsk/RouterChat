// P11 commands (§4.6.2) and the `model-chip` slot.
import { createElement } from "react";
import type { CommandContext, CommandDef } from "../ui/registry/commands";
import { registerCommands } from "../ui/registry/commands";
import { registerSlot } from "../ui/registry/slots";
import { toast } from "../ui/registry/toast";
import { shortModelName } from "../core/format";
import { catalogStore } from "../providers";
import { settingsStore, uiStore } from "../state/stores";
import { openOverlay, pickModel } from "../state/ui";
import { updateSettings } from "../state/actions";
import { requestComposer } from "./bus";
import { cyclePermission, getConv, setConversationModel, setImageMode, toggleComputer, toggleWeb } from "./actions";
import { showPermissionChip } from "./logic/permission";
import { isImageMode } from "./logic/imageMode";
import { findModelByQuery } from "./models/rank";
import { ModelChip, type ModelChipProps } from "./models/ModelChip";
import { MODE_INFO } from "../core/toolinfo";

function convIdOf(ctx: CommandContext): string | null {
  return ctx.activeConvId ?? uiStore.get().activeId;
}

const hasConv = (ctx: CommandContext) => !!getConv(convIdOf(ctx));

export function composerCommands(): CommandDef[] {
  return [
    {
      id: "model.switch",
      title: "Switch model",
      section: "Models",
      icon: "cpu",
      keywords: ["model", "change model"],
      keys: "Ctrl+M",
      allowInInput: true,
      when: hasConv,
      slash: { name: "model", hint: "Switch this chat's model", args: "[name]" },
      run: (ctx, arg) => {
        const id = convIdOf(ctx);
        if (!id) return;
        const q = (arg ?? "").trim();
        if (!q) {
          requestComposer({ kind: "modelPopover" }, id);
          return;
        }
        const s = settingsStore.get();
        const cat = catalogStore.get();
        const m = findModelByQuery(q, cat.models, cat.byRef, s.favorites, s.recentModels);
        if (!m) {
          toast.show({ text: `No model matches "${q}"`, tone: "warn" });
          return;
        }
        setConversationModel(id, m.ref);
        toast.show({ text: `Model: ${shortModelName(m.ref, m.name)}`, tone: "ok" });
      },
    },
    {
      id: "model.browse",
      title: "Browse all models…",
      section: "Models",
      icon: "search",
      keywords: ["model picker", "models", "catalog"],
      keys: "Ctrl+Shift+M",
      allowInInput: true,
      run: (ctx) => {
        const id = convIdOf(ctx);
        const c = getConv(id);
        if (c) openOverlay({ kind: "model-picker", convId: c.id, purpose: "conversation", current: c.model });
        else
          void pickModel("default-chat", { current: settingsStore.get().defaultModels.chat }).then((ref) => {
            if (ref) updateSettings((s) => ({ ...s, defaultModels: { ...s.defaultModels, chat: ref } }));
          });
      },
    },
    {
      id: "composer.attach",
      title: "Attach files…",
      section: "Composer",
      icon: "paperclip",
      keys: "Ctrl+U",
      allowInInput: true,
      when: hasConv,
      run: (ctx) => requestComposer({ kind: "attach" }, convIdOf(ctx)),
    },
    {
      id: "composer.cyclePermission",
      title: "Cycle permission mode",
      section: "Composer",
      icon: "shield",
      keywords: ["plan", "read only", "ask", "auto-edit", "permission"],
      keys: "Shift+Tab",
      allowInInput: true,
      when: (ctx) => {
        if (ctx.focus !== "composer-empty") return false;
        const c = getConv(convIdOf(ctx));
        return !!c && showPermissionChip(c, settingsStore.get().mcpServers ?? []);
      },
      run: (ctx) => {
        const id = convIdOf(ctx);
        if (!id) return;
        const next = cyclePermission(id);
        if (next) toast.show({ text: `${MODE_INFO[next].label}`, durationMs: 1500, id: "composer.permission" });
      },
    },
    {
      id: "composer.insert",
      title: "Insert into composer",
      section: "Composer",
      hidden: true,
      run: (ctx, arg) => {
        if (!arg) return;
        requestComposer({ kind: "insert", text: arg }, ctx.activeConvId ?? null);
      },
    },
    {
      id: "composer.replyTool",
      title: "Respond to tool call",
      section: "Composer",
      hidden: true,
      run: (ctx, arg) => {
        if (!arg) return;
        requestComposer({ kind: "replyTool", callId: arg }, convIdOf(ctx));
      },
    },
    {
      id: "composer.toggleWeb",
      title: "Toggle web search",
      section: "Composer",
      icon: "globe",
      keywords: ["web", "search", "internet"],
      when: hasConv,
      slash: { name: "web", hint: "Turn web search on or off for this chat" },
      run: (ctx) => {
        const id = convIdOf(ctx);
        if (!id) return;
        const on = toggleWeb(id);
        toast.show({ text: on ? "Web search on" : "Web search off", durationMs: 1500, id: "composer.web" });
      },
    },
    {
      id: "composer.toggleComputer",
      title: "Toggle computer use",
      section: "Composer",
      icon: "monitor",
      keywords: ["computer", "screen", "mouse"],
      when: hasConv,
      slash: { name: "computer", hint: "Let the model use your computer (or stop)" },
      run: (ctx) => {
        const id = convIdOf(ctx);
        if (id) toggleComputer(id);
      },
    },
    {
      id: "composer.connectors",
      title: "Connectors for this chat…",
      section: "Composer",
      icon: "plug",
      keywords: ["mcp", "connectors", "servers", "tools"],
      when: hasConv,
      slash: { name: "mcp", hint: "Choose connectors (MCP servers) for this chat" },
      run: (ctx) => requestComposer({ kind: "connectors" }, convIdOf(ctx)),
    },
    {
      id: "composer.imageMode",
      title: "Toggle image mode",
      section: "Composer",
      icon: "image",
      keywords: ["image", "generate image", "modalities"],
      when: (ctx) => {
        const c = getConv(convIdOf(ctx));
        if (!c) return false;
        const m = catalogStore.get().byRef[c.model];
        return !!m?.caps.output.includes("image") || isImageMode(c.params);
      },
      run: (ctx) => {
        const c = getConv(convIdOf(ctx));
        if (c) setImageMode(c.id, !isImageMode(c.params));
      },
    },
  ];
}

/** Registers the composer commands and the `model-chip` slot. Returns the unregister function. */
export function registerComposer(): () => void {
  const offCommands = registerCommands(composerCommands());
  const offSlot = registerSlot("model-chip", (p: ModelChipProps) => createElement(ModelChip, p));
  return () => {
    offSlot();
    offCommands();
  };
}
