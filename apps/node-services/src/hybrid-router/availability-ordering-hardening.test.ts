import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AvailabilityOrderingGuard,
  classifyTaskTier,
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  evaluateTaskTierPolicy,
  MAX_AVAILABILITY_EVENT_SEQ,
  MAX_AVAILABILITY_EVENT_SEQ_JUMP,
  MAX_AVAILABILITY_GENERATION,
  MAX_AVAILABILITY_GENERATION_JUMP,
  parseAvailabilityPushEvent,
  startOmlxAvailabilitySync,
  type RoutableTaskKind,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), "hybrid-router-ordering-hardening-"),
  );
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({
    service: "hybrid-router-ordering-hardening-test",
    level: "off",
  });
}

function postEvent(
  app: ReturnType<typeof createHybridRouterApp>,
  payload: Record<string, unknown>,
) {
  return app.request("/internal/v1/hybrid-router/availability-events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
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

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("AvailabilityOrderingGuard counter bounds and forward-jump DoS resistance", () => {
  it("rejects out-of-range generation and eventSeq at the parser boundary", () => {
    for (const payload of [
      {
        kind: "memory_arbiter_resume",
        generation: Number.MAX_SAFE_INTEGER,
        eventSeq: 1,
      },
      {
        kind: "memory_arbiter_resume",
        generation: 5,
        eventSeq: Number.MAX_SAFE_INTEGER,
      },
      {
        kind: "memory_arbiter_resume",
        generation: Number.MAX_SAFE_INTEGER,
        eventSeq: Number.MAX_SAFE_INTEGER,
      },
      {
        kind: "memory_arbiter_yield",
        generation: MAX_AVAILABILITY_GENERATION + 1,
        eventSeq: 1,
      },
      {
        kind: "memory_arbiter_yield",
        generation: 1,
        eventSeq: MAX_AVAILABILITY_EVENT_SEQ + 1,
      },
      { kind: "memory_arbiter_yield", generation: -1 },
      { kind: "memory_arbiter_yield", eventSeq: -1 },
      { kind: "memory_arbiter_yield", generation: 1.5 },
      { kind: "memory_arbiter_yield", eventSeq: Number.POSITIVE_INFINITY },
    ]) {
      const parsed = parseAvailabilityPushEvent(payload);
      expect(parsed.ok).toBe(false);
    }

    expect(
      parseAvailabilityPushEvent({
        kind: "memory_arbiter_yield",
        generation: MAX_AVAILABILITY_GENERATION,
        eventSeq: MAX_AVAILABILITY_EVENT_SEQ,
      }).ok,
    ).toBe(true);
  });

  it("blocks MAX_SAFE_INTEGER and excessive forward-jump poisoning in direct acceptEvent without latching cursors", () => {
    const guard = new AvailabilityOrderingGuard(5_000);

    // Cold-start events exceeding hard ceilings must reject without latching.
    expect(
      guard.acceptEvent(
        resumeEv({
          generation: Number.MAX_SAFE_INTEGER,
          eventSeq: Number.MAX_SAFE_INTEGER,
          updatedAtMs: 100_000,
        }),
        100_000,
      ),
    ).toEqual({ accept: false, staleReason: "generation_out_of_range" });
    expect(
      guard.acceptEvent(
        resumeEv({
          generation: MAX_AVAILABILITY_GENERATION + 1,
          eventSeq: 1,
          updatedAtMs: 100_000,
        }),
        100_000,
      ),
    ).toEqual({ accept: false, staleReason: "generation_out_of_range" });
    expect(
      guard.acceptEvent(
        resumeEv({
          generation: 1,
          eventSeq: MAX_AVAILABILITY_EVENT_SEQ + 1,
          updatedAtMs: 100_000,
        }),
        100_000,
      ),
    ).toEqual({ accept: false, staleReason: "event_seq_out_of_range" });
    expect(guard.getSnapshot()).toMatchObject({
      generation: 0,
      pushedGeneration: null,
      lastEventSeq: null,
    });

    // Establish legitimate anchor: generation=5, eventSeq=10.
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 5,
          eventSeq: 10,
          updatedAtMs: 100_000,
          ttlMs: 5_000,
        }),
        100_000,
      ),
    ).toEqual({ accept: true });

    // Poisoning attempts against anchored guard must all fail closed without latching.
    expect(
      guard.acceptEvent(
        resumeEv({
          generation: Number.MAX_SAFE_INTEGER,
          eventSeq: Number.MAX_SAFE_INTEGER,
          updatedAtMs: 100_100,
        }),
        100_100,
      ),
    ).toEqual({ accept: false, staleReason: "generation_out_of_range" });

    expect(
      guard.acceptEvent(
        resumeEv({
          generation: 5,
          eventSeq: Number.MAX_SAFE_INTEGER,
          updatedAtMs: 100_100,
        }),
        100_100,
      ),
    ).toEqual({ accept: false, staleReason: "event_seq_out_of_range" });

    expect(
      guard.acceptEvent(
        resumeEv({
          generation: 5 + MAX_AVAILABILITY_GENERATION_JUMP + 1,
          eventSeq: 1,
          updatedAtMs: 100_100,
        }),
        100_100,
      ),
    ).toEqual({ accept: false, staleReason: "generation_out_of_range" });

    expect(
      guard.acceptEvent(
        resumeEv({
          generation: 5,
          eventSeq: 10 + MAX_AVAILABILITY_EVENT_SEQ_JUMP + 1,
          updatedAtMs: 100_100,
        }),
        100_100,
      ),
    ).toEqual({ accept: false, staleReason: "event_seq_out_of_range" });

    // New epoch with excessive eventSeq jump above anchor must reject without latching generation either.
    expect(
      guard.acceptEvent(
        resumeEv({
          generation: 6,
          eventSeq: 10 + MAX_AVAILABILITY_EVENT_SEQ_JUMP + 1,
          updatedAtMs: 100_100,
        }),
        100_100,
      ),
    ).toEqual({ accept: false, staleReason: "event_seq_out_of_range" });

    expect(guard.getSnapshot()).toMatchObject({
      generation: 1,
      pushedGeneration: 5,
      lastEventSeq: 10,
      yieldLeaseExpiresAtMs: 105_000,
    });

    // Subsequent legitimate same-epoch and next-epoch transitions succeed immediately.
    expect(
      guard.acceptEvent(
        resumeEv({
          generation: 5,
          eventSeq: 11,
          updatedAtMs: 100_200,
        }),
        100_200,
      ),
    ).toEqual({ accept: true });

    // Exact boundary forward jumps for modest missed-event recovery succeed cleanly.
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 5,
          eventSeq: 11 + MAX_AVAILABILITY_EVENT_SEQ_JUMP,
          updatedAtMs: 100_300,
        }),
        100_300,
      ),
    ).toEqual({ accept: true });

    expect(
      guard.acceptEvent(
        resumeEv({
          generation: 5 + MAX_AVAILABILITY_GENERATION_JUMP,
          eventSeq: 1,
          updatedAtMs: 100_400,
        }),
        100_400,
      ),
    ).toEqual({ accept: true });
  });

  it("establishes cold-start baselines from long-running daemons over HTTP and fs_signal while still blocking post-anchor jump poisoning", async () => {
    // 1. Cold-start HTTP: high generation (2000) and high eventSeq (50000) both anchor cleanly.
    let clockMs = 200_000;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const bridgeGen = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => clockMs,
    });
    const appGen = createHybridRouterApp({ ledger, runtimeBridge: bridgeGen });

    const coldHighGen = await postEvent(appGen, {
      kind: "memory_arbiter_yield",
      generation: 2_000,
      eventSeq: 1,
      updatedAtMs: clockMs,
    });
    expect(coldHighGen.status).toBe(200);
    expect(await coldHighGen.json()).toMatchObject({
      applied: true,
      ordering: { pushed_generation: 2_000, last_event_seq: 1 },
      runtime_availability: { memoryArbiterYielded: true },
    });

    // 2. Cold-start HTTP with high eventSeq=50000, supporting global monotonic seq AND per-epoch reset.
    const bridgeSeq = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => clockMs,
    });
    const appSeq = createHybridRouterApp({ ledger, runtimeBridge: bridgeSeq });

    const coldHighSeq = await postEvent(appSeq, {
      kind: "memory_arbiter_yield",
      generation: 5,
      eventSeq: 50_000,
      updatedAtMs: clockMs,
    });
    expect(coldHighSeq.status).toBe(200);
    expect(await coldHighSeq.json()).toMatchObject({
      applied: true,
      ordering: { pushed_generation: 5, last_event_seq: 50_000 },
      runtime_availability: { memoryArbiterYielded: true },
    });

    // Post-anchor poisoning jumps are rejected without latching.
    clockMs = 200_050;
    const poisonGenJump = await postEvent(appSeq, {
      kind: "memory_arbiter_resume",
      generation: 5_000,
      eventSeq: 50_002,
      updatedAtMs: clockMs,
    });
    expect(poisonGenJump.status).toBe(200);
    expect(await poisonGenJump.json()).toMatchObject({
      applied: false,
      stale_reason: "generation_out_of_range",
      ordering: { pushed_generation: 5, last_event_seq: 50_000 },
    });

    const poisonSeqJump = await postEvent(appSeq, {
      kind: "memory_arbiter_resume",
      generation: 5,
      eventSeq: 90_000,
      updatedAtMs: clockMs,
    });
    expect(poisonSeqJump.status).toBe(200);
    expect(await poisonSeqJump.json()).toMatchObject({
      applied: false,
      stale_reason: "event_seq_out_of_range",
      ordering: { pushed_generation: 5, last_event_seq: 50_000 },
    });

    // Next epoch with monotonic global seq (50000 -> 50001) and next epoch with reset seq (1) both succeed.
    clockMs = 200_100;
    const globalMonoNext = await postEvent(appSeq, {
      kind: "memory_arbiter_resume",
      generation: 6,
      eventSeq: 50_001,
      updatedAtMs: clockMs,
    });
    expect(globalMonoNext.status).toBe(200);
    expect(await globalMonoNext.json()).toMatchObject({
      applied: true,
      ordering: { pushed_generation: 6, last_event_seq: 50_001 },
      runtime_availability: { memoryArbiterYielded: false },
    });

    clockMs = 200_150;
    const epochResetNext = await postEvent(appSeq, {
      kind: "memory_arbiter_yield",
      generation: 7,
      eventSeq: 1,
      updatedAtMs: clockMs,
    });
    expect(epochResetNext.status).toBe(200);
    expect(await epochResetNext.json()).toMatchObject({
      applied: true,
      ordering: { pushed_generation: 7, last_event_seq: 1 },
      runtime_availability: { memoryArbiterYielded: true },
    });

    // 3. Cold-start fs_signal with high generation/eventSeq yields immediately in <100ms.
    const dir = await makeTempDir();
    const signalFile = path.join(dir, "memory-arbiter-event.json");
    const bridgeFs = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const syncer = startOmlxAvailabilitySync({
      runtimeBridge: bridgeFs,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      availabilityEventFile: signalFile,
      environment: {},
      pollIntervalMs: 60_000,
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
      const tmp = `${signalFile}.tmp`;
      await writeFile(
        tmp,
        JSON.stringify({
          kind: "memory_arbiter_yield",
          generation: 2_000,
          eventSeq: 50_000,
        }),
        "utf8",
      );
      await rename(tmp, signalFile);
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("cold-start fs_signal yield timed out")),
          95,
        );
        const check = (): void => {
          if (bridgeFs.getAvailability().memoryArbiterYielded) {
            clearTimeout(deadline);
            resolve();
            return;
          }
          setTimeout(check, 2);
        };
        check();
      });
      expect(bridgeFs.getAvailabilityOrdering()).toMatchObject({
        pushedGeneration: 2_000,
        lastEventSeq: 50_000,
      });
    } finally {
      await syncer.stop();
    }
  });

  it("blocks HTTP POST poisoning with and without bearer auth while preserving PUT /availability replay protection", async () => {
    let clockMs = 100_000;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => clockMs,
    });
    // Loopback HTTP app with availabilityEventToken unset (reproduces unauthenticated loopback push).
    const app = createHybridRouterApp({ ledger, runtimeBridge });

    const baselinePush = await postEvent(app, {
      kind: "memory_arbiter_yield",
      generation: 5,
      eventSeq: 10,
      updatedAtMs: 100_000,
    });
    expect(baselinePush.status).toBe(200);
    expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);

    // MAX_SAFE_INTEGER payloads fail closed with HTTP 400 and never mutate ordering cursors.
    for (const badPayload of [
      {
        kind: "memory_arbiter_resume",
        generation: Number.MAX_SAFE_INTEGER,
        eventSeq: Number.MAX_SAFE_INTEGER,
        updatedAtMs: 100_100,
      },
      {
        kind: "memory_arbiter_resume",
        generation: 5,
        eventSeq: Number.MAX_SAFE_INTEGER,
        updatedAtMs: 100_100,
      },
    ]) {
      const res = await postEvent(app, badPayload);
      expect(res.status).toBe(400);
    }

    // Excessive jump below the parser ceiling is rejected cleanly by the guard without latching.
    clockMs = 100_100;
    const jumpRes = await postEvent(app, {
      kind: "memory_arbiter_resume",
      generation: 500_000,
      eventSeq: 1,
      updatedAtMs: 100_100,
    });
    expect(jumpRes.status).toBe(200);
    expect(await jumpRes.json()).toMatchObject({
      applied: false,
      stale_reason: "generation_out_of_range",
      ordering: {
        pushed_generation: 5,
        last_event_seq: 10,
      },
      runtime_availability: {
        memoryArbiterYielded: true,
      },
    });

    // Authoritative PUT /availability updates state without dropping stale-replay protection.
    clockMs = 100_150;
    const putRes = await app.request(
      "/internal/v1/hybrid-router/availability",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ memoryArbiterYielded: false }),
      },
    );
    expect(putRes.status).toBe(200);
    expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(false);

    // Stale pre-PUT push event is still rejected.
    const staleReplay = await postEvent(app, {
      kind: "memory_arbiter_yield",
      generation: 5,
      eventSeq: 9,
      updatedAtMs: 99_900,
    });
    expect(staleReplay.status).toBe(200);
    expect(await staleReplay.json()).toMatchObject({
      applied: false,
      stale_reason: "stale_event_seq",
      runtime_availability: { memoryArbiterYielded: false },
    });

    // Legitimate next-epoch event succeeds after both poison attempts and PUT /availability.
    clockMs = 100_200;
    const nextLegit = await postEvent(app, {
      kind: "memory_arbiter_yield",
      generation: 6,
      eventSeq: 1,
      updatedAtMs: 100_200,
    });
    expect(nextLegit.status).toBe(200);
    expect(await nextLegit.json()).toMatchObject({
      applied: true,
      ordering: { pushed_generation: 6, last_event_seq: 1 },
      runtime_availability: { memoryArbiterYielded: true },
    });
  });

  it("drops MAX_SAFE_INTEGER and jump-poisoned fs_signal files while delivering subsequent legitimate signals in <100ms", async () => {
    const dir = await makeTempDir();
    const signalFile = path.join(dir, "memory-arbiter-event.json");
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      availabilityEventFile: signalFile,
      environment: {},
      pollIntervalMs: 60_000,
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

    const atomicWrite = async (payload: Record<string, unknown>) => {
      const tmp = `${signalFile}.tmp`;
      await writeFile(tmp, JSON.stringify(payload), "utf8");
      await rename(tmp, signalFile);
    };

    try {
      await syncer.syncNow();
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        generation: 5,
        eventSeq: 10,
      });

      // Poison attempt 1: MAX_SAFE_INTEGER via fs_signal.
      await atomicWrite({
        kind: "memory_arbiter_resume",
        generation: Number.MAX_SAFE_INTEGER,
        eventSeq: Number.MAX_SAFE_INTEGER,
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(runtimeBridge.getAvailabilityOrdering()).toMatchObject({
        pushedGeneration: 5,
        lastEventSeq: 10,
      });
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);

      // Poison attempt 2: massive jump via fs_signal.
      await atomicWrite({
        kind: "memory_arbiter_resume",
        generation: 500_000,
        eventSeq: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(runtimeBridge.getAvailabilityOrdering()).toMatchObject({
        pushedGeneration: 5,
        lastEventSeq: 10,
      });
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);

      // Legitimate next-epoch resume arrives via fs_signal and applies in <100ms.
      const t0 = performance.now();
      await atomicWrite({
        kind: "memory_arbiter_resume",
        generation: 6,
        eventSeq: 1,
      });
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("fs_signal legitimate resume timed out")),
          95,
        );
        const check = (): void => {
          if (!runtimeBridge.getAvailability().memoryArbiterYielded) {
            clearTimeout(deadline);
            resolve();
            return;
          }
          setTimeout(check, 2);
        };
        check();
      });
      expect(performance.now() - t0).toBeLessThan(100);
      expect(runtimeBridge.getAvailabilityOrdering()).toMatchObject({
        pushedGeneration: 6,
        lastEventSeq: 1,
      });
    } finally {
      await syncer.stop();
    }
  });
});

