import { describe, expect, it, vi } from "vitest";

import type { BundleUpdaterState } from "./bundle-updater.js";
import type { OrchestratorState } from "./release-orchestrator.js";
import type { UpdateState } from "./updater.js";
import {
  cancelDownloadingDesktopUpdate,
  cancelWaitingDesktopUpdate,
  checkDesktopUpdates,
  installDesktopUpdate,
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
        error: "Update package does not match its checksum",
        phase: "install",
        errorCode: "unknown",
      }),
      orchestratorState: { kind: "idle" },
      bundleState: { kind: "idle" },
      bundleLastCheckSucceeded: false,
      hasCustomV2Feed: false,
    });
    expect(installFailed).toEqual({
      kind: "failed",
      error: "Update package does not match its checksum",
      phase: "install",
      errorCode: "unknown",
    });
    expect(toTrayUpdateState(installFailed)).toEqual({
      kind: "failed",
      error: "Update package does not match its checksum",
      phase: "install",
      errorCode: "unknown",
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
});
