import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import {
  BundleStoreModule,
  ReleaseDescriptorInUseError,
} from "./bundle-store.js";
import { ConfigStore } from "./config.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { EventBus, ModuleHost } from "./modules.js";
import {
  ReleaseOrchestratorModule,
  diffReleaseModules,
  type ReleaseProgressUpdate,
} from "./release-orchestrator.js";
import { createDeferred } from "./release-orchestrator-intent.js";
import { mergeDesktopUpdateState } from "./update-state.js";
import { createV2DatabaseBackupHooks } from "./v2-db-backup.js";
import { readRollbackHistory } from "./v2-rollback-history.js";
import { createApplyLocalmodelsHook } from "./v2-runtime-helpers.js";
import { createFailedServiceLogReader } from "./v2-service-logs.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

function makeRelease(
  appVersion: string,
  hashes: Partial<Record<keyof LocalReleaseDescriptor["modules"], string>> = {},
  rollbackSafe = true,
): LocalReleaseDescriptor {
  const h = (mod: keyof LocalReleaseDescriptor["modules"]) =>
    (hashes[mod] ?? "1").padEnd(64, "0").slice(0, 64);
  const mk = (mod: keyof LocalReleaseDescriptor["modules"]) => ({
    artifactId: `${mod}-${h(mod).slice(0, 12)}`,
    originAppVersion: appVersion,
    sha256: h(mod),
    path: `store/${mod}/${mod}-${h(mod).slice(0, 12)}`,
  });
  return {
    schema: 1,
    appVersion,
    channel: "stable",
    installedAt: new Date().toISOString(),
    source: "incremental-update",
    compat: {
      minShellVersion: "0.2.0",
      minNativeDepsHash: `sha256:${"a".repeat(64)}`,
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: 892,
      rollbackSafe,
    },
    infra: {
      node: "infra/node/v26",
      postgres: "infra/postgres/pg17",
      voiceTools: "infra/voice-tools/lk1",
      nodeDeps: "infra/node-deps/nd-aaaaaaaaaaaaaaaa",
    },
    modules: {
      web: mk("web"),
      backend: mk("backend"),
    },
  };
}

