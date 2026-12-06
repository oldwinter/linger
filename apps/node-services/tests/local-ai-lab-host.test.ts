import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { startHttpHost } from "../src/http-host.js";
import {
  mountLocalAiLabRoutes,
  resolveLocalAiLabLlmUrl,
} from "../src/local-ai-lab-host.js";
import {
  createNodeProcessRunner,
  type LocalProcessRunner,
} from "../src/lora-forge/index.js";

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

  it("aborts in-flight LoRA training jobs and SIGKILLs SIGTERM-ignoring child processes on stop()", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-ai-lab-shutdown-"));
    tempDirs.push(dir);

    const pidFile = path.join(dir, "trainer.pids.json");
    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-shutdown-seed-0123456789",
    };
    const token = serviceCredential("node-services-internal", env)!;
    const realRunner = createNodeProcessRunner({
      killGraceMs: 200,
      maxDurationMs: 60_000,
      baseEnv: { PATH: process.env.PATH },
    });

    // Spawn a real subprocess that ignores SIGTERM (and on POSIX spawns a
    // grandchild that also ignores SIGTERM) to verify process-group SIGKILL.
    const childScript = `
      const fs = require("node:fs");
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      let grandchildPid = null;
      if (process.platform !== "win32") {
        const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
        grandchildPid = gc.pid;
      }
      fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid }));
      setInterval(() => {}, 1000);
    `;
    const wrappedRunner: LocalProcessRunner = {
      run(spec, callbacks, signal) {
        return realRunner.run(
          {
            ...spec,
            executable: process.execPath,
            args: ["-e", childScript],
          },
          callbacks,
          signal,
        );
      },
    };

    const httpHost = await startHttpHost({
      host: "127.0.0.1",
      port: 0,
      closeTimeoutMs: 1_000,
    });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: createJsonLogger({
        service: "node-services-test",
        level: "off",
      }),
      environment: env,
      storageRoot: dir,
      processRunner: wrappedRunner,
      stopTimeoutMs: 4_000,
    });
    httpHost.finishStartup();

    const jobFetch = fetch(`${httpHost.url}/internal/v1/lora-forge/jobs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        backend: "mlx",
        baseModelId: "qwen3-8b",
        datasetFormat: "sft",
      }),
    }).catch(() => undefined);

    let pids: { childPid: number; grandchildPid: number | null } | undefined;
    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline) {
      try {
        const raw = await readFile(pidFile, "utf8");
        pids = JSON.parse(raw) as {
          childPid: number;
          grandchildPid: number | null;
        };
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(pids?.childPid).toBeGreaterThan(0);

    const stopStartedAt = performance.now();
    await handle.stop();
    await httpHost.close();
    const stopElapsedMs = performance.now() - stopStartedAt;

    expect(stopElapsedMs).toBeLessThan(4_000);
    const jobResponse = await jobFetch;
    if (jobResponse) {
      expect(jobResponse.status).toBe(200);
      const body = (await jobResponse.json()) as { status: string };
      expect(body.status).toBe("cancelled");
    }

    const isProcessAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadDeadline = Date.now() + 2_000;
    while (
      Date.now() < deadDeadline &&
      (isProcessAlive(pids!.childPid) ||
        (pids!.grandchildPid !== null && isProcessAlive(pids!.grandchildPid)))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(isProcessAlive(pids!.childPid)).toBe(false);
    if (pids!.grandchildPid !== null) {
      expect(isProcessAlive(pids!.grandchildPid)).toBe(false);
    }
  });

  it("resolves unified local oMLX URL precedence and rejects non-loopback overrides", () => {
    expect(resolveLocalAiLabLlmUrl({ environment: {} })).toBe(
      "http://127.0.0.1:8000/v1/chat/completions",
    );
    expect(
      resolveLocalAiLabLlmUrl({
        environment: { OMLX_BASE_URL: "http://127.0.0.1:8001" },
      }),
    ).toBe("http://127.0.0.1:8001/v1/chat/completions");
    expect(
      resolveLocalAiLabLlmUrl({
        environment: {
          OMLX_BASE_URL: "http://127.0.0.1:8001",
          LINGER_LOCAL_INFERENCE_URL: "http://localhost:8002/v1",
        },
      }),
    ).toBe("http://localhost:8002/v1/chat/completions");
    expect(
      resolveLocalAiLabLlmUrl({
        environment: {
          OMLX_BASE_URL: "http://127.0.0.1:8001",
          LINGER_LOCAL_INFERENCE_URL: "http://localhost:8002/v1",
          LOCAL_AI_LAB_LLM_URL: "http://[::1]:8003/v1/chat/completions",
        },
      }),
    ).toBe("http://[::1]:8003/v1/chat/completions");
    expect(
      resolveLocalAiLabLlmUrl({
        loopbackLlmUrl: "http://127.0.0.1:8004/v1/",
        environment: {
          LOCAL_AI_LAB_LLM_URL: "http://127.0.0.1:8003/v1",
        },
      }),
    ).toBe("http://127.0.0.1:8004/v1/chat/completions");

    expect(() =>
      resolveLocalAiLabLlmUrl({
        environment: {
          LINGER_LOCAL_INFERENCE_URL: "https://api.openai.com/v1",
        },
      }),
    ).toThrow(/non-loopback/i);
    expect(() =>
      resolveLocalAiLabLlmUrl({
        environment: { OMLX_BASE_URL: "http://192.168.1.10:8000" },
      }),
    ).toThrow(/non-loopback/i);
  });

  it("aborts in-flight local-arena requests during stop() so http.close() does not hang", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-ai-lab-arena-"));
    tempDirs.push(dir);

    let markUpstreamHit!: () => void;
    const upstreamHit = new Promise<void>((resolve) => {
      markUpstreamHit = resolve;
    });
    let markUpstreamClosed!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      markUpstreamClosed = resolve;
    });

    let seenUpstreamUrl = "";
    let seenCacheStoreHeader: string | string[] | undefined;
    const mockLlm = http.createServer((req, _res) => {
      seenUpstreamUrl = req.url ?? "";
      seenCacheStoreHeader = req.headers["x-omlx-cache-store"];
      markUpstreamHit();
      req.on("close", () => {
        markUpstreamClosed();
      });
    });
    await new Promise<void>((resolve) => {
      mockLlm.listen(0, "127.0.0.1", resolve);
    });
    const llmAddr = mockLlm.address();
    if (!llmAddr || typeof llmAddr === "string") {
      throw new Error("Mock LLM did not bind");
    }

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-arena-seed-0123456789",
    };
    const token = serviceCredential("node-services-internal", env)!;
    const httpHost = await startHttpHost({
      host: "127.0.0.1",
      port: 0,
      closeTimeoutMs: 1_000,
    });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: createJsonLogger({
        service: "node-services-test",
        level: "off",
      }),
      environment: env,
      storageRoot: dir,
      loopbackLlmUrl: `http://127.0.0.1:${llmAddr.port}/v1/chat/completions`,
      stopTimeoutMs: 3_000,
    });
    httpHost.finishStartup();

    try {
      const debateFetch = fetch(
        `${httpHost.url}/internal/v1/local-arena/debates`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: "Shutdown propagation",
            personas: [
              { presetId: "sharp_pm", modelId: "local-qwen" },
              { presetId: "pragmatic_architect", modelId: "local-qwen" },
            ],
            rounds: 1,
          }),
        },
      ).catch(() => undefined);

      await upstreamHit;
      expect(seenUpstreamUrl).toBe("/v1/chat/completions");
      expect(seenCacheStoreHeader).toBe("off");
      const stopStartedAt = performance.now();
      await handle.stop();
      await httpHost.close();
      const elapsedMs = performance.now() - stopStartedAt;

      expect(elapsedMs).toBeLessThan(2_500);
      await upstreamClosed;
      await debateFetch;
    } finally {
      mockLlm.closeAllConnections?.();
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    }
  });
});
