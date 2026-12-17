import { isRecord, sleep } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { readBoundedBytes } from "@linger/service-kit/channel-bridge";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import type { OutboundDisarmPhysicalSendHook } from "../../adapter.js";
import type { ChannelConnectivityTestResult } from "../../providers/types.js";
import {
  assertSafeDiscordGatewayUrl,
  buildDiscordApiUrl,
  DISCORD_API_HOST,
  DISCORD_API_ORIGIN,
  DISCORD_API_TIMEOUT_MS,
  DISCORD_DEFAULT_INLINE_RATE_LIMIT_CAP_MS,
  DISCORD_INTERACTION_ACK_DEADLINE_MS,
  DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS,
  DISCORD_MAX_API_RESPONSE_BYTES,
  DISCORD_MEDIA_TIMEOUT_MS,
  DISCORD_USER_AGENT,
  DiscordAmbiguousDeliveryError,
  DiscordApiError,
  DiscordIntentConflictError,
  DiscordPreSendAirgapError,
  DiscordPreSendRateLimitError,
  DiscordRequestAbortedError,
  isValidDiscordBotToken,
  redactDiscordToken,
  type DiscordActionRowComponent,
  type DiscordDmChannel,
  type DiscordGatewayBotResponse,
  type DiscordMessage,
  type DiscordUser,
} from "./protocol.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type DiscordActivityKind = "auth" | "sync" | "text" | "media";

export interface DiscordRestCallOptions {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly activityKind: DiscordActivityKind;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly maxRateLimitRetries?: number;
  readonly maxInlineRateLimitWaitMs?: number;
  /**
   * Optional per-attempt authorization hook enforced before EVERY physical
   * request (including attempt 0 and every wake-up after an HTTP 429 wait).
   */
  readonly beforeAttempt?: (signal?: AbortSignal) => Promise<boolean>;
  /**
   * Optional durability barrier invoked strictly AFTER `beforeAttempt` and all
   * preflight checks pass, immediately before issuing the physical HTTP POST.
   */
  readonly beforePhysicalSend?: (signal?: AbortSignal) => Promise<boolean>;
  /**
   * Optional disarm hook invoked after a confirmed-not-sent short HTTP 429
   * strictly BEFORE sleeping for an inline retry, clearing in-flight WAL state
   * back to a clean resumable checkpoint until the next physical POST attempt.
   */
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  /**
   * Optional synchronous rate-limit gate checked before `beforeAttempt`, before
   * `beforePhysicalSend`, and immediately before invoking physical `fetchImpl()`
   * (with zero awaits in between). Returns the active cooldown deadline in Unix
   * ms when rate-limited, or `undefined` when clear to send.
   */
  readonly getActiveCooldownUntilMs?: () => number | undefined;
  /**
   * True for non-idempotent message/card creation POSTs: once an HTTP 2xx
   * status line arrives, ANY body read, abort, size-limit, or JSON failure
   * MUST classify as `DiscordAmbiguousDeliveryError` so callers never re-POST.
   */
  readonly nonIdempotentDelivery?: boolean;
}

function assertNotRateLimitedNow(
  getActiveCooldownUntilMs: (() => number | undefined) | undefined,
): void {
  const untilMs = getActiveCooldownUntilMs?.();
  if (untilMs !== undefined && Number.isFinite(untilMs)) {
    throw new DiscordPreSendRateLimitError(untilMs);
  }
}

