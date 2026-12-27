import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import type { UsageLocalRuntimeType } from "../usage-totals.js";
import {
  classifyExecutionTargetHardened,
  MAX_SAFE_LEDGER_USD,
  readBoundedStreamBytes,
  redactHostPathsAndStacks,
} from "./hardening-lingerx.js";
import {
  classifyExecutionTarget,
  computeTokenCostUsd,
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  monthKeyFromTimestamp,
  probeLoopbackOmlxAvailability,
  startOmlxAvailabilitySync,
} from "./index.js";
import { readBoundedRouterJson, sanitizeRouterErrorMessage } from "./types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "linger-hr-hardening-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({ service: "hybrid-router-hardening", level: "off" });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await chmod(dir, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("hybrid-router hardening (types & HTTP body / error sanitization)", () => {
  it("retains owned bytes per chunk in readBoundedRouterJson when stream reuses its backing buffer", async () => {
    const sharedBuffer = new Uint8Array(64);
    const part1 = Buffer.from('{"model_id":', "utf8");
    const part2 = Buffer.from('"gpt-5"}', "utf8");
    let step = 0;

    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (step === 0) {
            step += 1;
            sharedBuffer.set(part1, 0);
            controller.enqueue(sharedBuffer.subarray(0, part1.byteLength));
            return;
          }
          if (step === 1) {
            step += 1;
            sharedBuffer.fill(0);
            sharedBuffer.set(part2, 0);
            controller.enqueue(sharedBuffer.subarray(0, part2.byteLength));
            return;
          }
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );

    const request = new Request("http://127.0.0.1/test", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    const parsed = await readBoundedRouterJson(request);
    expect(parsed).toEqual({ model_id: "gpt-5" });
  });

  it("retains owned bytes on default-buffered (HWM=1) ReadableStream with reused backing buffer (P1-1)", async () => {
    const sharedBuffer = new Uint8Array(64);
    const parts = [
      Buffer.from('{"model_id":', "utf8"),
      Buffer.from('"gpt-5"}', "utf8"),
    ];
    let step = 0;

    // Default queueing strategy (highWaterMark = 1, no custom strategy override).
    const defaultHwmStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step >= parts.length) {
          controller.close();
          return;
        }
        const chunk = parts[step]!;
        step += 1;
        sharedBuffer.fill(0);
        sharedBuffer.set(chunk, 0);
        controller.enqueue(sharedBuffer.subarray(0, chunk.byteLength));
      },
    });

    const request = new Request("http://127.0.0.1/test-default-hwm", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: defaultHwmStream,
      duplex: "half",
    } as RequestInit);

    const parsed = await readBoundedRouterJson(request);
    expect(parsed).toEqual({ model_id: "gpt-5" });

    // Also verify readBoundedStreamBytes directly with an active AbortSignal on default HWM.
    let step2 = 0;
    const controller = new AbortController();
    const defaultHwmStream2 = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (step2 >= parts.length) {
          ctrl.close();
          return;
        }
        const chunk = parts[step2]!;
        step2 += 1;
        sharedBuffer.fill(0);
        sharedBuffer.set(chunk, 0);
        ctrl.enqueue(sharedBuffer.subarray(0, chunk.byteLength));
      },
    });
    const raw = await readBoundedStreamBytes(defaultHwmStream2, 1024, {
      signal: controller.signal,
    });
    expect(raw.toString("utf8")).toBe('{"model_id":"gpt-5"}');
  });

  it("strips POSIX/Windows host paths, internal stack frames, and secrets from sanitizeRouterErrorMessage", () => {
    const rawError = new Error(
      [
        "EACCES: permission denied, open '/Users/alice/private-repo/.linger/savings-ledger.json'",
        "fallback C:\\Users\\alice\\AppData\\Local\\linger\\key.json with Bearer secret-token-987654321",
        "    at persistLedger (/Users/alice/private-repo/apps/node-services/src/hybrid-router/savings-ledger.ts:1160:7)",
      ].join("\n"),
    );

    const sanitized = sanitizeRouterErrorMessage(rawError);
    expect(sanitized).not.toContain("/Users/alice");
    expect(sanitized).not.toContain("C:\\Users\\alice");
    expect(sanitized).not.toContain("secret-token-987654321");
    expect(sanitized).not.toContain("at persistLedger");
    expect(sanitized).not.toContain("savings-ledger.ts:1160");
  });

  it("redacts Windows forward-slash paths, /usr, UNC paths, paths with spaces, sensitive query keys, and logged model IDs (P2-3)", () => {
    const msg = sanitizeRouterErrorMessage(
      new Error(
        [
          "open C:/Users/Jane Doe/AppData/Local/Linger/key.json",
          "usr=/usr/local/share/linger/config.json",
          "unc1=//fileserver/shared docs/vault.json",
          "unc2=\\\\fileserver\\shared\\vault.json",
          "mac='/Users/Jane Doe/Library/Application Support/Linger/ledger.json'",
          "url=https://api.example.com/v1?apikey=val111&x-api-key=val222&session_token=val333&sig=val444",
        ].join(" "),
      ),
    );
    expect(msg).not.toContain("C:/Users");
    expect(msg).not.toContain("Jane Doe");
    expect(msg).not.toContain("/usr/local");
    expect(msg).not.toContain("//fileserver");
    expect(msg).not.toContain("\\\\fileserver");
    expect(msg).not.toContain("Application Support");
    expect(msg).not.toContain("val111");
    expect(msg).not.toContain("val222");
    expect(msg).not.toContain("val333");
    expect(msg).not.toContain("val444");

    // Verify runtime-bridge sanitizes active_local_model_id when logging availability updates.
    const logLines: string[] = [];
    const logger = createJsonLogger({
      service: "test",
      level: "info",
      write: (line) => logLines.push(line),
    });
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const bridge = createHybridRouterRuntimeBridge({ ledger, logger });
    bridge.updateAvailability({
      activeLocalModelId: "/Users/alice/models/sk-secretvalue1234567890",
    });
    const joined = logLines.join("\n");
    expect(joined).not.toContain("/Users/alice");
    expect(joined).not.toContain("sk-secretvalue1234567890");
  });
});

