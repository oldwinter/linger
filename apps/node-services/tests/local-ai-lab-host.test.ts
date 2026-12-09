import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
      telemetryProvider: () => ({
        powerSource: "ac",
        activeInferenceSlots: 0,
        activeUserSessions: 1,
        userIdleSeconds: 900,
        thermalState: "nominal",
        freeMemoryBytes: 12 * 1024 ** 3,
        totalMemoryBytes: 24 * 1024 ** 3,
        observedAt: new Date().toISOString(),
      }),
      stopTimeoutMs: 4_000,
    });
    httpHost.finishStartup();

    const jobResponse = await fetch(
      `${httpHost.url}/internal/v1/lora-forge/jobs`,
      {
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
      },
    );
    expect(jobResponse.status).toBe(202);
    const acceptedJob = (await jobResponse.json()) as {
      jobId: string;
      status: string;
    };
    expect(acceptedJob.status).toBe("running");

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
      // Single-local multi-persona `/jury` opts into oMLX shared-prefix KV caching
      // on juror turns by omitting X-oMLX-Cache-Store (Moderator synthesis keeps "off").
      expect(seenCacheStoreHeader).toBeUndefined();
      // Active local inference blocks the LoRA idle gate while the debate call is in flight.
      const gateWhileBusyRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/idle-gate`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(gateWhileBusyRes.status).toBe(200);
      const gateWhileBusy = (await gateWhileBusyRes.json()) as {
        permitted: boolean;
        checks: { id: string; passed: boolean }[];
      };
      expect(gateWhileBusy.permitted).toBe(false);
      expect(
        gateWhileBusy.checks.find((check) => check.id === "idle_slots")?.passed,
      ).toBe(false);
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

  it("loads persisted savings across restart, flushes runtimeBridge on stop, and syncs availability to jury guard", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-lab-sync-"));
    tempDirs.push(dir);

    const seenHeaders: {
      isSynthesis: boolean;
      cacheStore: string | string[] | undefined;
    }[] = [];
    const mockLlm = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          response_format?: { type?: string };
        };
        const isSynthesis = payload.response_format?.type === "json_object";
        seenHeaders.push({
          isSynthesis,
          cacheStore: req.headers["x-omlx-cache-store"],
        });
        const content = isSynthesis
          ? JSON.stringify({
              summary: "Proceed with single local model.",
              consensus: ["Shared prefix saves KV memory."],
              divergences: [],
              recommendedNextSteps: ["Ship guardrails."],
              votes: [
                {
                  personaId: "sharp_pm",
                  stance: "support",
                  headline: "Fast turnaround with one model.",
                },
                {
                  personaId: "pragmatic_architect",
                  stance: "support",
                  headline: "Clean bounded memory envelope.",
                },
              ],
            })
          : "Concise juror reply.";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: payload.model ?? "local-qwen",
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 50, completion_tokens: 25 },
          }),
        );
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
      LINGER_SECRET_SEED: "test-local-ai-lab-sync-seed-0123456789",
    };
    const token = serviceCredential("node-services-internal", env)!;
    const llmUrl = `http://127.0.0.1:${llmAddr.port}/v1/chat/completions`;

    try {
      const host1 = await startHttpHost({ host: "127.0.0.1", port: 0 });
      const handle1 = await mountLocalAiLabRoutes({
        http: host1,
        logger: createJsonLogger({
          service: "node-services-test",
          level: "off",
        }),
        environment: env,
        storageRoot: dir,
        loopbackLlmUrl: llmUrl,
        hostTotalMemoryBytes: 24 * 1024 ** 3,
      });
      host1.finishStartup();

      // Propagate heavy resident local model (>11 GiB) via hybrid-router availability.
      const availRes = await fetch(
        `${host1.url}/internal/v1/hybrid-router/availability`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            localModelAvailable: true,
            activeLocalModelId: "local-qwen-14b",
            activeLocalModelBytes: 12 * 1024 ** 3,
          }),
        },
      );
      expect(availRes.status).toBe(200);

      const guardRes = await fetch(
        `${host1.url}/internal/v1/local-arena/guard`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(guardRes.status).toBe(200);
      const guard = (await guardRes.json()) as {
        constrained_24gb: boolean;
        max_concurrency: number;
        heavy_model_single_concurrency: boolean;
      };
      expect(guard.constrained_24gb).toBe(true);
      expect(guard.heavy_model_single_concurrency).toBe(true);
      expect(guard.max_concurrency).toBe(1);

      // Run single-local multi-persona debate: jurors omit header, moderator sends "off".
      const debateRes = await fetch(
        `${host1.url}/internal/v1/local-arena/debates`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: "KV cache reuse check",
            personas: [
              { presetId: "sharp_pm", modelId: "local-qwen-14b" },
              { presetId: "pragmatic_architect", modelId: "local-qwen-14b" },
            ],
            rounds: 1,
          }),
        },
      );
      expect(debateRes.status).toBe(200);
      const debateBody = (await debateRes.json()) as {
        verdict_card: {
          schema_version: number;
          verdict_label: string;
          memory_guard: { effective_concurrency: number };
        };
      };
      expect(debateBody.verdict_card.schema_version).toBe(1);
      expect(debateBody.verdict_card.verdict_label).toBe("consensus");
      expect(debateBody.verdict_card.memory_guard.effective_concurrency).toBe(
        1,
      );
      expect(
        seenHeaders.filter((h) => !h.isSynthesis).map((h) => h.cacheStore),
      ).toEqual([undefined, undefined]);
      expect(
        seenHeaders.filter((h) => h.isSynthesis).map((h) => h.cacheStore),
      ).toEqual(["off"]);

      // Record live usage via runtimeBridge and verify persistence survives stop() + remount.
      handle1.runtimeBridge.recordModelInvokeUsage({
        kind: "title",
        runtimeType: "pi",
        model: "localmodels-lib-qwen/local-qwen-14b",
        outcome: "completed",
        usage: {
          input_tokens: 12_000,
          cached_input_tokens: 0,
          output_tokens: 3_000,
        },
      });
      await handle1.stop();
      await host1.close();

      const host2 = await startHttpHost({ host: "127.0.0.1", port: 0 });
      const handle2 = await mountLocalAiLabRoutes({
        http: host2,
        logger: createJsonLogger({
          service: "node-services-test",
          level: "off",
        }),
        environment: env,
        storageRoot: dir,
        loopbackLlmUrl: llmUrl,
        hostTotalMemoryBytes: 24 * 1024 ** 3,
      });
      host2.finishStartup();

      const overviewRes = await fetch(
        `${host2.url}/internal/v1/hybrid-router/overview`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as {
        savings: { total_local_calls: number; month_saved_usd: number };
      };
      expect(overview.savings.total_local_calls).toBe(1);
      expect(overview.savings.month_saved_usd).toBeGreaterThan(0);

      await handle2.stop();
      await host2.close();
    } finally {
      mockLlm.closeAllConnections?.();
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    }
  });

  it("loads local published Wiki pages into Self-Refine passes and personal LoRA SFT dataset builds", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-lab-wiki-"));
    tempDirs.push(dir);

    const memoryContextRoot = path.join(dir, "context-host");
    const wikiDir = path.join(
      memoryContextRoot,
      "actor_owner",
      "memory",
      "knowledge",
      "projects",
    );
    await mkdir(wikiDir, { recursive: true });
    await writeFile(
      path.join(wikiDir, "omlx-architecture.md"),
      [
        "---",
        'title: "oMLX Architecture"',
        "tags: [local-first, inference]",
        "---",
        "# oMLX Architecture",
        "",
        "Local inference runs on Apple Silicon with 24GB unified memory guardrails.",
      ].join("\n"),
      "utf8",
    );

    const mockLlm = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "local-qwen-9b",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    contradictions: [],
                    missingLinks: [],
                    variants: [
                      {
                        label: "Tighter opening",
                        summary: "Clarify 24GB unified memory guardrail.",
                        rewrittenContent:
                          "# oMLX Architecture\n\nLocal inference stays within 24GB unified memory guardrails.",
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 30 },
          }),
        );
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
      LINGER_SECRET_SEED: "test-local-ai-lab-wiki-seed-0123456789",
    };
    const token = serviceCredential("node-services-internal", env)!;

    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: createJsonLogger({
        service: "node-services-test",
        level: "off",
      }),
      environment: env,
      storageRoot: path.join(dir, "lab"),
      memoryContextRoot,
      loopbackLlmUrl: `http://127.0.0.1:${llmAddr.port}/v1/chat/completions`,
    });
    httpHost.finishStartup();

    try {
      const refineRes = await fetch(
        `${httpHost.url}/internal/v1/local-arena/self-refine/run`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ modelId: "local-qwen-9b" }),
        },
      );
      expect(refineRes.status).toBe(200);
      const refineSummary = (await refineRes.json()) as {
        reviewedCount: number;
        proposalsCreated: Array<{ documentTitle: string }>;
      };
      expect(refineSummary.reviewedCount).toBe(1);
      expect(refineSummary.proposalsCreated).toHaveLength(1);
      expect(refineSummary.proposalsCreated[0]?.documentTitle).toBe(
        "oMLX Architecture",
      );

      const datasetRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/datasets/build`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ format: "sft" }),
        },
      );
      expect(datasetRes.status).toBe(201);
      const dataset = (await datasetRes.json()) as {
        totalInputRecords: number;
        trainCount: number;
        sourceCounts: { wiki: number; blind_battle: number };
      };
      expect(dataset.totalInputRecords).toBe(1);
      expect(dataset.trainCount).toBe(1);
      expect(dataset.sourceCounts.wiki).toBe(1);
      expect(dataset.sourceCounts.blind_battle).toBe(0);
    } finally {
      await handle.stop();
      await httpHost.close();
      mockLlm.closeAllConnections?.();
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    }
  });

  it("writes Self-Refine accepted rewrites back to local Wiki and builds LoRA datasets from all four personal sources", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-lab-4sources-"));
    tempDirs.push(dir);

    const memoryContextRoot = path.join(dir, "context-host");
    const wikiDir = path.join(
      memoryContextRoot,
      "actor_owner",
      "memory",
      "knowledge",
      "projects",
    );
    const wikiPath = path.join(wikiDir, "omlx-architecture.md");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(
      wikiPath,
      [
        "---",
        'title: "oMLX Architecture"',
        "tags: [local-first, inference]",
        "---",
        "# oMLX Architecture",
        "",
        "Local inference runs on Apple Silicon with 24GB unified memory guardrails.",
      ].join("\n"),
      "utf8",
    );

    const pocketDir = path.join(
      memoryContextRoot,
      "actor_owner",
      "memory-state",
      "evidence",
      "2026-12-08",
      "sessions",
    );
    await mkdir(pocketDir, { recursive: true });
    await writeFile(
      path.join(pocketDir, "pocket-note.md"),
      [
        "# Pocket Note",
        "",
        "Always inspect oMLX KV cache hit ratios before shrinking context windows on 24GB Macs.",
      ].join("\n"),
      "utf8",
    );

    const meDir = path.join(memoryContextRoot, "actor_owner", "memory", "me");
    await mkdir(meDir, { recursive: true });
    await writeFile(
      path.join(meDir, "memory.md"),
      [
        "# Memory",
        "",
        "## Communication & Working Style",
        "- Lead with the verified benchmark delta instead of verbose preamble.",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(meDir, "rules.md"),
      [
        "## Style Correction",
        "Rule: Keep release status replies concise and data-first.",
        "Prompt: Report the latest 24GB Mac benchmark.",
        "Original: Sure! Here is a long introduction about benchmarks before giving the numbers.",
        "Corrected: Qwen3-14B-4bit sustained 48 tok/s within 12.5 GiB RSS.",
      ].join("\n"),
      "utf8",
    );

    const mockLlm = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          response_format?: { type?: string };
          model?: string;
        };
        const content =
          body.response_format?.type === "json_object"
            ? JSON.stringify({
                contradictions: [],
                missingLinks: [],
                variants: [
                  {
                    label: "Tighter opening",
                    summary: "Clarify 24GB unified memory guardrail.",
                    rewrittenContent:
                      "# oMLX Architecture\n\nLocal inference stays strictly within 24GB unified memory guardrails.",
                  },
                ],
              })
            : `Reply from ${body.model ?? "local-model"}`;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: body.model ?? "local-qwen-9b",
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 40, completion_tokens: 30 },
          }),
        );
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
      LINGER_SECRET_SEED: "test-local-ai-lab-4sources-seed-0123456789",
    };
    const token = serviceCredential("node-services-internal", env)!;
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: createJsonLogger({
        service: "node-services-test",
        level: "off",
      }),
      environment: env,
      storageRoot: path.join(dir, "lab"),
      memoryContextRoot,
      loopbackLlmUrl: `http://127.0.0.1:${llmAddr.port}/v1/chat/completions`,
    });
    httpHost.finishStartup();

    try {
      // 1. Self-Refine run + accept -> writes back atomically to disk keeping frontmatter.
      const refineRes = await fetch(
        `${httpHost.url}/internal/v1/local-arena/self-refine/run`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ modelId: "local-qwen-9b" }),
        },
      );
      expect(refineRes.status).toBe(200);
      const refineSummary = (await refineRes.json()) as {
        proposalsCreated: Array<{
          proposalId: string;
          variants: Array<{ id: string }>;
        }>;
      };
      const proposal = refineSummary.proposalsCreated[0]!;
      const variantId = proposal.variants[0]!.id;

      const acceptRes = await fetch(
        `${httpHost.url}/internal/v1/local-arena/self-refine/proposals/${proposal.proposalId}/accept`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ variantId }),
        },
      );
      expect(acceptRes.status).toBe(200);
      const updatedWiki = await readFile(wikiPath, "utf8");
      expect(updatedWiki).toContain('title: "oMLX Architecture"');
      expect(updatedWiki).toContain(
        "Local inference stays strictly within 24GB unified memory guardrails.",
      );

      // 2. Record a blind battle vote so blind_battle preference pairs exist too.
      const battleRes = await fetch(
        `${httpHost.url}/internal/v1/local-arena/battles`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            prompt: "Summarize the 24GB unified memory guardrail in one line.",
            category: "coding",
            modelIds: ["local-qwen-9b", "local-qwen-4b"],
          }),
        },
      );
      expect(battleRes.status).toBe(201);
      const battle = (await battleRes.json()) as { battleId: string };
      const voteRes = await fetch(
        `${httpHost.url}/internal/v1/local-arena/battles/${battle.battleId}/vote`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ vote: "a_better" }),
        },
      );
      expect(voteRes.status).toBe(200);

      // 3. Build SFT dataset and verify all 4 personal sources are ingested.
      const sftRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/datasets/build`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ format: "sft" }),
        },
      );
      expect(sftRes.status).toBe(201);
      const sftDataset = (await sftRes.json()) as {
        totalInputRecords: number;
        sourceCounts: {
          wiki: number;
          pocket_note: number;
          my_rules: number;
          blind_battle: number;
        };
      };
      expect(sftDataset.sourceCounts.wiki).toBeGreaterThanOrEqual(1);
      expect(sftDataset.sourceCounts.pocket_note).toBeGreaterThanOrEqual(1);
      expect(sftDataset.sourceCounts.my_rules).toBeGreaterThanOrEqual(1);
      expect(sftDataset.sourceCounts.blind_battle).toBeGreaterThanOrEqual(1);

      // 4. Build DPO dataset and verify preference pairs from blind_battle & my_rules.
      const dpoRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/datasets/build`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ format: "dpo" }),
        },
      );
      expect(dpoRes.status).toBe(201);
      const dpoDataset = (await dpoRes.json()) as {
        sourceCounts: {
          my_rules: number;
          blind_battle: number;
        };
      };
      expect(dpoDataset.sourceCounts.blind_battle).toBeGreaterThanOrEqual(1);
      expect(dpoDataset.sourceCounts.my_rules).toBeGreaterThanOrEqual(1);
    } finally {
      await handle.stop();
      await httpHost.close();
      mockLlm.closeAllConnections?.();
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    }
  });

  it("syncs live oMLX availability from descriptor into Hybrid Router and 24GB Arena guard, and exposes active LoRA adapters", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-lab-omlx-live-"));
    tempDirs.push(dir);

    const omlxSecret = "omlx-live-secret-token";
    let seenAuth: string | undefined;
    let seenCacheStore: string | string[] | undefined;
    const mockOmlx = http.createServer((req, res) => {
      if (req.url === "/v1/models/status") {
        seenAuth = req.headers.authorization;
        seenCacheStore = req.headers["x-omlx-cache-store"];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                id: "mlx-community/Qwen3-14B-4bit",
                loaded: true,
                memory_bytes: 12 * 1024 ** 3,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      mockOmlx.listen(0, "127.0.0.1", resolve);
    });
    const omlxAddr = mockOmlx.address();
    if (!omlxAddr || typeof omlxAddr === "string") {
      throw new Error("Mock oMLX did not bind");
    }

    const descriptorPath = path.join(dir, "omlx-runtime.json");
    await writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: `http://127.0.0.1:${omlxAddr.port}`,
        api_key: omlxSecret,
        chat_model: "mlx-community/Qwen3-14B-4bit",
      }),
      { mode: 0o600 },
    );

    const fakeTrainerRunner: LocalProcessRunner = {
      async run(spec, callbacks) {
        const adapterIdx = spec.args.indexOf("--adapter-path");
        if (adapterIdx !== -1 && spec.args[adapterIdx + 1]) {
          const outDir = spec.args[adapterIdx + 1]!;
          await mkdir(outDir, { recursive: true });
          await writeFile(
            path.join(outDir, "adapters.safetensors"),
            "weights",
            "utf8",
          );
        }
        callbacks.onStdoutLine("Iter 1: Train loss 1.250");
        callbacks.onStdoutLine("Iter 2: Train loss 0.850, Val loss 0.900");
        return { exitCode: 0, signal: null, timedOut: false };
      },
    };

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-omlx-live-seed-0123456789",
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
    };
    const token = serviceCredential("node-services-internal", env)!;
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: createJsonLogger({
        service: "node-services-test",
        level: "off",
      }),
      environment: env,
      storageRoot: path.join(dir, "lab"),
      hostTotalMemoryBytes: 24 * 1024 ** 3,
      processRunner: fakeTrainerRunner,
      telemetryProvider: () => ({
        powerSource: "ac",
        activeInferenceSlots: 0,
        activeUserSessions: 1,
        userIdleSeconds: 900,
        thermalState: "nominal",
        freeMemoryBytes: 12 * 1024 ** 3,
        totalMemoryBytes: 24 * 1024 ** 3,
        observedAt: new Date().toISOString(),
      }),
    });
    httpHost.finishStartup();

    try {
      // 1. Live oMLX availability sync updates both Hybrid Router and Arena 24GB guard.
      const snapshot = await handle.syncOmlxAvailability();
      expect(snapshot.localModelAvailable).toBe(true);
      expect(snapshot.activeLocalModelId).toBe("mlx-community/Qwen3-14B-4bit");
      expect(snapshot.activeLocalModelBytes).toBe(12 * 1024 ** 3);
      expect(seenAuth).toBe(`Bearer ${omlxSecret}`);
      expect(seenCacheStore).toBe("off");

      const guardRes = await fetch(
        `${httpHost.url}/internal/v1/local-arena/guard`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(guardRes.status).toBe(200);
      const guard = (await guardRes.json()) as {
        heavy_model_single_concurrency: boolean;
        max_concurrency: number;
      };
      expect(guard.heavy_model_single_concurrency).toBe(true);
      expect(guard.max_concurrency).toBe(1);

      const routerOverviewRes = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/overview`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(routerOverviewRes.status).toBe(200);
      const routerOverview = (await routerOverviewRes.json()) as {
        runtime_availability: {
          localModelAvailable: boolean;
          activeLocalModelId: string | null;
          activeLocalModelBytes: number;
        };
      };
      expect(routerOverview.runtime_availability.localModelAvailable).toBe(
        true,
      );
      expect(routerOverview.runtime_availability.activeLocalModelId).toBe(
        "mlx-community/Qwen3-14B-4bit",
      );
      expect(routerOverview.runtime_availability.activeLocalModelBytes).toBe(
        12 * 1024 ** 3,
      );

      // 2. Async LoRA job completion + activation -> active adapter lookup works.
      const startRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/jobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            backend: "mlx",
            baseModelId: "mlx-community/Qwen3-14B-4bit",
            datasetFormat: "sft",
            totalSteps: 2,
          }),
        },
      );
      expect(startRes.status).toBe(202);
      const accepted = (await startRes.json()) as { jobId: string };

      let finishedAdapterId: string | undefined;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const pollRes = await fetch(
          `${httpHost.url}/internal/v1/lora-forge/jobs/${accepted.jobId}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        const job = (await pollRes.json()) as {
          status: string;
          adapterId?: string;
        };
        if (job.status === "completed" && job.adapterId) {
          finishedAdapterId = job.adapterId;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(finishedAdapterId).toBeTruthy();

      const activateRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/adapters/${finishedAdapterId!}/activate`,
        { method: "POST", headers: authHeaders },
      );
      expect(activateRes.status).toBe(200);

      const active = await handle.getActiveAdapter(
        "mlx-community/Qwen3-14B-4bit",
      );
      expect(active?.id).toBe(finishedAdapterId);
      expect(active?.adapterPath).toContain(
        path.join(dir, "lab", "lora-forge"),
      );

      const forgeOverviewRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/overview`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(forgeOverviewRes.status).toBe(200);
      const forgeOverview = (await forgeOverviewRes.json()) as {
        activeAdapters: Array<{ id: string }>;
      };
      expect(
        forgeOverview.activeAdapters.some(
          (item) => item.id === finishedAdapterId,
        ),
      ).toBe(true);
    } finally {
      await handle.stop();
      await httpHost.close();
      mockOmlx.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOmlx.close(() => resolve()));
    }
  });

  it("bridges modelCall into CyberDebateOrchestrator cloudLlmCaller so hybrid /jury debates execute without 503", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-lab-jury-cloud-"));
    tempDirs.push(dir);

    const mockLocalLlm = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "qwen3-8b",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    recommendation: "Adopt hybrid inference",
                    consensus: ["Keep local model within 24GB headroom"],
                    dissent: ["Watch tail latency"],
                    risks: ["Cloud rate limits"],
                    nextSteps: ["Run canary benchmark"],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 25 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => {
      mockLocalLlm.listen(0, "127.0.0.1", resolve);
    });
    const addr = mockLocalLlm.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Mock local LLM did not bind");
    }

    const cloudCalls: string[] = [];
    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-jury-cloud-seed-0123456789",
    };
    const token = serviceCredential("node-services-internal", env)!;
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: createJsonLogger({
        service: "node-services-test",
        level: "off",
      }),
      environment: env,
      storageRoot: path.join(dir, "lab"),
      loopbackLlmUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
      omlxAvailabilitySync: false,
      modelCall: () => ({
        call: async () => {
          throw new Error("unused");
        },
        workspace: async () => {
          throw new Error("unused");
        },
        chain: async () => {
          throw new Error("unused");
        },
        text: async (req) => {
          cloudCalls.push(req.key);
          return {
            output: "Cloud juror agrees with keeping local headroom safe.",
            model: "cloud-partner-model",
          };
        },
      }),
    });
    httpHost.finishStartup();

    try {
      const res = await fetch(
        `${httpHost.url}/internal/v1/local-arena/debates`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: "Hybrid local + cloud jury verification",
            rounds: 1,
            personas: [
              { presetId: "sharp_pm", modelId: "qwen3-8b", provider: "local" },
              {
                presetId: "cost_controller",
                modelId: "gpt-5",
                provider: "cloud",
              },
            ],
          }),
        },
      );
      const rawBody = await res.text();
      expect(res.status, rawBody).toBe(200);
      const parsed = JSON.parse(rawBody) as {
        verdict_card?: { jury_mode?: string };
      };
      expect(parsed.verdict_card?.jury_mode).toBe("hybrid_local_plus_cloud");
      expect(cloudCalls.length).toBeGreaterThanOrEqual(1);
    } finally {
      await handle.stop();
      await httpHost.close();
      mockLocalLlm.closeAllConnections?.();
      await new Promise<void>((resolve) => mockLocalLlm.close(() => resolve()));
    }
  });
});
