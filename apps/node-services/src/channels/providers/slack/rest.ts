import { AirgapBlockedError } from "@linger/service-kit/airgap";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import type {
  OutboundBeforeAttemptCheck,
  OutboundBeforePhysicalSendHook,
  OutboundDisarmPhysicalSendHook,
  SendOutcome,
} from "../../adapter.js";
import {
  assertSafeSlackApiUrl,
  assertSafeSlackFileUrl,
  assertSafeSlackWsUrl,
  SLACK_API_ORIGIN,
  SLACK_API_TIMEOUT_MS,
  SLACK_FILES_HOST,
  SLACK_MAX_API_RESPONSE_BYTES,
  SLACK_MAX_INBOUND_MEDIA_BYTES,
  SLACK_MAX_OUTBOUND_MEDIA_BYTES,
  SLACK_MEDIA_TIMEOUT_MS,
  slackApiUrl,
  SlackApiError,
  SlackPermanentError,
  slackResponseError,
  slackResponseRejected,
  slackResponseOk,
  type SlackFile,
} from "./protocol.js";

const encoder = new TextEncoder();

export interface SlackApiEnvelope<T = unknown> {
  readonly ok?: boolean;
  readonly error?: string;
  readonly [key: string]: unknown;
  readonly data?: T;
}

export interface SlackRequestOptions {
  readonly path: string;
  readonly token: string;
  readonly body?: Record<string, unknown>;
  readonly method?: "GET" | "POST";
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly baseOriginOverride?: string;
  readonly activityKind?: string;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly nonIdempotent?: boolean;
  readonly ambiguousOnRateLimit?: boolean;
  readonly onRateLimit?: (
    retryAfterSec: number,
    cooldownUntilMs: number,
  ) => void;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
}

function combineSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export const SLACK_DEFAULT_RATE_LIMIT_COOLDOWN_SEC = 15;
const SLACK_MAX_RETRY_AFTER_SEC = 60;

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  if (Number.isFinite(value)) {
    return value >= 0 ? Math.min(SLACK_MAX_RETRY_AFTER_SEC, value) : undefined;
  }
  if (!/\bGMT\b/iu.test(trimmed)) return undefined;
  const untilMs = Date.parse(trimmed);
  if (!Number.isFinite(untilMs)) return undefined;
  const deltaSec = Math.ceil((untilMs - Date.now()) / 1000);
  return deltaSec >= 0 ? Math.min(SLACK_MAX_RETRY_AFTER_SEC, deltaSec) : 0;
}

export function resolveSlackRateLimitCooldownSec(
  retryAfterSec: number | undefined,
): number {
  if (
    retryAfterSec === undefined ||
    !Number.isFinite(retryAfterSec) ||
    retryAfterSec < 0
  ) {
    return SLACK_DEFAULT_RATE_LIMIT_COOLDOWN_SEC;
  }
  return Math.min(
    SLACK_MAX_RETRY_AFTER_SEC,
    Math.max(1, Math.ceil(retryAfterSec)),
  );
}

function cancelResponseBodyBestEffort(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    /* ignore best-effort body cancel errors */
  }
}

async function disarmPhysicalSendOnRateLimit(
  disarmPhysicalSend: OutboundDisarmPhysicalSendHook | undefined,
  endpoint: string,
  retryAfterSec: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (!disarmPhysicalSend) return;
  let disarmResult: unknown;
  try {
    disarmResult = signal
      ? await disarmPhysicalSend(signal)
      : await disarmPhysicalSend();
  } catch {
    throw new SlackApiError({
      endpoint,
      httpStatus: 409,
      slackCode: "intent_cas_conflict",
      retryAfterSec,
      message: "Slack retry authorization could not be released.",
      intentCasConflict: true,
    });
  }
  if (disarmResult !== true && disarmResult !== "disarmed") {
    throw new SlackApiError({
      endpoint,
      httpStatus: 409,
      slackCode: "intent_cas_conflict",
      retryAfterSec,
      message: "Slack retry authorization could not be released.",
      intentCasConflict: true,
    });
  }
}

