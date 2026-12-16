import { describe, expect, it, vi } from "vitest";

import {
  cancelDownloadingDesktopUpdate,
  cancelWaitingDesktopUpdate,
  checkDesktopUpdates,
  installDesktopUpdate,
  mergeDesktopUpdateState,
  openDesktopUpdateDownloadPage,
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
});