function buildDiscordGuardedSignal(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  activityKind: DiscordActivityKind,
  targetHost = DISCORD_API_HOST,
): {
  readonly signal: AbortSignal;
  readonly isAirgapAborted: () => boolean;
  readonly cleanup: () => void;
} {
  const airgapController = new AbortController();
  const triggerAirgap = () => {
    if (!airgapController.signal.aborted) {
      recordNodeAirgapBlocked("channel", activityKind, targetHost);
      airgapController.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Discord request aborted.",
        ),
      );
    }
  };
  const off = onNodeAirgapChange((blocking) => {
    if (blocking) triggerAirgap();
  });
  if (isNodeAirgapBlockingOutbound()) {
    triggerAirgap();
  }
  const signals: AbortSignal[] = [
    AbortSignal.timeout(timeoutMs),
    airgapController.signal,
  ];
  if (callerSignal) signals.push(callerSignal);
  return {
    signal: AbortSignal.any(signals),
    isAirgapAborted: () => airgapController.signal.aborted,
    cleanup: off,
  };
}

function parseDiscordRetryAfterSec(
  headers: Headers,
  parsedBody: unknown,
): number | undefined {
  let maxSec = 0;
  if (isRecord(parsedBody) && typeof parsedBody.retry_after === "number") {
    if (Number.isFinite(parsedBody.retry_after) && parsedBody.retry_after > 0) {
      maxSec = Math.max(maxSec, parsedBody.retry_after);
    }
  }
  for (const key of ["retry-after", "x-ratelimit-reset-after"]) {
    const raw = headers.get(key);
    if (!raw) continue;
    const parsed = Number.parseFloat(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      maxSec = Math.max(maxSec, parsed);
    }
  }
  return maxSec > 0 ? maxSec : undefined;
}

async function assertBeforeDiscordAttempt(
  activityKind: DiscordActivityKind,
  abortSignal: AbortSignal | undefined,
  beforeAttempt: ((signal?: AbortSignal) => Promise<boolean>) | undefined,
): Promise<void> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", activityKind, DISCORD_API_HOST);
    throw new DiscordPreSendAirgapError(
      "Air-Gapped Mode is active: Discord API requests are blocked.",
    );
  }
  if (abortSignal?.aborted) {
    throw new DiscordRequestAbortedError("Discord request aborted", true);
  }
  if (!beforeAttempt) return;
  const authorized = await beforeAttempt(abortSignal).catch(() => false);
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", activityKind, DISCORD_API_HOST);
    throw new DiscordPreSendAirgapError(
      "Air-Gapped Mode is active: Discord API requests are blocked.",
    );
  }
  if (!authorized || abortSignal?.aborted) {
    throw new DiscordRequestAbortedError(
      "Discord channel binding is no longer authorized",
      true,
    );
  }
}

