import type {
  BundleModuleId,
  LocalReleaseDescriptor,
} from "@linger/local-installation/release-descriptor";

import type { UpdateActionKind, UpdateScope } from "../shared/api.js";
import type { HealthProbe } from "./health-watchdog.js";
import type { NaturalIdleDrainAck } from "./release-orchestrator-drain.js";

export interface ReleaseDiff {
  readonly changedModules: readonly BundleModuleId[];
  readonly nodeDepsChanged: boolean;
  readonly localmodelsChanged?: boolean;
  readonly scope: UpdateScope;
  readonly action: UpdateActionKind;
  readonly requiresDrain: boolean;
}

export interface LocalmodelsApplyOutcome {
  readonly ok: boolean;
  readonly version?: string;
  readonly previousVersion?: string;
  readonly noOp?: boolean;
  readonly canceled?: boolean;
  readonly rolledBack?: boolean;
  readonly errorCode?: string;
  readonly error?: string;
}

export interface LocalmodelsApplyOptions {
  /** Returns true when this apply is superseded or shutting down before RPC dispatch. */
  readonly shouldCancel?: () => boolean;
  /** Aborted when this apply is superseded or shutting down before RPC dispatch. */
  readonly signal?: AbortSignal;
}

export interface RollbackNotice {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly reason: string;
  readonly manualRecoveryRequired?: boolean;
  readonly dbBackupFile?: string;
}

export interface CompletedUpdateNotice {
  readonly version: string;
  readonly fromVersion?: string;
}

export type ReleaseProgressStage =
  | "preparing"
  | "stopping"
  | "switching"
  | "verifying"
  | "complete"
  | "rolling_back"
  | "rolled_back";

export interface ReleaseProgressUpdate {
  readonly stage: ReleaseProgressStage;
  readonly percent: number;
  readonly tone: "normal" | "rollback";
  readonly version: string;
  readonly targetVersion?: string;
}

