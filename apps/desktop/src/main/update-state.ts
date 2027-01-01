import type { DesktopUpdateState } from "../shared/api.js";
import type { BundleUpdaterState } from "./bundle-updater.js";
import type { OrchestratorState } from "./release-orchestrator.js";
import type { TrayUpdateState } from "./tray-menu.js";
import {
  compareVersions,
  type AppManifestV3,
  type UpdateChannel,
} from "./update-manifest.js";
import type { ShellDownloadProgress, UpdateState } from "./updater.js";

export function shellUpdateView(
  state: UpdateState,
  progress?: ShellDownloadProgress,
): DesktopUpdateState {
  if (state.kind === "available") {
    return {
      kind: state.kind,
      version: state.version,
      ...(state.downloadPending ? { downloadPending: true } : {}),
      ...(state.packageSize !== undefined
        ? { packageSize: state.packageSize }
        : {}),
    };
  }
  if (
    state.kind === "downloading" &&
    progress &&
    progress.version === state.version &&
    progress.bytesTotal > 0
  ) {
    const bytesPerSecond = state.progress?.bytesPerSecond;
    const resumedBytes = progress.resumedBytes ?? state.progress?.resumedBytes;
    const retrying = progress.retrying ?? state.progress?.retrying;
    const attempt = progress.attempt ?? state.progress?.attempt;
    const maxAttempts = progress.maxAttempts ?? state.progress?.maxAttempts;
    const retryDelayMs = progress.retryDelayMs ?? state.progress?.retryDelayMs;
    const errorKind = progress.errorKind ?? state.progress?.errorKind;
    const errorMessage = progress.errorMessage ?? state.progress?.errorMessage;
    return {
      kind: "downloading",
      version: state.version,
      scope: "shell",
      progress: {
        bytesDownloaded: progress.bytesDownloaded,
        bytesTotal: progress.bytesTotal,
        changedModules: ["shell"],
        ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
        ...(resumedBytes !== undefined ? { resumedBytes } : {}),
        ...(retrying ? { retrying: true } : {}),
        ...(retrying && attempt !== undefined ? { attempt } : {}),
        ...(retrying && maxAttempts !== undefined ? { maxAttempts } : {}),
        ...(retrying && retryDelayMs !== undefined ? { retryDelayMs } : {}),
        ...(retrying && errorKind ? { errorKind } : {}),
        ...(retrying && errorMessage ? { errorMessage } : {}),
      },
    };
  }
  if (state.kind === "waiting") {
    return {
      kind: "waiting",
      version: state.version,
      ...(state.waitingReason ? { waitingReason: state.waitingReason } : {}),
    };
  }
  return state;
}

const ACTIVE_SHELL_UPDATE_KINDS = new Set<DesktopUpdateState["kind"]>([
  "available",
  "downloading",
  "ready",
  "waiting",
  "installing",
]);

export interface MergeUpdateStateInput {
  readonly shellState: DesktopUpdateState;
  readonly orchestratorState?: OrchestratorState;
  readonly bundleState?: BundleUpdaterState;
  readonly bundleLastCheckSucceeded?: boolean;
  readonly hasCustomV2Feed: boolean;
}

const LOCALMODELS_MODULE_IDS = new Set<string>([
  "localmodels",
  "localmodels-python",
]);

function isLocalmodelsOnlyModules(modules: readonly string[]): boolean {
  return (
    modules.length > 0 &&
    modules.every((mod) => LOCALMODELS_MODULE_IDS.has(mod))
  );
}

