import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import {
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  MAX_AVAILABILITY_EVENT_BODY_BYTES,
  startOmlxAvailabilitySync,
  type AvailabilityEventApplyResult,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), "hybrid-router-avail-events-"),
  );
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({
    service: "hybrid-router-events-test",
    level: "off",
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Seam 4B event-driven memoryArbiterYielded propagation (<100ms) and staleness guards", () => {
  it("flips memoryArbiterYielded and effectiveLocalAvailable in <100ms across in-process hook, loopback HTTP push, and fs.watch signal file without waiting for 15s poll", async () => {
    const dir = await makeTempDir();
    const signalFile = path.join(dir, "memory-arbiter-event.json");
    const token = "seam4b-internal-event-secret-token";
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const observedEvents: AvailabilityEventApplyResult[] = [];
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    const unsubscribe = runtimeBridge.onAvailabilityEvent((event) => {
      observedEvents.push(event);
    });
    const app = createHybridRouterApp({
      ledger,
      runtimeBridge,
      availabilityEventToken: token,
    });

    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      availabilityEventFile: signalFile,
      environment: {},
      pollIntervalMs: 15_000,
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json({
          model_memory_used: 6 * 1024 ** 3,
          models: [
            {
              id: "qwen3-8b-4bit",
              model_type: "llm",
              loaded: true,
              memory_bytes: 6 * 1024 ** 3,
            },
          ],
        }),
    });

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const host = req.headers.host ?? "127.0.0.1";
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }
        const request = new Request(`http://${host}${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
        });
        void Promise.resolve(app.fetch(request)).then(async (response) => {
          res.statusCode = response.status;
          response.headers.forEach((value, key) => res.setHeader(key, value));
          const buf = Buffer.from(await response.arrayBuffer());
          res.end(buf);
        });
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const initial = await syncer.syncNow();
      expect(initial.localModelAvailable).toBe(true);
      expect(initial.memoryArbiterYielded).toBe(false);
      expect(initial.effectiveLocalAvailable).toBe(true);

      // 1. In-process hook (<100ms).
      const t0 = performance.now();
      const inProcYield = runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        eventSeq: 1,
        updatedAtMs: 1_000,
        ttlMs: 30_000,
        reason: "multimodal_burst",
      });
      const inProcElapsedMs = performance.now() - t0;
      expect(inProcElapsedMs).toBeLessThan(100);
      expect(inProcYield.applied).toBe(true);
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);
      expect(runtimeBridge.getAvailability().effectiveLocalAvailable).toBe(
        false,
      );

      // 2. Real loopback HTTP push endpoint (<100ms).
      const t1 = performance.now();
      const httpResumeRes = await fetch(
        `http://127.0.0.1:${String(port)}/internal/v1/hybrid-router/availability-events`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: "memory_arbiter_resume",
            eventSeq: 2,
            updatedAtMs: 1_050,
          }),
        },
      );
      const httpElapsedMs = performance.now() - t1;
      expect(httpResumeRes.status).toBe(200);
      expect(httpElapsedMs).toBeLessThan(100);
      const httpResumeJson = (await httpResumeRes.json()) as {
        applied: boolean;
        runtime_availability: {
          memoryArbiterYielded: boolean;
          effectiveLocalAvailable: boolean;
        };
      };
      expect(httpResumeJson.applied).toBe(true);
      expect(httpResumeJson.runtime_availability.memoryArbiterYielded).toBe(
        false,
      );
      expect(httpResumeJson.runtime_availability.effectiveLocalAvailable).toBe(
        true,
      );

      // 3. Atomic filesystem signal file watched via fs.watch (<100ms).
      const tmpSignal = `${signalFile}.tmp`;
      await writeFile(
        tmpSignal,
        JSON.stringify({
          kind: "memory_arbiter_yield",
          eventSeq: 3,
          updatedAtMs: 1_100,
          ttlMs: 30_000,
        }),
        "utf8",
      );
      const t2 = performance.now();
      await rename(tmpSignal, signalFile);
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("fs.watch propagation exceeded 100ms")),
          95,
        );
        const check = (): void => {
          if (runtimeBridge.getAvailability().memoryArbiterYielded) {
            clearTimeout(deadline);
            resolve();
            return;
          }
          setTimeout(check, 2);
        };
        check();
      });
      const fsElapsedMs = performance.now() - t2;
      expect(fsElapsedMs).toBeLessThan(100);
      expect(runtimeBridge.getAvailability().effectiveLocalAvailable).toBe(
        false,
      );
      expect(observedEvents.length).toBeGreaterThanOrEqual(3);
    } finally {
      unsubscribe();
      await syncer.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("prevents older in-flight poll responses and out-of-order push events from overwriting newer pushed yield/resume state", async () => {
    let clockMs = 1_000;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => clockMs,
    });

    let blockNextProbe = false;
    let probedYieldedFlag: boolean | undefined = false;
    let releaseBlockedProbe: (() => void) | undefined;

    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => clockMs,
      logger: silentLogger(),
      fetchImpl: async () => {
        if (blockNextProbe) {
          await new Promise<void>((resolve) => {
            releaseBlockedProbe = resolve;
          });
        }
        return Response.json({
          status: "ok",
          ...(probedYieldedFlag !== undefined
            ? { memory_arbiter_yielded: probedYieldedFlag }
            : {}),
          model_memory_used: 8 * 1024 ** 3,
          models: [
            {
              id: "qwen3-14b-4bit",
              model_type: "llm",
              loaded: true,
              memory_bytes: 8 * 1024 ** 3,
            },
          ],
        });
      },
    });

    try {
      await syncer.syncNow();
      expect(runtimeBridge.getAvailability().effectiveLocalAvailable).toBe(
        true,
      );

      // 1. Start Poll A while un-yielded, push memoryArbiterYielded=true mid-flight, then finish Poll A reporting memory_arbiter_yielded=false.
      blockNextProbe = true;
      probedYieldedFlag = false;
      clockMs = 2_000;
      const inFlightPollA = syncer.syncNow();
      await new Promise((resolve) => setTimeout(resolve, 5));

      clockMs = 2_015;
      const pushedYield = runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        generation: 1,
        eventSeq: 10,
        updatedAtMs: 2_015,
        ttlMs: 20_000,
      });
      expect(pushedYield.applied).toBe(true);
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);
      expect(runtimeBridge.getAvailability().effectiveLocalAvailable).toBe(
        false,
      );

      clockMs = 2_060;
      releaseBlockedProbe?.();
      const afterStalePollA = await inFlightPollA;
      expect(afterStalePollA.memoryArbiterYielded).toBe(true);
      expect(afterStalePollA.effectiveLocalAvailable).toBe(false);

      // 2. Start Poll B while yielded, push memoryArbiterYielded=false mid-flight, then finish Poll B reporting memory_arbiter_yielded=true.
      probedYieldedFlag = true;
      clockMs = 3_000;
      const inFlightPollB = syncer.syncNow();
      await new Promise((resolve) => setTimeout(resolve, 5));

      clockMs = 3_010;
      const pushedResume = runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        generation: 1,
        eventSeq: 11,
        updatedAtMs: 3_010,
      });
      expect(pushedResume.applied).toBe(true);
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(false);
      expect(runtimeBridge.getAvailability().effectiveLocalAvailable).toBe(
        true,
      );

      clockMs = 3_040;
      releaseBlockedProbe?.();
      const afterStalePollB = await inFlightPollB;
      expect(afterStalePollB.memoryArbiterYielded).toBe(false);
      expect(afterStalePollB.effectiveLocalAvailable).toBe(true);

      // 3. Stale eventSeq, stale timestamp, and stale generation are rejected without state mutation.
      const dupSeq = runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        generation: 1,
        eventSeq: 11,
        updatedAtMs: 4_000,
      });
      expect(dupSeq.applied).toBe(false);
      expect(dupSeq.staleReason).toBe("stale_event_seq");
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(false);

      const staleTs = runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        generation: 1,
        updatedAtMs: 2_500,
      });
      expect(staleTs.applied).toBe(false);
      expect(staleTs.staleReason).toBe("stale_timestamp");
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(false);

      // Daemon restart advances generation (1 -> 2) and resets eventSeq to 1 cleanly.
      clockMs = 5_000;
      const nextEpoch = runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        generation: 2,
        eventSeq: 1,
        updatedAtMs: 5_000,
      });
      expect(nextEpoch.applied).toBe(true);
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);

      const oldGen = runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        generation: 1,
        eventSeq: 999,
        updatedAtMs: 9_000,
      });
      expect(oldGen.applied).toBe(false);
      expect(oldGen.staleReason).toBe("stale_generation");
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);
    } finally {
      blockNextProbe = false;
      releaseBlockedProbe?.();
      await syncer.stop();
    }
  });

  it("reconciles expired yield lease via periodic polling when daemon omits resume or crashes", async () => {
    let clockMs = 10_000;
    let daemonStillReportsYielded = false;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => clockMs,
      defaultYieldLeaseTtlMs: 4_000,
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
          ...(daemonStillReportsYielded
            ? { memory_arbiter_yielded: true }
            : {}),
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

      // Push yield with explicit ttlMs=2000 (expires at 12_000).
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        eventSeq: 1,
        updatedAtMs: 10_000,
        ttlMs: 2_000,
      });
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);

      // Before lease expiry (11_500 < 12_000), periodic poll preserves yielded=true.
      clockMs = 11_500;
      const duringLease = await syncer.syncNow();
      expect(duringLease.memoryArbiterYielded).toBe(true);
      expect(duringLease.effectiveLocalAvailable).toBe(false);

      // After lease expiry, if daemon still reports memory_arbiter_yielded=true, keep yielded=true.
      daemonStillReportsYielded = true;
      clockMs = 12_500;
      const stillYieldedOnDaemon = await syncer.syncNow();
      expect(stillYieldedOnDaemon.memoryArbiterYielded).toBe(true);

      // Once daemon reports un-yielded again after lease expiry, periodic poll reconciles back to false!
      daemonStillReportsYielded = false;
      clockMs = 13_000;
      const reconciled = await syncer.syncNow();
      expect(reconciled.memoryArbiterYielded).toBe(false);
      expect(reconciled.effectiveLocalAvailable).toBe(true);

      // Push yield WITHOUT ttlMs (uses bounded defaultYieldLeaseTtlMs=4000) -> daemon crashes -> reconciles after 4000ms.
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        eventSeq: 2,
        updatedAtMs: 13_000,
      });
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(true);
      clockMs = 17_500;
      const crashRecovered = await syncer.syncNow();
      expect(crashRecovered.memoryArbiterYielded).toBe(false);
      expect(crashRecovered.effectiveLocalAvailable).toBe(true);
    } finally {
      await syncer.stop();
    }
  });

  it("fails closed (400/401/403/413) on unauthorized, non-loopback, malformed, oversized, or symlinked events without mutating state", async () => {
    const dir = await makeTempDir();
    const realTarget = path.join(dir, "target.json");
    const symlinkSignal = path.join(dir, "symlink-event.json");
    await writeFile(
      realTarget,
      JSON.stringify({ kind: "memory_arbiter_yield", eventSeq: 99 }),
      "utf8",
    );
    await symlink(realTarget, symlinkSignal);

    const token = "strict-bearer-secret-4b";
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
    });
    runtimeBridge.updateAvailability({
      localModelAvailable: true,
      memoryArbiterYielded: false,
      activeLocalModelId: "qwen3-14b-4bit",
      activeLocalModelBytes: 8 * 1024 ** 3,
    });

    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      availabilityEventFile: symlinkSignal,
      loopbackLlmUrl: "http://127.0.0.1:8000",
      environment: {},
      pollIntervalMs: 60_000,
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json({
          model_memory_used: 8 * 1024 ** 3,
          models: [
            {
              id: "qwen3-14b-4bit",
              model_type: "llm",
              loaded: true,
              memory_bytes: 8 * 1024 ** 3,
            },
          ],
        }),
    });

    const app = createHybridRouterApp({
      ledger,
      runtimeBridge,
      availabilityEventToken: token,
    });

    try {
      await syncer.syncNow();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const baseline = runtimeBridge.getAvailability();
      expect(baseline.memoryArbiterYielded).toBe(false);

      // Missing bearer -> 401.
      const noAuth = await app.request(
        "/internal/v1/hybrid-router/availability-events",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "memory_arbiter_yield" }),
        },
      );
      expect(noAuth.status).toBe(401);

      // Wrong bearer -> 403.
      const wrongAuth = await app.request(
        "/internal/v1/hybrid-router/availability-events",
        {
          method: "POST",
          headers: {
            authorization: "Bearer wrong-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ kind: "memory_arbiter_yield" }),
        },
      );
      expect(wrongAuth.status).toBe(403);

      // Non-loopback URL / Host / Origin / X-Forwarded-For / Forwarded -> 403.
      const remoteUrl = await app.request(
        "http://192.168.1.50:4319/internal/v1/hybrid-router/availability-events",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ kind: "memory_arbiter_yield" }),
        },
      );
      expect(remoteUrl.status).toBe(403);

      const badHeaderCases: readonly Record<string, string>[] = [
        { host: "evil.example.com" },
        { origin: "https://evil.example.com" },
        { "x-forwarded-for": "127.0.0.1, 203.0.113.9" },
        { "x-real-ip": "10.0.0.5" },
        { forwarded: "for=198.51.100.2" },
      ];
      for (const badHeaders of badHeaderCases) {
        const res = await app.request(
          "/internal/v1/hybrid-router/availability-events",
          {
            method: "POST",
            headers: {
              ...badHeaders,
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ kind: "memory_arbiter_yield" }),
          },
        );
        expect(res.status).toBe(403);
      }

      // Malformed / invalid payloads -> 400.
      const authJsonHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      for (const badBody of [
        "{not-json",
        JSON.stringify({}),
        JSON.stringify({ unknownField: true }),
        '{"__proto__":{"polluted":true},"memoryArbiterYielded":true}',
        JSON.stringify({
          kind: "memory_arbiter_yield",
          memoryArbiterYielded: false,
        }),
        JSON.stringify({
          kind: "memory_arbiter_resume",
          memoryArbiterYielded: true,
        }),
        JSON.stringify({ kind: "memory_arbiter_yield", ttlMs: 0 }),
        JSON.stringify({ kind: "memory_arbiter_yield", eventSeq: -1 }),
        JSON.stringify({ kind: "memory_arbiter_yield", reason: "bad\nline" }),
        JSON.stringify({
          privacyAirlockEnabled: false,
          privacyAirlockMode: "strict",
        }),
      ]) {
        const res = await app.request(
          "/internal/v1/hybrid-router/availability-events",
          {
            method: "POST",
            headers: authJsonHeaders,
            body: badBody,
          },
        );
        expect(res.status).toBe(400);
      }

      // Oversized payload (> 8 KiB) -> 413.
      const oversized = await app.request(
        "/internal/v1/hybrid-router/availability-events",
        {
          method: "POST",
          headers: authJsonHeaders,
          body: JSON.stringify({
            kind: "memory_arbiter_yield",
            reason: "x".repeat(MAX_AVAILABILITY_EVENT_BODY_BYTES + 256),
          }),
        },
      );
      expect(oversized.status).toBe(413);

      // Zero availability state mutations across all rejected requests.
      expect(runtimeBridge.getAvailability()).toEqual(baseline);
      expect(runtimeBridge.getAvailabilityOrdering().lastEventSeq).toBeNull();
    } finally {
      await syncer.stop();
    }
  });

  it("preserves Slice A3 (#3248) equal-byte ONNX retrieval memory across interleaved yield/resume push events and standalone chat probe failures", async () => {
    const dir = await makeTempDir();
    const onnxKeyPath = path.join(dir, "onnx-equal.key");
    const descPath = path.join(dir, "onnx-runtime-desc.json");
    await writeFile(onnxKeyPath, "onnx-equal-secret\n", { mode: 0o600 });
    await writeFile(
      descPath,
      JSON.stringify({
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyPath,
      }),
      "utf8",
    );

    let nowMs = 1_000;
    let standaloneChatOnline = true;
    const equalFootprint = 4 * 1024 ** 3;
    const ledger = createSavingsLedger({ logger: silentLogger() });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger: silentLogger(),
      now: () => nowMs,
    });
    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      loopbackLlmUrl: "http://127.0.0.1:8333",
      descriptorFile: descPath,
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => nowMs,
      logger: silentLogger(),
      fetchImpl: async () => {
        if (!standaloneChatOnline) {
          throw new TypeError("connect ECONNREFUSED 127.0.0.1:8333");
        }
        return Response.json({
          model_memory_used: equalFootprint,
          models: [
            {
              id: "standalone-qwen-8333",
              model_type: "llm",
              loaded: true,
              memory_bytes: equalFootprint,
            },
          ],
        });
      },
    });

    try {
      const first = await syncer.syncNow();
      expect(first.activeLocalModelBytes).toBe(equalFootprint);

      // Report equal-byte ONNX retrieval footprint (4 GiB === lastPublishedBytes).
      runtimeBridge.updateAvailability({
        activeLocalModelBytes: equalFootprint,
      });

      // Interleave Seam 4B yield + resume push events before standalone chat goes offline.
      nowMs += 50;
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        eventSeq: 1,
        updatedAtMs: nowMs,
      });
      expect(runtimeBridge.getAvailability().activeLocalModelBytes).toBe(
        equalFootprint,
      );

      standaloneChatOnline = false;
      nowMs += 6_000;
      const offlineYielded = await syncer.syncNow();
      expect(offlineYielded.localModelAvailable).toBe(false);
      expect(offlineYielded.memoryArbiterYielded).toBe(true);
      expect(offlineYielded.activeLocalModelBytes).toBe(equalFootprint);

      nowMs += 50;
      runtimeBridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        eventSeq: 2,
        updatedAtMs: nowMs,
      });
      expect(runtimeBridge.getAvailability().memoryArbiterYielded).toBe(false);
      expect(runtimeBridge.getAvailability().activeLocalModelBytes).toBe(
        equalFootprint,
      );

      // Standalone chat recovers -> sums 4 GiB chat + 4 GiB preserved ONNX retrieval = 8 GiB.
      standaloneChatOnline = true;
      nowMs += 6_000;
      const recovered = await syncer.syncNow();
      expect(recovered.localModelAvailable).toBe(true);
      expect(recovered.activeLocalModelBytes).toBe(equalFootprint * 2);
    } finally {
      await syncer.stop();
    }
  });
});
