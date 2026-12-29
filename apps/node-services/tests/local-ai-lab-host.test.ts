import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startHttpHost } from "../src/http-host.js";
import {
  mountLocalAiLabRoutes,
  resolveLocalAiLabLlmUrl,
} from "../src/local-ai-lab-host.js";

describe("mountLocalAiLabRoutes", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("mounts local-arena and hybrid-router on HttpHost with bearer auth", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-ai-lab-host-"));
    tempDirs.push(dir);

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-seed-0123456789abcdef",
    };
    const token = serviceCredential("node-services-internal", env)!;
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: createJsonLogger({ service: "node-services-test" }),
      environment: env,
      storageRoot: dir,
    });
    httpHost.finishStartup();

    try {
      const unauth = await fetch(
        `${httpHost.url}/internal/v1/local-arena/guard`,
      );
      expect(unauth.status).toBe(401);

      const authHeaders = { authorization: `Bearer ${token}` };

      const guardRes = await fetch(
        `${httpHost.url}/internal/v1/local-arena/guard`,
        { headers: authHeaders },
      );
      expect(guardRes.status).toBe(200);
      const guard = (await guardRes.json()) as {
        max_active_debates: number;
      };
      expect(guard.max_active_debates).toBeGreaterThanOrEqual(1);

      // Retired LoRA Forge mount returns 404.
      const forgeRes = await fetch(
        `${httpHost.url}/internal/v1/lora-forge/overview`,
        { headers: authHeaders },
      );
      expect(forgeRes.status).toBe(404);

      const routerRes = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/overview`,
        { headers: authHeaders },
      );
      expect(routerRes.status).toBe(200);
      const routerOverview = (await routerRes.json()) as {
        savings: { referenceModelId: string };
        pricing_models: unknown[];
        runtime_availability: { effectiveLocalAvailable: boolean };
      };
      expect(routerOverview.pricing_models.length).toBeGreaterThan(0);
      expect(
        typeof routerOverview.runtime_availability.effectiveLocalAvailable,
      ).toBe("boolean");
      expect("routing_policies" in routerOverview).toBe(false);

      const refRes = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/savings/reference-model`,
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
      await httpHost.close();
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
          method: "PUT",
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

  it("syncs live oMLX availability from descriptor into Hybrid Router and 24GB Arena guard", async () => {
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

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-omlx-live-seed-0123456789",
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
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
      hostTotalMemoryBytes: 24 * 1024 ** 3,
    });
    httpHost.finishStartup();

    try {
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
    } finally {
      await handle.stop();
      await httpHost.close();
      mockOmlx.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOmlx.close(() => resolve()));
    }
  });

  it("streams incremental SSE events on POST /internal/v1/local-arena/debates/stream and cancels in-flight oMLX inference on client abort", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-lab-jury-sse-"));
    tempDirs.push(dir);

    let mode: "normal" | "hang" = "normal";
    let markHangHit!: () => void;
    const hangHit = new Promise<void>((resolve) => {
      markHangHit = resolve;
    });
    let markHangAborted!: () => void;
    const hangAborted = new Promise<void>((resolve) => {
      markHangAborted = resolve;
    });

    const mockOmlx = http.createServer((req, res) => {
      if (mode === "hang") {
        markHangHit();
        req.on("close", () => {
          markHangAborted();
        });
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          response_format?: { type?: string };
        };
        const isSynthesis = payload.response_format?.type === "json_object";
        const content = isSynthesis
          ? JSON.stringify({
              summary: "Streamed consensus reached.",
              consensus: ["SSE delivers juror turns live."],
              divergences: [],
              recommendedNextSteps: ["Adopt /debates/stream in Room /jury."],
              votes: [
                {
                  personaId: "sharp_pm",
                  stance: "support",
                  headline: "Live progress removes blank waits.",
                },
                {
                  personaId: "pragmatic_architect",
                  stance: "support",
                  headline: "Clean abort propagation on disconnect.",
                },
              ],
            })
          : "Concise streamed juror argument.";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: payload.model ?? "local-qwen",
            choices: [{ message: { content } }],
            usage: { prompt_tokens: 40, completion_tokens: 20 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => {
      mockOmlx.listen(0, "127.0.0.1", resolve);
    });
    const omlxAddr = mockOmlx.address();
    if (!omlxAddr || typeof omlxAddr === "string") {
      throw new Error("Mock oMLX did not bind");
    }

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-sse-seed-0123456789abcdef",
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
      loopbackLlmUrl: `http://127.0.0.1:${omlxAddr.port}/v1/chat/completions`,
      omlxAvailabilitySync: false,
      hostTotalMemoryBytes: 24 * 1024 ** 3,
    });
    httpHost.finishStartup();

    try {
      // 1. Full end-to-end SSE stream through HttpHost -> Local Arena -> loopback mock oMLX.
      const res = await fetch(
        `${httpHost.url}/internal/v1/local-arena/debates/stream`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: "End-to-end SSE streaming verification",
            personas: [
              { presetId: "sharp_pm", modelId: "local-qwen" },
              { presetId: "pragmatic_architect", modelId: "local-qwen" },
            ],
            rounds: 1,
          }),
        },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(
        "text/event-stream; charset=utf-8",
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-accel-buffering")).toBe("no");

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const events: { event: string; data: Record<string, unknown> }[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary).trim();
          buffer = buffer.slice(boundary + 2);
          if (block) {
            let eventName = "message";
            let dataStr = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) {
                eventName = line.slice("event:".length).trim();
              } else if (line.startsWith("data:")) {
                dataStr += line.slice("data:".length).trim();
              }
            }
            if (dataStr) {
              events.push({
                event: eventName,
                data: JSON.parse(dataStr) as Record<string, unknown>,
              });
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }

      const progressKinds = events
        .filter((e) => e.event === "progress")
        .map((e) => e.data.kind);
      expect(progressKinds).toEqual([
        "round_started",
        "turn_completed",
        "turn_completed",
        "synthesis_started",
        "debate_completed",
      ]);
      const resultEvent = events.find((e) => e.event === "result");
      expect(resultEvent).toBeDefined();
      expect(resultEvent?.data.topic).toBe(
        "End-to-end SSE streaming verification",
      );

      // 2. Client abort immediately cancels in-flight oMLX inference.
      mode = "hang";
      const clientAbort = new AbortController();
      const abortedFetch = fetch(
        `${httpHost.url}/internal/v1/local-arena/debates/stream`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: "Abort propagation test",
            personas: [
              { presetId: "sharp_pm", modelId: "local-qwen" },
              { presetId: "pragmatic_architect", modelId: "local-qwen" },
            ],
            rounds: 1,
          }),
          signal: clientAbort.signal,
        },
      )
        .then(async (r) => {
          const rdr = r.body?.getReader();
          if (rdr) {
            try {
              while (!(await rdr.read()).done) {
                // drain until aborted
              }
            } catch {
              // expected abort
            }
          }
        })
        .catch(() => undefined);

      await hangHit;
      clientAbort.abort();
      await hangAborted;
      await abortedFetch;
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

  it("preserves explicit loopbackLlmUrl port 8000 provenance across cold ONNX switches and managed oMLX port migrations", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-ai-lab-p2-3-"));
    tempDirs.push(dir);

    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxKeyFile = path.join(dir, "onnx-lab.key");
    await writeFile(onnxKeyFile, "onnx-lab-canary\n", { mode: 0o600 });
    await writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyFile,
      }),
      { mode: 0o600 },
    );

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-8000-provenance-seed-0123456789",
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
    };
    const token = serviceCredential("node-services-internal", env)!;

    const realFetch = globalThis.fetch;
    const seen8000Urls: string[] = [];
    const seen8000Auths: Array<string | null> = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.startsWith("http://127.0.0.1:8000/")) {
          seen8000Urls.push(url);
          seen8000Auths.push(new Headers(init?.headers).get("authorization"));
          if (url.endsWith("/v1/models/status")) {
            return Response.json({
              model_memory_used: 4 * 1024 ** 3,
              models: [
                {
                  id: "explicit-lab-8000-qwen",
                  model_type: "llm",
                  loaded: true,
                  memory_bytes: 4 * 1024 ** 3,
                },
              ],
            });
          }
          if (url.endsWith("/v1/chat/completions")) {
            return Response.json({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      verdict: "proceed",
                      summary: "Explicit Lab :8000 answered.",
                      consensus: [],
                      disagreements: [],
                      risks: [],
                      recommended_actions: ["Ship cleanly."],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 8 },
            });
          }
        }
        if (
          url.startsWith("http://127.0.0.1:41234/") ||
          url.startsWith("http://127.0.0.1:8123/")
        ) {
          throw new Error(`Unexpected redirected request to ${url}`);
        }
        return realFetch(input, init);
      });

    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    let handle: Awaited<ReturnType<typeof mountLocalAiLabRoutes>> | undefined;
    try {
      handle = await mountLocalAiLabRoutes({
        http: httpHost,
        logger: createJsonLogger({
          service: "node-services-test",
          level: "off",
        }),
        loopbackLlmUrl: "http://127.0.0.1:8000",
        environment: env,
        storageRoot: path.join(dir, "lab"),
      });
      httpHost.finishStartup();

      const snap = await handle.syncOmlxAvailability();
      expect(snap.localModelAvailable).toBe(true);
      expect(snap.activeLocalModelId).toBe("explicit-lab-8000-qwen");

      const debateRes = await realFetch(
        `${httpHost.url}/internal/v1/local-arena/debates`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: "Explicit port 8000 provenance during cold ONNX switch",
            rounds: 1,
            personas: [
              {
                presetId: "sharp_pm",
                modelId: "explicit-lab-8000-qwen",
                provider: "local",
              },
              {
                presetId: "paranoid_security",
                modelId: "explicit-lab-8000-qwen",
                provider: "local",
              },
            ],
          }),
        },
      );
      const rawBody = await debateRes.text();
      expect(debateRes.status, rawBody).toBe(200);
      expect(seen8000Urls.some((u) => u.endsWith("/v1/chat/completions"))).toBe(
        true,
      );
      expect(seen8000Auths.every((a) => a === null)).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await handle?.stop();
      await httpHost.close();
    }
  });

  it("keeps Arena and Hybrid Router provenance aligned for raw full-length :8000/v1/chat/completions env URL pairs while ONNX owns :41234", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-ai-lab-p2-1-r4-"));
    tempDirs.push(dir);

    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxKeyFile = path.join(dir, "onnx-lab-r4.key");
    await writeFile(onnxKeyFile, "onnx-lab-r4-canary\n", { mode: 0o600 });
    await writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyFile,
      }),
      { mode: 0o600 },
    );

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-local-ai-lab-raw-full-8000-seed-0123456789",
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      VOICE_LOCAL_LLM_URL: "http://127.0.0.1:8000/v1/chat/completions",
      OMLX_BASE_URL: "http://127.0.0.1:8000/v1/chat/completions",
    };
    const token = serviceCredential("node-services-internal", env)!;

    const realFetch = globalThis.fetch;
    let modelPosts = 0;
    const seen8000Auths: Array<string | null> = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.startsWith("http://127.0.0.1:8000/")) {
          seen8000Auths.push(new Headers(init?.headers).get("authorization"));
          if (url.endsWith("/v1/models/status")) {
            return Response.json({
              model_memory_used: 4 * 1024 ** 3,
              models: [
                {
                  id: "explicit-raw-8000-qwen",
                  model_type: "llm",
                  loaded: true,
                  memory_bytes: 4 * 1024 ** 3,
                },
              ],
            });
          }
          if (url.endsWith("/v1/chat/completions")) {
            modelPosts += 1;
            return Response.json({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      verdict: "proceed",
                      summary: "Explicit raw full :8000 answered.",
                      consensus: [],
                      disagreements: [],
                      risks: [],
                      recommended_actions: ["Keep provenance explicit."],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 14, completion_tokens: 9 },
            });
          }
        }
        if (url.startsWith("http://127.0.0.1:41234/")) {
          throw new Error(`Unexpected request to ONNX port ${url}`);
        }
        return realFetch(input, init);
      });

    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    let handle: Awaited<ReturnType<typeof mountLocalAiLabRoutes>> | undefined;
    try {
      handle = await mountLocalAiLabRoutes({
        http: httpHost,
        logger: createJsonLogger({
          service: "node-services-test",
          level: "off",
        }),
        environment: env,
        storageRoot: path.join(dir, "lab"),
      });
      httpHost.finishStartup();

      const snap = await handle.syncOmlxAvailability();
      expect(snap.localModelAvailable).toBe(true);
      expect(snap.activeLocalModelId).toBe("explicit-raw-8000-qwen");

      const debateRes = await realFetch(
        `${httpHost.url}/internal/v1/local-arena/debates`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            topic: "Raw full :8000/v1/chat/completions provenance parity",
            rounds: 1,
            personas: [
              {
                presetId: "sharp_pm",
                modelId: "explicit-raw-8000-qwen",
                provider: "local",
              },
              {
                presetId: "paranoid_security",
                modelId: "explicit-raw-8000-qwen",
                provider: "local",
              },
            ],
          }),
        },
      );
      const rawBody = await debateRes.text();
      expect(debateRes.status, rawBody).toBe(200);
      expect(modelPosts).toBe(3);
      expect(seen8000Auths.every((a) => a === null)).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      await handle?.stop();
      await httpHost.close();
    }
  });
});
