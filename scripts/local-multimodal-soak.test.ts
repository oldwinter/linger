import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import {
  C9_2_SOAK_THRESHOLDS,
  buildMinimalPngBuffer,
  buildMinimalWavBuffer,
  computeCER,
  computeProcessTreeMetrics,
  computeWER,
  evaluateHardwareFitFeedback,
  isCurrentWorkerResponse,
  ledgerPathsOverlap,
  loadLabeledCorpus,
  parseArgs,
  runMultimodalSoak,
  sanitizeLedgerText,
  startSupervisedMockGateway,
  localFetch,
  discoverModels,
  runChatProbe,
  chatGate,
  probeUntil,
  runAsrProbe,
  isValidWav,
  serializeLedger,
  writeLedger,
  validateLoopbackGatewayUrl,
} from "./local-multimodal-soak.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = path.resolve(
  import.meta.dirname,
  "local-multimodal-soak.mjs",
);

async function startStubLiveGateway({
  ocrText = "",
  asrText = "",
  includeState = false,
  chatStates = null,
  chatStream = undefined,
  includeChat = true,
} = {}) {
  let modelsCalls = 0;
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    if (req.url === "/v1/models" && req.method === "GET") {
      const chatState =
        Array.isArray(chatStates) && chatStates.length > 0
          ? chatStates[Math.min(modelsCalls, chatStates.length - 1)]
          : includeState
            ? "loaded"
            : undefined;
      modelsCalls += 1;
      const mkLinger = (kind, cap, overrideState) => ({
        kind,
        ...(overrideState
          ? { state: overrideState }
          : includeState
            ? { state: "loaded" }
            : {}),
        capabilities: { [cap]: true },
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            ...(includeChat
              ? [
                  {
                    id: "qwen3.5-9b-oq4e",
                    object: "model",
                    linger: mkLinger("llm", "chat", chatState),
                  },
                ]
              : []),
            {
              id: "qwen3-embedding-0.6b",
              object: "model",
              linger: mkLinger("embedding", "embedding"),
            },
            {
              id: "funasr-nano",
              object: "model",
              linger: mkLinger("audio_transcription", "audio_transcription"),
            },
            {
              id: "kokoro-v1.0-int8",
              object: "model",
              linger: mkLinger("audio_speech", "audio_speech"),
            },
            {
              id: "pp-ocrv6-medium",
              object: "model",
              linger: mkLinger("ocr", "ocr"),
            },
          ],
        }),
      );
      return;
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (chatStream !== undefined) {
        res.end(chatStream);
        return;
      }
      res.write(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
      );
      res.write(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.url === "/v1/embeddings" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
        }),
      );
      return;
    }
    if (
      req.url?.startsWith("/v1/audio/transcriptions") &&
      req.method === "POST"
    ) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          text: asrText,
        }),
      );
      return;
    }
    if (req.url === "/v1/audio/speech" && req.method === "POST") {
      const wav = buildMinimalWavBuffer();
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(wav);
      return;
    }
    if (req.url?.startsWith("/v1/ocr") && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "ocr",
          model: "pp-ocrv6-medium",
          text: ocrText,
          lines: ocrText
            ? [
                {
                  text: ocrText,
                  confidence: 0.99,
                  box: [
                    [0, 0],
                    [10, 0],
                    [10, 10],
                    [0, 10],
                  ],
                },
              ]
            : [],
          latency_ms: 5,
          provider: "CoreMLExecutionProvider",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

describe("scripts/local-multimodal-soak.mjs", () => {
  it("parses CLI flags and enforces strict loopback-only Air-Gap URL validation", () => {
    expect(() => parseArgs([])).toThrow(/--mode/);
    expect(() => parseArgs(["--mode", "live"])).toThrow(/--gateway-url/);
    expect(() =>
      parseArgs(["--mode", "live", "--gateway-url", "https://api.example.com"]),
    ).toThrow(/loopback|http/i);
    expect(() =>
      parseArgs([
        "--mode",
        "live",
        "--gateway-url",
        "http://192.168.1.20:18789",
      ]),
    ).toThrow(/non-loopback/i);
    expect(() =>
      parseArgs([
        "--mode",
        "live",
        "--gateway-url",
        "http://user:pass@127.0.0.1:18789",
      ]),
    ).toThrow(/credentials/i);
    expect(() =>
      parseArgs([
        "--mode",
        "live",
        "--gateway-url",
        "http://127.0.0.1:18789",
        "--sigkill-count",
        "3",
      ]),
    ).toThrow(/only supported in --mode mock/i);
    expect(() => parseArgs(["--mock", "--target-pid", "1234"])).toThrow(
      /only supported in --mode live/i,
    );
    expect(() => parseArgs(["--mock", "--duration-sec", "0"])).toThrow(
      /--duration-sec/,
    );
    expect(() => parseArgs(["--mock", "--sigkill-count", "99"])).toThrow(
      /--sigkill-count/,
    );

    expect(validateLoopbackGatewayUrl("http://127.0.0.1:18789/v1/")).toBe(
      "http://127.0.0.1:18789",
    );
    expect(validateLoopbackGatewayUrl("http://localhost:18789")).toBe(
      "http://localhost:18789",
    );

    const liveOpts = parseArgs([
      "--gateway-url",
      "http://127.0.0.1:18789/v1",
      "--target-pid",
      "100,200",
      "--format",
      "json",
    ]);
    expect(liveOpts.mode).toBe("live");
    expect(liveOpts.durationSec).toBe(14_400);
    expect(liveOpts.sigkillCount).toBe(0);
    expect(liveOpts.targetPids).toEqual([100, 200]);
  });

  it("computes accurate OCR CER, CJK-aware ASR WER, and scrubs secrets/paths", () => {
    expect(computeCER("Error: 503", "Error: 503")).toBe(0);
    expect(computeCER("abcde", "abxde")).toBe(0.2);
    const zhInvoice = "\u53d1\u7968\u91d1\u989d\u5408\u8ba1 1280.50 \u5143";
    expect(computeCER(zhInvoice, zhInvoice)).toBe(0);

    expect(
      computeWER("connection timeout retry", "connection timeout retry"),
    ).toBe(0);
    expect(computeWER("one two three four", "one two X four")).toBe(0.25);
    const zhRef =
      "\u672c\u5730\u8bed\u97f3\u8f6c\u5199\u79bb\u7ebf\u5b8c\u6210";
    const zhHyp =
      "\u672c\u5730\u8bed\u97f3\u8f6c\u5199\u5728\u7ebf\u5b8c\u6210";
    expect(computeWER(zhRef, zhHyp)).toBe(0.1);
    // Both samples would pass if rounded to four decimals before comparison.
    expect(computeCER("a".repeat(2009), "a".repeat(1808))).toBeGreaterThan(0.1);
    expect(computeWER("a ".repeat(1013), "a ".repeat(861))).toBeGreaterThan(
      0.15,
    );

    const scrubbed = sanitizeLedgerText(
      "Authorization: Bearer sk-lx-secretvalue1234567890 path=/Users/alice/private/key.pem win=C:\\Users\\Bob\\notes.txt",
    );
    expect(scrubbed).not.toContain("sk-lx-secretvalue1234567890");
    expect(scrubbed).not.toContain("/Users/alice");
    expect(scrubbed).toContain("/Users/<redacted>");
    expect(scrubbed).not.toContain("Bob");
    expect(scrubbed).toContain("C:\\Users\\<redacted>");
  });

  it("aggregates multi-level process-tree RSS and detects defunct descendants", () => {
    const psSample = [
      "  100     1 102400 Ss",
      "  200   100 512000 S",
      "  201   200 204800 S",
      "  202   100      0 Z",
      "  999     1 999999 S",
    ].join("\n");
    const tree = computeProcessTreeMetrics(psSample, [100, 777]);
    expect(tree.aliveRootPids).toEqual([100]);
    expect(tree.missingRootPids).toEqual([777]);
    expect(tree.treePids.sort((a, b) => a - b)).toEqual([100, 200, 201, 202]);
    expect(tree.descendantPids.sort((a, b) => a - b)).toEqual([200, 201, 202]);
    expect(tree.defunctPids).toEqual([202]);
    expect(tree.totalRssBytes).toBe((102400 + 512000 + 204800) * 1024);
  });

  it("loads labeled corpus securely and blocks path traversal / symlink escapes", async () => {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), "linger-corpus-"));
    try {
      const outsideFile = path.join(baseDir, "outside.png");
      await writeFile(outsideFile, buildMinimalPngBuffer(8, 8, 1));
      const corpusDir = path.join(baseDir, "corpus");
      const escapedLink = path.join(corpusDir, "escape.png");
      await writeFile(path.join(baseDir, "placeholder.txt"), "ok");
      await import("node:fs/promises").then((fs) => fs.mkdir(corpusDir));
      await writeFile(
        path.join(corpusDir, "ok.png"),
        buildMinimalPngBuffer(16, 16, 2),
      );
      await writeFile(
        path.join(corpusDir, "ok.wav"),
        buildMinimalWavBuffer(0.1, 440, 16_000),
      );
      await writeFile(
        path.join(corpusDir, "manifest.json"),
        JSON.stringify({
          ocr: [{ id: "o1", file: "ok.png", expectedText: "Hello OCR" }],
          asr: [{ id: "a1", file: "ok.wav", expectedText: "hello asr" }],
        }),
      );

      const loaded = await loadLabeledCorpus(corpusDir);
      expect(loaded.ocr).toHaveLength(1);
      expect(loaded.ocr[0].mimeType).toBe("image/png");
      expect(loaded.asr).toHaveLength(1);

      // Symlink escape must fail closed.
      await symlink(outsideFile, escapedLink);
      await writeFile(
        path.join(corpusDir, "manifest.json"),
        JSON.stringify({
          ocr: [{ file: "escape.png", expectedText: "nope" }],
        }),
      );
      await expect(loadLabeledCorpus(corpusDir)).rejects.toThrow(
        /escapes corpus root/i,
      );

      // Path traversal must fail closed.
      await writeFile(
        path.join(corpusDir, "manifest.json"),
        JSON.stringify({
          ocr: [{ file: "../outside.png", expectedText: "nope" }],
        }),
      );
      await expect(loadLabeledCorpus(corpusDir)).rejects.toThrow(
        /traverse upward/i,
      );
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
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

  it("emits #1995 exclusive_only demotion and marks unmeasured eviction honestly", () => {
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
    expect(healthy.llmEvictionMeasured).toBe(true);
    expect(healthy.anyDemoted).toBe(false);
    expect(
      evaluateHardwareFitFeedback({
        hostMemoryGiB: 24.25,
        modalityStats: { asr: { coldStartMs: 34_500 } },
      }).constrained24GB,
    ).toBe(false);

    const unmeasuredEviction = evaluateHardwareFitFeedback({
      hostMemoryGiB: 24,
      modalityStats: {
        chat: { coldStartMs: 2500 },
        ocr: { coldStartMs: 1200 },
      },
      llmEvictionRate: null,
    });
    expect(unmeasuredEviction.llmEvictionMeasured).toBe(false);
    expect(unmeasuredEviction.llmEvictionRate).toBeNull();
    const ocrUnverified = unmeasuredEviction.recommendations.find(
      (r) => r.modality === "ocr",
    );
    expect(ocrUnverified?.tier24GiB).toBe("unverified");
    expect(ocrUnverified?.reasons).toContain("llm_eviction_unmeasured");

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

  it("never produces false-green gates in --mode live without --target-pid / --corpus-dir and tolerates empty synthetic OCR/ASR text", async () => {
    const stub = await startStubLiveGateway({
      ocrText: "",
      asrText: "",
      includeState: false,
    });
    try {
      const opts = parseArgs([
        "--mode",
        "live",
        "--gateway-url",
        stub.baseUrl,
        "--duration-sec",
        "0.35",
        "--format",
        "json",
      ]);
      const { report, markdown } = await runMultimodalSoak(opts);

      expect(report.mode).toBe("live");
      expect(report.verdict).toBe("INCOMPLETE_UNMEASURED");
      expect(report.passed).toBe(false);
      expect(report.smokePassed).toBe(true);
      // Connectivity probes passed even though blank synthetic PNG/WAV returned "".
      // The stub sends only one text delta, so there is no decode interval.
      expect(report.metrics.chat.ok).toBeGreaterThan(0);
      expect(report.metrics.chat.decodeTokPerSecAvg).toBeNull();
      expect(report.gates.chat).toBe("unmeasured");
      expect(report.gates.embeddings).toBe("pass");
      expect(report.gates.tts).toBe("pass");
      expect(report.metrics.ocr.connectivityPassed).toBe(true);
      expect(report.metrics.ocr.meanCer).toBeNull();
      expect(report.metrics.asr.connectivityPassed).toBe(true);
      expect(report.metrics.asr.meanWer).toBeNull();
      // Unmeasured gates must explicitly say "unmeasured", never fake PASS / 0.0000 / 3/0.
      expect(report.gates.ocr).toBe("unmeasured");
      expect(report.gates.asr).toBe("unmeasured");
      expect(report.gates.memory).toBe("unmeasured");
      expect(report.gates.crashRecovery).toBe("unmeasured");
      expect(report.gates.orphans).toBe("unmeasured");
      expect(report.metrics.memory.peakRssGiB).toBeNull();
      expect(report.metrics.crashRecovery.injected).toBe(0);
      expect(report.metrics.crashRecovery.recovered).toBe(0);
      expect(report.metrics.orphans.count).toBeNull();
      expect(report.hardwareFitFeedback.llmEvictionMeasured).toBe(false);

      expect(markdown).toContain("INCOMPLETE_UNMEASURED");
      expect(markdown).toContain("UNMEASURED");
      expect(markdown).not.toContain("3/0 recovered");
      expect(markdown).not.toContain("CER 0 ");
      expect(markdown).not.toContain("WER 0 ");
    } finally {
      await stub.close();
    }
  }, 15_000);

  it("measures real CER/WER and process-tree RSS in --mode live when --corpus-dir and --target-pid are provided", async () => {
    const workDir = await mkdtemp(
      path.join(os.tmpdir(), "linger-live-corpus-"),
    );
    const stub = await startStubLiveGateway({
      ocrText: "Invoice 42",
      asrText: "local audio ok",
      includeState: true,
    });
    try {
      await writeFile(
        path.join(workDir, "sample.png"),
        buildMinimalPngBuffer(16, 16, 9),
      );
      await writeFile(
        path.join(workDir, "sample.wav"),
        buildMinimalWavBuffer(0.1, 440, 16_000),
      );
      await writeFile(
        path.join(workDir, "manifest.json"),
        JSON.stringify({
          ocr: [{ id: "o1", file: "sample.png", expectedText: "Invoice 42" }],
          asr: [
            { id: "a1", file: "sample.wav", expectedText: "local audio ok" },
          ],
        }),
      );

      const opts = parseArgs([
        "--mode",
        "live",
        "--gateway-url",
        stub.baseUrl,
        "--corpus-dir",
        workDir,
        "--target-pid",
        "4242",
        "--duration-sec",
        "0.35",
        "--format",
        "json",
      ]);
      // Simulate a 24 GiB daemon + oMLX + ONNX worker tree totaling ~11.25 GiB.
      const fakePs = [
        " 4242     1 262144 Ss",
        " 4243  4242 9437184 S",
        " 4244  4242 2097152 S",
      ].join("\n");
      const { report } = await runMultimodalSoak(opts, {
        sampleProcessTree: (pids) => computeProcessTreeMetrics(fakePs, pids),
      });

      expect(report.gates.ocr).toBe("pass");
      expect(report.gates.asr).toBe("pass");
      expect(report.gates.memory).toBe("pass");
      expect(report.metrics.ocr.meanCer).toBe(0);
      expect(report.metrics.asr.meanWer).toBe(0);
      expect(report.metrics.memory.scope).toBe("target_process_tree");
      expect(report.metrics.memory.peakRssGiB).toBeGreaterThan(10);
      expect(report.metrics.memory.peakRssGiB).toBeLessThanOrEqual(
        C9_2_SOAK_THRESHOLDS.maxPeakRssGiB,
      );
      // Live mode still honestly leaves crashRecovery and post-exit orphans unmeasured.
      expect(report.gates.crashRecovery).toBe("unmeasured");
      expect(report.gates.orphans).toBe("unmeasured");
      expect(report.verdict).toBe("INCOMPLETE_UNMEASURED");

      // Exceeding 15.5 GiB ceiling on target process tree must fail memory gate.
      const overBudgetPs = [
        " 4242     1 1048576 Ss",
        " 4243  4242 16777216 S",
      ].join("\n");
      const { report: failReport } = await runMultimodalSoak(opts, {
        sampleProcessTree: (pids) =>
          computeProcessTreeMetrics(overBudgetPs, pids),
      });
      expect(failReport.gates.memory).toBe("fail");
      expect(failReport.verdict).toBe("FAIL");
      expect(failReport.passed).toBe(false);
      expect(failReport.smokePassed).toBe(false);
    } finally {
      await stub.close();
      await rm(workDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("returns exit code 2 (INCOMPLETE_UNMEASURED) for live CLI smoke run and detects real LLM evictions", async () => {
    const stub = await startStubLiveGateway({
      ocrText: "",
      asrText: "",
      chatStates: ["loaded", "idle", "loaded", "idle"],
    });
    try {
      let exitCode = 0;
      let stdoutText = "";
      try {
        const res = await execFileAsync(
          process.execPath,
          [
            scriptPath,
            "--mode",
            "live",
            "--gateway-url",
            stub.baseUrl,
            "--duration-sec",
            "0.6",
            "--format",
            "json",
          ],
          { timeout: 10_000, windowsHide: true },
        );
        stdoutText = res.stdout;
      } catch (err) {
        exitCode = Number(err?.code ?? 1);
        stdoutText = String(err?.stdout ?? "");
      }
      expect(exitCode).toBe(2);
      const report = JSON.parse(stdoutText);
      expect(report.verdict).toBe("INCOMPLETE_UNMEASURED");
      expect(report.passed).toBe(false);
      expect(report.metrics.chat.llmStateObservations).toBe(
        report.roundsCompleted + 1,
      );
      expect(report.hardwareFitFeedback.llmEvictionMeasured).toBe(true);
      expect(report.hardwareFitFeedback.llmEvictionRate).toBeGreaterThan(0);
    } finally {
      await stub.close();
    }
  }, 15_000);

  it("does not select a typed Qwen embedding model for chat", async () => {
    const stub = await startStubLiveGateway({ includeChat: false });
    try {
      const opts = parseArgs([
        "--gateway-url",
        stub.baseUrl,
        "--duration-sec",
        "0.35",
      ]);
      const { report } = await runMultimodalSoak(opts);
      expect(report.metrics.chat.total).toBe(0);
      expect(report.gates.chat).toBe("unmeasured");
      expect(report.gates.embeddings).toBe("pass");
    } finally {
      await stub.close();
    }
  });

  it("fences a response delivered after a worker replacement", () => {
    expect(isCurrentWorkerResponse(2, 2, 2)).toBe(true);
    expect(isCurrentWorkerResponse(1, 1, 2)).toBe(false);
    expect(isCurrentWorkerResponse(2, 1, 2)).toBe(false);
  });

  it.each([
    "",
    "data: [DONE]\n\n",
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
  ])("rejects an empty or incomplete SSE response %j", async (chatStream) => {
    const stub = await startStubLiveGateway({ chatStream });
    try {
      const opts = parseArgs([
        "--gateway-url",
        stub.baseUrl,
        "--duration-sec",
        "0.35",
      ]);
      const { report } = await runMultimodalSoak(opts);
      expect(report.gates.chat).toBe("fail");
      expect(report.metrics.chat.ok).toBe(0);
      expect(report.metrics.chat.decodeTokPerSecAvg).toBeNull();
      expect(report.verdict).toBe("FAIL");
    } finally {
      await stub.close();
    }
  });

  it("does not round down an RSS breach or claim OOM evidence from missing samples", async () => {
    const stub = await startStubLiveGateway();
    try {
      const opts = parseArgs([
        "--gateway-url",
        stub.baseUrl,
        "--target-pid",
        "4242",
        "--duration-sec",
        "0.35",
      ]);
      const tree = computeProcessTreeMetrics("4242 1 1024 Ss", opts.targetPids);
      const { report } = await runMultimodalSoak(opts, {
        sampleProcessTree: () => ({
          ...tree,
          totalRssBytes: 15.5 * 1024 ** 3 + 1024,
        }),
      });
      expect(report.gates.memory).toBe("fail");
      let calls = 0;
      const missing = await runMultimodalSoak(opts, {
        sampleProcessTree: () => (++calls === 1 ? tree : null),
      });
      expect(missing.report.gates.memory).toBe("unmeasured");
      expect(missing.report.metrics.memory.oomEvents).toBeNull();
      calls = 0;
      const gone = await runMultimodalSoak(opts, {
        sampleProcessTree: () =>
          ++calls === 1 ? tree : computeProcessTreeMetrics("", opts.targetPids),
      });
      expect(gone.report.gates.memory).toBe("fail");
      expect(gone.report.metrics.memory.targetRootDisappeared).toBe(true);
      expect(gone.report.metrics.memory.oomEvents).toBeNull();
    } finally {
      await stub.close();
    }
  });

  it("runs --mode mock end-to-end with 3 real SIGKILLs, epoch fencing, all 5 routes, and 0 orphans", async () => {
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
        { timeout: 18_000, windowsHide: true },
      );

      const report = JSON.parse(stdout);
      expect(report.mode).toBe("mock");
      expect(report.verdict).toBe("PASS");
      expect(report.passed).toBe(true);
      expect(report.smokePassed).toBe(true);
      expect(report.unmeasuredGates).toEqual([]);
      expect(report.gates).toEqual({
        chat: "pass",
        embeddings: "pass",
        asr: "pass",
        tts: "pass",
        ocr: "pass",
        memory: "pass",
        crashRecovery: "pass",
        orphans: "pass",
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
      expect(
        report.metrics.crashRecovery.staleEpochRejections,
      ).toBeGreaterThanOrEqual(3);
      expect(report.metrics.orphans.count).toBe(0);
      expect(report.metrics.memory.oomEvents).toBeNull();
      expect(report.hardwareFitFeedback.llmEvictionMeasured).toBe(true);

      const savedJson = JSON.parse(await readFile(jsonPath, "utf8"));
      expect(savedJson.verdict).toBe("PASS");
      const savedMd = await readFile(mdPath, "utf8");
      expect(savedMd).toContain("Hard Metric Gates (C9-2)");
      expect(savedMd).toContain("#1995 Hardware Fit Calibration Feedback");
      expect(savedMd).not.toContain("sk-lx-");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("soak preflight", () => {
  it("runs the CLI through a symlink to the script directory", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "soak-link-"));
    try {
      const alias = path.join(dir, "scripts");
      await symlink(path.dirname(scriptPath), alias, "junction");
      const entry = path.join(alias, path.basename(scriptPath));
      const run = (arg: string) =>
        execFileAsync(process.execPath, [entry, arg], { windowsHide: true });
      const help = await run("--help");
      expect(help.stdout).toContain(
        "Usage: node scripts/local-multimodal-soak",
      );
      await expect(run("--bad-option")).rejects.toMatchObject({ code: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates both outputs before discovery", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "soak-preflight-"));
    const existing = path.join(dir, "existing.md");
    const fresh = path.join(dir, "nested", "report.json");
    const realParent = path.join(dir, "real-parent");
    const aliasParent = path.join(dir, "alias-parent");
    const outside = path.join(
      path.parse(process.cwd()).root,
      "soak-outside-report.json",
    );
    const opts = parseArgs(["--gateway-url", "http://127.0.0.1:8000"]);
    const request = vi.fn(async () => {
      throw new Error("Unexpected discovery");
    });
    vi.stubGlobal("fetch", request);
    const sampleVmStat = vi.fn(() => null);
    const run = (jsonOut: string, markdownOut: string) =>
      runMultimodalSoak({ ...opts, jsonOut, markdownOut }, { sampleVmStat });
    try {
      await writeFile(existing, "original");
      await mkdir(realParent);
      await symlink(realParent, aliasParent, "junction");
      await expect(run(outside, "")).rejects.toThrow(/working or temporary/);
      await expect(
        run(path.join(aliasParent, "report.json"), ""),
      ).rejects.toThrow(/directory|alias/);
      await expect(run(fresh, existing)).rejects.toThrow(/already exists/);
      await expect(run(fresh, fresh)).rejects.toThrow(/distinct/);
      const parent = path.dirname(fresh);
      await expect(run(fresh, parent)).rejects.toThrow(/distinct/);
      await expect(run(path.join(existing, "file"), "")).rejects.toThrow(
        /directory/,
      );
      expect(request).not.toHaveBeenCalled();
      expect(sampleVmStat).not.toHaveBeenCalled();
      expect(await readFile(existing, "utf8")).toBe("original");
      await expect(readFile(fresh)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects case-colliding ledger outputs during preflight on case-insensitive platforms", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "soak-case-preflight-"));
    const lower = path.join(dir, "report.json");
    const upper = path.join(dir, "REPORT.json");
    const nestedLower = path.join(dir, "nested", "report.json");
    const parentUpper = path.join(dir, "NESTED");
    const sibling = path.join(dir, "ledger.md");

    for (const platform of ["darwin", "win32"] as const) {
      expect(ledgerPathsOverlap(lower, upper, platform)).toBe(true);
      expect(ledgerPathsOverlap(nestedLower, parentUpper, platform)).toBe(true);
      expect(ledgerPathsOverlap(lower, sibling, platform)).toBe(false);
    }
    expect(ledgerPathsOverlap(lower, upper, "linux")).toBe(false);
    expect(ledgerPathsOverlap(nestedLower, parentUpper, "linux")).toBe(false);

    const opts = parseArgs(["--gateway-url", "http://127.0.0.1:8000"]);
    const request = vi.fn(async () => {
      throw new Error("Unexpected discovery");
    });
    vi.stubGlobal("fetch", request);
    const sampleVmStat = vi.fn(() => null);
    try {
      for (const platform of ["darwin", "win32"] as const) {
        await expect(
          runMultimodalSoak(
            { ...opts, jsonOut: lower, markdownOut: upper },
            { sampleVmStat, platform },
          ),
        ).rejects.toThrow(/distinct/);
      }
      expect(request).not.toHaveBeenCalled();
      expect(sampleVmStat).not.toHaveBeenCalled();

      await expect(
        runMultimodalSoak(
          { ...opts, jsonOut: lower, markdownOut: upper },
          { sampleVmStat, platform: "linux" },
        ),
      ).rejects.toThrow(/Unexpected discovery/);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("soak probe error budget", () => {
  it.each([1, 2, 50])(
    "counts %i failed exchanges per 50 attempts without scoring missing bodies",
    async (failures) => {
      const opts = parseArgs([
        "--gateway-url",
        "http://127.0.0.1:8000",
        "--duration-sec",
        "0.05",
        "--target-pid",
        "42",
      ]);
      const tree = computeProcessTreeMetrics("42 1 1024 Ss", opts.targetPids);
      const caps = ["embedding", "audio_transcription", "audio_speech", "ocr"];
      const data = caps.map((kind) => ({
        id: kind,
        linger: { kind, capabilities: { [kind]: true } },
      }));
      const wav = buildMinimalWavBuffer();
      const counts = new Map<string, number>();
      vi.useFakeTimers({
        toFake: ["performance", "setTimeout", "clearTimeout"],
      });
      vi.stubGlobal("fetch", async (url: string) => {
        const route = new URL(url).pathname;
        if (route === "/v1/models") return Response.json({ data });
        const attempt = (counts.get(route) ?? 0) + 1;
        if (attempt > 50) throw new Error("Unexpected extra round");
        counts.set(route, attempt);
        if (attempt <= failures) {
          if (route === "/v1/embeddings")
            throw new TypeError("network", { cause: { code: "ECONNRESET" } });
          if (route === "/v1/audio/transcriptions") return new Response("{");
          if (route === "/v1/audio/speech")
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new DOMException("read", "TimeoutError"));
                },
              }),
            );
          throw new DOMException("request", "TimeoutError");
        }
        if (route === "/v1/embeddings")
          return Response.json({ data: [{ embedding: [1] }] });
        if (route === "/v1/audio/speech") return new Response(wav);
        return Response.json({ text: "", lines: [] });
      });
      try {
        const { report, markdown } = await runMultimodalSoak(opts, {
          sampleVmStat: () => null,
          sampleProcessTree: () => {
            vi.advanceTimersByTime(1);
            return tree;
          },
        });
        for (const key of ["embeddings", "asr", "tts", "ocr"] as const) {
          expect(report.metrics[key]).toMatchObject({
            total: 50,
            ok: 50 - failures,
            p50Ms: failures === 50 ? null : 0,
          });
        }
        expect(report.metrics.asr.meanWer).toBeNull();
        expect(report.metrics.ocr.meanCer).toBeNull();
        expect(report.gates.embeddings).toBe(failures === 1 ? "pass" : "fail");
        expect(report.gates.tts).toBe(report.gates.embeddings);
        expect(report.gates.asr).toBe(failures === 1 ? "unmeasured" : "fail");
        expect(report.gates.ocr).toBe(report.gates.asr);
        expect(report.verdict).toBe(
          failures === 1 ? "INCOMPLETE_UNMEASURED" : "FAIL",
        );
        expect(markdown).not.toContain("null ms");
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("counts HTTP parser, compressed-body, and mixed-family aggregate transport errors", async () => {
    const parserErr = new TypeError("terminated", {
      cause: Object.assign(new Error("invalid chunk"), {
        name: "HTTPParserError",
      }),
    });
    const zlibErr = new TypeError("terminated", {
      cause: Object.assign(new Error("incorrect header check"), {
        code: "Z_DATA_ERROR",
      }),
    });
    const dualStackErr = new TypeError("fetch failed", {
      cause: new AggregateError([
        Object.assign(new Error("v6"), { code: "EHOSTUNREACH" }),
        Object.assign(new Error("v4"), { code: "ECONNREFUSED" }),
      ]),
    });
    const mixedBug = new TypeError("fetch failed", {
      cause: new AggregateError([
        Object.assign(new Error("v4"), { code: "ECONNREFUSED" }),
        new TypeError("unexpected input"),
      ]),
    });
    const probe = () =>
      runAsrProbe(
        "http://127.0.0.1:8000",
        "",
        "asr",
        buildMinimalWavBuffer(),
        "sample.wav",
        0,
        null,
        false,
      );
    for (const err of [parserErr, zlibErr, dualStackErr]) {
      vi.stubGlobal("fetch", async () => {
        throw err;
      });
      try {
        expect(await probe()).toMatchObject({ ok: false, wer: null });
      } finally {
        vi.unstubAllGlobals();
      }
    }
    vi.stubGlobal("fetch", async () => {
      throw mixedBug;
    });
    try {
      await expect(probe()).rejects.toBe(mixedBug);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("classifies undici overflow/wire and decompression codes while propagating programming bugs", async () => {
    const wireErrors = [
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("headers overflow"), {
          name: "HeadersOverflowError",
          code: "UND_ERR_HEADERS_OVERFLOW",
        }),
      }),
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("headers overflow by name"), {
          name: "HeadersOverflowError",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("trailers overflow"), {
          code: "UND_ERR_TRAILERS_OVERFLOW",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("max size"), {
          code: "UND_ERR_RES_EXCEEDED_MAX_SIZE",
        }),
      }),
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("status code"), {
          code: "UND_ERR_RESPONSE_STATUS_CODE",
        }),
      }),
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("client destroyed"), {
          code: "UND_ERR_DESTROYED",
        }),
      }),
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("client closed"), {
          code: "UND_ERR_CLOSED",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("zstd prefix"), {
          code: "ZSTD_error_prefix_unknown",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("zstd corrupt"), {
          code: "ZSTD_error_corruption_detected",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("need dict"), { code: "Z_NEED_DICT" }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("stream error"), {
          code: "Z_STREAM_ERROR",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("version error"), {
          code: "Z_VERSION_ERROR",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("brotli format"), {
          code: "ERR__ERROR_FORMAT_PADDING_2",
        }),
      }),
      new TypeError("terminated", {
        cause: Object.assign(new Error("brotli dict"), {
          code: "ERR__ERROR_DICTIONARY_NOT_SET",
        }),
      }),
    ];
    const programmingErrors = [
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("invalid arg"), {
          code: "UND_ERR_INVALID_ARG",
        }),
      }),
      Object.assign(new RangeError("bad brotli param"), {
        code: "ERR_BROTLI_INVALID_PARAM",
      }),
      Object.assign(new RangeError("bad zstd param"), {
        code: "ERR_ZSTD_INVALID_PARAM",
      }),
      Object.assign(new Error("bad brotli args"), {
        code: "ERR__ERROR_INVALID_ARGUMENTS",
      }),
      new TypeError("plain type error"),
      new ReferenceError("missing ref"),
      new RangeError("out of range"),
      new TypeError("fetch failed", {
        cause: new AggregateError([
          Object.assign(new Error("v4"), { code: "ECONNREFUSED" }),
          new ReferenceError("mixed bug"),
        ]),
      }),
    ];
    const probe = () =>
      runAsrProbe(
        "http://127.0.0.1:8000",
        "",
        "asr",
        buildMinimalWavBuffer(),
        "sample.wav",
        0,
        null,
        false,
      );
    for (const err of wireErrors) {
      vi.stubGlobal("fetch", async () => {
        throw err;
      });
      try {
        expect(await probe()).toMatchObject({ ok: false, wer: null });
      } finally {
        vi.unstubAllGlobals();
      }
    }
    for (const err of programmingErrors) {
      vi.stubGlobal("fetch", async () => {
        throw err;
      });
      try {
        await expect(probe()).rejects.toBe(err);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("handles real loopback header overflow, corrupt zstd/br bodies in budget, and aborts fail-closed on redirects", async () => {
    let mode:
      | "big-header"
      | "big-trailer"
      | "zstd"
      | "br"
      | "redirect"
      | "rotate" = "big-header";
    let rotateIdx = 0;
    const unexpectedServerErrors: unknown[] = [];
    const emittedCounts: Record<
      "big-header" | "big-trailer" | "zstd" | "br" | "redirect",
      number
    > = {
      "big-header": 0,
      "big-trailer": 0,
      zstd: 0,
      br: 0,
      redirect: 0,
    };
    const rotateEmittedCounts: Record<"big-header" | "zstd" | "br", number> = {
      "big-header": 0,
      zstd: 0,
      br: 0,
    };
    const getErrorCode = (err: unknown): string | undefined => {
      if (typeof err !== "object" || err === null || !("code" in err)) {
        return undefined;
      }
      return typeof err.code === "string" ? err.code : undefined;
    };
    const expectedDisconnectCodes = new Set([
      "ECONNRESET",
      "ERR_STREAM_PREMATURE_CLOSE",
      "ABORT_ERR",
      "EPIPE",
      "ERR_SOCKET_CLOSED",
      "ECONNABORTED",
    ]);
    const isExpectedClientDisconnect = (
      err: unknown,
      req: IncomingMessage,
      res: ServerResponse,
    ): boolean => {
      const code = getErrorCode(err);
      if (code === undefined || !expectedDisconnectCodes.has(code)) {
        return false;
      }
      return Boolean(
        req.aborted ||
        res.destroyed ||
        req.socket?.destroyed ||
        res.socket?.destroyed,
      );
    };
    const pendingWrites = new Set<Promise<void>>();
    const trackWrite = (
      req: IncomingMessage,
      res: ServerResponse,
      fn: (done: () => void) => void,
    ) => {
      const p = new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try {
          fn(done);
        } catch (err) {
          if (!isExpectedClientDisconnect(err, req, res)) {
            unexpectedServerErrors.push(err);
          }
          if (!res.destroyed) {
            res.destroy();
          }
          done();
        }
      });
      pendingWrites.add(p);
      void p
        .finally(() => {
          pendingWrites.delete(p);
        })
        .catch(() => {
          // p always resolves; guard cleanup chain against detached rejections.
        });
    };
    const srv = createServer(async (req, res) => {
      try {
        for await (const _chunk of req) {
          // Drain request body before replying.
        }
      } catch (err) {
        if (!isExpectedClientDisconnect(err, req, res)) {
          unexpectedServerErrors.push(err);
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(500);
            res.end();
          }
        }
        return;
      }
      if (req.url === "/v1/models" && req.method === "GET") {
        rotateIdx = 0;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "funasr-nano",
                object: "model",
                linger: {
                  kind: "audio_transcription",
                  capabilities: { audio_transcription: true },
                },
              },
            ],
          }),
        );
        return;
      }
      let active: "big-header" | "big-trailer" | "zstd" | "br" | "redirect";
      let rotatedMode: "big-header" | "zstd" | "br" | null = null;
      if (mode === "rotate") {
        const idx = rotateIdx++;
        if (idx >= 3) {
          if (res.destroyed || res.writableEnded) return;
          // Hold after draining the multipart request body so probeUntil's
          // deadline abort lands once undici's FormData body stream has closed
          // rather than mid-upload (Node 26.5 undici extractBody only checks
          // isErrored on cancel, causing an unhandled ERR_INVALID_STATE).
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1_000);
            timer.unref();
            res.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
          if (res.destroyed || res.writableEnded) return;
        }
        rotatedMode = (["big-header", "zstd", "br"] as const)[idx % 3];
        active = rotatedMode;
      } else {
        active = mode;
      }
      const recordEmitted = () => {
        if (rotatedMode !== null) {
          rotateEmittedCounts[rotatedMode] += 1;
        }
        emittedCounts[active] += 1;
      };
      const sock = res.socket;
      if (
        !sock ||
        res.destroyed ||
        res.writableEnded ||
        sock.destroyed ||
        !sock.writable
      ) {
        return;
      }
      const bytesBefore = sock.bytesWritten;
      if (active === "big-header" || active === "big-trailer") {
        const payload =
          active === "big-header"
            ? `HTTP/1.1 200 OK\r\nX-Big: ${"a".repeat(40_000)}\r\nContent-Length: 2\r\n\r\n{}`
            : `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Big: ${"a".repeat(40_000)}\r\n\r\n`;
        trackWrite(req, res, (done) => {
          sock.once("close", done);
          sock.write(payload, (err) => {
            sock.off("close", done);
            if (err) {
              if (!isExpectedClientDisconnect(err, req, res)) {
                unexpectedServerErrors.push(err);
              }
              done();
              return;
            }
            if (!sock.destroyed && sock.bytesWritten > bytesBefore) {
              recordEmitted();
            }
            if (!sock.destroyed) {
              sock.end();
            }
            done();
          });
        });
        return;
      }
      trackWrite(req, res, (done) => {
        let writeErrored = false;
        const onError = (err: Error) => {
          writeErrored = true;
          if (!isExpectedClientDisconnect(err, req, res)) {
            unexpectedServerErrors.push(err);
          }
          res.off("close", onClose);
          done();
        };
        const onClose = () => {
          res.off("error", onError);
          done();
        };
        const onFinish = () => {
          res.off("error", onError);
          res.off("close", onClose);
          if (
            !writeErrored &&
            !res.destroyed &&
            res.writableFinished &&
            !sock.destroyed &&
            sock.bytesWritten > bytesBefore
          ) {
            recordEmitted();
          }
          done();
        };
        res.once("error", onError);
        res.once("close", onClose);
        if (active === "zstd") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Encoding": "zstd",
          });
          res.end(Buffer.from("not-valid-zstd-payload"), onFinish);
          return;
        }
        if (active === "br") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Encoding": "br",
          });
          res.end(
            Buffer.from("not-valid-brotli-payload-xyz-1234567890"),
            onFinish,
          );
          return;
        }
        res.writeHead(302, { Location: "http://127.0.0.1:1/exfil" });
        res.end(onFinish);
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP loopback address");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const dir = await mkdtemp(path.join(os.tmpdir(), "soak-loopback-wire-"));
    const observedAsrCauses: unknown[] = [];
    const realFetch = globalThis.fetch;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const isAsr = urlStr.endsWith("/v1/audio/transcriptions");
        try {
          const resp = await realFetch(input, init);
          if (!isAsr) return resp;
          const origJson = resp.json.bind(resp);
          resp.json = async () => {
            try {
              return await origJson();
            } catch (err) {
              if (!init?.signal?.aborted) {
                observedAsrCauses.push(
                  err instanceof Error ? err.cause : undefined,
                );
              }
              throw err;
            }
          };
          return resp;
        } catch (err) {
          if (isAsr && !init?.signal?.aborted) {
            observedAsrCauses.push(
              err instanceof Error ? err.cause : undefined,
            );
          }
          throw err;
        }
      });
    const probe = () =>
      runAsrProbe(
        baseUrl,
        "",
        "funasr-nano",
        buildMinimalWavBuffer(),
        "sample.wav",
        0,
        null,
        false,
      );
    try {
      const expectedWireErrors = [
        {
          wireMode: "big-header" as const,
          assertCause: (cause: unknown) =>
            expect(cause).toMatchObject({
              name: "HeadersOverflowError",
              code: "UND_ERR_HEADERS_OVERFLOW",
            }),
        },
        {
          wireMode: "big-trailer" as const,
          assertCause: (cause: unknown) =>
            expect(cause).toMatchObject({
              name: "HeadersOverflowError",
              code: "UND_ERR_HEADERS_OVERFLOW",
            }),
        },
        {
          wireMode: "zstd" as const,
          assertCause: (cause: unknown) =>
            expect(cause).toMatchObject({
              code: "ZSTD_error_prefix_unknown",
            }),
        },
        {
          wireMode: "br" as const,
          assertCause: (cause: unknown) =>
            expect(cause).toMatchObject({
              code: expect.stringMatching(/^ERR__ERROR_FORMAT_/u),
            }),
        },
      ];
      for (const { wireMode, assertCause } of expectedWireErrors) {
        mode = wireMode;
        let rawErr: unknown;
        try {
          const resp = await realFetch(`${baseUrl}/v1/audio/transcriptions`, {
            method: "POST",
            redirect: "error",
          });
          await resp.text();
        } catch (err) {
          rawErr = err;
        }
        expect(rawErr).toBeInstanceOf(TypeError);
        assertCause(rawErr instanceof Error ? rawErr.cause : undefined);
        observedAsrCauses.length = 0;
        expect(await probe()).toMatchObject({ ok: false, wer: null });
        await Promise.all(pendingWrites);
        expect(observedAsrCauses).toHaveLength(1);
        assertCause(observedAsrCauses[0]);
        expect(unexpectedServerErrors).toEqual([]);
        expect(emittedCounts[wireMode]).toBeGreaterThanOrEqual(2);
      }

      // Live soak counts real wire/decompression faults against the 2% budget
      // and still writes its ledger rather than aborting uncaught.
      mode = "rotate";
      observedAsrCauses.length = 0;
      const jsonOut = path.join(dir, "wire-report.json");
      const opts = parseArgs([
        "--mode",
        "live",
        "--gateway-url",
        baseUrl,
        "--duration-sec",
        "0.4",
        "--json-out",
        jsonOut,
      ]);
      const { report } = await runMultimodalSoak(opts, {
        sampleVmStat: () => null,
      });
      await Promise.all(pendingWrites);
      expect(unexpectedServerErrors).toEqual([]);
      expect(report.metrics.asr.total).toBeGreaterThanOrEqual(3);
      expect(report.metrics.asr.ok).toBe(0);
      expect(report.gates.asr).toBe("fail");
      expect(report.verdict).toBe("FAIL");
      expect(JSON.parse(await readFile(jsonOut, "utf8")).verdict).toBe("FAIL");
      expect(rotateEmittedCounts["big-header"]).toBeGreaterThanOrEqual(1);
      expect(rotateEmittedCounts.zstd).toBeGreaterThanOrEqual(1);
      expect(rotateEmittedCounts.br).toBeGreaterThanOrEqual(1);
      const rotateCauseCodes = observedAsrCauses.map(getErrorCode);
      expect(rotateCauseCodes).toContain("UND_ERR_HEADERS_OVERFLOW");
      expect(rotateCauseCodes).toContain("ZSTD_error_prefix_unknown");
      expect(
        rotateCauseCodes.some(
          (code) =>
            typeof code === "string" && /^ERR__ERROR_FORMAT_/u.test(code),
        ),
      ).toBe(true);
      expect(rotateCauseCodes).not.toContain("UND_ERR_SOCKET");

      // HTTP redirect refusal remains an intentional fail-closed security abort.
      mode = "redirect";
      let redirectErr: unknown;
      try {
        await probe();
      } catch (err) {
        redirectErr = err;
      }
      expect(redirectErr).toBeInstanceOf(TypeError);
      expect(
        redirectErr instanceof Error ? redirectErr.cause : undefined,
      ).toMatchObject({ message: expect.stringMatching(/redirect/i) });
      const redirectOut = path.join(dir, "redirect-report.json");
      await expect(
        runMultimodalSoak(
          parseArgs([
            "--mode",
            "live",
            "--gateway-url",
            baseUrl,
            "--duration-sec",
            "0.25",
            "--json-out",
            redirectOut,
          ]),
          { sampleVmStat: () => null },
        ),
      ).rejects.toThrow(/fetch failed|redirect/i);
      await expect(readFile(redirectOut)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await Promise.all(pendingWrites);
      expect(emittedCounts.redirect).toBeGreaterThanOrEqual(2);
      expect(unexpectedServerErrors).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("propagates programming errors and caller cancellation", async () => {
    const controller = new AbortController();
    const probe = () =>
      runAsrProbe(
        "http://127.0.0.1:8000",
        "",
        "asr",
        buildMinimalWavBuffer(),
        "sample.wav",
        0,
        null,
        false,
        controller.signal,
      );
    const bug = new TypeError("unexpected input");
    vi.stubGlobal("fetch", async () => {
      throw bug;
    });
    try {
      await expect(probe()).rejects.toBe(bug);
      controller.abort();
      await expect(probe()).rejects.toBe(controller.signal.reason);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("soak ledger inputs", () => {
  it.each([
    ["--mock", "--json-out", "--format", "json"],
    ["--mock", "--gateway-url", "http://127.0.0.1:1234"],
    ["--gateway-url", "http://127.0.0.1:1234", "--mock"],
    ["--mock", "--mode", "live", "--gateway-url", "http://localhost"],
    ["--mock", "--sigkill-count", "4"],
    ["--mock", "--chat-model", ""],
    ["--mock", "--corpus-dir", "labels"],
  ])("rejects ambiguous options %#", (...args) => {
    expect(() => parseArgs(args)).toThrow();
  });

  it("serializes redacted field values as valid JSON", () => {
    const value = { nested: ["C:\\Users\\Ada\\folder", "Bearer abcdefghijkl"] };
    const saved = JSON.parse(serializeLedger(value));
    expect(saved.nested).toEqual([
      "C:\\Users\\<redacted>\\folder",
      "Bearer [REDACTED]",
    ]);
  });

  it("creates a new ledger once and preserves existing contents", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-"));
    try {
      const dest = path.join(dir, "results", "out.json");
      await writeLedger(dest, "first");
      await expect(writeLedger(dest, "second")).rejects.toMatchObject({
        code: "EEXIST",
      });
      expect(await readFile(dest, "utf8")).toBe("first");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// All handles, IPC events and proxy traffic in this suite are in memory.
describe("managed worker lifecycle", () => {
  function harness({
    start = "ready",
    listenError = false,
    unrelated503 = false,
    fallback = false,
    rss = 1024,
  } = {}) {
    const handles = [];
    let proxy;
    const spawnChild = vi.fn((_bin, _args, options) => {
      const epoch = Number(options.env.SOAK_EPOCH);
      const child = Object.assign(new EventEmitter(), {
        pid: 42,
        connected: true,
        exitCode: null,
        signalCode: null,
        kill: vi.fn((signal) => {
          if (fallback)
            throw Object.assign(new Error("not permitted"), { code: "EPERM" });
          child.emit("exit", null, signal);
          return true;
        }),
        send: vi.fn(() => child.emit("exit", 137, null)),
        disconnect: vi.fn(() => {
          child.connected = false;
          child.emit("exit", 0, null);
        }),
      });
      handles.push(child);
      queueMicrotask(() => {
        if (start === "error") child.emit("error", new Error("spawn failed"));
        else if (start === "timeout") return;
        else if (start === "early" && epoch > 1) child.emit("exit", 1, null);
        else
          child.emit("message", {
            event: "ready",
            pid: 42,
            epoch,
            port: 8000 + epoch,
          });
      });
      return child;
    });
    const createProxy = (handler) => {
      proxy = handler;
      const server = Object.assign(new EventEmitter(), {
        listening: false,
        listen: (_port, _host, cb) => {
          if (start === "stuck") return;
          if (listenError) server.emit("error", new Error("listen failed"));
          else {
            server.listening = true;
            cb();
          }
        },
        close: (done) => {
          server.listening = false;
          done();
        },
        address: () => ({ port: 9000 }),
      });
      return server;
    };
    const request = vi.fn(async (url, init) => {
      expect(init.redirect).toBe("error");
      const { port, pathname } = new URL(url);
      if (port === "9000" && unrelated503)
        return new Response(null, { status: 503 });
      if (port !== "9000") {
        const epoch = Number(port) - 8000;
        return Response.json(
          { epoch, rssBytes: rss },
          { headers: { "x-linger-worker-epoch": String(epoch) } },
        );
      }
      return new Promise((resolve) => {
        let status;
        const res = Object.assign(new EventEmitter(), {
          writeHead(code) {
            status = code;
          },
          end(body) {
            resolve(new Response(body, { status }));
          },
        });
        proxy(
          Object.assign([], { method: "GET", url: pathname, headers: {} }),
          res,
        );
      });
    });
    return {
      handles,
      launch: () =>
        startSupervisedMockGateway({ spawnChild, createProxy, request }),
    };
  }

  it.each(["error", "timeout", "listen"])(
    "closes provisional handles on %s failure",
    async (start) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const fixture = harness({ start, listenError: start === "listen" });
        const failed = expect(fixture.launch()).rejects.toThrow(
          /spawn failed|listen failed|timed out/,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        await failed;
        expect(fixture.handles[0].disconnect).toHaveBeenCalledOnce();
        expect(fixture.handles[0].kill).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("reaps the ready child when proxy startup never completes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fixture = harness({ start: "stuck" });
      const failed = vi.fn();
      const pending = fixture.launch().catch(failed);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(failed).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Mock proxy startup timed out" }),
      );
      await pending;
      expect(fixture.handles[0].disconnect).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives no fencing credit for a 503 outside the epoch check", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const gateway = await harness({ unrelated503: true }).launch();
      const event = gateway.injectSigkill();
      await vi.advanceTimersByTimeAsync(120);
      expect(await event).toMatchObject({ killed: true, fenced: false });
      expect(gateway.getRecoverySummary().staleEpochRejections).toBe(0);
      await gateway.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never signals an already exited replacement, including reused PID labels", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fixture = harness({ start: "early" });
      const gateway = await fixture.launch();
      const failed = expect(gateway.injectSigkill()).rejects.toThrow(
        /before ready/,
      );
      await vi.advanceTimersByTimeAsync(120);
      await failed;
      expect((await gateway.close()).orphanPids).toEqual([]);
      expect(fixture.handles[1].kill).not.toHaveBeenCalled();
      expect(fixture.handles[1].disconnect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "requires a proxy rejection per epoch and separates fallback %s",
    async (fallback) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const fixture = harness({ fallback, rss: NaN });
        const gateway = await fixture.launch();
        expect(await gateway.sampleWorkerRssBytes()).toBeNull();
        for (let i = 0; i < 3; i++) {
          const injection = gateway.injectSigkill();
          await vi.advanceTimersByTimeAsync(120 * 2 ** i);
          expect(await injection).toMatchObject({
            epoch: i + 1,
            epochAfter: i + 2,
            fenced: true,
            killed: !fallback,
          });
        }
        const summary = gateway.getRecoverySummary();
        expect(summary.staleEpochRejections).toBe(3);
        expect(summary.recoveryHistory.map((event) => event.signal)).toEqual(
          Array(3).fill(fallback ? "exit_137" : "SIGKILL"),
        );
        expect((await gateway.close()).orphanPids).toEqual([]);
        expect(fixture.handles[3].disconnect).toHaveBeenCalledOnce();
        expect(fixture.handles[3].kill).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("soak observations", () => {
  it("rejects partial or non-finite tree RSS instead of accepting parent-only totals", () => {
    expect(
      computeProcessTreeMetrics("42 1 1024 Ss\n43 42 NaN S", [42])
        .totalRssBytes,
    ).toBeNull();
    expect(
      computeProcessTreeMetrics("42 1 1024 Ss\n43 42 2048 S", [42])
        .totalRssBytes,
    ).toBe(3072 * 1024);
  });

  it("allows a cold start to cross the hardware demotion threshold", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      await localFetch(
        "http://127.0.0.1:8000/health",
        {},
        async () => new Response(null),
      );
      expect(timeout.mock.calls[0][0]).toBeGreaterThan(
        C9_2_SOAK_THRESHOLDS.maxColdStartMsBeforeExclusiveDemote,
      );
    } finally {
      timeout.mockRestore();
    }
  });

  it("requires redirect errors and closes a failed response body", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      status: 503,
    });
    const request = vi.fn(async () => response);
    await localFetch("http://127.0.0.1:8000/health", {}, request);
    expect(request).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ redirect: "error" }),
    );
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("soak sample contracts", () => {
  it("only requests advertised OCR and accepts main's JSON transcription", async () => {
    const request = vi.fn(async (url, init) => {
      expect(init.redirect).toBe("error");
      if (url.endsWith("/v1/models"))
        return Response.json({
          data: [
            { id: "ocr-looking-name" },
            {
              id: "not-exposed",
              linger: { kind: "ocr", capabilities: { ocr: false } },
            },
            {
              id: "enabled",
              linger: { kind: "ocr", capabilities: { ocr: true } },
            },
          ],
        });
      expect(init.body).toBeInstanceOf(FormData);
      expect(init.body.get("file").type).toBe("audio/wav");
      expect(init.body.get("response_format")).toBe("json");
      return Response.json({ text: "unit test" });
    });
    vi.stubGlobal("fetch", request);
    try {
      const base = "http://127.0.0.1:8000";
      expect((await discoverModels(base, "", {})).models.ocr).toBe("enabled");
      expect(
        (await discoverModels(base, "", { ocrModel: "ocr-looking-name" }))
          .models.ocr,
      ).toBe("");
      const asr = await runAsrProbe(
        base,
        "",
        "asr",
        buildMinimalWavBuffer(),
        "clip.wav",
        0,
        "unit test",
        false,
      );
      expect(asr).toMatchObject({ ok: true, wer: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("charges empty transcriptions only against a real reference", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ text: "" }));
    try {
      const read = (reference) =>
        runAsrProbe(
          "http://127.0.0.1:8000",
          "",
          "asr",
          buildMinimalWavBuffer(),
          "sample.wav",
          0,
          reference,
          false,
        );
      expect(await read("spoken words")).toMatchObject({ ok: false, wer: 1 });
      expect(await read(null)).toMatchObject({ ok: true, wer: null });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects references without tokens to score", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "references-"));
    try {
      await writeFile(path.join(dir, "a.wav"), buildMinimalWavBuffer());
      for (const expectedText of ["...", 42]) {
        await writeFile(
          path.join(dir, "manifest.json"),
          JSON.stringify({ asr: [{ file: "a.wav", expectedText }] }),
        );
        await expect(loadLabeledCorpus(dir)).rejects.toThrow(/expectedText/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("requires a complete WAVE format and aligned, nonempty sample data", () => {
    const valid = buildMinimalWavBuffer();
    expect(isValidWav(valid)).toBe(true);
    expect(isValidWav(Buffer.from("RIFF0000WAVE"))).toBe(false);
    expect(isValidWav(valid.subarray(0, valid.length - 1))).toBe(false);
    const empty = Buffer.from(valid.subarray(0, 44));
    empty.writeUInt32LE(36, 4);
    empty.writeUInt32LE(0, 40);
    expect(isValidWav(empty)).toBe(false);
    const bad = Buffer.from(valid);
    bad.writeUInt16LE(0, 22);
    expect(isValidWav(bad)).toBe(false);
  });

  it("charges repeated samples to one aggregate byte budget", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "samples-"));
    try {
      const clip = buildMinimalWavBuffer();
      await writeFile(path.join(dir, "clip.wav"), clip);
      const sample = { file: "clip.wav", expectedText: "a" };
      await writeFile(
        path.join(dir, "manifest.json"),
        JSON.stringify({ asr: [sample, sample] }),
      );
      await expect(loadLabeledCorpus(dir, clip.length)).rejects.toThrow(
        /budget/,
      );
      expect((await loadLabeledCorpus(dir, clip.length * 2)).asr).toHaveLength(
        2,
      );
      await writeFile(path.join(dir, "clip.wav"), Buffer.from("RIFF0000WAVE"));
      await expect(loadLabeledCorpus(dir)).rejects.toThrow(/WAVE/);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});

describe("bounded chat samples", () => {
  const arg = ["http://127.0.0.1:8000", "", "llm", false];
  const delta = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
  const done = "data: [DONE]\n\n";
  it.each(["data: [DONE]", "data: [DONE]\n", "data: [DONE]\r\n"])(
    "rejects a terminal line without a blank separator %#",
    async (tail) => {
      vi.stubGlobal("fetch", async () => new Response(delta + tail));
      try {
        expect(await runChatProbe(...arg)).toMatchObject({
          ok: false,
          incomplete: true,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("does not invent a throughput interval for one read or let cancels cover truncation", async () => {
    vi.stubGlobal("fetch", async () => new Response(delta + delta + done));
    try {
      expect(await runChatProbe(...arg)).toMatchObject({
        ok: true,
        tokPerSec: null,
      });
      const sample = {
        total: 50,
        ok: 33,
        cancelled: 16,
        ttftMs: 20,
        tokPerSec: 10,
      };
      expect(chatGate({ ...sample, incomplete: 1 })).toBe("fail");
      const boundary = { ...sample, ok: 49, cancelled: 0 };
      expect(chatGate({ ...boundary, incomplete: 0 })).toBe("pass");
      expect(chatGate({ ...boundary, incomplete: 1 })).toBe("fail");
      expect(chatGate({ ...sample, ok: 34, incomplete: 0 })).toBe("pass");
      expect(
        chatGate({ ...sample, ok: 34, incomplete: 0, tokPerSec: null }),
      ).toBe("unmeasured");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("measures only content delivered after the first token across partial frames", async () => {
    vi.useFakeTimers();
    try {
      const stream = new ReadableStream({
        start(controller) {
          const push = (s) => controller.enqueue(new TextEncoder().encode(s));
          push(delta + "da");
          setTimeout(() => push(delta.slice(2) + "data: [DONE]\r\n"), 25);
          setTimeout(() => {
            push("\r\n");
            controller.close();
          }, 100);
        },
      });
      vi.stubGlobal("fetch", async () => new Response(stream));
      const pending = runChatProbe(...arg);
      await vi.advanceTimersByTimeAsync(100);
      expect(await pending).toMatchObject({ ok: true, tokPerSec: 40 });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it("does not start a probe outside the window or count a missing first token as a cancel", async () => {
    const request = vi.fn(async () => new Response(done));
    vi.stubGlobal("fetch", request);
    try {
      expect(
        await probeUntil(performance.now(), runChatProbe, ...arg),
      ).toBeNull();
      expect(request).not.toHaveBeenCalled();
      expect(await runChatProbe(arg[0], "", "llm", true)).toMatchObject({
        ok: false,
        cancelled: false,
        incomplete: true,
      });
      request.mockImplementationOnce(async () => new Response(delta));
      expect(await runChatProbe(arg[0], "", "llm", true)).toMatchObject({
        ok: true,
        cancelled: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("counts a planned cancellation by closing the reader before aborting the request", async () => {
    const events: string[] = [];
    vi.stubGlobal("fetch", async (_url, { signal }) => {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(delta));
            signal.addEventListener("abort", () => {
              events.push("abort");
              controller.error(signal.reason);
            });
          },
          cancel() {
            events.push("cancel");
          },
        }),
      );
    });
    try {
      const sample = await runChatProbe(arg[0], "", "llm", true);
      expect(sample).toMatchObject({ ok: true, cancelled: true });
      expect(sample.incomplete).toBeUndefined();
      expect(events).toEqual(["cancel", "abort"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("aborts a keepalive-only body at the sampling boundary", async () => {
    vi.useFakeTimers();
    try {
      const aborted = vi.fn();
      vi.stubGlobal(
        "fetch",
        async (_url, init) =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
                init.signal.addEventListener("abort", () => {
                  aborted();
                  controller.error(init.signal.reason);
                });
              },
            }),
          ),
      );
      const pending = probeUntil(performance.now() + 75, runChatProbe, ...arg);
      await vi.advanceTimersByTimeAsync(74);
      expect(aborted).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBeNull();
      expect(aborted).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
