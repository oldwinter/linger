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

  it("serves GET /companion-health with wired seams, computer_id filter, and graceful unavailable fallback", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });

    // 1. Without companion seams wired -> graceful available:false response.
    const unconfiguredApp = createHybridRouterApp({ ledger, runtimeBridge });
    const fallbackRes = await unconfiguredApp.request(
      "/internal/v1/hybrid-router/companion-health",
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackBody = (await fallbackRes.json()) as {
      retrieval: { available: boolean };
      decision: { available: boolean };
      model_queue: { available: boolean };
    };
    expect(fallbackBody.retrieval.available).toBe(false);
    expect(fallbackBody.decision.available).toBe(false);
    expect(fallbackBody.model_queue.available).toBe(false);

    // 2. With companion seams wired -> forwards computer_id filter and returns live stats.
    let seenComputerId: string | undefined;
    const wiredApp = createHybridRouterApp({
      ledger,
      runtimeBridge,
      getMemoryCompanionHealth: () => ({
        retrieval: {
          available: true,
          enabled: true,
          embedding_enabled: true,
          rerank_enabled: true,
          embedding_model: "qwen3-embedding",
          rerank_model: "qwen3-reranker",
          circuit_open: false,
          consecutive_failures: 0,
          in_flight: 1,
        },
        decision: {
          available: true,
          enabled: true,
          model: "clef-flash-4bit",
          circuit_open: true,
          consecutive_failures: 3,
          in_flight: 0,
        },
      }),
      getModelQueueHealth: (computerId?: string) => {
        seenComputerId = computerId;
        return {
          available: true,
          total_active_leases: 2,
          total_waiting: 1,
          lanes: [
            {
              computer_id: computerId ?? "comp-1",
              runtime_type: "pi",
              model: "qwen3-14b",
              active_leases: 2,
              suspended_leases: 0,
              queue_depth: 1,
              concurrency_limit: 4,
              concurrency_max: 6,
              probing: false,
              probing_concurrency: null,
              overload_cooldown_active: true,
              cooldown_remaining_ms: 12000,
              quiet_window_active: false,
              quiet_window_remaining_ms: 0,
            },
          ],
        };
      },
    });

    const liveRes = await wiredApp.request(
      "/internal/v1/hybrid-router/companion-health?computer_id=comp-mac-1",
    );
    expect(liveRes.status).toBe(200);
    expect(seenComputerId).toBe("comp-mac-1");
    const liveBody = (await liveRes.json()) as {
      retrieval: { available: boolean; in_flight: number };
      decision: { circuit_open: boolean; consecutive_failures: number };
      model_queue: {
        total_active_leases: number;
        total_waiting: number;
        lanes: unknown[];
      };
    };
    expect(liveBody.retrieval.available).toBe(true);
    expect(liveBody.retrieval.in_flight).toBe(1);
    expect(liveBody.decision.circuit_open).toBe(true);
    expect(liveBody.decision.consecutive_failures).toBe(3);
    expect(liveBody.model_queue.total_active_leases).toBe(2);
    expect(liveBody.model_queue.total_waiting).toBe(1);
    expect(liveBody.model_queue.lanes).toHaveLength(1);
  });

  it("controls a model lane through the authenticated queue resource endpoint", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const calls: string[] = [];
    const app = createHybridRouterApp({
      ledger,
      runtimeBridge,
      modelQueueControls: {
        pause: (endpoint) => {
          calls.push(`pause:${endpoint.computer_id}:${endpoint.runtime_type}`);
          return true;
        },
        resume: (endpoint) => {
          calls.push(`resume:${endpoint.computer_id}:${endpoint.runtime_type}`);
          return true;
        },
        cancel: (endpoint, key) => {
          calls.push(`cancel:${endpoint.computer_id}:${key}`);
          return true;
        },
      },
    });
    const body = {
      computer_id: "comp-1",
      runtime_type: "codex",
      model: "codex/gpt-6.3-astra",
    };
    const pause = await app.request(
      "/internal/v1/hybrid-router/companion-health/queue/pause",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    expect(pause.status).toBe(200);
    expect(await pause.json()).toEqual({ changed: true });

    const cancel = await app.request(
      "/internal/v1/hybrid-router/companion-health/queue/cancel",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, key: "waiting-1" }),
      },
    );
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ canceled: true });

    const resume = await app.request(
      "/internal/v1/hybrid-router/companion-health/queue/resume",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    expect(resume.status).toBe(200);
    expect(calls).toEqual([
      "pause:comp-1:codex",
      "cancel:comp-1:waiting-1",
      "resume:comp-1:codex",
    ]);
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
