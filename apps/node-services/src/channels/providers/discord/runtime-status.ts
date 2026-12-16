import { isNodeAirgapBlockingOutbound } from "../../../airgap-runtime.js";
import type {
  AdapterRunContext,
  AuthoritativeChannelRuntimeState,
  ChannelRuntimeStatus,
  SendPreflight,
} from "../../adapter.js";
import { writeAdapterStatusDetailed } from "./checkbox-sync.js";

const COOLDOWN_RECOVERY_MARGIN_MS = 50;
const MAX_RECOVERY_TIMER_DELAY_MS = 2_147_483_647;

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

  #cooldownUntilMs: number;
  #rateLimitGeneration: number;
  #connectionGeneration = 0;
  #cooldownRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  #cooldownRecoveryAbortCleanup: (() => void) | undefined;
  #cooldownRecoveryPromise: Promise<void> | undefined;
  #fatalErrorCode: string | undefined;
  #fatalRuntimeStatus: "auth_expired" | "error" | undefined;

  constructor(options: {
    readonly initialCooldownUntilMs?: number;
    readonly nowMs: () => number;
  }) {
    this.#nowMs = options.nowMs;
    this.#cooldownUntilMs = options.initialCooldownUntilMs ?? 0;
    this.#rateLimitGeneration = this.#cooldownUntilMs > 0 ? 1 : 0;
  }

  get hasFatalError(): boolean {
    return this.#fatalErrorCode !== undefined;
  }

  get rateLimitGeneration(): number {
    return this.#rateLimitGeneration;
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

  invalidateConnection(): void {
    this.#connectionGeneration += 1;
    this.#cancelRecoveryTimer();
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
    this.#cancelRecoveryTimer();
    const connGen = ++this.#connectionGeneration;
    await this.#reconcileConnectedAfterReady(ctx, runSignal, connGen);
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
    const connGen = ++this.#connectionGeneration;
    this.#cancelRecoveryTimer();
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
    const isStillCurrent = (): boolean =>
      !runSignal.aborted &&
      !ctx.signal.aborted &&
      !isNodeAirgapBlockingOutbound() &&
      this.#connectionGeneration === connGen &&
      this.#rateLimitGeneration === capturedRateLimitGen &&
      this.#fatalErrorCode === undefined;

    let res = await writeAdapterStatusDetailed(ctx, {
      runtimeStatus: params.runtimeStatus,
      errorCode: params.errorCode,
      cooldownUntil: null,
      conditionalRuntimeClear: true,
      ...(capturedCooldownUntilMs > 0
        ? {
            expectedCooldownUntil: new Date(
              capturedCooldownUntilMs,
            ).toISOString(),
          }
        : {
            expectedRuntimeStatus: "connected" as const,
            expectedRuntimeErrorCode: "",
            expectedCooldownAbsent: true,
          }),
    });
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
        res = await writeAdapterStatusDetailed(ctx, {
          runtimeStatus: params.runtimeStatus,
          errorCode: params.errorCode,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
          expectedRuntimeStatus: snapshot.runtimeStatus,
          expectedRuntimeErrorCode: snapshot.errorCode ?? "",
          ...(snapshot.cooldownUntil
            ? { expectedCooldownUntil: snapshot.cooldownUntil }
            : { expectedCooldownAbsent: true }),
        });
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
    rateLimitGen: number,
    targetCooldownUntilMs: number,
  ): void {
    this.#cancelRecoveryTimer();
    if (
      runSignal.aborted ||
      ctx.signal.aborted ||
      isNodeAirgapBlockingOutbound() ||
      this.#connectionGeneration !== connGen ||
      this.#rateLimitGeneration !== rateLimitGen ||
      this.#fatalErrorCode !== undefined
    ) {
      return;
    }
    const rawDelay =
      targetCooldownUntilMs - this.#nowMs() + COOLDOWN_RECOVERY_MARGIN_MS;
    const delayMs = Math.min(
      Math.max(1, Math.ceil(rawDelay)),
      MAX_RECOVERY_TIMER_DELAY_MS,
    );
    const onAbort = (): void => {
      this.#cancelRecoveryTimer();
    };
    runSignal.addEventListener("abort", onAbort, { once: true });
    if (ctx.signal !== runSignal) {
      ctx.signal.addEventListener("abort", onAbort, { once: true });
    }
    this.#cooldownRecoveryAbortCleanup = () => {
      runSignal.removeEventListener("abort", onAbort);
      if (ctx.signal !== runSignal) {
        ctx.signal.removeEventListener("abort", onAbort);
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
          rateLimitGen,
          this.#cooldownUntilMs,
        );
        return;
      }
      const recoveryPromise = this.#reconcileConnectedAfterReady(
        ctx,
        runSignal,
        connGen,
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
  ): Promise<void> {
    if (
      runSignal.aborted ||
      ctx.signal.aborted ||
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
        capturedRateLimitGen,
        capturedCooldownUntilMs,
      );
      return;
    }
    const isStillCurrent = (): boolean =>
      !runSignal.aborted &&
      !ctx.signal.aborted &&
      !isNodeAirgapBlockingOutbound() &&
      this.#connectionGeneration === connGen &&
      this.#rateLimitGeneration === capturedRateLimitGen &&
      this.#fatalErrorCode === undefined;

    let res = await writeAdapterStatusDetailed(ctx, {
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
        : { expectedCooldownAbsent: true }),
    });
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
        this.#scheduleRecoveryTimer(
          ctx,
          runSignal,
          connGen,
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
        res = await writeAdapterStatusDetailed(ctx, {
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
      this.#scheduleRecoveryTimer(
        ctx,
        runSignal,
        connGen,
        this.#rateLimitGeneration,
        this.#cooldownUntilMs,
      );
    }
  }
}
