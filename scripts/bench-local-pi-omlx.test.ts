import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
});
