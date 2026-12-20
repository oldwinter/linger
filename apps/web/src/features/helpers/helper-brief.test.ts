import { describe, expect, it } from "vitest";

import {
  appendPermanentRuleToInstructions,
  extractNeverRedlinesFromInstructions,
  extractPermanentRulesFromInstructions,
  mergeNeverRedlinesIntoInstructions,
  parseDictatedHelperBrief,
  stripStructuredRuleSections,
} from "./helper-brief";

describe("helper-brief 4-line parser and structured ## Never codec", () => {
  it("parses a one-sentence English dictated brief into name, job, deliverable, and Never redlines", () => {
    const parsed = parseDictatedHelperBrief(
      "Called Weekly Digest, summarize product launch notes, deliver a 5-bullet Friday brief, never send externally without confirmation and never fabricate metrics",
    );

    expect(parsed.name).toBe("Weekly Digest");
    expect(parsed.job).toContain("summarize product launch notes");
    expect(parsed.deliverable).toContain("5-bullet Friday brief");
    expect(parsed.neverRules).toEqual([
      "never send externally without confirmation",
      "never fabricate metrics",
    ]);
  });

  it("parses a 4-line Chinese dictated brief cleanly", () => {
    const zhBrief = [
      "\u53eb\u4ec0\u4e48\uFF1A\u5468\u62a5\u52a9\u624b",
      "\u7ba1\u4ec0\u4e48\uFF1A\u6574\u7406\u672c\u5468\u9879\u76ee\u8fdb\u5ea6\u4e0e\u98ce\u9669",
      "\u770b\u4ec0\u4e48\u3001\u4ea4\u4ec0\u4e48\uFF1A\u770b\u672c\u5730\u7b14\u8bb0\uFF0C\u5468\u4e94\u4ea4\u4e00\u9875\u6c47\u62a5",
      "\u7edd\u5bf9\u4e0d\u80fd\uFF1A\u672a\u7ecf\u786e\u8ba4\u7edd\u4e0d\u5916\u53d1\u3001\u7edd\u4e0d\u865a\u6784\u6570\u636e",
    ].join("\n");

    const parsed = parseDictatedHelperBrief(zhBrief);
    expect(parsed.name).toBe("\u5468\u62a5\u52a9\u624b");
    expect(parsed.job).toBe(
      "\u6574\u7406\u672c\u5468\u9879\u76ee\u8fdb\u5ea6\u4e0e\u98ce\u9669",
    );
    expect(parsed.deliverable).toContain("\u770b\u672c\u5730\u7b14\u8bb0");
    expect(parsed.neverRules).toEqual([
      "\u672a\u7ecf\u786e\u8ba4\u7edd\u4e0d\u5916\u53d1",
      "\u7edd\u4e0d\u865a\u6784\u6570\u636e",
    ]);
  });

  it("extracts weekday deliverable and Never redline from a single Chinese dictated sentence", () => {
    const parsed = parseDictatedHelperBrief(
      "\u53eb\u5468\u62a5\u52a9\u624b\uff0c\u6574\u7406\u672c\u5468\u9879\u76ee\u8fdb\u5ea6\uff0c\u6bcf\u5468\u4e94\u4ea4\u4e00\u9875\u6c47\u62a5\uff0c\u7edd\u4e0d\u865a\u6784\u6570\u636e",
    );
    expect(parsed.name).toBe("\u5468\u62a5\u52a9\u624b");
    expect(parsed.job).toBe("\u6574\u7406\u672c\u5468\u9879\u76ee\u8fdb\u5ea6");
    expect(parsed.deliverable).toBe(
      "\u6bcf\u5468\u4e94\u4ea4\u4e00\u9875\u6c47\u62a5",
    );
    expect(parsed.neverRules).toEqual(["\u7edd\u4e0d\u865a\u6784\u6570\u636e"]);
  });

  it("round-trips the full permanent rule without changing the shorter Never limit", () => {
    const emoji = "\u{1F30D}";
    const first = "a".repeat(159) + emoji;
    const second = "b".repeat(198) + emoji;
    const base = mergeNeverRedlinesIntoInstructions("", ["x".repeat(200)]);
    const updated = appendPermanentRuleToInstructions(
      appendPermanentRuleToInstructions(base, first),
      second,
    );
    expect(extractPermanentRulesFromInstructions(updated)).toEqual([
      first,
      second,
    ]);
    expect(extractNeverRedlinesFromInstructions(updated)).toEqual([
      "x".repeat(160),
    ]);
  });

  it("does not split a surrogate pair at the end of a permanent rule", () => {
    const prefix = "x".repeat(199);
    const updated = appendPermanentRuleToInstructions("", prefix + "\u{1F30D}");
    expect(extractPermanentRulesFromInstructions(updated)).toEqual([prefix]);
  });

  it("merges ## Never and appends ## Permanent Rules without clobbering existing instructions", () => {
    const base = "Focus on completing the user's goal cleanly.";
    const withNever = mergeNeverRedlinesIntoInstructions(base, [
      "Never send externally without confirmation",
      "Never delete original files",
      "never delete original files",
    ]);

    expect(extractNeverRedlinesFromInstructions(withNever)).toEqual([
      "Never send externally without confirmation",
      "Never delete original files",
    ]);

    const withPermanent = appendPermanentRuleToInstructions(
      withNever,
      "Keep answers under 3 short paragraphs",
    );
    const withPermanentDup = appendPermanentRuleToInstructions(
      withPermanent,
      "keep answers under 3 short paragraphs",
    );

    expect(extractPermanentRulesFromInstructions(withPermanentDup)).toEqual([
      "Keep answers under 3 short paragraphs",
    ]);
    expect(extractNeverRedlinesFromInstructions(withPermanentDup)).toEqual([
      "Never send externally without confirmation",
      "Never delete original files",
    ]);
    expect(stripStructuredRuleSections(withPermanentDup)).toBe(base);
  });
});