describe("hybrid-router hardening (runtime-bridge privacy & usage integrity)", () => {
  it("classifies cloud-only runtimes, bare local prefixes, and wrapped BYOK selectors fail-closed as cloud", () => {
    // Cloud-only runtimes can never execute locally even if a model string mimics a local prefix.
    expect(classifyExecutionTarget("claude", "local/qwen3-8b")).toBe("cloud");
    expect(classifyExecutionTarget("codex", "omlx/gpt-5")).toBe("cloud");
    expect(
      classifyExecutionTarget("gemini", "localmodels-lib-qwen/qwen3-8b"),
    ).toBe("cloud");
    expect(classifyExecutionTarget("antigravity", "local:qwen3-14b")).toBe(
      "cloud",
    );

    // Bare prefixes without a model identifier must never be treated as local.
    expect(classifyExecutionTarget("pi", "omlx/")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "omlx:   ")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "local/")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "local:   ")).toBe("cloud");

    // BYOK models wrapped under a local prefix must remain classified as cloud.
    expect(
      classifyExecutionTarget("pi", "omlx/localmodels-byok/claude-sonnet-4-6"),
    ).toBe("cloud");
    expect(classifyExecutionTarget("pi", "local:localmodels-byok/gpt-5")).toBe(
      "cloud",
    );

    // P2-1: Legitimate local inference engines must classify as local.
    expect(classifyExecutionTarget("pi", "ollama/qwen3:8b")).toBe("local");
    expect(classifyExecutionTarget("pi", "lmstudio/qwen3-8b-4bit")).toBe(
      "local",
    );
    expect(classifyExecutionTarget("pi", "lm-studio/gemma3-12b")).toBe("local");
    expect(classifyExecutionTarget("pi", "llamacpp/llama-3.1-8b.gguf")).toBe(
      "local",
    );
    expect(classifyExecutionTarget("pi", "llama.cpp/qwen3.gguf")).toBe("local");
    expect(
      classifyExecutionTarget("pi", "mlx/mlx-community/Qwen3-8B-4bit"),
    ).toBe("local");
    expect(classifyExecutionTarget("pi", "vllm/Qwen/Qwen3-8B")).toBe("local");
    expect(classifyExecutionTarget("pi", "localmodels-llm/qwen3-8b")).toBe(
      "local",
    );
    expect(
      classifyExecutionTarget("pi", "localmodels-library/qwen3-coder-30b"),
    ).toBe("local");
    expect(
      classifyExecutionTarget("pi", "omlx/mlx-community/Qwen3-14B-4bit"),
    ).toBe("local");

    // P2-1: Nested cloud prefixes, double local prefixes, bare local engine prefixes, and unknown runtimes fail closed as cloud.
    expect(classifyExecutionTarget("pi", "local/openai/gpt-5")).toBe("cloud");
    expect(
      classifyExecutionTarget("pi", "omlx/anthropic/claude-sonnet-4-6"),
    ).toBe("cloud");
    expect(classifyExecutionTarget("pi", "ollama/openrouter/gpt-5")).toBe(
      "cloud",
    );
    expect(classifyExecutionTarget("pi", "local/google/gemini-2.5-pro")).toBe(
      "cloud",
    );
    expect(classifyExecutionTarget("pi", "local/local/qwen3-8b")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "omlx/omlx/qwen3-8b")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "ollama/")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "lmstudio:")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "vllm/")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "llamacpp/")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "mlx/")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "localmodels-llm/")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "localmodels-lib-")).toBe("cloud");
    expect(classifyExecutionTarget("pi", "localmodels-lib-qwen/")).toBe(
      "cloud",
    );
    expect(
      classifyExecutionTarget(
        "unknown-runtime" as unknown as UsageLocalRuntimeType,
        "omlx/qwen3-8b",
      ),
    ).toBe("cloud");
    expect(
      classifyExecutionTarget(
        "" as unknown as UsageLocalRuntimeType,
        "ollama/qwen3:8b",
      ),
    ).toBe("cloud");
  });

  it("rejects non-boolean privacyAirlockEnabled and localModelAvailable in constructor (P2-4)", () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    for (const badVal of ["false", 0, null, {}] as unknown[]) {
      expect(() =>
        createHybridRouterRuntimeBridge({
          ledger,
          logger: silentLogger(),
          privacyAirlockEnabled: badVal as boolean,
        }),
      ).toThrow(/privacyAirlockEnabled/i);
      expect(() =>
        createHybridRouterRuntimeBridge({
          ledger,
          logger: silentLogger(),
          localModelAvailable: badVal as boolean,
        }),
      ).toThrow(/localModelAvailable/i);
    }
  });

  it("rejects non-boolean privacy/availability flags atomically in updateAvailability", () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      privacyAirlockEnabled: true,
    });

    expect(() =>
      bridge.updateAvailability({
        privacyAirlockEnabled: "" as unknown as boolean,
        activeLocalModelId: "qwen3-8b",
      }),
    ).toThrow(/privacyAirlockEnabled/i);

    const snapshot = bridge.getAvailability();
    expect(snapshot.privacyAirlockEnabled).toBe(true);
    expect(snapshot.activeLocalModelId).toBeNull();
  });

  it("isolates malformed usage rows, rejects dangerous model keys, and saturates token sums safely", async () => {
    const fixedNow = Date.UTC(2026, 11, 10, 12, 0, 0);
    const ledger = createSavingsLedger({
      logger: silentLogger(),
      now: () => fixedNow,
    });
    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => fixedNow,
    });

    bridge.recordRunOperationUsage({
      runtimeType: "pi",
      runKind: "chat",
      usage: [
        null as unknown as Record<string, unknown>,
        { model: "__proto__", input: 100, output: 50 },
        {
          model: "omlx/qwen3-8b",
          input: Number.MAX_SAFE_INTEGER,
          cache_read: 500,
          output: 10,
        },
      ],
    });

    await bridge.flush();
    const snap = ledger.getSnapshot("2026-12");
    expect(snap.total_cloud_calls).toBe(1);
    expect(snap.total_local_calls).toBe(1);

    const chatRow = snap.per_task.find(
      (r) => r.taskKind === "interactive_chat",
    );
    expect(chatRow?.localInputTokens).toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isSafeInteger(chatRow?.localInputTokens)).toBe(true);
  });
});

