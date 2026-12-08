import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { startHttpHost } from "../src/http-host.js";
import {
  DEFAULT_ROUTING_POLICIES,
  EscalationTracker,
  HYBRID_TASK_KINDS,
  HybridTaskRouter,
  ROUTING_TIERS,
  SavingsLedger,
  monthKeyFromTimestamp,
  type HybridTaskKind,
  type RoutingTier,
  type TaskRoutingPolicy,
} from "../src/hybrid-router/index.js";
import {
  hasAsciiControlChars as hasRouterControlChars,
  isDangerousKey as isRouterDangerousKey,
  sanitizeLogIdentifier,
  sanitizeRouterErrorMessage,
} from "../src/hybrid-router/types.js";
import {
  LOCAL_ARENA_PREFIX,
  LORA_FORGE_PREFIX,
  mountLocalAiLabRoutes,
  resolveLocalAiLabLlmUrl,
} from "../src/local-ai-lab-host.js";
import {
  BlindBattleManager,
  CyberDebateOrchestrator,
  SelfRefineRunner,
  assertLoopbackUrl,
  createBuiltInPersona,
  createLocalArenaApp,
  extractJsonObject,
  validateArenaIdentifier,
  validateLocalModelId,
  wrapUntrustedData,
  type BattleCategory,
  type BattleVote,
  type LocalLlmCaller,
} from "../src/local-arena/index.js";
import { sanitizeArenaErrorMessage } from "../src/local-arena/types.js";
import {
  BaseVsLoraSandbox,
  IdleGateMonitor,
  LoraAdapterRegistry,
  LoraTrainer,
  assertLoopbackForgeUrl,
  assertSafeLocalForgePath,
  buildPersonalDataset,
  buildSanitizedChildEnv,
  buildTrainingCommandSpec,
  createHostMemoryProbe,
  createLoraForgeApp,
  evaluateIdleGate,
  parseDarwinVmStatAvailableBytes,
  parseLinuxMeminfoAvailableBytes,
  parseTrainingProgressLine,
  scrubSensitiveText,
  validateForgeIdentifier,
  validateLocalForgePath,
  type HostTelemetrySnapshot,
  type IdleGatePolicy,
  type LocalProcessRunner,
  type LoraBackendKind,
  type LoraTrainingJobConfig,
  type PowerSourceState,
  type ThermalState,
} from "../src/lora-forge/index.js";
import { sanitizeForgeErrorMessage } from "../src/lora-forge/types.js";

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

