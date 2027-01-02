import { execFile, spawn as spawnProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  cp,
  type FileHandle,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type {
  BundleModuleId,
  LocalReleaseDescriptor,
} from "@linger/local-installation/release-descriptor";

import type {
  DesktopRollbackResult,
  DesktopRollbackUnavailableReason,
  DesktopSigningInfo,
  DesktopUpdateDownloadProgress,
  DesktopUpdateErrorKind,
  DesktopUpdateFailedState,
  DesktopUpdateFailurePhase,
  DesktopUpdateWaitingReason,
  UpdateScope,
} from "../shared/api.js";
import type { BundleStoreModule } from "./bundle-store.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import {
  allowLoopbackUpdateFeed,
  configuredUpdateChannel,
  configuredUpdateCheckIntervalMs,
  configuredUpdateFeedUrl,
  configuredUpdateMirrorUrl,
  isAutoCheckUpdatesEnabled,
  isAutoDownloadUpdatesEnabled,
  isAutoInstallUpdatesWhenIdle,
} from "./config.js";
import {
  executeStagedInstall,
  type CleanRestartDrainAck,
} from "./updater-clean-restart-drain.js";
import {
  MAX_SYMLINK_HOPS,
  computeBundleTreeManifest,
  fsRetryPlatform,
  manifestsMatch,
  readOnlyNoFollowFlags,
  readStagedBundleMetadata,
  removeArchiveAfterExtract,
  renameSwapEntry,
  sha256RegularFileNoFollow,
  verifyPosixOwnerAndMode,
  writeStagedBundleMetadataAtomically,
  type StagedBundleMetadata,
} from "./updater-staged-bundle.js";
import type { HealthWatchdogModule } from "./health-watchdog.js";
import { resolveIsolatedExecutableSpawn } from "./isolated-spawn.js";
import { unpackArchive } from "./local-server.js";
import type { Module, ModuleContext } from "./modules.js";
import {
  applyWaitingStagedUpdateOnQuit,
  waitingApplyVersionForStaged,
  type QuitApplyResult,
} from "./quit-update-apply.js";
import {
  STAGED_METADATA_FILE,
  STAGED_PREFIX,
  clearStagedMetadata,
  normalizeCleanupPath,
  restorePersistedStagedUpdate,
  rmOptionsForPlatform,
  sha256DigestsEqual,
  stagedMetadataPath,
  stagedRootPath,
  verifySignedManifestForStagedUpdate,
  writeStagedMetadata,
  type SignedStagedManifest,
  type StagedCompatMetadata,
  type StagedUpdate,
  type VerifiedStagedWindowsApp,
} from "./staged-update-store.js";
import {
  stageWindowsArchiveUpdate,
  verifyStagedWindowsArchiveBeforeApply,
} from "./windows-staged-archive-lifecycle.js";
import {
  verifyWindowsAppBundleSignature,
  parseWindowsAuthenticodeSignature,
  type WindowsAuthenticodeDetails,
  type WindowsAuthenticodeRunner,
} from "./windows-app-signature.js";
import {
  DEFAULT_CHECK_FAILURE_ESCALATION_THRESHOLD,
  UpdateFetchError,
  classifyUpdateCheckError,
  formatEscalatedCheckDiagnostic,
  sanitizeDiagnosticUrl,
  type UpdateCheckErrorCategory,
} from "./update-diagnostics.js";
import {
  DownloadHttpStatusError,
  DownloadLimitError,
  DownloadTimeoutError,
  TruncatedDownloadError,
  UpdateError,
  RequiredKitUpdateError,
  UpdateVerificationError,
  classifyDownloadError,
  computeDownloadRetryDelayMs,
  isRetryableHttpStatus,
  partFilePath,
  resolveDownloadRetryBudget,
  type ShellDownloadProgress,
} from "./update-download.js";
import {
  classifyUpdateError,
  wrapFetchError,
  type UpdateFailureCode,
} from "./update-error.js";
import {
  createDownloadDeadline,
  openFreshPartSafe,
  openResumablePartAndSeedHashSafe,
  peekSafePartSize,
  removeRegularFileIfSafe,
  sanitizeUpdateErrorText,
  tryPromoteCompletePartSafe,
  verifyPartAndPromoteSafe,
  type SafePartOptions,
} from "./update-part-file.js";
import { DEFAULT_UPDATE_IDLE_TIMEOUT_MS, updateFetch } from "./update-fetch.js";
import {
  isTrustedDownloadPageUrl,
  parseTrustedDownloadPageUrl,
} from "./update-feed-policy.js";
import { evaluateRollbackEligibility } from "./update-guard-report.js";
import {
  extractMacUpdateArchive,
  selectUpdatePackage,
} from "./archive-extract.js";
import {
  DEFAULT_FEED_URL,
  MAX_MANIFEST_BYTES,
  ManifestError,
  UPDATE_PUBLIC_KEY,
  applyUpdateMirrorUrl,
  compareVersions,
  desktopFeedUrls,
  isAllowedUpdateFeedUrl,
  isValidVersion,
  releasePageUrl,
  resolveDesktopReleaseChannel,
  resolvePackageUrl,
  shellArchivePackageFor,
  shellPackageFor,
  verifyManifest,
  type AppManifestV3,
  type DesktopReleaseChannel,
  type UpdatePackage,
} from "./update-manifest.js";
import { isSuppressibleShellUpdateFailure } from "./update-failure-policy.js";
import {
  WINDOWS_APPLY_RESULT_FILE,
  consumeWindowsApplyFailureReceipt,
  verifyRetainedWindowsArchive,
  type RetainedWindowsStage,
} from "./windows-apply-recovery.js";
import { parseWindowsInstallLayout } from "./windows-install-layout.js";
import { cleanupVersionedWindowsInstall } from "./windows-versioned-gc.js";

export type UpdateDownloadProgress = Omit<
  DesktopUpdateDownloadProgress,
  "changedModules"
>;

export type UpdateState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | {
      readonly kind: "downloading";
      readonly version: string;
      readonly progress?: UpdateDownloadProgress;
    }
  | { readonly kind: "ready"; readonly version: string }
  // Restart was chosen while tasks ran; it happens once they finish.
  | {
      readonly kind: "waiting";
      readonly version: string;
      readonly waitingReason?: DesktopUpdateWaitingReason;
    }
  | { readonly kind: "installing"; readonly version: string }
  // A newer release that is either waiting for manual download
  // (`downloadPending: true`, when auto-download is off) or must be downloaded
  // by hand on platforms without in-place self-update; `url` is its release page.
  | {
      readonly kind: "available";
      readonly version: string;
      readonly url: string;
      readonly downloadPending?: boolean;
      readonly packageSize?: number;
    }
  | DesktopUpdateFailedState;

export interface UpdaterDiagnostics {
  readonly lastCheckedAt?: string;
  readonly lastSucceededAt?: string;
  readonly lastChannel?: DesktopReleaseChannel;
  readonly lastManifestUrl?: string;
  readonly consecutiveFailures: number;
  readonly suppressedFailures: number;
  readonly escalated: boolean;
  readonly lastError?: string;
  readonly lastErrorCategory?: UpdateCheckErrorCategory;
  readonly lastErrorHost?: string;
  readonly lastHttpStatus?: number;
}

export type AnnouncedUpdate = Extract<
  UpdateState,
  { kind: "ready" | "available" }
>;

export { UpdateError, type ShellDownloadProgress };

// How this installation takes a newer release.
export type UpdateInstall =
  // macOS: the installed Linger.app, swapped for the release's app archive.
  | { readonly kind: "app-bundle"; readonly appBundle: string }
  // Windows, installed by the setup program: background-extracts the portable
  // archive into a sibling directory when available, falling back to running
  // the setup program silently over the installation.
  | {
      readonly kind: "windows-setup";
      readonly installDir?: string;
      readonly versionDir?: string;
      readonly layout?: "flat" | "versioned";
    }
  // Linux and the portable Windows folder: the person downloads the release.
  | { readonly kind: "download" };

export interface StopTasksBeforeUpdateResult {
  readonly roomsChecked?: number;
  readonly runsCancelRequested?: number;
}

export interface InstallUpdateOptions {
  readonly force?: boolean;
  /** True when explicitly triggered by the user clicking an update action. */
  readonly userInitiated?: boolean;
}

export interface UpdateRollbackHooks {
  readonly activatePreviousRelease: (
    previous: LocalReleaseDescriptor,
    changedModules: readonly BundleModuleId[],
  ) => Promise<void>;
  readonly isTransitioning?: () => boolean;
  readonly getBundleUpdaterState?: () => { readonly kind: string } | undefined;
  readonly getOrchestratorState?: () => { readonly kind: string } | undefined;
  readonly stopWatchdogObservation?: () => void;
  readonly onRollbackComplete?: (info: {
    readonly fromVersion: string;
    readonly toVersion: string;
    readonly scope: UpdateScope;
  }) => Promise<void> | void;
}

export interface ShellRestartSurvivalRequest {
  readonly targetVersion: string;
  readonly requiresCleanRestart?: boolean;
  readonly minCompatibleBridgeProtocol?: number;
  readonly minCompatibleBackendVersion?: string;
}

export type ShellRestartSurvivalAssessment =
  | { readonly eligible: true }
  | {
      readonly eligible: false;
      readonly reason: Exclude<
        DesktopUpdateWaitingReason,
        "active_tasks" | "voice_active"
      >;
    };

export interface UpdaterOptions {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  // Without one (development) the updater asks no feed.
  readonly install: UpdateInstall | undefined;
  // Downloads and macOS update stages and replaced bundles live here until cleaned up.
  readonly downloadDirectory: string;
  // Directory where Windows apply helper logs are preserved across restarts
  // (e.g. <userData>/logs for DiagnosticsModule).
  readonly logDirectory: string;
  // Stops modules, including the daemon, and relaunches the app from
  // the app bundle, which by then holds the new version and its daemon.
  // On macOS, callers cold-launch the bundle through LaunchServices after this
  // process exits so macOS assigns a fresh TCC context to the new binary.
  readonly restart: (options?: {
    readonly cleanRestart?: boolean;
  }) => Promise<void>;
  // Stops modules and quits without relaunching: the setup program or Windows
  // archive apply helper replaces the files and starts the new version.
  // `cleanRestart: true` tells QuitGuard to terminate the daemon instead of
  // detaching it (used for breaking updates, forced installs, or fail-closed paths).
  readonly quit: (options?: {
    readonly cleanRestart?: boolean;
  }) => Promise<void>;
  // Optional pre-launch hook invoked before spawning a Windows setup/apply
  // helper so lifecycle locks `detachDaemon` before a racing `--quit --keep-services`
  // arrives, and resets it if helper launch fails.
  readonly prepareQuit?: (options: {
    readonly cleanRestart?: boolean;
    readonly reset?: boolean;
  }) => void;
  // Gracefully stops running tasks before an immediate ("Stop Tasks & Update
  // Now") install so active runs do not block applying a staged update.
  readonly stopTasksBeforeUpdate?: () => Promise<StopTasksBeforeUpdateResult | void>;
  // Reports whether voice mode / recording is currently idle before an
  // automatic or deferred install restarts the app.
  readonly isVoiceIdle?: () => boolean | Promise<boolean>;
  // Quiet window after running tasks drop to 0 before an automatic or
  // deferred update restarts the app, preventing restarts between rapid turns.
  readonly idleDebounceMs?: number;
  // Engages / releases a reversible admission drain fence while waiting for
  // active work to finish before installing an update.
  readonly enterUpdateDrain?: (reason: string) => void;
  readonly enterUpdateDrainConfirmed?: (
    reason: string,
  ) => Promise<CleanRestartDrainAck>;
  readonly exitUpdateDrain?: () => void;
  // Maximum time an automatic "waiting" update stays busy before arming the
  // admission drain fence so continuous background tasks cannot livelock it.
  readonly drainFenceAfterMs?: number;
  // Evaluates whether this Shell update can restart Electron immediately while
  // keeping detached background services and active Agent harnesses running.
  // Omitted defaults to fail-closed (waits for active tasks to finish).
  readonly canSurviveShellRestart?: (
    request: ShellRestartSurvivalRequest,
  ) => ShellRestartSurvivalAssessment | Promise<ShellRestartSurvivalAssessment>;
  // Returns false while an attached older daemon/backend still leases replaced
  // `.LingerX-old-*` bundles so startup cleanup defers removing them until
  // deferred background rotation finishes.
  readonly canCleanupReplacedBundles?: () => boolean;
  // Positive startup-health verdict for the currently running Desktop version.
  // Fails closed (false) when omitted so Windows post-boot versioned GC NEVER
  // sweeps legacy flat files or rollback payloads before verified startup.
  readonly isCurrentVersionStartupVerified?: () => boolean;
  // Invoked when replaced-bundle cleanup is permitted so stale content-addressed
  // staged runtimes under `<home>/store/runtime/` are pruned even after ordinary
  // idle Shell updates.
  readonly onCleanupReplacedBundlesAllowed?: () => Promise<void> | void;
  readonly openExternal: (url: string) => Promise<void>;
  // Tells the person once per version that an update is ready or available.
  readonly announce?: (state: AnnouncedUpdate) => void;
  // Pre-stages update runtime assets (such as localmodelsTool) from an
  // unpacked bundle before announcing the update ready; only an unmet local inference prerequisite blocks ready.
  readonly prepareUpdate?: (
    stagedPath: string,
    signal: AbortSignal,
  ) => Promise<void>;
  // Defaults to updateFetch, not the global fetch.
  readonly fetch?: (url: URL, init?: RequestInit) => Promise<Response>;
  // Unpacks the archive into `directory`: on macOS the staging folder holding
  // the app bundle, on Windows the staged app folder itself.
  readonly extract?: (archive: string, directory: string) => Promise<void>;
  // Verifies the macOS code signature and Team ID / signing authority of a
  // staged app bundle against the running app bundle. Defaults to running
  // `/usr/bin/codesign` on darwin.
  readonly verifyMacAppSignature?: VerifyMacAppSignature;
  // Optional Windows Authenticode / signature verification hook for a staged
  // portable Windows app directory.
  readonly verifyWindowsAppSignature?: VerifyWindowsAppSignature;
  // Override for the expected POSIX owner UID; defaults to `process.getuid`.
  readonly currentUid?: () => number | undefined;
  readonly spawn?: SpawnSetup;
  // Bundled Go daemon executable; on Windows, launches the setup installer via
  // `exec-isolated --no-stdio` so the installer never inherits Electron handles.
  readonly daemonExecutable?: string;
  readonly daemonExists?: (file: string) => boolean;
  readonly publicKey?: string;
  readonly checkDelayMs?: number;
  readonly checkIntervalMs?: number;
  readonly retryDelayMs?: number;
  readonly cleanupDelayMs?: number;
  readonly spawnRetryDelayMs?: number;
  readonly downloadIdleTimeoutMs?: number;
  readonly downloadRetryCount?: number;
  readonly downloadMaxAttempts?: number;
  readonly downloadMaxTotalAttempts?: number;
  readonly downloadMaxDurationMs?: number;
  readonly downloadProgressResetBytes?: number;
  readonly downloadRetryDelayMs?: number;
  readonly downloadRetryMaxDelayMs?: number;
  readonly downloadRetryJitter?: () => number;
  readonly progressThrottleMs?: number;
  readonly streamCancelTimeoutMs?: number;
  // Minimum cooldown window between consecutive automatic/forced update
  // installs so rapid releases coalesce instead of repeatedly killing tasks.
  readonly updateCooldownMs?: number;
  readonly failureEscalationThreshold?: number;
  readonly now?: () => number;
  // Verified 1-click previous-version rollback hooks wired from the desktop host.
  readonly rollback?: UpdateRollbackHooks;
  // When true, BundleUpdaterModule is the single decision source via signed
  // Schema 3 `app-manifest.json`; background Shell polling skips independent
  // `manifest.json` checks so compatible shells never trigger full downloads.
  readonly isManagedByBundleUpdater?: () => Promise<boolean> | boolean;
}

export interface SetupProcess {
  once(event: "spawn", listener: () => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  unref(): void;
}
export type SpawnSetup = (
  file: string,
  args: readonly string[],
  options: {
    detached: true;
    stdio: "ignore";
    windowsHide?: boolean;
    cwd?: string;
  },
) => SetupProcess;

// installer.nsi: /update shows only its progress page and the questions about
// a locked file, then closes; /relaunch starts Linger after.
export const SETUP_ARGS = ["/update", "/relaunch"] as const;

export {
  STAGED_METADATA_FILE,
  parseWindowsAuthenticodeSignature,
  verifyWindowsAppBundleSignature,
  type QuitApplyResult,
  type WindowsAuthenticodeDetails,
  type WindowsAuthenticodeRunner,
};

const CHECK_DELAY_MS = 60_000;
const CHECK_INTERVAL_MS = 60 * 60_000;
// A dropped connection should not cost a whole check interval.
const RETRY_DELAY_MS = 5 * 60_000;
export const DEFAULT_UPDATE_COOLDOWN_MS = 10 * 60_000;
const MAX_SUB_RANGE_CONTINUES = 1_024;
const PROGRESS_THROTTLE_MS = 250;
const DEFAULT_STREAM_CANCEL_TIMEOUT_MS = 500;
const SPEED_MIN_SAMPLE_MS = 100;
const SPEED_EMA_ALPHA = 0.3;
const RESUMABLE_PART_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}\.[0-9a-f]{12,16}\.part$/;
const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i;
const CLEANUP_DELAY_MS = 60_000;
const POST_BUSY_CLEANUP_DELAY_MS = 5_000;
export const DEFAULT_IDLE_INSTALL_DEBOUNCE_MS = 10_000;
export const DEFAULT_DRAIN_FENCE_AFTER_MS = 5 * 60_000;
const VOICE_RECHECK_MIN_MS = 10;
const OLD_PREFIX = ".LingerX-old-";
const LEGACY_STAGED_PREFIX = ".Linger-update-";
const LEGACY_OLD_PREFIX = ".Linger-old-";
const WINDOWS_APPLY_COMMAND = "apply-windows-update";
const MAX_INFO_PLIST_BYTES = 2 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 64 * 1024;

class DownloadCanceledError extends Error {
  constructor() {
    super("Update download canceled");
  }
}

class DownloadIntegrityError extends UpdateVerificationError {}

class RestartFromZeroError extends Error {
  constructor(reason: string) {
    super(reason);
  }
}

interface DownloadFailureDetails {
  readonly errorKind: DesktopUpdateErrorKind;
  readonly resumedBytes?: number;
  readonly bytesTotal?: number;
  readonly attempts?: number;
}

function isRetryableDownloadError(error: unknown): boolean {
  if (
    error instanceof DownloadCanceledError ||
    error instanceof UpdateVerificationError ||
    error instanceof DownloadLimitError ||
    error instanceof RestartFromZeroError
  ) {
    return false;
  }
  return classifyDownloadError(error).retryable;
}

function abortReasonToError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

function resumablePartPath(file: string, pkg: UpdatePackage): string {
  return partFilePath(file, pkg);
}

function parseContentRange(
  header: string | null,
  fallbackTotal: number,
):
  | { readonly start: number; readonly end: number; readonly total: number }
  | undefined {
  if (!header) return undefined;
  const match = CONTENT_RANGE_RE.exec(header.trim());
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? fallbackTotal : Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return undefined;
  }
  return { start, end, total };
}

