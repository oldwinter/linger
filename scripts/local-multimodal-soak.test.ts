import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  C9_2_SOAK_THRESHOLDS,
  buildMinimalPngBuffer,
  buildMinimalWavBuffer,
  computeCER,
  computeWER,
  evaluateHardwareFitFeedback,
  parseArgs,
  sanitizeLedgerText,
  validateLoopbackGatewayUrl,
} from "./local-multimodal-soak.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = path.resolve(
  import.meta.dirname,
  "local-multimodal-soak.mjs",
);

describe("scripts/local-multimodal-soak.mjs", () => {
  it("parses CLI flags and enforces strict loopback-only Air-Gap URL validation", () => {
    expect(() => parseArgs([])).toThrow(/--mode/);
    expect(() => parseArgs(["--mode", "live"])).toThrow(/--gateway-url/);
    expect(() =>
      parseArgs(["--mode", "live", "--gateway-url", "https://api.example.com"]),
    ).toThrow(/loopback|http/i);
    expect(() =>
      parseArgs(["--mode", "live", "--gateway-url", "http://192.168.1.20:18789"]),
    ).toThrow(/non-loopback/i);
    expect(() =>
      parseArgs(["--mock", "--duration-sec", "0"]),
    ).toThrow(/--duration-sec/);
    expect(() =>
      parseArgs(["--mock", "--sigkill-count", "99"]),
    ).toThrow(/--sigkill-count/);

    expect(validateLoopbackGatewayUrl("http://127.0.0.1:18789/v1/")).toBe(
      "http://127.0.0.1:18789",
    );
    expect(validateLoopbackGatewayUrl("http://localhost:18789")).toBe(
      "http://localhost:18789",
    );

    const liveOpts = parseArgs([
      "--gateway-url",
      "http://127.0.0.1:18789/v1",
      "--format",
      "json",
    ]);
    expect(liveOpts.mode).toBe("live");
    expect(liveOpts.durationSec).toBe(14_400);
    expect(liveOpts.sigkillCount).toBe(3);
  });

  it("computes accurate OCR CER, CJK-aware ASR WER, and scrubs secrets/paths", () => {
    expect(computeCER("Error: 503", "Error: 503")).toBe(0);
    expect(computeCER("abcde", "abxde")).toBe(0.2);
    const zhInvoice = "\u53d1\u7968\u91d1\u989d\u5408\u8ba1 1280.50 \u5143";
    expect(computeCER(zhInvoice, zhInvoice)).toBe(0);

    expect(computeWER("connection timeout retry", "connection timeout retry")).toBe(0);
    expect(computeWER("one two three four", "one two X four")).toBe(0.25);
    const zhRef = "\u672c\u5730\u8bed\u97f3\u8f6c\u5199\u79bb\u7ebf\u5b8c\u6210";
    const zhHyp = "\u672c\u5730\u8bed\u97f3\u8f6c\u5199\u5728\u7ebf\u5b8c\u6210";
    expect(computeWER(zhRef, zhHyp)).toBe(0.1);

    const scrubbed = sanitizeLedgerText(
      "Authorization: Bearer sk-lx-secretvalue1234567890 path=/Users/alice/private/key.pem",
    );
    expect(scrubbed).not.toContain("sk-lx-secretvalue1234567890");
    expect(scrubbed).not.toContain("/Users/alice");
    expect(scrubbed).toContain("/Users/<redacted>");
  });

  it("synthesizes valid PNG and RIFF/WAVE binary fixtures", () => {
    const png = buildMinimalPngBuffer(16, 16, 5);
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const wav = buildMinimalWavBuffer(0.1, 440, 16_000);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.length).toBeGreaterThan(44);
  });

  it("emits #1995 exclusive_only demotion when cold start > 30s or LLM eviction spikes on <=24 GiB", () => {
    const healthy = evaluateHardwareFitFeedback({
      hostMemoryGiB: 24,
      modalityStats: {
        chat: { coldStartMs: 2500 },
        ocr: { coldStartMs: 1200 },
        asr: { coldStartMs: 4200 },
      },
      llmEvictionRate: 0.05,
    });
    expect(healthy.constrained24GB).toBe(true);
    expect(healthy.anyDemoted).toBe(false);

    const slow = evaluateHardwareFitFeedback({
      hostMemoryGiB: 24,
      modalityStats: {
        chat: { coldStartMs: 3200 },
        asr: { coldStartMs: 34_500 },
        ocr: { coldStartMs: 900 },
      },
      llmEvictionRate: 0.4,
    });
    expect(slow.anyDemoted).toBe(true);
    const asrRec = slow.recommendations.find((r) => r.modality === "asr");
    const ocrRec = slow.recommendations.find((r) => r.modality === "ocr");
    expect(asrRec?.tier24GiB).toBe("exclusive_only");
    expect(asrRec?.demoteFromDefaultResident).toBe(true);
    expect(ocrRec?.tier24GiB).toBe("exclusive_only");
  });

  it(
    "runs --mode mock end-to-end with 3 real SIGKILLs, epoch fencing, all 5 routes, and 0 orphans",
    async () => {
      const workDir = await mkdtemp(path.join(os.tmpdir(), "linger-soak-test-"));
      try {
        const jsonPath = path.join(workDir, "soak-report.json");
        const mdPath = path.join(workDir, "soak-ledger.md");

        const { stdout } = await execFileAsync(
          process.execPath,
          [
            scriptPath,
            "--mode",
            "mock",
            "--duration-sec",
            "2",
            "--sigkill-count",
            "3",
            "--format",
            "json",
            "--json-out",
            jsonPath,
            "--markdown-out",
            mdPath,
          ],
          { timeout: 18_000 },
        );

        const report = JSON.parse(stdout);
        expect(report.mode).toBe("mock");
        expect(report.passed).toBe(true);
        expect(report.gates).toEqual({
          chat: true,
          embeddings: true,
          asr: true,
          tts: true,
          ocr: true,
          memory: true,
          crashRecovery: true,
          orphans: true,
        });
        expect(report.metrics.chat.ok).toBeGreaterThanOrEqual(1);
        expect(report.metrics.chat.cancelled).toBeGreaterThanOrEqual(1);
        expect(report.metrics.embeddings.ok).toBeGreaterThanOrEqual(2);
        expect(report.metrics.asr.ok).toBeGreaterThanOrEqual(2);
        expect(report.metrics.asr.meanWer).toBeLessThanOrEqual(
          C9_2_SOAK_THRESHOLDS.maxAsrWer,
        );
        expect(report.metrics.tts.ok).toBeGreaterThanOrEqual(2);
        expect(report.metrics.ocr.ok).toBeGreaterThanOrEqual(2);
        expect(report.metrics.ocr.meanCer).toBeLessThanOrEqual(
          C9_2_SOAK_THRESHOLDS.maxOcrCer,
        );
        expect(report.metrics.crashRecovery.injected).toBe(3);
        expect(report.metrics.crashRecovery.recovered).toBe(3);
        expect(report.metrics.crashRecovery.finalEpoch).toBe(4);
        expect(report.metrics.crashRecovery.staleEpochRejections).toBeGreaterThanOrEqual(3);
        expect(report.metrics.orphans.count).toBe(0);
        expect(report.metrics.memory.oomEvents).toBe(0);

        const savedJson = JSON.parse(await readFile(jsonPath, "utf8"));
        expect(savedJson.passed).toBe(true);
        const savedMd = await readFile(mdPath, "utf8");
        expect(savedMd).toContain("Hard Metric Gates (C9-2)");
        expect(savedMd).toContain("#1995 Hardware Fit Calibration Feedback");
        expect(savedMd).not.toContain("sk-lx-");
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
