import { describe, expect, it } from "vitest";

import {
  ALL_PRESET_BACKGROUND_WORKLOADS,
  classifyModelParameterTier,
  isFixedTemperatureReasoningModel,
  isKnownTemperatureCapableCloudModel,
  isLocalModelTarget,
  isTrustedLocalModelTarget,
  MEDIUM_LOCAL_TIER_WORKLOADS,
  normalizeAllowedReasoningEfforts,
  normalizeTemperature,
  parseModelParameterBillions,
  recommendedEffortForWorkload,
  resolveCloudTemperatureMax,
  resolveEffectiveTemperature,
  resolveLocalBackgroundMaxTokens,
  resolveModelSamplingCapabilities,
  resolveModelSamplingProfile,
  resolveTieredPresetPlan,
  SMALL_LOCAL_TIER_WORKLOADS,
} from "./local-model-sampling.js";

describe("local-model-sampling", () => {
  it("resolves distinct recommended background temperatures and families across model variants", () => {
    const spark = resolveModelSamplingProfile(
      "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
    );
    expect(spark.familyId).toBe("spark");
    expect(spark.chatDefaultTemperature).toBe(1.0);
    expect(spark.backgroundStructuredTemperature).toBe(0.2);
    expect(spark.supportsDisableThinking).toBe(true);
    expect(spark.recommendedEffortLight).toBe("none");
    expect(spark.parameterBillions).toBe(4);
    expect(spark.parameterTier).toBe("small");

    // Qwen-3 hyphenated & Qwen3.5 variants both resolve to qwen_thinking.
    const qwenHyphen = resolveModelSamplingProfile("Qwen-3-4B-Instruct");
    expect(qwenHyphen.familyId).toBe("qwen_thinking");
    expect(qwenHyphen.backgroundStructuredTemperature).toBe(0.4);
    expect(qwenHyphen.parameterBillions).toBe(4);
    expect(qwenHyphen.parameterTier).toBe("small");

    const qwen35 = resolveModelSamplingProfile(
      "localmodels-library/Qwen3.5-9B",
    );
    expect(qwen35.familyId).toBe("qwen_thinking");
    expect(qwen35.backgroundStructuredTemperature).toBe(0.4);
    expect(qwen35.parameterBillions).toBe(9);
    expect(qwen35.parameterTier).toBe("medium");

    // DeepSeek-R1 stays anti-collapse; DeepSeek-Coder is NOT misclassified as R1.
    const deepseekR1 = resolveModelSamplingProfile(
      "localmodels-library/DeepSeek-R1-Distill-Qwen-14B",
    );
    expect(deepseekR1.familyId).toBe("deepseek_r1");
    expect(deepseekR1.backgroundStructuredTemperature).toBe(0.5);
    expect(deepseekR1.supportsDisableThinking).toBe(false);
    expect(deepseekR1.recommendedEffortLight).toBe("low");
    expect(deepseekR1.parameterTier).toBe("medium");

    const deepseekCoder = resolveModelSamplingProfile(
      "ollama/deepseek-coder-6.7b",
    );
    expect(deepseekCoder.familyId).toBe("deepseek_instruct");
    expect(deepseekCoder.familyId).not.toBe("deepseek_r1");
    expect(deepseekCoder.backgroundStructuredTemperature).toBe(0.2);
    expect(deepseekCoder.supportsDisableThinking).toBe(true);
    expect(deepseekCoder.parameterBillions).toBe(6.7);
    expect(deepseekCoder.parameterTier).toBe("medium");

    const llama = resolveModelSamplingProfile("ollama/llama-3.1-8b-instruct");
    expect(llama.familyId).toBe("llama");
    expect(llama.backgroundStructuredTemperature).toBe(0.15);

    const unknown = resolveModelSamplingProfile("custom/my-finetune");
    expect(unknown.familyId).toBe("generic_default");
    expect(unknown.isGenericDefault).toBe(true);
    expect(unknown.backgroundStructuredTemperature).toBe(0.3);
    expect(unknown.parameterTier).toBe("unknown");
  });

  it("parses decimal and slug-encoded parameter sizes accurately without mistaking 1.7B for 7B or 17B for >=20B", () => {
    expect(
      parseModelParameterBillions("localmodels-lib-qwen3-1-7b/Qwen3-1.7B"),
    ).toBe(1.7);
    expect(parseModelParameterBillions("localmodels-lib-qwen3-1-7b")).toBe(1.7);
    expect(
      parseModelParameterBillions("localmodels-lib-qwen3-0-6b/Qwen3-0.6B"),
    ).toBe(0.6);
    expect(parseModelParameterBillions("ollama/qwen3-17b")).toBe(17);
    expect(parseModelParameterBillions("Qwen4-35B-A3B")).toBe(35);
    expect(parseModelParameterBillions("Gemma-4-E4B-it")).toBe(4);
    expect(parseModelParameterBillions("Ling-3.0-Tiny")).toBe(7.9);
    expect(parseModelParameterBillions("Inkling-2-Mini")).toBe(26.4);

    expect(classifyModelParameterTier(1.7)).toBe("small");
    expect(classifyModelParameterTier(6)).toBe("small");
    expect(classifyModelParameterTier(7)).toBe("medium");
    expect(classifyModelParameterTier(14)).toBe("medium");
    expect(classifyModelParameterTier(17)).toBe("medium");
    expect(classifyModelParameterTier(19.9)).toBe("medium");
    expect(classifyModelParameterTier(20)).toBe("large");
    expect(classifyModelParameterTier(27)).toBe("large");
  });

  it("tiers Qwen3-1.7B as small (3 tasks), 17B as medium (6 tasks), >=20B as large (9 tasks), and unknown local models conservatively as smart_tiered", () => {
    const qwen17bPlan = resolveTieredPresetPlan({
      modelId: "localmodels-lib-qwen3-1-7b/Qwen3-1.7B",
      isLocalModel: true,
      strategy: "smart_tiered",
      allowedEfforts: ["none", "low", "medium", "high"],
    });
    expect(qwen17bPlan.profile.parameterBillions).toBe(1.7);
    expect(qwen17bPlan.profile.parameterTier).toBe("small");
    expect(qwen17bPlan.recommendedStrategy).toBe("smart_tiered");
    expect(qwen17bPlan.routedWorkloads).toEqual(SMALL_LOCAL_TIER_WORKLOADS);
    expect(qwen17bPlan.routedWorkloads).toHaveLength(3);

    const mid17bPlan = resolveTieredPresetPlan({
      modelId: "ollama/qwen3-17b",
      isLocalModel: true,
      strategy: "smart_tiered",
    });
    expect(mid17bPlan.profile.parameterTier).toBe("medium");
    expect(mid17bPlan.recommendedStrategy).toBe("smart_tiered");
    expect(mid17bPlan.routedWorkloads).toEqual(MEDIUM_LOCAL_TIER_WORKLOADS);
    expect(mid17bPlan.routedWorkloads).toHaveLength(6);

    const largePlan = resolveTieredPresetPlan({
      modelId: "localmodels-library/Qwen3.8-27B",
      isLocalModel: true,
      strategy: "smart_tiered",
    });
    expect(largePlan.profile.parameterTier).toBe("large");
    expect(largePlan.recommendedStrategy).toBe("all_local");
    expect(largePlan.routedWorkloads).toEqual(ALL_PRESET_BACKGROUND_WORKLOADS);

    const unknownLocalPlan = resolveTieredPresetPlan({
      modelId: "ollama/my-custom-local",
      isLocalModel: true,
      strategy: "smart_tiered",
    });
    expect(unknownLocalPlan.profile.parameterTier).toBe("unknown");
    expect(unknownLocalPlan.recommendedStrategy).toBe("smart_tiered");
    expect(unknownLocalPlan.routedWorkloads).toEqual(
      SMALL_LOCAL_TIER_WORKLOADS,
    );

    const smallAllLocal = resolveTieredPresetPlan({
      modelId: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
      isLocalModel: true,
      strategy: "all_local",
      allowedEfforts: ["none", "low", "medium", "high"],
    });
    expect(smallAllLocal.routedWorkloads).toEqual(
      ALL_PRESET_BACKGROUND_WORKLOADS,
    );
    expect(smallAllLocal.showSmallModelAllLocalWarning).toBe(true);
    expect(smallAllLocal.perWorkloadEffort.triage).toBe("none");
    expect(smallAllLocal.perWorkloadEffort.wiki).toBe("low");
  });

  it("unifies trusted local provenance, colon-delimited Ollama tags, and allowlist cloud temperature capabilities", () => {
    // Trusted local provenance: explicit local providers only (never guess from -FP16 / -Q4 suffixes).
    expect(isTrustedLocalModelTarget("pi", "ollama/qwen3-4b")).toBe(true);
    expect(isTrustedLocalModelTarget("pi", "ollama/qwen3:4b")).toBe(true);
    expect(isLocalModelTarget("pi", "lmstudio/gemma-3-4b")).toBe(true);
    expect(
      isLocalModelTarget("pi", "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M"),
    ).toBe(true);
    expect(isTrustedLocalModelTarget("pi", "localmodels-llm/retired")).toBe(
      true,
    );
    expect(isLocalModelTarget("pi", "localmodels-llm/qwen3-4b")).toBe(true);
    expect(
      isTrustedLocalModelTarget(
        "pi",
        "subscription/customcloud/reasoning-FP16",
      ),
    ).toBe(false);
    expect(
      isTrustedLocalModelTarget(
        "pi",
        "customcloud/reasoning-FP16",
        "subscription",
      ),
    ).toBe(false);
    expect(isTrustedLocalModelTarget("pi", "customcloud/reasoning-FP16")).toBe(
      false,
    );
    expect(isTrustedLocalModelTarget("pi", "openrouter/qwen3-4b-Q4_K_M")).toBe(
      false,
    );
    expect(isLocalModelTarget("pi", "openai/o3")).toBe(false);
    expect(isLocalModelTarget("pi", "localmodels-byok/o3-mini")).toBe(false);
    expect(isLocalModelTarget("claude", "claude-sonnet-4-6")).toBe(false);

    // P2-4: colon-delimited Ollama tags resolve model family and parameter tier identically to hyphens.
    const ollamaColon = resolveEffectiveTemperature({
      modelId: "ollama/qwen3:4b",
      workloadKind: "triage",
    });
    expect(ollamaColon.profile.familyId).toBe("qwen_thinking");
    expect(ollamaColon.profile.parameterBillions).toBe(4);
    expect(ollamaColon.temperature).toBe(0.4);
    expect(ollamaColon.source).toBe("model_recommended");

    const ollamaDeepSeekColon = resolveEffectiveTemperature({
      modelId: "ollama/deepseek-r1:14b",
      workloadKind: "triage",
    });
    expect(ollamaDeepSeekColon.profile.familyId).toBe("deepseek_r1");
    expect(ollamaDeepSeekColon.profile.parameterBillions).toBe(14);
    expect(ollamaDeepSeekColon.temperature).toBe(0.5);

    // P1-2: fixed-temperature reasoning & GPT-5 models + unknown cloud models are denied by default.
    expect(isFixedTemperatureReasoningModel("openai/o3")).toBe(true);
    expect(isFixedTemperatureReasoningModel("localmodels-byok/o3-mini")).toBe(
      true,
    );
    expect(isFixedTemperatureReasoningModel("o4-mini")).toBe(true);
    expect(
      isFixedTemperatureReasoningModel("localmodels-byok/gpt-5-mini"),
    ).toBe(true);
    expect(
      isFixedTemperatureReasoningModel("localmodels-byok/gpt-5-nano"),
    ).toBe(true);
    expect(isFixedTemperatureReasoningModel("openai/gpt-5.4")).toBe(true);
    expect(isFixedTemperatureReasoningModel("Spark-X2.6-4B-Q4_K_M")).toBe(
      false,
    );
    expect(isKnownTemperatureCapableCloudModel("localmodels-byok/gpt-4o")).toBe(
      true,
    );
    expect(
      isKnownTemperatureCapableCloudModel("localmodels-byok/gpt-5-mini"),
    ).toBe(false);
    expect(
      isKnownTemperatureCapableCloudModel("localmodels-byok/unknown-cloud-v1"),
    ).toBe(false);

    for (const modelId of [
      "localmodels-byok/o3",
      "localmodels-byok/gpt-5-mini",
      "localmodels-byok/gpt-5-nano",
      "localmodels-byok/unknown-cloud-v1",
    ]) {
      const caps = resolveModelSamplingCapabilities({
        runtimeType: "pi",
        modelId,
        allowedEfforts: ["low", "medium", "high"],
      });
      expect(caps.isLocalModel).toBe(false);
      expect(caps.supportsTemperature).toBe(false);
      expect(caps.temperatureUnsupportedReason).toBe("model_fixed_temperature");
    }

    const byokGpt4oCaps = resolveModelSamplingCapabilities({
      runtimeType: "pi",
      modelId: "localmodels-byok/gpt-4o-mini",
    });
    expect(byokGpt4oCaps.isLocalModel).toBe(false);
    expect(byokGpt4oCaps.supportsTemperature).toBe(true);

    const claudeCaps = resolveModelSamplingCapabilities({
      runtimeType: "claude",
      modelId: "claude-sonnet-4-6",
      allowedEfforts: ["low", "medium", "high"],
    });
    expect(claudeCaps.supportsTemperature).toBe(false);
    expect(claudeCaps.temperatureUnsupportedReason).toBe(
      "runtime_fixed_temperature",
    );
    expect(claudeCaps.supportsThinkingNone).toBe(false);

    const lookAroundCaps = resolveModelSamplingCapabilities({
      runtimeType: "pi",
      modelId: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
      workloadKind: "look_around",
      allowedEfforts: ["none", "low", "medium", "high"],
    });
    expect(lookAroundCaps.supportsTemperature).toBe(false);
    expect(lookAroundCaps.temperatureUnsupportedReason).toBe(
      "session_fixed_temperature",
    );
    expect(lookAroundCaps.supportsThinkingNone).toBe(true);

    const ollamaCaps = resolveModelSamplingCapabilities({
      runtimeType: "pi",
      modelId: "ollama/qwen3:4b",
      workloadKind: "triage",
      allowedEfforts: ["none", "low", "medium", "high"],
    });
    expect(ollamaCaps.isLocalModel).toBe(true);
    expect(ollamaCaps.supportsTemperature).toBe(true);
    expect(ollamaCaps.supportsThinkingNone).toBe(true);

    // Round 4 P1-3 & P2-3: Strict exact-enumerated classic non-thinking cloud
    // allowlist + protocol ceilings. Hybrid-thinking Claude 3.7/4.x (even with
    // effort="none"), Claude Opus 4.7, broad-prefix unknowns (gpt-4o-unknown,
    // deepseek-v3-thinking), and display-labeled unknown cloud models ALL block
    // custom temperature; classic Claude 3/3.5 caps temperature at <= 1.0.
    expect(
      isFixedTemperatureReasoningModel("localmodels-byok/claude-opus-4-7"),
    ).toBe(true);
    expect(isFixedTemperatureReasoningModel("anthropic/claude-opus-4.7")).toBe(
      true,
    );
    expect(
      isFixedTemperatureReasoningModel("localmodels-byok/deepseek-v3-thinking"),
    ).toBe(true);
    for (const effort of [undefined, "none", "low", "high"]) {
      const opus47Caps = resolveModelSamplingCapabilities({
        runtimeType: "pi",
        modelId: "localmodels-byok/claude-opus-4-7",
        reasoningEffort: effort,
      });
      expect(opus47Caps.supportsTemperature).toBe(false);
      expect(opus47Caps.temperatureUnsupportedReason).toBe(
        "model_fixed_temperature",
      );
      const sonnet46Caps = resolveModelSamplingCapabilities({
        runtimeType: "pi",
        modelId: "localmodels-byok/claude-sonnet-4-6",
        reasoningEffort: effort,
      });
      expect(sonnet46Caps.supportsTemperature).toBe(false);
      expect(sonnet46Caps.temperatureUnsupportedReason).toBe(
        "model_fixed_temperature",
      );
    }
    for (const disallowedCloud of [
      "localmodels-byok/gpt-4o-unknown",
      "localmodels-byok/deepseek-v3-thinking",
      "localmodels-byok/claude-3-7-sonnet-20250219",
    ]) {
      const caps = resolveModelSamplingCapabilities({
        runtimeType: "pi",
        modelId: disallowedCloud,
        reasoningEffort: "none",
      });
      expect(caps.supportsTemperature).toBe(false);
      expect(caps.temperatureUnsupportedReason).toBe("model_fixed_temperature");
    }
    const classicClaudeCaps = resolveModelSamplingCapabilities({
      runtimeType: "pi",
      modelId: "localmodels-byok/claude-3-5-sonnet-20241022",
      reasoningEffort: "none",
    });
    expect(classicClaudeCaps.supportsTemperature).toBe(true);
    expect(classicClaudeCaps.maxTemperature).toBe(1);
    const labeledUnknownCloud = resolveModelSamplingCapabilities({
      runtimeType: "pi",
      modelId: "localmodels-byok/unknown-cloud-v1",
      modelLabel: "Qwen3-4B",
    });
    expect(labeledUnknownCloud.isLocalModel).toBe(false);
    expect(labeledUnknownCloud.supportsTemperature).toBe(false);
    expect(labeledUnknownCloud.temperatureUnsupportedReason).toBe(
      "model_fixed_temperature",
    );
  });

  it("distinguishes custom override vs model recommendation vs generic default and validates temperature bounds", () => {
    const rec = resolveEffectiveTemperature({
      modelId: "Spark-X2.6-4B-Q4_K_M",
      workloadKind: "triage",
    });
    expect(rec.temperature).toBe(0.2);
    expect(rec.source).toBe("model_recommended");

    const custom = resolveEffectiveTemperature({
      modelId: "Spark-X2.6-4B-Q4_K_M",
      workloadKind: "triage",
      configuredTemperature: 0.35,
    });
    expect(custom.temperature).toBe(0.35);
    expect(custom.recommendedTemperature).toBe(0.2);
    expect(custom.source).toBe("custom");

    const generic = resolveEffectiveTemperature({
      modelId: "custom/unknown-model",
      workloadKind: "triage",
    });
    expect(generic.temperature).toBe(0.3);
    expect(generic.source).toBe("generic_default");

    expect(normalizeTemperature(0)).toBe(0);
    expect(normalizeTemperature(2)).toBe(2);
    expect(normalizeTemperature(0.256)).toBe(0.26);
    expect(normalizeTemperature(0.8, 1)).toBe(0.8);
    expect(normalizeTemperature(1.7, 1)).toBeUndefined();
    expect(normalizeTemperature(-0.1)).toBeUndefined();
    expect(normalizeTemperature(2.1)).toBeUndefined();
    expect(normalizeTemperature(Number.NaN)).toBeUndefined();
  });

  it("clamps recommended effort to discovered allowed efforts and provides bounded max_tokens caps", () => {
    const spark = resolveModelSamplingProfile("Spark-X2.6-4B");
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
    expect(resolveLocalBackgroundMaxTokens("triage")).toBe(512);
    expect(resolveLocalBackgroundMaxTokens("approval")).toBe(512);
    expect(resolveLocalBackgroundMaxTokens("agent_memory")).toBe(2048);
    expect(resolveLocalBackgroundMaxTokens("memory")).toBe(3072);
    expect(resolveLocalBackgroundMaxTokens("wiki")).toBe(4096);
    expect(resolveLocalBackgroundMaxTokens("voice_live")).toBeUndefined();
  });

  it("defensively guards non-string modelId, modelLabel, and allowedEfforts inputs (#3589 P1-1)", () => {
    const badObj = { bad: 1 } as unknown as string;
    expect(isTrustedLocalModelTarget("pi", badObj)).toBe(false);
    expect(isTrustedLocalModelTarget("pi", null as unknown as string)).toBe(
      false,
    );
    expect(isLocalModelTarget("pi", badObj)).toBe(false);
    expect(isFixedTemperatureReasoningModel(badObj)).toBe(false);
    expect(resolveCloudTemperatureMax(badObj)).toBeUndefined();
    expect(
      normalizeAllowedReasoningEfforts([
        null as unknown as string,
        badObj,
        "low",
      ]),
    ).toEqual(["low"]);
    expect(
      normalizeAllowedReasoningEfforts(badObj as unknown as readonly string[]),
    ).toBeUndefined();

    const caps = resolveModelSamplingCapabilities({
      allowedEfforts: [null as unknown as string, badObj],
      modelId: badObj,
      modelLabel: badObj,
      runtimeType: "pi",
      workloadKind: "wiki",
    });
    expect(caps.isLocalModel).toBe(false);
    expect(caps.supportsTemperature).toBe(false);

    const temp = resolveEffectiveTemperature({
      modelId: badObj,
      modelLabel: badObj,
      workloadKind: "wiki",
    });
    expect(temp.source).toBe("generic_default");
  });
});
