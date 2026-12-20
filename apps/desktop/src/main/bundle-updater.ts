import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type {
  BundleModuleId,
  OptionalBundleModuleId,
  LocalReleaseDescriptor,
  ReleaseInfraPaths,
  ReleaseModuleEntry,
} from "@linger/local-installation/release-descriptor";

import type { DesktopUpdateFailurePhase } from "../shared/api.js";
import type { BundleStoreModule } from "./bundle-store.js";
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
      readonly version?: string;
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
  readonly defaultInfra?: ReleaseInfraPaths;
  readonly fetch?: typeof fetch;
  readonly publicKey?: string;
  readonly checkDelayMs?: number;
  readonly checkIntervalMs?: number;
  readonly retryDelayMs?: number;
  readonly manifestTimeoutMs?: number;
  readonly downloadIdleTimeoutMs?: number;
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
  }) =>
    | Promise<DelegatedShellCheckResult | void>
    | DelegatedShellCheckResult
    | void;
  /**
   * Invoked when `app-manifest.json(.sig)` is not present (HTTP 404) on the
   * feed so legacy v2-only releases can fall back to the Shell updater.
   */
  readonly onManifestMissing?: (options: {
    readonly channel: UpdateChannel;
    readonly background: boolean;
  }) =>
    | Promise<DelegatedShellCheckResult | void>
    | DelegatedShellCheckResult
    | void;
  /**
   * Invoked when a signed Schema 3 manifest is compatible with the installed
   * Shell, allowing the host to clear any stale Shell check failure.
   */
  readonly onCompatibleManifest?: () => void;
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
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
  #abortController: AbortController | undefined;
  #generation = 0;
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
        this.#staged = undefined;
        if (this.#state.kind === "staged") {
          this.#setState({ kind: "idle" });
        }
      }),
      ctx.bus.on("release.localmodels_failed", (appVersion) => {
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

  onPreferencesChanged(options: { readonly recheck?: boolean } = {}): void {
    if (!this.#started || !this.#ctx) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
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
    this.#delegatedFailure = false;
    this.#generation += 1;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#abortController?.abort();
    this.#abortController = undefined;
    this.#checking = undefined;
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
    if (this.#checking) return this.#checking;
    const generation = this.#generation;
    const pending = this.#check(background).finally(() => {
      if (this.#checking === pending) this.#checking = undefined;
      if (
        this.#started &&
        this.#generation === generation &&
        this.#ctx &&
        isAutoCheckUpdatesEnabled(this.#ctx.config.get())
      ) {
        this.#schedule(
          generation,
          this.#state.kind === "failed" ||
            this.#consecutiveFailures > 0 ||
            this.#delegatedFailure
            ? this.#nextRetryDelayMs()
            : (this.#options.checkIntervalMs ??
                configuredUpdateCheckIntervalMs(this.#ctx.config.get())),
        );
      }
    });
    this.#checking = pending;
    return pending;
  }

  async #check(background: boolean): Promise<void> {
    if (!this.#started || !this.#abortController) return;
    const generation = this.#generation;
    const stopSignal = this.#abortController.signal;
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
        error: error instanceof Error ? error.message : String(error),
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
    const priorStaged =
      previousState.kind === "staged" ? this.#staged : undefined;
    const priorShellRequired =
      previousState.kind === "shell-required" ? previousState : undefined;
    this.#delegatedFailure = false;
    // Periodic polls keep an already-actionable update visible instead of
    // flickering through transient `checking` while refreshing the manifest.
    const preserveDuringPoll =
      background &&
      (priorStaged !== undefined || priorShellRequired !== undefined);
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
        this.#setState({ kind: "idle" });
        return;
      }
      if (!signedManifest) {
        if (preserveDuringPoll) {
          if (await keepPriorStaged()) {
            if (stopSignal.aborted || this.#generation !== generation) {
              this.#setState({ kind: "idle" });
              return;
            }
            this.#recordCheckSuccess(ctx, channel);
            if (this.#state !== priorStaged) {
              this.#setState(priorStaged!);
            }
            return;
          }
          if (stopSignal.aborted || this.#generation !== generation) {
            this.#setState({ kind: "idle" });
            return;
          }
          if (keepPriorShellRequired()) {
            this.#recordCheckSuccess(ctx, channel);
            return;
          }
        }
        this.#staged = undefined;
        const delegated = await this.#options.onManifestMissing?.({
          channel,
          background,
        });
        if (stopSignal.aborted || this.#generation !== generation) {
          this.#setState({ kind: "idle" });
          return;
        }
        if (delegated?.failed) {
          this.#consecutiveFailures += 1;
          this.#delegatedFailure = true;
          this.#lastCheckSucceeded = false;
        } else {
          this.#recordCheckSuccess(ctx, channel);
        }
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
        background,
      );
      if (stopSignal.aborted || this.#generation !== generation) {
        this.#setState({ kind: "idle" });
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
      this.#options.onCompatibleManifest?.();

      const currentPtr = await store.readCurrent();
      const currentDesc = await store.currentRelease();
      if (stopSignal.aborted || this.#generation !== generation) {
        this.#setState({ kind: "idle" });
        return;
      }
      const shellVersion = isValidVersion(this.#options.shellVersion)
        ? this.#options.shellVersion
        : undefined;
      const alreadyAtOrPast = currentPtr
        ? compareVersions(resolved.appVersion, currentPtr.appVersion) <= 0 ||
          (shellVersion !== undefined &&
            compareVersions(resolved.appVersion, shellVersion) <= 0)
        : shellVersion !== undefined &&
          compareVersions(resolved.appVersion, shellVersion) < 0;
      if (alreadyAtOrPast) {
        this.#recordCheckSuccess(ctx, channel);
        this.#staged = undefined;
        this.#setState({ kind: "idle" });
        return;
      }

      const denylisted = await store.isDenylisted(resolved.appVersion);
      if (stopSignal.aborted || this.#generation !== generation) {
        this.#setState({ kind: "idle" });
        return;
      }
      if (denylisted) {
        ctx.log.warn("bundle_updater.version_denylisted", {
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
        if (stopSignal.aborted || this.#generation !== generation) {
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
      const stageResult = await this.#downloadAndStageDiff(
        resolvedSigned,
        feed,
        store,
        currentDesc,
        stopSignal,
      );
      if (stopSignal.aborted || this.#generation !== generation) {
        this.#setState({ kind: "idle" });
        return;
      }
      if (stageResult.skipped) {
        this.#consecutiveFailures = 0;
        this.#lastCheckSucceeded = true;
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
        this.#setState({ kind: "idle" });
        return;
      }
      let preserveState = false;
      if (preserveDuringPoll) {
        if (await keepPriorStaged()) {
          if (stopSignal.aborted || this.#generation !== generation) {
            this.#setState({ kind: "idle" });
            return;
          }
          if (this.#state !== priorStaged) {
            this.#setState(priorStaged!);
          }
          preserveState = true;
        } else if (stopSignal.aborted || this.#generation !== generation) {
          this.#setState({ kind: "idle" });
          return;
        } else if (keepPriorShellRequired()) {
          preserveState = true;
        }
      }
      this.#recordCheckFailure(
        ctx,
        error,
        manifestTargetUrl,
        channel,
        preserveState,
        failurePhase,
        targetVersion,
      );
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
    background: boolean,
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
        manifest,
        compat.minShellVersion,
        installId,
        stopSignal,
        generation,
        background,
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
        manifest,
        compat.minShellVersion,
        installId,
        stopSignal,
        generation,
        background,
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
        manifest,
        compat.minShellVersion,
        installId,
        stopSignal,
        generation,
        background,
      );
    }
    return { signed: fallback };
  }

  async #handleShellUpgradeRequired(
    manifest: AppManifestV3,
    minShellVersion: string,
    installId: string,
    stopSignal: AbortSignal,
    generation: number,
    background: boolean,
  ): Promise<{ readonly delegatedFailure: boolean }> {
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
      background,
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
    if (!lmArtifact || !lmBundle || !lmTargetChanged) {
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

    // Even when currentPy.sha256 matches (e.g. BYOK/Subscription shell-seed
    // that never unpacked Python), stage the localmodels-python archive unless
    // <home>/tools/localmodels/python/<sha256>/runtime.json is on disk.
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
  ): Promise<AllBundleId[]> {
    const appChangedIds: AllBundleId[] = appTasks.map((t) => t.id);
    const bytesTotal = appTasks.reduce((sum, t) => sum + t.artifact.size, 0);
    let bytesDownloaded = 0;
    const now = this.#options.now ?? (() => Date.now());
    const progressEmitIntervalMs = Math.max(
      0,
      this.#options.progressEmitIntervalMs ?? PROGRESS_EMIT_INTERVAL_MS,
    );
    let lastProgressEmitAt = 0;
    let lastProgressEmitBytes = -1;
    const reportDownloadProgress = (force: boolean): void => {
      const nextState: BundleUpdaterState = {
        kind: "downloading",
        version: manifest.appVersion,
        changedModules: appChangedIds,
        bytesDownloaded,
        bytesTotal,
      };
      this.#state = nextState;
      if (bytesDownloaded === lastProgressEmitBytes) return;
      const currentMs = now();
      const isTerminalProgress =
        bytesTotal > 0 && bytesDownloaded >= bytesTotal;
      if (
        !force &&
        !isTerminalProgress &&
        currentMs - lastProgressEmitAt < progressEmitIntervalMs
      ) {
        return;
      }
      lastProgressEmitAt = currentMs;
      lastProgressEmitBytes = bytesDownloaded;
      this.#ctx?.bus.emit("bundle.update_changed", nextState.kind);
    };

    if (appTasks.length > 0) reportDownloadProgress(true);

    for (const task of appTasks) {
      if (stopSignal.aborted) {
        throw stopSignal.reason ?? new Error("Aborted");
      }
      const destFile = path.join(
        store.downloadsDir,
        `${task.artifact.artifactId}.tar.zst`,
      );
      const baseDownloaded = bytesDownloaded;
      await this.#downloadWithMirrors(
        feed,
        task.artifact,
        destFile,
        (attemptBytes) => {
          bytesDownloaded = baseDownloaded + attemptBytes;
          reportDownloadProgress(false);
        },
        stopSignal,
      );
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
      if (stopSignal.aborted) {
        throw lmError;
      }
      const reason =
        lmError instanceof Error ? lmError.message : String(lmError);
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

    const appChangedIds = await this.#stageAppTasks(
      manifest,
      feed,
      store,
      appTasks,
      stopSignal,
    );

    const lmResult = lmPlan.readyToStage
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

    if (stopSignal.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    if (!appModulesChanged && !lmResult.staged && lmPlan.lmTargetChanged) {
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
    await store.writeReleaseDescriptor(descriptor);
    return {
      changedModules: [...appChangedIds, ...lmResult.ids],
    };
  }

  async #fetchFollowingAllowedRedirects(
    initialUrl: URL,
    signal: AbortSignal,
    idleTimeoutMs?: number,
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
          allowLocal: allowLoopbackUpdateFeed(),
        });
      } catch (error) {
        if (
          error instanceof ManifestError ||
          error instanceof UpdateFetchError
        ) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new UpdateFetchError(message, { url: initialUrl, cause: error });
      }
    }
    const fetchImpl = this.#options.fetch;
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
          headers: { "User-Agent": ZERO_UPLOAD_USER_AGENT },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/redirect|cancel/i.test(message)) {
          try {
            response = await fetchImpl(current, {
              redirect: "follow",
              signal,
              credentials: "omit",
              headers: { "User-Agent": ZERO_UPLOAD_USER_AGENT },
            });
          } catch (fallbackError) {
            const fallbackMessage =
              fallbackError instanceof Error
                ? fallbackError.message
                : String(fallbackError);
            throw new UpdateFetchError(fallbackMessage, {
              url: initialUrl,
              finalUrl: current,
              cause: fallbackError,
            });
          }
        } else {
          if (
            error instanceof ManifestError ||
            error instanceof UpdateFetchError
          ) {
            throw error;
          }
          throw new UpdateFetchError(message, {
            url: initialUrl,
            finalUrl: current,
            cause: error,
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

  async #downloadWithMirrors(
    feed: string,
    artifact: ArtifactRef,
    destPath: string,
    onAttemptProgress: (attemptBytes: number) => void,
    stopSignal: AbortSignal,
  ): Promise<void> {
    const candidates = [artifact.url, ...(artifact.mirrors ?? [])];
    let lastError: unknown;
    for (const candidate of candidates) {
      if (stopSignal.aborted) {
        throw stopSignal.reason ?? new Error("Aborted");
      }
      try {
        onAttemptProgress(0);
        await this.#downloadSingle(
          resolveArtifactUrl(feed, candidate),
          artifact,
          destPath,
          onAttemptProgress,
          stopSignal,
        );
        return;
      } catch (error) {
        lastError = error;
        await rm(destPath, { force: true }).catch(() => undefined);
        if (stopSignal.aborted) {
          throw error;
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(
          typeof lastError === "string"
            ? lastError
            : `Failed to download ${artifact.artifactId}`,
        );
  }

  async #downloadSingle(
    url: URL,
    artifact: ArtifactRef,
    destPath: string,
    onAttemptProgress: (attemptBytes: number) => void,
    stopSignal: AbortSignal,
  ): Promise<void> {
    if (!isAllowedFeedUrl(url)) {
      throw new Error(`Refusing non-HTTPS artifact URL: ${url.toString()}`);
    }
    if (stopSignal.aborted) {
      throw stopSignal.reason ?? new Error("Aborted");
    }
    const downloadsDir = path.dirname(destPath);
    await mkdir(downloadsDir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(downloadsDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error("Bundle downloads directory is not a regular directory");
    }
    const idleTimeoutMs =
      this.#options.downloadIdleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
    const idleController = new AbortController();
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleController.abort(
          new Error(
            `Download of ${artifact.artifactId} timed out after ${idleTimeoutMs}ms without data`,
          ),
        );
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    const signal = AbortSignal.any([stopSignal, idleController.signal]);
    const partPath = `${destPath}.${randomUUID()}.part`;
    let sink: ReturnType<typeof createWriteStream> | undefined;
    let responseBody: ReadableStream | null = null;
    let streamConsumed = false;
    armIdleTimer();
    try {
      const response = await this.#fetchFollowingAllowedRedirects(
        url,
        signal,
        idleTimeoutMs,
      );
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
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > artifact.size) {
        await responseBody.cancel().catch(() => undefined);
        streamConsumed = true;
        throw new Error(
          `Artifact ${artifact.artifactId} exceeded announced size`,
        );
      }
      const hash = createHash("sha256");
      let received = 0;
      async function* meter(chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          armIdleTimer();
          received += chunk.length;
          if (received > artifact.size) {
            throw new Error(
              `Artifact ${artifact.artifactId} exceeded announced size`,
            );
          }
          hash.update(chunk);
          onAttemptProgress(received);
          yield chunk;
        }
      }
      sink = createWriteStream(partPath, { flags: "wx", mode: 0o600 });
      streamConsumed = true;
      await pipeline(Readable.fromWeb(responseBody as never), meter, sink, {
        signal,
      });
      if (
        received !== artifact.size ||
        hash.digest("hex") !== artifact.sha256
      ) {
        throw new Error(`Checksum mismatch for ${artifact.artifactId}`);
      }
      await rename(partPath, destPath);
    } catch (error) {
      if (!streamConsumed && responseBody) {
        await responseBody.cancel().catch(() => undefined);
      }
      if (sink) {
        if (!sink.destroyed) sink.destroy();
        if (!sink.closed) await once(sink, "close").catch(() => undefined);
      }
      await rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(idleTimer);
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
    this.#consecutiveFailures = 0;
    this.#suppressedFailures = 0;
    this.#lastFailureSignature = undefined;
    this.#escalatedSignature = undefined;
    this.#lastDiagnostic = {
      consecutiveFailures: 0,
      suppressedFailures: 0,
      escalated: false,
    };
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
    const diag = classifyUpdateCheckError(
      error,
      { url: fallbackUrl },
      { plainErrorMessage: true },
    );
    const retryMs = this.#nextRetryDelayMs();
    const signature = `${diag.errorCategory}|${diag.httpStatus ?? ""}|${diag.url ?? ""}|${diag.message}`;
    const threshold = this.#escalationThreshold();
    const reachedThreshold = this.#consecutiveFailures >= threshold;
    const signatureChanged = signature !== this.#lastFailureSignature;
    const alreadyEscalatedSame = this.#escalatedSignature === signature;

    const baseFields: Record<string, unknown> = {
      error: diag.message,
      error_category: diag.errorCategory,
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
      ? formatEscalatedCheckDiagnostic(diag, this.#consecutiveFailures)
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
    if (!preserveState) {
      this.#setState({
        kind: "failed",
        error: diag.message,
        phase,
        ...(version ? { version } : {}),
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