function projectBundleFailure(
  bundleState: Extract<BundleUpdaterState, { kind: "failed" }>,
): Extract<DesktopUpdateState, { kind: "failed" }> {
  return {
    kind: "failed",
    error: bundleState.error,
    ...(bundleState.phase ? { phase: bundleState.phase } : {}),
    ...(bundleState.errorCode ? { errorCode: bundleState.errorCode } : {}),
    ...(bundleState.version ? { version: bundleState.version } : {}),
    ...(bundleState.errorKind ? { errorKind: bundleState.errorKind } : {}),
    ...(bundleState.resumedBytes !== undefined && bundleState.resumedBytes > 0
      ? { resumedBytes: bundleState.resumedBytes }
      : {}),
    ...(bundleState.bytesTotal !== undefined && bundleState.bytesTotal > 0
      ? { bytesTotal: bundleState.bytesTotal }
      : {}),
    ...(bundleState.attempts !== undefined && bundleState.attempts > 0
      ? { attempts: bundleState.attempts }
      : {}),
  };
}

/**
 * Reports whether a failed Shell updater state represents a check failure or a
 * transient network/server error that a subsequent compatible V2 manifest check
 * may clear or suppress.
 *
 * Non-transient install failures (for example Windows apply-failure receipts
 * with `phase: "install"` and `errorCode: "locked" | "disk_full" | "permission"
 * | "unknown"`) must be preserved across compatible manifest polls and custom
 * V2 merge layers so Tray and IPC/Settings keep showing the actionable failure
 * and retained-archive Try Again flow.
 */
export function isSuppressibleShellUpdateFailure(
  state: Extract<DesktopUpdateState, { readonly kind: "failed" }>,
): boolean {
  if (state.phase === "install") {
    return state.errorCode === "network" || state.errorCode === "server";
  }
  if (state.phase === "check") {
    return true;
  }
  if (state.errorCode === "network" || state.errorCode === "server") {
    return true;
  }
  // Legacy untyped check failures (neither phase nor errorCode) stay clearable.
  return state.phase === undefined && state.errorCode === undefined;
}

/**
 * Merges Shell updater, V2 BundleUpdater, and V2 ReleaseOrchestrator states
 * into one canonical `DesktopUpdateState` used by both IPC and the Tray menu.
 */
