import { sleep } from "@linger/service-kit";
import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { isNodeAirgapBlockingOutbound } from "../airgap-runtime.js";
import type {
  CardActionOutcome,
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
  applyCommittedRoomTransition,
  deliverChannelEvent,
  parseOutboundEventProgress,
  verifyRunnerAuthorized,
  type OutboundRunnerState,
} from "./outbound-delivery.js";
import {
  handlePendingCardReply,
  type PendingCardReplyResult,
} from "./pending-card-reply.js";
import {
  bindingFingerprint,
  parseInboundIntents,
  parsePendingCardState,
  parsePendingCardTransition,
  parsePendingQuestionDeliveryProgress,
  resolveBindingBotKey,
  type BoundInboundIntent,
  type ExpectedPendingCardTarget,
  type PendingQuestionDeliveryProgress,
} from "./pending-card-codec.js";
import {
  buildRoomSwitchStatusReport,
  buildWatermarkAdvanceReport,
  findSupersedingQuestionWalForCard,
  hasConfirmedRoomEpoch,
  hydrateInitialRunnerRoomState,
  isPendingCardSuperseded,
  normalizeRoomEpoch,
  shouldIgnoreReconcileBindingSnapshot,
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

  #retireRunners(runners: readonly ActiveRunner[]): void {
    for (const runner of runners) {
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
    this.#retiredSnapshotInstanceIds.delete(id);
    this.#retiredSnapshotInstanceIds.add(id);
    while (
      this.#retiredSnapshotInstanceIds.size > MAX_RETIRED_SNAPSHOT_INSTANCES
    ) {
      const oldest = this.#retiredSnapshotInstanceIds.values().next().value;
      if (oldest === undefined) break;
      this.#retiredSnapshotInstanceIds.delete(oldest);
    }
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

    // Stop runners whose binding disappeared or changed credentials.
    const toStop: ActiveRunner[] = [];
    for (const [id, runner] of this.#runners) {
      const next = wanted.get(id);
      if (!next || bindingFingerprint(next) !== runner.fingerprint) {
        this.#runners.delete(id);
        this.#reactionApproval.clearBinding(id);
        toStop.push(runner);
      } else {
        const boundOwner = resolveBoundOwnerExternalId(next);
        if (boundOwner) runner.ownerExternalId = boundOwner;
        if (shouldIgnoreReconcileBindingSnapshot(runner, next)) {
          continue;
        }
        const nextRoomId = next.another_me_room_id || next.outbound_room_id;
        const roomSwitched =
          Boolean(nextRoomId && runner.roomId) && nextRoomId !== runner.roomId;
        const incomingEpoch = normalizeRoomEpoch(next.outbound_room_epoch);
        const snapshotEpochCurrent =
          incomingEpoch !== undefined
            ? runner.outboundRoomEpoch === undefined ||
              incomingEpoch >= runner.outboundRoomEpoch
            : !hasConfirmedRoomEpoch(runner) &&
              (runner.persistedOutboundRoomId === undefined ||
                next.outbound_room_id === runner.persistedOutboundRoomId ||
                roomSwitched);
        if (snapshotEpochCurrent) {
          runner.persistedOutboundRoomId = next.outbound_room_id;
          if (incomingEpoch !== undefined) {
            runner.outboundRoomEpoch = incomingEpoch;
            runner.outboundRoomEpochConfirmed = true;
          }
        }
        if (roomSwitched) {
          const hasMatchingPersistedWatermark =
            next.outbound_room_id === nextRoomId;
          const nextTransition = parsePendingCardTransition(
            next.adapter_state?.pending_card_transition,
          );
          const nextQuestionWal = parsePendingQuestionDeliveryProgress(
            next.adapter_state?.pending_question_delivery,
          );
          const nextProgress = parseOutboundEventProgress(
            next.adapter_state?.outbound_progress,
          );
          runner.roomId = nextRoomId;
          runner.outboundSeq = hasMatchingPersistedWatermark
            ? next.outbound_room_seq
            : 0;
          runner.outboundProgress =
            nextProgress && nextProgress.roomId === nextRoomId
              ? nextProgress
              : undefined;
          runner.armedCardProgressKey = undefined;
          runner.pendingCardTransition =
            nextTransition && nextTransition.roomId === nextRoomId
              ? nextTransition
              : undefined;
          runner.pendingQuestionDelivery =
            nextQuestionWal && nextQuestionWal.roomId === nextRoomId
              ? nextQuestionWal
              : undefined;
          runner.initialOutboundSynced = false;
          runner.pendingCard = hasMatchingPersistedWatermark
            ? parsePendingCardState(next.pending_card)
            : undefined;
          runner.adapter.syncPendingCard?.(
            isPendingCardSuperseded(runner, runner.pendingCard)
              ? undefined
              : runner.pendingCard,
          );
          runner.anotherMeActorId = next.another_me_actor_id;
          runner.humanActorId = next.human_actor_id;
          void this.#drainOutbound(runner);
        } else {
          if (
            snapshotEpochCurrent &&
            (!nextRoomId || next.outbound_room_id === nextRoomId) &&
            next.outbound_room_seq > runner.outboundSeq
          ) {
            runner.outboundSeq = next.outbound_room_seq;
          }
          runner.roomId = nextRoomId;
          runner.anotherMeActorId = next.another_me_actor_id;
          runner.humanActorId = next.human_actor_id;
        }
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
      isActive: () =>
        !this.#stopped &&
        !this.#paused &&
        !controller.signal.aborted &&
        !isNodeAirgapBlockingOutbound() &&
        !this.#revokedBindings.has(binding.id) &&
        this.#runners.get(binding.id) === runner,
      done: Promise.resolve(),
      roomId: hydrated.roomId,
      ownerExternalId: resolveBoundOwnerExternalId(binding),
      persistedOutboundRoomId: binding.outbound_room_id,
      outboundRoomEpoch: initialRoomEpoch ?? 0,
      outboundRoomEpochConfirmed: initialRoomEpoch !== undefined,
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
      inboundChain: Promise.resolve(),
      drainPromise: undefined,
      drainQueued: false,
      retryTimer: undefined,
    };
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
          this.#teamHub.reportStatus(runner.bindingId, {
            runtime_status: update.runtimeStatus,
            ...(update.errorCode === null
              ? { clear_error_code: true }
              : update.errorCode !== undefined
                ? { runtime_error_code: update.errorCode }
                : {}),
            ...(update.cooldownUntil === null
              ? { clear_cooldown: true }
              : update.cooldownUntil !== undefined
                ? { cooldown_until: update.cooldownUntil }
                : {}),
            ...(update.adapterStatePatch
              ? { adapter_state_patch: update.adapterStatePatch }
              : {}),
          }),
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

  #enqueueInbound(
    runner: ActiveRunner,
    msg: InboundChannelMessage,
  ): Promise<boolean> {
    const run = runner.inboundChain.then(() =>
      this.#handleInbound(runner, msg),
    );
    runner.inboundChain = run.catch(() => undefined);
    return run;
  }

  #enqueueReaction(
    runner: ActiveRunner,
    reaction: InboundChannelReaction,
  ): Promise<boolean> {
    const run = runner.inboundChain.then(async () => {
      if (isPendingCardSuperseded(runner, runner.pendingCard)) {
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

  #enqueueCardAction(
    runner: ActiveRunner,
    action: InboundCardAction,
  ): Promise<CardActionOutcome> {
    const run = runner.inboundChain.then(() =>
      this.#handleCardAction(runner, action),
    );
    runner.inboundChain = run.catch(() => undefined);
    return run;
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
    if (runner.handledCardExternalIds.has(action.externalId)) {
      return "stale";
    }
    const pendingTransition = runner.pendingCardTransition;
    const blockedByTransition = Boolean(
      pendingTransition && pendingTransition.decisionId !== action.decisionId,
    );
    const supersedingWal = blockedByTransition
      ? undefined
      : findSupersedingQuestionWalForCard(
          runner,
          action.decisionId,
          runner.pendingCard,
        );
    if (blockedByTransition || supersedingWal) {
      // An unsettled transition or higher-roomSeq question WAL targets a newer
      // card B: NEVER let a callback for earlier card A commit or overwrite WAL.
      this.#logger.log(
        "warn",
        blockedByTransition
          ? "channels.card_action_blocked_by_pending_transition"
          : "channels.card_action_blocked_by_newer_wal",
        {
          binding_id: runner.bindingId,
          external_id: action.externalId,
          action_decision_id: action.decisionId,
          ...(blockedByTransition && pendingTransition
            ? {
                pending_transition_decision_id: pendingTransition.decisionId,
                pending_transition_seq: pendingTransition.roomSeq,
              }
            : {
                wal_decision_id: supersedingWal?.decisionId,
                ...(supersedingWal?.roomSeq !== undefined
                  ? { wal_room_seq: supersedingWal.roomSeq }
                  : {}),
              }),
        },
      );
      this.#rememberHandledCard(runner, action.externalId);
      await this.#sendNotice(
        runner,
        "That prompt was already answered or changed in Linger.",
      );
      return "stale";
    }
    const card = runner.pendingCard;
    if (!card || card.decisionId !== action.decisionId) {
      return "stale";
    }
    if (
      action.expectedVersion !== undefined &&
      card.version !== action.expectedVersion
    ) {
      return "stale";
    }
    if (
      action.stepIndex !== undefined &&
      (card.kind !== "question" || card.currentIndex !== action.stepIndex)
    ) {
      return "stale";
    }
    try {
      const expectedTarget: ExpectedPendingCardTarget = {
        decisionId: action.decisionId,
        ...(action.expectedVersion !== undefined
          ? { version: action.expectedVersion }
          : {}),
        ...(action.stepIndex !== undefined
          ? { cardKind: "question" as const, stepIndex: action.stepIndex }
          : {}),
      };
      const result = await this.#tryHandlePendingCardReply(
        runner,
        action.externalId,
        action.senderExternalId,
        action.answerText,
        action.adapterStatePatch,
        true,
        expectedTarget,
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
      tryHandleEmojiReaction: async (inboundMsg, trimmedText) => {
        const reactionResult = await this.#reactionApproval.handleReaction(
          this.#reactionRunnerView(runner),
          {
            reactionEventId: inboundMsg.externalId,
            senderExternalId: inboundMsg.senderExternalId,
            emoji: trimmedText,
            receivedAtMs: inboundMsg.receivedAtMs,
            ...(inboundMsg.adapterStatePatch
              ? { adapterStatePatch: inboundMsg.adapterStatePatch }
              : {}),
          },
          { allowShortcodes: false },
        );
        return {
          handled: reactionResult.handled,
          patchPersisted: reactionResult.patchPersisted,
          stopProcessing:
            reactionResult.outcome === "rejected_owner_mismatch" ||
            reactionResult.outcome === "rejected_missing_digest" ||
            reactionResult.outcome === "rejected_digest_mismatch" ||
            reactionResult.outcome === "rejected_unsupported_card",
        };
      },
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
    runner.handledCardExternalIds.delete(externalId);
    runner.handledCardExternalIds.add(externalId);
    while (runner.handledCardExternalIds.size > MAX_HANDLED_CARD_IDS) {
      const oldest = runner.handledCardExternalIds.values().next().value;
      if (oldest === undefined) break;
      runner.handledCardExternalIds.delete(oldest);
    }
  }

  async #tryHandlePendingCardReply(
    runner: ActiveRunner,
    externalId: string,
    senderExternalId: string,
    trimmedText: string,
    adapterStatePatch: Record<string, unknown> | undefined,
    allowTextDecisionReply: boolean,
    expectedTarget?: ExpectedPendingCardTarget,
  ): Promise<PendingCardReplyResult> {
    return handlePendingCardReply(
      runner,
      {
        teamHub: this.#teamHub,
        logger: this.#logger,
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
      },
      externalId,
      senderExternalId,
      trimmedText,
      adapterStatePatch,
      allowTextDecisionReply,
      expectedTarget,
    );
  }

  async #sendNotice(runner: ActiveRunner, text: string): Promise<void> {
    if (
      runner.controller.signal.aborted ||
      isNodeAirgapBlockingOutbound() ||
      this.#revokedBindings.has(runner.bindingId)
    ) {
      return;
    }
    const authCtx = {
      teamHub: this.#teamHub,
      onBindingRevoked: (id: string) => {
        void this.revokeBinding(id, "teamhub_revoked");
      },
    };
    if (!(await verifyRunnerAuthorized(runner, authCtx))) {
      return;
    }
    const notice = await runner.adapter.sendText({
      text,
      roomSeq: runner.outboundSeq,
      signal: runner.controller.signal,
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
      });
    runner.drainPromise = promise;
    return promise;
  }

  #resetRunnerForRoomSwitch(runner: ActiveRunner, newRoomId: string): void {
    runner.roomId = newRoomId;
    runner.outboundSeq = 0;
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
    runner.pendingCardTransition = undefined;
    runner.pendingQuestionDelivery = undefined;
    runner.initialOutboundSynced = false;
    runner.pendingCard = undefined;
    runner.adapter.syncPendingCard?.(undefined);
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

  async #confirmRoomSwitch(
    runner: ActiveRunner,
    targetRoomId: string,
    nextSeq: number,
    clearStaleTransition = false,
  ): Promise<boolean> {
    if (!targetRoomId || runner.persistedOutboundRoomId === targetRoomId) {
      return true;
    }
    const { report, committedEpoch } = buildRoomSwitchStatusReport(
      runner,
      targetRoomId,
      nextSeq,
      clearStaleTransition,
    );
    const ok = await this.#teamHub.reportStatus(runner.bindingId, report);
    if (!ok || runner.roomId !== targetRoomId) {
      if (!ok) {
        this.#reconcileBestEffort();
      }
      return false;
    }
    if (!applyCommittedRoomTransition(runner, targetRoomId, committedEpoch)) {
      return false;
    }
    runner.outboundSeq = Math.max(runner.outboundSeq, nextSeq);
    if (clearStaleTransition) {
      runner.pendingCardTransition = undefined;
    }
    return true;
  }

  async #advanceWatermarkAndClearTransition(
    runner: ActiveRunner,
    eventRoomId: string,
    nextSeq: number,
    clearTransition: boolean,
  ): Promise<boolean> {
    const requestedEpoch = runner.outboundRoomEpoch;
    const {
      report,
      clearPreTransitionCard,
      clearPreTransitionQuestionDelivery,
    } = buildWatermarkAdvanceReport(
      runner,
      eventRoomId,
      nextSeq,
      clearTransition,
    );
    const ok = await this.#teamHub.reportStatus(runner.bindingId, report);
    if (
      !ok ||
      runner.roomId !== eventRoomId ||
      (requestedEpoch !== undefined &&
        runner.outboundRoomEpoch !== undefined &&
        runner.outboundRoomEpoch > requestedEpoch)
    ) {
      return false;
    }
    runner.outboundSeq = nextSeq;
    runner.persistedOutboundRoomId = eventRoomId;
    if (clearTransition) {
      runner.pendingCardTransition = undefined;
      if (clearPreTransitionCard) {
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
        if (clearPreTransitionQuestionDelivery) {
          runner.pendingQuestionDelivery = undefined;
        }
        runner.pendingCard = undefined;
        runner.adapter.syncPendingCard?.(undefined);
      }
    }
    return true;
  }

  async #runDrainLoop(runner: ActiveRunner): Promise<void> {
    const deliveryCtx = {
      teamHub: this.#teamHub,
      logger: this.#logger,
      setTypingBestEffort: (target: OutboundRunnerState, active: boolean) => {
        this.#setTypingBestEffort(target, active);
      },
      scheduleRetry: (target: OutboundRunnerState, delayMs: number) => {
        if (target === runner) {
          this.#scheduleRunnerRetry(runner, delayMs);
        }
      },
      onBindingRevoked: (bindingId: string) => {
        void this.revokeBinding(bindingId, "teamhub_revoked");
      },
    };
    do {
      runner.drainQueued = false;
      let hasMore = true;
      let drainedToTip = false;
      while (hasMore && !this.#stopped && !runner.controller.signal.aborted) {
        const previousSeq = runner.outboundSeq;
        const page = await this.#teamHub.listOutbound(
          runner.bindingId,
          runner.outboundSeq,
          50,
        );
        if (!page) {
          drainedToTip = false;
          break;
        }
        const eventRoomId = page.room_id;
        const switchedDuringFetch = Boolean(
          runner.roomId && eventRoomId !== runner.roomId,
        );
        runner.anotherMeActorId = page.another_me_actor_id;
        runner.humanActorId = page.human_actor_id;
        if (switchedDuringFetch) {
          this.#resetRunnerForRoomSwitch(runner, eventRoomId);
          if (previousSeq > 0) {
            // Re-fetch from seq 0 of the new Channel Room so early replies are not skipped.
            continue;
          }
        } else {
          runner.roomId = eventRoomId;
        }

        const roomWatermarkNeedsSync =
          runner.persistedOutboundRoomId !== eventRoomId;

        if (page.items.length === 0) {
          const clearStaleTransition = Boolean(
            runner.pendingCardTransition &&
            runner.pendingCardTransition.roomId === eventRoomId &&
            page.latest_room_seq >= runner.pendingCardTransition.roomSeq,
          );
          if (roomWatermarkNeedsSync) {
            const nextSeq = Math.max(page.latest_room_seq, runner.outboundSeq);
            const switched = await this.#confirmRoomSwitch(
              runner,
              eventRoomId,
              nextSeq,
              clearStaleTransition,
            );
            if (!switched) {
              drainedToTip = false;
              break;
            }
          } else if (
            page.latest_room_seq > runner.outboundSeq ||
            clearStaleTransition
          ) {
            const nextSeq = Math.max(page.latest_room_seq, runner.outboundSeq);
            const advanced = await this.#advanceWatermarkAndClearTransition(
              runner,
              eventRoomId,
              nextSeq,
              clearStaleTransition,
            );
            if (!advanced) {
              drainedToTip = false;
              break;
            }
          }
          if (!page.has_more || runner.outboundSeq <= previousSeq) {
            drainedToTip = !page.has_more;
            break;
          }
          continue;
        }

        // Pre-delivery CAS room-switch barrier: confirm cross-room switch in
        // TeamHub BEFORE sending any card or writing any WAL in the new room.
        if (roomWatermarkNeedsSync) {
          const switched = await this.#confirmRoomSwitch(
            runner,
            eventRoomId,
            runner.outboundSeq,
          );
          if (!switched) {
            drainedToTip = false;
            break;
          }
        }

        let blocked = false;
        let blockedAfterTipCardPersisted = false;
        for (let idx = 0; idx < page.items.length; idx += 1) {
          const event = page.items[idx]!;
          if (runner.roomId !== eventRoomId) {
            blocked = true;
            break;
          }
          const isTipEvent =
            !page.has_more &&
            idx === page.items.length - 1 &&
            event.room_seq >= page.latest_room_seq;
          const ok = await deliverChannelEvent(
            runner,
            event,
            isTipEvent
              ? {
                  ...deliveryCtx,
                  onTipCardPersisted: () => {
                    if (
                      runner.roomId === eventRoomId &&
                      !runner.pendingCardTransition &&
                      !(
                        runner.outboundProgress &&
                        runner.outboundProgress.cardSent &&
                        !runner.outboundProgress.cardPersisted
                      )
                    ) {
                      runner.initialOutboundSynced = true;
                    }
                  },
                }
              : deliveryCtx,
            eventRoomId,
          );
          if (!ok || runner.roomId !== eventRoomId) {
            blocked = true;
            // If this is the tip event in the room and its card was already
            // durably persisted (only trailing media paused, e.g. 429), the
            // active card state is already caught up with TeamHub.
            if (
              runner.roomId === eventRoomId &&
              isTipEvent &&
              !runner.pendingCardTransition &&
              runner.outboundProgress?.roomId === eventRoomId &&
              runner.outboundProgress.roomSeq === event.room_seq &&
              runner.outboundProgress.cardSent &&
              runner.outboundProgress.cardPersisted
            ) {
              blockedAfterTipCardPersisted = true;
            }
            break;
          }
          runner.persistedOutboundRoomId = eventRoomId;
        }
        if (blocked || runner.roomId !== eventRoomId) {
          drainedToTip = blockedAfterTipCardPersisted;
          break;
        }
        const clearTrailingTransition = Boolean(
          runner.pendingCardTransition &&
          runner.pendingCardTransition.roomId === eventRoomId &&
          page.latest_room_seq >= runner.pendingCardTransition.roomSeq,
        );
        if (
          page.latest_room_seq > runner.outboundSeq ||
          runner.persistedOutboundRoomId !== eventRoomId ||
          clearTrailingTransition
        ) {
          const nextSeq = Math.max(page.latest_room_seq, runner.outboundSeq);
          const advanced = await this.#advanceWatermarkAndClearTransition(
            runner,
            eventRoomId,
            nextSeq,
            clearTrailingTransition,
          );
          if (!advanced) {
            drainedToTip = false;
            break;
          }
        }
        if (!page.has_more) {
          drainedToTip = true;
        }
        hasMore = page.has_more && runner.outboundSeq > previousSeq;
      }
      if (
        drainedToTip &&
        !runner.pendingCardTransition &&
        !(
          runner.outboundProgress &&
          runner.outboundProgress.cardSent &&
          !runner.outboundProgress.cardPersisted
        )
      ) {
        runner.initialOutboundSynced = true;
      }
    } while (
      runner.drainQueued &&
      !this.#stopped &&
      !runner.controller.signal.aborted
    );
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
