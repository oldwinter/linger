import { existsSync } from "node:fs";
import os from "node:os";

import type {
  BundleModuleId,
  LocalReleaseDescriptor,
  ReleasePointer,
} from "@linger/local-installation/release-descriptor";

import type {
  DesktopRollbackUnavailableReason,
  DesktopUpdateAttachTelemetry,
  DesktopUpdateGuardReport,
  DesktopUpdateRollbackCapability,
  DesktopUpdateRollbackHistoryItem,
} from "../shared/api.js";
import type { BundleStoreModule } from "./bundle-store.js";
import type { DaemonAttachTelemetry } from "./computer-daemon.js";
import type { DesktopConfig } from "./config.js";
import { homeRedactor } from "./diagnostics.js";
import { redactDiagnostics } from "./diagnostics-redaction.js";
import { compareVersions, isValidVersion } from "./update-manifest.js";
import {
  readRollbackHistory,
  type RollbackHistoryEntry,
} from "./v2-rollback-history.js";
import { redactServiceLogText } from "./v2-service-logs.js";

const MAX_GUARD_HISTORY_ENTRIES = 10;
const MAX_HISTORY_REASON_CHARS = 240;
const MODULE_IDS: readonly BundleModuleId[] = ["web", "backend"];
const SAFE_SERVICE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/;