export function mergeDesktopUpdateState({
  shellState,
  orchestratorState,
  bundleState,
  bundleLastCheckSucceeded,
  hasCustomV2Feed,
}: MergeUpdateStateInput): DesktopUpdateState {
  if (ACTIVE_SHELL_UPDATE_KINDS.has(shellState.kind)) return shellState;

  if (orchestratorState?.kind === "ready") {
    if (orchestratorState.diff.scope === "localmodels") {
      return { kind: "idle" };
    }
    return {
      kind: "ready",
      version: orchestratorState.version,
      scope: orchestratorState.diff.scope,
      action: orchestratorState.diff.action,
    };
  }
  if (orchestratorState?.kind === "waiting") {
    if (orchestratorState.diff.scope === "localmodels") {
      return { kind: "idle" };
    }
    return {
      kind: "waiting",
      version: orchestratorState.version,
      scope: orchestratorState.diff.scope,
      action: orchestratorState.diff.action,
    };
  }
  if (orchestratorState?.kind === "applying") {
    if (orchestratorState.diff.scope === "localmodels") {
      return { kind: "idle" };
    }
    return {
      kind: "installing",
      version: orchestratorState.version,
      scope: orchestratorState.diff.scope,
      action: orchestratorState.diff.action,
    };
  }

  if (bundleState?.kind === "downloading") {
    if (isLocalmodelsOnlyModules(bundleState.changedModules)) {
      return { kind: "idle" };
    }
    const appModules = bundleState.changedModules.filter(
      (m) => !LOCALMODELS_MODULE_IDS.has(m),
    );
    const onlyWeb =
      appModules.length > 0 && appModules.every((m) => m === "web");
    return {
      kind: "downloading",
      version: bundleState.version,
      scope: onlyWeb ? "web" : "backend",
      progress: {
        bytesDownloaded: bundleState.bytesDownloaded,
        bytesTotal: bundleState.bytesTotal,
        changedModules: bundleState.changedModules,
        ...(bundleState.resumedBytes !== undefined &&
        bundleState.resumedBytes > 0
          ? { resumedBytes: bundleState.resumedBytes }
          : {}),
        ...(bundleState.retrying
          ? {
              retrying: true,
              ...(bundleState.attempt !== undefined
                ? { attempt: bundleState.attempt }
                : {}),
              ...(bundleState.maxAttempts !== undefined
                ? { maxAttempts: bundleState.maxAttempts }
                : {}),
              ...(bundleState.retryDelayMs !== undefined
                ? { retryDelayMs: bundleState.retryDelayMs }
                : {}),
              ...(bundleState.errorKind
                ? { errorKind: bundleState.errorKind }
                : {}),
              ...(bundleState.errorMessage
                ? { errorMessage: bundleState.errorMessage }
                : {}),
            }
          : {}),
      },
    };
  }
  if (bundleState?.kind === "staged") {
    if (isLocalmodelsOnlyModules(bundleState.changedModules)) {
      return { kind: "idle" };
    }
    if (!orchestratorState) {
      const appModules = bundleState.changedModules.filter(
        (m) => !LOCALMODELS_MODULE_IDS.has(m),
      );
      const onlyWeb =
        appModules.length > 0 && appModules.every((m) => m === "web");
      return {
        kind: "ready",
        version: bundleState.version,
        scope: onlyWeb ? "web" : "backend",
        action: onlyWeb ? "reload-page" : "restart-services",
      };
    }
    // Bridge the brief async handoff while ReleaseOrchestrator.onBundleStaged
    // reads the staged descriptor from disk so we never flash a transient
    // `idle` ("up to date") or expose `ready` before `applyStaged()` can run.
    // Only bridge from `idle` so a `rolled_back` state (e.g. manual recovery)
    // is never masked behind `checking`.
    if (orchestratorState.kind === "idle") {
      return { kind: "checking" };
    }
  }
  if (bundleState?.kind === "shell-required") {
    if (shellState.kind === "checking") {
      return { kind: "checking" };
    }
    if (shellState.kind === "failed") {
      return shellState;
    }
    return {
      kind: "available",
      version: bundleState.minShellVersion,
      scope: "shell",
      action: "download-shell",
    };
  }
  if (bundleState?.kind === "checking" || shellState.kind === "checking") {
    return { kind: "checking" };
  }

  if (shellState.kind === "failed") {
    if (hasCustomV2Feed && isSuppressibleShellUpdateFailure(shellState)) {
      if (bundleState?.kind === "failed") {
        return projectBundleFailure(bundleState);
      }
      if (bundleLastCheckSucceeded) {
        return { kind: "idle" };
      }
    }
    if (
      shellState.phase === "check" &&
      bundleState?.kind === "failed" &&
      bundleState.phase !== "check"
    ) {
      return projectBundleFailure(bundleState);
    }
    return shellState;
  }
  if (bundleState?.kind === "failed") {
    return projectBundleFailure(bundleState);
  }
  return { kind: "idle" };
}

/**
 * Coordinates an update check through a single decision source. When
 * `bundleUpdater` actively manages local V2 updates, it inspects signed
 * `app-manifest.json` first and triggers `updater` only if a full Shell
 * upgrade is required or no Schema 3 manifest exists on the selected feed.
 * Otherwise falls back directly to `updater.check()`.
 */
export async function checkDesktopUpdates({
  updater,
  bundleUpdater,
  shouldContinue,
}: {
  readonly updater: {
    check(): Promise<void>;
  };
  readonly bundleUpdater?: {
    shouldManageUpdates?(): Promise<boolean> | boolean;
    check(): Promise<void>;
  };
  readonly shouldContinue?: () => boolean;
}): Promise<void> {
  if (shouldContinue && !shouldContinue()) return;
  if (bundleUpdater) {
    const managed = bundleUpdater.shouldManageUpdates
      ? await bundleUpdater.shouldManageUpdates()
      : false;
    if (shouldContinue && !shouldContinue()) return;
    if (managed) {
      await bundleUpdater.check();
      return;
    }
  }
  if (shouldContinue && !shouldContinue()) return;
  await updater.check();
}