async function settleWithinTimeout(
  promise: Promise<unknown> | undefined,
  timeoutMs: number,
): Promise<void> {
  if (!promise) return;
  const boundedMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundedMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function delayWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortReasonToError(signal);
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReasonToError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function raceWithSignalAndTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  timeoutLabel: string,
  onTimeout: () => void,
  onAbandonedResolve?: (value: T) => void,
): Promise<T> {
  if (signal?.aborted) {
    void promise.then(
      (value) => onAbandonedResolve?.(value),
      () => undefined,
    );
    throw abortReasonToError(signal);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = signal
      ? () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(abortReasonToError(signal));
        }
      : undefined;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      onTimeout();
      reject(new DownloadTimeoutError(`${timeoutLabel} timed out`));
    }, timeoutMs);
    timer.unref?.();
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    promise.then(
      (value) => {
        if (settled) {
          onAbandonedResolve?.(value);
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export type VerifyMacAppSignature = (
  stagedApp: string,
  runningApp: string,
) => Promise<void>;

export type VerifyWindowsAppSignature = (stagedAppDir: string) => Promise<void>;

export interface CodesignDetails {
  readonly teamIdentifier: string | undefined;
  readonly authorities: readonly string[];
  readonly identifier: string | undefined;
  readonly adhoc: boolean;
}

export type CodesignRunner = (
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const SPAWN_RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const SPAWN_MAX_ATTEMPTS = 10;
const SPAWN_RETRY_DELAY_MS = 200;

const run = promisify(execFile);

const defaultCodesignRunner: CodesignRunner = async (args) => {
  const { stdout, stderr } = await run("/usr/bin/codesign", [...args], {
    windowsHide: true,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

export function parseCodesignDetails(output: string): CodesignDetails {
  let teamIdentifier: string | undefined;
  let identifier: string | undefined;
  let adhoc = false;
  const authorities: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("TeamIdentifier=")) {
      const value = line.slice("TeamIdentifier=".length).trim();
      if (value && value !== "not set") teamIdentifier = value;
    } else if (line.startsWith("Authority=")) {
      const value = line.slice("Authority=".length).trim();
      if (value) authorities.push(value);
    } else if (line.startsWith("Identifier=")) {
      const value = line.slice("Identifier=".length).trim();
      if (value) identifier = value;
    } else if (line === "Signature=adhoc") {
      adhoc = true;
    }
  }
  return { teamIdentifier, authorities, identifier, adhoc };
}

export async function verifyMacAppBundleSignature(
  stagedApp: string,
  runningApp: string,
  runCodesign: CodesignRunner = defaultCodesignRunner,
): Promise<void> {
  try {
    await runCodesign(["--verify", "--deep", "--strict", "--", stagedApp]);
  } catch {
    throw new UpdateVerificationError(
      "Staged app bundle failed codesign verification",
    );
  }
  let runningInfo: CodesignDetails | undefined;
  try {
    const out = await runCodesign(["-dvv", "--", runningApp]);
    runningInfo = parseCodesignDetails(`${out.stdout}\n${out.stderr}`);
  } catch {
    // Unsigned local development bundles have no signing identity to compare.
    runningInfo = undefined;
  }
  if (
    !runningInfo ||
    (!runningInfo.teamIdentifier && runningInfo.authorities.length === 0)
  ) {
    return;
  }
  let stagedInfo: CodesignDetails;
  try {
    const out = await runCodesign(["-dvv", "--", stagedApp]);
    stagedInfo = parseCodesignDetails(`${out.stdout}\n${out.stderr}`);
  } catch {
    throw new UpdateVerificationError(
      "Staged app bundle signature details could not be read",
    );
  }
  if (
    runningInfo.teamIdentifier &&
    stagedInfo.teamIdentifier !== runningInfo.teamIdentifier
  ) {
    throw new UpdateVerificationError(
      "Staged app bundle Team ID does not match the running app",
    );
  }
  if (!runningInfo.adhoc && stagedInfo.adhoc) {
    throw new UpdateVerificationError(
      "Staged app bundle cannot downgrade to an ad-hoc signature",
    );
  }
  if (
    runningInfo.authorities.length > 0 &&
    (stagedInfo.authorities.length !== runningInfo.authorities.length ||
      runningInfo.authorities.some(
        (authority, index) => stagedInfo.authorities[index] !== authority,
      ))
  ) {
    throw new UpdateVerificationError(
      "Staged app bundle signing authority does not match the running app",
    );
  }
  if (
    runningInfo.identifier &&
    stagedInfo.identifier !== runningInfo.identifier
  ) {
    throw new UpdateVerificationError(
      "Staged app bundle identifier does not match the running app",
    );
  }
}

export async function inspectMacAppSigning(
  appBundle: string | undefined,
  runCodesign: CodesignRunner = defaultCodesignRunner,
): Promise<DesktopSigningInfo> {
  if (!appBundle) {
    return { mode: "unknown", stableIdentity: false };
  }
  try {
    const out = await runCodesign(["-dvv", "--", appBundle]);
    const details = parseCodesignDetails(`${out.stdout}\n${out.stderr}`);
    if (details.adhoc) {
      return { mode: "adhoc", stableIdentity: false };
    }
    const authority = details.authorities[0];
    if (details.teamIdentifier) {
      return {
        mode: "developer-id",
        stableIdentity: true,
        ...(authority ? { authority } : {}),
        teamIdentifier: details.teamIdentifier,
      };
    }
    if (authority) {
      return {
        mode: "self-signed",
        stableIdentity: true,
        authority,
      };
    }
    return { mode: "unknown", stableIdentity: false };
  } catch {
    return { mode: "unknown", stableIdentity: false };
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

async function readBundleExecutableName(
  infoPlistPath: string,
  expectedUid: number | undefined,
): Promise<string> {
  const plistInfo = await lstat(infoPlistPath).catch(() => undefined);
  if (!plistInfo || plistInfo.isSymbolicLink() || !plistInfo.isFile()) {
    throw new UpdateError("Update package has no Contents/Info.plist");
  }
  if (plistInfo.size <= 0 || plistInfo.size > MAX_INFO_PLIST_BYTES) {
    throw new UpdateError(
      "Update package Contents/Info.plist has invalid size",
    );
  }
  if (
    process.platform !== "win32" &&
    expectedUid !== undefined &&
    plistInfo.uid !== expectedUid
  ) {
    throw new UpdateError(
      "Update package Contents/Info.plist is not owned by the current user",
    );
  }
  const handle = await open(infoPlistPath, readOnlyNoFollowFlags());
  let bytes: Buffer;
  try {
    const fdInfo = await handle.stat();
    if (
      !fdInfo.isFile() ||
      fdInfo.size <= 0 ||
      fdInfo.size > MAX_INFO_PLIST_BYTES
    ) {
      throw new UpdateError("Update package Contents/Info.plist is invalid");
    }
    if (process.platform !== "win32") {
      if (expectedUid !== undefined && fdInfo.uid !== expectedUid) {
        throw new UpdateError(
          "Update package Contents/Info.plist is not owned by the current user",
        );
      }
      if ((fdInfo.mode & 0o6000) !== 0) {
        throw new UpdateError(
          "Update package Contents/Info.plist has unsafe permissions",
        );
      }
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }

  let executableName: string | undefined;
  if (bytes.subarray(0, 6).toString("ascii") === "bplist") {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await run(
          "/usr/bin/plutil",
          [
            "-extract",
            "CFBundleExecutable",
            "raw",
            "-o",
            "-",
            "--",
            infoPlistPath,
          ],
          { windowsHide: true },
        );
        executableName = String(stdout ?? "").replace(/\r?\n$/, "");
      } catch {
        executableName = undefined;
      }
    }
  } else {
    const text = bytes.toString("utf8");
    const match =
      /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]+)<\/string>/.exec(
        text,
      );
    if (match?.[1]) {
      executableName = decodeXmlEntities(match[1]);
    }
  }

  if (
    !executableName ||
    executableName === "." ||
    executableName === ".." ||
    executableName.includes("/") ||
    executableName.includes("\\") ||
    executableName.includes("\0")
  ) {
    throw new UpdateError(
      "Update package Info.plist has no valid CFBundleExecutable",
    );
  }
  return executableName;
}

async function verifyMacAppStructure(
  appDir: string,
  expectedUid: number | undefined,
): Promise<void> {
  const contentsDir = path.join(appDir, "Contents");
  const contentsInfo = await lstat(contentsDir).catch(() => undefined);
  if (
    !contentsInfo ||
    contentsInfo.isSymbolicLink() ||
    !contentsInfo.isDirectory()
  ) {
    throw new UpdateError("Update package has no Contents directory");
  }
  const infoPlistPath = path.join(contentsDir, "Info.plist");
  const executableName = await readBundleExecutableName(
    infoPlistPath,
    expectedUid,
  );
  const macosDir = path.join(contentsDir, "MacOS");
  const macosInfo = await lstat(macosDir).catch(() => undefined);
  if (!macosInfo || macosInfo.isSymbolicLink() || !macosInfo.isDirectory()) {
    throw new UpdateError("Update package has no Contents/MacOS directory");
  }
  const executablePath = path.join(macosDir, executableName);
  const execInfo = await lstat(executablePath).catch(() => undefined);
  if (!execInfo || execInfo.isSymbolicLink() || !execInfo.isFile()) {
    throw new UpdateError("Update package has no main executable");
  }
  if (execInfo.size <= 0) {
    throw new UpdateError("Update package main executable is empty");
  }
  if (
    process.platform !== "win32" &&
    expectedUid !== undefined &&
    execInfo.uid !== expectedUid
  ) {
    throw new UpdateError(
      "Update package main executable is not owned by the current user",
    );
  }
  await access(executablePath, fsConstants.R_OK).catch(() => {
    throw new UpdateError("Update package main executable is not readable");
  });
  if (process.platform !== "win32" && (execInfo.mode & 0o111) === 0) {
    throw new UpdateError("Update package main executable is not executable");
  }
}

async function cancelStreamBounded(
  target: { cancel(reason?: unknown): Promise<unknown> } | null | undefined,
  timeoutMs: number,
  reason?: unknown,
): Promise<void> {
  if (!target) return;
  let cancelPromise: Promise<unknown> | undefined;
  try {
    cancelPromise =
      reason !== undefined ? target.cancel(reason) : target.cancel();
  } catch {
    return;
  }
  await settleWithinTimeout(cancelPromise, timeoutMs);
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
  streamCancelTimeoutMs = DEFAULT_STREAM_CANCEL_TIMEOUT_MS,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelStreamBounded(response.body, streamCancelTimeoutMs);
    throw new UpdateError(`${label} exceeds maximum allowed size`);
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new UpdateError(`${label} exceeds maximum allowed size`);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  let cancelPromise: Promise<unknown> | undefined;
  let completed = false;
  let cancelInitiated = false;
  const onAbort = (): void => {
    cancelInitiated = true;
    try {
      cancelPromise = reader.cancel(signal?.reason).catch(() => undefined);
    } catch {
      cancelPromise = undefined;
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) {
        if (!signal?.aborted) {
          completed = true;
        }
        break;
      }
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        cancelInitiated = true;
        await cancelStreamBounded(reader, streamCancelTimeoutMs);
        throw new UpdateError(`${label} exceeds maximum allowed size`);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!completed) {
      if (cancelPromise) {
        await settleWithinTimeout(cancelPromise, streamCancelTimeoutMs);
      } else if (!cancelInitiated) {
        await cancelStreamBounded(
          reader,
          streamCancelTimeoutMs,
          signal?.reason,
        );
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors if a wedged stream failed to settle cancel.
    }
  }
  return Buffer.concat(chunks, total);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeTarRelativeSegments(normalizedPath: string): string[] {
  const rawSegments = normalizedPath.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw new UpdateError("Update archive contains an unsafe entry path");
    }
    segments.push(segment);
  }
  return segments;
}

/**
 * Inspects `tar -tvzf` verbose output before extraction and rejects archive
 * entries that use absolute paths, `..` traversal segments, SUID/SGID bits,
 * ambiguous link delimiters, entries traversing through declared symlinks, or
 * direct/chained symlink or hardlink targets escaping `destinationDir`.
 */
export function validateTarListing(
  listing: string,
  destinationDir: string,
): void {
  const resolvedDest = path.resolve(destinationDir);
  const isInside = (candidate: string): boolean => {
    const rel = path.relative(resolvedDest, candidate);
    return (
      rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
    );
  };
  // Match both BSD tar (`mode links user group size Mon DD HH:MM|YYYY path`)
  // and GNU tar (`mode user/group size YYYY-MM-DD HH:MM[:SS] path`).
  const bsdTarRe =
    /^[bcdlhps-][rwxstST-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+\S+\s+(.+)$/;
  const gnuTarRe =
    /^[bcdlhps-][rwxstST-]{9}[.+@]?\s+\S+\/\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/;
  const foldTarKey = (relativePath: string): string =>
    relativePath.normalize("NFC").toLowerCase();
  const declaredSymlinks = new Map<string, string>();
  const declaredRegularFiles = new Set<string>();
  const declaredNonSymlinks = new Set<string>();
  const allEntrySegments: string[][] = [];
  const assertNoSymlinkAncestor = (segments: readonly string[]): void => {
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i++) {
      prefix = prefix ? `${prefix}/${segments[i]}` : segments[i]!;
      if (declaredSymlinks.has(foldTarKey(prefix))) {
        throw new UpdateError(
          "Update archive entry traverses through a symlink",
        );
      }
    }
  };
  for (const rawLine of listing.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const typeChar = line[0];
    if (
      typeChar !== "-" &&
      typeChar !== "d" &&
      typeChar !== "l" &&
      typeChar !== "h"
    ) {
      throw new UpdateError(
        `Update archive contains an unsupported entry type (${typeChar})`,
      );
    }
    const modeBits = line.slice(1, 10);
    if (/[sS]/.test(modeBits)) {
      throw new UpdateError(
        "Update archive contains an entry with SUID/SGID permissions",
      );
    }
    const match = bsdTarRe.exec(line) ?? gnuTarRe.exec(line);
    if (!match?.[1]) {
      throw new UpdateError("Update archive contains an unreadable entry");
    }
    const rest = match[1];
    let entryPath = rest;
    let linkTarget: string | undefined;
    if (typeChar === "l") {
      const arrow = rest.indexOf(" -> ");
      if (arrow < 0 || arrow !== rest.lastIndexOf(" -> ")) {
        throw new UpdateError(
          "Update archive contains an invalid symlink entry",
        );
      }
      entryPath = rest.slice(0, arrow);
      linkTarget = rest.slice(arrow + 4);
    } else if (typeChar === "h") {
      const marker = rest.indexOf(" link to ");
      if (marker < 0 || marker !== rest.lastIndexOf(" link to ")) {
        throw new UpdateError(
          "Update archive contains an invalid hardlink entry",
        );
      }
      entryPath = rest.slice(0, marker);
      linkTarget = rest.slice(marker + 9);
    }
    const normalizedPath = entryPath.replace(/\\/g, "/");
    if (
      !normalizedPath ||
      hasControlChar(normalizedPath) ||
      normalizedPath.startsWith("/") ||
      /^[A-Za-z]:/.test(normalizedPath) ||
      normalizedPath.split("/").includes("..")
    ) {
      throw new UpdateError("Update archive contains an unsafe entry path");
    }
    const entrySegments = normalizeTarRelativeSegments(normalizedPath);
    if ((typeChar === "l" || typeChar === "h") && entrySegments.length === 0) {
      throw new UpdateError("Update archive contains an unsafe entry path");
    }
    assertNoSymlinkAncestor(entrySegments);
    allEntrySegments.push(entrySegments);
    const entryTarget = path.resolve(resolvedDest, normalizedPath);
    if (!isInside(entryTarget)) {
      throw new UpdateError("Update archive entry escapes staging directory");
    }
    const foldedEntryKey =
      entrySegments.length > 0 ? foldTarKey(entrySegments.join("/")) : "";
    if (linkTarget !== undefined) {
      const normalizedLink = linkTarget.replace(/\\/g, "/");
      if (
        !normalizedLink ||
        hasControlChar(normalizedLink) ||
        normalizedLink.startsWith("/") ||
        /^[A-Za-z]:/.test(normalizedLink)
      ) {
        throw new UpdateError("Update archive contains an unsafe link target");
      }
      if (typeChar === "h") {
        const hardlinkSegments = normalizeTarRelativeSegments(normalizedLink);
        if (hardlinkSegments.length === 0) {
          throw new UpdateError(
            "Update archive contains an unsafe link target",
          );
        }
        assertNoSymlinkAncestor(hardlinkSegments);
        const foldedTargetKey = foldTarKey(hardlinkSegments.join("/"));
        if (declaredSymlinks.has(foldedTargetKey)) {
          throw new UpdateError(
            "Update archive hardlink cannot target a symlink",
          );
        }
        if (!declaredRegularFiles.has(foldedTargetKey)) {
          throw new UpdateError(
            "Update archive hardlink must target a previously declared regular file",
          );
        }
      }
      const resolvedLink =
        typeChar === "l"
          ? path.resolve(path.dirname(entryTarget), normalizedLink)
          : path.resolve(resolvedDest, normalizedLink);
      if (!isInside(resolvedLink)) {
        throw new UpdateError("Update archive link escapes staging directory");
      }
      if (typeChar === "l") {
        if (
          declaredSymlinks.has(foldedEntryKey) ||
          declaredNonSymlinks.has(foldedEntryKey)
        ) {
          throw new UpdateError(
            "Update archive contains conflicting symlink entries",
          );
        }
        declaredSymlinks.set(foldedEntryKey, normalizedLink);
      } else if (typeChar === "h") {
        if (declaredSymlinks.has(foldedEntryKey)) {
          throw new UpdateError(
            "Update archive entry conflicts with a symlink",
          );
        }
        declaredRegularFiles.add(foldedEntryKey);
        declaredNonSymlinks.add(foldedEntryKey);
      }
    } else if (foldedEntryKey) {
      if (declaredSymlinks.has(foldedEntryKey)) {
        throw new UpdateError("Update archive entry conflicts with a symlink");
      }
      if (typeChar === "-") {
        declaredRegularFiles.add(foldedEntryKey);
      }
      declaredNonSymlinks.add(foldedEntryKey);
    }
  }

  // Pass 2: re-check all entry ancestors against the complete case-folded
  // symlink table and virtually resolve every declared symlink so multi-hop
  // chains (including forward references and APFS/NTFS case variants) cannot
  // escape `destinationDir`.
  for (const segments of allEntrySegments) {
    assertNoSymlinkAncestor(segments);
  }
  for (const [linkKey, initialTarget] of declaredSymlinks) {
    const stack = linkKey.split("/").slice(0, -1);
    const remaining = initialTarget.split("/");
    let hops = 0;
    while (remaining.length > 0) {
      const segment = remaining.shift()!;
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (stack.length === 0) {
          throw new UpdateError(
            "Update archive link escapes staging directory",
          );
        }
        stack.pop();
        continue;
      }
      stack.push(foldTarKey(segment));
      const currentKey = stack.join("/");
      const chainedTarget = declaredSymlinks.get(currentKey);
      if (chainedTarget !== undefined) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new UpdateError("Update archive contains a symlink loop");
        }
        stack.pop();
        remaining.unshift(...chainedTarget.split("/"));
      }
    }
  }
}

// /usr/bin/tar keeps the symlinks and code signatures inside the bundle.
const untar = (archive: string, directory: string): Promise<void> =>
  extractMacUpdateArchive(archive, directory, {
    validateListing: validateTarListing,
    createError: (message) => new UpdateError(message),
  });

// The portable zip holds one top-level Linger folder; unpackArchive strips
// it and falls back to the built-in extractor where tar.exe cannot read it.
const unpackWindowsApp = (
  archive: string,
  directory: string,
  platform: string,
): Promise<void> =>
  unpackArchive(archive, directory, new AbortController().signal, {
    platform: platform as NodeJS.Platform,
  });

function isExdev(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EXDEV";
}

function isPermissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}
// Self-update without Squirrel: a signed manifest in the newest GitHub
// Release (or a feed with the same layout), a sha256-checked package from
// that same release, and an install that waits for running tasks. Sign-in and
// the computer identity live outside the installed app, so they carry over.
function resolveShellReleasePageUrl(
  selectedPkgUrl: string | undefined,
  feed: string,
  shellVersion: string,
  releaseNotesUrl?: string,
): string {
  if (selectedPkgUrl) {
    try {
      const parsed = new URL(selectedPkgUrl);
      const match = /^(.*\/releases)\/download\/([^/]+)\/[^/]+$/.exec(
        parsed.pathname,
      );
      if (match) {
        return `${parsed.origin}${match[1]}/tag/${match[2]}`;
      }
    } catch {
      // Fall back to explicit releaseNotesUrl or feed release page.
    }
  }
  return releaseNotesUrl ?? releasePageUrl(feed, shellVersion);
}

export interface UpdaterScanBudget {
  remainingEntries: number;
  readonly deadlineMs: number;
  truncated: boolean;
}

export interface UpdaterStaleDownloadsInspection {
  readonly reclaimableBytes: number;
  readonly cleanableItems: number;
  readonly protectedItems: number;
  readonly truncated: boolean;
}

export interface UpdaterStaleDownloadsPruneResult {
  readonly freedBytes: number;
  readonly cleanedItems: number;
  readonly skippedActiveItems: number;
  readonly errors: readonly string[];
}

async function measureRegularBytesNoFollow(
  targetPath: string,
  depth = 0,
  budget?: UpdaterScanBudget,
  now: () => number = Date.now,
): Promise<{ readonly bytes: number; readonly truncated: boolean }> {
  if (depth > 16) {
    if (budget) budget.truncated = true;
    return { bytes: 0, truncated: true };
  }
  if (budget && (now() > budget.deadlineMs || budget.remainingEntries <= 0)) {
    budget.truncated = true;
    return { bytes: 0, truncated: true };
  }
  const info = await lstat(targetPath).catch(() => undefined);
  if (!info || info.isSymbolicLink()) {
    return { bytes: 0, truncated: false };
  }
  if (info.isFile()) {
    return { bytes: info.size, truncated: false };
  }
  if (!info.isDirectory()) {
    return { bytes: 0, truncated: false };
  }
  let total = 0;
  let truncated = false;
  try {
    const dir = await opendir(targetPath, { bufferSize: 128 });
    try {
      for await (const entry of dir) {
        if (budget) {
          if (now() > budget.deadlineMs || budget.remainingEntries <= 0) {
            budget.truncated = true;
            truncated = true;
            break;
          }
          budget.remainingEntries -= 1;
        }
        const child = await measureRegularBytesNoFollow(
          path.join(targetPath, entry.name),
          depth + 1,
          budget,
          now,
        );
        total += child.bytes;
        if (child.truncated) {
          truncated = true;
          if (
            budget &&
            (now() > budget.deadlineMs || budget.remainingEntries <= 0)
          ) {
            break;
          }
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  } catch {
    return { bytes: total, truncated };
  }
  return { bytes: total, truncated };
}

interface RemoveTreeOptions {
  readonly shouldContinue?: () => boolean;
  /**
   * When true (used ONLY for verified replaced app-bundle cleanup where macOS
   * `.app` bundles legitimately contain internal framework symlinks), unlinks
   * the symlink entry itself without ever following its target.
   */
  readonly unlinkSymlinks?: boolean;
}

async function removeTreeNoFollowCounted(
  targetPath: string,
  depth = 0,
  options?: RemoveTreeOptions,
): Promise<{
  readonly removed: boolean;
  readonly freedBytes: number;
  readonly skippedSymlink: boolean;
  readonly aborted: boolean;
}> {
  const shouldContinue = options?.shouldContinue;
  const unlinkSymlinks = options?.unlinkSymlinks === true;
  if (depth > 32) {
    return {
      removed: false,
      freedBytes: 0,
      skippedSymlink: false,
      aborted: false,
    };
  }
  if (shouldContinue && !shouldContinue()) {
    return {
      removed: false,
      freedBytes: 0,
      skippedSymlink: false,
      aborted: true,
    };
  }
  const info = await lstat(targetPath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  });
  if (info === null) {
    return {
      removed: false,
      freedBytes: 0,
      skippedSymlink: false,
      aborted: false,
    };
  }
  if (info.isSymbolicLink()) {
    // Only unlink symlinks nested INSIDE a verified replaced app bundle (depth > 0),
    // never a top-level symlink disguised as a bundle root.
    if (!unlinkSymlinks || depth === 0) {
      return {
        removed: false,
        freedBytes: 0,
        skippedSymlink: true,
        aborted: false,
      };
    }
    if (shouldContinue && !shouldContinue()) {
      return {
        removed: false,
        freedBytes: 0,
        skippedSymlink: false,
        aborted: true,
      };
    }
    try {
      // Unlinks ONLY the symlink entry itself; never follows or touches its target.
      await unlink(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return {
          removed: false,
          freedBytes: 0,
          skippedSymlink: false,
          aborted: false,
        };
      }
      throw err;
    }
    return {
      removed: true,
      freedBytes: 0,
      skippedSymlink: false,
      aborted: false,
    };
  }
  if (!info.isDirectory()) {
    if (shouldContinue && !shouldContinue()) {
      return {
        removed: false,
        freedBytes: 0,
        skippedSymlink: false,
        aborted: true,
      };
    }
    const size = info.isFile() ? info.size : 0;
    try {
      await unlink(targetPath);
    } catch (err) {
      // P2-1: ENOENT during unlink means another actor already deleted the file;
      // succeed idempotently without crediting removed or freedBytes.
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return {
          removed: false,
          freedBytes: 0,
          skippedSymlink: false,
          aborted: false,
        };
      }
      throw err;
    }
    return {
      removed: true,
      freedBytes: size,
      skippedSymlink: false,
      aborted: false,
    };
  }

  let freedBytes = 0;
  let skippedSymlink = false;
  let aborted = false;
  const childNames: string[] = [];
  let dir;
  try {
    dir = await opendir(targetPath, { bufferSize: 128 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        removed: false,
        freedBytes: 0,
        skippedSymlink: false,
        aborted: false,
      };
    }
    throw err;
  }
  try {
    for await (const entry of dir) {
      childNames.push(entry.name);
    }
  } finally {
    await dir.close().catch(() => {});
  }
  for (const name of childNames) {
    if (shouldContinue && !shouldContinue()) {
      aborted = true;
      break;
    }
    const child = await removeTreeNoFollowCounted(
      path.join(targetPath, name),
      depth + 1,
      options,
    );
    freedBytes += child.freedBytes;
    if (child.skippedSymlink) {
      skippedSymlink = true;
    }
    if (child.aborted) {
      aborted = true;
      break;
    }
  }
  if (skippedSymlink || aborted) {
    return { removed: false, freedBytes, skippedSymlink, aborted };
  }
  if (shouldContinue && !shouldContinue()) {
    return { removed: false, freedBytes, skippedSymlink: false, aborted: true };
  }
  try {
    await rmdir(targetPath);
    return { removed: true, freedBytes, skippedSymlink: false, aborted: false };
  } catch (err) {
    // P2-1: ENOENT during rmdir is idempotent and MUST NOT increment removed count.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        removed: false,
        freedBytes,
        skippedSymlink: false,
        aborted: false,
      };
    }
    throw err;
  }
}

export class UpdaterModule implements Module {
  readonly name = "Updater";
  readonly dependsOn = ["Config", "ComputerDaemon"];
  readonly #options: UpdaterOptions;
  #ctx: ModuleContext | undefined;
  #state: UpdateState = { kind: "idle" };
  // The unpacked app bundle (macOS), unpacked portable folder (Windows
  // archive), or downloaded setup program (Windows fallback).
  #staged: StagedUpdate | undefined;
  // Verified signed Windows archive preserved across an external apply failure
  // so clicking Try Again reuses it with 0 bytes re-downloaded once the signed
  // manifest confirms the same version and sha256.
  #retainedFailedWindowsStage: RetainedWindowsStage | undefined;
  // Promoted app-<version> directory preserved across startup GC when
  // current.json write or relaunch failed and rollback could not move it back.
  #rollbackProtectedWindowsDir: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #cleanupTimer: NodeJS.Timeout | undefined;
  #cleanupOnce: Promise<void> | undefined;
  #cleanupRunning = false;
  #deferredReplacedCleanup = false;
  #deferredWindowsVersionedCleanup = false;
  #restorePromise: Promise<void> | undefined;
  #checking: Promise<void> | undefined;
  #retiringCheck: Promise<void> | undefined;
  #activeCheckBackground = false;
  #activeCheckForceDownload = false;
  #activeCheckDeferredForAutoDownload = false;
  #manualPromotionSeq = 0;
  #checkAbort: AbortController | undefined;
  #activeCheckAbort: AbortController | undefined;
  #activePartFile:
    | { readonly path: string; readonly runId: number }
    | undefined;
  readonly #partPathOwners = new Map<string, number>();
  #checkRunId = 0;
  #lastKnownVersion: string | undefined;
  #prepareAbort: AbortController | undefined;
  #downloadProgress: ShellDownloadProgress | undefined;
  #lastProgressPercent = -1;
  #generation = 0;
  #sourceGeneration = 0;
  #stopped = false;
  #consecutiveCheckFailures = 0;
  #lastCheckFailure: string | undefined;
  #escalatedCheckFailure: string | undefined;
  #suppressedCheckFailures = 0;
  #lastCheckedAt: string | undefined;
  #lastSucceededAt: string | undefined;
  #lastCheckedChannel: DesktopReleaseChannel | undefined;
  #lastManifestUrl: string | undefined;
  #lastErrorCategory: UpdateCheckErrorCategory | undefined;
  #lastErrorHost: string | undefined;
  #lastHttpStatus: number | undefined;
  #allowPreserveStaged = true;
  #preservedStaged = false;
  readonly #activePaths = new Set<string>();
  readonly #announced = new Set<string>();
  readonly #autoInstallDismissedVersions = new Set<string>();
  readonly #unsubscribe: (() => void)[] = [];
  readonly #waitOffs: (() => void)[] = [];
  #idleDebounceTimer: NodeJS.Timeout | undefined;
  #drainFenceTimer: NodeJS.Timeout | undefined;
  #drainFenceArmed = false;
  #waitingSource: "auto" | "manual" | undefined;
  #waitingSurvivesActiveWork = false;
  #cooldownTimer: NodeJS.Timeout | undefined;
  #rollingBack: Promise<DesktopRollbackResult> | undefined;

  constructor(options: UpdaterOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopped = false;
    this.#activeCheckAbort?.abort();
    this.#activeCheckAbort = undefined;
    this.#activePartFile = undefined;
    this.#partPathOwners.clear();
    this.#retiringCheck = undefined;
    this.#checkRunId += 1;
    this.#sourceGeneration += 1;
    this.#checkAbort?.abort();
    this.#checkAbort = new AbortController();
    const generation = ++this.#generation;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    clearTimeout(this.#cooldownTimer);
    this.#cooldownTimer = undefined;
    this.#allowPreserveStaged = true;
    this.#preservedStaged = false;
    this.#clearWaitState();
    this.#checking = undefined;
    this.#activeCheckBackground = false;
    this.#activeCheckForceDownload = false;
    this.#activeCheckDeferredForAutoDownload = false;
    this.#downloadProgress = undefined;
    this.#lastProgressPercent = -1;
    if (this.#state.kind === "checking" || this.#state.kind === "downloading") {
      this.#state = this.#staged
        ? { kind: "ready", version: this.#staged.version }
        : { kind: "idle" };
    }
    if (!this.#cleanupRunning) this.#cleanupOnce = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#recordPostRestartRecovery(ctx);
    if (!this.#options.install) return;
    if (
      this.#options.platform === "win32" &&
      this.#options.install.kind === "windows-setup" &&
      this.#options.install.installDir
    ) {
      const consumed = await consumeWindowsApplyFailureReceipt({
        currentVersion: this.#options.version,
        downloadDirectory: this.#options.downloadDirectory,
        installDir: this.#options.install.installDir,
        platform: this.#options.platform,
        log: ctx.log,
      });
      if (this.#generation !== generation) return;
      if (consumed) {
        this.#retainedFailedWindowsStage = consumed.retainedArchive;
        this.#rollbackProtectedWindowsDir = consumed.rollbackProtectedDir;
        this.#staged = undefined;
        await this.#clearStagedMetadata();
        if (this.#generation !== generation) return;
        this.#setState(consumed.failedState);
      }
    }
    if (!this.#staged && this.#state.kind === "idle") {
      const restore = this.#restoreStaged(generation);
      this.#restorePromise = restore;
      try {
        await restore;
      } finally {
        if (this.#restorePromise === restore) this.#restorePromise = undefined;
      }
      if (this.#generation !== generation) return;
    }
    const fallbackDelay = Math.max(
      0,
      this.#options.cleanupDelayMs ?? CLEANUP_DELAY_MS,
    );
    this.#scheduleCleanup(generation, fallbackDelay);
    this.#unsubscribe.push(
      ctx.bus.on("release.committed", () => {
        if (this.#generation !== generation) return;
        this.clearFailure({ force: true, clearRetainedStage: true });
      }),
      ctx.bus.on("local-server.busy", (busy) => {
        if (this.#generation !== generation || this.#cleanupOnce) return;
        if (busy) {
          clearTimeout(this.#cleanupTimer);
          this.#cleanupTimer = undefined;
          return;
        }
        this.#scheduleCleanup(
          generation,
          Math.min(POST_BUSY_CLEANUP_DELAY_MS, fallbackDelay),
        );
      }),
    );
    const baseDelay = this.#options.checkDelayMs ?? CHECK_DELAY_MS;
    const remainingCooldown = this.#remainingCooldownMs();
    const initialDelay = Math.max(baseDelay, remainingCooldown);
    if (remainingCooldown > baseDelay) {
      const last = ctx.config.get().lastUpdateInstall;
      ctx.log.info("update.check_deferred_cooldown", {
        ...(last ? { last_version: last.version } : {}),
        remaining_ms: remainingCooldown,
        delay_ms: initialDelay,
        cooldown_ms: this.#cooldownMs(),
      });
    }
    if (isAutoCheckUpdatesEnabled(ctx.config.get())) {
      this.#scheduleNextCheck(generation, initialDelay);
    }
  }

  #effectiveCheckIntervalMs(): number {
    if (this.#options.checkIntervalMs !== undefined) {
      return this.#options.checkIntervalMs;
    }
    return this.#ctx
      ? configuredUpdateCheckIntervalMs(this.#ctx.config.get())
      : CHECK_INTERVAL_MS;
  }

  #scheduleNextCheck(generation: number, delay: number): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (
      this.#stopped ||
      this.#generation !== generation ||
      !this.#options.install ||
      !this.#ctx ||
      !isAutoCheckUpdatesEnabled(this.#ctx.config.get())
    ) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#generation !== generation || this.#stopped) return;
      if (!this.#ctx || !isAutoCheckUpdatesEnabled(this.#ctx.config.get())) {
        return;
      }
      void this.#runScheduledCheck(generation).finally(() => {
        if (this.#generation !== generation || this.#stopped) return;
        this.#scheduleNextCheck(
          generation,
          this.#consecutiveCheckFailures > 0
            ? this.#nextRetryDelayMs()
            : this.#effectiveCheckIntervalMs(),
        );
      });
    }, delay);
    this.#timer.unref?.();
  }

  async #runScheduledCheck(generation: number): Promise<void> {
    if (this.#options.isManagedByBundleUpdater) {
      const managed = await Promise.resolve(
        this.#options.isManagedByBundleUpdater(),
      ).catch(() => false);
      if (this.#generation !== generation || this.#stopped || managed) return;
    }
    await this.#runCheck(true, false);
  }

  // Stops timers, background downloads, and runtime.activity listeners at the
  // start of `before-quit` so tasks finishing during shutdown cannot race
  // `applyWaitingOnQuit()` by triggering an automatic restart-install.
  prepareQuit(): void {
    this.#generation += 1;
    this.#sourceGeneration += 1;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    clearTimeout(this.#cooldownTimer);
    this.#cooldownTimer = undefined;
    this.#activeCheckAbort?.abort();
    this.#activeCheckAbort = undefined;
    this.#activePartFile = undefined;
    this.#partPathOwners.clear();
    this.#retiringCheck = undefined;
    this.#checkRunId += 1;
    this.#checkAbort?.abort();
    this.#checkAbort = undefined;
    this.#downloadProgress = undefined;
    this.#lastProgressPercent = -1;
    this.#prepareAbort?.abort();
    this.#prepareAbort = undefined;
    this.#checking = undefined;
    this.#activeCheckBackground = false;
    this.#activeCheckForceDownload = false;
    this.#activeCheckDeferredForAutoDownload = false;
    this.#clearWaitState();
    for (const off of this.#unsubscribe.splice(0)) off();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.prepareQuit();
  }

  #isAutoInstallEnabled(): boolean {
    if (!this.#ctx) return true;
    return isAutoInstallUpdatesWhenIdle(this.#ctx.config.get());
  }

  #idleDebounceMs(): number {
    const raw = this.#options.idleDebounceMs;
    return raw !== undefined && Number.isFinite(raw)
      ? Math.max(0, raw)
      : DEFAULT_IDLE_INSTALL_DEBOUNCE_MS;
  }

  #clearIdleDebounceTimer(): void {
    clearTimeout(this.#idleDebounceTimer);
    this.#idleDebounceTimer = undefined;
  }

  #drainFenceAfterMs(): number {
    const raw = this.#options.drainFenceAfterMs;
    return raw !== undefined && Number.isFinite(raw)
      ? Math.max(0, raw)
      : DEFAULT_DRAIN_FENCE_AFTER_MS;
  }

  #clearDrainFenceTimer(): void {
    clearTimeout(this.#drainFenceTimer);
    this.#drainFenceTimer = undefined;
  }

  #armDrainFence(
    version: string,
    trigger: "manual" | "idle_window" | "wait_timeout",
  ): void {
    if (
      this.#stopped ||
      !this.#options.enterUpdateDrain ||
      this.#drainFenceArmed
    ) {
      return;
    }
    if (this.#waitingSource === "auto" && this.#remainingCooldownMs() > 0) {
      return;
    }
    this.#clearDrainFenceTimer();
    this.#drainFenceArmed = true;
    this.#options.enterUpdateDrain("update_install");
    this.#ctx?.log.info("update.drain_fence_armed", { version, trigger });
  }

  #releaseDrainFence(): void {
    this.#clearDrainFenceTimer();
    if (!this.#drainFenceArmed) return;
    this.#drainFenceArmed = false;
    this.#options.exitUpdateDrain?.();
    this.#ctx?.log.info("update.drain_fence_released");
  }

  #scheduleDrainFence(version: string): void {
    this.#clearDrainFenceTimer();
    if (
      this.#stopped ||
      !this.#ctx ||
      !this.#options.enterUpdateDrain ||
      this.#drainFenceArmed
    ) {
      return;
    }
    const isManual = this.#waitingSource === "manual";
    const delayMs = isManual
      ? 0
      : Math.max(this.#drainFenceAfterMs(), this.#remainingCooldownMs());
    if (delayMs === 0) {
      this.#armDrainFence(version, isManual ? "manual" : "wait_timeout");
      return;
    }
    const generation = this.#generation;
    this.#drainFenceTimer = setTimeout(() => {
      this.#drainFenceTimer = undefined;
      if (
        this.#stopped ||
        !this.#ctx ||
        this.#generation !== generation ||
        this.#state.kind !== "waiting" ||
        this.#state.version !== version
      ) {
        return;
      }
      if (this.#waitingSource === "auto" && this.#remainingCooldownMs() > 0) {
        this.#scheduleDrainFence(version);
        return;
      }
      this.#armDrainFence(version, "wait_timeout");
    }, delayMs);
    this.#drainFenceTimer.unref?.();
  }

