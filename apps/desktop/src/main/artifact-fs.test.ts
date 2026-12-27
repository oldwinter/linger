import { describe, expect, it } from "vitest";

import {
  sanitizeFolderSegment,
  splitFilenameStemAndExt,
} from "./artifact-fs.js";

describe("artifact-fs filename sanitization", () => {
  it("guards Windows reserved device names even with trailing spaces or dots before the first dot", () => {
    const reservedCases: ReadonlyArray<readonly [string, string]> = [
      ["con .pdf", "_con .pdf"],
      ["nul   .md", "_nul   .md"],
      ["aux .tar.gz", "_aux .tar.gz"],
      ["COM1 .txt", "_COM1 .txt"],
      ["lpt9   .pdf", "_lpt9   .pdf"],
      ["  prn  .docx  ", "_prn  .docx"],
      [".. . con . .pdf", "_con . .pdf"],
      ["CON", "_CON"],
      ["nul.txt", "_nul.txt"],
      ["COM0 .log", "_COM0 .log"],
      ["LPT0.txt", "_LPT0.txt"],
      ["COM\u00B9.pdf", "_COM\u00B9.pdf"],
      ["COM\u00B2 .txt", "_COM\u00B2 .txt"],
      ["COM\u00B3   .md", "_COM\u00B3   .md"],
      ["LPT\u00B9 .pdf", "_LPT\u00B9 .pdf"],
      ["LPT\u00B2.doc", "_LPT\u00B2.doc"],
      ["LPT\u00B3  .tar.gz", "_LPT\u00B3  .tar.gz"],
    ];

    for (const [input, expected] of reservedCases) {
      expect(
        sanitizeFolderSegment(input),
        `input=${JSON.stringify(input)}`,
      ).toBe(expected);
    }
  });

  it("keeps reserved names guarded when truncating oversized filenames", () => {
    const longReserved = `CON${" ".repeat(170)}.pdf`;
    const result = sanitizeFolderSegment(longReserved);
    expect(result.startsWith("_CON")).toBe(true);
    expect(result.endsWith(".pdf")).toBe(true);
    expect(result.length).toBeLessThanOrEqual(160);

    // Truncating a trailing non-space character off a padded stem must not expose bare CON.
    const truncatedToReserved = sanitizeFolderSegment(`CON${" ".repeat(157)}x`);
    expect(truncatedToReserved).toBe("_CON");

    const truncatedExtToReserved = sanitizeFolderSegment(
      `CON${" ".repeat(153)}x.pdf`,
    );
    expect(truncatedExtToReserved).toBe("_CON.pdf");
  });

  it("preserves normal filenames without false positives", () => {
    expect(sanitizeFolderSegment("console.log")).toBe("console.log");
    expect(sanitizeFolderSegment("config.json")).toBe("config.json");
    expect(sanitizeFolderSegment("auxiliary-notes.md")).toBe(
      "auxiliary-notes.md",
    );
    expect(sanitizeFolderSegment("com10.txt")).toBe("com10.txt");
    expect(sanitizeFolderSegment("lpt10 .pdf")).toBe("lpt10 .pdf");
    expect(sanitizeFolderSegment("annual report v2.1.pdf")).toBe(
      "annual report v2.1.pdf",
    );
    expect(sanitizeFolderSegment("   ...   ")).toBe("");
    expect(sanitizeFolderSegment("..")).toBe("");
  });

  it("splits stems and extensions cleanly", () => {
    expect(splitFilenameStemAndExt("report.pdf")).toEqual({
      ext: ".pdf",
      stem: "report",
    });
    expect(splitFilenameStemAndExt("README")).toEqual({
      ext: "",
      stem: "README",
    });
  });
});