async function discordRestCallOnce<T>(
  options: DiscordRestCallOptions,
): Promise<T> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", options.activityKind, DISCORD_API_HOST);
    throw new DiscordPreSendAirgapError(
      "Air-Gapped Mode is active: Discord API requests are blocked.",
    );
  }
  if (options.abortSignal?.aborted) {
    throw new DiscordRequestAbortedError("Discord request aborted", true);
  }
  assertNotRateLimitedNow(options.getActiveCooldownUntilMs);
  const url = buildDiscordApiUrl(
    options.baseOrigin,
    options.path,
    options.allowedOrigin,
  );
  const serialized =
    options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const sentBytes = serialized ? textEncoder.encode(serialized).byteLength : 0;
  const guarded = buildDiscordGuardedSignal(
    options.timeoutMs ?? DISCORD_API_TIMEOUT_MS,
    options.abortSignal,
    options.activityKind,
  );
  let activityReported = false;
  const reportActivity = (
    state: "complete" | "failed" | "cancelled",
    received: number,
    estimated?: boolean,
  ): void => {
    if (activityReported) return;
    activityReported = true;
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: DISCORD_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received,
      ...(estimated ? { estimated: true } : {}),
      state,
    });
  };

  try {
    let res: Response;
    try {
      res = await options.fetchImpl(url, {
        method: options.method,
        headers: {
          authorization: `Bot ${options.botToken}`,
          "user-agent": DISCORD_USER_AGENT,
          ...(serialized !== undefined
            ? { "content-type": "application/json" }
            : {}),
        },
        ...(serialized !== undefined ? { body: serialized } : {}),
        redirect: "error",
        signal: guarded.signal,
      });
    } catch (err) {
      reportActivity(
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
        0,
      );
      if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
        throw new AirgapBlockedError(
          "Air-Gapped Mode is active: Discord API requests are blocked.",
        );
      }
      if (options.abortSignal?.aborted) {
        throw new DiscordRequestAbortedError("Discord request aborted", false);
      }
      if (options.nonIdempotentDelivery) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord ${options.path} non-idempotent POST delivery outcome unknown: ${redactDiscordToken(String(err), options.botToken)}`,
        );
      }
      // eslint-disable-next-line preserve-caught-error -- Raw fetch errors may embed sensitive headers.
      throw new Error(redactDiscordToken(String(err), options.botToken));
    }

    const isConfirmedNotSentHttp =
      !res.ok && res.status >= 400 && res.status < 500 && res.status !== 408;
    const isAmbiguousDeliveryResponse = Boolean(
      options.nonIdempotentDelivery && !isConfirmedNotSentHttp,
    );
    let rawBytes: Uint8Array | undefined;
    try {
      rawBytes = await readBoundedBytes(res, DISCORD_MAX_API_RESPONSE_BYTES);
    } catch (err) {
      reportActivity(
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
        0,
        true,
      );
      if (isAmbiguousDeliveryResponse) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord ${options.path} HTTP ${String(res.status)} response read failed: ${redactDiscordToken(String(err), options.botToken)}`,
        );
      }
      if (options.nonIdempotentDelivery && isConfirmedNotSentHttp) {
        throw new DiscordApiError({
          endpoint: options.path,
          httpStatus: res.status,
          description: `HTTP ${String(res.status)}`,
        });
      }
      if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
        throw new AirgapBlockedError(
          "Air-Gapped Mode is active: Discord API requests are blocked.",
        );
      }
      if (options.abortSignal?.aborted) {
        throw new DiscordRequestAbortedError("Discord response read aborted");
      }
      // eslint-disable-next-line preserve-caught-error -- Raw body errors may embed metadata.
      throw new Error(redactDiscordToken(String(err), options.botToken));
    }

    if (!rawBytes) {
      reportActivity("failed", DISCORD_MAX_API_RESPONSE_BYTES, true);
      if (isAmbiguousDeliveryResponse) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord ${options.path} HTTP ${String(res.status)} response exceeded ${String(DISCORD_MAX_API_RESPONSE_BYTES)} bytes`,
        );
      }
      if (options.nonIdempotentDelivery && isConfirmedNotSentHttp) {
        throw new DiscordApiError({
          endpoint: options.path,
          httpStatus: res.status,
          description: `HTTP ${String(res.status)}`,
        });
      }
      throw new Error(
        `Discord ${options.path} response exceeded ${String(DISCORD_MAX_API_RESPONSE_BYTES)} bytes`,
      );
    }

    const receivedBytes = rawBytes.byteLength;
    if (res.status === 204 || (res.ok && receivedBytes === 0)) {
      reportActivity("complete", receivedBytes);
      if (isAmbiguousDeliveryResponse) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord ${options.path} 2xx response had empty body`,
        );
      }
      return undefined as T;
    }

    let parsed: unknown;
    let jsonParseFailed = false;
    if (receivedBytes > 0) {
      try {
        parsed = JSON.parse(textDecoder.decode(rawBytes));
      } catch {
        parsed = undefined;
        jsonParseFailed = true;
      }
    }

    if (!res.ok) {
      reportActivity("failed", receivedBytes);
      if (isAmbiguousDeliveryResponse) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord ${options.path} non-idempotent POST returned ambiguous HTTP ${String(res.status)}`,
        );
      }
      const retryAfterSec = parseDiscordRetryAfterSec(res.headers, parsed);
      const discordCode =
        isRecord(parsed) && typeof parsed.code === "number"
          ? parsed.code
          : undefined;
      const rawMsg =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message.trim()
          : `HTTP ${String(res.status)}`;
      throw new DiscordApiError({
        endpoint: options.path,
        httpStatus: res.status,
        ...(discordCode !== undefined ? { discordCode } : {}),
        description: redactDiscordToken(rawMsg, options.botToken),
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      });
    }

    if (isAmbiguousDeliveryResponse && jsonParseFailed) {
      reportActivity("failed", receivedBytes);
      throw new DiscordAmbiguousDeliveryError(
        `Discord ${options.path} 2xx response was not valid JSON`,
      );
    }

    reportActivity("complete", receivedBytes);
    return parsed as T;
  } finally {
    if (!activityReported) {
      reportActivity(
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
        0,
        true,
      );
    }
    guarded.cleanup();
  }
}

/**
 * Executes a Discord REST API v10 request with airgap, redirect, size,
 * per-attempt binding authorization (`beforeAttempt`), and bounded
 * AbortSignal-interruptible HTTP 429 retry protection.
 */
export async function discordRestCall<T>(
  options: DiscordRestCallOptions,
): Promise<T> {
  const maxRetries = options.maxRateLimitRetries ?? 1;
  const maxWaitMs =
    options.maxInlineRateLimitWaitMs ??
    DISCORD_DEFAULT_INLINE_RATE_LIMIT_CAP_MS;
  const sleepFn = options.sleepImpl ?? sleep;

  for (let attempt = 0; ; attempt += 1) {
    assertNotRateLimitedNow(options.getActiveCooldownUntilMs);
    await assertBeforeDiscordAttempt(
      options.activityKind,
      options.abortSignal,
      options.beforeAttempt,
    );
    assertNotRateLimitedNow(options.getActiveCooldownUntilMs);
    if (options.beforePhysicalSend) {
      const armed = await options
        .beforePhysicalSend(options.abortSignal)
        .catch(() => false);
      if (isNodeAirgapBlockingOutbound()) {
        recordNodeAirgapBlocked(
          "channel",
          options.activityKind,
          DISCORD_API_HOST,
        );
        throw new DiscordPreSendAirgapError(
          "Air-Gapped Mode is active: Discord API requests are blocked.",
        );
      }
      if (!armed || options.abortSignal?.aborted) {
        throw new DiscordRequestAbortedError(
          "Discord pre-send durability barrier aborted",
          true,
        );
      }
    }
    assertNotRateLimitedNow(options.getActiveCooldownUntilMs);
    try {
      return await discordRestCallOnce<T>(options);
    } catch (err) {
      if (
        !(err instanceof DiscordApiError) ||
        err.httpStatus !== 429 ||
        attempt >= maxRetries ||
        options.abortSignal?.aborted ||
        isNodeAirgapBlockingOutbound()
      ) {
        throw err;
      }
      const waitMs = Math.ceil((err.retryAfterSec ?? 1) * 1000);
      if (!Number.isFinite(waitMs) || waitMs <= 0 || waitMs > maxWaitMs) {
        throw err;
      }
      if (options.disarmPhysicalSend) {
        const disarmResult = await options
          .disarmPhysicalSend(options.abortSignal)
          .catch(() => false as const);
        if (disarmResult === "conflict") {
          throw new DiscordIntentConflictError(
            "Discord outbound intent CAS conflict during rate-limit disarm",
          );
        }
        if (isNodeAirgapBlockingOutbound()) {
          recordNodeAirgapBlocked(
            "channel",
            options.activityKind,
            DISCORD_API_HOST,
          );
          throw new DiscordPreSendAirgapError(
            "Air-Gapped Mode is active: Discord API retry aborted.",
          );
        }
        if (disarmResult !== true && disarmResult !== "disarmed") {
          if (options.abortSignal?.aborted) {
            throw new DiscordRequestAbortedError(
              "Discord request aborted before rate-limit wait",
              true,
            );
          }
          throw err;
        }
      }
      const guardedWait = buildDiscordGuardedSignal(
        waitMs + 1_000,
        options.abortSignal,
        options.activityKind,
      );
      try {
        await sleepFn(waitMs, guardedWait.signal);
      } catch (sleepErr) {
        if (
          !isNodeAirgapBlockingOutbound() &&
          !guardedWait.isAirgapAborted() &&
          !options.abortSignal?.aborted
        ) {
          throw sleepErr;
        }
      } finally {
        guardedWait.cleanup();
      }
      if (isNodeAirgapBlockingOutbound() || guardedWait.isAirgapAborted()) {
        throw new DiscordPreSendAirgapError(
          "Air-Gapped Mode is active: Discord API retry aborted.",
        );
      }
      if (options.abortSignal?.aborted) {
        throw new DiscordRequestAbortedError(
          "Discord request aborted during rate-limit wait",
          true,
        );
      }
    }
  }
}

/** Uploads a Discord multipart/form-data attachment message with airgap, auth, and AbortSignal guards. */
export async function discordUploadMultipart(options: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly channelId: string;
  readonly form: FormData;
  readonly sentBytesEstimate: number;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly beforeAttempt?: (signal?: AbortSignal) => Promise<boolean>;
  readonly beforePhysicalSend?: (signal?: AbortSignal) => Promise<boolean>;
  readonly getActiveCooldownUntilMs?: () => number | undefined;
}): Promise<DiscordMessage> {
  assertNotRateLimitedNow(options.getActiveCooldownUntilMs);
  await assertBeforeDiscordAttempt(
    "media",
    options.abortSignal,
    options.beforeAttempt,
  );
  assertNotRateLimitedNow(options.getActiveCooldownUntilMs);
  if (options.beforePhysicalSend) {
    const armed = await options
      .beforePhysicalSend(options.abortSignal)
      .catch(() => false);
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", "media", DISCORD_API_HOST);
      throw new DiscordPreSendAirgapError(
        "Air-Gapped Mode is active: Discord media upload is blocked.",
      );
    }
    if (!armed || options.abortSignal?.aborted) {
      throw new DiscordRequestAbortedError(
        "Discord pre-send durability barrier aborted",
        true,
      );
    }
  }
  assertNotRateLimitedNow(options.getActiveCooldownUntilMs);
  const path = `/channels/${encodeURIComponent(options.channelId)}/messages`;
  const url = buildDiscordApiUrl(
    options.baseOrigin,
    path,
    options.allowedOrigin,
  );
  const guarded = buildDiscordGuardedSignal(
    options.timeoutMs ?? DISCORD_MEDIA_TIMEOUT_MS,
    options.abortSignal,
    "media",
  );
  let activityReported = false;
  const reportActivity = (
    state: "complete" | "failed" | "cancelled",
    received: number,
  ): void => {
    if (activityReported) return;
    activityReported = true;
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: DISCORD_API_HOST,
      boundary: "internet",
      sent: options.sentBytesEstimate,
      received,
      estimated: true,
      state,
    });
  };

  try {
    let res: Response;
    try {
      res = await options.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bot ${options.botToken}`,
          "user-agent": DISCORD_USER_AGENT,
        },
        body: options.form,
        redirect: "error",
        signal: guarded.signal,
      });
    } catch (err) {
      reportActivity(
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
        0,
      );
      if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
        throw new AirgapBlockedError(
          "Air-Gapped Mode is active: Discord media upload is blocked.",
        );
      }
      if (options.abortSignal?.aborted) {
        throw new DiscordRequestAbortedError(
          "Discord media upload aborted",
          false,
        );
      }
      throw new DiscordAmbiguousDeliveryError(
        `Discord media upload non-idempotent POST delivery outcome unknown: ${redactDiscordToken(String(err), options.botToken)}`,
      );
    }

    const isConfirmedNotSentHttp =
      !res.ok && res.status >= 400 && res.status < 500 && res.status !== 408;
    const isAmbiguousUploadResponse = !isConfirmedNotSentHttp;
    let rawBytes: Uint8Array | undefined;
    try {
      rawBytes = await readBoundedBytes(res, DISCORD_MAX_API_RESPONSE_BYTES);
    } catch (err) {
      reportActivity(
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
        0,
      );
      if (isAmbiguousUploadResponse) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord media upload HTTP ${String(res.status)} response read failed: ${redactDiscordToken(String(err), options.botToken)}`,
        );
      }
      throw new DiscordApiError({
        endpoint: path,
        httpStatus: res.status,
        description: `HTTP ${String(res.status)}`,
      });
    }

    if (!rawBytes) {
      reportActivity("failed", DISCORD_MAX_API_RESPONSE_BYTES);
      if (isAmbiguousUploadResponse) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord media upload HTTP ${String(res.status)} response exceeded size limit`,
        );
      }
      throw new DiscordApiError({
        endpoint: path,
        httpStatus: res.status,
        description: `HTTP ${String(res.status)}`,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(textDecoder.decode(rawBytes));
    } catch {
      parsed = undefined;
    }

    if (!res.ok) {
      reportActivity("failed", rawBytes.byteLength);
      if (isAmbiguousUploadResponse) {
        throw new DiscordAmbiguousDeliveryError(
          `Discord media upload non-idempotent POST returned ambiguous HTTP ${String(res.status)}`,
        );
      }
      const retryAfterSec = parseDiscordRetryAfterSec(res.headers, parsed);
      const discordCode =
        isRecord(parsed) && typeof parsed.code === "number"
          ? parsed.code
          : undefined;
      const rawMsg =
        isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message.trim()
          : `HTTP ${String(res.status)}`;
      throw new DiscordApiError({
        endpoint: path,
        httpStatus: res.status,
        ...(discordCode !== undefined ? { discordCode } : {}),
        description: redactDiscordToken(rawMsg, options.botToken),
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      });
    }

    reportActivity("complete", rawBytes.byteLength);
    const id =
      isRecord(parsed) && typeof parsed.id === "string" ? parsed.id.trim() : "";
    if (!id) {
      throw new DiscordAmbiguousDeliveryError(
        "Discord media upload 2xx response omitted message id",
      );
    }
    return parsed as DiscordMessage;
  } finally {
    if (!activityReported) {
      reportActivity(
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
        0,
      );
    }
    guarded.cleanup();
  }
}

