import { createHash, type Hash } from "node:crypto";
import { lstat, mkdir, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

import type {
  BundleModuleId,
  OptionalBundleModuleId,
  LocalReleaseDescriptor,
  ReleaseInfraPaths,
  ReleaseModuleEntry,
} from "@linger/local-installation/release-descriptor";

import type {
  DesktopUpdateErrorKind,
  DesktopUpdateFailurePhase,
} from "../shared/api.js";
import {
  ReleaseDescriptorInUseError,
  evaluateReleaseCandidateEligibility,
  type BundleStoreModule,
} from "./bundle-store.js";
import {
  allowLoopbackUpdateFeed,
  configuredUpdateChannel,
  configuredUpdateCheckIntervalMs,
  configuredUpdateFeedUrl,
  isAutoCheckUpdatesEnabled,
} from "./config.js";
import type { Module, ModuleContext } from "./modules.js";
import {
  DEFAULT_CHECK_FAILURE_ESCALATION_THRESHOLD,
  UpdateFetchError,
  classifyUpdateCheckError,
  formatEscalatedCheckDiagnostic,
  type UpdateCheckErrorCategory,
} from "./update-diagnostics.js";
import {
  DownloadHttpStatusError,
  DownloadLimitError,
  DownloadTimeoutError,
  TruncatedDownloadError,
  UpdateVerificationError,
  classifyDownloadError,
  computeDownloadRetryDelayMs,
  resolveDownloadRetryBudget,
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
} from "./update-part-file.js";
import { updateFetch } from "./update-fetch.js";
import {
  DEFAULT_FEED_URL,
  ManifestError,
  UPDATE_PUBLIC_KEY,
  channelFeedUrls,
  compareVersions,
  evaluateShellCompatibility,
  isAllowedUpdateFeedUrl,
  isInRolloutBucket,
  isRestrictedNetworkHost,
  isValidVersion,
  resolveArtifactUrl,
  resolveBundleUpdateChannel,
  verifyAppManifestV3,
  type AppManifestV3,
  type ArtifactRef,
  type BundleId,
  type AllBundleId,
  type UpdateChannel,
} from "./update-manifest.js";

export type BundleUpdaterState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | {
      readonly kind: "downloading";
      readonly version: string;
      readonly changedModules: readonly AllBundleId[];
      readonly bytesDownloaded: number;
      readonly bytesTotal: number;
      readonly resumedBytes?: number;
      readonly retrying?: boolean;
      readonly attempt?: number;
      readonly maxAttempts?: number;
      readonly retryDelayMs?: number;
      readonly errorKind?: DesktopUpdateErrorKind;
      readonly errorMessage?: string;
    }
  | {
      readonly kind: "staged";
      readonly version: string;
      readonly changedModules: readonly AllBundleId[];
    }
  | {
      readonly kind: "shell-required";
      readonly version: string;
      readonly minShellVersion: string;
    }
  | {
      readonly kind: "failed";
      readonly error: string;
      readonly phase?: DesktopUpdateFailurePhase;
      readonly errorCode?: UpdateFailureCode;
      readonly version?: string;
      readonly errorKind?: DesktopUpdateErrorKind;
      readonly resumedBytes?: number;
      readonly bytesTotal?: number;
      readonly attempts?: number;
    };

export interface BundleUpdaterDiagnostics {
  readonly consecutiveFailures: number;
  readonly suppressedFailures: number;
  readonly escalated: boolean;
  readonly lastErrorCategory?: UpdateCheckErrorCategory;
  readonly lastErrorUrl?: string;
  readonly lastErrorHost?: string;
  readonly lastHttpStatus?: number;
  readonly lastDiagnostic?: string;
}

export interface DelegatedShellCheckResult {
  readonly failed?: boolean;
}

interface SignedAppManifest {
  readonly manifest: AppManifestV3;
  readonly rawBytes: Buffer;
  readonly signature: string;
}

export interface BundleUpdaterOptions {
  readonly shellVersion: string;
  readonly target: string;
  readonly enabled?: boolean;
  /**
   * Optional predicate indicating whether the local server stack is active on
   * this computer. When false (Thin Client connected to a remote server),
   * bundle checks stay idle and never download local backend/web bundles.
   */
  readonly isLocalMode?: () => Promise<boolean> | boolean;
  readonly maintainsLocalModels?: () => Promise<boolean>;
  readonly defaultInfra?: ReleaseInfraPaths;
  readonly fetch?: typeof fetch;
  readonly publicKey?: string;
  readonly checkDelayMs?: number;
  readonly checkIntervalMs?: number;
  readonly retryDelayMs?: number;
  readonly manifestTimeoutMs?: number;
  readonly downloadIdleTimeoutMs?: number;
  readonly downloadRetryCount?: number;
  readonly downloadMaxAttempts?: number;
  readonly downloadMaxTotalAttempts?: number;
  readonly downloadMaxSubrangeRequests?: number;
  readonly downloadMaxDurationMs?: number;
  readonly downloadProgressResetBytes?: number;
  readonly downloadRetryDelayMs?: number;
  readonly downloadRetryMaxDelayMs?: number;
  readonly downloadRetryJitter?: () => number;
  readonly progressEmitIntervalMs?: number;
  readonly failureEscalationThreshold?: number;
  readonly updateCooldownMs?: number;
  readonly now?: () => number;
  /**
   * Invoked when signed Schema 3 `app-manifest.json` requires a newer Shell
   * (`shellVersion < compat.minShellVersion` and no compatible `compatIndex`
   * fallback applies) so the Shell updater stages the unified release's full
   * package from a single manifest decision.
   */
  readonly onShellUpgradeRequired?: (request: {
    readonly manifest: AppManifestV3;
    readonly minShellVersion: string;
    readonly background: boolean;
    readonly signal?: AbortSignal;
    readonly sourceGeneration?: number;
    readonly rawManifestBytes?: Buffer;
    readonly signature?: string;
  }) =>
    | Promise<DelegatedShellCheckResult | void>
    | DelegatedShellCheckResult
    | void;
  /**
   * Returns a monotonic source-preference generation token captured when a
   * bundle check begins so delegated Shell upgrades from a stale source are
   * discarded even if they race behind a newer source check.
   */
  readonly getSourceGeneration?: () => number;
  /**
   * Invoked when `app-manifest.json(.sig)` is not present (HTTP 404) on the
   * feed so legacy v2-only releases can fall back to the Shell updater.
   */
  readonly onManifestMissing?: (options: {
    readonly channel: UpdateChannel;
    readonly background: boolean;
    readonly signal?: AbortSignal;
  }) =>
    | Promise<DelegatedShellCheckResult | void>
    | DelegatedShellCheckResult
    | void;
  /**
   * Invoked when a signed Schema 3 manifest is compatible with the installed
   * Shell, allowing the host to clear stale Shell failures or retry a failed
   * Windows Shell install (e.g. 0-byte retained archive reuse) on manual
   * checks when `shellRetryAllowed` is true (manifest passed denylist and
   * rollout gates). Returning `{ handledShellRetry: true, failed }` tells
   * `BundleUpdater` whether the delegated Shell retry succeeded or failed so
   * `lastCheckSucceeded` and retry backoff stay accurate.
   */
  readonly onCompatibleManifest?: (context: {
    readonly channel: UpdateChannel;
    readonly background: boolean;
    readonly manifest: AppManifestV3;
    readonly shellRetryAllowed: boolean;
    readonly rawManifestBytes?: Buffer;
    readonly signature?: string;
  }) =>
    | Promise<{
        readonly handledShellRetry?: boolean;
        readonly failed?: boolean;
      } | void>
    | { readonly handledShellRetry?: boolean; readonly failed?: boolean }
    | void;
  /**
   * Invoked when a manual `check()` joins an already in-flight background
   * check so any active delegated Shell check is promoted out of silent mode.
   */
  readonly onPromoteManualCheck?: () => void;
  /**
   * Optional predicate returning the release version currently applying in
   * `ReleaseOrchestrator` so staging refuses to overwrite that version's
   * descriptor or re-emit `bundle.staged` while it is in use.
   */
  readonly getApplyingVersion?: () => string | undefined;
}

const CHECK_DELAY_MS = 60_000;
const CHECK_INTERVAL_MS = 60 * 60_000;
const RETRY_DELAY_MS = 5 * 60_000;
const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
// Constant zero-upload User-Agent carrying no host, user, OS, or install identifiers.
const ZERO_UPLOAD_USER_AGENT = "linger-desktop";
const PROGRESS_EMIT_INTERVAL_MS = 250;
const DEFAULT_UPDATE_COOLDOWN_MS = 10 * 60_000;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 64 * 1024;
const MAX_REDIRECTS = 10;
const DEFAULT_MAX_SUBRANGE_REQUESTS = 1_024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type BundleSingleAttemptOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "subrange" }
  | {
      readonly kind: "restart-zero";
      readonly reason: "http-416" | "invalid-range" | "checksum-mismatch";
      readonly detail: string;
    };

const MODULE_IDS: readonly BundleModuleId[] = ["web", "backend"];

function shortNodeDepsId(hash: string): string {
  const hex = hash.replace(/^sha256:/, "");
  const slice = hex.slice(0, 16);
  if (!slice || slice.includes("..") || !/^[A-Za-z0-9._-]+$/.test(slice)) {
    throw new ManifestError(`Unsafe native deps hash: ${hash}`);
  }
  return `nd-${slice}`;
}

function isAllowedFeedUrl(url: URL): boolean {
  return isAllowedUpdateFeedUrl(url, {
    allowLoopback: allowLoopbackUpdateFeed(),
  });
}

/**
 * Fetches signed Schema 3 `app-manifest.json` feeds, enforces rollout bucketing,
 * anti-downgrade, denylist, and `minShellVersion` / `compatIndex` gates, then
 * downloads ONLY modules whose SHA-256 differs from local `BundleStore`.
 */
