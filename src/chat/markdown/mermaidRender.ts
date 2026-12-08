// Lazy Mermaid (always securityLevel "strict", htmlLabels off). If Mermaid can't run under the app CSP
// (script-src 'self', no eval) the caller renders it inside the rcart sandbox with the inline script build.
import { hashKey } from "../model/hash";
import { Lru } from "./lru";

type MermaidApi = (typeof import("mermaid"))["default"];

let api: Promise<MermaidApi> | null = null;
let initTheme: string | null = null;
let seq = 0;
/** set once an in-app render failed because of the CSP; all later renders use the sandbox */
let cspBlocked = false;
const cache = new Lru<string, string>(100);

export function mermaidBlockedByCsp(): boolean {
  return cspBlocked;
}

export function currentTheme(): "dark" | "light" {
  return typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function load(): Promise<MermaidApi> {
  if (!api) api = import("mermaid").then((m) => m.default);
  return api;
}

function isCspError(e: unknown): boolean {
  const s = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /EvalError|unsafe-eval|Content Security Policy|Refused to evaluate/i.test(s);
}

export class MermaidCspError extends Error {
  constructor() {
    super("Mermaid can't run under the app's security policy");
    this.name = "MermaidCspError";
  }
}

/** Renders a diagram to an SVG string (cached per theme + source). */
export async function renderMermaidSvg(code: string): Promise<string> {
  if (cspBlocked) throw new MermaidCspError();
  const theme = currentTheme();
  const key = `${theme}:${hashKey(code)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const mermaid = await load();
  try {
    if (initTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        theme: theme === "dark" ? "dark" : "default",
        fontFamily: "Segoe UI, system-ui, sans-serif",
      });
      initTheme = theme;
    }
    const { svg } = await mermaid.render(`rc-mmd-${++seq}`, code);
    cache.set(key, svg);
    return svg;
  } catch (e) {
    // mermaid leaves its temporary element behind on errors
    if (typeof document !== "undefined") document.getElementById(`drc-mmd-${seq}`)?.remove();
    if (isCspError(e)) {
      cspBlocked = true;
      throw new MermaidCspError();
    }
    throw e;
  }
}

const escapeScript = (s: string) => s.replace(/<\/script/gi, "<\\/script");

/** A self-contained HTML page that renders the diagram with the inline Mermaid build (for the rcart sandbox). */
export async function mermaidSandboxHtml(code: string, theme: "dark" | "light"): Promise<string> {
  const lib = (await import("mermaid/dist/mermaid.min.js?raw")).default;
  const bg = theme === "dark" ? "#161616" : "#ffffff";
  const fg = theme === "dark" ? "#ececea" : "#1b1b18";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:${bg};color:${fg};font-family:Segoe UI,system-ui,sans-serif}#out{padding:16px;display:flex;justify-content:center}#out svg{max-width:100%;height:auto}pre{white-space:pre-wrap;color:#e5484d;padding:16px}</style>
</head><body><div id="out"></div>
<script>${escapeScript(lib)}</script>
<script>
(function(){
  var src = ${JSON.stringify(code).replace(/</g, "\\u003c")};
  try {
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false, flowchart: { htmlLabels: false }, theme: ${JSON.stringify(theme === "dark" ? "dark" : "default")} });
    mermaid.render("d0", src).then(function (r) { document.getElementById("out").innerHTML = r.svg; })
      .catch(function (e) { var p = document.createElement("pre"); p.textContent = String(e && e.message || e); document.body.appendChild(p); });
  } catch (e) { var p = document.createElement("pre"); p.textContent = String(e && e.message || e); document.body.appendChild(p); }
})();
</script></body></html>`;
}

/** SVG string → PNG blob (2x) for "Save PNG". */
export async function svgToPng(svg: string): Promise<Blob> {
  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Couldn't rasterize the diagram"));
      img.src = url;
    });
    const w = Math.max(1, img.naturalWidth || 800);
    const h = Math.max(1, img.naturalHeight || 600);
    const canvas = document.createElement("canvas");
    canvas.width = w * 2;
    canvas.height = h * 2;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.scale(2, 2);
    ctx.fillStyle = currentTheme() === "dark" ? "#161616" : "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encoding failed"))), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}
