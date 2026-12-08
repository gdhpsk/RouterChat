import { describe, expect, it } from "vitest";
import { detectLanguage } from "../markdown/autodetect";
import { ensureLanguage, grammarFor, highlightCode, isGrammarLoaded } from "../markdown/highlight";
import { normalizeMath } from "../markdown/runtime";

describe("lazy grammars", () => {
  it("maps fence labels to grammar files", () => {
    expect(grammarFor("ts")).toBe("typescript");
    expect(grammarFor("ps1")).toBe("powershell");
    expect(grammarFor("html")).toBe("xml");
    expect(grammarFor("text")).toBeNull();
    expect(grammarFor("no-such-language")).toBeNull();
  });

  it("loads a grammar on demand and highlights with it", async () => {
    expect(highlightCode("const a = 1;", "rust")).toBeNull();
    expect(await ensureLanguage("rs")).toBe("rust");
    expect(isGrammarLoaded("rust")).toBe(true);
    const nodes = highlightCode("fn main() { let a = 1; }", "rust");
    expect(nodes).not.toBeNull();
    expect(nodes!.length).toBeGreaterThan(1);
  });

  it("auto-detects common languages for unlabelled fences", async () => {
    const py = "import os\n\ndef main():\n    for name in os.listdir('.'):\n        print(name)\n\nif __name__ == '__main__':\n    main()\n";
    expect(await detectLanguage(py)).toBe("python");
    expect(await detectLanguage('{\n  "a": 1\n}')).toBe("json");
    expect(await detectLanguage("SELECT id, name\nFROM users\nWHERE id = 1;")).toBe("sql");
    expect(await detectLanguage("fn main() {\n    let mut x = 1;\n}")).toBe("rust");
    expect(await detectLanguage("Get-ChildItem -Path C:\\ | Where-Object { $_.Length -gt 1 }")).toBe("powershell");
    expect(await detectLanguage("npm install\nnpm run build")).toBe("bash");
    expect(await detectLanguage(".btn {\n  color: red;\n}")).toBe("css");
    expect(await detectLanguage("const add = (a, b) => a + b;")).toBe("javascript");
    expect(await detectLanguage("name: app\nversion: 1\nitems:\n  - a")).toBe("yaml");
  });

  it("does not call plain prose CSS", async () => {
    expect(await detectLanguage("just some words here\nand more words")).not.toBe("css");
  });
});

describe("normalizeMath", () => {
  it("converts \\( \\) and \\[ \\] outside code", () => {
    expect(normalizeMath("a \\(x^2\\) b")).toBe("a $x^2$ b");
    expect(normalizeMath("\\[x\\]")).toBe("\n$$\nx\n$$\n");
    expect(normalizeMath("`\\(x\\)`")).toBe("`\\(x\\)`");
  });
});
