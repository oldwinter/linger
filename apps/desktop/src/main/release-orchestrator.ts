import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import type {
  BundleModuleId,
  LocalReleaseDescriptor,
} from "@linger/local-installation/release-descriptor";

import {
  evaluateReleaseCandidateEligibility,
  type BundleStoreModule,
} from "./bundle-store.js";
import { isAutoInstallUpdatesWhenIdle } from "./config.js";
import type { HealthWatchdogModule } from "./health-watchdog.js";
import type { Module, ModuleContext } from "./modules.js";
import { confirmNaturalIdleDrain } from "./release-orchestrator-drain.js";
import {
  canPendingUpgradeOvercome,
  candidateDescriptorFingerprint,
  createDeferred,
  diffReleaseModules,
  isNonPenalizedLocalmodelsError,
  isPermanentLocalmodelsError,
  isStrongerApplyRequest,
  type ActiveApplyAttempt,
  type ApplyRequestOptions,
  type CompletedUpdateNotice,
  type LocalmodelsApplyOptions,
  type LocalmodelsApplyOutcome,
  type OrchestratorState,
  type PendingApplyUpgrade,
  type PrecheckRejectionReason,
  type ReleaseDiff,
  type ReleaseOrchestratorHooks,
  type ReleaseProgressStage,
  type ReleaseProgressUpdate,
  type RollbackNotice,
} from "./release-orchestrator-intent.js";
import { appendRollbackHistory } from "./v2-rollback-history.js";
import {
  probeNameToServiceLog,
  redactServiceLogText,
} from "./v2-service-logs.js";

export {
  diffReleaseModules,
  type CompletedUpdateNotice,
  type LocalmodelsApplyOptions,
  type LocalmodelsApplyOutcome,
  type OrchestratorState,
  type ReleaseDiff,
  type ReleaseOrchestratorHooks,
  type ReleaseProgressStage,
  type ReleaseProgressUpdate,
  type RollbackNotice,
};

const DEFAULT_SHUTDOWN_WAIT_MS = 8_000;
export const DEFAULT_IDLE_APPLY_DEBOUNCE_MS = 10_000;
export const DEFAULT_DRAIN_FENCE_AFTER_MS = 5 * 60_000;
const VOICE_RECHECK_MIN_MS = 10;
const DEFAULT_UPDATE_COOLDOWN_MS = 10 * 60_000;

/**
 * Coordinates safe V2 bundle transitions:
 *   - Drains active ComputerDaemon tasks & voice recordings before backend restarts
 *   - Applies 0-downtime hot swaps for `web`-only updates
 *   - Protects non-rollbackSafe DB migrations with pre-migration `pg_dump`
 *   - Enforces HealthWatchdog 60s probe gate + 2-min crash rollback & denylist
 */