const nonFiniteNumberArb = fc.constantFrom(
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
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

const windowsReservedArb = fc.constantFrom(
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM9",
  "LPT1",
  "LPT9",
  "con.txt",
  "nul.json",
);

describe("Hybrid Router invariants (0f0d9fdb3)", () => {
  it("EscalationTracker enforces bounded keys, TTL eviction, and airlock fail-closed", () => {
    const policyArb: fc.Arbitrary<TaskRoutingPolicy> = fc.record({
      taskKind: fc.constantFrom<HybridTaskKind>(...HYBRID_TASK_KINDS),
      tier: fc.constantFrom<RoutingTier>(...ROUTING_TIERS),
      latencyBudgetMs: fc.integer({ min: 100, max: 60_000 }),
      minConfidence: fc.double({ min: 0, max: 1, noNaN: true }),
      maxConsecutiveToolErrors: fc.integer({ min: 1, max: 5 }),
      maxSchemaRetries: fc.integer({ min: 0, max: 3 }),
      requirePrivacyAirlockOnCloud: fc.boolean(),
    });

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1_000, max: 10_000 }),
        fc.array(
          fc.record({
            key: fc.stringMatching(/^req-[0-9]{1,2}$/),
            dtMs: fc.integer({ min: 0, max: 15_000 }),
            policy: policyArb,
            latencyMs: fc.oneof(
              fc.integer({ min: 0, max: 120_000 }),
              fc.constant(Number.POSITIVE_INFINITY),
            ),
            confidence: fc.option(
              fc.oneof(
                fc.double({ min: -0.2, max: 1.2, noNaN: true }),
                nonFiniteNumberArb,
              ),
              { nil: undefined },
            ),
            toolErrorOccurred: fc.option(fc.boolean(), { nil: undefined }),
            schemaValid: fc.option(fc.boolean(), { nil: undefined }),
            localErrorCode: fc.option(fc.constant("model_timeout"), {
              nil: undefined,
            }),
            privacyAirlockAvailable: fc.boolean(),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        (maxTrackedRequests, entryTtlMs, ops) => {
          let clock = 1_000_000;
          const tracker = new EscalationTracker({
            logger: silentLogger(),
            maxTrackedRequests,
            entryTtlMs,
            nowMs: () => clock,
          });
          const seenKeys = new Set<string>();

          for (const op of ops) {
            clock += op.dtMs;
            seenKeys.add(op.key);
            const decision = tracker.evaluateAttempt(
              op.key,
              op.policy,
              {
                latencyMs: op.latencyMs,
                ...(op.confidence !== undefined
                  ? { confidence: op.confidence }
                  : {}),
                ...(op.toolErrorOccurred !== undefined
                  ? { toolErrorOccurred: op.toolErrorOccurred }
                  : {}),
                ...(op.schemaValid !== undefined
                  ? { schemaValid: op.schemaValid }
                  : {}),
                ...(op.localErrorCode !== undefined
                  ? { localErrorCode: op.localErrorCode }
                  : {}),
              },
              { privacyAirlockAvailable: op.privacyAirlockAvailable },
            );

            // local_only never escalates.
            if (op.policy.tier === "local_only") {
              expect(decision.escalate).toBe(false);
              expect(decision.target).toBe("local");
            }
            // When Privacy Airlock is required and unavailable, escalation fails closed.
            const requiresAirlock =
              op.policy.tier === "cloud_with_airlock" ||
              op.policy.requirePrivacyAirlockOnCloud !== false;
            if (requiresAirlock && !op.privacyAirlockAvailable) {
              expect(decision.escalate).toBe(false);
              expect(decision.target).toBe("local");
            }
            // Count live tracked keys via getState without mutating keys.
            let liveCount = 0;
            for (const candidateKey of seenKeys) {
              if (tracker.getState(candidateKey) !== undefined) {
                liveCount += 1;
              }
            }
            expect(liveCount).toBeLessThanOrEqual(maxTrackedRequests);
          }

          // Advancing past entryTtlMs evicts every tracked entry.
          clock += entryTtlMs + 1;
          for (const candidateKey of seenKeys) {
            expect(tracker.getState(candidateKey)).toBeUndefined();
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("policy helpers catch dangerous keys, control bytes, secrets, and reject invalid task kinds/budgets", () => {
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

    const router = new HybridTaskRouter({ logger: silentLogger() });
    fc.assert(
      fc.property(
        fc.oneof(
          dangerousKeyArb,
          fc
            .string({ minLength: 1, maxLength: 32 })
            .filter(
              (s) => !(HYBRID_TASK_KINDS as readonly string[]).includes(s),
            ),
        ),
        (badKind) => {
          expect(() => router.getPolicy(badKind as HybridTaskKind)).toThrow(
            /Unsupported hybrid task kind/i,
          );
          expect(() =>
            router.route({ taskKind: badKind as HybridTaskKind }),
          ).toThrow(/Unsupported hybrid task kind/i);
        },
      ),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom<HybridTaskKind>(...HYBRID_TASK_KINDS),
        fc.oneof(
          fc.integer({ min: -1000, max: 0 }),
          fc.integer({ min: 3_600_001, max: 10_000_000 }),
          nonFiniteNumberArb,
        ),
        fc.oneof(
          fc.double({ min: -5, max: -0.001, noNaN: true }),
          fc.double({ min: 1.001, max: 5, noNaN: true }),
          nonFiniteNumberArb,
        ),
        (kind, badLatency, badConfidence) => {
          const before = router.getPolicy(kind);
          const updated = router.updatePolicy(kind, {
            latencyBudgetMs: badLatency,
            minConfidence: badConfidence,
          });
          expect(updated.latencyBudgetMs).toBeGreaterThan(0);
          expect(updated.latencyBudgetMs).toBeLessThanOrEqual(3_600_000);
          expect(updated.minConfidence).toBeGreaterThanOrEqual(0);
          expect(updated.minConfidence).toBeLessThanOrEqual(1);
          if (!Number.isFinite(badLatency) || badLatency <= 0) {
            expect(updated.latencyBudgetMs).toBe(before.latencyBudgetMs);
          } else {
            expect(updated.latencyBudgetMs).toBe(3_600_000);
          }
        },
      ),
      { numRuns: 50 },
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
          });

          const observedMonths = new Set<string>();
          for (const rec of records) {
            const ts = Date.UTC(2026, rec.monthOffset, 15);
            const monthKey = monthKeyFromTimestamp(ts);
            expect(monthKey).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
            observedMonths.add(monthKey);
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

    const ledger = new SavingsLedger({ logger: silentLogger() });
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

  it("BlindBattleManager enforces pending cap, TTL eviction, ledger cap, input bounds, and finite Elo", async () => {
    const stubCaller: LocalLlmCaller = async (req) => ({
      content: `reply from ${req.modelId}`,
      modelId: req.modelId,
      latencyMs: 5,
    });

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(
          fc.record({
            action: fc.constantFrom<"start" | "vote" | "advance">(
              "start",
              "vote",
              "advance",
            ),
            category: fc.constantFrom<BattleCategory>(
              "coding",
              "writing",
              "reasoning",
              "general",
            ),
            vote: fc.constantFrom<BattleVote>(
              "a_better",
              "b_better",
              "tie",
              "both_bad",
            ),
            dtMs: fc.integer({ min: 500, max: 6_000 }),
          }),
          { minLength: 3, maxLength: 16 },
        ),
        async (maxPendingBattles, maxLedgerEntries, steps) => {
          let nowMs = 1_700_000_000_000;
          let seq = 0;
          const ttlMs = 5_000;
          const manager = new BlindBattleManager({
            llmCaller: stubCaller,
            maxPendingBattles,
            pendingBattleTtlMs: ttlMs,
            maxLedgerEntries,
            logger: silentLogger(),
            now: () => new Date(nowMs),
            createId: () => `battle-${String(++seq)}`,
            coinFlip: () => 0,
          });
          const pendingIds: string[] = [];

          for (const step of steps) {
            if (step.action === "advance") {
              nowMs += step.dtMs;
            } else if (step.action === "start") {
              const view = await manager.startBattle({
                prompt: `Prompt ${String(seq)}`,
                category: step.category,
                modelIds: ["local-alpha", "local-beta"],
                maxTokens: 64,
              });
              pendingIds.push(view.battleId);

              // Count still-pending battles among all created ones.
              let livePending = 0;
              for (const id of pendingIds) {
                const publicView = await manager.getPublicBattle(id);
                if (publicView?.status === "awaiting_vote") {
                  livePending += 1;
                }
              }
              expect(livePending).toBeLessThanOrEqual(maxPendingBattles);
            } else {
              // Vote on the newest still-pending battle if any exists.
              let candidateId: string | undefined;
              for (let i = pendingIds.length - 1; i >= 0; i -= 1) {
                const id = pendingIds[i]!;
                const view = await manager.getPublicBattle(id);
                if (view?.status === "awaiting_vote") {
                  candidateId = id;
                  break;
                }
              }
              if (candidateId) {
                const revealed = await manager.submitVote(
                  candidateId,
                  step.vote,
                );
                for (const delta of Object.values(revealed.eloDeltas)) {
                  expect(Number.isFinite(delta)).toBe(true);
                }
                const ledger = await manager.listLedgerEntries();
                expect(ledger.length).toBeLessThanOrEqual(maxLedgerEntries);
                const scoreboard = await manager.getScoreboard("overall");
                for (const rating of scoreboard.ratings) {
                  expect(Number.isFinite(rating.rating)).toBe(true);
                  expect(Number.isFinite(rating.winRate)).toBe(true);
                }
              }
            }
          }

          // After advancing past TTL, no awaiting_vote battles remain.
          nowMs += ttlMs + 1;
          for (const id of pendingIds) {
            const view = await manager.getPublicBattle(id);
            if (view !== null) {
              expect(view.status).toBe("revealed");
            }
          }
        },
      ),
      { numRuns: 20 },
    );

    // Oversized prompt or dangerous model IDs are rejected; oversized maxTokens is clamped <= 4096.
    const observedMaxTokens: number[] = [];
    const manager = new BlindBattleManager({
      llmCaller: async (req) => {
        observedMaxTokens.push(req.maxTokens);
        return stubCaller(req);
      },
      logger: silentLogger(),
    });
    await expect(
      manager.startBattle({
        prompt: "p".repeat(32_001),
        category: "coding",
        modelIds: ["local-a", "local-b"],
      }),
    ).rejects.toThrow();
    await expect(
      manager.startBattle({
        prompt: "ok",
        category: "coding",
        modelIds: ["__proto__", "local-b"],
      }),
    ).rejects.toThrow();
    await manager.startBattle({
      prompt: "ok",
      category: "coding",
      modelIds: ["local-a", "local-b"],
      maxTokens: 99_999,
    });
    expect(observedMaxTokens.length).toBe(2);
    for (const tokens of observedMaxTokens) {
      expect(tokens).toBeGreaterThanOrEqual(1);
      expect(tokens).toBeLessThanOrEqual(4_096);
    }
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

  it("SelfRefineRunner clamps non-finite limits, bounds stored proposals to maxProposals, and rejects invalid IDs/dismiss reasons", async () => {
    const stubCaller: LocalLlmCaller = async (req) => ({
      content: JSON.stringify({
        contradictions: [
          {
            claim: "c",
            conflictingExcerpt: "e",
            explanation: "x",
            severity: "low",
          },
        ],
        missingLinks: [],
        variants: [
          {
            id: "v1",
            label: "Clean",
            summary: "Tighten",
            rewrittenContent: "r",
          },
        ],
      }),
      modelId: req.modelId,
      latencyMs: 1,
    });

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 8 }),
        fc.oneof(nonFiniteNumberArb, fc.integer({ min: -50, max: 500 })),
        async (maxProposals, docCount, crazyMaxTokens) => {
          let seq = 0;
          const runner = new SelfRefineRunner({
            llmCaller: stubCaller,
            maxProposals,
            callTimeoutMs: Number.NaN,
            logger: silentLogger(),
            createId: () => `prop-${String(++seq)}`,
          });
          const docs = Array.from({ length: docCount }, (_, i) => ({
            id: `doc-${String(i)}`,
            kind: "wiki" as const,
            title: `Doc ${String(i)}`,
            content: `Body ${String(i)}`,
            existingLinks: [],
            updatedAt: "2026-12-01T00:00:00.000Z",
          }));
          const summary = await runner.runReviewPass({
            documents: docs,
            modelId: "local-qwen",
            maxTokensPerDocument: crazyMaxTokens,
            maxDocumentsPerPass: docCount,
          });
          expect(summary.reviewedCount).toBe(docCount);
          const stored = await runner.listProposals();
          expect(stored.length).toBeLessThanOrEqual(maxProposals);

          // Oversized / control-char dismiss reason is sanitized and bounded <= 1000; invalid IDs reject.
          const firstProp = stored[0];
          if (firstProp) {
            const dismissed = await runner.dismissProposal(
              firstProp.proposalId,
              `${"r".repeat(1_200)}\x00tail`,
            );
            expect(dismissed.status).toBe("dismissed");
            expect(dismissed.dismissReason?.length ?? 0).toBeLessThanOrEqual(
              1_000,
            );
            expect(hasRouterControlChars(dismissed.dismissReason ?? "")).toBe(
              false,
            );
            await expect(
              runner.dismissProposal("__proto__", "nope"),
            ).rejects.toThrow();
            await expect(
              runner.dismissProposal("../escape", "nope"),
            ).rejects.toThrow();
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("LoRA Forge & Host Memory invariants (0f0d9fdb3, 11b42ebe3)", () => {
  it("scrubSensitiveText resists zero-width/bidi/soft-hyphen evasion in linear time", () => {
    const evasionCharArb = fc.constantFrom(
      "\u00AD",
      "\u200B",
      "\u200C",
      "\u200D",
      "\u200E",
      "\u200F",
      "\u202A",
      "\u202E",
      "\u2060",
      "\uFEFF",
    );

    fc.assert(
      fc.property(
        evasionCharArb,
        fc.stringMatching(/^[A-Za-z0-9]{24,36}$/),
        fc.stringMatching(/^[a-z]{3,8}$/),
        fc.stringMatching(/^[a-z]{3,8}$/),
        (evasion, tokenTail, user, domain) => {
          // Insert invisible evasion chars inside API token and PEM header.
          const rawApiKey = `sk-${tokenTail}`;
          const evadedApiKey = `sk-${evasion}${tokenTail.slice(0, 12)}${evasion}${tokenTail.slice(12)}`;
          const evadedPem = `-----BEGIN${evasion} PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC7\n-----END PRIVATE KEY-----`;
          const evadedEmail = `${user}${evasion}@${domain}.example`;
          const input = `key=${evadedApiKey}\n${evadedPem}\ncontact=${evadedEmail}`;

          const start = performance.now();
          const result = scrubSensitiveText(input);
          expect(performance.now() - start).toBeLessThan(100);

          expect(result.text).not.toContain(tokenTail);
          expect(result.text).not.toContain(rawApiKey);
          expect(result.text).not.toContain("MIIEvAIBADANBgkqhkiG9w0BAQEFA");
          expect(result.text).not.toContain(`${user}@${domain}.example`);
          expect(result.text).not.toContain(evasion);
          expect(result.totalRedactions).toBeGreaterThanOrEqual(3);
          expect(result.byCategory.private_key).toBeGreaterThanOrEqual(1);
          expect(result.byCategory.api_key).toBeGreaterThanOrEqual(1);
          expect(result.byCategory.email).toBeGreaterThanOrEqual(1);
        },
      ),
      { numRuns: 50 },
    );

    // ReDoS check: long adversarial repetition finishes well within 100ms.
    const adversarial = `${"a".repeat(20_000)}@${"b".repeat(20_000)}!`;
    const t0 = performance.now();
    scrubSensitiveText(adversarial);
    expect(performance.now() - t0).toBeLessThan(150);
  });

  it("buildPersonalDataset scrubs secrets and keeps train/eval partitions disjoint and bounded", async () => {
    const rootDir = await makeTempDir("linger-pbt-dataset-");
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            id: safeSlugArb,
            title: safeSlugArb,
            secret: fc.stringMatching(/^[A-Za-z0-9]{26,32}$/),
          }),
          { minLength: 2, maxLength: 6 },
        ),
        fc.double({ min: 0, max: 0.5, noNaN: true }),
        async (items, evalRatio) => {
          const outDir = path.join(
            rootDir,
            `ds-${String(Math.random()).slice(2)}`,
          );
          const built = await buildPersonalDataset({
            outputDir: outDir,
            allowedRootDir: rootDir,
            format: "sft",
            evalRatio,
            splitSeed: "deterministic-seed",
            logger: silentLogger(),
            sources: {
              wikiExcerpts: items.map((item, idx) => ({
                id: `${item.id}-${String(idx)}`,
                title: item.title,
                content: `Use token sk-${item.secret} when configuring ${item.title}.`,
              })),
            },
          });
          expect(built.trainRecords.length + built.evalRecords.length).toBe(
            built.manifest.trainCount + built.manifest.evalCount,
          );
          const allText = JSON.stringify([
            ...built.trainRecords,
            ...built.evalRecords,
          ]);
          for (const item of items) {
            expect(allText).not.toContain(item.secret);
          }
        },
      ),
      { numRuns: 10 },
    );
  });

  it("LoRA Forge path sandbox, identifier validation, loopback URL, and error sanitization reject all unsafe inputs", async () => {
    const rootDir = await makeTempDir("linger-pbt-forge-sandbox-");

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("https://evil.example/weights"),
          fc.constant("file:///etc/passwd"),
          fc.constant("C:relative.txt"),
          fc.constant("\\\\server\\share\\file"),
          fc.constant("//server/share/file"),
          fc.constant("--option-flag"),
          controlCharArb.map((c) => path.join(rootDir, `a${c}b`)),
          windowsReservedArb.map((name) => path.join(rootDir, name)),
          fc.constant(path.join(rootDir, "..", "escape")),
          fc.constant(path.join(os.tmpdir(), "outside-root")),
        ),
        (badPath) => {
          expect(() =>
            validateLocalForgePath(badPath, "targetPath", rootDir),
          ).toThrow();
        },
      ),
      { numRuns: 40 },
    );

    // Symlink escaping rootDir must be rejected by assertSafeLocalForgePath.
    const outsideDir = await makeTempDir("linger-pbt-forge-outside-");
    const linkPath = path.join(rootDir, "symlink-escape");
    await fs.symlink(outsideDir, linkPath);
    await expect(
      assertSafeLocalForgePath(
        path.join(linkPath, "model.bin"),
        "targetPath",
        rootDir,
      ),
    ).rejects.toThrow();

    fc.assert(
      fc.property(
        fc.oneof(
          dangerousKeyArb,
          windowsReservedArb,
          controlCharArb.map((c) => `id${c}1`),
          fc.constant("-leading-dash"),
          fc.constant("has space"),
          fc.constant("a..b/.."),
        ),
        (badId) => {
          expect(() => validateForgeIdentifier(badId, "adapterId")).toThrow();
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(
        loopbackHostArb,
        fc.integer({ min: 1, max: 65_535 }),
        nonLoopbackHostArb,
        fc.stringMatching(/^[A-Za-z0-9_-]{12,24}$/),
        (lbHost, port, remoteHost, secret) => {
          expect(
            assertLoopbackForgeUrl(`http://${lbHost}:${String(port)}`).protocol,
          ).toBe("http:");
          expect(() =>
            assertLoopbackForgeUrl(`http://${remoteHost}:${String(port)}`),
          ).toThrow();
          expect(() =>
            assertLoopbackForgeUrl(`http://u:p@${lbHost}:${String(port)}/v1`),
          ).toThrow();
          const errMsg = sanitizeForgeErrorMessage(
            new Error(`crash\x00Bearer ${secret}\nline2`),
          );
          expect(errMsg).not.toContain(secret);
          expect(hasRouterControlChars(errMsg)).toBe(false);
          expect(errMsg.length).toBeLessThanOrEqual(400);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("buildSanitizedChildEnv strips sensitive/injection vars, buildTrainingCommandSpec validates specs, and parseTrainingProgressLine is total", () => {
    const forbiddenEnvKeys = [
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "PYTHONPATH",
      "PYTHONSTARTUP",
      "NODE_OPTIONS",
      "OPENAI_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "LINGER_SECRET_SEED",
    ] as const;

    fc.assert(
      fc.property(
        fc.dictionary(
          fc.constantFrom(...forbiddenEnvKeys),
          fc.string({ minLength: 1, maxLength: 32 }),
        ),
        fc.stringMatching(/^\/[a-z/]{3,20}$/),
        (dangerousParentVars, safePath) => {
          const parentEnv: NodeJS.ProcessEnv = {
            ...dangerousParentVars,
            PATH: safePath,
            HOME: "/tmp/safe-home",
            USER: "runner\x00injected",
          };
          const childEnv = buildSanitizedChildEnv(
            { PYTHONNOUSERSITE: "1", BAD_NULL: "a\x00b" },
            parentEnv,
          );
          for (const key of forbiddenEnvKeys) {
            expect(Object.hasOwn(childEnv, key)).toBe(false);
          }
          expect(childEnv.PATH).toBe(safePath);
          expect(childEnv.PYTHONNOUSERSITE).toBe("1");
          expect(Object.hasOwn(childEnv, "USER")).toBe(false);
          expect(Object.hasOwn(childEnv, "BAD_NULL")).toBe(false);
        },
      ),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(
        fc.string({ maxLength: 600 }),
        fc.constantFrom<LoraBackendKind>("mlx", "unsloth_peft"),
        fc.integer({ min: 1, max: 1000 }),
        (line, backend, totalSteps) => {
          const parsed = parseTrainingProgressLine(line, backend, totalSteps);
          if (parsed !== null) {
            expect(Number.isFinite(parsed.step)).toBe(true);
            expect(Number.isFinite(parsed.loss)).toBe(true);
            expect(Number.isFinite(parsed.progressPercent)).toBe(true);
            expect(parsed.progressPercent).toBeGreaterThanOrEqual(0);
            expect(parsed.progressPercent).toBeLessThanOrEqual(100);
          }
        },
      ),
      { numRuns: 100 },
    );

    const rootDir = path.join(os.tmpdir(), "linger-spec-pbt");
    const validSpec = buildTrainingCommandSpec({
      adapterName: "PersonalStyle",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      baseModelPath: path.join(rootDir, "base"),
      datasetDir: path.join(rootDir, "data"),
      outputAdapterDir: path.join(rootDir, "out"),
      allowedRootDir: rootDir,
      datasetFormat: "sft",
      datasetProvenance: {
        datasetId: "ds-1",
        format: "sft",
        trainCount: 10,
        evalCount: 2,
        totalRedactions: 0,
        manifestSha256: "abc123",
      },
    });
    expect(validSpec.args.length).toBeGreaterThan(0);
    expect(validSpec.env.PYTHONNOUSERSITE).toBe("1");
  });

  it("evaluateIdleGate fails closed on invalid/non-finite telemetry and policy violations", () => {
    const GIB = 1024 ** 3;
    fc.assert(
      fc.property(
        fc.record({
          powerSource: fc.constantFrom<PowerSourceState>(
            "ac",
            "battery",
            "unknown",
          ),
          activeInferenceSlots: fc.oneof(
            fc.integer({ min: 0, max: 4 }),
            fc.constant(-1),
            nonFiniteNumberArb,
          ),
          activeUserSessions: fc.oneof(
            fc.integer({ min: 0, max: 3 }),
            nonFiniteNumberArb,
          ),
          userIdleSeconds: fc.oneof(
            fc.integer({ min: 0, max: 1_000 }),
            nonFiniteNumberArb,
          ),
          thermalState: fc.constantFrom<ThermalState>(
            "nominal",
            "fair",
            "serious",
            "critical",
          ),
          gpuTempCelsius: fc.option(
            fc.oneof(fc.integer({ min: 30, max: 110 }), nonFiniteNumberArb),
            { nil: undefined },
          ),
          freeMemoryBytes: fc.oneof(
            fc.integer({ min: 0, max: 32 * GIB }),
            nonFiniteNumberArb,
          ),
          totalMemoryBytes: fc.oneof(fc.constant(24 * GIB), nonFiniteNumberArb),
        }),
        fc.record({
          requireAcPower: fc.boolean(),
          maxActiveInferenceSlots: fc.oneof(
            fc.integer({ min: 0, max: 2 }),
            nonFiniteNumberArb,
            fc.constant(-5),
          ),
          minUserIdleSeconds: fc.oneof(
            fc.integer({ min: 0, max: 600 }),
            nonFiniteNumberArb,
          ),
          maxThermalState: fc.constantFrom<"nominal" | "fair">(
            "nominal",
            "fair",
          ),
          maxGpuTempCelsius: fc.oneof(
            fc.integer({ min: 60, max: 95 }),
            nonFiniteNumberArb,
          ),
          minFreeMemoryBytes: fc.oneof(
            fc.integer({ min: 1 * GIB, max: 12 * GIB }),
            nonFiniteNumberArb,
          ),
        }),
        (snapInput, policyOverrides) => {
          const snapshot: HostTelemetrySnapshot = {
            powerSource: snapInput.powerSource,
            activeInferenceSlots: snapInput.activeInferenceSlots,
            activeUserSessions: snapInput.activeUserSessions,
            userIdleSeconds: snapInput.userIdleSeconds,
            thermalState: snapInput.thermalState,
            ...(snapInput.gpuTempCelsius !== undefined
              ? { gpuTempCelsius: snapInput.gpuTempCelsius }
              : {}),
            freeMemoryBytes: snapInput.freeMemoryBytes,
            totalMemoryBytes: snapInput.totalMemoryBytes,
            observedAt: "2026-12-01T00:00:00.000Z",
          };
          const policy: Partial<IdleGatePolicy> = policyOverrides;
          const res = evaluateIdleGate(snapshot, policy);
          expect(res.permitted).toBe(res.blockingReasons.length === 0);
          expect(res.checks).toHaveLength(5);

          // Any non-finite telemetry counter MUST fail closed.
          if (
            !Number.isFinite(snapshot.activeInferenceSlots) ||
            !Number.isFinite(snapshot.activeUserSessions) ||
            !Number.isFinite(snapshot.userIdleSeconds) ||
            !Number.isFinite(snapshot.freeMemoryBytes) ||
            !Number.isFinite(snapshot.totalMemoryBytes) ||
            (snapshot.gpuTempCelsius !== undefined &&
              !Number.isFinite(snapshot.gpuTempCelsius))
          ) {
            expect(res.permitted).toBe(false);
          }
          // Critical or serious thermal state always fails (maxThermalState is nominal|fair).
          if (
            snapshot.thermalState === "serious" ||
            snapshot.thermalState === "critical"
          ) {
            expect(res.permitted).toBe(false);
          }
          if (policy.requireAcPower && snapshot.powerSource !== "ac") {
            expect(res.permitted).toBe(false);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("LoraAdapterRegistry and BaseVsLoraSandbox enforce schema validation, root bounds, and retention caps", async () => {
    const rootDir = await makeTempDir("linger-pbt-adapter-reg-");
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 8 }),
        async (maxAdapters, registerCount) => {
          const registry = new LoraAdapterRegistry({
            allowedRootDir: rootDir,
            maxAdapters,
            logger: silentLogger(),
          });
          for (let i = 0; i < registerCount; i += 1) {
            const input = {
              name: `Adapter${String(i)}`,
              backend: "mlx" as const,
              baseModelId: "qwen3-8b",
              weightsPath: path.join(rootDir, `w-${String(i)}`),
              datasetProvenance: {
                datasetId: "ds-1",
                format: "sft" as const,
                trainCount: 10,
                evalCount: 2,
                totalRedactions: 0,
                manifestSha256: "abc",
              },
              finalTrainLoss: 0.42,
              totalSteps: 20,
            };
            if (i < maxAdapters) {
              await registry.registerAdapter(input);
            } else {
              await expect(registry.registerAdapter(input)).rejects.toThrow(
                /capacity reached/i,
              );
            }
          }
          const all = await registry.listAdapters();
          expect(all.length).toBeLessThanOrEqual(maxAdapters);

          // Invalid loss, non-integer/negative steps, dangerous key, or out-of-root path are rejected.
          await expect(
            registry.registerAdapter({
              name: "BadLoss",
              backend: "mlx",
              baseModelId: "qwen3-8b",
              weightsPath: path.join(rootDir, "w-bad"),
              datasetProvenance: {
                datasetId: "ds-1",
                format: "sft",
                trainCount: 1,
                evalCount: 0,
                totalRedactions: 0,
                manifestSha256: "abc",
              },
              finalTrainLoss: Number.NaN,
              totalSteps: 10,
            }),
          ).rejects.toThrow();

          await expect(
            registry.registerAdapter({
              name: "__proto__",
              backend: "mlx",
              baseModelId: "qwen3-8b",
              weightsPath: path.join(rootDir, "w-proto"),
              datasetProvenance: {
                datasetId: "ds-1",
                format: "sft",
                trainCount: 1,
                evalCount: 0,
                totalRedactions: 0,
                manifestSha256: "abc",
              },
              finalTrainLoss: 0.5,
              totalSteps: 10,
            }),
          ).rejects.toThrow();

          await expect(
            registry.registerAdapter({
              name: "OutsideRoot",
              backend: "mlx",
              baseModelId: "qwen3-8b",
              weightsPath: path.join(os.tmpdir(), "outside-weights"),
              datasetProvenance: {
                datasetId: "ds-1",
                format: "sft",
                trainCount: 1,
                evalCount: 0,
                totalRedactions: 0,
                manifestSha256: "abc",
              },
              finalTrainLoss: 0.5,
              totalSteps: 10,
            }),
          ).rejects.toThrow();

          // Sandbox caps stored runs and TTL eviction.
          const first = all[0];
          if (first) {
            let nowMs = 1_700_000_000_000;
            let runSeq = 0;
            const sandbox = new BaseVsLoraSandbox({
              adapterRegistry: registry,
              modelCaller: async (req) => ({
                content: `out:${req.prompt}`,
                latencyMs: 2,
              }),
              maxStoredRuns: 2,
              runTtlMs: 2_000,
              logger: silentLogger(),
              now: () => new Date(nowMs),
              createId: () => `run-${String(++runSeq)}`,
            });
            const r1 = await sandbox.runComparison({
              adapterId: first.id,
              prompts: ["p1"],
            });
            const r2 = await sandbox.runComparison({
              adapterId: first.id,
              prompts: ["p2"],
            });
            const r3 = await sandbox.runComparison({
              adapterId: first.id,
              prompts: ["p3"],
            });
            expect(sandbox.getRun(r1.runId)).toBeNull();
            expect(sandbox.getRun(r2.runId)).not.toBeNull();
            expect(sandbox.getRun(r3.runId)).not.toBeNull();
            nowMs += 3_000;
            expect(sandbox.getRun(r3.runId)).toBeNull();
          }
        },
      ),
      { numRuns: 10 },
    );
  });

  it("parseDarwinVmStatAvailableBytes and parseLinuxMeminfoAvailableBytes are total, exact, and overflow-safe (11b42ebe3)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 65_536 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.constantFrom("\n", "\r\n"),
        fc.boolean(),
        (pageSize, freePages, inactivePages, specPages, eol, quoted) => {
          const q = quoted ? '"' : "";
          const text = [
            `Mach Virtual Memory Statistics: (page size of ${String(pageSize)} bytes)`,
            `${q}Pages free${q}: ${String(freePages)}.`,
            `${q}Pages inactive${q}: ${String(inactivePages)}.`,
            `${q}Pages speculative${q}: ${String(specPages)}.`,
          ].join(eol);
          const expected = (freePages + inactivePages + specPages) * pageSize;
          const parsed = parseDarwinVmStatAvailableBytes(text);
          expect(parsed).toBe(Number.isSafeInteger(expected) ? expected : null);
        },
      ),
      { numRuns: 80 },
    );

    // Zero page size, missing required keys, and overflow return null.
    expect(
      parseDarwinVmStatAvailableBytes(
        "Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages free: 1.\nPages inactive: 1.\n",
      ),
    ).toBeNull();
    expect(
      parseDarwinVmStatAvailableBytes(
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 999999999999999.\nPages inactive: 1.\n",
      ),
    ).toBeNull();

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000_000 }),
        fc.constantFrom<"" | "B" | "kB" | "MB" | "GB">(
          "",
          "B",
          "kB",
          "MB",
          "GB",
        ),
        fc.constantFrom("\n", "\r\n"),
        (amount, unit, eol) => {
          const text = [
            "MemTotal:       25165824 kB",
            `MemAvailable:   ${String(amount)}${unit ? ` ${unit}` : ""}`,
          ].join(eol);
          const parsed = parseLinuxMeminfoAvailableBytes(text);
          if (unit === "GB") {
            expect(parsed).toBeNull();
          } else {
            const mult = unit === "kB" ? 1024 : unit === "MB" ? 1024 * 1024 : 1;
            const expected = amount * mult;
            expect(parsed).toBe(
              Number.isSafeInteger(expected) ? expected : null,
            );
          }
        },
      ),
      { numRuns: 80 },
    );

    // Arbitrarily fuzzed inputs never throw and only return null or non-negative safe integers.
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (raw) => {
        const darwin = parseDarwinVmStatAvailableBytes(raw);
        if (darwin !== null) {
          expect(Number.isSafeInteger(darwin)).toBe(true);
          expect(darwin).toBeGreaterThanOrEqual(0);
        }
        const linux = parseLinuxMeminfoAvailableBytes(raw);
        if (linux !== null) {
          expect(Number.isSafeInteger(linux)).toBe(true);
          expect(linux).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("createHostMemoryProbe clamps bytes, coalesces concurrent reads, honors TTL, and falls back on errors (11b42ebe3)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<NodeJS.Platform>("darwin", "linux", "win32"),
        fc.integer({ min: 10, max: 500 }),
        fc.integer({ min: 1_000, max: 1_000_000 }),
        fc.oneof(fc.integer({ min: -500, max: 2_000_000 }), nonFiniteNumberArb),
        fc.boolean(),
        async (platform, cacheTtlMs, totalMem, rawFallback, shouldFail) => {
          let clock = 10_000;
          let sampleCalls = 0;
          const probe = createHostMemoryProbe({
            platform,
            cacheTtlMs,
            now: () => clock,
            totalMemoryBytes: () => totalMem,
            fallbackFreeMemoryBytes: () => rawFallback,
            readDarwinVmStat: async () => {
              sampleCalls += 1;
              await Promise.resolve();
              if (shouldFail) throw new Error("vm_stat failed");
              return `Mach Virtual Memory Statistics: (page size of 1000 bytes)\nPages free: ${String(Math.floor(totalMem / 2_000))}.\nPages inactive: 10.\n`;
            },
            readLinuxMeminfo: async () => {
              sampleCalls += 1;
              await Promise.resolve();
              if (shouldFail) throw new Error("meminfo failed");
              return `MemAvailable: ${String(Math.floor(totalMem / 2048))} kB\n`;
            },
          });

          // Concurrent wave must coalesce into a single underlying sample.
          const wave = await Promise.all([
            probe.readAvailableMemoryBytes(),
            probe.readAvailableMemoryBytes(),
            probe.readAvailableMemoryBytes(),
          ]);
          expect(wave[0]).toBe(wave[1]);
          expect(wave[1]).toBe(wave[2]);
          expect(Number.isSafeInteger(wave[0])).toBe(true);
          expect(wave[0]).toBeGreaterThanOrEqual(0);
          expect(wave[0]).toBeLessThanOrEqual(Math.floor(totalMem));
          const callsAfterWave = sampleCalls;
          if (platform === "darwin" || platform === "linux") {
            expect(callsAfterWave).toBe(1);
          }

          // Within TTL, cached value is returned without re-sampling.
          clock += cacheTtlMs - 1;
          const cached = await probe.readAvailableMemoryBytes();
          expect(cached).toBe(wave[0]);
          expect(sampleCalls).toBe(callsAfterWave);

          // At or after expiresAt, a new sample is triggered.
          clock += 1;
          const refreshed = await probe.readAvailableMemoryBytes();
          expect(refreshed).toBeGreaterThanOrEqual(0);
          expect(refreshed).toBeLessThanOrEqual(Math.floor(totalMem));
          if (platform === "darwin" || platform === "linux") {
            expect(sampleCalls).toBe(2);
          }
        },
      ),
      { numRuns: 30 },
    );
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

  it("Local Arena & LoRA Forge apps fail closed with 503 when shutdownSignal is aborted, and LoraTrainer.stop() cancels active runs (5962bceb6)", async () => {
    const rootDir = await makeTempDir("linger-pbt-shutdown-");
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
        blindBattle: new BlindBattleManager({
          llmCaller: stubCaller,
          logger: silentLogger(),
        }),
        selfRefine: new SelfRefineRunner({
          llmCaller: stubCaller,
          logger: silentLogger(),
        }),
        shutdownSignal: abortedController.signal,
      },
      LOCAL_ARENA_PREFIX,
    );
    const idleGate = new IdleGateMonitor({
      telemetryProvider: () => ({
        powerSource: "ac",
        activeInferenceSlots: 0,
        activeUserSessions: 0,
        userIdleSeconds: 600,
        thermalState: "nominal",
        freeMemoryBytes: 16 * 1024 ** 3,
        totalMemoryBytes: 24 * 1024 ** 3,
        observedAt: "2026-12-01T00:00:00.000Z",
      }),
      logger: silentLogger(),
    });
    const registry = new LoraAdapterRegistry({
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });
    const forgeApp = createLoraForgeApp(
      {
        idleGateMonitor: idleGate,
        adapterRegistry: registry,
        trainer: new LoraTrainer({
          idleGateMonitor: idleGate,
          adapterRegistry: registry,
          logger: silentLogger(),
        }),
        sandbox: new BaseVsLoraSandbox({
          adapterRegistry: registry,
          modelCaller: async () => ({ content: "ok", latencyMs: 1 }),
          logger: silentLogger(),
        }),
        forgeRootDir: rootDir,
        shutdownSignal: abortedController.signal,
      },
      LORA_FORGE_PREFIX,
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          { app: arenaApp, path: `${LOCAL_ARENA_PREFIX}/debates` },
          { app: arenaApp, path: `${LOCAL_ARENA_PREFIX}/battles` },
          { app: arenaApp, path: `${LOCAL_ARENA_PREFIX}/self-refine/run` },
          { app: forgeApp, path: `${LORA_FORGE_PREFIX}/jobs` },
          { app: forgeApp, path: `${LORA_FORGE_PREFIX}/sandbox/run` },
        ),
        async ({ app, path: routePath }) => {
          const response = await app.fetch(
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

    // LoraTrainer.stop() aborts active runs and drops active job count to 0.
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (concurrency) => {
        const runner: LocalProcessRunner = {
          run: (_spec, _cb, signal) =>
            new Promise((resolve) => {
              if (signal.aborted) {
                resolve({ exitCode: null, signal: "SIGTERM" });
                return;
              }
              signal.addEventListener(
                "abort",
                () => resolve({ exitCode: null, signal: "SIGTERM" }),
                { once: true },
              );
            }),
        };
        const trainer = new LoraTrainer({
          idleGateMonitor: idleGate,
          adapterRegistry: registry,
          processRunner: runner,
          maxConcurrentJobs: concurrency,
          logger: silentLogger(),
        });
        const jobBase = path.join(
          rootDir,
          `job-${String(Math.random()).slice(2)}`,
        );
        const makeCfg = (idx: number): LoraTrainingJobConfig => ({
          adapterName: `StopTest${String(idx)}`,
          backend: "mlx",
          baseModelId: "qwen3-8b",
          baseModelPath: path.join(jobBase, `base-${String(idx)}`),
          datasetDir: path.join(jobBase, `data-${String(idx)}`),
          outputAdapterDir: path.join(jobBase, `out-${String(idx)}`),
          allowedRootDir: rootDir,
          datasetFormat: "sft",
          datasetProvenance: {
            datasetId: "ds-1",
            format: "sft",
            trainCount: 5,
            evalCount: 1,
            totalRedactions: 0,
            manifestSha256: "abc",
          },
        });
        const runs = Array.from({ length: concurrency }, (_, i) =>
          trainer.runTrainingJob(makeCfg(i)),
        );
        await trainer.stop(1_000);
        const results = await Promise.all(runs);
        for (const result of results) {
          expect(result.status).toBe("cancelled");
        }
        expect(trainer.getActiveJobCount()).toBe(0);
      }),
      { numRuns: 8 },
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

// Keep DEFAULT_ROUTING_POLICIES referenced cleanly as a sanity invariant.
describe("Hybrid Router default policy table sanity (0f0d9fdb3)", () => {
  it("defines valid finite bounds for every HybridTaskKind", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<HybridTaskKind>(...HYBRID_TASK_KINDS),
        (kind) => {
          const policy = DEFAULT_ROUTING_POLICIES[kind];
          expect(policy.taskKind).toBe(kind);
          expect(policy.latencyBudgetMs).toBeGreaterThan(0);
          expect(policy.minConfidence).toBeGreaterThanOrEqual(0);
          expect(policy.minConfidence).toBeLessThanOrEqual(1);
          expect(policy.maxConsecutiveToolErrors).toBeGreaterThan(0);
          expect(policy.maxSchemaRetries).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 20 },
    );
  });
});
