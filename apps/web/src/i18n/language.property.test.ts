import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isLanguage, matchBrowserLanguage, SOURCE_LANGUAGE } from "./language";

// Covers commit 57ad26e46 (browser-language-bcp47-matching-totality).
describe("matchBrowserLanguage property invariants [57ad26e46]", () => {
  const simplifiedChineseTagArb = fc
    .oneof(
      fc.constant("zh"),
      fc.constant("zh-CN"),
      fc.constant("zh-SG"),
      fc
        .constantFrom("CN", "SG", "US", "GB", "MY", "TW", "HK")
        .map((region) => `zh-Hans-${region}`),
      fc.constant("zh-Hans"),
    )
    .chain((tag) => fc.constantFrom(tag, tag.toLowerCase(), tag.toUpperCase()));

  const englishTagArb = fc
    .oneof(
      fc.constant("en"),
      fc
        .constantFrom("US", "GB", "AU", "CA", "SG", "Latn-US")
        .map((suffix) => `en-${suffix}`),
    )
    .chain((tag) => fc.constantFrom(tag, tag.toLowerCase(), tag.toUpperCase()));

  const nonMatchingTagArb = fc.constantFrom(
    "",
    "   ",
    "fr",
    "fr-FR",
    "de-DE",
    "ja-JP",
    "ko-KR",
    "es-ES",
    "zh-TW",
    "zh-HK",
    "zh-MO",
    "zh-Hant",
    "zh-Hant-TW",
    "!!!",
    "123-456",
    "pt_BR",
  );

  const arbitraryTagArb = fc.oneof(
    fc.string({ maxLength: 24 }),
    simplifiedChineseTagArb,
    englishTagArb,
    nonMatchingTagArb,
    fc.constantFrom(
      "zh_CN",
      "zh_SG",
      "en_US",
      "zh-hans_cn",
      "zh--CN",
      "en--US",
      "   zh-CN   ",
    ),
  );

  it("never throws and always returns an offered UI Language", () => {
    fc.assert(
      fc.property(fc.array(arbitraryTagArb, { maxLength: 12 }), (preferred) => {
        const result = matchBrowserLanguage(preferred);
        expect(isLanguage(result)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("maps zh, zh-CN, zh-SG, and zh-Hans-* to zh-CN across casing variants", () => {
    fc.assert(
      fc.property(simplifiedChineseTagArb, (tag) => {
        expect(matchBrowserLanguage([tag])).toBe("zh-CN");
      }),
      { numRuns: 100 },
    );
  });

  it("falls back to English when no preference tag matches an offered language", () => {
    fc.assert(
      fc.property(
        fc.array(nonMatchingTagArb, { maxLength: 10 }),
        (preferred) => {
          expect(matchBrowserLanguage(preferred)).toBe(SOURCE_LANGUAGE);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("honors first-match list precedence regardless of leading non-matches or trailing languages", () => {
    fc.assert(
      fc.property(
        fc.array(nonMatchingTagArb, { maxLength: 6 }),
        fc.oneof(simplifiedChineseTagArb, englishTagArb),
        fc.array(arbitraryTagArb, { maxLength: 6 }),
        (prefix, winner, suffix) => {
          const expected = matchBrowserLanguage([winner]);
          expect(matchBrowserLanguage([...prefix, winner, ...suffix])).toBe(
            expected,
          );
        },
      ),
      { numRuns: 100 },
    );
  });
});