export async function fetchDiscordGatewayBotUrl(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly allowedGatewayOrigin?: string;
  readonly botToken: string;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<string> {
  const res = await discordRestCall<DiscordGatewayBotResponse>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "GET",
    path: "/gateway/bot",
    activityKind: "sync",
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
    ...(params.sleepImpl ? { sleepImpl: params.sleepImpl } : {}),
  });
  const rawUrl = typeof res?.url === "string" ? res.url.trim() : "";
  if (!rawUrl) {
    throw new Error("Discord /gateway/bot response omitted gateway url");
  }
  return assertSafeDiscordGatewayUrl(rawUrl, params.allowedGatewayOrigin);
}

export async function openDiscordDmChannel(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly recipientUserId: string;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly maxInlineRateLimitWaitMs?: number;
  readonly beforeAttempt?: (signal?: AbortSignal) => Promise<boolean>;
  readonly getActiveCooldownUntilMs?: () => number | undefined;
}): Promise<string> {
  const res = await discordRestCall<DiscordDmChannel>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "POST",
    path: "/users/@me/channels",
    body: { recipient_id: params.recipientUserId },
    activityKind: "sync",
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
    ...(params.sleepImpl ? { sleepImpl: params.sleepImpl } : {}),
    ...(params.maxInlineRateLimitWaitMs !== undefined
      ? { maxInlineRateLimitWaitMs: params.maxInlineRateLimitWaitMs }
      : {}),
    ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}),
    ...(params.getActiveCooldownUntilMs
      ? { getActiveCooldownUntilMs: params.getActiveCooldownUntilMs }
      : {}),
  });
  const id = isRecord(res) && typeof res.id === "string" ? res.id.trim() : "";
  if (!id) {
    throw new Error("Discord /users/@me/channels response omitted channel id");
  }
  return id;
}

