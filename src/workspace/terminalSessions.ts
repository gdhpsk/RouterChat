// Interactive terminals: one ConPTY (pty_open) + one xterm.js instance per tab. Sessions live outside React so output
// keeps arriving (and is kept) while the pane is hidden or another tab is selected. This module pulls in xterm and is
// only ever loaded lazily (Terminal pane chunk, or dynamic import from the terminal.* commands).
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ptyKill, ptyOpen, ptyResize, ptyWrite, type PtyEvent } from "../core/rust";
import { errorText } from "../core/tauri";
import { copyText } from "../core/format";
import { settingsStore } from "../state/stores";
import { requestComposerFocus } from "../state/ui";
import { isTerminalEscapeKey, nextTabId, shouldPassKeyToApp } from "./terminalState";
import { termDispatch, termStore } from "./store";

interface Session {
  id: string;
  root: string;
  term: Terminal;
  fit: FitAddon;
  container: HTMLDivElement;
  opened: boolean;
  ptyId: number | null;
  alive: boolean;
  /** input typed before pty_open resolved */
  pending: string[];
  lastSize: { cols: number; rows: number };
  resizeTimer: ReturnType<typeof setTimeout> | null;
}

const sessions = new Map<string, Session>();

/* ───────────────────────── theme from CSS variables */

let probe: HTMLSpanElement | null = null;
let canvasCtx: CanvasRenderingContext2D | null = null;

