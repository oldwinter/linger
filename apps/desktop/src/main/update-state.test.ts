import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { packDeterministicTarZst } from "../../scripts/build-app-bundles.mjs";
import { BundleStoreModule } from "./bundle-store.js";
import {
  BundleUpdaterModule,
  type BundleUpdaterState,
} from "./bundle-updater.js";
import { ConfigStore } from "./config.js";
import { HealthWatchdogModule } from "./health-watchdog.js";
import { EventBus, ModuleHost } from "./modules.js";
import {
  ReleaseOrchestratorModule,
  type OrchestratorState,
} from "./release-orchestrator.js";
import type { AppManifestV3 } from "./update-manifest.js";
import { UpdaterModule, type UpdateState } from "./updater.js";
import {
  cancelDownloadingDesktopUpdate,
  cancelWaitingDesktopUpdate,
  checkDesktopUpdates,
  installDesktopUpdate,
  isSuppressibleShellUpdateFailure,
  mergeDesktopUpdateState,
  openDesktopUpdateDownloadPage,
  resetPendingDesktopUpdates,
  shellUpdateView,
  toTrayUpdateState,
  trayUpdateSignature,
} from "./update-state.js";

describe("update-state merging", () => {
  it("projects bundle shell-required to available(scope=shell) in both IPC and Tray", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({ kind: "idle" }),
      orchestratorState: { kind: "idle" },
      bundleState: {
        kind: "shell-required",
        version: "0.2.0",
        minShellVersion: "0.2.0",
      },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: false,
    });
    expect(merged).toEqual({
      kind: "available",
      version: "0.2.0",
      scope: "shell",
      action: "download-shell",
    });
    expect(toTrayUpdateState(merged)).toEqual({
      kind: "available",
      version: "0.2.0",
      url: "",
      scope: "shell",
    });
  });

  it("suppresses stale Shell failure when a custom V2 feed succeeded", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({ kind: "failed", error: "404" }),
      orchestratorState: { kind: "idle" },
      bundleState: { kind: "idle" },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: true,
    });
    expect(merged).toEqual({ kind: "idle" });
    expect(toTrayUpdateState(merged)).toEqual({ kind: "idle" });
  });

  it("opens the Shell download page when bundleUpdater is shell-required and updater is not actionable", async () => {
    const install = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});
    const applyStaged = vi.fn(async () => true);

    await installDesktopUpdate({
      updater: { state: () => ({ kind: "idle" }), install, openDownloadPage },
      orchestrator: { state: () => ({ kind: "idle" }), applyStaged },
      bundleUpdater: {
        state: () => ({
          kind: "shell-required",
          version: "0.3.0",
          minShellVersion: "0.2.0",
        }),
      },
    });
    expect(openDownloadPage).toHaveBeenCalledWith("0.2.0");
    expect(install).not.toHaveBeenCalled();
    expect(applyStaged).not.toHaveBeenCalled();

    // When UpdaterModule itself already has an actionable Shell release, delegate to install().
    openDownloadPage.mockClear();
    await installDesktopUpdate({
      updater: {
        state: () => ({
          kind: "available",
          version: "0.2.0",
          url: "https://example.com/releases/0.2.0",
        }),
        install,
        openDownloadPage,
      },
      orchestrator: { state: () => ({ kind: "idle" }), applyStaged },
      bundleUpdater: {
        state: () => ({
          kind: "shell-required",
          version: "0.3.0",
          minShellVersion: "0.2.0",
        }),
      },
    });
    expect(install).toHaveBeenCalledTimes(1);
    expect(openDownloadPage).not.toHaveBeenCalled();
  });

  it("forwards force install and cancelWait across shell updater and V2 orchestrator", async () => {
    const install = vi.fn(async () => {});
    const cancelShellWait = vi.fn();
    const applyStaged = vi.fn(async () => true);
    const cancelOrchWait = vi.fn();
    const openDownloadPage = vi.fn(async () => {});

    await installDesktopUpdate({
      updater: {
        state: () => ({ kind: "waiting", version: "0.3.4" }),
        install,
        openDownloadPage,
      },
      orchestrator: { state: () => ({ kind: "idle" }), applyStaged },
      force: true,
    });
    expect(install).toHaveBeenCalledWith({ force: true });
    expect(applyStaged).not.toHaveBeenCalled();

    cancelWaitingDesktopUpdate({
      updater: {
        state: () => ({ kind: "waiting", version: "0.3.4" }),
        cancelWait: cancelShellWait,
      },
      orchestrator: {
        state: () => ({ kind: "idle" }),
        cancelWait: cancelOrchWait,
      },
    });
    expect(cancelShellWait).toHaveBeenCalledOnce();
    expect(cancelOrchWait).not.toHaveBeenCalled();

    await installDesktopUpdate({
      updater: {
        state: () => ({ kind: "idle" }),
        install,
        openDownloadPage,
      },
      orchestrator: {
        state: () => ({
          kind: "waiting",
          version: "0.3.4",
          diff: {
            changedModules: ["backend"],
            nodeDepsChanged: false,
            scope: "backend",
            action: "restart-services",
            requiresDrain: true,
          },
        }),
        applyStaged,
      },
      force: true,
    });
    expect(applyStaged).toHaveBeenCalledWith({ force: true });

    cancelWaitingDesktopUpdate({
      updater: {
        state: () => ({ kind: "idle" }),
        cancelWait: cancelShellWait,
      },
      orchestrator: {
        state: () => ({
          kind: "waiting",
          version: "0.3.4",
          diff: {
            changedModules: ["backend"],
            nodeDepsChanged: false,
            scope: "backend",
            action: "restart-services",
            requiresDrain: true,
          },
        }),
        cancelWait: cancelOrchWait,
      },
    });
    expect(cancelOrchWait).toHaveBeenCalledOnce();
  });

  it("passes shell download progress through while keeping trayUpdateSignature stable", () => {
    const first = mergeDesktopUpdateState({
      shellState: shellUpdateView({
        kind: "downloading",
        version: "0.3.6",
        progress: {
          bytesDownloaded: 1024,
          bytesTotal: 4096,
          bytesPerSecond: 512,
        },
      }),
      hasCustomV2Feed: false,
    });
    const second = mergeDesktopUpdateState({
      shellState: shellUpdateView({
        kind: "downloading",
        version: "0.3.6",
        progress: {
          bytesDownloaded: 2048,
          bytesTotal: 4096,
          bytesPerSecond: 768,
        },
      }),
      hasCustomV2Feed: false,
    });
    expect(first).toEqual({
      kind: "downloading",
      version: "0.3.6",
      progress: {
        bytesDownloaded: 1024,
        bytesTotal: 4096,
        bytesPerSecond: 512,
      },
    });
    expect(trayUpdateSignature(toTrayUpdateState(first))).toBe(
      trayUpdateSignature(toTrayUpdateState(second)),
    );
  });

  it("routes cancelDownloadingDesktopUpdate and openDesktopUpdateDownloadPage safely", async () => {
    const cancelDownload = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});

    await cancelDownloadingDesktopUpdate({
      updater: { state: () => ({ kind: "idle" }), cancelDownload },
    });
    expect(cancelDownload).not.toHaveBeenCalled();

    await cancelDownloadingDesktopUpdate({
      updater: {
        state: () => ({ kind: "downloading", version: "0.3.6" }),
        cancelDownload,
      },
    });
    expect(cancelDownload).toHaveBeenCalledOnce();

    await openDesktopUpdateDownloadPage({
      updater: {
        state: () => ({ kind: "downloading", version: "0.3.6" }),
        openDownloadPage,
      },
    });
    expect(openDownloadPage).toHaveBeenLastCalledWith("0.3.6");

    await openDesktopUpdateDownloadPage({
      updater: {
        state: () => ({ kind: "failed", error: "network" }),
        openDownloadPage,
      },
      bundleUpdater: {
        state: () => ({
          kind: "shell-required",
          version: "0.4.0",
          minShellVersion: "0.4.0",
        }),
      },
    });
    expect(openDownloadPage).toHaveBeenLastCalledWith("0.4.0");

    await openDesktopUpdateDownloadPage({
      updater: {
        state: () => ({ kind: "failed", error: "network" }),
        openDownloadPage,
      },
    });
    expect(openDownloadPage).toHaveBeenLastCalledWith();
  });

  it("projects Shell byte progress only when downloading the matching version", () => {
    expect(
      shellUpdateView(
        { kind: "downloading", version: "0.2.4" },
        { version: "0.2.4", bytesDownloaded: 150, bytesTotal: 300 },
      ),
    ).toEqual({
      kind: "downloading",
      version: "0.2.4",
      scope: "shell",
      progress: {
        bytesDownloaded: 150,
        bytesTotal: 300,
        changedModules: ["shell"],
      },
    });

    expect(
      shellUpdateView(
        { kind: "downloading", version: "0.2.4" },
        { version: "0.2.3", bytesDownloaded: 150, bytesTotal: 300 },
      ),
    ).toEqual({
      kind: "downloading",
      version: "0.2.4",
    });
  });

  it("preserves failure phase and version across merge, tray projection, and tray signature", () => {
    const checkFailed = mergeDesktopUpdateState({
      shellState: shellUpdateView({
        kind: "failed",
        error: "Refusing direct update connection to restricted IP address",
        phase: "check",
      }),
      bundleState: {
        kind: "failed",
        error: "Refusing direct update connection to restricted IP address",
        phase: "check",
      },
      hasCustomV2Feed: false,
    });
    expect(checkFailed).toEqual({
      kind: "failed",
      error: "Refusing direct update connection to restricted IP address",
      phase: "check",
    });
    expect(toTrayUpdateState(checkFailed)).toEqual(checkFailed);

    // A specific bundle download failure supersedes a generic shell check failure.
    const downloadFailed = mergeDesktopUpdateState({
      shellState: shellUpdateView({
        kind: "failed",
        error: "DNS failed",
        phase: "check",
      }),
      bundleState: {
        kind: "failed",
        error: "Checksum mismatch",
        phase: "download",
        version: "0.7.1",
      },
      hasCustomV2Feed: false,
    });
    expect(downloadFailed).toEqual({
      kind: "failed",
      error: "Checksum mismatch",
      phase: "download",
      version: "0.7.1",
    });
    expect(toTrayUpdateState(downloadFailed)).toEqual(downloadFailed);
    expect(trayUpdateSignature(toTrayUpdateState(checkFailed))).not.toBe(
      trayUpdateSignature(
        toTrayUpdateState({
          kind: "failed",
          error: "Refusing direct update connection to restricted IP address",
          phase: "download",
          version: "0.8.0",
        }),
      ),
    );
  });

  it("surfaces Shell download failure instead of masking it behind bundle shell-required", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({
        kind: "failed",
        error: "Update package does not match its checksum",
      }),
      orchestratorState: { kind: "idle" },
      bundleState: {
        kind: "shell-required",
        version: "0.2.7",
        minShellVersion: "0.2.6",
      },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: false,
    });
    expect(merged).toEqual({
      kind: "failed",
      error: "Update package does not match its checksum",
    });
  });

  it("keeps merged state in checking instead of download-shell while Shell updater is checking", () => {
    const merged = mergeDesktopUpdateState({
      shellState: shellUpdateView({ kind: "checking" }),
      orchestratorState: { kind: "idle" },
      bundleState: {
        kind: "shell-required",
        version: "0.2.6",
        minShellVersion: "0.2.6",
      },
      bundleLastCheckSucceeded: true,
      hasCustomV2Feed: false,
    });
    expect(merged).toEqual({ kind: "checking" });
  });

  it("does not open the download page while Shell updater is checking, downloading, or failed", async () => {
    const install = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});
    const applyStaged = vi.fn(async () => true);

    for (const shellState of [
      { kind: "checking" as const },
      { kind: "downloading" as const, version: "0.2.6" },
      { kind: "failed" as const, error: "network timeout" },
    ]) {
      await installDesktopUpdate({
        updater: { state: () => shellState, install, openDownloadPage },
        orchestrator: { state: () => ({ kind: "idle" }), applyStaged },
        bundleUpdater: {
          state: () => ({
            kind: "shell-required",
            version: "0.2.6",
            minShellVersion: "0.2.6",
          }),
        },
      });
    }
    expect(openDownloadPage).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(applyStaged).not.toHaveBeenCalled();
  });

  it("routes self-updatable shell-required installs through checkDesktopUpdates before opening the download page", async () => {
    const install = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});

    // Case 1: managed bundleUpdater.check() stages the Shell update via Schema 3 -> never call raw updater.check() or open GitHub.
    let currentState:
      | { readonly kind: "idle" }
      | { readonly kind: "ready"; readonly version: string }
      | { readonly kind: "failed"; readonly error: string } = { kind: "idle" };
    let bundleState:
      | {
          readonly kind: "shell-required";
          readonly version: string;
          readonly minShellVersion: string;
        }
      | { readonly kind: "idle" } = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const rawUpdaterCheck = vi.fn(async () => {});
    const bundleCheckToReady = vi.fn(async () => {
      currentState = { kind: "ready", version: "0.2.6" };
    });
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: rawUpdaterCheck,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
        shouldManageUpdates: () => true,
        check: bundleCheckToReady,
      },
    });
    expect(bundleCheckToReady).toHaveBeenCalledOnce();
    expect(rawUpdaterCheck).not.toHaveBeenCalled();
    expect(openDownloadPage).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();

    // Case 2: bundleUpdater.check() resolves shell-required (e.g. compatIndex / idle) -> do not open GitHub.
    currentState = { kind: "idle" };
    bundleState = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const bundleCheckClearsShellRequired = vi.fn(async () => {
      bundleState = { kind: "idle" };
    });
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: rawUpdaterCheck,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
        shouldManageUpdates: () => true,
        check: bundleCheckClearsShellRequired,
      },
    });
    expect(bundleCheckClearsShellRequired).toHaveBeenCalledOnce();
    expect(openDownloadPage).not.toHaveBeenCalled();

    // Case 3: check fails -> surface error instead of jumping to GitHub.
    currentState = { kind: "idle" };
    bundleState = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const checkToFailed = vi.fn(async () => {
      currentState = { kind: "failed", error: "network timeout" };
    });
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: checkToFailed,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
      },
    });
    expect(checkToFailed).toHaveBeenCalledOnce();
    expect(openDownloadPage).not.toHaveBeenCalled();

    // Case 4: check settles with updater idle AND bundle still shell-required (no package for platform/arch) -> open release page.
    currentState = { kind: "idle" };
    bundleState = {
      kind: "shell-required",
      version: "0.2.6",
      minShellVersion: "0.2.6",
    };
    const bundleCheckStaysIdle = vi.fn(async () => {});
    await installDesktopUpdate({
      updater: {
        state: () => currentState,
        install,
        openDownloadPage,
        check: rawUpdaterCheck,
        canSelfUpdate: () => true,
      },
      bundleUpdater: {
        state: () => bundleState,
        shouldManageUpdates: () => true,
        check: bundleCheckStaysIdle,
      },
    });
    expect(bundleCheckStaysIdle).toHaveBeenCalledOnce();
    expect(openDownloadPage).toHaveBeenCalledWith("0.2.6");
  });

  it("routes checkDesktopUpdates through bundleUpdater alone when it manages local updates, and falls back to updater otherwise", async () => {
    const shellCheck = vi.fn(async () => {});
    const bundleCheck = vi.fn(async () => {});

    await checkDesktopUpdates({
      updater: { check: shellCheck },
      bundleUpdater: {
        shouldManageUpdates: async () => true,
        check: bundleCheck,
      },
    });
    expect(bundleCheck).toHaveBeenCalledOnce();
    expect(shellCheck).not.toHaveBeenCalled();

    bundleCheck.mockClear();
    await checkDesktopUpdates({
      updater: { check: shellCheck },
      bundleUpdater: {
        shouldManageUpdates: async () => false,
        check: bundleCheck,
      },
    });
    expect(shellCheck).toHaveBeenCalledOnce();
    expect(bundleCheck).not.toHaveBeenCalled();

    shellCheck.mockClear();
    await checkDesktopUpdates({ updater: { check: shellCheck } });
    expect(shellCheck).toHaveBeenCalledOnce();
  });

  it("aborts checkDesktopUpdates across async shouldManageUpdates when shouldContinue turns false", async () => {
    const shellCheck = vi.fn(async () => {});
    const bundleCheck = vi.fn(async () => {});
    let releaseManage!: (managed: boolean) => void;
    let current = true;

    const pending = checkDesktopUpdates({
      updater: { check: shellCheck },
      bundleUpdater: {
        shouldManageUpdates: () =>
          new Promise<boolean>((resolve) => {
            releaseManage = resolve;
          }),
        check: bundleCheck,
      },
      shouldContinue: () => current,
    });

    current = false;
    releaseManage(true);
    await pending;

    expect(bundleCheck).not.toHaveBeenCalled();
    expect(shellCheck).not.toHaveBeenCalled();
  });

  it("bridges bundle staged state without flashing transient idle while orchestrator reads the release descriptor", () => {
    // Orchestrator is wired but still reading the staged descriptor from disk:
    // keep `checking` so manual checks never flash "up to date" and Install
    // stays disabled until orchestrator reaches `ready`.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        orchestratorState: { kind: "idle" },
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "checking" });

    // Once ReleaseOrchestrator transitions to `ready`, surface its exact diff.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        orchestratorState: {
          kind: "ready",
          version: "0.2.15",
          diff: {
            changedModules: ["web"],
            nodeDepsChanged: false,
            scope: "web",
            action: "reload-page",
            requiresDrain: false,
          },
        },
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "web",
      action: "reload-page",
    });

    // When ReleaseOrchestrator is in `rolled_back` (e.g. manual recovery),
    // do not bridge a lingering `staged` bundle to `checking`, so the rollback
    // notice stays visible.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        orchestratorState: {
          kind: "rolled_back",
          notice: {
            fromVersion: "0.2.14",
            toVersion: "0.2.13",
            reason: "health probe failed",
            manualRecoveryRequired: true,
          },
        },
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["web"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "idle" });

    // Without an orchestrator, project staged directly to ready.
    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView({ kind: "idle" }),
        bundleState: {
          kind: "staged",
          version: "0.2.15",
          changedModules: ["backend"],
        },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: false,
      }),
    ).toEqual({
      kind: "ready",
      version: "0.2.15",
      scope: "backend",
      action: "restart-services",
    });
  });

  it("preserves failure phase and errorCode across merged IPC and tray projections", () => {
    const checkFailed = mergeDesktopUpdateState({
      shellState: shellUpdateView({ kind: "idle" }),
      orchestratorState: { kind: "idle" },
      bundleState: {
        kind: "failed",
        error: "net::ERR_INTERNET_DISCONNECTED",
        phase: "check",
        errorCode: "network",
      },
      bundleLastCheckSucceeded: false,
      hasCustomV2Feed: false,
    });
    expect(checkFailed).toEqual({
      kind: "failed",
      error: "net::ERR_INTERNET_DISCONNECTED",
      phase: "check",
      errorCode: "network",
    });
    expect(toTrayUpdateState(checkFailed)).toEqual({
      kind: "failed",
      error: "net::ERR_INTERNET_DISCONNECTED",
      phase: "check",
      errorCode: "network",
    });

    const installFailed = mergeDesktopUpdateState({
      shellState: shellUpdateView({
        kind: "failed",
        error: "Windows update 0.2.9 failed (locked)",
        phase: "install",
        errorCode: "locked",
        lockingApps: ["Google Chrome"],
        failedVersion: "0.2.9",
      }),
      orchestratorState: { kind: "idle" },
      bundleState: { kind: "idle" },
      bundleLastCheckSucceeded: false,
      hasCustomV2Feed: false,
    });
    expect(installFailed).toEqual({
      kind: "failed",
      error: "Windows update 0.2.9 failed (locked)",
      phase: "install",
      errorCode: "locked",
      lockingApps: ["Google Chrome"],
      failedVersion: "0.2.9",
    });
    expect(toTrayUpdateState(installFailed)).toEqual({
      kind: "failed",
      error: "Windows update 0.2.9 failed (locked)",
      phase: "install",
      errorCode: "locked",
      lockingApps: ["Google Chrome"],
      failedVersion: "0.2.9",
    });
  });

  it("resets shell, bundle updater, and release orchestrator atomically on channel switch so old-channel packages never install", async () => {
    let shellState: UpdateState = { kind: "idle" };
    let bundleState: BundleUpdaterState = {
      kind: "staged",
      version: "0.9.1-daily",
      changedModules: ["web"],
    };
    let orchState: OrchestratorState = {
      kind: "waiting",
      version: "0.9.1-daily",
      diff: {
        changedModules: ["web"],
        nodeDepsChanged: false,
        requiresDrain: false,
        scope: "web",
        action: "reload-page",
      },
    };

    const onUpdatePreferencesChanged = vi.fn(() => {
      shellState = { kind: "idle" };
    });
    const onPreferencesChanged = vi.fn(() => {
      bundleState = { kind: "idle" };
    });
    const resetPendingUpdates = vi.fn(() => {
      orchState = { kind: "idle" };
    });
    const applyStaged = vi.fn(async () => true);
    const install = vi.fn(async () => {});

    resetPendingDesktopUpdates({
      updater: { onUpdatePreferencesChanged },
      bundleUpdater: { onPreferencesChanged },
      orchestrator: { resetPendingUpdates },
      recheckShell: true,
      recheckBundle: true,
    });

    expect(resetPendingUpdates).toHaveBeenCalledOnce();
    expect(onUpdatePreferencesChanged).toHaveBeenCalledWith({
      recheck: true,
      resetPending: true,
    });
    expect(onPreferencesChanged).toHaveBeenCalledWith({
      recheck: true,
      resetPending: true,
    });

    expect(
      mergeDesktopUpdateState({
        shellState: shellUpdateView(shellState),
        orchestratorState: orchState,
        bundleState,
        hasCustomV2Feed: false,
      }),
    ).toEqual({ kind: "idle" });

    await installDesktopUpdate({
      updater: {
        state: () => shellState,
        install,
        openDownloadPage: vi.fn(async () => {}),
      },
      orchestrator: { state: () => orchState, applyStaged },
      bundleUpdater: { state: () => bundleState },
      userInitiated: true,
    });
    expect(applyStaged).not.toHaveBeenCalled();
  });

  const realTempDirs: string[] = [];
  afterEach(async () => {
    while (realTempDirs.length > 0) {
      await rm(realTempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("resets real non-mocked UpdaterModule, BundleUpdaterModule, and ReleaseOrchestratorModule state cleanly through resetPendingDesktopUpdates", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "linger-unified-reset-"));
    realTempDirs.push(dir);
    const home = path.join(dir, "home");
    const downloadsDir = path.join(dir, "downloads");
    const appDir = path.join(dir, "app");
    const p1 = path.join(dir, "p1");
    const p2 = path.join(dir, "p2");
    const out = path.join(dir, "out");
    await Promise.all([
      mkdir(home, { recursive: true }),
      mkdir(downloadsDir, { recursive: true }),
      mkdir(appDir, { recursive: true }),
      mkdir(p1, { recursive: true }),
      mkdir(p2, { recursive: true }),
      mkdir(out, { recursive: true }),
    ]);
    await writeFile(path.join(p1, "index.html"), "v1", "utf8");
    await writeFile(path.join(p2, "index.html"), "v2-daily", "utf8");
    const basePack = await packDeterministicTarZst(p1, out, "shared");
    const basePackBytes = await readFile(basePack.filePath);
    const webPack = await packDeterministicTarZst(p2, out, "web");
    const webBytes = await readFile(webPack.filePath);

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const shellPayload = Buffer.from("shell-daily-package-payload");
    const shellSha = createHash("sha256").update(shellPayload).digest("hex");
    const shellFile = "Linger-0.8.1-daily-macos-arm64.app.tar.gz";
    const shellManifestBytes = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.8.1-daily",
        packages: {
          "darwin-arm64": {
            file: shellFile,
            sha256: shellSha,
            size: shellPayload.length,
          },
        },
      }),
    );
    const shellManifestSig = sign(
      null,
      shellManifestBytes,
      privateKey,
    ).toString("base64");

    const nodeDepsHash = `sha256:${"d".repeat(64)}`;
    const nodeDepsShortId = `nd-${"d".repeat(16)}`;
    const bundleManifest: AppManifestV3 = {
      schema: 3,
      channel: "beta",
      releaseId: "r-0.8.1",
      appVersion: "0.8.1",
      publishedAt: "2026-12-20T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.1.0",
        minNativeDepsHash: nodeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "0.8.1",
          inputHash: webPack.sha256,
          artifact: {
            artifactId: `web-${webPack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "https://cdn.example.com/linger/bundles/web.tar.zst",
            sha256: webPack.sha256,
            size: webPack.size,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "0.8.0",
          inputHash: basePack.sha256,
          nativeDepsHash: nodeDepsHash,
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/backend.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "0.8.0",
          inputHash: "5".repeat(64),
          targets: {
            "darwin-arm64": {
              artifactId: nodeDepsShortId,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/nd.tar.zst",
              sha256: basePack.sha256,
              size: basePack.size,
            },
          },
        },
      },
    };
    const bundleManifestBytes = Buffer.from(JSON.stringify(bundleManifest));
    const bundleManifestSig = sign(
      null,
      bundleManifestBytes,
      privateKey,
    ).toString("base64");

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "daily",
      autoCheckUpdates: false,
      autoDownloadUpdates: false,
      autoInstallUpdatesWhenIdle: false,
      installId: "real-unified-reset",
    });
    const bus = new EventBus();
    const restartServices = vi.fn(async () => {});
    const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

    const updater = new UpdaterModule({
      version: "0.8.0",
      platform: "darwin",
      arch: "arm64",
      install: {
        kind: "app-bundle",
        appBundle: path.join(appDir, "Linger.app"),
      },
      downloadDirectory: downloadsDir,
      logDirectory: downloadsDir,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      publicKey: publicPem,
      fetch: async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(shellManifestBytes));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(shellManifestSig);
        }
        return new Response(new Uint8Array(shellPayload), {
          status: 200,
          headers: { "content-length": String(shellPayload.length) },
        });
      },
    });
    const bundleUpdater = new BundleUpdaterModule({
      shellVersion: "0.8.0",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: async (input) => {
        const href =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (href.endsWith(".sig")) {
          return new Response(bundleManifestSig, { status: 200 });
        }
        if (href.endsWith("/app-manifest.json")) {
          return new Response(new Uint8Array(bundleManifestBytes), {
            status: 200,
          });
        }
        if (href.includes("web.tar.zst")) {
          return new Response(new Uint8Array(webBytes), { status: 200 });
        }
        return new Response(new Uint8Array(basePackBytes), { status: 200 });
      },
    });
    const orchestrator = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices,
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
        {
          name: "ComputerDaemon",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        store,
        watchdog,
        updater,
        bundleUpdater,
        orchestrator,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      await store.writeReleaseDescriptor({
        schema: 1,
        appVersion: "0.8.0",
        channel: "stable",
        installedAt: "2026-12-19T00:00:00Z",
        source: "shell-seed",
        compat: bundleManifest.compat,
        modules: {
          web: {
            artifactId: `web-${basePack.sha256.slice(0, 12)}`,
            originAppVersion: "0.8.0",
            sha256: basePack.sha256,
            inputHash: basePack.sha256,
            path: "bundles/web/seed",
          },
          backend: {
            artifactId: `backend-${basePack.sha256.slice(0, 12)}`,
            originAppVersion: "0.8.0",
            sha256: basePack.sha256,
            inputHash: basePack.sha256,
            path: "bundles/backend/seed",
          },
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: `infra/node-deps/${nodeDepsShortId}`,
        },
      });
      await store.beginPending({
        appVersion: "0.8.0",
        releaseFile: "releases/0.8.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Drive REAL modules into real non-idle pending states (available shell + staged bundle + ready orchestrator).
      await updater.check();
      await bundleUpdater.check();
      await orchestrator.waitForStaging();
      expect(updater.state()).toMatchObject({
        kind: "available",
        version: "0.8.1-daily",
      });
      expect(bundleUpdater.state()).toMatchObject({
        kind: "staged",
        version: "0.8.1",
      });
      expect(orchestrator.state()).toMatchObject({
        kind: "ready",
        version: "0.8.1",
      });

      // Switch channel and run REAL resetPendingDesktopUpdates across all three live modules.
      config.update({ updateChannel: "stable" });
      resetPendingDesktopUpdates({
        updater,
        bundleUpdater,
        orchestrator,
        recheckShell: false,
        recheckBundle: false,
      });

      expect(updater.state()).toEqual({ kind: "idle" });
      expect(bundleUpdater.state()).toEqual({ kind: "idle" });
      expect(orchestrator.state()).toEqual({ kind: "idle" });
      expect(
        mergeDesktopUpdateState({
          shellState: shellUpdateView(updater.state()),
          orchestratorState: orchestrator.state(),
          bundleState: bundleUpdater.state(),
          hasCustomV2Feed: false,
        }),
      ).toEqual({ kind: "idle" });

      // Attempting to install after real reset MUST NOT apply the old-channel bundle.
      await installDesktopUpdate({
        updater,
        orchestrator,
        bundleUpdater,
        userInitiated: true,
      });
      expect(restartServices).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("transitions unified update state out of checking when a new source queues the same version during an invalidated pre-apply check", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "linger-unified-samever-"));
    realTempDirs.push(dir);
    const home = path.join(dir, "home");
    await mkdir(home, { recursive: true });
    const bus = new EventBus();
    const config = new ConfigStore(path.join(home, "config.json"), {
      autoInstallUpdatesWhenIdle: false,
    });
    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    let resolveVoiceIdle!: (idle: boolean) => void;
    let voiceEntered!: () => void;
    const voiceGate = new Promise<boolean>((resolve) => {
      resolveVoiceIdle = resolve;
    });
    const waitVoiceEntered = new Promise<void>((resolve) => {
      voiceEntered = resolve;
    });
    const orchestrator = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      isVoiceIdle: async () => {
        voiceEntered();
        return await voiceGate;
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
        orchestrator,
      ],
      {
        config,
        log: { info: () => {}, warn: () => {}, error: () => {} },
        bus,
      },
    );
    await host.start();
    try {
      const makeDesc = (appVersion: string, backendChar: string) => ({
        schema: 1 as const,
        appVersion,
        channel: "stable" as const,
        installedAt: new Date().toISOString(),
        source: "incremental-update" as const,
        compat: {
          minShellVersion: "0.1.0",
          minNativeDepsHash: `sha256:${"a".repeat(64)}`,
          runnerGatewayProtocol: 1,
          dbSchemaEpoch: 892,
          rollbackSafe: true,
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: `infra/node-deps/nd-${"a".repeat(16)}`,
        },
        modules: {
          web: {
            artifactId: "web-111111111111",
            originAppVersion: appVersion,
            sha256: "1".repeat(64),
            path: "store/web/web-111111111111",
          },
          backend: {
            artifactId: `backend-${backendChar.repeat(12)}`,
            originAppVersion: appVersion,
            sha256: backendChar.repeat(64),
            path: `store/backend/backend-${backendChar.repeat(12)}`,
          },
        },
      });

      await store.writeReleaseDescriptor(makeDesc("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Source A stages 2.0.0 and starts pre-apply check.
      await store.writeReleaseDescriptor(makeDesc("2.0.0", "2"));
      await orchestrator.onBundleStaged("2.0.0");
      const oldApply = orchestrator.applyStaged({ userInitiated: true });
      await waitVoiceEntered;

      // Switch to Source B mid-check and stage same version 2.0.0.
      orchestrator.resetPendingUpdates();
      await store.writeReleaseDescriptor(makeDesc("2.0.0", "3"));
      const bundleStagedState: BundleUpdaterState = {
        kind: "staged",
        version: "2.0.0",
        changedModules: ["backend"],
      };
      await orchestrator.onBundleStaged("2.0.0");

      // While old pre-apply check is still unwinding, unified state bridges in `checking`.
      expect(
        mergeDesktopUpdateState({
          shellState: shellUpdateView({ kind: "idle" }),
          orchestratorState: orchestrator.state(),
          bundleState: bundleStagedState,
          hasCustomV2Feed: false,
        }),
      ).toEqual({ kind: "checking" });

      // Old pre-apply check settles -> Source B's 2.0.0 promotes cleanly out of `checking` into `ready`.
      resolveVoiceIdle(true);
      expect(await oldApply).toBe(false);
      await vi.waitFor(() => {
        expect(
          mergeDesktopUpdateState({
            shellState: shellUpdateView({ kind: "idle" }),
            orchestratorState: orchestrator.state(),
            bundleState: bundleStagedState,
            hasCustomV2Feed: false,
          }),
        ).toEqual({
          kind: "ready",
          version: "2.0.0",
          scope: "backend",
          action: "restart-services",
        });
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("clears BundleUpdater staged state and leaves unified update state out of checking when ReleaseOrchestrator discards a candidate", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "linger-discard-staged-"));
    const work = await mkdtemp(
      path.join(tmpdir(), "linger-discard-staged-work-"),
    );
    const noopLog = { info: () => {}, warn: () => {}, error: () => {} };
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();

    const webDir = path.join(work, "web");
    const backendDir = path.join(work, "backend");
    const ndDir = path.join(work, "nd");
    await mkdir(webDir, { recursive: true });
    await mkdir(backendDir, { recursive: true });
    await mkdir(ndDir, { recursive: true });
    await writeFile(path.join(webDir, "index.html"), "<h1>2.0.0</h1>");
    await writeFile(path.join(backendDir, "server.js"), "console.log('2.0.0')");
    await writeFile(path.join(ndDir, "native.node"), "nd");

    const webPack = await packDeterministicTarZst(webDir, work, "web");
    const backendPack = await packDeterministicTarZst(
      backendDir,
      work,
      "backend",
    );
    const ndPack = await packDeterministicTarZst(
      ndDir,
      work,
      "node-native-deps",
    );
    const webBytes = await readFile(webPack.filePath);
    const backendBytes = await readFile(backendPack.filePath);
    const ndBytes = await readFile(ndPack.filePath);

    const nativeDepsHash = `sha256:${"a".repeat(64)}`;
    const manifest: AppManifestV3 = {
      schema: 3,
      channel: "stable",
      releaseId: "r-2.0.0",
      appVersion: "2.0.0",
      publishedAt: "2026-12-20T00:00:00Z",
      rollout: { percent: 100 },
      compat: {
        minShellVersion: "0.3.0",
        minNativeDepsHash: nativeDepsHash,
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 892,
        rollbackSafe: true,
      },
      bundles: {
        web: {
          arch: "noarch",
          originAppVersion: "2.0.0",
          inputHash: webPack.sha256,
          artifact: {
            artifactId: `web-${webPack.sha256.slice(0, 12)}`,
            format: "tar.zst",
            url: "https://cdn.example.com/linger/bundles/web-2.tar.zst",
            sha256: webPack.sha256,
            size: webBytes.length,
          },
        },
        backend: {
          arch: "per-target",
          originAppVersion: "2.0.0",
          inputHash: backendPack.sha256,
          nativeDepsHash,
          targets: {
            "darwin-arm64": {
              artifactId: `backend-${backendPack.sha256.slice(0, 12)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/backend-2.tar.zst",
              sha256: backendPack.sha256,
              size: backendBytes.length,
            },
          },
        },
        "node-native-deps": {
          arch: "per-target",
          originAppVersion: "2.0.0",
          inputHash: ndPack.sha256,
          targets: {
            "darwin-arm64": {
              artifactId: `nd-${"a".repeat(16)}`,
              format: "tar.zst",
              url: "https://cdn.example.com/linger/bundles/nd.tar.zst",
              sha256: ndPack.sha256,
              size: ndBytes.length,
            },
          },
        },
      },
    };
    const rawManifest = Buffer.from(JSON.stringify(manifest));
    const manifestSig = sign(null, rawManifest, privateKey).toString("base64");

    const store = new BundleStoreModule({ home, target: "darwin-arm64" });
    const watchdog = new HealthWatchdogModule();
    const bus = new EventBus();
    const config = new ConfigStore(path.join(home, "config.json"), {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateChannel: "stable",
      autoCheckUpdates: false,
      autoInstallUpdatesWhenIdle: false,
      installId: "discard-clears-staged-test",
    });

    const bundleUpdater = new BundleUpdaterModule({
      shellVersion: "0.3.0",
      target: "darwin-arm64",
      publicKey: publicPem,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.endsWith("app-manifest.json")) {
          return new Response(new Uint8Array(rawManifest), { status: 200 });
        }
        if (url.endsWith("app-manifest.json.sig")) {
          return new Response(manifestSig, { status: 200 });
        }
        if (url.endsWith("web-2.tar.zst")) {
          return new Response(new Uint8Array(webBytes), { status: 200 });
        }
        if (url.endsWith("backend-2.tar.zst")) {
          return new Response(new Uint8Array(backendBytes), { status: 200 });
        }
        return new Response(new Uint8Array(ndBytes), { status: 200 });
      },
    });
    const orchestrator = new ReleaseOrchestratorModule({
      activeOperations: () => 0,
      completePauseMs: 0,
      rollbackPauseMs: 0,
      restartServices: async () => {},
      buildHealthProbes: () => [{ name: "backend", check: async () => true }],
      onStagedCandidateDiscarded: (version) => {
        bundleUpdater.clearStagedState(version);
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
        bundleUpdater,
        orchestrator,
      ],
      { config, log: noopLog, bus },
    );
    await host.start();
    try {
      const makeDesc = (appVersion: string, char: string) => ({
        schema: 1 as const,
        appVersion,
        channel: "stable" as const,
        installedAt: "2026-12-19T00:00:00Z",
        source: "shell-seed" as const,
        compat: manifest.compat,
        modules: {
          web: {
            artifactId: `web-${char.repeat(12)}`,
            originAppVersion: appVersion,
            sha256: char.repeat(64),
            path: `store/web/web-${char.repeat(12)}`,
          },
          backend: {
            artifactId: `backend-${char.repeat(12)}`,
            originAppVersion: appVersion,
            sha256: char.repeat(64),
            path: `store/backend/backend-${char.repeat(12)}`,
          },
        },
        infra: {
          node: "infra/node",
          postgres: "infra/postgres",
          voiceTools: "infra/voice-tools",
          nodeDeps: `infra/node-deps/nd-${"a".repeat(16)}`,
        },
      });

      await store.writeReleaseDescriptor(makeDesc("1.0.0", "1"));
      await store.beginPending({
        appVersion: "1.0.0",
        releaseFile: "releases/1.0.0/release.json",
        updatedAt: new Date().toISOString(),
      });
      await store.commitPending();

      // Stage 2.0.0 normally so BundleUpdater is in `staged` and ReleaseOrchestrator is in `ready`.
      await bundleUpdater.check();
      await orchestrator.waitForStaging();
      expect(bundleUpdater.state()).toMatchObject({
        kind: "staged",
        version: "2.0.0",
      });
      expect(orchestrator.state()).toMatchObject({
        kind: "ready",
        version: "2.0.0",
      });

      // Now denylist 2.0.0 and invoke applyStaged() -> ReleaseOrchestrator discards 2.0.0,
      // BundleUpdater MUST leave `staged` -> `idle`, and merged update-state MUST be `idle` (NOT stuck on `checking`).
      await store.addDenylist({
        appVersion: "2.0.0",
        failedAt: new Date().toISOString(),
        stage: "healthcheck",
        reason: "denylisted candidate",
      });
      expect(await orchestrator.applyStaged({ userInitiated: true })).toBe(
        false,
      );
      expect(orchestrator.state()).toEqual({ kind: "idle" });
      expect(bundleUpdater.state()).toEqual({ kind: "idle" });
      expect(
        mergeDesktopUpdateState({
          shellState: shellUpdateView({ kind: "idle" }),
          orchestratorState: orchestrator.state(),
          bundleState: bundleUpdater.state(),
          hasCustomV2Feed: false,
        }),
      ).toEqual({ kind: "idle" });
    } finally {
      await host.stop("quit");
      await rm(home, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });

  it("preserves non-transient install failures across custom V2 feeds and compatible manifest polls while suppressing check/network/server failures", () => {
    const nonTransientCodes = [
      "locked",
      "disk_full",
      "permission",
      "unknown",
    ] as const;
    for (const errorCode of nonTransientCodes) {
      const shellFailed = {
        kind: "failed" as const,
        error: `Windows update 0.2.10 failed (${errorCode})`,
        phase: "install" as const,
        errorCode,
        ...(errorCode === "locked"
          ? { lockingApps: ["Windows PowerShell 5.1"] }
          : {}),
        failedVersion: "0.2.10",
      };
      expect(isSuppressibleShellUpdateFailure(shellFailed), errorCode).toBe(
        false,
      );

      // Custom V2 feed + successful compatible manifest check must NOT mask it.
      const mergedIdle = mergeDesktopUpdateState({
        shellState: shellUpdateView(shellFailed),
        orchestratorState: { kind: "idle" },
        bundleState: { kind: "idle" },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: true,
      });
      expect(mergedIdle, `idle ${errorCode}`).toEqual(shellFailed);
      expect(toTrayUpdateState(mergedIdle), `tray ${errorCode}`).toEqual(
        shellFailed,
      );

      // Even a transient bundle check failure must not hide a local install lock.
      const mergedBundleFailed = mergeDesktopUpdateState({
        shellState: shellUpdateView(shellFailed),
        orchestratorState: { kind: "idle" },
        bundleState: { kind: "failed", error: "transient bundle check error" },
        bundleLastCheckSucceeded: false,
        hasCustomV2Feed: true,
      });
      expect(mergedBundleFailed, `bundle-failed ${errorCode}`).toEqual(
        shellFailed,
      );
    }

    // Check failures and transient network/server failures still clear/suppress
    // under a custom V2 feed when bundleLastCheckSucceeded is true.
    const suppressibleCases: readonly (
      | {
          readonly kind: "failed";
          readonly error: string;
          readonly phase: "check" | "install";
          readonly errorCode: "network" | "server" | "unknown";
        }
      | { readonly kind: "failed"; readonly error: string }
    )[] = [
      {
        kind: "failed",
        error: "manifest check failed",
        phase: "check",
        errorCode: "unknown",
      },
      {
        kind: "failed",
        error: "net::ERR_INTERNET_DISCONNECTED",
        phase: "install",
        errorCode: "network",
      },
      {
        kind: "failed",
        error: "HTTP 503",
        phase: "install",
        errorCode: "server",
      },
      {
        kind: "failed",
        error: "legacy untyped check error",
      },
    ];
    for (const suppressible of suppressibleCases) {
      expect(isSuppressibleShellUpdateFailure(suppressible)).toBe(true);
      const merged = mergeDesktopUpdateState({
        shellState: shellUpdateView(suppressible),
        orchestratorState: { kind: "idle" },
        bundleState: { kind: "idle" },
        bundleLastCheckSucceeded: true,
        hasCustomV2Feed: true,
      });
      expect(merged).toEqual({ kind: "idle" });
      expect(toTrayUpdateState(merged)).toEqual({ kind: "idle" });
    }
  });
});
