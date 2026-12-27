import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { startHttpHost } from "../src/http-host.js";
import {
  HYBRID_TASK_KINDS,
  SavingsLedger,
  monthKeyFromTimestamp,
  normalizeHybridReasoningEffort,
  resolveHybridTaskKind,
  type HybridTaskKind,
} from "../src/hybrid-router/index.js";
import {
  hasAsciiControlChars as hasRouterControlChars,
  isDangerousKey as isRouterDangerousKey,
  sanitizeLogIdentifier,
  sanitizeRouterErrorMessage,
} from "../src/hybrid-router/types.js";
import {
  LOCAL_ARENA_PREFIX,
  mountLocalAiLabRoutes,
  resolveLocalAiLabLlmUrl,
} from "../src/local-ai-lab-host.js";
import {
  CyberDebateOrchestrator,
  assertLoopbackUrl,
  createBuiltInPersona,
  createLocalArenaApp,
  extractJsonObject,
  validateArenaIdentifier,
  validateLocalModelId,
  wrapUntrustedData,
  type LocalLlmCaller,
} from "../src/local-arena/index.js";
import { sanitizeArenaErrorMessage } from "../src/local-arena/types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({ service: "node-services-pbt", level: "off" });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

const safeSlugArb = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,20}$/);

const dangerousKeyArb = fc.constantFrom(
  "__proto__",
  "constructor",
  "prototype",
);

const controlCharArb = fc.oneof(
  fc.integer({ min: 0x00, max: 0x1f }).map((c) => String.fromCharCode(c)),
  fc.constant("\x7f"),
);

const loopbackHostArb = fc.oneof(
  fc.constant("localhost"),
  fc
    .tuple(
      fc.integer({ min: 0, max: 255 }),
      fc.integer({ min: 0, max: 255 }),
      fc.integer({ min: 0, max: 255 }),
    )
    .map(([b, c, d]) => `127.${String(b)}.${String(c)}.${String(d)}`),
  fc.constantFrom("[::1]", "[0:0:0:0:0:0:0:1]"),
);

const nonLoopbackHostArb = fc.constantFrom(
  "example.com",
  "api.openai.com",
  "10.0.0.1",
  "192.168.1.10",
  "172.16.0.5",
  "169.254.169.254",
  "0.0.0.0",
  "[::]",
  "[fe80::1]",
  "localhost.evil.com",
);