describe("hybrid-router hardening (omlx-availability-sync timeouts & status states)", () => {
  it("aborts stalled response bodies on probeTimeoutMs and never deadlocks stop()", async () => {
    let cancelCount = 0;
    const hangingFetch: typeof fetch = async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from("{", "utf8"));
        },
        cancel() {
          cancelCount += 1;
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const probeStart = performance.now();
    const probed = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      probeTimeoutMs: 120,
      fetchImpl: hangingFetch,
    });
    expect(performance.now() - probeStart).toBeLessThan(800);
    expect(probed).toEqual({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: 0,
    });
    expect(cancelCount).toBeGreaterThanOrEqual(1);

    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      pollIntervalMs: 60_000,
      probeTimeoutMs: 10_000,
      fetchImpl: hangingFetch,
      logger: silentLogger(),
    });

    const stopStart = performance.now();
    await syncer.stop();
    expect(performance.now() - stopStart).toBeLessThan(800);
  }, 5_000);

  it("treats error, failed, unloading, and evicted model statuses as unavailable", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/v1/models/status") || url.endsWith("/api/status")) {
        return new Response("not found", { status: 404 });
      }
      return Response.json({
        data: [
          { id: "mlx-community/Qwen3-8B", status: "error" },
          { id: "mlx-community/Qwen3-14B", status: "unloading" },
          { id: "mlx-community/Qwen3-32B", status: "failed" },
        ],
      });
    };

    const probed = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl,
    });
    expect(probed).toEqual({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: 0,
    });
  });

  it("rejects aborted streams even after partial or complete-payload-then-stall chunks (P2-2)", async () => {
    // 1. Stream delivers complete valid JSON chunk then stalls before EOF; abort MUST reject (never resolve payload).
    const ac1 = new AbortController();
    const stalledCompleteStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          Buffer.from(
            JSON.stringify({
              models: [{ id: "mlx-community/Qwen3-8B", loaded: true }],
            }),
            "utf8",
          ),
        );
        // Never closes; abort fires shortly after chunk delivery.
        setTimeout(() => ac1.abort(new Error("timed out waiting for EOF")), 30);
      },
    });
    await expect(
      readBoundedStreamBytes(stalledCompleteStream, 64 * 1024, {
        signal: ac1.signal,
      }),
    ).rejects.toThrow(/timed out|aborted/i);

    // 2. End-to-end probeLoopbackOmlxAvailability must degrade to offline (NOT available) when complete JSON chunk stalls before EOF.
    const stalledFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              Buffer.from(
                JSON.stringify({
                  models: [{ id: "mlx-community/Qwen3-8B", loaded: true }],
                }),
                "utf8",
              ),
            );
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const probed = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      probeTimeoutMs: 120,
      fetchImpl: stalledFetch,
    });
    expect(probed).toEqual({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: 0,
    });
  });

  it("fails closed on unknown model statuses, loaded:true+error conflict, string models catalog, and errored /api/status (P2-6)", async () => {
    const toUrl = (input: URL | RequestInfo): string =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    // 1. Unknown non-ready statuses on /v1/models fail closed.
    const unknownStatusProbe = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: async (input) => {
        const url = toUrl(input);
        if (url.endsWith("/v1/models/status") || url.endsWith("/api/status")) {
          return new Response("not found", { status: 404 });
        }
        return Response.json({
          data: [
            { id: "mlx-community/Qwen3-8B", status: "paused" },
            { id: "mlx-community/Qwen3-14B", status: "degraded" },
            { id: "mlx-community/Qwen3-32B", status: "crashed" },
          ],
        });
      },
    });
    expect(unknownStatusProbe.localModelAvailable).toBe(false);

    // 2. Explicit error status overrides loaded:true on /v1/models/status.
    const conflictProbe = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: async () =>
        Response.json({
          models: [
            { id: "mlx-community/Qwen3-8B", loaded: true, status: "error" },
          ],
        }),
    });
    expect(conflictProbe.localModelAvailable).toBe(false);

    // 3. Bare string entries under /api/status `models` (catalog, defaultLoaded=false) must not be treated as loaded.
    const stringCatalogProbe = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: async (input) => {
        const url = toUrl(input);
        if (url.endsWith("/v1/models/status")) {
          return new Response("not found", { status: 404 });
        }
        if (url.endsWith("/api/status")) {
          return Response.json({
            status: "ok",
            models_loaded: 0,
            models: ["mlx-community/Qwen3-8B"],
          });
        }
        return Response.json({ data: [{ id: "mlx-community/Qwen3-8B" }] });
      },
    });
    expect(stringCatalogProbe.localModelAvailable).toBe(false);

    // 4. Top-level /api/status reporting status:"error" must fail closed without falling through to /v1/models.
    let legacyCalled = false;
    const erroredApiStatus = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: async (input) => {
        const url = toUrl(input);
        if (url.endsWith("/v1/models/status")) {
          return new Response("not found", { status: 404 });
        }
        if (url.endsWith("/api/status")) {
          return Response.json({
            status: "error",
            models_loaded: 1,
            loaded_models: ["mlx-community/Qwen3-8B"],
          });
        }
        legacyCalled = true;
        return Response.json({ data: [{ id: "mlx-community/Qwen3-8B" }] });
      },
    });
    expect(erroredApiStatus.localModelAvailable).toBe(false);
    expect(legacyCalled).toBe(false);
  });
});