  #activeWorkCount(runtime: ComputerDaemonModule): number {
    const modelInvokes =
      typeof runtime.modelInvokes === "function" ? runtime.modelInvokes() : 0;
    return runtime.running() + modelInvokes;
  }

  #clearWaitListener(): void {
    clearTimeout(this.#cooldownTimer);
    this.#cooldownTimer = undefined;
    for (const off of this.#waitOffs.splice(0)) {
      off();
      const index = this.#unsubscribe.indexOf(off);
      if (index >= 0) this.#unsubscribe.splice(index, 1);
    }
  }

  #clearWaitState(options?: { readonly keepDrainFence?: boolean }): void {
    this.#clearWaitListener();
    this.#clearIdleDebounceTimer();
    this.#clearDrainFenceTimer();
    if (!options?.keepDrainFence) {
      this.#releaseDrainFence();
    }
    this.#waitingSource = undefined;
    this.#waitingSurvivesActiveWork = false;
  }

  async #assessShellRestartSurvival(
    version: string,
  ): Promise<ShellRestartSurvivalAssessment> {
    if (!this.#options.canSurviveShellRestart) {
      return { eligible: false, reason: "platform_unsupported" };
    }
    const staged = this.#staged;
    if (staged && staged.version === version && staged.requiresCleanRestart) {
      return { eligible: false, reason: "breaking_update" };
    }
    const compat =
      staged && staged.version === version
        ? {
            ...(staged.requiresCleanRestart !== undefined
              ? { requiresCleanRestart: staged.requiresCleanRestart }
              : {}),
            ...(staged.minCompatibleBridgeProtocol !== undefined
              ? {
                  minCompatibleBridgeProtocol:
                    staged.minCompatibleBridgeProtocol,
                }
              : {}),
            ...(staged.minCompatibleBackendVersion !== undefined
              ? {
                  minCompatibleBackendVersion:
                    staged.minCompatibleBackendVersion,
                }
              : {}),
          }
        : {};
    try {
      return await Promise.resolve(
        this.#options.canSurviveShellRestart({
          targetVersion: version,
          ...compat,
        }),
      );
    } catch {
      return { eligible: false, reason: "incompatible_protocol" };
    }
  }

  #scheduleIdleInstall(
    version: string,
    delayOverrideMs?: number,
    options?: { readonly surviveActiveWork?: boolean },
  ): void {
    this.#clearIdleDebounceTimer();
    if (this.#stopped || !this.#ctx) return;
    const surviveActiveWork =
      options?.surviveActiveWork ?? this.#waitingSurvivesActiveWork;
    if (
      !surviveActiveWork &&
      delayOverrideMs === undefined &&
      (this.#waitingSource === "manual" || this.#remainingCooldownMs() === 0)
    ) {
      this.#armDrainFence(version, "idle_window");
    }
    const generation = this.#generation;
    const delayMs = delayOverrideMs ?? this.#idleDebounceMs();
    this.#idleDebounceTimer = setTimeout(() => {
      this.#idleDebounceTimer = undefined;
      void this.#tryFinishIdleWait(generation, version, surviveActiveWork);
    }, delayMs);
    this.#idleDebounceTimer.unref?.();
  }

  async #tryFinishIdleWait(
    generation: number,
    version: string,
    surviveActiveWork = false,
  ): Promise<void> {
    if (
      this.#stopped ||
      !this.#ctx ||
      this.#generation !== generation ||
      this.#state.kind !== "waiting" ||
      this.#state.version !== version
    ) {
      return;
    }
    if (this.#waitingSource === "auto" && !this.#isAutoInstallEnabled()) {
      this.#clearWaitState();
      this.#setState({ kind: "ready", version });
      return;
    }
    const runtime = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
    if (this.#activeWorkCount(runtime) > 0 && !surviveActiveWork) return;
    if (this.#options.isVoiceIdle) {
      const voiceIdle = await Promise.resolve(this.#options.isVoiceIdle())
        .then(Boolean)
        .catch(() => false);
      if (
        this.#stopped ||
        !this.#ctx ||
        this.#generation !== generation ||
        this.#state.kind !== "waiting" ||
        this.#state.version !== version
      ) {
        return;
      }
      if (this.#waitingSource === "auto" && !this.#isAutoInstallEnabled()) {
        this.#clearWaitState();
        this.#setState({ kind: "ready", version });
        return;
      }
      if (!surviveActiveWork && this.#activeWorkCount(runtime) > 0) return;
      if (!voiceIdle) {
        this.#scheduleIdleInstall(
          version,
          Math.max(this.#idleDebounceMs(), VOICE_RECHECK_MIN_MS),
          { surviveActiveWork },
        );
        return;
      }
    }
    if (this.#waitingSource === "auto") {
      const remainingCooldownMs = this.#remainingCooldownMs();
      if (remainingCooldownMs > 0) {
        const last = this.#ctx.config.get().lastUpdateInstall;
        this.#ctx.log.info("update.install_deferred_cooldown", {
          version,
          ...(last ? { last_version: last.version } : {}),
          remaining_ms: remainingCooldownMs,
          cooldown_ms: this.#cooldownMs(),
          running: runtime.running(),
          forced: false,
        });
        this.#scheduleIdleInstall(version, remainingCooldownMs, {
          surviveActiveWork,
        });
        return;
      }
    }
    // Re-evaluate shell-restart survival after voice/cooldown checks right
    // before installing so a loopback runtime proxy opened during the wait
    // window still fails closed instead of breaking active runs.
    let canSurvive = false;
    if (this.#activeWorkCount(runtime) > 0) {
      if (!surviveActiveWork) return;
      const assessment = await this.#assessShellRestartSurvival(version);
      if (
        this.#stopped ||
        !this.#ctx ||
        this.#generation !== generation ||
        this.#state.kind !== "waiting" ||
        this.#state.version !== version
      ) {
        return;
      }
      if (this.#waitingSource === "auto" && !this.#isAutoInstallEnabled()) {
        this.#clearWaitState();
        this.#setState({ kind: "ready", version });
        return;
      }
      if (!assessment.eligible) {
        this.#waitingSurvivesActiveWork = false;
        if (this.#activeWorkCount(runtime) > 0) {
          this.#ctx.log.info("update.shell_survival_deferred", {
            version,
            waiting_reason: assessment.reason,
            running: runtime.running(),
            model_invokes:
              typeof runtime.modelInvokes === "function"
                ? runtime.modelInvokes()
                : 0,
          });
          this.#setState({
            kind: "waiting",
            version,
            waitingReason: assessment.reason,
          });
          this.#scheduleDrainFence(version);
          return;
        }
      } else {
        canSurvive = true;
      }
    }
    await this.#executeInstall(version, false, {
      surviveActiveWork: canSurvive && this.#activeWorkCount(runtime) > 0,
      source: this.#waitingSource ?? "auto",
    });
  }

  #enterWaiting(
    version: string,
    source: "auto" | "manual",
    waitingReason?: DesktopUpdateWaitingReason,
    options?: { readonly surviveActiveWork?: boolean },
  ): void {
    if (this.#stopped || !this.#ctx) return;
    this.#prepareAbort?.abort();
    this.#clearWaitListener();
    this.#clearIdleDebounceTimer();
    this.#waitingSource = source;
    const surviveActiveWork = options?.surviveActiveWork === true;
    this.#waitingSurvivesActiveWork = surviveActiveWork;
    const effectiveWaitingReason =
      waitingReason && waitingReason !== "active_tasks"
        ? waitingReason
        : undefined;
    if (
      this.#state.kind !== "waiting" ||
      this.#state.version !== version ||
      this.#state.waitingReason !== effectiveWaitingReason
    ) {
      this.#setState({
        kind: "waiting",
        version,
        ...(effectiveWaitingReason
          ? { waitingReason: effectiveWaitingReason }
          : {}),
      });
    }
    const onActivity = (): void => {
      if (
        this.#stopped ||
        !this.#ctx ||
        this.#state.kind !== "waiting" ||
        this.#state.version !== version
      ) {
        return;
      }
      const runtime = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
      if (
        !this.#waitingSurvivesActiveWork &&
        this.#activeWorkCount(runtime) > 0
      ) {
        this.#clearIdleDebounceTimer();
        return;
      }
      this.#scheduleIdleInstall(version, undefined, {
        surviveActiveWork: this.#waitingSurvivesActiveWork,
      });
    };
    const offActivity = this.#ctx.bus.on("runtime.activity", onActivity);
    const offModelActivity = this.#ctx.bus.on(
      "runtime.model_activity",
      onActivity,
    );
    this.#waitOffs.push(offActivity, offModelActivity);
    this.#unsubscribe.push(offActivity, offModelActivity);
    const runtime = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
    if (surviveActiveWork || this.#activeWorkCount(runtime) === 0) {
      this.#scheduleIdleInstall(version, undefined, { surviveActiveWork });
    }
    if (!surviveActiveWork) {
      this.#scheduleDrainFence(version);
    }
  }

  // Cancels a deferred "waiting for tasks" update and returns to "ready" so
  // the user can choose to update later or force-install immediately.
  cancelWait(): void {
    if (this.#stopped || this.#state.kind !== "waiting") return;
    const version = this.#state.version;
    this.#autoInstallDismissedVersions.add(version);
    this.#clearWaitState();
    this.#setState({ kind: "ready", version });
  }

  // Reacts live when the user toggles `autoInstallUpdatesWhenIdle` in Settings.
  onAutoInstallPreferenceChanged(enabled: boolean): void {
    if (this.#stopped || !this.#ctx) return;
    if (enabled) {
      this.#autoInstallDismissedVersions.clear();
      if (this.#state.kind === "ready") {
        void this.#enterAutoInstallWaiting(
          this.#state.version,
          this.#generation,
        );
      }
      return;
    }
    if (this.#state.kind === "waiting" && this.#waitingSource === "auto") {
      const version = this.#state.version;
      this.#clearWaitState();
      this.#setState({ kind: "ready", version });
    }
  }

  async #enterAutoInstallWaiting(
    version: string,
    generation: number,
  ): Promise<void> {
    if (
      this.#stopped ||
      !this.#ctx ||
      this.#generation !== generation ||
      this.#state.kind !== "ready" ||
      this.#state.version !== version
    ) {
      return;
    }
    const runtime = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
    const activeWork = this.#activeWorkCount(runtime);
    const survival =
      activeWork > 0 && this.#options.canSurviveShellRestart
        ? await this.#assessShellRestartSurvival(version)
        : {
            eligible: false as const,
            reason: "platform_unsupported" as const,
          };
    if (
      this.#stopped ||
      !this.#ctx ||
      this.#generation !== generation ||
      this.#state.kind !== "ready" ||
      this.#state.version !== version
    ) {
      return;
    }
    const surviveAuto = activeWork > 0 && survival.eligible;
    const waitingReason: DesktopUpdateWaitingReason | undefined =
      activeWork > 0 &&
      !survival.eligible &&
      this.#options.canSurviveShellRestart
        ? survival.reason
        : undefined;
    this.#ctx.log.info("update.auto_install_waiting", {
      version,
      running: runtime.running(),
      model_invokes:
        typeof runtime.modelInvokes === "function" ? runtime.modelInvokes() : 0,
      debounce_ms: this.#idleDebounceMs(),
      ...(surviveAuto ? { survive_active_work: true } : {}),
      ...(waitingReason ? { waiting_reason: waitingReason } : {}),
    });
    this.#enterWaiting(version, "auto", waitingReason, {
      surviveActiveWork: surviveAuto,
    });
  }

  #isPartOwnedByRun(partFile: string, runId: number): boolean {
    const normalized = this.#normalizeCleanupPath(partFile);
    return this.#partPathOwners.get(normalized) === runId;
  }

  #retireInFlightCheck(
    pending: Promise<void> | undefined,
    activePart: { readonly path: string; readonly runId: number } | undefined,
    resetRunId: number,
  ): Promise<void> {
    const previousRetiring = this.#retiringCheck;
    const retireTask = (async (): Promise<void> => {
      if (previousRetiring) {
        await previousRetiring.catch(() => undefined);
      }
      if (pending) {
        await pending.catch(() => undefined);
      }
      if (activePart) {
        const normalized = this.#normalizeCleanupPath(activePart.path);
        const currentOwner = this.#partPathOwners.get(normalized);
        const activeMatches =
          this.#activePartFile !== undefined &&
          this.#normalizeCleanupPath(this.#activePartFile.path) === normalized;
        if (
          this.#checkRunId === resetRunId &&
          !activeMatches &&
          (currentOwner === undefined || currentOwner === activePart.runId)
        ) {
          await rm(activePart.path, this.#rmOptions()).catch(() => undefined);
        }
      }
    })().finally(() => {
      if (this.#retiringCheck === retireTask) {
        this.#retiringCheck = undefined;
      }
    });
    this.#retiringCheck = retireTask;
    return retireTask;
  }

  // Cancels an active update check or download, deletes its partial download
  // file, and returns to "idle". Idempotent when no check/download is active.
  async cancelDownload(): Promise<void> {
    if (this.#stopped) return;
    if (this.#state.kind !== "downloading" && this.#state.kind !== "checking") {
      return;
    }
    const canceledRunId = ++this.#checkRunId;
    const activePart = this.#activePartFile;
    const activeAbort = this.#activeCheckAbort;
    const pending = this.#checking;
    this.#activePartFile = undefined;
    this.#activeCheckAbort = undefined;
    this.#checking = undefined;
    this.#activeCheckBackground = false;
    this.#activeCheckForceDownload = false;
    this.#activeCheckDeferredForAutoDownload = false;
    activeAbort?.abort(new DownloadCanceledError());
    this.#prepareAbort?.abort();
    this.#setState({ kind: "idle" });
    await this.#retireInFlightCheck(pending, activePart, canceledRunId);
  }

  // Reacts live when the user updates channel, auto-check, interval, download,
  // feed, mirror, or idle-install preferences in Settings › About.
  onUpdatePreferencesChanged(
    options: {
      readonly recheck?: boolean;
      readonly resetPending?: boolean;
    } = {},
  ): void {
    if (this.#stopped || !this.#ctx) return;
    const cfg = this.#ctx.config.get();
    this.onAutoInstallPreferenceChanged(isAutoInstallUpdatesWhenIdle(cfg));
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (isAutoCheckUpdatesEnabled(cfg) && this.#options.install) {
      this.#scheduleNextCheck(
        this.#generation,
        this.#effectiveCheckIntervalMs(),
      );
    }
    if (options.resetPending) {
      this.#sourceGeneration += 1;
    }
    if (options.resetPending && this.#state.kind !== "installing") {
      const current = this.#state;
      const hasInFlightCheck = Boolean(
        this.#checking ||
        this.#activeCheckAbort ||
        this.#prepareAbort ||
        current.kind === "checking" ||
        current.kind === "downloading",
      );
      if (
        hasInFlightCheck ||
        current.kind === "available" ||
        current.kind === "failed" ||
        current.kind === "ready" ||
        current.kind === "waiting"
      ) {
        const resetRunId = ++this.#checkRunId;
        const activePart = this.#activePartFile;
        const activeAbort = this.#activeCheckAbort;
        const pending = this.#checking;
        this.#activePartFile = undefined;
        this.#activeCheckAbort = undefined;
        this.#checking = undefined;
        this.#activeCheckBackground = false;
        this.#activeCheckForceDownload = false;
        this.#activeCheckDeferredForAutoDownload = false;
        this.#clearWaitState();
        const hadStaged = this.#staged !== undefined;
        this.#staged = undefined;
        if (hadStaged) void this.#clearStagedMetadata();
        this.#announced.clear();
        activeAbort?.abort(new DownloadCanceledError());
        this.#prepareAbort?.abort();
        this.#setState({ kind: "idle" });
        if (pending || activePart) {
          void this.#retireInFlightCheck(pending, activePart, resetRunId);
        }
        if (options.recheck && this.#options.install) {
          void this.check();
        }
        return;
      }
    }
    if (options.recheck && this.#options.install) {
      void this.check();
    }
  }

  diagnostics(): UpdaterDiagnostics {
    return {
      ...(this.#lastCheckedAt ? { lastCheckedAt: this.#lastCheckedAt } : {}),
      ...(this.#lastSucceededAt
        ? { lastSucceededAt: this.#lastSucceededAt }
        : {}),
      ...(this.#lastCheckedChannel
        ? { lastChannel: this.#lastCheckedChannel }
        : {}),
      ...(this.#lastManifestUrl
        ? { lastManifestUrl: this.#lastManifestUrl }
        : {}),
      consecutiveFailures: this.#consecutiveCheckFailures,
      suppressedFailures: this.#suppressedCheckFailures,
      escalated: this.#escalatedCheckFailure !== undefined,
      ...(this.#lastCheckFailure ? { lastError: this.#lastCheckFailure } : {}),
      ...(this.#lastErrorCategory
        ? { lastErrorCategory: this.#lastErrorCategory }
        : {}),
      ...(this.#lastErrorHost ? { lastErrorHost: this.#lastErrorHost } : {}),
      ...(this.#lastHttpStatus !== undefined
        ? { lastHttpStatus: this.#lastHttpStatus }
        : {}),
    };
  }

  state(): UpdateState {
    return this.#state;
  }

  sourceGeneration(): number {
    return this.#sourceGeneration;
  }

  retainedFailedWindowsVersion(): string | undefined {
    return this.#retainedFailedWindowsStage?.version;
  }

  lastCheckFailed(): boolean {
    return this.#consecutiveCheckFailures > 0;
  }

  /**
   * Promotes an already in-flight background check to manual so a caller that
   * joined after delegation started surfaces check failures instead of staying
   * silent.
   */
  promoteActiveCheck(): void {
    this.#manualPromotionSeq += 1;
    if (this.#checking && this.#activeCheckBackground) {
      this.#activeCheckBackground = false;
    }
  }

  waitingApplyVersionOnQuit(): string | undefined {
    return waitingApplyVersionForStaged(this.#state.kind, this.#staged);
  }

  applyWaitingOnQuit(
    options: { readonly relaunch?: boolean } = {},
  ): Promise<QuitApplyResult> {
    return applyWaitingStagedUpdateOnQuit({
      stateKind: this.#state.kind,
      staged: this.#staged,
      ...(options.relaunch !== undefined ? { relaunch: options.relaunch } : {}),
      applyMacBundle: () => this.#swap(),
      applyWindowsArchive: (opts) => this.#runWindowsArchiveApply(opts),
      getCurrentStaged: () => this.#staged,
      setState: (next) => {
        this.#state = next;
      },
      ...(this.#ctx?.log ? { log: this.#ctx.log } : {}),
    });
  }

  canSelfUpdate(): boolean {
    return (
      this.#options.install?.kind === "app-bundle" ||
      this.#options.install?.kind === "windows-setup"
    );
  }

  downloadProgress(): ShellDownloadProgress | undefined {
    return this.#downloadProgress;
  }

  // Fetches and verifies the manifest, then downloads a newer package (unless
  // automatic downloads are turned off, in which case it stays available until
  // `download()` is invoked). Only one check runs at a time. When an update is
  // already staged (`ready`), a background re-check still inspects the feed so
  // users who delay restarting jump straight to the newest release without
  // losing the staged build.
  check(options?: { readonly background?: boolean }): Promise<void> {
    return this.#runCheck(options?.background ?? false, false);
  }

  // Explicitly downloads and stages an available update (used when automatic
  // background downloads are disabled).
  download(): Promise<void> {
    return this.#runCheck(false, true);
  }

  // Downloads and stages (or marks available for download-only installs) a
  // full Shell package directly from a verified Schema 3 `app-manifest.json`
  // `shell` block when `BundleUpdaterModule` decides a Shell upgrade is needed.
  async applyVerifiedShell(
    shell: NonNullable<AppManifestV3["shell"]>,
    options: {
      readonly releaseNotesUrl?: string;
      readonly background?: boolean;
      readonly sourceGeneration?: number;
      readonly signal?: AbortSignal;
      readonly signedManifest?: SignedStagedManifest;
    } = {},
  ): Promise<void> {
    if (!this.#options.install) return;
    const generation = this.#generation;
    const expectedSourceGeneration =
      options.sourceGeneration ?? this.#sourceGeneration;
    const isStaleDelegation = (): boolean =>
      this.#stopped ||
      this.#generation !== generation ||
      this.#sourceGeneration !== expectedSourceGeneration ||
      Boolean(options.signal?.aborted);
    if (isStaleDelegation()) return;
    const promotionSeqAtEntry = this.#manualPromotionSeq;
    while (this.#checking) {
      const pending = this.#checking;
      await pending;
      if (isStaleDelegation()) return;
      const current = this.#state;
      if (
        (current.kind === "ready" ||
          current.kind === "waiting" ||
          current.kind === "installing" ||
          current.kind === "available") &&
        compareVersions(current.version, shell.version) >= 0
      ) {
        return;
      }
      if (this.#checking === pending) break;
    }
    if (isStaleDelegation()) return;
    const isBackground =
      (options.background ?? false) &&
      this.#manualPromotionSeq === promotionSeqAtEntry;
    return this.#enqueueCheck(isBackground, false, () => {
      if (isStaleDelegation()) return Promise.resolve();
      return this.#runSingleCheck(
        this.#activeCheckBackground,
        async (scope) => {
          if (isStaleDelegation()) return;
          const { feed, install, mirror } = scope;
          const pkg = shellPackageFor(
            shell,
            this.#options.platform,
            this.#options.arch,
          );
          const archivePkg =
            install.kind === "windows-setup" && install.installDir
              ? shellArchivePackageFor(
                  shell,
                  this.#options.platform,
                  this.#options.arch,
                )
              : undefined;
          const selectedPkg = archivePkg ?? pkg;
          const allowLoopback = allowLoopbackUpdateFeed();
          const downloadUrls: URL[] = [];
          if (selectedPkg) {
            for (const rawUrl of [
              selectedPkg.url,
              ...(selectedPkg.mirrors ?? []),
            ]) {
              const parsed = new URL(rawUrl);
              if (!isAllowedUpdateFeedUrl(parsed, { allowLoopback })) {
                throw new UpdateError("The update package URL must use https");
              }
              downloadUrls.push(applyUpdateMirrorUrl(parsed, mirror));
            }
          }
          await this.#applyResolvedPackage({
            ...scope,
            version: shell.version,
            selectedPkg: selectedPkg
              ? {
                  file: selectedPkg.file,
                  sha256: selectedPkg.sha256,
                  size: selectedPkg.size,
                }
              : undefined,
            useWindowsArchive: Boolean(
              archivePkg &&
              install.kind === "windows-setup" &&
              install.installDir,
            ),
            downloadUrls,
            releasePage: resolveShellReleasePageUrl(
              selectedPkg?.url,
              feed,
              shell.version,
              options.releaseNotesUrl,
            ),
            manifestCompat: {
              ...(shell.requiresCleanRestart !== undefined
                ? { requiresCleanRestart: shell.requiresCleanRestart }
                : {}),
              ...(shell.minCompatibleBridgeProtocol !== undefined
                ? {
                    minCompatibleBridgeProtocol:
                      shell.minCompatibleBridgeProtocol,
                  }
                : {}),
              ...(shell.minCompatibleBackendVersion !== undefined
                ? {
                    minCompatibleBackendVersion:
                      shell.minCompatibleBackendVersion,
                  }
                : {}),
            },
            signedManifest: options.signedManifest,
            forceDownload: false,
          });
        },
      );
    });
  }

  #runCheck(background: boolean, forceDownload = false): Promise<void> {
    return this.#enqueueCheck(background, forceDownload, () =>
      this.#runSingleCheck(this.#activeCheckBackground, async (scope) => {
        const {
          ctx,
          feed,
          channel,
          mirror,
          install,
          signal,
          priorStagedRef,
          keepPriorReady,
          keepPriorAvailable,
          checkStopped,
          setManifestTargetUrl,
        } = scope;
        const feedUrl = new URL(feed);
        if (
          !isAllowedUpdateFeedUrl(feedUrl, {
            allowLoopback: allowLoopbackUpdateFeed(),
          })
        ) {
          throw new UpdateError("The update feed must use https");
        }
        const rawUrls = desktopFeedUrls(feed, channel);
        const urls = {
          manifest: applyUpdateMirrorUrl(rawUrls.manifest, mirror),
          signature: applyUpdateMirrorUrl(rawUrls.signature, mirror),
        };
        setManifestTargetUrl(urls.manifest);
        this.#lastManifestUrl =
          sanitizeDiagnosticUrl(urls.manifest)?.url ?? urls.manifest.toString();
        const [bytes, signature] = await Promise.all([
          this.#get(urls.manifest, MAX_MANIFEST_BYTES, signal),
          this.#get(urls.signature, MAX_SIGNATURE_BYTES, signal),
        ]);
        if (checkStopped()) return;
        // The channel pointer or release was published without a manifest:
        // nothing to offer until one is. Keep an already verified staged update
        // intact so a transient upload gap does not discard a ready restart.
        if (!bytes || !signature) {
          this.#clearCheckFailures();
          this.#lastSucceededAt = new Date(this.#now()).toISOString();
          ctx.log.info("update.no_manifest", { feed, channel });
          if (
            keepPriorReady() &&
            (await this.#stagedExists(priorStagedRef.current!))
          ) {
            return;
          }
          if (this.#activeCheckBackground && keepPriorAvailable()) {
            return;
          }
          if (checkStopped()) return;
          const hadStaged = this.#staged !== undefined;
          this.#staged = undefined;
          if (hadStaged) await this.#clearStagedMetadata();
          if (checkStopped()) return;
          this.#setState({ kind: "idle" });
          return;
        }
        const signatureText = signature.toString("utf8");
        const manifest = verifyManifest(
          bytes,
          signatureText,
          this.#options.publicKey ?? UPDATE_PUBLIC_KEY,
        );
        const signedManifest: SignedStagedManifest = {
          manifestBase64: bytes.toString("base64"),
          signature: signatureText.trim(),
        };
        const { selectedPkg, archivePkg } = selectUpdatePackage(
          manifest,
          install.kind,
          this.#options.platform,
          this.#options.arch,
          install.kind === "windows-setup" && Boolean(install.installDir),
        );
        const manifestCompat: StagedCompatMetadata = {
          ...(manifest.requiresCleanRestart !== undefined
            ? { requiresCleanRestart: manifest.requiresCleanRestart }
            : {}),
          ...(manifest.minCompatibleBridgeProtocol !== undefined
            ? {
                minCompatibleBridgeProtocol:
                  manifest.minCompatibleBridgeProtocol,
              }
            : {}),
          ...(manifest.minCompatibleBackendVersion !== undefined
            ? {
                minCompatibleBackendVersion:
                  manifest.minCompatibleBackendVersion,
              }
            : {}),
        };
        await this.#applyResolvedPackage({
          ...scope,
          version: manifest.version,
          selectedPkg,
          useWindowsArchive: Boolean(
            archivePkg &&
            install.kind === "windows-setup" &&
            install.installDir,
          ),
          downloadUrls: selectedPkg
            ? [
                applyUpdateMirrorUrl(
                  resolvePackageUrl(feed, manifest.version, selectedPkg),
                  mirror,
                ),
              ]
            : [],
          releasePage: releasePageUrl(feed, manifest.version),
          manifestCompat,
          signedManifest,
          forceDownload,
        });
      }),
    );
  }

  #enqueueCheck(
    background: boolean,
    forceDownload: boolean,
    run: () => Promise<void>,
  ): Promise<void> {
    if (!this.#options.install || this.#stopped) return Promise.resolve();
    if (this.#checking) {
      if (!background && this.#activeCheckBackground) {
        this.#activeCheckBackground = false;
      }
      if (forceDownload) {
        this.#activeCheckForceDownload = true;
        if (
          this.#activeCheckAbort &&
          !this.#activeCheckDeferredForAutoDownload &&
          ((this.#state.kind === "available" && this.#state.downloadPending) ||
            this.#state.kind === "failed")
        ) {
          this.#setState({ kind: "checking" });
        }
      }
      return this.#checking;
    }
    const generation = this.#generation;
    const runRef: { pending?: Promise<void> } = {};
    const runAfterRestore = async (): Promise<void> => {
      if (this.#restorePromise) {
        await this.#restorePromise;
        if (
          this.#generation !== generation ||
          this.#stopped ||
          this.#checking !== runRef.pending
        ) {
          return;
        }
      }
      while (this.#retiringCheck) {
        const retiring = this.#retiringCheck;
        await retiring;
        if (
          this.#generation !== generation ||
          this.#stopped ||
          this.#checking !== runRef.pending
        ) {
          return;
        }
        if (this.#retiringCheck === retiring) break;
      }
      const state = this.#state;
      const settled =
        state.kind === "idle" ||
        state.kind === "failed" ||
        state.kind === "available" ||
        state.kind === "ready";
      if (!settled) return;
      await run();
      // If an explicit download() joined after this check already took the
      // autoDownloadUpdates=false deferred return (e.g. in a microtask between
      // return and slot release), honor the explicit download immediately
      // before releasing the single-flight check slot. Bound re-entries
      // explicitly to guarantee termination.
      const maxDeferredPromotions = 2;
      let deferredPromotions = 0;
      while (
        deferredPromotions < maxDeferredPromotions &&
        this.#activeCheckForceDownload &&
        this.#activeCheckDeferredForAutoDownload &&
        this.#generation === generation &&
        !this.#stopped &&
        this.#checking === runRef.pending
      ) {
        deferredPromotions += 1;
        this.#activeCheckBackground = false;
        this.#activeCheckDeferredForAutoDownload = false;
        await run();
      }
    };
    const state = this.#state;
    const settled =
      state.kind === "idle" ||
      state.kind === "failed" ||
      state.kind === "available" ||
      state.kind === "ready";
    if (!this.#restorePromise && !this.#retiringCheck && !settled) {
      return Promise.resolve();
    }
    this.#activeCheckBackground = background;
    this.#activeCheckForceDownload = forceDownload;
    this.#activeCheckDeferredForAutoDownload = false;
    const pending = runAfterRestore().finally(() => {
      if (this.#checking === pending) {
        this.#checking = undefined;
        this.#activeCheckBackground = false;
        this.#activeCheckForceDownload = false;
        this.#activeCheckDeferredForAutoDownload = false;
      }
    });
    runRef.pending = pending;
    this.#checking = pending;
    return pending;
  }

  // Clears a prior Shell failure once a coordinated V2 check succeeds with a
  // compatible manifest or a newer 2+1 bundle commits. Background polls clear
  // only check or transient network/server failures so non-transient install
  // failures (locked/disk_full/permission/unknown) stay surfaced; manual checks
  // (`force: true`) clear the failed UI banner without discarding a retained
  // signed Windows archive so a subsequent Shell retry can still reuse it with
  // 0 bytes re-downloaded. Pass `clearRetainedStage: true` only on terminal
  // states (such as `release.committed`) where the old retained archive is no
  // longer needed.
  clearFailure(options?: {
    readonly force?: boolean;
    readonly clearRetainedStage?: boolean;
  }): void {
    if (options?.clearRetainedStage) {
      this.#retainedFailedWindowsStage = undefined;
    }
    if (this.#state.kind !== "failed") return;
    if (!options?.force && !isSuppressibleShellUpdateFailure(this.#state)) {
      return;
    }
    this.#clearCheckFailures();
    this.#setState({ kind: "idle" });
  }

  // Opens the Shell download page for `minShellVersion` (or the active / last
  // known update version, falling back to `<feed>/latest`) after validating the
  // version and feed URL.
  async openDownloadPage(minShellVersion?: string): Promise<void> {
    if (minShellVersion !== undefined && !isValidVersion(minShellVersion)) {
      throw new UpdateError("Invalid minimum shell version");
    }
    const resolvedVersion =
      minShellVersion ?? this.#currentDownloadPageVersion();
    const feed =
      configuredUpdateFeedUrl(this.#ctx?.config.get() ?? {}) ??
      DEFAULT_FEED_URL;
    const feedBase = feed.endsWith("/") ? feed : `${feed}/`;
    const targetUrl =
      resolvedVersion && isValidVersion(resolvedVersion)
        ? releasePageUrl(feed, resolvedVersion)
        : new URL("latest", feedBase).toString();
    const pageUrl = new URL(targetUrl);
    if (
      !isAllowedUpdateFeedUrl(pageUrl, {
        allowLocal: allowLoopbackUpdateFeed(),
      })
    ) {
      throw new UpdateError("The update feed must use https");
    }
    if (!isTrustedDownloadPageUrl(pageUrl)) {
      throw new UpdateError("Refusing to open untrusted download page URL");
    }
    await this.#options.openExternal(pageUrl.toString());
  }

  #currentDownloadPageVersion(): string | undefined {
    const state = this.#state;
    if ("version" in state && state.version) return state.version;
    return this.#lastKnownVersion;
  }

  isRollingBack(): boolean {
    return this.#rollingBack !== undefined;
  }

  // "Restart to Update" or "Download". With tasks or voice active, the restart
  // waits for them unless `options.force` is set, in which case running tasks
  // are stopped first and the update installs immediately (subject to the
  // post-install cooldown window unless explicitly triggered by the user).
  async install(options?: InstallUpdateOptions): Promise<void> {
    if (this.#stopped || !this.#ctx) return;
    if (this.#rollingBack) {
      this.#ctx.log.warn("update.install_blocked_by_rollback", {
        state: this.#state.kind,
      });
      return;
    }
    const state = this.#state;
    if (state.kind === "available") {
      if (state.downloadPending) {
        await this.download();
        return;
      }
      const trustedUrl = parseTrustedDownloadPageUrl(state.url);
      if (!trustedUrl) {
        throw new UpdateError("Refusing to open untrusted download page URL");
      }
      await this.#options.openExternal(trustedUrl.toString());
      return;
    }
    if (state.kind !== "ready" && state.kind !== "waiting") return;
    const force = options?.force === true;
    const version = state.version;
    this.#autoInstallDismissedVersions.delete(version);
    const userInitiated = options?.userInitiated === true;
    const runtime = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
    const remainingCooldownMs = this.#remainingCooldownMs();
    if (remainingCooldownMs > 0) {
      const last = this.#ctx.config.get().lastUpdateInstall;
      if (force && userInitiated) {
        this.#ctx.log.info("update.cooldown_bypassed_by_user", {
          version,
          ...(last ? { last_version: last.version } : {}),
          remaining_ms: remainingCooldownMs,
          running: runtime.running(),
        });
      } else if (force || !userInitiated) {
        this.#ctx.log.info("update.install_deferred_cooldown", {
          version,
          ...(last ? { last_version: last.version } : {}),
          remaining_ms: remainingCooldownMs,
          cooldown_ms: this.#cooldownMs(),
          running: runtime.running(),
          forced: force,
        });
        this.#deferUntilCooldown(version, remainingCooldownMs);
        return;
      }
    }
    if (!force) {
      const voiceBusy = this.#options.isVoiceIdle
        ? !(await Promise.resolve(this.#options.isVoiceIdle())
            .then(Boolean)
            .catch(() => false))
        : false;
      if (
        this.#stopped ||
        !this.#ctx ||
        (this.#state.kind !== "ready" && this.#state.kind !== "waiting")
      ) {
        return;
      }
      const activeWork = this.#activeWorkCount(runtime);
      if (voiceBusy) {
        if (this.#state.kind === "waiting") {
          this.#waitingSource = "manual";
          this.#setState({
            kind: "waiting",
            version,
            waitingReason: "voice_active",
          });
          if (activeWork === 0 && !this.#idleDebounceTimer) {
            this.#scheduleIdleInstall(
              version,
              Math.max(this.#idleDebounceMs(), VOICE_RECHECK_MIN_MS),
            );
          }
          return;
        }
        this.#enterWaiting(version, "manual", "voice_active");
        if (activeWork === 0 && !this.#idleDebounceTimer) {
          this.#scheduleIdleInstall(
            version,
            Math.max(this.#idleDebounceMs(), VOICE_RECHECK_MIN_MS),
          );
        }
        return;
      }
      if (activeWork > 0) {
        const survival = await this.#assessShellRestartSurvival(version);
        if (
          this.#stopped ||
          !this.#ctx ||
          (this.#state.kind !== "ready" && this.#state.kind !== "waiting")
        ) {
          return;
        }
        if (survival.eligible) {
          this.#ctx.log.info("update.installing_with_live_background_tasks", {
            version,
            running: runtime.running(),
            model_invokes:
              typeof runtime.modelInvokes === "function"
                ? runtime.modelInvokes()
                : 0,
            user_initiated: userInitiated,
          });
          await this.#executeInstall(version, false, {
            surviveActiveWork: true,
          });
          return;
        }
        const waitingReason: DesktopUpdateWaitingReason | undefined = this
          .#options.canSurviveShellRestart
          ? survival.reason
          : undefined;
        if (this.#activeWorkCount(runtime) > 0) {
          if (waitingReason) {
            this.#ctx.log.info("update.shell_survival_deferred", {
              version,
              waiting_reason: waitingReason,
              running: runtime.running(),
              model_invokes:
                typeof runtime.modelInvokes === "function"
                  ? runtime.modelInvokes()
                  : 0,
              user_initiated: userInitiated,
            });
          }
          if (this.#state.kind === "waiting") {
            this.#waitingSource = "manual";
            this.#waitingSurvivesActiveWork = false;
            this.#setState({
              kind: "waiting",
              version,
              ...(waitingReason ? { waitingReason } : {}),
            });
            this.#scheduleDrainFence(version);
            return;
          }
          this.#enterWaiting(version, "manual", waitingReason);
          return;
        }
      }
    }
    await this.#executeInstall(version, force, {
      source: userInitiated ? "manual" : "auto",
    });
  }

  /**
   * Executes a 4-lock verified rollback strictly to the locally stored
   * `BundleStore` `previous.json` release:
   *   - Lock 1: Rejects any renderer-supplied arguments; targets only the
   *     verified local `previous.json` descriptor and re-checks bundle hashes.
   *   - Lock 2: Requires strict `compat.rollbackSafe === true` and matching
   *     `dbSchemaEpoch` across active and previous releases.
   *   - Lock 3: Returns only redacted DTOs/messages without leaking host paths.
   *   - Lock 4: Rejects concurrent updates, write fences, active operations, or
   *     active voice sessions; activates services before promoting `current.json`.
   */
  rollbackToPreviousVersion(
    ...unexpectedArgs: readonly unknown[]
  ): Promise<DesktopRollbackResult> {
    if (unexpectedArgs.some((arg) => arg !== undefined)) {
      this.#ctx?.log.warn("update.rollback_rejected_arguments", {
        arg_count: unexpectedArgs.length,
      });
      return Promise.resolve({
        ok: false,
        code: "invalid_request",
        message:
          "Rollback target is fixed to the locally verified previous release.",
      });
    }
    if (this.#rollingBack) return this.#rollingBack;
    const run = this.#executeRollbackToPreviousVersion().finally(() => {
      if (this.#rollingBack === run) this.#rollingBack = undefined;
    });
    this.#rollingBack = run;
    return run;
  }

  async #executeRollbackToPreviousVersion(): Promise<DesktopRollbackResult> {
    const ctx = this.#ctx;
    if (this.#stopped || !ctx) {
      return {
        ok: false,
        code: "not_available",
        message: "Updater is not ready for version rollback.",
      };
    }

    let bundleStore: BundleStoreModule | undefined;
    try {
      bundleStore = ctx.get<BundleStoreModule>("BundleStore");
    } catch {
      bundleStore = undefined;
    }

    const runtime = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    const activeOperations = this.#activeWorkCount(runtime);
    const voiceIdle = this.#options.isVoiceIdle
      ? await Promise.resolve(this.#options.isVoiceIdle())
          .then(Boolean)
          .catch(() => false)
      : true;

    const eligibility = await evaluateRollbackEligibility({
      bundleStore,
      shellVersion: this.#options.version,
      updaterState: this.#state,
      bundleUpdaterState: this.#options.rollback?.getBundleUpdaterState?.(),
      orchestratorState: this.#options.rollback?.getOrchestratorState?.(),
      orchestratorTransitioning:
        this.#options.rollback?.isTransitioning?.() ?? false,
      activeOperations,
      voiceIdle,
    });

    if (!eligibility.eligible) {
      const code = eligibility.capability.reason ?? "not_available";
      ctx.log.warn("update.rollback_blocked", {
        reason: code,
        ...(eligibility.capability.targetVersion
          ? { target_version: eligibility.capability.targetVersion }
          : {}),
      });
      return {
        ok: false,
        code,
        message: rollbackUnavailableMessage(code),
        ...(eligibility.capability.manualRecoveryHint
          ? { manualRecoveryHint: eligibility.capability.manualRecoveryHint }
          : {}),
      };
    }

    if (!bundleStore || !this.#options.rollback) {
      return {
        ok: false,
        code: "not_available",
        message: "Version rollback is not available in this installation.",
      };
    }

    const { currentRelease, previousRelease } = eligibility;
    const changedModules: BundleModuleId[] = [];
    for (const mod of ["web", "backend"] as const) {
      if (
        currentRelease.modules[mod].sha256 !==
        previousRelease.modules[mod].sha256
      ) {
        changedModules.push(mod);
      }
    }
    const nodeDepsChanged =
      currentRelease.infra.nodeDeps !== previousRelease.infra.nodeDeps;
    if (nodeDepsChanged && !changedModules.includes("backend")) {
      changedModules.push("backend");
    }
    if (changedModules.length === 0) {
      changedModules.push("web", "backend");
    }
    const onlyWeb =
      !nodeDepsChanged &&
      changedModules.length === 1 &&
      changedModules[0] === "web";
    const scope: UpdateScope = onlyWeb ? "web" : "backend";

    ctx.log.info("update.manual_rollback_starting", {
      from_version: currentRelease.appVersion,
      to_version: previousRelease.appVersion,
      scope,
      changed_modules: changedModules,
    });

    try {
      // Stop any active post-commit HealthWatchdog observation window BEFORE
      // switching services so watchdog probes cannot misinterpret the manual
      // rollback restart as a crash or denylist the restored version.
      this.#options.rollback.stopWatchdogObservation?.();
      try {
        ctx.get<HealthWatchdogModule>("HealthWatchdog").stopObservation();
      } catch {
        // HealthWatchdog is optional in minimal test harnesses.
      }
      await this.#options.rollback.activatePreviousRelease(
        previousRelease,
        changedModules,
      );
      await bundleStore.rollbackToPrevious(
        currentRelease.appVersion,
        "healthcheck",
        "User-initiated verified version rollback",
        { skipDenylist: true },
      );
      const nowIso = new Date(this.#now()).toISOString();
      ctx.config.update({
        lastUpdateInstall: {
          version: previousRelease.appVersion,
          previousVersion: currentRelease.appVersion,
          installedAt: nowIso,
          forced: false,
          recoveredAt: nowIso,
          mode: scope,
        },
        lastSeenChangelogVersion: previousRelease.appVersion,
      });
      ctx.log.info("update.manual_rollback_completed", {
        from_version: currentRelease.appVersion,
        to_version: previousRelease.appVersion,
        scope,
      });
      ctx.bus.emit("update.changed", this.#state.kind);
      await this.#options.rollback.onRollbackComplete?.({
        fromVersion: currentRelease.appVersion,
        toVersion: previousRelease.appVersion,
        scope,
      });
      return {
        ok: true,
        fromVersion: currentRelease.appVersion,
        toVersion: previousRelease.appVersion,
        scope,
      };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const message = sanitizeUpdateErrorText(raw);
      ctx.log.warn("update.manual_rollback_failed", {
        from_version: currentRelease.appVersion,
        to_version: previousRelease.appVersion,
        error: message,
      });
      return {
        ok: false,
        code: "rollback_failed",
        message:
          "Could not restore the previous version. Local data remains unchanged.",
      };
    }
  }

  async #executeInstall(
    version: string,
    force: boolean,
    options?: {
      readonly surviveActiveWork?: boolean;
      readonly source?: "auto" | "manual";
    },
  ): Promise<void> {
    if (this.#stopped || !this.#ctx) return;
    if (this.#rollingBack) {
      this.#ctx.log.warn("update.install_blocked_by_rollback", {
        version,
        forced: force,
      });
      return;
    }
    if (this.#state.kind !== "ready" && this.#state.kind !== "waiting") return;
    const surviveActiveWork = options?.surviveActiveWork === true;
    const waitSource = this.#waitingSource ?? options?.source ?? "manual";
    const runtime = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
    const opts = this.#options;
    const mode =
      this.#staged?.mode === "windows-archive"
        ? "windows-archive"
        : opts.install?.kind === "windows-setup"
          ? "windows-setup"
          : "mac-swap";
    await executeStagedInstall({
      version,
      force,
      surviveActiveWork,
      waitSource,
      mode,
      requiresCleanRestart: this.#staged?.requiresCleanRestart,
      assessSurvival: opts.canSurviveShellRestart
        ? () => this.#assessShellRestartSurvival(version)
        : undefined,
      drainHooks: {
        enterUpdateDrain: opts.enterUpdateDrain,
        enterUpdateDrainConfirmed: opts.enterUpdateDrainConfirmed,
        exitUpdateDrain: opts.exitUpdateDrain,
        activeWorkCount: () => this.#activeWorkCount(runtime),
      },
      isStillEligible: () =>
        !this.#stopped &&
        !!this.#ctx &&
        (this.#state.kind === "ready" || this.#state.kind === "waiting") &&
        this.#state.version === version,
      isStopped: () => this.#stopped,
      runningCount: () => runtime.running(),
      modelInvokeCount: () =>
        typeof runtime.modelInvokes === "function" ? runtime.modelInvokes() : 0,
      stopTasksBeforeUpdate: opts.stopTasksBeforeUpdate,
      prepareQuit: opts.prepareQuit,
      runWindowsArchiveApply: () => this.#runWindowsArchiveApply(),
      runSetup: () => this.#runSetup(),
      swap: () => this.#swap(),
      recordInstalled: (runs) =>
        this.#recordInstalledUpdate(version, force, runs),
      quit: opts.quit,
      restart: opts.restart,
      log: this.#ctx.log,
      onDeferred: (res) => {
        this.#drainFenceArmed = false;
        if (!res.aborted) {
          this.#enterWaiting(version, waitSource, res.waitingReason, {
            surviveActiveWork: false,
          });
        }
      },
      onInstalling: (armedFence) => {
        if (armedFence) this.#drainFenceArmed = true;
        this.#activeCheckAbort?.abort();
        this.#prepareAbort?.abort();
        this.#clearWaitState({ keepDrainFence: !surviveActiveWork });
        this.#setState({ kind: "installing", version });
      },
      onInstallError: (error) => {
        this.#releaseDrainFence();
        this.#fail("update.install_failed", error, version);
      },
    });
  }

  async #runSingleCheck(
    background: boolean,
    fn: (scope: {
      readonly generation: number;
      readonly runId: number;
      readonly ctx: ModuleContext;
      readonly cfg: ReturnType<ModuleContext["config"]["get"]>;
      readonly install: UpdateInstall;
      readonly feed: string;
      readonly channel: DesktopReleaseChannel;
      readonly mirror: string | undefined;
      readonly signal: AbortSignal;
      readonly priorStagedRef: { current: StagedUpdate | undefined };
      readonly isCurrent: () => boolean;
      readonly installTookOver: () => boolean;
      readonly keepPriorReady: () => boolean;
      readonly keepPriorAvailable: () => boolean;
      readonly checkStopped: () => boolean;
      readonly setManifestTargetUrl: (url: URL | undefined) => void;
      readonly setFailureContext: (
        phase: DesktopUpdateFailurePhase,
        version?: string,
      ) => void;
      readonly setFailureDetails: (
        details: DownloadFailureDetails | undefined,
      ) => void;
      readonly markInstallPhase: (version: string) => void;
    }) => Promise<void>,
  ): Promise<void> {
    const generation = this.#generation;
    const runId = ++this.#checkRunId;
    const parentSignal = this.#checkAbort?.signal;
    if (parentSignal?.aborted) return;
    this.#activeCheckDeferredForAutoDownload = false;
    const runAbort = new AbortController();
    this.#activeCheckAbort = runAbort;
    const forwardParentAbort = (): void => {
      runAbort.abort(parentSignal?.reason);
    };
    parentSignal?.addEventListener("abort", forwardParentAbort, { once: true });
    const signal = runAbort.signal;
    const isCurrent = (): boolean =>
      this.#generation === generation &&
      this.#checkRunId === runId &&
      !signal.aborted;
    const ctx = this.#ctx!;
    const install = this.#options.install!;
    const cfg = ctx.config.get();
    const feed = configuredUpdateFeedUrl(cfg) ?? DEFAULT_FEED_URL;
    const channel = resolveDesktopReleaseChannel(configuredUpdateChannel(cfg));
    const mirror = configuredUpdateMirrorUrl(cfg);
    const sanitizedFeed = sanitizeDiagnosticUrl(feed);
    this.#lastCheckedAt = new Date(this.#now()).toISOString();
    this.#lastCheckedChannel = channel;
    ctx.log.info("update.check_started", {
      feed: sanitizedFeed?.url ?? feed,
      ...(sanitizedFeed?.host ? { host: sanitizedFeed.host } : {}),
      channel,
      current_version: this.#options.version,
    });
    const previousState = this.#state;
    const priorStagedRef: { current: StagedUpdate | undefined } = {
      current: this.#state.kind === "ready" ? this.#staged : undefined,
    };
    const priorAvailable =
      background && this.#state.kind === "available" ? this.#state : undefined;
    const installTookOver = (): boolean =>
      priorStagedRef.current !== undefined &&
      (this.#state.kind !== "ready" || this.#staged !== priorStagedRef.current);
    const keepPriorReady = (): boolean =>
      priorStagedRef.current !== undefined &&
      this.#state.kind === "ready" &&
      this.#staged === priorStagedRef.current;
    const keepPriorAvailable = (): boolean =>
      priorAvailable !== undefined && this.#state === priorAvailable;
    const checkStopped = (): boolean => !isCurrent() || installTookOver();
    // Periodic polls keep an available or previously failed state steady
    // instead of flickering through transient `checking` while refreshing.
    const preserveDuringPoll =
      background &&
      (previousState.kind === "available" ||
        previousState.kind === "ready" ||
        previousState.kind === "failed");
    if (!priorStagedRef.current && !preserveDuringPoll) {
      this.#setState({ kind: "checking" });
    }
    let manifestTargetUrl: URL | undefined;
    const failureContext: {
      phase: DesktopUpdateFailurePhase;
      version?: string;
    } = { phase: "check" };
    let failureDetails: DownloadFailureDetails | undefined;
    const markInstallPhase = (version: string): void => {
      failureContext.phase = "install";
      failureContext.version = version;
    };
    try {
      await fn({
        generation,
        runId,
        ctx,
        cfg,
        install,
        feed,
        channel,
        mirror,
        signal,
        priorStagedRef,
        isCurrent,
        installTookOver,
        keepPriorReady,
        keepPriorAvailable,
        checkStopped,
        setManifestTargetUrl: (url) => {
          manifestTargetUrl = url;
        },
        setFailureContext: (phase, version) => {
          failureContext.phase = phase;
          failureContext.version = version;
        },
        setFailureDetails: (details) => {
          failureDetails = details;
        },
        markInstallPhase,
      });
    } catch (error) {
      this.#activeCheckDeferredForAutoDownload = false;
      if (installTookOver()) return;
      if (!isCurrent()) {
        if (
          this.#generation === generation &&
          this.#checkRunId === runId &&
          (this.#state.kind === "checking" ||
            this.#state.kind === "downloading")
        ) {
          this.#setState({ kind: "idle" });
        }
        return;
      }
      this.#failCheck(
        error,
        manifestTargetUrl,
        {
          preserveReady:
            keepPriorReady() ||
            (this.#activeCheckBackground && keepPriorAvailable()),
          silent: this.#activeCheckBackground,
          previousState,
          phase: failureContext.phase,
          ...(failureContext.phase === "install" && failureContext.version
            ? { failedVersion: failureContext.version }
            : {}),
        },
        failureContext.version,
        failureDetails,
      );
    } finally {
      parentSignal?.removeEventListener("abort", forwardParentAbort);
      if (this.#activeCheckAbort === runAbort) {
        this.#activeCheckAbort = undefined;
      }
    }
  }

  async #applyResolvedPackage({
    generation,
    runId,
    ctx,
    cfg,
    install,
    channel,
    signal,
    version,
    selectedPkg,
    useWindowsArchive,
    downloadUrls,
    releasePage,
    manifestCompat,
    signedManifest,
    forceDownload,
    priorStagedRef,
    checkStopped,
    setFailureContext,
    setFailureDetails,
    markInstallPhase,
  }: {
    readonly generation: number;
    readonly runId: number;
    readonly ctx: ModuleContext;
    readonly cfg: ReturnType<ModuleContext["config"]["get"]>;
    readonly install: UpdateInstall;
    readonly channel: DesktopReleaseChannel;
    readonly signal: AbortSignal;
    readonly version: string;
    readonly selectedPkg: UpdatePackage | undefined;
    readonly useWindowsArchive: boolean;
    readonly downloadUrls: readonly URL[];
    readonly releasePage: string;
    readonly manifestCompat: StagedCompatMetadata;
    readonly signedManifest?: SignedStagedManifest;
    readonly forceDownload: boolean;
    readonly priorStagedRef: { current: StagedUpdate | undefined };
    readonly checkStopped: () => boolean;
    readonly setFailureContext: (
      phase: DesktopUpdateFailurePhase,
      version?: string,
    ) => void;
    readonly setFailureDetails: (
      details: DownloadFailureDetails | undefined,
    ) => void;
    readonly markInstallPhase: (version: string) => void;
  }): Promise<void> {
    if (priorStagedRef.current) {
      const stillPresent = await this.#stagedExists(priorStagedRef.current);
      if (checkStopped()) return;
      const versionCmp = compareVersions(
        version,
        priorStagedRef.current.version,
      );
      const digestMatches =
        !selectedPkg ||
        (selectedPkg.sha256 === priorStagedRef.current.pkg.sha256 &&
          selectedPkg.size === priorStagedRef.current.pkg.size);
      if (!stillPresent) {
        this.#staged = undefined;
        priorStagedRef.current = undefined;
        this.#setState({ kind: "checking" });
        await this.#clearStagedMetadata();
        if (checkStopped()) return;
      } else if (
        !selectedPkg ||
        versionCmp < 0 ||
        (versionCmp === 0 && digestMatches)
      ) {
        this.#clearCheckFailures();
        this.#lastSucceededAt = new Date(this.#now()).toISOString();
        return;
      } else if (versionCmp === 0 && !digestMatches) {
        const mismatched = priorStagedRef.current;
        this.#staged = undefined;
        priorStagedRef.current = undefined;
        this.#setState({ kind: "checking" });
        await this.#clearStagedMetadata();
        await this.#removeStaged(mismatched);
        if (checkStopped()) return;
      }
    }
    const priorStaged = priorStagedRef.current;
    if (compareVersions(version, this.#options.version) <= 0 || !selectedPkg) {
      this.#lastKnownVersion = undefined;
      this.#allowPreserveStaged = false;
      this.#clearCheckFailures();
      this.#lastSucceededAt = new Date(this.#now()).toISOString();
      this.#setState({ kind: "idle" });
      if (this.#preservedStaged) {
        this.#preservedStaged = false;
        void this.#cleanupWithOptions({ preserveVerifiedNewer: false });
      }
      return;
    }
    setFailureContext("download", version);
    this.#lastKnownVersion = version;
    if (install.kind === "download") {
      this.#clearCheckFailures();
      this.#lastSucceededAt = new Date(this.#now()).toISOString();
      if (
        this.#state.kind === "available" &&
        this.#state.version === version &&
        this.#state.url === releasePage &&
        !this.#state.downloadPending
      ) {
        return;
      }
      ctx.log.info("update.available", { version, channel });
      this.#announce({
        kind: "available",
        version,
        url: releasePage,
      });
      return;
    }
    if (checkStopped()) return;
    // Do not let scheduled background polls silently overwrite a recovered or
    // non-transient local install failure (for example, locked/disk_full/
    // permission) with the same or older version; transient network/server
    // download errors still auto-recover in the background once connectivity
    // returns, and manual retries or strictly newer releases always proceed.
    if (
      this.#activeCheckBackground &&
      this.#state.kind === "failed" &&
      this.#state.failedVersion &&
      this.#state.errorCode !== "network" &&
      this.#state.errorCode !== "server"
    ) {
      let isNewerThanFailed = false;
      try {
        isNewerThanFailed =
          compareVersions(version, this.#state.failedVersion) > 0;
      } catch {
        // Keep false for unparseable versions so background polls never clear failed state.
      }
      if (!isNewerThanFailed) {
        this.#clearCheckFailures();
        return;
      }
    }
    if (install.kind === "app-bundle") {
      await access(path.dirname(install.appBundle), fsConstants.W_OK);
      if (checkStopped()) return;
    }
    const checkActiveUntrackers: (() => void)[] = [];
    const trackCheckPath = (target: string): void => {
      checkActiveUntrackers.push(this.#trackActivePath(target));
    };
    let staged: StagedUpdate | undefined;
    let replaced: StagedUpdate | undefined;
    let committed = false;
    try {
      if (install.kind === "app-bundle") {
        const reusedPath = await this.#findReusableStagedAppBundle(
          install.appBundle,
          version,
          selectedPkg,
        );
        if (checkStopped()) return;
        if (reusedPath) {
          trackCheckPath(path.dirname(reusedPath));
          await this.#cleanupWithOptions({ preserveVerifiedNewer: false });
          if (checkStopped()) return;
          ctx.log.info("update.reused_staged", { version });
          staged = {
            mode: "app-bundle",
            path: reusedPath,
            version,
            pkg: selectedPkg,
            ...manifestCompat,
          };
        }
      }
      const effectiveForceDownload =
        forceDownload || this.#activeCheckForceDownload;
      if (
        !staged &&
        !effectiveForceDownload &&
        !isAutoDownloadUpdatesEnabled(cfg)
      ) {
        this.#clearCheckFailures();
        this.#lastSucceededAt = new Date(this.#now()).toISOString();
        if (
          this.#state.kind === "available" &&
          this.#state.version === version &&
          this.#state.downloadPending === true &&
          this.#state.packageSize === selectedPkg.size
        ) {
          this.#activeCheckDeferredForAutoDownload = true;
          return;
        }
        ctx.log.info("update.available_manual_download", {
          version,
          channel,
          bytes_total: selectedPkg.size,
        });
        this.#activeCheckDeferredForAutoDownload = true;
        this.#announce({
          kind: "available",
          version,
          url: releasePage,
          downloadPending: true,
          packageSize: selectedPkg.size,
        });
        if (checkStopped()) {
          this.#activeCheckDeferredForAutoDownload = false;
          return;
        }
        if (!this.#activeCheckForceDownload) {
          return;
        }
        // A synchronous listener inside #announce() invoked download(): clear
        // the defer latch atomically before leaving the defer branch so we
        // download this already-verified package in-place without a second
        // manifest fetch or duplicate download pass.
        this.#activeCheckDeferredForAutoDownload = false;
        this.#activeCheckBackground = false;
        if (!priorStaged) {
          this.#setState({ kind: "checking" });
          if (checkStopped()) return;
        }
      }
      if (!staged) {
        this.#activeCheckDeferredForAutoDownload = false;
        const retained = this.#retainedFailedWindowsStage;
        const mayReuseRetained = Boolean(
          retained &&
          useWindowsArchive &&
          install.kind === "windows-setup" &&
          install.installDir &&
          retained.version === version &&
          retained.sha256 === selectedPkg.sha256.toLowerCase(),
        );
        let file = path.join(this.#options.downloadDirectory, selectedPkg.file);
        if (
          priorStaged &&
          this.#normalizeCleanupPath(file) ===
            this.#normalizeCleanupPath(priorStaged.path)
        ) {
          file = path.join(
            this.#options.downloadDirectory,
            `${version}-${selectedPkg.file}`,
          );
        }
        const partFile = resumablePartPath(file, selectedPkg);
        let reusedRetainedArchive = false;
        if (mayReuseRetained && retained && install.kind === "windows-setup") {
          const validRetained = await verifyRetainedWindowsArchive({
            archivePath: retained.archivePath,
            pkg: selectedPkg,
            downloadDirectory: this.#options.downloadDirectory,
            ...(install.installDir ? { installDir: install.installDir } : {}),
            version,
            platform: this.#options.platform,
          });
          if (checkStopped()) return;
          if (validRetained) {
            file = retained.archivePath;
            reusedRetainedArchive = true;
            trackCheckPath(file);
            trackCheckPath(path.dirname(file));
            await this.#cleanupWithOptions({ preserveVerifiedNewer: false });
            if (checkStopped()) return;
            ctx.log.info("update.windows_archive_reused", { version });
          } else {
            this.#retainedFailedWindowsStage = undefined;
            await rm(retained.archivePath, this.#rmOptions()).catch(
              () => undefined,
            );
          }
        }
        if (!reusedRetainedArchive) {
          // Track the deterministic .part before cleanup so a resumable partial
          // download for this exact checksum survives while stale releases'
          // partial files are swept.
          trackCheckPath(file);
          trackCheckPath(partFile);
          const primaryUrl = downloadUrls[0];
          const sanitizedPkgUrl = primaryUrl
            ? sanitizeDiagnosticUrl(primaryUrl)
            : undefined;
          const downloadStartedAt = this.#now();
          const existingPartBytes = await this.#peekExistingPartSize(
            partFile,
            selectedPkg,
          );
          if (checkStopped()) return;
          ctx.log.info("update.download_started", {
            version,
            ...(sanitizedPkgUrl
              ? { url: sanitizedPkgUrl.url, host: sanitizedPkgUrl.host }
              : {}),
            bytes_total: selectedPkg.size,
            ...(existingPartBytes > 0
              ? { resumed_bytes: existingPartBytes }
              : {}),
          });
          if (!priorStaged) {
            const initialProgress: UpdateDownloadProgress = {
              bytesDownloaded: existingPartBytes,
              bytesTotal: selectedPkg.size,
              ...(existingPartBytes > 0
                ? { resumedBytes: existingPartBytes }
                : {}),
            };
            this.#downloadProgress = {
              version,
              bytesDownloaded: existingPartBytes,
              bytesTotal: selectedPkg.size,
              ...(existingPartBytes > 0
                ? { resumedBytes: existingPartBytes }
                : {}),
            };
            this.#setState({
              kind: "downloading",
              version,
              progress: initialProgress,
            });
          }
          await this.#cleanupWithOptions({ preserveVerifiedNewer: false });
          if (checkStopped()) return;
          let lastDownloadError: unknown;
          let downloaded = false;
          for (const candidateUrl of downloadUrls) {
            try {
              await this.#download(
                candidateUrl,
                file,
                partFile,
                selectedPkg,
                version,
                generation,
                runId,
                signal,
                !priorStaged,
                setFailureDetails,
              );
              downloaded = true;
              break;
            } catch (error) {
              lastDownloadError = error;
              if (checkStopped()) return;
            }
          }
          if (!downloaded) {
            throw lastDownloadError instanceof Error
              ? lastDownloadError
              : new UpdateError(
                  typeof lastDownloadError === "string"
                    ? lastDownloadError
                    : "No update package URL",
                );
          }
          if (checkStopped()) {
            await rm(file, this.#rmOptions()).catch(() => undefined);
            return;
          }
          setFailureDetails(undefined);
          ctx.log.info("update.download_completed", {
            version,
            bytes_total: selectedPkg.size,
            duration_ms: Math.max(0, this.#now() - downloadStartedAt),
          });
        }
        markInstallPhase(version);
        if (install.kind === "app-bundle") {
          let stagedPath: string;
          try {
            stagedPath = await this.#extract(
              file,
              version,
              selectedPkg,
              trackCheckPath,
            );
          } finally {
            await removeArchiveAfterExtract(file, this.#rmOptions());
          }
          staged = {
            mode: "app-bundle",
            path: stagedPath,
            version,
            pkg: selectedPkg,
            ...manifestCompat,
          };
        } else if (
          useWindowsArchive &&
          install.kind === "windows-setup" &&
          install.installDir
        ) {
          if (
            !signedManifest ||
            !verifySignedManifestForStagedUpdate({
              signedManifest,
              mode: "windows-archive",
              version,
              pkg: selectedPkg,
              platform: this.#options.platform,
              arch: this.#options.arch,
              publicKey: this.#options.publicKey ?? UPDATE_PUBLIC_KEY,
              compat: manifestCompat,
            })
          ) {
            if (!reusedRetainedArchive) {
              await removeArchiveAfterExtract(file, this.#rmOptions()).catch(
                () => undefined,
              );
            }
            throw new UpdateVerificationError(
              "Signed release manifest is missing or invalid",
            );
          }
          let extractedWin: {
            readonly path: string;
            readonly archivePath: string;
            readonly treeSha256: string;
            readonly criticalSha256: string;
          } & VerifiedStagedWindowsApp;
          try {
            extractedWin = await this.#extractWindowsArchive(
              file,
              version,
              selectedPkg,
              install.installDir,
              trackCheckPath,
              reusedRetainedArchive,
            );
          } finally {
            if (!reusedRetainedArchive) {
              await removeArchiveAfterExtract(file, this.#rmOptions()).catch(
                (error) => {
                  ctx.log.warn("update.cleanup_failed", {
                    error: String(error),
                  });
                },
              );
            }
          }
          staged = {
            mode: "windows-archive",
            path: extractedWin.path,
            archivePath: extractedWin.archivePath,
            installDir: install.installDir,
            version,
            pkg: selectedPkg,
            helperSha256: extractedWin.helperSha256,
            exeSha256: extractedWin.exeSha256,
            launcherSha256: extractedWin.launcherSha256,
            appAsarSha256: extractedWin.appAsarSha256,
            ...(extractedWin.appUnpackedSha256 !== undefined
              ? { appUnpackedSha256: extractedWin.appUnpackedSha256 }
              : {}),
            treeSha256: extractedWin.treeSha256,
            criticalSha256: extractedWin.criticalSha256,
            signedManifest,
            ...manifestCompat,
          };
        } else {
          if (
            !signedManifest ||
            !verifySignedManifestForStagedUpdate({
              signedManifest,
              mode: "windows-setup",
              version,
              pkg: selectedPkg,
              platform: this.#options.platform,
              arch: this.#options.arch,
              publicKey: this.#options.publicKey ?? UPDATE_PUBLIC_KEY,
              compat: manifestCompat,
            })
          ) {
            await rm(file, this.#rmOptions()).catch(() => undefined);
            throw new UpdateVerificationError(
              "Signed release manifest is missing or invalid",
            );
          }
          try {
            await this.#verifyWindowsAppSignature(file);
          } catch (error) {
            await rm(file, this.#rmOptions()).catch(() => undefined);
            throw error;
          }
          staged = {
            mode: "windows-setup",
            path: file,
            version,
            pkg: selectedPkg,
            signedManifest,
            ...manifestCompat,
          };
        }
      }
      if (checkStopped()) return;
      if (
        (staged.mode === "app-bundle" || staged.mode === "windows-archive") &&
        this.#options.prepareUpdate
      ) {
        this.#prepareAbort?.abort();
        const prepareAbort = new AbortController();
        this.#prepareAbort = prepareAbort;
        try {
          await this.#options.prepareUpdate(staged.path, prepareAbort.signal);
        } catch (error) {
          if (
            error instanceof RequiredKitUpdateError &&
            !prepareAbort.signal.aborted
          )
            throw error;
          if (!prepareAbort.signal.aborted)
            ctx.log.warn("update.prepare_failed", {
              version,
              error: String(error),
            });
        } finally {
          if (this.#prepareAbort === prepareAbort)
            this.#prepareAbort = undefined;
        }
        if (checkStopped() || prepareAbort.signal.aborted) return;
      }
      await this.#writeStagedMetadata(staged, () => !checkStopped());
      if (checkStopped()) return;
      replaced = priorStaged;
      this.#staged = staged;
      this.#retainedFailedWindowsStage = undefined;
      committed = true;
    } finally {
      if (staged && !committed) {
        await this.#removeStaged(staged, this.#staged);
      }
      for (const untrack of checkActiveUntrackers) untrack();
    }
    if (
      this.#generation !== generation ||
      this.#checkRunId !== runId ||
      signal.aborted ||
      this.#staged !== staged
    ) {
      return;
    }
    this.#clearCheckFailures();
    this.#lastSucceededAt = new Date(this.#now()).toISOString();
    ctx.log.info(
      "update.ready",
      replaced ? { version, replaced_version: replaced.version } : { version },
    );
    this.#announce({ kind: "ready", version });
    if (replaced) {
      await this.#removeStaged(replaced, staged);
    }
    if (
      !this.#stopped &&
      this.#generation === generation &&
      this.#state.kind === "ready" &&
      this.#state.version === version &&
      this.#isAutoInstallEnabled() &&
      !this.#autoInstallDismissedVersions.has(version)
    ) {
      await this.#enterAutoInstallWaiting(version, generation);
    }
  }

  #downloadIdleTimeoutMs(): number {
    const raw = this.#options.downloadIdleTimeoutMs;
    if (raw === undefined) return DEFAULT_UPDATE_IDLE_TIMEOUT_MS;
    return Number.isFinite(raw) && raw > 0
      ? Math.max(1, Math.floor(raw))
      : DEFAULT_UPDATE_IDLE_TIMEOUT_MS;
  }

  async #fetchResponse(
    url: URL,
    options: {
      readonly signal?: AbortSignal;
      readonly headers?: Readonly<Record<string, string>>;
      readonly idleTimeoutMs?: number;
      readonly onTimeout?: () => void;
    } = {},
  ): Promise<Response> {
    const idleTimeoutMs =
      options.idleTimeoutMs ?? this.#downloadIdleTimeoutMs();
    if (!this.#options.fetch) {
      try {
        return await updateFetch(url, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.headers ? { headers: options.headers } : {}),
          idleTimeoutMs,
          allowLocal: allowLoopbackUpdateFeed(),
        });
      } catch (error) {
        throw wrapFetchError(error);
      }
    }
    if (options.signal?.aborted) {
      throw abortReasonToError(options.signal);
    }
    const init: RequestInit = {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
    };
    try {
      return await raceWithSignalAndTimeout(
        this.#options.fetch(url, init),
        options.signal,
        idleTimeoutMs,
        url.pathname,
        () => options.onTimeout?.(),
        (lateResponse) => {
          void lateResponse.body?.cancel().catch(() => undefined);
        },
      );
    } catch (error) {
      throw wrapFetchError(error);
    }
  }

  // Follows redirects: GitHub sends release files from another host. The
  // signature and the checksums, not the host, decide what is trusted.
  // Undefined when the file does not exist.
  async #get(
    url: URL,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    const reqAbort = new AbortController();
    const forwardAbort = (): void => {
      reqAbort.abort(signal?.reason);
    };
    if (signal?.aborted) throw abortReasonToError(signal);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    const streamCancelTimeoutMs =
      this.#options.streamCancelTimeoutMs ?? DEFAULT_STREAM_CANCEL_TIMEOUT_MS;
    try {
      const response = await this.#fetchResponse(url, {
        signal: reqAbort.signal,
        onTimeout: () =>
          reqAbort.abort(new DownloadTimeoutError(`${url.pathname} timed out`)),
      });
      if (response.status === 404) {
        await cancelStreamBounded(response.body, streamCancelTimeoutMs);
        return undefined;
      }
      if (!response.ok) {
        await cancelStreamBounded(response.body, streamCancelTimeoutMs);
        throw new UpdateFetchError(
          `${url.pathname} returned ${response.status}`,
          {
            url,
            ...(response.url ? { finalUrl: response.url } : {}),
            httpStatus: response.status,
          },
        );
      }
      return await readBoundedResponseBytes(
        response,
        maxBytes,
        url.pathname,
        reqAbort.signal,
        streamCancelTimeoutMs,
      );
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
    }
  }

  async #ensureSafeDownloadDirectory(): Promise<void> {
    const dir = this.#options.downloadDirectory;
    const existing = await lstat(dir).catch(() => undefined);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new UpdateError(
          "Update download directory is not a regular directory",
        );
      }
      if (process.platform !== "win32") {
        const uid = this.#expectedUid();
        if (uid !== undefined && existing.uid !== uid) {
          throw new UpdateError(
            "Update download directory is not owned by the current user",
          );
        }
        if ((existing.mode & 0o077) !== 0) {
          await chmod(dir, 0o700);
        }
      }
      return;
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const created = await lstat(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new UpdateError(
        "Update download directory is not a regular directory",
      );
    }
    if (process.platform !== "win32") {
      await chmod(dir, 0o700);
    }
  }

  async #inspectExistingPart(
    partFile: string,
    pkg: UpdatePackage,
  ): Promise<
    | { readonly kind: "none" }
    | { readonly kind: "complete" }
    | { readonly kind: "partial"; readonly size: number }
  > {
    const info = await lstat(partFile).catch(() => undefined);
    if (!info) return { kind: "none" };
    if (info.isSymbolicLink() || !info.isFile()) {
      await rm(partFile, this.#rmOptions(info.isDirectory())).catch(
        () => undefined,
      );
      throw new DownloadIntegrityError(
        "Update partial file is not a regular file",
      );
    }
    if (process.platform !== "win32") {
      const uid = this.#expectedUid();
      if (uid !== undefined && info.uid !== uid) {
        await rm(partFile, this.#rmOptions()).catch(() => undefined);
        throw new DownloadIntegrityError(
          "Update partial file is not owned by the current user",
        );
      }
      if ((info.mode & 0o077) !== 0) {
        await rm(partFile, this.#rmOptions()).catch(() => undefined);
        return { kind: "none" };
      }
    }
    if (info.size <= 0 || info.size > pkg.size) {
      await rm(partFile, this.#rmOptions()).catch(() => undefined);
      return { kind: "none" };
    }
    if (info.size === pkg.size) {
      return { kind: "complete" };
    }
    return { kind: "partial", size: info.size };
  }

  // Non-destructive read of a safe existing `.part` file's byte count so the
  // UI receives cached resume progress immediately before any network fetch.
  async #peekExistingPartSize(
    partFile: string,
    pkg: UpdatePackage,
  ): Promise<number> {
    return peekSafePartSize(partFile, pkg.size, {
      platform: this.#options.platform as NodeJS.Platform,
      expectedUid: this.#expectedUid(),
      rmOptions: this.#rmOptions(),
    }).catch(() => 0);
  }

  // Streams to a deterministic partial file while hashing, supporting HTTP
  // Range resume across transient drops and restarts, then atomically renames
  // into place once full-file size and SHA-256 match. Checksum/size errors,
  // symlinks, invalid ranges, and explicit cancelDownload() delete the partial
  // file; transient network/stall errors and stop() retain it for resume.
  async #download(
    url: URL,
    file: string,
    partFile: string,
    pkg: UpdatePackage,
    version: string,
    generation: number,
    runId: number,
    signal?: AbortSignal,
    emitDownloadingState = true,
    setFailureDetails?: (details: DownloadFailureDetails | undefined) => void,
  ): Promise<void> {
    if (
      signal?.aborted ||
      this.#generation !== generation ||
      this.#checkRunId !== runId
    ) {
      return;
    }
    const untrackPart = this.#trackActivePath(partFile);
    const normalizedPart = this.#normalizeCleanupPath(partFile);
    this.#partPathOwners.set(normalizedPart, runId);
    this.#activePartFile = { path: partFile, runId };
    const canRemovePart = (): boolean =>
      this.#isPartOwnedByRun(partFile, runId);
    const throttleMs = Math.max(
      0,
      this.#options.progressThrottleMs ?? PROGRESS_THROTTLE_MS,
    );
    const budget = resolveDownloadRetryBudget({
      totalBytes: pkg.size,
      downloadMaxAttempts: this.#options.downloadMaxAttempts,
      downloadRetryCount: this.#options.downloadRetryCount,
      downloadMaxTotalAttempts: this.#options.downloadMaxTotalAttempts,
      downloadMaxDurationMs: this.#options.downloadMaxDurationMs,
      downloadProgressResetBytes: this.#options.downloadProgressResetBytes,
      downloadRetryDelayMs: this.#options.downloadRetryDelayMs,
      downloadRetryMaxDelayMs: this.#options.downloadRetryMaxDelayMs,
      fallbackRetryDelayMs: this.#options.retryDelayMs,
    });
    const startedAt = this.#now();
    const deadlineAt = startedAt + budget.maxDurationMs;
    const buildPartOptions = (partSignal?: AbortSignal): SafePartOptions => ({
      platform: this.#options.platform as NodeJS.Platform,
      expectedUid: this.#expectedUid(),
      rmOptions: this.#rmOptions(),
      signal: partSignal,
    });
    let lastEmitAt: number | undefined;
    let sampleAt: number | undefined;
    let sampleBytes = 0;
    let smoothedSpeed: number | undefined;

    const resetSpeedWindow = (bytesDownloaded: number): void => {
      sampleAt = Date.now();
      sampleBytes = bytesDownloaded;
      smoothedSpeed = undefined;
    };

    interface ProgressMeta {
      readonly resumedBytes?: number;
      readonly retrying?: boolean;
      readonly attempt?: number;
      readonly maxAttempts?: number;
      readonly retryDelayMs?: number;
      readonly errorKind?: DesktopUpdateErrorKind;
      readonly errorMessage?: string;
    }

    const emitProgress = (
      bytesDownloaded: number,
      force: boolean,
      meta?: ProgressMeta,
    ): void => {
      if (
        !emitDownloadingState ||
        this.#generation !== generation ||
        this.#checkRunId !== runId ||
        signal?.aborted ||
        this.#state.kind !== "downloading" ||
        this.#state.version !== version
      ) {
        return;
      }
      const clamped = Math.min(pkg.size, Math.max(0, bytesDownloaded));
      const isComplete = clamped >= pkg.size;
      const resumedBytes =
        !isComplete && meta?.resumedBytes && meta.resumedBytes > 0
          ? Math.min(pkg.size, meta.resumedBytes)
          : undefined;
      const retrying = !isComplete && meta?.retrying === true;
      const prev = this.#downloadProgress;
      const unchanged =
        prev?.version === version &&
        prev.bytesDownloaded === clamped &&
        prev.bytesTotal === pkg.size &&
        Boolean(prev.retrying) === retrying &&
        prev.attempt === (retrying ? meta?.attempt : undefined) &&
        prev.resumedBytes === resumedBytes;
      this.#downloadProgress = {
        version,
        bytesDownloaded: clamped,
        bytesTotal: pkg.size,
        ...(resumedBytes !== undefined ? { resumedBytes } : {}),
        ...(retrying
          ? {
              retrying: true,
              ...(meta?.attempt !== undefined ? { attempt: meta.attempt } : {}),
              ...(meta?.maxAttempts !== undefined
                ? { maxAttempts: meta.maxAttempts }
                : {}),
              ...(meta?.retryDelayMs !== undefined
                ? { retryDelayMs: meta.retryDelayMs }
                : {}),
              ...(meta?.errorKind ? { errorKind: meta.errorKind } : {}),
              ...(meta?.errorMessage
                ? { errorMessage: meta.errorMessage }
                : {}),
            }
          : {}),
      };
      if (!force && unchanged) {
        return;
      }
      const now = Date.now();
      const pct = pkg.size > 0 ? Math.floor((clamped / pkg.size) * 100) : 100;
      const explicitThrottle = this.#options.progressThrottleMs !== undefined;
      if (
        !force &&
        !isComplete &&
        lastEmitAt !== undefined &&
        now - lastEmitAt < throttleMs &&
        (explicitThrottle || pct <= this.#lastProgressPercent)
      ) {
        return;
      }
      if (!retrying && sampleAt !== undefined) {
        const elapsedMs = now - sampleAt;
        const deltaBytes = clamped - sampleBytes;
        if (elapsedMs >= SPEED_MIN_SAMPLE_MS && deltaBytes >= 0) {
          const instant = (deltaBytes * 1000) / elapsedMs;
          smoothedSpeed =
            smoothedSpeed === undefined
              ? instant
              : smoothedSpeed * (1 - SPEED_EMA_ALPHA) +
                instant * SPEED_EMA_ALPHA;
          sampleAt = now;
          sampleBytes = clamped;
        }
      }
      lastEmitAt = now;
      const bytesPerSecond =
        !retrying &&
        smoothedSpeed !== undefined &&
        Number.isFinite(smoothedSpeed) &&
        smoothedSpeed >= 1
          ? Math.round(smoothedSpeed)
          : undefined;
      this.#lastProgressPercent = pct;
      this.#state = {
        kind: "downloading",
        version,
        progress: {
          bytesDownloaded: clamped,
          bytesTotal: pkg.size,
          ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
          ...(resumedBytes !== undefined ? { resumedBytes } : {}),
          ...(retrying
            ? {
                retrying: true,
                ...(meta?.attempt !== undefined
                  ? { attempt: meta.attempt }
                  : {}),
                ...(meta?.maxAttempts !== undefined
                  ? { maxAttempts: meta.maxAttempts }
                  : {}),
                ...(meta?.retryDelayMs !== undefined
                  ? { retryDelayMs: meta.retryDelayMs }
                  : {}),
                ...(meta?.errorKind ? { errorKind: meta.errorKind } : {}),
                ...(meta?.errorMessage
                  ? { errorMessage: meta.errorMessage }
                  : {}),
              }
            : {}),
        },
      };
      this.#ctx?.bus.emit("update.progress");
    };

    const etagState: { strongEtag?: string } = {};
    let subRangeContinues = 0;
    let rangeResets = 0;
    let totalAttempts = 0;
    let consecutiveFailures = 0;
    let retryCount = 0;

    try {
      for (;;) {
        totalAttempts += 1;
        let attemptStartOffset = 0;
        try {
          for (;;) {
            signal?.throwIfAborted();
            if (this.#generation !== generation || this.#checkRunId !== runId) {
              return;
            }
            const hasExistingPart =
              (await lstat(partFile).catch(() => undefined)) !== undefined;
            signal?.throwIfAborted();
            if (this.#generation !== generation || this.#checkRunId !== runId) {
              return;
            }
            if (hasExistingPart) {
              await this.#ensureSafeDownloadDirectory();
              signal?.throwIfAborted();
              if (
                this.#generation !== generation ||
                this.#checkRunId !== runId
              ) {
                return;
              }
            }
            const existing = hasExistingPart
              ? await this.#inspectExistingPart(partFile, pkg)
              : ({ kind: "none" } as const);
            signal?.throwIfAborted();
            if (this.#generation !== generation || this.#checkRunId !== runId) {
              return;
            }
            let offset = existing.kind === "partial" ? existing.size : 0;
            if (existing.kind === "complete") {
              const promoted = await tryPromoteCompletePartSafe(
                partFile,
                file,
                pkg,
                buildPartOptions(signal),
              );
              signal?.throwIfAborted();
              if (
                this.#generation !== generation ||
                this.#checkRunId !== runId
              ) {
                return;
              }
              if (promoted) {
                emitProgress(pkg.size, true);
                return;
              }
              offset = 0;
            }
            attemptStartOffset = offset;
            // Immediately push cached `.part` progress before opening a
            // network request so the UI never appears stuck at 0% on resume.
            emitProgress(
              offset,
              true,
              offset > 0 ? { resumedBytes: offset } : undefined,
            );
            try {
              const outcome = await this.#downloadAttempt(
                url,
                file,
                partFile,
                pkg,
                offset,
                etagState,
                rangeResets < 2,
                deadlineAt,
                budget.maxDurationMs,
                resetSpeedWindow,
                (bytes, force) =>
                  emitProgress(
                    bytes,
                    force,
                    offset > 0 && bytes >= offset && bytes < pkg.size
                      ? { resumedBytes: offset }
                      : undefined,
                  ),
                canRemovePart,
                signal,
              );
              if (outcome === "subrange") {
                if (this.#now() >= deadlineAt) {
                  throw new DownloadLimitError(
                    `Update package download exceeded max duration (${budget.maxDurationMs}ms)`,
                  );
                }
                if (subRangeContinues < MAX_SUB_RANGE_CONTINUES) {
                  subRangeContinues += 1;
                  continue;
                }
                throw new DownloadLimitError(
                  `Update package download exceeded sub-range limit`,
                );
              }
              return;
            } catch (error) {
              if (error instanceof RestartFromZeroError && rangeResets < 2) {
                rangeResets += 1;
                etagState.strongEtag = undefined;
                continue;
              }
              throw error;
            }
          }
        } catch (error) {
          if (
            signal?.reason instanceof DownloadCanceledError ||
            error instanceof DownloadCanceledError
          ) {
            if (canRemovePart()) {
              await rm(partFile, this.#rmOptions()).catch(() => undefined);
            }
            throw error;
          }
          const classified = classifyDownloadError(error);
          const afterOffset = await this.#peekExistingPartSize(partFile, pkg);
          if (
            signal?.aborted ||
            this.#generation !== generation ||
            this.#checkRunId !== runId
          ) {
            throw error;
          }
          const advancedBytes = Math.max(0, afterOffset - attemptStartOffset);
          const madeProgress = advancedBytes >= budget.progressResetBytes;
          if (madeProgress) {
            consecutiveFailures = 0;
          } else {
            consecutiveFailures += 1;
          }
          const remainingMs = deadlineAt - this.#now();
          const canRetry =
            isRetryableDownloadError(error) &&
            !signal?.aborted &&
            this.#generation === generation &&
            this.#checkRunId === runId &&
            totalAttempts < budget.maxTotalAttempts &&
            consecutiveFailures <= budget.maxConsecutiveFailures &&
            remainingMs > 0;

          if (!canRetry) {
            setFailureDetails?.({
              errorKind: classified.errorKind,
              ...(afterOffset > 0 ? { resumedBytes: afterOffset } : {}),
              bytesTotal: pkg.size,
              attempts: totalAttempts,
            });
            throw error;
          }
          retryCount += 1;
          const rawDelayMs = computeDownloadRetryDelayMs({
            baseDelayMs: budget.baseDelayMs,
            maxDelayMs: budget.maxDelayMs,
            consecutiveFailures,
            madeProgress,
            random: this.#options.downloadRetryJitter,
          });
          const delayMs = Math.min(rawDelayMs, Math.max(0, remainingMs));
          const redactedError = sanitizeUpdateErrorText(
            error instanceof Error ? error.message : String(error),
          );
          this.#ctx?.log.info("update.download_retry", {
            version,
            attempt: retryCount,
            total_attempts: totalAttempts,
            max_total_attempts: budget.maxTotalAttempts,
            consecutive_failures: consecutiveFailures,
            max_retries: budget.maxConsecutiveFailures,
            advanced_bytes: advancedBytes,
            resumed_bytes: afterOffset,
            delay_ms: delayMs,
            error_kind: classified.errorKind,
            error: redactedError,
          });
          emitProgress(afterOffset, true, {
            resumedBytes: afterOffset > 0 ? afterOffset : undefined,
            retrying: true,
            attempt: retryCount,
            maxAttempts: budget.maxTotalAttempts,
            retryDelayMs: delayMs,
            errorKind: classified.errorKind,
            errorMessage: redactedError,
          });
          await delayWithSignal(delayMs, signal);
        }
      }
    } finally {
      if (this.#activePartFile?.runId === runId) {
        this.#activePartFile = undefined;
      }
      if (this.#partPathOwners.get(normalizedPart) === runId) {
        this.#partPathOwners.delete(normalizedPart);
      }
      untrackPart();
    }
  }

  async #downloadAttempt(
    url: URL,
    file: string,
    partFile: string,
    pkg: UpdatePackage,
    offset: number,
    etagState: { strongEtag?: string },
    canResetCorruptedPart: boolean,
    deadlineAt: number,
    maxDurationMs: number,
    resetSpeedWindow: (bytesDownloaded: number) => void,
    emitProgress: (bytesDownloaded: number, force: boolean) => void,
    canRemovePart: () => boolean,
    signal?: AbortSignal,
  ): Promise<"done" | "subrange"> {
    const idleTimeoutMs = this.#downloadIdleTimeoutMs();
    const attemptAbort = new AbortController();
    const forwardAbort = (): void => {
      attemptAbort.abort(signal?.reason);
    };
    if (signal?.aborted) throw abortReasonToError(signal);
    signal?.addEventListener("abort", forwardAbort, { once: true });

    const deadline = createDownloadDeadline({
      deadlineAt,
      maxDurationMs,
      now: () => this.#now(),
      label: "Update package download",
    });
    const forwardDeadline = (): void => {
      attemptAbort.abort(deadline.error);
    };
    deadline.signal.addEventListener("abort", forwardDeadline, { once: true });

    const buildPartOptions = (): SafePartOptions => ({
      platform: this.#options.platform as NodeJS.Platform,
      expectedUid: this.#expectedUid(),
      rmOptions: this.#rmOptions(),
      signal: attemptAbort.signal,
    });

    let idleTimer: NodeJS.Timeout | undefined;
    const armIdleTimer = (): void => {
      clearTimeout(idleTimer);
      const remainingMs = deadlineAt - this.#now();
      if (remainingMs <= 0) {
        attemptAbort.abort(deadline.error);
        return;
      }
      // The deadline already aborts the reader when it expires first.
      if (remainingMs <= idleTimeoutMs) return;
      idleTimer = setTimeout(() => {
        attemptAbort.abort(
          new DownloadTimeoutError(`${url.pathname} timed out`),
        );
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    let response: Response | undefined;
    let fileHandle: FileHandle | undefined;
    const streamCancelTimeoutMs =
      this.#options.streamCancelTimeoutMs ?? DEFAULT_STREAM_CANCEL_TIMEOUT_MS;
    let streamCancelInitiated = false;
    try {
      deadline.check();
      const requestHeaders: Record<string, string> | undefined =
        offset > 0
          ? {
              range: `bytes=${offset}-`,
              ...(etagState.strongEtag
                ? { "if-range": etagState.strongEtag }
                : {}),
            }
          : undefined;
      const remainingBeforeFetchMs = deadlineAt - this.#now();
      const fetchCappedByDeadline = remainingBeforeFetchMs <= idleTimeoutMs;
      const effectiveIdleMs = Math.max(
        1,
        Math.min(idleTimeoutMs, remainingBeforeFetchMs),
      );
      response = await this.#fetchResponse(url, {
        signal: attemptAbort.signal,
        ...(requestHeaders ? { headers: requestHeaders } : {}),
        idleTimeoutMs: effectiveIdleMs,
        onTimeout: () =>
          attemptAbort.abort(
            fetchCappedByDeadline || this.#now() >= deadlineAt
              ? deadline.error
              : new DownloadTimeoutError(`${url.pathname} timed out`),
          ),
      });
      deadline.check();

      if (offset > 0 && response.status === 416) {
        streamCancelInitiated = true;
        await settleWithinTimeout(
          response.body?.cancel(),
          streamCancelTimeoutMs,
        );
        await removeRegularFileIfSafe(partFile, buildPartOptions()).catch(
          () => undefined,
        );
        etagState.strongEtag = undefined;
        if (!canResetCorruptedPart) {
          throw new DownloadHttpStatusError(
            `${url.pathname} returned 416`,
            416,
            false,
          );
        }
        throw new RestartFromZeroError("Range not satisfiable (416)");
      }

      if (!response.ok || !response.body) {
        const status = response.status;
        streamCancelInitiated = true;
        await settleWithinTimeout(
          response.body?.cancel(),
          streamCancelTimeoutMs,
        );
        throw new DownloadHttpStatusError(
          `${url.pathname} returned ${status}`,
          status,
          isRetryableHttpStatus(status),
        );
      }

      const rawEtag = response.headers.get("etag")?.trim();
      const strongEtag =
        rawEtag && !rawEtag.startsWith("W/") ? rawEtag : undefined;

      await this.#ensureSafeDownloadDirectory();

      let startOffset = 0;
      let append = false;
      let expectedEnd = pkg.size - 1;
      let declaredLength: number | undefined;
      let hash = createHash("sha256");
      if (offset > 0 && response.status === 206) {
        const parsedRange = parseContentRange(
          response.headers.get("content-range"),
          pkg.size,
        );
        if (
          !parsedRange ||
          parsedRange.start !== offset ||
          parsedRange.end < offset ||
          parsedRange.end >= pkg.size ||
          parsedRange.total !== pkg.size
        ) {
          streamCancelInitiated = true;
          await settleWithinTimeout(
            response.body.cancel(),
            streamCancelTimeoutMs,
          );
          await removeRegularFileIfSafe(partFile, buildPartOptions()).catch(
            () => undefined,
          );
          etagState.strongEtag = undefined;
          if (!canResetCorruptedPart) {
            throw new DownloadIntegrityError(
              "Update package returned invalid Content-Range header",
            );
          }
          throw new RestartFromZeroError("Invalid Content-Range header");
        }
        const seeded = await openResumablePartAndSeedHashSafe(
          partFile,
          offset,
          buildPartOptions(),
        );
        if (!seeded) {
          streamCancelInitiated = true;
          await settleWithinTimeout(
            response.body.cancel(),
            streamCancelTimeoutMs,
          );
          await removeRegularFileIfSafe(partFile, buildPartOptions()).catch(
            () => undefined,
          );
          etagState.strongEtag = undefined;
          if (!canResetCorruptedPart) {
            throw new DownloadIntegrityError(
              "Update partial file changed before resume",
            );
          }
          throw new RestartFromZeroError("Partial file changed before resume");
        }
        fileHandle = seeded.handle;
        hash = seeded.hash;
        startOffset = offset;
        append = true;
        expectedEnd = parsedRange.end;
        etagState.strongEtag = strongEtag ?? etagState.strongEtag;
      } else if (offset === 0 && response.status === 206) {
        streamCancelInitiated = true;
        await settleWithinTimeout(
          response.body.cancel(),
          streamCancelTimeoutMs,
        );
        throw new DownloadHttpStatusError(
          `${url.pathname} returned unexpected 206`,
          206,
          false,
        );
      } else {
        const rawLength = response.headers.get("content-length")?.trim();
        declaredLength =
          rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
        if (declaredLength !== undefined && declaredLength > pkg.size) {
          streamCancelInitiated = true;
          await settleWithinTimeout(
            response.body.cancel(),
            streamCancelTimeoutMs,
          );
          throw new DownloadIntegrityError(
            "Update package is larger than announced",
          );
        }
        if (declaredLength !== undefined && declaredLength !== pkg.size) {
          streamCancelInitiated = true;
          await settleWithinTimeout(
            response.body.cancel(),
            streamCancelTimeoutMs,
          );
          throw new DownloadIntegrityError(
            "Update package does not match its checksum",
          );
        }
        etagState.strongEtag = strongEtag;
        fileHandle = await openFreshPartSafe(partFile, buildPartOptions());
      }

      resetSpeedWindow(startOffset);
      emitProgress(startOffset, true);
      armIdleTimer();
      let received = startOffset;
      const reader = response.body.getReader();
      let cancelPromise: Promise<void> | undefined;
      const onAttemptAbort = () => {
        streamCancelInitiated = true;
        cancelPromise = reader
          .cancel(attemptAbort.signal.reason)
          .catch(() => undefined);
      };
      attemptAbort.signal.addEventListener("abort", onAttemptAbort, {
        once: true,
      });
      let streamCompleted = false;
      try {
        for (;;) {
          deadline.check();
          attemptAbort.signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) {
            if (!attemptAbort.signal.aborted) {
              streamCompleted = true;
            }
            break;
          }
          deadline.check();
          attemptAbort.signal.throwIfAborted();
          if (!value || value.byteLength === 0) continue;
          const chunk = Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          received += chunk.length;
          if (received > pkg.size) {
            throw new DownloadIntegrityError(
              "Update package is larger than announced",
            );
          }
          let written = 0;
          while (written < chunk.length) {
            deadline.check();
            const { bytesWritten } = await fileHandle.write(
              chunk,
              written,
              chunk.length - written,
            );
            written += bytesWritten;
          }
          hash.update(chunk);
          armIdleTimer();
          emitProgress(received, false);
        }
      } finally {
        attemptAbort.signal.removeEventListener("abort", onAttemptAbort);
        if (!streamCompleted) {
          streamCancelInitiated = true;
          await settleWithinTimeout(
            cancelPromise ?? reader.cancel(),
            streamCancelTimeoutMs,
          );
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release errors if a wedged stream failed to settle cancel.
        }
      }
      clearTimeout(idleTimer);
      idleTimer = undefined;
      await fileHandle.close();
      fileHandle = undefined;
      signal?.throwIfAborted();
      deadline.check();

      const verifyOutcome = { received, digestHex: hash.digest("hex") };

      if (verifyOutcome.received < pkg.size) {
        if (
          append &&
          expectedEnd < pkg.size - 1 &&
          verifyOutcome.received === expectedEnd + 1
        ) {
          return "subrange";
        }
        if (!append && offset > 0 && declaredLength === undefined) {
          throw new DownloadIntegrityError(
            "Update package does not match its checksum",
          );
        }
        throw new TruncatedDownloadError(
          `Update package download ended early (${verifyOutcome.received}/${pkg.size} bytes)`,
        );
      }

      if (!sha256DigestsEqual(verifyOutcome.digestHex, pkg.sha256)) {
        if (append && canResetCorruptedPart) {
          etagState.strongEtag = undefined;
          throw new RestartFromZeroError(
            "Resumed partial file failed checksum verification",
          );
        }
        throw new DownloadIntegrityError(
          "Update package does not match its checksum",
        );
      }

      // Re-open the finished .part file safely, verify full on-disk SHA-256,
      // and promote into place with open-handle identity check (POSIX) or
      // post-rename re-verification (Windows) to prevent post-verify swaps.
      await verifyPartAndPromoteSafe(partFile, file, pkg, buildPartOptions());
      signal?.throwIfAborted();
      emitProgress(pkg.size, true);
      return "done";
    } catch (error) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
      // Ensure the write handle closes before any removal so Windows/POSIX
      // never leave an orphan file created behind `rm()`.
      if (fileHandle) {
        await fileHandle.close().catch(() => undefined);
      }
      if (!streamCancelInitiated) {
        await settleWithinTimeout(
          response?.body?.cancel(),
          streamCancelTimeoutMs,
        );
      }

      const mappedError = signal?.aborted
        ? abortReasonToError(signal)
        : attemptAbort.signal.reason instanceof DownloadLimitError ||
            attemptAbort.signal.reason instanceof DownloadTimeoutError
          ? attemptAbort.signal.reason
          : error;

      if (mappedError instanceof DownloadCanceledError) {
        if (canRemovePart()) {
          await rm(partFile, this.#rmOptions()).catch(() => undefined);
        }
      } else if (
        mappedError instanceof UpdateVerificationError ||
        mappedError instanceof RestartFromZeroError
      ) {
        if (canRemovePart()) {
          await removeRegularFileIfSafe(partFile, buildPartOptions()).catch(
            () => undefined,
          );
        }
      }
      throw mappedError;
    } finally {
      clearTimeout(idleTimer);
      deadline.signal.removeEventListener("abort", forwardDeadline);
      deadline.dispose();
      signal?.removeEventListener("abort", forwardAbort);
    }
  }

  // Checks the setup program again, since it waited on disk, then starts it
  // detached so it outlives this app, which it replaces. Keeps staged paths
  // pinned in #activePaths until process exit so a concurrent Storage Manager
  // cleanup can never delete a setup .exe before an isolated daemon proxy
  // launches it.
  async #runSetup(): Promise<void> {
    await this.#withDownloadCleanupLock(async () => {
      const staged = this.#staged;
      if (staged?.mode !== "windows-setup")
        throw new UpdateError("No update is ready");
      const untrackStagedPath = this.#trackActivePath(staged.path);
      const untrackStagedRoot = this.#trackActivePath(
        this.#stagedRootPath(staged),
      );
      const untrackStagedMetadata = this.#trackActivePath(
        stagedMetadataPath(this.#options.downloadDirectory),
      );
      let spawned = false;
      try {
        if (
          !isValidVersion(staged.version) ||
          !verifySignedManifestForStagedUpdate({
            signedManifest: staged.signedManifest,
            mode: "windows-setup",
            version: staged.version,
            pkg: staged.pkg,
            platform: this.#options.platform,
            arch: this.#options.arch,
            publicKey: this.#options.publicKey ?? UPDATE_PUBLIC_KEY,
            compat: {
              ...(staged.requiresCleanRestart !== undefined
                ? { requiresCleanRestart: staged.requiresCleanRestart }
                : {}),
              ...(staged.minCompatibleBridgeProtocol !== undefined
                ? {
                    minCompatibleBridgeProtocol:
                      staged.minCompatibleBridgeProtocol,
                  }
                : {}),
              ...(staged.minCompatibleBackendVersion !== undefined
                ? {
                    minCompatibleBackendVersion:
                      staged.minCompatibleBackendVersion,
                  }
                : {}),
            },
          })
        ) {
          this.#staged = undefined;
          await this.#clearStagedMetadata();
          throw new UpdateVerificationError(
            "Staged Windows setup program failed signed manifest verification",
          );
        }
        const setupInfo = await lstat(staged.path).catch(() => undefined);
        if (
          !setupInfo ||
          setupInfo.isSymbolicLink() ||
          !setupInfo.isFile() ||
          setupInfo.nlink !== 1
        ) {
          this.#staged = undefined;
          await this.#clearStagedMetadata();
          throw new UpdateError("Staged setup program is missing or invalid");
        }
        try {
          const hashed = await sha256RegularFileNoFollow(
            staged.path,
            undefined,
          );
          if (
            hashed.size !== staged.pkg.size ||
            !sha256DigestsEqual(hashed.sha256, staged.pkg.sha256)
          ) {
            throw new UpdateVerificationError(
              "Update package does not match its checksum",
            );
          }
          await this.#verifyWindowsAppSignature(staged.path);
        } catch (error) {
          await this.#discardInvalidStage(stagedRootPath(staged));
          this.#staged = undefined;
          await this.#clearStagedMetadata();
          throw error;
        }
        const launch = resolveIsolatedExecutableSpawn({
          platform: this.#options.platform as NodeJS.Platform,
          daemonExecutable: this.#options.daemonExecutable,
          daemonExists: this.#options.daemonExists,
          executable: staged.path,
          args: SETUP_ARGS,
          detached: true,
          windowed: true,
          noStdio: true,
        });
        const spawn: SpawnSetup = this.#options.spawn ?? spawnProcess;
        const child = spawn(launch.command, launch.args, {
          detached: true,
          stdio: "ignore",
          ...(launch.isolatedViaDaemon ? { windowsHide: true } : {}),
        });
        await new Promise<void>((resolve, reject) => {
          child.once("spawn", resolve);
          child.once("error", reject);
        });
        child.unref();
        spawned = true;
        this.#staged = undefined;
      } finally {
        if (!spawned) {
          untrackStagedPath();
          untrackStagedRoot();
          untrackStagedMetadata();
        }
      }
    });
  }

  // Copies the staged daemon binary outside both installDir and stagedDir so
  // the helper holds no handle inside either directory while swapping them.
  async #runWindowsArchiveApply(
    options: { readonly relaunch?: boolean } = {},
  ): Promise<void> {
    await this.#withDownloadCleanupLock(async () => {
      const staged = this.#staged;
      if (staged?.mode !== "windows-archive")
        throw new UpdateError("No update is ready");
      const sourceHelper = path.join(
        staged.path,
        "resources",
        "computer",
        "linger-computer-daemon.exe",
      );
      const nonce = randomUUID();
      const helperPath = path.join(
        this.#options.downloadDirectory,
        `update-helper-${nonce}.exe`,
      );
      const configPath = path.join(
        this.#options.downloadDirectory,
        `update-apply-${nonce}.json`,
      );
      const logDirectory = this.#options.logDirectory;
      const logPath = path.join(
        logDirectory,
        `update-apply-${staged.version}.log`,
      );
      const untrackHelper = this.#trackActivePath(helperPath);
      const untrackConfig = this.#trackActivePath(configPath);
      const untrackStagedPath = this.#trackActivePath(staged.path);
      const untrackStagedRoot = this.#trackActivePath(stagedRootPath(staged));
      const untrackStagedMetadata = this.#trackActivePath(
        stagedMetadataPath(this.#options.downloadDirectory),
      );
      let spawned = false;
      try {
        await this.#ensureSafeDownloadDirectory();
        await mkdir(logDirectory, { recursive: true, mode: 0o700 });
        try {
          await verifyStagedWindowsArchiveBeforeApply({
            staged,
            platform: this.#options.platform,
            arch: this.#options.arch,
            publicKey: this.#options.publicKey ?? UPDATE_PUBLIC_KEY,
            verifyWindowsAppSignature: (target) =>
              this.#verifyWindowsAppSignature(target),
          });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (!code || !SPAWN_RETRY_CODES.has(code)) {
            await this.#discardInvalidStage(stagedRootPath(staged));
            this.#staged = undefined;
            await this.#clearStagedMetadata();
          }
          throw error;
        }
        const retryDelayMs =
          this.#options.spawnRetryDelayMs ?? SPAWN_RETRY_DELAY_MS;
        await copyFile(sourceHelper, helperPath, fsConstants.COPYFILE_EXCL);
        let copiedDigest:
          | Awaited<ReturnType<typeof sha256RegularFileNoFollow>>
          | undefined;
        for (let attempt = 1; attempt <= SPAWN_MAX_ATTEMPTS; attempt++) {
          try {
            copiedDigest = await sha256RegularFileNoFollow(
              helperPath,
              undefined,
            );
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (
              !code ||
              !SPAWN_RETRY_CODES.has(code) ||
              attempt === SPAWN_MAX_ATTEMPTS
            ) {
              throw error;
            }
            await new Promise<void>((resolve) =>
              setTimeout(resolve, retryDelayMs),
            );
          }
        }
        if (!sha256DigestsEqual(copiedDigest!.sha256, staged.helperSha256)) {
          throw new UpdateVerificationError(
            "Copied Windows update helper failed checksum verification",
          );
        }
        const resultPath = path.join(
          this.#options.downloadDirectory,
          WINDOWS_APPLY_RESULT_FILE,
        );
        await writeFile(
          configPath,
          JSON.stringify({
            parentPid: process.pid,
            installDir: staged.installDir,
            stagedDir: staged.path,
            archivePath: staged.archivePath,
            version: staged.version,
            logPath,
            resultPath,
            stagedSha256: staged.pkg.sha256,
            ...(staged.treeSha256
              ? { stagedTreeSha256: staged.treeSha256 }
              : {}),
            ...(options.relaunch !== undefined
              ? { relaunch: options.relaunch }
              : {}),
          }),
          { mode: 0o600, flag: "wx" },
        );
        const spawnFn: SpawnSetup = this.#options.spawn ?? spawnProcess;
        let child: SetupProcess | undefined;
        for (let attempt = 1; attempt <= SPAWN_MAX_ATTEMPTS; attempt++) {
          try {
            const candidate = spawnFn(
              helperPath,
              [WINDOWS_APPLY_COMMAND, configPath],
              // Windows refuses to rename a directory that is a process's
              // cwd, and LingerX.exe usually runs with installDir as its cwd.
              {
                detached: true,
                stdio: "ignore",
                windowsHide: true,
                cwd: this.#options.downloadDirectory,
              },
            );
            await new Promise<void>((resolve, reject) => {
              candidate.once("spawn", resolve);
              candidate.once("error", reject);
            });
            child = candidate;
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (
              !code ||
              !SPAWN_RETRY_CODES.has(code) ||
              attempt === SPAWN_MAX_ATTEMPTS
            )
              throw error;
            await new Promise<void>((resolve) =>
              setTimeout(resolve, retryDelayMs),
            );
          }
        }
        child!.unref();
        spawned = true;
        this.#staged = undefined;
      } finally {
        if (!spawned) {
          await rm(helperPath, this.#rmOptions()).catch(() => undefined);
          await rm(configPath, this.#rmOptions()).catch(() => undefined);
          untrackHelper();
          untrackConfig();
          untrackStagedPath();
          untrackStagedRoot();
          untrackStagedMetadata();
        }
      }
    });
  }

  async #extractWindowsArchive(
    archive: string,
    version: string,
    pkg: UpdatePackage,
    installDir: string,
    trackPath: (target: string) => void,
    keepSourceArchive = false,
  ): Promise<
    {
      readonly path: string;
      readonly archivePath: string;
      readonly treeSha256: string;
      readonly criticalSha256: string;
    } & VerifiedStagedWindowsApp
  > {
    return stageWindowsArchiveUpdate({
      archive,
      version,
      pkg,
      installDir,
      platform: this.#options.platform,
      keepSourceArchive,
      trackPath,
      discardStage: (stagedDir) => this.#discardInvalidStage(stagedDir),
      extractArchive: (retainedArchive, appDir) =>
        this.#options.extract
          ? this.#options.extract(retainedArchive, appDir)
          : unpackWindowsApp(retainedArchive, appDir, this.#options.platform),
      verifyWindowsAppSignature: (target) =>
        this.#verifyWindowsAppSignature(target),
    });
  }

  #runningWindowsExecutable(): string {
    const install = this.#options.install;
    if (install?.kind === "windows-setup" && install.installDir) {
      if (install.layout === "versioned" && install.versionDir) {
        return path.join(install.versionDir, "LingerX.exe");
      }
      return path.join(install.installDir, "LingerX.exe");
    }
    return process.execPath;
  }

  async #verifyWindowsAppSignature(stagedTarget: string): Promise<void> {
    if (this.#options.verifyWindowsAppSignature) {
      try {
        await this.#options.verifyWindowsAppSignature(stagedTarget);
      } catch (error) {
        throw error instanceof UpdateVerificationError
          ? error
          : new UpdateVerificationError(
              error instanceof Error ? error.message : String(error),
            );
      }
      return;
    }
    if (process.platform !== "win32") return;
    await verifyWindowsAppBundleSignature(
      stagedTarget,
      this.#runningWindowsExecutable(),
      undefined,
      { ...(this.#ctx?.log ? { log: this.#ctx.log } : {}) },
    );
  }

  #expectedUid(): number | undefined {
    if (process.platform === "win32") return undefined;
    return this.#options.currentUid
      ? this.#options.currentUid()
      : process.getuid?.();
  }

  async #verifyMacAppSignature(
    stagedApp: string,
    runningApp: string,
  ): Promise<void> {
    if (this.#options.verifyMacAppSignature) {
      try {
        await this.#options.verifyMacAppSignature(stagedApp, runningApp);
      } catch (error) {
        throw error instanceof UpdateVerificationError
          ? error
          : new UpdateVerificationError(
              error instanceof Error ? error.message : String(error),
            );
      }
      return;
    }
    if (process.platform !== "darwin") return;
    await verifyMacAppBundleSignature(stagedApp, runningApp);
  }

  async #discardInvalidStage(stagedDir: string): Promise<void> {
    try {
      const info = await lstat(stagedDir);
      if (info.isSymbolicLink()) {
        await rm(stagedDir, { force: true });
        return;
      }
      await rm(stagedDir, this.#rmOptions(true));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.#ctx?.log.warn("update.cleanup_failed", {
        error: String(error),
      });
    }
  }

  async #verifyStagedAppBundleOrThrow(
    stagedDir: string,
    runningAppBundle: string,
    expected: {
      readonly version: string;
      readonly pkg: UpdatePackage;
    },
  ): Promise<string> {
    const uid = this.#expectedUid();
    const stagedInfo = await lstat(stagedDir).catch(() => undefined);
    if (
      !stagedInfo ||
      stagedInfo.isSymbolicLink() ||
      !stagedInfo.isDirectory()
    ) {
      throw new UpdateError(
        "Staged update directory is missing or not a real directory",
      );
    }
    verifyPosixOwnerAndMode(stagedInfo, uid, 0o077, "Staged update directory");

    const meta = await readStagedBundleMetadata(stagedDir, uid);
    if (
      meta.version !== expected.version ||
      meta.sha256 !== expected.pkg.sha256 ||
      meta.size !== expected.pkg.size ||
      meta.file !== expected.pkg.file
    ) {
      throw new UpdateError(
        "Staged update metadata does not match the signed release manifest",
      );
    }

    const app = path.join(stagedDir, path.basename(runningAppBundle));
    const appInfo = await lstat(app).catch(() => undefined);
    if (!appInfo || appInfo.isSymbolicLink() || !appInfo.isDirectory()) {
      throw new UpdateError("Staged app bundle is missing or not a directory");
    }
    verifyPosixOwnerAndMode(appInfo, uid, 0o022, "Staged app bundle");

    await verifyMacAppStructure(app, uid);
    const actualManifest = await computeBundleTreeManifest(app, uid);
    if (!manifestsMatch(meta.treeManifest, actualManifest)) {
      throw new UpdateError(
        "Staged app bundle contents do not match the verified file-tree manifest",
      );
    }
    await this.#verifyMacAppSignature(app, runningAppBundle);
    return app;
  }

  async #macosStagingParent(appBundle: string): Promise<string> {
    const bundleParent = path.dirname(appBundle);
    await access(bundleParent, fsConstants.W_OK);
    await this.#ensureSafeDownloadDirectory();
    const [downloadStat, bundleParentStat] = await Promise.all([
      stat(this.#options.downloadDirectory),
      stat(bundleParent),
    ]);
    return downloadStat.dev === bundleParentStat.dev
      ? this.#options.downloadDirectory
      : bundleParent;
  }

  // Unpacks in downloadDirectory when it shares a volume with the installed
  // bundle so /Applications stays clean, falling back to the bundle's parent
  // directory when the two live on different filesystems.
  async #extract(
    archive: string,
    version: string,
    pkg: UpdatePackage,
    trackPath: (target: string) => void,
  ): Promise<string> {
    const appBundle = this.#appBundle();
    const parent = await this.#macosStagingParent(appBundle);
    const staged = path.join(parent, `${STAGED_PREFIX}${version}`);
    trackPath(staged);
    const uid = this.#expectedUid();
    await this.#discardInvalidStage(staged);
    await mkdir(staged, { recursive: true, mode: 0o700 });
    try {
      const stagedInfo = await lstat(staged);
      if (stagedInfo.isSymbolicLink() || !stagedInfo.isDirectory()) {
        throw new UpdateError(
          "Staged update directory is not a regular directory",
        );
      }
      if (process.platform !== "win32") {
        if (uid !== undefined && stagedInfo.uid !== uid) {
          throw new UpdateError(
            "Staged update directory is not owned by the current user",
          );
        }
        await chmod(staged, 0o700);
      }

      await (this.#options.extract ?? untar)(archive, staged);

      const app = path.join(staged, path.basename(appBundle));
      const appInfo = await lstat(app).catch(() => undefined);
      if (!appInfo || appInfo.isSymbolicLink() || !appInfo.isDirectory()) {
        throw new UpdateError("Update package has no app");
      }
      if (process.platform !== "win32") {
        if (uid !== undefined && appInfo.uid !== uid) {
          throw new UpdateError(
            "Staged app bundle is not owned by the current user",
          );
        }
        if ((appInfo.mode & 0o022) !== 0) {
          await chmod(app, appInfo.mode & 0o755);
        }
      }

      await verifyMacAppStructure(app, uid);
      const treeManifest = await computeBundleTreeManifest(app, uid);
      await this.#verifyMacAppSignature(app, appBundle);

      const metadata: StagedBundleMetadata = {
        version,
        sha256: pkg.sha256,
        size: pkg.size,
        file: pkg.file,
        treeManifest,
      };
      await writeStagedBundleMetadataAtomically(staged, metadata);
      return app;
    } catch (error) {
      await this.#discardInvalidStage(staged);
      throw error instanceof UpdateError
        ? error
        : new UpdateError(`Couldn't unpack the update: ${String(error)}`, {
            cause: error,
          });
    }
  }

  async #findReusableStagedAppBundle(
    appBundle: string,
    version: string,
    pkg: UpdatePackage,
  ): Promise<string | undefined> {
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const parent of [
      this.#options.downloadDirectory,
      path.dirname(appBundle),
    ]) {
      const stagedDir = path.join(parent, `${STAGED_PREFIX}${version}`);
      const key = path.resolve(stagedDir);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(stagedDir);
    }
    for (const stagedDir of candidates) {
      const exists = await lstat(stagedDir).catch(() => undefined);
      if (!exists) continue;
      try {
        return await this.#verifyStagedAppBundleOrThrow(stagedDir, appBundle, {
          version,
          pkg,
        });
      } catch (error) {
        this.#ctx?.log.warn("update.staged_invalid", {
          version,
          reason: error instanceof Error ? error.message : String(error),
        });
        await this.#discardInvalidStage(stagedDir);
      }
    }
    return undefined;
  }

  async #isPreservableStartupStage(
    swapParent: string,
    entryName: string,
    install: UpdateInstall,
  ): Promise<boolean> {
    if (install.kind !== "app-bundle") return false;
    if (!entryName.startsWith(STAGED_PREFIX)) return false;
    const version = entryName.slice(STAGED_PREFIX.length);
    if (!isValidVersion(version) || !isValidVersion(this.#options.version)) {
      return false;
    }
    const cmp = compareVersions(version, this.#options.version);
    if (!Number.isFinite(cmp) || cmp <= 0) {
      return false;
    }
    const stagedDir = path.join(swapParent, entryName);
    const uid = this.#expectedUid();
    try {
      const stagedInfo = await lstat(stagedDir);
      if (stagedInfo.isSymbolicLink() || !stagedInfo.isDirectory()) {
        return false;
      }
      verifyPosixOwnerAndMode(
        stagedInfo,
        uid,
        0o077,
        "Staged update directory",
      );
      const meta = await readStagedBundleMetadata(stagedDir, uid);
      if (meta.version !== version) return false;
      const app = path.join(stagedDir, path.basename(install.appBundle));
      const appInfo = await lstat(app);
      if (appInfo.isSymbolicLink() || !appInfo.isDirectory()) return false;
      verifyPosixOwnerAndMode(appInfo, uid, 0o022, "Staged app bundle");
      await verifyMacAppStructure(app, uid);
      return true;
    } catch {
      return false;
    }
  }

  // The running process keeps its open files, so the bundle can be renamed
  // under it. On standard macOS APFS layouts, downloadDirectory and
  // /Applications share one data volume so both renames stay outside
  // /Applications; root- or admin-owned bundles whose cross-directory move
  // returns EACCES/EPERM fall back to a same-directory backup, cross-volume
  // mounts fall back to staging and swapping inside the bundle's parent
  // directory, and a failed second rename always restores the replaced bundle.
  async #swap(): Promise<void> {
    const bundle = this.#appBundle();
    const staged = this.#staged;
    if (staged?.mode !== "app-bundle")
      throw new UpdateError("No update is ready");
    const bundleStat = await lstat(bundle).catch(() => undefined);
    if (
      !bundleStat ||
      bundleStat.isSymbolicLink() ||
      !bundleStat.isDirectory()
    ) {
      throw new UpdateError("Installed app bundle is missing or not a folder");
    }
    const bundleParent = path.dirname(bundle);
    const stagedWrapper = path.dirname(staged.path);
    const [wrapperStat, stagedStat] = await Promise.all([
      path.resolve(stagedWrapper) !== path.resolve(bundleParent)
        ? lstat(stagedWrapper).catch(() => undefined)
        : Promise.resolve({
            isDirectory: () => true,
            isSymbolicLink: () => false,
          }),
      lstat(staged.path).catch(() => undefined),
    ]);
    if (
      !wrapperStat ||
      wrapperStat.isSymbolicLink() ||
      !wrapperStat.isDirectory() ||
      !stagedStat ||
      stagedStat.isSymbolicLink() ||
      !stagedStat.isDirectory()
    ) {
      this.#staged = undefined;
      await this.#clearStagedMetadata();
      throw new UpdateError(
        "Staged update is missing; check for updates again.",
      );
    }
    try {
      await this.#verifyStagedAppBundleOrThrow(stagedWrapper, bundle, {
        version: staged.version,
        pkg: staged.pkg,
      });
    } catch (error) {
      await this.#discardInvalidStage(stagedWrapper);
      this.#staged = undefined;
      await this.#clearStagedMetadata();
      throw error;
    }
    const stagedInBundleParent =
      path.resolve(path.dirname(stagedWrapper)) === path.resolve(bundleParent);
    if (stagedInBundleParent) {
      await this.#swapInDirectory(bundle, staged.path, bundleParent);
    } else {
      await this.#ensureSafeDownloadDirectory();
      try {
        await this.#swapInDirectory(
          bundle,
          staged.path,
          this.#options.downloadDirectory,
          bundleParent,
        );
      } catch (error) {
        if (!isExdev(error)) throw error;
        await this.#swapCrossVolume(bundle, staged.path, staged.version);
      }
    }
    this.#staged = undefined;
    await this.#clearStagedMetadata();
    await this.#discardInvalidStage(stagedWrapper);
  }

  async #swapInDirectory(
    bundle: string,
    stagedApp: string,
    backupDir: string,
    fallbackBackupDir?: string,
  ): Promise<void> {
    const makeOldPath = (dir: string): string =>
      path.join(dir, `${OLD_PREFIX}${Date.now()}-${randomUUID().slice(0, 8)}`);
    let old = makeOldPath(backupDir);
    let untrackOld = this.#trackActivePath(old);
    try {
      await renameSwapEntry(bundle, old);
    } catch (error) {
      untrackOld();
      if (!fallbackBackupDir || !isPermissionDenied(error)) throw error;
      old = makeOldPath(fallbackBackupDir);
      untrackOld = this.#trackActivePath(old);
      try {
        await renameSwapEntry(bundle, old);
      } catch (fallbackError) {
        untrackOld();
        throw fallbackError;
      }
    }
    try {
      await renameSwapEntry(stagedApp, bundle);
    } catch (error) {
      try {
        await renameSwapEntry(old, bundle);
        untrackOld();
      } catch (restoreError) {
        this.#ctx?.log.error("update.swap_restore_failed", {
          swap_error: String(error),
          restore_error: String(restoreError),
          backup_path: old,
        });
        throw new UpdateError(
          `Couldn't complete the update swap (${String(error)}) and couldn't restore the previous bundle (${String(restoreError)})`,
        );
      }
      throw error;
    }
  }

  async #swapCrossVolume(
    bundle: string,
    stagedApp: string,
    version: string,
  ): Promise<void> {
    const bundleParent = path.dirname(bundle);
    const fallbackWrapper = path.join(
      bundleParent,
      `${STAGED_PREFIX}${version}-${randomUUID()}`,
    );
    const untrackFallback = this.#trackActivePath(fallbackWrapper);
    try {
      await mkdir(fallbackWrapper, { mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(fallbackWrapper, 0o700);
      }
      const fallbackApp = path.join(fallbackWrapper, path.basename(bundle));
      if (
        this.#options.platform === "darwin" &&
        process.platform === "darwin" &&
        !this.#options.extract
      ) {
        await run("/usr/bin/ditto", ["--", stagedApp, fallbackApp]);
      } else {
        await cp(stagedApp, fallbackApp, {
          recursive: true,
          verbatimSymlinks: true,
        });
      }
      await this.#swapInDirectory(bundle, fallbackApp, bundleParent);
    } finally {
      await rm(fallbackWrapper, { recursive: true, force: true }).catch(
        () => undefined,
      );
      untrackFallback();
    }
  }

  #appBundle(): string {
    const install = this.#options.install;
    if (install?.kind !== "app-bundle")
      throw new UpdateError("This installation has no app bundle");
    return install.appBundle;
  }

  #normalizeCleanupPath(target: string): string {
    return normalizeCleanupPath(this.#options.platform, target);
  }

  #trackActivePath(target: string): () => void {
    const normalized = this.#normalizeCleanupPath(target);
    this.#activePaths.add(normalized);
    return () => {
      this.#activePaths.delete(normalized);
    };
  }

  #stagedRootPath(staged: StagedUpdate): string {
    return stagedRootPath(staged);
  }

  async #stagedExists(staged: StagedUpdate): Promise<boolean> {
    const entry = await lstat(staged.path).catch(() => undefined);
    if (staged.mode === "windows-setup") {
      return entry?.isFile() === true && !entry.isSymbolicLink();
    }
    if (!entry?.isDirectory() || entry.isSymbolicLink()) return false;
    if (staged.mode === "windows-archive") {
      const archiveEntry = await lstat(staged.archivePath).catch(
        () => undefined,
      );
      return archiveEntry?.isFile() === true && !archiveEntry.isSymbolicLink();
    }
    return true;
  }

  async #removeStaged(
    staged: StagedUpdate,
    keep?: StagedUpdate,
  ): Promise<void> {
    const target = stagedRootPath(staged);
    if (
      !(
        keep &&
        this.#normalizeCleanupPath(stagedRootPath(keep)) ===
          this.#normalizeCleanupPath(target)
      )
    ) {
      await rm(target, this.#rmOptions(staged.mode !== "windows-setup")).catch(
        (error) => {
          this.#ctx?.log.warn("update.cleanup_failed", {
            error: String(error),
          });
        },
      );
    }
    if (staged.mode === "windows-archive" && staged.archivePath) {
      const keepArchive =
        keep?.mode === "windows-archive" ? keep.archivePath : undefined;
      const retainedArchive = this.#retainedFailedWindowsStage?.archivePath;
      const normalizedArchive = this.#normalizeCleanupPath(staged.archivePath);
      if (
        (!keepArchive ||
          this.#normalizeCleanupPath(keepArchive) !== normalizedArchive) &&
        (!retainedArchive ||
          this.#normalizeCleanupPath(retainedArchive) !== normalizedArchive)
      ) {
        await rm(staged.archivePath, this.#rmOptions()).catch((error) => {
          this.#ctx?.log.warn("update.cleanup_failed", {
            error: String(error),
          });
        });
      }
    }
    if (staged.mode !== "windows-setup") {
      await this.#discardInvalidStage(target);
      return;
    }
    await rm(target, this.#rmOptions(false)).catch((error) => {
      this.#ctx?.log.warn("update.cleanup_failed", { error: String(error) });
    });
  }

  #writeStagedMetadata(
    staged: StagedUpdate,
    isCurrent: () => boolean = () => this.#staged === staged,
  ): Promise<void> {
    return writeStagedMetadata({
      downloadDirectory: this.#options.downloadDirectory,
      platform: fsRetryPlatform(this.#options.platform),
      staged,
      ...(staged.mode === "app-bundle"
        ? { targetBundle: this.#appBundle() }
        : {}),
      isCurrent,
      trackActivePath: (target) => this.#trackActivePath(target),
      ...(this.#ctx?.log ? { log: this.#ctx.log } : {}),
    });
  }

  #clearStagedMetadata(): Promise<void> {
    return clearStagedMetadata({
      downloadDirectory: this.#options.downloadDirectory,
      platform: fsRetryPlatform(this.#options.platform),
    });
  }

  async #restoreStaged(generation: number): Promise<void> {
    const restored = await restorePersistedStagedUpdate({
      currentVersion: this.#options.version,
      downloadDirectory: this.#options.downloadDirectory,
      platform: this.#options.platform,
      arch: this.#options.arch,
      publicKey: this.#options.publicKey ?? UPDATE_PUBLIC_KEY,
      install: this.#options.install,
      verifyWindowsAppSignature: (target) =>
        this.#verifyWindowsAppSignature(target),
      ...(this.#ctx?.log ? { log: this.#ctx.log } : {}),
    });
    if (!restored || this.#generation !== generation || this.#staged) return;
    if (restored.mode === "app-bundle") {
      const stagedWrapper = path.dirname(restored.path);
      try {
        await this.#verifyStagedAppBundleOrThrow(
          stagedWrapper,
          this.#appBundle(),
          { version: restored.version, pkg: restored.pkg },
        );
      } catch (error) {
        this.#ctx?.log.warn("update.staged_restore_rejected", {
          version: restored.version,
          reason: error instanceof Error ? error.message : String(error),
        });
        await this.#discardInvalidStage(stagedWrapper);
        await this.#clearStagedMetadata();
        return;
      }
      if (this.#generation !== generation || this.#staged) return;
    }
    this.#staged = restored;
    this.#setState({ kind: "ready", version: restored.version });
  }

  #protectedCleanupPaths(): Set<string> {
    const protectedPaths = new Set<string>(this.#activePaths);
    const staged = this.#staged;
    if (staged) {
      protectedPaths.add(this.#normalizeCleanupPath(staged.path));
      protectedPaths.add(this.#normalizeCleanupPath(stagedRootPath(staged)));
      if (staged.mode === "windows-archive" && staged.archivePath) {
        protectedPaths.add(this.#normalizeCleanupPath(staged.archivePath));
      }
      protectedPaths.add(
        this.#normalizeCleanupPath(
          stagedMetadataPath(this.#options.downloadDirectory),
        ),
      );
    }
    if (this.#retainedFailedWindowsStage) {
      protectedPaths.add(
        this.#normalizeCleanupPath(
          this.#retainedFailedWindowsStage.archivePath,
        ),
      );
    }
    return protectedPaths;
  }

  #isProtectedCleanupPath(candidate: string): boolean {
    const normalized = this.#normalizeCleanupPath(candidate);
    const prefixSlash = normalized.endsWith("/")
      ? normalized
      : `${normalized}/`;
    const prefixBackslash = normalized.endsWith("\\")
      ? normalized
      : `${normalized}\\`;
    for (const protectedPath of this.#protectedCleanupPaths()) {
      if (
        protectedPath === normalized ||
        protectedPath.startsWith(prefixSlash) ||
        protectedPath.startsWith(prefixBackslash)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Releases a startup hold on `.LingerX-old-*` / `.Linger-old-*` bundle
   * cleanup once deferred background daemon/backend rotation completes.
   */
  requestDeferredCleanup(): void {
    if (this.#stopped) return;
    const canReplaced = this.#canCleanupReplacedBundlesNow();
    const runReplaced = this.#deferredReplacedCleanup && canReplaced;
    const runWindowsVersioned =
      this.#deferredWindowsVersionedCleanup &&
      canReplaced &&
      this.#isCurrentVersionStartupVerifiedNow();
    if (!runReplaced && !runWindowsVersioned) return;
    if (runReplaced) this.#deferredReplacedCleanup = false;
    if (runWindowsVersioned) this.#deferredWindowsVersionedCleanup = false;
    void this.#cleanup({
      preserveVerifiedNewer: this.#allowPreserveStaged,
    });
  }

  #scheduleCleanup(generation: number, delayMs: number): void {
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    if (this.#generation !== generation || this.#cleanupOnce) return;
    this.#cleanupTimer = setTimeout(() => {
      this.#cleanupTimer = undefined;
      if (this.#generation !== generation) return;
      void this.#runCleanupOnce();
    }, delayMs);
    this.#cleanupTimer.unref?.();
  }

  #runCleanupOnce(): Promise<void> {
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    if (!this.#cleanupOnce) {
      this.#cleanupRunning = true;
      this.#cleanupOnce = (async () => {
        if (this.#restorePromise) await this.#restorePromise;
        await this.#cleanup({
          preserveVerifiedNewer: this.#allowPreserveStaged,
        });
      })().finally(() => {
        this.#cleanupRunning = false;
      });
    }
    return this.#cleanupOnce;
  }

  async #cleanupWithOptions(options: {
    readonly preserveVerifiedNewer: boolean;
  }): Promise<void> {
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    if (!this.#cleanupOnce) {
      this.#cleanupRunning = true;
      const pending = (async () => {
        if (this.#restorePromise) await this.#restorePromise;
        await this.#cleanup(options);
      })().finally(() => {
        this.#cleanupRunning = false;
      });
      this.#cleanupOnce = pending;
      await pending;
      return;
    }
    await this.#cleanupOnce;
    if (!options.preserveVerifiedNewer && this.#preservedStaged) {
      this.#preservedStaged = false;
      this.#cleanupRunning = true;
      try {
        await this.#cleanup(options);
      } finally {
        this.#cleanupRunning = false;
      }
    }
  }

  #rmOptions(recursive = false): ReturnType<typeof rmOptionsForPlatform> {
    return rmOptionsForPlatform(
      fsRetryPlatform(this.#options.platform),
      recursive,
    );
  }

  async #isPreservablePartialDownload(
    dir: string,
    name: string,
  ): Promise<boolean> {
    if (!RESUMABLE_PART_RE.test(name)) return false;
    const candidate = path.join(dir, name);
    const info = await lstat(candidate).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
      return false;
    }
    if (process.platform !== "win32") {
      const uid = this.#expectedUid();
      if (uid !== undefined && info.uid !== uid) return false;
      if ((info.mode & 0o077) !== 0) return false;
    }
    return true;
  }

  #downloadCleanupChain: Promise<void> = Promise.resolve();

  async #withDownloadCleanupLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.#downloadCleanupChain;
    this.#downloadCleanupChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async #isProtectedDownloadCandidate(
    downloadDir: string,
    name: string,
    candidate: string,
  ): Promise<boolean> {
    if (this.#isProtectedCleanupPath(candidate)) {
      return true;
    }
    const preserveVerifiedNewer = this.#allowPreserveStaged;
    const install = this.#options.install;
    const isWindows = this.#options.platform === "win32";
    const normalize = (value: string): string =>
      isWindows ? value.toLowerCase() : value;
    const oldPrefixes = [OLD_PREFIX, LEGACY_OLD_PREFIX].map(normalize);
    const stagedPrefixes = [STAGED_PREFIX, LEGACY_STAGED_PREFIX].map(normalize);
    const normalized = normalize(name);
    if (oldPrefixes.some((prefix) => normalized.startsWith(prefix))) {
      const allowReplaced = this.#options.canCleanupReplacedBundles
        ? this.#options.canCleanupReplacedBundles()
        : true;
      if (!allowReplaced) {
        this.#deferredReplacedCleanup = true;
        return true;
      }
    }
    if (
      preserveVerifiedNewer &&
      install &&
      stagedPrefixes.some((prefix) => normalized.startsWith(prefix)) &&
      (await this.#isPreservableStartupStage(downloadDir, name, install))
    ) {
      return true;
    }
    if (
      preserveVerifiedNewer &&
      (await this.#isPreservablePartialDownload(downloadDir, name))
    ) {
      return true;
    }
    return false;
  }

  async #collectStaleDownloadPlan(budget?: UpdaterScanBudget): Promise<{
    readonly cleanable: readonly {
      readonly name: string;
      readonly targetPath: string;
      readonly bytes: number;
    }[];
    readonly protectedItems: number;
    readonly truncated: boolean;
  }> {
    const cleanable: Array<{
      readonly name: string;
      readonly targetPath: string;
      readonly bytes: number;
    }> = [];
    let protectedItems = 0;
    let truncated = false;
    const now = () => this.#now();
    const downloadDir = this.#options.downloadDirectory;
    const downloadInfo = await lstat(downloadDir).catch(() => undefined);
    if (
      !downloadInfo ||
      downloadInfo.isSymbolicLink() ||
      !downloadInfo.isDirectory()
    ) {
      return { cleanable, protectedItems, truncated };
    }

    const names: string[] = [];
    try {
      const dir = await opendir(downloadDir, { bufferSize: 128 });
      try {
        for await (const entry of dir) {
          if (budget) {
            if (now() > budget.deadlineMs || budget.remainingEntries <= 0) {
              budget.truncated = true;
              truncated = true;
              break;
            }
            budget.remainingEntries -= 1;
          }
          names.push(entry.name);
        }
      } finally {
        await dir.close().catch(() => {});
      }
    } catch {
      return { cleanable, protectedItems, truncated };
    }

    for (const name of names) {
      // P2-3: Enforce global scan deadline inside the per-item inspection loop too.
      if (budget && now() > budget.deadlineMs) {
        budget.truncated = true;
        truncated = true;
        break;
      }
      const candidate = path.join(downloadDir, name);
      if (
        await this.#isProtectedDownloadCandidate(downloadDir, name, candidate)
      ) {
        protectedItems += 1;
        continue;
      }
      if (budget && now() > budget.deadlineMs) {
        budget.truncated = true;
        truncated = true;
        break;
      }
      const info = await lstat(candidate).catch(() => undefined);
      if (!info || info.isSymbolicLink()) {
        protectedItems += 1;
        continue;
      }
      let bytes = 0;
      if (info.isFile()) {
        bytes = info.size;
      } else if (info.isDirectory()) {
        const measured = await measureRegularBytesNoFollow(
          candidate,
          0,
          budget,
          now,
        );
        bytes = measured.bytes;
        if (measured.truncated) {
          truncated = true;
        }
      }
      cleanable.push({ name, targetPath: candidate, bytes });
    }

    return { cleanable, protectedItems, truncated };
  }

  #canCleanupReplacedBundlesNow(): boolean {
    return this.#options.canCleanupReplacedBundles
      ? this.#options.canCleanupReplacedBundles()
      : true;
  }

  #isCurrentVersionStartupVerifiedNow(): boolean {
    return this.#options.isCurrentVersionStartupVerified
      ? this.#options.isCurrentVersionStartupVerified()
      : false;
  }

  #isReplacedBundleName(name: string): boolean {
    const isWindows = this.#options.platform === "win32";
    const normalized = isWindows ? name.toLowerCase() : name;
    const oldPrefixes = [OLD_PREFIX, LEGACY_OLD_PREFIX].map((prefix) =>
      isWindows ? prefix.toLowerCase() : prefix,
    );
    return oldPrefixes.some((prefix) => normalized.startsWith(prefix));
  }

  /**
   * Inspects expired files inside `downloadDirectory` using the updater's own
   * active, staged (including pending Windows setup `.exe`), and resumable
   * protection rules while sharing the caller's global scan budget.
   */
  async inspectStaleUpdateDownloads(
    budget?: UpdaterScanBudget,
  ): Promise<UpdaterStaleDownloadsInspection> {
    const plan = await this.#collectStaleDownloadPlan(budget);
    const reclaimableBytes = plan.cleanable.reduce(
      (sum, item) => sum + item.bytes,
      0,
    );
    return {
      reclaimableBytes,
      cleanableItems: plan.cleanable.length,
      protectedItems: plan.protectedItems,
      truncated: plan.truncated,
    };
  }

  /**
   * Removes only verified stale update downloads while serialized against
   * `#cleanup`, `#runSetup`, and `#runWindowsArchiveApply`, re-checking live
   * active/staged/replaced-bundle protection right before and throughout every
   * deletion.
   */
  async pruneStaleUpdateDownloads(): Promise<UpdaterStaleDownloadsPruneResult> {
    return await this.#withDownloadCleanupLock(async () => {
      const downloadDir = this.#options.downloadDirectory;
      const plan = await this.#collectStaleDownloadPlan();
      let freedBytes = 0;
      let cleanedItems = 0;
      let skippedActiveItems = plan.protectedItems;
      const errors: string[] = [];

      for (const item of plan.cleanable) {
        // Re-check ALL live protection rules right before deleting to eliminate
        // TOCTOU races with canCleanupReplacedBundles, downloads, or staging.
        if (
          await this.#isProtectedDownloadCandidate(
            downloadDir,
            item.name,
            item.targetPath,
          )
        ) {
          skippedActiveItems += 1;
          continue;
        }
        const isReplacedBundle = this.#isReplacedBundleName(item.name);
        const shouldContinue = (): boolean => {
          if (this.#isProtectedCleanupPath(item.targetPath)) return false;
          if (isReplacedBundle && !this.#canCleanupReplacedBundlesNow()) {
            this.#deferredReplacedCleanup = true;
            return false;
          }
          return true;
        };
        try {
          const outcome = await removeTreeNoFollowCounted(item.targetPath, 0, {
            shouldContinue,
            unlinkSymlinks: isReplacedBundle,
          });
          freedBytes += outcome.freedBytes;
          if (outcome.removed) {
            cleanedItems += 1;
          } else if (outcome.skippedSymlink || outcome.aborted) {
            skippedActiveItems += 1;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            skippedActiveItems += 1;
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }

      return {
        freedBytes,
        cleanedItems,
        skippedActiveItems,
        errors,
      };
    });
  }

  // Leftovers from an earlier update: downloads, the replaced bundle and
  // unused stages in downloadDirectory as well as legacy .LingerX-old-* /
  // .Linger-old-* and .LingerX-update-* / .Linger-update-* entries beside the
  // installed app. Active downloads and any currently staged update stay
  // untouched.
  async #cleanup(options?: {
    readonly preserveVerifiedNewer?: boolean;
  }): Promise<void> {
    await this.#withDownloadCleanupLock(async () => {
      await this.#cleanupUnlocked(options);
    });
  }

  async #cleanupUnlocked(options?: {
    readonly preserveVerifiedNewer?: boolean;
  }): Promise<void> {
    const preserveVerifiedNewer =
      options?.preserveVerifiedNewer ?? this.#allowPreserveStaged;
    const seen = new Set<string>();
    const leftovers: Array<{
      readonly path: string;
      readonly isReplacedBundle: boolean;
    }> = [];
    const collect = (candidate: string, isReplacedBundle: boolean): void => {
      const normalized = this.#normalizeCleanupPath(candidate);
      if (seen.has(normalized) || this.#isProtectedCleanupPath(candidate)) {
        return;
      }
      seen.add(normalized);
      leftovers.push({ path: candidate, isReplacedBundle });
    };
    const install = this.#options.install;
    const isWindows = this.#options.platform === "win32";
    const normalize = (value: string): string =>
      isWindows ? value.toLowerCase() : value;
    const oldPrefixes = [OLD_PREFIX, LEGACY_OLD_PREFIX].map(normalize);
    const stagedPrefixes = [STAGED_PREFIX, LEGACY_STAGED_PREFIX].map(normalize);
    try {
      const downloadInfo = await lstat(this.#options.downloadDirectory);
      if (downloadInfo.isSymbolicLink() || !downloadInfo.isDirectory()) {
        this.#ctx?.log.warn("update.cleanup_failed", {
          error: "Update download directory is not a regular directory",
        });
      } else {
        for (const name of await readdir(this.#options.downloadDirectory)) {
          const normalized = normalize(name);
          const isOld = oldPrefixes.some((prefix) =>
            normalized.startsWith(prefix),
          );
          if (isOld) {
            if (!this.#canCleanupReplacedBundlesNow()) {
              this.#deferredReplacedCleanup = true;
              continue;
            }
          }
          if (
            preserveVerifiedNewer &&
            install &&
            stagedPrefixes.some((prefix) => normalized.startsWith(prefix)) &&
            (await this.#isPreservableStartupStage(
              this.#options.downloadDirectory,
              name,
              install,
            ))
          ) {
            this.#preservedStaged = true;
            continue;
          }
          if (
            preserveVerifiedNewer &&
            (await this.#isPreservablePartialDownload(
              this.#options.downloadDirectory,
              name,
            ))
          ) {
            this.#preservedStaged = true;
            continue;
          }
          collect(path.join(this.#options.downloadDirectory, name), isOld);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#ctx?.log.warn("update.cleanup_failed", { error: String(error) });
    }
    try {
      const swapParent =
        install?.kind === "app-bundle"
          ? path.dirname(install.appBundle)
          : install?.kind === "windows-setup" && install.installDir
            ? path.dirname(install.installDir)
            : undefined;
      if (swapParent) {
        for (const name of await readdir(swapParent)) {
          const normalized = normalize(name);
          if (oldPrefixes.some((prefix) => normalized.startsWith(prefix))) {
            if (!this.#canCleanupReplacedBundlesNow()) {
              this.#deferredReplacedCleanup = true;
              continue;
            }
            collect(path.join(swapParent, name), true);
          } else if (
            stagedPrefixes.some((prefix) => normalized.startsWith(prefix))
          ) {
            if (
              preserveVerifiedNewer &&
              install &&
              (await this.#isPreservableStartupStage(swapParent, name, install))
            ) {
              this.#preservedStaged = true;
              continue;
            }
            collect(path.join(swapParent, name), false);
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#ctx?.log.warn("update.cleanup_failed", { error: String(error) });
    }
    for (const leftover of leftovers) {
      if (this.#isProtectedCleanupPath(leftover.path)) continue;
      // P1-3: Re-verify live replaced-bundle permission right before and
      // throughout every deletion so a mid-cleanup hold stops removal at once.
      if (leftover.isReplacedBundle && !this.#canCleanupReplacedBundlesNow()) {
        this.#deferredReplacedCleanup = true;
        continue;
      }
      try {
        const info = await lstat(leftover.path).catch(() => undefined);
        if (!info) continue;
        if (info.isSymbolicLink()) {
          await rm(leftover.path, { force: true });
        } else if (leftover.isReplacedBundle) {
          const shouldContinue = (): boolean => {
            if (this.#isProtectedCleanupPath(leftover.path)) return false;
            if (!this.#canCleanupReplacedBundlesNow()) {
              this.#deferredReplacedCleanup = true;
              return false;
            }
            return true;
          };
          await removeTreeNoFollowCounted(leftover.path, 0, {
            shouldContinue,
            unlinkSymlinks: true,
          });
        } else {
          await rm(leftover.path, this.#rmOptions(true));
        }
      } catch (error) {
        this.#ctx?.log.warn("update.cleanup_failed", {
          error: String(error),
        });
      }
    }
    // P1-3: Re-verify live replaced-bundle permission right before callback.
    if (this.#options.onCleanupReplacedBundlesAllowed) {
      if (!this.#canCleanupReplacedBundlesNow()) {
        this.#deferredReplacedCleanup = true;
      } else {
        await Promise.resolve(
          this.#options.onCleanupReplacedBundlesAllowed(),
        ).catch((error) => {
          this.#ctx?.log.warn("update.staged_runtime_cleanup_failed", {
            error: String(error),
          });
        });
      }
    }
    const versionedInstall = this.#options.install;
    if (
      this.#options.platform === "win32" &&
      versionedInstall?.kind === "windows-setup" &&
      versionedInstall.layout === "versioned" &&
      versionedInstall.installDir &&
      versionedInstall.versionDir
    ) {
      const startupVerified = this.#isCurrentVersionStartupVerifiedNow();
      if (!this.#canCleanupReplacedBundlesNow() || !startupVerified) {
        this.#deferredWindowsVersionedCleanup = true;
      } else {
        this.#deferredWindowsVersionedCleanup = false;
        await cleanupVersionedWindowsInstall({
          installDir: versionedInstall.installDir,
          runningVersionDir: versionedInstall.versionDir,
          startupVerified,
          ...(this.#rollbackProtectedWindowsDir
            ? { protectedDirs: new Set([this.#rollbackProtectedWindowsDir]) }
            : {}),
          platform: "win32",
          ...(this.#ctx?.log ? { log: this.#ctx.log } : {}),
        });
      }
    }
  }

  // Sets the state and tells the person once per version.
  #announce(state: AnnouncedUpdate): void {
    this.#setState(state);
    if (this.#announced.has(state.version)) return;
    this.#announced.add(state.version);
    this.#options.announce?.(state);
  }

  #nextRetryDelayMs(): number {
    const base = this.#options.retryDelayMs ?? RETRY_DELAY_MS;
    const cap = Math.max(0, base, this.#effectiveCheckIntervalMs());
    if (base <= 0) return 0;
    const exponent = Math.min(
      Math.max(0, this.#consecutiveCheckFailures - 1),
      30,
    );
    return Math.min(base * 2 ** exponent, cap);
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #cooldownMs(): number {
    const raw = this.#options.updateCooldownMs;
    if (raw === undefined) return DEFAULT_UPDATE_COOLDOWN_MS;
    return Number.isFinite(raw) && raw >= 0
      ? Math.floor(raw)
      : DEFAULT_UPDATE_COOLDOWN_MS;
  }

  #remainingCooldownMs(): number {
    const cooldownMs = this.#cooldownMs();
    if (cooldownMs <= 0 || !this.#ctx) return 0;
    const installedAt = this.#ctx.config.get().lastUpdateInstall?.installedAt;
    if (!installedAt) return 0;
    const installedMs = Date.parse(installedAt);
    if (!Number.isFinite(installedMs)) return 0;
    const elapsed = this.#now() - installedMs;
    if (elapsed < 0 || elapsed >= cooldownMs) return 0;
    return cooldownMs - elapsed;
  }

  #recordInstalledUpdate(
    version: string,
    forced: boolean,
    interruptedRuns: number,
  ): void {
    const previousVersion = isValidVersion(this.#options.version)
      ? this.#options.version
      : undefined;
    this.#ctx?.config.update({
      lastUpdateInstall: {
        version,
        ...(previousVersion && previousVersion !== version
          ? { previousVersion }
          : {}),
        installedAt: new Date(this.#now()).toISOString(),
        forced,
        ...(interruptedRuns > 0 ? { interruptedRuns } : {}),
        mode: "shell",
      },
    });
  }

  #recordPostRestartRecovery(ctx: ModuleContext): void {
    const last = ctx.config.get().lastUpdateInstall;
    if (!last || last.recoveredAt) return;
    if (
      !isValidVersion(this.#options.version) ||
      !isValidVersion(last.version) ||
      compareVersions(this.#options.version, last.version) < 0
    ) {
      return;
    }
    const recoveredAt = new Date(this.#now()).toISOString();
    ctx.log.info("update.post_restart_completed", {
      version: this.#options.version,
      installed_version: last.version,
      installed_at: last.installedAt,
      forced: last.forced === true,
      interrupted_runs: last.interruptedRuns ?? 0,
    });
    ctx.config.update({
      lastUpdateInstall: {
        ...last,
        recoveredAt,
      },
    });
  }

  #deferUntilCooldown(version: string, delayMs: number): void {
    this.#prepareAbort?.abort();
    this.#clearWaitListener();
    this.#setState({ kind: "waiting", version });
    const generation = this.#generation;
    this.#cooldownTimer = setTimeout(() => {
      this.#cooldownTimer = undefined;
      if (
        this.#stopped ||
        this.#generation !== generation ||
        this.#state.kind !== "waiting"
      ) {
        return;
      }
      void this.install();
    }, delayMs);
    this.#cooldownTimer.unref?.();
  }

  #escalationThreshold(): number {
    const raw = this.#options.failureEscalationThreshold;
    if (raw === undefined) return DEFAULT_CHECK_FAILURE_ESCALATION_THRESHOLD;
    return Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_CHECK_FAILURE_ESCALATION_THRESHOLD;
  }

  #clearCheckFailures(): void {
    if (this.#consecutiveCheckFailures > 0 && this.#ctx) {
      this.#ctx.log.info("update.check_recovered", {
        previous_failures: this.#consecutiveCheckFailures,
        ...(this.#suppressedCheckFailures > 0
          ? { suppressed_failures: this.#suppressedCheckFailures }
          : {}),
      });
    }
    this.#consecutiveCheckFailures = 0;
    this.#lastCheckFailure = undefined;
    this.#escalatedCheckFailure = undefined;
    this.#suppressedCheckFailures = 0;
    this.#lastErrorCategory = undefined;
    this.#lastErrorHost = undefined;
    this.#lastHttpStatus = undefined;
  }

  // Deduplicates repeated identical check errors so an offline or blocked
  // environment does not flood desktop logs across backoff retries, while
  // attaching structured target/status metadata and escalating persistent runs.
  // Background checks stay silent in UI/tray state and preserve the last known
  // state while backing off.
  #failCheck(
    error: unknown,
    fallbackUrl: URL | undefined,
    options: {
      readonly preserveReady: boolean;
      readonly silent: boolean;
      readonly previousState: UpdateState;
      readonly phase: DesktopUpdateFailurePhase;
      readonly failedVersion?: string;
    },
    version?: string,
    failureDetails?: DownloadFailureDetails,
  ): void {
    const diag = classifyUpdateCheckError(error, { url: fallbackUrl });
    const rawMessage =
      error instanceof UpdateError ||
      error instanceof ManifestError ||
      error instanceof UpdateFetchError
        ? error.message
        : diag.message;
    const message = sanitizeUpdateErrorText(rawMessage);
    const errorKind: DesktopUpdateErrorKind =
      failureDetails?.errorKind ??
      (error instanceof UpdateVerificationError ||
      error instanceof ManifestError
        ? "verification"
        : diag.errorCategory === "http_403" || diag.errorCategory === "http_4xx"
          ? "http"
          : diag.errorCategory === "network" ||
              diag.errorCategory === "timeout" ||
              diag.errorCategory === "dns" ||
              diag.errorCategory === "tls" ||
              diag.errorCategory === "http_5xx" ||
              diag.errorCategory === "restricted_ip" ||
              diag.errorCategory === "redirect_blocked"
            ? "network"
            : classifyDownloadError(error).errorKind);
    this.#consecutiveCheckFailures += 1;
    this.#lastErrorCategory = diag.errorCategory;
    this.#lastErrorHost = diag.host;
    this.#lastHttpStatus = diag.httpStatus;
    const retryMs = this.#nextRetryDelayMs();
    const threshold = this.#escalationThreshold();
    const baseFields: Record<string, unknown> = {
      error: message,
      error_category: diag.errorCategory,
      error_kind: errorKind,
      background: options.silent,
      ...(diag.url ? { url: diag.url } : {}),
      ...(diag.host ? { host: diag.host } : {}),
      ...(diag.finalUrl ? { final_url: diag.finalUrl } : {}),
      ...(diag.httpStatus !== undefined
        ? { http_status: diag.httpStatus }
        : {}),
      consecutive_failures: this.#consecutiveCheckFailures,
      retry_ms: retryMs,
    };
    if (message !== this.#lastCheckFailure) {
      this.#ctx!.log.warn("update.check_failed", {
        ...baseFields,
        ...(this.#suppressedCheckFailures > 0
          ? { suppressed_failures: this.#suppressedCheckFailures }
          : {}),
      });
      this.#lastCheckFailure = message;
      this.#suppressedCheckFailures = 0;
    } else {
      this.#suppressedCheckFailures += 1;
    }
    if (
      this.#consecutiveCheckFailures >= threshold &&
      this.#escalatedCheckFailure !== message
    ) {
      this.#escalatedCheckFailure = message;
      this.#ctx!.log.error("update.check_escalated", {
        ...baseFields,
        threshold,
        diagnostic: formatEscalatedCheckDiagnostic(
          { ...diag, message },
          this.#consecutiveCheckFailures,
        ),
      });
    }
    if (options.preserveReady) return;
    if (options.silent) {
      // Valid ready stages are preserved above via `options.preserveReady`; if
      // the staged installer vanished and cleared `#staged`, never resurrect a
      // stale `ready` state.
      const restored: UpdateState =
        options.previousState.kind === "checking" ||
        options.previousState.kind === "downloading" ||
        options.previousState.kind === "ready"
          ? { kind: "idle" }
          : options.previousState;
      if (this.#state !== restored) {
        this.#setState(restored);
      }
      return;
    }
    this.#setFailed(message, options.phase, version, {
      errorKind,
      errorCode: classifyUpdateError(error),
      ...(options.phase === "install" && options.failedVersion
        ? { failedVersion: options.failedVersion }
        : {}),
      ...(failureDetails?.resumedBytes !== undefined
        ? { resumedBytes: failureDetails.resumedBytes }
        : {}),
      ...(failureDetails?.bytesTotal !== undefined
        ? { bytesTotal: failureDetails.bytesTotal }
        : {}),
      ...(failureDetails?.attempts !== undefined
        ? { attempts: failureDetails.attempts }
        : {}),
    });
  }

  #fail(event: string, error: unknown, version?: string): void {
    const raw =
      error instanceof UpdateError || error instanceof ManifestError
        ? error.message
        : String(error);
    const message = sanitizeUpdateErrorText(raw);
    const errorKind: DesktopUpdateErrorKind =
      error instanceof UpdateVerificationError || error instanceof ManifestError
        ? "verification"
        : "unknown";
    this.#ctx!.log.warn(event, { error: message, error_kind: errorKind });
    this.#setFailed(message, "install", version, {
      errorKind,
      errorCode: classifyUpdateError(error),
      ...(version ? { failedVersion: version } : {}),
    });
  }

  #setFailed(
    error: string,
    phase: DesktopUpdateFailurePhase,
    version?: string,
    details?: DownloadFailureDetails & {
      readonly errorCode?: UpdateFailureCode;
      readonly failedVersion?: string;
    },
  ): void {
    this.#setState({
      kind: "failed",
      error,
      phase,
      ...(details?.errorCode ? { errorCode: details.errorCode } : {}),
      ...(details?.failedVersion
        ? { failedVersion: details.failedVersion }
        : {}),
      ...(version ? { version } : {}),
      ...(details?.errorKind ? { errorKind: details.errorKind } : {}),
      ...(details?.resumedBytes !== undefined && details.resumedBytes > 0
        ? { resumedBytes: details.resumedBytes }
        : {}),
      ...(details?.bytesTotal !== undefined && details.bytesTotal > 0
        ? { bytesTotal: details.bytesTotal }
        : {}),
      ...(details?.attempts !== undefined && details.attempts > 0
        ? { attempts: details.attempts }
        : {}),
    });
  }

  #setState(state: UpdateState): void {
    this.#state = state;
    if (
      state.kind !== "downloading" ||
      this.#downloadProgress?.version !== state.version
    ) {
      this.#downloadProgress = undefined;
      this.#lastProgressPercent = -1;
    }
    this.#ctx?.bus.emit("update.changed", state.kind);
  }
}

