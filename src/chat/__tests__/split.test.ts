import { describe, expect, it } from "vitest";
import { splitMarkdown } from "../markdown/split";

const texts = (r: ReturnType<typeof splitMarkdown>) => r.blocks.map((b) => b.text.trim());

describe("splitMarkdown", () => {
  it("splits paragraphs at blank lines", () => {
    const r = splitMarkdown("Hello\nworld\n\nSecond para\n\nThird", { final: true });
    expect(texts(r)).toEqual(["Hello\nworld", "Second para", "Third"]);
    expect(r.tail).toBeNull();
  });

  it("keeps a closed fence (with blank lines inside) as one block and closes at the fence end", () => {
    const md = "Intro\n```ts\nconst a = 1;\n\nconst b = 2;\n```\nAfter";
    const r = splitMarkdown(md, { final: true });
    expect(texts(r)).toEqual(["Intro", "```ts\nconst a = 1;\n\nconst b = 2;\n```", "After"]);
    const fence = r.blocks[1];
    expect(fence.kind).toBe("fence");
    expect(fence.lang).toBe("ts");
    expect(fence.hasMath).toBe(false);
  });

  it("does not split inside $$ display math", () => {
    const md = "$$\na = b\n\nc = d\n$$\n\nNext";
    const r = splitMarkdown(md, { final: true });
    expect(r.blocks).toHaveLength(2);
    expect(r.blocks[0].hasMath).toBe(true);
    expect(r.blocks[0].text).toContain("c = d");
  });

  it("keeps loose lists together across blank lines", () => {
    const md = "- one\n\n- two\n  continued\n\n- three\n\nAfter list";
    const r = splitMarkdown(md, { final: true });
    expect(texts(r)).toEqual(["- one\n\n- two\n  continued\n\n- three", "After list"]);
  });

  it("keeps table rows together", () => {
    const md = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\ntext";
    const r = splitMarkdown(md, { final: true });
    expect(r.blocks).toHaveLength(2);
    expect(r.blocks[0].text).toContain("| 3 | 4 |");
  });

  it("streaming: an unclosed fence stays in the tail as plain code", () => {
    const md = "Para\n\n```python\nprint(1)\n\nprint(2)\n";
    const r = splitMarkdown(md);
    expect(texts(r)).toEqual(["Para"]);
    expect(r.tail?.inFence).toBe(true);
    expect(r.tail?.lang).toBe("python");
    expect(r.tail?.code).toBe("print(1)\n\nprint(2)\n");
  });

  it("streaming: incomplete last line never closes a block", () => {
    const r = splitMarkdown("Para one\n\nPara two partial");
    expect(texts(r)).toEqual(["Para one"]);
    expect(r.tail?.text).toBe("Para two partial");
    const r2 = splitMarkdown("```js\ncode\n``");
    expect(r2.blocks).toHaveLength(0);
    expect(r2.tail?.inFence).toBe(true);
  });

  it("streaming: an opening fence line still being written is treated as a fence", () => {
    const r = splitMarkdown("Text\n\n```py");
    expect(r.tail?.inFence).toBe(true);
    expect(r.tail?.lang).toBe("py");
  });

  it("is incremental: closed blocks are reused and offsets are stable", () => {
    let r = splitMarkdown("A\n\nB par");
    expect(r.stableEnd).toBe(3);
    const first = r.blocks[0];
    r = splitMarkdown("A\n\nB para\n\n```js\nx\n```\nC", { prev: r });
    expect(r.blocks[0]).toBe(first);
    expect(r.blocks.map((b) => b.start)).toEqual([0, 3, 11]);
    expect(r.tail?.text).toBe("C");
    const fin = splitMarkdown("A\n\nB para\n\n```js\nx\n```\nC", { final: true });
    expect(fin.blocks.map((b) => b.start)).toEqual([0, 3, 11, 23]);
  });

  it("final: an unclosed fence becomes a fence block", () => {
    const r = splitMarkdown("```\nno close\n", { final: true });
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0].kind).toBe("fence");
  });

  it("final: reference definitions render the message as one document", () => {
    const md = "See [x][1].\n\nMore text.\n\n[1]: https://example.com";
    const r = splitMarkdown(md, { final: true });
    expect(r.blocks).toHaveLength(1);
  });

  it("detects math hints per block", () => {
    const r = splitMarkdown("Euler $e^{i\\pi}+1=0$\n\nplain\n\n\\[x^2\\]", { final: true });
    expect(r.blocks.map((b) => b.hasMath)).toEqual([true, false, true]);
  });

  it("fence inside a list item does not split the list", () => {
    const md = "1. step\n   ```sh\n   npm i\n\n   npm t\n   ```\n2. next\n\nEnd";
    const r = splitMarkdown(md, { final: true });
    expect(r.blocks).toHaveLength(2);
    expect(r.blocks[0].text).toContain("2. next");
  });
});