/**
 * Coordinates Shell failure clearing and Windows 0-byte retained-archive retry
 * when `BundleUpdater` resolves a signed Schema 3 manifest compatible with the
 * installed Shell.
 *
 * - Background polls clear only check or transient `network`/`server` failures,
 *   preserving non-transient install failures and any retained archive.
 * - Manual checks (UI Try Again / `IPC.updateCheck` / Tray) retry the Shell
 *   update via `manifest.shell` (or legacy `manifest.json` on `stable` / custom
 *   feeds when `manifest.shell` is absent) whenever a non-transient install
 *   failure is active or `manifest.shell` matches the retained archive version,
 *   allowing 0-byte archive reuse before falling back to clearing stale banners.
 * - Clearing a stale banner on a rolled-back/compatible feed never discards the
 *   retained archive; only a successful Shell apply or `release.committed` does.
 */
export async function handleCompatibleManifestShellState({
  updater,
  shellVersion,
  channel,
  background,
  manifest,
  hasCustomV2Feed,
  shellRetryAllowed = true,
  rawManifestBytes,
  signature,
}: {
  readonly updater: {
    state(): UpdateState;
    lastCheckFailed?(): boolean;
    retainedFailedWindowsVersion?(): string | undefined;
    applyVerifiedShell(
      shell: NonNullable<AppManifestV3["shell"]>,
      options?: {
        readonly releaseNotesUrl?: string;
        readonly background?: boolean;
        readonly signedManifest?: {
          readonly manifestBase64: string;
          readonly signature: string;
        };
      },
    ): Promise<void>;
    check(options?: { readonly background?: boolean }): Promise<void>;
    clearFailure(options?: {
      readonly force?: boolean;
      readonly clearRetainedStage?: boolean;
    }): void;
  };
  readonly shellVersion: string;
  readonly channel: UpdateChannel;
  readonly background: boolean;
  readonly manifest: AppManifestV3;
  readonly hasCustomV2Feed: boolean;
  readonly shellRetryAllowed?: boolean;
  readonly rawManifestBytes?: Buffer;
  readonly signature?: string;
}): Promise<{
  readonly handledShellRetry?: boolean;
  readonly failed?: boolean;
}> {
  if (background) {
    updater.clearFailure({ force: false });
    return {};
  }
  const shellState = updater.state();
  const retainedVersion = updater.retainedFailedWindowsVersion?.();
  const retryingFailedInstall =
    shellState.kind === "failed" &&
    !isSuppressibleShellUpdateFailure(shellState);
  const matchesRetainedShell =
    retainedVersion !== undefined &&
    manifest.shell !== undefined &&
    manifest.shell.version === retainedVersion;

  if (
    shellRetryAllowed &&
    manifest.shell &&
    compareVersions(manifest.shell.version, shellVersion) > 0 &&
    (retryingFailedInstall || matchesRetainedShell)
  ) {
    await updater.applyVerifiedShell(manifest.shell, {
      ...(compareVersions(manifest.shell.version, manifest.appVersion) === 0 &&
      manifest.releaseNotesUrl
        ? { releaseNotesUrl: manifest.releaseNotesUrl }
        : {}),
      background: false,
      ...(rawManifestBytes && signature
        ? {
            signedManifest: {
              manifestBase64: rawManifestBytes.toString("base64"),
              signature,
            },
          }
        : {}),
    });
    const nextState = updater.state();
    if (nextState.kind !== "idle") {
      return {
        handledShellRetry: true,
        failed:
          nextState.kind === "failed" || Boolean(updater.lastCheckFailed?.()),
      };
    }
    return {};
  }

  if (
    shellRetryAllowed &&
    retryingFailedInstall &&
    !manifest.shell &&
    (channel === "stable" || hasCustomV2Feed)
  ) {
    await updater.check({ background: false });
    const nextState = updater.state();
    if (nextState.kind !== "idle") {
      return {
        handledShellRetry: true,
        failed:
          nextState.kind === "failed" || Boolean(updater.lastCheckFailed?.()),
      };
    }
    return {};
  }

  updater.clearFailure({ force: true });
  return {};
}