export async function postDiscordChannelMessage(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly channelId: string;
  readonly content: string;
  readonly components?: readonly DiscordActionRowComponent[];
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly maxInlineRateLimitWaitMs?: number;
  readonly beforeAttempt?: (signal?: AbortSignal) => Promise<boolean>;
  readonly beforePhysicalSend?: (signal?: AbortSignal) => Promise<boolean>;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly getActiveCooldownUntilMs?: () => number | undefined;
}): Promise<DiscordMessage> {
  const res = await discordRestCall<DiscordMessage>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "POST",
    path: `/channels/${encodeURIComponent(params.channelId)}/messages`,
    body: {
      content: params.content,
      ...(params.components ? { components: params.components } : {}),
    },
    activityKind: "text",
    nonIdempotentDelivery: true,
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
    ...(params.sleepImpl ? { sleepImpl: params.sleepImpl } : {}),
    ...(params.maxInlineRateLimitWaitMs !== undefined
      ? { maxInlineRateLimitWaitMs: params.maxInlineRateLimitWaitMs }
      : {}),
    ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}),
    ...(params.beforePhysicalSend
      ? { beforePhysicalSend: params.beforePhysicalSend }
      : {}),
    ...(params.disarmPhysicalSend
      ? { disarmPhysicalSend: params.disarmPhysicalSend }
      : {}),
    ...(params.getActiveCooldownUntilMs
      ? { getActiveCooldownUntilMs: params.getActiveCooldownUntilMs }
      : {}),
  });
  const id = isRecord(res) && typeof res.id === "string" ? res.id.trim() : "";
  if (!id) {
    throw new DiscordAmbiguousDeliveryError(
      "Discord /channels/.../messages 2xx response omitted message id",
    );
  }
  return res;
}

