import { describe, expect, it } from "vitest";
import {
  baseline,
  cite,
  compare,
  digest,
  paragraphs,
  proposal,
  type Publication,
} from "./model";

function note(content: string) {
  return {
    vaultId: "lvlt_pricing_1",
    relativePath: "Pricing.md",
    version: digest(content),
    passages: paragraphs(content),
  };
}

const old = note("# Prices\nThe monthly plan costs $15.\n\nAvailable now.");
const saved = baseline(old, 1);
describe("citation anchors", () => {
  it("retains original lines for headings, lists and wrapped paragraphs", () => {
    expect(paragraphs("# A\r\n- B\r\n  wrapped\r\n- C\n\nText\n")).toEqual([
      { start: 1, end: 1, text: "# A" },
      { start: 2, end: 3, text: "- B\n  wrapped" },
      { start: 4, end: 4, text: "- C" },
      { start: 6, end: 6, text: "Text" },
    ]);
  });
  it("separates moved paragraphs and unrelated edits from changed evidence", () => {
    expect(
      compare(
        saved,
        note("# Prices\nThe monthly plan costs $15.\n\nUpdated appendix."),
      ),
    ).toMatchObject({ kind: "unchanged" });
    expect(
      compare(saved, note("Appendix\n\n# Prices\nThe monthly plan costs $15.")),
    ).toMatchObject({ kind: "moved", passage: { start: 4 } });
    expect(
      compare(saved, note("Appendix\n\n# Prices\nThe monthly plan costs $19.")),
    ).toMatchObject({ kind: "changed", passage: { start: 4 } });
  });
  it("does not silently substitute a deleted, ambiguous or duplicate passage", () => {
    for (const text of [
      "",
      "# Prices\nDiscontinued.\n\nAvailable now.",
      "The monthly plan costs $19.\n\nThe monthly plan costs $11.",
      "The monthly plan costs $15.\n\nThe monthly plan costs $15.",
    ]) {
      expect(compare(saved, note(text)).kind).toBe("unresolved");
    }
    const repeated = note("One claim\n\nOne claim");
    expect(
      compare(baseline(repeated, 0), note("Changed\n\nOne claim")).kind,
    ).toBe("unresolved");
  });
  it("handles compact unsegmented writing", () => {
    const cn = "\u6708\u5ea6\u9884\u7b97\u4e3a";
    expect(compare(baseline(note(cn + "100"), 0), note(cn + "120")).kind).toBe(
      "changed",
    );
  });
  it("preserves the rest of the conclusion and treats replacement syntax as text", () => {
    const claim = paragraphs(
      "Confirmed. The monthly plan costs $15. Verify before paying.",
    )[0]!;
    const publication: Publication = {
      id: "doc",
      kind: "wiki",
      version: "v1",
      title: "Pricing",
      locked: false,
      passages: [claim],
    };
    const row = cite(old, 1, publication, claim);
    const next = note("The monthly plan costs $&.").passages[0]!;
    expect(proposal(row, next)).toBe(
      "Confirmed. The monthly plan costs $&. Verify before paying.",
    );
    expect(
      proposal(
        { ...row, claim: { ...claim, text: "A different summary" } },
        next,
      ),
    ).toBe(next.text);
  });
});
