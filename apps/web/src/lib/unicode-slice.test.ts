import { describe, expect, it } from "vitest";

import { parseDictatedHelperBrief } from "@/features/helpers/helper-brief";
import { parseHelperMaterialEntries } from "@/features/helpers/helper-workspace-bar";
import { profilePreview } from "@/features/rooms/chat/profile-card-content";
import { buildSkillMarkdown } from "@/features/skills/skill-frontmatter";
import { agentInitials } from "@/features/wrapped-lingerx/wrapped-visuals";

import {
  firstUnicodeChar,
  sliceUnicodeCodePoints,
  truncateUnicode,
} from "./unicode-slice";

function findInvalidSurrogateIndex(value: string): number {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return i;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return i;
    }
  }
  return -1;
}

function assertValidUtf16WithoutReplacement(value: string) {
  expect(value).not.toContain("\uFFFD");
  expect(findInvalidSurrogateIndex(value)).toBe(-1);
}

describe("unicode-slice helpers", () => {
  const emojiSamples = [
    "🚀 Launch",
    "📌 Pinned item",
    "✅ Done",
    "🛡️ Shield Guard",
    "👨‍👩‍👧‍👦 Family Crew",
    "🇺🇸 Regional Flag",
    "👍🏽 Skin Tone",
  ];

  it("extracts full non-BMP, variation-selector, ZWJ, and regional-flag graphemes", () => {
    expect(firstUnicodeChar("🚀 Launch")).toBe("🚀");
    expect(firstUnicodeChar("📌 Pinned")).toBe("📌");
    expect(firstUnicodeChar("✅ Done")).toBe("✅");
    expect(firstUnicodeChar("🛡️ Shield")).toBe("🛡️");
    expect(firstUnicodeChar("👨‍👩‍👧‍👦 Family")).toBe("👨‍👩‍👧‍👦");
    expect(firstUnicodeChar("🇺🇸 Flag")).toBe("🇺🇸");
    expect(firstUnicodeChar("")).toBe("");

    for (const sample of emojiSamples) {
      assertValidUtf16WithoutReplacement(firstUnicodeChar(sample));
    }
  });

  it("slices and truncates emoji clusters without emitting lone surrogates or U+FFFD", () => {
    const combo = "🚀📌✅🛡️👨‍👩‍👧‍👦abc";
    expect(sliceUnicodeCodePoints(combo, 1)).toBe("🚀");
    expect(sliceUnicodeCodePoints(combo, 4)).toBe("🚀📌✅🛡️");
    expect(sliceUnicodeCodePoints(combo, 5)).toBe("🚀📌✅🛡️👨‍👩‍👧‍👦");
    expect(sliceUnicodeCodePoints(combo, 0)).toBe("");
    expect(truncateUnicode(combo, 5)).toBe("🚀📌✅🛡️👨‍👩‍👧‍👦\u2026");
    expect(truncateUnicode(combo, 20)).toBe(combo);
    expect(truncateUnicode("🚀   📌", 2, "\u2026", { trimEnd: true })).toBe(
      "🚀\u2026",
    );

    // Strips pre-existing malformed lone surrogates cleanly.
    const malformed = `\uD83D🚀\uDC00📌\uD83D`;
    const cleaned = sliceUnicodeCodePoints(malformed, 10);
    expect(cleaned).toBe("🚀📌");
    assertValidUtf16WithoutReplacement(cleaned);
    assertValidUtf16WithoutReplacement(firstUnicodeChar("\uD83D🚀"));
  });

  it("fails closed on NaN, negative, zero, and fractional < 1 limits while handling Infinity", () => {
    const sample = "\uD83D🚀📌👨‍👩‍👧‍👦abc\uDC00";
    const failClosedLimits = [Number.NaN, -5, 0, 0.5, Number.NEGATIVE_INFINITY];

    for (const limit of failClosedLimits) {
      expect(sliceUnicodeCodePoints(sample, limit)).toBe("");
      expect(truncateUnicode(sample, limit)).toBe("");
    }

    expect(sliceUnicodeCodePoints(sample, Number.POSITIVE_INFINITY)).toBe(
      "🚀📌👨‍👩‍👧‍👦abc",
    );
    expect(truncateUnicode(sample, Number.POSITIVE_INFINITY)).toBe("🚀📌👨‍👩‍👧‍👦abc");
  });

  it("runs in linear O(n) time (< 50 ms) on 50,000-character non-BMP emoji input", () => {
    const unit = "🚀📌✅🛡️👨‍👩‍👧‍👦abc";
    const input = unit.repeat(Math.ceil(50_000 / unit.length));
    expect(input.length).toBeGreaterThanOrEqual(50_000);

    const start = performance.now();
    const first = firstUnicodeChar(input);
    const sliced = sliceUnicodeCodePoints(input, 280);
    const truncated = truncateUnicode(input, 280);
    const fullPass = sliceUnicodeCodePoints(input, 50_000);
    const elapsedMs = performance.now() - start;

    expect(first).toBe("🚀");
    expect(truncated.endsWith("\u2026")).toBe(true);
    assertValidUtf16WithoutReplacement(first);
    assertValidUtf16WithoutReplacement(sliced);
    assertValidUtf16WithoutReplacement(truncated);
    assertValidUtf16WithoutReplacement(fullPass);
    expect(elapsedMs).toBeLessThan(50);
  });

  it("keeps modified avatar, helper, skill, and profile helpers free of split surrogates", () => {
    // agentInitials (wrapped-visuals.tsx)
    for (const name of [
      "🚀",
      "🚀📌",
      "👨‍👩‍👧‍👦 Family",
      "🛡️ Guard ✅",
      "📌 Pin Bot",
    ]) {
      const initials = agentInitials(name);
      expect(initials.length).toBeGreaterThan(0);
      assertValidUtf16WithoutReplacement(initials);
    }
    expect(agentInitials("🚀 Launch")).toBe("🚀L");
    expect(agentInitials("👨‍👩‍👧‍👦 Crew")).toBe("👨‍👩‍👧‍👦C");

    // parseDictatedHelperBrief (helper-brief.ts)
    const brief = parseDictatedHelperBrief(
      `Name: ${"🚀".repeat(45)}. Scope: ${"🛡️".repeat(150)}. Job: ${"👨‍👩‍👧‍👦".repeat(250)}`,
    );
    if (brief.name) assertValidUtf16WithoutReplacement(brief.name);
    if (brief.deliverable) {
      assertValidUtf16WithoutReplacement(brief.deliverable);
    }
    assertValidUtf16WithoutReplacement(brief.job);

    // parseHelperMaterialEntries (helper-workspace-bar.tsx)
    const materials = parseHelperMaterialEntries({
      knowledgeSources: [
        {
          agent_actor_id: "agent-1",
          id: "ks-1",
          source_kind: "note",
          title: "🚀 Notes",
          content: `${"a".repeat(119)}🚀📌👨‍👩‍👧‍👦`,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
      memoryMarkdown: `### 🚀 Memory\n${"b".repeat(119)}🛡️✅🚀`,
    });
    expect(materials).toHaveLength(2);
    for (const entry of materials) {
      expect(entry.preview).toBeDefined();
      assertValidUtf16WithoutReplacement(entry.preview!);
    }

    // buildSkillMarkdown (skill-frontmatter.ts)
    const skillMd = buildSkillMarkdown({
      name: "emoji-skill",
      description: `${"x".repeat(1023)}🚀📌🛡️`,
      body: "# Body",
    });
    assertValidUtf16WithoutReplacement(skillMd);

    // profilePreview (profile-card-content.tsx)
    const emptyModule = { overview: "", points: [] };
    const preview = profilePreview({
      name: "🚀 Pilot",
      background: {
        overview: `${"p".repeat(279)}🚀📌👨‍👩‍👧‍👦`,
        points: [],
        timeline: [],
      },
      communication_style: emptyModule,
      working_style: emptyModule,
      preferences: emptyModule,
      writing_style: emptyModule,
    });
    expect(preview).toBeDefined();
    expect(preview!.endsWith("\u2026")).toBe(true);
    assertValidUtf16WithoutReplacement(preview!);
  });
});
