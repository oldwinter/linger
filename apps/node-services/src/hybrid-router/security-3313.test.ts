import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import { startHttpHost } from "../http-host.js";
import { mountLocalAiLabRoutes } from "../local-ai-lab-host.js";
import {
  AvailabilityOrderingGuard,
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  enforceMonotonicPrivacyPosture,
  evaluateTaskTierPolicy,
  MAX_FUTURE_CLOCK_SKEW_MS,
  MAX_YIELD_LEASE_TTL_MS,
  maxPrivacyAirlockRoutingMode,
  startOmlxAvailabilitySync,
  type PrivacyAirlockRoutingMode,
} from "./index.js";

function silentLogger() {
  return createJsonLogger({
    service: "hybrid-router-security-3313-test",
    level: "off",
  });
}

function jsonReq(
  app: ReturnType<typeof createHybridRouterApp>,
  method: "POST" | "PUT",
  routePath: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
) {
  return app.request(routePath, {
    method,
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
}

const yieldEv = (
  extra: Record<string, unknown> = {},
): Parameters<AvailabilityOrderingGuard["acceptEvent"]>[0] => ({
  kind: "memory_arbiter_yield",
  memoryArbiterYielded: true,
  ...extra,
});

const resumeEv = (
  extra: Record<string, unknown> = {},
): Parameters<AvailabilityOrderingGuard["acceptEvent"]>[0] => ({
  kind: "memory_arbiter_resume",
  memoryArbiterYielded: false,
  ...extra,
});

describe("Issue #3313 Defect 1 [P1]: monotonic host security posture floor in hybrid-router", () => {
  it("prevents POST and GET /task-tier/decide callers from downgrading host airGapped:true + strict posture", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      localModelAvailable: true,
      airGapped: true,
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: true,
    });
    runtimeBridge.updateAvailability({
      localModelAvailable: true,
      memoryArbiterYielded: true,
      activeLocalModelId: "qwen3-8b-4bit",
    });
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    // Exact Issue #3313 POST repro: downgrade attempt must fail closed with HTTP 503.
    const postBypass = await jsonReq(
      app,
      "POST",
      "/internal/v1/hybrid-router/task-tier/decide",
      {
        task: "title_generation",
        airGapped: false,
        privacyAirlockMode: "off",
        privacyAirlockEnabled: false,
      },
    );
    expect(postBypass.status).toBe(503);
    expect(await postBypass.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "airgap_fail_closed_arbiter_yielded",
      cloudForbidden: true,
      memoryArbiterYielded: true,
      effectiveLocalAvailable: false,
      error: { code: "task_tier_route_blocked" },
    });

    // Exact Issue #3313 GET repro: query params cannot weaken host floor either.
    const getBypass = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide?task=title_generation&air_gapped=false&privacy_airlock_mode=off&privacy_airlock_enabled=false",
    );
    expect(getBypass.status).toBe(503);
    expect(await getBypass.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "airgap_fail_closed_arbiter_yielded",
      cloudForbidden: true,
      error: { code: "task_tier_route_blocked" },
    });

    // Even explicit callerPolicy: "force_cloud" cannot override host airgap.
    const forceCloudBypass = await jsonReq(
      app,
      "POST",
      "/internal/v1/hybrid-router/task-tier/decide",
      {
        task: "title_generation",
        callerPolicy: "force_cloud",
        airGapped: false,
        privacyAirlockMode: "off",
        privacyAirlockEnabled: false,
      },
    );
    expect(forceCloudBypass.status).toBe(503);
    expect(await forceCloudBypass.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "airgap_forbids_forced_cloud",
      cloudForbidden: true,
    });
  });

  it("prevents caller airGapped:false from weakening an airgapped host even when airlock mode is off", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      localModelAvailable: false,
      airGapped: true,
      privacyAirlockMode: "off",
      privacyAirlockEnabled: false,
    });
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    const direct = runtimeBridge.decideTaskTierRoute({
      task: "summary_compact",
      airGapped: false,
    });
    expect(direct.selectedTarget).toBe("blocked");
    expect(direct.reason).toBe("airgap_fail_closed_local_unavailable");
    expect(direct.cloudForbidden).toBe(true);

    const postRes = await jsonReq(
      app,
      "POST",
      "/internal/v1/hybrid-router/task-tier/decide",
      { task: "summary_compact", airGapped: false },
    );
    expect(postRes.status).toBe(503);
    expect(await postRes.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "airgap_fail_closed_local_unavailable",
      cloudForbidden: true,
    });

    const getRes = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide?task=summary_compact&air_gapped=false",
    );
    expect(getRes.status).toBe(503);
    expect(await getRes.json()).toMatchObject({
      selectedTarget: "blocked",
      cloudForbidden: true,
    });
  });

  it("prevents caller privacyAirlockMode:off/standard or privacyAirlockEnabled:false from weakening a strict host", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      localModelAvailable: false,
      airGapped: false,
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: true,
    });
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    const downgradePayloads = [
      { task: "title_generation" as const, privacyAirlockEnabled: false },
      {
        task: "title_generation" as const,
        privacyAirlockMode: "off" as const,
      },
      {
        task: "title_generation" as const,
        privacyAirlockMode: "standard" as const,
      },
      {
        task: "title_generation" as const,
        privacyAirlockMode: "off" as const,
        privacyAirlockEnabled: false,
      },
    ];

    for (const payload of downgradePayloads) {
      const direct = runtimeBridge.decideTaskTierRoute(payload);
      expect(direct.selectedTarget).toBe("blocked");
      expect(direct.reason).toBe(
        "privacy_airlock_strict_fail_closed_local_unavailable",
      );
      expect(direct.cloudForbidden).toBe(true);

      const postRes = await app.request(
        "/internal/v1/hybrid-router/task-tier/decide",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      expect(postRes.status).toBe(503);
      expect(await postRes.json()).toMatchObject({
        selectedTarget: "blocked",
        reason: "privacy_airlock_strict_fail_closed_local_unavailable",
        cloudForbidden: true,
      });
    }

    const getDisabled = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide?task=title_generation&privacy_airlock_enabled=false",
    );
    expect(getDisabled.status).toBe(503);
    expect(await getDisabled.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "privacy_airlock_strict_fail_closed_local_unavailable",
      cloudForbidden: true,
    });
  });

  it("enforces strict mode unconditionally in direct evaluateTaskTierPolicy and fails closed on unrecognized mode values", () => {
    // Exact Issue #3313 bypass: strict + privacyAirlockEnabled:false must remain cloudForbidden:true.
    const offlineStrictDisabled = evaluateTaskTierPolicy({
      task: "title_generation",
      localModelAvailable: false,
      memoryArbiterYielded: false,
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: false,
    });
    expect(offlineStrictDisabled.selectedTarget).toBe("blocked");
    expect(offlineStrictDisabled.reason).toBe(
      "privacy_airlock_strict_fail_closed_local_unavailable",
    );
    expect(offlineStrictDisabled.cloudForbidden).toBe(true);

    const yieldedStrictDisabled = evaluateTaskTierPolicy({
      task: "title_generation",
      localModelAvailable: true,
      memoryArbiterYielded: true,
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: false,
    });
    expect(yieldedStrictDisabled.selectedTarget).toBe("blocked");
    expect(yieldedStrictDisabled.reason).toBe(
      "privacy_airlock_strict_fail_closed_arbiter_yielded",
    );
    expect(yieldedStrictDisabled.cloudForbidden).toBe(true);

    const localStrictDisabled = evaluateTaskTierPolicy({
      task: "deep_coding",
      localModelAvailable: true,
      memoryArbiterYielded: false,
      activeLocalModelId: "qwen3-14b-4bit",
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: false,
    });
    expect(localStrictDisabled.selectedTarget).toBe("local");
    expect(localStrictDisabled.reason).toBe(
      "privacy_airlock_strict_local_enforced",
    );
    expect(localStrictDisabled.cloudForbidden).toBe(true);

    // Unrecognized non-empty mode strings passed programmatically fail closed to strict.
    for (const unknownMode of ["permissive", "unknown", "STRICT", ""]) {
      const unknownDecision = evaluateTaskTierPolicy({
        task: "title_generation",
        localModelAvailable: false,
        memoryArbiterYielded: false,
        privacyAirlockMode: unknownMode as PrivacyAirlockRoutingMode,
      });
      expect(unknownDecision.selectedTarget).toBe("blocked");
      expect(unknownDecision.cloudForbidden).toBe(true);
      expect(
        maxPrivacyAirlockRoutingMode(
          "off",
          unknownMode as PrivacyAirlockRoutingMode,
        ),
      ).toBe("strict");
    }

    // Pure monotonic mode and posture helpers cover all tightening and floor directions.
    expect(maxPrivacyAirlockRoutingMode("strict", "off")).toBe("strict");
    expect(maxPrivacyAirlockRoutingMode("strict", "standard")).toBe("strict");
    expect(maxPrivacyAirlockRoutingMode("standard", "off")).toBe("standard");
    expect(maxPrivacyAirlockRoutingMode("standard", "strict")).toBe("strict");
    expect(maxPrivacyAirlockRoutingMode("off", "standard")).toBe("standard");
    expect(maxPrivacyAirlockRoutingMode("off", "strict")).toBe("strict");

    expect(
      enforceMonotonicPrivacyPosture(
        {
          airGapped: false,
          privacyAirlockMode: "standard",
          privacyAirlockEnabled: true,
        },
        {
          airGapped: false,
          privacyAirlockMode: "off",
          privacyAirlockEnabled: false,
        },
      ),
    ).toEqual({
      airGapped: false,
      privacyAirlockMode: "standard",
      privacyAirlockEnabled: true,
    });
  });

  it("preserves benign tightening, benign cloud fallback, host-controlled updates, and rejects invalid/duplicate HTTP params", async () => {
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      localModelAvailable: true,
      airGapped: false,
      privacyAirlockMode: "off",
      privacyAirlockEnabled: false,
    });
    runtimeBridge.updateAvailability({
      localModelAvailable: true,
      memoryArbiterYielded: true,
    });
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    // Benign non-airgap, non-strict host falls back to cloud when yielded.
    const benignCloud = await jsonReq(
      app,
      "POST",
      "/internal/v1/hybrid-router/task-tier/decide",
      { task: "title_generation" },
    );
    expect(benignCloud.status).toBe(200);
    expect(await benignCloud.json()).toMatchObject({
      selectedTarget: "cloud",
      reason: "memory_arbiter_yielded_cloud_fallback",
      cloudForbidden: false,
    });

    // Benign per-request tightening on permissive host blocks cloud as requested.
    const tightenAirgap = await jsonReq(
      app,
      "POST",
      "/internal/v1/hybrid-router/task-tier/decide",
      { task: "title_generation", airGapped: true },
    );
    expect(tightenAirgap.status).toBe(503);
    expect(await tightenAirgap.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "airgap_fail_closed_arbiter_yielded",
      cloudForbidden: true,
    });

    const tightenStrict = await app.request(
      "/internal/v1/hybrid-router/task-tier/decide?task=title_generation&privacy_airlock_mode=strict",
    );
    expect(tightenStrict.status).toBe(503);
    expect(await tightenStrict.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "privacy_airlock_strict_fail_closed_arbiter_yielded",
      cloudForbidden: true,
    });

    // Unrecognized mode strings and duplicate/unknown GET query params fail closed with 400.
    expect(
      (
        await jsonReq(
          app,
          "POST",
          "/internal/v1/hybrid-router/task-tier/decide",
          { task: "title_generation", privacyAirlockMode: "permissive" },
        )
      ).status,
    ).toBe(400);
    for (const badQuery of [
      "?task=title_generation&privacy_airlock_mode=permissive",
      "?task=title_generation&air_gapped=false&air_gapped=true",
      "?task=title_generation&privacy_airlock_mode=off&privacy_airlock_mode=strict",
      "?task=title_generation&airGapped=true",
    ]) {
      expect(
        (
          await app.request(
            `/internal/v1/hybrid-router/task-tier/decide${badQuery}`,
          )
        ).status,
      ).toBe(400);
    }

    // Host-controlled updates still transition host posture cleanly.
    const hostEnableStrict = await jsonReq(
      app,
      "PUT",
      "/internal/v1/hybrid-router/availability",
      { airGapped: true, privacyAirlockMode: "strict" },
    );
    expect(hostEnableStrict.status).toBe(200);
    expect(runtimeBridge.getPrivacyPosture()).toEqual({
      airGapped: true,
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: true,
    });

    const hostRelax = await jsonReq(
      app,
      "PUT",
      "/internal/v1/hybrid-router/availability",
      { airGapped: false, privacyAirlockMode: "off" },
    );
    expect(hostRelax.status).toBe(200);
    expect(runtimeBridge.getPrivacyPosture()).toEqual({
      airGapped: false,
      privacyAirlockMode: "off",
      privacyAirlockEnabled: false,
    });
  });
});

