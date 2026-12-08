// Computer use (port of v0.3 computer.ts) plus the hide/show window logic from App.tsx.
import type { AgentMode, ChatMessage } from "../../core/types";
import { COMPUTER_TOOL, OBSERVE_ACTIONS, describeComputerAction } from "../../core/toolinfo";
import { isTauri } from "../../core/tauri";
import type { ToolDef } from "../../providers/types";
import { settings, sleep, type CallFn } from "../runtime";

export interface DisplayInfo {
  index: number;
  primary: boolean;
  width: number;
  height: number;
  frame_width: number;
  frame_height: number;
}
export interface ComputerInfo {
  displays: DisplayInfo[];
}

export interface ComputerOpts {
  maxWidth: number;
  maxHeight: number;
  settleMs: number;
}

const ACTIONS = [
  "screenshot",
  "zoom",
  "left_click",
  "double_click",
  "triple_click",
  "right_click",
  "middle_click",
  "mouse_move",
  "left_click_drag",
  "left_mouse_down",
  "left_mouse_up",
  "scroll",
  "type",
  "key",
  "hold_key",
  "wait",
  "cursor_position",
];

export function computerOpts(): ComputerOpts {
  const c = settings().computer;
  const maxWidth = Math.max(320, c.maxWidth || 1280);
  return { maxWidth, maxHeight: Math.round(maxWidth * 0.75), settleMs: Math.max(0, c.settleMs ?? 600) };
}

export async function computerInfo(call: CallFn, opts: ComputerOpts): Promise<ComputerInfo | null> {
  try {
    const info = await call<ComputerInfo>("computer_info", { maxWidth: opts.maxWidth, maxHeight: opts.maxHeight });
    return info && Array.isArray(info.displays) && info.displays.length ? info : null;
  } catch {
    return null;
  }
}

const observeOnly = (mode: AgentMode) => mode === "read-only" || mode === "plan";

export function computerToolDef(info: ComputerInfo, mode: AgentMode): ToolDef {
  const d0 = info.displays[0];
  const readOnly = observeOnly(mode);
  const multi = info.displays.length > 1;
  return {
    name: COMPUTER_TOOL,
    description: [
      "See and control the user's Windows desktop: take screenshots, move/click the mouse, scroll, type and press keys.",
      `Coordinates are pixels in the screenshot (${d0.frame_width}x${d0.frame_height} for display 0${multi ? "; other displays: " + info.displays.slice(1).map((d) => `${d.index}=${d.frame_width}x${d.frame_height}`).join(", ") : ""}), origin top-left.`,
      "Every action returns a fresh screenshot so you can check the result.",
      readOnly ? "Read-only mode: only screenshot, zoom, cursor_position and wait are allowed." : "",
    ]
      .filter(Boolean)
      .join(" "),
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: readOnly ? [...OBSERVE_ACTIONS] : ACTIONS,
          description:
            "screenshot: capture the screen. zoom: capture `region` at higher detail to read small text. left_click/double_click/triple_click/right_click/middle_click: click at `coordinate` (or the current mouse position). mouse_move: move to `coordinate`. left_click_drag: drag from `start_coordinate` (or current position) to `coordinate`. left_mouse_down/up: press/release for custom drags. scroll: scroll `scroll_direction` by `scroll_amount` notches at `coordinate`. type: type `text`. key: press a key or combination in `text`, e.g. \"ctrl+s\", \"Return\", \"alt+tab\", \"win+r\"; separate several with spaces. hold_key: hold `text` for `duration` seconds. wait: pause `duration` seconds then screenshot. cursor_position: report the mouse position.",
        },
        coordinate: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "[x, y] in screenshot pixels" },
        start_coordinate: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2, description: "[x, y] where a left_click_drag starts" },
        region: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "zoom only: [x0, y0, x1, y1] in screenshot pixels" },
        text: { type: "string", description: "Text for `type`; key name(s) for `key`/`hold_key`" },
        scroll_direction: { type: "string", enum: ["up", "down", "left", "right"] },
        scroll_amount: { type: "integer", description: "Scroll notches (default 3)" },
        modifiers: { type: "string", description: "Keys to hold during a click or scroll, e.g. \"ctrl\" or \"shift+ctrl\"" },
        duration: { type: "number", description: "Seconds for wait / hold_key" },
        ...(multi ? { display: { type: "integer", description: "Display index (0 = primary)" } } : {}),
      },
      required: ["action"],
    },
  };
}

export function computerPrompt(info: ComputerInfo, opts: { hideWindow: boolean }): string {
  const ds = info.displays.map((d) => `display ${d.index}${d.primary ? " (primary)" : ""}: ${d.width}x${d.height}, screenshots ${d.frame_width}x${d.frame_height}`).join("; ");
  return [
    "<computer_use>",
    `You can see and control this Windows PC with the \`computer\` tool. ${ds}.`,
    "- Start with a screenshot. After each action, check the returned screenshot before continuing; if something didn't work, try another way (keyboard shortcuts are often more reliable than clicking).",
    "- Click the centre of buttons and fields. Use zoom to read small text. Use `key` with \"win\" or \"win+r\" to open programs, \"alt+tab\" to switch windows.",
    "- For files, commands and web pages, prefer the dedicated tools (if available) over driving the GUI: they are faster and more reliable.",
    "- Don't type passwords, payment details or other secrets, don't accept terms, make purchases or send messages without the user's explicit go-ahead, and stop to ask if you hit a login, CAPTCHA or anything unexpected.",
    opts.hideWindow ? "- The RouterChat window minimizes itself while you work, so it won't be in your screenshots." : "- The RouterChat window (this chat) may be visible on screen; don't interact with it.",
    "- The user can stop you at any time by moving the mouse into the top-left corner of the screen.",
    "</computer_use>",
  ].join("\n");
}