export interface ReleaseOrchestratorHooks {
  readonly activeOperations: () => number;
  readonly isVoiceIdle?: () => boolean | Promise<boolean>;
  readonly isRollbackInProgress?: () => boolean;
  // Quiet window after running tasks drop to 0 before an automatic or
  // deferred V2 release transition begins.
  readonly idleDebounceMs?: number;
  // Engages / releases a reversible admission drain fence while waiting for
  // active backend work to finish before applying a V2 backend update.
  readonly enterUpdateDrain?: (reason: string) => void;
  readonly enterUpdateDrainConfirmed?: (
    reason: string,
  ) => Promise<NaturalIdleDrainAck>;
  readonly exitUpdateDrain?: () => void;
  // Maximum time an automatic waiting backend update stays busy before arming
  // the admission drain fence so continuous background tasks cannot livelock it.
  readonly drainFenceAfterMs?: number;
  // Skip proactive drain fence in natural-idle mode until tasks finish.
  readonly naturalIdleMode?: boolean;
  // Gracefully stops active operations when the user chooses to apply a
  // waiting backend service update immediately instead of waiting for drain.
  readonly stopActiveOperations?: () => Promise<void>;
  /**
   * Optional predicate indicating whether local server mode is active. When
   * false (remote server), pending/waiting local bundle updates are cleared on
   * `server.changed` and cannot be staged or applied.
   */
  readonly isLocalMode?: () => Promise<boolean> | boolean;
  /**
   * Suspends automatic unreachable-server recovery (e.g. `LocalServer` watch /
   * load_failed / retry) for the full duration of a release transition or
   * rollback so background recovery cannot revive the previous release during
   * pre-backup stop, write-fence, health probe, or rollback. Returns a release
   * callback invoked in `finally`.
   */
  readonly suspendAutoRecovery?: (
    reason: string,
  ) => Promise<(() => void) | void> | (() => void) | void;
  readonly stopServicesBeforeBackup?: (
    services: readonly ("teamhub" | "node-services" | "web")[],
  ) => Promise<void>;
  /**
   * Ensures PostgreSQL is running (without starting TeamHub, node-services,
   * web, or LiveKit) right before `restoreDatabase` during pre-commit rollback
   * or post-reboot startup recovery.
   */
  readonly ensureDatabaseRunning?: () => Promise<void>;
  readonly backupDatabase?: (
    appVersion: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  readonly restoreDatabase?: (backupFile: string) => Promise<void>;
  readonly restartServices: (
    release: LocalReleaseDescriptor,
    changed: readonly BundleModuleId[],
  ) => Promise<void>;
  readonly restoreBaselineServices?: (
    changed: readonly BundleModuleId[],
  ) => Promise<void>;
  /** Delegates localmodels kit hot-swapping to the Go computer daemon. */
  readonly applyLocalmodels?: (
    release: LocalReleaseDescriptor,
    options?: LocalmodelsApplyOptions,
  ) => Promise<LocalmodelsApplyOutcome>;
  readonly buildHealthProbes: (
    release: LocalReleaseDescriptor | undefined,
    changed: readonly BundleModuleId[],
  ) => readonly HealthProbe[];
  readonly readFailedServiceLogs?: (
    failedProbes: readonly string[],
  ) => Promise<Record<string, string>>;
  readonly onProgress?: (progress: ReleaseProgressUpdate) => void;
  readonly onComplete?: (
    release: LocalReleaseDescriptor,
  ) => Promise<void> | void;
  readonly onRollbackComplete?: (
    notice: RollbackNotice,
  ) => Promise<void> | void;
  /**
   * Invoked while `suspendAutoRecovery` is still held whenever a pre-commit
   * `rollbackSafe: false` database restore fails so the host fails local
   * auto-recovery closed and shows a manual-recovery error screen instead of
   * letting watch recovery resume V1 against the un-restored V2 database.
   */
  readonly onManualRecoveryBlocked?: (
    reason: string,
    dbBackupFile?: string,
  ) => Promise<void> | void;
  readonly onAbort?: (version: string, reason: string) => Promise<void> | void;
  /**
   * Synchronously notified whenever the orchestrator discards a staged or
   * deferred candidate (denylisted, `<= current`, missing descriptor, or
   * suppressed) so `BundleUpdater` leaves `staged` cleanly instead of stranding
   * unified update state on `checking`.
   */
  readonly onStagedCandidateDiscarded?: (
    appVersion: string,
    reason: string,
  ) => void;
  readonly completePauseMs?: number;
  readonly rollbackPauseMs?: number;
  readonly healthGateTimeoutMs?: number;
  readonly healthGateIntervalMs?: number;
  readonly observationWindowMs?: number;
  readonly observationMaxCrashes?: number;
  readonly observationPollIntervalMs?: number;
  /**
   * Maximum time `prepareShutdown()` waits for an active V2 apply, recovery,
   * or rollback transition to settle before allowing `LocalServer` shutdown.
   */
  readonly shutdownWaitMs?: number;
  /**
   * When true, `start()` skips automatic startup pending recovery because the
   * caller (e.g. `LocalServer.beforeResume`) runs `recoverInterruptedPending()`
   * right before resuming local services.
   */
  readonly deferStartupRecovery?: boolean;
  /**
   * Minimum cooldown window between consecutive automatic/forced backend
   * update restarts; defaults to 10 minutes.
   */
  readonly updateCooldownMs?: number;
  readonly now?: () => number;
}

export type OrchestratorState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "ready";
      readonly version: string;
      readonly diff: ReleaseDiff;
    }
  | {
      readonly kind: "waiting";
      readonly version: string;
      readonly diff: ReleaseDiff;
    }
  | {
      readonly kind: "applying";
      readonly version: string;
      readonly diff: ReleaseDiff;
    }
  | {
      readonly kind: "rolled_back";
      readonly notice: RollbackNotice;
    };

const ALL_MODULES: readonly BundleModuleId[] = ["web", "backend"];
const PERMANENT_LOCALMODELS_ERROR_CODES = new Set<string>([
  "smoke_test_failed",
  "unpack_verify_failed",
  "size_mismatch",
  "kit_rejected",
  "live_verify_failed",
  "kit_migrate_failed",
  "checksum_mismatch",
  "invalid_signature",
  "invalid_manifest",
  "invalid_kit",
  "unsupported_schema",
  "unsupported_target",
  "incompatible_cli_contract",
  "incompatible_linger_version",
  "incompatible_runtime_baseline",
]);
const NON_PENALIZED_LOCALMODELS_ERROR_CODES = new Set<string>([
  "canceled",
  "library_stopping",
  "updater_disabled",
  "update_in_progress",
  "daemon_restarting",
  "daemon_stopping",
]);

