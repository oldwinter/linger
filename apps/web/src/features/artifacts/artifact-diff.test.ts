import { describe, expect, it } from "vitest";

import { buildSplitDiffRows, computeArtifactDiff } from "./artifact-diff";

describe("computeArtifactDiff", () => {
  it("reports zero changes for identical documents (including CRLF vs LF)", () => {
    const diff = computeArtifactDiff("line 1\r\nline 2", "line 1\nline 2");
    expect(diff.hasChanges).toBe(false);
    expect(diff.changedHunks).toBe(0);
    expect(diff.addedLines).toBe(0);
    expect(diff.removedLines).toBe(0);
    expect(diff.hunks).toEqual([]);
    expect(diff.truncated).toBe(false);
  });

  it("computes exact hunk count, additions, deletions, and line numbers", () => {
    const before = [
      "# Roadmap",
      "Intro paragraph",
      "Unchanged 1",
      "Unchanged 2",
      "Unchanged 3",
      "Unchanged 4",
      "Old target: Q2",
      "Footer",
    ].join("\n");

    const after = [
      "# Q3 Roadmap",
      "Intro paragraph",
      "Unchanged 1",
      "Unchanged 2",
      "Unchanged 3",
      "Unchanged 4",
      "New target: Q3",
      "Added milestone",
      "Footer",
    ].join("\n");

    const diff = computeArtifactDiff(before, after, { contextLines: 1 });
    expect(diff.hasChanges).toBe(true);
    expect(diff.truncated).toBe(false);
    expect(diff.changedHunks).toBe(2);
    expect(diff.removedLines).toBe(2);
    expect(diff.addedLines).toBe(3);
    expect(diff.hunks).toHaveLength(2);
    expect(
      diff.hunks[0]?.lines.some(
        (l) => l.kind === "delete" && l.text === "# Roadmap",
      ),
    ).toBe(true);
    expect(
      diff.hunks[0]?.lines.some(
        (l) => l.kind === "insert" && l.text === "# Q3 Roadmap",
      ),
    ).toBe(true);
  });

  it("aligns deleted and inserted lines into side-by-side rows cleanly", () => {
    const diff = computeArtifactDiff("a\nold1\nold2\nb", "a\nnew1\nb");
    const rows = buildSplitDiffRows(diff.hunks[0]!.lines);
    expect(rows[0]?.before?.text).toBe("a");
    expect(rows[0]?.after?.text).toBe("a");
    expect(rows[1]?.before?.kind).toBe("delete");
    expect(rows[1]?.after?.kind).toBe("insert");
    expect(rows[2]?.before?.kind).toBe("delete");
    expect(rows[2]?.after).toBeNull();
    expect(rows[3]?.before?.text).toBe("b");
    expect(rows[3]?.after?.text).toBe("b");
  });

  it("degrades gracefully without hanging on large documents beyond threshold", () => {
    const before = Array.from({ length: 3000 }, (_, i) => `old line ${i}`).join(
      "\n",
    );
    const after = Array.from({ length: 3000 }, (_, i) => `new line ${i}`).join(
      "\n",
    );

    const start = performance.now();
    const diff = computeArtifactDiff(before, after, {
      maxDpCells: 10_000,
      maxLinesPerSide: 500,
    });
    const elapsedMs = performance.now() - start;

    expect(diff.truncated).toBe(true);
    expect(diff.hasChanges).toBe(true);
    expect(diff.removedLines).toBe(3000);
    expect(diff.addedLines).toBe(3000);
    expect(elapsedMs).toBeLessThan(200);
  });
});
