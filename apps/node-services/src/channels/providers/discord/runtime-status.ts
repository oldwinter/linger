import { isNodeAirgapBlockingOutbound } from "../../../airgap-runtime.js";
import type {
  AdapterRunContext,
  AdapterStatusUpdate,
  AdapterStatusWriteOutcome,
  AuthoritativeChannelRuntimeState,
  ChannelRuntimeStatus,
  SendPreflight,
} from "../../adapter.js";
import { writeAdapterStatusDetailed } from "./checkbox-sync.js";

const COOLDOWN_RECOVERY_MARGIN_MS = 50;
const MAX_RECOVERY_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_RECOVERY_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_RECOVERY_RETRY_MAX_DELAY_MS = 30_000;
const DEFAULT_MAX_RECOVERY_TRANSIENT_RETRIES = 6;

const NON_CLEARABLE_DISCORD_ERROR_CODES = new Set<string>([
  "DISCORD_AMBIGUOUS_DELIVERY",
  "CHANNEL_AMBIGUOUS_DELIVERY",
  "DISCORD_DM_BLOCKED",
  "DISCORD_FORBIDDEN",
  "DISCORD_UNAUTHORIZED",
  "DISCORD_DISALLOWED_INTENTS",
  "DISCORD_INVALID_INTENTS",
  "DISCORD_GATEWAY_FATAL",
]);

function isClearableDiscordRuntimeSnapshot(
  state: AuthoritativeChannelRuntimeState,
  nowMs: number,
  targetStatus: ChannelRuntimeStatus,
): boolean {
  if (state.cooldownUntil) {
    const parsedUntil = Date.parse(state.cooldownUntil);
    if (Number.isFinite(parsedUntil) && parsedUntil > nowMs) {
      return false;
    }
  }
  if (
    state.runtimeStatus === "auth_expired" ||
    state.runtimeStatus === "conflict"
  ) {
    return false;
  }
  if (
    state.errorCode &&
    NON_CLEARABLE_DISCORD_ERROR_CODES.has(state.errorCode)
  ) {
    return false;
  }
  if (targetStatus !== "connected" && state.runtimeStatus === "connected") {
    return true;
  }
  return (
    state.runtimeStatus === "starting" ||
    state.runtimeStatus === "disconnected" ||
    state.runtimeStatus === "cooldown" ||
    state.runtimeStatus === "error"
  );
}

function parseFutureCooldownMs(
  cooldownUntil: string | undefined,
  nowMs: number,
): number | undefined {
  if (!cooldownUntil) return undefined;
  const parsed = Date.parse(cooldownUntil);
  return Number.isFinite(parsed) && parsed > nowMs ? parsed : undefined;
}

/**
 * Owns Discord runtime status, monotonic 429 cooldown tracking, guarded
 * conditional status writes (both `connected` recovery and transient network
 * errors), and the generation-bound single-shot post-cooldown recovery timer.
 */
export class DiscordRuntimeStatusController {
  readonly #nowMs: () => number;
  readonly #recoveryRetryBaseDelayMs: number;
  readonly #recoveryRetryMaxDelayMs: number;
  readonly #maxRecoveryTransientRetries: number;

  #cooldownUntilMs: number;
  #rateLimitGeneration: number;
  #connectionGeneration = 0;
  #connectionAbortController = new AbortController();
  #cooldownRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  #cooldownRecoveryAbortCleanup: (() => void) | undefined;
  #cooldownRecoveryPromise: Promise<void> | undefined;
  #fatalErrorCode: string | undefined;
  #fatalRuntimeStatus: "auth_expired" | "error" | undefined;

