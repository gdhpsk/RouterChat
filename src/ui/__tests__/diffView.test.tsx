import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DiffLine } from "../../core/types";
import { DiffView, type DiffComment } from "../DiffView";

const html = (el: JSX.Element) => renderToStaticMarkup(el);

const SAMPLE_LINES: DiffLine[] = [
  { type: "ctx", text: "const x = 1;", a: 1, b: 1 },
  { type: "del", text: "const y = 2;", a: 2 },
  { type: "add", text: "const y = 42;", b: 2 },
  { type: "gap", text: "@@ -10,2 +10,2 @@" },
  { type: "ctx", text: "export { x, y };", a: 10, b: 10 },
];

describe("DiffView ARIA semantics and inline comments", () => {
  it("uses valid ARIA table -> rowgroup -> row -> cell hierarchy in unified mode", () => {
    const out = html(<DiffView lines={SAMPLE_LINES} path="src/example.ts" />);
    expect(out).toContain('role="table"');
    expect(out).toContain('role="rowgroup"');
    expect(out).toContain('role="row"');
    expect(out).toContain('role="cell"');
    // rowgroup wraps the rows immediately inside role="table"
    expect(out).toMatch(/role="table"[^>]*><div[^>]*role="rowgroup"/);
    // every line cell and gap cell has role="cell"
    expect(out).toMatch(/class="ui-diff-gap-text" role="cell"/);
    expect(out).toMatch(/class="ui-diff-text" role="cell"/);
    expect(out).toMatch(/class="ui-diff-ln" role="cell"/);
    expect(out).toMatch(/class="ui-diff-sign" role="cell"/);
  });

  it("uses valid ARIA table -> rowgroup -> row -> cell hierarchy in split mode and empty state", () => {
    const splitOut = html(<DiffView lines={SAMPLE_LINES} mode="split" path="src/example.ts" />);
    expect(splitOut).toMatch(/role="table"[^>]*><div[^>]*role="rowgroup"/);
    expect(splitOut).toContain('class="ui-diff-row ui-diff-split" role="row"');
    expect(splitOut).toMatch(/class="ui-diff-text ui-diff-half ui-diff-del" role="cell"/);
    expect(splitOut).toMatch(/class="ui-diff-text ui-diff-half ui-diff-add" role="cell"/);

    const emptyOut = html(<DiffView lines={[]} />);
    expect(emptyOut).toMatch(/role="table"[^>]*><div[^>]*role="rowgroup"><div class="ui-diff-empty" role="row"><div role="cell">No changes<\/div><\/div><\/div>/);
  });

  it("remains backward-compatible without comment props", () => {
    const out = html(<DiffView lines={SAMPLE_LINES} />);
    expect(out).not.toContain("ui-diff--commentable");
    expect(out).not.toContain("ui-diff-add-comment");
    expect(out).not.toContain("ui-diff-comment-card");
    expect(out).not.toContain("ui-diff-comment-row");
  });

  it("renders existing inline comments in unified mode with optional delete buttons", () => {
    const comments: DiffComment[] = [
      { id: "c1", line: 2, side: "old", text: "Why remove y = 2?" },
      { id: "c2", line: 2, side: "new", text: "Magic number 42 should be a constant." },
      { id: "c3", line: 10, side: "new", text: "Looks good!" },
    ];
    const withoutDelete = html(<DiffView lines={SAMPLE_LINES} comments={comments} />);
    expect(withoutDelete).toContain("Why remove y = 2?");
    expect(withoutDelete).toContain("Magic number 42 should be a constant.");
    expect(withoutDelete).toContain("Looks good!");
    expect(withoutDelete).toContain('class="ui-diff-comment-row" role="row"');
    expect(withoutDelete).toContain('class="ui-diff-comment-cell" role="cell"');
    expect(withoutDelete).not.toContain("ui-diff-comment-del");

    const withDelete = html(<DiffView lines={SAMPLE_LINES} comments={comments} onDeleteComment={() => {}} />);
    expect(withDelete).toContain("ui-diff-comment-del");
    expect(withDelete).toContain('aria-label="Remove comment on line 2"');
  });

  it("renders existing inline comments in split mode aligned to old/new columns", () => {
    const comments: DiffComment[] = [
      { id: "c-old", line: 2, side: "old", text: "Old side note" },
      { id: "c-new", line: 2, side: "new", text: "New side note" },
    ];
    const out = html(<DiffView lines={SAMPLE_LINES} mode="split" comments={comments} onDeleteComment={() => {}} />);
    expect(out).toContain('class="ui-diff-comment-row ui-diff-comment-row--split" role="row"');
    expect(out).toMatch(/class="ui-diff-comment-slot" role="cell">.*Old side note.*class="ui-diff-comment-slot" role="cell">.*New side note/);
  });

  it("renders + gutter comment triggers in unified and split modes when onAddComment is provided", () => {
    const unified = html(<DiffView lines={SAMPLE_LINES} onAddComment={() => {}} />);
    expect(unified).toContain("ui-diff--commentable");
    expect(unified).toContain('class="ui-diff-add-comment"');
    expect(unified).toContain('aria-label="Add comment on line 2"');

    const split = html(<DiffView lines={SAMPLE_LINES} mode="split" onAddComment={() => {}} />);
    expect(split).toContain("ui-diff--commentable");
    expect(split).toContain('aria-label="Add comment on old line 2"');
    expect(split).toContain('aria-label="Add comment on new line 2"');
  });
});
