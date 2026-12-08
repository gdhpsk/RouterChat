import { describe, expect, it } from "vitest";
import { blockExcerpt, buildPlanFeedback, splitPlanBlocks } from "../planBlocks";

const plan = `## Plan

Fix the MCP reconnect loop
in two steps.

1. Add a retry to \`connect()\`
   with backoff
2. Add tests
   - unit test for retry
   - integration test

\`\`\`ts
await reconnect(server);

return connect(server);
\`\`\`

| File | Change |
| --- | --- |
| mcp.ts | retry |

> Risk: none
---
- [ ] Ship it`;

describe("plan blocks", () => {
  const blocks = splitPlanBlocks(plan);

  it("splits headings, paragraphs, list items (with nested lines), code, tables, quotes and rules", () => {
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "paragraph", "item", "item", "code", "table", "quote", "rule", "item"]);
    expect(blocks[1].text).toBe("Fix the MCP reconnect loop\nin two steps.");
    expect(blocks[2].text).toBe("1. Add a retry to `connect()`\n   with backoff");
    expect(blocks[3].text).toContain("- integration test");
    expect(blocks[4].text.split("\n")).toHaveLength(5); // blank line inside the fence stays in the block
  });

  it("builds feedback quoting commented blocks in order, then the general note", () => {
    const fb = buildPlanFeedback(blocks, { 3: "Skip the integration test", 2: "No backoff, just one retry", 5: "  " }, "Looks good otherwise");
    expect(fb).toBe('On "Add a retry to connect()":\nNo backoff, just one retry\n\nOn "Add tests":\nSkip the integration test\n\nOverall:\nLooks good otherwise');
    expect(buildPlanFeedback(blocks, {}, "just this")).toBe("just this");
    expect(buildPlanFeedback(blocks, {})).toBe("");
  });

  it("excerpts strip markdown markers", () => {
    expect(blockExcerpt(blocks[0])).toBe("Plan");
    expect(blockExcerpt(blocks[8])).toBe("[ ] Ship it");
    expect(blockExcerpt({ kind: "paragraph", text: "x".repeat(200) }).length).toBe(120);
  });
});