/** Why a computer action needs approval, or null. Observe actions are free; others ask unless Full access or always-allowed. */
export function computerNeedsApproval(args: Record<string, unknown>, mode: AgentMode, alwaysAllow: string[]): string | null {
  if (OBSERVE_ACTIONS.has(String(args.action ?? ""))) return null;
  if (mode === "full" || alwaysAllow.includes(COMPUTER_TOOL)) return null;
  return describeComputerAction(args);
}

interface Shot {
  image: string;
  width: number;
  height: number;
  display: number;
  frame_width: number;
  frame_height: number;
  cursor: [number, number] | null;
  zoomed: boolean;
}

/** Runs one `computer` call. Throws on failure; FAILSAFE errors start with "FAILSAFE". */
export async function executeComputer(call: CallFn, a: Record<string, unknown>, opts: ComputerOpts, mode: AgentMode): Promise<{ text: string; images: string[] }> {
  const action = String(a.action ?? "");
  if (!action) throw new Error('Missing "action"');
  if (observeOnly(mode) && !OBSERVE_ACTIONS.has(action)) throw new Error(`"${action}" isn't allowed in this permission mode.`);
  const display = typeof a.display === "number" ? a.display : null;
  const shot = (region?: number[]) => call<Shot>("computer_screenshot", { display, maxWidth: opts.maxWidth, maxHeight: opts.maxHeight, region: region ?? null });
  const describe = (s: Shot) =>
    s.zoomed
      ? `Zoomed view (${s.width}x${s.height} image). Its pixels are NOT screen coordinates; use the full screenshot's coordinates for actions.`
      : `Screenshot of display ${s.display} (${s.width}x${s.height}).${s.cursor ? ` Mouse at (${s.cursor[0]}, ${s.cursor[1]}).` : ""}`;
  const nums = (v: unknown) => (Array.isArray(v) ? v.map(Number) : null);

  if (action === "screenshot") {
    const s = await shot();
    return { text: describe(s), images: [s.image] };
  }
  if (action === "zoom") {
    if (!Array.isArray(a.region) || a.region.length !== 4) throw new Error('zoom requires "region": [x0, y0, x1, y1]');
    const s = await shot(a.region.map(Number));
    return { text: describe(s), images: [s.image] };
  }
  const r = await call<{ message: string; cursor: [number, number] | null }>("computer_action", {
    args: {
      action,
      display,
      maxWidth: opts.maxWidth,
      maxHeight: opts.maxHeight,
      coordinate: nums(a.coordinate),
      startCoordinate: nums(a.start_coordinate),
      text: a.text != null ? String(a.text) : null,
      scrollDirection: a.scroll_direction ?? null,
      scrollAmount: a.scroll_amount != null ? Number(a.scroll_amount) : null,
      duration: a.duration != null ? Number(a.duration) : null,
      modifiers: a.modifiers ?? null,
    },
  });
  if (action === "cursor_position") return { text: r.message, images: [] };
  // give the UI a moment to react before looking
  if (action !== "wait") await sleep(opts.settleMs);
  const s = await shot();
  return { text: `${r.message} ${describe(s)}`, images: [s.image] };
}

/** Keep only the most recent N screenshots in what's sent to the model (they're expensive). */
export function pruneScreenshots(history: ChatMessage[], keep: number): ChatMessage[] {
  let seen = 0;
  const out = [...history];
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (m.role === "tool" && m.toolName === COMPUTER_TOOL && m.toolImages?.length) {
      seen++;
      if (seen > keep) out[i] = { ...m, toolImages: undefined, content: `${m.content}\n[screenshot removed to save context]` };
    }
  }
  return out;
}

/* ───────────────────────── get RouterChat out of the way while the model drives the screen */

export interface WindowControl {
  minimize(): Promise<void>;
  restore(): Promise<void>;
}

/** Default window control through the Tauri window API (no-op outside the desktop app). */
export const tauriWindowControl: WindowControl = {
  async minimize() {
    if (!isTauri()) return;
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const w = getCurrentWindow();
    if (!(await w.isMinimized())) {
      await w.minimize();
      await sleep(400);
    }
  },
  async restore() {
    if (!isTauri()) return;
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const w = getCurrentWindow();
    await w.unminimize();
    await w.setFocus();
  },
};

export class ComputerWindow {
  private hiddenFor: string | null = null;
  constructor(private ctl: WindowControl) {}

  async hide(convId: string): Promise<void> {
    if (!settings().computer.hideWindow) return;
    try {
      await this.ctl.minimize();
      this.hiddenFor = convId;
    } catch {
      /* not in the desktop app */
    }
  }

  async show(convId?: string): Promise<void> {
    if (!this.hiddenFor) return;
    if (convId && this.hiddenFor !== convId) return;
    this.hiddenFor = null;
    try {
      await this.ctl.restore();
    } catch {
      /* ignore */
    }
  }

  isHiddenFor(convId: string): boolean {
    return this.hiddenFor === convId;
  }
}
