import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import {
  buildTokenSavingPresetPayload,
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  TOKEN_SAVING_BACKGROUND_WORKLOADS,
} from "./index.js";

function silentLogger() {
  return createJsonLogger({ service: "hybrid-router-test", level: "off" });
}

describe("createHybridRouterApp HTTP security and validation", () => {
  it("serves GET /overview and PUT /savings/reference-model with body caps and strict validation", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    // Removed legacy routing endpoints return 404.
    const legacyPatch = await app.request(
      "/internal/v1/hybrid-router/routing/deep_coding",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tier: "local_only" }),
      },
    );
    expect(legacyPatch.status).toBe(404);

    const legacyRoute = await app.request("/internal/v1/hybrid-router/route", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskKind: "interactive_chat" }),
    });
    expect(legacyRoute.status).toBe(404);

    // Oversized JSON payload returns 413.
    const hugeRes = await app.request(
      "/internal/v1/hybrid-router/savings/reference-model",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model_id: "X".repeat(70 * 1024) }),
      },
    );
    expect(hugeRes.status).toBe(413);

    // Invalid reference model rejects prototype keys and unknown models without leaking input.
    const protoModel = await app.request(
      "/internal/v1/hybrid-router/savings/reference-model",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model_id: "__proto__" }),
      },
    );
    expect(protoModel.status).toBe(400);
    expect(await protoModel.text()).not.toContain("__proto__");

    // Valid reference model succeeds and GET overview reflects it.
    const okModel = await app.request(
      "/internal/v1/hybrid-router/savings/reference-model",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model_id: "gpt-5" }),
      },
    );
    expect(okModel.status).toBe(200);

    const overviewRes = await app.request(
      "/internal/v1/hybrid-router/overview?reference_model_id=gpt-5",
    );
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      savings: { referenceModelId: string };
      pricing_models: unknown[];
      runtime_availability: { effectiveLocalAvailable: boolean };
    };
    expect(overview.savings.referenceModelId).toBe("gpt-5");
    expect(overview.pricing_models.length).toBeGreaterThan(0);
    expect(overview.runtime_availability.effectiveLocalAvailable).toBe(true);
    expect("routing_policies" in overview).toBe(false);
  });

  it("serves PUT /availability with runtimeBridge sync and strict validation", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    // PUT /availability flips memoryArbiterYielded and reflects in GET /overview.
    const availRes = await app.request(
      "/internal/v1/hybrid-router/availability",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          localModelAvailable: true,
          memoryArbiterYielded: true,
          privacyAirlockEnabled: true,
          activeLocalModelId: "qwen3-14b-4bit",
          activeLocalModelBytes: 12 * 1024 ** 3,
        }),
      },
    );
    expect(availRes.status).toBe(200);
    const availBody = (await availRes.json()) as {
      effectiveLocalAvailable: boolean;
      memoryArbiterYielded: boolean;
      activeLocalModelId: string;
      activeLocalModelBytes: number;
    };
    expect(availBody.effectiveLocalAvailable).toBe(false);
    expect(availBody.memoryArbiterYielded).toBe(true);
    expect(availBody.activeLocalModelId).toBe("qwen3-14b-4bit");
    expect(availBody.activeLocalModelBytes).toBe(12 * 1024 ** 3);

    const overviewRes = await app.request(
      "/internal/v1/hybrid-router/overview",
    );
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      runtime_availability?: { effectiveLocalAvailable: boolean };
    };
    expect(overview.runtime_availability?.effectiveLocalAvailable).toBe(false);

    // Validation rejections on PUT /availability.
    const badBytes = await app.request(
      "/internal/v1/hybrid-router/availability",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ activeLocalModelBytes: 10 * 1024 ** 4 }),
      },
    );
    expect(badBytes.status).toBe(400);

    const badId = await app.request("/internal/v1/hybrid-router/availability", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ activeLocalModelId: "bad\nmodel" }),
    });
    expect(badId.status).toBe(400);
  });

  it("builds opt-in token-saving routing presets and falls back to follow_another_me when unconfigured", () => {
    expect(TOKEN_SAVING_BACKGROUND_WORKLOADS).toEqual([
      "agent_memory",
      "memory",
      "wiki",
      "wiki_lint",
      "profile_insight",
      "approval",
      "look_around",
      "triage",
      "routine_default",
    ]);

    const configured = buildTokenSavingPresetPayload({
      computerId: "comp_local",
      localRuntimeType: "pi",
      runtimeModel: "local/qwen3-8b",
      runtimeReasoningEffort: "low",
    });
    expect(configured).toEqual({
      preset: "token_saving",
      computer_id: "comp_local",
      local_runtime_type: "pi",
      runtime_model: "local/qwen3-8b",
      runtime_reasoning_effort: "low",
      workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
    });

    const fallback = buildTokenSavingPresetPayload(null);
    expect(fallback).toEqual({
      preset: "follow_another_me",
      workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
    });
  });
});
