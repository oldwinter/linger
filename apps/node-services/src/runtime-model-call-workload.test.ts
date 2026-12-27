import { describe, expect, it } from "vitest";

import {
  isBackgroundModelCall,
  isModelCallKind,
  modelCallPolicies,
} from "./model-tasks.js";
import { isBackgroundWorkloadKind } from "./runtime-model-call-standby.js";
import type { ModelPlacement } from "./runtime-model-call-teamhub.js";
import {
  applyWorkloadOverride,
  resolveWorkloadPlacement,
  workloadKindForModelCall,
} from "./runtime-model-call-workload.js";

describe("runtime-model-call-workload personal_pulse routing", () => {
  const basePlacement: ModelPlacement = {
    tenantId: "ten_1",
    ownerActorId: "actor_1",
    agentId: "agent_another_me",
    computerId: "comp_default",
    runtimeType: "claude",
    model: "claude-sonnet",
  };

  it("registers personal_pulse as a background model call and workload kind", () => {
    expect(isModelCallKind("personal_pulse")).toBe(true);
    expect(isBackgroundModelCall("personal_pulse")).toBe(true);
    expect(modelCallPolicies.personal_pulse.timeoutMs).toBe(90_000);
    expect(workloadKindForModelCall("personal_pulse")).toBe("personal_pulse");
    expect(isBackgroundWorkloadKind("personal_pulse")).toBe(true);
  });

  it("prefers system_model_routes.personal_pulse when configured", () => {
    const placement: ModelPlacement = {
      ...basePlacement,
      workloadOverrides: {
        personal_pulse: {
          computerId: "comp_local",
          runtimeType: "pi",
          model: "local/qwen3-8b",
          reasoningEffort: "low",
        },
        profile_insight: {
          computerId: "comp_insight",
          runtimeType: "codex",
          model: "gpt-5-mini",
        },
      },
    };

    const resolved = applyWorkloadOverride(placement, "personal_pulse", {});
    expect(resolved.overridden).toBe(true);
    expect(resolved.placement.computerId).toBe("comp_local");
    expect(resolved.placement.runtimeType).toBe("pi");
    expect(resolved.placement.model).toBe("local/qwen3-8b");
    expect(resolved.placement.reasoningEffort).toBe("low");
  });

  it("falls back cleanly to profile_insight when personal_pulse override is unset", () => {
    const placement: ModelPlacement = {
      ...basePlacement,
      workloadOverrides: {
        profile_insight: {
          computerId: "comp_insight",
          runtimeType: "codex",
          model: "gpt-5-mini",
          reasoningEffort: "low",
        },
      },
    };

    const resolved = applyWorkloadOverride(placement, "personal_pulse", {});
    expect(resolved.overridden).toBe(true);
    expect(resolved.placement.computerId).toBe("comp_insight");
    expect(resolved.placement.runtimeType).toBe("codex");
    expect(resolved.placement.model).toBe("gpt-5-mini");
  });

  it("inherits the base placement when neither personal_pulse nor profile_insight is overridden", async () => {
    const result = await resolveWorkloadPlacement({
      basePlacement,
      kind: "personal_pulse",
      target: {},
      allowPlacementOverride: true,
      resolveOwnerPlacement: async () => basePlacement,
      signal: new AbortController().signal,
    });
    expect(result.overridden).toBe(false);
    expect(result.placement.computerId).toBe("comp_default");
    expect(result.placement.runtimeType).toBe("claude");
    expect(result.placement.model).toBe("claude-sonnet");
  });
});
