import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import {
  createHybridRouterApp,
  createHybridTaskRouter,
  createSavingsLedger,
} from "./index.js";

function silentLogger() {
  return createJsonLogger({ service: "hybrid-router-test", level: "off" });
}

describe("createHybridRouterApp HTTP security and validation", () => {
  it("validates routing patches, blocks disabling airlock on cloud_with_airlock, enforces body cap, and sanitizes errors", async () => {
    const router = createHybridTaskRouter({ logger: silentLogger() });
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const app = createHybridRouterApp({ router, ledger });

    // Unknown or prototype taskKind must return 400 without reflecting raw input.
    const protoRes = await app.request(
      "/internal/v1/hybrid-router/routing/__proto__",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tier: "local_only" }),
      },
    );
    expect(protoRes.status).toBe(400);
    expect(await protoRes.text()).not.toContain("__proto__");

    // Oversized JSON payload returns 413.
    const hugeRes = await app.request(
      "/internal/v1/hybrid-router/routing/deep_coding",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pad: "X".repeat(70 * 1024) }),
      },
    );
    expect(hugeRes.status).toBe(413);

    // Cannot disable requirePrivacyAirlockOnCloud on cloud_with_airlock tier.
    const downgradeRes = await app.request(
      "/internal/v1/hybrid-router/routing/deep_coding",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tier: "cloud_with_airlock",
          requirePrivacyAirlockOnCloud: false,
        }),
      },
    );
    expect(downgradeRes.status).toBe(400);

    // Invalid numeric bounds (negative budget, minConfidence > 1, wrong type) return 400.
    const badBudget = await app.request(
      "/internal/v1/hybrid-router/routing/interactive_chat",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ latencyBudgetMs: -10 }),
      },
    );
    expect(badBudget.status).toBe(400);

    const badConfidence = await app.request(
      "/internal/v1/hybrid-router/routing/interactive_chat",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ minConfidence: 1.5 }),
      },
    );
    expect(badConfidence.status).toBe(400);

    const badAirlockType = await app.request(
      "/internal/v1/hybrid-router/routing/interactive_chat",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requirePrivacyAirlockOnCloud: "false" }),
      },
    );
    expect(badAirlockType.status).toBe(400);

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
    };
    expect(overview.savings.referenceModelId).toBe("gpt-5");
  });
});