/** Resolves a CSS colour expression (e.g. "var(--text-1)") to "rgba(r,g,b,a)" that xterm can parse. */
function resolveColor(expr: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  if (!probe) {
    probe = document.createElement("span");
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.pointerEvents = "none";
    document.body.appendChild(probe);
  }
  probe.style.color = "";
  probe.style.color = expr;
  const computed = getComputedStyle(probe).color;
  if (!computed) return fallback;
  if (!canvasCtx) {
    const c = document.createElement("canvas");
    c.width = 1;
    c.height = 1;
    canvasCtx = c.getContext("2d", { willReadFrequently: true });
  }
  if (!canvasCtx) return computed;
  // paint one pixel to normalise any colour syntax (oklch, color-mix, …) to sRGB
  canvasCtx.clearRect(0, 0, 1, 1);
  canvasCtx.fillStyle = computed;
  canvasCtx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = canvasCtx.getImageData(0, 0, 1, 1).data;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

function resolveFont(): { family: string; size: number } {
  if (typeof document === "undefined") return { family: "Consolas, monospace", size: 13 };
  const s = document.createElement("span");
  s.style.position = "absolute";
  s.style.visibility = "hidden";
  s.style.fontFamily = "var(--font-mono)";
  s.style.fontSize = "var(--fs-sm)";
  document.body.appendChild(s);
  const cs = getComputedStyle(s);
  const out = { family: cs.fontFamily || "Consolas, monospace", size: parseFloat(cs.fontSize) || 13 };
  s.remove();
  return out;
}

export function terminalTheme(): ITheme {
  const bg = resolveColor("var(--bg-sunken)", "rgba(20, 20, 20, 1)");
  const fg = resolveColor("var(--text-1)", "rgba(230, 230, 230, 1)");
  const dim = resolveColor("var(--text-3)", fg);
  const red = resolveColor("var(--danger)", fg);
  const green = resolveColor("var(--ok)", fg);
  const yellow = resolveColor("var(--warn)", fg);
  const blue = resolveColor("var(--info)", fg);
  const magenta = resolveColor("var(--accent)", fg);
  const cyan = resolveColor("color-mix(in srgb, var(--info) 55%, var(--ok))", blue);
  const muted = resolveColor("var(--text-2)", fg);
  return {
    background: bg,
    foreground: fg,
    cursor: fg,
    cursorAccent: bg,
    selectionBackground: resolveColor("var(--bg-selected)", "rgba(128, 128, 128, 0.35)"),
    selectionForeground: fg,
    black: dim,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white: muted,
    brightBlack: dim,
    brightRed: red,
    brightGreen: green,
    brightYellow: yellow,
    brightBlue: blue,
    brightMagenta: magenta,
    brightCyan: cyan,
    brightWhite: fg,
  };
}

let themeObserver: MutationObserver | null = null;
let mql: MediaQueryList | null = null;

function retheme(): void {
  // wait a frame so the new theme's variables are in effect
  requestAnimationFrame(() => {
    const theme = terminalTheme();
    const font = resolveFont();
    for (const s of sessions.values()) {
      s.term.options.theme = theme;
      if (s.term.options.fontSize !== font.size || s.term.options.fontFamily !== font.family) {
        s.term.options.fontSize = font.size;
        s.term.options.fontFamily = font.family;
        fitSession(s);
      }
    }
  });
}

function watchTheme(): void {
  if (themeObserver || typeof document === "undefined") return;
  themeObserver = new MutationObserver(retheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-accent", "data-density", "style", "class"] });
  mql = window.matchMedia("(prefers-color-scheme: dark)");
  mql.addEventListener("change", retheme);
}

/* ───────────────────────── sessions */

/** Moves keyboard focus out of xterm to the terminal toolbar (or composer), preventing focus traps. */
function escapeTerminalFocus(s: Session): void {
  s.term.blur();
  const pane = s.container.closest(".ws-terminal");
  const target = pane?.querySelector<HTMLElement>(".ws-term-tabs button:not(:disabled)") ?? null;
  if (target) target.focus();
  else requestComposerFocus();
}

function createSession(id: string, root: string): Session {
  watchTheme();
  const font = resolveFont();
  const term = new Terminal({
    theme: terminalTheme(),
    fontFamily: font.family,
    fontSize: font.size,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: false,
    convertEol: false,
    windowsPty: { backend: "conpty" },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const container = document.createElement("div");
  container.className = "ws-xterm";
  const s: Session = { id, root, term, fit, container, opened: false, ptyId: null, alive: true, pending: [], lastSize: { cols: term.cols, rows: term.rows }, resizeTimer: null };

  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;
    if (isTerminalEscapeKey(e)) {
      e.preventDefault();
      escapeTerminalFocus(s);
      return false;
    }
    if (shouldPassKeyToApp(e)) return false;
    const k = e.key.toLowerCase();
    // Windows Terminal conventions: Ctrl+C copies when there is a selection, Ctrl+V / Ctrl+Shift+V paste natively
    if (e.ctrlKey && !e.altKey && k === "c" && (e.shiftKey || term.hasSelection())) {
      const sel = term.getSelection();
      if (sel) void copyText(sel);
      term.clearSelection();
      e.preventDefault();
      return false;
    }
    if (e.ctrlKey && !e.altKey && k === "v") return false;
    return true;
  });
  term.onData((d) => {
    if (!s.alive) return;
    if (s.ptyId === null) s.pending.push(d);
    else void ptyWrite(s.ptyId, d).catch(() => {});
  });
  term.onResize(({ cols, rows }) => scheduleResize(s, cols, rows));
  sessions.set(id, s);
  return s;
}

function scheduleResize(s: Session, cols: number, rows: number): void {
  if (s.lastSize.cols === cols && s.lastSize.rows === rows) return;
  s.lastSize = { cols, rows };
  if (s.resizeTimer) clearTimeout(s.resizeTimer);
  s.resizeTimer = setTimeout(() => {
    s.resizeTimer = null;
    if (s.ptyId !== null && s.alive) void ptyResize(s.ptyId, cols, rows).catch(() => {});
  }, 60);
}

function fitSession(s: Session): void {
  if (!s.opened || !s.container.isConnected) return;
  const r = s.container.getBoundingClientRect();
  if (r.width < 20 || r.height < 20) return; // hidden pane
  try {
    s.fit.fit();
  } catch {
    /* renderer not ready */
  }
}

function onEvent(s: Session, e: PtyEvent): void {
  if (e.t === "data") {
    s.term.write(e.data);
    return;
  }
  s.alive = false;
  s.term.write(`\r\n\x1b[2m[Process exited${e.code !== null && e.code !== undefined ? ` with code ${e.code}` : ""}]\x1b[0m\r\n`);
  termDispatch({ type: "exited", id: s.id, code: e.code ?? null });
}

/**
 * Opens a new terminal tab in `root` (selected in the pane). Defaults to `settings.shell`.
 * `command` is typed into it once the PTY exists.
 * Resolves with the tab id (also when the PTY failed to start: the tab then shows the error).
 */
export async function openTerminal(root: string, opts: { title?: string; command?: string; shell?: string } = {}): Promise<string> {
  const shell = opts.shell ?? settingsStore.get().shell;
  const id = nextTabId(termStore.get());
  termDispatch({ type: "open", root, now: Date.now(), ...(opts.title ? { title: opts.title } : {}), ...(shell ? { shell } : {}) });
  const s = createSession(id, root);
  try {
    const ptyId = await ptyOpen(root, { cols: s.term.cols, rows: s.term.rows, ...(shell ? { shell } : {}) }, (e) => onEvent(s, e));
    if (!sessions.has(id)) {
      // closed while starting
      void ptyKill(ptyId).catch(() => {});
      return id;
    }
    s.ptyId = ptyId;
    termDispatch({ type: "started", id, ptyId });
    if (s.lastSize.cols !== s.term.cols || s.lastSize.rows !== s.term.rows) scheduleResize(s, s.term.cols, s.term.rows);
    else void ptyResize(ptyId, s.term.cols, s.term.rows).catch(() => {});
    const pending = s.pending.splice(0).join("");
    if (pending) void ptyWrite(ptyId, pending).catch(() => {});
    if (opts.command) await ptyWrite(ptyId, toShellInput(opts.command)).catch(() => {});
  } catch (e) {
    s.alive = false;
    const msg = errorText(e);
    s.term.write(`\x1b[31mCouldn't start the terminal: ${msg}\x1b[0m\r\n`);
    termDispatch({ type: "failed", id, error: msg });
  }
  return id;
}

/** Multi-line commands are sent line by line, each followed by Enter. */
export function toShellInput(command: string): string {
  return (
    command
      .replace(/\r\n/g, "\n")
      .replace(/\n+$/, "")
      .split("\n")
      .join("\r") + "\r"
  );
}

/** Moves the tab's terminal element into `host` (first attach opens xterm). Returns a detach function. */
export function attachTerminal(id: string, host: HTMLElement): () => void {
  const s = sessions.get(id);
  if (!s) return () => {};
  host.appendChild(s.container);
  if (!s.opened) {
    s.term.open(s.container);
    s.opened = true;
  }
  fitSession(s);
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => fitSession(s)) : null;
  ro?.observe(host);
  return () => {
    ro?.disconnect();
    if (s.container.parentElement === host) host.removeChild(s.container);
  };
}

export function focusTerminal(id: string): void {
  sessions.get(id)?.term.focus();
}

export function terminalSelection(id: string): string {
  return sessions.get(id)?.term.getSelection() ?? "";
}

export function clearTerminal(id: string): void {
  sessions.get(id)?.term.clear();
}

export function hasSession(id: string): boolean {
  return sessions.has(id);
}

/** Kills the PTY (if running), disposes xterm and removes the tab. */
export function closeTerminal(id: string): void {
  const s = sessions.get(id);
  if (s) {
    sessions.delete(id);
    if (s.ptyId !== null && s.alive) void ptyKill(s.ptyId).catch(() => {});
    s.alive = false;
    if (s.resizeTimer) clearTimeout(s.resizeTimer);
    s.container.remove();
    s.term.dispose();
  }
  termDispatch({ type: "close", id });
}

/** Restarts an exited tab in place: closes it and opens a fresh one with the same title and shell. */
export async function restartTerminal(id: string): Promise<string | null> {
  const tab = termStore.get().tabs.find((t) => t.id === id);
  if (!tab) return null;
  closeTerminal(id);
  return openTerminal(tab.root, { title: tab.title, ...(tab.shell ? { shell: tab.shell } : {}) });
}
