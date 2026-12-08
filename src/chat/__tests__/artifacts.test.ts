import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Artifact } from "../../core/types";
import { artifactIdFor, artifactIndex, detectArtifacts, fenceBody, fenceCandidate, planUpsert, titleFromInfo, versionKey } from "../artifacts/detect";
import { LUCIDE_ICONS, lucideModuleExpression } from "../artifacts/lucideShim";
import { reactDocument } from "../artifacts/preview";
import { classUtilShimsScript, compileTailwindClass, tailwindRuntimeScript } from "../artifacts/tailwindRuntime";
import { createAutoDetector } from "../markdown/autodetect";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

describe("artifact detection", () => {
  it("html, svg and mermaid fences are candidates regardless of length", () => {
    expect(fenceCandidate("html", "html", "<h1>x</h1>")?.type).toBe("html");
    expect(fenceCandidate("svg", "svg", "<svg></svg>")?.type).toBe("svg");
    expect(fenceCandidate("xml", "xml", '<?xml version="1.0"?>\n<svg width="1"></svg>')?.type).toBe("svg");
    expect(fenceCandidate("mermaid", "mermaid", "graph TD; A-->B")?.type).toBe("mermaid");
    expect(fenceCandidate("xml", "xml", "<root/>")).toBeNull();
  });

  it("markdown needs ≥ 40 lines, any other fence ≥ 80 lines becomes code", () => {
    expect(fenceCandidate("md", "md", lines(39))).toBeNull();
    expect(fenceCandidate("markdown", "markdown", lines(40))?.type).toBe("markdown");
    expect(fenceCandidate("python", "python", lines(79))).toBeNull();
    const c = fenceCandidate("python", "python", lines(80));
    expect(c?.type).toBe("code");
    expect(c?.title).toBe("Python code");
  });

  it("jsx/tsx become React artifacts", () => {
    const c = fenceCandidate("tsx", "tsx", "export default function Counter() { return <b/> }");
    expect(c).toMatchObject({ type: "react", title: "Counter", explicitTitle: true });
  });

  it("titles from the info string or the document", () => {
    expect(titleFromInfo('html title="index.html"')).toBe("index.html");
    expect(titleFromInfo("tsx src/App.tsx")).toBe("src/App.tsx");
    expect(titleFromInfo("js {1,3}")).toBeNull();
    expect(fenceCandidate("html", "html", "<html><title>Dashboard</title></html>")).toMatchObject({ title: "Dashboard", explicitTitle: true });
    expect(fenceCandidate("html", "html", "<p>x</p>")).toMatchObject({ title: "HTML page", explicitTitle: false });
  });

  it("detects top-level fences in a finished message with stable indices", () => {
    const md = "Here:\n\n```html\n<b>hi</b>\n```\n\nand code\n\n```js\nshort()\n```\n\n```mermaid\ngraph TD\nA-->B\n```\n";
    const c = detectArtifacts(md);
    expect(c.map((x) => [x.type, x.index])).toEqual([
      ["html", 0],
      ["mermaid", 2],
    ]);
    expect(c[0].content).toBe("<b>hi</b>");
  });

  it("fenceBody strips the fence indentation", () => {
    expect(fenceBody("  ```py\n  a\n    b\n  ```\n")).toEqual({ info: "py", code: "a\n  b" });
  });

  it("ids are stable per message + block", () => {
    expect(artifactIdFor("m1", "html", "<b/>")).toBe(artifactIdFor("m1", "html", "<b/>"));
    expect(artifactIdFor("m1", "html", "<b/>")).not.toBe(artifactIdFor("m2", "html", "<b/>"));
  });

  it("planUpsert: existing version → no-op; explicit title in the same conversation → new version", () => {
    const now = 100;
    const c = { type: "html" as const, language: "html", title: "index.html", explicitTitle: true, content: "<b>1</b>" };
    const p1 = planUpsert({}, "conv", "m1", c, now);
    if (!("artifact" in p1)) throw new Error();
    expect(p1.created).toBe(true);
    const byId: Record<string, Artifact> = { [p1.artifact.id]: p1.artifact };
    const again = planUpsert(byId, "conv", "m1", c, now);
    expect(again).toEqual({ existing: { id: p1.artifact.id, version: 0 } });
    const byId2 = { ...byId };
    const p2 = planUpsert(byId2, "conv", "m2", { ...c, content: "<b>2</b>" }, now + 1);
    if (!("artifact" in p2)) throw new Error();
    expect(p2.created).toBe(false);
    expect(p2.artifact.id).toBe(p1.artifact.id);
    expect(p2.version).toBe(1);
    const other = planUpsert(byId2, "other-conv", "m3", { ...c, content: "<b>3</b>" }, now + 2);
    if (!("artifact" in other)) throw new Error();
    expect(other.created).toBe(true);
    expect(artifactIndex({ ...byId2, [p2.artifact.id]: p2.artifact }).get(versionKey("m2", "html", "<b>2</b>"))).toEqual({ id: p1.artifact.id, version: 1 });
  });
});