describe("AvailabilityOrderingGuard monotonic lease clock and wall-clock rollback hardening", () => {
  it("expires yield lease immediately when wall clock steps back -600s without an injected monotonic clock", () => {
    const guard = new AvailabilityOrderingGuard(5_000);
    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 1,
          eventSeq: 1,
          updatedAtMs: 1_000_000,
          ttlMs: 1_000,
        }),
        1_000_000,
      ),
    ).toEqual({ accept: true });

    const snap = guard.getSnapshot();
    // Host wall clock rolls back -600s to 400_000 and 5 minutes later reads 700_000.
    // Live probe still reporting yielded=true stays yielded.
    expect(
      guard.evaluatePoll({
        pollStartedArbiterGeneration: snap.arbiterGeneration,
        pollStartedLocalGeneration: snap.localModelGeneration,
        pollStartedAtMs: 699_900,
        nowMs: 700_000,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
        probedMemoryArbiterYielded: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true });

    // Live probe confirming local model available clears yield immediately instead of stalling for Delta + ttlMs.
    expect(
      guard.evaluatePoll({
        pollStartedArbiterGeneration: snap.arbiterGeneration,
        pollStartedLocalGeneration: snap.localModelGeneration,
        pollStartedAtMs: 699_900,
        nowMs: 700_000,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true, nextMemoryArbiterYielded: false });
  });

  it("tracks exact lease duration using monotonic clock across NTP wall-clock rollback and forward jumps", () => {
    let monoMs = 50_000;
    const guard = new AvailabilityOrderingGuard({
      defaultYieldLeaseTtlMs: 5_000,
      monotonicNow: () => monoMs,
    });

    expect(
      guard.acceptEvent(
        yieldEv({
          generation: 1,
          eventSeq: 1,
          updatedAtMs: 1_000_000,
          ttlMs: 1_000,
        }),
        1_000_000,
      ),
    ).toEqual({ accept: true });
    const snap = guard.getSnapshot();

    // Wall clock rolls back -600s to 400_000; only 100ms of monotonic time elapsed -> lease stays active.
    monoMs = 50_100;
    expect(
      guard.evaluatePoll({
        pollStartedArbiterGeneration: snap.arbiterGeneration,
        pollStartedLocalGeneration: snap.localModelGeneration,
        pollStartedAtMs: 400_050,
        nowMs: 400_100,
        pollStartedMonotonicMs: 50_050,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true });

    // Wall clock jumps forward +600s to 1_600_200; only 200ms monotonic elapsed -> lease stays active.
    monoMs = 50_200;
    expect(
      guard.evaluatePoll({
        pollStartedArbiterGeneration: snap.arbiterGeneration,
        pollStartedLocalGeneration: snap.localModelGeneration,
        pollStartedAtMs: 1_600_150,
        nowMs: 1_600_200,
        pollStartedMonotonicMs: 50_150,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true });

    // Poll started monotonically before the yield event is rejected as mid-poll even after TTL.
    monoMs = 51_500;
    expect(
      guard.evaluatePoll({
        pollStartedArbiterGeneration: snap.arbiterGeneration,
        pollStartedLocalGeneration: snap.localModelGeneration,
        pollStartedAtMs: 700_000,
        nowMs: 700_100,
        pollStartedMonotonicMs: 49_950,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true });

    // After monotonic TTL expires (even with wall clock rolled back to 700_000), lease expires immediately.
    monoMs = 350_000;
    expect(
      guard.evaluatePoll({
        pollStartedArbiterGeneration: snap.arbiterGeneration,
        pollStartedLocalGeneration: snap.localModelGeneration,
        pollStartedAtMs: 699_900,
        nowMs: 700_000,
        pollStartedMonotonicMs: 349_900,
        currentMemoryArbiterYielded: true,
        probedLocalModelAvailable: true,
      }),
    ).toEqual({ allowLocalModelUpdate: true, nextMemoryArbiterYielded: false });
  });

  it("reconciles end-to-end syncer poll after NTP wall-clock rollback using bridge monotonic clock", async () => {
    let wallMs = 1_000_000;
    let monoMs = 10_000;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => wallMs,
      monotonicNow: () => monoMs,
    });
    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => wallMs,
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
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        generation: 1,
        eventSeq: 1,
        updatedAtMs: 1_000_000,
        ttlMs: 1_000,
      });
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);

      // Wall clock rolls back -600s to 400_000; within monotonic 1s TTL -> still yielded.
      wallMs = 400_200;
      monoMs = 10_200;
      const withinLease = await syncer.syncNow();
      expect(withinLease.memoryArbiterYielded).toBe(true);

      // 5 minutes later (wall=700_000 still < 1_000_000, mono=+300_000ms) -> recovered immediately.
      wallMs = 700_000;
      monoMs = 310_000;
      const recovered = await syncer.syncNow();
      expect(recovered.memoryArbiterYielded).toBe(false);
      expect(recovered.effectiveLocalAvailable).toBe(true);
    } finally {
      await syncer.stop();
    }
  });

  it("uses performance.now() monotonically by default in production runtimeBridge even when Date.now steps backward", async () => {
    let fakeWallNow = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => fakeWallNow);

    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      defaultYieldLeaseTtlMs: 50,
    });
    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      environment: {},
      pollIntervalMs: 60_000,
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
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        generation: 1,
        eventSeq: 1,
        ttlMs: 50,
      });

      // Step Date.now backward by -600s immediately.
      fakeWallNow = 400_000;
      await new Promise((resolve) => setTimeout(resolve, 65));
      fakeWallNow = 400_065;
      const recovered = await syncer.syncNow();
      expect(recovered.memoryArbiterYielded).toBe(false);
      expect(recovered.effectiveLocalAvailable).toBe(true);
    } finally {
      await syncer.stop();
    }
  });
});

