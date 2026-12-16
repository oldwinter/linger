import { sleep } from "@linger/service-kit";
import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { isNodeAirgapBlockingOutbound } from "../airgap-runtime.js";
import type {
  AdapterStateReadResult,
  AdapterStatusUpdate,
  AdapterStatusWriteOutcome,
  CardActionOutcome,
  CardCallbackDeferralProbe,
  ChannelAdapter,
  ChannelProvider,
  InboundCardAction,
  InboundChannelMessage,
  InboundChannelReaction,
  PairingClaimInput,
  PairingClaimOutcome,
} from "./adapter.js";
import {
  handleInboundChannelMessage,
  MAX_INBOUND_INTENTS,
} from "./inbound-delivery.js";
import {
  verifyRunnerAuthorized,
  type OutboundRunnerState,
} from "./outbound-delivery.js";
import { syncRunnerRateLimitFromAdapterStatus } from "./outbound-delivery-helpers.js";
import { runConditionalAdapterStatusClear } from "./outbound-delivery-wal.js";
import {
  OutboundIntentRecoveryLedger,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
} from "./outbound-intent-ledger.js";
import {
  cleanupZeroSendQuestionWal,
  handlePendingCardReply,
  reconcilePendingQuestionDeliveryCommit,
  resumePendingQuestionDelivery,
  type PendingCardReplyContext,
  type PendingCardReplyResult,
  type QuestionWalRecoveryResult,
} from "./pending-card-reply.js";
import {
  bindingFingerprint,
  parseInboundIntents,
  type BoundInboundIntent,
  type ExpectedPendingCardTarget,
  type PendingQuestionDeliveryProgress,
} from "./pending-card-codec.js";
import {
  executeRunnerPairingClaim,
  runSupervisorDrainLoop,
  sendAuthorizedRunnerNotice,
  setRunnerTypingBestEffort,
} from "./supervisor-drain.js";
import {
  applyReconciledBindingRoomUpdate,
  buildAdapterStatusReport,
  buildExpectedCardTarget,
  buildStaleBindingSnapshotLogFields,
  checkCardActionTargetState,
  collectWantedEnabledBindings,
  detectSupersededCardActionBlock,
  evaluateReconcileSnapshotHeader,
  hasConfirmedRoomEpoch,
  hasPendingZeroSendWalCleanup,
  hasRecoverableQuestionWal,
  hasRecoverableSentQuestionWal,
  hasResumableDispatchingQuestionWal,
  hydrateInitialRunnerStartupState,
  isPendingCardSuperseded,
  recordConfirmedBindingEpochEntry,
  rememberBoundedSetEntry,
  resetRunnerRoomState,
  shouldDeferRunnerCardCallback,
  shouldIgnoreBindingSnapshotForConfirmedEpoch,
  shouldIgnoreReconcileBindingSnapshot,
  type ConfirmedBindingEpoch,
  type SnapshotEpochCursor,
} from "./supervisor-room-state.js";
import {
  createDefaultChannelProviderRegistry,
  type ChannelProviderRegistry,
} from "./providers/registry.js";
import {
  ChannelReactionApprovalHook,
  resolveBoundOwnerExternalId,
} from "./reaction-approval-lingerx.js";
import type {
  ChannelsTeamHubClient,
  EnabledBindingsSnapshot,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

const RECONCILE_POLL_MS = 60_000;
const OUTBOUND_POLL_MS = 20_000;
const MAX_HANDLED_CARD_IDS = 100;
const MAX_REVOKED_BINDINGS = 10_000;
const MAX_RETIRED_SNAPSHOT_INSTANCES = 64;
const MAX_RECONCILE_STALE_RETRIES = 3;
const MAX_RECONCILE_REVOKE_RETRIES = 5;
const MAX_RECONCILE_RETIREMENT_RETRIES = 5;
const DEFAULT_RECONCILE_RETRY_BASE_MS = 100;
const MAX_RECONCILE_RETRY_BACKOFF_MS = 5_000;

export type AdapterFactory = (
  binding: InternalIMChannelBinding,
) => ChannelAdapter | undefined;

interface ActiveRunner extends OutboundRunnerState {
  readonly fingerprint: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly handledCardExternalIds: Set<string>;
  readonly inboundIntents: Map<string, BoundInboundIntent>;
  readonly persistedInboundIntentIds: Set<string>;
  ownerExternalId: string | undefined;
  pendingQuestionDelivery: PendingQuestionDeliveryProgress | undefined;
  persistedOutboundRoomId: string | undefined;
  strictEpochRequired: boolean;
  initialOutboundSynced: boolean;
  inboundChain: Promise<unknown>;
  drainPromise: Promise<void> | undefined;
  drainQueued: boolean;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface ChannelSupervisorOptions {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly registry?: ChannelProviderRegistry;
  readonly fetchImpl?: typeof fetch;
  readonly createAdapter?: AdapterFactory;
  readonly reconcileIntervalMs?: number;
  readonly outboundIntervalMs?: number;
  readonly reconcileRetryBaseMs?: number;
  readonly intentFlushRetryBaseMs?: number;
  readonly intentLedgerPath?: string;
}

const defaultRegistrySingleton = createDefaultChannelProviderRegistry();

function defaultAdapterFactory(
  logger: JsonLogger,
  registry: ChannelProviderRegistry,
  fetchImpl?: typeof fetch,
): AdapterFactory {
  return (binding: InternalIMChannelBinding): ChannelAdapter | undefined =>
    registry.createAdapter(binding, {
      logger,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
}

/**
 * Supervises one active protocol adapter per enabled IM channel binding.
 * Reconciles bindings from TeamHub, bridges inbound messages and interactive
 * question/approval cards using the shared channel-bridge state machine, and
 * drains Another Me Channel Room outbound events using a lightweight
 * credential-free atomic handoff ledger only for unsettled outbound intents.
 */
export class ChannelSupervisor {
  readonly #teamHub: ChannelsTeamHubClient;
  readonly #logger: JsonLogger;
  readonly #createAdapter: AdapterFactory;
  readonly #reconcileIntervalMs: number;
  readonly #outboundIntervalMs: number;
  readonly #reconcileRetryBaseMs: number;
  readonly #runners = new Map<string, ActiveRunner>();
  readonly #reactionApproval: ChannelReactionApprovalHook;
  readonly #stoppingRunners = new Set<Promise<unknown>>();
  readonly #stoppingByBinding = new Map<string, Set<Promise<unknown>>>();
  readonly #revokedBindings = new Map<string, number>();
  readonly #confirmedBindingEpochs = new Map<string, ConfirmedBindingEpoch>();
  readonly #intentLedger: OutboundIntentRecoveryLedger;
  readonly #snapshotCursor: SnapshotEpochCursor = {
    instanceId: undefined,
    epoch: 0,
    retiredInstanceIds: new Set<string>(),
  };
  readonly #stopController = new AbortController();
  #runnerGenerationSeq = 0;
  #localRevokeSeq = 0;
  #retirementSeq = 0;
  #retirementSettleSeq = 0;

  #reconcileInFlight: Promise<number> | undefined;
  #reconcileQueued = false;
  #reconcileTimer: ReturnType<typeof setInterval> | undefined;
  #outboundTimer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;
  #paused = false;
  #stopPromise: Promise<void> | undefined;

  constructor(options: ChannelSupervisorOptions) {
    this.#teamHub = options.teamHub;
    this.#logger = options.logger;
    this.#createAdapter =
      options.createAdapter ??
      defaultAdapterFactory(
        options.logger,
        options.registry ?? defaultRegistrySingleton,
        options.fetchImpl,
      );
    this.#reconcileIntervalMs =
      options.reconcileIntervalMs ?? RECONCILE_POLL_MS;
    this.#outboundIntervalMs = options.outboundIntervalMs ?? OUTBOUND_POLL_MS;
    this.#reconcileRetryBaseMs = Math.max(
      1,
      options.reconcileRetryBaseMs ?? DEFAULT_RECONCILE_RETRY_BASE_MS,
    );
    this.#reactionApproval = new ChannelReactionApprovalHook({
      teamHub: this.#teamHub,
      logger: this.#logger,
    });
    this.#intentLedger = new OutboundIntentRecoveryLedger({
      ...(options.intentFlushRetryBaseMs !== undefined
        ? { retryBaseMs: options.intentFlushRetryBaseMs }
        : {}),
      ...(options.intentLedgerPath
        ? { persistPath: options.intentLedgerPath }
        : {}),
      logger: this.#logger,
    });
  }

  startBackgroundLoops(): void {
    if (this.#stopped) return;
    this.#reconcileBestEffort();
    this.#reconcileTimer = setInterval(() => {
      this.#reconcileBestEffort();
    }, this.#reconcileIntervalMs);
    this.#reconcileTimer.unref();

    this.#outboundTimer = setInterval(() => {
      for (const runner of this.#runners.values()) {
        void this.#drainOutbound(runner);
      }
    }, this.#outboundIntervalMs);
    this.#outboundTimer.unref();
  }

  #recordConfirmedBindingEpoch(
    bindingId: string,
    epoch: number | undefined,
    persistedRoomId?: string,
    strictEpochRequired = true,
  ): void {
    recordConfirmedBindingEpochEntry(
      this.#confirmedBindingEpochs,
      bindingId,
      epoch,
      persistedRoomId,
      MAX_REVOKED_BINDINGS,
      strictEpochRequired,
    );
  }

  #syncRunnerConfirmedEpoch(runner: ActiveRunner): void {
    if (
      this.#revokedBindings.has(runner.bindingId) ||
      !hasConfirmedRoomEpoch(runner)
    ) {
      return;
    }
    this.#recordConfirmedBindingEpoch(
      runner.bindingId,
      runner.outboundRoomEpoch,
      runner.persistedOutboundRoomId,
      runner.strictEpochRequired,
    );
  }

  #intentLedgerDeps() {
    return {
      teamHub: this.#teamHub,
      logger: this.#logger,
      isRevoked: (bindingId: string) => this.#revokedBindings.has(bindingId),
    };
  }

  #trackStoppingPromise(
    bindingId: string,
    pending: readonly Promise<unknown>[],
  ): void {
    const settled = Promise.allSettled(pending)
      .then(() =>
        this.#intentLedger.flushBinding(bindingId, this.#intentLedgerDeps()),
      )
      .catch(() => undefined)
      .finally(() => {
        this.#stoppingRunners.delete(settled);
        const byBinding = this.#stoppingByBinding.get(bindingId);
        if (byBinding) {
          byBinding.delete(settled);
          if (byBinding.size === 0) {
            this.#stoppingByBinding.delete(bindingId);
          }
        }
        this.#retirementSettleSeq += 1;
      });
    this.#stoppingRunners.add(settled);
    let byBinding = this.#stoppingByBinding.get(bindingId);
    if (!byBinding) {
      byBinding = new Set();
      this.#stoppingByBinding.set(bindingId, byBinding);
    }
    byBinding.add(settled);
  }

  #retireRunners(runners: readonly ActiveRunner[]): void {
    if (runners.length === 0) return;
    this.#retirementSeq += 1;
    for (const runner of runners) {
      this.#syncRunnerConfirmedEpoch(runner);
      if (runner.retryTimer) {
        clearTimeout(runner.retryTimer);
        runner.retryTimer = undefined;
      }
      runner.controller.abort();
      const pending: Array<Promise<unknown>> = runner.drainPromise
        ? [runner.done, runner.inboundChain, runner.drainPromise]
        : [runner.done, runner.inboundChain];
      this.#trackStoppingPromise(runner.bindingId, pending);
    }
  }

  #recordRevokedBinding(bindingId: string): void {
    this.#revokedBindings.delete(bindingId);
    this.#revokedBindings.set(bindingId, Date.now());
    this.#localRevokeSeq += 1;
    while (this.#revokedBindings.size > MAX_REVOKED_BINDINGS) {
      const oldest = this.#revokedBindings.keys().next().value;
      if (oldest === undefined) break;
      this.#revokedBindings.delete(oldest);
    }
  }

  /**
   * Synchronously fences a disconnected, disabled, or rotated binding ID,
   * aborts any active runner for it, and waits for its in-flight loops to settle.
   */
  async revokeBinding(
    bindingId: string,
    reason?: string,
  ): Promise<{ readonly revoked: boolean; readonly stoppedRunner: boolean }> {
    const cleanId = bindingId.trim();
    if (!cleanId) {
      return { revoked: false, stoppedRunner: false };
    }
    this.#recordRevokedBinding(cleanId);
    this.#confirmedBindingEpochs.delete(cleanId);
    this.#intentLedger.clearBinding(cleanId);
    this.#reactionApproval.clearBinding(cleanId);
    const runner = this.#runners.get(cleanId);
    let stoppedRunner = false;
    if (runner) {
      this.#runners.delete(cleanId);
      this.#retireRunners([runner]);
      stoppedRunner = true;
    }
    const pendingForBinding = this.#stoppingByBinding.get(cleanId);
    if (pendingForBinding && pendingForBinding.size > 0) {
      await Promise.allSettled([...pendingForBinding]);
      stoppedRunner = true;
    }
    this.#logger.log("info", "channels.binding_revoked", {
      binding_id: cleanId,
      stopped_runner: stoppedRunner,
      ...(reason ? { reason } : {}),
    });
    return { revoked: true, stoppedRunner };
  }

  isBindingRevoked(bindingId: string): boolean {
    return this.#revokedBindings.has(bindingId.trim());
  }

  async #waitForStoppingRunners(): Promise<void> {
    while (this.#stoppingRunners.size > 0) {
      const batch = [...this.#stoppingRunners];
      await Promise.allSettled(batch);
    }
  }

  setPaused(paused: boolean): void {
    if (this.#paused === paused) return;
    this.#paused = paused;
    if (paused) {
      this.#retirementSeq += 1;
      const runners = [...this.#runners.values()];
      this.#runners.clear();
      this.#retireRunners(runners);
      return;
    }
    if (!this.#stopped) {
      this.#reconcileBestEffort();
    }
  }

  isPaused(): boolean {
    return this.#paused;
  }

  activeCount(): number {
    return this.#runners.size;
  }

  #reconcileBestEffort(): void {
    void this.reconcile().catch((err) => {
      if (!this.#stopped) {
        this.#logger.log("error", "channels.reconcile_failed", {
          error: String(err),
        });
      }
    });
  }

  async reconcile(): Promise<number> {
    if (this.#stopped || this.#paused) return 0;
    if (this.#reconcileInFlight) {
      this.#reconcileQueued = true;
      return this.#reconcileInFlight;
    }
    const run = this.#reconcileLoop().finally(() => {
      this.#reconcileInFlight = undefined;
    });
    this.#reconcileInFlight = run;
    return run;
  }

  wakeRoom(roomId: string): void {
    if (this.#stopped || this.#paused) return;
    let matched = false;
    for (const runner of this.#runners.values()) {
      if (!runner.roomId || runner.roomId === roomId) {
        matched = true;
        void this.#drainOutbound(runner);
      }
    }
    if (!matched) {
      // A recreated Another Me (or a binding whose runner has not started yet)
      // may emit events before the periodic reconcile runs.
      this.#reconcileBestEffort();
    }
  }

  stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    this.#stopped = true;
    this.#reconcileQueued = false;
    this.#stopController.abort();
    if (this.#reconcileTimer) {
      clearInterval(this.#reconcileTimer);
      this.#reconcileTimer = undefined;
    }
    if (this.#outboundTimer) {
      clearInterval(this.#outboundTimer);
      this.#outboundTimer = undefined;
    }
    const runners = [...this.#runners.values()];
    this.#runners.clear();
    this.#retireRunners(runners);
    const pending: Array<Promise<unknown>> = [...this.#stoppingRunners];
    if (this.#reconcileInFlight) {
      pending.push(this.#reconcileInFlight);
    }
    this.#stopPromise = Promise.allSettled(pending)
      .then(() => this.#intentLedger.flushAll(this.#intentLedgerDeps()))
      .catch(() => undefined)
      .finally(() => {
        this.#intentLedger.persistSnapshot();
      })
      .then(() => undefined);
    return this.#stopPromise;
  }

  #isRunnerLive(runner: ActiveRunner, signal?: AbortSignal): boolean {
    return (
      !this.#stopped &&
      !this.#paused &&
      !runner.controller.signal.aborted &&
      !signal?.aborted &&
      !isNodeAirgapBlockingOutbound() &&
      !this.#revokedBindings.has(runner.bindingId) &&
      this.#runners.get(runner.bindingId) === runner
    );
  }

  async #sleepReconcileBackoff(exponent: number): Promise<void> {
    const delayMs = Math.min(
      this.#reconcileRetryBaseMs * 2 ** exponent,
      MAX_RECONCILE_RETRY_BACKOFF_MS,
    );
    await sleep(delayMs, this.#stopController.signal).catch(() => undefined);
  }

  async #reconcileLoop(): Promise<number> {
    let count = this.#runners.size;
    let staleRetries = 0;
    let revokeRetries = 0;
    let retirementRetries = 0;
    while (!this.#stopped && !this.#paused) {
      this.#reconcileQueued = false;
      const result = await this.#reconcileOnce();
      count = result.activeCount;
      if (this.#stopped || this.#paused) break;

      if (result.retryReason === "stale_epoch") {
        staleRetries += 1;
        if (staleRetries > MAX_RECONCILE_STALE_RETRIES) {
          this.#logger.log("warn", "channels.reconcile_stale_retry_capped", {
            current_epoch: this.#snapshotCursor.epoch,
            ...(this.#snapshotCursor.instanceId
              ? { instance_id: this.#snapshotCursor.instanceId }
              : {}),
            attempts: staleRetries,
          });
          break;
        }
        await this.#sleepReconcileBackoff(staleRetries - 1);
        continue;
      }

      if (result.retryReason === "revoke_race") {
        revokeRetries += 1;
        if (revokeRetries > MAX_RECONCILE_REVOKE_RETRIES) break;
        if (revokeRetries > 1) {
          await this.#sleepReconcileBackoff(revokeRetries - 2);
        }
        continue;
      }

      if (result.retryReason === "retirement_settled") {
        retirementRetries += 1;
        if (retirementRetries > MAX_RECONCILE_RETIREMENT_RETRIES) break;
        if (retirementRetries > 1) {
          await this.#sleepReconcileBackoff(retirementRetries - 2);
        }
        continue;
      }

      staleRetries = 0;
      revokeRetries = 0;
      retirementRetries = 0;
      if (!this.#reconcileQueued) break;
    }
    return count;
  }

  async #checkReconcileDrift(
    startRevoke: number,
    startRetire: number,
    startSettle: number,
    expectedExtraRetire = 0,
    expectedExtraSettle = 0,
  ): Promise<"revoke_race" | "retirement_settled" | undefined> {
    if (this.#localRevokeSeq !== startRevoke) {
      return "revoke_race";
    }
    if (
      this.#retirementSeq !== startRetire + expectedExtraRetire ||
      this.#retirementSettleSeq !== startSettle + expectedExtraSettle ||
      this.#stoppingRunners.size > 0
    ) {
      await this.#waitForStoppingRunners();
      return "retirement_settled";
    }
    return undefined;
  }

  async #reconcileOnce(): Promise<{
    readonly activeCount: number;
    readonly retryReason?: "stale_epoch" | "revoke_race" | "retirement_settled";
  }> {
    if (this.#stopped || this.#paused) return { activeCount: 0 };
    // Wait for any already-retiring runners and their bounded outbound intent
    // flushes to finish completely BEFORE sampling retirement generation or
    // pre-flushing / fetching a TeamHub snapshot.
    if (this.#stoppingRunners.size > 0) {
      await this.#waitForStoppingRunners();
      if (this.#stopped || this.#paused) return { activeCount: 0 };
    }
    // Sample revoke and retirement generations BEFORE pre-flush so any pause,
    // resume, revocation, or newly settled retirement during pre-flush or GET
    // invalidates this pass before any stale snapshot can be hydrated.
    const snapshotStartRevokeSeq = this.#localRevokeSeq;
    const snapshotStartRetirementSeq = this.#retirementSeq;
    const snapshotStartRetirementSettleSeq = this.#retirementSettleSeq;
    if (this.#intentLedger.hasPendingWrite()) {
      await this.#intentLedger
        .flushUnownedBindings(
          new Set(this.#runners.keys()),
          this.#intentLedgerDeps(),
          { maxAttempts: 1 },
        )
        .catch(() => undefined);
      if (this.#stopped || this.#paused) return { activeCount: 0 };
    }
    const preGetDrift = await this.#checkReconcileDrift(
      snapshotStartRevokeSeq,
      snapshotStartRetirementSeq,
      snapshotStartRetirementSettleSeq,
    );
    if (preGetDrift) {
      return { activeCount: this.#runners.size, retryReason: preGetDrift };
    }
    const snapshot: EnabledBindingsSnapshot | undefined = this.#teamHub
      .listEnabledBindingsSnapshot
      ? await this.#teamHub.listEnabledBindingsSnapshot()
      : await this.#teamHub
          .listEnabledBindings()
          .then((bindings) => (bindings ? { bindings } : undefined));
    if (!snapshot) return { activeCount: this.#runners.size };
    if (this.#stopped || this.#paused) return { activeCount: 0 };

    if (
      evaluateReconcileSnapshotHeader(
        this.#snapshotCursor,
        snapshot,
        MAX_RETIRED_SNAPSHOT_INSTANCES,
        this.#logger,
      ) === "stale_epoch"
    ) {
      return {
        activeCount: this.#runners.size,
        retryReason: "stale_epoch",
      };
    }
    const postGetDrift = await this.#checkReconcileDrift(
      snapshotStartRevokeSeq,
      snapshotStartRetirementSeq,
      snapshotStartRetirementSettleSeq,
    );
    if (postGetDrift) {
      return { activeCount: this.#runners.size, retryReason: postGetDrift };
    }
    const wanted = collectWantedEnabledBindings(
      snapshot.bindings,
      this.#revokedBindings,
      this.#logger,
    );

    // Stop runners whose binding disappeared or changed credentials, AFTER
    // applying the global Snapshot Epoch Gate for same-binding-ID snapshots.
    const toStop: ActiveRunner[] = [];
    for (const [id, runner] of this.#runners) {
      this.#syncRunnerConfirmedEpoch(runner);
      const next = wanted.get(id);
      if (!next) {
        this.#runners.delete(id);
        this.#reactionApproval.clearBinding(id);
        toStop.push(runner);
        continue;
      }
      // Snapshot Epoch Gate: reject stale or epoch-less snapshots for the same
      // binding.id BEFORE config fingerprint comparison or runner replacement,
      // so a delayed pre-pairing R1 snapshot can never recreate a runner that
      // already confirmed R2 / epoch >= 1.
      const confirmedEpoch = this.#confirmedBindingEpochs.get(id);
      if (shouldIgnoreReconcileBindingSnapshot(runner, next, confirmedEpoch)) {
        this.#logger.log(
          "warn",
          "channels.stale_binding_snapshot_ignored",
          buildStaleBindingSnapshotLogFields(
            id,
            runner.outboundRoomEpoch,
            runner.roomId,
            next,
          ),
        );
        continue;
      }
      if (bindingFingerprint(next) !== runner.fingerprint) {
        this.#runners.delete(id);
        this.#reactionApproval.clearBinding(id);
        toStop.push(runner);
        continue;
      }
      const boundOwner = resolveBoundOwnerExternalId(next);
      if (boundOwner) runner.ownerExternalId = boundOwner;
      const roomUpdate = applyReconciledBindingRoomUpdate(
        runner,
        next,
        confirmedEpoch,
      );
      if (roomUpdate.observedServerEpoch) {
        runner.strictEpochRequired = true;
        this.#syncRunnerConfirmedEpoch(runner);
      }
      if (roomUpdate.roomSwitched) {
        if (this.#intentLedger.isWatchingForeignIntent(id)) {
          this.#intentLedger.clearBinding(id);
        }
        void this.#drainOutbound(runner);
      }
    }
    if (toStop.length > 0) {
      this.#retireRunners(toStop);
    }
    // Always wait for retiring/paused pollers to exit completely before
    // launching any replacement poller (prevents Telegram 409 overlaps).
    await this.#waitForStoppingRunners();
    if (this.#stopped || this.#paused) return { activeCount: 0 };

    const retiredIdsThisPass = new Set(toStop.map((r) => r.bindingId));
    const hasSameBindingRestart = [...wanted.values()].some(
      (b) =>
        !this.#revokedBindings.has(b.id) &&
        !this.#runners.has(b.id) &&
        retiredIdsThisPass.has(b.id),
    );
    const hasAnyBindingToStart = [...wanted.values()].some(
      (b) => !this.#revokedBindings.has(b.id) && !this.#runners.has(b.id),
    );
    const postStopDrift = hasAnyBindingToStart
      ? await this.#checkReconcileDrift(
          snapshotStartRevokeSeq,
          snapshotStartRetirementSeq,
          snapshotStartRetirementSettleSeq,
          toStop.length > 0 ? 1 : 0,
          toStop.length,
        )
      : undefined;
    if (hasSameBindingRestart || postStopDrift) {
      await this.#waitForStoppingRunners();
      return {
        activeCount: this.#runners.size,
        retryReason: postStopDrift ?? "retirement_settled",
      };
    }

    // Start new runners for newly enabled bindings.
    for (const binding of wanted.values()) {
      if (this.#revokedBindings.has(binding.id)) continue;
      if (this.#runners.has(binding.id)) continue;
      const confirmedEpoch = this.#confirmedBindingEpochs.get(binding.id);
      if (
        shouldIgnoreBindingSnapshotForConfirmedEpoch(confirmedEpoch, binding)
      ) {
        this.#logger.log(
          "warn",
          "channels.stale_binding_snapshot_ignored",
          buildStaleBindingSnapshotLogFields(
            binding.id,
            confirmedEpoch?.epoch,
            confirmedEpoch?.persistedRoomId,
            binding,
          ),
        );
        continue;
      }
      let adapter: ChannelAdapter | undefined;
      try {
        adapter = this.#createAdapter(binding);
      } catch (err) {
        this.#logger.log("warn", "channels.adapter_init_failed", {
          binding_id: binding.id,
          provider: binding.provider,
          error: String(err),
        });
        continue;
      }
      if (!adapter) {
        this.#logger.log("warn", "channels.adapter_unavailable", {
          binding_id: binding.id,
          provider: binding.provider,
        });
        continue;
      }
      this.#startRunner(binding, adapter);
    }
    return { activeCount: this.#runners.size };
  }

  #startRunner(
    binding: InternalIMChannelBinding,
    adapter: ChannelAdapter,
  ): void {
    const controller = new AbortController();
    const generation = ++this.#runnerGenerationSeq;
    const hydrated = hydrateInitialRunnerStartupState(
      binding,
      adapter,
      this.#intentLedger.getForeignIntentWatch(binding.id),
    );
    const initialInboundIntents = parseInboundIntents(
      binding.adapter_state?.inbound_intents,
      MAX_INBOUND_INTENTS,
    );
    const initialRoomEpoch = hydrated.initialRoomEpoch;
    const runner: ActiveRunner = {
      bindingId: binding.id,
      fingerprint: bindingFingerprint(binding),
      generation,
      adapter,
      controller,
      signal: controller.signal,
      isActive: () => this.#isRunnerLive(runner),
      done: Promise.resolve(),
      roomId: hydrated.roomId,
      ownerExternalId: resolveBoundOwnerExternalId(binding),
      persistedOutboundRoomId: binding.outbound_room_id,
      outboundRoomEpoch: initialRoomEpoch ?? 0,
      outboundRoomEpochConfirmed: initialRoomEpoch !== undefined,
      strictEpochRequired: initialRoomEpoch !== undefined,
      anotherMeActorId: binding.another_me_actor_id,
      humanActorId: binding.human_actor_id,
      outboundSeq: hydrated.outboundSeq,
      pendingCard: hydrated.pendingCard,
      outboundProgress: hydrated.outboundProgress,
      ...(hydrated.foreignIntentWatch
        ? { foreignIntentWatch: hydrated.foreignIntentWatch }
        : {}),
      pendingCardTransition: hydrated.pendingCardTransition,
      initialOutboundSynced: false,
      handledCardExternalIds: new Set<string>(),
      inboundIntents: initialInboundIntents,
      persistedInboundIntentIds: new Set(initialInboundIntents.keys()),
      pendingQuestionDelivery: hydrated.pendingQuestionDelivery,
      initialActiveCardRef: hydrated.initialActiveCardRef,
      inFlightRoomSwitchTarget: undefined,
      activeOutboundRateLimitErrorCode:
        hydrated.activeOutboundRateLimitErrorCode,
      activeOutboundRateLimitCooldownUntil:
        hydrated.activeOutboundRateLimitCooldownUntil,
      outboundRateLimitGeneration: 0,
      inboundChain: Promise.resolve(),
      drainPromise: undefined,
      drainQueued: false,
      retryTimer: undefined,
    };
    if (initialRoomEpoch !== undefined) {
      this.#recordConfirmedBindingEpoch(
        binding.id,
        initialRoomEpoch,
        binding.outbound_room_id,
      );
    }
    adapter.syncPendingCard?.(
      isPendingCardSuperseded(runner, hydrated.pendingCard)
        ? undefined
        : hydrated.pendingCard,
    );

    const done = adapter
      .start({
        signal: controller.signal,
        onInbound: (msg) => this.#enqueueInbound(runner, msg),
        onReaction: (reaction) => this.#enqueueReaction(runner, reaction),
        onClaimPairing: (claim) => this.#enqueueClaimPairing(runner, claim),
        onCardAction: (action) => this.#enqueueCardAction(runner, action),
        shouldDeferCardCallback: (probe) =>
          this.#shouldDeferCardCallback(runner, probe),
        verifyBindingActive: (signal) =>
          verifyRunnerAuthorized(
            signal && signal !== runner.signal
              ? {
                  ...runner,
                  signal: AbortSignal.any([controller.signal, signal]),
                }
              : runner,
            {
              teamHub: this.#teamHub,
              onBindingRevoked: (id) => {
                void this.revokeBinding(id, "teamhub_revoked");
              },
            },
          ),
        onStatus: (update) =>
          this.#handleAdapterStatus(runner, update).then((res) => res.ok),
        onStatusDetailed: (update, signal) =>
          this.#handleAdapterStatus(runner, update, signal),
        readAdapterState: (signal) =>
          this.#readRunnerAdapterState(runner, signal),
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          this.#logger.log("error", "channels.adapter_crashed", {
            binding_id: binding.id,
            provider: binding.provider,
            error: String(err),
          });
        }
      })
      .finally(() => {
        this.#syncRunnerConfirmedEpoch(runner);
        if (runner.retryTimer) {
          clearTimeout(runner.retryTimer);
          runner.retryTimer = undefined;
        }
        // Evict crashed/exited runners so the next reconcile restarts them.
        if (this.#runners.get(binding.id) === runner) {
          this.#runners.delete(binding.id);
        }
      });

    (runner as { done: Promise<void> }).done = done;
    this.#runners.set(binding.id, runner);
    void this.#drainOutbound(runner);
  }

  async #reportAdapterStatusDetailed(
    bindingId: string,
    report: InternalIMChannelStatusReport,
    signal?: AbortSignal,
  ): Promise<AdapterStatusWriteOutcome> {
    if (signal?.aborted) {
      return { ok: false, reason: "conflict", status: 409 };
    }
    return reportStatusDetailedOrFallback(
      this.#teamHub,
      bindingId,
      report,
      signal,
    );
  }

  async #handleAdapterStatus(
    runner: ActiveRunner,
    update: AdapterStatusUpdate,
    callSignal?: AbortSignal,
  ): Promise<AdapterStatusWriteOutcome> {
    if (
      this.#stopped ||
      runner.controller.signal.aborted ||
      callSignal?.aborted ||
      this.#revokedBindings.has(runner.bindingId) ||
      this.#runners.get(runner.bindingId) !== runner
    ) {
      return { ok: false, reason: "not_found", status: 0 };
    }
    const effectiveSignal =
      callSignal && callSignal !== runner.controller.signal
        ? AbortSignal.any([runner.controller.signal, callSignal])
        : runner.controller.signal;
    if (update.conditionalRuntimeClear) {
      return runConditionalAdapterStatusClear(runner, update, {
        teamHub: this.#teamHub,
        signal: effectiveSignal,
        buildReport: buildAdapterStatusReport,
        reportDetailed: (bindingId, report, sig) =>
          this.#reportAdapterStatusDetailed(
            bindingId,
            report,
            sig ?? effectiveSignal,
          ),
      });
    }
    syncRunnerRateLimitFromAdapterStatus(runner, update);
    return this.#reportAdapterStatusDetailed(
      runner.bindingId,
      buildAdapterStatusReport(update),
      effectiveSignal,
    );
  }

  async #readRunnerAdapterState(
    runner: ActiveRunner,
    signal?: AbortSignal,
  ): Promise<AdapterStateReadResult> {
    if (
      this.#stopped ||
      runner.controller.signal.aborted ||
      signal?.aborted ||
      this.#revokedBindings.has(runner.bindingId) ||
      this.#runners.get(runner.bindingId) !== runner
    ) {
      return { status: "not_found" };
    }
    const effectiveSig =
      signal && signal !== runner.controller.signal
        ? AbortSignal.any([runner.controller.signal, signal])
        : runner.controller.signal;
    const res = await readAuthoritativeBindingForIntentReconcile(
      this.#teamHub,
      runner.bindingId,
      effectiveSig,
    );
    if (res.status === "error") return { status: "error" };
    if (res.status === "missing") return { status: "not_found" };
    return { status: "ok", adapterState: res.binding.adapter_state };
  }

  #enqueueInbound(
    runner: ActiveRunner,
    msg: InboundChannelMessage,
  ): Promise<boolean> {
    const run = runner.inboundChain.then(() => {
      if (!this.#isRunnerLive(runner)) {
        throw new Error("Channel runner is no longer active");
      }
      return this.#handleInbound(runner, msg);
    });
    runner.inboundChain = run.catch(() => undefined);
    return run;
  }

  #enqueueReaction(
    runner: ActiveRunner,
    reaction: InboundChannelReaction,
  ): Promise<boolean> {
    const run = runner.inboundChain.then(async () => {
      if (
        !this.#isRunnerLive(runner) ||
        isPendingCardSuperseded(runner, runner.pendingCard)
      ) {
        return false;
      }
      const result = await this.#reactionApproval.handleReaction(
        this.#reactionRunnerView(runner),
        reaction,
        { allowShortcodes: true },
      );
      return result.patchPersisted;
    });
    runner.inboundChain = run.catch(() => undefined);
    return run;
  }

  #reactionRunnerView(runner: ActiveRunner) {
    return {
      bindingId: runner.bindingId,
      provider: runner.adapter.provider,
      get ownerExternalId() {
        return runner.ownerExternalId;
      },
      get pendingCard() {
        return runner.pendingCard;
      },
      set pendingCard(next: PendingCardState | undefined) {
        runner.pendingCard = next;
        runner.adapter.syncPendingCard?.(next);
      },
      sendNotice: (text: string) => this.#sendNotice(runner, text),
      setTypingBestEffort: (active: boolean) =>
        setRunnerTypingBestEffort(runner, active),
    };
  }

  #enqueueClaimPairing(
    runner: ActiveRunner,
    claim: PairingClaimInput,
  ): Promise<PairingClaimOutcome> {
    const run = runner.inboundChain.then(() =>
      this.#handleClaimPairing(runner, claim),
    );
    runner.inboundChain = run.catch(() => undefined);
    return run;
  }

  #shouldDeferCardCallback(
    runner: ActiveRunner,
    probe: CardCallbackDeferralProbe,
  ): boolean {
    if (!shouldDeferRunnerCardCallback(runner, probe)) return false;
    if (hasRecoverableQuestionWal(runner)) {
      this.#enqueueQuestionWalRecovery(runner);
    } else if (!runner.drainPromise) {
      void this.#drainOutbound(runner);
    }
    return true;
  }

  #enqueueCardAction(
    runner: ActiveRunner,
    action: InboundCardAction,
  ): Promise<CardActionOutcome> {
    if (!this.#isRunnerLive(runner, action.signal)) {
      return Promise.resolve("error");
    }
    const run = runner.inboundChain.then(() => {
      if (!this.#isRunnerLive(runner, action.signal)) {
        return "error" as const;
      }
      return this.#handleCardAction(runner, action);
    });
    runner.inboundChain = run.catch(() => undefined);
    return run;
  }

  #enqueueQuestionWalRecovery(runner: ActiveRunner): void {
    if (!this.#isRunnerLive(runner) || !hasRecoverableQuestionWal(runner)) {
      return;
    }
    const run = runner.inboundChain.then(async () => {
      if (!this.#isRunnerLive(runner) || !hasRecoverableQuestionWal(runner)) {
        return;
      }
      const res = await this.#reconcilePendingQuestionDeliveryNow(runner);
      if (
        res === "error" &&
        (hasRecoverableSentQuestionWal(runner) ||
          hasPendingZeroSendWalCleanup(runner) ||
          (!runner.retryTimer && hasResumableDispatchingQuestionWal(runner)))
      ) {
        this.#scheduleRunnerRetry(runner, 250);
      }
    });
    runner.inboundChain = run.catch(() => undefined);
  }

  #handleClaimPairing(
    runner: ActiveRunner,
    claim: PairingClaimInput,
  ): Promise<PairingClaimOutcome> {
    return executeRunnerPairingClaim(runner, claim, {
      teamHub: this.#teamHub,
      onClaimed: () => {
        void this.#drainOutbound(runner);
      },
    });
  }

  async #handleCardAction(
    runner: ActiveRunner,
    action: InboundCardAction,
  ): Promise<CardActionOutcome> {
    if (!this.#isRunnerLive(runner, action.signal)) {
      return "error";
    }
    if (hasRecoverableQuestionWal(runner)) {
      const walRecovery = await this.#reconcilePendingQuestionDeliveryNow(
        runner,
        action.signal,
      );
      if (walRecovery === "deferred") {
        return "error";
      }
      if (walRecovery === "error") {
        return this.#isRunnerLive(runner, action.signal) ? "deferred" : "error";
      }
      if (!this.#isRunnerLive(runner, action.signal)) {
        return "error";
      }
    }
    if (runner.handledCardExternalIds.has(action.externalId)) {
      return "stale";
    }
    const blockedAction = detectSupersededCardActionBlock(
      runner,
      action.externalId,
      action.decisionId,
    );
    if (blockedAction) {
      this.#logger.log(
        "warn",
        blockedAction.eventName,
        blockedAction.logFields,
      );
      this.#rememberHandledCard(runner, action.externalId);
      await this.#sendNotice(
        runner,
        "That prompt was already answered or changed in Linger.",
      );
      return "stale";
    }
    const mismatchOutcome = checkCardActionTargetState(runner, action);
    if (mismatchOutcome) {
      if (mismatchOutcome === "deferred" && !runner.drainPromise) {
        void this.#drainOutbound(runner);
      }
      return mismatchOutcome;
    }
    try {
      const result = await this.#tryHandlePendingCardReply(
        runner,
        action.externalId,
        action.senderExternalId,
        action.answerText,
        action.adapterStatePatch,
        true,
        buildExpectedCardTarget(action),
        action.signal,
      );
      if (!result.handled) {
        return "stale";
      }
      return result.outcomeKind ?? "submitted";
    } catch {
      return "error";
    }
  }

  #handleInbound(
    runner: ActiveRunner,
    msg: InboundChannelMessage,
  ): Promise<boolean> {
    return handleInboundChannelMessage(runner, msg, {
      teamHub: this.#teamHub,
      logger: this.#logger,
      drainOutbound: () => this.#drainOutbound(runner),
      resetRunnerForRoomSwitch: (newRoomId) => {
        this.#resetRunnerForRoomSwitch(runner, newRoomId);
      },
      rememberHandledCard: (id) => {
        this.#rememberHandledCard(runner, id);
      },
      sendNotice: (text) => this.#sendNotice(runner, text),
      setTypingBestEffort: (active) => {
        setRunnerTypingBestEffort(runner, active);
      },
      tryHandleEmojiReaction: async (
        inboundMsg,
        trimmedText,
        boundIntent,
        intentSnapshot,
      ) => {
        const mergedPatch =
          inboundMsg.adapterStatePatch || intentSnapshot
            ? {
                ...inboundMsg.adapterStatePatch,
                ...(intentSnapshot ? { inbound_intents: intentSnapshot } : {}),
              }
            : undefined;
        const reactionResult = await this.#reactionApproval.handleReaction(
          this.#reactionRunnerView(runner),
          {
            reactionEventId: inboundMsg.externalId,
            senderExternalId: inboundMsg.senderExternalId,
            emoji: trimmedText,
            ...(boundIntent
              ? {
                  targetDecisionId: boundIntent.decisionId,
                  expectedVersion: boundIntent.version,
                  ...(boundIntent.digest
                    ? { expectedPayloadDigest: boundIntent.digest }
                    : {}),
                }
              : {}),
            receivedAtMs: inboundMsg.receivedAtMs,
            ...(mergedPatch ? { adapterStatePatch: mergedPatch } : {}),
          },
          { allowShortcodes: false },
        );
        return {
          handled: reactionResult.handled,
          patchPersisted: reactionResult.patchPersisted,
          staleTarget:
            boundIntent !== undefined &&
            (reactionResult.outcome === "rejected_target_mismatch" ||
              reactionResult.outcome === "rejected_digest_mismatch" ||
              reactionResult.outcome === "ignored"),
          stopProcessing:
            reactionResult.outcome === "rejected_owner_mismatch" ||
            reactionResult.outcome === "rejected_missing_digest" ||
            reactionResult.outcome === "rejected_digest_mismatch" ||
            reactionResult.outcome === "rejected_unsupported_card",
        };
      },
      reconcilePendingQuestionDelivery: () =>
        this.#reconcilePendingQuestionDeliveryNow(runner),
      tryHandlePendingCardReply: (
        externalId,
        senderExternalId,
        trimmedText,
        adapterStatePatch,
        allowTextDecisionReply,
        expectedTarget,
      ) =>
        this.#tryHandlePendingCardReply(
          runner,
          externalId,
          senderExternalId,
          trimmedText,
          adapterStatePatch,
          allowTextDecisionReply,
          expectedTarget,
        ),
    });
  }

  #rememberHandledCard(runner: ActiveRunner, externalId: string): void {
    rememberBoundedSetEntry(
      runner.handledCardExternalIds,
      externalId,
      MAX_HANDLED_CARD_IDS,
    );
  }

  #pendingCardReplyContext(runner: ActiveRunner): PendingCardReplyContext {
    return {
      teamHub: this.#teamHub,
      logger: this.#logger,
      enforceOwnerMatch: true,
      rememberHandledCard: (id) => {
        this.#rememberHandledCard(runner, id);
      },
      sendNotice: (text) => this.#sendNotice(runner, text),
      setTypingBestEffort: (active) => {
        setRunnerTypingBestEffort(runner, active);
      },
      onBindingRevoked: (id) => {
        void this.revokeBinding(id, "teamhub_revoked");
      },
      scheduleRetry: (delayMs) => {
        this.#scheduleRunnerRetry(runner, delayMs);
      },
    };
  }

  async #reconcilePendingQuestionDeliveryNow(
    runner: ActiveRunner,
    callSignal?: AbortSignal,
  ): Promise<QuestionWalRecoveryResult> {
    const prevPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
    const ctx = this.#pendingCardReplyContext(runner);
    try {
      if (hasPendingZeroSendWalCleanup(runner)) {
        return await cleanupZeroSendQuestionWal(runner, ctx, callSignal);
      }
      if (hasResumableDispatchingQuestionWal(runner)) {
        return await resumePendingQuestionDelivery(runner, ctx, callSignal);
      }
      return await reconcilePendingQuestionDeliveryCommit(
        runner,
        ctx,
        undefined,
        callSignal,
      );
    } finally {
      this.#finalizeRoomEpochAfterCardReply(runner, prevPersistedRoom);
    }
  }

  #finalizeRoomEpochAfterCardReply(
    runner: ActiveRunner,
    prevPersistedRoom: string,
  ): void {
    const nextPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
    if (
      prevPersistedRoom !== "" &&
      nextPersistedRoom !== "" &&
      nextPersistedRoom !== prevPersistedRoom
    ) {
      runner.strictEpochRequired = true;
    }
    this.#syncRunnerConfirmedEpoch(runner);
  }

  async #tryHandlePendingCardReply(
    runner: ActiveRunner,
    externalId: string,
    senderExternalId: string,
    trimmedText: string,
    adapterStatePatch: Record<string, unknown> | undefined,
    allowTextDecisionReply: boolean,
    expectedTarget?: ExpectedPendingCardTarget,
    callSignal?: AbortSignal,
  ): Promise<PendingCardReplyResult> {
    const prevPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
    try {
      return await handlePendingCardReply(
        runner,
        {
          ...this.#pendingCardReplyContext(runner),
          enforceOwnerMatch: true,
        },
        externalId,
        senderExternalId,
        trimmedText,
        adapterStatePatch,
        allowTextDecisionReply,
        expectedTarget,
        callSignal,
      );
    } finally {
      this.#finalizeRoomEpochAfterCardReply(runner, prevPersistedRoom);
      if (
        hasRecoverableSentQuestionWal(runner) ||
        hasPendingZeroSendWalCleanup(runner)
      ) {
        this.#scheduleRunnerRetry(runner, 250);
      }
    }
  }

  #sendNotice(runner: ActiveRunner, text: string): Promise<void> {
    return sendAuthorizedRunnerNotice(runner, text, {
      teamHub: this.#teamHub,
      isLive: () => this.#isRunnerLive(runner),
      onBindingRevoked: (id) => {
        void this.revokeBinding(id, "teamhub_revoked");
      },
    });
  }

  #drainOutbound(runner: ActiveRunner): Promise<void> {
    if (this.#stopped || runner.controller.signal.aborted) {
      return Promise.resolve();
    }
    if (runner.drainPromise) {
      runner.drainQueued = true;
      return runner.drainPromise;
    }
    const promise = this.#runDrainLoop(runner)
      .catch((err) => {
        if (!this.#stopped && !runner.controller.signal.aborted) {
          this.#logger.log("error", "channels.outbound_drain_failed", {
            binding_id: runner.bindingId,
            error: String(err),
          });
        }
      })
      .finally(() => {
        runner.drainPromise = undefined;
        if (
          runner.drainQueued &&
          !this.#stopped &&
          !this.#paused &&
          !runner.controller.signal.aborted &&
          this.#runners.get(runner.bindingId) === runner
        ) {
          void this.#drainOutbound(runner);
        }
      });
    runner.drainPromise = promise;
    return promise;
  }

  #resetRunnerForRoomSwitch(runner: ActiveRunner, newRoomId: string): void {
    resetRunnerRoomState(runner, newRoomId);
  }

  #scheduleRunnerRetry(runner: ActiveRunner, delayMs: number): void {
    if (
      this.#stopped ||
      this.#paused ||
      runner.controller.signal.aborted ||
      this.#runners.get(runner.bindingId) !== runner
    ) {
      return;
    }
    if (runner.retryTimer) {
      clearTimeout(runner.retryTimer);
      runner.retryTimer = undefined;
    }
    const safeDelay = Math.max(50, Math.min(Math.ceil(delayMs), 600_000));
    runner.retryTimer = setTimeout(() => {
      runner.retryTimer = undefined;
      if (
        !this.#stopped &&
        !this.#paused &&
        !runner.controller.signal.aborted &&
        this.#runners.get(runner.bindingId) === runner
      ) {
        void this.#drainOutbound(runner);
      }
    }, safeDelay);
    runner.retryTimer.unref?.();
  }

  #runDrainLoop(runner: ActiveRunner): Promise<void> {
    return runSupervisorDrainLoop(runner, {
      teamHub: this.#teamHub,
      logger: this.#logger,
      isStopped: () => this.#stopped,
      isRevoked: (bindingId) => this.#revokedBindings.has(bindingId),
      confirmedBindingEpochs: this.#confirmedBindingEpochs,
      maxConfirmedEpochs: MAX_REVOKED_BINDINGS,
      syncRunnerConfirmedEpoch: (target) => {
        this.#syncRunnerConfirmedEpoch(target as ActiveRunner);
      },
      reconcileBestEffort: () => {
        this.#reconcileBestEffort();
      },
      setTypingBestEffort: (target, active) => {
        setRunnerTypingBestEffort(target, active);
      },
      scheduleRetry: (target, delayMs) => {
        if (target === runner) {
          this.#scheduleRunnerRetry(runner, delayMs);
        }
      },
      onBindingRevoked: (bindingId) => {
        void this.revokeBinding(bindingId, "teamhub_revoked");
      },
      enqueueQuestionWalRecovery: (target) => {
        this.#enqueueQuestionWalRecovery(target as ActiveRunner);
      },
      intentLedger: this.#intentLedger,
    });
  }
}

export function isSupportedChannelProvider(
  provider: string,
): provider is ChannelProvider {
  return defaultRegistrySingleton.has(provider);
}