describe("hybrid-router hardening (savings-ledger atomicity, symlinks, overflow & quarantine)", () => {
  it("rolls back in-memory mutations atomically when persist fails on record(), setDefaultReferenceModel(), and resetMonth()", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "savings-ledger.json");
    const fixedNow = Date.UTC(2026, 11, 5, 10, 0, 0);

    const ledger = createSavingsLedger({
      stateFilePath,
      defaultReferenceModelId: "claude-sonnet-4-5",
      now: () => fixedNow,
      logger: silentLogger(),
    });

    // Seed one valid record on disk.
    await ledger.record({
      taskKind: "interactive_chat",
      executedOn: "local",
      inputTokens: 1_000,
      outputTokens: 500,
      timestamp: fixedNow,
    });
    const baseline = ledger.getSnapshot("2026-12");
    expect(baseline.total_local_calls).toBe(1);
    expect(baseline.referenceModelId).toBe("claude-sonnet-4-5");

    // Replace stateFilePath with a symlink so every persist fails.
    const victimPath = path.join(dir, "victim.json");
    await rm(stateFilePath, { force: true });
    await symlink(victimPath, stateFilePath);

    await expect(
      ledger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: 9_000,
        outputTokens: 1_000,
        timestamp: fixedNow,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(ledger.getSnapshot("2026-12").total_local_calls).toBe(1);
    expect(ledger.getSnapshot("2026-12").total_saved_tokens).toBe(1_500);

    await expect(ledger.setDefaultReferenceModel("gpt-5")).rejects.toThrow(
      /symlink/i,
    );
    expect(ledger.getSnapshot("2026-12").referenceModelId).toBe(
      "claude-sonnet-4-5",
    );

    await expect(ledger.resetMonth("2026-12")).rejects.toThrow(/symlink/i);
    expect(ledger.getSnapshot("2026-12").total_local_calls).toBe(1);

    // Removing the symlink lets the persist queue resume cleanly.
    await rm(stateFilePath, { force: true });
    await ledger.setDefaultReferenceModel("gpt-5");
    expect(ledger.getSnapshot("2026-12").referenceModelId).toBe("gpt-5");
  });

  it("blocks symlink parent directory escapes and non-regular stateFilePath targets on both load() and record()", async () => {
    const dir = await makeTempDir();
    const outsideDir = await makeTempDir("linger-hr-outside-");
    const symlinkDir = path.join(dir, "linked-dir");
    await symlink(outsideDir, symlinkDir);

    const escapedPath = path.join(symlinkDir, "savings-ledger.json");
    const seededOutsideFile = path.join(outsideDir, "savings-ledger.json");
    await writeFile(
      seededOutsideFile,
      JSON.stringify({
        version: 1,
        defaultReferenceModelId: "gpt-5",
        months: {
          "2026-12": {
            updatedAt: "2026-12-01T00:00:00.000Z",
            tasks: {
              interactive_chat: {
                localCalls: 7,
                cloudCalls: 0,
                escalatedCalls: 0,
                localInputTokens: 700,
                localOutputTokens: 0,
                cloudInputTokens: 0,
                cloudOutputTokens: 0,
                savedUsd: 1,
                cloudSpentUsd: 0,
              },
            },
          },
        },
      }),
      "utf8",
    );

    const ledger = createSavingsLedger({
      stateFilePath: escapedPath,
      now: () => Date.UTC(2026, 11, 10),
      logger: silentLogger(),
    });
    await ledger.load();
    expect(ledger.getSnapshot("2026-12").total_local_calls).toBe(0);

    await expect(
      ledger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: 100,
        outputTokens: 50,
      }),
    ).rejects.toThrow(/symlink/i);

    // Directory target at stateFilePath must also be rejected cleanly.
    const dirAsFile = path.join(dir, "dir-as-ledger.json");
    await mkdir(dirAsFile, { recursive: true });
    const dirLedger = createSavingsLedger({
      stateFilePath: dirAsFile,
      logger: silentLogger(),
    });
    await expect(
      dirLedger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: 100,
        outputTokens: 50,
      }),
    ).rejects.toThrow(/regular file/i);

    // P2-5: Ancestor symlink 2+ levels above stateFilePath must also be rejected.
    const nestedOutside = path.join(outsideDir, "nested", "deep");
    await mkdir(nestedOutside, { recursive: true });
    const deepEscapedPath = path.join(
      symlinkDir,
      "nested",
      "deep",
      "savings-ledger.json",
    );
    const deepEscapedLedger = createSavingsLedger({
      stateFilePath: deepEscapedPath,
      logger: silentLogger(),
    });
    await expect(
      deepEscapedLedger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: 100,
        outputTokens: 50,
      }),
    ).rejects.toThrow(/symlink/i);

    // P2-5: On macOS, canonical OS root symlink (/tmp -> /private/tmp) must NOT cause false rejection.
    if (process.platform === "darwin") {
      const macTmpDir = await mkdtemp("/tmp/linger-hr-mactmp-");
      tempDirs.push(macTmpDir);
      const macTmpLedgerPath = path.join(macTmpDir, "savings-ledger.json");
      const macTmpLedger = createSavingsLedger({
        stateFilePath: macTmpLedgerPath,
        now: () => Date.UTC(2026, 11, 10),
        logger: silentLogger(),
      });
      await macTmpLedger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: 500,
        outputTokens: 100,
      });
      const macReloaded = createSavingsLedger({
        stateFilePath: macTmpLedgerPath,
        now: () => Date.UTC(2026, 11, 10),
        logger: silentLogger(),
      });
      await macReloaded.load();
      expect(macReloaded.getSnapshot("2026-12").total_saved_tokens).toBe(600);
    }
  });

  it("validates record() inputs before pruning months and clamps computeTokenCostUsd overflow to MAX_SAFE_LEDGER_USD (P2-7 & P3)", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "pre-validate.json");
    const ledger = createSavingsLedger({
      stateFilePath,
      maxRetainedMonths: 2,
      logger: silentLogger(),
    });

    await ledger.record({
      taskKind: "interactive_chat",
      executedOn: "local",
      inputTokens: 100,
      outputTokens: 50,
      timestamp: Date.UTC(2026, 0, 15),
    });
    await ledger.record({
      taskKind: "interactive_chat",
      executedOn: "local",
      inputTokens: 200,
      outputTokens: 50,
      timestamp: Date.UTC(2026, 1, 15),
    });

    // Invalid referenceCloudModelId on month 3 must reject WITHOUT pruning month 1 (2026-01).
    await expect(
      ledger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: 300,
        outputTokens: 50,
        referenceCloudModelId: "__proto__",
        timestamp: Date.UTC(2026, 2, 15),
      }),
    ).rejects.toThrow(/referenceCloudModelId/i);
    expect(ledger.getSnapshot("2026-01").total_saved_tokens).toBe(150);
    expect(ledger.getSnapshot("2026-02").total_saved_tokens).toBe(250);
    expect(ledger.getSnapshot("2026-03").total_saved_tokens).toBe(0);

    const persisted = await readFile(stateFilePath, "utf8");
    for (const inputTokens of [1.9, -0, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        ledger.record({
          taskKind: "interactive_chat",
          executedOn: "local",
          inputTokens,
          outputTokens: 1,
          timestamp: Date.UTC(2026, 2, 15),
        }),
      ).rejects.toThrow(/non-negative/u);
      expect(ledger.getSnapshot("2026-01").total_saved_tokens).toBe(150);
      expect(ledger.getSnapshot("2026-03").total_local_calls).toBe(0);
      expect(await readFile(stateFilePath, "utf8")).toBe(persisted);
    }

    // P3: Finite multiplication overflowing to +Infinity must clamp to MAX_SAFE_LEDGER_USD (not 0 or Infinity).
    const overflowCost = computeTokenCostUsd(
      { inputTokens: 1e15, outputTokens: 0 },
      {
        modelId: "overflow-test",
        displayName: "Overflow Test",
        inputUsdPerMillion: 1e305,
        outputUsdPerMillion: 0,
      },
    );
    expect(overflowCost).toBe(MAX_SAFE_LEDGER_USD);
  });

  it("prevents Infinity/NaN overflow, validates persisted updatedAt, and rejects out-of-range years in monthKeyFromTimestamp", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "overflow.json");

    // Extreme finite rate must never overflow computeTokenCostUsd to Infinity.
    const cost = computeTokenCostUsd(
      { inputTokens: 1e15, outputTokens: 0 },
      {
        modelId: "extreme",
        displayName: "Extreme",
        inputUsdPerMillion: 1e295,
        outputUsdPerMillion: 0,
      },
    );
    expect(Number.isFinite(cost)).toBe(true);

    // Out-of-range years must throw instead of emitting non-YYYY-MM keys.
    expect(() => monthKeyFromTimestamp(Date.UTC(10000, 0, 1))).toThrow();
    expect(() => monthKeyFromTimestamp(Date.UTC(-500, 0, 1))).toThrow();

    // Crafted JSON with huge numbers and injected updatedAt must load bounded & finite.
    await writeFile(
      stateFilePath,
      JSON.stringify({
        version: 1,
        defaultReferenceModelId: "claude-sonnet-4-5",
        months: {
          "2026-12": {
            updatedAt: "Bearer sk-leak-999\r\n<script>alert(1)</script>",
            tasks: {
              interactive_chat: {
                localCalls: 1e308,
                cloudCalls: 1,
                escalatedCalls: 0,
                localInputTokens: 1e308,
                localOutputTokens: 1e308,
                cloudInputTokens: 100,
                cloudOutputTokens: 50,
                savedUsd: 1e305,
                cloudSpentUsd: 1e305,
              },
            },
          },
        },
      }),
      "utf8",
    );

    const fixedNow = Date.UTC(2026, 11, 15, 0, 0, 0);
    const ledger = createSavingsLedger({
      stateFilePath,
      now: () => fixedNow,
      logger: silentLogger(),
    });
    await ledger.load();
    const snap = ledger.getSnapshot("2026-12");

    expect(Number.isFinite(snap.month_saved_usd)).toBe(true);
    expect(Number.isFinite(snap.month_cloud_spent_usd)).toBe(true);
    expect(Number.isFinite(snap.total_saved_tokens)).toBe(true);
    expect(Number.isSafeInteger(snap.total_saved_tokens)).toBe(true);
    expect(Number.isFinite(snap.local_offload_ratio_pct)).toBe(true);
    expect(snap.updated_at).toBe(new Date(fixedNow).toISOString());
    expect(snap.updated_at).not.toContain("sk-leak-999");
  });

  it("quarantines corrupt ledger files instead of silently overwriting them and redacts host paths in warnings", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "corrupt-ledger.json");
    const corruptPayload = "{truncated-corrupt-json-payload";
    await writeFile(stateFilePath, corruptPayload, "utf8");

    const logLines: string[] = [];
    const ledger = createSavingsLedger({
      stateFilePath,
      now: () => Date.UTC(2026, 11, 20, 0, 0, 0),
      logger: createJsonLogger({
        service: "test",
        level: "warn",
        write: (line) => logLines.push(line),
      }),
    });

    await ledger.load();
    expect(
      logLines.some((line) => line.includes("savings_ledger.load_failed")),
    ).toBe(true);
    // Log output must never leak the raw host directory path.
    expect(logLines.join("\n")).not.toContain(dir);

    // Subsequent record succeeds and writes valid JSON to stateFilePath.
    await ledger.record({
      taskKind: "title_generation",
      executedOn: "local",
      inputTokens: 1000,
      outputTokens: 200,
    });

    const files = await readdir(dir);
    const quarantineFile = files.find((name) => name.includes(".corrupt."));
    expect(quarantineFile).toBeDefined();
    const preserved = await readFile(path.join(dir, quarantineFile!), "utf8");
    expect(preserved).toBe(corruptPayload);
  });
});

