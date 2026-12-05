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
});