export async function patchDiscordMessageComponents(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly components: readonly DiscordActionRowComponent[];
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  await discordRestCall<DiscordMessage>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "PATCH",
    path: `/channels/${encodeURIComponent(params.channelId)}/messages/${encodeURIComponent(params.messageId)}`,
    body: { components: params.components },
    activityKind: "sync",
    maxRateLimitRetries: 0,
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
  });
}

export async function postDiscordInteractionCallback(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly interactionId: string;
  readonly interactionToken: string;
  readonly payload: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  const effectiveTimeoutMs = Math.max(
    1,
    Math.min(
      params.timeoutMs ?? DISCORD_INTERACTION_ACK_DEADLINE_MS,
      DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS,
    ),
  );
  await discordRestCall<void>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "POST",
    path: `/interactions/${encodeURIComponent(params.interactionId)}/${encodeURIComponent(params.interactionToken)}/callback`,
    body: params.payload,
    activityKind: "sync",
    timeoutMs: effectiveTimeoutMs,
    maxRateLimitRetries: 0,
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
  });
}

export async function postDiscordInteractionFollowup(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly applicationId: string;
  readonly interactionToken: string;
  readonly payload: Record<string, unknown>;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  await discordRestCall<void>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "POST",
    path: `/webhooks/${encodeURIComponent(params.applicationId)}/${encodeURIComponent(params.interactionToken)}`,
    body: params.payload,
    activityKind: "sync",
    timeoutMs: 8_000,
    maxRateLimitRetries: 0,
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
  });
}

