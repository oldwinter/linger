import { describe, expect, it, vi } from "vitest";

import {
  cancelWaitingDesktopUpdate,
  installDesktopUpdate,
  mergeDesktopUpdateState,
  shellUpdateView,
  toTrayUpdateState,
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
});
