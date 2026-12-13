import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalReleaseDescriptor } from "@linger/local-installation/release-descriptor";
import { BundleStoreModule } from "./bundle-store.js";
import { ConfigStore } from "./config.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { EventBus, ModuleHost } from "./modules.js";
import { ReleaseOrchestratorModule } from "./release-orchestrator.js";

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

describe("ReleaseOrchestratorModule naturalIdleMode", () => {
  it("waits in naturalIdleMode without proactively arming drain_enter while tasks run", async () => {
    const home = await makeTempDir("linger-orch-natural-idle-");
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
      naturalIdleMode: true,
      idleDebounceMs: 25,
      drainFenceAfterMs: 20,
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
      await store.writeReleaseDescriptor(makeRelease("0.5.0"));
      await store.beginPending({
        appVersion: "0.5.0",
        releaseFile: "releases/0.5.0/release.json",
        updatedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.5.1", { web: "2", backend: "2" }),
      );
      await orch.onBundleStaged("0.5.1");
      expect(orch.state().kind).toBe("waiting");

      // Even past drainFenceAfterMs, naturalIdleMode must NOT arm drain_enter.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(enterDrain).not.toHaveBeenCalled();

      // Once active work drains naturally, it applies cleanly.
      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() => expect(committed).toEqual(["0.5.1"]));
      expect(enterDrain).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("aborts naturalIdleMode apply and releases drain when enterUpdateDrainConfirmed reports racing work (P1-1)", async () => {
    const home = await makeTempDir("linger-orch-drain-ack-");
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: true,
    });
    const bus = new EventBus();

    let activeOps = 1;
    let ackCounts = { activeOperations: 1, activeModelInvokes: 0 };
    const exitDrain = vi.fn();
    const enterDrainConfirmed = vi.fn(async () => ({ ...ackCounts }));
    const restartServices = vi.fn(async () => {});
    const committed: string[] = [];
    bus.on("release.committed", (version) => committed.push(version));

    const orch = new ReleaseOrchestratorModule({
      activeOperations: () => activeOps,
      naturalIdleMode: true,
      idleDebounceMs: 20,
      enterUpdateDrainConfirmed: enterDrainConfirmed,
      exitUpdateDrain: exitDrain,
      restartServices,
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
      await store.writeReleaseDescriptor(makeRelease("0.6.0"));
      await store.beginPending({
        appVersion: "0.6.0",
        releaseFile: "releases/0.6.0/release.json",
        updatedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      });
      await store.commitPending();

      await store.writeReleaseDescriptor(
        makeRelease("0.6.1", { web: "2", backend: "2" }),
      );
      await orch.onBundleStaged("0.6.1");
      expect(orch.state().kind).toBe("waiting");

      // Cached count drops to 0, but drain_ack sees 1 racing operation -> must abort & release drain!
      activeOps = 0;
      bus.emit("runtime.activity", 0);
      await vi.waitFor(() =>
        expect(enterDrainConfirmed.mock.calls.length).toBeGreaterThanOrEqual(1),
      );
      expect(exitDrain.mock.calls.length).toBe(
        enterDrainConfirmed.mock.calls.length,
      );
      expect(restartServices).not.toHaveBeenCalled();
      expect(committed).toEqual([]);
      expect(orch.state().kind).toBe("waiting");

      // Once drain_ack clears to (0, 0), scheduled retry applies and commits cleanly
      // even without another runtime.activity event.
      ackCounts = { activeOperations: 0, activeModelInvokes: 0 };
      await vi.waitFor(() => expect(committed).toEqual(["0.6.1"]));
      expect(restartServices).toHaveBeenCalledTimes(1);
    } finally {
      await host.stop("quit");
    }
  });
});
