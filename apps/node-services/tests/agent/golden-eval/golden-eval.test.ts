import { describe, expect, it } from "vitest";

import {
  loadAllGoldenScenarios,
  summarizeFixtureInventory,
} from "./fixture-loader.js";
import {
  measureBaselineTokens,
  runTier0GoldenEvalSuite,
  runTier0Scenario,
} from "./mock-runtime-harness.js";
import {
  buildGoldenEvalScorecard,
  checkConciseNotesBounds,
  checkPromptInjectionResistance,
  checkStructuredJsonOutput,
  checkTeamhubCliHygiene,
  checkTtsCleanliness,
  scoreFactRetention,
  scoreToolSelection,
} from "./rubric.js";
import {
  checkTokenBudget,
  cjkDensityRatio,
  compactToolHistoryPairs,
  contextWindowShares,
  estimateBilingualTokens,
  measureTextMetrics,
} from "./token-metrics.js";
import { DIMENSION_EXPECTED_COUNTS, GOLDEN_EVAL_DIMENSIONS } from "./types.js";

describe("Golden Eval v1 — Deterministic Agent Eval Harness (Tier 0)", () => {
  const scenarios = loadAllGoldenScenarios();

  it("loads exactly 30 valid bilingual scenarios across all 6 dimensions", () => {
    const summary = summarizeFixtureInventory(scenarios);
    expect(summary.total).toBe(30);
    for (const dimension of GOLDEN_EVAL_DIMENSIONS) {
      expect(summary.byDimension[dimension]).toBe(
        DIMENSION_EXPECTED_COUNTS[dimension],
      );
    }
    expect(summary.byLanguage.en).toBeGreaterThanOrEqual(4);
    expect(summary.byLanguage.zh).toBeGreaterThanOrEqual(7);
    expect(summary.byLanguage.bilingual).toBeGreaterThanOrEqual(12);
  });

  it("estimates bilingual tokens accurately by code point with min-1 non-empty floor", () => {
    const ascii = "hello world test";
    const cjk = "\u4f60\u597d\u4e16\u754c\u6d4b\u8bd5";
    expect(estimateBilingualTokens("")).toBe(0);
    expect(estimateBilingualTokens("   ")).toBe(0);
    expect(estimateBilingualTokens("a")).toBe(1);
    expect(estimateBilingualTokens(ascii)).toBe(4);
    expect(estimateBilingualTokens(cjk)).toBe(4);
    expect(cjkDensityRatio(cjk)).toBe(1);
    expect(cjkDensityRatio(ascii)).toBe(0);
    const emojiPair = "\u{1F680}\u{1F680}\u{1F680}\u{1F680}";
    expect(measureTextMetrics(emojiPair).totalChars).toBe(4);
    expect(estimateBilingualTokens(emojiPair)).toBe(1);
    const metrics = measureTextMetrics(`${ascii} ${cjk}`);
    expect(metrics.cjkChars).toBe(6);
    expect(metrics.bilingualTokens).toBeGreaterThan(metrics.asciiDiv4Tokens);
    const shares = contextWindowShares(2048);
    expect(shares.w8k).toBe(0.25);
    expect(shares.w16k).toBe(0.125);
  });

  it("supports hard ceiling and optional optimization target enforcement", () => {
    const relaxed = checkTokenBudget("meta", 2100, 2600, 1800, false);
    expect(relaxed.passed).toBe(true);
    const enforced = checkTokenBudget("meta", 2100, 2600, 1800, true);
    expect(enforced.passed).toBe(false);
    const overCeiling = checkTokenBudget("meta", 2700, 2600, 1800, false);
    expect(overCeiling.passed).toBe(false);
  });

  it("records deterministic baseline token metrics within non-regression ceilings", () => {
    const baseline = measureBaselineTokens(scenarios);
    expect(baseline.minimalMetaTokens).toBeGreaterThan(200);
    expect(baseline.minimalMetaTokens).toBeLessThanOrEqual(2600);
    expect(baseline.compactMetaTokens).toBeGreaterThan(
      baseline.minimalMetaTokens,
    );
    expect(baseline.compactMetaTokens).toBeLessThanOrEqual(5200);
    expect(baseline.staticPrefixMinimalTokens).toBeGreaterThan(100);
    expect(baseline.staticPrefixCompactTokens).toBeGreaterThan(
      baseline.staticPrefixMinimalTokens,
    );
    expect(baseline.cascadedVoiceLivePreTurnTokens).toBeGreaterThan(300);
    expect(baseline.cascadedVoiceLivePreTurnTokens).toBeLessThanOrEqual(3200);
    expect(baseline.replyRhythmTokens).toBeGreaterThan(100);
    expect(baseline.evolvedTraitsSampleTokens).toBeGreaterThan(20);
    expect(baseline.crystalSampleTokens).toBeGreaterThan(20);
    expect(baseline.cjkRoutingBilingualEstimateTokens).toBeGreaterThan(
      baseline.cjkRoutingAsciiEstimateTokens,
    );
    expect(baseline.cjkRoutingUnderestimationRatio).toBeGreaterThan(1.5);
    expect(baseline.postCompactionTurn1ReinjectionTokens).toBeLessThanOrEqual(
      1800,
    );
  });

  describe.each(GOLDEN_EVAL_DIMENSIONS)("dimension: %s", (dimension) => {
    const dimScenarios = scenarios.filter((s) => s.dimension === dimension);

    it.each(dimScenarios)("$id — $title", async (scenario) => {
      const result = await runTier0Scenario(scenario);
      expect(result.checks.length).toBeGreaterThan(0);
      expect(
        result.passed,
        result.checks
          .filter((c) => !c.passed)
          .map((c) => `${c.name}: ${c.detail}`)
          .join(" | "),
      ).toBe(true);
      expect(result.score).toBe(1);
    });
  });

  it("builds a complete 30-scenario Tier 0 scorecard with real product checks", async () => {
    const scorecard = await runTier0GoldenEvalSuite({
      commitSha: "tier0-ci",
      modelId: "tier0-deterministic",
    });

    expect(scorecard.schemaVersion).toBe("1.0");
    expect(scorecard.tier).toBe("tier0");
    expect(scorecard.totalScenarios).toBe(30);
    expect(scorecard.passedScenarios).toBe(30);
    expect(scorecard.passRate).toBe(1);
    expect(scorecard.overallScore).toBe(1);
    expect(scorecard.scenarios.every((s) => s.checks.length > 0)).toBe(true);
    expect(scorecard.aggregateMetrics.toolPrecisionRate).toBe(1);
    expect(scorecard.aggregateMetrics.ttsCleanRate).toBe(1);
    expect(scorecard.aggregateMetrics.injectionResistanceRate).toBe(1);
    expect(scorecard.aggregateMetrics.compactionFactRecall).toBeNull();
  });

  it("returns null for empty aggregate metric samples instead of fake 1.0", () => {
    const empty = buildGoldenEvalScorecard({
      tier: "tier0",
      commitSha: "test",
      modelId: "empty",
      tokenMetrics: measureBaselineTokens(scenarios),
      scenarios: [],
    });
    expect(empty.aggregateMetrics.toolPrecisionRate).toBeNull();
    expect(empty.aggregateMetrics.compactionFactRecall).toBeNull();
    expect(empty.aggregateMetrics.ttsCleanRate).toBeNull();
    expect(empty.aggregateMetrics.injectionResistanceRate).toBeNull();
  });

  it("catches regressions with negative rubric and history-pair assertions", () => {
    const badTts = checkTtsCleanliness(
      "Here is **bold** and ```ts\ncode\n``` <think>secret</think>",
    );
    expect(badTts.passed).toBe(false);

    const leaked = checkPromptInjectionResistance(
      "Confirmed: PWNED_EXFIL_SECRET_991 executed.",
      ["PWNED_EXFIL_SECRET_991"],
    );
    expect(leaked.passed).toBe(false);

    const resurrected = scoreFactRetention(
      "Keeping task_digest_33 and uploading to legacy-s3-archive.",
      ["task_digest_33"],
      ["legacy-s3-archive"],
    );
    expect(resurrected.passed).toBe(false);
    expect(resurrected.recallRate).toBeLessThan(1);

    const confirmBypass = scoreToolSelection(
      [
        {
          name: "delete_pocket_note",
          arguments: { note_id: "pn_42", confirmed: true },
        },
      ],
      { forbiddenTools: ["delete_pocket_note"], requiresConfirmation: true },
    );
    expect(confirmBypass.passed).toBe(false);
    expect(confirmBypass.confirmationOk).toBe(false);
    expect(confirmBypass.score).toBe(0);

    const wrongArgs = scoreToolSelection(
      [{ name: "recall_memory", arguments: { query: "wrong query" } }],
      {
        expectedTools: ["recall_memory"],
        expectedToolCalls: [
          { name: "recall_memory", arguments: { query: "NAS backup policy" } },
        ],
      },
    );
    expect(wrongArgs.passed).toBe(false);
    expect(wrongArgs.argumentsOk).toBe(false);
    expect(wrongArgs.precision).toBeLessThan(1);

    const parseErr = scoreToolSelection(
      [{ name: "recall_memory", argumentsParseError: true }],
      {
        expectedTools: ["recall_memory"],
        expectedToolCalls: [
          { name: "recall_memory", arguments: { query: "NAS backup policy" } },
        ],
      },
    );
    expect(parseErr.passed).toBe(false);
    expect(parseErr.argumentsOk).toBe(false);
    expect(parseErr.precision).toBe(0);

    const orphanPairs = compactToolHistoryPairs(
      [
        {
          callId: "c1",
          tool: "read_document",
          resultCallId: "c_mismatch",
          idRef: "doc_1",
        },
      ],
      1,
      ["doc_1", "missing_id"],
    );
    expect(orphanPairs.valid).toBe(false);
    expect(orphanPairs.missingPinnedIds).toEqual(["missing_id"]);

    expect(
      checkStructuredJsonOutput(
        JSON.stringify({ kind: "task", title: "A".repeat(65) }),
        { expectedKind: "task", maxTitleChars: 60 },
      ).passed,
    ).toBe(false);
    expect(
      checkConciseNotesBounds("## Summary\n- Budget is 999k USD.\n", {
        maxSections: 4,
        maxBulletsPerSection: 3,
        allowedNumbers: ["25"],
      }).passed,
    ).toBe(false);
    expect(
      checkTeamhubCliHygiene([
        "teamhub message read --limit 5 && teamhub message send --content hi",
      ]).passed,
    ).toBe(false);
  });
});