export function isPermanentLocalmodelsError(
  errorCode: string | undefined,
): boolean {
  return Boolean(errorCode && PERMANENT_LOCALMODELS_ERROR_CODES.has(errorCode));
}

export function isNonPenalizedLocalmodelsError(
  errorCode: string | undefined,
): boolean {
  return Boolean(
    errorCode && NON_PENALIZED_LOCALMODELS_ERROR_CODES.has(errorCode),
  );
}

/**
 * Computes the minimal set of changed modules between two release descriptors
 * and derives localmodels-only, web-only, or backend update paths.
 *   - web-only (with unchanged nodeDeps): 0-downtime static-host hot reload (`scope: "web"`)
 *   - backend or nodeDeps changed: atomic backend drain + rolling restart/rollback (`scope: "backend"`)
 */
export function diffReleaseModules(
  current: LocalReleaseDescriptor | undefined,
  next: LocalReleaseDescriptor,
): ReleaseDiff {
  const changed: BundleModuleId[] = [];
  for (const mod of ALL_MODULES) {
    if (!current || current.modules[mod].sha256 !== next.modules[mod].sha256) {
      changed.push(mod);
    }
  }
  const nodeDepsChanged =
    !current || current.infra.nodeDeps !== next.infra.nodeDeps;
  if (nodeDepsChanged && !changed.includes("backend")) {
    changed.push("backend");
  }

  const localmodelsChanged = Boolean(
    next.modules.localmodels &&
    (current?.modules.localmodels?.sha256 !== next.modules.localmodels.sha256 ||
      (next.modules["localmodels-python"] &&
        current?.modules["localmodels-python"]?.sha256 !==
          next.modules["localmodels-python"].sha256)),
  );

  if (
    current !== undefined &&
    !nodeDepsChanged &&
    changed.length === 0 &&
    localmodelsChanged
  ) {
    return {
      changedModules: [],
      nodeDepsChanged: false,
      localmodelsChanged: true,
      scope: "localmodels",
      action: "hot-swap-localmodels",
      requiresDrain: false,
    };
  }

  const onlyWeb =
    !nodeDepsChanged && changed.length === 1 && changed[0] === "web";

  if (onlyWeb) {
    return {
      changedModules: changed,
      nodeDepsChanged,
      localmodelsChanged,
      scope: "web",
      action: "reload-page",
      requiresDrain: false,
    };
  }
  return {
    changedModules: changed,
    nodeDepsChanged,
    localmodelsChanged,
    scope: "backend",
    action: "restart-services",
    requiresDrain: true,
  };
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export type PrecheckRejectionReason =
  | "cooldown"
  | "busy"
  | "wait_cancelled"
  | "candidate_changed";

export interface ApplyRequestOptions {
  readonly force?: boolean;
  readonly userInitiated?: boolean;
}

export interface ActiveApplyAttempt {
  readonly force: boolean;
  readonly userInitiated: boolean;
  readonly sourceEpoch: number;
  readonly waitApplyEpoch: number;
  readonly autoWaitApplyEpoch: number;
  readonly startedInWait: boolean;
  readonly startedInAutoWait: boolean;
  readonly requestedVersion: string | undefined;
  readonly requestedCandidateSeq: number;
  expectedFingerprint: string | undefined;
  enteredApplying: boolean;
  precheckRejection: PrecheckRejectionReason | undefined;
  resolvedVersion: string | undefined;
  readonly promise: Promise<boolean>;
  readonly resolve: (value: boolean) => void;
}

export interface PendingApplyUpgrade {
  force: boolean;
  userInitiated: boolean;
  startedInWait: boolean;
  readonly sourceEpoch: number;
  readonly waitApplyEpoch: number;
  readonly requestedVersion: string | undefined;
  readonly requestedCandidateSeq: number;
  readonly requestedFingerprint: string | undefined;
  readonly promise: Promise<boolean>;
  readonly resolve: (value: boolean) => void;
}

/**
 * Computes a deterministic content fingerprint for a staged release descriptor
 * so an explicit manual/force apply never bleeds onto a same-version candidate
 * whose payload or compatibility metadata changed on disk.
 */
export function candidateDescriptorFingerprint(
  release: LocalReleaseDescriptor,
): string {
  return JSON.stringify([
    release.appVersion,
    release.channel,
    release.compat.rollbackSafe,
    release.compat.dbSchemaEpoch,
    release.infra.nodeDeps,
    release.modules.web.sha256,
    release.modules.backend.sha256,
    release.modules.localmodels?.sha256 ?? "",
    release.modules["localmodels-python"]?.sha256 ?? "",
  ]);
}

export function isStrongerApplyRequest(
  active: ActiveApplyAttempt,
  incoming: { readonly force: boolean; readonly userInitiated: boolean },
  currentWaitApplyEpoch: number,
  currentAutoWaitApplyEpoch: number,
  currentCandidate?: {
    readonly version: string | undefined;
    readonly seq: number;
    readonly fingerprint: string | undefined;
  },
): boolean {
  if (
    active.precheckRejection === "candidate_changed" &&
    (incoming.force || incoming.userInitiated) &&
    currentCandidate !== undefined &&
    currentCandidate.version !== undefined &&
    (currentCandidate.seq !== active.requestedCandidateSeq ||
      (active.expectedFingerprint !== undefined &&
        currentCandidate.fingerprint !== active.expectedFingerprint))
  ) {
    return true;
  }
  if (incoming.force && !active.force) return true;
  if (incoming.userInitiated && !active.userInitiated) return true;
  if (!incoming.force && !incoming.userInitiated) return false;
  if (active.startedInWait && active.waitApplyEpoch !== currentWaitApplyEpoch) {
    return true;
  }
  return (
    active.startedInAutoWait &&
    active.autoWaitApplyEpoch !== currentAutoWaitApplyEpoch
  );
}

export function canPendingUpgradeOvercome(
  rejection: PrecheckRejectionReason | undefined,
  active: ActiveApplyAttempt,
  pending: PendingApplyUpgrade,
  state: {
    readonly shuttingDown: boolean;
    readonly sourceEpoch: number;
    readonly waitApplyEpoch: number;
    readonly stagedVersion: string | undefined;
    readonly stagedCandidateSeq: number;
    readonly stagedCandidateFingerprint: string | undefined;
    readonly hasManualRecovery: boolean;
    readonly rollbackInProgress: boolean;
  },
): boolean {
  if (
    !rejection ||
    state.shuttingDown ||
    state.hasManualRecovery ||
    state.rollbackInProgress ||
    pending.sourceEpoch !== state.sourceEpoch ||
    !state.stagedVersion
  ) {
    return false;
  }
  if (
    !pending.force &&
    pending.startedInWait &&
    pending.waitApplyEpoch !== state.waitApplyEpoch
  ) {
    return false;
  }
  if (pending.requestedVersion !== undefined) {
    if (
      state.stagedVersion !== pending.requestedVersion ||
      state.stagedCandidateSeq !== pending.requestedCandidateSeq ||
      (pending.requestedFingerprint !== undefined &&
        state.stagedCandidateFingerprint !== pending.requestedFingerprint)
    ) {
      return false;
    }
  } else if (
    active.resolvedVersion !== undefined &&
    state.stagedVersion !== active.resolvedVersion
  ) {
    return false;
  }
  switch (rejection) {
    case "cooldown":
      return pending.userInitiated && !active.userInitiated;
    case "busy":
      return (
        (pending.force && !active.force) ||
        (pending.userInitiated && !active.userInitiated)
      );
    case "wait_cancelled":
      return pending.force || pending.userInitiated;
    case "candidate_changed":
      return (
        (pending.force || pending.userInitiated) &&
        pending.requestedVersion !== undefined &&
        pending.requestedCandidateSeq === state.stagedCandidateSeq &&
        (state.stagedCandidateFingerprint === undefined ||
          pending.requestedFingerprint === state.stagedCandidateFingerprint)
      );
    default: {
      const _exhaustive: never = rejection;
      return _exhaustive;
    }
  }
}