  constructor(options: {
    readonly initialCooldownUntilMs?: number;
    readonly nowMs: () => number;
    readonly recoveryRetryBaseDelayMs?: number;
    readonly recoveryRetryMaxDelayMs?: number;
    readonly maxRecoveryTransientRetries?: number;
  }) {
    this.#nowMs = options.nowMs;
    this.#recoveryRetryBaseDelayMs = Math.max(
      1,
      Math.floor(
        options.recoveryRetryBaseDelayMs ??
          DEFAULT_RECOVERY_RETRY_BASE_DELAY_MS,
      ),
    );
    this.#recoveryRetryMaxDelayMs = Math.max(
      this.#recoveryRetryBaseDelayMs,
      Math.floor(
        options.recoveryRetryMaxDelayMs ?? DEFAULT_RECOVERY_RETRY_MAX_DELAY_MS,
      ),
    );
    this.#maxRecoveryTransientRetries = Math.max(
      0,
      Math.floor(
        options.maxRecoveryTransientRetries ??
          DEFAULT_MAX_RECOVERY_TRANSIENT_RETRIES,
      ),
    );
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;
    this.#rateLimitGeneration = this.#cooldownUntilMs > 0 ? 1 : 0;
  }

  get hasFatalError(): boolean {
    return this.#fatalErrorCode !== undefined;
  }

  get rateLimitGeneration(): number {
    return this.#rateLimitGeneration;
  }

  get connectionGeneration(): number {
    return this.#connectionGeneration;
  }

  get cooldownUntilMs(): number {
    return this.#cooldownUntilMs;
  }

  preflight(): SendPreflight | undefined {
    if (this.#fatalErrorCode && this.#fatalRuntimeStatus) {
      return {
        ok: false,
        errorCode: this.#fatalErrorCode,
        runtimeStatus: this.#fatalRuntimeStatus,
      };
    }
    const remainingCooldown = this.#cooldownUntilMs - this.#nowMs();
    if (remainingCooldown > 0) {
      return {
        ok: false,
        errorCode: "DISCORD_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: Math.ceil(remainingCooldown / 1000),
        cooldownUntil: new Date(this.#cooldownUntilMs).toISOString(),
      };
    }
    return undefined;
  }

  setFatalError(
    errorCode: string,
    runtimeStatus: "auth_expired" | "error",
  ): void {
    this.#fatalErrorCode = errorCode;
    this.#fatalRuntimeStatus = runtimeStatus;
    this.invalidateConnection();
  }

  recordRateLimitCooldown(nextUntilMs: number): void {
    this.#rateLimitGeneration += 1;
    this.#cancelRecoveryTimer();
    if (nextUntilMs > this.#cooldownUntilMs) {
      this.#cooldownUntilMs = nextUntilMs;
    }
  }

  clearCooldownIfUnchanged(capturedRateLimitGen: number): void {
    if (this.#rateLimitGeneration === capturedRateLimitGen) {
      this.#cooldownUntilMs = 0;
    }
  }

  #advanceConnectionEpoch(createFresh: boolean): {
    readonly connGen: number;
    readonly epochSignal: AbortSignal;
  } {
    const connGen = ++this.#connectionGeneration;
    if (!this.#connectionAbortController.signal.aborted) {
      this.#connectionAbortController.abort();
    }
    if (createFresh) {
      this.#connectionAbortController = new AbortController();
    }
    this.#cancelRecoveryTimer();
    return { connGen, epochSignal: this.#connectionAbortController.signal };
  }

  #combineEpochSignal(
    runSignal: AbortSignal,
    ctxSignal: AbortSignal,
    epochSignal: AbortSignal,
  ): AbortSignal {
    const signals: AbortSignal[] = [runSignal];
    if (ctxSignal !== runSignal) signals.push(ctxSignal);
    if (epochSignal !== runSignal && epochSignal !== ctxSignal) {
      signals.push(epochSignal);
    }
    return signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
  }

  invalidateConnection(): void {
    this.#advanceConnectionEpoch(false);
  }

  async waitForPendingRecovery(): Promise<void> {
    await (this.#cooldownRecoveryPromise ?? Promise.resolve());
  }

  async handleReady(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
  ): Promise<void> {
    this.#fatalErrorCode = undefined;
    this.#fatalRuntimeStatus = undefined;
    const { connGen, epochSignal } = this.#advanceConnectionEpoch(true);
    await this.#reconcileConnectedAfterReady(
      ctx,
      runSignal,
      connGen,
      epochSignal,
      0,
    );
  }

  async handleFatalError(
    ctx: AdapterRunContext,
    params: {
      readonly errorCode: string;
      readonly runtimeStatus: "auth_expired" | "error";
    },
  ): Promise<void> {
    this.setFatalError(params.errorCode, params.runtimeStatus);
    const capturedRateLimitGen = this.#rateLimitGeneration;
    await ctx.onStatus({
      runtimeStatus: params.runtimeStatus,
      errorCode: params.errorCode,
      cooldownUntil: null,
    });
    this.clearCooldownIfUnchanged(capturedRateLimitGen);
  }

  async handleTransientError(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
    params: {
      readonly errorCode: string;
      readonly runtimeStatus: "error" | "cooldown";
      readonly cooldownUntil?: string;
    },
  ): Promise<void> {
    const { connGen, epochSignal } = this.#advanceConnectionEpoch(true);
    if (params.cooldownUntil) {
      const parsed = Date.parse(params.cooldownUntil);
      if (Number.isFinite(parsed)) {
        this.recordRateLimitCooldown(parsed);
      }
      await ctx.onStatus({
        runtimeStatus: params.runtimeStatus,
        errorCode: params.errorCode,
        cooldownUntil: params.cooldownUntil,
      });
      return;
    }
    const capturedRateLimitGen = this.#rateLimitGeneration;
    const capturedCooldownUntilMs = this.#cooldownUntilMs;
    if (capturedCooldownUntilMs > this.#nowMs()) {
      // Never allow a transient network error to overwrite an active future
      // 429 cooldown already tracked locally.
      return;
    }
    const combinedSignal = this.#combineEpochSignal(
      runSignal,
      ctx.signal,
      epochSignal,
    );
    const isStillCurrent = (): boolean =>
      !combinedSignal.aborted &&
      !isNodeAirgapBlockingOutbound() &&
      this.#connectionGeneration === connGen &&
      this.#rateLimitGeneration === capturedRateLimitGen &&
      this.#fatalErrorCode === undefined;

    if (!isStillCurrent()) {
      return;
    }
    let res = await writeAdapterStatusDetailed(
      ctx,
      {
        runtimeStatus: params.runtimeStatus,
        errorCode: params.errorCode,
        cooldownUntil: null,
        conditionalRuntimeClear: true,
        expectedConnectionGeneration: connGen,
        ...(capturedCooldownUntilMs > 0
          ? {
              expectedRuntimeStatus: "cooldown" as const,
              expectedRuntimeErrorCode: "DISCORD_RATE_LIMITED",
              expectedCooldownUntil: new Date(
                capturedCooldownUntilMs,
              ).toISOString(),
            }
          : {
              expectedRuntimeStatus: "connected" as const,
              expectedRuntimeErrorCode: "",
              expectedCooldownAbsent: true,
            }),
      },
      combinedSignal,
    );
    if (!isStillCurrent()) {
      return;
    }
    if (res.ok && res.runtimeCleared === false && res.runtimeState) {
      const snapshot = res.runtimeState;
      const futureMs = parseFutureCooldownMs(
        snapshot.cooldownUntil,
        this.#nowMs(),
      );
      if (futureMs !== undefined) {
        this.recordRateLimitCooldown(futureMs);
        return;
      }
      if (
        isClearableDiscordRuntimeSnapshot(
          snapshot,
          this.#nowMs(),
          params.runtimeStatus,
        )
      ) {
        if (!isStillCurrent()) {
          return;
        }
        res = await writeAdapterStatusDetailed(
          ctx,
          {
            runtimeStatus: params.runtimeStatus,
            errorCode: params.errorCode,
            cooldownUntil: null,
            conditionalRuntimeClear: true,
            expectedConnectionGeneration: connGen,
            expectedRuntimeStatus: snapshot.runtimeStatus,
            expectedRuntimeErrorCode: snapshot.errorCode ?? "",
            ...(snapshot.cooldownUntil
              ? { expectedCooldownUntil: snapshot.cooldownUntil }
              : { expectedCooldownAbsent: true }),
          },
          combinedSignal,
        );
        if (!isStillCurrent()) {
          return;
        }
      }
    }
    if (res.ok && res.runtimeCleared !== false) {
      this.clearCooldownIfUnchanged(capturedRateLimitGen);
      return;
    }
    const futureMs = parseFutureCooldownMs(
      res.runtimeState?.cooldownUntil,
      this.#nowMs(),
    );
    if (futureMs !== undefined) {
      this.recordRateLimitCooldown(futureMs);
    }
  }

  #cancelRecoveryTimer(): void {
    if (this.#cooldownRecoveryTimer !== undefined) {
      clearTimeout(this.#cooldownRecoveryTimer);
      this.#cooldownRecoveryTimer = undefined;
    }
    if (this.#cooldownRecoveryAbortCleanup !== undefined) {
      const cleanup = this.#cooldownRecoveryAbortCleanup;
      this.#cooldownRecoveryAbortCleanup = undefined;
      cleanup();
    }
  }

  #scheduleRecoveryTimer(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
    connGen: number,
    epochSignal: AbortSignal,
    rateLimitGen: number,
    targetCooldownUntilMs: number,
  ): void {
    const rawDelay =
      targetCooldownUntilMs - this.#nowMs() + COOLDOWN_RECOVERY_MARGIN_MS;
    this.#scheduleRecoveryTimerWithDelay(
      ctx,
      runSignal,
      connGen,
      epochSignal,
      rateLimitGen,
      rawDelay,
      0,
    );
  }

  #scheduleRecoveryTimerWithDelay(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
    connGen: number,
    epochSignal: AbortSignal,
    rateLimitGen: number,
    rawDelayMs: number,
    transientAttempt: number,
  ): void {
    this.#cancelRecoveryTimer();
    if (
      runSignal.aborted ||
      ctx.signal.aborted ||
      epochSignal.aborted ||
      isNodeAirgapBlockingOutbound() ||
      this.#connectionGeneration !== connGen ||
      this.#rateLimitGeneration !== rateLimitGen ||
      this.#fatalErrorCode !== undefined
    ) {
      return;
    }
    const delayMs = Math.min(
      Math.max(1, Math.ceil(rawDelayMs)),
      MAX_RECOVERY_TIMER_DELAY_MS,
    );
    const onAbort = (): void => {
      this.#cancelRecoveryTimer();
    };
    const abortSignals: AbortSignal[] = [runSignal];
    if (ctx.signal !== runSignal) abortSignals.push(ctx.signal);
    if (epochSignal !== runSignal && epochSignal !== ctx.signal) {
      abortSignals.push(epochSignal);
    }
    for (const sig of abortSignals) {
      sig.addEventListener("abort", onAbort, { once: true });
    }
    this.#cooldownRecoveryAbortCleanup = () => {
      for (const sig of abortSignals) {
        sig.removeEventListener("abort", onAbort);
      }
    };
    const timer = setTimeout(() => {
      if (this.#cooldownRecoveryTimer === timer) {
        this.#cooldownRecoveryTimer = undefined;
        if (this.#cooldownRecoveryAbortCleanup !== undefined) {
          const cleanup = this.#cooldownRecoveryAbortCleanup;
          this.#cooldownRecoveryAbortCleanup = undefined;
          cleanup();
        }
      }
      if (
        runSignal.aborted ||
        ctx.signal.aborted ||
        epochSignal.aborted ||
        isNodeAirgapBlockingOutbound() ||
        this.#connectionGeneration !== connGen ||
        this.#rateLimitGeneration !== rateLimitGen ||
        this.#fatalErrorCode !== undefined
      ) {
        return;
      }
      if (this.#cooldownUntilMs > this.#nowMs()) {
        this.#scheduleRecoveryTimer(
          ctx,
          runSignal,
          connGen,
          epochSignal,
          rateLimitGen,
          this.#cooldownUntilMs,
        );
        return;
      }
      const recoveryPromise = this.#reconcileConnectedAfterReady(
        ctx,
        runSignal,
        connGen,
        epochSignal,
        transientAttempt,
      )
        .catch(() => undefined)
        .finally(() => {
          if (this.#cooldownRecoveryPromise === recoveryPromise) {
            this.#cooldownRecoveryPromise = undefined;
          }
        });
      this.#cooldownRecoveryPromise = recoveryPromise;
    }, delayMs);
    timer.unref?.();
    this.#cooldownRecoveryTimer = timer;
  }

  async #reconcileConnectedAfterReady(
    ctx: AdapterRunContext,
    runSignal: AbortSignal,
    connGen: number,
    epochSignal: AbortSignal,
    transientAttempt = 0,
  ): Promise<void> {
    const combinedSignal = this.#combineEpochSignal(
      runSignal,
      ctx.signal,
      epochSignal,
    );
    if (
      combinedSignal.aborted ||
      isNodeAirgapBlockingOutbound() ||
      this.#connectionGeneration !== connGen ||
      this.#fatalErrorCode !== undefined
    ) {
      return;
    }
    const capturedRateLimitGen = this.#rateLimitGeneration;
    const capturedCooldownUntilMs = this.#cooldownUntilMs;
    if (capturedCooldownUntilMs > this.#nowMs()) {
      this.#scheduleRecoveryTimer(
        ctx,
        runSignal,
        connGen,
        epochSignal,
        capturedRateLimitGen,
        capturedCooldownUntilMs,
      );
      return;
    }
    const isStillCurrent = (): boolean =>
      !combinedSignal.aborted &&
      !isNodeAirgapBlockingOutbound() &&
      this.#connectionGeneration === connGen &&
      this.#rateLimitGeneration === capturedRateLimitGen &&
      this.#fatalErrorCode === undefined;

    const writeGuardedStatus = async (
      update: AdapterStatusUpdate,
    ): Promise<AdapterStatusWriteOutcome | undefined> => {
      if (!isStillCurrent()) {
        return undefined;
      }
      try {
        return await writeAdapterStatusDetailed(
          ctx,
          { ...update, expectedConnectionGeneration: connGen },
          combinedSignal,
        );
      } catch {
        return { ok: false, reason: "uncertain", status: 0 };
      }
    };

    let res = await writeGuardedStatus({
      runtimeStatus: "connected",
      errorCode: null,
      cooldownUntil: null,
      conditionalRuntimeClear: true,
      ...(capturedCooldownUntilMs > 0
        ? {
            expectedRuntimeStatus: "cooldown" as const,
            expectedRuntimeErrorCode: "DISCORD_RATE_LIMITED",
            expectedCooldownUntil: new Date(
              capturedCooldownUntilMs,
            ).toISOString(),
          }
        : {
            expectedRuntimeStatus: "starting" as const,
            expectedRuntimeErrorCode: "",
            expectedCooldownAbsent: true,
          }),
    });
    if (!res || !isStillCurrent()) {
      return;
    }
    if (res.ok && res.runtimeCleared === false && res.runtimeState) {
      const snapshot = res.runtimeState;
      const futureMs = parseFutureCooldownMs(
        snapshot.cooldownUntil,
        this.#nowMs(),
      );
      if (futureMs !== undefined) {
        this.recordRateLimitCooldown(futureMs);
        this.#scheduleRecoveryTimer(
          ctx,
          runSignal,
          connGen,
          epochSignal,
          this.#rateLimitGeneration,
          this.#cooldownUntilMs,
        );
        return;
      }
      if (
        snapshot.runtimeStatus === "connected" &&
        !snapshot.errorCode &&
        !snapshot.cooldownUntil
      ) {
        this.clearCooldownIfUnchanged(capturedRateLimitGen);
        return;
      }
      if (
        isClearableDiscordRuntimeSnapshot(snapshot, this.#nowMs(), "connected")
      ) {
        res = await writeGuardedStatus({
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
          expectedRuntimeStatus: snapshot.runtimeStatus,
          expectedRuntimeErrorCode: snapshot.errorCode ?? "",
          ...(snapshot.cooldownUntil
            ? { expectedCooldownUntil: snapshot.cooldownUntil }
            : { expectedCooldownAbsent: true }),
        });
        if (!res || !isStillCurrent()) {
          return;
        }
      }
    }
    if (res.ok && res.runtimeCleared !== false) {
      this.clearCooldownIfUnchanged(capturedRateLimitGen);
      return;
    }
    const futureMs = parseFutureCooldownMs(
      res.runtimeState?.cooldownUntil,
      this.#nowMs(),
    );
    if (futureMs !== undefined) {
      this.recordRateLimitCooldown(futureMs);
      this.#scheduleRecoveryTimer(
        ctx,
        runSignal,
        connGen,
        epochSignal,
        this.#rateLimitGeneration,
        this.#cooldownUntilMs,
      );
      return;
    }
    if (
      !res.ok &&
      res.reason === "uncertain" &&
      isStillCurrent() &&
      transientAttempt < this.#maxRecoveryTransientRetries
    ) {
      const retryDelayMs = Math.min(
        this.#recoveryRetryBaseDelayMs * 2 ** transientAttempt,
        this.#recoveryRetryMaxDelayMs,
      );
      this.#scheduleRecoveryTimerWithDelay(
        ctx,
        runSignal,
        connGen,
        epochSignal,
        capturedRateLimitGen,
        retryDelayMs,
        transientAttempt + 1,
      );
    }
  }
}