export class ReleaseOrchestratorModule implements Module {
  readonly name = "ReleaseOrchestrator";
  readonly dependsOn = ["Config", "BundleStore", "HealthWatchdog"];
  readonly #hooks: ReleaseOrchestratorHooks;
  #ctx: ModuleContext | undefined;
  #state: OrchestratorState = { kind: "idle" };
  #stagedVersion: string | undefined;
  #stagedCandidateSeq = 0;
  #stagedCandidateFingerprint: string | undefined;
  #stagingSeq = 0;
  #deferredStagedVersion:
    | { readonly version: string; readonly sourceEpoch: number }
    | undefined;
  #deferredPromotePromise: Promise<void> | undefined;
  #stagingPromise: Promise<void> | undefined;
  #applyingPromise: Promise<boolean> | undefined;
  #activeApply: ActiveApplyAttempt | undefined;
  #pendingApplyUpgrade: PendingApplyUpgrade | undefined;
  #pureLocalmodelsApplyingPromise: Promise<void> | undefined;
  #localmodelsPreRpcAbort: AbortController | undefined;
  #localmodelsPostCommitPromise: Promise<void> | undefined;
  #recoveryPromise: Promise<boolean> | undefined;
  #recoveryCommitted = false;
  #activeRollback:
    | Promise<{ readonly manualRecoveryBlocked: boolean }>
    | undefined;
  #shuttingDown = false;
  #serverChangeSeq = 0;
  #sourceEpoch = 0;
  #waitApplyEpoch = 0;
  #autoWaitApplyEpoch = 0;
  #shutdownController = new AbortController();
  #prepareShutdownPromise: Promise<void> | undefined;
  #rollbackNotice: RollbackNotice | undefined;
  #idleDebounceTimer: NodeJS.Timeout | undefined;
  #drainFenceTimer: NodeJS.Timeout | undefined;
  #drainFenceArmed = false;
  #waitingSource: "auto" | "manual" | undefined;
  #waitingUserInitiated = false;
  readonly #autoApplyDismissedVersions = new Set<string>();
  #cooldownTimer: NodeJS.Timeout | undefined;
  #completedUpdate: CompletedUpdateNotice | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(hooks: ReleaseOrchestratorHooks) {
    this.#hooks = hooks;
  }

  state(): OrchestratorState {
    return this.#state;
  }

  applyingVersion(): string | undefined {
    return this.#state.kind === "applying" ? this.#state.version : undefined;
  }

  isTransitioning(): boolean {
    return Boolean(
      this.#applyingPromise ||
      this.#recoveryPromise ||
      this.#activeRollback ||
      this.#state.kind === "applying",
    );
  }

  rollbackNotice(): RollbackNotice | undefined {
    return this.#rollbackNotice;
  }

  dismissRollbackNotice(): void {
    this.#rollbackNotice = undefined;
    if (this.#state.kind === "rolled_back") {
      this.#setState({ kind: "idle" });
    }
  }

  completedUpdate(): CompletedUpdateNotice | undefined {
    return this.#completedUpdate;
  }

  dismissCompletedUpdate(version?: string): void {
    if (!this.#completedUpdate) return;
    if (version && this.#completedUpdate.version !== version) return;
    this.#completedUpdate = undefined;
  }

  #isIrrevocableTransition(): boolean {
    return Boolean(
      this.#recoveryCommitted ||
      this.#activeRollback ||
      this.#state.kind === "applying",
    );
  }

  #isApplying(): boolean {
    return Boolean(this.#applyingPromise || this.#state.kind === "applying");
  }

  #hasInMemoryManualRecovery(): boolean {
    return Boolean(this.#rollbackNotice?.manualRecoveryRequired);
  }

  async #hasUnresolvedManualRecovery(
    store?: BundleStoreModule,
  ): Promise<boolean> {
    if (this.#hasInMemoryManualRecovery()) return true;
    const resolvedStore =
      store ?? this.#ctx?.get<BundleStoreModule>("BundleStore");
    if (!resolvedStore) return false;
    return resolvedStore.hasUnresolvedPendingRecovery();
  }

  /**
   * Discards staged, ready, waiting, or queued updates from a previous update
   * channel/source without disrupting an already-committed apply or rollback.
   */
  resetPendingUpdates(): void {
    if (this.#shuttingDown) return;
    this.#sourceEpoch += 1;
    this.#waitApplyEpoch += 1;
    this.#stagingSeq += 1;
    this.#stagedCandidateSeq += 1;
    this.#stagedCandidateFingerprint = undefined;
    this.#deferredStagedVersion = undefined;
    this.#cancelPendingApplyUpgrade();
    this.#localmodelsPreRpcAbort?.abort();
    if (this.#isIrrevocableTransition()) return;
    this.#clearCooldownTimer();
    this.#clearIdleDebounceTimer();
    this.#releaseDrainFence();
    this.#waitingSource = undefined;
    this.#waitingUserInitiated = false;
    this.#stagedVersion = undefined;
    this.#autoApplyDismissedVersions.clear();
    if (this.#state.kind === "ready" || this.#state.kind === "waiting") {
      this.#setState({ kind: "idle" });
    }
  }

  #cancelPendingApplyUpgrade(): void {
    const pending = this.#pendingApplyUpgrade;
    if (!pending) return;
    this.#pendingApplyUpgrade = undefined;
    pending.resolve(false);
  }

  async waitForStaging(): Promise<void> {
    while (this.#deferredPromotePromise || this.#stagingPromise) {
      const pending = this.#deferredPromotePromise ?? this.#stagingPromise;
      await pending?.catch(() => undefined);
    }
  }

  /**
   * Waits for an in-flight pure-`localmodels` apply to either cancel before
   * RPC dispatch or finish committing `current.json` after a live hot-swap so
   * subsequent update checks observe consistent on-disk state.
   */
  waitForPureLocalmodelsApply(): Promise<void> {
    return (
      this.#pureLocalmodelsApplyingPromise?.catch(() => undefined) ??
      Promise.resolve()
    );
  }

  #discardStagedCandidate(appVersion: string, reason: string): void {
    this.#ctx?.log.info("release_orchestrator.staged_candidate_discarded", {
      appVersion,
      reason,
    });
    this.#hooks.onStagedCandidateDiscarded?.(appVersion, reason);
    this.#ctx?.bus.emit("release.staged_discarded", appVersion, reason);
  }

  #clearStagedVersion(version?: string): void {
    if (version !== undefined && this.#stagedVersion !== version) return;
    if (this.#stagedVersion === undefined) return;
    this.#stagedVersion = undefined;
    this.#stagedCandidateSeq += 1;
    this.#stagedCandidateFingerprint = undefined;
  }

  #clearCandidateState(version: string): void {
    this.#clearStagedVersion(version);
    if (
      (this.#state.kind === "ready" || this.#state.kind === "waiting") &&
      this.#state.version === version
    ) {
      this.#clearCooldownTimer();
      this.#clearIdleDebounceTimer();
      this.#releaseDrainFence();
      this.#waitingSource = undefined;
      this.#waitingUserInitiated = false;
      this.#setState({ kind: "idle" });
    }
  }

  waitForLocalmodelsPostCommit(): Promise<void> {
    return (
      this.#localmodelsPostCommitPromise?.catch(() => undefined) ??
      Promise.resolve()
    );
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#shuttingDown = false;
    this.#deferredStagedVersion = undefined;
    this.#shutdownController = new AbortController();
    this.#prepareShutdownPromise = undefined;
    this.#clearIdleDebounceTimer();
    this.#releaseDrainFence();
    this.#waitingSource = undefined;
    this.#waitingUserInitiated = false;
    const onRuntimeActivity = (count: number): void => {
      if (this.#shuttingDown || this.#state.kind !== "waiting") return;
      if (count > 0 || this.#hooks.activeOperations() > 0) {
        this.#clearIdleDebounceTimer();
        return;
      }
      this.#scheduleIdleApply(this.#state.version);
    };
    this.#unsubscribe.push(
      ctx.bus.on("bundle.staged", (appVersion) => {
        void this.onBundleStaged(appVersion).catch((err) => {
          ctx.log.warn("release_orchestrator.stage_failed", {
            appVersion,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }),
      ctx.bus.on("runtime.activity", onRuntimeActivity),
      ctx.bus.on("runtime.model_activity", onRuntimeActivity),
      ctx.bus.on("server.changed", () => {
        if (!this.#hooks.isLocalMode) return;
        const seq = ++this.#serverChangeSeq;
        void Promise.resolve(this.#hooks.isLocalMode())
          .then((localMode) => {
            if (
              this.#shuttingDown ||
              seq !== this.#serverChangeSeq ||
              localMode ||
              this.isTransitioning()
            ) {
              return;
            }
            this.#stagedVersion = undefined;
            this.#stagedCandidateSeq += 1;
            this.#stagedCandidateFingerprint = undefined;
            this.#deferredStagedVersion = undefined;
            this.#cancelPendingApplyUpgrade();
            this.#rollbackNotice = undefined;
            this.#completedUpdate = undefined;
            if (this.#state.kind !== "idle") {
              this.#setState({ kind: "idle" });
            }
          })
          .catch((error) => {
            ctx.log.warn("release_orchestrator.server_changed_check_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }),
    );
    if (!this.#hooks.deferStartupRecovery) {
      await this.recoverInterruptedPending();
    }
  }

  /**
   * Executes crash recovery for any pre-commit upgrade interrupted before
   * `commitPending()` (indicated by `state/pending.json` surviving startup).
   * Runs single-flight and idempotently: stops any fenced services, restores
   * `dbBackupFile` when present, denylists the interrupted version (unless the
   * transition was interrupted by a graceful app quit), restarts `current`,
   * clears `upgrade-write-fence`, then removes `pending.json`.
   */
  recoverInterruptedPending(): Promise<boolean> {
    if (this.#recoveryPromise) return this.#recoveryPromise;
    const task = (async (): Promise<boolean> => {
      const ctx = this.#ctx;
      if (!ctx) return false;
      const store = ctx.get<BundleStoreModule>("BundleStore");
      const pending = await store.readPending().catch(() => undefined);
      if (!pending) return false;
      this.#recoveryCommitted = true;

      const skipDenylist = pending.abortedByShutdown === true;
      ctx.log.warn("release_orchestrator.recovering_interrupted_pending", {
        appVersion: pending.appVersion,
        hasDbBackup: Boolean(pending.dbBackupFile),
        writeFenceActive: existsSync(store.upgradeWriteFencePath),
        abortedByShutdown: skipDenylist,
      });
      const current = await store.currentRelease().catch(() => undefined);
      const pendingRelease = await store
        .readRelease(pending.appVersion)
        .catch(() => undefined);
      const changedModules: readonly BundleModuleId[] = pendingRelease
        ? diffReleaseModules(current, pendingRelease).changedModules
        : ["backend", "web"];
      const writeFenceActive = existsSync(store.upgradeWriteFencePath);
      const rollbackResult = await this.#performRollback(
        pending.appVersion,
        current,
        changedModules,
        "healthcheck",
        skipDenylist
          ? "Upgrade interrupted by application quit"
          : "Interrupted upgrade detected on startup",
        pending.dbBackupFile,
        pendingRelease?.compat.rollbackSafe ?? false,
        [],
        undefined,
        writeFenceActive,
        skipDenylist,
      );
      if (rollbackResult.manualRecoveryBlocked) {
        throw new Error(
          `Automatic database restore failed for non-rollbackSafe upgrade ${pending.appVersion}; manual recovery from ${pending.dbBackupFile ?? "backup"} is required before starting local services.`,
        );
      }
      await store.ensureSeeded().catch(() => undefined);
      return true;
    })().finally(() => {
      this.#recoveryCommitted = false;
      this.#recoveryPromise = undefined;
    });
    this.#recoveryPromise = task;
    return task;
  }

  /**
   * Coordinates graceful application shutdown before `LocalServer.stop()` or
   * `stopLocalServicesOnQuit()` tears down PostgreSQL and local services:
   * stops future transitions and crash-watchdog polling, aborts any in-flight
   * health-gate probe or pre-switch backup cleanly without denylisting the
   * release, and waits boundedly for an active apply, recovery, or rollback
   * (including atomic `pg_restore`) to finish.
   */
  prepareShutdown(
    waitMs = this.#hooks.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS,
  ): Promise<void> {
    if (this.#prepareShutdownPromise) return this.#prepareShutdownPromise;
    this.#shuttingDown = true;
    this.#clearIdleDebounceTimer();
    this.#releaseDrainFence();
    this.#waitingSource = undefined;
    this.#waitingUserInitiated = false;
    clearTimeout(this.#cooldownTimer);
    this.#cooldownTimer = undefined;
    this.#deferredStagedVersion = undefined;
    this.#cancelPendingApplyUpgrade();
    for (const off of this.#unsubscribe.splice(0)) off();
    if (this.#ctx) {
      this.#ctx.get<HealthWatchdogModule>("HealthWatchdog").stopObservation();
    }
    this.#shutdownController.abort();
    this.#localmodelsPreRpcAbort?.abort();
    const active: Promise<unknown>[] = [
      this.#applyingPromise,
      this.#recoveryPromise,
      this.#activeRollback,
    ].filter((task) => task !== undefined);
    if (active.length === 0) {
      this.#prepareShutdownPromise = Promise.resolve();
      return this.#prepareShutdownPromise;
    }
    const clampedWaitMs = Number.isFinite(waitMs) ? Math.max(0, waitMs) : 0;
    this.#ctx?.log.info("release_orchestrator.shutdown_waiting", {
      waitMs: clampedWaitMs,
      activeCount: active.length,
    });
    if (clampedWaitMs === 0) {
      this.#prepareShutdownPromise = Promise.resolve();
      return this.#prepareShutdownPromise;
    }
    let timer: NodeJS.Timeout | undefined;
    const wait = Promise.race([
      Promise.allSettled(active).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, clampedWaitMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    this.#prepareShutdownPromise = wait;
    return wait;
  }

  async stop(): Promise<void> {
    await this.prepareShutdown();
  }

  async onBundleStaged(
    appVersion: string,
    expectedSourceEpoch?: number,
  ): Promise<void> {
    if (
      !this.#ctx ||
      this.#shuttingDown ||
      (expectedSourceEpoch !== undefined &&
        expectedSourceEpoch !== this.#sourceEpoch)
    ) {
      return;
    }
    const sourceEpoch = this.#sourceEpoch;
    const seq = ++this.#stagingSeq;
    let shouldAutoApplySilent = false;
    const task = this.#stageBundle(appVersion, sourceEpoch, seq, () => {
      shouldAutoApplySilent = true;
    });
    const tracked = task.finally(() => {
      if (this.#stagingPromise === tracked) this.#stagingPromise = undefined;
    });
    this.#stagingPromise = tracked;
    await tracked;
    if (
      shouldAutoApplySilent &&
      !this.#shuttingDown &&
      sourceEpoch === this.#sourceEpoch &&
      !this.#hasInMemoryManualRecovery()
    ) {
      void this.applyStaged().catch((err) => {
        this.#ctx?.log.warn("release_orchestrator.silent_localmodels_failed", {
          appVersion,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  async #stageBundle(
    appVersion: string,
    sourceEpoch: number,
    seq: number,
    markSilentAutoApply: () => void,
  ): Promise<void> {
    const isStale = (): boolean =>
      !this.#ctx ||
      this.#shuttingDown ||
      seq !== this.#stagingSeq ||
      sourceEpoch !== this.#sourceEpoch;
    try {
      if (this.#hasInMemoryManualRecovery()) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "manual_recovery_required");
        return;
      }
      if (this.#hooks.isLocalMode && !(await this.#hooks.isLocalMode())) {
        if (!isStale()) {
          this.#clearCandidateState(appVersion);
          this.#discardStagedCandidate(appVersion, "not_local_mode");
        }
        return;
      }
      if (isStale()) return;
      if (this.#hasInMemoryManualRecovery()) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "manual_recovery_required");
        return;
      }
      const store = this.#ctx!.get<BundleStoreModule>("BundleStore");

      if (this.#isApplying()) {
        const eligibility = await evaluateReleaseCandidateEligibility(
          store,
          appVersion,
        );
        if (isStale()) return;
        if (this.#hasInMemoryManualRecovery()) {
          this.#clearCandidateState(appVersion);
          this.#discardStagedCandidate(appVersion, "manual_recovery_required");
          return;
        }
        if (!eligibility.eligible) {
          this.#clearCandidateState(appVersion);
          this.#discardStagedCandidate(
            appVersion,
            eligibility.reason ?? "ineligible",
          );
          return;
        }
        if (this.#isApplying()) {
          const previousDeferred = this.#deferredStagedVersion;
          this.#deferredStagedVersion = { version: appVersion, sourceEpoch };
          if (previousDeferred && previousDeferred.version !== appVersion) {
            this.#discardStagedCandidate(
              previousDeferred.version,
              "superseded",
            );
          }
          return;
        }
        const manualRecovery = await this.#hasUnresolvedManualRecovery(store);
        if (isStale()) return;
        if (manualRecovery) {
          this.#clearCandidateState(appVersion);
          this.#discardStagedCandidate(appVersion, "manual_recovery_required");
          return;
        }
      }

      if (this.#activeRollback) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "rollback_in_progress");
        return;
      }

      const [next, current, eligibility, manualRecoveryPending] =
        await Promise.all([
          store.readRelease(appVersion),
          store.currentRelease(),
          evaluateReleaseCandidateEligibility(store, appVersion),
          this.#hasUnresolvedManualRecovery(store),
        ]);
      if (isStale()) return;
      if (manualRecoveryPending || this.#hasInMemoryManualRecovery()) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "manual_recovery_required");
        return;
      }
      if (!eligibility.eligible) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(
          appVersion,
          eligibility.reason ?? "ineligible",
        );
        return;
      }
      if (!next) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "missing_descriptor");
        return;
      }
      const diff = diffReleaseModules(current, next);
      if (this.#hooks.isLocalMode && !(await this.#hooks.isLocalMode())) {
        if (!isStale()) {
          this.#clearCandidateState(appVersion);
          this.#discardStagedCandidate(appVersion, "not_local_mode");
        }
        return;
      }
      if (isStale()) return;
      if (this.#hasInMemoryManualRecovery()) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "manual_recovery_required");
        return;
      }
      if (this.#isApplying()) {
        const previousDeferred = this.#deferredStagedVersion;
        this.#deferredStagedVersion = { version: appVersion, sourceEpoch };
        if (previousDeferred && previousDeferred.version !== appVersion) {
          this.#discardStagedCandidate(previousDeferred.version, "superseded");
        }
        return;
      }
      if (this.#activeRollback) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "rollback_in_progress");
        return;
      }
      const postCheckManualRecovery =
        await this.#hasUnresolvedManualRecovery(store);
      if (isStale()) return;
      if (postCheckManualRecovery) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "manual_recovery_required");
        return;
      }
      const nextFingerprint = candidateDescriptorFingerprint(next);
      if (this.#state.kind === "waiting") {
        if (
          this.#state.version === appVersion &&
          this.#stagedCandidateFingerprint === nextFingerprint
        ) {
          return;
        }
        this.#clearCooldownTimer();
        this.#waitingUserInitiated = false;
        this.#stagedVersion = appVersion;
        this.#stagedCandidateSeq += 1;
        this.#stagedCandidateFingerprint = nextFingerprint;
        this.#setState({ kind: "waiting", version: appVersion, diff });
        if (!diff.requiresDrain) {
          this.#releaseDrainFence();
          this.#scheduleIdleApply(appVersion);
        } else {
          if (this.#hooks.activeOperations() === 0) {
            this.#scheduleIdleApply(appVersion);
          }
          this.#scheduleDrainFence(appVersion);
        }
        return;
      }
      this.#stagedVersion = appVersion;
      this.#stagedCandidateSeq += 1;
      this.#stagedCandidateFingerprint = nextFingerprint;
      if (diff.scope === "localmodels" && this.#hooks.applyLocalmodels) {
        this.#setState({ kind: "ready", version: appVersion, diff });
        markSilentAutoApply();
        return;
      }
      if (
        this.#isAutoApplyEnabled() &&
        !this.#autoApplyDismissedVersions.has(appVersion)
      ) {
        this.#waitingSource = "auto";
        this.#waitingUserInitiated = false;
        this.#setState({ kind: "waiting", version: appVersion, diff });
        this.#ctx!.log.info("release_orchestrator.auto_apply_waiting", {
          appVersion,
          activeOperations: this.#hooks.activeOperations(),
          debounceMs: this.#idleDebounceMs(),
        });
        if (!diff.requiresDrain) {
          this.#scheduleIdleApply(appVersion);
        } else {
          if (this.#hooks.activeOperations() === 0) {
            this.#scheduleIdleApply(appVersion);
          }
          this.#scheduleDrainFence(appVersion);
        }
        return;
      }
      this.#setState({ kind: "ready", version: appVersion, diff });
    } catch (error) {
      this.#ctx?.log.warn("release_orchestrator.stage_failed", {
        appVersion,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!isStale()) {
        this.#clearCandidateState(appVersion);
        this.#discardStagedCandidate(appVersion, "stage_read_failed");
      }
    }
  }

  #isAutoApplyEnabled(): boolean {
    if (!this.#ctx) return true;
    return isAutoInstallUpdatesWhenIdle(this.#ctx.config.get());
  }

  #idleDebounceMs(): number {
    const raw = this.#hooks.idleDebounceMs;
    return raw !== undefined && Number.isFinite(raw)
      ? Math.max(0, raw)
      : DEFAULT_IDLE_APPLY_DEBOUNCE_MS;
  }

  #clearIdleDebounceTimer(): void {
    clearTimeout(this.#idleDebounceTimer);
    this.#idleDebounceTimer = undefined;
  }

  #drainFenceAfterMs(): number {
    const raw = this.#hooks.drainFenceAfterMs;
    return raw !== undefined && Number.isFinite(raw)
      ? Math.max(0, raw)
      : DEFAULT_DRAIN_FENCE_AFTER_MS;
  }

  #clearDrainFenceTimer(): void {
    clearTimeout(this.#drainFenceTimer);
    this.#drainFenceTimer = undefined;
  }

  #clearCooldownTimer(): void {
    clearTimeout(this.#cooldownTimer);
    this.#cooldownTimer = undefined;
  }

  #armDrainFence(
    version: string,
    trigger: "manual" | "idle_window" | "wait_timeout",
  ): void {
    if (
      this.#shuttingDown ||
      !this.#hooks.enterUpdateDrain ||
      this.#drainFenceArmed
    ) {
      return;
    }
    if (this.#waitingSource === "auto" && this.#remainingCooldownMs() > 0) {
      return;
    }
    this.#clearDrainFenceTimer();
    this.#drainFenceArmed = true;
    this.#hooks.enterUpdateDrain("update_install");
    this.#ctx?.log.info("release_orchestrator.drain_fence_armed", {
      version,
      trigger,
    });
  }

  #releaseDrainFence(): void {
    this.#clearDrainFenceTimer();
    if (!this.#drainFenceArmed) return;
    this.#drainFenceArmed = false;
    this.#hooks.exitUpdateDrain?.();
    this.#ctx?.log.info("release_orchestrator.drain_fence_released");
  }

  #scheduleDrainFence(version: string): void {
    this.#clearDrainFenceTimer();
    if (
      this.#shuttingDown ||
      !this.#ctx ||
      !this.#hooks.enterUpdateDrain ||
      this.#drainFenceArmed ||
      this.#hooks.naturalIdleMode ||
      this.#state.kind !== "waiting" ||
      !this.#state.diff.requiresDrain
    ) {
      return;
    }
    const isManual = this.#waitingSource === "manual";
    const delayMs = isManual
      ? 0
      : Math.max(this.#drainFenceAfterMs(), this.#remainingCooldownMs());
    if (delayMs === 0) {
      return this.#armDrainFence(version, isManual ? "manual" : "wait_timeout");
    }
    this.#drainFenceTimer = setTimeout(() => {
      this.#drainFenceTimer = undefined;
      if (
        this.#shuttingDown ||
        !this.#ctx ||
        this.#state.kind !== "waiting" ||
        this.#state.version !== version ||
        !this.#state.diff.requiresDrain
      ) {
        return;
      }
      if (this.#waitingSource === "auto" && this.#remainingCooldownMs() > 0) {
        return this.#scheduleDrainFence(version);
      }
      this.#armDrainFence(version, "wait_timeout");
    }, delayMs);
    this.#drainFenceTimer.unref?.();
  }

  #scheduleIdleApply(version: string, delayOverrideMs?: number): void {
    this.#clearIdleDebounceTimer();
    if (this.#shuttingDown || !this.#ctx) return;
    const canArmDrain =
      !this.#hooks.naturalIdleMode &&
      delayOverrideMs === undefined &&
      this.#state.kind === "waiting" &&
      this.#state.diff.requiresDrain &&
      (this.#waitingSource === "manual" || this.#remainingCooldownMs() === 0);
    if (canArmDrain) this.#armDrainFence(version, "idle_window");
    const delayMs = delayOverrideMs ?? this.#idleDebounceMs();
    this.#idleDebounceTimer = setTimeout(() => {
      this.#idleDebounceTimer = undefined;
      void this.#tryFinishIdleApply(version);
    }, delayMs);
    this.#idleDebounceTimer.unref?.();
  }

  #revertAutoWaitToReady(waitingState: {
    readonly version: string;
    readonly diff: ReleaseDiff;
  }): void {
    this.#clearCooldownTimer();
    this.#clearIdleDebounceTimer();
    this.#releaseDrainFence();
    this.#waitingSource = undefined;
    this.#waitingUserInitiated = false;
    this.#setState({
      kind: "ready",
      version: waitingState.version,
      diff: waitingState.diff,
    });
  }

  #isWaitingFor(version: string): boolean {
    return (
      !this.#shuttingDown &&
      Boolean(this.#ctx) &&
      this.#state.kind === "waiting" &&
      this.#state.version === version
    );
  }

  async #tryFinishIdleApply(version: string): Promise<void> {
    if (!this.#isWaitingFor(version) || !this.#ctx) return;
    const sourceEpoch = this.#sourceEpoch;
    if (this.#hooks.isRollbackInProgress?.()) {
      this.#ctx.log.warn(
        "release_orchestrator.idle_apply_blocked_by_rollback",
        {
          version,
        },
      );
      return;
    }
    if (this.#state.kind !== "waiting") return;
    const waitingState = this.#state;
    if (this.#waitingSource === "auto" && !this.#isAutoApplyEnabled()) {
      this.#revertAutoWaitToReady(waitingState);
      return;
    }
    if (waitingState.diff.requiresDrain) {
      if (this.#hooks.activeOperations() > 0) return;
      if (this.#hooks.isVoiceIdle) {
        const voiceIdle = await Promise.resolve(this.#hooks.isVoiceIdle())
          .then(Boolean)
          .catch(() => false);
        if (
          sourceEpoch !== this.#sourceEpoch ||
          !this.#isWaitingFor(version) ||
          this.#state.kind !== "waiting"
        ) {
          return;
        }
        if (this.#waitingSource === "auto" && !this.#isAutoApplyEnabled()) {
          this.#revertAutoWaitToReady(this.#state);
          return;
        }
        if (this.#hooks.activeOperations() > 0) return;
        if (!voiceIdle) {
          this.#scheduleIdleApply(
            version,
            Math.max(this.#idleDebounceMs(), VOICE_RECHECK_MIN_MS),
          );
          return;
        }
      }
      const fence = await confirmNaturalIdleDrain(
        this.#hooks,
        () => sourceEpoch === this.#sourceEpoch && this.#isWaitingFor(version),
        () => this.#scheduleIdleApply(version),
      );
      if (!fence.proceed || sourceEpoch !== this.#sourceEpoch) return;
      if (fence.armedFence) this.#drainFenceArmed = true;
    }
    const userInitiated = this.#waitingUserInitiated;
    void this.applyStaged(
      userInitiated ? { userInitiated: true } : undefined,
    ).catch((err) => {
      if (!this.#applyingPromise && this.#state.kind !== "applying") {
        this.#releaseDrainFence();
      }
      this.#ctx?.log.warn("release_orchestrator.apply_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  cancelWait(): void {
    this.#clearCooldownTimer();
    if (this.#shuttingDown || this.#state.kind !== "waiting") return;
    this.#waitApplyEpoch += 1;
    if (
      this.#pendingApplyUpgrade &&
      !this.#pendingApplyUpgrade.force &&
      this.#pendingApplyUpgrade.startedInWait
    ) {
      this.#cancelPendingApplyUpgrade();
    }
    this.#autoApplyDismissedVersions.add(this.#state.version);
    this.#revertAutoWaitToReady(this.#state);
  }

  onAutoInstallPreferenceChanged(enabled: boolean): void {
    if (this.#shuttingDown || !this.#ctx) return;
    if (enabled) {
      this.#autoApplyDismissedVersions.clear();
      if (this.#state.kind === "ready") {
        const { version, diff } = this.#state;
        this.#waitingSource = "auto";
        this.#waitingUserInitiated = false;
        this.#setState({ kind: "waiting", version, diff });
        if (!diff.requiresDrain) {
          this.#scheduleIdleApply(version);
        } else {
          if (this.#hooks.activeOperations() === 0) {
            this.#scheduleIdleApply(version);
          }
          this.#scheduleDrainFence(version);
        }
      }
      return;
    }
    this.#autoWaitApplyEpoch += 1;
    if (this.#state.kind === "waiting" && this.#waitingSource === "auto") {
      this.#revertAutoWaitToReady(this.#state);
    }
  }

  #canRunPendingUpgrade(
    rejection: PrecheckRejectionReason | undefined,
    attempt: ActiveApplyAttempt,
    pending: PendingApplyUpgrade | undefined = this.#pendingApplyUpgrade,
  ): pending is PendingApplyUpgrade {
    if (!pending) return false;
    return canPendingUpgradeOvercome(rejection, attempt, pending, {
      shuttingDown: this.#shuttingDown,
      sourceEpoch: this.#sourceEpoch,
      waitApplyEpoch: this.#waitApplyEpoch,
      stagedVersion: this.#stagedVersion,
      stagedCandidateSeq: this.#stagedCandidateSeq,
      stagedCandidateFingerprint: this.#stagedCandidateFingerprint,
      hasManualRecovery: this.#hasInMemoryManualRecovery(),
      rollbackInProgress: Boolean(this.#hooks.isRollbackInProgress?.()),
    });
  }

  #createApplyAttempt(
    force: boolean,
    userInitiated: boolean,
    expectedFingerprint?: string,
  ): ActiveApplyAttempt {
    const startedInWait = !force && this.#state.kind === "waiting";
    const { promise, resolve } = createDeferred<boolean>();
    return {
      force,
      userInitiated,
      sourceEpoch: this.#sourceEpoch,
      waitApplyEpoch: this.#waitApplyEpoch,
      autoWaitApplyEpoch: this.#autoWaitApplyEpoch,
      startedInWait,
      startedInAutoWait:
        startedInWait && !userInitiated && this.#waitingSource === "auto",
      requestedVersion: this.#stagedVersion,
      requestedCandidateSeq: this.#stagedCandidateSeq,
      expectedFingerprint,
      enteredApplying: false,
      precheckRejection: undefined,
      resolvedVersion: undefined,
      promise,
      resolve,
    };
  }

  #joinInFlightApply(force: boolean, userInitiated: boolean): Promise<boolean> {
    const active = this.#activeApply;
    if (!active || active.enteredApplying) {
      return this.#applyingPromise!;
    }
    if (
      !isStrongerApplyRequest(
        active,
        { force, userInitiated },
        this.#waitApplyEpoch,
        this.#autoWaitApplyEpoch,
        {
          version: this.#stagedVersion,
          seq: this.#stagedCandidateSeq,
          fingerprint: this.#stagedCandidateFingerprint,
        },
      )
    ) {
      return active.promise;
    }
    const existing = this.#pendingApplyUpgrade;
    if (
      existing &&
      existing.sourceEpoch === this.#sourceEpoch &&
      existing.requestedVersion === this.#stagedVersion &&
      existing.requestedCandidateSeq === this.#stagedCandidateSeq &&
      existing.requestedFingerprint === this.#stagedCandidateFingerprint
    ) {
      if (force) {
        existing.force = true;
        existing.startedInWait = false;
      }
      if (userInitiated) {
        existing.userInitiated = true;
      }
      return existing.promise;
    }
    if (existing) {
      this.#cancelPendingApplyUpgrade();
    }
    const { promise, resolve } = createDeferred<boolean>();
    this.#pendingApplyUpgrade = {
      force,
      userInitiated,
      startedInWait: !force && this.#state.kind === "waiting",
      sourceEpoch: this.#sourceEpoch,
      waitApplyEpoch: this.#waitApplyEpoch,
      requestedVersion: this.#stagedVersion,
      requestedCandidateSeq: this.#stagedCandidateSeq,
      requestedFingerprint: this.#stagedCandidateFingerprint,
      promise,
      resolve,
    };
    return promise;
  }

  applyStaged(options?: ApplyRequestOptions): Promise<boolean> {
    if (this.#shuttingDown || !this.#ctx) {
      if (!this.#applyingPromise) this.#releaseDrainFence();
      return Promise.resolve(false);
    }
    if (this.#hasInMemoryManualRecovery()) {
      if (!this.#applyingPromise) this.#releaseDrainFence();
      this.#ctx.log.warn(
        "release_orchestrator.apply_blocked_by_manual_recovery",
        {
          state: this.#state.kind,
        },
      );
      const staged = this.#stagedVersion;
      if (staged) {
        this.#clearCandidateState(staged);
        this.#discardStagedCandidate(staged, "manual_recovery_required");
      }
      return Promise.resolve(false);
    }
    if (this.#hooks.isRollbackInProgress?.()) {
      if (!this.#applyingPromise) this.#releaseDrainFence();
      this.#ctx.log.warn("release_orchestrator.apply_blocked_by_rollback", {
        state: this.#state.kind,
      });
      return Promise.resolve(false);
    }
    const force = options?.force === true;
    const userInitiated = options?.userInitiated === true;
    if (this.#applyingPromise) {
      return this.#joinInFlightApply(force, userInitiated);
    }
    const initialAttempt = this.#createApplyAttempt(
      force,
      userInitiated,
      this.#stagedCandidateFingerprint,
    );
    let appliedVersion: string | undefined;
    let applySucceeded = false;
    let pendingFinalResolve:
      | { readonly resolve: (value: boolean) => void; readonly value: boolean }
      | undefined;
    const run = (async (): Promise<boolean> => {
      let currentAttempt: ActiveApplyAttempt | undefined = initialAttempt;
      while (currentAttempt) {
        this.#activeApply = currentAttempt;
        let succeeded: boolean;
        try {
          succeeded = await this.#applyStagedInternal(currentAttempt);
        } finally {
          if (this.#activeApply === currentAttempt) {
            this.#activeApply = undefined;
          }
        }
        if (succeeded) {
          appliedVersion = currentAttempt.resolvedVersion;
          applySucceeded = true;
        }
        const pending = this.#pendingApplyUpgrade;
        const shouldRetry =
          !succeeded &&
          !currentAttempt.enteredApplying &&
          this.#canRunPendingUpgrade(
            currentAttempt.precheckRejection,
            currentAttempt,
            pending,
          );
        if (shouldRetry && pending) {
          this.#pendingApplyUpgrade = undefined;
          currentAttempt.resolve(succeeded);
          if (this.#state.kind === "waiting" && pending.userInitiated) {
            this.#waitingSource = "manual";
            this.#waitingUserInitiated = true;
          }
          const nextAttempt = this.#createApplyAttempt(
            pending.force,
            pending.userInitiated,
            pending.requestedFingerprint,
          );
          currentAttempt = {
            ...nextAttempt,
            promise: pending.promise,
            resolve: pending.resolve,
          };
          continue;
        }
        if (pending) {
          this.#pendingApplyUpgrade = undefined;
          const sameCandidate =
            pending.sourceEpoch === this.#sourceEpoch &&
            (pending.requestedVersion === undefined ||
              pending.requestedVersion === currentAttempt.resolvedVersion) &&
            pending.requestedCandidateSeq ===
              currentAttempt.requestedCandidateSeq &&
            (pending.requestedFingerprint === undefined ||
              pending.requestedFingerprint ===
                currentAttempt.expectedFingerprint);
          pending.resolve(sameCandidate ? succeeded : false);
        }
        pendingFinalResolve = {
          resolve: currentAttempt.resolve,
          value: succeeded,
        };
        return succeeded;
      }
      return false;
    })().finally(() => {
      this.#activeApply = undefined;
      if (this.#applyingPromise === run) this.#applyingPromise = undefined;
      if (this.#pendingApplyUpgrade) {
        const leftover = this.#pendingApplyUpgrade;
        this.#pendingApplyUpgrade = undefined;
        leftover.resolve(false);
      }
      pendingFinalResolve?.resolve(pendingFinalResolve.value);
      const deferred = this.#deferredStagedVersion;
      this.#deferredStagedVersion = undefined;
      const suppressedSameApply =
        applySucceeded &&
        deferred !== undefined &&
        deferred.version === appliedVersion;
      if (!deferred || this.#shuttingDown) return;
      if (suppressedSameApply) {
        this.#discardStagedCandidate(deferred.version, "already_applied");
        return;
      }
      if (this.#hasInMemoryManualRecovery()) {
        this.#discardStagedCandidate(
          deferred.version,
          "manual_recovery_required",
        );
        return;
      }
      if (deferred.sourceEpoch !== this.#sourceEpoch) return;
      const promote = this.#promoteDeferredStagedVersion(deferred)
        .catch((err) => {
          this.#ctx?.log.warn("release_orchestrator.deferred_stage_failed", {
            appVersion: deferred.version,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (this.#deferredPromotePromise === promote) {
            this.#deferredPromotePromise = undefined;
          }
        });
      this.#deferredPromotePromise = promote;
    });
    this.#applyingPromise = run;
    return initialAttempt.promise;
  }

  async #promoteDeferredStagedVersion(deferred: {
    readonly version: string;
    readonly sourceEpoch: number;
  }): Promise<void> {
    const ctx = this.#ctx;
    const isStale = (): boolean =>
      this.#shuttingDown || deferred.sourceEpoch !== this.#sourceEpoch;
    if (!ctx || isStale()) {
      return;
    }
    try {
      const store = ctx.get<BundleStoreModule>("BundleStore");
      const initialManualRecovery =
        await this.#hasUnresolvedManualRecovery(store);
      if (isStale()) return;
      if (initialManualRecovery) {
        this.#clearCandidateState(deferred.version);
        this.#discardStagedCandidate(
          deferred.version,
          "manual_recovery_required",
        );
        return;
      }
      const eligibility = await evaluateReleaseCandidateEligibility(
        store,
        deferred.version,
      );
      if (isStale()) return;
      const postEligibilityManualRecovery =
        await this.#hasUnresolvedManualRecovery(store);
      if (isStale()) return;
      if (postEligibilityManualRecovery) {
        this.#clearCandidateState(deferred.version);
        this.#discardStagedCandidate(
          deferred.version,
          "manual_recovery_required",
        );
        return;
      }
      if (!eligibility.eligible) {
        this.#clearCandidateState(deferred.version);
        this.#discardStagedCandidate(
          deferred.version,
          eligibility.reason ?? "ineligible",
        );
        return;
      }
      if (isStale()) return;
      await this.onBundleStaged(deferred.version, deferred.sourceEpoch);
    } catch (error) {
      ctx.log.warn("release_orchestrator.deferred_stage_failed", {
        appVersion: deferred.version,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!isStale()) {
        this.#clearCandidateState(deferred.version);
        this.#discardStagedCandidate(deferred.version, "stage_read_failed");
      }
    }
  }

  async #applyStagedInternal(attempt: ActiveApplyAttempt): Promise<boolean> {
    const sourceEpoch = attempt.sourceEpoch;
    let delegatedToApplyVersion = false;
    try {
      if (this.#recoveryPromise) await this.#recoveryPromise;
      if (this.#activeRollback) await this.#activeRollback;
      if (this.#stagingPromise) await this.#stagingPromise;
      if (this.#shuttingDown || sourceEpoch !== this.#sourceEpoch) {
        return false;
      }
      const store = this.#ctx!.get<BundleStoreModule>("BundleStore");
      if (await this.#hasUnresolvedManualRecovery(store)) {
        if (!this.#shuttingDown && sourceEpoch === this.#sourceEpoch) {
          const staged = this.#stagedVersion;
          if (staged) {
            this.#clearCandidateState(staged);
            this.#discardStagedCandidate(staged, "manual_recovery_required");
          }
        }
        return false;
      }
      if (this.#shuttingDown || sourceEpoch !== this.#sourceEpoch) {
        return false;
      }
      if (this.#hooks.isLocalMode) {
        const localMode = await this.#hooks.isLocalMode();
        if (this.#shuttingDown || sourceEpoch !== this.#sourceEpoch) {
          return false;
        }
        if (!localMode) {
          const discardedVersion = this.#stagedVersion;
          this.#stagedVersion = undefined;
          this.#stagedCandidateSeq += 1;
          this.#stagedCandidateFingerprint = undefined;
          this.#deferredStagedVersion = undefined;
          if (this.#state.kind === "ready" || this.#state.kind === "waiting") {
            this.#setState({ kind: "idle" });
          }
          if (discardedVersion) {
            this.#discardStagedCandidate(discardedVersion, "not_local_mode");
          }
          return false;
        }
      }
      if (await this.#hasUnresolvedManualRecovery(store)) {
        if (!this.#shuttingDown && sourceEpoch === this.#sourceEpoch) {
          const staged = this.#stagedVersion;
          if (staged) {
            this.#clearCandidateState(staged);
            this.#discardStagedCandidate(staged, "manual_recovery_required");
          }
        }
        return false;
      }
      if (this.#shuttingDown || sourceEpoch !== this.#sourceEpoch) {
        return false;
      }
      const version = this.#stagedVersion;
      if (!version) return false;
      if (attempt.expectedFingerprint === undefined) {
        attempt.expectedFingerprint = this.#stagedCandidateFingerprint;
      }
      attempt.resolvedVersion = version;
      delegatedToApplyVersion = true;
      return await this.#applyVersion(version, attempt);
    } catch (error) {
      if (!delegatedToApplyVersion) {
        if (sourceEpoch === this.#sourceEpoch) {
          this.#releaseDrainFence();
        }
        const reason = error instanceof Error ? error.message : String(error);
        this.#ctx?.log.warn("release_orchestrator.pre_apply_failed", {
          error: reason,
        });
        if (!this.#shuttingDown && sourceEpoch === this.#sourceEpoch) {
          if (this.#state.kind === "waiting") {
            if (this.#state.diff.scope === "localmodels") {
              const version = this.#state.version;
              this.#clearCandidateState(version);
              this.#ctx?.bus.emit(
                "release.localmodels_failed",
                version,
                reason,
              );
            } else {
              this.#revertAutoWaitToReady(this.#state);
            }
          } else if (
            this.#state.kind === "ready" &&
            this.#state.diff.scope === "localmodels"
          ) {
            const version = this.#state.version;
            this.#clearCandidateState(version);
            this.#ctx?.bus.emit("release.localmodels_failed", version, reason);
          }
        }
        return false;
      }
      throw error;
    } finally {
      if (!delegatedToApplyVersion && sourceEpoch === this.#sourceEpoch) {
        this.#releaseDrainFence();
      }
    }
  }

  #cooldownMs(): number {
    const raw = this.#hooks.updateCooldownMs;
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
    const now = (this.#hooks.now ?? Date.now)();
    const elapsed = now - installedMs;
    if (elapsed < 0 || elapsed >= cooldownMs) return 0;
    return cooldownMs - elapsed;
  }

  #deferUntilCooldown(
    version: string,
    diff: ReleaseDiff,
    delayMs: number,
  ): void {
    this.#clearCooldownTimer();
    const sourceEpoch = this.#sourceEpoch;
    this.#setState({ kind: "waiting", version, diff });
    this.#cooldownTimer = setTimeout(() => {
      this.#cooldownTimer = undefined;
      if (
        this.#shuttingDown ||
        sourceEpoch !== this.#sourceEpoch ||
        this.#state.kind !== "waiting" ||
        this.#state.version !== version
      ) {
        return;
      }
      if (this.#waitingSource === "auto" && !this.#isAutoApplyEnabled()) {
        this.#clearIdleDebounceTimer();
        this.#waitingSource = undefined;
        this.#waitingUserInitiated = false;
        this.#setState({
          kind: "ready",
          version: this.#state.version,
          diff: this.#state.diff,
        });
        return;
      }
      const userInitiated = this.#waitingUserInitiated;
      void this.applyStaged(
        userInitiated ? { userInitiated: true } : undefined,
      ).catch((err) => {
        this.#ctx?.log.warn("release_orchestrator.apply_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, delayMs);
    this.#cooldownTimer.unref?.();
  }

  async #applyVersion(
    version: string,
    attempt: ActiveApplyAttempt,
  ): Promise<boolean> {
    const {
      force,
      userInitiated,
      sourceEpoch,
      waitApplyEpoch,
      autoWaitApplyEpoch,
      startedInWait,
      startedInAutoWait,
      expectedFingerprint,
    } = attempt;
    const ctx = this.#ctx!;
    const store = ctx.get<BundleStoreModule>("BundleStore");
    const watchdog = ctx.get<HealthWatchdogModule>("HealthWatchdog");
    this.#clearIdleDebounceTimer();

    const isWaitingCancelledOrDisabled = (): boolean => {
      let cancelled = false;
      if (startedInWait && waitApplyEpoch !== this.#waitApplyEpoch) {
        cancelled = true;
      } else if (startedInAutoWait) {
        if (
          autoWaitApplyEpoch !== this.#autoWaitApplyEpoch ||
          this.#autoApplyDismissedVersions.has(version)
        ) {
          cancelled = true;
        } else if (!this.#isAutoApplyEnabled()) {
          if (
            this.#state.kind === "waiting" &&
            this.#state.version === version
          ) {
            this.#revertAutoWaitToReady(this.#state);
          }
          cancelled = true;
        } else if (
          this.#state.kind !== "waiting" ||
          this.#state.version !== version
        ) {
          cancelled = true;
        }
      }
      if (cancelled) {
        attempt.precheckRejection = "wait_cancelled";
      }
      return cancelled;
    };

    const hasCandidateChanged = (release: LocalReleaseDescriptor): boolean => {
      if (expectedFingerprint === undefined) return false;
      if (candidateDescriptorFingerprint(release) !== expectedFingerprint) {
        return true;
      }
      return (
        this.#stagedVersion === version &&
        this.#stagedCandidateFingerprint !== undefined &&
        this.#stagedCandidateFingerprint !== expectedFingerprint
      );
    };

    const abortForChangedCandidate = (
      release: LocalReleaseDescriptor,
      freshDiff: ReleaseDiff,
    ): false => {
      attempt.precheckRejection = "candidate_changed";
      const latestFingerprint = candidateDescriptorFingerprint(release);
      if (
        this.#stagedVersion === version &&
        this.#stagedCandidateFingerprint !== latestFingerprint
      ) {
        this.#stagedCandidateSeq += 1;
        this.#stagedCandidateFingerprint = latestFingerprint;
      }
      const pending = this.#pendingApplyUpgrade;
      if (
        pending &&
        (pending.requestedVersion !== version ||
          pending.requestedCandidateSeq !== this.#stagedCandidateSeq ||
          pending.requestedFingerprint !== latestFingerprint)
      ) {
        this.#cancelPendingApplyUpgrade();
      }
      if (!this.#canRunPendingUpgrade("candidate_changed", attempt)) {
        if (
          !this.#shuttingDown &&
          sourceEpoch === this.#sourceEpoch &&
          (this.#state.kind === "waiting" || this.#state.kind === "ready") &&
          this.#state.version === version
        ) {
          this.#revertAutoWaitToReady({ version, diff: freshDiff });
        } else if (sourceEpoch === this.#sourceEpoch) {
          this.#releaseDrainFence();
        }
      }
      return false;
    };

    let current: LocalReleaseDescriptor | undefined;
    let activeRelease: LocalReleaseDescriptor | undefined;
    let activeDiff: ReleaseDiff | undefined;
    let releaseApplying: (() => void) | undefined;
    let enteredApplying = false;
    let keepWaitingState = false;
    let delegatedLocalmodels = false;

    try {
      if (this.#hasInMemoryManualRecovery()) {
        if (!this.#shuttingDown && sourceEpoch === this.#sourceEpoch) {
          this.#clearCandidateState(version);
          this.#discardStagedCandidate(version, "manual_recovery_required");
        }
        return false;
      }
      if (
        this.#shuttingDown ||
        sourceEpoch !== this.#sourceEpoch ||
        isWaitingCancelledOrDisabled()
      ) {
        return false;
      }

      const next = await store.readRelease(version);
      if (
        this.#shuttingDown ||
        sourceEpoch !== this.#sourceEpoch ||
        isWaitingCancelledOrDisabled()
      ) {
        return false;
      }
      if (!next) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(version, "missing_descriptor");
        return false;
      }
      const [currentDesc, initialEligibility, initialManualRecovery] =
        await Promise.all([
          store.currentRelease(),
          evaluateReleaseCandidateEligibility(store, version),
          this.#hasUnresolvedManualRecovery(store),
        ]);
      current = currentDesc;
      if (
        this.#shuttingDown ||
        sourceEpoch !== this.#sourceEpoch ||
        isWaitingCancelledOrDisabled()
      ) {
        return false;
      }
      if (initialManualRecovery) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(version, "manual_recovery_required");
        return false;
      }
      if (!initialEligibility.eligible) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(
          version,
          initialEligibility.reason ?? "ineligible",
        );
        return false;
      }
      const diff = diffReleaseModules(current, next);
      if (hasCandidateChanged(next)) {
        return abortForChangedCandidate(next, diff);
      }

      if (diff.scope === "localmodels") {
        this.#releaseDrainFence();
        return await this.#applyPureLocalmodelsRelease(
          store,
          next,
          sourceEpoch,
          () => {
            delegatedLocalmodels = true;
            attempt.enteredApplying = true;
          },
        );
      }

      if (diff.requiresDrain) {
        const remainingCooldownMs = this.#remainingCooldownMs();
        if (remainingCooldownMs > 0) {
          const last = ctx.config.get().lastUpdateInstall;
          if (force && userInitiated) {
            ctx.log.info("release_orchestrator.cooldown_bypassed_by_user", {
              version,
              ...(last ? { last_version: last.version } : {}),
              remaining_ms: remainingCooldownMs,
            });
          } else if (force || !userInitiated) {
            if (
              this.#shuttingDown ||
              sourceEpoch !== this.#sourceEpoch ||
              isWaitingCancelledOrDisabled()
            ) {
              return false;
            }
            attempt.precheckRejection = "cooldown";
            if (this.#canRunPendingUpgrade("cooldown", attempt)) {
              keepWaitingState = true;
              return false;
            }
            ctx.log.info("release_orchestrator.apply_deferred_cooldown", {
              version,
              ...(last ? { last_version: last.version } : {}),
              remaining_ms: remainingCooldownMs,
              cooldown_ms: this.#cooldownMs(),
              forced: force,
            });
            this.#releaseDrainFence();
            this.#deferUntilCooldown(version, diff, remainingCooldownMs);
            keepWaitingState = true;
            return false;
          }
        }
        const voiceIdle = this.#hooks.isVoiceIdle
          ? await Promise.resolve(this.#hooks.isVoiceIdle())
              .then(Boolean)
              .catch(() => false)
          : true;
        const activeOps = this.#hooks.activeOperations();
        const busy = activeOps > 0 || !voiceIdle;
        if (
          this.#shuttingDown ||
          sourceEpoch !== this.#sourceEpoch ||
          isWaitingCancelledOrDisabled()
        ) {
          return false;
        }
        if (busy) {
          if (!force) {
            attempt.precheckRejection = "busy";
            if (this.#canRunPendingUpgrade("busy", attempt)) {
              keepWaitingState = true;
              return false;
            }
            this.#clearCooldownTimer();
            this.#releaseDrainFence();
            if (userInitiated) {
              this.#waitingSource = "manual";
              this.#waitingUserInitiated = true;
            } else {
              this.#waitingSource ??= "manual";
            }
            this.#setState({ kind: "waiting", version, diff });
            this.#scheduleDrainFence(version);
            if (activeOps === 0 && !voiceIdle) {
              this.#scheduleIdleApply(
                version,
                Math.max(this.#idleDebounceMs(), VOICE_RECHECK_MIN_MS),
              );
            }
            keepWaitingState = true;
            return false;
          }
          if (this.#hooks.stopActiveOperations) {
            ctx.log.info("release_orchestrator.stopping_operations_for_force", {
              version,
              reason: "update_install",
            });
            await this.#hooks.stopActiveOperations().catch((error) => {
              ctx.log.warn("release_orchestrator.stop_operations_failed", {
                error: String(error),
              });
            });
            if (this.#shuttingDown || sourceEpoch !== this.#sourceEpoch) {
              return false;
            }
          }
        }
      }
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
      if (
        this.#shuttingDown ||
        sourceEpoch !== this.#sourceEpoch ||
        isWaitingCancelledOrDisabled()
      ) {
        return false;
      }
      if (this.#hooks.isRollbackInProgress?.()) {
        ctx.log.warn("release_orchestrator.apply_blocked_by_rollback", {
          version,
        });
        return false;
      }
      const [preApplyEligibility, manualRecoveryPending] = await Promise.all([
        evaluateReleaseCandidateEligibility(store, version),
        this.#hasUnresolvedManualRecovery(store),
      ]);
      if (
        this.#shuttingDown ||
        sourceEpoch !== this.#sourceEpoch ||
        isWaitingCancelledOrDisabled()
      ) {
        return false;
      }
      if (manualRecoveryPending) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(version, "manual_recovery_required");
        return false;
      }
      if (!preApplyEligibility.eligible) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(
          version,
          preApplyEligibility.reason ?? "ineligible",
        );
        return false;
      }

      const acquired = await store.acquireApplyingVersion(version);
      releaseApplying = acquired.releaseApplying;
      if (
        this.#shuttingDown ||
        sourceEpoch !== this.#sourceEpoch ||
        isWaitingCancelledOrDisabled()
      ) {
        return false;
      }
      if (this.#hasInMemoryManualRecovery()) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(version, "manual_recovery_required");
        return false;
      }
      if (!acquired.release) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(version, "missing_descriptor");
        return false;
      }

      activeRelease = acquired.release;
      activeDiff = diffReleaseModules(current, activeRelease);
      if (hasCandidateChanged(activeRelease)) {
        return abortForChangedCandidate(activeRelease, activeDiff);
      }
      if (activeDiff.scope === "localmodels") {
        const handoff = {
          release: activeRelease,
          releaseApplying,
        };
        releaseApplying = undefined;
        this.#releaseDrainFence();
        return await this.#applyPureLocalmodelsRelease(
          store,
          activeRelease,
          sourceEpoch,
          () => {
            delegatedLocalmodels = true;
            attempt.enteredApplying = true;
          },
          handoff,
        );
      }

      if (!force && activeDiff.requiresDrain) {
        const finalVoiceIdle = this.#hooks.isVoiceIdle
          ? await Promise.resolve(this.#hooks.isVoiceIdle())
              .then(Boolean)
              .catch(() => false)
          : true;
        if (
          this.#shuttingDown ||
          sourceEpoch !== this.#sourceEpoch ||
          isWaitingCancelledOrDisabled()
        ) {
          return false;
        }
        if (this.#hasInMemoryManualRecovery()) {
          this.#clearCandidateState(version);
          this.#discardStagedCandidate(version, "manual_recovery_required");
          return false;
        }
        const finalActiveOps = this.#hooks.activeOperations();
        if (finalActiveOps > 0 || !finalVoiceIdle) {
          attempt.precheckRejection = "busy";
          if (this.#canRunPendingUpgrade("busy", attempt)) {
            keepWaitingState = true;
            return false;
          }
          this.#clearCooldownTimer();
          this.#releaseDrainFence();
          if (userInitiated) {
            this.#waitingSource = "manual";
            this.#waitingUserInitiated = true;
          } else {
            this.#waitingSource ??= "manual";
          }
          this.#setState({ kind: "waiting", version, diff: activeDiff });
          this.#scheduleDrainFence(version);
          if (finalActiveOps === 0 && !finalVoiceIdle) {
            this.#scheduleIdleApply(
              version,
              Math.max(this.#idleDebounceMs(), VOICE_RECHECK_MIN_MS),
            );
          }
          keepWaitingState = true;
          return false;
        }
      }

      this.#waitingSource = undefined;
      this.#waitingUserInitiated = false;
      this.#autoApplyDismissedVersions.delete(version);
      enteredApplying = true;
      attempt.enteredApplying = true;
      this.#setState({ kind: "applying", version, diff: activeDiff });
    } catch (error) {
      if (!enteredApplying && !delegatedLocalmodels) {
        if (sourceEpoch === this.#sourceEpoch) {
          this.#releaseDrainFence();
        }
        const reason = error instanceof Error ? error.message : String(error);
        ctx.log.warn("release_orchestrator.pre_apply_failed", {
          appVersion: version,
          reason,
        });
        if (!this.#shuttingDown && sourceEpoch === this.#sourceEpoch) {
          if (
            this.#state.kind === "waiting" &&
            this.#state.version === version
          ) {
            if (this.#state.diff.scope === "localmodels") {
              this.#clearCandidateState(version);
              ctx.bus.emit("release.localmodels_failed", version, reason);
            } else {
              this.#revertAutoWaitToReady(this.#state);
            }
          } else if (
            this.#state.kind === "ready" &&
            this.#state.version === version &&
            this.#state.diff.scope === "localmodels"
          ) {
            this.#clearCandidateState(version);
            ctx.bus.emit("release.localmodels_failed", version, reason);
          }
        }
        return false;
      }
      throw error;
    } finally {
      if (!enteredApplying) {
        releaseApplying?.();
        const handedOffToPendingUpgrade =
          attempt.precheckRejection !== undefined &&
          this.#canRunPendingUpgrade(attempt.precheckRejection, attempt);
        const candidateChangedHandled =
          attempt.precheckRejection === "candidate_changed";
        if (
          !keepWaitingState &&
          !handedOffToPendingUpgrade &&
          !candidateChangedHandled &&
          !delegatedLocalmodels &&
          sourceEpoch === this.#sourceEpoch
        ) {
          this.#releaseDrainFence();
        }
      }
    }

    // Cancel any active post-commit observation window from the prior release
    // before stopping or switching services, so its 15s probes cannot race this
    // transition and roll back a healthy previous release mid-switch.
    watchdog.stopObservation();
    ctx.bus.emit("release.switching", version);
    this.#hooks.onProgress?.({
      stage: "preparing",
      percent: 10,
      tone: "normal",
      version,
    });

    const requiresWriteFence =
      !activeRelease.compat.rollbackSafe && activeDiff.scope === "backend";
    let dbBackupFile: string | undefined;
    let switchStarted = false;
    let stoppedBeforeBackup = false;
    let writeFenceEnabled = false;
    let failedServices: readonly string[] | undefined;
    let capturedServiceLogTails: Readonly<Record<string, string>> | undefined;
    let releaseRecoveryGuard: (() => void) | void = undefined;
    try {
      releaseRecoveryGuard = await this.#hooks.suspendAutoRecovery?.(
        `apply:${version}`,
      );
      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down before release switch",
        });
        return false;
      }
      if (await this.#hasUnresolvedManualRecovery(store)) {
        throw new Error(
          `Manual recovery required before switching to ${version}`,
        );
      }
      if (requiresWriteFence) {
        this.#hooks.onProgress?.({
          stage: "stopping",
          percent: 20,
          tone: "normal",
          version,
        });
        if (this.#hooks.stopServicesBeforeBackup) {
          await this.#hooks.stopServicesBeforeBackup([
            "teamhub",
            "node-services",
          ]);
          stoppedBeforeBackup = true;
        }
        if (this.#shuttingDown) {
          await this.#handleShutdownAbort(store, {
            version,
            requiresWriteFence,
            switchStarted,
            writeFenceEnabled,
            dbBackupFile,
            reason: "Application shutting down before database backup",
          });
          return false;
        }
        if (this.#hooks.backupDatabase) {
          dbBackupFile = await this.#hooks.backupDatabase(
            version,
            this.#shutdownController.signal,
          );
        }
        if (this.#shuttingDown) {
          await this.#handleShutdownAbort(store, {
            version,
            requiresWriteFence,
            switchStarted,
            writeFenceEnabled,
            dbBackupFile,
            reason: "Application shutting down after database backup",
          });
          return false;
        }
        await store.enableUpgradeWriteFence(version);
        writeFenceEnabled = true;
      }

      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down before beginPending",
        });
        return false;
      }
      await store.beginPending({
        appVersion: version,
        releaseFile: `releases/${version}/release.json`,
        updatedAt: new Date().toISOString(),
        ...(dbBackupFile ? { dbBackupFile } : {}),
      });
      switchStarted = true;

      if (!requiresWriteFence) {
        this.#hooks.onProgress?.({
          stage: "stopping",
          percent: 25,
          tone: "normal",
          version,
        });
      }
      this.#hooks.onProgress?.({
        stage: "switching",
        percent: 45,
        tone: "normal",
        version,
      });
      await this.#hooks.restartServices(
        activeRelease,
        activeDiff.changedModules,
      );
      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down during release switch",
        });
        return false;
      }

      this.#hooks.onProgress?.({
        stage: "verifying",
        percent: 75,
        tone: "normal",
        version,
      });
      const probes = this.#hooks.buildHealthProbes(
        activeRelease,
        activeDiff.changedModules,
      );
      const health = await watchdog.waitForHealthy(probes, {
        timeoutMs: this.#hooks.healthGateTimeoutMs,
        intervalMs: this.#hooks.healthGateIntervalMs,
        signal: this.#shutdownController.signal,
      });
      if (health.aborted || this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason: "Application shutting down during health verification",
        });
        return false;
      }
      if (!health.ok) {
        failedServices = this.#resolveFailedServices(
          health.failedProbes,
          activeDiff.changedModules,
        );
        capturedServiceLogTails = await this.#captureServiceLogTails(
          version,
          health.failedProbes,
        );
        ctx.log.warn("release_orchestrator.health_probe_failed", {
          appVersion: version,
          failedProbes: health.failedProbes,
          ...(capturedServiceLogTails
            ? { serviceLogTails: capturedServiceLogTails }
            : {}),
        });
        throw new Error(
          `Health probes failed: ${health.failedProbes.join(", ")}`,
        );
      }

      await store.commitPending();
      if (activeDiff.requiresDrain) {
        const installedAt = new Date(
          (this.#hooks.now ?? Date.now)(),
        ).toISOString();
        ctx.config.update({
          lastUpdateInstall: {
            version,
            installedAt,
            forced: force,
            recoveredAt: installedAt,
          },
        });
      }
      if (writeFenceEnabled) {
        await store.clearUpgradeWriteFence();
        writeFenceEnabled = false;
      }
      this.#stagedVersion = undefined;
      this.#stagedCandidateSeq += 1;
      this.#stagedCandidateFingerprint = undefined;
      this.#rollbackNotice = undefined;
      this.#completedUpdate = {
        version,
        ...(current?.appVersion ? { fromVersion: current.appVersion } : {}),
      };
      this.#state = { kind: "idle" };
      ctx.log.info("release_orchestrator.committed", {
        appVersion: version,
        changedModules: activeDiff.changedModules,
      });
      ctx.bus.emit("release.committed", version);
      ctx.bus.emit("update.changed", "idle");

      if (this.#shuttingDown) {
        return true;
      }

      this.#hooks.onProgress?.({
        stage: "complete",
        percent: 100,
        tone: "normal",
        version,
      });
      const completePauseMs = this.#hooks.completePauseMs ?? 350;
      if (completePauseMs > 0) {
        await delay(completePauseMs, undefined, {
          signal: this.#shutdownController.signal,
        }).catch(() => undefined);
      }
      if (this.#shuttingDown) {
        return true;
      }
      await this.#hooks.onComplete?.(activeRelease);

      // Post-commit 2-minute crash observation window for backend restarts.
      if (
        !this.#shuttingDown &&
        activeDiff.requiresDrain &&
        (current || this.#hooks.restoreBaselineServices)
      ) {
        const observedRelease = activeRelease;
        const observedDiff = activeDiff;
        watchdog.startObservation({
          appVersion: version,
          windowMs: this.#hooks.observationWindowMs,
          maxCrashes: this.#hooks.observationMaxCrashes,
          ...(this.#hooks.observationPollIntervalMs !== undefined
            ? { pollIntervalMs: this.#hooks.observationPollIntervalMs }
            : {}),
          probes: this.#hooks.buildHealthProbes(
            observedRelease,
            observedDiff.changedModules,
          ),
          onRollback: async (reason, crashedServices) => {
            const services = this.#resolveFailedServices(
              crashedServices ?? [],
              observedDiff.changedModules,
            );
            const tails = await this.#captureServiceLogTails(version, services);
            await this.#performRollback(
              version,
              current,
              observedDiff.changedModules,
              "crash-watchdog",
              reason,
              dbBackupFile,
              observedRelease.compat.rollbackSafe,
              services,
              tails,
              false,
            );
          },
        });
      }

      if (
        !this.#shuttingDown &&
        activeDiff.localmodelsChanged &&
        this.#hooks.applyLocalmodels
      ) {
        const postCommit = this.#applyLocalmodelsAfterAppCommit(
          store,
          current,
          activeRelease,
        ).finally(() => {
          if (this.#localmodelsPostCommitPromise === postCommit) {
            this.#localmodelsPostCommitPromise = undefined;
          }
        });
        this.#localmodelsPostCommitPromise = postCommit;
      }

      // Async GC in background after a healthy commit.
      this.#releaseDrainFence();
      void store.gc().catch(() => undefined);
      return true;
    } catch (error) {
      this.#releaseDrainFence();
      const reason = error instanceof Error ? error.message : String(error);
      if (this.#shuttingDown) {
        await this.#handleShutdownAbort(store, {
          version,
          requiresWriteFence,
          switchStarted,
          writeFenceEnabled,
          dbBackupFile,
          reason,
        });
        return false;
      }
      if (!switchStarted) {
        ctx.log.warn("release_orchestrator.preflight_aborted", {
          appVersion: version,
          reason,
        });
        if (writeFenceEnabled) {
          await store.clearUpgradeWriteFence().catch(() => undefined);
        }
        if (stoppedBeforeBackup) {
          if (current) {
            await this.#hooks
              .restartServices(current, ["backend"])
              .catch((restoreErr) => {
                ctx.log.warn(
                  "release_orchestrator.preflight_restore_services_failed",
                  {
                    appVersion: version,
                    targetVersion: current.appVersion,
                    error:
                      restoreErr instanceof Error
                        ? restoreErr.message
                        : String(restoreErr),
                  },
                );
              });
          } else if (this.#hooks.restoreBaselineServices) {
            await this.#hooks
              .restoreBaselineServices(["backend"])
              .catch((restoreErr) => {
                ctx.log.warn(
                  "release_orchestrator.preflight_restore_baseline_failed",
                  {
                    appVersion: version,
                    error:
                      restoreErr instanceof Error
                        ? restoreErr.message
                        : String(restoreErr),
                  },
                );
              });
          }
        }
        if (sourceEpoch === this.#sourceEpoch) {
          this.#autoApplyDismissedVersions.add(version);
          this.#setState({ kind: "ready", version, diff: activeDiff });
        } else {
          this.#clearStagedVersion(version);
          if (this.#state.kind !== "idle") {
            this.#setState({ kind: "idle" });
          }
        }
        await this.#hooks.onAbort?.(version, reason);
        return false;
      }
      const services =
        failedServices ??
        this.#resolveFailedServices([], activeDiff.changedModules);
      const tails =
        capturedServiceLogTails ??
        (await this.#captureServiceLogTails(version, services));
      await this.#performRollback(
        version,
        current,
        activeDiff.changedModules,
        "healthcheck",
        reason,
        dbBackupFile,
        activeRelease.compat.rollbackSafe,
        services,
        tails,
        writeFenceEnabled,
      );
      return false;
    } finally {
      releaseApplying?.();
      releaseRecoveryGuard?.();
    }
  }

  async #clearLocalmodelsPendingIfSafe(
    store: BundleStoreModule,
    version: string,
  ): Promise<void> {
    const pending = await store.readPending().catch(() => undefined);
    if (
      pending &&
      pending.appVersion === version &&
      !pending.dbBackupFile &&
      !existsSync(store.upgradeWriteFencePath)
    ) {
      await store.clearPending().catch(() => undefined);
    }
  }

  #applyPureLocalmodelsRelease(
    store: BundleStoreModule,
    next: LocalReleaseDescriptor,
    sourceEpoch: number,
    onEnteredApplying: () => void,
    preAcquired?: {
      readonly release: LocalReleaseDescriptor;
      readonly releaseApplying: () => void;
    },
  ): Promise<boolean> {
    const run = this.#applyPureLocalmodelsReleaseInner(
      store,
      next,
      sourceEpoch,
      onEnteredApplying,
      preAcquired,
    );
    const tracked = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.#pureLocalmodelsApplyingPromise === tracked) {
          this.#pureLocalmodelsApplyingPromise = undefined;
        }
      });
    this.#pureLocalmodelsApplyingPromise = tracked;
    return run;
  }

  async #applyPureLocalmodelsReleaseInner(
    store: BundleStoreModule,
    next: LocalReleaseDescriptor,
    sourceEpoch: number,
    onEnteredApplying: () => void,
    preAcquired?: {
      readonly release: LocalReleaseDescriptor;
      readonly releaseApplying: () => void;
    },
  ): Promise<boolean> {
    const ctx = this.#ctx!;
    const version = next.appVersion;
    const isStale = (): boolean =>
      this.#shuttingDown || sourceEpoch !== this.#sourceEpoch;

    let releaseApplying: (() => void) | undefined =
      preAcquired?.releaseApplying;
    let enteredApplying = false;
    let preRpcAbort: AbortController | undefined;

    try {
      if (isStale()) return false;

      if (!this.#hooks.applyLocalmodels) {
        onEnteredApplying();
        enteredApplying = true;
        ctx.log.warn("release_orchestrator.localmodels_hook_missing", {
          appVersion: version,
        });
        this.#clearStagedVersion();
        this.#setState({ kind: "idle" });
        ctx.bus.emit(
          "release.localmodels_failed",
          version,
          "localmodels_hook_missing",
        );
        return false;
      }

      const preRecovery = await this.#hasUnresolvedManualRecovery(store);
      if (isStale()) return false;
      if (preRecovery) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(version, "manual_recovery_required");
        return false;
      }

      let activeRelease = preAcquired?.release;
      if (!activeRelease) {
        const acquired = await store.acquireApplyingVersion(version);
        releaseApplying = acquired.releaseApplying;
        if (isStale()) return false;
        if (!acquired.release) {
          this.#clearCandidateState(version);
          this.#discardStagedCandidate(version, "missing_descriptor");
          return false;
        }
        activeRelease = acquired.release;
      }

      // Re-read current release and re-diff under the version lock so a
      // same-version descriptor rewrite cannot bypass backend/web restarts.
      const [latestCurrent, lockedManualRecovery] = await Promise.all([
        store.currentRelease(),
        this.#hasUnresolvedManualRecovery(store),
      ]);
      if (isStale()) return false;
      if (lockedManualRecovery) {
        this.#clearCandidateState(version);
        this.#discardStagedCandidate(version, "manual_recovery_required");
        return false;
      }
      const freshDiff = diffReleaseModules(latestCurrent, activeRelease);
      const freshHasChanges =
        freshDiff.changedModules.length > 0 ||
        freshDiff.nodeDepsChanged ||
        Boolean(freshDiff.localmodelsChanged);
      if (
        freshDiff.scope !== "localmodels" ||
        !freshDiff.localmodelsChanged ||
        !freshHasChanges
      ) {
        ctx.log.warn("release_orchestrator.localmodels_scope_changed", {
          appVersion: version,
          freshScope: freshDiff.scope,
          freshHasChanges,
        });
        if (!freshHasChanges) {
          this.#clearCandidateState(version);
          this.#discardStagedCandidate(version, "no_changes");
        } else if (this.#stagedVersion === version) {
          this.#stagedCandidateSeq += 1;
          this.#stagedCandidateFingerprint =
            candidateDescriptorFingerprint(activeRelease);
          if (this.#state.kind === "waiting") {
            this.#revertAutoWaitToReady({ version, diff: freshDiff });
          } else {
            this.#setState({ kind: "ready", version, diff: freshDiff });
          }
        }
        return false;
      }

      const lmEntry = activeRelease.modules.localmodels;
      const lmVersion = lmEntry?.version ?? version;
      const lmSha = lmEntry?.sha256 ?? "";

      if (isStale()) return false;

      onEnteredApplying();
      enteredApplying = true;
      this.#setState({ kind: "applying", version, diff: freshDiff });
      preRpcAbort = new AbortController();
      this.#localmodelsPreRpcAbort = preRpcAbort;
      let outcome: LocalmodelsApplyOutcome;
      let pendingWritten = false;
      try {
        outcome = await this.#hooks.applyLocalmodels(activeRelease, {
          shouldCancel: isStale,
          signal: preRpcAbort.signal,
        });
      } catch (error) {
        outcome = {
          ok: false,
          errorCode: "apply_exception",
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (this.#localmodelsPreRpcAbort === preRpcAbort) {
          this.#localmodelsPreRpcAbort = undefined;
        }
      }

      if (!outcome.ok) {
        if (isStale()) {
          return false;
        }
        const reason =
          outcome.error ?? outcome.errorCode ?? "localmodels swap failed";
        ctx.log.warn("release_orchestrator.localmodels_hot_swap_failed", {
          appVersion: version,
          localmodelsVersion: lmVersion,
          errorCode: outcome.errorCode,
          rolledBack: Boolean(outcome.rolledBack),
          error: reason,
        });
        if (
          lmSha &&
          !outcome.canceled &&
          !isNonPenalizedLocalmodelsError(outcome.errorCode)
        ) {
          await store
            .recordLocalmodelsFailure({
              version: lmVersion,
              sha256: lmSha,
              reason,
              permanent: isPermanentLocalmodelsError(outcome.errorCode),
            })
            .catch(() => undefined);
        }
        if (isStale()) return false;
        this.#clearStagedVersion();
        this.#setState({ kind: "idle" });
        ctx.bus.emit("release.localmodels_failed", version, reason);
        return false;
      }

      // Once the daemon hot-swap RPC mutates the live runtime (`noOp !== true`),
      // commit `current.json` even across a source switch so disk state stays
      // aligned with the running kit while still honoring shutdown and manual
      // recovery guards.
      const liveMutated = outcome.noOp !== true;
      const shouldAbortCommit = (): boolean =>
        liveMutated ? this.#shuttingDown : isStale();

      if (shouldAbortCommit()) {
        return false;
      }

      if (lmSha) {
        await store
          .clearLocalmodelsFailure(lmVersion, lmSha)
          .catch(() => undefined);
      }
      if (shouldAbortCommit()) return false;

      try {
        const postApplyManualRecovery =
          await this.#hasUnresolvedManualRecovery(store);
        if (shouldAbortCommit()) return false;
        if (postApplyManualRecovery) {
          if (!isStale()) {
            this.#clearCandidateState(version);
            this.#discardStagedCandidate(version, "manual_recovery_required");
          }
          return false;
        }

        await store.beginPending({
          appVersion: version,
          releaseFile: `releases/${version}/release.json`,
          updatedAt: new Date().toISOString(),
        });
        pendingWritten = true;
        if (shouldAbortCommit()) {
          await this.#clearLocalmodelsPendingIfSafe(store, version);
          pendingWritten = false;
          return false;
        }
        await store.commitPending();
        pendingWritten = false;
      } catch (commitError) {
        const reason =
          commitError instanceof Error
            ? commitError.message
            : String(commitError);
        ctx.log.warn("release_orchestrator.localmodels_commit_failed", {
          appVersion: version,
          localmodelsVersion: outcome.version ?? lmVersion,
          pendingWritten,
          error: reason,
        });
        if (pendingWritten) {
          await this.#clearLocalmodelsPendingIfSafe(store, version);
        }
        if (!isStale()) {
          this.#clearStagedVersion();
          this.#setState({ kind: "idle" });
          ctx.bus.emit("release.localmodels_failed", version, reason);
        }
        return false;
      }

      const sourceSwitched = sourceEpoch !== this.#sourceEpoch;
      this.#clearStagedVersion(version);
      if (!sourceSwitched) {
        this.#rollbackNotice = undefined;
      }
      if (this.#state.kind === "applying" && this.#state.version === version) {
        this.#state = { kind: "idle" };
      }
      ctx.log.info("release_orchestrator.localmodels_committed", {
        appVersion: version,
        localmodelsVersion: outcome.version ?? lmVersion,
        previousAppVersion: latestCurrent?.appVersion,
        noOp: Boolean(outcome.noOp),
        ...(sourceSwitched ? { reconciledAfterSourceSwitch: true } : {}),
      });
      ctx.bus.emit("release.committed", version);
      if (!sourceSwitched) {
        ctx.bus.emit("update.changed", "idle");
      }
      void store.gc().catch(() => undefined);
      return true;
    } finally {
      if (preRpcAbort && this.#localmodelsPreRpcAbort === preRpcAbort) {
        this.#localmodelsPreRpcAbort = undefined;
      }
      if (
        enteredApplying &&
        this.#state.kind === "applying" &&
        this.#state.version === version
      ) {
        this.#clearStagedVersion(version);
        if (sourceEpoch === this.#sourceEpoch) {
          this.#setState({ kind: "idle" });
        } else {
          this.#state = { kind: "idle" };
        }
      }
      releaseApplying?.();
    }
  }

  async #applyLocalmodelsAfterAppCommit(
    store: BundleStoreModule,
    previous: LocalReleaseDescriptor | undefined,
    committed: LocalReleaseDescriptor,
  ): Promise<void> {
    const ctx = this.#ctx;
    const applyLocalmodels = this.#hooks.applyLocalmodels;
    const lmEntry = committed.modules.localmodels;
    if (!ctx || !applyLocalmodels || !lmEntry) return;
    const lmVersion = lmEntry.version ?? committed.appVersion;
    const lmSha = lmEntry.sha256;

    let outcome: LocalmodelsApplyOutcome;
    try {
      outcome = await applyLocalmodels(committed, {
        shouldCancel: () => this.#shuttingDown,
        signal: this.#shutdownController.signal,
      });
    } catch (error) {
      outcome = {
        ok: false,
        errorCode: "apply_exception",
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (outcome.ok) {
      await store
        .clearLocalmodelsFailure(lmVersion, lmSha)
        .catch(() => undefined);
      ctx.log.info("release_orchestrator.combined_localmodels_committed", {
        appVersion: committed.appVersion,
        localmodelsVersion: outcome.version ?? lmVersion,
        noOp: Boolean(outcome.noOp),
      });
      return;
    }

    const reason =
      outcome.error ?? outcome.errorCode ?? "localmodels swap failed";
    ctx.log.warn("release_orchestrator.combined_localmodels_failed_isolated", {
      appVersion: committed.appVersion,
      localmodelsVersion: lmVersion,
      errorCode: outcome.errorCode,
      rolledBack: Boolean(outcome.rolledBack),
      error: reason,
    });
    if (
      !this.#shuttingDown &&
      !isNonPenalizedLocalmodelsError(outcome.errorCode)
    ) {
      await store
        .recordLocalmodelsFailure({
          version: lmVersion,
          sha256: lmSha,
          reason,
          permanent: isPermanentLocalmodelsError(outcome.errorCode),
        })
        .catch(() => undefined);
    }

    // Revert ONLY the localmodels module pointers in the committed release
    // descriptor so web/backend remain intact at `committed.appVersion` while
    // future checks know localmodels stayed on its previous kit.
    try {
      const latest = await store.readRelease(committed.appVersion);
      if (!latest) return;
      const revertedModules = { ...latest.modules };
      if (previous?.modules.localmodels) {
        revertedModules.localmodels = { ...previous.modules.localmodels };
      } else {
        delete revertedModules.localmodels;
      }
      if (previous?.modules["localmodels-python"]) {
        revertedModules["localmodels-python"] = {
          ...previous.modules["localmodels-python"],
        };
      } else {
        delete revertedModules["localmodels-python"];
      }
      await store.writeReleaseDescriptor(
        {
          ...latest,
          modules: revertedModules,
        },
        { allowOverwriteActive: true },
      );
    } catch (patchErr) {
      ctx.log.warn(
        "release_orchestrator.localmodels_descriptor_revert_failed",
        {
          appVersion: committed.appVersion,
          error:
            patchErr instanceof Error ? patchErr.message : String(patchErr),
        },
      );
    }
  }

  #resolveFailedServices(
    probesOrServices: readonly string[],
    changedModules: readonly BundleModuleId[],
  ): string[] {
    const resolved = new Set<string>();
    for (const item of probesOrServices) {
      const mapped = probeNameToServiceLog(item);
      if (mapped) {
        resolved.add(mapped);
      } else if (item.trim()) {
        resolved.add(item.trim());
      }
    }
    if (resolved.size === 0) {
      if (changedModules.includes("backend")) {
        resolved.add("teamhub");
        resolved.add("node-services");
      }
      if (changedModules.includes("web")) {
        resolved.add("web");
      }
    }
    return [...resolved];
  }

  async #captureServiceLogTails(
    appVersion: string,
    probesOrServices: readonly string[],
  ): Promise<Readonly<Record<string, string>> | undefined> {
    if (!this.#hooks.readFailedServiceLogs || probesOrServices.length === 0) {
      return undefined;
    }
    try {
      const tails = await this.#hooks.readFailedServiceLogs(probesOrServices);
      return Object.keys(tails).length > 0 ? tails : undefined;
    } catch (logReadError) {
      this.#ctx?.log.warn("release_orchestrator.service_log_read_failed", {
        appVersion,
        failedProbes: probesOrServices,
        error:
          logReadError instanceof Error
            ? logReadError.message
            : String(logReadError),
      });
      return undefined;
    }
  }

  async #handleShutdownAbort(
    store: BundleStoreModule,
    details: {
      readonly version: string;
      readonly requiresWriteFence: boolean;
      readonly switchStarted: boolean;
      readonly writeFenceEnabled: boolean;
      readonly dbBackupFile: string | undefined;
      readonly reason: string;
    },
  ): Promise<void> {
    this.#ctx?.log.info("release_orchestrator.aborted_by_shutdown", {
      appVersion: details.version,
      switchStarted: details.switchStarted,
      requiresWriteFence: details.requiresWriteFence,
      hasDbBackup: Boolean(details.dbBackupFile),
      reason: redactServiceLogText(details.reason),
    });
    if (!details.switchStarted) {
      if (details.writeFenceEnabled) {
        await store.clearUpgradeWriteFence().catch(() => undefined);
      }
    } else if (details.requiresWriteFence) {
      // Preserve `pending.json` (marked `abortedByShutdown: true`) and
      // `upgrade-write-fence` so the next launch restores the pre-upgrade DB
      // dump cleanly without adding the healthy release to `denylist.json`.
      await store
        .beginPending({
          appVersion: details.version,
          releaseFile: `releases/${details.version}/release.json`,
          updatedAt: new Date().toISOString(),
          ...(details.dbBackupFile
            ? { dbBackupFile: details.dbBackupFile }
            : {}),
          abortedByShutdown: true,
        })
        .catch(() => undefined);
    } else {
      if (details.writeFenceEnabled) {
        await store.clearUpgradeWriteFence().catch(() => undefined);
      }
      await store.clearPending().catch(() => undefined);
    }
    this.#setState({ kind: "idle" });
  }

  #performRollback(
    failedVersion: string,
    previousRelease: LocalReleaseDescriptor | undefined,
    changedModules: readonly BundleModuleId[],
    stage: "migrate" | "healthcheck" | "crash-watchdog",
    reason: string,
    dbBackupFile?: string,
    rollbackSafe = true,
    failedServices: readonly string[] = [],
    serviceLogTails?: Readonly<Record<string, string>>,
    writeFenceActive = false,
    skipDenylist = false,
  ): Promise<{ readonly manualRecoveryBlocked: boolean }> {
    if (this.#activeRollback) return this.#activeRollback;
    const run = this.#performRollbackInner(
      failedVersion,
      previousRelease,
      changedModules,
      stage,
      reason,
      dbBackupFile,
      rollbackSafe,
      failedServices,
      serviceLogTails,
      writeFenceActive,
      skipDenylist,
    ).finally(() => {
      if (this.#activeRollback === run) this.#activeRollback = undefined;
    });
    this.#activeRollback = run;
    return run;
  }

  async #performRollbackInner(
    failedVersion: string,
    previousRelease: LocalReleaseDescriptor | undefined,
    changedModules: readonly BundleModuleId[],
    stage: "migrate" | "healthcheck" | "crash-watchdog",
    reason: string,
    dbBackupFile?: string,
    rollbackSafe = true,
    failedServices: readonly string[] = [],
    serviceLogTails?: Readonly<Record<string, string>>,
    writeFenceActive = false,
    skipDenylist = false,
  ): Promise<{ readonly manualRecoveryBlocked: boolean }> {
    const ctx = this.#ctx!;
    const store = ctx.get<BundleStoreModule>("BundleStore");
    const isPreCommit = stage === "migrate" || stage === "healthcheck";
    const resolvedFailedServices =
      failedServices.length > 0
        ? [...failedServices]
        : this.#resolveFailedServices([], changedModules);
    const sanitizedReason = redactServiceLogText(reason);

    // Safety invariant: NEVER run automated pg_restore after commit
    // (`crash-watchdog`), because live user writes may have occurred after the
    // release was committed. If the committed migration was also irreversible
    // (`rollbackSafe === false`), halt automatic rollback rather than running
    // older incompatible binaries against the migrated schema, and preserve
    // `dbBackupFile` for explicit manual recovery.
    if (!isPreCommit && !rollbackSafe) {
      const manualReason = `${sanitizedReason} (non-rollbackSafe schema already committed; automatic DB restore suppressed to prevent data loss)`;
      ctx.log.error("release_orchestrator.manual_recovery_required", {
        failedVersion,
        restoredVersion: failedVersion,
        previousVersion: previousRelease?.appVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: manualReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored: false,
        manualRecoveryRequired: true,
        denylisted: true,
      });
      await store.addDenylist({
        appVersion: failedVersion,
        failedAt: new Date().toISOString(),
        stage,
        reason: sanitizedReason,
      });
      await appendRollbackHistory(store.home, {
        timestamp: new Date().toISOString(),
        failedVersion,
        restoredVersion: failedVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: manualReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored: false,
        manualRecoveryRequired: true,
        denylisted: true,
      }).catch((err) => {
        ctx.log.warn("release_orchestrator.rollback_history_write_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      this.#clearStagedVersion();
      const notice: RollbackNotice = {
        fromVersion: failedVersion,
        toVersion: failedVersion,
        reason: manualReason,
        manualRecoveryRequired: true,
        ...(dbBackupFile ? { dbBackupFile } : {}),
      };
      this.#completedUpdate = undefined;
      this.#rollbackNotice = notice;
      this.#state = { kind: "rolled_back", notice };
      ctx.bus.emit(
        "release.rolled_back",
        notice.fromVersion,
        notice.toVersion,
        notice.reason,
      );
      ctx.bus.emit("update.changed", "rolled_back");
      return { manualRecoveryBlocked: true };
    }

    ctx.log.warn("release_orchestrator.rolling_back", {
      failedVersion,
      previousVersion: previousRelease?.appVersion,
      stage,
      failedServices: resolvedFailedServices,
      reason: sanitizedReason,
    });
    this.#hooks.onProgress?.({
      stage: "rolling_back",
      percent: 55,
      tone: "rollback",
      version: failedVersion,
      targetVersion: previousRelease?.appVersion,
    });
    let dbRestored = false;
    let dbRestoreFailed = false;
    let blockBootForManualRecovery = false;
    let restoreRestartFailed = false;
    let restoreFailedProbes: readonly string[] = [];
    let releaseRecoveryGuard: (() => void) | void = undefined;
    try {
      releaseRecoveryGuard = await this.#hooks.suspendAutoRecovery?.(
        `rollback:${failedVersion}`,
      );
      if (isPreCommit && dbBackupFile && this.#hooks.restoreDatabase) {
        // Stop new backend processes FIRST (while the write fence remains
        // active) so atomic restore never collides with live DB connections
        // from a running new TeamHub process.
        if (this.#hooks.stopServicesBeforeBackup) {
          await this.#hooks
            .stopServicesBeforeBackup(["teamhub", "node-services"])
            .catch((stopErr) => {
              ctx.log.warn(
                "release_orchestrator.rollback_stop_services_failed",
                {
                  failedVersion,
                  error:
                    stopErr instanceof Error
                      ? stopErr.message
                      : String(stopErr),
                },
              );
            });
        }
        try {
          // After a reboot during an interrupted pre-commit upgrade, PostgreSQL
          // is not running yet; start only PostgreSQL (never TeamHub or
          // node-services) before attempting the database restore.
          if (this.#hooks.ensureDatabaseRunning) {
            await this.#hooks.ensureDatabaseRunning();
          }
          await this.#hooks.restoreDatabase(dbBackupFile);
          dbRestored = true;
        } catch (err) {
          dbRestoreFailed = true;
          ctx.log.warn("release_orchestrator.db_restore_failed", {
            error: redactServiceLogText(
              err instanceof Error ? err.message : String(err),
            ),
          });
        }
      }
      const restoredPtr = await store.rollbackToPrevious(
        failedVersion,
        stage,
        sanitizedReason,
        {
          keepPending: true,
          ...(skipDenylist ? { skipDenylist: true } : {}),
        },
      );
      // Fail closed when restoring a non-rollbackSafe pre-commit DB backup
      // failed: never start older incompatible services against the un-restored
      // V2 database, and keep `upgrade-write-fence` + `pending.json` on disk so
      // subsequent boots cannot bypass manual recovery.
      blockBootForManualRecovery = dbRestoreFailed && !rollbackSafe;
      if (blockBootForManualRecovery) {
        ctx.log.error("release_orchestrator.manual_recovery_blocked", {
          failedVersion,
          previousVersion: previousRelease?.appVersion,
          stage,
          rollbackSafe,
          ...(dbBackupFile ? { dbBackupFile } : {}),
          writeFencePreserved: writeFenceActive,
        });
      } else {
        if (!this.#shuttingDown) {
          if (previousRelease) {
            await this.#hooks
              .restartServices(previousRelease, changedModules)
              .catch((err) => {
                restoreRestartFailed = true;
                ctx.log.warn("release_orchestrator.rollback_restart_failed", {
                  failedVersion,
                  targetVersion: previousRelease.appVersion,
                  error: redactServiceLogText(
                    err instanceof Error ? err.message : String(err),
                  ),
                });
              });
          } else if (this.#hooks.restoreBaselineServices) {
            await this.#hooks
              .restoreBaselineServices(changedModules)
              .catch((err) => {
                restoreRestartFailed = true;
                ctx.log.warn("release_orchestrator.baseline_restore_failed", {
                  failedVersion,
                  error: redactServiceLogText(
                    err instanceof Error ? err.message : String(err),
                  ),
                });
              });
          }
        }
        if (writeFenceActive) {
          await store.clearUpgradeWriteFence().catch(() => undefined);
          writeFenceActive = false;
        }
        await store.clearPending().catch(() => undefined);
        if (
          !this.#shuttingDown &&
          (previousRelease || this.#hooks.restoreBaselineServices)
        ) {
          const watchdog = ctx.get<HealthWatchdogModule>("HealthWatchdog");
          const restoreProbes = this.#hooks.buildHealthProbes(
            previousRelease,
            changedModules,
          );
          if (restoreProbes.length > 0) {
            const restoreHealth = await watchdog
              .waitForHealthy(restoreProbes, {
                timeoutMs: this.#hooks.healthGateTimeoutMs,
                intervalMs: this.#hooks.healthGateIntervalMs,
                signal: this.#shutdownController.signal,
              })
              .catch(() => ({
                ok: false as const,
                aborted: false as const,
                failedProbes: restoreProbes.map((probe) => probe.name),
              }));
            if (!restoreHealth.ok && !restoreHealth.aborted) {
              restoreFailedProbes = restoreHealth.failedProbes;
              ctx.log.error("release_orchestrator.rollback_target_unhealthy", {
                failedVersion,
                restoredVersion: previousRelease?.appVersion ?? "baseline",
                failedProbes: restoreHealth.failedProbes,
              });
            }
          }
        }
      }
      this.#clearStagedVersion();
      const restoredVersion =
        restoredPtr?.appVersion ??
        previousRelease?.appVersion ??
        (this.#hooks.restoreBaselineServices ? "baseline" : "previous");
      const manualRecoveryRequired =
        dbRestoreFailed ||
        restoreRestartFailed ||
        restoreFailedProbes.length > 0;
      const notice: RollbackNotice = {
        fromVersion: failedVersion,
        toVersion: restoredVersion,
        reason: sanitizedReason,
        ...(manualRecoveryRequired ? { manualRecoveryRequired: true } : {}),
        ...(manualRecoveryRequired && dbBackupFile ? { dbBackupFile } : {}),
      };
      ctx.log.warn("release_orchestrator.rolled_back", {
        failedVersion,
        restoredVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: sanitizedReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored,
        manualRecoveryRequired,
        ...(restoreFailedProbes.length > 0 ? { restoreFailedProbes } : {}),
        denylisted: !skipDenylist,
      });
      await appendRollbackHistory(store.home, {
        timestamp: new Date().toISOString(),
        failedVersion,
        restoredVersion,
        stage,
        changedModules,
        failedServices: resolvedFailedServices,
        reason: sanitizedReason,
        ...(serviceLogTails ? { serviceLogTails } : {}),
        rollbackSafe,
        ...(dbBackupFile ? { dbBackupFile } : {}),
        dbRestored,
        manualRecoveryRequired,
        denylisted: !skipDenylist,
      }).catch((err) => {
        ctx.log.warn("release_orchestrator.rollback_history_write_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      this.#completedUpdate = undefined;
      this.#rollbackNotice = notice;
      this.#state = { kind: "rolled_back", notice };
      ctx.bus.emit(
        "release.rolled_back",
        notice.fromVersion,
        notice.toVersion,
        notice.reason,
      );
      ctx.bus.emit("update.changed", "rolled_back");
      if (blockBootForManualRecovery) {
        const blockReason = `Automatic database restore failed for non-rollbackSafe upgrade ${failedVersion}; manual recovery from ${dbBackupFile ?? "backup"} is required before starting local services.`;
        await this.#hooks.onManualRecoveryBlocked?.(blockReason, dbBackupFile);
      } else {
        this.#hooks.onProgress?.({
          stage: "rolled_back",
          percent: 100,
          tone: "rollback",
          version: failedVersion,
          targetVersion: notice.toVersion,
        });
        const rollbackPauseMs = this.#hooks.rollbackPauseMs ?? 900;
        if (!this.#shuttingDown && rollbackPauseMs > 0) {
          await delay(rollbackPauseMs, undefined, {
            signal: this.#shutdownController.signal,
          }).catch(() => undefined);
        }
        if (!this.#shuttingDown) {
          await this.#hooks.onRollbackComplete?.(notice);
        }
      }
      return { manualRecoveryBlocked: blockBootForManualRecovery };
    } finally {
      try {
        if (!blockBootForManualRecovery) {
          if (writeFenceActive) {
            await store.clearUpgradeWriteFence().catch(() => undefined);
          }
          await store.clearPending().catch(() => undefined);
        }
      } finally {
        releaseRecoveryGuard?.();
      }
    }
  }

  #setState(state: OrchestratorState): void {
    this.#state = state;
    this.#ctx?.bus.emit("update.changed", state.kind);
  }
}