async function readResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SlackApiError({
      endpoint: "response",
      httpStatus: 413,
      message: "Slack response exceeded the size limit.",
      confirmedNotSent: response.status >= 400 && response.status < 500,
    });
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk =
        next.value instanceof Uint8Array
          ? next.value
          : new Uint8Array(next.value);
      received += chunk.byteLength;
      if (received > maxBytes) {
        await reader.cancel("Slack response exceeded the size limit");
        throw new SlackApiError({
          endpoint: "response",
          httpStatus: 413,
          message: "Slack response exceeded the size limit.",
          confirmedNotSent: response.status >= 400 && response.status < 500,
        });
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function readJson<T>(
  response: Response,
): Promise<{ readonly value: T | undefined; readonly received: number }> {
  const bytes = await readResponseBytes(response, SLACK_MAX_API_RESPONSE_BYTES);
  try {
    return {
      value: JSON.parse(new TextDecoder().decode(bytes)) as T,
      received: bytes.byteLength,
    };
  } catch {
    return { value: undefined, received: bytes.byteLength };
  }
}

function safeMessage(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, 300)
    : fallback;
}

export async function slackApiRequest<T = Record<string, unknown>>(
  options: SlackRequestOptions,
): Promise<T> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked(
      "channel",
      options.activityKind ?? "rest",
      SLACK_API_ORIGIN,
    );
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Slack traffic is blocked.",
    );
  }
  const origin = options.baseOriginOverride ?? SLACK_API_ORIGIN;
  const endpoint = assertSafeSlackApiUrl(
    slackApiUrl(options.path, origin),
    origin,
  );
  const host = new URL(endpoint).hostname;
  const controller = new AbortController();
  const offAirgap = onNodeAirgapChange((enabled) => {
    if (enabled && !controller.signal.aborted) {
      recordNodeAirgapBlocked("channel", options.activityKind ?? "rest", host);
      controller.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Slack request aborted.",
        ),
      );
    }
  });
  const mergedSignal = AbortSignal.any([
    combineSignal(options.signal, options.timeoutMs ?? SLACK_API_TIMEOUT_MS),
    controller.signal,
  ]);
  const body =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  const sentBytes = body ? encoder.encode(body).byteLength : 0;
  let physicalFetchStarted = false;
  let receivedBytes = 0;
  let state: "complete" | "failed" | "cancelled" = "failed";
  try {
    if (options.beforeAttempt && !(await options.beforeAttempt(mergedSignal))) {
      throw new SlackApiError({
        endpoint: options.path,
        httpStatus: 409,
        message: "Slack authorization was revoked before the request started.",
        confirmedNotSent: true,
      });
    }
    if (
      options.beforePhysicalSend &&
      !(await options.beforePhysicalSend(mergedSignal))
    ) {
      throw new SlackApiError({
        endpoint: options.path,
        httpStatus: 409,
        message: "Slack send was superseded before it started.",
        confirmedNotSent: true,
      });
    }
    if (mergedSignal.aborted)
      throw mergedSignal.reason ?? new DOMException("Aborted", "AbortError");
    const fetchResult = (options.fetchImpl ?? fetch)(endpoint, {
      method: options.method ?? "POST",
      redirect: "error",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json; charset=utf-8",
      },
      ...(body ? { body } : {}),
      signal: mergedSignal,
    });
    physicalFetchStarted = true;
    const response = await fetchResult;
    if (response.status === 429) {
      const retryAfterSec = resolveSlackRateLimitCooldownSec(
        retryAfterSeconds(response),
      );
      const cooldownUntilMs = Date.now() + retryAfterSec * 1000;
      options.onRateLimit?.(retryAfterSec, cooldownUntilMs);
      cancelResponseBodyBestEffort(response);
      if (options.ambiguousOnRateLimit) {
        throw new SlackApiError({
          endpoint: options.path,
          httpStatus: 429,
          retryAfterSec,
          message: "Slack rate limited the request.",
          ambiguousDelivery: true,
          confirmedNotSent: false,
        });
      }
      await disarmPhysicalSendOnRateLimit(
        options.disarmPhysicalSend,
        options.path,
        retryAfterSec,
        options.signal,
      );
      throw new SlackApiError({
        endpoint: options.path,
        httpStatus: 429,
        retryAfterSec,
        message: "Slack rate limited the request.",
        ambiguousDelivery: false,
        confirmedNotSent: true,
      });
    }
    if (
      options.nonIdempotent &&
      physicalFetchStarted &&
      (response.status >= 500 || response.status === 408)
    ) {
      const parsedRetryAfter = retryAfterSeconds(response);
      if (parsedRetryAfter !== undefined) {
        const cooldownSec = resolveSlackRateLimitCooldownSec(parsedRetryAfter);
        options.onRateLimit?.(cooldownSec, Date.now() + cooldownSec * 1000);
      }
      cancelResponseBodyBestEffort(response);
      throw new SlackApiError({
        endpoint: options.path,
        httpStatus: response.status,
        retryAfterSec: parsedRetryAfter,
        message: "Slack POST delivery status is ambiguous.",
        ambiguousDelivery: true,
        confirmedNotSent: false,
      });
    }
    const parsed = await readJson<T & SlackApiEnvelope>(response);
    receivedBytes = parsed.received;
    const envelope = parsed.value;
    if (!response.ok || !slackResponseOk(envelope)) {
      const code = slackResponseError(envelope);
      const retryAfterSec = retryAfterSeconds(response);
      if (retryAfterSec !== undefined) {
        const cooldownSec = resolveSlackRateLimitCooldownSec(retryAfterSec);
        options.onRateLimit?.(cooldownSec, Date.now() + cooldownSec * 1000);
      }
      const slackRejected = slackResponseRejected(envelope);
      const ambiguous = Boolean(
        !slackRejected && !slackResponseOk(envelope) && response.status < 400,
      );
      throw new SlackApiError({
        endpoint: options.path,
        httpStatus: response.status,
        slackCode: code,
        retryAfterSec,
        message: safeMessage(code, "Slack rejected the request."),
        ambiguousDelivery: ambiguous,
        confirmedNotSent:
          !ambiguous &&
          (slackRejected || (response.status >= 400 && response.status < 500)),
      });
    }
    state = "complete";
    return envelope as T;
  } catch (error) {
    if (error instanceof SlackApiError && !error.ambiguousDelivery) {
      if (error.intentCasConflict) throw error;
      if (
        options.nonIdempotent &&
        physicalFetchStarted &&
        !error.confirmedNotSent
      )
        throw new SlackApiError({
          endpoint: options.path,
          httpStatus: error.httpStatus || 502,
          slackCode: error.slackCode,
          message: "Slack POST delivery status is ambiguous.",
          ambiguousDelivery: true,
        });
      throw error;
    }
    if (error instanceof SlackApiError) throw error;
    if (error instanceof AirgapBlockedError) {
      if (!(options.nonIdempotent && physicalFetchStarted)) throw error;
      throw new SlackApiError({
        endpoint: options.path,
        httpStatus: 502,
        message: "Slack POST delivery status is ambiguous.",
        ambiguousDelivery: true,
      });
    }
    if (error instanceof SlackPermanentError) throw error;
    const aborted = mergedSignal.aborted;
    throw new SlackApiError({
      endpoint: options.path,
      httpStatus: 0,
      message: aborted
        ? "Slack request was cancelled."
        : "Slack request failed during transport.",
      ambiguousDelivery: Boolean(options.nonIdempotent && physicalFetchStarted),
      confirmedNotSent: !physicalFetchStarted,
    });
  } finally {
    offAirgap();
    if (mergedSignal.aborted) state = "cancelled";
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind ?? "rest",
      targetUrlOrHost: host,
      sent: physicalFetchStarted ? sentBytes : 0,
      received: receivedBytes,
      state,
    });
  }
}

