import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { startHttpHost } from "../src/http-host.js";
import { mountLocalAiLabRoutes } from "../src/local-ai-lab-host.js";

describe("mountLocalAiLabRoutes", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("mounts local-arena, lora-forge, and hybrid-router on HttpHost with bearer auth", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-ai-lab-host-"));
    tempDirs.push(dir);

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-seed-0123456789abcdef",
    };
    const token = serviceCredential("node-services-internal", env)!;
    const http = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http,
      logger: createJsonLogger({ service: "node-services-test" }),
      environment: env,
      storageRoot: dir,
    });
    http.finishStartup();

    try {
      const unauth = await fetch(
        `${http.url}/internal/v1/local-arena/scoreboard`,
      );
      expect(unauth.status).toBe(401);

      const authHeaders = { authorization: `Bearer ${token}` };

      const scoreboardRes = await fetch(
        `${http.url}/internal/v1/local-arena/scoreboard?category=overall`,
        { headers: authHeaders },
      );
      expect(scoreboardRes.status).toBe(200);
      const scoreboard = (await scoreboardRes.json()) as {
        category: string;
        totalBattles: number;
      };
      expect(scoreboard.category).toBe("overall");
      expect(scoreboard.totalBattles).toBe(0);

      const overviewRes = await fetch(
        `${http.url}/internal/v1/lora-forge/overview`,
        { headers: authHeaders },
      );
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as {
        idleGate: { checks: unknown[] };
        adapters: unknown[];
      };
      expect(Array.isArray(overview.idleGate.checks)).toBe(true);
      expect(Array.isArray(overview.adapters)).toBe(true);

      const routerRes = await fetch(
        `${http.url}/internal/v1/hybrid-router/overview`,
        { headers: authHeaders },
      );
      expect(routerRes.status).toBe(200);
      const routerOverview = (await routerRes.json()) as {
        routing_policies: Record<string, { tier: string }>;
        savings: { referenceModelId: string };
        pricing_models: unknown[];
      };
      expect(routerOverview.routing_policies.background_memory?.tier).toBe(
        "local_only",
      );
      expect(routerOverview.pricing_models.length).toBeGreaterThan(0);

      const patchRes = await fetch(
        `${http.url}/internal/v1/hybrid-router/routing/deep_coding`,
        {
          method: "PATCH",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ tier: "local_first_escalate" }),
        },
      );
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { tier: string };
      expect(patched.tier).toBe("local_first_escalate");

      const refRes = await fetch(
        `${http.url}/internal/v1/hybrid-router/savings/reference-model`,
        {
          method: "PUT",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ model_id: "gpt-5" }),
        },
      );
      expect(refRes.status).toBe(200);
      const updatedSavings = (await refRes.json()) as {
        referenceModelId: string;
      };
      expect(updatedSavings.referenceModelId).toBe("gpt-5");
    } finally {
      await handle.stop();
      await http.close();
    }
  });
});
