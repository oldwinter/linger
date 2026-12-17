import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  composeProject,
  instanceRoot,
} from "@linger/local-installation/instance";
import { describe, expect, it, vi } from "vitest";

import {
  defaultReadOsProcessStartTimeMs,
  executeRestartCoreService,
  type RestartCoreServiceHost,
  type RestartCoreServiceProof,
} from "./local-server-restart.js";
import { LocalServerModule } from "./local-server.js";

function errnoError(message: string, code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = code;
  return err;
}

function formatNativeProcessRecord(
  serviceId: "teamhub" | "node-services",
  pid: number,
): string {
  return JSON.stringify({
    schemaVersion: 1,
    name: serviceId,
    pid,
    birth: "darwin:Wed:Dec:16:08:00:00:2026:501:9001",
    lease: "a".repeat(64),
    configuration: "b".repeat(64),
  });
}

async function createRestartMatrixFixture() {
  const tmpDir = await mkdtemp(
    path.join(os.tmpdir(), "linger-rm-restart-matrix-"),
  );
  const homeDir = path.join(tmpDir, "home");
  await mkdir(path.join(homeDir, "desktop"), { recursive: true });
  await mkdir(path.join(homeDir, "state"), { recursive: true });
  await writeFile(
    path.join(homeDir, "desktop", "local-server.json"),
    JSON.stringify({
      home: homeDir,
      repo: tmpDir,
      origin: "http://127.0.0.1:4173",
      version: "0.8.5",
    }),
    "utf8",
  );
  await writeFile(
    path.join(homeDir, "state", "current.json"),
    JSON.stringify({ appVersion: "0.8.5" }),
    "utf8",
  );
  const rootDir = instanceRoot({ name: "desktop", home: homeDir });
  const processesDir = path.join(rootDir, "native", "processes");
  await mkdir(processesDir, { recursive: true });
  const instanceDoc = {
    schemaVersion: 1,
    name: "desktop",
    mode: "source-native",
    root: rootDir,
    project: composeProject(rootDir, "desktop"),
    origin: "http://localhost:14173",
    port: 14173,
    releaseDir: tmpDir,
    computerConfig: path.join(rootDir, "computer", "config.json"),
    computerExecutable: "/bin/true",
    source: {
      repo: tmpDir,
      ports: {
        web: 14173,
        teamhub: 14180,
        nodeServices: 14181,
        document: 14182,
        postgres: 14532,
      },
    },
  };
  await writeFile(
    path.join(rootDir, "instance.json"),
    JSON.stringify(instanceDoc),
    { encoding: "utf8", mode: 0o600 },
  );

  const createHost = (
    onSwitch?: () => Promise<void | RestartCoreServiceProof>,
  ): RestartCoreServiceHost => {
    const server = new LocalServerModule({
      home: homeDir,
      version: "0.8.5",
      installerDirectory: tmpDir,
      signIn: vi.fn(async () => undefined),
      fetch: vi.fn(async () => new Response("ok", { status: 200 })),
    });
    return {
      home: server.home,
      hasLocalInstance: () => server.hasLocalInstance(),
      suspendRecovery: (why: string) => server.suspendRecovery(why),
      switchRelease: vi.fn(async () =>
        onSwitch ? await onSwitch() : undefined,
      ),
    };
  };

  return { tmpDir, processesDir, createHost };
}