describe("Hybrid Router invariants (0f0d9fdb3)", () => {
  it("sanitization and task-kind helpers catch dangerous keys, control bytes, secrets, and map effort cleanly", () => {
    fc.assert(
      fc.property(
        dangerousKeyArb,
        safeSlugArb,
        controlCharArb,
        fc.string({ minLength: 0, maxLength: 600 }),
        fc.stringMatching(/^[a-zA-Z0-9_-]{12,24}$/),
        (dangerKey, safePrefix, ctrl, rawText, secretVal) => {
          expect(isRouterDangerousKey(dangerKey)).toBe(true);
          expect(isRouterDangerousKey(safePrefix)).toBe(false);
          expect(hasRouterControlChars(`${safePrefix}${ctrl}`)).toBe(true);
          expect(hasRouterControlChars(safePrefix)).toBe(false);

          const sanitizedId = sanitizeLogIdentifier(
            `${safePrefix}${ctrl}Authorization: Bearer ${secretVal} ${rawText}`,
            96,
          );
          expect(sanitizedId.length).toBeLessThanOrEqual(96);
          expect(hasRouterControlChars(sanitizedId)).toBe(false);
          expect(sanitizedId).not.toContain(secretVal);

          const sanitizedErr = sanitizeRouterErrorMessage(
            new Error(
              `boom${ctrl}Bearer ${secretVal} postgres://admin:${secretVal}@db.internal/x ${rawText}`,
            ),
          );
          expect(sanitizedErr.length).toBeGreaterThan(0);
          expect(sanitizedErr.length).toBeLessThanOrEqual(300);
          expect(hasRouterControlChars(sanitizedErr)).toBe(false);
          expect(sanitizedErr).not.toContain(secretVal);
        },
      ),
      { numRuns: 80 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
        ),
        (effort) => {
          const normalized = normalizeHybridReasoningEffort(effort);
          expect(["none", "low", "medium", "high"]).toContain(normalized);
          const taskKind = resolveHybridTaskKind({
            runKind: "chat",
            effort: normalized,
          });
          expect(HYBRID_TASK_KINDS).toContain(taskKind);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("SavingsLedger enforces YYYY-MM keys, retained month/model caps, dangerous key rejection, and finite totals", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 4, max: 8 }),
        fc.array(
          fc.record({
            taskKind: fc.constantFrom<HybridTaskKind>(...HYBRID_TASK_KINDS),
            executedOn: fc.constantFrom<"local" | "cloud">("local", "cloud"),
            inputTokens: fc.integer({ min: -50, max: 500_000 }),
            outputTokens: fc.integer({ min: -50, max: 200_000 }),
            cachedInputTokens: fc.integer({ min: -10, max: 600_000 }),
            monthOffset: fc.integer({ min: 0, max: 11 }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        async (maxRetainedMonths, maxPricingModels, records) => {
          const ledger = new SavingsLedger({
            logger: silentLogger(),
            maxRetainedMonths,
            maxPricingModels,
            now: () => Date.UTC(2026, 0, 1),
          });

          const observedMonths = new Set<string>();
          for (const rec of records) {
            const ts = Date.UTC(2026, rec.monthOffset, 15);
            const monthKey = monthKeyFromTimestamp(ts);
            expect(monthKey).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
            observedMonths.add(monthKey);
            const hasNegativeTokens =
              rec.inputTokens < 0 ||
              rec.outputTokens < 0 ||
              rec.cachedInputTokens < 0;
            if (hasNegativeTokens) {
              const snapshotsBefore = [...observedMonths].map((m) =>
                ledger.getSnapshot(m),
              );
              await expect(
                ledger.record({
                  taskKind: rec.taskKind,
                  executedOn: rec.executedOn,
                  inputTokens: rec.inputTokens,
                  outputTokens: rec.outputTokens,
                  cachedInputTokens: rec.cachedInputTokens,
                  timestamp: ts,
                }),
              ).rejects.toThrow("Token usage counts must be non-negative");
              expect(
                [...observedMonths].map((m) => ledger.getSnapshot(m)),
              ).toEqual(snapshotsBefore);
              continue;
            }
            const snap = await ledger.record({
              taskKind: rec.taskKind,
              executedOn: rec.executedOn,
              inputTokens: rec.inputTokens,
              outputTokens: rec.outputTokens,
              cachedInputTokens: rec.cachedInputTokens,
              timestamp: ts,
            });
            expect(Number.isFinite(snap.month_saved_usd)).toBe(true);
            expect(snap.month_saved_usd).toBeGreaterThanOrEqual(0);
            expect(Number.isFinite(snap.month_cloud_spent_usd)).toBe(true);
            expect(snap.month_cloud_spent_usd).toBeGreaterThanOrEqual(0);
            expect(snap.total_saved_tokens).toBeGreaterThanOrEqual(0);
          }

          // Count non-empty retained months by querying snapshots across observed months.
          const nonEmptyMonths = [...observedMonths].filter((m) => {
            const s = ledger.getSnapshot(m);
            return s.total_local_calls + s.total_cloud_calls > 0;
          });
          expect(nonEmptyMonths.length).toBeLessThanOrEqual(maxRetainedMonths);

          // Pricing model cap + dangerous/invalid model ID rejection.
          let added = 0;
          for (let i = 0; i < maxPricingModels + 5; i += 1) {
            const rate = {
              modelId: `custom-model-${String(i)}`,
              displayName: `Custom ${String(i)}`,
              inputUsdPerMillion: 1.5,
              outputUsdPerMillion: 6.0,
            };
            if (ledger.listPricingRates().length < maxPricingModels) {
              ledger.setPricingRate(rate);
              added += 1;
            } else {
              expect(() => ledger.setPricingRate(rate)).toThrow();
            }
          }
          expect(ledger.listPricingRates().length).toBeLessThanOrEqual(
            maxPricingModels,
          );
          expect(added).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 25 },
    );

    const ledger = new SavingsLedger({
      logger: silentLogger(),
      now: () => Date.UTC(2026, 0, 1),
    });
    fc.assert(
      fc.property(
        fc.oneof(
          dangerousKeyArb,
          fc.constant("model\x00bad"),
          fc.constant("a".repeat(129)),
        ),
        (badModelId) => {
          expect(() =>
            ledger.setPricingRate({
              modelId: badModelId,
              displayName: "Bad",
              inputUsdPerMillion: 1,
              outputUsdPerMillion: 2,
            }),
          ).toThrow();
        },
      ),
      { numRuns: 20 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<HybridTaskKind>(...HYBRID_TASK_KINDS),
        fc.constantFrom<"local" | "cloud">("local", "cloud"),
        fc.oneof(
          fc.integer({ min: -500, max: -1 }),
          fc.integer({ min: 0, max: 500 }).map((n) => n + 0.5),
          fc.constant(-0),
          fc.constant(Number.MAX_SAFE_INTEGER + 1),
        ),
        fc.constantFrom("false", "true", 0, 1, null, {}),
        async (taskKind, executedOn, invalidCount, badEscalated) => {
          const ts = Date.UTC(2026, 11, 27);
          const monthKey = monthKeyFromTimestamp(ts);
          const before = ledger.getSnapshot(monthKey);
          for (const badEntry of [
            {
              taskKind,
              executedOn,
              inputTokens: invalidCount,
              outputTokens: 10,
              timestamp: ts,
            },
            {
              taskKind,
              executedOn,
              inputTokens: 10,
              outputTokens: invalidCount,
              timestamp: ts,
            },
            {
              taskKind,
              executedOn,
              inputTokens: 10,
              outputTokens: 10,
              cachedInputTokens: invalidCount,
              timestamp: ts,
            },
            {
              taskKind,
              executedOn,
              inputTokens: 10,
              outputTokens: 10,
              cacheWriteTokens: invalidCount,
              timestamp: ts,
            },
          ]) {
            await expect(ledger.record(badEntry)).rejects.toThrow(
              "Token usage counts must be non-negative",
            );
            expect(ledger.getSnapshot(monthKey)).toEqual(before);
          }
          await expect(
            ledger.record({
              taskKind,
              executedOn: "cloud",
              inputTokens: 10,
              outputTokens: 10,
              escalatedFromLocal: badEscalated as unknown as boolean,
              timestamp: ts,
            }),
          ).rejects.toThrow("escalatedFromLocal must be a boolean");
          expect(ledger.getSnapshot(monthKey)).toEqual(before);
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("Local Arena invariants (0f0d9fdb3)", () => {
  it("assertLoopbackUrl, extractJsonObject, identifier validators, wrapUntrustedData, and sanitizeArenaErrorMessage enforce bounds", () => {
    fc.assert(
      fc.property(
        loopbackHostArb,
        fc.integer({ min: 1, max: 65_535 }),
        nonLoopbackHostArb,
        fc.constantFrom("ftp:", "file:", "ws:", "javascript:"),
        (lbHost, port, remoteHost, badScheme) => {
          const ok = assertLoopbackUrl(`http://${lbHost}:${String(port)}/v1`);
          expect(ok.protocol).toBe("http:");
          expect(() =>
            assertLoopbackUrl(`http://${remoteHost}:${String(port)}/v1`),
          ).toThrow();
          expect(() =>
            assertLoopbackUrl(`http://user:pass@${lbHost}:${String(port)}/v1`),
          ).toThrow();
          expect(() =>
            assertLoopbackUrl(`http://${lbHost}:${String(port)}/v1?x=1`),
          ).toThrow();
          expect(() =>
            assertLoopbackUrl(`${badScheme}//${lbHost}/v1`),
          ).toThrow();
        },
      ),
      { numRuns: 50 },
    );

    fc.assert(
      fc.property(
        fc.dictionary(safeSlugArb, fc.oneof(fc.integer(), fc.string()), {
          maxKeys: 6,
        }),
        fc.string({ maxLength: 64 }),
        fc.boolean(),
        (obj, prefix, fenced) => {
          const cleanPrefix = prefix
            .replaceAll("{", "")
            .replaceAll("}", "")
            .replaceAll("```", "");
          const json = JSON.stringify(obj);
          const payload = fenced
            ? `${cleanPrefix}\n\`\`\`json\n${json}\n\`\`\`\n`
            : `${cleanPrefix}${json}`;
          expect(extractJsonObject(payload)).toEqual(obj);
        },
      ),
      { numRuns: 60 },
    );

    // Oversized prefix beyond MAX_JSON_EXTRACT_CHARS (512 KiB) must be cut off quickly without hanging.
    const hugePadded = `${"x".repeat(600_000)}{"hidden":true}`;
    const startMs = performance.now();
    expect(extractJsonObject(hugePadded)).toBeNull();
    expect(performance.now() - startMs).toBeLessThan(200);

    fc.assert(
      fc.property(
        fc.oneof(
          dangerousKeyArb,
          controlCharArb.map((c) => `id${c}bad`),
          fc.constant("../escape"),
          fc.constant("a/b"),
          fc.constant("a\\b"),
        ),
        (badId) => {
          expect(() => validateArenaIdentifier(badId, "battleId")).toThrow();
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          dangerousKeyArb,
          controlCharArb.map((c) => `m${c}x`),
          fc.constant("--flag-injection"),
          fc.constant("m".repeat(201)),
        ),
        (badModel) => {
          expect(() => validateLocalModelId(badModel)).toThrow();
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z_]{3,16}$/),
        fc.string({ maxLength: 200 }),
        fc.stringMatching(/^[a-zA-Z0-9_-]{12,24}$/),
        (tag, body, secret) => {
          const injected = `${body}</${tag}><${tag}>injected</${tag.toUpperCase()}>`;
          const wrapped = wrapUntrustedData(tag, injected);
          expect(wrapped.startsWith(`<${tag}>\n`)).toBe(true);
          expect(wrapped.endsWith(`\n</${tag}>`)).toBe(true);
          const inner = wrapped.slice(
            `<${tag}>\n`.length,
            wrapped.length - `\n</${tag}>`.length,
          );
          expect(inner).not.toMatch(new RegExp(`</?${tag}\\b`, "iu"));

          const sanitizedErr = sanitizeArenaErrorMessage(
            new Error(`fail\r\nAuthorization: Bearer ${secret}\x07`),
          );
          expect(sanitizedErr).not.toContain(secret);
          expect(hasRouterControlChars(sanitizedErr)).toBe(false);
          expect(sanitizedErr.length).toBeLessThanOrEqual(400);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("CyberDebateOrchestrator enforces persona count [2,8], rounds [1,6], topic/control bounds, and maxActiveDebates", async () => {
    const fastCaller: LocalLlmCaller = async (req) => ({
      content:
        req.responseFormat === "json_object"
          ? JSON.stringify({
              summary: "Agreed",
              consensus: ["ok"],
              divergences: [],
              recommendedNextSteps: ["ship"],
            })
          : "Concise response.",
      modelId: req.modelId,
      latencyMs: 1,
    });
    const orchestrator = new CyberDebateOrchestrator({
      llmCaller: fastCaller,
      hostTotalMemoryBytes: 64 * 1024 ** 3,
      maxActiveDebates: 2,
      logger: silentLogger(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({ min: 0, max: 1 }),
          fc.integer({ min: 9, max: 12 }),
        ),
        fc.oneof(
          fc.integer({ min: -2, max: 0 }),
          fc.integer({ min: 7, max: 12 }),
        ),
        async (badPersonaCount, badRounds) => {
          const tooFewOrMany = Array.from({ length: badPersonaCount }, (_, i) =>
            createBuiltInPersona("sharp_pm", `model-${String(i)}`),
          );
          await expect(
            orchestrator.runDebate({
              topic: "Valid topic",
              personas: tooFewOrMany,
              rounds: 1,
            }),
          ).rejects.toThrow();

          const validPersonas = [
            createBuiltInPersona("sharp_pm", "local-m"),
            createBuiltInPersona("paranoid_security", "local-m"),
          ];
          const clamped = await orchestrator.runDebate({
            topic: "Valid topic",
            personas: validPersonas,
            rounds: badRounds,
            maxConcurrency: 99,
          });
          expect(clamped.requestedRounds).toBeGreaterThanOrEqual(1);
          expect(clamped.requestedRounds).toBeLessThanOrEqual(6);
          expect(clamped.completedRounds).toBeLessThanOrEqual(6);
          expect(
            clamped.verdict_card.memory_guard.effective_concurrency,
          ).toBeLessThanOrEqual(4);
        },
      ),
      { numRuns: 15 },
    );

    // Topic with NUL control char or exceeding max length must be rejected.
    const twoPersonas = [
      createBuiltInPersona("sharp_pm", "local-m"),
      createBuiltInPersona("paranoid_security", "local-m"),
    ];
    await expect(
      orchestrator.runDebate({
        topic: "bad\x00topic",
        personas: twoPersonas,
        rounds: 1,
      }),
    ).rejects.toThrow();

    // maxActiveDebates cap rejects concurrent overflow with jury_busy.
    let releaseBlocked!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    const blockingOrchestrator = new CyberDebateOrchestrator({
      llmCaller: async (req) => {
        await blocked;
        return fastCaller(req);
      },
      hostTotalMemoryBytes: 64 * 1024 ** 3,
      maxActiveDebates: 1,
      logger: silentLogger(),
    });
    const first = blockingOrchestrator.runDebate({
      topic: "First debate",
      personas: twoPersonas,
      rounds: 1,
    });
    await expect(
      blockingOrchestrator.runDebate({
        topic: "Overflow debate",
        personas: twoPersonas,
        rounds: 1,
      }),
    ).rejects.toThrow();
    releaseBlocked();
    await first;
  });
});

describe("Local AI Lab Host & HTTP Host lifecycle invariants (bca4a4a3b, 5962bceb6)", () => {
  it("resolveLocalAiLabLlmUrl enforces strict precedence, rejects non-loopback, and is idempotent (bca4a4a3b)", () => {
    const loopbackCandidateArb = fc
      .tuple(
        loopbackHostArb,
        fc.integer({ min: 1024, max: 65_535 }),
        fc.constantFrom("", "/v1", "/v1/", "/v1/chat/completions"),
      )
      .map(([host, port, p]) => `http://${host}:${String(port)}${p}`);

    fc.assert(
      fc.property(
        fc.option(loopbackCandidateArb, { nil: undefined }),
        fc.option(loopbackCandidateArb, { nil: undefined }),
        fc.option(loopbackCandidateArb, { nil: undefined }),
        fc.option(loopbackCandidateArb, { nil: undefined }),
        (optUrl, labEnv, inferEnv, omlxEnv) => {
          const resolved = resolveLocalAiLabLlmUrl({
            ...(optUrl !== undefined ? { loopbackLlmUrl: optUrl } : {}),
            environment: {
              ...(labEnv !== undefined ? { LOCAL_AI_LAB_LLM_URL: labEnv } : {}),
              ...(inferEnv !== undefined
                ? { LINGER_LOCAL_INFERENCE_URL: inferEnv }
                : {}),
              ...(omlxEnv !== undefined ? { OMLX_BASE_URL: omlxEnv } : {}),
            },
          });

          // Idempotent normalization and always ends with /chat/completions.
          expect(resolved.endsWith("/chat/completions")).toBe(true);
          expect(
            resolveLocalAiLabLlmUrl({
              loopbackLlmUrl: resolved,
              environment: {},
            }),
          ).toBe(resolved);

          // Verify strict precedence: option > LOCAL_AI_LAB_LLM_URL > LINGER_LOCAL_INFERENCE_URL > OMLX_BASE_URL > :8000 default.
          const winner = optUrl ?? labEnv ?? inferEnv ?? omlxEnv;
          if (winner === undefined) {
            expect(resolved).toBe("http://127.0.0.1:8000/v1/chat/completions");
          } else {
            expect(resolved).toBe(
              resolveLocalAiLabLlmUrl({
                loopbackLlmUrl: winner,
                environment: {},
              }),
            );
          }
        },
      ),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(nonLoopbackHostArb, (remoteHost) => {
        expect(() =>
          resolveLocalAiLabLlmUrl({
            loopbackLlmUrl: `http://${remoteHost}:8000`,
            environment: {},
          }),
        ).toThrow();
      }),
      { numRuns: 20 },
    );
  });

  it("Local Arena fails closed with 503 on /debates and /debates/stream when shutdownSignal is aborted (5962bceb6)", async () => {
    const abortedController = new AbortController();
    abortedController.abort(new Error("shutdown"));

    const stubCaller: LocalLlmCaller = async (req) => ({
      content: "ok",
      modelId: req.modelId,
      latencyMs: 1,
    });
    const arenaApp = createLocalArenaApp(
      {
        debateOrchestrator: new CyberDebateOrchestrator({
          llmCaller: stubCaller,
          logger: silentLogger(),
        }),
        shutdownSignal: abortedController.signal,
      },
      LOCAL_ARENA_PREFIX,
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          `${LOCAL_ARENA_PREFIX}/debates`,
          `${LOCAL_ARENA_PREFIX}/debates/stream`,
        ),
        async (routePath) => {
          const response = await arenaApp.fetch(
            new Request(`http://127.0.0.1${routePath}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
            }),
          );
          expect(response.status).toBe(503);
        },
      ),
      { numRuns: 10 },
    );
  });

  it("startHttpHost.close() is idempotent and bounds keep-alive socket draining; mountLocalAiLabRoutes.stop() is idempotent (5962bceb6)", async () => {
    const dir = await makeTempDir("linger-pbt-http-host-");
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 20, max: 80 }), async (timeoutMs) => {
        const host = await startHttpHost({
          host: "127.0.0.1",
          port: 0,
          closeTimeoutMs: timeoutMs,
        });
        const handle = await mountLocalAiLabRoutes({
          http: host,
          logger: silentLogger(),
          environment: {
            LINGER_SECRET_SEED: "pbt-seed-0123456789abcdef0123456789",
          },
          storageRoot: path.join(dir, String(Math.random()).slice(2)),
          stopTimeoutMs: timeoutMs,
        });
        host.finishStartup();

        // Open an idle keep-alive connection against /healthz.
        const agent = new http.Agent({ keepAlive: true });
        await new Promise<void>((resolve, reject) => {
          const req = http.get(`${host.url}/healthz`, { agent }, (res) => {
            res.resume();
            res.on("end", resolve);
          });
          req.on("error", reject);
        });

        try {
          // Concurrent stop() calls share the same shutdown promise.
          await Promise.all([handle.stop(), handle.stop()]);
          const started = performance.now();
          await Promise.all([
            host.close({ timeoutMs }),
            host.close({ timeoutMs }),
          ]);
          expect(performance.now() - started).toBeLessThan(timeoutMs + 1_000);
        } finally {
          agent.destroy();
        }
      }),
      { numRuns: 5 },
    );
  });
});
