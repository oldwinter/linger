import { createHash } from "node:crypto";
import path from "node:path";

import {
  DENYLIST_SCHEMA,
  parseDenylistState,
  parseLocalReleaseDescriptor,
  parseReleasePointer,
  resolveSafeHomePath,
  type BundleModuleId,
  type ReleaseModuleEntry,
  type OptionalBundleModuleId,
  type DenylistEntry,
  type DenylistState,
  type LocalReleaseDescriptor,
  type ReleasePointer,
} from "@linger/local-installation/release-descriptor";

import {
  ensureConfinedHomeSubdirs,
  hasConfinedHomeRegularFile,
  MAX_STORE_STATE_BYTES,
  pinExistingConfinedHomeDir,
  promoteConfinedStatePointer,
  readConfinedExternalText,
  readConfinedHomeJson,
  readConfinedHomeJsonByRelPath,
  removeConfinedHomeFile,
  writeConfinedHomeJson,
} from "./bundle-store-confined.js";
import {
  hasVerifiedConfinedHomeEntry,
  stageConfinedHomeExtractedArchive,
} from "./bundle-store-staging.js";
import {
  clearLocalmodelsFailure as clearLocalmodelsFailureFile,
  hasExtractedLocalmodelsPython as hasExtractedLocalmodelsPythonOnDisk,
  hasVerifiedLocalmodelsArchive as hasVerifiedLocalmodelsArchiveDir,
  isLocalmodelsBlocked as isLocalmodelsBlockedFile,
  LOCALMODELS_ARCHIVE_FILE,
  LOCALMODELS_DENYLIST_FILE,
  readLocalmodelsDenylist as readLocalmodelsDenylistFile,
  readSignedManifestSnapshot as readSignedManifestSnapshotFile,
  recordLocalmodelsFailure as recordLocalmodelsFailureFile,
  stageLocalmodelsArchive as stageLocalmodelsArchiveDir,
  writeSignedManifestSnapshot as writeSignedManifestSnapshotFile,
  type LocalmodelsDenylistEntry,
  type LocalmodelsDenylistState,
  type SignedManifestSnapshot,
} from "./bundle-store-localmodels.js";
import {
  isSafeSingleBasename,
  lstatBigIntOrNull,
  openPinnedConfinedDirectory,
  openRegularFileInPinnedDir,
  readEntryIdentity,
  removeConfinedEntryRecursive,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import type { Module, ModuleContext } from "./modules.js";
import { compareVersions, isValidVersion } from "./update-manifest.js";

export type {
  LocalmodelsDenylistEntry,
  LocalmodelsDenylistState,
  SignedManifestSnapshot,
};

export type CandidateRejectionReason =
  | "denylisted"
  | "not_newer_than_current"
  | "not_newer_than_shell";

export interface CandidateEligibilityResult {
  readonly eligible: boolean;
  readonly reason?: CandidateRejectionReason;
  readonly currentVersion?: string;
}

/**
 * Thrown when a caller attempts to overwrite the release descriptor or signed
 * manifest snapshot of a version that is currently active or being applied.
 */
export class ReleaseDescriptorInUseError extends Error {
  readonly appVersion: string;

  constructor(appVersion: string) {
    super(
      `Refusing to overwrite release descriptor for in-use version ${appVersion}`,
    );
    this.name = "ReleaseDescriptorInUseError";
    this.appVersion = appVersion;
  }
}

/**
 * Thrown when a caller attempts to overwrite an unresolved pending recovery
 * pointer (`state/pending.json` paired with a database backup or
 * `state/upgrade-write-fence`).
 */
export class ManualRecoveryPendingError extends Error {
  readonly appVersion: string;
  readonly dbBackupFile?: string;

  constructor(appVersion: string, dbBackupFile?: string) {
    super(
      `Refusing to overwrite unresolved pending recovery state for ${appVersion}`,
    );
    this.name = "ManualRecoveryPendingError";
    this.appVersion = appVersion;
    this.dbBackupFile = dbBackupFile;
  }
}

/**
 * Evaluates whether a candidate release version is eligible to be staged or
 * applied against the local store's denylist and currently active version.
 */
export async function evaluateReleaseCandidateEligibility(
  store: Pick<BundleStoreModule, "isDenylisted" | "readCurrent">,
  candidateVersion: string,
  options?: { readonly shellVersion?: string },
): Promise<CandidateEligibilityResult> {
  const [denylisted, currentPtr] = await Promise.all([
    store.isDenylisted(candidateVersion),
    store.readCurrent(),
  ]);
  if (denylisted) {
    return {
      eligible: false,
      reason: "denylisted",
      ...(currentPtr ? { currentVersion: currentPtr.appVersion } : {}),
    };
  }
  if (
    currentPtr &&
    compareVersions(candidateVersion, currentPtr.appVersion) <= 0
  ) {
    return {
      eligible: false,
      reason: "not_newer_than_current",
      currentVersion: currentPtr.appVersion,
    };
  }
  const shellVersion =
    options?.shellVersion && isValidVersion(options.shellVersion)
      ? options.shellVersion
      : undefined;
  if (shellVersion !== undefined) {
    const cmp = compareVersions(candidateVersion, shellVersion);
    if (currentPtr ? cmp <= 0 : cmp < 0) {
      return {
        eligible: false,
        reason: "not_newer_than_shell",
        ...(currentPtr ? { currentVersion: currentPtr.appVersion } : {}),
      };
    }
  }
  return {
    eligible: true,
    ...(currentPtr ? { currentVersion: currentPtr.appVersion } : {}),
  };
}

export interface BundleStoreOptions {
  readonly home: string | (() => string);
  readonly seedDirectory?: string;
  readonly target?: string;
  /**
   * Optional predicate gating cold-start offline seed import (e.g. skip seed
   * import in Thin Client mode when connected to a remote server).
   */
  readonly shouldImportSeed?: () => Promise<boolean> | boolean;
  /**
   * Optional predicate returning true when a newer Shell seed should be staged
   * into `releases/<version>/release.json` + `state/pending-shell-seed.json`
   * WITHOUT overwriting `state/current.json` yet (for example while a detached
   * older daemon/backend is still finishing active agent tasks).
   */
  readonly shouldDeferSeedCommit?: (info: {
    readonly currentVersion: string;
    readonly seedVersion: string;
  }) => Promise<boolean> | boolean;
  /**
   * Optional lease predicate returning active module keys (e.g. `backend/<id>`)
   * or absolute store paths that `gc()` must never remove while live processes
   * still depend on them.
   */
  readonly getProtectedStoreKeys?: () => readonly string[];
  /**
   * Optional predicate returning the release version currently being applied
   * in memory so staging cannot overwrite its `release.json` in place while
   * pre-switch steps or health probes are running.
   */
  readonly getApplyingVersion?: () => string | undefined;
}

export interface GcOptions {
  readonly nowMs?: number;
  readonly minAgeMs?: number;
  /** Additional `<moduleId>/<artifactId>` keys pinned by active background processes. */
  readonly protectedModules?: readonly string[];
  /** Additional release version strings pinned by active background processes. */
  readonly protectedReleases?: readonly string[];
  /** When true, skips removing modules and releases while a deferred upgrade is pending. */
  readonly skipWhileDeferred?: boolean;
}

export interface GcResult {
  readonly removedReleases: readonly string[];
  readonly removedModules: readonly string[];
  readonly removedNodeDeps: readonly string[];
}

export interface ArchiveSeedManifest {
  readonly schema: 1;
  readonly mode?: "archive";
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly target: string;
  readonly compat: LocalReleaseDescriptor["compat"];
  readonly infra: LocalReleaseDescriptor["infra"];
  readonly bundles: Readonly<
    Record<
      BundleModuleId | "node-native-deps",
      {
        readonly artifactId: string;
        readonly file: string;
        readonly sha256: string;
        readonly bytes: number;
        readonly inputHash?: string;
      }
    >
  >;
}

export interface ShellBaselineSeedManifest {
  readonly schema: 1;
  readonly mode: "shell-baseline";
  readonly appVersion: string;
  readonly channel: "stable" | "beta" | "canary";
  readonly compat: LocalReleaseDescriptor["compat"];
  readonly infra: {
    readonly node: string;
    readonly postgres?: string;
    readonly voiceTools?: string;
    readonly nodeDeps: string;
  };
  readonly bundles: Readonly<
    Record<
      BundleModuleId | "node-native-deps",
      {
        readonly artifactId: string;
        readonly inputHash: string;
      }
    >
  > & {
    readonly localmodels?: {
      readonly artifactId: string;
      readonly inputHash: string;
      readonly version?: string;
      readonly sha256?: string;
      readonly targetSha256?: Readonly<Record<string, string>>;
    };
    readonly "localmodels-python"?: {
      readonly artifactId: string;
      readonly inputHash: string;
      readonly version?: string;
      readonly sha256?: string;
      readonly targetSha256?: Readonly<Record<string, string>>;
    };
  };
}

export type SeedManifest = ArchiveSeedManifest | ShellBaselineSeedManifest;

const DEFAULT_GC_MIN_AGE_MS = 24 * 60 * 60_000;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_SEED_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_DENYLIST_ENTRIES = 200;

function assertSafePathSegment(value: string, label: string): string {
  if (
    !value ||
    value === "." ||
    value === ".." ||
    value.includes("..") ||
    !SAFE_PATH_SEGMENT_RE.test(value)
  ) {
    throw new Error(`Unsafe ${label}: ${value}`);
  }
  return value;
}

function resolveContainedFile(
  baseDir: string,
  relativePath: string,
  label: string,
): string {
  if (
    !relativePath ||
    relativePath.includes("\0") ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`Unsafe ${label} path: ${relativePath}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relativePath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(`${label} escapes base directory: ${relativePath}`);
  }
  return resolvedTarget;
}

/**
 * Owns `<LINGER_HOME>/{infra,store,releases,state,downloads}` for V2 modular
 * releases: immutable content-addressed storage, crash-safe JSON pointers,
 * cold-start seed import, and reference-counted garbage collection.
 */
export class BundleStoreModule implements Module {
  readonly name = "BundleStore";
  readonly dependsOn = ["Config"];
  readonly startAfter = ["ComputerDaemon"];
  readonly #options: BundleStoreOptions;
  #ctx: ModuleContext | undefined;
  #deferredSeedVersion: string | undefined;
  readonly #applyingVersions = new Map<string, number>();
  readonly #versionLocks = new Map<string, Promise<void>>();

  constructor(options: BundleStoreOptions) {
    this.#options = options;
  }

  get home(): string {
    const raw =
      typeof this.#options.home === "function"
        ? this.#options.home()
        : this.#options.home;
    return path.resolve(raw);
  }

  get stateDir(): string {
    return path.join(this.home, "state");
  }

  get releasesDir(): string {
    return path.join(this.home, "releases");
  }

  get storeDir(): string {
    return path.join(this.home, "store");
  }

  get infraDir(): string {
    return path.join(this.home, "infra");
  }

  get downloadsDir(): string {
    return path.join(this.home, "downloads");
  }

  get upgradeWriteFencePath(): string {
    return path.join(this.stateDir, "upgrade-write-fence");
  }

  async enableUpgradeWriteFence(appVersion: string): Promise<string> {
    await writeConfinedHomeJson(this.home, ["state"], "upgrade-write-fence", {
      appVersion,
      createdAt: new Date().toISOString(),
    });
    this.#ctx?.log.info("bundle_store.write_fence_enabled", {
      appVersion,
      fenceFile: this.upgradeWriteFencePath,
    });
    return this.upgradeWriteFencePath;
  }

  async clearUpgradeWriteFence(): Promise<void> {
    const existed = await removeConfinedHomeFile(
      this.home,
      ["state"],
      "upgrade-write-fence",
    );
    if (existed) {
      this.#ctx?.log.info("bundle_store.write_fence_cleared", {
        fenceFile: this.upgradeWriteFencePath,
      });
    }
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    await this.#ensureDirectories();

    // Crash recovery: preserve both `pending.json` and `upgrade-write-fence`
    // whenever a valid `pending.json` exists on startup so ReleaseOrchestrator
    // can stop any fenced process, restore `dbBackupFile` if needed, denylist
    // the interrupted release, and restore `current.json` BEFORE LocalServer
    // resumes. Only discard an orphaned fence (no valid `pending.json`) or a
    // corrupt unreadable `pending.json`.
    let hasInterruptedPending = false;
    try {
      const pending = await this.readPending();
      if (pending) {
        hasInterruptedPending = true;
        const writeFenceActive = await hasConfinedHomeRegularFile(
          this.home,
          ["state"],
          "upgrade-write-fence",
        );
        ctx.log.warn("bundle_store.interrupted_pending_detected", {
          appVersion: pending.appVersion,
          hasDbBackup: Boolean(pending.dbBackupFile),
          writeFenceActive,
        });
      }
    } catch (error) {
      ctx.log.warn("bundle_store.discarded_corrupt_pending", {
        error: error instanceof Error ? error.message : String(error),
      });
      await removeConfinedHomeFile(this.home, ["state"], "pending.json");
    }

    if (
      !hasInterruptedPending &&
      (await hasConfinedHomeRegularFile(
        this.home,
        ["state"],
        "upgrade-write-fence",
      ))
    ) {
      ctx.log.warn("bundle_store.discarded_stale_write_fence", {
        fenceFile: this.upgradeWriteFencePath,
      });
      await removeConfinedHomeFile(this.home, ["state"], "upgrade-write-fence");
    }

    try {
      await this.readDeferredSeed();
    } catch (error) {
      ctx.log.warn("bundle_store.discarded_corrupt_deferred_seed", {
        error: error instanceof Error ? error.message : String(error),
      });
      await removeConfinedHomeFile(
        this.home,
        ["state"],
        "pending-shell-seed.json",
      );
    }

    if (!hasInterruptedPending) {
      await this.ensureSeeded();
    }
  }

  /**
   * Idempotently ensures the local V2 store has a baseline release seeded from
   * `seedDirectory/seed-manifest.json` when running in local server mode.
   *
   * Imports when no `state/current.json` exists yet OR when the bundled Shell
   * seed version is strictly newer than the currently active release
   * (Shell upgrade). Never overwrites an equal or newer V2 release or a store
   * awaiting interrupted-pending crash recovery.
   */
  async ensureSeeded(): Promise<boolean> {
    if (!this.#options.seedDirectory) return false;
    const allowSeed = this.#options.shouldImportSeed
      ? await this.#options.shouldImportSeed()
      : true;
    if (!allowSeed) return false;
    if (
      await hasConfinedHomeRegularFile(this.home, ["state"], "pending.json")
    ) {
      return false;
    }
    const seedManifestPath = path.join(
      this.#options.seedDirectory,
      "seed-manifest.json",
    );
    if (!(await lstatBigIntOrNull(seedManifestPath))) return false;

    const seed = JSON.parse(
      await readConfinedExternalText(
        seedManifestPath,
        MAX_SEED_MANIFEST_BYTES,
        "seed-manifest.json",
      ),
    ) as SeedManifest;
    if (
      typeof seed?.appVersion !== "string" ||
      !isValidVersion(seed.appVersion)
    ) {
      throw new Error("Invalid seed-manifest.json appVersion");
    }
    const current = await this.readCurrent();
    if (current && compareVersions(seed.appVersion, current.appVersion) <= 0) {
      await this.clearDeferredSeed().catch(() => undefined);
      return false;
    }

    await this.#ensureDirectories();

    const deferCommit =
      current !== undefined &&
      Boolean(
        await this.#options.shouldDeferSeedCommit?.({
          currentVersion: current.appVersion,
          seedVersion: seed.appVersion,
        }),
      );

    await this.importSeed(this.#options.seedDirectory, { deferCommit });
    return true;
  }

  async #ensureDirectories(): Promise<void> {
    await ensureConfinedHomeSubdirs(this.home, [
      "state",
      "releases",
      "store",
      "infra",
      "downloads",
    ]);
  }

  async stop(): Promise<void> {}

  deferredSeedVersion(): string | undefined {
    return this.#deferredSeedVersion;
  }

  async readDeferredSeed(): Promise<ReleasePointer | undefined> {
    const pointer = await readConfinedHomeJson(
      this.home,
      ["state"],
      "pending-shell-seed.json",
      MAX_STORE_STATE_BYTES,
      parseReleasePointer,
    );
    this.#deferredSeedVersion = pointer?.appVersion;
    return pointer;
  }

  async clearDeferredSeed(): Promise<void> {
    this.#deferredSeedVersion = undefined;
    await removeConfinedHomeFile(
      this.home,
      ["state"],
      "pending-shell-seed.json",
    );
  }

  /**
   * Promotes a staged Shell seed (`state/pending-shell-seed.json`) into
   * `state/current.json` once active detached tasks have drained and the
   * backend + daemon have rotated to the new release.
   */
  async commitDeferredSeed(
    expectedVersion?: string,
  ): Promise<ReleasePointer | undefined> {
    const res = await promoteConfinedStatePointer(
      this.home,
      "pending-shell-seed.json",
      {
        ...(expectedVersion ? { expectedVersion } : {}),
        updateTimestamp: true,
      },
    );
    if (res.observedVersion) {
      this.#deferredSeedVersion = res.observedVersion;
      return undefined;
    }
    if (!res.confirmed) return undefined;
    this.#deferredSeedVersion = undefined;
    this.#ctx?.log.info("bundle_store.deferred_seed_committed", {
      appVersion: res.confirmed.appVersion,
      ...(res.previous ? { fromVersion: res.previous.appVersion } : {}),
    });
    return res.confirmed;
  }

  #localmodelsDenylistPath(): string {
    return path.join(this.stateDir, LOCALMODELS_DENYLIST_FILE);
  }

  moduleDir(
    moduleId: BundleModuleId | OptionalBundleModuleId,
    artifactId: string,
  ): string {
    const safeId = assertSafePathSegment(artifactId, "artifactId");
    return resolveSafeHomePath(this.home, `store/${moduleId}/${safeId}`);
  }

  moduleRelativePath(
    moduleId: BundleModuleId | OptionalBundleModuleId,
    artifactId: string,
  ): string {
    const safeId = assertSafePathSegment(artifactId, "artifactId");
    return `store/${moduleId}/${safeId}`;
  }

  nodeDepsDir(shortId: string): string {
    const safeId = assertSafePathSegment(shortId, "nodeDeps shortId");
    return resolveSafeHomePath(this.home, `infra/node-deps/${safeId}`);
  }

  nodeDepsRelativePath(shortId: string): string {
    const safeId = assertSafePathSegment(shortId, "nodeDeps shortId");
    return `infra/node-deps/${safeId}`;
  }

  localmodelsArchivePath(
    moduleId: OptionalBundleModuleId,
    artifactId: string,
  ): string {
    return path.join(
      this.moduleDir(moduleId, artifactId),
      LOCALMODELS_ARCHIVE_FILE,
    );
  }

  hasExtractedLocalmodelsPython(sha256: string): boolean {
    return hasExtractedLocalmodelsPythonOnDisk(this.home, sha256);
  }

  hasVerifiedLocalmodelsArchive(
    moduleId: OptionalBundleModuleId,
    artifactId: string,
    expectedSha256: string,
  ): Promise<boolean> {
    return hasVerifiedLocalmodelsArchiveDir(
      this.moduleDir(moduleId, artifactId),
      artifactId,
      expectedSha256,
    );
  }

  stageLocalmodelsArchive(
    moduleId: OptionalBundleModuleId,
    artifactId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    return stageLocalmodelsArchiveDir(
      this.moduleDir(moduleId, artifactId),
      moduleId,
      artifactId,
      archivePath,
      expectedSha256,
    );
  }

  hasVerifiedModule(
    moduleId: BundleModuleId,
    artifactId: string,
    expectedSha256: string,
  ): Promise<boolean> {
    try {
      const safeId = assertSafePathSegment(artifactId, "artifactId");
      return hasVerifiedConfinedHomeEntry(
        this.home,
        ["store", moduleId],
        "artifactId",
        safeId,
        expectedSha256,
      );
    } catch {
      return Promise.resolve(false);
    }
  }

  hasVerifiedNodeDeps(
    shortId: string,
    expectedSha256?: string,
  ): Promise<boolean> {
    try {
      const safeId = assertSafePathSegment(shortId, "nodeDeps shortId");
      return hasVerifiedConfinedHomeEntry(
        this.home,
        ["infra", "node-deps"],
        "shortId",
        safeId,
        expectedSha256,
      );
    } catch {
      return Promise.resolve(false);
    }
  }

  async stageModuleArchive(
    moduleId: BundleModuleId,
    artifactId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    const safeId = assertSafePathSegment(artifactId, "artifactId");
    const finalDir = this.moduleDir(moduleId, safeId);
    await stageConfinedHomeExtractedArchive({
      home: this.home,
      relParent: ["store", moduleId],
      targetName: safeId,
      idField: "artifactId",
      archivePath,
      expectedSha256,
      mismatchPrefix: `Archive digest mismatch for ${moduleId}/${safeId}`,
    });
    return finalDir;
  }

  async stageNodeDepsArchive(
    shortId: string,
    archivePath: string,
    expectedSha256: string,
  ): Promise<string> {
    const safeId = assertSafePathSegment(shortId, "nodeDeps shortId");
    const finalDir = this.nodeDepsDir(safeId);
    await stageConfinedHomeExtractedArchive({
      home: this.home,
      relParent: ["infra", "node-deps"],
      targetName: safeId,
      idField: "shortId",
      archivePath,
      expectedSha256,
      mismatchPrefix: `node-native-deps digest mismatch for ${safeId}`,
    });
    return finalDir;
  }

  /**
   * Imports a bundled Shell seed into `<LINGER_HOME>` so new or Shell-upgraded
   * installations establish a V2 baseline immediately.
   *
   * Supports both zero-bloat `mode: "shell-baseline"` manifests (writes only
   * `release.json` + `state/current.json` with zero archive extraction) and
   * legacy offline archive seeds (`mode !== "shell-baseline"`).
   */
  async importSeed(
    seedDir: string,
    options: { readonly deferCommit?: boolean } = {},
  ): Promise<LocalReleaseDescriptor> {
    const manifestPath = path.join(seedDir, "seed-manifest.json");
    const seed = JSON.parse(
      await readConfinedExternalText(
        manifestPath,
        MAX_SEED_MANIFEST_BYTES,
        "seed-manifest.json",
      ),
    ) as SeedManifest;
    if (
      typeof seed?.appVersion !== "string" ||
      !isValidVersion(seed.appVersion)
    ) {
      throw new Error("Invalid seed-manifest.json appVersion");
    }
    const moduleIds: readonly BundleModuleId[] = ["web", "backend"];

    const optionalModuleIds: readonly OptionalBundleModuleId[] = [
      "localmodels",
      "localmodels-python",
    ];
    const modules = {} as Record<BundleModuleId, ReleaseModuleEntry> & {
      localmodels?: ReleaseModuleEntry;
      "localmodels-python"?: ReleaseModuleEntry;
    };
    let infra: LocalReleaseDescriptor["infra"];

    if (seed.mode === "shell-baseline") {
      infra = {
        node: seed.infra.node,
        postgres: seed.infra.postgres ?? "bundled",
        voiceTools: seed.infra.voiceTools ?? "bundled",
        nodeDeps: seed.infra.nodeDeps,
      };
      for (const mod of moduleIds) {
        const entry = seed.bundles[mod];
        const safeArtifactId = assertSafePathSegment(
          entry.artifactId,
          `seed ${mod} artifactId`,
        );
        const sentinelSha = createHash("sha256")
          .update(`shell-baseline:${mod}:${entry.inputHash}`)
          .digest("hex");
        modules[mod] = {
          artifactId: safeArtifactId,
          originAppVersion: seed.appVersion,
          sha256: sentinelSha,
          path: `shell/${mod}`,
          inputHash: entry.inputHash,
          source: "shell",
        };
      }
      const target = this.#options.target;
      for (const mod of optionalModuleIds) {
        const entry = seed.bundles[mod];
        if (!entry) continue;
        const resolvedSha =
          entry.sha256 ??
          (target ? entry.targetSha256?.[target] : undefined) ??
          createHash("sha256")
            .update(`shell-baseline:${mod}:${entry.inputHash}`)
            .digest("hex");
        modules[mod] = {
          artifactId: entry.artifactId,
          originAppVersion: seed.appVersion,
          sha256: resolvedSha,
          path: `shell/${mod}`,
          inputHash: entry.inputHash,
          source: "shell",
          ...(entry.version ? { version: entry.version } : {}),
        };
      }
    } else {
      const nodeDepsEntry = seed.bundles["node-native-deps"];
      if (!SHA256_RE.test(nodeDepsEntry.sha256)) {
        throw new Error("Invalid seed node-native-deps sha256");
      }
      const nodeDepsShortId = assertSafePathSegment(
        path.basename(seed.infra.nodeDeps),
        "seed nodeDeps shortId",
      );
      const nodeDepsArchive = resolveContainedFile(
        seedDir,
        nodeDepsEntry.file,
        "seed node-native-deps archive",
      );
      await this.stageNodeDepsArchive(
        nodeDepsShortId,
        nodeDepsArchive,
        nodeDepsEntry.sha256,
      );
      infra = seed.infra;
      for (const mod of moduleIds) {
        const entry = seed.bundles[mod];
        if (!SHA256_RE.test(entry.sha256)) {
          throw new Error(`Invalid seed ${mod} sha256`);
        }
        const safeArtifactId = assertSafePathSegment(
          entry.artifactId,
          `seed ${mod} artifactId`,
        );
        const modArchive = resolveContainedFile(
          seedDir,
          entry.file,
          `seed ${mod} archive`,
        );
        await this.stageModuleArchive(
          mod,
          safeArtifactId,
          modArchive,
          entry.sha256,
        );
        modules[mod] = {
          artifactId: safeArtifactId,
          originAppVersion: seed.appVersion,
          sha256: entry.sha256,
          path: this.moduleRelativePath(mod, safeArtifactId),
          ...(entry.inputHash ? { inputHash: entry.inputHash } : {}),
          source: "store",
        };
      }
    }

    const descriptor: LocalReleaseDescriptor = {
      schema: 1,
      appVersion: seed.appVersion,
      channel: seed.channel,
      installedAt: new Date().toISOString(),
      source: "shell-seed",
      compat: seed.compat,
      infra,
      modules,
    };
    await this.writeReleaseDescriptor(descriptor);
    const now = new Date().toISOString();
    const pointer: ReleasePointer = {
      appVersion: seed.appVersion,
      releaseFile: `releases/${seed.appVersion}/release.json`,
      updatedAt: now,
      ...(options.deferCommit ? {} : { confirmedAt: now }),
    };
    if (options.deferCommit) {
      await writeConfinedHomeJson(
        this.home,
        ["state"],
        "pending-shell-seed.json",
        pointer,
      );
      this.#deferredSeedVersion = seed.appVersion;
      this.#ctx?.log.info("bundle_store.seed_staged_deferred", {
        appVersion: seed.appVersion,
        mode: seed.mode ?? "archive",
      });
      return descriptor;
    }
    await writeConfinedHomeJson(this.home, ["state"], "current.json", pointer);
    await this.clearDeferredSeed().catch(() => undefined);
    this.#ctx?.log.info("bundle_store.seed_imported", {
      appVersion: seed.appVersion,
      mode: seed.mode ?? "archive",
    });
    return descriptor;
  }

  /**
   * Serializes asynchronous operations targeting the same release version key
   * so descriptor/manifest writes cannot race with apply acquisition.
   */
  async withVersionLock<T>(
    appVersion: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = appVersion.trim();
    const prev = this.#versionLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.#versionLocks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#versionLocks.get(key) === tail) {
        this.#versionLocks.delete(key);
      }
    }
  }

  /**
   * Marks a release version as actively applying in memory until the returned
   * release callback runs, protecting its `release.json` from in-place writes.
   */
  beginApplyingVersion(appVersion: string): () => void {
    const count = this.#applyingVersions.get(appVersion) ?? 0;
    this.#applyingVersions.set(appVersion, count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.#applyingVersions.get(appVersion) ?? 0) - 1;
      if (remaining > 0) {
        this.#applyingVersions.set(appVersion, remaining);
      } else {
        this.#applyingVersions.delete(appVersion);
      }
    };
  }

  /**
   * Atomically acquires the in-memory applying lease for `appVersion` and reads
   * its `release.json` while holding the per-version lock so concurrent writes
   * either complete before the read or observe `isVersionInUse === true`.
   */
  async acquireApplyingVersion(appVersion: string): Promise<{
    readonly release: LocalReleaseDescriptor | undefined;
    readonly releaseApplying: () => void;
  }> {
    const safeVersion = assertSafePathSegment(appVersion, "appVersion");
    return this.withVersionLock(safeVersion, async () => {
      const releaseApplying = this.beginApplyingVersion(safeVersion);
      try {
        const release = await this.readRelease(safeVersion);
        if (!release) {
          releaseApplying();
          return { release: undefined, releaseApplying: () => {} };
        }
        return { release, releaseApplying };
      } catch (error) {
        releaseApplying();
        throw error;
      }
    });
  }

  /**
   * Returns true when `appVersion` is currently active (`current.json`),
   * pending commit (`pending.json`), or actively applying in memory.
   */
  async isVersionInUse(appVersion: string): Promise<boolean> {
    if ((this.#applyingVersions.get(appVersion) ?? 0) > 0) return true;
    if (this.#options.getApplyingVersion?.() === appVersion) return true;
    const [current, pending] = await Promise.all([
      this.readCurrent(),
      this.readPending(),
    ]);
    return (
      current?.appVersion === appVersion || pending?.appVersion === appVersion
    );
  }

  /**
   * Returns true when `state/pending.json` remains on disk paired with either
   * `state/upgrade-write-fence` or a preserved `dbBackupFile` pointer,
   * indicating an unresolved recovery state that must not be overwritten.
   * Only `ENOENT` means absent; read/parse errors propagate so callers fail closed.
   */
  async hasUnresolvedPendingRecovery(): Promise<boolean> {
    const existing = await this.readPending();
    if (!existing) return false;
    return (
      (await hasConfinedHomeRegularFile(
        this.home,
        ["state"],
        "upgrade-write-fence",
      )) || Boolean(existing.dbBackupFile)
    );
  }

  async writeReleaseDescriptor(
    descriptor: LocalReleaseDescriptor,
    options?: { readonly allowOverwriteActive?: boolean },
  ): Promise<string> {
    const validated = parseLocalReleaseDescriptor(descriptor);
    const safeVersion = assertSafePathSegment(
      validated.appVersion,
      "appVersion",
    );
    const relFile = `releases/${safeVersion}/release.json`;
    resolveSafeHomePath(this.home, relFile);
    return this.withVersionLock(safeVersion, async () => {
      if (!options?.allowOverwriteActive) {
        if (await this.isVersionInUse(safeVersion)) {
          throw new ReleaseDescriptorInUseError(safeVersion);
        }
      }
      await writeConfinedHomeJson(
        this.home,
        ["releases", safeVersion],
        "release.json",
        validated,
      );
      return relFile;
    });
  }

  async writeSignedManifestSnapshot(
    appVersion: string,
    rawBytes: Buffer,
    signature: string,
  ): Promise<void> {
    const safeVersion = assertSafePathSegment(appVersion, "appVersion");
    return this.withVersionLock(safeVersion, async () => {
      if (await this.isVersionInUse(safeVersion)) {
        throw new ReleaseDescriptorInUseError(safeVersion);
      }
      await writeSignedManifestSnapshotFile(
        this.home,
        safeVersion,
        rawBytes,
        signature,
      );
    });
  }

  readSignedManifestSnapshot(
    appVersion: string,
  ): Promise<SignedManifestSnapshot | undefined> {
    return readSignedManifestSnapshotFile(this.home, appVersion);
  }

  async readRelease(
    appVersion: string,
  ): Promise<LocalReleaseDescriptor | undefined> {
    const safeVersion = assertSafePathSegment(appVersion, "appVersion");
    return readConfinedHomeJson(
      this.home,
      ["releases", safeVersion],
      "release.json",
      MAX_STORE_STATE_BYTES,
      parseLocalReleaseDescriptor,
    );
  }

  async readCurrent(): Promise<ReleasePointer | undefined> {
    return readConfinedHomeJson(
      this.home,
      ["state"],
      "current.json",
      MAX_STORE_STATE_BYTES,
      parseReleasePointer,
    );
  }

  async readPending(): Promise<ReleasePointer | undefined> {
    return readConfinedHomeJson(
      this.home,
      ["state"],
      "pending.json",
      MAX_STORE_STATE_BYTES,
      parseReleasePointer,
    );
  }

  async readPrevious(): Promise<ReleasePointer | undefined> {
    return readConfinedHomeJson(
      this.home,
      ["state"],
      "previous.json",
      MAX_STORE_STATE_BYTES,
      parseReleasePointer,
    );
  }

  async currentRelease(): Promise<LocalReleaseDescriptor | undefined> {
    const ptr = await this.readCurrent();
    if (!ptr) return undefined;
    return readConfinedHomeJsonByRelPath(
      this.home,
      ptr.releaseFile,
      MAX_STORE_STATE_BYTES,
      parseLocalReleaseDescriptor,
    );
  }

  /**
   * Returns the `linger-computer-daemon` executable inside the active V2
   * `backend` bundle when present on disk, or `undefined` to fall back to the
   * Shell-bundled daemon binary.
   */
  async currentDaemonExecutable(
    platform: NodeJS.Platform = process.platform,
  ): Promise<string | undefined> {
    const release = await this.currentRelease().catch(() => undefined);
    if (!release || release.modules.backend.source === "shell") {
      return undefined;
    }
    const binaryName =
      platform === "win32"
        ? "linger-computer-daemon.exe"
        : "linger-computer-daemon";
    try {
      const backendDir = resolveSafeHomePath(
        this.home,
        release.modules.backend.path,
      );
      const relParts = path
        .relative(this.home, backendDir)
        .split(/[\\/]/u)
        .filter(Boolean);
      const daemonDir = await pinExistingConfinedHomeDir(this.home, [
        ...relParts,
        "computer-daemon",
      ]);
      if (!daemonDir) return undefined;
      try {
        const opened = await openRegularFileInPinnedDir(daemonDir, binaryName);
        if (!opened.ok) return undefined;
        await opened.handle.close().catch(() => undefined);
        return path.join(backendDir, "computer-daemon", binaryName);
      } finally {
        await daemonDir.close();
      }
    } catch {
      return undefined;
    }
  }

  async beginPending(pointer: ReleasePointer): Promise<void> {
    const validated = parseReleasePointer(pointer);
    const existing = await this.readPending();
    if (
      existing &&
      ((await hasConfinedHomeRegularFile(
        this.home,
        ["state"],
        "upgrade-write-fence",
      )) ||
        Boolean(existing.dbBackupFile))
    ) {
      const isSameVersionShutdownAnnotation =
        validated.abortedByShutdown === true &&
        validated.appVersion === existing.appVersion &&
        (!existing.dbBackupFile ||
          validated.dbBackupFile === existing.dbBackupFile);
      if (!isSameVersionShutdownAnnotation) {
        throw new ManualRecoveryPendingError(
          existing.appVersion,
          existing.dbBackupFile,
        );
      }
    }
    await writeConfinedHomeJson(
      this.home,
      ["state"],
      "pending.json",
      validated,
    );
  }

  async clearPending(): Promise<void> {
    await removeConfinedHomeFile(this.home, ["state"], "pending.json");
  }

  /**
   * Crash-safe pointer promotion:
   *   1. Save existing `current.json` to `previous.json`
   *   2. Atomically replace `current.json` with `pending.json` (+ confirmedAt)
   *   3. Remove `pending.json`
   */
  async commitPending(): Promise<ReleasePointer> {
    const res = await promoteConfinedStatePointer(this.home, "pending.json");
    if (!res.confirmed) {
      throw new Error("No pending release to commit");
    }
    return res.confirmed;
  }

  /**
   * Rolls back a failed release and records it in `denylist.json`.
   * - If `failedVersion` failed BEFORE commit (`current.json !== failedVersion`),
   *   `current.json` already points to the last healthy release; only `pending.json`
   *   is discarded so we never double-downgrade to `previous.json`.
   * - If `failedVersion` failed AFTER commit (`current.json === failedVersion`,
   *   e.g. post-commit crash watchdog), restores `previous.json` into `current.json`.
   */
  async rollbackToPrevious(
    failedVersion: string,
    stage: DenylistEntry["stage"],
    reason: string,
    options: {
      readonly keepPending?: boolean;
      readonly skipDenylist?: boolean;
    } = {},
  ): Promise<ReleasePointer | undefined> {
    if (!options.skipDenylist) {
      await this.addDenylist({
        appVersion: failedVersion,
        failedAt: new Date().toISOString(),
        stage,
        reason,
      });
    }
    if (!options.keepPending) {
      await removeConfinedHomeFile(this.home, ["state"], "pending.json");
    }
    const current = await this.readCurrent();
    if (current && current.appVersion !== failedVersion) {
      return current;
    }
    const previous = await this.readPrevious();
    if (previous) {
      await writeConfinedHomeJson(this.home, ["state"], "current.json", {
        ...previous,
        updatedAt: new Date().toISOString(),
      } satisfies ReleasePointer);
    }
    return previous;
  }

  async readDenylist(): Promise<DenylistState> {
    return (
      (await readConfinedHomeJson(
        this.home,
        ["state"],
        "denylist.json",
        MAX_STORE_STATE_BYTES,
        parseDenylistState,
      )) ?? {
        schema: DENYLIST_SCHEMA,
        entries: [],
      }
    );
  }

  async isDenylisted(appVersion: string): Promise<boolean> {
    const list = await this.readDenylist();
    return list.entries.some((entry) => entry.appVersion === appVersion);
  }

  async addDenylist(entry: DenylistEntry): Promise<void> {
    const existing = await this.readDenylist();
    const filtered = existing.entries.filter(
      (item) => item.appVersion !== entry.appVersion,
    );
    await writeConfinedHomeJson(this.home, ["state"], "denylist.json", {
      schema: DENYLIST_SCHEMA,
      entries: [...filtered, entry].slice(-MAX_DENYLIST_ENTRIES),
    } satisfies DenylistState);
  }

  readLocalmodelsDenylist(): Promise<LocalmodelsDenylistState> {
    return readLocalmodelsDenylistFile(this.#localmodelsDenylistPath());
  }

  isLocalmodelsBlocked(
    version: string,
    sha256: string,
    nowMs = Date.now(),
  ): Promise<boolean> {
    return isLocalmodelsBlockedFile(
      this.#localmodelsDenylistPath(),
      version,
      sha256,
      nowMs,
    );
  }

  recordLocalmodelsFailure(options: {
    readonly version: string;
    readonly sha256: string;
    readonly reason: string;
    readonly permanent?: boolean;
    readonly nowMs?: number;
  }): Promise<LocalmodelsDenylistEntry> {
    return recordLocalmodelsFailureFile(
      this.#localmodelsDenylistPath(),
      options,
    );
  }

  clearLocalmodelsFailure(version: string, sha256: string): Promise<void> {
    return clearLocalmodelsFailureFile(
      this.#localmodelsDenylistPath(),
      version,
      sha256,
    );
  }

  /**
   * Reference-counted garbage collection: protects `current`, `previous`, and
   * `pending` release descriptors plus their referenced store/infra directories.
   * Never follows symlinks when traversing or removing entries.
   */
  async gc(options: GcOptions = {}): Promise<GcResult> {
    if (options.skipWhileDeferred && (await this.readDeferredSeed())) {
      return {
        removedReleases: [],
        removedModules: [],
        removedNodeDeps: [],
      };
    }
    const nowMs = options.nowMs ?? Date.now();
    const minAgeMs = options.minAgeMs ?? DEFAULT_GC_MIN_AGE_MS;

    const pointers = [
      await this.readCurrent(),
      await this.readPrevious(),
      await this.readPending(),
      await this.readDeferredSeed(),
    ].filter((p): p is ReleasePointer => p !== undefined);

    const pinnedReleases = new Set<string>(options.protectedReleases ?? []);
    const pinnedModules = new Set<string>([
      ...(options.protectedModules ?? []),
      ...(this.#options.getProtectedStoreKeys?.() ?? []),
    ]);
    const pinnedNodeDeps = new Set<string>();

    for (const ptr of pointers) {
      pinnedReleases.add(ptr.appVersion);
      const desc = await readConfinedHomeJsonByRelPath(
        this.home,
        ptr.releaseFile,
        MAX_STORE_STATE_BYTES,
        parseLocalReleaseDescriptor,
      ).catch(() => undefined);
      if (!desc) continue;
      pinnedNodeDeps.add(path.basename(desc.infra.nodeDeps));
      for (const [modId, mod] of Object.entries(desc.modules)) {
        if (mod.source === "shell") continue;
        pinnedModules.add(`${modId}/${mod.artifactId}`);
      }
    }

    const pruneDir = async (
      dir: PinnedConfinedDirectory,
      isPinned: (name: string) => boolean,
      fmt: (name: string) => string = (n) => n,
    ): Promise<string[]> => {
      const removed: string[] = [];
      for (const name of await dir.readdir()) {
        if (!isSafeSingleBasename(name) || isPinned(name)) continue;
        const info = await dir.lstatEntry(name);
        const expectedIdentity = info ? readEntryIdentity(info) : null;
        if (
          !info ||
          !expectedIdentity ||
          nowMs - Number(info.mtimeMs) < minAgeMs
        )
          continue;
        const res = await removeConfinedEntryRecursive(dir, name, {
          expectedIdentity,
          unlinkTopLevelSymlink: true,
          unlinkNestedSymlinks: true,
        }).catch(() => undefined);
        if (res?.removed) removed.push(fmt(name));
      }
      return removed;
    };

    const pruneUnder = async (dirPath: string, pinned: ReadonlySet<string>) => {
      const dir = await openPinnedConfinedDirectory(this.home, dirPath);
      if (!dir) return [];
      try {
        return await pruneDir(dir, (n) => pinned.has(n));
      } finally {
        await dir.close();
      }
    };

    const removedReleases = await pruneUnder(this.releasesDir, pinnedReleases);
    const removedModules: string[] = [];
    const storeDir = await openPinnedConfinedDirectory(
      this.home,
      this.storeDir,
    );
    if (storeDir) {
      try {
        for (const modId of await storeDir.readdir()) {
          // `<home>/store/runtime/` is lease-managed by `pruneStagedRuntimes()`.
          if (modId === "runtime" || !isSafeSingleBasename(modId)) continue;
          const modInfo = await storeDir.lstatEntry(modId);
          const id =
            modInfo && !modInfo.isSymbolicLink() && modInfo.isDirectory()
              ? readEntryIdentity(modInfo)
              : null;
          const mod = id ? await storeDir.openChildDirectory(modId, id) : null;
          if (!mod || mod.kind !== "ok") continue;
          try {
            const pfx = `${modId}/`;
            removedModules.push(
              ...(await pruneDir(
                mod.dir,
                (a) => pinnedModules.has(`${pfx}${a}`),
                (a) => `${pfx}${a}`,
              )),
            );
          } finally {
            await mod.dir.close();
          }
        }
      } finally {
        await storeDir.close();
      }
    }
    const removedNodeDeps = await pruneUnder(
      path.join(this.infraDir, "node-deps"),
      pinnedNodeDeps,
    );
    return { removedReleases, removedModules, removedNodeDeps };
  }
}
