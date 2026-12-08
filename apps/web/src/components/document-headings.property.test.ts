import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  documentHeadingsEqual,
  type DocumentHeading,
} from "./document-headings";

const headingArb: fc.Arbitrary<DocumentHeading> = fc.record({
  id: fc.string({ maxLength: 24 }),
  level: fc.integer({ min: 1, max: 6 }),
  text: fc.oneof(
    fc.string({ maxLength: 32 }),
    fc.constant("\u6807\u9898 \u4e00"),
  ),
});

const headingListArb = fc.array(headingArb, { maxLength: 16 });

function cloneHeadings(
  headings: readonly DocumentHeading[],
): DocumentHeading[] {
  return headings.map((heading) => ({
    id: heading.id,
    level: heading.level,
    text: heading.text,
  }));
}

// Covers commit fd65469fe (document-headings-structural-equality).
describe("documentHeadingsEqual property invariants [fd65469fe]", () => {
  it("forms an equivalence relation matching exact index-wise structural equality", () => {
    fc.assert(
      fc.property(headingListArb, headingListArb, (a, b) => {
        const aClone = cloneHeadings(a);
        const aSecondClone = cloneHeadings(a);

        // Reflexivity (both same reference and structurally cloned)
        expect(documentHeadingsEqual(a, a)).toBe(true);
        expect(documentHeadingsEqual(a, aClone)).toBe(true);

        // Symmetry
        const ab = documentHeadingsEqual(a, b);
        const ba = documentHeadingsEqual(b, a);
        expect(ab).toBe(ba);

        // Transitivity on equal lists
        expect(documentHeadingsEqual(aClone, aSecondClone)).toBe(true);
        expect(documentHeadingsEqual(a, aSecondClone)).toBe(true);

        // Exact oracle
        const expected =
          a.length === b.length &&
          a.every(
            (item, index) =>
              item.id === b[index]!.id &&
              item.level === b[index]!.level &&
              item.text === b[index]!.text,
          );
        expect(ab).toBe(expected);
      }),
      { numRuns: 100 },
    );
  });

  it("detects any single-field mutation or length change", () => {
    fc.assert(
      fc.property(
        fc.array(headingArb, { minLength: 1, maxLength: 12 }),
        fc.nat(),
        fc.constantFrom("id", "level", "text", "push", "pop"),
        (headings, rawIndex, mutation) => {
          const mutated = cloneHeadings(headings);
          const index = rawIndex % mutated.length;
          const target = mutated[index]!;

          if (mutation === "id") {
            target.id = `${target.id}-mutated`;
          } else if (mutation === "level") {
            target.level = target.level === 6 ? 1 : target.level + 1;
          } else if (mutation === "text") {
            target.text = `${target.text}!`;
          } else if (mutation === "push") {
            mutated.push({ id: "extra", level: 2, text: "Extra" });
          } else {
            mutated.pop();
          }

          expect(documentHeadingsEqual(headings, mutated)).toBe(false);
          expect(documentHeadingsEqual(mutated, headings)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });
});
