import { describe, expect, it } from "vitest";

import {
  documentFileName,
  documentLogicalTitle,
  documentRepresentationFormat,
} from "./document-display-name";

describe("document-display-name", () => {
  it("strips matching representation extension for editable documents", () => {
    const doc = {
      format: "blocknote" as const,
      representation_format: undefined as unknown as string,
      title: "  Release Plan.md  ",
    };

    expect(documentRepresentationFormat(doc)).toBe("markdown");
    expect(documentLogicalTitle(doc)).toBe("Release Plan");
    expect(documentFileName(doc)).toBe("Release Plan.md");
  });

  it("handles null, undefined, and non-string document.title without throwing (#1732)", () => {
    const nullTitleDoc = {
      format: "markdown" as const,
      representation_format: "markdown",
      title: null as unknown as string,
    };
    const undefinedTitleDoc = {
      format: "markdown" as const,
      representation_format: "markdown",
      title: undefined as unknown as string,
    };
    const numericTitleDoc = {
      draft_capability: "none" as const,
      format: "markdown" as const,
      representation_format: "markdown",
      title: 42 as unknown as string,
    };

    expect(documentLogicalTitle(nullTitleDoc)).toBe("");
    expect(documentFileName(nullTitleDoc)).toBe(".md");
    expect(documentLogicalTitle(undefinedTitleDoc)).toBe("");
    expect(documentLogicalTitle(numericTitleDoc)).toBe("");
    expect(
      documentLogicalTitle(
        null as unknown as Parameters<typeof documentLogicalTitle>[0],
      ),
    ).toBe("");
  });
});
