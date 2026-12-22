import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  removeRetrying,
  renameRetrying,
} from "@linger/local-installation/fs-retry";
import type { Region } from "@linger/service-kit";

import type {
  OptionalPackDownloadAuditEvent,
  OptionalPackDownloadPlan,
  OptionalPackId,
  OptionalPacksSnapshot,
  OptionalPackStatus,
  PackageProfile,
} from "../../shared/optional-packs-api.js";
import {
  classifyUrlBoundary,
  recordOptionalPackActivity,
} from "../network-activity.js";
import {
  defaultInstallAuditPath,
  defaultOptionalPacksAuditPath,
  OptionalPackAuditStore,
  readInstallAuditRecord,
} from "./audit-store.js";
import {
  downloadOptionalPackArchive,
  OptionalPackDownloadError,
} from "./downloader.js";
import {
  buildDownloadPlan,
  type ResolvedOptionalPackArtifact,
  resolveOptionalPacksFromManifest,
  type VerifiedComponentsManifest,
} from "./manifest.js";
import {
  CUA_MACOS_TEAM_ID,
  isPackSupportedOnTarget,
  OPTIONAL_PACK_DEFINITIONS,
  OPTIONAL_PACK_IDS,
  resolveOptionalPacksRoot,
  resolvePackageProfile,
} from "./profile.js";
import {
  type CodesignRunner,
  extractPackArchive,
  verifyMacOsCuaCodesign,
} from "./verifier.js";

const INSTALLED_MARKER_FILE = ".installed-pack.json";
const MANIFEST_RETRY_COOLDOWN_MS = 30_000;

interface InstalledPackMarker {
  readonly id: OptionalPackId;
  readonly version: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly sourceUrl: string;
  readonly sourceDomain: string;
  readonly sha256Verified: boolean;
  readonly codesignVerified?: boolean;
  readonly installedAt: string;
}

/**
 * Structured non-crashing error raised when a feature (Voice, Computer-Use,
 * Windows Shell) is triggered in `slim` mode before its optional pack is
 * installed. UI layers use `plan` to render a one-click transparent install card.
 */
export class OptionalPackRequiredError extends Error {
  readonly code = "OPTIONAL_PACK_REQUIRED" as const;
  readonly action = "install_optional_pack" as const;
  readonly packId: OptionalPackId;
  readonly label: string;
  readonly plan: OptionalPackDownloadPlan | null;

  constructor(packId: OptionalPackId, plan: OptionalPackDownloadPlan | null) {
    const def = OPTIONAL_PACK_DEFINITIONS[packId];
    super(
      `${def.label} (${packId}) is not installed in slim mode. Confirm and install this optional pack to enable it.`,
    );
    this.name = "OptionalPackRequiredError";
    this.packId = packId;
    this.label = def.label;
    this.plan = plan;
  }
}

export interface OptionalPackManagerOptions {
  readonly profile?: PackageProfile;
  readonly target?: string;
  readonly platform?: NodeJS.Platform;
  readonly packsRoot?: string;
  readonly downloadsDir?: string;
  readonly bundledDirs?: Partial<Record<OptionalPackId, string>>;
  readonly homeDir?: string;
  readonly installAuditPath?: string;
  readonly packAuditPath?: string;
  readonly region?: Region | (() => Region);
  readonly fetch?: typeof fetch;
  readonly codesignExec?: CodesignRunner;
  readonly maxAttemptsPerUrl?: number;
  readonly retryDelayMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly loadManifest?: () => Promise<VerifiedComponentsManifest | null>;
  readonly feedBase?: string | (() => string);
  readonly mirrorUrl?: string | (() => string | undefined);
  readonly allowLoopback?: boolean | (() => boolean);
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly remove?: (target: string) => Promise<void>;
  readonly onPackInstalled?: (
    packId: OptionalPackId,
    installDir: string,
  ) => void | Promise<void>;
  readonly onStatusChange?: (status: OptionalPackStatus) => void;
}

