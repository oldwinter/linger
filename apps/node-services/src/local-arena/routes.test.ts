import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import { BlindBattleManager } from "./blind-battle.js";
import { CyberDebateOrchestrator } from "./cyber-debate.js";
import { createLocalArenaApp } from "./routes.js";
import { SelfRefineRunner } from "./self-refine.js";
import type { LocalLlmCaller } from "./types.js";

function silentLogger() {
  return createJsonLogger({ service: "node-services", level: "off" });
}

describe("createLocalArenaApp HTTP routes", () => {
  it("serves personas, blind battle lifecycle, scoreboard, and self-refine routes", async () => {
    const llmCaller: LocalLlmCaller = async (request) => ({
      modelId: request.modelId,
      content:
        request.responseFormat === "json_object"
          ? JSON.stringify({
              summary: "Agreed",
              consensus: ["Local first"],
              divergences: [],
              recommendedNextSteps: ["Ship"],
            })
          : `Reply from ${request.modelId}`,
      latencyMs: 12,
    });

    const app = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller,
        logger: silentLogger(),
      }),
      blindBattle: new BlindBattleManager({
        llmCaller,
        coinFlip: () => 0,
        logger: silentLogger(),
      }),
      selfRefine: new SelfRefineRunner({
        llmCaller,
        logger: silentLogger(),
      }),
    });

    const personasRes = await app.request("/internal/v1/local-arena/personas");
    expect(personasRes.status).toBe(200);
    const personasBody = (await personasRes.json()) as {
      presets: { id: string }[];
    };
    expect(personasBody.presets).toHaveLength(4);

    const startBattleRes = await app.request(
      "/internal/v1/local-arena/battles",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "Compare mutex vs channel",
          category: "coding",
          modelIds: ["qwen3-8b", "llama3.3-8b"],
        }),
      },
    );
    expect(startBattleRes.status).toBe(201);
    const battle = (await startBattleRes.json()) as { battleId: string };

    const voteRes = await app.request(
      `/internal/v1/local-arena/battles/${battle.battleId}/vote`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ vote: "a_better" }),
      },
    );
    expect(voteRes.status).toBe(200);

    const pairsRes = await app.request(
      "/internal/v1/local-arena/preference-pairs",
    );
    expect(pairsRes.status).toBe(200);
    const pairsBody = (await pairsRes.json()) as { pairs: unknown[] };
    expect(pairsBody.pairs).toHaveLength(1);
  });

  it("enforces body limits, strict query/number validation, and catches loader errors safely", async () => {
    const llmCaller: LocalLlmCaller = async (request) => ({
      modelId: request.modelId,
      content: "reply",
      latencyMs: 5,
    });
    const app = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller,
        logger: silentLogger(),
      }),
      blindBattle: new BlindBattleManager({
        llmCaller,
        logger: silentLogger(),
      }),
      selfRefine: new SelfRefineRunner({
        llmCaller,
        logger: silentLogger(),
      }),
      loadSelfRefineDocuments: async () => {
        throw new Error(
          `loader failed with Bearer synthetic_secret_${"X".repeat(20)}`,
        );
      },
    });

    // Oversized JSON payload returns 413.
    const hugeDebate = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topic: "A".repeat(300 * 1024), personas: [] }),
    });
    expect(hugeDebate.status).toBe(413);

    // Invalid status filter returns 400.
    const badStatus = await app.request(
      "/internal/v1/local-arena/self-refine/proposals?status=bogus",
    );
    expect(badStatus.status).toBe(400);

    // Non-numeric maxTokens returns 400.
    const badMaxTokens = await app.request("/internal/v1/local-arena/battles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "hi",
        category: "coding",
        modelIds: ["m1", "m2"],
        maxTokens: "not-a-number",
      }),
    });
    expect(badMaxTokens.status).toBe(400);

    // Loader errors on self-refine/run are caught and redacted.
    const loaderFail = await app.request(
      "/internal/v1/local-arena/self-refine/run",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelId: "qwen3-8b" }),
      },
    );
    expect(loaderFail.status).toBe(400);
    const errText = await loaderFail.text();
    expect(errText).not.toContain("synthetic_secret_");
  });

  it("exposes GET /guard, maps 24 GB guard errors to 409/429/503, validates provider, and returns verdict_card", async () => {
    let releaseBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    let holdFirst = false;

    const llmCaller: LocalLlmCaller = async (request) => {
      if (holdFirst) {
        await blocked;
      }
      return {
        modelId: request.modelId,
        content:
          request.responseFormat === "json_object"
            ? JSON.stringify({
                summary: "Consensus achieved.",
                consensus: ["Use single local model on 24 GB Mac."],
                divergences: [],
                recommendedNextSteps: ["Deploy guard."],
              })
            : "Juror argument.",
        latencyMs: 8,
      };
    };

    const app = createLocalArenaApp({
      debateOrchestrator: new CyberDebateOrchestrator({
        llmCaller,
        hostTotalMemoryBytes: 24 * 1024 ** 3,
        logger: silentLogger(),
      }),
      blindBattle: new BlindBattleManager({
        llmCaller,
        logger: silentLogger(),
      }),
      selfRefine: new SelfRefineRunner({
        llmCaller,
        logger: silentLogger(),
      }),
    });

    const guardRes = await app.request("/internal/v1/local-arena/guard");
    expect(guardRes.status).toBe(200);
    const guard = (await guardRes.json()) as {
      constrained_24gb: boolean;
      max_active_debates: number;
      max_concurrency: number;
    };
    expect(guard.constrained_24gb).toBe(true);
    expect(guard.max_active_debates).toBe(1);
    expect(guard.max_concurrency).toBe(2);

    // Invalid persona provider -> 400.
    const badProvider = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Invalid provider test",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b", provider: "remote" },
          { presetId: "cost_controller", modelId: "qwen3-8b" },
        ],
      }),
    });
    expect(badProvider.status).toBe(400);

    // Multi-local model co-load -> 409 multi_local_model_blocked.
    const multiLocal = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Multi-local block",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b" },
          { presetId: "cost_controller", modelId: "llama3.3-8b" },
        ],
      }),
    });
    expect(multiLocal.status).toBe(409);
    const multiBody = (await multiLocal.json()) as {
      error: { code: string };
    };
    expect(multiBody.error.code).toBe("multi_local_model_blocked");

    // Cloud juror without cloudLlmCaller -> 503 cloud_caller_unavailable.
    const missingCloud = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Cloud unavailable",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b", provider: "local" },
          { presetId: "cost_controller", modelId: "gpt-5", provider: "cloud" },
        ],
      }),
    });
    expect(missingCloud.status).toBe(503);
    const cloudBody = (await missingCloud.json()) as {
      error: { code: string };
    };
    expect(cloudBody.error.code).toBe("cloud_caller_unavailable");

    // Overlapping debate -> 429 jury_busy; first completes with verdict_card.
    holdFirst = true;
    const firstPromise = app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Single active debate",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b" },
          { presetId: "cost_controller", modelId: "qwen3-8b" },
        ],
        rounds: 1,
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const secondRes = await app.request("/internal/v1/local-arena/debates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        topic: "Blocked second debate",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3-8b" },
          { presetId: "cost_controller", modelId: "qwen3-8b" },
        ],
        rounds: 1,
      }),
    });
    expect(secondRes.status).toBe(429);
    const busyBody = (await secondRes.json()) as { error: { code: string } };
    expect(busyBody.error.code).toBe("jury_busy");

    holdFirst = false;
    releaseBlocked();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
    const debate = (await firstRes.json()) as {
      verdict_card: {
        schema_version: number;
        verdict_label: string;
        details_collapsed_by_default: boolean;
      };
    };
    expect(debate.verdict_card.schema_version).toBe(1);
    expect(debate.verdict_card.verdict_label).toBe("consensus");
    expect(debate.verdict_card.details_collapsed_by_default).toBe(true);
  });
});