describe("classifyTaskTier defensive fallback for untyped runtime callers", () => {
  it("falls back safely to interactive_reasoning without throwing TypeError on unknown selectors", () => {
    expect(
      classifyTaskTier({ task: "unknown_task" as RoutableTaskKind }),
    ).toEqual({
      task: "interactive_chat",
      tier: "interactive_reasoning",
      hybridTaskKind: "interactive_chat",
    });

    expect(
      classifyTaskTier({
        task: "unknown_task" as RoutableTaskKind,
        effort: "high",
      }),
    ).toEqual({
      task: "deep_coding",
      tier: "interactive_reasoning",
      hybridTaskKind: "deep_coding",
    });

    expect(
      classifyTaskTier({
        modelCallKind: "__proto__" as never,
      }),
    ).toEqual({
      task: "interactive_chat",
      tier: "interactive_reasoning",
      hybridTaskKind: "interactive_chat",
    });

    expect(
      classifyTaskTier({
        runKind: "unrecognized_run" as never,
      }),
    ).toEqual({
      task: "interactive_chat",
      tier: "interactive_reasoning",
      hybridTaskKind: "interactive_chat",
    });

    // Explicit unknown task must not fall through to lower-tier modelCallKind or runKind.
    expect(
      classifyTaskTier({
        task: "unknown" as RoutableTaskKind,
        modelCallKind: "triage",
      }),
    ).toEqual({
      task: "interactive_chat",
      tier: "interactive_reasoning",
      hybridTaskKind: "interactive_chat",
    });

    expect(
      classifyTaskTier({
        task: "unknown" as RoutableTaskKind,
        modelCallKind: "triage",
        effort: "high",
      }),
    ).toEqual({
      task: "deep_coding",
      tier: "interactive_reasoning",
      hybridTaskKind: "deep_coding",
    });

    // Strict privacy posture remains fail-closed even with unknown programmatic task.
    expect(
      evaluateTaskTierPolicy({
        task: "unknown_task" as RoutableTaskKind,
        localModelAvailable: false,
        memoryArbiterYielded: false,
        privacyAirlockMode: "strict",
      }),
    ).toMatchObject({
      selectedTarget: "blocked",
      cloudForbidden: true,
    });
  });
});
