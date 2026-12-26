import {
  CLEARABLE_TRANSIENT_RUNTIME_ERROR_CODES,
  isClearableAuthoritativeRuntimeState,
  type AdapterStatusUpdate,
  type AdapterStatusWriteOutcome,
  type AuthoritativeChannelRuntimeState,
  type ChannelRuntimeStatus,
  type SendPreflight,
} from "./adapter.js";
import {
  commitConditionalRateLimitClear,
  isRateLimitErrorCode,
  recordRunnerSendFailureRateLimitState,
  type ConditionalRateLimitClearResult,
  type OutboundRunnerState,
} from "./outbound-delivery-helpers.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

function isAdapterPreflightBlockingRuntimeUpdate(
  preflight: SendPreflight | undefined,
  targetStatus: ChannelRuntimeStatus,
): boolean {
  if (!preflight || preflight.ok) return false;
  if (
    preflight.runtimeStatus === "cooldown" ||
    isRateLimitErrorCode(preflight.errorCode) ||
    preflight.cooldownUntil !== undefined ||
    (preflight.cooldownSec !== undefined && preflight.cooldownSec > 0)
  ) {
    return true;
  }
  if (
    preflight.errorCode === "DISCORD_NOT_PAIRED" ||
    preflight.errorCode === "TELEGRAM_NOT_PAIRED" ||
    preflight.errorCode === "SLACK_NOT_PAIRED"
  ) {
    return false;
  }
  if (
    preflight.runtimeStatus === "auth_expired" ||
    preflight.runtimeStatus === "conflict" ||
    !CLEARABLE_TRANSIENT_RUNTIME_ERROR_CODES.has(preflight.errorCode)
  ) {
    return true;
  }
  return targetStatus === "connected" && preflight.runtimeStatus === "error";
}

function isClearablePairedSlackNotPairedState(
  runner: OutboundRunnerState,
  state: AuthoritativeChannelRuntimeState,
  nowMs: number,
  targetStatus: ChannelRuntimeStatus,
): boolean {
  if (runner.adapter.provider !== "slack" || targetStatus !== "connected") {
    return false;
  }
  if (runner.adapter.canSend?.().ok !== true) {
    return false;
  }
  if (state.errorCode?.trim() !== "SLACK_NOT_PAIRED") {
    return false;
  }
  if (
    state.runtimeStatus !== "starting" &&
    state.runtimeStatus !== "connected" &&
    state.runtimeStatus !== "disconnected"
  ) {
    return false;
  }
  if (state.cooldownUntil) {
    const parsedUntil = Date.parse(state.cooldownUntil);
    if (!Number.isFinite(parsedUntil) || parsedUntil > nowMs) {
      return false;
    }
  }
  return true;
}

const DEFAULT_PROVIDER_RATE_LIMIT_ERROR_CODE: Readonly<Record<string, string>> =
  {
    discord: "DISCORD_RATE_LIMITED",
    telegram: "TELEGRAM_RATE_LIMITED",
    slack: "SLACK_RATE_LIMITED",
    feishu: "FEISHU_RATE_LIMITED",
    dingtalk: "DINGTALK_RATE_LIMITED",
    matrix: "MATRIX_RATE_LIMITED",
    mattermost: "MATTERMOST_RATE_LIMITED",
    wechat: "WECHAT_SESSION_COOLDOWN",
  };

function adoptAuthoritativeFutureCooldown(
  runner: OutboundRunnerState,
  state: AuthoritativeChannelRuntimeState,
  nowMs: number,
): void {
  if (!state.cooldownUntil) return;
  const parsedUntil = Date.parse(state.cooldownUntil);
  if (!Number.isFinite(parsedUntil) || parsedUntil <= nowMs) return;
  const existingUntil = runner.activeOutboundRateLimitCooldownUntil
    ? Date.parse(runner.activeOutboundRateLimitCooldownUntil)
    : Number.NaN;
  if (Number.isFinite(existingUntil) && existingUntil >= parsedUntil) {
    return;
  }
  const code = isRateLimitErrorCode(state.errorCode)
    ? state.errorCode
    : (DEFAULT_PROVIDER_RATE_LIMIT_ERROR_CODE[runner.adapter.provider] ??
      "WECHAT_SESSION_COOLDOWN");
  recordRunnerSendFailureRateLimitState(
    runner,
    {
      runtimeStatus: "cooldown",
      errorCode: code,
      cooldownUntil: state.cooldownUntil,
    },
    state.cooldownUntil,
  );
}

