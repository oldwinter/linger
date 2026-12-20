import { describe, expect, it } from "vitest";

import { startsMentionToken } from "./mention-boundary";

const boundaryTexts = [
  "",
  "a",
  "foo\nbar",
  "cafe\u0301",
  "\u6f22\u5b57",
  "\u{1f375}\u{1f30d}",
  "\ud800x\udfff",
];

describe("startsMentionToken valid UTF-16 index boundaries", () => {
  it.each(boundaryTexts)(
    "does not throw at any valid code-unit boundary in %j",
    (text) => {
      for (let index = 0; index <= text.length; index += 1) {
        expect(() => startsMentionToken(text, index)).not.toThrow();
      }
    },
  );
});