export interface InstallOptionalPackOptions {
  /** Must be explicitly `true` after displaying domain, URL, version, and size. */
  readonly confirmed: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (status: OptionalPackStatus) => void;
}

export class OptionalPackManager {
  readonly #profile: PackageProfile;
  readonly #target: string;
  readonly #platform: NodeJS.Platform;
  readonly #packsRoot: string;
  readonly #downloadsDir: string;
  readonly #bundledDirs: Partial<Record<OptionalPackId, string>>;
  readonly #installAuditPath: string;
  readonly #auditStore: OptionalPackAuditStore;
  readonly #region: () => Region;
  readonly #fetch?: typeof fetch;
  readonly #codesignExec?: CodesignRunner;
  readonly #maxAttemptsPerUrl?: number;
  readonly #retryDelayMs?: number;
  readonly #loadManifest?: () => Promise<VerifiedComponentsManifest | null>;
  readonly #feedBase?: string | (() => string);
  readonly #mirrorUrl?: string | (() => string | undefined);
  readonly #allowLoopback: boolean | (() => boolean);
  readonly #rename?: (from: string, to: string) => Promise<void>;
  readonly #remove?: (target: string) => Promise<void>;
  readonly #onPackInstalled?: (
    packId: OptionalPackId,
    installDir: string,
  ) => void | Promise<void>;
  readonly #onStatusChange?: (status: OptionalPackStatus) => void;

  #catalog = new Map<OptionalPackId, ResolvedOptionalPackArtifact>();
  #manifestLoadInflight: Promise<void> | undefined;
  #lastManifestFailureAt = 0;
  readonly #statuses = new Map<OptionalPackId, OptionalPackStatus>();
  readonly #activeDownloadListeners = new Set<
    (ids: readonly OptionalPackId[]) => void
  >();
  #lastActiveDownloadKey = "";
  readonly #activeControllers = new Map<OptionalPackId, AbortController>();
  readonly #inflight = new Map<OptionalPackId, Promise<OptionalPackStatus>>();

  constructor(options: OptionalPackManagerOptions = {}) {
    const env = options.env ?? process.env;
    const home = options.homeDir ?? os.homedir();
    this.#platform = options.platform ?? process.platform;
    this.#target = options.target ?? `${this.#platform}-${process.arch}`;
    this.#profile = options.profile ?? resolvePackageProfile(env, "slim");
    this.#packsRoot = resolveOptionalPacksRoot(
      options.packsRoot ?? path.join(home, ".lingerx", "optional-packs"),
      env,
    );
    this.#downloadsDir =
      options.downloadsDir ?? path.join(this.#packsRoot, ".downloads");
    this.#bundledDirs = options.bundledDirs ?? {};
    this.#installAuditPath =
      options.installAuditPath ?? defaultInstallAuditPath(home);
    this.#auditStore = new OptionalPackAuditStore(
      options.packAuditPath ?? defaultOptionalPacksAuditPath(home),
      this.#platform,
    );
    const regionOpt = options.region;
    this.#region =
      typeof regionOpt === "function"
        ? regionOpt
        : () => regionOpt ?? (env.SIMPLEX_REGION === "cn" ? "cn" : "global");
    this.#fetch = options.fetch;
    this.#codesignExec = options.codesignExec;
    this.#maxAttemptsPerUrl = options.maxAttemptsPerUrl;
    this.#retryDelayMs = options.retryDelayMs;
    this.#loadManifest = options.loadManifest;
    this.#feedBase = options.feedBase;
    this.#mirrorUrl = options.mirrorUrl;
    this.#allowLoopback = options.allowLoopback ?? false;
    this.#rename = options.rename;
    this.#remove = options.remove;
    this.#onPackInstalled = options.onPackInstalled;
    this.#onStatusChange = options.onStatusChange;
  }

  get profile(): PackageProfile {
    return this.#profile;
  }

  get target(): string {
    return this.#target;
  }

  get packsRoot(): string {
    return this.#packsRoot;
  }

  invalidateManifest(): void {
    this.#catalog.clear();
    this.#lastManifestFailureAt = 0;
    this.#manifestLoadInflight = undefined;
  }

  setVerifiedManifest(manifest: VerifiedComponentsManifest): void {
    const feedBase =
      typeof this.#feedBase === "function" ? this.#feedBase() : this.#feedBase;
    const mirrorUrl =
      typeof this.#mirrorUrl === "function"
        ? this.#mirrorUrl()
        : this.#mirrorUrl;
    const allowLoopback =
      typeof this.#allowLoopback === "function"
        ? this.#allowLoopback()
        : this.#allowLoopback;
    this.#catalog = resolveOptionalPacksFromManifest(manifest, this.#target, {
      feedBase,
      mirrorUrl,
      allowLoopback,
    });
  }

  async #ensureCatalogLoaded(options?: {
    readonly force?: boolean;
    readonly swallowErrors?: boolean;
  }): Promise<void> {
    if (this.#catalog.size > 0 || !this.#loadManifest) return;
    if (
      !options?.force &&
      this.#lastManifestFailureAt > 0 &&
      Date.now() - this.#lastManifestFailureAt < MANIFEST_RETRY_COOLDOWN_MS
    ) {
      return;
    }
    if (!this.#manifestLoadInflight) {
      const loader = this.#loadManifest;
      this.#manifestLoadInflight = (async () => {
        const manifest = await loader();
        if (manifest) {
          this.setVerifiedManifest(manifest);
        }
        this.#lastManifestFailureAt = 0;
      })()
        .catch((error: unknown) => {
          this.#lastManifestFailureAt = Date.now();
          throw error;
        })
        .finally(() => {
          this.#manifestLoadInflight = undefined;
        });
    }
    try {
      await this.#manifestLoadInflight;
    } catch (error) {
      if (options?.swallowErrors) return;
      throw error;
    }
  }

  packInstallDir(packId: OptionalPackId): string {
    return path.join(this.#packsRoot, packId);
  }

  async #readInstalledMarker(
    packId: OptionalPackId,
  ): Promise<InstalledPackMarker | null> {
    const markerPath = path.join(
      this.packInstallDir(packId),
      INSTALLED_MARKER_FILE,
    );
    try {
      const parsed = JSON.parse(
        await readFile(markerPath, "utf8"),
      ) as Partial<InstalledPackMarker>;
      if (
        parsed.id !== packId ||
        typeof parsed.sha256 !== "string" ||
        parsed.sha256Verified !== true
      ) {
        return null;
      }
      return parsed as InstalledPackMarker;
    } catch {
      return null;
    }
  }

  #resolveBundledDir(packId: OptionalPackId): string | undefined {
    const candidate = this.#bundledDirs[packId];
    if (candidate && existsSync(candidate)) return candidate;
    return undefined;
  }

  async getStatus(packId: OptionalPackId): Promise<OptionalPackStatus> {
    if (this.#profile !== "offline-full") {
      await this.#ensureCatalogLoaded({ swallowErrors: true });
    }
    const def = OPTIONAL_PACK_DEFINITIONS[packId];
    const supported = isPackSupportedOnTarget(packId, this.#target);
    const requiresCodesign =
      packId === "computer-use" && this.#target.startsWith("darwin-");
    const artifact = this.#catalog.get(packId);

    const inFlightStatus = this.#statuses.get(packId);
    if (
      inFlightStatus &&
      (inFlightStatus.state === "downloading" ||
        inFlightStatus.state === "verifying" ||
        inFlightStatus.state === "extracting")
    ) {
      return inFlightStatus;
    }

    if (!supported) {
      return {
        id: packId,
        label: def.label,
        description: def.description,
        mode: def.mode,
        required: def.required,
        state: "unsupported-platform",
        supported: false,
        extractTo: def.extractTo,
        requiresCodesignVerification: false,
      };
    }

    const bundledDir = this.#resolveBundledDir(packId);
    if (this.#profile === "offline-full" || bundledDir) {
      return {
        id: packId,
        label: artifact?.label ?? def.label,
        description: artifact?.description ?? def.description,
        mode: def.mode,
        required: def.required,
        state: "bundled",
        supported: true,
        version: artifact?.version,
        sizeBytes: artifact?.sizeBytes,
        extractTo: artifact?.extractTo ?? def.extractTo,
        installPath: bundledDir,
        sha256Verified: true,
        codesignVerified: requiresCodesign ? true : undefined,
        requiresCodesignVerification: requiresCodesign,
        ...(requiresCodesign ? { codesignTeamId: CUA_MACOS_TEAM_ID } : {}),
      };
    }

    const marker = await this.#readInstalledMarker(packId);
    if (marker) {
      return {
        id: packId,
        label: artifact?.label ?? def.label,
        description: artifact?.description ?? def.description,
        mode: def.mode,
        required: def.required,
        state: "installed",
        supported: true,
        version: marker.version,
        sizeBytes: marker.sizeBytes,
        downloadedBytes: marker.sizeBytes,
        sha256: marker.sha256,
        extractTo: artifact?.extractTo ?? def.extractTo,
        installPath: this.packInstallDir(packId),
        sourceDomain: marker.sourceDomain,
        sourceUrl: marker.sourceUrl,
        sha256Verified: marker.sha256Verified,
        codesignVerified: marker.codesignVerified,
        requiresCodesignVerification: requiresCodesign,
        ...(requiresCodesign ? { codesignTeamId: CUA_MACOS_TEAM_ID } : {}),
        updatedAt: marker.installedAt,
      };
    }

    if (inFlightStatus?.state === "error") {
      return inFlightStatus;
    }

    return {
      id: packId,
      label: artifact?.label ?? def.label,
      description: artifact?.description ?? def.description,
      mode: def.mode,
      required: def.required,
      state: "not-installed",
      supported: true,
      version: artifact?.version,
      sizeBytes: artifact?.sizeBytes,
      sha256: artifact?.sha256,
      extractTo: artifact?.extractTo ?? def.extractTo,
      sourceDomain: artifact
        ? buildDownloadPlan(artifact, { region: this.#region() }).primaryDomain
        : undefined,
      sourceUrl: artifact
        ? buildDownloadPlan(artifact, { region: this.#region() }).primaryUrl
        : undefined,
      requiresCodesignVerification: requiresCodesign,
      ...(requiresCodesign ? { codesignTeamId: CUA_MACOS_TEAM_ID } : {}),
    };
  }

  async previewInstall(
    packId: OptionalPackId,
  ): Promise<OptionalPackDownloadPlan | null> {
    if (!isPackSupportedOnTarget(packId, this.#target)) return null;
    await this.#ensureCatalogLoaded({ force: true });
    const artifact = this.#catalog.get(packId);
    if (!artifact) return null;
    return buildDownloadPlan(artifact, { region: this.#region() });
  }

  /**
   * Returns the installed or bundled pack directory, or throws a structured
   * `OptionalPackRequiredError` (with pre-download plan) instead of crashing.
   */
  async requirePack(packId: OptionalPackId): Promise<string> {
    const status = await this.getStatus(packId);
    if (
      (status.state === "installed" || status.state === "bundled") &&
      status.installPath
    ) {
      return status.installPath;
    }
    if (status.state === "bundled") {
      return this.packInstallDir(packId);
    }
    const plan = await this.previewInstall(packId);
    throw new OptionalPackRequiredError(packId, plan);
  }

  cancel(packId: OptionalPackId): boolean {
    const controller = this.#activeControllers.get(packId);
    if (!controller) return false;
    controller.abort(new Error("Cancelled by user"));
    return true;
  }

  /**
   * Pure in-memory read of optional packs currently downloading, verifying, or
   * extracting. Performs zero disk I/O and zero network/manifest requests so
   * background guards (such as PowerAwakeGuard) stay 100% air-gap safe.
   */
  activeDownloadPackIds(): readonly OptionalPackId[] {
    const ids: OptionalPackId[] = [];
    for (const [id, status] of this.#statuses) {
      if (
        status.state === "downloading" ||
        status.state === "verifying" ||
        status.state === "extracting"
      ) {
        ids.push(id);
      }
    }
    ids.sort();
    return ids;
  }

  onActiveDownloadsChange(
    listener: (ids: readonly OptionalPackId[]) => void,
  ): () => void {
    this.#activeDownloadListeners.add(listener);
    return () => {
      this.#activeDownloadListeners.delete(listener);
    };
  }

  #publishStatus(
    status: OptionalPackStatus,
    onProgress?: (status: OptionalPackStatus) => void,
  ): OptionalPackStatus {
    this.#statuses.set(status.id, status);
    onProgress?.(status);
    this.#onStatusChange?.(status);
    const activeIds = this.activeDownloadPackIds();
    const nextKey = activeIds.join(",");
    if (nextKey !== this.#lastActiveDownloadKey) {
      this.#lastActiveDownloadKey = nextKey;
      for (const listener of this.#activeDownloadListeners) {
        try {
          listener(activeIds);
        } catch {
          // Listener errors must never destabilize pack installation.
        }
      }
    }
    return status;
  }

  async install(
    packId: OptionalPackId,
    options: InstallOptionalPackOptions,
  ): Promise<OptionalPackStatus> {
    if (options.confirmed !== true) {
      throw new Error(
        `User confirmation is required before downloading optional pack "${packId}"`,
      );
    }
    const existing = this.#inflight.get(packId);
    if (existing) return existing;

    const task = this.#runInstall(packId, options).finally(() => {
      this.#inflight.delete(packId);
      this.#activeControllers.delete(packId);
    });
    this.#inflight.set(packId, task);
    return task;
  }

  async #runInstall(
    packId: OptionalPackId,
    options: InstallOptionalPackOptions,
  ): Promise<OptionalPackStatus> {
    const plan = await this.previewInstall(packId);
    if (!plan) {
      throw new Error(
        `No verified download manifest entry available for optional pack "${packId}" on ${this.#target}`,
      );
    }
    const controller = new AbortController();
    this.#activeControllers.set(packId, controller);
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener(
          "abort",
          () => controller.abort(options.signal?.reason),
          { once: true },
        );
      }
    }

    const activityId = randomUUID();
    const startedAt = Date.now();
    const boundary = classifyUrlBoundary(plan.primaryUrl);
    const baseStatus = {
      id: packId,
      label: plan.label,
      description: plan.description,
      mode: plan.mode,
      required: plan.required,
      supported: true,
      version: plan.version,
      sizeBytes: plan.sizeBytes,
      sha256: plan.sha256,
      extractTo: plan.extractTo,
      sourceDomain: plan.primaryDomain,
      sourceUrl: plan.primaryUrl,
      requiresCodesignVerification: plan.requiresCodesignVerification,
      ...(plan.codesignTeamId ? { codesignTeamId: plan.codesignTeamId } : {}),
    } as const;

    this.#publishStatus(
      { ...baseStatus, state: "downloading", downloadedBytes: 0 },
      options.onProgress,
    );
    recordOptionalPackActivity({
      id: activityId,
      target: plan.primaryDomain,
      boundary,
      state: "active",
      sent: Buffer.byteLength(new URL(plan.primaryUrl).pathname),
    });

    const archiveFile = path.join(
      this.#downloadsDir,
      `${packId}-${this.#target}-${plan.sha256.slice(0, 12)}.${plan.format}`,
    );
    const stagingDir = path.join(
      this.#packsRoot,
      `${packId}.staging-${randomUUID()}`,
    );
    let lastBytes = 0;
    let activeUrl = plan.primaryUrl;
    let activeDomain = plan.primaryDomain;

    try {
      const downloaded = await downloadOptionalPackArchive({
        plan,
        destinationFile: archiveFile,
        region: this.#region(),
        platform: this.#platform,
        signal: controller.signal,
        fetch: this.#fetch,
        maxAttemptsPerUrl: this.#maxAttemptsPerUrl,
        retryDelayMs: this.#retryDelayMs,
        onProgress: (progress) => {
          activeUrl = progress.url;
          activeDomain = progress.domain;
          const delta = Math.max(0, progress.downloadedBytes - lastBytes);
          lastBytes = progress.downloadedBytes;
          if (delta > 0) {
            recordOptionalPackActivity({
              id: activityId,
              target: progress.domain,
              boundary: classifyUrlBoundary(progress.url),
              state: "receiving",
              received: delta,
            });
          }
          this.#publishStatus(
            {
              ...baseStatus,
              state: "downloading",
              downloadedBytes: progress.downloadedBytes,
              sourceDomain: progress.domain,
              sourceUrl: progress.url,
            },
            options.onProgress,
          );
        },
      });

      this.#publishStatus(
        {
          ...baseStatus,
          state: "extracting",
          downloadedBytes: plan.sizeBytes,
          sourceDomain: downloaded.domain,
          sourceUrl: downloaded.url,
          sha256Verified: true,
        },
        options.onProgress,
      );

      await extractPackArchive(downloaded.filePath, plan.format, stagingDir, {
        signal: controller.signal,
      });

      let codesignVerified: boolean | undefined;
      if (plan.requiresCodesignVerification) {
        this.#publishStatus(
          {
            ...baseStatus,
            state: "verifying",
            downloadedBytes: plan.sizeBytes,
            sourceDomain: downloaded.domain,
            sourceUrl: downloaded.url,
            sha256Verified: true,
          },
          options.onProgress,
        );
        const cs = await verifyMacOsCuaCodesign(stagingDir, {
          platform: this.#platform,
          signal: controller.signal,
          exec: this.#codesignExec,
          candidateBinaries:
            OPTIONAL_PACK_DEFINITIONS[packId].macosCodesignBinaries,
        });
        codesignVerified = cs.verified;
      }

      const installedAt = new Date().toISOString();
      const marker: InstalledPackMarker = {
        id: packId,
        version: plan.version,
        sha256: downloaded.sha256,
        sizeBytes: downloaded.sizeBytes,
        sourceUrl: downloaded.url,
        sourceDomain: downloaded.domain,
        sha256Verified: true,
        ...(codesignVerified !== undefined ? { codesignVerified } : {}),
        installedAt,
      };
      await writeFile(
        path.join(stagingDir, INSTALLED_MARKER_FILE),
        `${JSON.stringify(marker, null, 2)}\n`,
        { mode: 0o600 },
      );

      const finalDir = this.packInstallDir(packId);
      const backupDir = path.join(
        this.#packsRoot,
        `${packId}.old-${randomUUID()}`,
      );
      await mkdir(this.#packsRoot, { recursive: true, mode: 0o700 });
      let movedExisting = false;
      if (existsSync(finalDir)) {
        await renameRetrying(finalDir, backupDir, {
          platform: this.#platform,
          signal: controller.signal,
          ...(this.#rename ? { rename: this.#rename } : {}),
        });
        movedExisting = true;
      }
      try {
        await renameRetrying(stagingDir, finalDir, {
          platform: this.#platform,
          signal: controller.signal,
          ...(this.#rename ? { rename: this.#rename } : {}),
        });
      } catch (swapError) {
        if (movedExisting) {
          await renameRetrying(backupDir, finalDir, {
            platform: this.#platform,
            ...(this.#rename ? { rename: this.#rename } : {}),
          }).catch(() => undefined);
        }
        throw swapError;
      }
      if (movedExisting) {
        const cleanupOld = this.#remove
          ? this.#remove(backupDir)
          : removeRetrying(backupDir);
        void cleanupOld.catch(() => undefined);
      }
      await rm(archiveFile, { force: true }).catch(() => undefined);

      const durationMs = Math.max(0, Date.now() - startedAt);
      const auditEvent: OptionalPackDownloadAuditEvent = {
        id: activityId,
        at: Date.now(),
        packId,
        label: plan.label,
        version: plan.version,
        url: downloaded.url,
        domain: downloaded.domain,
        boundary: classifyUrlBoundary(downloaded.url),
        sizeBytes: downloaded.sizeBytes,
        receivedBytes: downloaded.receivedBytes,
        resumedBytes: downloaded.resumedBytes,
        expectedSha256: plan.sha256,
        actualSha256: downloaded.sha256,
        sha256Verified: true,
        ...(codesignVerified !== undefined ? { codesignVerified } : {}),
        durationMs,
        status: "completed",
        attempts: downloaded.attempts,
      };
      await this.#auditStore.append(auditEvent).catch(() => undefined);
      recordOptionalPackActivity({
        id: activityId,
        target: downloaded.domain,
        boundary: classifyUrlBoundary(downloaded.url),
        state: "complete",
      });

      await this.#onPackInstalled?.(packId, finalDir);

      return this.#publishStatus(
        {
          ...baseStatus,
          state: "installed",
          downloadedBytes: plan.sizeBytes,
          installPath: finalDir,
          sourceDomain: downloaded.domain,
          sourceUrl: downloaded.url,
          sha256Verified: true,
          ...(codesignVerified !== undefined ? { codesignVerified } : {}),
          updatedAt: installedAt,
        },
        options.onProgress,
      );
    } catch (error) {
      await removeRetrying(stagingDir).catch(() => undefined);
      await rm(archiveFile, { force: true }).catch(() => undefined);
      const isCancelled =
        controller.signal.aborted ||
        (error instanceof OptionalPackDownloadError &&
          error.code === "CANCELLED");
      const message = error instanceof Error ? error.message : String(error);
      const durationMs = Math.max(0, Date.now() - startedAt);
      const failedAudit: OptionalPackDownloadAuditEvent = {
        id: activityId,
        at: Date.now(),
        packId,
        label: plan.label,
        version: plan.version,
        url: activeUrl,
        domain: activeDomain,
        boundary: classifyUrlBoundary(activeUrl),
        sizeBytes: plan.sizeBytes,
        receivedBytes: lastBytes,
        resumedBytes: 0,
        expectedSha256: plan.sha256,
        sha256Verified: false,
        ...(plan.requiresCodesignVerification
          ? { codesignVerified: false }
          : {}),
        durationMs,
        status: isCancelled ? "cancelled" : "failed",
        error: message,
      };
      await this.#auditStore.append(failedAudit).catch(() => undefined);
      recordOptionalPackActivity({
        id: activityId,
        target: activeDomain,
        boundary: classifyUrlBoundary(activeUrl),
        state: isCancelled ? "cancelled" : "failed",
      });
      this.#publishStatus(
        {
          ...baseStatus,
          state: isCancelled ? "not-installed" : "error",
          downloadedBytes: 0,
          sha256Verified: false,
          error: isCancelled ? undefined : message,
          updatedAt: new Date().toISOString(),
        },
        options.onProgress,
      );
      throw error;
    }
  }

  async snapshot(): Promise<OptionalPacksSnapshot> {
    const [packs, installAudit, downloadHistory] = await Promise.all([
      Promise.all(OPTIONAL_PACK_IDS.map((id) => this.getStatus(id))),
      readInstallAuditRecord(this.#installAuditPath),
      this.#auditStore.readHistory(),
    ]);
    return {
      profile: this.#profile,
      target: this.#target,
      packs,
      installAudit,
      downloadHistory,
    };
  }
}
