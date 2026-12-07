import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  PHASE3_THRESHOLDS,
  computeComparison,
  formatMarkdownReport,
  parseArgs,
  runBenchmark,
  startMockOMLXServer,
} from "./bench-local-pi-omlx.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = path.resolve(import.meta.dirname, "bench-local-pi-omlx.mjs");

describe("scripts/bench-local-pi-omlx.mjs", () => {
  it("parses mock, live endpoint, and output flags while rejecting missing mode", () => {
    expect(() => parseArgs([])).toThrow(/--mock|--endpoint/);
    expect(() => parseArgs(["--mock", "--turns", "0"])).toThrow(/--turns/);
    expect(() => parseArgs(["--mock", "--format", "yaml"])).toThrow(/--format/);

    const mockOpts = parseArgs([
      "--mock",
      "--turns",
      "3",
      "--quantization",
      "affine4",
      "--format",
      "json",
    ]);
    expect(mockOpts.mock).toBe(true);
    expect(mockOpts.turns).toBe(3);
    expect(mockOpts.quantization).toBe("affine4");
    expect(mockOpts.format).toBe("json");

    const liveOpts = parseArgs([
      "--endpoint",
      "http://127.0.0.1:8000",
      "--model",
      "Qwen3.5-9B-oQ4e",
    ]);
    expect(liveOpts.mock).toBe(false);
    expect(liveOpts.endpoint).toBe("http://127.0.0.1:8000");
    expect(liveOpts.model).toBe("Qwen3.5-9B-oQ4e");
  });

  it("runs --mock end-to-end via CLI and outputs passing JSON and Markdown reports", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "linger-bench-mock-"));
    try {
      const jsonPath = path.join(workDir, "report.json");
      const mdPath = path.join(workDir, "report.md");

      const { stdout } = await execFileAsync(
        process.execPath,
        [
          scriptPath,
          "--mock",
          "--format",
          "json",
          "--json-out",
          jsonPath,
          "--markdown-out",
          mdPath,
        ],
        { timeout: 20_000 },
      );

      const parsed = JSON.parse(stdout);
      expect(parsed.mode).toBe("mock");
      expect(parsed.passed).toBe(true);
      expect(parsed.gates).toEqual({
        ttftAndCache: true,
        throughput: true,
        toolCalling: true,
        memorySafety: true,
        hybridRetrieval: true,
      });
      expect(parsed.metrics.ttftAndCache.warmTtftP50Ms).toBeLessThan(
        PHASE3_THRESHOLDS.maxWarmTtftMs,
      );
      expect(parsed.metrics.ttftAndCache.cacheHitRate).toBeGreaterThanOrEqual(
        PHASE3_THRESHOLDS.minCacheHitRate,
      );
      expect(parsed.metrics.ttftAndCache.cacheStoreOffPreserved).toBe(true);
      expect(parsed.metrics.toolCalling.harness.total).toBe(20);
      expect(parsed.metrics.toolCalling.harness.passed).toBe(20);
      expect(parsed.metrics.memorySafety.activePeakGiB).toBeLessThanOrEqual(
        PHASE3_THRESHOLDS.maxActivePeakGiB,
      );
      expect(parsed.metrics.hybridRetrieval.recallAt10).toBeGreaterThanOrEqual(
        PHASE3_THRESHOLDS.minRetrievalRecallAt10,
      );
      expect(parsed.metrics.hybridRetrieval.p95LatencyMs).toBeLessThan(
        PHASE3_THRESHOLDS.maxRetrievalP95Ms,
      );

      const savedJson = JSON.parse(await readFile(jsonPath, "utf8"));
      expect(savedJson.passed).toBe(true);
      const savedMd = await readFile(mdPath, "utf8");
      expect(savedMd).toContain("5 Hard Metric Gates");
      expect(savedMd).toContain("20/20 (100%)");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("supports --endpoint live mode against a loopback oMLX server and --compare deltas", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "linger-bench-live-"));
    const mockServer = await startMockOMLXServer({
      modelId: "mlx-community/gpt-oss-20b-MXFP4-Q8",
    });
    try {
      const baselinePath = path.join(workDir, "baseline.json");
      const baseline = {
        timestamp: "2026-12-01T00:00:00.000Z",
        metrics: {
          ttftAndCache: {
            coldTtftMs: 4200,
            warmTtftP50Ms: 1850,
            cacheHitRate: 0.42,
          },
          throughput: { decodeTokPerSec: 34.0 },
          toolCalling: { harness: { passRate: 0.75 } },
          memorySafety: { activePeakGiB: 17.2 },
          hybridRetrieval: { p95LatencyMs: 620 },
        },
      };
      await writeFile(baselinePath, JSON.stringify(baseline), "utf8");

      const { report, markdown } = await runBenchmark(
        parseArgs([
          "--endpoint",
          mockServer.baseUrl,
          "--model",
          "mlx-community/gpt-oss-20b-MXFP4-Q8",
          "--turns",
          "2",
          "--compare",
          baselinePath,
        ]),
        {
          sampleVmStat: () => ({
            swapouts: 0,
            pageouts: 0,
            compressedPages: 0,
          }),
        },
      );

      expect(report.mode).toBe("live");
      expect(report.passed).toBe(true);
      expect(report.metrics.toolCalling.live).not.toBeNull();
      expect(report.metrics.toolCalling.live.passed).toBe(
        report.metrics.toolCalling.live.total,
      );
      expect(mockServer.getCacheStoreOffHits()).toBeGreaterThanOrEqual(1);

      expect(report.comparison).not.toBeNull();
      expect(report.comparison.warmTtftP50MsDelta).toBeLessThan(0);
      expect(report.comparison.cacheHitRateDelta).toBeGreaterThan(0);
      expect(report.comparison.toolCallingPassRateDelta).toBeCloseTo(0.25, 4);

      const formatted = formatMarkdownReport(report);
      expect(formatted).toContain("Before vs After Comparison");
      expect(markdown).toContain("Live Endpoint Tool Probes");

      const recomputed = computeComparison(baseline, report);
      expect(recomputed).toEqual(report.comparison);
    } finally {
      await mockServer.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("handles oMLX v0.8.5 contracts (CD-04, CD-07, CD-08, CD-09) and never falls back to Node RSS", async () => {
    const GIB = 1024 ** 3;
    const pinnedModels: string[] = [];
    const toolProbeBodies: Array<Record<string, unknown>> = [];
    let embedQueryCalls = 0;
    let rerankCalls = 0;
    let returnMemoryMetrics = true;

    const server = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && reqUrl.pathname === "/health") {
        sendJson(200, { status: "ok" });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/status") {
        sendJson(200, {
          models_loaded: 3,
          custom_kernels: {
            attention: { available: true, enabled: true },
            quant_matmul: { available: true, enabled: true },
          },
          ane_prefill: { patch_available: true, enabled: false },
        });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/v1/models") {
        // Real oMLX v0.8.5 omits memory_bytes on /v1/models.
        sendJson(200, {
          object: "list",
          data: [
            { id: "Qwen3.5-9B-MLX-4bit", model_type: "vlm" },
            { id: "Qwen3-Embedding-0.6B-8bit", model_type: "embedding" },
            { id: "Qwen3-Reranker-0.6B-4bit", model_type: "reranker" },
          ],
        });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/v1/models/status") {
        sendJson(
          200,
          returnMemoryMetrics
            ? {
                current_model_memory: Math.round(7.4 * GIB),
                models: [
                  {
                    id: "Qwen3.5-9B-MLX-4bit",
                    loaded: true,
                    actual_size: Math.round(6.1 * GIB),
                  },
                  {
                    id: "Qwen3-Embedding-0.6B-8bit",
                    loaded: true,
                    actual_size: Math.round(0.6 * GIB),
                  },
                  {
                    id: "Qwen3-Reranker-0.6B-4bit",
                    loaded: true,
                    actual_size: Math.round(0.4 * GIB),
                  },
                ],
              }
            : { models: [] },
        );
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/admin/api/stats") {
        // Real oMLX reports cache_efficiency as 0..100 percentage.
        sendJson(200, {
          cache_efficiency: 91.5,
          avg_prefill_tps: 1346.2,
          avg_generation_tps: 25.4,
          active_models: {
            models: [{ id: "Qwen3.5-9B-MLX-4bit" }],
          },
        });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/admin/api/activity") {
        sendJson(200, {
          active_models: {
            models: [
              {
                id: "Qwen3.5-9B-MLX-4bit",
                active_requests: 0,
                waiting_requests: 0,
                prefilling: [],
                generating: [],
                waiting: [],
              },
            ],
            total_active_requests: 0,
            total_waiting_requests: 0,
            ...(returnMemoryMetrics
              ? {
                  memory_pressure: {
                    current_bytes: Math.round(8.2 * GIB),
                    pressure_level: "ok",
                  },
                }
              : {}),
          },
        });
        return;
      }

      let rawBody = "";
      for await (const chunk of req) rawBody += chunk;
      const payload = rawBody.trim()
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : {};

      if (
        req.method === "PUT" &&
        reqUrl.pathname.startsWith("/admin/api/models/") &&
        reqUrl.pathname.endsWith("/settings")
      ) {
        if (payload.is_pinned === true) {
          const encoded = reqUrl.pathname
            .slice("/admin/api/models/".length)
            .slice(0, -"/settings".length);
          pinnedModels.push(decodeURIComponent(encoded));
        }
        sendJson(200, { status: "ok" });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/v1/chat/completions") {
        const tools = Array.isArray(payload.tools) ? payload.tools : [];
        if (tools.length > 0) {
          toolProbeBodies.push(payload);
          const messages = Array.isArray(payload.messages)
            ? (payload.messages as Array<{ role?: string; content?: string }>)
            : [];
          const userMsg = messages[messages.length - 1]?.content ?? "";
          const isTune = userMsg.includes("tune");
          const toolName = isTune ? "mcp__omlx__tune" : "read";
          const args = isTune
            ? JSON.stringify({
                mode: "fast",
                temperature: 0.7,
                options: { max_tokens: 2048 },
              })
            : JSON.stringify({ path: "README.md", offset: 0, limit: 20 });
          sendJson(200, {
            id: "cmpl-tool",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: toolName, arguments: args },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 1920, completion_tokens: 24 },
          });
          return;
        }
        // Simulate oMLX whitespace keepalive header sent before body finishes.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write("   ");
        await new Promise((resolve) => setTimeout(resolve, 60));
        const isWarmup = payload.max_tokens === 1;
        res.end(
          JSON.stringify({
            id: "cmpl-v085",
            choices: [
              {
                index: 0,
                finish_reason: isWarmup ? "length" : "stop",
                message: { role: "assistant", content: "ok" },
              },
            ],
            usage: {
              prompt_tokens: 1920,
              completion_tokens: isWarmup ? 1 : 96,
              total_tokens: isWarmup ? 1921 : 2016,
              prompt_tokens_details: { cached_tokens: isWarmup ? 0 : 1891 },
              time_to_first_token: isWarmup ? 1.5 : 0.245,
              generation_tokens_per_second: 25.4,
              prompt_tokens_per_second: 1346.2,
              model_load_duration: isWarmup ? 3.2 : 0,
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/v1/embeddings") {
        const inputs = Array.isArray(payload.input)
          ? (payload.input as string[])
          : [String(payload.input ?? "")];
        if (!Array.isArray(payload.input)) embedQueryCalls += 1;
        sendJson(200, {
          data: inputs.map((text, index) => ({
            index,
            embedding: [text.length, index + 1, 0.5, 0.25],
          })),
        });
        return;
      }

      if (req.method === "POST" && reqUrl.pathname === "/v1/rerank") {
        rerankCalls += 1;
        const docs = Array.isArray(payload.documents)
          ? (payload.documents as string[])
          : [];
        const queryWords = String(payload.query ?? "")
          .toLowerCase()
          .split(/[^a-z0-9\u3040-\u30ff\uac00-\ud7af]+/u)
          .filter((w) => w.length >= 2);
        const results = docs.map((doc, index) => {
          const lower = doc.toLowerCase();
          const hits = queryWords.filter((w) => lower.includes(w)).length;
          return {
            index,
            relevance_score: hits + 0.01 * (docs.length - index),
          };
        });
        results.sort((a, b) => b.relevance_score - a.relevance_score);
        sendJson(200, { results });
        return;
      }

      sendJson(404, { error: "not found" });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const opts = parseArgs([
        "--endpoint",
        baseUrl,
        "--api-key",
        "test-loopback-key",
        "--model",
        "Qwen3.5-9B-MLX-4bit",
        "--embed-model",
        "Qwen3-Embedding-0.6B-8bit",
        "--rerank-model",
        "Qwen3-Reranker-0.6B-4bit",
        "--turns",
        "2",
      ]);
      const { report } = await runBenchmark(opts, {
        sampleVmStat: () => ({ swapouts: 0, pageouts: 0, compressedPages: 0 }),
        sampleProcessRssBytes: () => 0,
      });

      expect(report.passed).toBe(true);
      // CD-07: reads usage.* timers directly.
      expect(report.metrics.ttftAndCache.coldTtftMs).toBe(1500);
      expect(report.metrics.ttftAndCache.warmTtftP50Ms).toBe(245);
      expect(report.metrics.throughput.decodeTokPerSec).toBe(25.4);
      expect(report.metrics.throughput.prefillTokPerSec).toBe(1346.2);
      // CD-04: /api/status custom_kernels + normalized cache_efficiency + nested activity.
      expect(report.metrics.throughput.nativeKernelActive).toBe(true);
      expect(report.metrics.omlxTelemetry.apiStatus?.modelsLoaded).toBe(3);
      expect(report.metrics.omlxTelemetry.apiStatus?.anePrefill).toEqual({
        patch_available: true,
        enabled: false,
      });
      expect(report.metrics.omlxTelemetry.stats?.cacheEfficiency).toBe(0.915);
      expect(report.metrics.omlxTelemetry.activity?.loadedModelCount).toBe(1);
      // CD-08: reasoning_effort="none" and max_tokens >= 256 on live tool probes.
      expect(toolProbeBodies.length).toBe(2);
      for (const body of toolProbeBodies) {
        expect(body.reasoning_effort).toBe("none");
        expect(Number(body.max_tokens)).toBeGreaterThanOrEqual(256);
      }
      // CD-09: pinned retrieval models, untimed warmup executed (+1 over 8 queries), real memory reported.
      expect(pinnedModels).toEqual([
        "Qwen3-Embedding-0.6B-8bit",
        "Qwen3-Reranker-0.6B-4bit",
      ]);
      expect(embedQueryCalls).toBe(9);
      expect(rerankCalls).toBe(9);
      expect(report.metrics.memorySafety.activePeakGiB).toBe(7.4);
      expect(report.metrics.memorySafety.activePeakSource).toBe(
        "models_status_current_memory",
      );

      // When oMLX reports no memory metrics and ps is blocked, never report Node RSS.
      returnMemoryMetrics = false;
      const { report: noMemReport } = await runBenchmark(opts, {
        sampleVmStat: () => ({ swapouts: 0, pageouts: 0, compressedPages: 0 }),
        sampleProcessRssBytes: () => 0,
      });
      expect(noMemReport.metrics.memorySafety.activePeakGiB).toBeNull();
      expect(noMemReport.metrics.memorySafety.activePeakSource).toBe(
        "unavailable",
      );
      expect(noMemReport.gates.memorySafety).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("executes CLI when invoked through a symlink path (CD-14)", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "linger-bench-symlink-"));
    try {
      const linkPath = path.join(workDir, "bench-link.mjs");
      await symlink(scriptPath, linkPath);
      const { stdout } = await execFileAsync(
        process.execPath,
        [linkPath, "--mock", "--turns", "1", "--format", "json"],
        { timeout: 20_000 },
      );
      const parsed = JSON.parse(stdout);
      expect(parsed.mode).toBe("mock");
      expect(parsed.passed).toBe(true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