export class BundleUpdaterModule implements Module {
  readonly name = "BundleUpdater";
  readonly dependsOn = ["Config", "BundleStore"];
  readonly #options: BundleUpdaterOptions;
  #ctx: ModuleContext | undefined;
  #state: BundleUpdaterState = { kind: "idle" };
  #staged: Extract<BundleUpdaterState, { kind: "staged" }> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #checking: Promise<void> | undefined;
  #retiringCheck: Promise<void> | undefined;
  #activeCheckBackground = false;
  #abortController: AbortController | undefined;
  #generation = 0;
  #lifecycleEpoch = 0;
  #serverChangeSeq = 0;
  #started = false;
  #consecutiveFailures = 0;
  #suppressedFailures = 0;
  #lastFailureSignature: string | undefined;
  #escalatedSignature: string | undefined;
  #lastDiagnostic: BundleUpdaterDiagnostics = {
    consecutiveFailures: 0,
    suppressedFailures: 0,
    escalated: false,
  };
  #delegatedFailure = false;
  #lastCheckSucceeded = false;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: BundleUpdaterOptions) {
    this.#options = options;
  }

  state(): BundleUpdaterState {
    return this.#state;
  }

  lastCheckSucceeded(): boolean {
    return this.#lastCheckSucceeded;
  }

  diagnostics(): BundleUpdaterDiagnostics {
    return this.#lastDiagnostic;
  }

  /**
   * Synchronously clears `staged` state when `ReleaseOrchestrator` discards a
   * candidate so unified update state never remains stranded on `checking`.
   */
  clearStagedState(appVersion?: string): void {
    if (
      this.#staged &&
      (appVersion === undefined || this.#staged.version === appVersion)
    ) {
      this.#staged = undefined;
    }
    if (
      this.#state.kind === "staged" &&
      (appVersion === undefined || this.#state.version === appVersion)
    ) {
      this.#lifecycleEpoch += 1;
      this.#setState({ kind: "idle" });
    }
  }

  /**
   * Returns true when this module is enabled and active in local server mode,
   * meaning signed Schema 3 `app-manifest.json` is the single decision source
   * for both 2+1 incremental bundles and full Shell upgrades.
   */
  async shouldManageUpdates(): Promise<boolean> {
    if (this.#options.enabled === false) return false;
    if (this.#options.isLocalMode) {
      return await this.#options.isLocalMode();
    }
    return true;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#abortController?.abort();
    this.#abortController = new AbortController();
    const generation = ++this.#generation;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#options.enabled === false) {
      this.#started = false;
      return;
    }
    this.#unsubscribe.push(
      ctx.bus.on("release.committed", (appVersion) => {
        this.#lifecycleEpoch += 1;
        if (
          this.#staged &&
          compareVersions(this.#staged.version, appVersion) <= 0
        ) {
          this.#staged = undefined;
        }
        if (
          this.#state.kind === "staged" &&
          compareVersions(this.#state.version, appVersion) <= 0
        ) {
          this.#setState({ kind: "idle" });
        }
      }),
      ctx.bus.on("release.rolled_back", () => {
        this.#lifecycleEpoch += 1;
        this.#staged = undefined;
        if (this.#state.kind === "staged") {
          this.#setState({ kind: "idle" });
        }
      }),
      ctx.bus.on("release.localmodels_failed", (appVersion) => {
        this.#lifecycleEpoch += 1;
        if (this.#staged?.version === appVersion) {
          this.#staged = undefined;
        }
        if (
          this.#state.kind === "staged" &&
          this.#state.version === appVersion
        ) {
          this.#setState({ kind: "idle" });
        }
      }),
      ctx.bus.on("release.staged_discarded", (appVersion) => {
        this.clearStagedState(appVersion);
      }),
      ctx.bus.on("server.changed", () => {
        if (!this.#options.isLocalMode) return;
        const seq = ++this.#serverChangeSeq;
        // Synchronously invalidate the active generation and abort any
        // in-flight local check/download before awaiting isLocalMode() so a
        // switching check cannot finish downloading, writing to disk, or
        // emitting `bundle.staged` while leaving local mode.
        const prevChecking = this.#checking;
        const nextGen = ++this.#generation;
        clearTimeout(this.#timer);
        this.#timer = undefined;
        this.#retireCheck(prevChecking);
        this.#checking = undefined;
        this.#activeCheckBackground = false;
        this.#abortController?.abort();
        this.#abortController = new AbortController();
        if (
          this.#state.kind === "checking" ||
          this.#state.kind === "downloading"
        ) {
          this.#setState({ kind: "idle" });
        }
        void Promise.resolve(this.#options.isLocalMode())
          .then((localMode) => {
            if (!this.#started || seq !== this.#serverChangeSeq) {
              return;
            }
            if (!localMode) {
              this.#staged = undefined;
              this.#resetFailureDiagnostics();
              this.#delegatedFailure = false;
              this.#lastCheckSucceeded = false;
              if (this.#state.kind !== "idle") {
                this.#setState({ kind: "idle" });
              }
            }
            if (
              this.#generation === nextGen &&
              !this.#checking &&
              isAutoCheckUpdatesEnabled(ctx.config.get())
            ) {
              this.#schedule(
                nextGen,
                this.#options.checkIntervalMs ??
                  configuredUpdateCheckIntervalMs(ctx.config.get()),
              );
            }
          })
          .catch((error) => {
            ctx.log.warn("bundle_updater.server_changed_check_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
            if (
              this.#started &&
              seq === this.#serverChangeSeq &&
              this.#generation === nextGen &&
              !this.#checking &&
              isAutoCheckUpdatesEnabled(ctx.config.get())
            ) {
              this.#schedule(
                nextGen,
                this.#options.checkIntervalMs ??
                  configuredUpdateCheckIntervalMs(ctx.config.get()),
              );
            }
          });
      }),
    );
    this.#started = true;
    const baseDelay = this.#options.checkDelayMs ?? CHECK_DELAY_MS;
    const remainingCooldown = this.#remainingCooldownMs();
    const initialDelay = Math.max(baseDelay, remainingCooldown);
    if (remainingCooldown > baseDelay) {
      const last = ctx.config.get().lastUpdateInstall;
      ctx.log.info("bundle_updater.check_deferred_cooldown", {
        ...(last ? { last_version: last.version } : {}),
        remaining_ms: remainingCooldown,
        delay_ms: initialDelay,
        cooldown_ms: this.#cooldownMs(),
      });
    }
    if (isAutoCheckUpdatesEnabled(ctx.config.get())) {
      this.#schedule(generation, initialDelay);
    }
  }

  #retireCheck(prevChecking: Promise<void> | undefined): void {
    if (!prevChecking) return;
    const prevRetiring = this.#retiringCheck;
    const retiring = (async (): Promise<void> => {
      if (prevRetiring) {
        await prevRetiring.catch(() => undefined);
      }
      await prevChecking.catch(() => undefined);
    })().finally(() => {
      if (this.#retiringCheck === retiring) {
        this.#retiringCheck = undefined;
      }
    });
    this.#retiringCheck = retiring;
  }

  onPreferencesChanged(
    options: {
      readonly recheck?: boolean;
      readonly resetPending?: boolean;
    } = {},
  ): void {
    if (!this.#started || !this.#ctx) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (options.resetPending) {
      const prevChecking = this.#checking;
      const nextGen = ++this.#generation;
      this.#lifecycleEpoch += 1;
      this.#retireCheck(prevChecking);
      this.#checking = undefined;
      this.#activeCheckBackground = false;
      this.#abortController?.abort();
      this.#abortController = new AbortController();
      this.#staged = undefined;
      this.#resetFailureDiagnostics();
      this.#delegatedFailure = false;
      this.#lastCheckSucceeded = false;
      if (this.#state.kind !== "idle") {
        this.#setState({ kind: "idle" });
      }
      if (isAutoCheckUpdatesEnabled(this.#ctx.config.get())) {
        this.#schedule(
          nextGen,
          this.#options.checkIntervalMs ??
            configuredUpdateCheckIntervalMs(this.#ctx.config.get()),
        );
      }
      if (options.recheck) {
        void this.check();
      }
      return;
    }
    if (isAutoCheckUpdatesEnabled(this.#ctx.config.get())) {
      this.#schedule(
        this.#generation,
        this.#options.checkIntervalMs ??
          configuredUpdateCheckIntervalMs(this.#ctx.config.get()),
      );
    }
    if (options.recheck) {
      void this.check();
    }
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#activeCheckBackground = false;
    this.#delegatedFailure = false;
    this.#generation += 1;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const prevChecking = this.#checking;
    this.#checking = undefined;
    this.#retireCheck(prevChecking);
    this.#abortController?.abort();
    this.#abortController = undefined;
    this.#state = { kind: "idle" };
    for (const off of this.#unsubscribe.splice(0)) off();
  }

  #schedule(generation: number, delay: number): void {
    if (this.#generation !== generation || !this.#started) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (this.#generation !== generation || !this.#started) return;
      this.#timer = undefined;
      void this.#runCheck(true);
    }, delay);
    this.#timer.unref?.();
  }

  check(): Promise<void> {
    return this.#runCheck(false);
  }

  #runCheck(background: boolean): Promise<void> {
    if (this.#options.enabled === false) return Promise.resolve();
    if (this.#checking) {
      if (!background && this.#activeCheckBackground) {
        this.#activeCheckBackground = false;
        this.#options.onPromoteManualCheck?.();
      }
      return this.#checking;
    }
    const generation = this.#generation;
    this.#activeCheckBackground = background;
    const runRef: { pending?: Promise<void> } = {};
    const run = async (): Promise<void> => {
      while (this.#retiringCheck) {
        const retiring = this.#retiringCheck;
        await retiring;
        if (
          !this.#started ||
          this.#generation !== generation ||
          this.#checking !== runRef.pending
        ) {
          return;
        }
        if (this.#retiringCheck === retiring) break;
      }
      if (
        !this.#started ||
        this.#generation !== generation ||
        this.#checking !== runRef.pending
      ) {
        return;
      }
      await this.#check(background);
    };
    const pending: Promise<void> = run().finally(() => {
      if (this.#checking === pending) {
        this.#checking = undefined;
        this.#activeCheckBackground = false;
      }
      if (
        this.#started &&
        this.#generation === generation &&
        this.#ctx &&
        isAutoCheckUpdatesEnabled(this.#ctx.config.get())
      ) {
        this.#schedule(
          generation,
          this.#consecutiveFailures > 0 ||
            this.#state.kind === "failed" ||
            this.#delegatedFailure
            ? this.#nextRetryDelayMs()
            : (this.#options.checkIntervalMs ??
                configuredUpdateCheckIntervalMs(this.#ctx.config.get())),
        );
      }
    });
    runRef.pending = pending;
    this.#checking = pending;
    return pending;
  }

  async #check(background: boolean): Promise<void> {
    if (!this.#started || !this.#abortController) return;
    const generation = this.#generation;
    const stopSignal = this.#abortController.signal;
    const sourceGeneration = this.#options.getSourceGeneration?.();
    if (stopSignal.aborted) return;
    const ctx = this.#ctx!;
    if (this.#options.isLocalMode && !(await this.#options.isLocalMode())) {
      if (stopSignal.aborted || this.#generation !== generation) return;
      this.#staged = undefined;
      this.#setState({ kind: "idle" });
      return;
    }
    if (stopSignal.aborted || this.#generation !== generation) return;
    const store = ctx.get<BundleStoreModule>("BundleStore");
    // Ensure a brand-new local instance (created by Setup Wizard after
    // BundleStore.start) or a Shell upgrade seeds state/current.json before
    // comparing against the remote manifest.
    await store.ensureSeeded().catch((error) => {
      ctx.log.warn("bundle_updater.seed_failed", {
        error: sanitizeUpdateErrorText(
          error instanceof Error ? error.message : String(error),
        ),
      });
    });
    if (stopSignal.aborted || this.#generation !== generation) return;
    const cfg = ctx.config.get();
    const feed = configuredUpdateFeedUrl(cfg) ?? DEFAULT_FEED_URL;
    const channel: UpdateChannel = resolveBundleUpdateChannel(
      configuredUpdateChannel(cfg),
    );
    const installId = cfg.installId ?? "default-install";
    const publicKey = this.#options.publicKey ?? UPDATE_PUBLIC_KEY;

    const previousState = this.#state;
    const previousStaged = this.#staged;
    const startLifecycleEpoch = this.#lifecycleEpoch;
    const priorStaged =
      previousState.kind === "staged" ? this.#staged : undefined;
    const priorShellRequired =
      previousState.kind === "shell-required" ? previousState : undefined;
    this.#delegatedFailure = false;
    // Periodic polls keep an already-actionable or previously failed state
    // steady instead of flickering through transient `checking`.
    const preserveDuringPoll =
      background &&
      (previousState.kind === "staged" ||
        previousState.kind === "shell-required" ||
        previousState.kind === "failed");
    const keepPriorStaged = async (): Promise<boolean> => {
      if (!priorStaged || this.#staged !== priorStaged) return false;
      const present =
        (await store.readRelease(priorStaged.version)) !== undefined;
      return present && this.#staged === priorStaged;
    };
    const keepPriorShellRequired = (): boolean =>
      priorShellRequired !== undefined && this.#state === priorShellRequired;
    if (!preserveDuringPoll) {
      this.#setState({ kind: "checking" });
    }
    let manifestTargetUrl: URL | undefined;
    let failurePhase: DesktopUpdateFailurePhase = "check";
    let targetVersion: string | undefined;
    try {
      const urls = channelFeedUrls(feed, channel);
      manifestTargetUrl = urls.manifest;
      const signedManifest = await this.#fetchSignedManifest(
        urls.manifest,
        urls.signature,
        publicKey,
        stopSignal,
      );
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      if (!signedManifest) {
        if (preserveDuringPoll && this.#activeCheckBackground) {
          if (await keepPriorStaged()) {
            if (stopSignal.aborted || this.#generation !== generation) {
              if (this.#generation === generation) {
                this.#setState({ kind: "idle" });
              }
              return;
            }
            this.#recordCheckSuccess(ctx, channel);
            if (this.#state !== priorStaged) {
              this.#setState(priorStaged!);
            }
            return;
          }
          if (stopSignal.aborted || this.#generation !== generation) {
            if (this.#generation === generation) {
              this.#setState({ kind: "idle" });
            }
            return;
          }
          if (keepPriorShellRequired()) {
            this.#recordCheckSuccess(ctx, channel);
            return;
          }
        }
        const delegated = await this.#options.onManifestMissing?.({
          channel,
          background: this.#activeCheckBackground,
          signal: stopSignal,
        });
        if (stopSignal.aborted || this.#generation !== generation) {
          if (this.#generation === generation) this.#setState({ kind: "idle" });
          return;
        }
        if (delegated?.failed) {
          this.#consecutiveFailures += 1;
          this.#delegatedFailure = true;
          this.#lastCheckSucceeded = false;
          if (this.#activeCheckBackground) {
            this.#restoreStateOnSilentFailure(
              previousState,
              previousStaged,
              startLifecycleEpoch,
            );
            return;
          }
          this.#staged = undefined;
          this.#setState({ kind: "idle" });
          return;
        }
        this.#recordCheckSuccess(ctx, channel);
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }
      if (signedManifest.manifest.channel !== channel) {
        throw new ManifestError(
          `Update manifest channel mismatch: expected ${channel}, got ${signedManifest.manifest.channel}`,
        );
      }

      const resolution = await this.#resolveCompatibleManifest(
        signedManifest,
        publicKey,
        installId,
        stopSignal,
        generation,
        sourceGeneration,
      );
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      if (!resolution.signed) {
        this.#staged = undefined;
        if (resolution.delegatedFailure) {
          this.#consecutiveFailures += 1;
          this.#delegatedFailure = true;
          this.#lastCheckSucceeded = false;
        } else {
          this.#recordCheckSuccess(ctx, channel);
        }
        return;
      }
      const resolvedSigned = resolution.signed;
      const resolved = resolvedSigned.manifest;
      const appDenylisted = await store.isDenylisted(resolved.appVersion);
      const shellDenylisted = resolved.shell
        ? await store.isDenylisted(resolved.shell.version)
        : false;
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      const inRollout = isInRolloutBucket(
        installId,
        resolved.rollout.percent,
        resolved.rollout.urgent,
      );
      const compatibleOutcome = await this.#options.onCompatibleManifest?.({
        channel,
        background: this.#activeCheckBackground,
        manifest: resolved,
        shellRetryAllowed: !appDenylisted && !shellDenylisted && inRollout,
        rawManifestBytes: resolvedSigned.rawBytes,
        signature: resolvedSigned.signature,
      });
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      if (compatibleOutcome?.handledShellRetry) {
        if (compatibleOutcome.failed) {
          this.#consecutiveFailures += 1;
          this.#delegatedFailure = true;
          this.#lastCheckSucceeded = false;
        } else {
          this.#recordCheckSuccess(ctx, channel);
        }
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }

      const currentDesc = await store.currentRelease();
      const shellVersion = isValidVersion(this.#options.shellVersion)
        ? this.#options.shellVersion
        : undefined;
      const eligibility = await evaluateReleaseCandidateEligibility(
        store,
        resolved.appVersion,
        { ...(shellVersion ? { shellVersion } : {}) },
      );
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      if (!eligibility.eligible) {
        if (eligibility.reason === "denylisted") {
          ctx.log.warn("bundle_updater.version_denylisted", {
            appVersion: resolved.appVersion,
          });
        }
        this.#recordCheckSuccess(ctx, channel);
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }
      const inUseBeforeStage =
        this.#options.getApplyingVersion?.() === resolved.appVersion ||
        (await store.isVersionInUse(resolved.appVersion));
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      if (inUseBeforeStage) {
        ctx.log.info("bundle_updater.version_in_use_skipped", {
          appVersion: resolved.appVersion,
        });
        this.#recordCheckSuccess(ctx, channel);
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }

      if (
        !isInRolloutBucket(
          installId,
          resolved.rollout.percent,
          resolved.rollout.urgent,
        )
      ) {
        ctx.log.info("bundle_updater.rollout_deferred", {
          appVersion: resolved.appVersion,
          percent: resolved.rollout.percent,
        });
        this.#recordCheckSuccess(ctx, channel);
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }

      const reusableStaged = this.#staged;
      if (
        reusableStaged?.version === resolved.appVersion &&
        (await store.readRelease(resolved.appVersion)) !== undefined
      ) {
        const [reusableEligibility, reusableInUse] = await Promise.all([
          evaluateReleaseCandidateEligibility(store, resolved.appVersion, {
            ...(shellVersion ? { shellVersion } : {}),
          }),
          store.isVersionInUse(resolved.appVersion),
        ]);
        if (stopSignal.aborted || this.#generation !== generation) {
          if (this.#generation === generation) this.#setState({ kind: "idle" });
          return;
        }
        if (
          !reusableEligibility.eligible ||
          reusableInUse ||
          this.#options.getApplyingVersion?.() === resolved.appVersion
        ) {
          this.#recordCheckSuccess(ctx, channel);
          this.#staged = undefined;
          this.#setState({ kind: "idle" });
          return;
        }
        this.#recordCheckSuccess(ctx, channel);
        if (this.#state !== reusableStaged) {
          this.#setState(reusableStaged);
        }
        return;
      }

      failurePhase = "download";
      targetVersion = resolved.appVersion;
      let downloadFailureDetails:
        | {
            readonly errorKind: DesktopUpdateErrorKind;
            readonly resumedBytes?: number;
            readonly bytesTotal?: number;
            readonly attempts?: number;
          }
        | undefined;
      let stageResult: {
        readonly changedModules: AllBundleId[];
        readonly skipped?: boolean;
      };
      try {
        stageResult = await this.#downloadAndStageDiff(
          resolvedSigned,
          feed,
          store,
          currentDesc,
          stopSignal,
          (details) => {
            downloadFailureDetails = details;
          },
        );
      } catch (downloadError) {
        if (downloadFailureDetails) {
          (
            downloadError as { __lingerFailureDetails?: unknown }
          ).__lingerFailureDetails = downloadFailureDetails;
        }
        throw downloadError;
      }
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      if (stageResult.skipped) {
        this.#recordCheckSuccess(ctx, channel);
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }
      const [postEligibility, postInUse] = await Promise.all([
        evaluateReleaseCandidateEligibility(store, resolved.appVersion, {
          ...(shellVersion ? { shellVersion } : {}),
        }),
        store.isVersionInUse(resolved.appVersion),
      ]);
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      if (
        !postEligibility.eligible ||
        postInUse ||
        this.#options.getApplyingVersion?.() === resolved.appVersion
      ) {
        ctx.log.info("bundle_updater.post_stage_candidate_rejected", {
          appVersion: resolved.appVersion,
          reason: postInUse
            ? "in_use"
            : (postEligibility.reason ?? "ineligible"),
        });
        this.#recordCheckSuccess(ctx, channel);
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }
      const changedModules = stageResult.changedModules;
      const stagedState: Extract<BundleUpdaterState, { kind: "staged" }> = {
        kind: "staged",
        version: resolved.appVersion,
        changedModules,
      };
      this.#recordCheckSuccess(ctx, channel);
      this.#staged = stagedState;
      this.#setState(stagedState);
      ctx.log.info("bundle_updater.staged", {
        appVersion: resolved.appVersion,
        changedModules,
      });
      ctx.bus.emit("bundle.staged", resolved.appVersion, changedModules);
    } catch (error) {
      if (stopSignal.aborted || this.#generation !== generation) {
        if (this.#generation === generation) this.#setState({ kind: "idle" });
        return;
      }
      const silentBackground = this.#activeCheckBackground;
      if (silentBackground) {
        this.#recordCheckFailure(
          ctx,
          error,
          manifestTargetUrl,
          channel,
          true,
          failurePhase,
          targetVersion,
        );
        this.#restoreStateOnSilentFailure(
          previousState,
          previousStaged,
          startLifecycleEpoch,
        );
        return;
      }
      this.#recordCheckFailure(
        ctx,
        error,
        manifestTargetUrl,
        channel,
        false,
        failurePhase,
        targetVersion,
      );
    }
  }

  #restoreStateOnSilentFailure(
    previousState: BundleUpdaterState,
    previousStaged: Extract<BundleUpdaterState, { kind: "staged" }> | undefined,
    startLifecycleEpoch: number,
  ): void {
    // Preserve any release commit/rollback that occurred while the background
    // fetch was in flight rather than resurrecting a stale stage.
    if (this.#lifecycleEpoch === startLifecycleEpoch) {
      this.#staged = previousStaged;
      const restored: BundleUpdaterState =
        previousState.kind === "checking" ||
        previousState.kind === "downloading"
          ? { kind: "idle" }
          : previousState;
      if (this.#state !== restored) {
        this.#setState(restored);
      }
    } else if (
      this.#state.kind === "checking" ||
      this.#state.kind === "downloading"
    ) {
      this.#setState({ kind: "idle" });
    }
  }

  async #fetchSignedManifest(
    manifestUrl: URL,
    signatureUrl: URL,
    publicKey: string,
    stopSignal?: AbortSignal,
  ): Promise<SignedAppManifest | undefined> {
    const [bytes, sig] = await Promise.all([
      this.#getBytes(manifestUrl, MAX_MANIFEST_BYTES, stopSignal),
      this.#getBytes(signatureUrl, MAX_SIGNATURE_BYTES, stopSignal),
    ]);
    if (!bytes || !sig) return undefined;
    const signature = sig.toString("utf8").trim();
    const manifest = verifyAppManifestV3(bytes, signature, publicKey);
    return { manifest, rawBytes: bytes, signature };
  }

  async #resolveCompatibleManifest(
    signed: SignedAppManifest,
    publicKey: string,
    installId: string,
    stopSignal: AbortSignal,
    generation: number,
    sourceGeneration?: number,
  ): Promise<{
    readonly signed?: SignedAppManifest;
    readonly delegatedFailure?: boolean;
  }> {
    if (stopSignal.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    const manifest = signed.manifest;
    const compat = evaluateShellCompatibility(
      manifest,
      this.#options.shellVersion,
    );
    if (compat.status === "compatible") return { signed };

    if (compat.status === "shell-upgrade-required") {
      return await this.#handleShellUpgradeRequired(
        signed,
        compat.minShellVersion,
        installId,
        stopSignal,
        generation,
        sourceGeneration,
      );
    }

    // 1-hop bounded fallback to the highest compatible release for this shell.
    const fallback = await this.#fetchSignedManifest(
      new URL(compat.fallback.manifestUrl),
      new URL(compat.fallback.signatureUrl),
      publicKey,
      stopSignal,
    );
    if (!fallback) {
      return await this.#handleShellUpgradeRequired(
        signed,
        compat.minShellVersion,
        installId,
        stopSignal,
        generation,
        sourceGeneration,
      );
    }
    const recheck = evaluateShellCompatibility(
      fallback.manifest,
      this.#options.shellVersion,
    );
    if (
      recheck.status !== "compatible" ||
      fallback.manifest.appVersion !== compat.fallback.appVersion
    ) {
      if (fallback.manifest.appVersion !== compat.fallback.appVersion) {
        throw new ManifestError(
          `compatIndex fallback appVersion mismatch: expected ${compat.fallback.appVersion}, received ${fallback.manifest.appVersion}`,
        );
      }
      return await this.#handleShellUpgradeRequired(
        signed,
        compat.minShellVersion,
        installId,
        stopSignal,
        generation,
        sourceGeneration,
      );
    }
    return { signed: fallback };
  }

  async #handleShellUpgradeRequired(
    signed: SignedAppManifest,
    minShellVersion: string,
    installId: string,
    stopSignal: AbortSignal,
    generation: number,
    sourceGeneration?: number,
  ): Promise<{ readonly delegatedFailure: boolean }> {
    const manifest = signed.manifest;
    if (stopSignal.aborted || this.#generation !== generation) {
      return { delegatedFailure: false };
    }
    if (
      !isInRolloutBucket(
        installId,
        manifest.rollout.percent,
        manifest.rollout.urgent,
      )
    ) {
      this.#ctx?.log.info("bundle_updater.rollout_deferred", {
        appVersion: manifest.appVersion,
        percent: manifest.rollout.percent,
      });
      this.#setState({ kind: "idle" });
      return { delegatedFailure: false };
    }
    const delegated = await this.#options.onShellUpgradeRequired?.({
      manifest,
      minShellVersion,
      background: this.#activeCheckBackground,
      signal: stopSignal,
      ...(sourceGeneration !== undefined ? { sourceGeneration } : {}),
      rawManifestBytes: signed.rawBytes,
      signature: signed.signature,
    });
    if (stopSignal.aborted || this.#generation !== generation) {
      return { delegatedFailure: false };
    }
    this.#ctx?.bus.emit("shell.update_required", minShellVersion);
    this.#setShellRequired(manifest.appVersion, minShellVersion);
    return { delegatedFailure: Boolean(delegated?.failed) };
  }

  #setShellRequired(version: string, minShellVersion: string): void {
    if (
      this.#state.kind === "shell-required" &&
      this.#state.version === version &&
      this.#state.minShellVersion === minShellVersion
    ) {
      return;
    }
    this.#setState({ kind: "shell-required", version, minShellVersion });
  }

  async #planAppModuleTasks(
    manifest: AppManifestV3,
    store: BundleStoreModule,
    currentDesc: LocalReleaseDescriptor | undefined,
  ): Promise<{
    readonly modules: Record<BundleModuleId, ReleaseModuleEntry> & {
      localmodels?: ReleaseModuleEntry;
      "localmodels-python"?: ReleaseModuleEntry;
    };
    readonly appTasks: Array<{
      readonly id: BundleId;
      readonly artifact: ArtifactRef;
      readonly nodeDepsShortId?: string;
    }>;
    readonly appModulesChanged: boolean;
    readonly nodeDepsShortId: string;
  }> {
    const target = this.#options.target;
    const appTasks: Array<{
      readonly id: BundleId;
      readonly artifact: ArtifactRef;
      readonly nodeDepsShortId?: string;
    }> = [];

    const nodeDepsHash = manifest.compat.minNativeDepsHash;
    const nodeDepsShortId = shortNodeDepsId(nodeDepsHash);
    const nodeDepsArtifact =
      manifest.bundles["node-native-deps"].targets[target];
    if (!nodeDepsArtifact) {
      throw new Error(`Manifest missing node-native-deps for ${target}`);
    }
    const nodeDepsMatchesCurrent =
      currentDesc !== undefined &&
      path.basename(currentDesc.infra.nodeDeps) === nodeDepsShortId;

    const modules = {} as Record<BundleModuleId, ReleaseModuleEntry> & {
      localmodels?: ReleaseModuleEntry;
      "localmodels-python"?: ReleaseModuleEntry;
    };
    let appModulesChanged = !currentDesc || !nodeDepsMatchesCurrent;

    for (const modId of MODULE_IDS) {
      const entry = manifest.bundles[modId];
      const artifact =
        entry.arch === "noarch" ? entry.artifact : entry.targets[target];
      if (!artifact) {
        throw new Error(`Manifest missing module '${modId}' for ${target}`);
      }
      const currentMod = currentDesc?.modules[modId];
      const canInheritShell =
        currentMod?.source === "shell" &&
        currentMod.inputHash !== undefined &&
        currentMod.inputHash === entry.inputHash &&
        (modId !== "backend" || nodeDepsMatchesCurrent);
      if (canInheritShell) {
        modules[modId] = { ...currentMod };
        continue;
      }
      if (!currentMod || currentMod.sha256 !== artifact.sha256) {
        appModulesChanged = true;
      }
      modules[modId] = {
        artifactId: artifact.artifactId,
        originAppVersion: entry.originAppVersion,
        sha256: artifact.sha256,
        path: store.moduleRelativePath(modId, artifact.artifactId),
        inputHash: entry.inputHash,
        source: "store",
      };
      const alreadyCached = await store.hasVerifiedModule(
        modId,
        artifact.artifactId,
        artifact.sha256,
      );
      if (!alreadyCached) {
        appTasks.push({ id: modId, artifact });
      }
    }

    // When backend remains on the Shell baseline with matching native deps
    // (e.g. first pure-Web or pure-localmodels update), skip node-native-deps (0B).
    const backendUsesStore = modules.backend.source !== "shell";
    if (
      (backendUsesStore || !nodeDepsMatchesCurrent) &&
      !(await store.hasVerifiedNodeDeps(
        nodeDepsShortId,
        nodeDepsArtifact.sha256,
      ))
    ) {
      appTasks.unshift({
        id: "node-native-deps",
        artifact: nodeDepsArtifact,
        nodeDepsShortId,
      });
    }

    return { modules, appTasks, appModulesChanged, nodeDepsShortId };
  }

  async #planLocalmodelsDiff(
    manifest: AppManifestV3,
    store: BundleStoreModule,
    currentDesc: LocalReleaseDescriptor | undefined,
  ): Promise<{
    readonly lmTargetChanged: boolean;
    readonly readyToStage: boolean;
    readonly pythonNeedsArchive: boolean;
    readonly lmVersion: string;
    readonly lmTasks: Array<{
      readonly id: OptionalBundleModuleId;
      readonly artifact: ArtifactRef;
    }>;
  }> {
    const target = this.#options.target;
    const lmBundle = manifest.bundles.localmodels;
    const lmArtifact = lmBundle?.targets[target];
    const pyBundle = manifest.bundles["localmodels-python"];
    const pyArtifact = pyBundle?.targets[target];
    const currentLm = currentDesc?.modules.localmodels;
    const currentPy = currentDesc?.modules["localmodels-python"];
    const lmVersion = lmArtifact?.version ?? lmBundle?.version ?? "";
    const lmTargetChanged = Boolean(
      lmArtifact &&
      (!currentLm ||
        currentLm.sha256 !== lmArtifact.sha256 ||
        (pyArtifact && currentPy?.sha256 !== pyArtifact.sha256)),
    );
    const lmTasks: Array<{
      readonly id: OptionalBundleModuleId;
      readonly artifact: ArtifactRef;
    }> = [];
    if (
      !lmArtifact ||
      !lmBundle ||
      !lmTargetChanged ||
      (this.#options.maintainsLocalModels &&
        !(await this.#options.maintainsLocalModels()))
    ) {
      return {
        lmTargetChanged,
        readyToStage: false,
        pythonNeedsArchive: false,
        lmVersion,
        lmTasks,
      };
    }

    const blocked = await store.isLocalmodelsBlocked(
      lmVersion,
      lmArtifact.sha256,
    );
    if (blocked) {
      this.#ctx?.log.info("bundle_updater.localmodels_blocked_skipped", {
        appVersion: manifest.appVersion,
        localmodelsVersion: lmVersion,
        sha256: lmArtifact.sha256.slice(0, 12),
      });
      return {
        lmTargetChanged,
        readyToStage: false,
        pythonNeedsArchive: false,
        lmVersion,
        lmTasks,
      };
    }

    // A matching shell seed can still lack the extracted Python runtime.
    const pythonNeedsArchive = Boolean(
      pyArtifact &&
      pyBundle &&
      (currentPy?.sha256 !== pyArtifact.sha256 ||
        !store.hasExtractedLocalmodelsPython(pyArtifact.sha256)),
    );
    if (pythonNeedsArchive && pyArtifact) {
      const pyCached = await store.hasVerifiedLocalmodelsArchive(
        "localmodels-python",
        pyArtifact.artifactId,
        pyArtifact.sha256,
      );
      if (!pyCached) {
        lmTasks.push({ id: "localmodels-python", artifact: pyArtifact });
      }
    }
    const lmCached = await store.hasVerifiedLocalmodelsArchive(
      "localmodels",
      lmArtifact.artifactId,
      lmArtifact.sha256,
    );
    if (!lmCached) {
      lmTasks.push({ id: "localmodels", artifact: lmArtifact });
    }
    return {
      lmTargetChanged,
      readyToStage: true,
      pythonNeedsArchive,
      lmVersion,
      lmTasks,
    };
  }

  async #stageAppTasks(
    manifest: AppManifestV3,
    feed: string,
    store: BundleStoreModule,
    appTasks: readonly {
      readonly id: BundleId;
      readonly artifact: ArtifactRef;
      readonly nodeDepsShortId?: string;
    }[],
    stopSignal: AbortSignal,
    onFailureDetails?: (details: {
      readonly errorKind: DesktopUpdateErrorKind;
      readonly resumedBytes?: number;
      readonly bytesTotal?: number;
      readonly attempts?: number;
    }) => void,
  ): Promise<AllBundleId[]> {
    const appChangedIds: AllBundleId[] = appTasks.map((t) => t.id);
    const bytesTotal = appTasks.reduce((sum, t) => sum + t.artifact.size, 0);
    const preExistingPerTask = await Promise.all(
      appTasks.map(async (task) => {
        const destFile = path.join(
          store.downloadsDir,
          `${task.artifact.artifactId}.tar.zst`,
        );
        return peekSafePartSize(
          `${destFile}.${task.artifact.sha256.slice(0, 16)}.part`,
          task.artifact.size,
        ).catch(() => 0);
      }),
    );
    const initialResumed = preExistingPerTask.reduce((a, b) => a + b, 0);
    let bytesDownloaded = initialResumed;
    let completedBaseBytes = 0;
    const now = this.#options.now ?? (() => Date.now());
    const progressEmitIntervalMs = Math.max(
      0,
      this.#options.progressEmitIntervalMs ?? PROGRESS_EMIT_INTERVAL_MS,
    );
    let lastProgressEmitAt = 0;
    let lastProgressEmitBytes = -1;
    let lastProgressRetrying = false;
    let lastProgressAttempt: number | undefined;

    interface BundleProgressMeta {
      readonly resumedBytes?: number;
      readonly retrying?: boolean;
      readonly attempt?: number;
      readonly maxAttempts?: number;
      readonly retryDelayMs?: number;
      readonly errorKind?: DesktopUpdateErrorKind;
      readonly errorMessage?: string;
    }

    const reportDownloadProgress = (
      force: boolean,
      meta?: BundleProgressMeta,
    ): void => {
      if (stopSignal.aborted) return;
      const clamped = Math.min(bytesTotal, Math.max(0, bytesDownloaded));
      const isTerminalProgress = bytesTotal > 0 && clamped >= bytesTotal;
      const retrying = !isTerminalProgress && meta?.retrying === true;
      const resumedBytes =
        !isTerminalProgress && meta?.resumedBytes && meta.resumedBytes > 0
          ? Math.min(bytesTotal, meta.resumedBytes)
          : undefined;
      const nextState: BundleUpdaterState = {
        kind: "downloading",
        version: manifest.appVersion,
        changedModules: appChangedIds,
        bytesDownloaded: clamped,
        bytesTotal,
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
      this.#state = nextState;
      const retryChanged =
        retrying !== lastProgressRetrying ||
        (retrying && meta?.attempt !== lastProgressAttempt);
      if (clamped === lastProgressEmitBytes && !retryChanged) return;
      const currentMs = now();
      if (
        !force &&
        !retryChanged &&
        !isTerminalProgress &&
        currentMs - lastProgressEmitAt < progressEmitIntervalMs
      ) {
        return;
      }
      lastProgressEmitAt = currentMs;
      lastProgressEmitBytes = clamped;
      lastProgressRetrying = retrying;
      lastProgressAttempt = retrying ? meta?.attempt : undefined;
      this.#ctx?.bus.emit("bundle.update_changed", nextState.kind);
    };

    if (stopSignal.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    if (appTasks.length > 0) {
      reportDownloadProgress(
        true,
        initialResumed > 0 ? { resumedBytes: initialResumed } : undefined,
      );
    }

    for (let i = 0; i < appTasks.length; i += 1) {
      const task = appTasks[i]!;
      if (stopSignal.aborted) {
        throw stopSignal.reason ?? new Error("Aborted");
      }
      const destFile = path.join(
        store.downloadsDir,
        `${task.artifact.artifactId}.tar.zst`,
      );
      const remainingCached = preExistingPerTask
        .slice(i + 1)
        .reduce((a, b) => a + b, 0);
      const baseDownloaded = completedBaseBytes;
      await this.#downloadWithMirrors(
        feed,
        task.artifact,
        destFile,
        (attemptBytes, meta) => {
          if (stopSignal.aborted) return;
          bytesDownloaded = baseDownloaded + attemptBytes + remainingCached;
          reportDownloadProgress(Boolean(meta?.force || meta?.retrying), {
            ...(meta?.resumedBytes !== undefined
              ? {
                  resumedBytes:
                    baseDownloaded + meta.resumedBytes + remainingCached,
                }
              : {}),
            ...(meta?.retrying ? { retrying: true } : {}),
            ...(meta?.attempt !== undefined ? { attempt: meta.attempt } : {}),
            ...(meta?.maxAttempts !== undefined
              ? { maxAttempts: meta.maxAttempts }
              : {}),
            ...(meta?.retryDelayMs !== undefined
              ? { retryDelayMs: meta.retryDelayMs }
              : {}),
            ...(meta?.errorKind ? { errorKind: meta.errorKind } : {}),
            ...(meta?.errorMessage ? { errorMessage: meta.errorMessage } : {}),
          });
        },
        stopSignal,
        (details) => {
          const totalResumed =
            baseDownloaded + (details.resumedBytes ?? 0) + remainingCached;
          onFailureDetails?.({
            errorKind: details.errorKind,
            ...(totalResumed > 0 ? { resumedBytes: totalResumed } : {}),
            bytesTotal,
            attempts: details.attempts,
          });
        },
      );
      completedBaseBytes += task.artifact.size;
      try {
        if (stopSignal.aborted) {
          throw stopSignal.reason ?? new Error("Aborted");
        }
        if (task.id === "node-native-deps" && task.nodeDepsShortId) {
          await store.stageNodeDepsArchive(
            task.nodeDepsShortId,
            destFile,
            task.artifact.sha256,
          );
        } else if (task.id !== "node-native-deps") {
          await store.stageModuleArchive(
            task.id,
            task.artifact.artifactId,
            destFile,
            task.artifact.sha256,
          );
        }
      } finally {
        await rm(destFile, { force: true }).catch(() => undefined);
      }
    }
    return appChangedIds;
  }

  async #stageLocalmodelsTasks(
    signed: SignedAppManifest,
    feed: string,
    store: BundleStoreModule,
    currentDesc: LocalReleaseDescriptor | undefined,
    modules: Record<BundleModuleId, ReleaseModuleEntry> & {
      localmodels?: ReleaseModuleEntry;
      "localmodels-python"?: ReleaseModuleEntry;
    },
    lmPlan: {
      readonly pythonNeedsArchive: boolean;
      readonly lmVersion: string;
      readonly lmTasks: readonly {
        readonly id: OptionalBundleModuleId;
        readonly artifact: ArtifactRef;
      }[];
    },
    stopSignal: AbortSignal,
  ): Promise<{ readonly staged: boolean; readonly ids: AllBundleId[] }> {
    const manifest = signed.manifest;
    const target = this.#options.target;
    const lmBundle = manifest.bundles.localmodels!;
    const lmArtifact = lmBundle.targets[target]!;
    const pyBundle = manifest.bundles["localmodels-python"];
    const pyArtifact = pyBundle?.targets[target];
    const currentLm = currentDesc?.modules.localmodels;
    const currentPy = currentDesc?.modules["localmodels-python"];
    const stagedLocalmodelsIds: AllBundleId[] = [];

    try {
      for (const task of lmPlan.lmTasks) {
        if (stopSignal.aborted) {
          throw stopSignal.reason ?? new Error("Aborted");
        }
        const destFile = path.join(
          store.downloadsDir,
          `${task.artifact.artifactId}.tgz`,
        );
        await this.#downloadWithMirrors(
          feed,
          task.artifact,
          destFile,
          () => {},
          stopSignal,
        );
        try {
          if (stopSignal.aborted) {
            throw stopSignal.reason ?? new Error("Aborted");
          }
          await store.stageLocalmodelsArchive(
            task.id,
            task.artifact.artifactId,
            destFile,
            task.artifact.sha256,
          );
        } finally {
          await rm(destFile, { force: true }).catch(() => undefined);
        }
      }
      if (lmPlan.pythonNeedsArchive && pyArtifact && pyBundle) {
        modules["localmodels-python"] = {
          artifactId: pyArtifact.artifactId,
          originAppVersion: pyBundle.originAppVersion,
          sha256: pyArtifact.sha256,
          path: store.moduleRelativePath(
            "localmodels-python",
            pyArtifact.artifactId,
          ),
          inputHash: pyBundle.inputHash,
          source: "store",
          version: pyArtifact.version,
        };
        stagedLocalmodelsIds.push("localmodels-python");
      }
      modules.localmodels = {
        artifactId: lmArtifact.artifactId,
        originAppVersion: lmBundle.originAppVersion,
        sha256: lmArtifact.sha256,
        path: store.moduleRelativePath("localmodels", lmArtifact.artifactId),
        inputHash: lmBundle.inputHash,
        source: "store",
        version: lmPlan.lmVersion,
      };
      stagedLocalmodelsIds.push("localmodels");
      await store.writeSignedManifestSnapshot(
        manifest.appVersion,
        signed.rawBytes,
        signed.signature,
      );
      return { staged: true, ids: stagedLocalmodelsIds };
    } catch (lmError) {
      if (
        stopSignal.aborted ||
        lmError instanceof ReleaseDescriptorInUseError
      ) {
        throw lmError;
      }
      const reason = sanitizeUpdateErrorText(
        lmError instanceof Error ? lmError.message : String(lmError),
      );
      this.#ctx?.log.warn("bundle_updater.localmodels_stage_failed", {
        appVersion: manifest.appVersion,
        localmodelsVersion: lmPlan.lmVersion,
        error: reason,
      });
      await store
        .recordLocalmodelsFailure({
          version: lmPlan.lmVersion,
          sha256: lmArtifact.sha256,
          reason,
          permanent: false,
        })
        .catch(() => undefined);
      // Restore prior localmodels entries so web/backend can proceed cleanly.
      if (currentLm) {
        modules.localmodels = { ...currentLm };
      } else {
        delete modules.localmodels;
      }
      if (currentPy) {
        modules["localmodels-python"] = { ...currentPy };
      } else {
        delete modules["localmodels-python"];
      }
      return { staged: false, ids: [] };
    }
  }

  async #downloadAndStageDiff(
    signed: SignedAppManifest,
    feed: string,
    store: BundleStoreModule,
    currentDesc: LocalReleaseDescriptor | undefined,
    stopSignal: AbortSignal,
    onFailureDetails?: (details: {
      readonly errorKind: DesktopUpdateErrorKind;
      readonly resumedBytes?: number;
      readonly bytesTotal?: number;
      readonly attempts?: number;
    }) => void,
  ): Promise<{
    readonly changedModules: AllBundleId[];
    readonly skipped?: boolean;
  }> {
    const manifest = signed.manifest;
    const { modules, appTasks, appModulesChanged, nodeDepsShortId } =
      await this.#planAppModuleTasks(manifest, store, currentDesc);

    if (currentDesc?.modules.localmodels) {
      modules.localmodels = { ...currentDesc.modules.localmodels };
    }
    if (currentDesc?.modules["localmodels-python"]) {
      modules["localmodels-python"] = {
        ...currentDesc.modules["localmodels-python"],
      };
    }

    const lmPlan = await this.#planLocalmodelsDiff(
      manifest,
      store,
      currentDesc,
    );
    // Pure localmodels release where localmodels was suppressed/blocked:
    // stay idle without falsely advancing current.json.
    if (!appModulesChanged && !lmPlan.readyToStage && lmPlan.lmTargetChanged) {
      return { changedModules: [], skipped: true };
    }

    if (stopSignal.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    const appChangedIds = await this.#stageAppTasks(
      manifest,
      feed,
      store,
      appTasks,
      stopSignal,
      onFailureDetails,
    );

    let lmResult: { readonly staged: boolean; readonly ids: AllBundleId[] };
    try {
      lmResult = lmPlan.readyToStage
        ? await this.#stageLocalmodelsTasks(
            signed,
            feed,
            store,
            currentDesc,
            modules,
            lmPlan,
            stopSignal,
          )
        : { staged: false, ids: [] as AllBundleId[] };
    } catch (error) {
      if (error instanceof ReleaseDescriptorInUseError) {
        this.#ctx?.log.info("bundle_updater.version_in_use_aborted", {
          appVersion: manifest.appVersion,
        });
        return { changedModules: [], skipped: true };
      }
      throw error;
    }

    if (stopSignal.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    if (!appModulesChanged && !lmResult.staged && lmPlan.lmTargetChanged) {
      return { changedModules: [], skipped: true };
    }
    if (
      this.#options.getApplyingVersion?.() === manifest.appVersion ||
      (await store.isVersionInUse(manifest.appVersion))
    ) {
      this.#ctx?.log.info("bundle_updater.version_in_use_aborted", {
        appVersion: manifest.appVersion,
      });
      return { changedModules: [], skipped: true };
    }

    const baseInfra: ReleaseInfraPaths = currentDesc?.infra ??
      this.#options.defaultInfra ?? {
        node: "infra/node/current",
        postgres: "infra/postgres/current",
        voiceTools: "infra/voice-tools/current",
        nodeDeps: store.nodeDepsRelativePath(nodeDepsShortId),
      };

    const descriptor: LocalReleaseDescriptor = {
      schema: 1,
      appVersion: manifest.appVersion,
      channel: manifest.channel,
      installedAt: new Date().toISOString(),
      source: "incremental-update",
      compat: manifest.compat,
      infra: {
        ...baseInfra,
        nodeDeps: store.nodeDepsRelativePath(nodeDepsShortId),
      },
      modules,
    };
    try {
      await store.writeReleaseDescriptor(descriptor);
    } catch (error) {
      if (error instanceof ReleaseDescriptorInUseError) {
        this.#ctx?.log.info("bundle_updater.version_in_use_aborted", {
          appVersion: manifest.appVersion,
        });
        return { changedModules: [], skipped: true };
      }
      throw error;
    }
    return {
      changedModules: [...appChangedIds, ...lmResult.ids],
    };
  }

  async #fetchFollowingAllowedRedirects(
    initialUrl: URL,
    signal: AbortSignal,
    idleTimeoutMs?: number,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<Response> {
    if (!this.#options.fetch) {
      if (!isAllowedFeedUrl(initialUrl)) {
        throw new ManifestError(
          `Refusing non-HTTPS update URL: ${initialUrl.toString()}`,
        );
      }
      try {
        return await updateFetch(initialUrl, {
          signal,
          ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
          ...(extraHeaders ? { headers: extraHeaders } : {}),
          allowLocal: allowLoopbackUpdateFeed(),
        });
      } catch (error) {
        if (
          error instanceof ManifestError ||
          error instanceof UpdateFetchError
        ) {
          throw error;
        }
        const wrapped = wrapFetchError(error);
        throw new UpdateFetchError(wrapped.message, {
          url: initialUrl,
          cause: wrapped,
        });
      }
    }
    const fetchImpl = this.#options.fetch;
    const requestHeaders: Record<string, string> = {
      "User-Agent": ZERO_UPLOAD_USER_AGENT,
      ...(extraHeaders ?? {}),
    };
    let current = initialUrl;
    let requireHttps = initialUrl.protocol === "https:";
    const initialRestricted = isRestrictedNetworkHost(initialUrl.hostname);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (requireHttps && current.protocol !== "https:") {
        throw new ManifestError(
          `Refusing HTTPS downgrade redirect to ${current.protocol}`,
        );
      }
      if (
        hop > 0 &&
        !initialRestricted &&
        isRestrictedNetworkHost(current.hostname)
      ) {
        throw new ManifestError(
          `Refusing update redirect to restricted host: ${current.hostname}`,
        );
      }
      if (!isAllowedFeedUrl(current)) {
        throw new ManifestError(
          `Refusing non-HTTPS update URL: ${current.toString()}`,
        );
      }
      if (signal.aborted) {
        throw signal.reason ?? new Error("Aborted");
      }
      let response: Response;
      try {
        response = await fetchImpl(current, {
          redirect: "follow",
          signal,
          credentials: "omit",
          headers: requestHeaders,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/redirect|cancel/i.test(message)) {
          try {
            response = await fetchImpl(current, {
              redirect: "follow",
              signal,
              credentials: "omit",
              headers: requestHeaders,
            });
          } catch (fallbackError) {
            const wrapped = wrapFetchError(fallbackError);
            throw new UpdateFetchError(wrapped.message, {
              url: initialUrl,
              finalUrl: current,
              cause: wrapped,
            });
          }
        } else {
          if (
            error instanceof ManifestError ||
            error instanceof UpdateFetchError
          ) {
            throw error;
          }
          const wrapped = wrapFetchError(error);
          throw new UpdateFetchError(wrapped.message, {
            url: initialUrl,
            finalUrl: current,
            cause: wrapped,
          });
        }
      }
      if (response.type === "opaqueredirect" || response.status === 0) {
        await response.body?.cancel().catch(() => undefined);
        throw new UpdateFetchError(
          `${current.pathname} returned an opaque redirect response under manual redirect mode`,
          {
            url: initialUrl,
            finalUrl: current,
            errorCategory: "redirect_blocked",
          },
        );
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new UpdateFetchError(
            `${current.pathname} returned redirect HTTP ${response.status} without Location`,
            {
              url: initialUrl,
              finalUrl: current,
              httpStatus: response.status,
              errorCategory: "redirect_blocked",
            },
          );
        }
        if (hop === MAX_REDIRECTS) {
          throw new UpdateFetchError(
            `${initialUrl.pathname} redirected too many times`,
            {
              url: initialUrl,
              finalUrl: current,
              errorCategory: "redirect_blocked",
            },
          );
        }
        if (current.protocol === "https:") requireHttps = true;
        current = new URL(location, current);
        continue;
      }
      if (response.url) {
        let finalUrl: URL;
        try {
          finalUrl = new URL(response.url);
        } catch {
          await response.body?.cancel().catch(() => undefined);
          throw new ManifestError("Invalid redirect URL on update response");
        }
        if (
          !isAllowedFeedUrl(finalUrl) ||
          (requireHttps && finalUrl.protocol !== "https:") ||
          (!initialRestricted &&
            finalUrl.hostname !== current.hostname &&
            isRestrictedNetworkHost(finalUrl.hostname))
        ) {
          await response.body?.cancel().catch(() => undefined);
          throw new ManifestError(
            `Refusing disallowed redirect URL: ${finalUrl.toString()}`,
          );
        }
      }
      return response;
    }
    throw new UpdateFetchError(
      `${initialUrl.pathname} redirected too many times`,
      {
        url: initialUrl,
        errorCategory: "redirect_blocked",
      },
    );
  }

  async #getBytes(
    url: URL,
    maxBytes: number,
    stopSignal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    if (!isAllowedFeedUrl(url)) {
      throw new ManifestError("Update feed URL must use https");
    }
    if (stopSignal?.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    const timeoutMs = this.#options.manifestTimeoutMs ?? MANIFEST_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = stopSignal
      ? AbortSignal.any([stopSignal, timeoutSignal])
      : timeoutSignal;
    const response = await this.#fetchFollowingAllowedRedirects(
      url,
      signal,
      timeoutMs,
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new UpdateFetchError(
        `${url.pathname} returned HTTP ${response.status}`,
        {
          url,
          ...(response.url ? { finalUrl: response.url } : {}),
          httpStatus: response.status,
        },
      );
    }
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new ManifestError(`${url.pathname} exceeds maximum allowed size`);
    }
    if (!response.body) {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new ManifestError(`${url.pathname} exceeds maximum allowed size`);
      }
      return buf;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        if (signal.aborted) {
          throw signal.reason ?? new Error("Aborted");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ManifestError(
            `${url.pathname} exceeds maximum allowed size`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  async #sleepRetryDelay(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason ?? new Error("Aborted");
    if (ms <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async #downloadWithMirrors(
    feed: string,
    artifact: ArtifactRef,
    destPath: string,
    onAttemptProgress: (
      attemptBytes: number,
      meta?: {
        readonly force?: boolean;
        readonly resumedBytes?: number;
        readonly retrying?: boolean;
        readonly attempt?: number;
        readonly maxAttempts?: number;
        readonly retryDelayMs?: number;
        readonly errorKind?: DesktopUpdateErrorKind;
        readonly errorMessage?: string;
      },
    ) => void,
    stopSignal: AbortSignal,
    onFailureDetails?: (details: {
      readonly errorKind: DesktopUpdateErrorKind;
      readonly resumedBytes?: number;
      readonly attempts?: number;
    }) => void,
  ): Promise<void> {
    const candidates = [artifact.url, ...(artifact.mirrors ?? [])].map((u) =>
      resolveArtifactUrl(feed, u),
    );
    const downloadsDir = path.dirname(destPath);
    await mkdir(downloadsDir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(downloadsDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error("Bundle downloads directory is not a regular directory");
    }

    const partPath = `${destPath}.${artifact.sha256.slice(0, 16)}.part`;
    const budget = resolveDownloadRetryBudget({
      totalBytes: artifact.size,
      downloadMaxAttempts: this.#options.downloadMaxAttempts,
      downloadRetryCount: this.#options.downloadRetryCount,
      downloadMaxTotalAttempts: this.#options.downloadMaxTotalAttempts,
      downloadMaxDurationMs: this.#options.downloadMaxDurationMs,
      downloadProgressResetBytes: this.#options.downloadProgressResetBytes,
      downloadRetryDelayMs: this.#options.downloadRetryDelayMs,
      downloadRetryMaxDelayMs: this.#options.downloadRetryMaxDelayMs,
      fallbackRetryDelayMs: this.#options.retryDelayMs,
    });
    const now = this.#options.now ?? Date.now;
    const startedAt = now();
    const deadlineAt = startedAt + budget.maxDurationMs;
    const rawSubrangeCap = this.#options.downloadMaxSubrangeRequests;
    const maxSubrangeRequests =
      rawSubrangeCap !== undefined &&
      Number.isFinite(rawSubrangeCap) &&
      rawSubrangeCap >= 0
        ? Math.floor(rawSubrangeCap)
        : DEFAULT_MAX_SUBRANGE_REQUESTS;
    const etagState: { strongEtag?: string } = {};
    let candidateIdx = 0;
    let totalAttempts = 0;
    let consecutiveFailures = 0;
    let retryCount = 0;
    let subrangeRequests = 0;
    let untriedMirrors = Math.max(0, candidates.length - 1);
    let rangeResetsRemaining = 2;

    for (;;) {
      if (stopSignal.aborted) {
        throw stopSignal.reason ?? new Error("Aborted");
      }
      const url = candidates[candidateIdx % candidates.length]!;
      let startOffset = 0;
      totalAttempts += 1;
      try {
        if (Math.max(0, now() - startedAt) >= budget.maxDurationMs) {
          throw new DownloadLimitError(
            `Download of ${artifact.artifactId} exceeded max duration (${budget.maxDurationMs}ms)`,
          );
        }
        if (
          await tryPromoteCompletePartSafe(
            partPath,
            destPath,
            { size: artifact.size, sha256: artifact.sha256 },
            { signal: stopSignal },
          )
        ) {
          onAttemptProgress(artifact.size, { force: true });
          return;
        }
        const existingPartBytes = await peekSafePartSize(
          partPath,
          artifact.size,
        );

        startOffset =
          existingPartBytes > 0 && existingPartBytes < artifact.size
            ? existingPartBytes
            : 0;
        onAttemptProgress(startOffset, {
          force: startOffset > 0,
          ...(startOffset > 0 ? { resumedBytes: startOffset } : {}),
        });

        const outcome = await this.#downloadSingleAttempt(
          url,
          artifact,
          partPath,
          destPath,
          startOffset,
          etagState,
          deadlineAt,
          budget.maxDurationMs,
          now,
          (bytes, force) =>
            onAttemptProgress(bytes, {
              ...(force ? { force: true } : {}),
              ...(startOffset > 0 &&
              bytes >= startOffset &&
              bytes < artifact.size
                ? { resumedBytes: startOffset }
                : {}),
            }),
          stopSignal,
        );
        if (outcome.kind === "done") {
          return;
        }
        if (outcome.kind === "restart-zero") {
          if (
            rangeResetsRemaining > 0 &&
            Math.max(0, now() - startedAt) < budget.maxDurationMs
          ) {
            rangeResetsRemaining -= 1;
            totalAttempts -= 1;
            etagState.strongEtag = undefined;
            continue;
          }
          if (outcome.reason === "http-416") {
            throw new DownloadHttpStatusError(outcome.detail, 416);
          }
          throw new UpdateVerificationError(outcome.detail);
        }
        // outcome.kind === "subrange"
        if (Math.max(0, now() - startedAt) >= budget.maxDurationMs) {
          throw new DownloadLimitError(
            `Download of ${artifact.artifactId} exceeded max duration (${budget.maxDurationMs}ms)`,
          );
        }
        if (subrangeRequests < maxSubrangeRequests) {
          subrangeRequests += 1;
          totalAttempts -= 1;
          continue;
        }
        throw new DownloadLimitError(
          `Artifact ${artifact.artifactId} exceeded maximum sub-range requests (${maxSubrangeRequests})`,
        );
      } catch (error) {
        await removeRegularFileIfSafe(destPath).catch(() => undefined);
        if (stopSignal.aborted) {
          throw error;
        }

        const classified = classifyDownloadError(error);
        if (classified.deletePart) {
          await removeRegularFileIfSafe(partPath).catch(() => undefined);
        }

        const afterOffset = await peekSafePartSize(
          partPath,
          artifact.size,
        ).catch(() => 0);
        const advancedBytes = Math.max(0, afterOffset - startOffset);
        const elapsedMs = Math.max(0, now() - startedAt);

        // Immediately rotate to an untried mirror with zero delay when the
        // primary host fails before sending data (e.g. broken CDN / 503).
        if (
          elapsedMs < budget.maxDurationMs &&
          untriedMirrors > 0 &&
          advancedBytes === 0 &&
          !(error instanceof UpdateVerificationError) &&
          !(error instanceof DownloadLimitError)
        ) {
          untriedMirrors -= 1;
          candidateIdx += 1;
          etagState.strongEtag = undefined;
          continue;
        }

        const madeProgress = advancedBytes >= budget.progressResetBytes;
        if (madeProgress) {
          consecutiveFailures = 0;
        } else {
          consecutiveFailures += 1;
        }
        const canRetry =
          classified.retryable &&
          totalAttempts < budget.maxTotalAttempts &&
          consecutiveFailures <= budget.maxConsecutiveFailures &&
          elapsedMs < budget.maxDurationMs;

        if (!canRetry) {
          onFailureDetails?.({
            errorKind: classified.errorKind,
            ...(afterOffset > 0 ? { resumedBytes: afterOffset } : {}),
            attempts: totalAttempts,
          });
          throw error;
        }

        if (candidates.length > 1 && !madeProgress) {
          candidateIdx += 1;
          etagState.strongEtag = undefined;
        }
        retryCount += 1;
        const delayMs = computeDownloadRetryDelayMs({
          baseDelayMs: budget.baseDelayMs,
          maxDelayMs: budget.maxDelayMs,
          consecutiveFailures,
          madeProgress,
          random: this.#options.downloadRetryJitter,
        });
        const redactedError = sanitizeUpdateErrorText(
          error instanceof Error ? error.message : String(error),
        );
        this.#ctx?.log.info("bundle_updater.download_retry", {
          artifact: artifact.artifactId,
          attempt: retryCount,
          total_attempts: totalAttempts,
          max_total_attempts: budget.maxTotalAttempts,
          consecutive_failures: consecutiveFailures,
          advanced_bytes: advancedBytes,
          resumed_bytes: afterOffset,
          delay_ms: delayMs,
          error_kind: classified.errorKind,
          error: redactedError,
        });
        onAttemptProgress(afterOffset, {
          force: true,
          ...(afterOffset > 0 ? { resumedBytes: afterOffset } : {}),
          retrying: true,
          attempt: retryCount,
          maxAttempts: budget.maxTotalAttempts,
          retryDelayMs: delayMs,
          errorKind: classified.errorKind,
          errorMessage: redactedError,
        });
        const boundedDelayMs = Math.min(
          delayMs,
          Math.max(0, deadlineAt - now()),
        );
        await this.#sleepRetryDelay(boundedDelayMs, stopSignal);
      }
    }
  }

  async #downloadSingleAttempt(
    url: URL,
    artifact: ArtifactRef,
    partPath: string,
    destPath: string,
    offset: number,
    etagState: { strongEtag?: string },
    deadlineAt: number,
    maxDurationMs: number,
    now: () => number,
    onAttemptProgress: (attemptBytes: number, force?: boolean) => void,
    stopSignal: AbortSignal,
  ): Promise<BundleSingleAttemptOutcome> {
    if (!isAllowedFeedUrl(url)) {
      throw new Error(
        `Refusing non-HTTPS artifact URL: ${sanitizeUpdateErrorText(url.toString())}`,
      );
    }
    if (stopSignal.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    const deadline = createDownloadDeadline({
      deadlineAt,
      maxDurationMs,
      now,
      label: `Download of ${artifact.artifactId}`,
    });
    const idleTimeoutMs =
      this.#options.downloadIdleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
    const idleController = new AbortController();
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleController.abort(
          new DownloadTimeoutError(
            `Download of ${artifact.artifactId} timed out after ${idleTimeoutMs}ms without data`,
          ),
        );
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    const signal = AbortSignal.any([
      stopSignal,
      idleController.signal,
      deadline.signal,
    ]);
    let handle: FileHandle | undefined;
    let responseBody: ReadableStream | null = null;
    armIdleTimer();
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
      const response = await this.#fetchFollowingAllowedRedirects(
        url,
        signal,
        Math.min(idleTimeoutMs, Math.max(1, deadlineAt - now())),
        requestHeaders,
      );
      deadline.check();
      if (offset > 0 && response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        await removeRegularFileIfSafe(partPath).catch(() => undefined);
        return {
          kind: "restart-zero",
          reason: "http-416",
          detail: `HTTP 416 downloading ${artifact.artifactId}`,
        };
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new UpdateFetchError(
          `HTTP ${response.status} downloading ${artifact.artifactId}`,
          {
            url,
            ...(response.url ? { finalUrl: response.url } : {}),
            httpStatus: response.status,
          },
        );
      }
      responseBody = response.body;

      const rawEtag = response.headers.get("etag")?.trim();
      const strongEtag =
        rawEtag && !rawEtag.startsWith("W/") ? rawEtag : undefined;

      let startOffset = 0;
      let append = false;
      let expectedEnd = artifact.size - 1;
      let hash: Hash;
      if (offset > 0 && response.status === 206) {
        const contentRange =
          response.headers.get("content-range")?.trim() ?? "";
        const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(
          contentRange,
        );
        const start = rangeMatch ? Number(rangeMatch[1]) : -1;
        const end = rangeMatch ? Number(rangeMatch[2]) : -1;
        const total =
          rangeMatch && rangeMatch[3] !== "*"
            ? Number(rangeMatch[3])
            : artifact.size;
        const validRange =
          Boolean(rangeMatch) &&
          start === offset &&
          end >= offset &&
          end < artifact.size &&
          total === artifact.size;
        const resumed = validRange
          ? await openResumablePartAndSeedHashSafe(partPath, offset, {
              signal,
            })
          : undefined;
        if (!resumed) {
          await responseBody.cancel().catch(() => undefined);
          responseBody = null;
          await removeRegularFileIfSafe(partPath).catch(() => undefined);
          return {
            kind: "restart-zero",
            reason: "invalid-range",
            detail: `Invalid Content-Range or partial file prefix for ${artifact.artifactId}`,
          };
        }
        handle = resumed.handle;
        hash = resumed.hash;
        startOffset = offset;
        append = true;
        expectedEnd = end;
        etagState.strongEtag = strongEtag ?? etagState.strongEtag;
      } else {
        const declared = Number(response.headers.get("content-length") ?? "");
        if (Number.isFinite(declared) && declared > artifact.size) {
          await responseBody.cancel().catch(() => undefined);
          responseBody = null;
          throw new UpdateVerificationError(
            `Artifact ${artifact.artifactId} exceeded announced size`,
          );
        }
        handle = await openFreshPartSafe(partPath, { signal });
        hash = createHash("sha256");
        etagState.strongEtag = strongEtag;
      }

      const reader = responseBody.getReader();
      responseBody = null;
      const onStreamAbort = () => {
        void reader.cancel(signal.reason).catch(() => undefined);
      };
      signal.addEventListener("abort", onStreamAbort, { once: true });
      let received = startOffset;
      let streamCompleted = false;
      try {
        for (;;) {
          if (stopSignal.aborted) {
            throw stopSignal.reason ?? new Error("Aborted");
          }
          deadline.check();
          if (signal.aborted) {
            throw signal.reason ?? new Error("Aborted");
          }
          const { done, value } = await reader.read();
          if (done) {
            streamCompleted = true;
            break;
          }
          if (stopSignal.aborted) {
            throw stopSignal.reason ?? new Error("Aborted");
          }
          deadline.check();
          if (signal.aborted) {
            throw signal.reason ?? new Error("Aborted");
          }
          armIdleTimer();
          if (!value || value.byteLength === 0) continue;
          const chunk = Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          received += chunk.length;
          if (received > artifact.size) {
            throw new UpdateVerificationError(
              `Artifact ${artifact.artifactId} exceeded announced size`,
            );
          }
          let written = 0;
          while (written < chunk.length) {
            deadline.check();
            const { bytesWritten } = await handle.write(
              chunk,
              written,
              chunk.length - written,
            );
            written += bytesWritten;
          }
          hash.update(chunk);
          onAttemptProgress(received, false);
        }
      } finally {
        signal.removeEventListener("abort", onStreamAbort);
        if (!streamCompleted) {
          await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
      }
      clearTimeout(idleTimer);
      idleTimer = undefined;
      await handle.close();
      handle = undefined;
      if (stopSignal.aborted) {
        throw stopSignal.reason ?? new Error("Aborted");
      }
      deadline.check();

      if (received < artifact.size) {
        if (
          append &&
          expectedEnd < artifact.size - 1 &&
          received === expectedEnd + 1
        ) {
          return { kind: "subrange" };
        }
        throw new TruncatedDownloadError(
          `Artifact ${artifact.artifactId} download ended early (${received}/${artifact.size} bytes)`,
        );
      }
      if (hash.digest("hex") !== artifact.sha256) {
        await removeRegularFileIfSafe(partPath).catch(() => undefined);
        if (append) {
          return {
            kind: "restart-zero",
            reason: "checksum-mismatch",
            detail: `Checksum mismatch for ${artifact.artifactId}`,
          };
        }
        throw new UpdateVerificationError(
          `Checksum mismatch for ${artifact.artifactId}`,
        );
      }
      await verifyPartAndPromoteSafe(
        partPath,
        destPath,
        { size: artifact.size, sha256: artifact.sha256 },
        { signal: stopSignal },
      );
      onAttemptProgress(artifact.size, true);
      return { kind: "done" };
    } catch (error) {
      if (responseBody) {
        await responseBody.cancel().catch(() => undefined);
      }
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      if (error instanceof UpdateVerificationError) {
        await removeRegularFileIfSafe(partPath).catch(() => undefined);
      }
      if (
        !stopSignal.aborted &&
        deadline.signal.aborted &&
        deadline.signal.reason instanceof DownloadLimitError
      ) {
        throw deadline.signal.reason;
      }
      if (
        !stopSignal.aborted &&
        idleController.signal.aborted &&
        idleController.signal.reason instanceof DownloadTimeoutError
      ) {
        throw idleController.signal.reason;
      }
      throw error;
    } finally {
      clearTimeout(idleTimer);
      deadline.dispose();
    }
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
    const now = (this.#options.now ?? Date.now)();
    const elapsed = now - installedMs;
    if (elapsed < 0 || elapsed >= cooldownMs) return 0;
    return cooldownMs - elapsed;
  }

  #escalationThreshold(): number {
    const raw = this.#options.failureEscalationThreshold;
    if (raw === undefined) return DEFAULT_CHECK_FAILURE_ESCALATION_THRESHOLD;
    return Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_CHECK_FAILURE_ESCALATION_THRESHOLD;
  }

  #resetFailureDiagnostics(): void {
    this.#consecutiveFailures = 0;
    this.#suppressedFailures = 0;
    this.#lastFailureSignature = undefined;
    this.#escalatedSignature = undefined;
    this.#lastDiagnostic = {
      consecutiveFailures: 0,
      suppressedFailures: 0,
      escalated: false,
    };
  }

  #recordCheckSuccess(ctx: ModuleContext, channel: UpdateChannel): void {
    if (this.#consecutiveFailures > 0) {
      ctx.log.info("bundle_updater.check_recovered", {
        previous_failures: this.#consecutiveFailures,
        ...(this.#suppressedFailures > 0
          ? { suppressed_failures: this.#suppressedFailures }
          : {}),
        channel,
      });
    }
    this.#resetFailureDiagnostics();
    this.#lastCheckSucceeded = true;
  }

  #recordCheckFailure(
    ctx: ModuleContext,
    error: unknown,
    fallbackUrl: URL | undefined,
    channel: UpdateChannel,
    preserveState = false,
    phase: DesktopUpdateFailurePhase = "check",
    version?: string,
  ): void {
    this.#consecutiveFailures += 1;
    this.#lastCheckSucceeded = false;
    const rawDiag = classifyUpdateCheckError(
      error,
      { url: fallbackUrl },
      { plainErrorMessage: true },
    );
    const redactedMessage = sanitizeUpdateErrorText(rawDiag.message);
    const diag = { ...rawDiag, message: redactedMessage };
    const retryMs = this.#nextRetryDelayMs();
    const signature = `${diag.errorCategory}|${diag.httpStatus ?? ""}|${diag.url ?? ""}|${redactedMessage}`;
    const threshold = this.#escalationThreshold();
    const reachedThreshold = this.#consecutiveFailures >= threshold;
    const signatureChanged = signature !== this.#lastFailureSignature;
    const alreadyEscalatedSame = this.#escalatedSignature === signature;

    const baseFields: Record<string, unknown> = {
      error: redactedMessage,
      error_category: diag.errorCategory,
      background: this.#activeCheckBackground,
      ...(diag.url ? { url: diag.url } : {}),
      ...(diag.host ? { host: diag.host } : {}),
      ...(diag.finalUrl ? { final_url: diag.finalUrl } : {}),
      ...(diag.httpStatus !== undefined
        ? { http_status: diag.httpStatus }
        : {}),
      consecutive_failures: this.#consecutiveFailures,
      retry_ms: retryMs,
      channel,
    };

    if (signatureChanged || !alreadyEscalatedSame) {
      ctx.log.warn("bundle_updater.check_failed", {
        ...baseFields,
        ...(this.#suppressedFailures > 0
          ? { suppressed_failures: this.#suppressedFailures }
          : {}),
      });
      this.#lastFailureSignature = signature;
      this.#suppressedFailures = 0;
    } else {
      this.#suppressedFailures += 1;
    }

    const diagnosticSummary = reachedThreshold
      ? sanitizeUpdateErrorText(
          formatEscalatedCheckDiagnostic(diag, this.#consecutiveFailures),
        )
      : undefined;

    if (reachedThreshold && this.#escalatedSignature !== signature) {
      this.#escalatedSignature = signature;
      ctx.log.error("bundle_updater.check_escalated", {
        ...baseFields,
        threshold,
        diagnostic: diagnosticSummary,
      });
    }

    this.#lastDiagnostic = {
      consecutiveFailures: this.#consecutiveFailures,
      suppressedFailures: this.#suppressedFailures,
      escalated: reachedThreshold,
      lastErrorCategory: diag.errorCategory,
      ...(diag.url ? { lastErrorUrl: diag.url } : {}),
      ...(diag.host ? { lastErrorHost: diag.host } : {}),
      ...(diag.httpStatus !== undefined
        ? { lastHttpStatus: diag.httpStatus }
        : {}),
      ...(diagnosticSummary ? { lastDiagnostic: diagnosticSummary } : {}),
    };
    const attachedDetails =
      typeof error === "object" && error !== null
        ? (
            error as {
              __lingerFailureDetails?: {
                readonly errorKind: DesktopUpdateErrorKind;
                readonly resumedBytes?: number;
                readonly bytesTotal?: number;
                readonly attempts?: number;
              };
            }
          ).__lingerFailureDetails
        : undefined;
    const errorKind: DesktopUpdateErrorKind =
      attachedDetails?.errorKind ??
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
    if (!preserveState) {
      this.#setState({
        kind: "failed",
        error: redactedMessage,
        phase,
        errorCode: classifyUpdateError(error),
        ...(version ? { version } : {}),
        errorKind,
        ...(attachedDetails?.resumedBytes !== undefined &&
        attachedDetails.resumedBytes > 0
          ? { resumedBytes: attachedDetails.resumedBytes }
          : {}),
        ...(attachedDetails?.bytesTotal !== undefined &&
        attachedDetails.bytesTotal > 0
          ? { bytesTotal: attachedDetails.bytesTotal }
          : {}),
        ...(attachedDetails?.attempts !== undefined &&
        attachedDetails.attempts > 0
          ? { attempts: attachedDetails.attempts }
          : {}),
      });
    }
  }

  #nextRetryDelayMs(): number {
    const base = this.#options.retryDelayMs ?? RETRY_DELAY_MS;
    const cap = Math.max(
      base,
      this.#options.checkIntervalMs ?? CHECK_INTERVAL_MS,
    );
    const exp = Math.min(Math.max(0, this.#consecutiveFailures - 1), 10);
    return Math.min(base * 2 ** exp, cap);
  }

  #setState(state: BundleUpdaterState): void {
    this.#state = state;
    this.#ctx?.bus.emit("bundle.update_changed", state.kind);
  }
}