/** Dispatches an update-install action across shell updater, V2 orchestrator, and shell-required download fallback. */
export async function installDesktopUpdate({
  updater,
  orchestrator,
  bundleUpdater,
  force = false,
  userInitiated,
}: {
  readonly updater: {
    state(): UpdateState;
    check?(): Promise<void>;
    canSelfUpdate?(): boolean;
    install(options?: {
      readonly force?: boolean;
      readonly userInitiated?: boolean;
    }): Promise<void>;
    openDownloadPage(minShellVersion: string): Promise<void>;
  };
  readonly orchestrator?: {
    state(): OrchestratorState;
    applyStaged(options?: {
      readonly force?: boolean;
      readonly userInitiated?: boolean;
    }): Promise<boolean>;
  };
  readonly bundleUpdater?: {
    state(): BundleUpdaterState;
    shouldManageUpdates?(): Promise<boolean> | boolean;
    check?(): Promise<void>;
  };
  readonly force?: boolean;
  readonly userInitiated?: boolean;
}): Promise<void> {
  const initialShellState = updater.state();
  const initialBundleState = bundleUpdater?.state();
  if (
    initialShellState.kind === "idle" &&
    initialBundleState?.kind === "shell-required"
  ) {
    if (bundleUpdater?.shouldManageUpdates && bundleUpdater.check) {
      const managed = await bundleUpdater.shouldManageUpdates();
      if (managed) {
        await bundleUpdater.check();
        const nextShellState = updater.state();
        const nextBundleState = bundleUpdater.state();
        if (nextShellState.kind !== "idle") return;
        if (nextBundleState.kind !== "shell-required") return;
        await updater.openDownloadPage(nextBundleState.minShellVersion);
        return;
      }
    }
    if (updater.canSelfUpdate?.() && updater.check) {
      await updater.check();
      if (updater.state().kind === "failed") return;
    }
  }
  const opts =
    force || userInitiated !== undefined
      ? {
          ...(force ? { force: true } : {}),
          ...(userInitiated !== undefined ? { userInitiated } : {}),
        }
      : undefined;
  const shellKind = updater.state().kind;
  const shellOwnsInstall =
    shellKind === "available" ||
    shellKind === "ready" ||
    shellKind === "waiting" ||
    shellKind === "installing";
  if (shellOwnsInstall) {
    await (opts ? updater.install(opts) : updater.install());
    return;
  }
  const orchState = orchestrator?.state();
  if (orchState?.kind === "ready" || orchState?.kind === "waiting") {
    await (opts
      ? orchestrator!.applyStaged(opts)
      : orchestrator!.applyStaged());
    return;
  }
  if (
    shellKind === "checking" ||
    shellKind === "downloading" ||
    shellKind === "failed"
  ) {
    return;
  }
  const bundleState = bundleUpdater?.state();
  if (bundleState?.kind === "shell-required") {
    await updater.openDownloadPage(bundleState.minShellVersion);
    return;
  }
  await (opts ? updater.install(opts) : updater.install());
}

/** Cancels a deferred "waiting for tasks" update across shell updater or V2 orchestrator. */
export function cancelWaitingDesktopUpdate({
  updater,
  orchestrator,
}: {
  readonly updater: {
    state(): UpdateState;
    cancelWait?(): void;
  };
  readonly orchestrator?: {
    state(): OrchestratorState;
    cancelWait?(): void;
  };
}): void {
  if (updater.state().kind === "waiting") {
    updater.cancelWait?.();
    return;
  }
  if (orchestrator?.state().kind === "waiting") {
    orchestrator.cancelWait?.();
  }
}

/** Cancels an active shell update check or download and removes its partial file. */
export async function cancelDownloadingDesktopUpdate({
  updater,
}: {
  readonly updater: {
    state(): UpdateState;
    cancelDownload?(): Promise<void>;
  };
}): Promise<void> {
  const kind = updater.state().kind;
  if (kind === "downloading" || kind === "checking") {
    await updater.cancelDownload?.();
  }
}

