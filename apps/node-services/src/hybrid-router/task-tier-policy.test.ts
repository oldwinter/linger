import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import {
  classifyTaskTier,
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  evaluateTaskTierPolicy,
  MAX_TASK_TIER_DECIDE_BODY_BYTES,
  TRIVIAL_BACKGROUND_TASKS,
} from "./index.js";

function silentLogger() {
  return createJsonLogger({ service: "hybrid-router-tier-test", level: "off" });
}

describe("task-tier-policy deterministic classification and fail-closed routing", () => {
  it("classifies trivial background, standard background, and interactive/complex reasoning tasks deterministically", () => {
    for (const task of TRIVIAL_BACKGROUND_TASKS) {
      const classified = classifyTaskTier({ task });
      expect(classified.tier).toBe("trivial_background");
      expect(classified.task).toBe(task);
    }
    expect(classifyTaskTier({ isTitleGeneration: true }).tier).toBe(
      "trivial_background",
    );
    expect(classifyTaskTier({ modelCallKind: "triage" }).tier).toBe(
      "trivial_background",
    );
    expect(classifyTaskTier({ modelCallKind: "memory" }).tier).toBe(
      "standard_background",
    );
    expect(classifyTaskTier({ modelCallKind: "wiki" }).tier).toBe(
      "standard_background",
    );
    expect(classifyTaskTier({ runKind: "proactive" }).tier).toBe(
      "standard_background",
    );
    expect(classifyTaskTier({ task: "interactive_chat" }).tier).toBe(
      "interactive_reasoning",
    );
    expect(classifyTaskTier({ task: "deep_coding" }).tier).toBe(
      "interactive_reasoning",
    );
    expect(classifyTaskTier({ isDeepCoding: true }).hybridTaskKind).toBe(
      "deep_coding",
    );
    expect(
      classifyTaskTier({ runKind: "proactive", effort: "high" }).tier,
    ).toBe("interactive_reasoning");
  });

  it("offloads trivial and background tasks to local loopback when effectiveLocalAvailable is true and falls back to cloud when yielded or offline", () => {
    for (const task of TRIVIAL_BACKGROUND_TASKS) {
      const localDecision = evaluateTaskTierPolicy({
        task,
        localModelAvailable: true,
        memoryArbiterYielded: false,
        activeLocalModelId: "qwen3-8b-4bit",
      });
      expect(localDecision.tier).toBe("trivial_background");
      expect(localDecision.selectedTarget).toBe("local");
      expect(localDecision.reason).toBe("trivial_tier_local_offload");
      expect(localDecision.effectiveLocalAvailable).toBe(true);
      expect(localDecision.memoryArbiterYielded).toBe(false);
      expect(localDecision.selectedLocalModelId).toBe("qwen3-8b-4bit");

      const forcedCloud = evaluateTaskTierPolicy({
        task,
        callerPolicy: "force_cloud",
        localModelAvailable: true,
        memoryArbiterYielded: false,
        activeLocalModelId: "qwen3-8b-4bit",
      });
      expect(forcedCloud.selectedTarget).toBe("cloud");
      expect(forcedCloud.reason).toBe("caller_forced_cloud");
      expect(forcedCloud.selectedLocalModelId).toBeNull();

      const yieldedFallback = evaluateTaskTierPolicy({
        task,
        localModelAvailable: true,
        memoryArbiterYielded: true,
        privacyAirlockEnabled: true,
        privacyAirlockMode: "standard",
      });
      expect(yieldedFallback.selectedTarget).toBe("cloud");
      expect(yieldedFallback.reason).toBe(
        "memory_arbiter_yielded_cloud_fallback",
      );
      expect(yieldedFallback.effectiveLocalAvailable).toBe(false);
      expect(yieldedFallback.memoryArbiterYielded).toBe(true);

      const offlineFallback = evaluateTaskTierPolicy({
        task,
        localModelAvailable: false,
        memoryArbiterYielded: false,
      });
      expect(offlineFallback.selectedTarget).toBe("cloud");
      expect(offlineFallback.reason).toBe("local_unavailable_cloud_fallback");
    }

    // Interactive complex reasoning defaults to cloud when not private/airgapped, or uses local when caller prefers local.
    const interactiveDefault = evaluateTaskTierPolicy({
      task: "deep_coding",
      localModelAvailable: true,
      memoryArbiterYielded: false,
      activeLocalModelId: "qwen3-14b-4bit",
    });
    expect(interactiveDefault.tier).toBe("interactive_reasoning");
    expect(interactiveDefault.selectedTarget).toBe("cloud");
    expect(interactiveDefault.reason).toBe(
      "interactive_reasoning_cloud_primary",
    );

    const interactivePreferLocal = evaluateTaskTierPolicy({
      task: "interactive_chat",
      callerPolicy: "prefer_local",
      localModelAvailable: true,
      memoryArbiterYielded: false,
      activeLocalModelId: "qwen3-14b-4bit",
    });
    expect(interactivePreferLocal.selectedTarget).toBe("local");
    expect(interactivePreferLocal.reason).toBe("caller_preferred_local");
  });

  it("enforces fail-closed blocking under Privacy Airlock strict, Air-Gapped Mode, and private tasks so sensitive workloads never leak to cloud", () => {
    const strictScopes = [
      {
        label: "airgap",
        opts: { airGapped: true },
        localReason: "airgap_local_enforced",
        yieldReason: "airgap_fail_closed_arbiter_yielded",
        offlineReason: "airgap_fail_closed_local_unavailable",
        forcedCloudReason: "airgap_forbids_forced_cloud",
      },
      {
        label: "strict_airlock",
        opts: {
          privacyAirlockEnabled: true,
          privacyAirlockMode: "strict" as const,
        },
        localReason: "privacy_airlock_strict_local_enforced",
        yieldReason: "privacy_airlock_strict_fail_closed_arbiter_yielded",
        offlineReason: "privacy_airlock_strict_fail_closed_local_unavailable",
        forcedCloudReason: "privacy_airlock_strict_forbids_forced_cloud",
      },
      {
        label: "private_task",
        opts: { containsPrivateData: true },
        localReason: "private_task_local_enforced",
        yieldReason: "private_task_fail_closed_arbiter_yielded",
        offlineReason: "private_task_fail_closed_local_unavailable",
        forcedCloudReason: "private_task_forbids_forced_cloud",
      },
    ] as const;

    for (const scope of strictScopes) {
      // Even interactive_reasoning must stay local when effectiveLocalAvailable=true.
      const onLocal = evaluateTaskTierPolicy({
        task: "deep_coding",
        localModelAvailable: true,
        memoryArbiterYielded: false,
        activeLocalModelId: "qwen3-14b-4bit",
        ...scope.opts,
      });
      expect(onLocal.selectedTarget).toBe("local");
      expect(onLocal.reason).toBe(scope.localReason);
      expect(onLocal.cloudForbidden).toBe(true);

      // Yielded -> fail closed ("blocked"), NEVER cloud!
      const onYield = evaluateTaskTierPolicy({
        task: "title_generation",
        localModelAvailable: true,
        memoryArbiterYielded: true,
        ...scope.opts,
      });
      expect(onYield.selectedTarget).toBe("blocked");
      expect(onYield.reason).toBe(scope.yieldReason);
      expect(onYield.cloudForbidden).toBe(true);

      // Local unavailable -> fail closed ("blocked"), NEVER cloud!
      const onOffline = evaluateTaskTierPolicy({
        task: "summary_compact",
        localModelAvailable: false,
        memoryArbiterYielded: false,
        ...scope.opts,
      });
      expect(onOffline.selectedTarget).toBe("blocked");
      expect(onOffline.reason).toBe(scope.offlineReason);

      // Explicit force_cloud caller policy cannot bypass Airgap or Privacy Airlock strict!
      const onForcedCloud = evaluateTaskTierPolicy({
        task: "classification",
        callerPolicy: "force_cloud",
        localModelAvailable: true,
        memoryArbiterYielded: false,
        ...scope.opts,
      });
      expect(onForcedCloud.selectedTarget).toBe("blocked");
      expect(onForcedCloud.reason).toBe(scope.forcedCloudReason);
    }
  });

  it("exposes non-secret routing telemetry over HTTP and reacts immediately (<100ms) to pushed yield/resume events", async () => {
    const token = "tier-route-event-secret";
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    runtimeBridge.updateAvailability({
      localModelAvailable: true,
      memoryArbiterYielded: false,
      activeLocalModelId: "qwen3-8b-4bit",
      activeLocalModelBytes: 5 * 1024 ** 3,
    });
    const app = createHybridRouterApp({
      ledger,
      runtimeBridge,
      availabilityEventToken: token,
    });

    // 1. Healthy local runtime -> trivial task routes to local via POST and GET.
    const initialRes = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: "heartbeat_digest" }),
      },
    );
    expect(initialRes.status).toBe(200);
    expect(initialRes.headers.get("cache-control")).toBe("no-store");
    const initialDecision = (await initialRes.json()) as {
      tier: string;
      selectedTarget: string;
      reason: string;
      memoryArbiterYielded: boolean;
      effectiveLocalAvailable: boolean;
      selectedLocalModelId: string | null;
    };
    expect(initialDecision).toMatchObject({
      tier: "trivial_background",
      selectedTarget: "local",
      reason: "trivial_tier_local_offload",
      memoryArbiterYielded: false,
      effectiveLocalAvailable: true,
      selectedLocalModelId: "qwen3-8b-4bit",
    });

    const getRes = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide?task=tagging",
    );
    expect(getRes.status).toBe(200);
    expect(
      ((await getRes.json()) as { selectedTarget: string }).selectedTarget,
    ).toBe("local");

    // 2. Push MemoryArbiter yield event -> <100ms propagation -> non-private task immediately falls back to cloud while strict Airlock / Airgap fails closed (503).
    const t0 = performance.now();
    const pushYield = await app.request(
      "/internal/v1/hybrid-router/availability-events",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "memory_arbiter_yield",
          eventSeq: 1,
          updatedAtMs: 1_000,
        }),
      },
    );
    expect(pushYield.status).toBe(200);

    const cloudFallbackRes = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: "embedding_prep" }),
      },
    );
    expect(performance.now() - t0).toBeLessThan(100);
    expect(cloudFallbackRes.status).toBe(200);
    expect(await cloudFallbackRes.json()).toMatchObject({
      tier: "trivial_background",
      selectedTarget: "cloud",
      reason: "memory_arbiter_yielded_cloud_fallback",
      memoryArbiterYielded: true,
      effectiveLocalAvailable: false,
      selectedLocalModelId: null,
    });

    const strictBlockedRes = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "title_generation",
          privacyAirlockMode: "strict",
        }),
      },
    );
    expect(strictBlockedRes.status).toBe(503);
    expect(strictBlockedRes.headers.get("cache-control")).toBe("no-store");
    const blockedBody = (await strictBlockedRes.json()) as {
      tier: string;
      selectedTarget: string;
      reason: string;
      memoryArbiterYielded: boolean;
      effectiveLocalAvailable: boolean;
      error: { code: string };
    };
    expect(blockedBody).toMatchObject({
      tier: "trivial_background",
      selectedTarget: "blocked",
      reason: "privacy_airlock_strict_fail_closed_arbiter_yielded",
      memoryArbiterYielded: true,
      effectiveLocalAvailable: false,
      error: { code: "task_tier_route_blocked" },
    });
    expect(JSON.stringify(blockedBody)).not.toContain(token);

    // 3. Push MemoryArbiter resume -> <100ms restoration to local offload.
    const t1 = performance.now();
    const pushResume = await app.request(
      "/internal/v1/hybrid-router/availability-events",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "memory_arbiter_resume",
          eventSeq: 2,
          updatedAtMs: 1_050,
        }),
      },
    );
    expect(pushResume.status).toBe(200);
    const restoredStrict = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide?task=title_generation&privacy_airlock_mode=strict",
    );
    expect(performance.now() - t1).toBeLessThan(100);
    expect(restoredStrict.status).toBe(200);
    expect(await restoredStrict.json()).toMatchObject({
      selectedTarget: "local",
      reason: "privacy_airlock_strict_local_enforced",
      memoryArbiterYielded: false,
      effectiveLocalAvailable: true,
    });

    // 4. Invalid / oversized / dangerous requests fail closed (400 / 413).
    for (const badReq of [
      {},
      { task: "unknown_task" },
      { task: "title_generation", airGapped: "yes" },
      { task: "title_generation", extraKey: 1 },
      { task: "title_generation", effort: "invalid_effort" },
    ]) {
      const res = await app.request(
        "/internal/v1/hybrid-router/task-tier/decide",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(badReq),
        },
      );
      expect(res.status).toBe(400);
    }

    const badQuery = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide?task=title_generation&air_gapped=maybe",
    );
    expect(badQuery.status).toBe(400);

    const hugeDecide = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "x".repeat(MAX_TASK_TIER_DECIDE_BODY_BYTES + 200),
        }),
      },
    );
    expect(hugeDecide.status).toBe(413);
  });
});