/**
 * Runs a guarded conditional runtime clear (such as Discord `READY` clearing
 * an expired cooldown or startup status) with monotonic generation capture
 * BEFORE awaiting TeamHub, atomic server-side expected-snapshot CAS, and
 * authoritative snapshot recovery when a stale error/expired cooldown caused
 * the initial conditional predicate to miss.
 */
export async function runConditionalAdapterStatusClear(
  runner: OutboundRunnerState,
  update: AdapterStatusUpdate,
  deps: {
    readonly teamHub: Pick<ChannelsTeamHubClient, "reportStatus">;
    readonly signal?: AbortSignal;
    readonly buildReport: (
      next: AdapterStatusUpdate,
    ) => InternalIMChannelStatusReport;
    readonly reportDetailed: (
      bindingId: string,
      report: InternalIMChannelStatusReport,
      signal?: AbortSignal,
    ) => Promise<AdapterStatusWriteOutcome>;
  },
): Promise<AdapterStatusWriteOutcome> {
  const expectedConnGen =
    update.expectedConnectionGeneration ??
    runner.adapter.getConnectionGeneration?.();
  const isConnectionEpochCurrent = (): boolean => {
    if (runner.signal?.aborted || deps.signal?.aborted) {
      return false;
    }
    if (runner.isActive && !runner.isActive()) {
      return false;
    }
    if (expectedConnGen !== undefined) {
      const liveConnGen = runner.adapter.getConnectionGeneration?.();
      if (liveConnGen !== undefined && liveConnGen !== expectedConnGen) {
        return false;
      }
    }
    return true;
  };
  if (!isConnectionEpochCurrent()) {
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
    };
  }
  const cooldownMs = runner.activeOutboundRateLimitCooldownUntil
    ? Date.parse(runner.activeOutboundRateLimitCooldownUntil)
    : Number.NaN;
  const cooldownActive =
    isAdapterPreflightBlockingRuntimeUpdate(
      runner.adapter.canSend?.(),
      update.runtimeStatus,
    ) ||
    (Number.isFinite(cooldownMs) && cooldownMs > Date.now());
  const ambiguousPaused =
    runner.outboundProgress?.ambiguousDelivery !== undefined ||
    runner.pendingQuestionDelivery?.ambiguousDelivery === true;
  if (cooldownActive || ambiguousPaused) {
    if (update.adapterStatePatch && isConnectionEpochCurrent()) {
      await deps.reportDetailed(
        runner.bindingId,
        {
          adapter_state_patch: update.adapterStatePatch,
        },
        deps.signal,
      );
    }
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
    };
  }
  const {
    expectedRuntimeStatus: callerExpectedStatus,
    expectedRuntimeErrorCode: callerExpectedErrorCode,
    expectedCooldownUntil: callerExpectedCooldownUntil,
    expectedCooldownAbsent: _callerExpectedCooldownAbsent,
    expectedConnectionGeneration: _callerExpectedConnGen,
    ...baseUpdate
  } = update;
  const capturedRunnerGen = runner.outboundRateLimitGeneration ?? 0;
  const capturedAdapterGen = runner.adapter.getRateLimitGeneration?.();
  const trackedCode = runner.activeOutboundRateLimitErrorCode;
  const trackedCooldownUntil = runner.activeOutboundRateLimitCooldownUntil;
  const report = deps.buildReport({
    ...baseUpdate,
    conditionalRuntimeClear: true,
    ...(trackedCode
      ? {
          expectedRuntimeStatus: "cooldown",
          expectedRuntimeErrorCode: trackedCode,
          ...(trackedCooldownUntil
            ? { expectedCooldownUntil: trackedCooldownUntil }
            : { expectedCooldownAbsent: true }),
        }
      : {
          expectedRuntimeStatus:
            callerExpectedStatus ??
            (update.runtimeStatus === "connected" ? "starting" : "connected"),
          expectedRuntimeErrorCode: callerExpectedErrorCode ?? "",
          ...(callerExpectedCooldownUntil
            ? { expectedCooldownUntil: callerExpectedCooldownUntil }
            : { expectedCooldownAbsent: true }),
        }),
  });
  let outcome = await deps.reportDetailed(
    runner.bindingId,
    report,
    deps.signal,
  );
  if (!outcome.ok) return outcome;
  if (!isConnectionEpochCurrent()) {
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
      ...(outcome.runtimeState ? { runtimeState: outcome.runtimeState } : {}),
    };
  }

  const hasConcurrentLocalTransition = (): boolean =>
    !isConnectionEpochCurrent() ||
    (runner.outboundRateLimitGeneration ?? 0) !== capturedRunnerGen ||
    (capturedAdapterGen !== undefined &&
      runner.adapter.getRateLimitGeneration?.() !== capturedAdapterGen) ||
    isAdapterPreflightBlockingRuntimeUpdate(
      runner.adapter.canSend?.(),
      update.runtimeStatus,
    ) ||
    runner.outboundProgress?.ambiguousDelivery !== undefined ||
    runner.pendingQuestionDelivery?.ambiguousDelivery === true;

  if (outcome.runtimeCleared === false && outcome.runtimeState) {
    const snapshot = outcome.runtimeState;
    const nowMs = Date.now();
    if (
      update.runtimeStatus === "connected" &&
      snapshot.runtimeStatus === "connected" &&
      !snapshot.errorCode &&
      !snapshot.cooldownUntil
    ) {
      outcome = { ...outcome, runtimeCleared: true };
    } else if (
      !hasConcurrentLocalTransition() &&
      (isClearableAuthoritativeRuntimeState(
        snapshot,
        nowMs,
        update.runtimeStatus,
      ) ||
        isClearablePairedSlackNotPairedState(
          runner,
          snapshot,
          nowMs,
          update.runtimeStatus,
        ))
    ) {
      const { adapterStatePatch: _alreadyApplied, ...retryUpdate } = baseUpdate;
      const retryReport = deps.buildReport({
        ...retryUpdate,
        conditionalRuntimeClear: true,
        expectedRuntimeStatus: snapshot.runtimeStatus,
        expectedRuntimeErrorCode: snapshot.errorCode ?? "",
        ...(snapshot.cooldownUntil
          ? { expectedCooldownUntil: snapshot.cooldownUntil }
          : { expectedCooldownAbsent: true }),
      });
      if (!isConnectionEpochCurrent()) {
        return {
          ok: false,
          reason: "conflict",
          status: 409,
          runtimeCleared: false,
          ...(outcome.runtimeState
            ? { runtimeState: outcome.runtimeState }
            : {}),
        };
      }
      outcome = await deps.reportDetailed(
        runner.bindingId,
        retryReport,
        deps.signal,
      );
      if (!outcome.ok) return outcome;
      if (!isConnectionEpochCurrent()) {
        return {
          ok: false,
          reason: "conflict",
          status: 409,
          runtimeCleared: false,
          ...(outcome.runtimeState
            ? { runtimeState: outcome.runtimeState }
            : {}),
        };
      }
    }
  }

  if (outcome.runtimeCleared === false) {
    if (outcome.runtimeState) {
      adoptAuthoritativeFutureCooldown(
        runner,
        outcome.runtimeState,
        Date.now(),
      );
    }
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
      ...(outcome.runtimeState ? { runtimeState: outcome.runtimeState } : {}),
    };
  }

  const hadConcurrentTransition =
    (runner.outboundRateLimitGeneration ?? 0) !== capturedRunnerGen ||
    (capturedAdapterGen !== undefined &&
      runner.adapter.getRateLimitGeneration?.() !== capturedAdapterGen);
  const clearResult: ConditionalRateLimitClearResult = {
    shouldClear: true,
    capturedCode: trackedCode,
    capturedCooldownUntil: trackedCooldownUntil,
    capturedRunnerGen,
    capturedAdapterGen,
    fields: {},
  };
  await commitConditionalRateLimitClear(
    runner,
    deps.teamHub,
    clearResult,
    {},
    outcome.runtimeCleared,
  );
  if (
    hadConcurrentTransition ||
    isAdapterPreflightBlockingRuntimeUpdate(
      runner.adapter.canSend?.(),
      update.runtimeStatus,
    )
  ) {
    return {
      ok: false,
      reason: "conflict",
      status: 409,
      ...(outcome.runtimeCleared !== undefined
        ? { runtimeCleared: outcome.runtimeCleared }
        : {}),
      ...(outcome.runtimeState ? { runtimeState: outcome.runtimeState } : {}),
    };
  }
  return outcome;
}
