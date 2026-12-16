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
import {
  isRateLimitErrorCode,
  syncRunnerRateLimitFromAdapterStatus,
} from "./outbound-delivery-helpers.js";
import { runConditionalAdapterStatusClear } from "./outbound-delivery-wal.js";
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
  resolveBindingBotKey,
  type BoundInboundIntent,
  type ExpectedPendingCardTarget,
  type PendingQuestionDeliveryProgress,
} from "./pending-card-codec.js";
import { runSupervisorDrainLoop } from "./supervisor-drain.js";
import {
  applyReconciledBindingRoomUpdate,
  buildAdapterStatusReport,
  buildExpectedCardTarget,
  buildStaleBindingSnapshotLogFields,
  checkCardActionTargetState,
  detectSupersededCardActionBlock,
  hasConfirmedRoomEpoch,
  hasPendingZeroSendWalCleanup,
  hasRecoverableQuestionWal,
  hasRecoverableSentQuestionWal,
  hasResumableDispatchingQuestionWal,
  hydrateInitialRunnerRoomState,
  isPendingCardSuperseded,
  normalizeRoomEpoch,
  recordConfirmedBindingEpochEntry,
  rememberBoundedSetEntry,
  resetRunnerRoomState,
  shouldDeferRunnerCardCallback,
  shouldIgnoreBindingSnapshotForConfirmedEpoch,
  shouldIgnoreReconcileBindingSnapshot,
  type ConfirmedBindingEpoch,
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
 * drains Another Me Channel Room outbound events without storing local state on disk.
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
  readonly #retiredSnapshotInstanceIds = new Set<string>();
  readonly #stopController = new AbortController();
  #runnerGenerationSeq = 0;
  #snapshotInstanceId: string | undefined;
  #snapshotEpoch = 0;
  #localRevokeSeq = 0;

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

  #retireRunners(runners: readonly ActiveRunner[]): void {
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
      const settled = Promise.allSettled(pending).finally(() => {
        this.#stoppingRunners.delete(settled);
        const byBinding = this.#stoppingByBinding.get(runner.bindingId);
        if (byBinding) {
          byBinding.delete(settled);
          if (byBinding.size === 0) {
            this.#stoppingByBinding.delete(runner.bindingId);
          }
        }
      });
      this.#stoppingRunners.add(settled);
      let byBinding = this.#stoppingByBinding.get(runner.bindingId);
      if (!byBinding) {
        byBinding = new Set();
        this.#stoppingByBinding.set(runner.bindingId, byBinding);
      }
      byBinding.add(settled);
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
    this.#stopPromise = Promise.allSettled(pending).then(() => undefined);
    return this.#stopPromise;
  }

  #retireSnapshotInstanceId(id: string | undefined): void {
    if (!id) return;
    rememberBoundedSetEntry(
      this.#retiredSnapshotInstanceIds,
      id,
      MAX_RETIRED_SNAPSHOT_INSTANCES,
    );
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

  async #reconcileLoop(): Promise<number> {
    let count = this.#runners.size;
    let staleRetries = 0;
    let revokeRetries = 0;
    while (!this.#stopped && !this.#paused) {
      this.#reconcileQueued = false;
      const result = await this.#reconcileOnce();
      count = result.activeCount;
      if (this.#stopped || this.#paused) break;

      if (result.retryReason === "stale_epoch") {
        staleRetries += 1;
        if (staleRetries > MAX_RECONCILE_STALE_RETRIES) {
          this.#logger.log("warn", "channels.reconcile_stale_retry_capped", {
            current_epoch: this.#snapshotEpoch,
            ...(this.#snapshotInstanceId
              ? { instance_id: this.#snapshotInstanceId }
              : {}),
            attempts: staleRetries,
          });
          break;
        }
        const delayMs = Math.min(
          this.#reconcileRetryBaseMs * 2 ** (staleRetries - 1),
          MAX_RECONCILE_RETRY_BACKOFF_MS,
        );
        await sleep(delayMs, this.#stopController.signal).catch(
          () => undefined,
        );
        continue;
      }

      if (result.retryReason === "revoke_race") {
        revokeRetries += 1;
        if (revokeRetries > MAX_RECONCILE_REVOKE_RETRIES) {
          break;
        }
        if (revokeRetries > 1) {
          const delayMs = Math.min(
            this.#reconcileRetryBaseMs * 2 ** (revokeRetries - 2),
            MAX_RECONCILE_RETRY_BACKOFF_MS,
          );
          await sleep(delayMs, this.#stopController.signal).catch(
            () => undefined,
          );
        }
        continue;
      }

      staleRetries = 0;
      revokeRetries = 0;
      if (!this.#reconcileQueued) {
        break;
      }
    }
    return count;
  }

  async #reconcileOnce(): Promise<{
    readonly activeCount: number;
    readonly retryReason?: "stale_epoch" | "revoke_race";
  }> {
    if (this.#stopped || this.#paused) return { activeCount: 0 };
    const snapshotStartRevokeSeq = this.#localRevokeSeq;
    const snapshot: EnabledBindingsSnapshot | undefined = this.#teamHub
      .listEnabledBindingsSnapshot
      ? await this.#teamHub.listEnabledBindingsSnapshot()
      : await this.#teamHub
          .listEnabledBindings()
          .then((bindings) => (bindings ? { bindings } : undefined));
    if (!snapshot) return { activeCount: this.#runners.size };
    if (this.#stopped || this.#paused) return { activeCount: 0 };

    const incomingInstanceId = snapshot.instanceId?.trim() || undefined;
    if (incomingInstanceId !== undefined) {
      if (this.#retiredSnapshotInstanceIds.has(incomingInstanceId)) {
        this.#logger.log("warn", "channels.stale_reconcile_instance_ignored", {
          snapshot_instance_id: incomingInstanceId,
          current_instance_id: this.#snapshotInstanceId,
        });
        return {
          activeCount: this.#runners.size,
          retryReason: "stale_epoch",
        };
      }
      if (
        this.#snapshotInstanceId !== undefined &&
        incomingInstanceId !== this.#snapshotInstanceId
      ) {
        // TeamHub restarted with a new boot instanceId: reset local epoch
        // baseline and accept the latest snapshot without a stale retry loop.
        this.#logger.log("info", "channels.reconcile_instance_changed", {
          previous_instance_id: this.#snapshotInstanceId,
          next_instance_id: incomingInstanceId,
          previous_epoch: this.#snapshotEpoch,
          next_epoch: snapshot.epoch ?? 0,
        });
        this.#retireSnapshotInstanceId(this.#snapshotInstanceId);
        this.#snapshotInstanceId = incomingInstanceId;
        this.#snapshotEpoch = snapshot.epoch ?? 0;
      } else if (this.#snapshotInstanceId === undefined) {
        this.#snapshotInstanceId = incomingInstanceId;
      }
    }

    if (snapshot.epoch !== undefined && snapshot.epoch < this.#snapshotEpoch) {
      this.#logger.log("warn", "channels.stale_reconcile_snapshot_ignored", {
        snapshot_epoch: snapshot.epoch,
        current_epoch: this.#snapshotEpoch,
        ...(incomingInstanceId ? { instance_id: incomingInstanceId } : {}),
      });
      return {
        activeCount: this.#runners.size,
        retryReason: "stale_epoch",
      };
    }
    if (snapshot.epoch !== undefined && snapshot.epoch > this.#snapshotEpoch) {
      this.#snapshotEpoch = snapshot.epoch;
    }
    if (this.#localRevokeSeq !== snapshotStartRevokeSeq) {
      // A binding revocation landed while this snapshot was in flight; re-fetch
      // a post-revocation snapshot instead of starting anything from stale state.
      return {
        activeCount: this.#runners.size,
        retryReason: "revoke_race",
      };
    }
    const bindings = snapshot.bindings;

    const wanted = new Map<string, InternalIMChannelBinding>();
    const seenBotKeys = new Set<string>();
    for (const binding of bindings) {
      if (!binding.enabled) continue;
      if (this.#revokedBindings.has(binding.id)) {
        this.#logger.log(
          "warn",
          "channels.revoked_binding_skipped_in_reconcile",
          {
            binding_id: binding.id,
            provider: binding.provider,
          },
        );
        continue;
      }
      const botKey = resolveBindingBotKey(binding);
      if (botKey) {
        if (seenBotKeys.has(botKey)) {
          this.#logger.log("warn", "channels.duplicate_active_bot_skipped", {
            binding_id: binding.id,
            provider: binding.provider,
          });
          continue;
        }
        seenBotKeys.add(botKey);
      }
      wanted.set(binding.id, binding);
    }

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
    const hydrated = hydrateInitialRunnerRoomState(binding);
    const initialInboundIntents = parseInboundIntents(
      binding.adapter_state?.inbound_intents,
      MAX_INBOUND_INTENTS,
    );
    const initialRoomEpoch = normalizeRoomEpoch(binding.outbound_room_epoch);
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
      pendingCardTransition: hydrated.pendingCardTransition,
      initialOutboundSynced: false,
      handledCardExternalIds: new Set<string>(),
      inboundIntents: initialInboundIntents,
      persistedInboundIntentIds: new Set(initialInboundIntents.keys()),
      pendingQuestionDelivery: hydrated.pendingQuestionDelivery,
      initialActiveCardRef: hydrated.initialActiveCardRef,
      inFlightRoomSwitchTarget: undefined,
      activeOutboundRateLimitErrorCode:
        binding.runtime_status === "cooldown" &&
        isRateLimitErrorCode(binding.runtime_error_code)
          ? binding.runtime_error_code
          : undefined,
      activeOutboundRateLimitCooldownUntil:
        binding.runtime_status === "cooldown" &&
        isRateLimitErrorCode(binding.runtime_error_code) &&
        typeof binding.cooldown_until === "string"
          ? binding.cooldown_until
          : undefined,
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
    if (this.#teamHub.reportStatusDetailed) {
      return this.#teamHub.reportStatusDetailed(bindingId, report, signal);
    }
    const ok = await this.#teamHub.reportStatus(bindingId, report);
    return ok ? { ok: true } : { ok: false, reason: "uncertain", status: 0 };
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
    const snapshot = this.#teamHub.listEnabledBindingsSnapshot
      ? await this.#teamHub.listEnabledBindingsSnapshot(effectiveSig)
      : await this.#teamHub
          .listEnabledBindings(effectiveSig)
          .then((bindings) => (bindings ? { bindings } : undefined));
    if (!snapshot) return { status: "error" };
    const current = snapshot.bindings.find(
      (entry) => entry.id === runner.bindingId && entry.enabled,
    );
    if (!current) return { status: "not_found" };
    return { status: "ok", adapterState: current.adapter_state };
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
        this.#setTypingBestEffort(runner, active),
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

  async #handleClaimPairing(
    runner: ActiveRunner,
    claim: PairingClaimInput,
  ): Promise<PairingClaimOutcome> {
    if (!this.#teamHub.claimPairing) {
      return { claimed: false, reason: "error" };
    }
    const result = await this.#teamHub.claimPairing(runner.bindingId, {
      sender_external_id: claim.senderExternalId,
      code: claim.code,
      ...(claim.remoteDisplayName
        ? { remote_display_name: claim.remoteDisplayName }
        : {}),
      ...(claim.adapterStatePatch
        ? { adapter_state_patch: claim.adapterStatePatch }
        : {}),
    });
    if (!result.ok) {
      if (result.retryable) {
        throw new Error(
          `TeamHub pairing claim failed (HTTP ${String(result.status)})`,
        );
      }
      return { claimed: false, reason: "error" };
    }
    if (result.value.claimed) {
      if (result.value.remote_user_id) {
        runner.ownerExternalId = result.value.remote_user_id;
      }
      void this.#drainOutbound(runner);
    }
    return {
      claimed: result.value.claimed,
      ...(result.value.remote_user_id
        ? { remoteUserId: result.value.remote_user_id }
        : {}),
      ...(result.value.reason ? { reason: result.value.reason } : {}),
    };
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
        this.#setTypingBestEffort(runner, active);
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
        this.#setTypingBestEffort(runner, active);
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

  async #sendNotice(runner: ActiveRunner, text: string): Promise<void> {
    if (!this.#isRunnerLive(runner)) {
      return;
    }
    const authCtx = {
      teamHub: this.#teamHub,
      onBindingRevoked: (id: string) => {
        void this.revokeBinding(id, "teamhub_revoked");
      },
    };
    const checkNoticeAuth = (sig?: AbortSignal) =>
      verifyRunnerAuthorized(
        sig && sig !== runner.signal
          ? {
              ...runner,
              signal: AbortSignal.any([runner.controller.signal, sig]),
            }
          : runner,
        authCtx,
      );
    if (!(await checkNoticeAuth(runner.controller.signal))) {
      return;
    }
    const notice = await runner.adapter.sendText({
      text,
      roomSeq: runner.outboundSeq,
      signal: runner.controller.signal,
      beforeAttempt: checkNoticeAuth,
    });
    if (notice.ok && notice.adapterStatePatch) {
      await this.#teamHub.reportStatus(runner.bindingId, {
        adapter_state_patch: notice.adapterStatePatch,
      });
    }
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
        this.#setTypingBestEffort(target, active);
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
    });
  }

  #setTypingBestEffort(runner: OutboundRunnerState, active: boolean): void {
    if (
      !runner.adapter.capabilities.supportsTyping ||
      !runner.adapter.setTyping ||
      runner.signal?.aborted ||
      isNodeAirgapBlockingOutbound()
    ) {
      return;
    }
    try {
      void Promise.resolve(
        runner.adapter.setTyping(active, runner.signal),
      ).catch(() => undefined);
    } catch {
      // Typing indicator is best-effort and must not block delivery.
    }
  }
}

export function isSupportedChannelProvider(
  provider: string,
): provider is ChannelProvider {
  return defaultRegistrySingleton.has(provider);
}
