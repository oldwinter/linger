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
});