export interface SlackConnectivityTestResult {
  readonly ok: boolean;
  readonly botId?: string;
  readonly botUsername?: string;
  readonly displayLabel?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

function credential(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function slackDiagnostic(
  error: unknown,
  tokenKind: "bot_token" | "app_token",
): { readonly errorCode: string; readonly message: string } {
  if (error instanceof AirgapBlockedError)
    return {
      errorCode: "AIRGAP_BLOCKED",
      message: "Air-Gapped Mode is active. Turn it off to connect to Slack.",
    };
  if (error instanceof SlackPermanentError)
    return {
      errorCode: error.errorCode,
      message: error.message,
    };
  if (error instanceof SlackApiError) {
    if (
      error.slackCode === "invalid_auth" ||
      error.slackCode === "token_revoked" ||
      error.slackCode === "account_inactive"
    )
      return {
        errorCode: "SLACK_INVALID_TOKEN",
        message: `Slack rejected the ${tokenKind.replace("_", " ")}. Copy a current token from the Slack app settings.`,
      };
    if (error.slackCode === "missing_scope")
      return {
        errorCode: "SLACK_MISSING_SCOPE",
        message: "The Slack app is missing a required permission scope.",
      };
    if (error.slackCode === "not_allowed_token_type")
      return {
        errorCode: "SLACK_TOKEN_TYPE_MISMATCH",
        message:
          "The token type is incorrect. Use an xapp- App-Level Token and an xoxb- Bot Token.",
      };
    if (error.slackCode === "method_not_supported_for_token_type")
      return {
        errorCode: "SLACK_TOKEN_TYPE_MISMATCH",
        message: "The token type is incorrect for this Slack API method.",
      };
    if (error.httpStatus === 429)
      return {
        errorCode: "SLACK_RATE_LIMITED",
        message:
          "Slack temporarily rate limited the connection test. Try again shortly.",
      };
    if (error.httpStatus === 0)
      return {
        errorCode: "SLACK_NETWORK_ERROR",
        message: "Could not reach Slack. Check the network or proxy settings.",
      };
  }
  return {
    errorCode: "SLACK_CONNECTION_FAILED",
    message: `Slack could not verify the ${tokenKind.replace("_", " ")}. Check the app configuration and try again.`,
  };
}

export async function testSlackConnection(
  credentials: Record<string, unknown>,
  _config: Record<string, unknown> | undefined,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly baseOriginOverride?: string;
  } = {},
): Promise<SlackConnectivityTestResult> {
  const appToken = credential(credentials.app_token);
  const botToken = credential(credentials.bot_token);
  if (!appToken.startsWith("xapp-") || !botToken.startsWith("xoxb-"))
    return {
      ok: false,
      errorCode: "INVALID_SLACK_CREDENTIALS",
      message:
        "Enter an App-Level Token beginning with xapp- and a Bot Token beginning with xoxb-.",
    };
  try {
    const auth = await slackApiRequest<Record<string, unknown>>({
      path: "/api/auth.test",
      token: botToken,
      fetchImpl: options.fetchImpl,
      baseOriginOverride: options.baseOriginOverride,
      activityKind: "auth_test",
    });
    if (!slackResponseOk(auth))
      throw new SlackApiError({
        endpoint: "/api/auth.test",
        httpStatus: 401,
        slackCode: slackResponseError(auth),
        message: "Slack rejected the Bot Token.",
      });
    const socket = await fetchSlackSocketUrl({
      appToken,
      fetchImpl: options.fetchImpl,
      baseOriginOverride: options.baseOriginOverride,
    });
    return {
      ok: true,
      botId: typeof auth.user_id === "string" ? auth.user_id : undefined,
      botUsername: typeof auth.user === "string" ? auth.user : undefined,
      displayLabel:
        typeof auth.team === "string" && auth.team.trim()
          ? `${auth.team} / Slack`
          : "Slack",
      ...(socket ? {} : {}),
    };
  } catch (error) {
    return {
      ok: false,
      ...slackDiagnostic(
        error,
        error instanceof SlackApiError && error.endpoint.includes("connections")
          ? "app_token"
          : "bot_token",
      ),
    };
  }
}

export async function fetchSlackSocketUrl(options: {
  readonly appToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
}): Promise<string> {
  let response: Record<string, unknown>;
  try {
    response = await slackApiRequest<Record<string, unknown>>({
      path: "/api/apps.connections.open",
      token: options.appToken,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      baseOriginOverride: options.baseOriginOverride,
      activityKind: "socket_open",
    });
  } catch (error) {
    if (!(error instanceof SlackApiError)) throw error;
    const code = error.slackCode;
    if (
      code === "invalid_auth" ||
      code === "token_revoked" ||
      code === "account_inactive"
    )
      throw new SlackPermanentError(
        "SLACK_INVALID_APP_TOKEN",
        "Slack rejected the App-Level Token. Copy a current xapp- token from the Slack app settings.",
      );
    if (
      code === "not_allowed_token_type" ||
      code === "method_not_supported_for_token_type"
    )
      throw new SlackPermanentError(
        "SLACK_TOKEN_TYPE_MISMATCH",
        "Use an xapp- App-Level Token for Socket Mode.",
      );
    if (code === "missing_scope")
      throw new SlackPermanentError(
        "SLACK_MISSING_SCOPE",
        "Enable the connections:write scope for the Slack App-Level Token.",
      );
    if (
      code === "socket_mode_disabled" ||
      code === "not_enabled" ||
      code === "app_not_enabled"
    )
      throw new SlackPermanentError(
        "SLACK_SOCKET_MODE_DISABLED",
        "Enable Socket Mode in the Slack app settings before connecting.",
      );
    throw error;
  }
  if (!slackResponseOk(response)) {
    const code = slackResponseError(response);
    if (code === "missing_scope")
      throw new SlackPermanentError(
        "SLACK_MISSING_SCOPE",
        "Enable the connections:write scope for the Slack App-Level Token.",
      );
    if (code === "not_allowed_token_type")
      throw new SlackPermanentError(
        "SLACK_TOKEN_TYPE_MISMATCH",
        "Use an xapp- App-Level Token for Socket Mode.",
      );
    throw new SlackPermanentError(
      "SLACK_SOCKET_MODE_DISABLED",
      "Enable Socket Mode in the Slack app settings before connecting.",
    );
  }
  const url = typeof response.url === "string" ? response.url : "";
  if (!url)
    throw new SlackPermanentError(
      "SLACK_SOCKET_URL_MISSING",
      "Slack did not return a Socket Mode WebSocket URL.",
    );
  return assertSafeSlackWsUrl(url);
}

export async function openSlackDm(options: {
  readonly botToken: string;
  readonly userId: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly onRateLimit?: (
    retryAfterSec: number,
    cooldownUntilMs: number,
  ) => void;
}): Promise<string> {
  const response = await slackApiRequest<Record<string, unknown>>({
    path: "/api/conversations.open",
    token: options.botToken,
    body: { users: options.userId },
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    baseOriginOverride: options.baseOriginOverride,
    activityKind: "conversations_open",
    beforeAttempt: options.beforeAttempt,
    onRateLimit: options.onRateLimit,
  });
  const channel = response.channel;
  const id =
    channel && typeof channel === "object"
      ? (channel as { id?: unknown }).id
      : undefined;
  if (typeof id !== "string" || !id.trim())
    throw new SlackApiError({
      endpoint: "/api/conversations.open",
      httpStatus: 502,
      message: "Slack did not return a DM channel.",
      confirmedNotSent: true,
    });
  return id;
}

export async function postSlackMessage(options: {
  readonly botToken: string;
  readonly channel: string;
  readonly text: string;
  readonly threadTs?: string;
  readonly blocks?: readonly Record<string, unknown>[];
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly onRateLimit?: (
    retryAfterSec: number,
    cooldownUntilMs: number,
  ) => void;
}): Promise<{ readonly ts?: string }> {
  const response = await slackApiRequest<Record<string, unknown>>({
    path: "/api/chat.postMessage",
    token: options.botToken,
    body: {
      channel: options.channel,
      text: options.text,
      ...(options.threadTs ? { thread_ts: options.threadTs } : {}),
      ...(options.blocks ? { blocks: options.blocks } : {}),
    },
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    baseOriginOverride: options.baseOriginOverride,
    activityKind: "chat_post_message",
    beforePhysicalSend: options.beforePhysicalSend,
    disarmPhysicalSend: options.disarmPhysicalSend,
    onRateLimit: options.onRateLimit,
    nonIdempotent: true,
    beforeAttempt: options.beforeAttempt,
  });
  return { ts: typeof response.ts === "string" ? response.ts : undefined };
}

export async function updateSlackMessage(options: {
  readonly botToken: string;
  readonly channel: string;
  readonly ts: string;
  readonly text: string;
  readonly blocks?: readonly Record<string, unknown>[];
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
}): Promise<void> {
  await slackApiRequest({
    path: "/api/chat.update",
    token: options.botToken,
    body: {
      channel: options.channel,
      ts: options.ts,
      text: options.text,
      ...(options.blocks ? { blocks: options.blocks } : {}),
    },
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    baseOriginOverride: options.baseOriginOverride,
    activityKind: "chat_update",
    nonIdempotent: true,
  });
}

export async function downloadSlackAttachment(options: {
  readonly botToken: string;
  readonly file: SlackFile;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
}): Promise<Uint8Array> {
  const raw = options.file.url_private_download ?? options.file.url_private;
  if (!raw)
    throw new SlackPermanentError(
      "SLACK_MEDIA_URL_MISSING",
      "Slack attachment did not include a download URL.",
    );
  const url = assertSafeSlackFileUrl(raw);
  if (isNodeAirgapBlockingOutbound())
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Slack media is blocked.",
    );
  const controller = new AbortController();
  const offAirgap = onNodeAirgapChange((enabled) => {
    if (enabled && !controller.signal.aborted)
      controller.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Slack media request aborted.",
        ),
      );
  });
  const signal = AbortSignal.any([
    combineSignal(options.signal, SLACK_MEDIA_TIMEOUT_MS),
    controller.signal,
  ]);
  let received = 0;
  let state: "complete" | "failed" | "cancelled" = "failed";
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${options.botToken}` },
      signal,
    });
    if (
      !response.ok ||
      response.type === "opaqueredirect" ||
      response.status >= 300
    )
      throw new SlackPermanentError(
        "SLACK_MEDIA_DOWNLOAD_FAILED",
        "Slack rejected the attachment download.",
      );
    const maxBytes = options.maxBytes ?? SLACK_MAX_INBOUND_MEDIA_BYTES;
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes)
      throw new SlackPermanentError(
        "SLACK_MEDIA_TOO_LARGE",
        "Slack attachment exceeded the size limit.",
      );
    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const chunk =
          next.value instanceof Uint8Array
            ? next.value
            : new Uint8Array(next.value);
        received += chunk.byteLength;
        if (received > maxBytes) {
          await reader.cancel("Slack attachment exceeded the size limit");
          throw new SlackPermanentError(
            "SLACK_MEDIA_TOO_LARGE",
            "Slack attachment exceeded the size limit.",
          );
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    state = "complete";
    return bytes;
  } finally {
    offAirgap();
    if (signal.aborted) state = "cancelled";
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media_download",
      targetUrlOrHost: SLACK_FILES_HOST,
      received,
      state,
    });
  }
}

export async function sendSlackOutboundMedia(options: {
  readonly botToken: string;
  readonly channel: string;
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mediaType?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly onRateLimit?: (
    retryAfterSec: number,
    cooldownUntilMs: number,
  ) => void;
}): Promise<SendOutcome> {
  if (options.bytes.byteLength > SLACK_MAX_OUTBOUND_MEDIA_BYTES)
    return {
      ok: false,
      retryable: false,
      confirmedNotSent: true,
      errorCode: "SLACK_MEDIA_TOO_LARGE",
    };
  let physical = false;
  let uploadSucceeded = false;
  let rateLimitUntilMs: number | undefined;
  const notifyRateLimit = (retryAfterSec: number, untilMs?: number): number => {
    const resolvedSec = resolveSlackRateLimitCooldownSec(retryAfterSec);
    const anchoredUntilMs =
      untilMs !== undefined && Number.isFinite(untilMs)
        ? untilMs
        : Date.now() + resolvedSec * 1000;
    if (rateLimitUntilMs === undefined || anchoredUntilMs > rateLimitUntilMs) {
      rateLimitUntilMs = anchoredUntilMs;
      options.onRateLimit?.(resolvedSec, anchoredUntilMs);
    }
    return rateLimitUntilMs;
  };
  try {
    const upload = await slackApiRequest<Record<string, unknown>>({
      path: "/api/files.getUploadURLExternal",
      token: options.botToken,
      body: { filename: options.filename, length: options.bytes.byteLength },
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      baseOriginOverride: options.baseOriginOverride,
      activityKind: "media_upload_url",
      beforeAttempt: options.beforeAttempt,
      onRateLimit: notifyRateLimit,
    });
    const uploadUrl =
      typeof upload.upload_url === "string" ? upload.upload_url : "";
    const fileId = typeof upload.file_id === "string" ? upload.file_id : "";
    if (!fileId || !uploadUrl)
      throw new SlackPermanentError(
        "SLACK_MEDIA_UPLOAD_URL_MISSING",
        "Slack did not return an upload URL.",
      );
    let parsed: URL;
    try {
      parsed = new URL(uploadUrl);
    } catch {
      throw new SlackPermanentError(
        "SLACK_MEDIA_URL_UNTRUSTED",
        "Slack returned an invalid upload URL.",
      );
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.hostname.toLowerCase() !== SLACK_FILES_HOST
    )
      throw new SlackPermanentError(
        "SLACK_MEDIA_URL_UNTRUSTED",
        "Slack returned an untrusted upload URL.",
      );
    const controller = new AbortController();
    const offAirgap = onNodeAirgapChange((enabled) => {
      if (enabled && !controller.signal.aborted)
        controller.abort(
          new AirgapBlockedError(
            "Air-Gapped Mode is active: Slack media upload aborted.",
          ),
        );
    });
    try {
      if (isNodeAirgapBlockingOutbound()) {
        recordNodeAirgapBlocked("channel", "media_upload", SLACK_FILES_HOST);
        throw new AirgapBlockedError(
          "Air-Gapped Mode is active: Slack media upload blocked.",
        );
      }
      const signal = options.signal
        ? AbortSignal.any([
            options.signal,
            controller.signal,
            AbortSignal.timeout(SLACK_MEDIA_TIMEOUT_MS),
          ])
        : AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(SLACK_MEDIA_TIMEOUT_MS),
          ]);
      if (options.beforeAttempt && !(await options.beforeAttempt(signal)))
        return {
          ok: false,
          retryable: false,
          confirmedNotSent: true,
          errorCode: "CHANNEL_SEND_SUPERSEDED",
        };
      if (
        options.beforePhysicalSend &&
        !(await options.beforePhysicalSend(signal))
      )
        return {
          ok: false,
          retryable: false,
          confirmedNotSent: true,
          errorCode: "CHANNEL_SEND_SUPERSEDED",
        };
      if (signal.aborted)
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      physical = true;
      const uploadResponse = await (options.fetchImpl ?? fetch)(uploadUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": options.mediaType ?? "application/octet-stream",
        },
        body: options.bytes as unknown as BodyInit,
        signal,
      });
      if (!uploadResponse.ok) {
        const parsedRetryAfter = retryAfterSeconds(uploadResponse);
        const retryAfterSec =
          uploadResponse.status === 429
            ? resolveSlackRateLimitCooldownSec(parsedRetryAfter)
            : parsedRetryAfter;
        if (retryAfterSec !== undefined) {
          notifyRateLimit(retryAfterSec);
        }
        cancelResponseBodyBestEffort(uploadResponse);
        if (uploadResponse.status === 429) {
          await disarmPhysicalSendOnRateLimit(
            options.disarmPhysicalSend,
            "files.upload",
            retryAfterSec,
            options.signal,
          );
        }
        const ambiguous =
          physical &&
          (uploadResponse.status >= 500 || uploadResponse.status === 408);
        throw new SlackApiError({
          endpoint: "files.upload",
          httpStatus: uploadResponse.status,
          retryAfterSec,
          message: "Slack rejected the file upload.",
          ambiguousDelivery: ambiguous,
          confirmedNotSent:
            !ambiguous &&
            uploadResponse.status >= 400 &&
            uploadResponse.status < 500,
        });
      }
      uploadSucceeded = true;
    } finally {
      offAirgap();
      recordNodeNetworkActivity({
        source: "channel",
        kind: "media_upload",
        targetUrlOrHost: SLACK_FILES_HOST,
        sent: physical ? options.bytes.byteLength : 0,
        state: controller.signal.aborted
          ? "cancelled"
          : uploadSucceeded
            ? "complete"
            : "failed",
      });
    }
    const completed = await slackApiRequest<Record<string, unknown>>({
      path: "/api/files.completeUploadExternal",
      token: options.botToken,
      body: {
        files: [{ id: fileId, title: options.filename }],
        channel_id: options.channel,
      },
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      baseOriginOverride: options.baseOriginOverride,
      activityKind: "media_complete",
      beforePhysicalSend: options.beforePhysicalSend,
      beforeAttempt: options.beforeAttempt,
      onRateLimit: notifyRateLimit,
      ambiguousOnRateLimit: true,
      nonIdempotent: true,
    });
    const ts = typeof completed.ts === "string" ? completed.ts : undefined;
    return { ok: true, ...(ts ? { sentMessageId: ts } : {}) };
  } catch (error) {
    const slackError = error instanceof SlackApiError ? error : undefined;
    const uploadInFlight = physical && !uploadSucceeded;
    const uploadAmbiguous =
      uploadInFlight &&
      !(
        slackError &&
        (slackError.confirmedNotSent ||
          slackError.ambiguousDelivery ||
          slackError.intentCasConflict)
      );
    if (slackError || uploadAmbiguous) {
      const ambiguous = Boolean(
        slackError?.ambiguousDelivery || uploadAmbiguous,
      );
      const intentCasConflict = Boolean(slackError?.intentCasConflict);
      const rateLimited =
        !intentCasConflict && !ambiguous && slackError?.httpStatus === 429;
      const hasCooldown =
        rateLimited ||
        slackError?.retryAfterSec !== undefined ||
        rateLimitUntilMs !== undefined;
      let cooldownSec: number | undefined;
      let cooldownUntil: string | undefined;
      if (hasCooldown) {
        const untilMs =
          rateLimitUntilMs ??
          notifyRateLimit(
            resolveSlackRateLimitCooldownSec(slackError?.retryAfterSec),
          );
        const remainingMs = Math.max(untilMs - Date.now(), 0);
        cooldownSec = Math.max(1, Math.ceil(remainingMs / 1000));
        cooldownUntil = new Date(untilMs).toISOString();
      }
      const httpStatus = slackError?.httpStatus ?? 0;
      const confirmedNotSent = intentCasConflict
        ? false
        : (slackError?.confirmedNotSent ?? false);
      const permanentRejection =
        !intentCasConflict &&
        !ambiguous &&
        confirmedNotSent &&
        httpStatus >= 400 &&
        httpStatus < 500 &&
        httpStatus !== 401 &&
        httpStatus !== 403 &&
        httpStatus !== 408 &&
        httpStatus !== 409 &&
        httpStatus !== 429;
      return {
        ok: false,
        retryable:
          !intentCasConflict &&
          !ambiguous &&
          (httpStatus === 408 ||
            httpStatus === 429 ||
            httpStatus >= 500 ||
            httpStatus === 0),
        ...(permanentRejection ? { permanentRejection: true } : {}),
        confirmedNotSent,
        ambiguousDelivery: ambiguous,
        intentCasConflict: slackError?.intentCasConflict,
        ...(rateLimited ? { runtimeStatus: "cooldown" as const } : {}),
        ...(cooldownSec !== undefined ? { cooldownSec } : {}),
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
        errorCode: ambiguous
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : rateLimited
            ? "SLACK_RATE_LIMITED"
            : "SLACK_MEDIA_UPLOAD_FAILED",
      };
    }
    if (error instanceof AirgapBlockedError) {
      return {
        ok: false,
        retryable: false,
        confirmedNotSent: true,
        errorCode: "AIRGAP_BLOCKED",
      };
    }
    return {
      ok: false,
      retryable: false,
      confirmedNotSent: true,
      errorCode:
        error instanceof SlackPermanentError
          ? error.errorCode
          : "SLACK_MEDIA_UPLOAD_FAILED",
    };
  }
}