describe("autodetect cache", () => {
  it("runs the detector once per distinct content and serves later calls from the cache", async () => {
    const seen: string[] = [];
    const det = createAutoDetector((code) => {
      seen.push(code);
      return code.includes("def ") ? "python" : null;
    });
    expect(det.peek("def f(): pass")).toBeUndefined();
    const [a, b] = await Promise.all([det.detect("def f(): pass"), det.detect("def f(): pass")]);
    expect(a).toBe("python");
    expect(b).toBe("python");
    expect(await det.detect("x = 1")).toBeNull();
    expect(await det.detect("def f(): pass")).toBe("python");
    expect(det.peek("def f(): pass")).toBe("python");
    expect(det.peek("x = 1")).toBeNull();
    expect(seen).toEqual(["def f(): pass", "x = 1"]);
    expect(det.runs()).toBe(2);
  });

  it("skips empty and oversized blocks without running", async () => {
    const det = createAutoDetector(() => "x");
    expect(await det.detect("   ")).toBeNull();
    expect(await det.detect("a".repeat(5000))).toBeNull();
    expect(det.runs()).toBe(0);
  });
});

describe("React artifact Tailwind runtime", () => {
  it("compiles layout, sizing, spacing, typography, borders, transforms, and states", () => {
    expect(compileTailwindClass("flex")).toBe(".flex{display:flex}");
    expect(compileTailwindClass("grid-cols-3")).toBe(".grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}");
    expect(compileTailwindClass("col-span-2")).toBe(".col-span-2{grid-column:span 2 / span 2}");
    expect(compileTailwindClass("space-y-4")).toBe(".space-y-4 > :not([hidden]) ~ :not([hidden]){margin-top:1rem}");
    expect(compileTailwindClass("w-1/2")).toBe(".w-1\\/2{width:50%}");
    expect(compileTailwindClass("h-screen")).toBe(".h-screen{height:100vh}");
    expect(compileTailwindClass("max-w-3xl")).toBe(".max-w-3xl{max-width:48rem}");
    expect(compileTailwindClass("w-[320px]")).toBe(".w-\\[320px\\]{width:320px}");
    expect(compileTailwindClass("px-6")).toBe(".px-6{padding-left:1.5rem;padding-right:1.5rem}");
    expect(compileTailwindClass("mx-auto")).toBe(".mx-auto{margin-left:auto;margin-right:auto}");
    expect(compileTailwindClass("-m-4")).toBe(".-m-4{margin:-1rem}");
    expect(compileTailwindClass("text-2xl")).toContain("font-size:1.5rem");
    expect(compileTailwindClass("text-[15px]")).toBe(".text-\\[15px\\]{font-size:15px}");
    expect(compileTailwindClass("font-semibold")).toBe(".font-semibold{font-weight:600}");
    expect(compileTailwindClass("truncate")).toContain("text-overflow:ellipsis");
    expect(compileTailwindClass("rounded-xl")).toBe(".rounded-xl{border-radius:0.75rem}");
    expect(compileTailwindClass("shadow-md")).toContain("box-shadow:");
    expect(compileTailwindClass("opacity-50")).toBe(".opacity-50{opacity:0.5}");
    expect(compileTailwindClass("scale-105")).toContain("--tw-scale-x:1.05");
    expect(compileTailwindClass("-translate-x-1/2")).toContain("--tw-translate-x:-50%");
    expect(compileTailwindClass("rotate-45")).toContain("--tw-rotate:45deg");
    expect(compileTailwindClass("transition-colors")).toContain("transition-property:");
    expect(compileTailwindClass("duration-200")).toBe(".duration-200{transition-duration:200ms}");
  });

  it("compiles full color palette, opacity modifiers, arbitrary colors, gradients, and variant prefixes", () => {
    expect(compileTailwindClass("bg-blue-500")).toBe(".bg-blue-500{background-color:#3b82f6}");
    expect(compileTailwindClass("bg-blue-500/20")).toBe(".bg-blue-500\\/20{background-color:rgba(59,130,246,0.2)}");
    expect(compileTailwindClass("bg-[#123456]")).toBe(".bg-\\[\\#123456\\]{background-color:#123456}");
    expect(compileTailwindClass("text-rose-400/80")).toBe(".text-rose-400\\/80{color:rgba(251,113,133,0.8)}");
    expect(compileTailwindClass("border-emerald-600")).toBe(".border-emerald-600{border-color:#059669}");
    expect(compileTailwindClass("ring-indigo-500")).toBe(".ring-indigo-500{--tw-ring-color:#6366f1}");
    expect(compileTailwindClass("divide-zinc-200")).toContain("border-color:#e4e4e7");
    expect(compileTailwindClass("from-violet-500")).toContain("--tw-gradient-from:#8b5cf6");
    expect(compileTailwindClass("via-fuchsia-500")).toContain("#d946ef");
    expect(compileTailwindClass("to-amber-400")).toBe(".to-amber-400{--tw-gradient-to:#fbbf24}");
    expect(compileTailwindClass("hover:bg-blue-600")).toBe(".hover\\:bg-blue-600:hover{background-color:#2563eb}");
    expect(compileTailwindClass("focus:ring-2")).toContain(":focus{box-shadow:");
    expect(compileTailwindClass("disabled:opacity-50")).toBe(".disabled\\:opacity-50:disabled{opacity:0.5}");
    expect(compileTailwindClass("dark:bg-slate-900")).toBe(".dark .dark\\:bg-slate-900{background-color:#0f172a}");
    expect(compileTailwindClass("md:grid-cols-3")).toBe("@media (min-width:768px){.md\\:grid-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}}");
    expect(compileTailwindClass("dark:hover:bg-slate-800")).toBe(".dark .dark\\:hover\\:bg-slate-800:hover{background-color:#1e293b}");
  });

  it("runtime script generates CSS into #rc-tw and reacts to MutationObserver updates", () => {
    const textNodes: { data: string }[] = [];
    const styleEl = {
      id: "rc-tw",
      appendChild: (tn: { data: string }) => {
        textNodes.push(tn);
      },
    };
    let observerCb: ((muts: unknown[]) => void) | null = null;
    const mockRoot = {
      nodeType: 1,
      getAttribute: (k: string) => (k === "class" ? "dark" : null),
      querySelectorAll: () => [{ getAttribute: () => "flex p-4 bg-blue-500/20" }],
    };
    const mockDoc = {
      documentElement: mockRoot,
      head: { appendChild: () => {} },
      getElementById: (id: string) => (id === "rc-tw" ? styleEl : null),
      createElement: () => styleEl,
      createTextNode: (d: string) => ({ data: d }),
    };
    const mockWin: Record<string, unknown> = {};
    class MockObserver {
      constructor(cb: (muts: unknown[]) => void) {
        observerCb = cb;
      }
      observe() {}
    }

    const fn = new Function("document", "window", "MutationObserver", tailwindRuntimeScript());
    fn(mockDoc, mockWin, MockObserver);

    const initialCss = textNodes.map((n) => n.data).join("");
    expect(initialCss).toContain(".flex{display:flex}");
    expect(initialCss).toContain(".p-4{padding:1rem}");
    expect(initialCss).toContain("rgba(59,130,246,0.2)");

    // Simulate dynamic React state adding new classes
    expect(observerCb).toBeTruthy();
    observerCb!([
      {
        type: "attributes",
        target: { getAttribute: () => "md:grid-cols-2 hover:bg-emerald-500" },
      },
    ]);
    const updatedCss = textNodes.map((n) => n.data).join("");
    expect(updatedCss).toContain("@media (min-width:768px){.md\\:grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}}");
    expect(updatedCss).toContain(".hover\\:bg-emerald-500:hover{background-color:#10b981}");
  });

  it("clsx and tailwind-merge shims compose and resolve conflicting classes", () => {
    const shims = new Function(`${classUtilShimsScript()}; return { clsx, twMergeMod };`)() as {
      clsx: (...args: unknown[]) => string;
      twMergeMod: { twMerge: (...args: unknown[]) => string };
    };
    expect(shims.clsx("a", false && "b", ["c", { d: true, e: false }])).toBe("a c d");
    expect(shims.twMergeMod.twMerge("px-2 py-1 bg-red-500 text-sm", "px-4 bg-blue-500 text-white")).toBe("py-1 text-sm px-4 bg-blue-500 text-white");
  });
});