// The bundle that contains this executable on macOS, e.g.
// /Applications/Linger.app for /Applications/Linger.app/Contents/MacOS/Linger.
export function appBundleOf(execPath: string): string | undefined {
  const bundle = path.resolve(execPath, "../../..");
  return bundle.endsWith(".app") ? bundle : undefined;
}

// How a packaged app at execPath takes updates. A Windows installation from
// the setup program has its uninstaller beside LingerX.exe (installer.nsi);
// the portable folder has none.
export function updateInstallFor(
  platform: string,
  execPath: string,
  exists: (file: string) => boolean,
): UpdateInstall {
  if (platform === "darwin") {
    const appBundle = appBundleOf(execPath);
    if (appBundle) return { kind: "app-bundle", appBundle };
  }
  if (platform === "win32") {
    const layout = parseWindowsInstallLayout(execPath, exists);
    if (layout) {
      return {
        kind: "windows-setup",
        installDir: layout.installDir,
        layout: layout.layout,
        ...(layout.layout === "versioned"
          ? { versionDir: layout.versionDir }
          : {}),
      };
    }
  }
  return { kind: "download" };
}

function rollbackUnavailableMessage(
  code: DesktopRollbackUnavailableReason,
): string {
  switch (code) {
    case "no_previous_release":
      return "No verified previous version is available on this computer.";
    case "rollback_unsafe":
      return "This release includes schema changes that cannot be rolled back automatically.";
    case "schema_incompatible":
      return "Database schema version does not match the previous release.";
    case "shell_incompatible":
      return "The previous release is not compatible with the current desktop shell.";
    case "bundle_integrity_failed":
      return "The cached previous release failed integrity verification.";
    case "previous_denylisted":
      return "The previous release failed startup checks and cannot be restored.";
    case "update_in_progress":
      return "Finish or cancel the active update before rolling back.";
    case "active_operations":
      return "Wait for running tasks and voice sessions to finish before rolling back.";
    case "not_available":
      return "Version rollback is not available in this installation.";
  }
}
