import { describe, expect, it } from "vitest";

import {
  buildSplitDiffRows,
  collapseUnchangedContext,
  computeInlineDiff,
  computeLineDiff,
  extractWikiChangeLogEntries,
} from "./wiki-diff";

describe("wiki-diff", () => {
  it("computes added, removed, and unchanged lines with inline spans", () => {
    const before = [
      "# LingerX",
      "",
      "- Current release: v0.3.1",
      "- Owner: Sponsor",
    ].join("\n");
    const after = [
      "# LingerX",
      "",
      "- Current release: v0.3.3",
      "- Owner: Sponsor",
      "- Added Personal Wiki Evolution Timeline",
    ].join("\n");

    const result = computeLineDiff(before, after);
    expect(result.simplified).toBe(false);
    expect(result.stats).toEqual({ added: 2, removed: 1, unchanged: 3 });

    const removed = result.lines.find((line) => line.kind === "removed");
    const modifiedAdded = result.lines.find(
      (line) => line.kind === "added" && line.text.includes("v0.3.3"),
    );
    expect(removed?.oldLine).toBe(3);
    expect(removed?.inlineSpans?.some((span) => span.kind === "removed")).toBe(
      true,
    );
    expect(
      modifiedAdded?.inlineSpans?.some(
        (span) => span.kind === "added" && span.text.includes("3"),
      ),
    ).toBe(true);
  });

  it("reports zero changes for identical documents", () => {
    const doc = "# Same\n\nNo changes here.\n";
    const result = computeLineDiff(doc, doc);
    expect(result.stats).toEqual({ added: 0, removed: 0, unchanged: 3 });
    expect(result.lines.every((line) => line.kind === "context")).toBe(true);
  });

  it("computes word-level inline diff spans", () => {
    const { beforeSpans, afterSpans } = computeInlineDiff(
      "Status: draft (Q3)",
      "Status: published (Q4)",
    );
    expect(beforeSpans.map((span) => span.text).join("")).toBe(
      "Status: draft (Q3)",
    );
    expect(afterSpans.map((span) => span.text).join("")).toBe(
      "Status: published (Q4)",
    );
    expect(
      beforeSpans.some(
        (span) => span.kind === "removed" && span.text === "draft",
      ),
    ).toBe(true);
    expect(
      afterSpans.some(
        (span) => span.kind === "added" && span.text === "published",
      ),
    ).toBe(true);
  });

  it("aligns side-by-side split rows across paired edits and uneven blocks", () => {
    const diff = computeLineDiff("a\nold-1\nold-2\nb\n", "a\nnew-1\nb\n");
    const rows = buildSplitDiffRows(diff.lines);
    expect(rows).toHaveLength(4);
    expect(rows[0]?.left?.text).toBe("a");
    expect(rows[0]?.right?.text).toBe("a");
    expect(rows[1]?.left?.text).toBe("old-1");
    expect(rows[1]?.right?.text).toBe("new-1");
    expect(rows[2]?.left?.text).toBe("old-2");
    expect(rows[2]?.right).toBeNull();
    expect(rows[3]?.left?.text).toBe("b");
  });

  it("collapses long unchanged sections around edits", () => {
    const before = Array.from(
      { length: 20 },
      (_, idx) => `Line ${idx + 1}`,
    ).join("\n");
    const afterLines = before.split("\n");
    afterLines[10] = "Line 11 updated";
    const diff = computeLineDiff(before, afterLines.join("\n"));

    const segments = collapseUnchangedContext(diff.lines, 2);
    const collapsed = segments.filter(
      (segment) => segment.kind === "collapsed",
    );
    expect(collapsed.length).toBeGreaterThanOrEqual(2);
    expect(
      collapsed.reduce((total, item) => total + item.count, 0),
    ).toBeGreaterThan(8);
  });

  it("falls back to simplified diff for huge unrelated documents", () => {
    const before = Array.from({ length: 600 }, (_, i) => `old-${i}`).join("\n");
    const after = Array.from({ length: 600 }, (_, i) => `new-${i}`).join("\n");
    const result = computeLineDiff(before, after);
    expect(result.simplified).toBe(true);
    expect(result.stats).toEqual({ added: 600, removed: 600, unchanged: 0 });
  });

  it("extracts dated and undated Change Log bullet entries", () => {
    const markdown = [
      "# LingerX",
      "",
      "## Summary",
      "- Not a changelog entry",
      "",
      "## Change Log",
      "- **2026-12-06**: Shipped v0.3.3 release and Wiki P2 plan",
      "- 2026-12-04 - Initialized Personal Wiki summary",
      "- General refresh note without date",
      "",
      "## References",
      "- Ignore after next section",
    ].join("\n");

    expect(extractWikiChangeLogEntries(markdown)).toEqual([
      {
        date: "2026-12-06",
        summary: "Shipped v0.3.3 release and Wiki P2 plan",
      },
      {
        date: "2026-12-04",
        summary: "Initialized Personal Wiki summary",
      },
      {
        summary: "General refresh note without date",
      },
    ]);
  });
});
