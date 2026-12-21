import { describe, expect, it } from "vitest";
import {
  ALL_PRESET_BACKGROUND_WORKLOADS,
  LOCAL_BACKGROUND_MAX_TOKENS_BY_KIND,
  MEDIUM_LOCAL_TIER_WORKLOADS,
  SMALL_LOCAL_TIER_WORKLOADS,
  classifyModelParameterTier,
  normalizeTemperature,
  parseModelParameterBillions,
  recommendedEffortForWorkload,
  recommendedTemperatureForWorkload,
  resolveEffectiveTemperature,
  resolveLocalBackgroundMaxTokens,
  resolveModelSamplingProfile,
  resolveTieredPresetPlan,
} from "./local-model-sampling.js";

describe("local-model-sampling", () => {
  it("resolves distinct recommended temperatures and thinking support per model family", () => {
    const spark = resolveModelSamplingProfile(
      "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
      "Spark-X2.6 4B (Q4_K_M)",
    );
    expect(spark.familyId).toBe("spark");
    expect(spark.familyLabel).toBe("Spark-X2.6");
    expect(spark.backgroundStructuredTemperature).toBe(0.2);
    expect(spark.backgroundSynthesisTemperature).toBe(0.3);
    expect(spark.supportsDisableThinking).toBe(true);
    expect(spark.parameterBillions).toBe(4);
    expect(spark.parameterTier).toBe("small");

    const qwen = resolveModelSamplingProfile(
      "localmodels-lib-qwen3-5-9b/Qwen3.5-9B-Q4_K_M",
    );
    expect(qwen.familyId).toBe("qwen_thinking");
    expect(qwen.backgroundStructuredTemperature).toBe(0.4);
    expect(qwen.backgroundSynthesisTemperature).toBe(0.5);
    expect(qwen.supportsDisableThinking).toBe(true);
    expect(qwen.parameterBillions).toBe(9);
    expect(qwen.parameterTier).toBe("medium");

    const deepseek = resolveModelSamplingProfile(
      "localmodels-lib-deepseek-r1/DeepSeek-R1-Distill-Qwen-14B-Q4_K_M",
    );
    expect(deepseek.familyId).toBe("deepseek_r1");
    expect(deepseek.backgroundStructuredTemperature).toBe(0.5);
    expect(deepseek.supportsDisableThinking).toBe(false);
    expect(deepseek.parameterBillions).toBe(14);
    expect(deepseek.parameterTier).toBe("medium");

    const gemma = resolveModelSamplingProfile("gemma-4-12b-it");
    expect(gemma.familyId).toBe("gemma");
    expect(gemma.backgroundStructuredTemperature).toBe(0.2);
    expect(gemma.parameterTier).toBe("medium");

    const llama = resolveModelSamplingProfile("Meta-Llama-3.1-8B-Instruct");
    expect(llama.familyId).toBe("llama");
    expect(llama.backgroundStructuredTemperature).toBe(0.15);
    expect(llama.parameterTier).toBe("medium");

    const unknown = resolveModelSamplingProfile("custom-local/my-finetune");
    expect(unknown.familyId).toBe("generic_default");
    expect(unknown.isGenericDefault).toBe(true);
    expect(unknown.backgroundStructuredTemperature).toBe(0.3);
    expect(unknown.parameterTier).toBe("unknown");
  });

  it("parses parameter sizes including decimals, MoE suffixes, and catalog aliases", () => {
    expect(parseModelParameterBillions("Spark-X2.6-4B-Q4_K_M")).toBe(4);
    expect(parseModelParameterBillions("qwen4-35b-a3b-q4km")).toBe(35);
    expect(parseModelParameterBillions("nemotron-3.5-bolt-e4b")).toBe(4);
    expect(parseModelParameterBillions("ling-3.0-tiny:Q4_K_M")).toBe(7.9);
    expect(parseModelParameterBillions("inkling-2-mini")).toBe(26.4);
    expect(parseModelParameterBillions("gemini-4-neon")).toBeUndefined();

    expect(classifyModelParameterTier(4)).toBe("small");
    expect(classifyModelParameterTier(6)).toBe("small");
    expect(classifyModelParameterTier(7.9)).toBe("medium");
    expect(classifyModelParameterTier(14)).toBe("medium");
    expect(classifyModelParameterTier(27)).toBe("large");
    expect(classifyModelParameterTier(undefined)).toBe("unknown");
  });

  it("distinguishes custom temperature overrides from model-recommended and generic defaults", () => {
    const rec = resolveEffectiveTemperature({
      modelId: "Spark-X2.6-4B-Q4_K_M",
      workloadKind: "triage",
      configuredTemperature: null,
    });
    expect(rec.temperature).toBe(0.2);
    expect(rec.recommendedTemperature).toBe(0.2);
    expect(rec.source).toBe("model_recommended");

    const custom = resolveEffectiveTemperature({
      modelId: "Spark-X2.6-4B-Q4_K_M",
      workloadKind: "triage",
      configuredTemperature: 0.45,
    });
    expect(custom.temperature).toBe(0.45);
    expect(custom.recommendedTemperature).toBe(0.2);
    expect(custom.source).toBe("custom");

    const generic = resolveEffectiveTemperature({
      modelId: "custom-model",
      workloadKind: "triage",
      configuredTemperature: undefined,
    });
    expect(generic.temperature).toBe(0.3);
    expect(generic.source).toBe("generic_default");

    expect(recommendedTemperatureForWorkload(rec.profile, "wiki")).toBe(0.3);
    expect(normalizeTemperature(0)).toBe(0);
    expect(normalizeTemperature(2)).toBe(2);
    expect(normalizeTemperature(-0.1)).toBeUndefined();
    expect(normalizeTemperature(2.5)).toBeUndefined();
  });

  it("builds capability-tiered preset plans for <=6B, 7B-14B, and >=20B models", () => {
    const smallSmart = resolveTieredPresetPlan({
      modelId: "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
      isLocalModel: true,
      strategy: "smart_tiered",
      allowedEfforts: ["none", "low", "medium", "high"],
    });
    expect(smallSmart.recommendedStrategy).toBe("smart_tiered");
    expect(smallSmart.routedWorkloads).toEqual(SMALL_LOCAL_TIER_WORKLOADS);
    expect(smallSmart.keptOnAnotherMeWorkloads.length).toBe(6);
    expect(smallSmart.perWorkloadEffort.triage).toBe("none");
    expect(smallSmart.perWorkloadEffort.approval).toBe("none");
    expect(smallSmart.perWorkloadEffort.agent_memory).toBe("none");
    expect(smallSmart.showSmallModelAllLocalWarning).toBe(false);

    const smallAll = resolveTieredPresetPlan({
      modelId: "Spark-X2.6-4B-Q4_K_M",
      isLocalModel: true,
      strategy: "all_local",
      allowedEfforts: ["none", "low", "medium", "high"],
    });
    expect(smallAll.routedWorkloads).toEqual(ALL_PRESET_BACKGROUND_WORKLOADS);
    expect(smallAll.keptOnAnotherMeWorkloads).toEqual([]);
    expect(smallAll.showSmallModelAllLocalWarning).toBe(true);
    expect(smallAll.perWorkloadEffort.triage).toBe("none");
    expect(smallAll.perWorkloadEffort.wiki).toBe("low");

    const mediumSmart = resolveTieredPresetPlan({
      modelId: "Qwen3.5-9B-Q4_K_M",
      isLocalModel: true,
      strategy: "smart_tiered",
    });
    expect(mediumSmart.recommendedStrategy).toBe("smart_tiered");
    expect(mediumSmart.routedWorkloads).toEqual(MEDIUM_LOCAL_TIER_WORKLOADS);

    const largeSmart = resolveTieredPresetPlan({
      modelId: "Qwen3.8-27B-UD-Q4_K_M",
      isLocalModel: true,
      strategy: "smart_tiered",
    });
    expect(largeSmart.recommendedStrategy).toBe("all_local");
    expect(largeSmart.routedWorkloads).toEqual(ALL_PRESET_BACKGROUND_WORKLOADS);
  });

  it("clamps recommended thinking effort against model allowed efforts and DeepSeek R1 rules", () => {
    const deepseek = resolveModelSamplingProfile(
      "DeepSeek-R1-Distill-Qwen-14B",
    );
    expect(
      recommendedEffortForWorkload(deepseek, "triage", ["none", "low", "high"]),
    ).toBe("low");

    const spark = resolveModelSamplingProfile("Spark-X2.6-4B-Q4_K_M");
    expect(
      recommendedEffortForWorkload(spark, "triage", ["low", "medium", "high"]),
    ).toBe("low");
    expect(
      recommendedEffortForWorkload(spark, "triage", [
        "none",
        "low",
        "medium",
        "high",
      ]),
    ).toBe("none");
  });

  it("provides bounded max_tokens caps for local background workloads", () => {
    expect(resolveLocalBackgroundMaxTokens("triage")).toBe(512);
    expect(resolveLocalBackgroundMaxTokens("approval")).toBe(512);
    expect(resolveLocalBackgroundMaxTokens("agent_memory")).toBe(2048);
    expect(resolveLocalBackgroundMaxTokens("memory")).toBe(3072);
    expect(resolveLocalBackgroundMaxTokens("wiki")).toBe(4096);
    expect(resolveLocalBackgroundMaxTokens("voice_live")).toBeUndefined();
    expect(LOCAL_BACKGROUND_MAX_TOKENS_BY_KIND.triage).toBe(512);
  });
});
