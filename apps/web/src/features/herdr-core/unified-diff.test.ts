import { describe, expect, it } from "vitest";

import {
  collectDiffSnippet,
  formatDiffLineAnnotation,
  parseUnifiedDiff,
} from "./unified-diff";

describe("unified-diff helpers", () => {
  it("parses multi-file unified diffs with accurate old and new line numbers", () => {
    const patch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 111..222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,4 +10,5 @@ export function run() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " return a + b;",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,1 +1,2 @@",
      " # Title",
      "+Updated docs",
    ].join("\n");

    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(2);

    const app = files[0]!;
    expect(app.filePath).toBe("src/app.ts");
    expect(app.additions).toBe(2);
    expect(app.deletions).toBe(1);

    const addedLine = app.lines.find((l) => l.raw === "+const b = 20;");
    expect(addedLine).toMatchObject({
      kind: "add",
      oldLine: null,
      newLine: 11,
    });
    const removedLine = app.lines.find((l) => l.raw === "-const b = 2;");
    expect(removedLine).toMatchObject({
      kind: "remove",
      oldLine: 11,
      newLine: null,
    });
    const trailingContext = app.lines.find((l) => l.raw === " return a + b;");
    expect(trailingContext).toMatchObject({
      kind: "context",
      oldLine: 12,
      newLine: 13,
    });

    const readme = files[1]!;
    expect(readme.filePath).toBe("README.md");
    expect(readme.additions).toBe(1);
    expect(readme.deletions).toBe(0);
  });

  it("collects bounded same-hunk context snippets and formats review annotations safely", () => {
    const patch = [
      "diff --git a/src/util.ts b/src/util.ts",
      "--- a/src/util.ts",
      "+++ b/src/util.ts",
      "@@ -1,3 +1,3 @@",
      " const x = `tick`;",
      "-const y = ```triple```;",
      "+const y = ```updated```;",
      " export { x, y };",
    ].join("\n");

    const files = parseUnifiedDiff(patch);
    const lines = files[0]!.lines;
    const targetIdx = lines.findIndex((l) => l.raw.startsWith("+const y"));
    const snippet = collectDiffSnippet(lines, targetIdx, 2);
    expect(snippet).toEqual([
      " const x = `tick`;",
      "-const y = ```triple```;",
      "+const y = ```updated```;",
      " export { x, y };",
    ]);

    const formatted = formatDiffLineAnnotation({
      filePath: "src/util.ts",
      lineNumber: 2,
      side: "new",
      branch: "linger/9a6d881d-diff",
      snippet,
      comment: "Avoid triple backticks here.",
    });

    expect(formatted).toContain(
      "Review note on `src/util.ts:2` (linger/9a6d881d-diff):",
    );
    expect(formatted).toContain("````diff");
    expect(formatted).toContain("Avoid triple backticks here.");
  });
});
