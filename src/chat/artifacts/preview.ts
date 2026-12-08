// Builds the sandbox documents for artifact previews (html, svg, mermaid, react). Heavy pieces (Mermaid,
// sucrase, React UMD builds) are dynamic imports so they never reach the entry chunk.
import type { ArtifactType } from "../../core/types";
import { MermaidCspError, mermaidSandboxHtml, renderMermaidSvg } from "../markdown/mermaidRender";

const escapeScript = (s: string) => s.replace(/<\/script/gi, "<\\/script");
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function baseStyle(theme: "dark" | "light"): string {
  const bg = theme === "dark" ? "#161616" : "#ffffff";
  const fg = theme === "dark" ? "#ececea" : "#1b1b18";
  return `:root{color-scheme:${theme}}html,body{margin:0;background:${bg};color:${fg};font-family:"Segoe UI",system-ui,sans-serif}`;
}

/** Wraps a fragment in a full document; complete documents are used as they are. */
export function htmlDocument(content: string, theme: "dark" | "light"): string {
  if (/^\s*(<!doctype\s+html|<html[\s>])/i.test(content)) return content;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${baseStyle(theme)}body{padding:16px}</style></head><body>${content}</body></html>`;
}

export function svgDocument(svg: string, theme: "dark" | "light"): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${baseStyle(theme)}body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}svg{max-width:100%;height:auto}</style></head><body>${svg}</body></html>`;
}

/** sucrase (jsx + typescript + imports → CommonJS) and React 18 UMD inlined, so it works offline in the sandbox. */
export async function reactDocument(code: string, language: string | undefined, theme: "dark" | "light"): Promise<string> {
  const [{ transform }, react, reactDom, { tailwindPreflightCss, tailwindRuntimeScript, classUtilShimsScript }, { lucideModuleExpression }] = await Promise.all([
    import("sucrase"),
    import("/node_modules/react/umd/react.production.min.js?raw"),
    import("/node_modules/react-dom/umd/react-dom.production.min.js?raw"),
    import("./tailwindRuntime"),
    import("./lucideShim"),
  ]);
  let compiled: string;
  try {
    const transforms: ("jsx" | "typescript" | "imports")[] = language === "tsx" || language === "ts" || language === "typescript" ? ["jsx", "typescript", "imports"] : ["jsx", "imports"];
    compiled = transform(code, { transforms, production: true, jsxRuntime: "classic" }).code;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return `<!doctype html><html><head><meta charset="utf-8"><style>${baseStyle(theme)}pre{color:#e5484d;white-space:pre-wrap;padding:16px}</style></head><body><pre>Couldn't compile this component:\n${escapeHtml(msg)}</pre></body></html>`;
  }
  const runner = `
(function () {
  var exports = {}; var module = { exports: exports };
  var lucideMod = null;
${classUtilShimsScript()}
  function getLucide() {
    if (!lucideMod) lucideMod = ${lucideModuleExpression()};
    return lucideMod;
  }
  function require(name) {
    if (name === "react") return React;
    if (name === "react-dom" || name === "react-dom/client") return ReactDOM;
    if (name === "lucide-react") return getLucide();
    if (name === "clsx" || name === "classnames") return clsx;
    if (name === "tailwind-merge") return twMergeMod;
    throw new Error("Module not available in the preview: " + name);
  }
  function fail(e) {
    var p = document.createElement("pre"); p.className = "rc-err";
    p.textContent = String(e && (e.stack || e.message) || e);
    document.body.appendChild(p);
  }
  window.addEventListener("error", function (ev) { fail(ev.error || ev.message); });
  try {
    (function (exports, module, require) {
${escapeScript(compiled)}
    })(exports, module, require);
    var mod = module.exports && module.exports !== exports ? module.exports : exports;
    var C = mod && (mod.default || mod.App);
    if (!C) { var keys = Object.keys(mod || {}); for (var i = 0; i < keys.length; i++) { if (typeof mod[keys[i]] === "function") { C = mod[keys[i]]; break; } } }
    if (!C && typeof App === "function") C = App;
    if (!C) throw new Error("No component found. Export one with \\"export default\\".");
    ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(C));
    if (window.__rcTwScan) Promise.resolve().then(window.__rcTwScan);
  } catch (e) { fail(e); }
})();`;
  const htmlClass = theme === "dark" ? ' class="dark"' : "";
  return `<!doctype html><html${htmlClass}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${tailwindPreflightCss(theme)}${baseStyle(theme)}#root{padding:16px}.rc-err{color:#e5484d;white-space:pre-wrap;padding:16px;font-family:Consolas,monospace;font-size:12px}</style><style id="rc-tw"></style></head><body><div id="root"></div>
<script>${escapeScript(tailwindRuntimeScript())}</script>
<script>${escapeScript(react.default)}</script>
<script>${escapeScript(reactDom.default)}</script>
<script>${escapeScript(runner)}</script></body></html>`;
}

/** Mermaid artifact: in-app render (strict) to an SVG document; inline-script sandbox page when the CSP blocks it. */
export async function mermaidDocument(code: string, theme: "dark" | "light"): Promise<string> {
  try {
    return svgDocument(await renderMermaidSvg(code), theme);
  } catch (e) {
    if (e instanceof MermaidCspError) return mermaidSandboxHtml(code, theme);
    const msg = e instanceof Error ? e.message : String(e);
    return `<!doctype html><html><head><meta charset="utf-8"><style>${baseStyle(theme)}pre{white-space:pre-wrap;padding:16px}</style></head><body><pre>Couldn't render this diagram:\n${escapeHtml(msg)}\n\n${escapeHtml(code)}</pre></body></html>`;
  }
}

/** Sandbox document for a type; null for types rendered in the app (markdown, code). */
export async function previewDocument(type: ArtifactType, content: string, language: string | undefined, theme: "dark" | "light"): Promise<string | null> {
  switch (type) {
    case "html":
      return htmlDocument(content, theme);
    case "svg":
      return svgDocument(content, theme);
    case "mermaid":
      return mermaidDocument(content, theme);
    case "react":
      return reactDocument(content, language, theme);
    default:
      return null;
  }
}

export function hasPreview(type: ArtifactType): boolean {
  return type !== "code";
}

/** File extension for Save as… */
export function artifactExt(type: ArtifactType, language: string | undefined): string {
  switch (type) {
    case "html":
      return "html";
    case "svg":
      return "svg";
    case "mermaid":
      return "mmd";
    case "markdown":
      return "md";
    case "react":
      return language === "tsx" ? "tsx" : "jsx";
    default:
      return "";
  }
}