describe("executeRestartCoreService verification matrix", () => {
  it("enforces strict pre-state, OS process start time, PID, and /readyz gates for both teamhub and node-services", async () => {
    const { tmpDir, processesDir, createHost } =
      await createRestartMatrixFixture();
    try {
      const okReadyz = () =>
        vi.fn(async () => new Response("ok", { status: 200 }));
      const targetServices = ["teamhub", "node-services"] as const;

      for (const serviceId of targetServices) {
        const recordFile = path.join(processesDir, `${serviceId}.json`);
        const baselineNow = Date.now();
        const oldOsStart = baselineNow - 60_000;

        // 1. REJECT: pre read failed (EACCES) with existing record, unchanged old PID.
        await writeFile(
          recordFile,
          formatNativeProcessRecord(serviceId, 9001),
          { encoding: "utf8", mode: 0o600 },
        );
        let eaccesCalls = 0;
        await expect(
          executeRestartCoreService(serviceId, createHost(), {
            healthTimeoutMs: 120,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            fetchImpl: okReadyz(),
            readRecordFile: async () => {
              eaccesCalls += 1;
              if (eaccesCalls <= 2) {
                throw errnoError("EACCES permission denied", "EACCES");
              }
              return formatNativeProcessRecord(serviceId, 9001);
            },
            inspectNative: async () => ({ running: true, pid: 9001 }),
            readProcessStartTimeMs: async () => oldOsStart,
            isPidConfirmedGone: () => false,
          }),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // 2. REJECT: pre inspectNative returned { running: false, pid } with live process, unchanged PID.
        let nativeProbeCount = 0;
        await expect(
          executeRestartCoreService(serviceId, createHost(), {
            healthTimeoutMs: 120,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            fetchImpl: okReadyz(),
            inspectNative: async () => {
              nativeProbeCount += 1;
              return nativeProbeCount <= 2
                ? { running: false, pid: 9001 }
                : { running: true, pid: 9001 };
            },
            readProcessStartTimeMs: async () => oldOsStart,
            isPidConfirmedGone: () => false,
          }),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // 3. REJECT: pre read saw truncated/corrupt JSON record, post still unchanged old PID.
        let corruptProbeCount = 0;
        await expect(
          executeRestartCoreService(serviceId, createHost(), {
            healthTimeoutMs: 120,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            fetchImpl: okReadyz(),
            readRecordFile: async () => {
              corruptProbeCount += 1;
              return corruptProbeCount <= 2
                ? "{truncated-json"
                : formatNativeProcessRecord(serviceId, 9001);
            },
            inspectNative: async () => ({ running: true, pid: 9001 }),
            readProcessStartTimeMs: async () => oldOsStart,
            isPidConfirmedGone: () => false,
          }),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // 4. REJECT: unknown pre-state + old process did NOT restart, only record file rewritten (newer mtime, older OS start time).
        let syntheticClock = baselineNow;
        let rewriteProbeCount = 0;
        const rewriteHost = createHost(async () => {
          syntheticClock += 5_000;
          await writeFile(
            recordFile,
            formatNativeProcessRecord(serviceId, 9001),
            { encoding: "utf8", mode: 0o600 },
          );
        });
        await expect(
          executeRestartCoreService(serviceId, rewriteHost, {
            healthTimeoutMs: 120,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            now: () => {
              syntheticClock += 20;
              return syntheticClock;
            },
            fetchImpl: okReadyz(),
            readRecordFile: async () => {
              rewriteProbeCount += 1;
              if (rewriteProbeCount <= 2) {
                throw errnoError("EIO transient read error", "EIO");
              }
              return formatNativeProcessRecord(serviceId, 9001);
            },
            inspectNative: async () => ({ running: true, pid: 9001 }),
            readProcessStartTimeMs: async () => baselineNow - 300_000,
            isPidConfirmedGone: () => false,
          }),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // 5. REJECT: ENOENT record file while live listener still responds on service port (port conflict -> unknown).
        let conflictProbeCount = 0;
        await expect(
          executeRestartCoreService(serviceId, createHost(), {
            healthTimeoutMs: 120,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            fetchImpl: okReadyz(),
            readRecordFile: async () => {
              conflictProbeCount += 1;
              if (conflictProbeCount <= 2) {
                throw errnoError("ENOENT", "ENOENT");
              }
              return formatNativeProcessRecord(serviceId, 9001);
            },
            inspectNative: async () => ({ running: true, pid: 9001 }),
            readProcessStartTimeMs: async () => oldOsStart,
            isPidConfirmedGone: () => false,
          }),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // 6. ACCEPT: Genuine cold start (ENOENT + no port listener) -> starts PID 9100 + /readyz 200.
        let isColdPost = false;
        await executeRestartCoreService(
          serviceId,
          createHost(async () => {
            isColdPost = true;
          }),
          {
            healthTimeoutMs: 500,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            fetchImpl: vi.fn(async () => {
              if (!isColdPost) {
                throw errnoError("connect ECONNREFUSED", "ECONNREFUSED");
              }
              return new Response("ok", { status: 200 });
            }),
            readRecordFile: async () => {
              if (!isColdPost) {
                throw errnoError("ENOENT", "ENOENT");
              }
              return formatNativeProcessRecord(serviceId, 9100);
            },
            inspectNative: async () =>
              isColdPost ? { running: true, pid: 9100 } : { running: false },
            readProcessStartTimeMs: async () => Date.now() + 1_000,
            isPidConfirmedGone: () => true,
          },
        );

        // 7. ACCEPT: PID rotation (pre running 9100 -> post running 9101 + /readyz 200).
        let isRotatedPost = false;
        await executeRestartCoreService(
          serviceId,
          createHost(async () => {
            isRotatedPost = true;
          }),
          {
            healthTimeoutMs: 500,
            pollIntervalMs: 25,
            fetchImpl: okReadyz(),
            readRecordFile: async () =>
              formatNativeProcessRecord(serviceId, isRotatedPost ? 9101 : 9100),
            inspectNative: async () => ({
              running: true,
              pid: isRotatedPost ? 9101 : 9100,
            }),
            readProcessStartTimeMs: async () => oldOsStart,
          },
        );

        // 8. ACCEPT: unknown + Proof A (strict launchedPid match + /readyz 200).
        let isProofAPost = false;
        await executeRestartCoreService(
          serviceId,
          createHost(async () => {
            isProofAPost = true;
            return { launchedPid: 9200 };
          }),
          {
            healthTimeoutMs: 500,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            fetchImpl: okReadyz(),
            readRecordFile: async () => {
              if (!isProofAPost) {
                throw errnoError("EACCES", "EACCES");
              }
              return formatNativeProcessRecord(serviceId, 9200);
            },
            inspectNative: async () => ({ running: true, pid: 9200 }),
            readProcessStartTimeMs: async () => undefined,
          },
        );

        // 9. ACCEPT: unknown + Proof B (real OS start time strictly > restartStartedAtMs + /readyz 200).
        let isProofBPost = false;
        let proofBNow = baselineNow;
        await executeRestartCoreService(
          serviceId,
          createHost(async () => {
            isProofBPost = true;
          }),
          {
            healthTimeoutMs: 500,
            pollIntervalMs: 25,
            preProbeAttempts: 2,
            preProbeDelayMs: 10,
            now: () => {
              proofBNow += 10;
              return proofBNow;
            },
            fetchImpl: okReadyz(),
            readRecordFile: async () => {
              if (!isProofBPost) {
                throw errnoError("EIO", "EIO");
              }
              return formatNativeProcessRecord(serviceId, 9300);
            },
            inspectNative: async () => ({ running: true, pid: 9300 }),
            readProcessStartTimeMs: async () => baselineNow + 10_000,
          },
        );

        // 10. REJECT: Invalid PIDs (undefined, 0, -1, 2.5, 2^53).
        for (const invalidPid of [undefined, 0, -1, 2.5, 2 ** 53]) {
          await expect(
            executeRestartCoreService(serviceId, createHost(), {
              healthTimeoutMs: 90,
              pollIntervalMs: 25,
              preProbeAttempts: 1,
              fetchImpl: okReadyz(),
              inspectService: async () => ({
                running: true,
                ...(invalidPid !== undefined ? { pid: invalidPid } : {}),
              }),
            }),
          ).rejects.toThrow(/without a valid positive PID/i);
        }

        // 11. REJECT: Same PID unchanged when pre-state was running.
        await expect(
          executeRestartCoreService(serviceId, createHost(), {
            healthTimeoutMs: 90,
            pollIntervalMs: 25,
            fetchImpl: okReadyz(),
            inspectService: async () => ({ running: true, pid: 9400 }),
          }),
        ).rejects.toThrow(/waiting for replaced service PID/i);

        // 12. REJECT: /readyz returns HTTP 503 even with rotated PID.
        let unhealthyCalls = 0;
        await expect(
          executeRestartCoreService(serviceId, createHost(), {
            healthTimeoutMs: 90,
            pollIntervalMs: 25,
            fetchImpl: vi.fn(
              async () => new Response("not ready", { status: 503 }),
            ),
            inspectService: async () => {
              unhealthyCalls += 1;
              return { running: true, pid: unhealthyCalls === 1 ? 9500 : 9501 };
            },
          }),
        ).rejects.toThrow(/\/readyz returned HTTP 503/i);

        // 13. REJECT: unknown pre-state with equal OS start time and mismatched launchedPid.
        let isEqualStartPost = false;
        let capturedStartMs = 0;
        await expect(
          executeRestartCoreService(
            serviceId,
            createHost(async () => {
              isEqualStartPost = true;
              return { launchedPid: 9999 };
            }),
            {
              healthTimeoutMs: 90,
              pollIntervalMs: 25,
              preProbeAttempts: 1,
              now: () => {
                if (!isEqualStartPost) {
                  capturedStartMs = baselineNow;
                  return baselineNow;
                }
                return Date.now();
              },
              fetchImpl: okReadyz(),
              readRecordFile: async () => {
                if (!isEqualStartPost) {
                  throw errnoError("EACCES", "EACCES");
                }
                return formatNativeProcessRecord(serviceId, 9600);
              },
              inspectNative: async () => ({ running: true, pid: 9600 }),
              readProcessStartTimeMs: async () => capturedStartMs,
            },
          ),
        ).rejects.toThrow(/restart_baseline_unverified/i);
      }

      // 14. Real OS process start time reader returns valid positive epoch ms on POSIX.
      if (process.platform !== "win32") {
        const ownStartMs = await defaultReadOsProcessStartTimeMs(process.pid);
        expect(ownStartMs).toBeDefined();
        expect(ownStartMs ?? 0).toBeGreaterThan(0);
        expect(ownStartMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
          Date.now() + 2_000,
        );
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