/**
 * Resets pending, staged, ready, waiting, and queued updates across the full
 * desktop update stack (Shell updater, V2 BundleUpdater, and V2
 * ReleaseOrchestrator) when the update channel or source URL changes.
 */
export function resetPendingDesktopUpdates({
  updater,
  bundleUpdater,
  orchestrator,
  recheckShell = false,
  recheckBundle = false,
}: {
  readonly updater: {
    onUpdatePreferencesChanged?(options?: {
      readonly recheck?: boolean;
      readonly resetPending?: boolean;
    }): void;
  };
  readonly bundleUpdater?: {
    onPreferencesChanged?(options?: {
      readonly recheck?: boolean;
      readonly resetPending?: boolean;
    }): void;
    check?(): Promise<void>;
  };
  readonly orchestrator?: {
    resetPendingUpdates?(): void;
  };
  readonly recheckShell?: boolean;
  readonly recheckBundle?: boolean;
}): void {
  orchestrator?.resetPendingUpdates?.();
  updater.onUpdatePreferencesChanged?.({
    recheck: recheckShell,
    resetPending: true,
  });
  if (bundleUpdater) {
    if (typeof bundleUpdater.onPreferencesChanged === "function") {
      bundleUpdater.onPreferencesChanged({
        recheck: recheckBundle,
        resetPending: true,
      });
    } else if (recheckBundle) {
      void bundleUpdater.check?.();
    }
  }
}

/** Opens the validated update release page in the system browser. */
export async function openDesktopUpdateDownloadPage({
  updater,
  bundleUpdater,
}: {
  readonly updater: {
    state(): UpdateState;
    openDownloadPage?(version?: string): Promise<void>;
  };
  readonly bundleUpdater?: {
    state(): BundleUpdaterState;
  };
}): Promise<void> {
  const shellState = updater.state();
  if ("version" in shellState && shellState.version) {
    await updater.openDownloadPage?.(shellState.version);
    return;
  }
  const bundleState = bundleUpdater?.state();
  if (bundleState?.kind === "shell-required") {
    await updater.openDownloadPage?.(bundleState.minShellVersion);
    return;
  }
  await updater.openDownloadPage?.();
}

/** Projects a merged `DesktopUpdateState` to the tray menu's view model. */
export function toTrayUpdateState(
  state: DesktopUpdateState,
  shellRawState?: UpdateState,
): TrayUpdateState {
  switch (state.kind) {
    case "available":
      return {
        kind: "available",
        version: state.version,
        url: shellRawState?.kind === "available" ? shellRawState.url : "",
        scope: state.scope ?? "shell",
      };
    case "downloading":
    case "ready":
    case "waiting":
    case "installing":
      return {
        kind: state.kind,
        version: state.version,
        scope: state.scope ?? "shell",
      };
    case "failed":
      return {
        kind: "failed",
        error: state.error,
        ...(state.phase ? { phase: state.phase } : {}),
        ...(state.errorCode ? { errorCode: state.errorCode } : {}),
        ...(state.version ? { version: state.version } : {}),
        ...(state.failedVersion ? { failedVersion: state.failedVersion } : {}),
        ...(state.lockingApps ? { lockingApps: state.lockingApps } : {}),
      };
    case "checking":
      return { kind: "checking" };
    case "idle":
      return { kind: "idle" };
  }
}

/**
 * Stable signature covering every field of `TrayUpdateState` that affects the
 * rendered tray or macOS application menu text/actions (excludes byte progress).
 */
export function trayUpdateSignature(state: TrayUpdateState): string {
  switch (state.kind) {
    case "available":
      return `available:${state.version}:${state.scope ?? ""}:${state.url}`;
    case "downloading":
    case "ready":
    case "waiting":
    case "installing":
      return `${state.kind}:${state.version}:${state.scope ?? ""}`;
    case "failed":
      return `failed:${state.phase ?? ""}:${state.version ?? ""}:${state.error}`;
    case "checking":
    case "idle":
      return state.kind;
  }
}