describe("React artifact lucide-react shim and reactDocument", () => {
  it("bundles all required Lucide icons and renders known + unknown icons cleanly", () => {
    const required = [
      "Check", "X", "Plus", "Minus", "Search", "Settings", "Copy", "Trash", "Trash2",
      "Edit", "Edit2", "Edit3", "Pencil", "Save", "Download", "Upload", "Play", "Pause",
      "Square", "RefreshCw", "RotateCcw", "ChevronDown", "ChevronUp", "ChevronLeft", "ChevronRight",
      "ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Sparkles", "Star", "Heart", "Bell",
      "Calendar", "Clock", "User", "Users", "Mail", "MessageSquare", "Send", "File", "FileText",
      "Folder", "Code", "Terminal", "Sun", "Moon", "Eye", "EyeOff", "Lock", "Unlock", "Info",
      "AlertCircle", "AlertTriangle", "CheckCircle", "CheckCircle2", "XCircle", "ExternalLink",
      "Link", "Filter", "Sliders", "BarChart", "BarChart2", "LineChart", "PieChart", "TrendingUp",
      "TrendingDown", "Zap", "Home", "Menu", "MoreHorizontal", "MoreVertical", "Globe", "Loader2",
    ];
    for (const name of required) {
      expect(LUCIDE_ICONS[name], `missing icon ${name}`).toBeTruthy();
      expect(LUCIDE_ICONS[name].length).toBeGreaterThan(0);
    }

    const lucide = new Function("React", `return ${lucideModuleExpression()};`)(React) as Record<string, React.ComponentType<Record<string, unknown>>>;
    const checkSvg = renderToStaticMarkup(React.createElement(lucide.Check, { size: 18, color: "#22c55e", strokeWidth: 2.5, className: "w-4 h-4" }));
    expect(checkSvg).toContain('viewBox="0 0 24 24"');
    expect(checkSvg).toContain('width="18"');
    expect(checkSvg).toContain('stroke="#22c55e"');
    expect(checkSvg).toContain("M20 6 9 17l-5-5");

    // *Icon suffix alias resolves to base icon
    const aliasSvg = renderToStaticMarkup(React.createElement(lucide.CheckIcon, { size: 16 }));
    expect(aliasSvg).toContain("M20 6 9 17l-5-5");

    // Unknown icon name never crashes and returns a valid fallback SVG
    const fallbackSvg = renderToStaticMarkup(React.createElement(lucide.TotallyCustomRocketIcon, { size: 20, className: "text-blue-500" }));
    expect(fallbackSvg).toContain("<svg");
    expect(fallbackSvg).toContain('data-lucide="TotallyCustomRocketIcon"');
    expect(fallbackSvg).toContain('width="20"');
  });

  it("reactDocument includes offline Tailwind runtime, lucide-react, clsx, and tailwind-merge shims", async () => {
    const code = `
      import React from "react";
      import { Sparkles, UnknownWidgetIcon } from "lucide-react";
      import clsx from "clsx";
      import { twMerge } from "tailwind-merge";

      export default function Demo() {
        const cls = twMerge(clsx("flex items-center gap-2 p-2 bg-red-500", "p-4 bg-blue-500/20 dark:bg-slate-900"));
        return (
          <div className={cls}>
            <Sparkles size={20} className="text-amber-400" />
            <UnknownWidgetIcon size={16} />
            <span className="text-[15px] font-semibold">Ready</span>
          </div>
        );
      }
    `;
    const html = await reactDocument(code, "tsx", "dark");
    expect(html).toContain('<html class="dark">');
    expect(html).toContain('<style id="rc-tw"></style>');
    expect(html).toContain("MutationObserver");
    expect(html).toContain('"lucide-react"');
    expect(html).toContain('"clsx"');
    expect(html).toContain('"tailwind-merge"');
    // Completely offline: no external CDN script/link tags
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=/i);

    // Execute the runner script (last <script> block) against real React to verify end-to-end rendering
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBe(4);
    const runnerScript = scripts[3];

    let renderedEl: React.ReactElement | null = null;
    const errors: unknown[] = [];
    const mockReactDOM = {
      createRoot: () => ({
        render: (el: React.ReactElement) => {
          renderedEl = el;
        },
      }),
    };
    const mockDoc = {
      getElementById: () => ({}),
      createElement: () => ({ className: "", textContent: "" }),
      body: {
        appendChild: (el: { textContent: string }) => {
          errors.push(el.textContent);
        },
      },
    };
    const mockWin = { addEventListener: () => {} };

    new Function("React", "ReactDOM", "document", "window", runnerScript)(React, mockReactDOM, mockDoc, mockWin);
    expect(errors).toEqual([]);
    expect(renderedEl).not.toBeNull();
    const markup = renderToStaticMarkup(renderedEl!);
    expect(markup).toContain("Ready");
    expect(markup).toContain("p-4 bg-blue-500/20 dark:bg-slate-900");
    expect(markup).toContain('data-lucide="Sparkles"');
    expect(markup).toContain('data-lucide="UnknownWidgetIcon"');
  });
});