describe("hybrid-router hardening (HTTP routes security, headers & status codes)", () => {
  it("sets Cache-Control: no-store on all responses and returns 500 with redacted message on ledger persist failure", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "linked-ledger.json");
    await symlink(path.join(dir, "victim.json"), stateFilePath);

    const ledger = createSavingsLedger({
      stateFilePath,
      logger: silentLogger(),
    });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    const overviewRes = await app.request(
      "/internal/v1/hybrid-router/overview",
    );
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.headers.get("cache-control")).toBe("no-store");

    const notFoundRes = await app.request("/internal/v1/hybrid-router/missing");
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers.get("cache-control")).toBe("no-store");
    const notFoundJson = (await notFoundRes.json()) as {
      error: { code: string };
    };
    expect(notFoundJson.error.code).toBe("not_found");

    // Valid model_id "gpt-5" failing on disk persistence must return 500 (not 400 invalid_reference_model) and never leak paths.
    const persistFailRes = await app.request(
      "/internal/v1/hybrid-router/savings/reference-model",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model_id: "gpt-5" }),
      },
    );
    expect(persistFailRes.status).toBe(500);
    expect(persistFailRes.headers.get("cache-control")).toBe("no-store");
    const persistFailBody = await persistFailRes.text();
    expect(persistFailBody).not.toContain(dir);
  });

  it("strictly validates queue model/key, computer_id query, and wraps unhandled route throws in sanitized JSON 500", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    let pauseCalled = false;
    let cancelCalled = false;
    let queueHealthCalled = false;

    const app = createHybridRouterApp({
      ledger,
      runtimeBridge,
      getModelQueueHealth: () => {
        queueHealthCalled = true;
        throw new Error(
          "Queue failure at /Users/alice/secret-host/queue.ts with Bearer super-secret-key-999",
        );
      },
      modelQueueControls: {
        pause: () => {
          pauseCalled = true;
          return true;
        },
        resume: () => true,
        cancel: () => {
          cancelCalled = true;
          return true;
        },
      },
    });

    // Non-string or whitespace-only model must be rejected (400) rather than silently pausing the entire runtime.
    const badModelPause = await app.request(
      "/internal/v1/hybrid-router/companion-health/queue/pause",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          computer_id: "comp-1",
          runtime_type: "codex",
          model: 12345,
        }),
      },
    );
    expect(badModelPause.status).toBe(400);
    expect(pauseCalled).toBe(false);

    const blankModelPause = await app.request(
      "/internal/v1/hybrid-router/companion-health/queue/pause",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          computer_id: "comp-1",
          runtime_type: "codex",
          model: "   ",
        }),
      },
    );
    expect(blankModelPause.status).toBe(400);
    expect(blankModelPause.headers.get("cache-control")).toBe("no-store");
    expect(pauseCalled).toBe(false);

    // Prototype pollution key on queue cancel must be rejected (400).
    const protoCancel = await app.request(
      "/internal/v1/hybrid-router/companion-health/queue/cancel",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          computer_id: "comp-1",
          runtime_type: "codex",
          key: "__proto__",
        }),
      },
    );
    expect(protoCancel.status).toBe(400);
    expect(cancelCalled).toBe(false);

    // Explicitly supplied invalid computer_id must return 400 instead of silently querying all computers.
    const badFilter = await app.request(
      "/internal/v1/hybrid-router/companion-health?computer_id=__proto__",
    );
    expect(badFilter.status).toBe(400);
    expect(queueHealthCalled).toBe(false);

    // Unhandled exception inside companion-health seam must return sanitized JSON 500 with no-store.
    const seamCrash = await app.request(
      "/internal/v1/hybrid-router/companion-health?computer_id=comp-1",
    );
    expect(seamCrash.status).toBe(500);
    expect(seamCrash.headers.get("cache-control")).toBe("no-store");
    const crashJson = (await seamCrash.json()) as {
      error: { code: string; message: string };
    };
    expect(crashJson.error.code).toBeTruthy();
    expect(crashJson.error.message).not.toContain("/Users/alice");
    expect(crashJson.error.message).not.toContain("super-secret-key-999");
  });

  it("closes hybrid-router classification, provider passthrough, ledger validation, and host path redaction gaps (#2618)", async () => {
    // 1. Remote cloud model names under local-looking prefixes must classify as cloud.
    expect(
      classifyExecutionTargetHardened("pi", "localmodels/custom:openai"),
    ).toBe("cloud");
    expect(
      classifyExecutionTargetHardened("pi", "omlx/deepseek/deepseek-chat"),
    ).toBe("cloud");
    expect(
      classifyExecutionTargetHardened("pi", "localmodels-lib-openai/gpt-4o"),
    ).toBe("cloud");

    // 2. SavingsLedger.record must reject negative tokens and non-boolean escalatedFromLocal.
    const fixedNow = Date.UTC(2026, 11, 27, 12, 0, 0);
    const ledger = createSavingsLedger({
      logger: silentLogger(),
      now: () => fixedNow,
    });
    await expect(
      ledger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: -500,
        outputTokens: -100,
        timestamp: fixedNow,
      }),
    ).rejects.toThrow(/non-negative/i);
    await expect(
      ledger.record({
        taskKind: "interactive_chat",
        executedOn: "cloud",
        inputTokens: 100,
        outputTokens: 50,
        escalatedFromLocal: "false" as unknown as boolean,
        timestamp: fixedNow,
      }),
    ).rejects.toThrow(/escalatedFromLocal/i);
    expect(ledger.getSnapshot("2026-12").total_local_calls).toBe(0);
    expect(ledger.getSnapshot("2026-12").total_cloud_calls).toBe(0);
    expect(ledger.getSnapshot("2026-12").total_escalated_calls).toBe(0);

    // 3. HybridRouterRuntimeBridge.recordRunOperationUsage must forward raw.provider.
    const bridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => fixedNow,
    });
    bridge.recordRunOperationUsage({
      runtimeType: "pi",
      runKind: "chat",
      usage: [
        {
          provider: "openai",
          model: "localmodels/custom:openai",
          input: 400,
          output: 100,
        },
        {
          provider: "openai",
          model: "omlx/qwen3-8b",
          input: 300,
          output: 50,
        },
      ],
    });
    await bridge.flush();
    const snap = ledger.getSnapshot("2026-12");
    expect(snap.total_local_calls).toBe(0);
    expect(snap.total_cloud_calls).toBe(2);

    // 4. redactHostPathsAndStacks must redact colon-prefixed and case-insensitive POSIX host paths.
    const colonPrefixed = redactHostPathsAndStacks(
      "EACCES:/Users/alice/secret.json",
    );
    expect(colonPrefixed).not.toContain("/Users/alice");
    expect(colonPrefixed).toContain("[Redacted path]");

    const lowercaseUsers = redactHostPathsAndStacks(
      "failed reading /users/alice/secret.json",
    );
    expect(lowercaseUsers).not.toContain("/users/alice");
    expect(lowercaseUsers).toContain("[Redacted path]");
  });
});
