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

    // Non-string model must be rejected (400) rather than silently pausing the entire runtime.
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
});