export async function postDiscordTyping(params: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly channelId: string;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  await discordRestCall<void>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "POST",
    path: `/channels/${encodeURIComponent(params.channelId)}/typing`,
    activityKind: "sync",
    maxRateLimitRetries: 0,
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
  });
}

/** Verifies a Discord Bot Token against GET /api/v10/users/@me without persisting state. */
export async function testDiscordConnection(
  credentials: Record<string, unknown>,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly baseOriginOverride?: string;
  } = {},
): Promise<ChannelConnectivityTestResult> {
  const botToken =
    typeof credentials.bot_token === "string"
      ? credentials.bot_token.trim()
      : "";
  if (!isValidDiscordBotToken(botToken)) {
    return {
      ok: false,
      errorCode: "INVALID_TOKEN_FORMAT",
      message:
        "Bot token looks invalid. Copy the full Bot Token from Discord Developer Portal.",
    };
  }
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "auth", DISCORD_API_HOST);
    return {
      ok: false,
      errorCode: "AIRGAP_BLOCKED",
      message:
        "Air-Gapped Mode is active. Turn off Air-Gapped Mode to test Discord.",
    };
  }
  const baseOrigin = options.baseOriginOverride || DISCORD_API_ORIGIN;
  const allowedOrigin = options.baseOriginOverride
    ? new URL(options.baseOriginOverride).origin
    : undefined;

  try {
    const me = await discordRestCall<DiscordUser>({
      baseOrigin,
      ...(allowedOrigin ? { allowedOrigin } : {}),
      botToken,
      method: "GET",
      path: "/users/@me",
      activityKind: "auth",
      maxRateLimitRetries: 0,
      fetchImpl: options.fetchImpl ?? fetch,
    });
    const botId = isRecord(me) && typeof me.id === "string" ? me.id.trim() : "";
    if (!botId) {
      return {
        ok: false,
        errorCode: "DISCORD_API_ERROR",
        message:
          "Discord returned an incomplete bot profile response without a bot ID. Check your network or proxy settings.",
      };
    }
    const rawUsername =
      typeof me.username === "string" ? me.username.trim() : "";
    const discrim =
      typeof me.discriminator === "string" ? me.discriminator.trim() : "";
    const botUsername =
      rawUsername && discrim && discrim !== "0"
        ? `${rawUsername}#${discrim}`
        : rawUsername;
    const displayLabel =
      me.global_name?.trim() || (botUsername ? `@${botUsername}` : "Discord");
    return {
      ok: true,
      botId,
      ...(botUsername ? { botUsername } : {}),
      displayLabel,
    };
  } catch (err) {
    if (err instanceof AirgapBlockedError) {
      return {
        ok: false,
        errorCode: "AIRGAP_BLOCKED",
        message:
          "Air-Gapped Mode is active. Turn off Air-Gapped Mode to test Discord.",
      };
    }
    if (err instanceof DiscordApiError) {
      if (err.httpStatus === 401) {
        return {
          ok: false,
          errorCode: "DISCORD_UNAUTHORIZED",
          message:
            "Discord rejected this bot token. Reset and copy the latest Bot Token in Discord Developer Portal.",
        };
      }
      if (err.httpStatus === 403) {
        return {
          ok: false,
          errorCode: "DISCORD_FORBIDDEN",
          message:
            "Discord denied access for this bot token. Check your bot settings in Discord Developer Portal.",
        };
      }
      if (err.httpStatus === 429) {
        return {
          ok: false,
          errorCode: "DISCORD_RATE_LIMITED",
          message: "Discord rate limited the check. Wait a moment and retry.",
        };
      }
      return {
        ok: false,
        errorCode: "DISCORD_API_ERROR",
        message: redactDiscordToken(err.description, botToken),
      };
    }
    return {
      ok: false,
      errorCode: "DISCORD_NETWORK_ERROR",
      message:
        "Could not reach Discord. Check your internet connection or proxy settings.",
    };
  }
}
