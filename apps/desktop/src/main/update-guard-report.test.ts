import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  writeJsonAtomic,
  type LocalReleaseDescriptor,
  type ReleasePointer,
} from "@linger/local-installation/release-descriptor";
import { afterEach, describe, expect, it } from "vitest";

import { BundleStoreModule } from "./bundle-store.js";
import { ConfigStore } from "./config.js";
import {
  buildUpdateGuardReport,
  evaluateRollbackEligibility,
  redactRollbackHistoryEntries,
  sanitizeHistoryReason,
} from "./update-guard-report.js";
import { appendRollbackHistory } from "./v2-rollback-history.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SHA_WEB_1 = "1".repeat(64);
const SHA_BACKEND_1 = "2".repeat(64);
const SHA_WEB_2 = "3".repeat(64);
const SHA_BACKEND_2 = "4".repeat(64);

function makeRelease(
  version: string,
  options: {
    readonly rollbackSafe?: boolean;
    readonly dbSchemaEpoch?: number;
    readonly minShellVersion?: string;
    readonly webSha?: string;
    readonly backendSha?: string;
    readonly source?: "store" | "shell";
  } = {},
): LocalReleaseDescriptor {
  const source = options.source ?? "store";
  const webId = `web-${version}`;
  const backendId = `backend-${version}`;
  return {
    schema: 1,
    appVersion: version,
    channel: "stable",
    installedAt: "2026-12-09T00:00:00Z",
    source: source === "shell" ? "shell-seed" : "incremental-update",
    compat: {
      minShellVersion: options.minShellVersion ?? "0.3.0",
      minNativeDepsHash: "deps-abc",
      runnerGatewayProtocol: 1,
      dbSchemaEpoch: options.dbSchemaEpoch ?? 12,
      rollbackSafe: options.rollbackSafe ?? true,
    },
    infra: {
      node: "infra/node/v26",
      postgres: "infra/postgres/17",
      voiceTools: "infra/voice/v1",
      nodeDeps: "infra/node-deps/deps-abc",
    },
    modules: {
      web: {
        artifactId: webId,
        originAppVersion: version,
        sha256: options.webSha ?? SHA_WEB_1,
        path: source === "shell" ? "shell/web" : `store/web/${webId}`,
        source,
      },
      backend: {
        artifactId: backendId,
        originAppVersion: version,
        sha256: options.backendSha ?? SHA_BACKEND_1,
        path:
          source === "shell" ? "shell/backend" : `store/backend/${backendId}`,
        source,
      },
    },
  };
}