describe("ReleaseOrchestratorModule & HealthWatchdogModule", () => {
  it("classifies web-only diff as zero-downtime hot reload and backend diff as atomic drain restart", () => {
    const v1 = makeRelease("0.2.14");
    const v2Web = makeRelease("0.2.15", { web: "2" });
    const v2Backend = makeRelease("0.2.15", { backend: "2" });

    expect(diffReleaseModules(v1, v2Web)).toMatchObject({
      scope: "web",
      action: "reload-page",
      requiresDrain: false,
      changedModules: ["web"],
    });
    expect(diffReleaseModules(v1, v2Backend)).toMatchObject({
      scope: "backend",
      action: "restart-services",
      requiresDrain: true,
      changedModules: ["backend"],
    });
  });

  it("drains active tasks before backend restart, rolls back on failed health probe + restores DB backup, and auto-rolls back on post-commit crashes", async () => {
    const home = await makeTempDir("linger-orch-home-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    let activeOps = 1;
    let probeHealthy = false;
    const restarted: string[] = [];
    const backups: string[] = [];
    const restored: string[] = [];
    const rolledBackEvents: string[] = [];
    bus.on("release.rolled_back", (from, to) =>
      rolledBackEvents.push(`${from}->${to}`),
    );

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      backupDatabase: async (ver) => {
        const file = `instances/desktop/backups/pre-${ver}.dump`;
        backups.push(file);
        return file;
      },
      restoreDatabase: async (file) => {
        restored.push(file);
      },
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () => rel?.appVersion === "0.2.14" || probeHealthy,
        },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
      observationWindowMs: 5_000,
      observationMaxCrashes: 2,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();

    // Seed 0.2.14 as current healthy release
    await store.writeReleaseDescriptor(makeRelease("0.2.14"));
    await store.beginPending({
      appVersion: "0.2.14",
      releaseFile: "releases/0.2.14/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();

    // Stage 0.2.15 (non-rollbackSafe backend change) while activeOps=1
    await store.writeReleaseDescriptor(
      makeRelease("0.2.15", { backend: "2" }, false),
    );
    await orch.onBundleStaged("0.2.15");
    expect(orch.state().kind).toBe("ready");

    // Attempt apply while busy -> enters waiting!
    expect(await orch.applyStaged()).toBe(false);
    expect(orch.state().kind).toBe("waiting");

    // Drain completes, probe fails -> backs up DB, fails healthcheck, restores DB, rolls back to 0.2.14 & denylists 0.2.15!
    activeOps = 0;
    expect(await orch.applyStaged()).toBe(false);
    expect(backups).toEqual(["instances/desktop/backups/pre-0.2.15.dump"]);
    expect(restored).toEqual(["instances/desktop/backups/pre-0.2.15.dump"]);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.isDenylisted("0.2.15")).toBe(true);
    expect(rolledBackEvents).toContain("0.2.15->0.2.14");

    // Stage 0.2.16 (healthy at gate), commit succeeds, then 2 crashes in observation window trigger automatic rollback!
    probeHealthy = true;
    await store.writeReleaseDescriptor(makeRelease("0.2.16", { backend: "3" }));
    await orch.onBundleStaged("0.2.16");
    expect(await orch.applyStaged()).toBe(true);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.16");
    expect(watchdog.isObserving("0.2.16")).toBe(true);

    // 1st crash does not rollback yet; 2nd crash triggers automatic rollback to 0.2.14!
    expect(await watchdog.recordCrash("node-services", "OOM")).toBe(false);
    expect(await watchdog.recordCrash("node-services", "OOM")).toBe(true);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.14");
    expect(await store.isDenylisted("0.2.16")).toBe(true);
    expect(rolledBackEvents).toContain("0.2.16->0.2.14");
    // Post-commit crash rollback must NEVER call restoreDatabase
    expect(restored).toEqual(["instances/desktop/backups/pre-0.2.15.dump"]);

    // Stage 0.2.17 (non-rollbackSafe, healthy at gate so it commits with a backup file),
    // then crashes post-commit: MUST NEVER call restoreDatabase (data-loss guard) and
    // must flag manualRecoveryRequired while preserving the backup path.
    await store.writeReleaseDescriptor(
      makeRelease("0.2.17", { backend: "4" }, false),
    );
    await orch.onBundleStaged("0.2.17");
    expect(await orch.applyStaged()).toBe(true);
    expect(backups).toContain("instances/desktop/backups/pre-0.2.17.dump");
    expect((await store.readCurrent())?.appVersion).toBe("0.2.17");
    const restoresBeforeWatchdog = restored.length;

    expect(await watchdog.recordCrash("teamhub", "panic")).toBe(false);
    expect(await watchdog.recordCrash("teamhub", "panic")).toBe(true);
    expect(restored.length).toBe(restoresBeforeWatchdog);
    expect(await store.isDenylisted("0.2.17")).toBe(true);
    expect((await store.readCurrent())?.appVersion).toBe("0.2.17");
    expect(orch.rollbackNotice()).toMatchObject({
      fromVersion: "0.2.17",
      toVersion: "0.2.17",
      manualRecoveryRequired: true,
      dbBackupFile: "instances/desktop/backups/pre-0.2.17.dump",
    });

    await host.stop("quit");
  });

  it("runs unified stop-and-swap with progress updates for web-only, backend-only, and rollback paths", async () => {
    const home = await makeTempDir("linger-orch-progress-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    const progressEvents: ReleaseProgressUpdate[] = [];
    const switchedCalls: Array<{
      version: string;
      changed: readonly string[];
    }> = [];
    const completedVersions: string[] = [];
    const rolledBackComplete: string[] = [];
    let probeHealthy = true;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async (release, changed) => {
        switchedCalls.push({ version: release.appVersion, changed });
      },
      buildHealthProbes: () => [
        { name: "service-healthz", check: async () => probeHealthy },
      ],
      onProgress: (p) => progressEvents.push(p),
      onComplete: (rel) => {
        completedVersions.push(rel.appVersion);
      },
      onRollbackComplete: (notice) => {
        rolledBackComplete.push(`${notice.fromVersion}->${notice.toVersion}`);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // Seed baseline 0.1.10-v2test.0
      await store.writeReleaseDescriptor(makeRelease("0.1.10-v2test.0"));
      await store.beginPending({
        appVersion: "0.1.10-v2test.0",
        releaseFile: "releases/0.1.10-v2test.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Web-only update goes through unified stop-and-swap + full progress sequence
      await store.writeReleaseDescriptor(
        makeRelease("0.1.10-v2test.1", { web: "2" }),
      );
      await orch.onBundleStaged("0.1.10-v2test.1");
      expect(await orch.applyStaged()).toBe(true);
      expect(switchedCalls).toEqual([
        { version: "0.1.10-v2test.1", changed: ["web"] },
      ]);
      expect(progressEvents.map((e) => [e.stage, e.percent, e.tone])).toEqual([
        ["preparing", 10, "normal"],
        ["stopping", 25, "normal"],
        ["switching", 45, "normal"],
        ["verifying", 75, "normal"],
        ["complete", 100, "normal"],
      ]);
      expect(completedVersions).toEqual(["0.1.10-v2test.1"]);

      // 2. Backend-only update succeeds with identical progress pipeline
      progressEvents.length = 0;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.10-v2test.2", { web: "2", backend: "2" }),
      );
      await orch.onBundleStaged("0.1.10-v2test.2");
      expect(await orch.applyStaged()).toBe(true);
      expect(switchedCalls.at(-1)).toEqual({
        version: "0.1.10-v2test.2",
        changed: ["backend"],
      });
      expect(progressEvents.map((e) => [e.stage, e.percent, e.tone])).toEqual([
        ["preparing", 10, "normal"],
        ["stopping", 25, "normal"],
        ["switching", 45, "normal"],
        ["verifying", 75, "normal"],
        ["complete", 100, "normal"],
      ]);

      // 3. Faulty backend update fails health gate -> emits rollback tone progress, restores 0.1.10-v2test.2, denylists .3
      progressEvents.length = 0;
      probeHealthy = false;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.10-v2test.3", { web: "2", backend: "3" }),
      );
      await orch.onBundleStaged("0.1.10-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(progressEvents.map((e) => [e.stage, e.tone])).toEqual([
        ["preparing", "normal"],
        ["stopping", "normal"],
        ["switching", "normal"],
        ["verifying", "normal"],
        ["rolling_back", "rollback"],
        ["rolled_back", "rollback"],
      ]);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.10-v2test.2");
      expect(await store.isDenylisted("0.1.10-v2test.3")).toBe(true);
      expect(rolledBackComplete).toEqual(["0.1.10-v2test.3->0.1.10-v2test.2"]);
    } finally {
      await host.stop("quit");
    }
  });

  it("restores Shell baseline services and verifies baseline probes when first upgrade fails (previousRelease === undefined)", async () => {
    const home = await makeTempDir("linger-orch-baseline-rollback-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    const events: string[] = [];
    const baselineRestored: string[][] = [];
    const probeReleases: Array<string | undefined> = [];
    let baselineRestoredFlag = false;
    const progressStages: Array<[string, string]> = [];
    const notices: Array<{ fromVersion: string; toVersion: string }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async (release, changed) => {
        events.push(`restart:${release.appVersion}:${changed.join(",")}`);
      },
      restoreBaselineServices: async (changed) => {
        events.push(`restoreBaseline:${changed.join(",")}`);
        baselineRestored.push([...changed]);
        baselineRestoredFlag = true;
      },
      buildHealthProbes: (release) => {
        probeReleases.push(release?.appVersion);
        return [
          {
            name: release ? "v2-node-services" : "baseline-node-services",
            check: async () => (release ? false : baselineRestoredFlag),
          },
        ];
      },
      onProgress: (p) => {
        progressStages.push([p.stage, p.tone]);
        events.push(`progress:${p.stage}`);
      },
      onRollbackComplete: (notice) => {
        notices.push({
          fromVersion: notice.fromVersion,
          toVersion: notice.toVersion,
        });
        events.push(`rollbackComplete:${notice.toVersion}`);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // No state/current.json exists yet (upgrading from Shell baseline for the first time).
      expect(await store.currentRelease()).toBeUndefined();

      await store.writeReleaseDescriptor(makeRelease("0.1.10-v2test.0"));
      await orch.onBundleStaged("0.1.10-v2test.0");
      expect(await orch.applyStaged()).toBe(false);

      expect(await store.readCurrent()).toBeUndefined();
      expect(await store.readPending()).toBeUndefined();
      expect(await store.isDenylisted("0.1.10-v2test.0")).toBe(true);
      expect(baselineRestored).toEqual([["web", "backend"]]);
      expect(probeReleases).toEqual(["0.1.10-v2test.0", undefined]);
      expect(notices).toEqual([
        { fromVersion: "0.1.10-v2test.0", toVersion: "baseline" },
      ]);
      expect(progressStages).toEqual([
        ["preparing", "normal"],
        ["stopping", "normal"],
        ["switching", "normal"],
        ["verifying", "normal"],
        ["rolling_back", "rollback"],
        ["rolled_back", "rollback"],
      ]);
      expect(events.indexOf("restoreBaseline:web,backend")).toBeLessThan(
        events.indexOf("progress:rolled_back"),
      );
      expect(events.indexOf("progress:rolled_back")).toBeLessThan(
        events.indexOf("rollbackComplete:baseline"),
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("preserves waiting state on duplicate/newer staged polls and auto-applies when runtime.activity reaches 0", async () => {
    const home = await makeTempDir("linger-orch-waiting-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    let activeOps = 1;
    const restarted: string[] = [];
    const committed: string[] = [];
    bus.on("release.committed", (v) => committed.push(v));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      idleDebounceMs: 0,
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      // Seed baseline 0.1.11-v2test.0
      await store.writeReleaseDescriptor(makeRelease("0.1.11-v2test.0"));
      await store.beginPending({
        appVersion: "0.1.11-v2test.0",
        releaseFile: "releases/0.1.11-v2test.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // (a) Re-staging same version while waiting preserves waiting and auto-applies at activity 0.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.2");
      expect(orch.state().kind).toBe("ready");

      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.2",
      });

      await orch.onBundleStaged("0.1.11-v2test.2");
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.2",
      });

      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.1.11-v2test.2"]);
      });
      expect(orch.state()).toEqual({ kind: "idle" });
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");

      // (b) Staging a newer version while waiting keeps waiting with updated version/diff and auto-applies the newer version when idle.
      activeOps = 1;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.3",
        diff: { changedModules: ["backend"], scope: "backend" },
      });

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.4", { web: "2", backend: "4" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.4");
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.1.11-v2test.4",
        diff: { changedModules: ["web", "backend"], scope: "backend" },
      });

      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.1.11-v2test.2", "0.1.11-v2test.4"]);
      });
      expect(restarted).toEqual(["0.1.11-v2test.2", "0.1.11-v2test.4"]);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.4");
    } finally {
      await host.stop("quit");
    }
  });

  it("does not clobber applying state on synchronous or async-raced onBundleStaged calls", async () => {
    const home = await makeTempDir("linger-orch-applying-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    let releaseVoiceCheck!: () => void;
    let enteredVoiceCheck!: () => void;
    const voiceCheckEntered = new Promise<void>((resolve) => {
      enteredVoiceCheck = resolve;
    });
    const voiceCheckGate = new Promise<void>((resolve) => {
      releaseVoiceCheck = resolve;
    });

    let releaseRestart!: () => void;
    let enteredRestart!: () => void;
    const restartEntered = new Promise<void>((resolve) => {
      enteredRestart = resolve;
    });
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isVoiceIdle: async () => {
        enteredVoiceCheck();
        await voiceCheckGate;
        return true;
      },
      restartServices: async () => {
        enteredRestart();
        await restartGate;
      },
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.1.11-v2test.0"));
      await store.beginPending({
        appVersion: "0.1.11-v2test.0",
        releaseFile: "releases/0.1.11-v2test.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.2");

      const applyPromise = orch.applyStaged();
      await voiceCheckEntered;

      // Any onBundleStaged arriving while applyStaged() is already running
      // (during pre-apply checks or applying) must defer without clobbering
      // the in-flight transition.
      await orch.onBundleStaged("0.1.11-v2test.3");

      // Let applyStaged transition into "applying" and pause inside restartServices.
      releaseVoiceCheck();
      await restartEntered;
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "0.1.11-v2test.2",
      });

      // Synchronous onBundleStaged for the same in-flight version is ignored.
      await orch.onBundleStaged("0.1.11-v2test.2");
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "0.1.11-v2test.2",
      });

      // Re-stage 0.1.11-v2test.3 while applying: must still NOT clobber "applying".
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "0.1.11-v2test.2",
      });

      // Finish applying -> commits 0.1.11-v2test.2 cleanly, then replays deferred .3.
      releaseRestart();
      expect(await applyPromise).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");
      await vi.waitFor(() => {
        expect(orch.state()).toMatchObject({
          kind: "ready",
          version: "0.1.11-v2test.3",
        });
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("invokes dynamic pg_dump and pg_restore via local instance config during rollbackSafe:false rollback when TEAMHUB_DATABASE_URL is unset", async () => {
    const home = await makeTempDir("linger-orch-dynamic-db-");
    const instanceDir = path.join(home, "instances", "desktop");
    await mkdir(instanceDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(instanceDir, "instance.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "desktop",
        mode: "source-native",
        root: instanceDir,
        port: 3000,
        source: {
          repo: path.join(home, "source"),
          ports: {
            web: 3000,
            teamhub: 8080,
            nodeServices: 8081,
            document: 8082,
            postgres: 54777,
          },
        },
      }),
      "utf8",
    );
    await writeFile(
      path.join(instanceDir, "services.env"),
      "LINGER_POSTGRES_PASSWORD=orch-local-db-secret\n",
      "utf8",
    );

    const pgRoot = path.join(
      home,
      "tools",
      "native",
      "components",
      "c".repeat(64),
    );
    await mkdir(path.join(pgRoot, "bin"), { recursive: true });
    await mkdir(path.join(pgRoot, "lib"), { recursive: true });
    const exe = process.platform === "win32" ? ".exe" : "";
    await writeFile(path.join(pgRoot, "bin", `pg_dump${exe}`), "", "utf8");
    await writeFile(path.join(pgRoot, "bin", `psql${exe}`), "", "utf8");
    await writeFile(path.join(pgRoot, "bin", `pg_restore${exe}`), "", "utf8");

    const invokedTools: Array<{
      file: string;
      args: readonly string[];
      password: string | undefined;
    }> = [];
    const dbHooks = createV2DatabaseBackupHooks({
      getHome: () => home,
      log: noopLog,
      env: {},
      exec: async (file, args, opts) => {
        invokedTools.push({
          file,
          args,
          password: opts.env.PGPASSWORD,
        });
        const fileIdx = args.indexOf("--file");
        if (fileIdx >= 0 && args[fileIdx + 1] && args[fileIdx + 1] !== "-") {
          await writeFile(args[fileIdx + 1]!, "PGDMP", "utf8");
        }
        return { stdout: "", stderr: "" };
      },
    });

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();
    const restarted: string[] = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      backupDatabase: dbHooks.backupDatabase,
      restoreDatabase: dbHooks.restoreDatabase,
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () => rel?.appVersion === "0.1.11-v2test.2",
        },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);

      expect(invokedTools).toHaveLength(4);
      expect(invokedTools[0]?.file).toBe(
        path.join(pgRoot, "bin", `pg_dump${exe}`),
      );
      expect(invokedTools[0]?.password).toBe("orch-local-db-secret");
      expect(invokedTools[0]?.args.join(" ")).not.toContain(
        "orch-local-db-secret",
      );
      expect(invokedTools[1]?.file).toBe(
        path.join(pgRoot, "bin", `pg_restore${exe}`),
      );
      expect(invokedTools[1]?.args).toContain("--list");
      expect(invokedTools[2]?.file).toBe(
        path.join(pgRoot, "bin", `pg_restore${exe}`),
      );
      expect(invokedTools[2]?.args.join(" ")).toContain(
        "pre-0.1.11-v2test.3.dump",
      );
      expect(invokedTools[3]?.file).toBe(
        path.join(pgRoot, "bin", `psql${exe}`),
      );
      expect(invokedTools[3]?.password).toBe("orch-local-db-secret");
      expect(invokedTools[3]?.args).toContain("--single-transaction");
      expect(invokedTools[3]?.args).toContain("--set=ON_ERROR_STOP=1");
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");
      expect(await store.isDenylisted("0.1.11-v2test.3")).toBe(true);
      expect(restarted).toEqual(["0.1.11-v2test.3", "0.1.11-v2test.2"]);
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts cleanly without rolling back or restarting services when pre-flight backupDatabase fails, and skips restore when backupDatabase returns undefined", async () => {
    const home = await makeTempDir("linger-orch-preflight-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    let backupMode: "throw" | "undefined" = "throw";
    const restarted: string[] = [];
    const restored: string[] = [];
    const aborts: Array<{ version: string; reason: string }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      backupDatabase: async () => {
        if (backupMode === "throw") {
          throw new Error("pg_dump exited 1");
        }
        return undefined;
      },
      restoreDatabase: async (file) => {
        restored.push(file);
      },
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [
        { name: "teamhub-healthz", check: async () => false },
      ],
      onAbort: (version, reason) => {
        aborts.push({ version, reason });
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");

      // Pre-flight pg_dump failure aborts before beginPending: no restart, no restore, no denylist, state returns to ready.
      expect(await orch.applyStaged()).toBe(false);
      expect(restarted).toEqual([]);
      expect(restored).toEqual([]);
      expect(await store.readPending()).toBeUndefined();
      expect(await store.isDenylisted("0.1.11-v2test.3")).toBe(false);
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.1.11-v2test.3",
      });
      expect(aborts).toEqual([
        { version: "0.1.11-v2test.3", reason: "pg_dump exited 1" },
      ]);

      // Thin Client skip (backupDatabase returns undefined) proceeds without setting dbBackupFile or calling restoreDatabase.
      backupMode = "undefined";
      expect(await orch.applyStaged()).toBe(false);
      expect(restarted).toEqual(["0.1.11-v2test.3", "0.1.11-v2test.2"]);
      expect(restored).toEqual([]);
      expect(await store.isDenylisted("0.1.11-v2test.3")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("logs sanitized failed service log tails on health probe failure and still rolls back if reading logs throws", async () => {
    const home = await makeTempDir("linger-orch-logtails-");
    const logsDir = path.join(home, "instances", "desktop", "native", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      path.join(logsDir, "teamhub.log"),
      [
        "starting teamhub with TEAMHUB_LOCAL_IDENTITY_KEY=super_secret_identity_99",
        "postgres://simplexai:db_pass_123@127.0.0.1:5432/simplexai",
        "[V2-TEST-FAULTY-0.1.11-v2test.3] simulated startup failure for rollback verification",
      ].join("\n") + "\n",
      "utf8",
    );

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    const warnings: Array<{ event: string; fields: Record<string, unknown> }> =
      [];
    const testLog = {
      info: () => {},
      warn: (event: string, fields: Record<string, unknown>) =>
        warnings.push({ event, fields }),
      error: () => {},
    };

    const readLogs = createFailedServiceLogReader({ getHome: () => home });
    let shouldThrowOnLogRead = false;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async () => {},
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () => rel?.appVersion === "0.1.11-v2test.2",
        },
      ],
      readFailedServiceLogs: async (failedProbes) => {
        if (shouldThrowOnLogRead) {
          throw new Error("disk read failed");
        }
        return readLogs(failedProbes);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: testLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Logs sanitized serviceLogTails while keeping rollbackNotice.reason free of raw log tails.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);

      const probeFailed = warnings.find(
        (w) => w.event === "release_orchestrator.health_probe_failed",
      );
      expect(probeFailed).toBeDefined();
      expect(probeFailed?.fields.appVersion).toBe("0.1.11-v2test.3");
      expect(probeFailed?.fields.failedProbes).toEqual(["teamhub-healthz"]);
      const tails = probeFailed?.fields.serviceLogTails as Record<
        string,
        string
      >;
      expect(tails.teamhub).toContain(
        "[V2-TEST-FAULTY-0.1.11-v2test.3] simulated startup failure for rollback verification",
      );
      expect(tails.teamhub).not.toContain("super_secret_identity_99");
      expect(tails.teamhub).not.toContain("db_pass_123");
      expect(orch.rollbackNotice()?.reason).toBe(
        "Health probes failed: teamhub-healthz",
      );
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");

      // 2. If readFailedServiceLogs throws, rollback still completes cleanly.
      warnings.length = 0;
      shouldThrowOnLogRead = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.4", { backend: "4" }),
      );
      await orch.onBundleStaged("0.1.11-v2test.4");
      expect(await orch.applyStaged()).toBe(false);

      expect(
        warnings.some(
          (w) => w.event === "release_orchestrator.service_log_read_failed",
        ),
      ).toBe(true);
      expect(
        warnings.some(
          (w) => w.event === "release_orchestrator.health_probe_failed",
        ),
      ).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");
      expect(await store.isDenylisted("0.1.11-v2test.4")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("enforces V2-3 stop-before-dump + write fence order on commit, restores old services if pg_dump fails, and stops new services before pg_restore on rollback", async () => {
    const home = await makeTempDir("linger-orch-write-fence-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    const events: string[] = [];
    let backupShouldFail = false;
    let healthShouldPass = true;
    const aborts: string[] = [];

    const origEnableFence = store.enableUpgradeWriteFence.bind(store);
    const origClearFence = store.clearUpgradeWriteFence.bind(store);
    vi.spyOn(store, "enableUpgradeWriteFence").mockImplementation(
      async (ver) => {
        events.push(`enableFence:${ver}`);
        return origEnableFence(ver);
      },
    );
    vi.spyOn(store, "clearUpgradeWriteFence").mockImplementation(async () => {
      events.push("clearFence");
      return origClearFence();
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      stopServicesBeforeBackup: async (services) => {
        events.push(
          `stop:${services.join(",")}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
      },
      backupDatabase: async (ver) => {
        events.push(
          `backup:${ver}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
        if (backupShouldFail) {
          throw new Error("pg_dump failed");
        }
        return `backups/pre-${ver}.dump`;
      },
      restoreDatabase: async (file) => {
        events.push(
          `restoreDb:${path.basename(file)}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
      },
      restartServices: async (rel, changed) => {
        events.push(
          `restart:${rel.appVersion}:${changed.join(",")}:fence=${existsSync(store.upgradeWriteFencePath)}`,
        );
      },
      buildHealthProbes: (rel) => [
        {
          name: "node-services-healthz",
          check: async () => {
            events.push(
              `probe:${rel?.appVersion}:fence=${existsSync(store.upgradeWriteFencePath)}`,
            );
            return healthShouldPass || rel?.appVersion === "0.1.11-v2test.2";
          },
        },
      ],
      onAbort: (ver) => {
        aborts.push(ver);
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
      healthGateTimeoutMs: 45,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. rollbackSafe: true does NOT pre-stop services or enable write fence.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.21", { backend: "21" }, true),
      );
      await orch.onBundleStaged("0.1.11-v2test.21");
      expect(await orch.applyStaged()).toBe(true);
      expect(events.some((e) => e.startsWith("stop:"))).toBe(false);
      expect(events.some((e) => e.startsWith("enableFence:"))).toBe(false);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);

      // Reset current back to 0.1.11-v2test.2 for non-rollbackSafe scenarios.
      await store.beginPending({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 2. pg_dump failure after stopping services MUST restore previous backend services.
      events.length = 0;
      backupShouldFail = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(events).toEqual([
        "stop:teamhub,node-services:fence=false",
        "backup:0.1.11-v2test.3:fence=false",
        "restart:0.1.11-v2test.2:backend:fence=false",
      ]);
      expect(aborts).toEqual(["0.1.11-v2test.3"]);
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.1.11-v2test.3",
      });
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);

      // 3. Healthcheck failure on rollbackSafe: false stops new services BEFORE
      //    pg_restore while fence stays active, then restores previous services
      //    and clears the write fence.
      events.length = 0;
      backupShouldFail = false;
      healthShouldPass = false;
      await orch.onBundleStaged("0.1.11-v2test.3");
      expect(await orch.applyStaged()).toBe(false);

      const stopPreIdx = events.indexOf(
        "stop:teamhub,node-services:fence=false",
      );
      const backupIdx = events.indexOf("backup:0.1.11-v2test.3:fence=false");
      const enableIdx = events.indexOf("enableFence:0.1.11-v2test.3");
      const restartNewIdx = events.indexOf(
        "restart:0.1.11-v2test.3:backend:fence=true",
      );
      const stopNewIdx = events.indexOf(
        "stop:teamhub,node-services:fence=true",
      );
      const restoreDbIdx = events.indexOf(
        "restoreDb:pre-0.1.11-v2test.3.dump:fence=true",
      );
      const restartOldIdx = events.indexOf(
        "restart:0.1.11-v2test.2:backend:fence=true",
      );
      const clearFenceIdx = events.indexOf("clearFence");

      expect(stopPreIdx).toBe(0);
      expect(backupIdx).toBeGreaterThan(stopPreIdx);
      expect(enableIdx).toBeGreaterThan(backupIdx);
      expect(restartNewIdx).toBeGreaterThan(enableIdx);
      expect(stopNewIdx).toBeGreaterThan(restartNewIdx);
      expect(restoreDbIdx).toBeGreaterThan(stopNewIdx);
      expect(restartOldIdx).toBeGreaterThan(restoreDbIdx);
      expect(clearFenceIdx).toBeGreaterThan(restartOldIdx);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.2");

      // 4. Successful rollbackSafe: false commit clears write fence AFTER commit.
      events.length = 0;
      healthShouldPass = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.11-v2test.5", { backend: "5" }, false),
      );
      await orch.onBundleStaged("0.1.11-v2test.5");
      expect(await orch.applyStaged()).toBe(true);
      expect(events.slice(0, 4)).toEqual([
        "stop:teamhub,node-services:fence=false",
        "backup:0.1.11-v2test.5:fence=false",
        "enableFence:0.1.11-v2test.5",
        "restart:0.1.11-v2test.5:backend:fence=true",
      ]);
      expect(events).toContain("probe:0.1.11-v2test.5:fence=true");
      expect(events.at(-1)).toBe("clearFence");
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.11-v2test.5");
    } finally {
      await host.stop("quit");
    }
  });

  it("holds suspendAutoRecovery continuously across stop, backup, health gate, rollback, and crash-watchdog rollback", async () => {
    const home = await makeTempDir("linger-orch-suspend-recovery-");
    const store = new BundleStoreModule({ home, target: "linux-x64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    let suspendDepth = 0;
    const suspendReasons: string[] = [];
    const observedDepthByStep: Array<{ step: string; depth: number }> = [];
    let backupFails = false;
    let healthPasses = false;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      suspendAutoRecovery: async (reason) => {
        suspendDepth += 1;
        suspendReasons.push(reason);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          suspendDepth -= 1;
        };
      },
      stopServicesBeforeBackup: async () => {
        observedDepthByStep.push({ step: "stop", depth: suspendDepth });
      },
      backupDatabase: async (ver) => {
        observedDepthByStep.push({
          step: `backup:${ver}`,
          depth: suspendDepth,
        });
        if (backupFails) throw new Error("backup failed");
        return `backups/pre-${ver}.dump`;
      },
      restoreDatabase: async () => {
        observedDepthByStep.push({ step: "restoreDb", depth: suspendDepth });
      },
      restartServices: async (rel) => {
        observedDepthByStep.push({
          step: `restart:${rel.appVersion}`,
          depth: suspendDepth,
        });
      },
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () => {
            observedDepthByStep.push({
              step: `probe:${rel?.appVersion}`,
              depth: suspendDepth,
            });
            return healthPasses || rel?.appVersion === "0.1.14-v2test.2";
          },
        },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 40,
      healthGateIntervalMs: 15,
      observationWindowMs: 5_000,
      observationMaxCrashes: 1,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.14-v2test.2",
        releaseFile: "releases/0.1.14-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Preflight failure releases suspension cleanly.
      backupFails = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(suspendDepth).toBe(0);
      expect(observedDepthByStep.every((entry) => entry.depth > 0)).toBe(true);

      // 2. Faulty release rollback keeps suspension > 0 across stop, dump,
      //    health probe, pg_restore, and previous-release restore, then drops to 0.
      observedDepthByStep.length = 0;
      suspendReasons.length = 0;
      backupFails = false;
      healthPasses = false;
      await orch.onBundleStaged("0.1.14-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(suspendDepth).toBe(0);
      expect(suspendReasons).toEqual([
        "apply:0.1.14-v2test.3",
        "rollback:0.1.14-v2test.3",
      ]);
      expect(observedDepthByStep.length).toBeGreaterThanOrEqual(5);
      expect(observedDepthByStep.every((entry) => entry.depth > 0)).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.14-v2test.2");
      expect(await store.isDenylisted("0.1.14-v2test.3")).toBe(true);

      // 3. Healthy commit releases suspension, and a later crash-watchdog
      //    rollback re-acquires and releases suspension.
      observedDepthByStep.length = 0;
      suspendReasons.length = 0;
      healthPasses = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.4", { backend: "4" }, true),
      );
      await orch.onBundleStaged("0.1.14-v2test.4");
      expect(await orch.applyStaged()).toBe(true);
      expect(suspendDepth).toBe(0);

      observedDepthByStep.length = 0;
      suspendReasons.length = 0;
      expect(await watchdog.recordCrash("teamhub", "exit 42")).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("0.1.14-v2test.2");
      expect(suspendReasons).toEqual(["rollback:0.1.14-v2test.4"]);
      expect(observedDepthByStep.length).toBeGreaterThan(0);
      expect(observedDepthByStep.every((entry) => entry.depth > 0)).toBe(true);
      expect(suspendDepth).toBe(0);
    } finally {
      await host.stop("quit");
    }
  });

  it("flags manualRecoveryRequired when rollback target fails health probes, fails to restart, or pg_restore fails", async () => {
    const home = await makeTempDir("linger-orch-manual-recovery-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    let restoreProbeHealthy = false;
    let restoreRestartThrows = false;
    let dbRestoreThrows = false;
    let suspendDepth = 0;
    const restartedVersions: string[] = [];
    const manualBlockEvents: Array<{
      reason: string;
      dbBackupFile?: string;
      suspendDepth: number;
    }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      suspendAutoRecovery: () => {
        suspendDepth += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          suspendDepth -= 1;
        };
      },
      onManualRecoveryBlocked: (reason, dbBackupFile) => {
        manualBlockEvents.push({ reason, dbBackupFile, suspendDepth });
      },
      backupDatabase: async (ver) => `backups/pre-${ver}.dump`,
      restoreDatabase: async () => {
        if (dbRestoreThrows) throw new Error("pg_restore exit 1");
      },
      restartServices: async (rel) => {
        restartedVersions.push(rel.appVersion);
        if (rel.appVersion === "0.1.14-v2test.2" && restoreRestartThrows) {
          throw new Error("previous binary missing");
        }
      },
      buildHealthProbes: (rel) => [
        {
          name: "teamhub-healthz",
          check: async () =>
            rel?.appVersion === "0.1.14-v2test.2" && restoreProbeHealthy,
        },
      ],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 40,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.2", { backend: "2" }),
      );
      await store.beginPending({
        appVersion: "0.1.14-v2test.2",
        releaseFile: "releases/0.1.14-v2test.2/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Rollback target fails restore health probes -> manualRecoveryRequired: true.
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.3", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.3");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.1.14-v2test.3",
        toVersion: "0.1.14-v2test.2",
        manualRecoveryRequired: true,
        dbBackupFile: "backups/pre-0.1.14-v2test.3.dump",
      });
      let history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.3",
        restoredVersion: "0.1.14-v2test.2",
        dbRestored: true,
        manualRecoveryRequired: true,
      });

      // 2. pg_restore fails on non-rollbackSafe upgrade -> fail closed:
      //    do NOT restart V1, keep upgrade-write-fence & pending.json on disk,
      //    and flag manualRecoveryRequired: true.
      orch.dismissRollbackNotice();
      restartedVersions.length = 0;
      restoreProbeHealthy = true;
      dbRestoreThrows = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.4", { backend: "4" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.4");
      expect(await orch.applyStaged()).toBe(false);
      expect(restartedVersions).toEqual(["0.1.14-v2test.4"]);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(true);
      expect((await store.readPending())?.appVersion).toBe("0.1.14-v2test.4");
      expect(manualBlockEvents).toEqual([
        {
          reason: expect.stringContaining("manual recovery"),
          dbBackupFile: "backups/pre-0.1.14-v2test.4.dump",
          suspendDepth: expect.any(Number),
        },
      ]);
      expect(manualBlockEvents[0]!.suspendDepth).toBeGreaterThan(0);
      expect(suspendDepth).toBe(0);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.1.14-v2test.4",
        toVersion: "0.1.14-v2test.2",
        manualRecoveryRequired: true,
        dbBackupFile: "backups/pre-0.1.14-v2test.4.dump",
      });
      history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.4",
        dbRestored: false,
        manualRecoveryRequired: true,
      });
      await store.clearUpgradeWriteFence();
      await store.clearPending();
      orch.dismissRollbackNotice();

      // 3. Rollback restart throws -> manualRecoveryRequired: true.
      dbRestoreThrows = false;
      restoreRestartThrows = true;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.5", { backend: "5" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.5");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.1.14-v2test.5",
        manualRecoveryRequired: true,
      });
      history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.5",
        manualRecoveryRequired: true,
      });

      // 4. Healthy rollback (DB restored, target restarted, restore probes healthy) -> manualRecoveryRequired: false.
      orch.dismissRollbackNotice();
      restoreRestartThrows = false;
      await store.writeReleaseDescriptor(
        makeRelease("0.1.14-v2test.6", { backend: "6" }, false),
      );
      await orch.onBundleStaged("0.1.14-v2test.6");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.rollbackNotice()?.manualRecoveryRequired).toBeUndefined();
      history = await readRollbackHistory(home);
      expect(history.at(-1)).toMatchObject({
        failedVersion: "0.1.14-v2test.6",
        restoredVersion: "0.1.14-v2test.2",
        dbRestored: true,
        manualRecoveryRequired: false,
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("recovers an interrupted pre-commit upgrade on startup while fenced (stop -> pg_restore -> denylist -> restart -> unfence -> remove pending)", async () => {
    const home = await makeTempDir("linger-orch-crash-recovery-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const events: string[] = [];

    // Seed V1 as current and simulate a crash mid-switch to non-rollbackSafe V2.
    await store.writeReleaseDescriptor(makeRelease("0.2.10", { backend: "1" }));
    await store.beginPending({
      appVersion: "0.2.10",
      releaseFile: "releases/0.2.10/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();

    await store.writeReleaseDescriptor(
      makeRelease("0.2.11", { backend: "2" }, false),
    );
    await store.enableUpgradeWriteFence("0.2.11");
    await store.beginPending({
      appVersion: "0.2.11",
      releaseFile: "releases/0.2.11/release.json",
      updatedAt: new Date().toISOString(),
      dbBackupFile: "instances/desktop/backups/pre-0.2.11.dump",
    });

    const restarted: string[] = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      stopServicesBeforeBackup: async (services) => {
        events.push(
          `stop:${services.join(",")}:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      ensureDatabaseRunning: async () => {
        events.push(
          `ensureDb:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      restoreDatabase: async (backupFile) => {
        events.push(
          `restore:${backupFile}:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      restartServices: async (release) => {
        restarted.push(release.appVersion);
        events.push(
          `restart:${release.appVersion}:fenced=${existsSync(store.upgradeWriteFencePath)}:pending=${(await store.readPending())?.appVersion ?? "none"}`,
        );
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        new HealthWatchdogModule(),
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      expect(events).toEqual([
        "stop:teamhub,node-services:fenced=true:pending=0.2.11",
        "ensureDb:fenced=true:pending=0.2.11",
        "restore:instances/desktop/backups/pre-0.2.11.dump:fenced=true:pending=0.2.11",
        "restart:0.2.10:fenced=true:pending=0.2.11",
      ]);
      expect(restarted).toEqual(["0.2.10"]);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(false);
      expect(await store.readPending()).toBeUndefined();
      expect((await store.readCurrent())?.appVersion).toBe("0.2.10");
      expect(await store.isDenylisted("0.2.11")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("fails closed on startup recovery when restoreDatabase fails for a non-rollbackSafe upgrade", async () => {
    const home = await makeTempDir("linger-orch-crash-failclosed-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    await store.writeReleaseDescriptor(makeRelease("0.2.10", { backend: "1" }));
    await store.beginPending({
      appVersion: "0.2.10",
      releaseFile: "releases/0.2.10/release.json",
      updatedAt: new Date().toISOString(),
    });
    await store.commitPending();

    await store.writeReleaseDescriptor(
      makeRelease("0.2.11", { backend: "2" }, false),
    );
    await store.enableUpgradeWriteFence("0.2.11");
    await store.beginPending({
      appVersion: "0.2.11",
      releaseFile: "releases/0.2.11/release.json",
      updatedAt: new Date().toISOString(),
      dbBackupFile: "instances/desktop/backups/pre-0.2.11.dump",
    });

    const restarted: string[] = [];
    let ensureDbCalled = 0;
    const orch = new ReleaseOrchestratorModule({
      deferStartupRecovery: true,
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      ensureDatabaseRunning: async () => {
        ensureDbCalled += 1;
      },
      restoreDatabase: async () => {
        throw new Error("pg_restore failed: corrupt backup");
      },
      restartServices: async (release) => {
        restarted.push(release.appVersion);
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        new HealthWatchdogModule(),
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await expect(orch.recoverInterruptedPending()).rejects.toThrow(
        "manual recovery",
      );
      expect(ensureDbCalled).toBe(1);
      expect(restarted).toEqual([]);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(true);
      expect((await store.readPending())?.appVersion).toBe("0.2.11");
      expect(await store.isDenylisted("0.2.11")).toBe(true);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.2.11",
        manualRecoveryRequired: true,
        dbBackupFile: "instances/desktop/backups/pre-0.2.11.dump",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("records each failed post-commit probe separately while counting one crash per poll", async () => {
    const watchdog = new HealthWatchdogModule();
    const home = await makeTempDir("linger-watchdog-multi-");
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        watchdog,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      let rollbacks = 0;
      let capturedServices: readonly string[] | undefined;
      let pollCount = 0;
      watchdog.startObservation({
        appVersion: "0.2.12",
        windowMs: 5_000,
        maxCrashes: 2,
        pollIntervalMs: 15,
        probes: [
          {
            name: "teamhub-healthz",
            check: async () => {
              pollCount += 1;
              return false;
            },
          },
          {
            name: "node-services-healthz",
            check: async () => false,
          },
        ],
        onRollback: async (_reason, services) => {
          rollbacks += 1;
          capturedServices = services;
        },
      });
      await vi.waitFor(
        () => {
          expect(rollbacks).toBe(1);
        },
        { timeout: 2_000 },
      );
      // Two simultaneous failing probes require 2 polls (not 1) to reach maxCrashes=2,
      // and preserve distinct probe names for service log capture.
      expect(pollCount).toBeGreaterThanOrEqual(2);
      expect(capturedServices).toEqual([
        "teamhub-healthz",
        "node-services-healthz",
      ]);
    } finally {
      await host.stop("quit");
    }
  });

  it("includes backend in changedModules for node-native-deps-only updates and coalesces concurrent applyStaged calls", async () => {
    const v1Base = makeRelease("0.2.10", { web: "a", backend: "b" });
    const v2Base = makeRelease("0.2.11", { web: "a", backend: "b" });
    const v1 = {
      ...v1Base,
      infra: {
        ...v1Base.infra,
        nodeDeps: "infra/node-deps/nd-1111111111111111",
      },
    };
    const v2 = {
      ...v2Base,
      infra: {
        ...v2Base.infra,
        nodeDeps: "infra/node-deps/nd-2222222222222222",
      },
    };
    const diff = diffReleaseModules(v1, v2);
    expect(diff.nodeDepsChanged).toBe(true);
    expect(diff.changedModules).toEqual(["backend"]);
    expect(diff.scope).toBe("backend");
    expect(diff.requiresDrain).toBe(true);

    const home = await makeTempDir("linger-orch-concurrent-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    let restartCalls = 0;
    let releaseVoiceGate!: () => void;
    const voiceGate = new Promise<void>((resolve) => {
      releaseVoiceGate = resolve;
    });
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isVoiceIdle: async () => {
        await voiceGate;
        return true;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      restartServices: async () => {
        restartCalls += 1;
      },
      buildHealthProbes: (_release, changed) => {
        expect(changed).toEqual(["backend"]);
        return [{ name: "node-services", check: async () => true }];
      },
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        new HealthWatchdogModule(),
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(v1);
      await store.beginPending({
        appVersion: v1.appVersion,
        releaseFile: `releases/${v1.appVersion}/release.json`,
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(v2);
      await orch.onBundleStaged(v2.appVersion);

      const first = orch.applyStaged();
      const second = orch.applyStaged();
      releaseVoiceGate();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(restartCalls).toBe(1);
    } finally {
      await host.stop("quit");
    }
  });

  it("stops an active post-commit observation window before applying a follow-up release", async () => {
    const home = await makeTempDir("linger-orch-stop-obs-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();

    let activeVersion = "0.2.10";
    let switchingToV3 = false;
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      observationWindowMs: 5_000,
      observationMaxCrashes: 2,
      observationPollIntervalMs: 15,
      stopServicesBeforeBackup: async () => {
        // Simulates stopping v2 services for > 40ms while v3 is applying; if v2's
        // 15ms observation poll were still running, >=2 probes would fail and
        // trigger a concurrent crash-watchdog rollback of healthy v2.
        switchingToV3 = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
      },
      backupDatabase: async (ver) => `backups/pre-${ver}.dump`,
      restartServices: async (release) => {
        activeVersion = release.appVersion;
        switchingToV3 = false;
      },
      buildHealthProbes: (release) => [
        {
          name: "teamhub-healthz",
          check: async () =>
            !switchingToV3 && activeVersion === release?.appVersion,
        },
      ],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Apply and commit v2 (starts a 5s post-commit observation window polling every 15ms).
      await store.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, true),
      );
      await orch.onBundleStaged("0.2.11");
      expect(await orch.applyStaged()).toBe(true);
      expect(watchdog.isObserving("0.2.11")).toBe(true);

      // Immediately apply follow-up v3 (non-rollbackSafe, stops v2 for 60ms):
      // v2's observation window must be cancelled before stopping services.
      await store.writeReleaseDescriptor(
        makeRelease("0.2.12", { backend: "3" }, false),
      );
      await orch.onBundleStaged("0.2.12");
      expect(await orch.applyStaged()).toBe(true);
      expect(await store.isDenylisted("0.2.11")).toBe(false);
      expect((await store.readCurrent())?.appVersion).toBe("0.2.12");
      expect(watchdog.isObserving("0.2.12")).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("prepareShutdown aborts waitForHealthy cleanly on rollbackSafe upgrades without rolling back or denylisting", async () => {
    const home = await makeTempDir("linger-orch-shutdown-safe-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();

    let enteredProbe!: () => void;
    const probeEntered = new Promise<void>((resolve) => {
      enteredProbe = resolve;
    });
    const restartCalls: string[] = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 10_000,
      healthGateIntervalMs: 50,
      restartServices: async (release) => {
        restartCalls.push(release.appVersion);
      },
      buildHealthProbes: () => [
        {
          name: "teamhub-healthz",
          check: async () => {
            enteredProbe();
            return false;
          },
        },
      ],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }, true),
      );
      await store.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, true),
      );
      await orch.onBundleStaged("0.2.11");

      const applyPromise = orch.applyStaged();
      await probeEntered;
      expect(orch.isTransitioning()).toBe(true);

      const startedShutdown = Date.now();
      await orch.prepareShutdown(5_000);
      expect(Date.now() - startedShutdown).toBeLessThan(2_000);
      expect(await applyPromise).toBe(false);
      // Must NOT roll back to previous, must NOT denylist healthy 0.2.11, and
      // must clear pending.json cleanly since rollbackSafe is true.
      expect(restartCalls).toEqual(["0.2.11"]);
      expect(await store.isDenylisted("0.2.11")).toBe(false);
      expect(await store.readPending()).toBeUndefined();
      expect((await store.readCurrent())?.appVersion).toBe("0.2.10");
    } finally {
      await host.stop("quit");
    }
  });

  it("prepareShutdown preserves abortedByShutdown pending state for non-rollbackSafe upgrades so next boot restores DB without denylisting", async () => {
    const home = await makeTempDir("linger-orch-shutdown-nonsafe-");
    const store1 = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog1 = new HealthWatchdogModule();

    let enteredProbe!: () => void;
    const probeEntered = new Promise<void>((resolve) => {
      enteredProbe = resolve;
    });
    const orch1 = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 10_000,
      healthGateIntervalMs: 50,
      stopServicesBeforeBackup: async () => {},
      backupDatabase: async (ver) => `backups/pre-${ver}.dump`,
      restartServices: async () => {},
      buildHealthProbes: () => [
        {
          name: "teamhub-healthz",
          check: async () => {
            enteredProbe();
            return false;
          },
        },
      ],
    });
    const host1 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store1,
        watchdog1,
        orch1,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host1.start();
    try {
      await store1.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }, true),
      );
      await store1.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store1.commitPending();
      await store1.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, false),
      );
      await orch1.onBundleStaged("0.2.11");

      const applyPromise = orch1.applyStaged();
      await probeEntered;
      await orch1.prepareShutdown(5_000);
      expect(await applyPromise).toBe(false);

      // Healthy 0.2.11 is not denylisted; pending.json is marked abortedByShutdown
      // and upgrade-write-fence stays active for next startup's DB restore.
      expect(await store1.isDenylisted("0.2.11")).toBe(false);
      const pending = await store1.readPending();
      expect(pending).toMatchObject({
        appVersion: "0.2.11",
        dbBackupFile: "backups/pre-0.2.11.dump",
        abortedByShutdown: true,
      });
      expect(existsSync(store1.upgradeWriteFencePath)).toBe(true);
    } finally {
      await host1.stop("quit");
    }

    // Next startup restores DB from backup and clears pending + fence without denylisting 0.2.11.
    const store2 = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog2 = new HealthWatchdogModule();
    const restoredBackups: string[] = [];
    const restartedOnRecovery: string[] = [];
    const orch2 = new ReleaseOrchestratorModule({
      deferStartupRecovery: true,
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      ensureDatabaseRunning: async () => {},
      restoreDatabase: async (file) => {
        restoredBackups.push(file);
      },
      restartServices: async (release) => {
        restartedOnRecovery.push(release.appVersion);
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });
    const host2 = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store2,
        watchdog2,
        orch2,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host2.start();
    try {
      expect(await orch2.recoverInterruptedPending()).toBe(true);
      expect(restoredBackups).toEqual(["backups/pre-0.2.11.dump"]);
      expect(restartedOnRecovery).toEqual(["0.2.10"]);
      expect(await store2.isDenylisted("0.2.11")).toBe(false);
      expect(await store2.readPending()).toBeUndefined();
      expect(existsSync(store2.upgradeWriteFencePath)).toBe(false);
    } finally {
      await host2.stop("quit");
    }
  });

  it("prepareShutdown waits for an in-progress atomic restoreDatabase rollback before resolving", async () => {
    const home = await makeTempDir("linger-orch-shutdown-restore-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();

    let restoreStarted!: () => void;
    const onRestoreStarted = new Promise<void>((resolve) => {
      restoreStarted = resolve;
    });
    let finishRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      finishRestore = resolve;
    });
    let restoreFinished = false;

    const orch = new ReleaseOrchestratorModule({
      deferStartupRecovery: true,
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 200,
      healthGateIntervalMs: 10,
      ensureDatabaseRunning: async () => {},
      restoreDatabase: async () => {
        restoreStarted();
        await restoreGate;
        restoreFinished = true;
      },
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json")),
        log: noopLog,
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.2.10", { backend: "1" }, true),
      );
      await store.beginPending({
        appVersion: "0.2.10",
        releaseFile: "releases/0.2.10/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(
        makeRelease("0.2.11", { backend: "2" }, false),
      );
      await store.beginPending({
        appVersion: "0.2.11",
        releaseFile: "releases/0.2.11/release.json",
        updatedAt: new Date().toISOString(),
        dbBackupFile: "backups/pre-0.2.11.dump",
      });

      const recoveryPromise = orch.recoverInterruptedPending();
      await onRestoreStarted;

      let shutdownResolved = false;
      const shutdownPromise = orch.prepareShutdown(5_000).then(() => {
        shutdownResolved = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(shutdownResolved).toBe(false);

      finishRestore();
      await shutdownPromise;
      await recoveryPromise;
      expect(restoreFinished).toBe(true);
      expect(await store.readPending()).toBeUndefined();
    } finally {
      await host.stop("quit");
    }
  });

  it("prevents stale concurrent onBundleStaged from overwriting newer version and cancels completePauseMs immediately on prepareShutdown", async () => {
    const home = await makeTempDir("linger-orch-race-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    let completeStarted!: () => void;
    const onCompletePause = new Promise<void>((resolve) => {
      completeStarted = resolve;
    });
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "web", check: async () => true }],
      onProgress: (p) => {
        if (p.stage === "complete") completeStarted();
      },
      completePauseMs: 30_000,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 500,
      healthGateIntervalMs: 10,
    });
    const bus = new EventBus();
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.3.0", { web: "0", backend: "0" }),
      );
      await store.beginPending({
        appVersion: "0.3.0",
        releaseFile: "releases/0.3.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(
        makeRelease("0.3.1", { web: "1", backend: "0" }),
      );
      await store.writeReleaseDescriptor(
        makeRelease("0.3.2", { web: "2", backend: "0" }),
      );

      // Slow down readRelease for 0.3.1 so 0.3.2 resolves first; 0.3.1 must NOT clobber 0.3.2.
      const origReadRelease = store.readRelease.bind(store);
      let releaseOlder!: () => void;
      const olderGate = new Promise<void>((resolve) => {
        releaseOlder = resolve;
      });
      const spy = vi
        .spyOn(store, "readRelease")
        .mockImplementation(async (v) => {
          if (v === "0.3.1") await olderGate;
          return origReadRelease(v);
        });
      const slowOld = orch.onBundleStaged("0.3.1");
      await orch.onBundleStaged("0.3.2");
      releaseOlder();
      await slowOld;
      spy.mockRestore();

      expect(orch.state()).toMatchObject({ kind: "ready", version: "0.3.2" });

      // Apply 0.3.2 (which enters a 30s completePauseMs) and verify prepareShutdown aborts the timer promptly.
      const applyPromise = orch.applyStaged();
      await onCompletePause;
      const startMs = Date.now();
      await orch.prepareShutdown(5_000);
      await applyPromise;
      expect(Date.now() - startMs).toBeLessThan(2_000);
    } finally {
      await host.stop("quit");
    }
  });

  it("cancels waiting back to ready and applies immediately when forced while busy", async () => {
    const home = await makeTempDir("linger-orch-force-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();
    const stopActiveOperations = vi.fn(async () => {});
    const restartServices = vi.fn(async () => {});
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 2,
      stopActiveOperations,
      restartServices,
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.3.0"));
      await store.beginPending({
        appVersion: "0.3.0",
        releaseFile: "releases/0.3.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.3.1", { backend: "2" }),
      );
      await orch.onBundleStaged("0.3.1");
      expect(orch.state().kind).toBe("ready");

      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state().kind).toBe("waiting");

      orch.cancelWait();
      expect(orch.state().kind).toBe("ready");

      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state().kind).toBe("waiting");

      expect(await orch.applyStaged({ force: true })).toBe(true);
      expect(stopActiveOperations).toHaveBeenCalledOnce();
      expect(restartServices).toHaveBeenCalledOnce();
      expect((await store.readCurrent())?.appVersion).toBe("0.3.1");
    } finally {
      await host.stop("quit");
    }
  });

  it("auto-applies V2 backend updates after active tasks drain and quiet debounce window elapses", async () => {
    const home = await makeTempDir("linger-orch-auto-idle-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: true,
    });
    const bus = new EventBus();

    let activeOps = 1;
    const committed: string[] = [];
    bus.on("release.committed", (version) => committed.push(version));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      idleDebounceMs: 40,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.4.0"));
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.4.1", { backend: "2" }),
      );
      await orch.onBundleStaged("0.4.1");
      expect(orch.state().kind).toBe("waiting");
      expect(committed).toEqual([]);

      // Drop to 0 then resume work within the debounce window -> must NOT apply yet.
      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeOps = 1;
      bus.emit("runtime.activity", 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(committed).toEqual([]);
      expect(orch.state().kind).toBe("waiting");

      // Stay idle past debounce window -> automatically drains and switches.
      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.4.1"]);
      });
      expect((await store.readCurrent())?.appVersion).toBe("0.4.1");
    } finally {
      await host.stop("quit");
    }
  });

  it("stays in ready when autoInstallUpdatesWhenIdle is false and reacts to preference toggles", async () => {
    const home = await makeTempDir("linger-orch-auto-off-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    const committed: string[] = [];
    bus.on("release.committed", (version) => committed.push(version));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      idleDebounceMs: 25,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.4.0"));
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.4.1", { backend: "2" }),
      );
      await orch.onBundleStaged("0.4.1");
      expect(orch.state().kind).toBe("ready");
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(committed).toEqual([]);

      // Turning auto-install ON while staged & idle automatically switches after debounce.
      config.update({ autoInstallUpdatesWhenIdle: true });
      orch.onAutoInstallPreferenceChanged(true);
      expect(orch.state().kind).toBe("waiting");
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.4.1"]);
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("defers back-to-back automatic forced apply inside the cooldown window unless explicitly user-initiated", async () => {
    const home = await makeTempDir("linger-orch-cooldown-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();
    const stopActiveOperations = vi.fn(async () => {});
    const restartServices = vi.fn(async () => {});
    let currentTimeMs = Date.parse("2026-12-08T00:00:00.000Z");
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const testLog = {
      info: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
      warn: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
      error: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
    };

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 1,
      stopActiveOperations,
      restartServices,
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
      updateCooldownMs: 10 * 60_000,
      now: () => currentTimeMs,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: testLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.3.6"));
      await store.beginPending({
        appVersion: "0.3.6",
        releaseFile: "releases/0.3.6/release.json",
        updatedAt: new Date(currentTimeMs).toISOString(),
      });
      await store.commitPending();

      // First forced update installs 0.3.7 and persists lastUpdateInstall.
      await store.writeReleaseDescriptor(
        makeRelease("0.3.7", { backend: "2" }),
      );
      await orch.onBundleStaged("0.3.7");
      expect(await orch.applyStaged({ force: true })).toBe(true);
      expect(config.get().lastUpdateInstall).toMatchObject({
        version: "0.3.7",
        forced: true,
      });
      expect(
        logs.some(
          (entry) =>
            entry.event ===
              "release_orchestrator.stopping_operations_for_force" &&
            entry.fields.reason === "update_install",
        ),
      ).toBe(true);

      // Two minutes later, 0.3.8 arrives: automatic forced apply must defer within cooldown.
      currentTimeMs += 2 * 60_000;
      await store.writeReleaseDescriptor(
        makeRelease("0.3.8", { backend: "3" }),
      );
      await orch.onBundleStaged("0.3.8");
      expect(await orch.applyStaged({ force: true })).toBe(false);
      expect(stopActiveOperations).toHaveBeenCalledTimes(1);
      expect((await store.readCurrent())?.appVersion).toBe("0.3.7");
      expect(
        logs.some(
          (entry) =>
            entry.event === "release_orchestrator.apply_deferred_cooldown",
        ),
      ).toBe(true);

      // Explicit user-initiated click bypasses cooldown and installs 0.3.8.
      expect(await orch.applyStaged({ force: true, userInitiated: true })).toBe(
        true,
      );
      expect(stopActiveOperations).toHaveBeenCalledTimes(2);
      expect((await store.readCurrent())?.appVersion).toBe("0.3.8");
      expect(
        logs.some(
          (entry) =>
            entry.event === "release_orchestrator.cooldown_bypassed_by_user",
        ),
      ).toBe(true);
    } finally {
      await host.stop("quit");
    }
  });

  it("defers back-to-back automatic non-forced apply inside the cooldown window unless explicitly user-initiated", async () => {
    const home = await makeTempDir("linger-orch-auto-cooldown-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();
    const restartServices = vi.fn(async () => {});
    let currentTimeMs = Date.parse("2026-12-08T00:00:00.000Z");
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const testLog = {
      info: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
      warn: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
      error: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
    };

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices,
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      idleDebounceMs: 60_000,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
      updateCooldownMs: 10 * 60_000,
      now: () => currentTimeMs,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: testLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.3.6"));
      await store.beginPending({
        appVersion: "0.3.6",
        releaseFile: "releases/0.3.6/release.json",
        updatedAt: new Date(currentTimeMs).toISOString(),
      });
      await store.commitPending();

      // First automatic non-forced update installs 0.3.7 with forced: false.
      await store.writeReleaseDescriptor(
        makeRelease("0.3.7", { backend: "2" }),
      );
      await orch.onBundleStaged("0.3.7");
      expect(await orch.applyStaged()).toBe(true);
      expect(config.get().lastUpdateInstall).toMatchObject({
        version: "0.3.7",
        forced: false,
      });
      expect(restartServices).toHaveBeenCalledTimes(1);

      // Two minutes later (< 10m cooldown), 0.3.8 arrives: automatic non-forced
      // apply must still defer rather than bypassing cooldown.
      currentTimeMs += 2 * 60_000;
      await store.writeReleaseDescriptor(
        makeRelease("0.3.8", { backend: "3" }),
      );
      await orch.onBundleStaged("0.3.8");
      expect(await orch.applyStaged()).toBe(false);
      expect(restartServices).toHaveBeenCalledTimes(1);
      expect((await store.readCurrent())?.appVersion).toBe("0.3.7");
      expect(orch.state().kind).toBe("waiting");
      expect(
        logs.some(
          (entry) =>
            entry.event === "release_orchestrator.apply_deferred_cooldown" &&
            entry.fields.version === "0.3.8" &&
            entry.fields.forced === false,
        ),
      ).toBe(true);

      // Explicit user-initiated click bypasses cooldown even without force.
      expect(await orch.applyStaged({ userInitiated: true })).toBe(true);
      expect(restartServices).toHaveBeenCalledTimes(2);
      expect((await store.readCurrent())?.appVersion).toBe("0.3.8");
    } finally {
      await host.stop("quit");
    }
  });

  it("clears #cooldownTimer when disabling auto-install so re-entering waiting honors idleDebounceMs", async () => {
    const home = await makeTempDir("linger-orch-cooldown-toggle-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    // Pin the clock so setup I/O can never consume the 80ms cooldown window
    // before applyStaged runs (the CI runner can stall for >70ms here).
    const cooldownNowMs = Date.now();
    config.update({
      autoInstallUpdatesWhenIdle: true,
      lastUpdateInstall: {
        version: "0.3.6",
        installedAt: new Date(cooldownNowMs - 10).toISOString(),
        forced: false,
      },
    });
    const bus = new EventBus();
    let activeOps = 0;
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      restartServices,
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      idleDebounceMs: 1_000,
      updateCooldownMs: 80,
      now: () => cooldownNowMs,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.3.6"));
      await store.beginPending({
        appVersion: "0.3.6",
        releaseFile: "releases/0.3.6/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.3.7", { backend: "2" }),
      );
      await orch.onBundleStaged("0.3.7");
      // Arms #cooldownTimer (~70ms remaining) while waitingSource === "auto".
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state().kind).toBe("waiting");

      // User disables auto-install while cooldown timer is armed.
      config.update({ autoInstallUpdatesWhenIdle: false });
      orch.onAutoInstallPreferenceChanged(false);
      expect(orch.state().kind).toBe("ready");

      // Re-enter waiting with activeOps = 1, then drain to 0. The cleared
      // cooldown timer must NOT fire early before the 1000ms idle debounce.
      activeOps = 1;
      config.update({ autoInstallUpdatesWhenIdle: true });
      orch.onAutoInstallPreferenceChanged(true);
      expect(orch.state().kind).toBe("waiting");
      activeOps = 0;
      bus.emit("runtime.activity", 0);

      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(restartServices).not.toHaveBeenCalled();
      expect(orch.state().kind).toBe("waiting");
      expect((await store.readCurrent())?.appVersion).toBe("0.3.6");
    } finally {
      await host.stop("quit");
    }
  });

  it("guards #deferUntilCooldown callback when auto-install was turned off in config", async () => {
    const home = await makeTempDir("linger-orch-cooldown-guard-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    // Pin the clock so setup I/O can never consume the 60ms cooldown window
    // before applyStaged runs (the CI runner can stall for >50ms here).
    const cooldownNowMs = Date.now();
    config.update({
      autoInstallUpdatesWhenIdle: true,
      lastUpdateInstall: {
        version: "0.3.6",
        installedAt: new Date(cooldownNowMs - 10).toISOString(),
        forced: false,
      },
    });
    const bus = new EventBus();
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices,
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      idleDebounceMs: 60_000,
      updateCooldownMs: 60,
      now: () => cooldownNowMs,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.3.6"));
      await store.beginPending({
        appVersion: "0.3.6",
        releaseFile: "releases/0.3.6/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.3.7", { backend: "2" }),
      );
      await orch.onBundleStaged("0.3.7");
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state().kind).toBe("waiting");

      // Flip config without invoking onAutoInstallPreferenceChanged(false).
      config.update({ autoInstallUpdatesWhenIdle: false });

      await vi.waitFor(() => {
        expect(orch.state().kind).toBe("ready");
      });
      expect(restartServices).not.toHaveBeenCalled();
      expect((await store.readCurrent())?.appVersion).toBe("0.3.6");
    } finally {
      await host.stop("quit");
    }
  });

  it("defers auto-apply while runtime.model_activity reports active local model invocations and applies once idle", async () => {
    const home = await makeTempDir("linger-orch-model-activity-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: true,
    });
    const bus = new EventBus();

    let running = 1;
    let modelInvokes = 1;
    const committed: string[] = [];
    bus.on("release.committed", (version) => committed.push(version));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => running + modelInvokes,
      idleDebounceMs: 35,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.4.0"));
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.4.1", { backend: "2" }),
      );
      await orch.onBundleStaged("0.4.1");
      expect(orch.state().kind).toBe("waiting");

      // Tasks drop to 0, but local model inference is still active -> must stay waiting.
      running = 0;
      bus.emit("runtime.activity", 0);
      await new Promise((resolve) => setTimeout(resolve, 55));
      expect(committed).toEqual([]);
      expect(orch.state().kind).toBe("waiting");

      // Local model finishes, then another starts inside the debounce window -> cancels timer.
      modelInvokes = 0;
      bus.emit("runtime.model_activity", 0);
      await new Promise((resolve) => setTimeout(resolve, 15));
      modelInvokes = 1;
      bus.emit("runtime.model_activity", 1);
      await new Promise((resolve) => setTimeout(resolve, 55));
      expect(committed).toEqual([]);
      expect(orch.state().kind).toBe("waiting");

      // Local model finishes and stays idle past debounce window -> applies automatically.
      modelInvokes = 0;
      bus.emit("runtime.model_activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.4.1"]);
      });
      expect((await store.readCurrent())?.appVersion).toBe("0.4.1");
    } finally {
      await host.stop("quit");
    }
  });

  it("preserves userInitiated when a manual non-forced apply waits for active work during cooldown", async () => {
    const home = await makeTempDir("linger-orch-manual-idle-cooldown-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const currentTimeMs = Date.parse("2026-12-08T00:02:00.000Z");
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
      lastUpdateInstall: {
        version: "0.4.0",
        // Installed 2 minutes ago -> well inside the 10-minute cooldown window.
        installedAt: new Date(currentTimeMs - 2 * 60_000).toISOString(),
        forced: false,
      },
    });
    const bus = new EventBus();

    let activeOps = 1;
    const committed: string[] = [];
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const testLog = {
      info: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
      warn: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
      error: (event: string, fields: Record<string, unknown>) =>
        logs.push({ event, fields }),
      debug: () => {},
    };
    bus.on("release.committed", (version) => committed.push(version));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      idleDebounceMs: 25,
      updateCooldownMs: 10 * 60_000,
      now: () => currentTimeMs,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: testLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.4.0"));
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date(currentTimeMs - 2 * 60_000).toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.4.1", { backend: "2" }),
      );
      await orch.onBundleStaged("0.4.1");
      expect(orch.state().kind).toBe("ready");

      // User manually requests a non-forced apply while an operation is active
      // inside the 10-minute cooldown window -> enters waiting (manual).
      expect(
        await orch.applyStaged({ force: false, userInitiated: true }),
      ).toBe(false);
      expect(orch.state().kind).toBe("waiting");

      // Once the active operation finishes, idle finish must preserve
      // userInitiated: true and install immediately instead of deferring 10m.
      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.4.1"]);
      });
      expect((await store.readCurrent())?.appVersion).toBe("0.4.1");
      expect(
        logs.some(
          (entry) =>
            entry.event === "release_orchestrator.apply_deferred_cooldown",
        ),
      ).toBe(false);
    } finally {
      await host.stop("quit");
    }
  });

  it("blocks manual and automatic release transitions while a manual rollback is in progress", async () => {
    const home = await makeTempDir("linger-orch-rollback-mutex-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: true,
    });
    const bus = new EventBus();
    let rollbackInProgress = true;
    const restartCalls: string[] = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isRollbackInProgress: () => rollbackInProgress,
      idleDebounceMs: 10,
      restartServices: async (release) => {
        restartCalls.push(release.appVersion);
      },
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 60,
      healthGateIntervalMs: 15,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.4.0"));
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.4.1", { backend: "2" }),
      );
      await orch.onBundleStaged("0.4.1");

      // Both manual applyStaged() and automatic idle timer must refuse to switch.
      expect(await orch.applyStaged({ force: true, userInitiated: true })).toBe(
        false,
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(restartCalls).toEqual([]);
      expect((await store.readCurrent())?.appVersion).toBe("0.4.0");

      // Once rollback completes, applyStaged() proceeds normally.
      rollbackInProgress = false;
      expect(await orch.applyStaged({ force: true, userInitiated: true })).toBe(
        true,
      );
      expect(restartCalls).toEqual(["0.4.1"]);
      expect((await store.readCurrent())?.appVersion).toBe("0.4.1");
    } finally {
      await host.stop("quit");
    }
  });

  it("arms the update drain fence for busy backend updates after drainFenceAfterMs and releases on cancelWait or commit", async () => {
    const home = await makeTempDir("linger-orch-drain-fence-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: true,
    });
    const bus = new EventBus();

    let activeOps = 1;
    const enterDrain = vi.fn();
    const exitDrain = vi.fn();
    const committed: string[] = [];
    bus.on("release.committed", (version) => committed.push(version));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      idleDebounceMs: 25,
      drainFenceAfterMs: 40,
      enterUpdateDrain: enterDrain,
      exitUpdateDrain: exitDrain,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "healthz", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 100,
      healthGateIntervalMs: 15,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.4.0"));
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      });
      await store.commitPending();

      // Web-only release must never engage the backend drain fence.
      await store.writeReleaseDescriptor(makeRelease("0.4.1", { web: "2" }));
      await orch.onBundleStaged("0.4.1");
      await vi.waitFor(() => expect(committed).toEqual(["0.4.1"]));
      expect(enterDrain).not.toHaveBeenCalled();

      // Backend release waiting while busy arms the drain fence after drainFenceAfterMs.
      await store.writeReleaseDescriptor(
        makeRelease("0.4.2", { web: "2", backend: "2" }),
      );
      await orch.onBundleStaged("0.4.2");
      expect(orch.state().kind).toBe("waiting");
      await vi.waitFor(() =>
        expect(enterDrain).toHaveBeenCalledWith("update_install"),
      );

      // cancelWait lifts the fence immediately.
      orch.cancelWait();
      expect(orch.state().kind).toBe("ready");
      expect(exitDrain).toHaveBeenCalledTimes(1);

      // Manual non-forced apply while busy engages the fence immediately, then
      // commits and releases the fence once operations finish.
      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(orch.state().kind).toBe("waiting");
      expect(enterDrain).toHaveBeenCalledTimes(2);

      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => expect(committed).toEqual(["0.4.1", "0.4.2"]));
      expect(exitDrain).toHaveBeenCalledTimes(2);
    } finally {
      await host.stop("quit");
    }
  });

  it("records completedUpdate upon 2+1 commit and clears it on dismiss or post-commit rollback", async () => {
    const home = await makeTempDir("linger-orch-completed-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 100,
      healthGateIntervalMs: 10,
      observationWindowMs: 5_000,
      observationMaxCrashes: 2,
      observationPollIntervalMs: 5_000,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "web", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.2.5", { web: "1" }));
      await store.beginPending({
        appVersion: "0.2.5",
        releaseFile: "releases/0.2.5/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(makeRelease("0.2.6", { web: "2" }));
      await orch.onBundleStaged("0.2.6");
      expect(orch.completedUpdate()).toBeUndefined();

      expect(await orch.applyStaged()).toBe(true);
      expect(orch.completedUpdate()).toEqual({
        version: "0.2.6",
        fromVersion: "0.2.5",
      });

      orch.dismissCompletedUpdate("0.2.5");
      expect(orch.completedUpdate()).toEqual({
        version: "0.2.6",
        fromVersion: "0.2.5",
      });
      orch.dismissCompletedUpdate("0.2.6");
      expect(orch.completedUpdate()).toBeUndefined();

      // Commit a backend release and then trigger a post-commit crash-watchdog
      // rollback: completedUpdate must be cleared so a failed release never
      // surfaces an "Updated to Linger 0.2.7" completion toast.
      await store.writeReleaseDescriptor(
        makeRelease("0.2.7", { backend: "3" }),
      );
      await orch.onBundleStaged("0.2.7");
      expect(await orch.applyStaged()).toBe(true);
      expect(orch.completedUpdate()).toEqual({
        version: "0.2.7",
        fromVersion: "0.2.6",
      });
      expect(watchdog.isObserving("0.2.7")).toBe(true);

      expect(await watchdog.recordCrash("node-services", "OOM")).toBe(false);
      expect(await watchdog.recordCrash("node-services", "OOM")).toBe(true);
      expect(orch.completedUpdate()).toBeUndefined();
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "0.2.7",
        toVersion: "0.2.6",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("clears #stagingPromise when onBundleStaged settles and keeps waitForStaging non-rejecting", async () => {
    const home = await makeTempDir("linger-orch-wait-staging-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "web", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      let rejectRead!: (err: Error) => void;
      const readSpy = vi.spyOn(store, "readRelease").mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRead = reject;
          }),
      );

      bus.emit("bundle.staged", "0.2.6", ["web"]);
      const inFlightWait = orch.waitForStaging();
      let settled = false;
      void inFlightWait.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      rejectRead(new Error("transient read failure"));
      await expect(inFlightWait).resolves.toBeUndefined();
      // Subsequent calls must not reuse the rejected staging promise.
      await expect(orch.waitForStaging()).resolves.toBeUndefined();
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      await host.stop("quit");
    }
  });

  it("replays a newer bundle staged during applyStaged once the active transition settles", async () => {
    const home = await makeTempDir("linger-orch-deferred-stage-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let releaseRestart!: () => void;
    const restartStarted = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    let unblockRestart!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      unblockRestart = resolve;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 100,
      healthGateIntervalMs: 10,
      restartServices: async (rel) => {
        if (rel.appVersion === "0.2.6") {
          releaseRestart();
          await restartGate;
        }
      },
      buildHealthProbes: () => [{ name: "web", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.2.5", { web: "1" }));
      await store.beginPending({
        appVersion: "0.2.5",
        releaseFile: "releases/0.2.5/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(makeRelease("0.2.6", { web: "2" }));
      await store.writeReleaseDescriptor(makeRelease("0.2.7", { web: "3" }));
      await orch.onBundleStaged("0.2.6");

      const applyPromise = orch.applyStaged();
      await restartStarted;
      expect(orch.state().kind).toBe("applying");

      // A newer 2+1 version stages while 0.2.6 is mid-apply.
      bus.emit("bundle.staged", "0.2.7", ["web"]);
      expect(orch.state().kind).toBe("applying");

      unblockRestart();
      expect(await applyPromise).toBe(true);

      // Once 0.2.6 settles, deferred 0.2.7 must replay and surface as ready.
      await vi.waitFor(() => {
        expect(orch.state()).toMatchObject({
          kind: "ready",
          version: "0.2.7",
        });
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("clears waiting/staged local updates on server.changed -> remote and blocks applyStaged on subsequent runtime.activity", async () => {
    const home = await makeTempDir("linger-orch-remote-switch-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    let localMode = true;
    let activeOps = 1;
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      isLocalMode: async () => localMode,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.2.5", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "0.2.5",
        releaseFile: "releases/0.2.5/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.2.6", { backend: "2" }),
      );
      await orch.onBundleStaged("0.2.6");
      expect(orch.state()).toMatchObject({ kind: "ready", version: "0.2.6" });

      // User requests install while a task is running -> orchestrator enters waiting state.
      expect(await orch.applyStaged()).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "0.2.6" });

      // User switches to a remote server in the same process.
      localMode = false;
      bus.emit("server.changed", "https://team.example.com");
      await vi.waitFor(() => {
        expect(orch.state()).toEqual({ kind: "idle" });
      });

      // When running tasks later finish, runtime.activity(0) must NOT apply the old local bundle.
      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(restartServices).not.toHaveBeenCalled();

      // Direct applyStaged() and late onBundleStaged() are also blocked in remote mode.
      expect(await orch.applyStaged()).toBe(false);
      await orch.onBundleStaged("0.2.6");
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(restartServices).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("clears ready, waiting, and queued old-channel updates on resetPendingUpdates so they never install after a channel switch", async () => {
    const home = await makeTempDir("linger-orch-channel-reset-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    let activeOps = 1;
    const restartServices = vi.fn(async () => {});
    const exitUpdateDrain = vi.fn();

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      idleDebounceMs: 10,
      enterUpdateDrain: vi.fn(),
      exitUpdateDrain,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: true,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.5.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "0.5.0",
        releaseFile: "releases/0.5.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Stage an old-channel backend update that enters waiting while activeOps > 0.
      await store.writeReleaseDescriptor(
        makeRelease("0.5.1-daily", { backend: "2" }),
      );
      await orch.onBundleStaged("0.5.1-daily");
      expect(orch.state()).toMatchObject({
        kind: "waiting",
        version: "0.5.1-daily",
      });

      // Channel switch resets pending updates across the orchestrator.
      orch.resetPendingUpdates();
      expect(orch.state()).toEqual({ kind: "idle" });

      // Once tasks go idle, old-channel 0.5.1-daily MUST NOT auto-apply or apply manually.
      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await new Promise((resolve) => setTimeout(resolve, 35));
      expect(restartServices).not.toHaveBeenCalled();
      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(restartServices).not.toHaveBeenCalled();
      expect((await store.readCurrent())?.appVersion).toBe("0.5.0");

      // Also clears ready (manual auto-install off) state cleanly.
      host.ctx.config.update({ autoInstallUpdatesWhenIdle: false });
      await orch.onBundleStaged("0.5.1-daily");
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.5.1-daily",
      });
      orch.resetPendingUpdates();
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(restartServices).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts in-flight pre-apply validation on resetPendingUpdates so a previously ready old-channel release never enters applying or retries", async () => {
    const home = await makeTempDir("linger-orch-preapply-reset-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const restartServices = vi.fn(async () => {});
    const enterUpdateDrain = vi.fn();

    let voiceCheckEntered!: () => void;
    let resolveVoiceIdle!: (idle: boolean) => void;
    const armVoiceGate = () => {
      const entered = new Promise<void>((resolve) => {
        voiceCheckEntered = resolve;
      });
      const gate = new Promise<boolean>((resolve) => {
        resolveVoiceIdle = resolve;
      });
      return { entered, gate };
    };

    let currentVoiceGate = armVoiceGate();
    const isVoiceIdle = vi.fn(async () => {
      voiceCheckEntered();
      return await currentVoiceGate.gate;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isVoiceIdle,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      idleDebounceMs: 10,
      enterUpdateDrain,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.5.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "0.5.0",
        releaseFile: "releases/0.5.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Case 1: Pre-apply isVoiceIdle resolves TRUE (idle) after resetPendingUpdates -> MUST NOT enter applying!
      await store.writeReleaseDescriptor(
        makeRelease("0.5.1-daily", { backend: "2" }),
      );
      await orch.onBundleStaged("0.5.1-daily");
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.5.1-daily",
      });

      const applyPromise1 = orch.applyStaged({ userInitiated: true });
      await currentVoiceGate.entered;

      // Channel switch fires mid-flight during pre-apply validation.
      orch.resetPendingUpdates();
      expect(orch.state()).toEqual({ kind: "idle" });

      resolveVoiceIdle(true);
      expect(await applyPromise1).toBe(false);
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(restartServices).not.toHaveBeenCalled();
      expect((await store.readCurrent())?.appVersion).toBe("0.5.0");

      // Case 2: Pre-apply isVoiceIdle resolves FALSE (busy) after resetPendingUpdates -> MUST NOT enter waiting or schedule retry!
      currentVoiceGate = armVoiceGate();
      await orch.onBundleStaged("0.5.1-daily");
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.5.1-daily",
      });

      const applyPromise2 = orch.applyStaged({ userInitiated: true });
      await currentVoiceGate.entered;

      orch.resetPendingUpdates();
      expect(orch.state()).toEqual({ kind: "idle" });

      resolveVoiceIdle(false);
      expect(await applyPromise2).toBe(false);
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(enterUpdateDrain).not.toHaveBeenCalled();

      // Waiting past debounce timer confirms no stale retry ever fires.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(restartServices).not.toHaveBeenCalled();
      expect(orch.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });

  it("clears ready/waiting old-channel updates when resetPendingUpdates arrives while recoverInterruptedPending awaits readPending with no pending recovery", async () => {
    const home = await makeTempDir("linger-orch-recovery-reset-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      deferStartupRecovery: true,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("0.5.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "0.5.0",
        releaseFile: "releases/0.5.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Stage an old-channel release into `ready`.
      await store.writeReleaseDescriptor(
        makeRelease("0.5.1-daily", { backend: "2" }),
      );
      await orch.onBundleStaged("0.5.1-daily");
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "0.5.1-daily",
      });

      // Pause store.readPending() on an unresolved deferred while recoverInterruptedPending() runs.
      let resolveReadPending!: (
        value: Awaited<ReturnType<BundleStoreModule["readPending"]>>,
      ) => void;
      const readPendingEntered = new Promise<void>((resolveEntered) => {
        vi.spyOn(store, "readPending").mockImplementationOnce(() => {
          resolveEntered();
          return new Promise((resolve) => {
            resolveReadPending = resolve;
          });
        });
      });

      const recoveryPromise = orch.recoverInterruptedPending();
      await readPendingEntered;

      // Channel switch arrives while recoverInterruptedPending() is only awaiting readPending().
      orch.resetPendingUpdates();
      expect(orch.state()).toEqual({ kind: "idle" });

      // Resolve readPending() with undefined (no interrupted pending upgrade).
      resolveReadPending(undefined);
      expect(await recoveryPromise).toBe(false);

      // Old-channel release MUST stay cleared and NEVER retry or enter applying.
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(restartServices).not.toHaveBeenCalled();
      expect((await store.readCurrent())?.appVersion).toBe("0.5.0");
    } finally {
      await host.stop("quit");
    }
  });

  it("promotes a same-version release queued from a new source during an invalidated pre-apply check instead of dropping it", async () => {
    const home = await makeTempDir("linger-orch-same-ver-deferred-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const restartServices = vi.fn(async () => {});

    let resolveVoiceIdle!: (idle: boolean) => void;
    let voiceEntered!: () => void;
    const voiceGate = new Promise<boolean>((resolve) => {
      resolveVoiceIdle = resolve;
    });
    const waitVoiceEntered = new Promise<void>((resolve) => {
      voiceEntered = resolve;
    });
    let pauseFirstVoiceCheck = true;
    const isVoiceIdle = vi.fn(async () => {
      if (pauseFirstVoiceCheck) {
        pauseFirstVoiceCheck = false;
        voiceEntered();
        return await voiceGate;
      }
      return true;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isVoiceIdle,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Source A stages version 2.0.0 and starts pre-apply check.
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });

      const oldApply = orch.applyStaged({ userInitiated: true });
      await waitVoiceEntered;

      // 2. User switches to Source B mid-check and Source B stages the SAME version 2.0.0.
      orch.resetPendingUpdates();
      expect(orch.state()).toEqual({ kind: "idle" });
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "3" }),
      );
      await orch.onBundleStaged("2.0.0");

      // 3. Old pre-apply check finishes and aborts due to source switch.
      resolveVoiceIdle(true);
      expect(await oldApply).toBe(false);

      // 4. Deferred Source B 2.0.0 MUST be promoted cleanly to ready (not dropped).
      await vi.waitFor(() => {
        expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });
      });
      expect(restartServices).not.toHaveBeenCalled();

      // Applying the promoted Source B 2.0.0 succeeds cleanly.
      expect(await orch.applyStaged({ userInitiated: true })).toBe(true);
      expect(restartServices).toHaveBeenCalledTimes(1);
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");
    } finally {
      await host.stop("quit");
    }
  });

  it("does not re-stage a deferred same-version release that failed healthcheck and was denylisted", async () => {
    const home = await makeTempDir("linger-orch-deferred-denylist-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let enterHealthProbe!: () => void;
    const waitHealthProbe = new Promise<void>((resolve) => {
      enterHealthProbe = resolve;
    });
    let releaseHealthProbe!: (healthy: boolean) => void;
    const healthProbeGate = new Promise<boolean>((resolve) => {
      releaseHealthProbe = resolve;
    });

    const restartServices = vi.fn(async () => {});
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      healthGateTimeoutMs: 50,
      healthGateIntervalMs: 10,
      restartServices,
      buildHealthProbes: (release) => [
        {
          name: "backend",
          check: async () => {
            if (release?.appVersion === "2.0.0") {
              enterHealthProbe();
              return await healthProbeGate;
            }
            return true;
          },
        },
      ],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");
      const applying = orch.applyStaged({ userInitiated: true });
      await waitHealthProbe;
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "2.0.0",
      });

      // Source switch + same-version staging from Source B while 2.0.0 is applying.
      orch.resetPendingUpdates();
      await orch.onBundleStaged("2.0.0");

      // Applying 2.0.0 fails healthcheck -> rolls back to 1.0.0 and denylists 2.0.0.
      releaseHealthProbe(false);
      expect(await applying).toBe(false);
      expect(await store.isDenylisted("2.0.0")).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("1.0.0");

      // Deterministically await deferred promotion settlement without fixed sleeps.
      await orch.waitForStaging();

      // Denylisted 2.0.0 MUST NOT re-enter ready/waiting.
      expect(orch.state().kind).toBe("rolled_back");
    } finally {
      await host.stop("quit");
    }
  });

  it("does not redundantly re-stage a deferred same-version release that just applied successfully", async () => {
    const home = await makeTempDir("linger-orch-deferred-already-active-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let enterRestart!: () => void;
    const waitRestart = new Promise<void>((resolve) => {
      enterRestart = resolve;
    });
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });

    const restartServices = vi.fn(async () => {
      enterRestart();
      await restartGate;
    });
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");
      const applying = orch.applyStaged({ userInitiated: true });
      await waitRestart;
      expect(orch.state()).toMatchObject({
        kind: "applying",
        version: "2.0.0",
      });

      // Source switch + same-version staging from Source B while 2.0.0 is applying.
      orch.resetPendingUpdates();
      await orch.onBundleStaged("2.0.0");

      // Applying 2.0.0 succeeds and becomes the active release.
      releaseRestart();
      expect(await applying).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");

      await orch.waitForStaging();

      // Already-active 2.0.0 MUST NOT be redundantly re-staged into ready/waiting.
      expect(orch.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });

  it("preserves deferred new-source staged version when stale isLocalMode resolves false after sourceEpoch increments", async () => {
    const home = await makeTempDir("linger-orch-stale-localmode-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let pauseApplyLocalMode = false;
    let enteredApplyLocalMode!: () => void;
    const waitApplyLocalMode = new Promise<void>((resolve) => {
      enteredApplyLocalMode = resolve;
    });
    let resolveStaleLocalMode!: (local: boolean) => void;
    const staleLocalModeGate = new Promise<boolean>((resolve) => {
      resolveStaleLocalMode = resolve;
    });
    const isLocalMode = vi.fn(async () => {
      if (pauseApplyLocalMode) {
        pauseApplyLocalMode = false;
        enteredApplyLocalMode();
        return await staleLocalModeGate;
      }
      return true;
    });

    const restartServices = vi.fn(async () => {});
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isLocalMode,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. Source A stages 2.0.0 and starts applyStaged(), pausing inside isLocalMode().
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });

      pauseApplyLocalMode = true;
      const staleApply = orch.applyStaged({ userInitiated: true });
      await waitApplyLocalMode;

      // 2. Source switches (sourceEpoch increments) and new source stages 2.1.0 into #deferredStagedVersion.
      orch.resetPendingUpdates();
      expect(orch.state()).toEqual({ kind: "idle" });
      await store.writeReleaseDescriptor(
        makeRelease("2.1.0", { backend: "3" }),
      );
      await orch.onBundleStaged("2.1.0");

      // 3. Stale isLocalMode() from old apply resolves false -> MUST NOT wipe deferred 2.1.0!
      resolveStaleLocalMode(false);
      expect(await staleApply).toBe(false);

      await vi.waitFor(() => {
        expect(orch.state()).toMatchObject({ kind: "ready", version: "2.1.0" });
      });
      expect(restartServices).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("rejects and discards denylisted or already-committed bundles hitting onBundleStaged directly after apply settles", async () => {
    const home = await makeTempDir("linger-orch-direct-entry-guard-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let pauseLocalModeForDirect = false;
    let enteredDirectLocalMode!: () => void;
    const waitDirectLocalMode = new Promise<void>((resolve) => {
      enteredDirectLocalMode = resolve;
    });
    let releaseDirectLocalMode!: (local: boolean) => void;
    const directLocalModeGate = new Promise<boolean>((resolve) => {
      releaseDirectLocalMode = resolve;
    });
    let healthPasses = false;
    const discarded: Array<{ version: string; reason: string }> = [];
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      idleDebounceMs: 0,
      healthGateTimeoutMs: 50,
      healthGateIntervalMs: 10,
      isLocalMode: async () => {
        if (pauseLocalModeForDirect) {
          pauseLocalModeForDirect = false;
          enteredDirectLocalMode();
          return await directLocalModeGate;
        }
        return true;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: (rel) => [
        {
          name: "backend",
          check: async () => rel?.appVersion === "1.0.0" || healthPasses,
        },
      ],
      onStagedCandidateDiscarded: (version, reason) => {
        discarded.push({ version, reason });
      },
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: true,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // 1. 2.0.0 fails healthcheck, rolls back to 1.0.0, and is denylisted.
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");
      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(await store.isDenylisted("2.0.0")).toBe(true);
      expect(orch.state().kind).toBe("rolled_back");
      const restartsAfterRollback = restartServices.mock.calls.length;

      // A new-source bundle paused inside isLocalMode() resumes AFTER rollback/denylist and hits onBundleStaged() directly.
      pauseLocalModeForDirect = true;
      const directDenylisted = orch.onBundleStaged("2.0.0");
      await waitDirectLocalMode;
      releaseDirectLocalMode(true);
      await directDenylisted;
      await orch.waitForStaging();

      // MUST stay rolled_back (NEVER rolled_back -> waiting -> applying) and emit discard hook.
      expect(orch.state().kind).toBe("rolled_back");
      expect(restartServices).toHaveBeenCalledTimes(restartsAfterRollback);
      expect(discarded).toContainEqual({
        version: "2.0.0",
        reason: "denylisted",
      });

      // 2. Commit 3.0.0 cleanly, then hit onBundleStaged("3.0.0") directly -> MUST stay idle and discard.
      orch.dismissRollbackNotice();
      healthPasses = true;
      await store.writeReleaseDescriptor(
        makeRelease("3.0.0", { backend: "3" }),
      );
      await orch.onBundleStaged("3.0.0");
      expect(await orch.applyStaged({ userInitiated: true })).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("3.0.0");
      expect(orch.state()).toEqual({ kind: "idle" });

      await orch.onBundleStaged("3.0.0");
      await orch.waitForStaging();
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(discarded).toContainEqual({
        version: "3.0.0",
        reason: "not_newer_than_current",
      });

      // 3. Direct applyStaged() guard: stage 4.0.0 into ready, then denylist 4.0.0 before applyStaged().
      await store.writeReleaseDescriptor(
        makeRelease("4.0.0", { backend: "4" }),
      );
      await orch.onBundleStaged("4.0.0");
      // Step 1 enables autoInstallUpdatesWhenIdle with idleDebounceMs: 0; cancel
      // the armed 0ms background auto-apply timer so 4.0.0 stays in ready until
      // the explicit applyStaged() guard check runs below.
      orch.cancelWait();
      expect(orch.state()).toMatchObject({ kind: "ready", version: "4.0.0" });
      await store.addDenylist({
        appVersion: "4.0.0",
        failedAt: new Date().toISOString(),
        stage: "healthcheck",
        reason: "externally denylisted",
      });
      const restartsBeforeBlockedApply = restartServices.mock.calls.length;
      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(restartServices).toHaveBeenCalledTimes(restartsBeforeBlockedApply);
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(discarded).toContainEqual({
        version: "4.0.0",
        reason: "denylisted",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("rejects downgrade candidate 2.0.0 queued while 1.0.0 is applying 3.0.0 via both deferred and direct onBundleStaged", async () => {
    const home = await makeTempDir("linger-orch-no-downgrade-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let enteredRestart!: () => void;
    const waitRestart = new Promise<void>((resolve) => {
      enteredRestart = resolve;
    });
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });

    const restartedVersions: string[] = [];
    const discarded: Array<{ version: string; reason: string }> = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async (release) => {
        restartedVersions.push(release.appVersion);
        if (release.appVersion === "3.0.0") {
          enteredRestart();
          await restartGate;
        }
      },
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
      onStagedCandidateDiscarded: (version, reason) => {
        discarded.push({ version, reason });
      },
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("3.0.0", { backend: "3" }),
      );
      await orch.onBundleStaged("3.0.0");
      const applying3 = orch.applyStaged({ userInitiated: true });
      await waitRestart;
      expect(orch.applyingVersion()).toBe("3.0.0");

      // Source switch while 3.0.0 is applying queues lower version 2.0.0 into deferred slot.
      orch.resetPendingUpdates();
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");

      // 3.0.0 finishes and commits -> deferred 2.0.0 MUST be rejected & discarded (0 downgrade).
      releaseRestart();
      expect(await applying3).toBe(true);
      await orch.waitForStaging();

      expect((await store.readCurrent())?.appVersion).toBe("3.0.0");
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(restartedVersions).toEqual(["3.0.0"]);
      expect(discarded).toContainEqual({
        version: "2.0.0",
        reason: "not_newer_than_current",
      });

      // Direct onBundleStaged("2.0.0") after 3.0.0 committed MUST also reject & discard.
      discarded.length = 0;
      await orch.onBundleStaged("2.0.0");
      await orch.waitForStaging();
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(restartedVersions).toEqual(["3.0.0"]);
      expect(discarded).toEqual([
        { version: "2.0.0", reason: "not_newer_than_current" },
      ]);
    } finally {
      await host.stop("quit");
    }
  });

  it("protects an applying release descriptor from in-place overwrite during healthcheck and after commit", async () => {
    const home = await makeTempDir("linger-orch-protect-applying-desc-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let enterHealthProbe!: () => void;
    const waitHealthProbe = new Promise<void>((resolve) => {
      enterHealthProbe = resolve;
    });
    let releaseHealthProbe!: (healthy: boolean) => void;
    const healthProbeGate = new Promise<boolean>((resolve) => {
      releaseHealthProbe = resolve;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async () => {},
      buildHealthProbes: () => [
        {
          name: "backend",
          check: async () => {
            enterHealthProbe();
            return await healthProbeGate;
          },
        },
      ],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      const contentA = makeRelease("2.0.0", { backend: "a" });
      const contentB = makeRelease("2.0.0", { backend: "b" });
      await store.writeReleaseDescriptor(contentA);
      const releasePath = path.join(home, "releases", "2.0.0", "release.json");
      const rawA = await readFile(releasePath, "utf8");

      await orch.onBundleStaged("2.0.0");
      const applying = orch.applyStaged({ userInitiated: true });
      await waitHealthProbe;

      // While 2.0.0 (content A) is healthchecking, overwriting 2.0.0 with content B MUST fail and preserve A byte-for-byte.
      expect(orch.applyingVersion()).toBe("2.0.0");
      await expect(
        store.writeReleaseDescriptor(contentB),
      ).rejects.toBeInstanceOf(ReleaseDescriptorInUseError);
      expect(await readFile(releasePath, "utf8")).toBe(rawA);

      releaseHealthProbe(true);
      expect(await applying).toBe(true);
      expect(orch.applyingVersion()).toBeUndefined();
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");

      // After commit, 2.0.0 is active -> overwriting 2.0.0 with content B STILL fails and preserves A byte-for-byte.
      await expect(
        store.writeReleaseDescriptor(contentB),
      ).rejects.toBeInstanceOf(ReleaseDescriptorInUseError);
      expect(await readFile(releasePath, "utf8")).toBe(rawA);
    } finally {
      await host.stop("quit");
    }
  });

  it("blocks late deferred candidate after manualRecoveryRequired so pending.json and dbBackupFile remain untouched", async () => {
    const home = await makeTempDir("linger-orch-manual-recovery-late-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    const restartedVersions: string[] = [];
    const discarded: Array<{ version: string; reason: string }> = [];
    const discardedBusEvents: Array<{ version: string; reason: string }> = [];
    bus.on("release.staged_discarded", (version, reason) => {
      discardedBusEvents.push({ version, reason });
    });

    let enterV2Restart!: () => void;
    const waitV2Restart = new Promise<void>((resolve) => {
      enterV2Restart = resolve;
    });
    let releaseV2Restart!: () => void;
    const v2RestartGate = new Promise<void>((resolve) => {
      releaseV2Restart = resolve;
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      idleDebounceMs: 0,
      healthGateTimeoutMs: 40,
      healthGateIntervalMs: 10,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      backupDatabase: async (ver) => `backups/pre-${ver}.dump`,
      restoreDatabase: async () => {
        throw new Error("pg_restore failed");
      },
      restartServices: async (rel) => {
        restartedVersions.push(rel.appVersion);
        if (rel.appVersion === "2.0.0") {
          enterV2Restart();
          await v2RestartGate;
        }
      },
      buildHealthProbes: () => [{ name: "backend", check: async () => false }],
      onStagedCandidateDiscarded: (version, reason) => {
        discarded.push({ version, reason });
      },
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: true,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Stage non-rollbackSafe v2 and hold it inside restartServices while v3 stages and suspends in deferTask.
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }, false),
      );
      await store.writeReleaseDescriptor(
        makeRelease("3.0.0", { backend: "3" }, false),
      );
      await orch.onBundleStaged("2.0.0");
      const v2Apply = orch.applyStaged({ userInitiated: true });
      await waitV2Restart;

      // Suspend v3's deferTask on evaluateReleaseCandidateEligibility (via store.isDenylisted).
      let enteredV3Eligibility!: () => void;
      const waitV3Eligibility = new Promise<void>((resolve) => {
        enteredV3Eligibility = resolve;
      });
      let releaseV3Eligibility!: () => void;
      const v3EligibilityGate = new Promise<void>((resolve) => {
        releaseV3Eligibility = resolve;
      });
      const origIsDenylisted = store.isDenylisted.bind(store);
      vi.spyOn(store, "isDenylisted").mockImplementation(async (ver) => {
        if (ver === "3.0.0") {
          enteredV3Eligibility();
          await v3EligibilityGate;
        }
        return origIsDenylisted(ver);
      });

      const v3Stage = orch.onBundleStaged("3.0.0");
      await waitV3Eligibility;

      // Let v2 fail healthcheck + fail pg_restore -> manualRecoveryRequired = true, pending.json + write fence preserved.
      releaseV2Restart();
      expect(await v2Apply).toBe(false);
      expect(orch.rollbackNotice()).toMatchObject({
        fromVersion: "2.0.0",
        manualRecoveryRequired: true,
        dbBackupFile: "backups/pre-2.0.0.dump",
      });
      const pendingPath = path.join(home, "state", "pending.json");
      const pendingBytesBefore = await readFile(pendingPath, "utf8");
      expect(existsSync(store.upgradeWriteFencePath)).toBe(true);

      // Resume v3's suspended deferTask AFTER #applyingPromise cleared.
      releaseV3Eligibility();
      await v3Stage;
      await orch.waitForStaging();

      // v3 MUST be discarded cleanly, pending.json & dbBackupFile byte-identical, and no v3 restart.
      expect(await readFile(pendingPath, "utf8")).toBe(pendingBytesBefore);
      expect(existsSync(store.upgradeWriteFencePath)).toBe(true);
      expect(restartedVersions).toEqual(["2.0.0"]);
      expect(discarded).toContainEqual({
        version: "3.0.0",
        reason: "manual_recovery_required",
      });
      expect(discardedBusEvents).toContainEqual({
        version: "3.0.0",
        reason: "manual_recovery_required",
      });

      // Even after dismissing the in-memory notice, the persisted pending.json + fence still fail closed.
      orch.dismissRollbackNotice();
      discarded.length = 0;
      await orch.onBundleStaged("3.0.0");
      await orch.waitForStaging();
      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(await readFile(pendingPath, "utf8")).toBe(pendingBytesBefore);
      expect(restartedVersions).toEqual(["2.0.0"]);
      expect(discarded).toContainEqual({
        version: "3.0.0",
        reason: "manual_recovery_required",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("handles transient EBUSY or unsafe version in onBundleStaged cleanly so bundle-updater leaves staged and UI never wedges in checking", async () => {
    const home = await makeTempDir("linger-orch-stage-error-discard-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let bundleState:
      | { kind: "idle" }
      | {
          kind: "staged";
          version: string;
          changedModules: readonly ("web" | "backend")[];
        } = { kind: "idle" };
    const discarded: Array<{ version: string; reason: string }> = [];
    bus.on("release.staged_discarded", (appVersion) => {
      if (bundleState.kind === "staged" && bundleState.version === appVersion) {
        bundleState = { kind: "idle" };
      }
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
      onStagedCandidateDiscarded: (version, reason) => {
        discarded.push({ version, reason });
      },
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      // 1. Transient EBUSY thrown by store.readRelease inside onBundleStaged.
      bundleState = {
        kind: "staged",
        version: "2.0.0",
        changedModules: ["backend"],
      };
      expect(
        mergeDesktopUpdateState({
          shellState: { kind: "idle" },
          orchestratorState: orch.state(),
          bundleState,
          hasCustomV2Feed: false,
        }),
      ).toEqual({ kind: "checking" });

      vi.spyOn(store, "readRelease").mockRejectedValueOnce(
        Object.assign(new Error("EBUSY: resource busy or locked"), {
          code: "EBUSY",
        }),
      );
      await expect(orch.onBundleStaged("2.0.0")).resolves.toBeUndefined();
      expect(bundleState).toEqual({ kind: "idle" });
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(discarded).toContainEqual({
        version: "2.0.0",
        reason: "stage_read_failed",
      });
      expect(
        mergeDesktopUpdateState({
          shellState: { kind: "idle" },
          orchestratorState: orch.state(),
          bundleState,
          hasCustomV2Feed: false,
        }),
      ).toEqual({ kind: "idle" });

      // 2. Unsafe version with `..` segment hitting onBundleStaged directly also discards cleanly.
      discarded.length = 0;
      bundleState = {
        kind: "staged",
        version: "2.0.0-rc..1",
        changedModules: ["backend"],
      };
      await expect(orch.onBundleStaged("2.0.0-rc..1")).resolves.toBeUndefined();
      expect(bundleState).toEqual({ kind: "idle" });
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(discarded).toContainEqual({
        version: "2.0.0-rc..1",
        reason: "stage_read_failed",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("releases natural-idle drain fence and recovers from waiting to ready when store.readRelease throws EBUSY in #applyVersion", async () => {
    const home = await makeTempDir("linger-orch-drain-ebusy-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let drainEntered = 0;
    let drainExited = 0;
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      idleDebounceMs: 5,
      naturalIdleMode: true,
      enterUpdateDrainConfirmed: async () => {
        drainEntered += 1;
        return { activeOperations: 0, activeModelInvokes: 0 };
      },
      exitUpdateDrain: () => {
        drainExited += 1;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: true,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });

      // Inject EBUSY on the first store.readRelease inside #applyVersion after confirmNaturalIdleDrain arms the fence.
      vi.spyOn(store, "readRelease").mockRejectedValueOnce(
        Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }),
      );

      await vi.waitFor(() => {
        expect(drainEntered).toBe(1);
        expect(drainExited).toBe(1);
        expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });
      });
      expect(restartServices).not.toHaveBeenCalled();

      // Recovery left state cleanly retryable: a subsequent explicit apply succeeds.
      expect(await orch.applyStaged({ userInitiated: true })).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts auto-triggered pre-apply when cancelWait or onAutoInstallPreferenceChanged(false) fires during pre-apply awaits", async () => {
    const home = await makeTempDir("linger-orch-cancel-during-preapply-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: true,
    });

    let activeDrainFences = 0;
    const stateHistory: string[] = [];
    bus.on("update.changed", (kind) => stateHistory.push(kind));
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      idleDebounceMs: 5,
      naturalIdleMode: true,
      enterUpdateDrainConfirmed: async () => {
        activeDrainFences += 1;
        return { activeOperations: 0, activeModelInvokes: 0 };
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );

      // Case 1: cancelWait() fires while auto-triggered applyStaged is suspended on store.readRelease.
      const origApplyStaged = orch.applyStaged.bind(orch);
      let applyPromise1!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyPromise1 = origApplyStaged(opts);
        return applyPromise1;
      });
      await orch.onBundleStaged("2.0.0");
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });

      let enteredRead1!: () => void;
      const waitRead1 = new Promise<void>((resolve) => {
        enteredRead1 = resolve;
      });
      let releaseRead1!: () => void;
      const readGate1 = new Promise<void>((resolve) => {
        releaseRead1 = resolve;
      });
      const origReadRelease = store.readRelease.bind(store);
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredRead1();
        await readGate1;
        return origReadRelease(ver);
      });

      await waitRead1;
      stateHistory.length = 0;
      orch.cancelWait();
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });

      releaseRead1();
      expect(await applyPromise1).toBe(false);

      expect(stateHistory).not.toContain("applying");
      expect(restartServices).not.toHaveBeenCalled();
      expect(activeDrainFences).toBe(0);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });

      // Dismissed version stays dismissed on re-stage until preference re-enables auto-apply.
      await orch.onBundleStaged("2.0.0");
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });

      // Case 2: onAutoInstallPreferenceChanged(false) fires while auto-triggered applyStaged is suspended on store.readRelease.
      let enteredRead2!: () => void;
      const waitRead2 = new Promise<void>((resolve) => {
        enteredRead2 = resolve;
      });
      let releaseRead2!: () => void;
      const readGate2 = new Promise<void>((resolve) => {
        releaseRead2 = resolve;
      });
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredRead2();
        await readGate2;
        return origReadRelease(ver);
      });
      let applyPromise2!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyPromise2 = origApplyStaged(opts);
        return applyPromise2;
      });

      orch.onAutoInstallPreferenceChanged(true);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });
      await waitRead2;

      stateHistory.length = 0;
      config.update({ autoInstallUpdatesWhenIdle: false });
      orch.onAutoInstallPreferenceChanged(false);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });

      releaseRead2();
      expect(await applyPromise2).toBe(false);

      expect(stateHistory).not.toContain("applying");
      expect(restartServices).not.toHaveBeenCalled();
      expect(activeDrainFences).toBe(0);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });
    } finally {
      await host.stop("quit");
    }
  });

  it("converges out of applying and emits release.localmodels_failed when beginPending or commitPending throws ENOSPC in #applyPureLocalmodelsRelease", async () => {
    const home = await makeTempDir("linger-orch-localmodels-enospc-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    const failedEvents: Array<{ version: string; reason: string }> = [];
    bus.on("release.localmodels_failed", (version, reason) => {
      failedEvents.push({ version, reason });
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      applyLocalmodels: async (rel) => ({
        ok: true,
        version: rel.modules.localmodels?.version ?? rel.appVersion,
      }),
      restartServices: async () => {},
      buildHealthProbes: () => [],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      const makeLmRelease = (
        version: string,
        lmShaChar: string,
      ): LocalReleaseDescriptor => {
        const base = makeRelease(version, { web: "1", backend: "1" });
        return {
          ...base,
          modules: {
            ...base.modules,
            localmodels: {
              artifactId: `localmodels-${lmShaChar}`,
              originAppVersion: version,
              sha256: lmShaChar.repeat(64),
              path: `store/localmodels/localmodels-${lmShaChar}`,
              version: `0.1.${lmShaChar}`,
            },
          },
        };
      };

      await store.writeReleaseDescriptor(makeLmRelease("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Case 1: store.beginPending throws ENOSPC.
      await store.writeReleaseDescriptor(makeLmRelease("1.0.1", "2"));
      vi.spyOn(store, "beginPending").mockRejectedValueOnce(
        Object.assign(new Error("ENOSPC: no space left on device"), {
          code: "ENOSPC",
        }),
      );
      await orch.onBundleStaged("1.0.1");
      await vi.waitFor(() => {
        expect(failedEvents).toContainEqual({
          version: "1.0.1",
          reason: "ENOSPC: no space left on device",
        });
        expect(orch.isTransitioning()).toBe(false);
      });
      expect(orch.state()).toEqual({ kind: "idle" });

      // Case 2: store.commitPending throws ENOSPC.
      failedEvents.length = 0;
      await store.writeReleaseDescriptor(makeLmRelease("1.0.2", "3"));
      vi.spyOn(store, "commitPending").mockRejectedValueOnce(
        Object.assign(new Error("ENOSPC: commit failed"), {
          code: "ENOSPC",
        }),
      );
      await orch.onBundleStaged("1.0.2");
      await vi.waitFor(() => {
        expect(failedEvents).toContainEqual({
          version: "1.0.2",
          reason: "ENOSPC: commit failed",
        });
        expect(orch.isTransitioning()).toBe(false);
      });
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(await store.readPending()).toBeUndefined();

      // Subsequent localmodels release commits cleanly without stalling.
      await store.writeReleaseDescriptor(makeLmRelease("1.0.3", "4"));
      await orch.onBundleStaged("1.0.3");
      await vi.waitFor(async () => {
        expect((await store.readCurrent())?.appVersion).toBe("1.0.3");
        expect(orch.isTransitioning()).toBe(false);
      });
      expect(orch.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });

  it("registers #stagingPromise before awaiting isLocalMode so waitForStaging never returns early", async () => {
    const home = await makeTempDir("linger-orch-wait-staging-localmode-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let enteredLocalMode!: () => void;
    const waitLocalModeEntered = new Promise<void>((resolve) => {
      enteredLocalMode = resolve;
    });
    let releaseLocalMode!: (local: boolean) => void;
    const localModeGate = new Promise<boolean>((resolve) => {
      releaseLocalMode = resolve;
    });
    let firstLocalModeCall = true;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isLocalMode: async () => {
        if (firstLocalModeCall) {
          firstLocalModeCall = false;
          enteredLocalMode();
          return await localModeGate;
        }
        return true;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );

      // Start staging: it pauses immediately inside isLocalMode().
      const staging = orch.onBundleStaged("2.0.0");
      await waitLocalModeEntered;

      // waitForStaging() MUST stay pending until isLocalMode() AND descriptor staging complete.
      let waitSettled = false;
      const waitPromise = orch.waitForStaging().then(() => {
        waitSettled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(waitSettled).toBe(false);

      releaseLocalMode(true);
      await waitPromise;
      await staging;
      expect(waitSettled).toBe(true);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });
    } finally {
      await host.stop("quit");
    }
  });

  it("keeps running release and on-disk descriptor coherent when same-version writeReleaseDescriptor races apply acquisition", async () => {
    const home = await makeTempDir("linger-orch-toctou-acquire-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    const restartedBackendShas: string[] = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async (rel) => {
        restartedBackendShas.push(rel.modules.backend.sha256);
      },
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      const variantA = makeRelease("2.0.0", { backend: "a" });
      const variantB = makeRelease("2.0.0", { backend: "b" });
      await store.writeReleaseDescriptor(variantA);
      await orch.onBundleStaged("2.0.0");

      // Pause the second readRelease("2.0.0") inside acquireApplyingVersion while
      // Writer B races writeReleaseDescriptor("2.0.0", variantB).
      let readCount = 0;
      let enteredAcquireRead!: () => void;
      const waitAcquireRead = new Promise<void>((resolve) => {
        enteredAcquireRead = resolve;
      });
      let releaseAcquireRead!: () => void;
      const acquireReadGate = new Promise<void>((resolve) => {
        releaseAcquireRead = resolve;
      });
      const origReadRelease = store.readRelease.bind(store);
      vi.spyOn(store, "readRelease").mockImplementation(async (ver) => {
        if (ver === "2.0.0") {
          readCount += 1;
          if (readCount === 2) {
            enteredAcquireRead();
            await acquireReadGate;
          }
        }
        return origReadRelease(ver);
      });

      const applyPromise = orch.applyStaged({ userInitiated: true });
      await waitAcquireRead;

      const writerBError = store.writeReleaseDescriptor(variantB).then(
        () => undefined,
        (err: unknown) => err,
      );
      releaseAcquireRead();

      expect(await applyPromise).toBe(true);
      expect(await writerBError).toBeInstanceOf(ReleaseDescriptorInUseError);
      expect(restartedBackendShas).toEqual([variantA.modules.backend.sha256]);
      expect((await store.currentRelease())?.modules.backend.sha256).toBe(
        variantA.modules.backend.sha256,
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts deferred staged promotion when sourceEpoch changes while hasUnresolvedManualRecovery resolves false", async () => {
    const home = await makeTempDir("linger-orch-deferred-epoch-false-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let enteredRestart!: () => void;
    const waitRestart = new Promise<void>((resolve) => {
      enteredRestart = resolve;
    });
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });

    const restartedVersions: string[] = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      idleDebounceMs: 5,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async (rel) => {
        restartedVersions.push(rel.appVersion);
        if (rel.appVersion === "2.0.0") {
          enteredRestart();
          await restartGate;
        }
      },
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: true,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await store.writeReleaseDescriptor(
        makeRelease("3.0.0", { backend: "3" }),
      );

      await orch.onBundleStaged("2.0.0");
      const applying2 = orch.applyStaged({ userInitiated: true });
      await waitRestart;

      // Queue 3.0.0 in #deferredStagedVersion under the current sourceEpoch.
      await orch.onBundleStaged("3.0.0");

      // Suspend the second hasUnresolvedPendingRecovery call inside
      // #promoteDeferredStagedVersion (after evaluateReleaseCandidateEligibility).
      let enteredSecondRecoveryCheck!: () => void;
      const waitSecondRecoveryCheck = new Promise<void>((resolve) => {
        enteredSecondRecoveryCheck = resolve;
      });
      let releaseSecondRecoveryCheck!: (value: boolean) => void;
      const secondRecoveryGate = new Promise<boolean>((resolve) => {
        releaseSecondRecoveryCheck = resolve;
      });
      const origHasUnresolved = store.hasUnresolvedPendingRecovery.bind(store);
      let recoveryChecksAfterRelease = 0;
      vi.spyOn(store, "hasUnresolvedPendingRecovery").mockImplementation(
        async () => {
          recoveryChecksAfterRelease += 1;
          if (recoveryChecksAfterRelease === 2) {
            enteredSecondRecoveryCheck();
            return secondRecoveryGate;
          }
          return origHasUnresolved();
        },
      );

      releaseRestart();
      expect(await applying2).toBe(true);
      await waitSecondRecoveryCheck;

      // Source switches while #promoteDeferredStagedVersion is awaiting
      // hasUnresolvedManualRecovery, which then resolves false.
      orch.resetPendingUpdates();
      releaseSecondRecoveryCheck(false);
      await orch.waitForStaging();

      expect(orch.state()).toEqual({ kind: "idle" });
      expect(restartedVersions).toEqual(["2.0.0"]);
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts #applyPureLocalmodelsRelease on sourceEpoch switch or same-version backend escalation under version lock", async () => {
    const home = await makeTempDir("linger-orch-lm-epoch-rediff-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    const applyLocalmodels = vi.fn(async (rel: LocalReleaseDescriptor) => ({
      ok: true,
      version: rel.modules.localmodels?.version ?? rel.appVersion,
      noOp: true,
    }));
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      applyLocalmodels,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      const makeLmRelease = (
        version: string,
        opts: {
          readonly backend?: string;
          readonly localmodels: string;
          readonly rollbackSafe?: boolean;
        },
      ): LocalReleaseDescriptor => {
        const base = makeRelease(
          version,
          { web: "1", backend: opts.backend ?? "1" },
          opts.rollbackSafe ?? true,
        );
        return {
          ...base,
          modules: {
            ...base.modules,
            localmodels: {
              artifactId: `localmodels-${opts.localmodels}`,
              originAppVersion: version,
              sha256: opts.localmodels.repeat(64),
              path: `store/localmodels/localmodels-${opts.localmodels}`,
              version: `0.1.${opts.localmodels}`,
            },
          },
        };
      };

      await store.writeReleaseDescriptor(
        makeLmRelease("1.0.0", { backend: "1", localmodels: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Case 1: Source switches while #applyPureLocalmodelsRelease is suspended
      // before acquireApplyingVersion, and new source writes same-version 2.0.0
      // with backend changed (rollbackSafe: false) and unchanged localmodels.
      await store.writeReleaseDescriptor(
        makeLmRelease("2.0.0", { backend: "1", localmodels: "2" }),
      );
      const origApplyStaged = orch.applyStaged.bind(orch);
      let applyPromise1!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyPromise1 = origApplyStaged(opts);
        return applyPromise1;
      });

      let enteredPreAcquire1!: () => void;
      const waitPreAcquire1 = new Promise<void>((resolve) => {
        enteredPreAcquire1 = resolve;
      });
      let releasePreAcquire1!: () => void;
      const preAcquireGate1 = new Promise<void>((resolve) => {
        releasePreAcquire1 = resolve;
      });
      const origAcquire = store.acquireApplyingVersion.bind(store);
      vi.spyOn(store, "acquireApplyingVersion").mockImplementationOnce(
        async (ver) => {
          enteredPreAcquire1();
          await preAcquireGate1;
          return origAcquire(ver);
        },
      );

      await orch.onBundleStaged("2.0.0");
      await waitPreAcquire1;

      orch.resetPendingUpdates();
      await store.writeReleaseDescriptor(
        makeLmRelease("2.0.0", {
          backend: "2",
          localmodels: "1",
          rollbackSafe: false,
        }),
      );
      releasePreAcquire1();

      expect(await applyPromise1).toBe(false);
      expect(applyLocalmodels).not.toHaveBeenCalled();
      expect(restartServices).not.toHaveBeenCalled();
      expect((await store.readCurrent())?.appVersion).toBe("1.0.0");
      expect(await store.readPending()).toBeUndefined();
      expect(orch.state()).toEqual({ kind: "idle" });

      // Case 2: Same source epoch, same-version descriptor escalates from pure
      // localmodels to backend (rollbackSafe: false) before acquireApplyingVersion.
      await store.writeReleaseDescriptor(
        makeLmRelease("2.0.1", { backend: "1", localmodels: "2" }),
      );
      let applyPromise2!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyPromise2 = origApplyStaged(opts);
        return applyPromise2;
      });

      let enteredPreAcquire2!: () => void;
      const waitPreAcquire2 = new Promise<void>((resolve) => {
        enteredPreAcquire2 = resolve;
      });
      let releasePreAcquire2!: () => void;
      const preAcquireGate2 = new Promise<void>((resolve) => {
        releasePreAcquire2 = resolve;
      });
      vi.spyOn(store, "acquireApplyingVersion").mockImplementationOnce(
        async (ver) => {
          enteredPreAcquire2();
          await preAcquireGate2;
          return origAcquire(ver);
        },
      );

      await orch.onBundleStaged("2.0.1");
      await waitPreAcquire2;

      await store.writeReleaseDescriptor(
        makeLmRelease("2.0.1", {
          backend: "3",
          localmodels: "1",
          rollbackSafe: false,
        }),
      );
      releasePreAcquire2();

      expect(await applyPromise2).toBe(false);
      expect(applyLocalmodels).not.toHaveBeenCalled();
      expect(restartServices).not.toHaveBeenCalled();
      expect((await store.readCurrent())?.appVersion).toBe("1.0.0");
      expect(await store.readPending()).toBeUndefined();
      expect(orch.state()).toMatchObject({
        kind: "ready",
        version: "2.0.1",
        diff: { scope: "backend", action: "restart-services" },
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("recovers cleanly from transient EBUSY on acquireApplyingVersion or hasUnresolvedManualRecovery in #applyPureLocalmodelsRelease", async () => {
    const home = await makeTempDir("linger-orch-lm-preapply-ebusy-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    const failedEvents: Array<{ version: string; reason: string }> = [];
    bus.on("release.localmodels_failed", (version, reason) => {
      failedEvents.push({ version, reason });
    });
    let activeDrainFences = 0;

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      enterUpdateDrain: () => {
        activeDrainFences += 1;
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      applyLocalmodels: async (rel) => ({
        ok: true,
        version: rel.modules.localmodels?.version ?? rel.appVersion,
      }),
      restartServices: async () => {},
      buildHealthProbes: () => [],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      const makeLmRelease = (
        version: string,
        lmShaChar: string,
      ): LocalReleaseDescriptor => {
        const base = makeRelease(version, { web: "1", backend: "1" });
        return {
          ...base,
          modules: {
            ...base.modules,
            localmodels: {
              artifactId: `localmodels-${lmShaChar}`,
              originAppVersion: version,
              sha256: lmShaChar.repeat(64),
              path: `store/localmodels/localmodels-${lmShaChar}`,
              version: `0.1.${lmShaChar}`,
            },
          },
        };
      };

      await store.writeReleaseDescriptor(makeLmRelease("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Case 1: Transient EBUSY on store.acquireApplyingVersion inside #applyPureLocalmodelsRelease.
      await store.writeReleaseDescriptor(makeLmRelease("1.0.1", "2"));
      const origApplyStaged = orch.applyStaged.bind(orch);
      let apply1!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        apply1 = origApplyStaged(opts);
        return apply1;
      });
      vi.spyOn(store, "acquireApplyingVersion").mockRejectedValueOnce(
        Object.assign(new Error("EBUSY: version lock busy"), { code: "EBUSY" }),
      );

      await orch.onBundleStaged("1.0.1");
      expect(await apply1).toBe(false);
      expect(activeDrainFences).toBe(0);
      expect(orch.isTransitioning()).toBe(false);
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(failedEvents).toContainEqual({
        version: "1.0.1",
        reason: "EBUSY: version lock busy",
      });

      // Retry succeeds cleanly without permanent penalty.
      let retry1!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        retry1 = origApplyStaged(opts);
        return retry1;
      });
      await orch.onBundleStaged("1.0.1");
      expect(await retry1).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("1.0.1");

      // Case 2: Transient EBUSY on hasUnresolvedPendingRecovery inside #applyPureLocalmodelsRelease.
      failedEvents.length = 0;
      await store.writeReleaseDescriptor(makeLmRelease("1.0.2", "3"));
      let apply2!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        apply2 = origApplyStaged(opts);
        return apply2;
      });

      const origHasUnresolved = store.hasUnresolvedPendingRecovery.bind(store);
      let pendingChecks = 0;
      const unresolvedSpy = vi
        .spyOn(store, "hasUnresolvedPendingRecovery")
        .mockImplementation(async () => {
          pendingChecks += 1;
          // Checks 1-2: onBundleStaged; 3-4: #applyStagedInternal; 5: #applyVersion;
          // 6: preRecovery inside #applyPureLocalmodelsRelease.
          if (pendingChecks === 6) {
            throw Object.assign(new Error("EBUSY: pending.json busy"), {
              code: "EBUSY",
            });
          }
          return origHasUnresolved();
        });

      await orch.onBundleStaged("1.0.2");
      expect(await apply2).toBe(false);
      unresolvedSpy.mockRestore();
      expect(activeDrainFences).toBe(0);
      expect(orch.isTransitioning()).toBe(false);
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(failedEvents).toContainEqual({
        version: "1.0.2",
        reason: "EBUSY: pending.json busy",
      });

      // Retry succeeds cleanly.
      let retry2!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        retry2 = origApplyStaged(opts);
        return retry2;
      });
      await orch.onBundleStaged("1.0.2");
      expect(await retry2).toBe(true);
      expect((await store.readCurrent())?.appVersion).toBe("1.0.2");
    } finally {
      await host.stop("quit");
    }
  });

  it("releases drain fence immediately when #applyVersion backs off to waiting on busy ops or voice at both checkpoints", async () => {
    const home = await makeTempDir("linger-orch-busy-backoff-drain-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let activeOps = 0;
    let voiceIdle = true;
    let activeDrainFences = 0;
    let exitDrainCalls = 0;
    const restartServices = vi.fn(async () => {});

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      isVoiceIdle: () => voiceIdle,
      idleDebounceMs: 5,
      naturalIdleMode: true,
      enterUpdateDrainConfirmed: async () => {
        activeDrainFences += 1;
        return { activeOperations: 0, activeModelInvokes: 0 };
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
        exitDrainCalls += 1;
      },
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: true,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );

      const origApplyStaged = orch.applyStaged.bind(orch);
      const origReadRelease = store.readRelease.bind(store);
      const origAcquire = store.acquireApplyingVersion.bind(store);

      // Checkpoint 1a: activeOps becomes > 0 before initial busy check.
      let apply1a!: Promise<boolean>;
      const apply1aStarted = new Promise<void>((resolve) => {
        vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
          apply1a = origApplyStaged(opts);
          resolve();
          return apply1a;
        });
      });
      await orch.onBundleStaged("2.0.0");
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        activeOps = 1;
        return origReadRelease(ver);
      });
      await apply1aStarted;
      expect(await apply1a).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });
      expect(activeDrainFences).toBe(0);
      expect(exitDrainCalls).toBe(1);

      // Checkpoint 1b: voiceIdle becomes false before initial busy check.
      activeOps = 0;
      voiceIdle = true;
      let apply1b!: Promise<boolean>;
      const apply1bStarted = new Promise<void>((resolve) => {
        vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
          apply1b = origApplyStaged(opts);
          resolve();
          return apply1b;
        });
      });
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        voiceIdle = false;
        return origReadRelease(ver);
      });
      bus.emit("runtime.activity", 0);
      await apply1bStarted;
      expect(await apply1b).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });
      expect(activeDrainFences).toBe(0);
      expect(exitDrainCalls).toBe(2);

      // Checkpoint 2a: finalActiveOps becomes > 0 after acquireApplyingVersion.
      activeOps = 0;
      voiceIdle = true;
      let apply2a!: Promise<boolean>;
      const apply2aStarted = new Promise<void>((resolve) => {
        vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
          apply2a = origApplyStaged(opts);
          resolve();
          return apply2a;
        });
      });
      vi.spyOn(store, "acquireApplyingVersion").mockImplementationOnce(
        async (ver) => {
          const result = await origAcquire(ver);
          activeOps = 1;
          return result;
        },
      );
      bus.emit("runtime.activity", 0);
      await apply2aStarted;
      expect(await apply2a).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });
      expect(activeDrainFences).toBe(0);
      expect(exitDrainCalls).toBe(3);

      // Checkpoint 2b: finalVoiceIdle becomes false after acquireApplyingVersion.
      activeOps = 0;
      voiceIdle = true;
      let apply2b!: Promise<boolean>;
      const apply2bStarted = new Promise<void>((resolve) => {
        vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
          apply2b = origApplyStaged(opts);
          resolve();
          return apply2b;
        });
      });
      vi.spyOn(store, "acquireApplyingVersion").mockImplementationOnce(
        async (ver) => {
          const result = await origAcquire(ver);
          voiceIdle = false;
          return result;
        },
      );
      bus.emit("runtime.activity", 0);
      await apply2bStarted;
      expect(await apply2b).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });
      expect(activeDrainFences).toBe(0);
      expect(exitDrainCalls).toBe(4);
      expect(restartServices).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("does not abort or wedge a manual waiting apply when onAutoInstallPreferenceChanged(false) fires", async () => {
    const home = await makeTempDir("linger-orch-manual-wait-auto-off-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });

    let activeOps = 1;
    const restartedVersions: string[] = [];
    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      idleDebounceMs: 5,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async (rel) => {
        restartedVersions.push(rel.appVersion);
      },
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(
        makeRelease("1.0.0", { backend: "1" }),
      );
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Case 1: User-initiated manual wait survives onAutoInstallPreferenceChanged(false).
      await store.writeReleaseDescriptor(
        makeRelease("2.0.0", { backend: "2" }),
      );
      await orch.onBundleStaged("2.0.0");
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.0.0" });

      expect(await orch.applyStaged({ userInitiated: true })).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });

      let enteredRead1!: () => void;
      const waitRead1 = new Promise<void>((resolve) => {
        enteredRead1 = resolve;
      });
      let releaseRead1!: () => void;
      const readGate1 = new Promise<void>((resolve) => {
        releaseRead1 = resolve;
      });
      const origReadRelease = store.readRelease.bind(store);
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredRead1();
        await readGate1;
        return origReadRelease(ver);
      });

      const origApplyStaged = orch.applyStaged.bind(orch);
      let manualApplyPromise!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        manualApplyPromise = origApplyStaged(opts);
        return manualApplyPromise;
      });

      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await waitRead1;

      config.update({ autoInstallUpdatesWhenIdle: false });
      orch.onAutoInstallPreferenceChanged(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.0.0" });

      releaseRead1();
      expect(await manualApplyPromise).toBe(true);
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(restartedVersions).toEqual(["2.0.0"]);
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");

      // Case 2: Auto-wait is still aborted by onAutoInstallPreferenceChanged(false).
      await store.writeReleaseDescriptor(
        makeRelease("2.1.0", { backend: "3" }),
      );
      config.update({ autoInstallUpdatesWhenIdle: true });
      let autoApplyPromise!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        autoApplyPromise = origApplyStaged(opts);
        return autoApplyPromise;
      });
      await orch.onBundleStaged("2.1.0");
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "2.1.0" });

      let enteredRead2!: () => void;
      const waitRead2 = new Promise<void>((resolve) => {
        enteredRead2 = resolve;
      });
      let releaseRead2!: () => void;
      const readGate2 = new Promise<void>((resolve) => {
        releaseRead2 = resolve;
      });
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredRead2();
        await readGate2;
        return origReadRelease(ver);
      });

      await waitRead2;
      config.update({ autoInstallUpdatesWhenIdle: false });
      orch.onAutoInstallPreferenceChanged(false);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.1.0" });

      releaseRead2();
      expect(await autoApplyPromise).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.1.0" });
      expect(restartedVersions).toEqual(["2.0.0"]);
    } finally {
      await host.stop("quit");
    }
  });

  it("cancels pure-localmodels hot-swap before RPC dispatch when source switches while waiting for daemon readiness", async () => {
    const home = await makeTempDir("linger-orch-lm-prerpc-switch-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let liveDaemonVersion = "1.0.0";
    let waitEntered!: () => void;
    const waitEnteredPromise = new Promise<void>((resolve) => {
      waitEntered = resolve;
    });
    const waitUntilReady = vi.fn(
      (_timeoutMs?: number, signal?: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          waitEntered();
          if (signal?.aborted) {
            resolve(false);
            return;
          }
          signal?.addEventListener("abort", () => resolve(false), {
            once: true,
          });
        }),
    );
    const applyUnifiedLocalmodels = vi.fn(async () => {
      liveDaemonVersion = "2.0.0";
      return { ok: true, version: "0.1.2" };
    });
    const failedEvents: Array<{ version: string; reason: string }> = [];
    bus.on("release.localmodels_failed", (version, reason) => {
      failedEvents.push({ version, reason });
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      applyLocalmodels: createApplyLocalmodelsHook({
        bundleStore: store,
        daemon: { waitUntilReady, applyUnifiedLocalmodels },
        target: "darwin-arm64",
      }),
      restartServices: async () => {},
      buildHealthProbes: () => [],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      const makeLmRelease = (
        version: string,
        lmChar: string,
      ): LocalReleaseDescriptor => {
        const base = makeRelease(version, { web: "1", backend: "1" });
        return {
          ...base,
          modules: {
            ...base.modules,
            localmodels: {
              artifactId: `localmodels-${lmChar}`,
              originAppVersion: version,
              sha256: lmChar.repeat(64),
              path: `store/localmodels/localmodels-${lmChar}`,
              version: `0.1.${lmChar}`,
            },
          },
        };
      };

      await store.writeReleaseDescriptor(makeLmRelease("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(makeLmRelease("2.0.0", "2"));
      await store.writeSignedManifestSnapshot(
        "2.0.0",
        Buffer.from('{"schema":3}'),
        "sig-2.0.0",
      );

      const origApplyStaged = orch.applyStaged.bind(orch);
      let applyPromise!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyPromise = origApplyStaged(opts);
        return applyPromise;
      });

      await orch.onBundleStaged("2.0.0");
      await waitEnteredPromise;

      const updateEventsAfterSwitch: string[] = [];
      bus.on("update.changed", (kind) => updateEventsAfterSwitch.push(kind));

      // Source switches while waiting for daemon readiness before RPC dispatch.
      orch.resetPendingUpdates();

      expect(await applyPromise).toBe(false);
      await orch.waitForPureLocalmodelsApply();

      expect(applyUnifiedLocalmodels).not.toHaveBeenCalled();
      expect(liveDaemonVersion).toBe("1.0.0");
      expect((await store.readCurrent())?.appVersion).toBe("1.0.0");
      expect(await store.readPending()).toBeUndefined();
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(failedEvents).toEqual([]);
      expect(updateEventsAfterSwitch).toEqual([]);
    } finally {
      await host.stop("quit");
    }
  });

  it("commits current.json without split-brain when source switches mid-RPC during pure-localmodels hot-swap, while aborting no-op switches", async () => {
    const home = await makeTempDir("linger-orch-lm-midrpc-switch-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let liveDaemonVersion = "1.0.0";
    let rpcEntered!: () => void;
    let waitRpcEntered = new Promise<void>((resolve) => {
      rpcEntered = resolve;
    });
    let resolveRpc!: (outcome: {
      readonly ok: boolean;
      readonly version?: string;
      readonly noOp?: boolean;
    }) => void;

    const applyLocalmodels = vi.fn(async (rel: LocalReleaseDescriptor) => {
      rpcEntered();
      const outcome = await new Promise<{
        readonly ok: boolean;
        readonly version?: string;
        readonly noOp?: boolean;
      }>((resolve) => {
        resolveRpc = resolve;
      });
      if (outcome.ok && !outcome.noOp) {
        liveDaemonVersion = rel.appVersion;
      }
      return outcome;
    });

    const committedVersions: string[] = [];
    bus.on("release.committed", (version) => committedVersions.push(version));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      applyLocalmodels,
      restartServices: async () => {},
      buildHealthProbes: () => [],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      const makeLmRelease = (
        version: string,
        lmChar: string,
      ): LocalReleaseDescriptor => {
        const base = makeRelease(version, { web: "1", backend: "1" });
        return {
          ...base,
          modules: {
            ...base.modules,
            localmodels: {
              artifactId: `localmodels-${lmChar}`,
              originAppVersion: version,
              sha256: lmChar.repeat(64),
              path: `store/localmodels/localmodels-${lmChar}`,
              version: `0.1.${lmChar}`,
            },
          },
        };
      };

      await store.writeReleaseDescriptor(makeLmRelease("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Case 1: Live hot-swap RPC succeeds after source switch -> current.json commits 2.0.0.
      await store.writeReleaseDescriptor(makeLmRelease("2.0.0", "2"));
      const origApplyStaged = orch.applyStaged.bind(orch);
      let applyPromise1!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyPromise1 = origApplyStaged(opts);
        return applyPromise1;
      });

      await orch.onBundleStaged("2.0.0");
      await waitRpcEntered;

      const updateEventsAfterSwitch: string[] = [];
      bus.on("update.changed", (kind) => updateEventsAfterSwitch.push(kind));

      // Switch update source while RPC is in flight.
      orch.resetPendingUpdates();

      let postSwitchCurrentVersion: string | undefined;
      const waitPostCommit = orch
        .waitForPureLocalmodelsApply()
        .then(async () => {
          postSwitchCurrentVersion = (await store.readCurrent())?.appVersion;
        });

      resolveRpc({ ok: true, version: "0.1.2" });

      expect(await applyPromise1).toBe(true);
      await waitPostCommit;

      expect(liveDaemonVersion).toBe("2.0.0");
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");
      expect(postSwitchCurrentVersion).toBe("2.0.0");
      expect(await store.readPending()).toBeUndefined();
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(committedVersions).toEqual(["2.0.0"]);
      expect(updateEventsAfterSwitch).toEqual([]);

      // Case 2: No-op RPC after source switch (daemon unchanged) -> aborts without advancing current.json.
      waitRpcEntered = new Promise<void>((resolve) => {
        rpcEntered = resolve;
      });
      await store.writeReleaseDescriptor(makeLmRelease("2.1.0", "3"));
      let applyPromise2!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyPromise2 = origApplyStaged(opts);
        return applyPromise2;
      });

      await orch.onBundleStaged("2.1.0");
      await waitRpcEntered;

      orch.resetPendingUpdates();
      resolveRpc({ ok: true, version: "0.1.3", noOp: true });

      expect(await applyPromise2).toBe(false);
      await orch.waitForPureLocalmodelsApply();

      expect(liveDaemonVersion).toBe("2.0.0");
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");
      expect(await store.readPending()).toBeUndefined();
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(committedVersions).toEqual(["2.0.0"]);
    } finally {
      await host.stop("quit");
    }
  });

  it("commits current.json when source switches post-RPC/pre-commit, while preserving unresolved manual-recovery pending.json", async () => {
    const home = await makeTempDir("linger-orch-lm-postrpc-switch-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();

    let liveDaemonVersion = "1.0.0";
    const applyLocalmodels = vi.fn(async (rel: LocalReleaseDescriptor) => {
      liveDaemonVersion = rel.appVersion;
      return {
        ok: true,
        version: rel.modules.localmodels?.version ?? rel.appVersion,
      };
    });

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      applyLocalmodels,
      restartServices: async () => {},
      buildHealthProbes: () => [],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      {
        config: new ConfigStore(path.join(home, "config.json"), {
          autoInstallUpdatesWhenIdle: false,
        }),
        log: noopLog,
        bus,
      },
    );
    await host.start();
    try {
      const makeLmRelease = (
        version: string,
        lmChar: string,
      ): LocalReleaseDescriptor => {
        const base = makeRelease(version, { web: "1", backend: "1" });
        return {
          ...base,
          modules: {
            ...base.modules,
            localmodels: {
              artifactId: `localmodels-${lmChar}`,
              originAppVersion: version,
              sha256: lmChar.repeat(64),
              path: `store/localmodels/localmodels-${lmChar}`,
              version: `0.1.${lmChar}`,
            },
          },
        };
      };

      await store.writeReleaseDescriptor(makeLmRelease("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      const origApplyStaged = orch.applyStaged.bind(orch);

      // Subcase A: Source switches during the await right before beginPending.
      await store.writeReleaseDescriptor(makeLmRelease("2.0.0", "2"));
      let applyA!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyA = origApplyStaged(opts);
        return applyA;
      });
      const origBeginPending = store.beginPending.bind(store);
      vi.spyOn(store, "beginPending").mockImplementationOnce(async (ptr) => {
        orch.resetPendingUpdates();
        return origBeginPending(ptr);
      });

      await orch.onBundleStaged("2.0.0");
      expect(await applyA).toBe(true);
      expect(liveDaemonVersion).toBe("2.0.0");
      expect((await store.readCurrent())?.appVersion).toBe("2.0.0");
      expect(await store.readPending()).toBeUndefined();
      expect(orch.state()).toEqual({ kind: "idle" });

      // Subcase B: Source switches right after beginPending, right before commitPending.
      await store.writeReleaseDescriptor(makeLmRelease("2.0.1", "3"));
      let applyB!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyB = origApplyStaged(opts);
        return applyB;
      });
      vi.spyOn(store, "beginPending").mockImplementationOnce(async (ptr) => {
        await origBeginPending(ptr);
        orch.resetPendingUpdates();
      });

      await orch.onBundleStaged("2.0.1");
      expect(await applyB).toBe(true);
      expect(liveDaemonVersion).toBe("2.0.1");
      expect((await store.readCurrent())?.appVersion).toBe("2.0.1");
      expect(await store.readPending()).toBeUndefined();
      expect(orch.state()).toEqual({ kind: "idle" });

      // Subcase C: Source switches post-RPC while an unresolved manual-recovery
      // pending.json exists on disk -> must refuse to overwrite pending.json.
      await store.writeReleaseDescriptor(makeLmRelease("2.0.2", "4"));
      let applyC!: Promise<boolean>;
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        applyC = origApplyStaged(opts);
        return applyC;
      });
      const origClearLmFailure = store.clearLocalmodelsFailure.bind(store);
      vi.spyOn(store, "clearLocalmodelsFailure").mockImplementationOnce(
        async (v, s) => {
          await origClearLmFailure(v, s);
          await store.enableUpgradeWriteFence("9.9.9");
          await origBeginPending({
            appVersion: "9.9.9",
            releaseFile: "releases/9.9.9/release.json",
            updatedAt: new Date().toISOString(),
            dbBackupFile: "backups/pre-9.9.9.dump",
          });
          orch.resetPendingUpdates();
        },
      );

      await orch.onBundleStaged("2.0.2");
      expect(await applyC).toBe(false);
      expect((await store.readCurrent())?.appVersion).toBe("2.0.1");
      expect(await store.readPending()).toMatchObject({
        appVersion: "9.9.9",
        dbBackupFile: "backups/pre-9.9.9.dump",
      });
      expect(orch.state()).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
    }
  });

  it("honors concurrent explicit manual install during auto pre-check cooldown rejection (idle and busy)", async () => {
    const home = await makeTempDir("linger-orch-explicit-cooldown-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const nowMs = Date.parse("2026-12-08T00:02:00.000Z");
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
      lastUpdateInstall: {
        version: "0.3.7",
        installedAt: new Date(nowMs - 2 * 60_000).toISOString(),
        forced: false,
      },
    });
    const bus = new EventBus();
    let activeOps = 0;
    let activeDrainFences = 0;
    let enterDrainCalls = 0;
    const restarted: string[] = [];
    const committed: string[] = [];
    bus.on("release.committed", (v) => committed.push(v));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      idleDebounceMs: 10,
      drainFenceAfterMs: 60_000,
      enterUpdateDrain: () => {
        enterDrainCalls += 1;
        activeDrainFences += 1;
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
      },
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 10 * 60_000,
      now: () => nowMs,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.3.7"));
      await store.beginPending({
        appVersion: "0.3.7",
        releaseFile: "releases/0.3.7/release.json",
        updatedAt: new Date(nowMs - 2 * 60_000).toISOString(),
      });
      await store.commitPending();

      // Subcase A1a: Idle + inside cooldown -> explicit manual apply bypasses
      // cooldown and installs instead of inheriting auto cooldown deferral.
      await store.writeReleaseDescriptor(
        makeRelease("0.3.8", { backend: "2" }),
      );
      await orch.onBundleStaged("0.3.8");
      const enteredReadA = createDeferred<void>();
      const releaseReadA = createDeferred<void>();
      const origReadRelease = store.readRelease.bind(store);
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredReadA.resolve();
        await releaseReadA.promise;
        return origReadRelease(ver);
      });

      const autoPromiseA = orch.applyStaged();
      await enteredReadA.promise;
      const manualPromiseA = orch.applyStaged({ userInitiated: true });
      releaseReadA.resolve();

      expect(await autoPromiseA).toBe(false);
      expect(await manualPromiseA).toBe(true);
      expect(restarted).toEqual(["0.3.8"]);
      expect((await store.readCurrent())?.appVersion).toBe("0.3.8");
      expect(orch.state()).toEqual({ kind: "idle" });
      expect(activeDrainFences).toBe(0);

      // Subcase A1b: Busy + inside cooldown -> explicit non-forced manual apply
      // upgrades to manual waiting (arming drain fence immediately and skipping
      // the 10-minute cooldown) and installs as soon as activeOps reaches 0.
      activeOps = 1;
      await store.writeReleaseDescriptor(
        makeRelease("0.3.9", { backend: "3" }),
      );
      await orch.onBundleStaged("0.3.9");
      const enteredReadB = createDeferred<void>();
      const releaseReadB = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredReadB.resolve();
        await releaseReadB.promise;
        return origReadRelease(ver);
      });

      const autoPromiseB = orch.applyStaged();
      await enteredReadB.promise;
      const manualPromiseB = orch.applyStaged({ userInitiated: true });
      releaseReadB.resolve();

      expect(await autoPromiseB).toBe(false);
      expect(await manualPromiseB).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "waiting", version: "0.3.9" });
      expect(enterDrainCalls).toBe(1);
      expect(activeDrainFences).toBe(1);

      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => {
        expect(committed).toEqual(["0.3.8", "0.3.9"]);
      });
      expect(activeDrainFences).toBe(0);
    } finally {
      await host.stop("quit");
    }
  });

  it("honors concurrent explicit force install during auto pre-check busy rejection at both checkpoints without premature drain unlock", async () => {
    const home = await makeTempDir("linger-orch-explicit-force-busy-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();

    let activeOps = 1;
    let voiceIdle = true;
    let activeDrainFences = 0;
    const drainEvents: string[] = [];
    const stopActiveOperations = vi.fn(async () => {
      drainEvents.push(`stop_ops:fence=${activeDrainFences}`);
      activeOps = 0;
    });
    const restarted: string[] = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      isVoiceIdle: () => voiceIdle,
      idleDebounceMs: 5,
      naturalIdleMode: true,
      enterUpdateDrainConfirmed: async () => {
        activeDrainFences += 1;
        drainEvents.push("enter_drain");
        return { activeOperations: 0, activeModelInvokes: 0 };
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
        drainEvents.push("exit_drain");
      },
      stopActiveOperations,
      restartServices: async (rel) => {
        drainEvents.push(
          `restart:${rel.appVersion}:fence=${activeDrainFences}`,
        );
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("0.4.0"));
      await store.beginPending({
        appVersion: "0.4.0",
        releaseFile: "releases/0.4.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Checkpoint 1: activeOps=1 while auto applyStaged is suspended in readRelease.
      await store.writeReleaseDescriptor(
        makeRelease("0.4.1", { backend: "2" }),
      );
      await orch.onBundleStaged("0.4.1");
      const origReadRelease = store.readRelease.bind(store);
      const enteredRead = createDeferred<void>();
      const releaseRead = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredRead.resolve();
        await releaseRead.promise;
        return origReadRelease(ver);
      });

      const autoP1 = orch.applyStaged();
      await enteredRead.promise;
      const forceP1 = orch.applyStaged({ force: true, userInitiated: true });
      releaseRead.resolve();

      expect(await autoP1).toBe(false);
      expect(await forceP1).toBe(true);
      expect(stopActiveOperations).toHaveBeenCalledTimes(1);
      expect(restarted).toEqual(["0.4.1"]);
      expect((await store.readCurrent())?.appVersion).toBe("0.4.1");

      // Checkpoint 2: natural-idle auto-apply arms drain fence, passes
      // checkpoint 1 while idle, then work races in during acquireApplyingVersion
      // while an explicit force install joins. Drain fence must stay held until
      // after the forced install commits (never released prematurely).
      drainEvents.length = 0;
      activeOps = 0;
      voiceIdle = true;
      config.update({ autoInstallUpdatesWhenIdle: true });
      await store.writeReleaseDescriptor(
        makeRelease("0.4.2", { backend: "3" }),
      );

      const origApplyStaged = orch.applyStaged.bind(orch);
      const origAcquire = store.acquireApplyingVersion.bind(store);
      const enteredAcquire = createDeferred<void>();
      const releaseAcquire = createDeferred<void>();
      const autoP2Holder = createDeferred<{
        readonly promise: Promise<boolean>;
      }>();
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        vi.spyOn(store, "acquireApplyingVersion").mockImplementationOnce(
          async (ver) => {
            enteredAcquire.resolve();
            await releaseAcquire.promise;
            activeOps = 1;
            return origAcquire(ver);
          },
        );
        const promise = origApplyStaged(opts);
        autoP2Holder.resolve({ promise });
        return promise;
      });

      await orch.onBundleStaged("0.4.2");
      const { promise: autoP2 } = await autoP2Holder.promise;
      await enteredAcquire.promise;
      expect(activeDrainFences).toBe(1);

      const forceP2 = orch.applyStaged({ force: true, userInitiated: true });
      releaseAcquire.resolve();

      expect(await autoP2).toBe(false);
      expect(await forceP2).toBe(true);
      expect(stopActiveOperations).toHaveBeenCalledTimes(2);
      expect(restarted).toEqual(["0.4.1", "0.4.2"]);
      expect((await store.readCurrent())?.appVersion).toBe("0.4.2");
      expect(activeDrainFences).toBe(0);
      expect(drainEvents).toEqual([
        "enter_drain",
        "stop_ops:fence=1",
        "restart:0.4.2:fence=1",
        "exit_drain",
      ]);
    } finally {
      await host.stop("quit");
    }
  });

  it("handles mid-flight cancelWait and auto-install disable with concurrent explicit installs cleanly", async () => {
    const home = await makeTempDir("linger-orch-explicit-cancel-race-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: true,
    });
    const bus = new EventBus();
    let activeDrainFences = 0;
    const restarted: string[] = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      idleDebounceMs: 5,
      naturalIdleMode: true,
      enterUpdateDrainConfirmed: async () => {
        activeDrainFences += 1;
        return { activeOperations: 0, activeModelInvokes: 0 };
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
      },
      restartServices: async (rel) => {
        restarted.push(rel.appVersion);
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("1.0.0"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      const origReadRelease = store.readRelease.bind(store);
      const origApplyStaged = orch.applyStaged.bind(orch);

      // Case 1: Auto-apply in pre-check -> explicit manual click arrives ->
      // onAutoInstallPreferenceChanged(false) fires -> auto aborts, manual succeeds.
      await store.writeReleaseDescriptor(
        makeRelease("1.1.0", { backend: "2" }),
      );
      const entered1 = createDeferred<void>();
      const release1 = createDeferred<void>();
      const auto1Holder = createDeferred<{
        readonly promise: Promise<boolean>;
      }>();
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
          entered1.resolve();
          await release1.promise;
          return origReadRelease(ver);
        });
        const promise = origApplyStaged(opts);
        auto1Holder.resolve({ promise });
        return promise;
      });
      await orch.onBundleStaged("1.1.0");
      const { promise: auto1 } = await auto1Holder.promise;
      await entered1.promise;

      const manual1 = orch.applyStaged({ userInitiated: true });
      config.update({ autoInstallUpdatesWhenIdle: false });
      orch.onAutoInstallPreferenceChanged(false);
      release1.resolve();

      expect(await auto1).toBe(false);
      expect(await manual1).toBe(true);
      expect(restarted).toEqual(["1.1.0"]);
      expect(activeDrainFences).toBe(0);

      // Case 2: Auto-apply in pre-check -> cancelWait() fires -> explicit manual
      // click arrives before auto unwinds -> auto aborts, manual succeeds.
      config.update({ autoInstallUpdatesWhenIdle: true });
      await store.writeReleaseDescriptor(
        makeRelease("1.2.0", { backend: "3" }),
      );
      const entered2 = createDeferred<void>();
      const release2 = createDeferred<void>();
      const auto2Holder = createDeferred<{
        readonly promise: Promise<boolean>;
      }>();
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
          entered2.resolve();
          await release2.promise;
          return origReadRelease(ver);
        });
        const promise = origApplyStaged(opts);
        auto2Holder.resolve({ promise });
        return promise;
      });
      await orch.onBundleStaged("1.2.0");
      const { promise: auto2 } = await auto2Holder.promise;
      await entered2.promise;

      orch.cancelWait();
      const manual2 = orch.applyStaged({ userInitiated: true });
      release2.resolve();

      expect(await auto2).toBe(false);
      expect(await manual2).toBe(true);
      expect(restarted).toEqual(["1.1.0", "1.2.0"]);
      expect(activeDrainFences).toBe(0);

      // Case 3: Auto-apply in pre-check -> non-forced manual click joins while
      // waiting -> cancelWait() fires AFTER -> both abort cleanly to ready.
      await store.writeReleaseDescriptor(
        makeRelease("1.3.0", { backend: "4" }),
      );
      const entered3 = createDeferred<void>();
      const release3 = createDeferred<void>();
      const auto3Holder = createDeferred<{
        readonly promise: Promise<boolean>;
      }>();
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
          entered3.resolve();
          await release3.promise;
          return origReadRelease(ver);
        });
        const promise = origApplyStaged(opts);
        auto3Holder.resolve({ promise });
        return promise;
      });
      await orch.onBundleStaged("1.3.0");
      const { promise: auto3 } = await auto3Holder.promise;
      await entered3.promise;

      const manual3 = orch.applyStaged({ userInitiated: true });
      orch.cancelWait();
      release3.resolve();

      expect(await auto3).toBe(false);
      expect(await manual3).toBe(false);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "1.3.0" });
      expect(restarted).toEqual(["1.1.0", "1.2.0"]);
      expect(activeDrainFences).toBe(0);
    } finally {
      await host.stop("quit");
    }
  });

  it("never bleeds explicit/force intent across same-version content replacement, newer candidates, source switches, or shutdown", async () => {
    const home = await makeTempDir("linger-orch-explicit-isolation-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const nowMs = Date.parse("2026-12-08T00:02:00.000Z");
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
      lastUpdateInstall: {
        version: "2.0.0",
        installedAt: new Date(nowMs - 2 * 60_000).toISOString(),
        forced: false,
      },
    });
    const bus = new EventBus();
    let activeOps = 1;
    let activeDrainFences = 0;
    const stopActiveOperations = vi.fn(async () => {
      activeOps = 0;
    });
    const restarted: Array<{ version: string; backendSha: string }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      enterUpdateDrain: () => {
        activeDrainFences += 1;
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
      },
      stopActiveOperations,
      restartServices: async (rel) => {
        restarted.push({
          version: rel.appVersion,
          backendSha: rel.modules.backend.sha256,
        });
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 10 * 60_000,
      now: () => nowMs,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("2.0.0"));
      await store.beginPending({
        appVersion: "2.0.0",
        releaseFile: "releases/2.0.0/release.json",
        updatedAt: new Date(nowMs - 2 * 60_000).toISOString(),
      });
      await store.commitPending();

      const origReadRelease = store.readRelease.bind(store);

      // Subcase A: Same-version content replacement on disk while auto
      // pre-check is suspended -> explicit force for variant A MUST NOT apply
      // variant B or stop active operations.
      const variantA = makeRelease("2.1.0", { backend: "a" }, true);
      const variantB = makeRelease("2.1.0", { backend: "b" }, false);
      await store.writeReleaseDescriptor(variantA);
      await orch.onBundleStaged("2.1.0");

      const enteredA = createDeferred<void>();
      const releaseA = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredA.resolve();
        await releaseA.promise;
        return origReadRelease(ver);
      });
      const autoA = orch.applyStaged();
      await enteredA.promise;
      const forceA = orch.applyStaged({ force: true, userInitiated: true });
      await store.writeReleaseDescriptor(variantB);
      releaseA.resolve();

      expect(await autoA).toBe(false);
      expect(await forceA).toBe(false);
      expect(stopActiveOperations).not.toHaveBeenCalled();
      expect(restarted).toEqual([]);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.1.0" });
      expect(activeDrainFences).toBe(0);

      // Subcase B: Newer candidate 2.2.0 arrives while 2.1.0 (variant B) is in
      // auto pre-check + explicit force -> applies ONLY 2.1.0, then promotes
      // 2.2.0 cleanly to ready without bleeding force intent onto 2.2.0.
      await store.writeReleaseDescriptor(
        makeRelease("2.2.0", { backend: "c" }),
      );
      const enteredB = createDeferred<void>();
      const releaseB = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredB.resolve();
        await releaseB.promise;
        return origReadRelease(ver);
      });
      const autoB = orch.applyStaged();
      await enteredB.promise;
      const forceB = orch.applyStaged({ force: true, userInitiated: true });
      await orch.onBundleStaged("2.2.0");
      releaseB.resolve();

      expect(await autoB).toBe(false);
      expect(await forceB).toBe(true);
      await orch.waitForStaging();
      expect(restarted).toEqual([
        { version: "2.1.0", backendSha: variantB.modules.backend.sha256 },
      ]);
      expect(stopActiveOperations).toHaveBeenCalledTimes(1);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.2.0" });

      // Subcase C: Source switch (resetPendingUpdates) cancels queued explicit
      // force and never bleeds onto new-source same-version 2.2.0.
      activeOps = 1;
      const enteredC = createDeferred<void>();
      const releaseC = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredC.resolve();
        await releaseC.promise;
        return origReadRelease(ver);
      });
      const autoC = orch.applyStaged();
      await enteredC.promise;
      const forceC = orch.applyStaged({ force: true, userInitiated: true });
      orch.resetPendingUpdates();
      await store.writeReleaseDescriptor(
        makeRelease("2.2.0", { backend: "d" }),
      );
      await orch.onBundleStaged("2.2.0");
      releaseC.resolve();

      expect(await autoC).toBe(false);
      expect(await forceC).toBe(false);
      await orch.waitForStaging();
      expect(orch.state()).toMatchObject({ kind: "ready", version: "2.2.0" });
      expect(restarted).toHaveLength(1);
      expect(stopActiveOperations).toHaveBeenCalledTimes(1);

      // Subcase D: Auto pre-check succeeds (no cooldown, idle) while concurrent
      // explicit force joins -> both resolve true with a single restart.
      activeOps = 0;
      config.update({ lastUpdateInstall: undefined });
      const enteredD = createDeferred<void>();
      const releaseD = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredD.resolve();
        await releaseD.promise;
        return origReadRelease(ver);
      });
      const autoD = orch.applyStaged();
      await enteredD.promise;
      const forceD = orch.applyStaged({ force: true, userInitiated: true });
      releaseD.resolve();

      expect(await autoD).toBe(true);
      expect(await forceD).toBe(true);
      expect(restarted).toHaveLength(2);
      expect(restarted[1]?.version).toBe("2.2.0");

      // Subcase E: Shutdown during pre-check with queued explicit force settles
      // both promises cleanly to false without restarting services.
      activeOps = 1;
      await store.writeReleaseDescriptor(
        makeRelease("2.3.0", { backend: "e" }),
      );
      await orch.onBundleStaged("2.3.0");
      const enteredE = createDeferred<void>();
      const releaseE = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        enteredE.resolve();
        await releaseE.promise;
        return origReadRelease(ver);
      });
      const autoE = orch.applyStaged();
      await enteredE.promise;
      const forceE = orch.applyStaged({ force: true, userInitiated: true });
      const shutdownPromise = orch.prepareShutdown();
      releaseE.resolve();
      await shutdownPromise;

      expect(await autoE).toBe(false);
      expect(await forceE).toBe(false);
      expect(restarted).toHaveLength(2);
      expect(activeDrainFences).toBe(0);
    } finally {
      await host.stop("quit");
    }
  });

  it("isolates stale pending intents and preserves drain fence semantics on same-version candidate mutation during pre-check", async () => {
    const home = await makeTempDir("linger-orch-same-ver-mutation-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const bus = new EventBus();
    let activeOps = 0;
    let activeDrainFences = 0;
    let naturalIdleMode = false;
    const stopActiveOperations = vi.fn(async () => {
      activeOps = 0;
    });
    const restarted: Array<{ version: string; backendSha: string }> = [];

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      idleDebounceMs: 5,
      drainFenceAfterMs: 0,
      get naturalIdleMode() {
        return naturalIdleMode;
      },
      enterUpdateDrain: () => {
        activeDrainFences += 1;
      },
      enterUpdateDrainConfirmed: async () => {
        activeDrainFences += 1;
        return { activeOperations: 0, activeModelInvokes: 0 };
      },
      exitUpdateDrain: () => {
        activeDrainFences -= 1;
      },
      stopActiveOperations,
      restartServices: async (rel) => {
        restarted.push({
          version: rel.appVersion,
          backendSha: rel.modules.backend.sha256,
        });
      },
      buildHealthProbes: () => [{ name: "teamhub", check: async () => true }],
      completePauseMs: 0,
      rollbackPauseMs: 0,
      updateCooldownMs: 0,
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        orch,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor(makeRelease("3.0.0"));
      await store.beginPending({
        appVersion: "3.0.0",
        releaseFile: "releases/3.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      const origReadRelease = store.readRelease.bind(store);
      const origAcquire = store.acquireApplyingVersion.bind(store);
      const origApplyStaged = orch.applyStaged.bind(orch);

      // Subcase 1: Idle auto pre-check (activeOps=0, no cooldown) detects
      // same-version mutation at readRelease and isolates stale forceA.
      const v31A = makeRelease("3.1.0", { backend: "a" }, true);
      const v31B = makeRelease("3.1.0", { backend: "b" }, false);
      await store.writeReleaseDescriptor(v31A);
      await orch.onBundleStaged("3.1.0");

      const entered1 = createDeferred<void>();
      const release1 = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        entered1.resolve();
        await release1.promise;
        return origReadRelease(ver);
      });
      const auto1 = orch.applyStaged();
      await entered1.promise;
      const staleForce1 = orch.applyStaged({
        force: true,
        userInitiated: true,
      });
      await store.writeReleaseDescriptor(v31B);
      release1.resolve();

      expect(await auto1).toBe(false);
      expect(await staleForce1).toBe(false);
      expect(stopActiveOperations).not.toHaveBeenCalled();
      expect(restarted).toEqual([]);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "3.1.0" });
      expect(activeDrainFences).toBe(0);

      // Subcase 2: Same-version mutation between readRelease and
      // acquireApplyingVersion while natural-idle drain fence is armed.
      naturalIdleMode = true;
      config.update({ autoInstallUpdatesWhenIdle: true });
      const v32A = makeRelease("3.2.0", { backend: "a" }, true);
      const v32B = makeRelease("3.2.0", { backend: "b" }, false);
      await store.writeReleaseDescriptor(v32A);

      const entered2 = createDeferred<void>();
      const release2 = createDeferred<void>();
      const auto2Holder = createDeferred<{
        readonly promise: Promise<boolean>;
      }>();
      vi.spyOn(orch, "applyStaged").mockImplementationOnce((opts) => {
        vi.spyOn(store, "acquireApplyingVersion").mockImplementationOnce(
          async (ver) => {
            entered2.resolve();
            await release2.promise;
            return origAcquire(ver);
          },
        );
        const promise = origApplyStaged(opts);
        auto2Holder.resolve({ promise });
        return promise;
      });
      await orch.onBundleStaged("3.2.0");
      const { promise: auto2 } = await auto2Holder.promise;
      await entered2.promise;
      expect(activeDrainFences).toBe(1);

      const staleForce2 = orch.applyStaged({
        force: true,
        userInitiated: true,
      });
      await store.writeReleaseDescriptor(v32B);
      release2.resolve();

      expect(await auto2).toBe(false);
      expect(await staleForce2).toBe(false);
      expect(stopActiveOperations).not.toHaveBeenCalled();
      expect(restarted).toEqual([]);
      expect(orch.state()).toMatchObject({ kind: "ready", version: "3.2.0" });
      expect(activeDrainFences).toBe(0);

      // Subcase 3: When a same-version mutation reverts to ready and a
      // synchronous update.changed listener arms a fresh waiting drain fence
      // for the mutated candidate, the aborting attempt's finally block must
      // NOT prematurely release the newly armed drain fence.
      naturalIdleMode = false;
      config.update({ autoInstallUpdatesWhenIdle: false });
      const v33A = makeRelease("3.3.0", { backend: "a" }, true);
      const v33B = makeRelease("3.3.0", { backend: "b" }, false);
      await store.writeReleaseDescriptor(v33A);
      await orch.onBundleStaged("3.3.0");

      const entered3 = createDeferred<void>();
      const release3 = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        entered3.resolve();
        await release3.promise;
        return origReadRelease(ver);
      });
      const auto3 = orch.applyStaged();
      await entered3.promise;
      const staleForce3 = orch.applyStaged({
        force: true,
        userInitiated: true,
      });

      let listenerArmedFreshFence = false;
      const off3 = bus.on("update.changed", (kind) => {
        if (
          !listenerArmedFreshFence &&
          kind === "ready" &&
          orch.state().kind === "ready"
        ) {
          listenerArmedFreshFence = true;
          activeOps = 1;
          config.update({ autoInstallUpdatesWhenIdle: true });
          orch.onAutoInstallPreferenceChanged(true);
        }
      });
      try {
        await store.writeReleaseDescriptor(v33B);
        release3.resolve();

        expect(await auto3).toBe(false);
        expect(await staleForce3).toBe(false);
        expect(listenerArmedFreshFence).toBe(true);
        expect(orch.state()).toMatchObject({
          kind: "waiting",
          version: "3.3.0",
        });
        expect(activeDrainFences).toBe(1);
        expect(restarted).toEqual([]);
      } finally {
        off3();
      }
      orch.cancelWait();
      expect(activeDrainFences).toBe(0);

      // Subcase 4: Fresh explicit force invoked synchronously for the mutated
      // candidate after candidate_changed aborts stale forceA -> stale forceA
      // resolves false while fresh forceB installs mutated variant B cleanly.
      activeOps = 0;
      config.update({ autoInstallUpdatesWhenIdle: false });
      const v34A = makeRelease("3.4.0", { backend: "a" }, true);
      const v34B = makeRelease("3.4.0", { backend: "b" }, false);
      await store.writeReleaseDescriptor(v34A);
      await orch.onBundleStaged("3.4.0");

      const entered4 = createDeferred<void>();
      const release4 = createDeferred<void>();
      vi.spyOn(store, "readRelease").mockImplementationOnce(async (ver) => {
        entered4.resolve();
        await release4.promise;
        return origReadRelease(ver);
      });
      const staleForce4 = orch.applyStaged({
        force: true,
        userInitiated: true,
      });
      await entered4.promise;

      let freshForce4: Promise<boolean> | undefined;
      const off4 = bus.on("update.changed", (kind) => {
        if (!freshForce4 && kind === "ready") {
          freshForce4 = orch.applyStaged({ force: true, userInitiated: true });
        }
      });
      try {
        await store.writeReleaseDescriptor(v34B);
        release4.resolve();

        expect(await staleForce4).toBe(false);
        expect(freshForce4).toBeDefined();
        expect(await freshForce4).toBe(true);
        expect(restarted).toEqual([
          { version: "3.4.0", backendSha: v34B.modules.backend.sha256 },
        ]);
        expect(activeDrainFences).toBe(0);
      } finally {
        off4();
      }
    } finally {
      await host.stop("quit");
    }
  });
});