describe("Issue #3313 Defect 2 [P2]: AvailabilityOrderingGuard unsequenced clobber and MAX_SAFE_INTEGER poll poisoning", () => {
  it("rejects unsequenced events once a sequenced epoch is active and preserves memoryArbiterYielded and lease", async () => {
    const token = "ordering-guard-3313-secret";
    let clockMs = 10_000;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => clockMs,
    });
    const app = createHybridRouterApp({
      ledger,
      runtimeBridge,
      availabilityEventToken: token,
    });

    // Establish active sequenced epoch: generation=5, eventSeq=10, yielded=true, ttlMs=5000.
    const v1 = runtimeBridge.publishAvailabilityEvent({
      kind: "memory_arbiter_yield",
      generation: 5,
      eventSeq: 10,
      updatedAtMs: 10_000,
      ttlMs: 5_000,
    });
    expect(v1.applied).toBe(true);
    expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);
    expect(runtimeBridge.getAvailabilityOrdering().yieldLeaseExpiresAtMs).toBe(
      15_000,
    );

    // Exact Issue #3313 repro: unsequenced event omitting generation/eventSeq/updatedAtMs must be rejected!
    clockMs = 10_200;
    const clobberAttempt = await app.request(
      "/internal/v1/hybrid-router/availability-events",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: "memory_arbiter_resume" }),
      },
    );
    expect(clobberAttempt.status).toBe(200);
    expect(await clobberAttempt.json()).toMatchObject({
      applied: false,
      stale_reason: "unsequenced_event",
      ordering: {
        pushed_generation: 5,
        last_event_seq: 10,
        yield_lease_expires_at_ms: 15_000,
      },
      runtime_availability: {
        memoryArbiterYielded: true,
      },
    });

    // Missing generation with high eventSeq or fresh timestamp is also rejected.
    expect(
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        eventSeq: 999,
        updatedAtMs: 10_200,
      }),
    ).toMatchObject({ applied: false, staleReason: "unsequenced_event" });

    // Matching generation=5 but omitting eventSeq (with or without fresh timestamp) is rejected.
    expect(
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        generation: 5,
      }),
    ).toMatchObject({ applied: false, staleReason: "unsequenced_event" });

    expect(
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        generation: 5,
        updatedAtMs: 10_200,
      }),
    ).toMatchObject({ applied: false, staleReason: "unsequenced_event" });

    // Matching generation=5 with older timestamp still reports stale_timestamp.
    expect(
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        generation: 5,
        updatedAtMs: 9_000,
      }),
    ).toMatchObject({ applied: false, staleReason: "stale_timestamp" });

    // State and lease are completely untouched across all rejected clobber attempts.
    expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);
    expect(runtimeBridge.getAvailabilityOrdering().yieldLeaseExpiresAtMs).toBe(
      15_000,
    );

    // Legitimate sequenced advancement in generation=5 succeeds and clears yield lease.
    const validNext = runtimeBridge.publishAvailabilityEvent({
      kind: "memory_arbiter_resume",
      generation: 5,
      eventSeq: 11,
      updatedAtMs: 10_300,
    });
    expect(validNext.applied).toBe(true);
    expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(false);
    expect(
      runtimeBridge.getAvailabilityOrdering().yieldLeaseExpiresAtMs,
    ).toBeNull();
  });

  it("rejects generation-only restartedEpoch clobber while allowing sequenced daemon restarts (R2)", () => {
    const guard = new AvailabilityOrderingGuard(5_000);
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 5,
          eventSeq: 10,
          updatedAtMs: 10_000,
          ttlMs: 5_000,
        }),
        10_000,
      ),
    ).toEqual({ accept: true });

    // Generation-only event (no eventSeq, no updatedAtMs) must NOT clobber sequenced epoch.
    expect(guard.acceptEvent(resumeEv({ generation: 6 }), 10_100)).toEqual({
      accept: false,
      staleReason: "unsequenced_event",
    });
    expect(guard.getSnapshot()).toMatchObject({
      pushedGeneration: 5,
      lastEventSeq: 10,
      yieldLeaseExpiresAtMs: 15_000,
    });

    // Generation + timestamp without eventSeq is also rejected while an eventSeq stream is active.
    expect(
      guard.acceptEvent(
        resumeEv({ generation: 6, updatedAtMs: 10_100 }),
        10_100,
      ),
    ).toEqual({ accept: false, staleReason: "unsequenced_event" });

    // Legitimate daemon restart supplying generation=6 and eventSeq=1 succeeds cleanly.
    expect(
      guard.acceptEvent(
        resumeEv({ generation: 6, eventSeq: 1, updatedAtMs: 10_200 }),
        10_200,
      ),
    ).toEqual({ accept: true });
    expect(guard.getSnapshot()).toMatchObject({
      pushedGeneration: 6,
      lastEventSeq: 1,
      yieldLeaseExpiresAtMs: null,
    });

    // Timestamped epoch (without eventSeq) also rejects generation-only clobber, accepts generation + timestamp.
    const tsEpochGuard = new AvailabilityOrderingGuard(5_000);
    expect(
      tsEpochGuard.acceptEvent(
        yieldEv({ generation: 2, updatedAtMs: 20_000, ttlMs: 5_000 }),
        20_000,
      ),
    ).toEqual({ accept: true });
    expect(
      tsEpochGuard.acceptEvent(resumeEv({ generation: 3 }), 20_100),
    ).toEqual({ accept: false, staleReason: "unsequenced_event" });
    expect(
      tsEpochGuard.acceptEvent(
        resumeEv({ generation: 3, updatedAtMs: 20_200 }),
        20_200,
      ),
    ).toEqual({ accept: true });
  });

  it("prevents POST /availability-events from downgrading host posture while gating PUT /availability behind internal bearer auth (R2)", async () => {
    const token = "avail-events-floor-r2-token";
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      localModelAvailable: true,
      airGapped: true,
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: true,
    });
    const app = createHybridRouterApp({
      ledger,
      runtimeBridge,
      availabilityEventToken: token,
    });

    // Pushed availability event attempting to downgrade host airgap/strict must NOT lower host floor.
    const pushDowngrade = await jsonReq(
      app,
      "POST",
      "/internal/v1/hybrid-router/availability-events",
      {
        kind: "memory_arbiter_yield",
        airGapped: false,
        privacyAirlockMode: "off",
        privacyAirlockEnabled: false,
        generation: 1,
        eventSeq: 1,
      },
      { authorization: `Bearer ${token}` },
    );
    expect(pushDowngrade.status).toBe(200);
    expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);
    expect(runtimeBridge.getPrivacyPosture()).toEqual({
      airGapped: true,
      privacyAirlockMode: "strict",
      privacyAirlockEnabled: true,
    });

    // Subsequent routing decision still fails closed (503 blocked, cloudForbidden:true).
    const postDecide = await jsonReq(
      app,
      "POST",
      "/internal/v1/hybrid-router/task-tier/decide",
      { task: "title_generation" },
    );
    expect(postDecide.status).toBe(503);
    expect(await postDecide.json()).toMatchObject({
      selectedTarget: "blocked",
      reason: "airgap_fail_closed_arbiter_yielded",
      cloudForbidden: true,
    });

    // Production mountLocalAiLabRoutes strictly gates PUT /availability behind node-services-internal bearer auth.
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "hybrid-router-3313-r2-"),
    );
    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-3313-r2-seed-0123456789abcdef",
    };
    const internalToken = serviceCredential("node-services-internal", env)!;
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: silentLogger(),
      environment: env,
      storageRoot: tempDir,
      omlxAvailabilitySync: false,
    });
    httpHost.finishStartup();
    try {
      handle.runtimeBridge.updateAvailability({
        airGapped: true,
        privacyAirlockMode: "strict",
      });
      const unauthPut = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/availability`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ airGapped: false, privacyAirlockMode: "off" }),
        },
      );
      expect(unauthPut.status).toBe(401);
      const wrongAuthPut = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/availability`,
        {
          method: "PUT",
          headers: {
            authorization: "Bearer wrong-internal-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ airGapped: false, privacyAirlockMode: "off" }),
        },
      );
      expect(wrongAuthPut.status).toBe(401);
      expect(handle.runtimeBridge.getPrivacyPosture()).toEqual({
        airGapped: true,
        privacyAirlockMode: "strict",
        privacyAirlockEnabled: true,
      });

      const authPut = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/availability`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${internalToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ airGapped: false, privacyAirlockMode: "off" }),
        },
      );
      expect(authPut.status).toBe(200);
      expect(handle.runtimeBridge.getPrivacyPosture()).toEqual({
        airGapped: false,
        privacyAirlockMode: "off",
        privacyAirlockEnabled: false,
      });
    } finally {
      await handle.stop();
      await httpHost.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects unsequenced events after seq-only or timestamp-only streams while preserving benign unsequenced-first flows", () => {
    // 1. Pure unsequenced flow works before any sequenced/timestamped event, then locks once sequenced.
    const guard = new AvailabilityOrderingGuard(5_000);
    expect(guard.acceptEvent(yieldEv(), 1_000)).toEqual({ accept: true });
    expect(guard.acceptEvent(resumeEv(), 1_100)).toEqual({ accept: true });

    // Upgrade from unsequenced to sequenced generation=1, eventSeq=1.
    expect(
      guard.acceptEvent(
        yieldEv({ generation: 1, eventSeq: 1, updatedAtMs: 1_200 }),
        1_200,
      ),
    ).toEqual({ accept: true });
    expect(guard.acceptEvent(resumeEv(), 1_300)).toEqual({
      accept: false,
      staleReason: "unsequenced_event",
    });

    // 2. Seq-only stream rejects unsequenced clobber.
    const seqGuard = new AvailabilityOrderingGuard(5_000);
    expect(seqGuard.acceptEvent(yieldEv({ eventSeq: 10 }), 2_000)).toEqual({
      accept: true,
    });
    expect(seqGuard.acceptEvent(resumeEv(), 2_100)).toEqual({
      accept: false,
      staleReason: "unsequenced_event",
    });

    // 3. Timestamp-only stream rejects completely unsequenced clobber but accepts monotonic timestamps.
    const tsGuard = new AvailabilityOrderingGuard(5_000);
    expect(tsGuard.acceptEvent(yieldEv({ updatedAtMs: 3_000 }), 3_000)).toEqual(
      { accept: true },
    );
    expect(tsGuard.acceptEvent(resumeEv(), 3_100)).toEqual({
      accept: false,
      staleReason: "unsequenced_event",
    });
    expect(
      tsGuard.acceptEvent(resumeEv({ updatedAtMs: 3_100 }), 3_100),
    ).toEqual({ accept: true });
  });

  it("blocks updatedAtMs:Number.MAX_SAFE_INTEGER poll poisoning, bounds extreme ttlMs, and recovers expired leases cleanly", async () => {
    // 1. Direct AvailabilityOrderingGuard exact Issue #3313 MAX_SAFE_INTEGER repro.
    const guard = new AvailabilityOrderingGuard(5_000);
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 1,
          eventSeq: 1,
          updatedAtMs: Number.MAX_SAFE_INTEGER,
          ttlMs: 1_000,
        }),
        10_000,
      ),
    ).toEqual({ accept: false, staleReason: "future_timestamp" });
    expect(guard.getSnapshot().lastEventUpdatedAtMs).toBeNull();

    // Even just 1ms past MAX_FUTURE_CLOCK_SKEW_MS is rejected.
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 1,
          eventSeq: 1,
          updatedAtMs: 10_000 + MAX_FUTURE_CLOCK_SKEW_MS + 1,
          ttlMs: 1_000,
        }),
        10_000,
      ),
    ).toEqual({ accept: false, staleReason: "future_timestamp" });

    // Valid yield event with 1s TTL + valid within-skew (+60s) timestamp is accepted.
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 1,
          eventSeq: 1,
          updatedAtMs: 10_000 + 60_000,
          ttlMs: 1_000,
        }),
        10_000,
      ),
    ).toEqual({ accept: true });
    expect(guard.getSnapshot().yieldLeaseExpiresAtMs).toBe(11_000);

    // Follow-up MAX_SAFE_INTEGER poison attempt (even on bumped generation) is rejected without poisoning.
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 99,
          eventSeq: 1,
          updatedAtMs: Number.MAX_SAFE_INTEGER,
          ttlMs: 1_000,
        }),
        10_500,
      ),
    ).toEqual({ accept: false, staleReason: "future_timestamp" });
    expect(guard.getSnapshot().lastEventUpdatedAtMs).toBe(70_000);

    // Poll right after 1s lease expiry recovers immediately even with +60s remote event clock skew!
    const snap = guard.getSnapshot();
    expect(
      guard.evaluatePoll({
        pollStartedArbiterGeneration: snap.arbiterGeneration,
        pollStartedLocalGeneration: snap.localModelGeneration,
        pollStartedAtMs: 11_500,
        nowMs: 12_000,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true, nextMemoryArbiterYielded: false });

    // 2. Direct extreme ttlMs (Number.MAX_SAFE_INTEGER) is strictly bounded to MAX_YIELD_LEASE_TTL_MS.
    const leaseGuard = new AvailabilityOrderingGuard(5_000);
    expect(
      leaseGuard.acceptEvent(
        yieldEv({
          generation: 1,
          eventSeq: 1,
          updatedAtMs: 20_000,
          ttlMs: Number.MAX_SAFE_INTEGER,
        }),
        20_000,
      ),
    ).toEqual({ accept: true });
    expect(leaseGuard.getSnapshot().yieldLeaseExpiresAtMs).toBe(
      20_000 + MAX_YIELD_LEASE_TTL_MS,
    );
    expect(
      leaseGuard.evaluatePoll({
        pollStartedArbiterGeneration:
          leaseGuard.getSnapshot().arbiterGeneration,
        pollStartedLocalGeneration:
          leaseGuard.getSnapshot().localModelGeneration,
        pollStartedAtMs: 20_000 + MAX_YIELD_LEASE_TTL_MS + 1,
        nowMs: 20_000 + MAX_YIELD_LEASE_TTL_MS + 100,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true, nextMemoryArbiterYielded: false });

    // 3. End-to-end syncer poll recovery stays healthy after a rejected MAX_SAFE_INTEGER push event.
    let clockMs = 50_000;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => clockMs,
    });
    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => clockMs,
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json({
          status: "ok",
          model_memory_used: 4 * 1024 ** 3,
          models: [
            {
              id: "qwen3-8b-4bit",
              model_type: "llm",
              loaded: true,
              memory_bytes: 4 * 1024 ** 3,
            },
          ],
        }),
    });

    try {
      await syncer.syncNow();
      expect(
        runtimeBridge.publishAvailabilityEvent({
          kind: "memory_arbiter_yield",
          generation: 1,
          eventSeq: 1,
          updatedAtMs: 50_000,
          ttlMs: 1_000,
        }).applied,
      ).toBe(true);
      expect(
        runtimeBridge.publishAvailabilityEvent({
          kind: "memory_arbiter_yield",
          generation: 1,
          eventSeq: 2,
          updatedAtMs: Number.MAX_SAFE_INTEGER,
          ttlMs: 1_000,
        }),
      ).toMatchObject({ applied: false, staleReason: "future_timestamp" });

      clockMs = 52_000;
      const recovered = await syncer.syncNow();
      expect(recovered.memoryArbiterYielded).toBe(false);
      expect(recovered.effectiveLocalAvailable).toBe(true);
    } finally {
      await syncer.stop();
    }
  });
});