async function seedStoreRelease(
  store: BundleStoreModule,
  descriptor: LocalReleaseDescriptor,
  options: { readonly writeVerifiedMarkers?: boolean } = {},
): Promise<void> {
  await store.writeReleaseDescriptor(descriptor, {
    allowOverwriteActive: true,
  });
  if (options.writeVerifiedMarkers === false) return;
  for (const modId of ["web", "backend"] as const) {
    const entry = descriptor.modules[modId];
    if (entry.source === "shell") continue;
    const modDir = store.moduleDir(modId, entry.artifactId);
    mkdirSync(modDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(path.join(modDir, "verified.json"), {
      artifactId: entry.artifactId,
      sha256: entry.sha256,
      verifiedAt: "2026-12-09T00:00:00Z",
    });
  }
  const depsDir = store.nodeDepsDir("deps-abc");
  mkdirSync(depsDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(path.join(depsDir, "verified.json"), {
    shortId: "deps-abc",
    sha256: "a".repeat(64),
    verifiedAt: "2026-12-09T00:00:00Z",
  });
}

async function writePointer(
  store: BundleStoreModule,
  kind: "current" | "previous" | "pending",
  appVersion: string,
): Promise<void> {
  await writeJsonAtomic(path.join(store.stateDir, `${kind}.json`), {
    appVersion,
    releaseFile: `releases/${appVersion}/release.json`,
    updatedAt: "2026-12-09T00:00:00Z",
    confirmedAt: "2026-12-09T00:00:00Z",
  } satisfies ReleasePointer);
}

describe("update-guard-report", () => {
  it("aggregates verified rollback capability, attach telemetry, and strips dbBackupFile and serviceLogTails from history DTOs", async () => {
    const home = makeTempDir("linger-guard-report-");
    const store = new BundleStoreModule({ home });
    const prev = makeRelease("0.3.9", {
      rollbackSafe: true,
      dbSchemaEpoch: 42,
      webSha: SHA_WEB_1,
      backendSha: SHA_BACKEND_1,
    });
    const curr = makeRelease("0.4.0", {
      rollbackSafe: true,
      dbSchemaEpoch: 42,
      webSha: SHA_WEB_2,
      backendSha: SHA_BACKEND_2,
    });
    await seedStoreRelease(store, prev);
    await seedStoreRelease(store, curr);
    await writePointer(store, "previous", "0.3.9");
    await writePointer(store, "current", "0.4.0");

    await appendRollbackHistory(home, {
      timestamp: "2026-12-08T12:00:00Z",
      failedVersion: "0.3.10",
      restoredVersion: "0.3.9",
      stage: "healthcheck",
      changedModules: ["backend"],
      failedServices: ["teamhub"],
      reason:
        "Restore from /Users/alice/.linger/backups/pre-0.3.10.sql failed with Bearer secret_token_xyz",
      serviceLogTails: {
        teamhub: "FATAL secret_token_xyz at /Users/alice/private/server.go:42",
      },
      rollbackSafe: false,
      dbBackupFile: "/Users/alice/.linger/backups/pre-0.3.10.sql",
      dbRestored: true,
      manualRecoveryRequired: false,
      denylisted: true,
    });

    const config = new ConfigStore(path.join(home, "config.json"), {
      updateChannel: "beta",
      lastSeenChangelogVersion: "0.3.8",
      lastUpdateInstall: {
        version: "0.4.0",
        previousVersion: "0.3.9",
        installedAt: "2026-12-09T01:00:00Z",
        recoveredAt: "2026-12-09T01:00:15Z",
        forced: false,
        interruptedRuns: 2,
        mode: "backend",
      },
    });

    const report = await buildUpdateGuardReport({
      config: config.get(),
      shellVersion: "0.4.0",
      bundleStore: store,
      attachTelemetry: {
        attached: true,
        detachedDaemonsKept: 1,
        keptActiveOperations: 3,
        pendingBinaryRotation: false,
        recordedAt: "2026-12-09T01:00:10Z",
      },
      updaterState: { kind: "idle" },
      orchestratorTransitioning: false,
      activeOperations: 0,
      voiceIdle: true,
      homeDir: "/Users/alice",
    });

    expect(report.currentVersion).toBe("0.4.0");
    expect(report.upgradedFrom).toBe("0.3.9");
    expect(report.channel).toBe("beta");
    expect(report.lastSeenChangelogVersion).toBe("0.3.8");
    expect(report.daemonTelemetry).toEqual({
      attached: true,
      detachedDaemonsKept: 1,
      keptActiveOperations: 3,
      pendingBinaryRotation: false,
      autoResumedTasks: 2,
      recordedAt: "2026-12-09T01:00:10Z",
    });
    expect(report.rollback).toEqual({
      available: true,
      rollbackSafe: true,
      targetVersion: "0.3.9",
      currentDbSchemaEpoch: 42,
      targetDbSchemaEpoch: 42,
      bundleVerified: true,
    });

    expect(report.history).toHaveLength(1);
    const historyItem = report.history[0]!;
    expect(historyItem.failedVersion).toBe("0.3.10");
    expect(historyItem.restoredVersion).toBe("0.3.9");
    expect(historyItem.dbBackupAvailable).toBe(true);
    expect(historyItem.dbRestored).toBe(true);
    expect(historyItem.rollbackSafe).toBe(false);
    expect("dbBackupFile" in historyItem).toBe(false);
    expect("serviceLogTails" in historyItem).toBe(false);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("pre-0.3.10.sql");
    expect(serialized).not.toContain("secret_token_xyz");
    expect(serialized).not.toContain("serviceLogTails");
    expect(serialized).not.toContain("dbBackupFile");
  });

  it("blocks rollback when compat.rollbackSafe is false or dbSchemaEpoch mismatches (Lock 2)", async () => {
    const home = makeTempDir("linger-guard-lock2-");
    const store = new BundleStoreModule({ home });
    await seedStoreRelease(
      store,
      makeRelease("0.3.9", { rollbackSafe: true, dbSchemaEpoch: 10 }),
    );
    await seedStoreRelease(
      store,
      makeRelease("0.4.0", { rollbackSafe: false, dbSchemaEpoch: 10 }),
    );
    await writePointer(store, "previous", "0.3.9");
    await writePointer(store, "current", "0.4.0");

    const unsafeCurrent = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
    });
    expect(unsafeCurrent.eligible).toBe(false);
    expect(unsafeCurrent.capability.available).toBe(false);
    expect(unsafeCurrent.capability.rollbackSafe).toBe(false);
    expect(unsafeCurrent.capability.reason).toBe("rollback_unsafe");
    expect(unsafeCurrent.capability.manualRecoveryHint).toBeTruthy();

    // Schema epoch mismatch even if rollbackSafe is true -> rejected.
    await seedStoreRelease(
      store,
      makeRelease("0.4.0", { rollbackSafe: true, dbSchemaEpoch: 11 }),
    );
    const epochMismatch = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
    });
    expect(epochMismatch.eligible).toBe(false);
    expect(epochMismatch.capability.reason).toBe("schema_incompatible");
    expect(epochMismatch.capability.rollbackSafe).toBe(false);
  });

  it("blocks rollback when previous bundle integrity fails, is denylisted, or pre-flight detects active work (Locks 1 & 4)", async () => {
    const home = makeTempDir("linger-guard-locks14-");
    const store = new BundleStoreModule({ home });
    const prev = makeRelease("0.3.9", {
      rollbackSafe: true,
      dbSchemaEpoch: 10,
    });
    const curr = makeRelease("0.4.0", {
      rollbackSafe: true,
      dbSchemaEpoch: 10,
    });
    await seedStoreRelease(store, prev, { writeVerifiedMarkers: false });
    await seedStoreRelease(store, curr);
    await writePointer(store, "previous", "0.3.9");
    await writePointer(store, "current", "0.4.0");

    const missingMarker = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
    });
    expect(missingMarker.eligible).toBe(false);
    expect(missingMarker.capability.reason).toBe("bundle_integrity_failed");
    expect(missingMarker.capability.bundleVerified).toBe(false);

    // Seed valid markers, then test Lock 4 pre-flight guards.
    await seedStoreRelease(store, prev, { writeVerifiedMarkers: true });

    const busyOps = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
      activeOperations: 2,
    });
    expect(busyOps.eligible).toBe(false);
    expect(busyOps.capability.reason).toBe("active_operations");

    const busyVoice = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
      activeOperations: 0,
      voiceIdle: false,
    });
    expect(busyVoice.eligible).toBe(false);
    expect(busyVoice.capability.reason).toBe("active_operations");

    const downloading = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
      updaterState: { kind: "downloading", version: "0.4.1" },
    });
    expect(downloading.eligible).toBe(false);
    expect(downloading.capability.reason).toBe("update_in_progress");

    writeFileSync(store.upgradeWriteFencePath, "{}\n", { mode: 0o600 });
    const fenced = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
    });
    expect(fenced.eligible).toBe(false);
    expect(fenced.capability.reason).toBe("update_in_progress");
    rmSync(store.upgradeWriteFencePath, { force: true });

    await store.addDenylist({
      appVersion: "0.3.9",
      failedAt: "2026-12-08T00:00:00Z",
      stage: "crash-watchdog",
      reason: "crashed",
    });
    const denylisted = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.4.0",
    });
    expect(denylisted.eligible).toBe(false);
    expect(denylisted.capability.reason).toBe("previous_denylisted");
  });

  it("handles malformed or empty rollback history inputs defensively", () => {
    expect(redactRollbackHistoryEntries([])).toEqual([]);
    expect(
      redactRollbackHistoryEntries([
        null as unknown as never,
        {
          timestamp: "2026-12-09T00:00:00Z",
          failedVersion: "0.4.0",
          restoredVersion: "0.3.9",
          stage: "migrate",
          changedModules: ["backend"],
          failedServices: ["teamhub"],
          reason: "C:\\Users\\bob\\AppData\\Local\\LingerX\\backups\\dump.sql",
          rollbackSafe: false,
          dbBackupFile: "C:\\Users\\bob\\dump.sql",
          serviceLogTails: { teamhub: "secret" },
          dbRestored: false,
          manualRecoveryRequired: true,
          denylisted: true,
        },
      ]),
    ).toEqual([
      {
        timestamp: "2026-12-09T00:00:00Z",
        failedVersion: "0.4.0",
        restoredVersion: "0.3.9",
        stage: "migrate",
        changedModules: ["backend"],
        failedServices: ["teamhub"],
        reason: "[redacted-path]",
        rollbackSafe: false,
        dbBackupAvailable: true,
        dbRestored: false,
        manualRecoveryRequired: true,
        denylisted: true,
      },
    ]);
  });

  it("rejects mismatched shell-origin modules, non-canonical nodeDeps paths, and V2 busy states", async () => {
    const home = makeTempDir("linger-guard-sec-");
    const store = new BundleStoreModule({ home });
    const curr = makeRelease("0.3.12", {
      rollbackSafe: true,
      dbSchemaEpoch: 10,
      minShellVersion: "0.3.0",
    });
    const prevShellMismatch: LocalReleaseDescriptor = {
      ...makeRelease("0.3.11", {
        rollbackSafe: true,
        dbSchemaEpoch: 10,
        minShellVersion: "0.3.0",
      }),
      modules: {
        web: {
          source: "shell",
          artifactId: "web-shell",
          sha256: "a".repeat(64),
          path: "shell/web",
          originAppVersion: "0.3.11",
        },
        backend: {
          source: "store",
          artifactId: "backend-0.3.11",
          sha256: "b".repeat(64),
          path: "store/backend/backend-0.3.11",
          originAppVersion: "0.3.11",
        },
      },
    };
    await seedStoreRelease(store, curr);
    await seedStoreRelease(store, prevShellMismatch);
    await writePointer(store, "previous", "0.3.11");
    await writePointer(store, "current", "0.3.12");

    // source: "shell" module from 0.3.11 cannot roll back under 0.3.12 shell.
    const shellMismatch = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.3.12",
    });
    expect(shellMismatch.eligible).toBe(false);
    expect(shellMismatch.capability.reason).toBe("shell_incompatible");

    // Non-canonical infra.nodeDeps path (subpath / traversal) fails integrity check.
    const prevBase = makeRelease("0.3.11", {
      rollbackSafe: true,
      dbSchemaEpoch: 10,
      minShellVersion: "0.3.0",
    });
    const prevBadDeps: LocalReleaseDescriptor = {
      ...prevBase,
      infra: {
        ...prevBase.infra,
        nodeDeps: "infra/node-deps/nested/deps-abc",
      },
    };
    await seedStoreRelease(store, prevBadDeps);
    const badDeps = await evaluateRollbackEligibility({
      bundleStore: store,
      shellVersion: "0.3.12",
    });
    expect(badDeps.eligible).toBe(false);
    expect(badDeps.capability.reason).toBe("bundle_integrity_failed");

    // Seed clean valid 0.3.11 store release, then check merged V2 busy states.
    await seedStoreRelease(
      store,
      makeRelease("0.3.11", {
        rollbackSafe: true,
        dbSchemaEpoch: 10,
        minShellVersion: "0.3.0",
      }),
    );
    for (const busyInput of [
      { bundleUpdaterState: { kind: "checking" } },
      { bundleUpdaterState: { kind: "downloading", version: "0.3.13" } },
      { orchestratorState: { kind: "waiting", version: "0.3.13" } },
      { orchestratorState: { kind: "applying", version: "0.3.13" } },
      { rollbackInProgress: true },
    ]) {
      const blocked = await evaluateRollbackEligibility({
        bundleStore: store,
        shellVersion: "0.3.12",
        ...busyInput,
      });
      expect(blocked.eligible).toBe(false);
      expect(blocked.capability.reason).toBe("update_in_progress");
    }
  });

  it("strips space-containing host paths, tilde paths, and unsafe failedServices entries", () => {
    const withSpaces = sanitizeHistoryReason(
      "/Users/alice/.linger/data/dump-2026.sql and /Users/alice/Library/Application Support/Linger/config.json",
      "/Users/alice",
    );
    expect(withSpaces).toBe("[redacted-path] and [redacted-path]");
    expect(withSpaces).not.toContain("alice");
    expect(withSpaces).not.toContain("Support");
    expect(withSpaces).not.toContain("config.json");
    expect(withSpaces).not.toContain("dump-2026.sql");

    const tildePosix = sanitizeHistoryReason(
      "failed reading ~/Library/Application Support/Linger/secret.db",
      "/Users/alice",
    );
    expect(tildePosix).toBe("failed reading [redacted-path]");
    expect(tildePosix).not.toContain("secret.db");
    expect(tildePosix).not.toContain("Support");

    const tildeWin = sanitizeHistoryReason(
      "restore failed at ~\\AppData\\Local\\Linger\\secret.db",
      "C:\\Users\\alice",
    );
    expect(tildeWin).toBe("restore failed at [redacted-path]");
    expect(tildeWin).not.toContain("secret.db");

    const redacted = redactRollbackHistoryEntries(
      [
        {
          timestamp: "2026-12-09T00:00:00Z",
          failedVersion: "0.4.0",
          restoredVersion: "0.3.9",
          stage: "healthcheck",
          changedModules: ["backend"],
          failedServices: [
            "teamhub",
            "/Users/alice/Library/Application Support/Linger/teamhub",
            "node-services --token=secret",
            "../etc/passwd",
            "backend.api",
            "teamhub",
          ],
          reason:
            "failed at ~/Library/Application Support/Linger/secret.db and /Users/alice/.linger/data/dump-2026.sql",
          rollbackSafe: true,
          dbRestored: false,
          manualRecoveryRequired: false,
          denylisted: false,
        },
      ],
      "/Users/alice",
    );
    expect(redacted[0]?.failedServices).toEqual(["teamhub", "backend.api"]);
    expect(redacted[0]?.reason).toBe(
      "failed at [redacted-path] and [redacted-path]",
    );
  });
});
