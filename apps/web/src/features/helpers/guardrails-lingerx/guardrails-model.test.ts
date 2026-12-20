import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";

import {
  addNeverRedlineToInstructions,
  extractGuardrailSection,
  findMountedStyleSource,
  limitUtf16Length,
  MAX_NEVER_REDLINE_LENGTH,
  MAX_NEVER_REDLINES,
  MAX_PERMANENT_RULES,
  normalizeNeverRedline,
  parseMarkdownHeadingTitle,
  removeGuardrailFromInstructions,
  replaceGuardrailSection,
  stripDanglingSurrogates,
  stripMarkdownListPrefix,
  summarizeActiveGuardrails,
  truncateDisplayCodePoints,
} from "./guardrails-model";

describe("guardrails-model O(n) parser and mutations", () => {
  it("extracts English and Chinese Never and Permanent Rules sections with mixed bullets", () => {
    const instructions = [
      "Primary instructions stay intact.",
      "",
      "## \u7ea2\u7ebf",
      "<!-- comment should be ignored -->",
      "- Never send emails without approval",
      "* [x] Never fabricate benchmark numbers",
      "1. Never delete original files",
      "2) Never leak private keys",
      "",
      "```markdown",
      "## Never",
      "- Heading inside fenced code block must be ignored",
      "```",
      "",
      "## \u6c38\u4e45\u89c4\u5219",
      "+ Lead with the conclusion first",
      "- [ ] Keep summaries under 5 bullets",
    ].join("\n");

    expect(extractGuardrailSection(instructions, "never")).toEqual([
      "Never send emails without approval",
      "Never fabricate benchmark numbers",
      "Never delete original files",
      "Never leak private keys",
    ]);
    expect(extractGuardrailSection(instructions, "permanent")).toEqual([
      "Lead with the conclusion first",
      "Keep summaries under 5 bullets",
    ]);
  });

  it("preserves unrelated sections and fenced code blocks when removing items and drops empty section headers", () => {
    const instructions = [
      "Intro paragraph.",
      "",
      "```md",
      "## Never",
      "- keep code example untouched",
      "```",
      "",
      "## Never",
      "- Only redline",
      "",
      "## Permanent Rules",
      "- Stay concise",
    ].join("\n");

    const removed = removeGuardrailFromInstructions(
      instructions,
      "never",
      "only redline",
    );
    expect(removed.removed).toBe(true);
    expect(removed.instructions).toContain("Intro paragraph.");
    expect(removed.instructions).toContain("- keep code example untouched");
    expect(removed.instructions).toContain(
      "## Permanent Rules\n- Stay concise",
    );
    expect(extractGuardrailSection(removed.instructions, "never")).toEqual([]);
    // Only the fenced code block's `## Never` remains; top-level section header was removed.
    expect(removed.instructions.split("## Never").length - 1).toBe(1);
  });

  it("handles deduplication (case-insensitive) and enforces max caps", () => {
    const existing = Array.from(
      { length: MAX_NEVER_REDLINES },
      (_, idx) => `Rule ${idx + 1}`,
    );
    const fullDoc = replaceGuardrailSection("Base", "never", existing);

    const dup = addNeverRedlineToInstructions(fullDoc, "rule 1");
    expect(dup.status).toBe("duplicate");

    const full = addNeverRedlineToInstructions(fullDoc, "Rule 99");
    expect(full.status).toBe("full");

    const manyRules = Array.from(
      { length: MAX_PERMANENT_RULES + 5 },
      (_, idx) => `Permanent ${idx + 1}`,
    );
    const cappedDoc = replaceGuardrailSection("", "permanent", manyRules);
    expect(extractGuardrailSection(cappedDoc, "permanent")).toHaveLength(
      MAX_PERMANENT_RULES,
    );
  });

  it("finishes 10,000-char adversarial ReDoS inputs in well under 50 ms", () => {
    const adversarialHeading = `# ${" ".repeat(10_000)}!`;
    const adversarialBullets = `## Never\n${"- ".repeat(5_000)}x`;
    const adversarialTrailingHashes = `## ${"a ".repeat(4_000)}${"#".repeat(2_000)}`;
    const adversarialCombined = [
      adversarialHeading,
      adversarialBullets,
      adversarialTrailingHashes,
    ].join("\n");

    const start = performance.now();
    expect(parseMarkdownHeadingTitle(adversarialHeading.trim())).toBe("!");
    expect(
      stripMarkdownListPrefix(`${"- ".repeat(5_000)}x`).length,
    ).toBeGreaterThan(0);
    const extracted = extractGuardrailSection(adversarialCombined, "never");
    const updated = replaceGuardrailSection(adversarialCombined, "never", [
      "Safe redline",
    ]);
    const elapsedMs = performance.now() - start;

    expect(extracted.length).toBe(1);
    expect(updated).toContain("- Safe redline");
    expect(elapsedMs).toBeLessThan(50);
  });

  it("truncates and caps non-BMP emojis without lone UTF-16 surrogates or URIError", () => {
    const emojis = "\u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F}";
    const sample = `Guard ${emojis} ${emojis.repeat(30)} end`;

    for (let maxCp = 1; maxCp <= 25; maxCp += 1) {
      const truncated = truncateDisplayCodePoints(sample, maxCp);
      expect(() => encodeURIComponent(truncated)).not.toThrow();
    }

    // Exercise odd and even UTF-16 cutoffs that land inside surrogate pairs.
    for (let utf16Cap = 1; utf16Cap <= 24; utf16Cap += 1) {
      const clipped = limitUtf16Length(sample, utf16Cap);
      expect(clipped.length).toBeLessThanOrEqual(utf16Cap);
      expect(() => encodeURIComponent(clipped)).not.toThrow();
    }

    const normalized = normalizeNeverRedline(`${emojis.repeat(90)}`);
    expect(normalized.length).toBeLessThanOrEqual(MAX_NEVER_REDLINE_LENGTH);
    expect(() => encodeURIComponent(normalized)).not.toThrow();

    // Explicitly strip corrupted lone high and low surrogates.
    const corrupted = `ok\uD83Dbad\uDE80end${emojis}`;
    const cleaned = stripDanglingSurrogates(corrupted);
    expect(cleaned).toBe(`okbadend${emojis}`);
    expect(() => encodeURIComponent(cleaned)).not.toThrow();
  });

  it("aggregates active guardrails across agent instructions, active global rules, and mounted style", () => {
    const summary = summarizeActiveGuardrails({
      globalRules: [
        { id: "g-1", status: "active", text: "Confirm external sends" },
        { id: "g-2", status: "archived", text: "Inactive rule" },
        { id: "g-3", status: "active", text: "Stay concise" },
      ],
      instructions: [
        "## Never",
        "- Never fabricate citations",
        "",
        "## Permanent Rules",
        "- Stay concise",
      ].join("\n"),
      knowledgeSources: [
        {
          id: "ks-1",
          provenance_label: "style-profile.md",
          source_kind: "note",
          title: "Personal Writing Style Profile",
        },
        null,
      ],
    });

    expect(summary.neverRedlines).toEqual(["Never fabricate citations"]);
    // Duplicate "Stay concise" deduplicated across agent & global rules.
    expect(summary.permanentRules).toHaveLength(2);
    expect(summary.permanentRules[0]).toMatchObject({
      source: "agent",
      text: "Stay concise",
    });
    expect(summary.permanentRules[1]).toMatchObject({
      globalRuleId: "g-1",
      source: "global",
      text: "Confirm external sends",
    });
    expect(summary.mountedStyle?.id).toBe("ks-1");
    expect(summary.totalCount).toBe(4);
    expect(
      findMountedStyleSource([
        { id: "doc-1", source_kind: "document", title: "Spec" },
      ]),
    ).toBeUndefined();
  });
});