// Match host filesystem paths including space-containing OS directories (e.g.
// `/Users/alice/Library/Application Support/Linger/config.json`, `~/Library/Application Support/...`,
// `C:\Users\Alice Smith\AppData\...`) before `homeRedactor` runs so neither
// tilde prefixes nor trailing path segments survive.
const HOST_PATH_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:\\(?:[^\s"'`<>|;,)/\\]+(?: (?!and |or |to |from |with |in |at |for |on |by |of |failed |error )[^\s"'`<>|;,)/\\]+){0,3}(?=\\)|[^\s"'`<>|;,)/\\]+)(?:\\(?:[^\s"'`<>|;,)/\\]+(?: (?!and |or |to |from |with |in |at |for |on |by |of |failed |error )[^\s"'`<>|;,)/\\]+){0,3}(?=\\)|[^\s"'`<>|;,)/\\]+))*/g,
  /~\\(?:[^\s"'`<>|;,)/\\]+(?: (?!and |or |to |from |with |in |at |for |on |by |of |failed |error )[^\s"'`<>|;,)/\\]+){0,3}(?=\\)|[^\s"'`<>|;,)/\\]+)(?:\\(?:[^\s"'`<>|;,)/\\]+(?: (?!and |or |to |from |with |in |at |for |on |by |of |failed |error )[^\s"'`<>|;,)/\\]+){0,3}(?=\\)|[^\s"'`<>|;,)/\\]+))*/g,
  /(?:~|\/(?:Users|home|var|tmp|private|opt|etc|Volumes|Applications|Library))(?:\/(?:[^\s"'`<>|;,):/\\]+(?: (?!and |or |to |from |with |in |at |for |on |by |of |failed |error )[^\s"'`<>|;,):/\\]+){0,3}(?=\/)|[^\s"'`<>|;,):/\\]+))+/g,
  /\b(?:backups|state|releases|store)(?:\/[^\s"'`<>|;,):/\\]+)+/g,
];

const MANUAL_RECOVERY_HINTS: Readonly<
  Partial<Record<DesktopRollbackUnavailableReason, string>>
> = {
  rollback_unsafe:
    "This release includes database schema changes that cannot be downgraded automatically. Keep the current version or restore manually from an external backup.",
  schema_incompatible:
    "The local database schema epoch differs from the previous release. Automatic rollback is disabled to protect local data.",
  bundle_integrity_failed:
    "The locally cached previous release failed integrity verification. Reinstall the desired version from the official release page if needed.",
  shell_incompatible:
    "The previous release requires a different desktop shell version. Download the matching installer from the official release page.",
  previous_denylisted:
    "The previous release previously failed startup verification and is blocked from automatic rollback.",
};

export type RollbackBundleStoreView = Pick<
  BundleStoreModule,
  | "home"
  | "upgradeWriteFencePath"
  | "readCurrent"
  | "readPrevious"
  | "readPending"
  | "readRelease"
  | "hasVerifiedModule"
  | "hasVerifiedNodeDeps"
  | "isDenylisted"
  | "moduleRelativePath"
  | "nodeDepsRelativePath"
>;

export interface UpdaterStateSnapshot {
  readonly kind: string;
  readonly version?: string;
}

export interface RollbackEligibilityInput {
  readonly bundleStore?: RollbackBundleStoreView;
  readonly shellVersion: string;
  readonly updaterState?: UpdaterStateSnapshot;
  readonly bundleUpdaterState?: UpdaterStateSnapshot;
  readonly orchestratorState?: UpdaterStateSnapshot;
  readonly orchestratorTransitioning?: boolean;
  readonly rollbackInProgress?: boolean;
  readonly activeOperations?: number;
  readonly voiceIdle?: boolean;
}

export type RollbackEligibilityResult =
  | {
      readonly eligible: true;
      readonly currentRelease: LocalReleaseDescriptor;
      readonly previousRelease: LocalReleaseDescriptor;
      readonly previousPtr: ReleasePointer;
      readonly capability: DesktopUpdateRollbackCapability;
    }
  | {
      readonly eligible: false;
      readonly capability: DesktopUpdateRollbackCapability;
    };

function scrubHostPaths(value: string): string {
  let cleaned = value;
  for (const pattern of HOST_PATH_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[redacted-path]");
  }
  return cleaned;
}

export function sanitizeHistoryReason(
  rawReason: string,
  homeDir = os.homedir(),
): string {
  const withoutHome = homeRedactor(homeDir);
  // Run HOST_PATH_PATTERNS BEFORE `homeRedactor` so absolute paths containing
  // spaces (e.g. `Library/Application Support/...`) are stripped intact, then
  // normalize any custom homeDir via `homeRedactor` and scrub any residual `~/`.
  let cleaned = scrubHostPaths(redactServiceLogText(rawReason));
  cleaned = scrubHostPaths(withoutHome(cleaned));
  cleaned = redactDiagnostics(cleaned);
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (!cleaned) return "Automatic rollback recorded";
  return cleaned.length > MAX_HISTORY_REASON_CHARS
    ? `${cleaned.slice(0, MAX_HISTORY_REASON_CHARS - 1)}\u2026`
    : cleaned;
}

/**
 * Projects persisted V2 rollback history entries into a strictly redacted DTO
 * safe for the renderer process. Always strips raw host paths (`dbBackupFile`)
 * and raw `serviceLogTails`, returning newest-first.
 */
export function redactRollbackHistoryEntries(
  entries: readonly RollbackHistoryEntry[],
  homeDir = os.homedir(),
): DesktopUpdateRollbackHistoryItem[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const items: DesktopUpdateRollbackHistoryItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const changedModules = Array.isArray(entry.changedModules)
      ? (entry.changedModules as readonly unknown[]).filter(
          (mod: unknown): mod is "web" | "backend" =>
            mod === "web" || mod === "backend",
        )
      : [];
    const failedServices = Array.isArray(entry.failedServices)
      ? Array.from(
          new Set(
            (entry.failedServices as readonly unknown[])
              .filter((svc: unknown): svc is string => typeof svc === "string")
              .map((svc) => svc.trim())
              .filter(
                (svc) => SAFE_SERVICE_NAME_RE.test(svc) && !svc.includes(".."),
              ),
          ),
        ).slice(0, 10)
      : [];
    items.push({
      timestamp: entry.timestamp,
      failedVersion: entry.failedVersion,
      restoredVersion: entry.restoredVersion,
      stage: entry.stage,
      changedModules,
      failedServices,
      reason: sanitizeHistoryReason(entry.reason, homeDir),
      rollbackSafe: entry.rollbackSafe === true,
      dbBackupAvailable:
        typeof entry.dbBackupFile === "string" &&
        entry.dbBackupFile.trim().length > 0,
      dbRestored: entry.dbRestored === true,
      manualRecoveryRequired: entry.manualRecoveryRequired === true,
      denylisted: entry.denylisted === true,
    });
  }
  return items.reverse();
}

async function verifyReleaseBundleIntegrity(
  bundleStore: RollbackBundleStoreView,
  release: LocalReleaseDescriptor,
): Promise<boolean> {
  for (const modId of MODULE_IDS) {
    const entry = release.modules[modId];
    if (!entry) return false;
    if (entry.source === "shell") continue;
    try {
      if (
        entry.path !== bundleStore.moduleRelativePath(modId, entry.artifactId)
      ) {
        return false;
      }
      const verified = await bundleStore.hasVerifiedModule(
        modId,
        entry.artifactId,
        entry.sha256,
      );
      if (!verified) return false;
    } catch {
      return false;
    }
  }
  const nodeDepsPrefix = "infra/node-deps/";
  if (!release.infra.nodeDeps.startsWith(nodeDepsPrefix)) {
    return false;
  }
  const shortId = release.infra.nodeDeps.slice(nodeDepsPrefix.length);
  try {
    if (
      !shortId ||
      release.infra.nodeDeps !== bundleStore.nodeDepsRelativePath(shortId)
    ) {
      return false;
    }
    const verifiedDeps = await bundleStore
      .hasVerifiedNodeDeps(shortId)
      .catch(() => false);
    if (!verifiedDeps) return false;
  } catch {
    return false;
  }
  return true;
}

function isShellCompatibleWithRelease(
  shellVersion: string,
  release: LocalReleaseDescriptor,
): boolean {
  if (
    !isValidVersion(shellVersion) ||
    !isValidVersion(release.compat.minShellVersion)
  ) {
    return false;
  }
  if (compareVersions(shellVersion, release.compat.minShellVersion) < 0) {
    return false;
  }
  if (
    release.compat.maxShellVersion &&
    (!isValidVersion(release.compat.maxShellVersion) ||
      compareVersions(shellVersion, release.compat.maxShellVersion) > 0)
  ) {
    return false;
  }
  // Shell-origin baseline modules resolve to binaries inside the currently
  // installed desktop shell; prevent fake rollbacks after a shell upgrade by
  // requiring exact `originAppVersion === shellVersion`.
  for (const modId of MODULE_IDS) {
    const entry = release.modules[modId];
    if (entry?.source === "shell" && entry.originAppVersion !== shellVersion) {
      return false;
    }
  }
  return true;
}

function unavailableResult(
  reason: DesktopRollbackUnavailableReason,
  extra: Partial<
    Omit<DesktopUpdateRollbackCapability, "available" | "reason">
  > = {},
): RollbackEligibilityResult {
  const hint = MANUAL_RECOVERY_HINTS[reason];
  return {
    eligible: false,
    capability: {
      available: false,
      rollbackSafe: extra.rollbackSafe ?? false,
      bundleVerified: extra.bundleVerified ?? false,
      ...(extra.targetVersion ? { targetVersion: extra.targetVersion } : {}),
      ...(extra.currentDbSchemaEpoch !== undefined
        ? { currentDbSchemaEpoch: extra.currentDbSchemaEpoch }
        : {}),
      ...(extra.targetDbSchemaEpoch !== undefined
        ? { targetDbSchemaEpoch: extra.targetDbSchemaEpoch }
        : {}),
      reason,
      ...(hint ? { manualRecoveryHint: hint } : {}),
    },
  };
}

/**
 * Shared 4-lock security evaluator used by both the read-only guard report and
 * `UpdaterModule.rollbackToPreviousVersion()`:
 *   - Lock 1: Targets ONLY the locally verified `BundleStore` `previous.json`
 *     pointer and re-verifies every stored module's checksum marker.
 *   - Lock 2: Requires strict `compat.rollbackSafe === true` on both active and
 *     previous releases plus matching `dbSchemaEpoch`.
 *   - Lock 4: Rejects rollback when an update/write-fence is in flight or when
 *     active operations / voice sessions are running.
 */
export async function evaluateRollbackEligibility(
  input: RollbackEligibilityInput,
): Promise<RollbackEligibilityResult> {
  const { bundleStore, shellVersion } = input;
  if (!bundleStore) {
    return unavailableResult("not_available");
  }

  const [currentPtr, previousPtr, pendingPtr] = await Promise.all([
    bundleStore.readCurrent().catch(() => undefined),
    bundleStore.readPrevious().catch(() => undefined),
    bundleStore.readPending().catch(() => undefined),
  ]);

  if (
    !previousPtr ||
    !isValidVersion(previousPtr.appVersion) ||
    previousPtr.releaseFile !==
      `releases/${previousPtr.appVersion}/release.json`
  ) {
    return unavailableResult("no_previous_release");
  }

  if (currentPtr && currentPtr.appVersion === previousPtr.appVersion) {
    return unavailableResult("no_previous_release");
  }

  const [currentRelease, previousRelease] = await Promise.all([
    currentPtr
      ? bundleStore.readRelease(currentPtr.appVersion).catch(() => undefined)
      : Promise.resolve(undefined),
    bundleStore.readRelease(previousPtr.appVersion).catch(() => undefined),
  ]);

  if (
    !previousRelease ||
    previousRelease.appVersion !== previousPtr.appVersion
  ) {
    return unavailableResult("bundle_integrity_failed", {
      targetVersion: previousPtr.appVersion,
      rollbackSafe: false,
      bundleVerified: false,
    });
  }

  const bundleVerified = await verifyReleaseBundleIntegrity(
    bundleStore,
    previousRelease,
  );
  const currentDbSchemaEpoch = currentRelease?.compat.dbSchemaEpoch;
  const targetDbSchemaEpoch = previousRelease.compat.dbSchemaEpoch;
  const currentRollbackSafe = currentRelease?.compat.rollbackSafe === true;
  const previousRollbackSafe = previousRelease.compat.rollbackSafe === true;
  const schemaEpochMatch =
    currentRelease !== undefined &&
    currentDbSchemaEpoch === targetDbSchemaEpoch;

  if (!currentRollbackSafe || !previousRollbackSafe) {
    return unavailableResult("rollback_unsafe", {
      targetVersion: previousRelease.appVersion,
      rollbackSafe: false,
      bundleVerified,
      ...(currentDbSchemaEpoch !== undefined ? { currentDbSchemaEpoch } : {}),
      targetDbSchemaEpoch,
    });
  }

  if (!schemaEpochMatch) {
    return unavailableResult("schema_incompatible", {
      targetVersion: previousRelease.appVersion,
      rollbackSafe: false,
      bundleVerified,
      ...(currentDbSchemaEpoch !== undefined ? { currentDbSchemaEpoch } : {}),
      targetDbSchemaEpoch,
    });
  }

  if (!isShellCompatibleWithRelease(shellVersion, previousRelease)) {
    return unavailableResult("shell_incompatible", {
      targetVersion: previousRelease.appVersion,
      rollbackSafe: true,
      bundleVerified,
      currentDbSchemaEpoch,
      targetDbSchemaEpoch,
    });
  }

  if (!bundleVerified) {
    return unavailableResult("bundle_integrity_failed", {
      targetVersion: previousRelease.appVersion,
      rollbackSafe: true,
      bundleVerified: false,
      currentDbSchemaEpoch,
      targetDbSchemaEpoch,
    });
  }

  const denylisted = await bundleStore
    .isDenylisted(previousRelease.appVersion)
    .catch(() => false);
  if (denylisted) {
    return unavailableResult("previous_denylisted", {
      targetVersion: previousRelease.appVersion,
      rollbackSafe: true,
      bundleVerified: true,
      currentDbSchemaEpoch,
      targetDbSchemaEpoch,
    });
  }

  const writeFenceActive = existsSync(bundleStore.upgradeWriteFencePath);
  const updaterBusy =
    input.updaterState !== undefined &&
    (input.updaterState.kind === "checking" ||
      input.updaterState.kind === "downloading" ||
      input.updaterState.kind === "installing" ||
      input.updaterState.kind === "waiting");
  const bundleUpdaterBusy =
    input.bundleUpdaterState !== undefined &&
    (input.bundleUpdaterState.kind === "checking" ||
      input.bundleUpdaterState.kind === "downloading");
  const orchestratorBusy =
    input.orchestratorTransitioning === true ||
    (input.orchestratorState !== undefined &&
      (input.orchestratorState.kind === "waiting" ||
        input.orchestratorState.kind === "applying"));

  if (
    pendingPtr ||
    writeFenceActive ||
    updaterBusy ||
    bundleUpdaterBusy ||
    orchestratorBusy ||
    input.rollbackInProgress === true
  ) {
    return unavailableResult("update_in_progress", {
      targetVersion: previousRelease.appVersion,
      rollbackSafe: true,
      bundleVerified: true,
      currentDbSchemaEpoch,
      targetDbSchemaEpoch,
    });
  }

  const activeOps =
    typeof input.activeOperations === "number" &&
    Number.isFinite(input.activeOperations)
      ? Math.max(0, Math.trunc(input.activeOperations))
      : 0;
  if (activeOps > 0 || input.voiceIdle === false) {
    return unavailableResult("active_operations", {
      targetVersion: previousRelease.appVersion,
      rollbackSafe: true,
      bundleVerified: true,
      currentDbSchemaEpoch,
      targetDbSchemaEpoch,
    });
  }

  return {
    eligible: true,
    currentRelease,
    previousRelease,
    previousPtr,
    capability: {
      available: true,
      rollbackSafe: true,
      targetVersion: previousRelease.appVersion,
      currentDbSchemaEpoch,
      targetDbSchemaEpoch,
      bundleVerified: true,
    },
  };
}

export interface BuildUpdateGuardReportInput {
  readonly config: DesktopConfig;
  readonly shellVersion: string;
  readonly bundleStore?: RollbackBundleStoreView;
  readonly attachTelemetry?: DaemonAttachTelemetry;
  readonly updaterState?: UpdaterStateSnapshot;
  readonly bundleUpdaterState?: UpdaterStateSnapshot;
  readonly orchestratorState?: UpdaterStateSnapshot;
  readonly orchestratorTransitioning?: boolean;
  readonly rollbackInProgress?: boolean;
  readonly activeOperations?: number;
  readonly voiceIdle?: boolean;
  readonly homeDir?: string;
}

function resolveUpgradedFrom(params: {
  readonly currentVersion: string;
  readonly lastInstallPrevious?: string;
  readonly lastInstallVersion?: string;
  readonly previousPointerVersion?: string;
  readonly lastSeenChangelogVersion?: string;
}): string | undefined {
  const {
    currentVersion,
    lastInstallPrevious,
    lastInstallVersion,
    previousPointerVersion,
    lastSeenChangelogVersion,
  } = params;
  if (
    lastInstallPrevious &&
    lastInstallVersion === currentVersion &&
    lastInstallPrevious !== currentVersion &&
    isValidVersion(lastInstallPrevious)
  ) {
    return lastInstallPrevious;
  }
  if (
    previousPointerVersion &&
    previousPointerVersion !== currentVersion &&
    isValidVersion(previousPointerVersion)
  ) {
    return previousPointerVersion;
  }
  if (
    lastSeenChangelogVersion &&
    lastSeenChangelogVersion !== currentVersion &&
    isValidVersion(lastSeenChangelogVersion) &&
    isValidVersion(currentVersion) &&
    compareVersions(lastSeenChangelogVersion, currentVersion) < 0
  ) {
    return lastSeenChangelogVersion;
  }
  return undefined;
}

/**
 * Read-only aggregator producing the strictly redacted `DesktopUpdateGuardReport`
 * DTO returned over `update:get-guard-report`.
 */
export async function buildUpdateGuardReport(
  input: BuildUpdateGuardReportInput,
): Promise<DesktopUpdateGuardReport> {
  const { config, shellVersion, bundleStore } = input;
  const [currentPtr, previousPtr, eligibility, rawHistory] = await Promise.all([
    bundleStore?.readCurrent().catch(() => undefined) ??
      Promise.resolve(undefined),
    bundleStore?.readPrevious().catch(() => undefined) ??
      Promise.resolve(undefined),
    evaluateRollbackEligibility({
      bundleStore,
      shellVersion,
      updaterState: input.updaterState,
      bundleUpdaterState: input.bundleUpdaterState,
      orchestratorState: input.orchestratorState,
      orchestratorTransitioning: input.orchestratorTransitioning,
      rollbackInProgress: input.rollbackInProgress,
      activeOperations: input.activeOperations,
      voiceIdle: input.voiceIdle,
    }),
    bundleStore
      ? readRollbackHistory(bundleStore.home, MAX_GUARD_HISTORY_ENTRIES).catch(
          () => [] as RollbackHistoryEntry[],
        )
      : Promise.resolve([] as RollbackHistoryEntry[]),
  ]);

  const currentVersion = currentPtr?.appVersion ?? shellVersion;
  const lastInstallRaw = config.lastUpdateInstall;
  const lastInstall = lastInstallRaw
    ? {
        version: lastInstallRaw.version,
        ...(lastInstallRaw.previousVersion
          ? { previousVersion: lastInstallRaw.previousVersion }
          : {}),
        installedAt: lastInstallRaw.installedAt,
        ...(lastInstallRaw.recoveredAt
          ? { recoveredAt: lastInstallRaw.recoveredAt }
          : {}),
        forced: lastInstallRaw.forced === true,
        interruptedRuns: Math.max(0, lastInstallRaw.interruptedRuns ?? 0),
        ...(lastInstallRaw.mode ? { mode: lastInstallRaw.mode } : {}),
      }
    : undefined;

  const attach = input.attachTelemetry ?? {
    attached: false,
    detachedDaemonsKept: 0,
    keptActiveOperations: 0,
    pendingBinaryRotation: false,
  };
  const autoResumedTasks =
    lastInstall?.recoveredAt && lastInstall.interruptedRuns > 0
      ? lastInstall.interruptedRuns
      : 0;
  const daemonTelemetry: DesktopUpdateAttachTelemetry = {
    attached: attach.attached === true,
    detachedDaemonsKept: Math.max(0, Math.trunc(attach.detachedDaemonsKept)),
    keptActiveOperations: Math.max(0, Math.trunc(attach.keptActiveOperations)),
    pendingBinaryRotation: attach.pendingBinaryRotation === true,
    autoResumedTasks,
    ...(attach.recordedAt ? { recordedAt: attach.recordedAt } : {}),
  };

  const upgradedFrom = resolveUpgradedFrom({
    currentVersion,
    lastInstallPrevious: lastInstall?.previousVersion,
    lastInstallVersion: lastInstall?.version,
    previousPointerVersion: previousPtr?.appVersion,
    lastSeenChangelogVersion: config.lastSeenChangelogVersion,
  });

  return {
    currentVersion,
    shellVersion,
    channel: config.updateChannel ?? "stable",
    ...(upgradedFrom ? { upgradedFrom } : {}),
    ...(config.lastSeenChangelogVersion
      ? { lastSeenChangelogVersion: config.lastSeenChangelogVersion }
      : {}),
    ...(lastInstall ? { lastInstall } : {}),
    daemonTelemetry,
    rollback: eligibility.capability,
    history: redactRollbackHistoryEntries(rawHistory, input.homeDir),
  };
}
