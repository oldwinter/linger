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
import type { ChannelConnectivityTestResult } from "../types.js";
import {
  assertSafeDingTalkApiUrl,
  assertSafeDingTalkStreamUrl,
  DINGTALK_API_ORIGIN,
  DINGTALK_API_TIMEOUT_MS,
  DINGTALK_ACCESS_TOKEN_DEFAULT_TTL_MS,
  DINGTALK_ACCESS_TOKEN_MAX_TTL_MS,
  DINGTALK_ACCESS_TOKEN_SAFETY_MS,
  DINGTALK_FILE_HOST,
  DINGTALK_MAX_API_RESPONSE_BYTES,
  DINGTALK_MAX_INBOUND_MEDIA_BYTES,
  DINGTALK_MAX_OUTBOUND_MEDIA_BYTES,
  DINGTALK_MEDIA_TIMEOUT_MS,
  DingTalkApiError,
  DingTalkPermanentError,
  dingTalkApiUrl,
  dingTalkResponseError,
  dingTalkResponseMessage,
  dingTalkResponseOk,
  dingTalkResponseRejected,
  sanitizeDingTalkMessage,
} from "./protocol.js";

const encoder = new TextEncoder();
const credential = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

export interface DingTalkRequestOptions {
  readonly path: string;
  readonly accessToken?: string;
  readonly body?: Record<string, unknown>;
  readonly method?: "GET" | "POST" | "PUT";
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly baseOriginOverride?: string;
  readonly activityKind?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly nonIdempotent?: boolean;
  readonly knownSecrets?: readonly string[];
}

function mergedSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function retryAfterSeconds(response: Response): number | undefined {
  const value = Number(response.headers.get("retry-after"));
  return Number.isFinite(value) && value >= 0 ? Math.min(60, value) : undefined;
}

async function readResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new DingTalkApiError({
      endpoint: "response",
      httpStatus: response.status,
      message: "DingTalk response exceeded the size limit.",
      responseBodyLimitExceeded: true,
    });
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk =
        next.value instanceof Uint8Array
          ? next.value
          : new Uint8Array(next.value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel("DingTalk response exceeded the size limit");
        throw new DingTalkApiError({
          endpoint: "response",
          httpStatus: response.status,
          message: "DingTalk response exceeded the size limit.",
          responseBodyLimitExceeded: true,
        });
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function readJson<T>(
  response: Response,
): Promise<{ readonly value: T | undefined; readonly received: number }> {
  const bytes = await readResponseBytes(
    response,
    DINGTALK_MAX_API_RESPONSE_BYTES,
  );
  try {
    return {
      value: JSON.parse(new TextDecoder().decode(bytes)) as T,
      received: bytes.byteLength,
    };
  } catch {
    return { value: undefined, received: bytes.byteLength };
  }
}

function safeMessage(
  value: unknown,
  fallback: string,
  knownSecrets: readonly string[] = [],
): string {
  return sanitizeDingTalkMessage(
    typeof value === "string" && value.trim() ? value.trim() : fallback,
    knownSecrets,
  );
}

function mapPermanentRequestError(
  error: unknown,
  phase: "oauth" | "gateway",
  knownSecrets: readonly string[],
): DingTalkPermanentError | undefined {
  if (!(error instanceof DingTalkApiError)) return undefined;
  if (
    error.httpStatus === 429 ||
    (error.httpStatus !== undefined && error.httpStatus >= 500)
  )
    return undefined;
  const code = error.dingTalkCode ?? "";
  const normalizedCode = code.trim().toLowerCase();
  const oauthPermanentCodes = new Set([
    "invalidclientidorsecret",
    "invalid_client",
    "unauthorized_client",
    "invalidappkey",
    "invalid_app_key",
    "app_not_found",
    "invalid_client_id_or_secret",
  ]);
  if (phase === "oauth") {
    if (error.httpStatus === 401)
      return new DingTalkPermanentError(
        "DINGTALK_INVALID_CREDENTIALS",
        "DingTalk rejected the Client ID or Client Secret.",
        knownSecrets,
      );
    if (error.httpStatus === 403)
      return new DingTalkPermanentError(
        "DINGTALK_PERMISSION_DENIED",
        "DingTalk denied Stream permission. Enable the bot and Stream mode in the Open Platform.",
        knownSecrets,
      );
    if (error.httpStatus === 400 && oauthPermanentCodes.has(normalizedCode))
      return new DingTalkPermanentError(
        normalizedCode.includes("app")
          ? "DINGTALK_CONFIG_INVALID"
          : "DINGTALK_INVALID_CREDENTIALS",
        "DingTalk rejected the Stream app configuration.",
        knownSecrets,
      );
    return undefined;
  }
  if (error.httpStatus === 401 || /auth|unauthor|invalid.?token/iu.test(code))
    return new DingTalkPermanentError(
      "DINGTALK_INVALID_CREDENTIALS",
      "DingTalk rejected the Client ID or Client Secret.",
      knownSecrets,
    );
  if (
    error.httpStatus === 403 ||
    /permission|scope|forbidden|not.?enabled/iu.test(code)
  )
    return new DingTalkPermanentError(
      "DINGTALK_PERMISSION_DENIED",
      "DingTalk denied Stream permission. Enable the bot and Stream mode in the Open Platform.",
      knownSecrets,
    );
  if (error.httpStatus === 400)
    return new DingTalkPermanentError(
      "DINGTALK_CONFIG_INVALID",
      "DingTalk rejected the Stream app configuration.",
      knownSecrets,
    );
  return undefined;
}

export async function dingtalkApiRequest<T = Record<string, unknown>>(
  options: DingTalkRequestOptions,
): Promise<T> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked(
      "channel",
      options.activityKind ?? "rest",
      DINGTALK_API_ORIGIN,
    );
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: DingTalk traffic is blocked.",
    );
  }
  const origin = options.baseOriginOverride ?? DINGTALK_API_ORIGIN;
  const endpoint = assertSafeDingTalkApiUrl(
    dingTalkApiUrl(options.path, origin),
  );
  const host = new URL(endpoint).hostname;
  const airgapController = new AbortController();
  const offAirgap = onNodeAirgapChange((enabled) => {
    if (enabled && !airgapController.signal.aborted) {
      recordNodeAirgapBlocked("channel", options.activityKind ?? "rest", host);
      airgapController.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: DingTalk request aborted.",
        ),
      );
    }
  });
  const signal = AbortSignal.any([
    mergedSignal(options.signal, options.timeoutMs ?? DINGTALK_API_TIMEOUT_MS),
    airgapController.signal,
  ]);
  const body =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  const sentBytes = body ? encoder.encode(body).byteLength : 0;
  let physicalFetchStarted = false;
  let received = 0;
  let state: "complete" | "failed" | "cancelled" = "failed";
  try {
    if (options.beforeAttempt && !(await options.beforeAttempt(signal)))
      throw new DingTalkApiError({
        endpoint: options.path,
        httpStatus: 409,
        confirmedNotSent: true,
        message:
          "DingTalk authorization was revoked before the request started.",
      });
    if (
      options.beforePhysicalSend &&
      !(await options.beforePhysicalSend(signal))
    )
      throw new DingTalkApiError({
        endpoint: options.path,
        httpStatus: 409,
        confirmedNotSent: true,
        message: "DingTalk send was superseded before it started.",
      });
    if (signal.aborted)
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    physicalFetchStarted = true;
    const response = await (options.fetchImpl ?? fetch)(endpoint, {
      method: options.method ?? "POST",
      redirect: "error",
      headers: {
        accept: "application/json",
        ...(options.accessToken
          ? { authorization: `Bearer ${options.accessToken}` }
          : {}),
        "content-type": "application/json; charset=utf-8",
      },
      ...(body ? { body } : {}),
      signal,
    });
    const parsed = await readJson<T & Record<string, unknown>>(response);
    received = parsed.received;
    const envelope = parsed.value;
    if (!response.ok || !dingTalkResponseOk(envelope)) {
      const code = dingTalkResponseError(envelope);
      if (response.status === 429 && options.disarmPhysicalSend) {
        let result: Awaited<ReturnType<OutboundDisarmPhysicalSendHook>>;
        try {
          result = await options.disarmPhysicalSend();
        } catch {
          result = "conflict";
        }
        if (
          result === "conflict" ||
          result === "transient_failed" ||
          result === false
        )
          throw new DingTalkApiError({
            endpoint: options.path,
            httpStatus: 409,
            dingTalkCode: "intent_cas_conflict",
            intentCasConflict: true,
            message: "DingTalk retry authorization could not be released.",
          });
      }
      const rejected = dingTalkResponseRejected(envelope);
      const ambiguous =
        options.nonIdempotent === true &&
        physicalFetchStarted &&
        !rejected &&
        response.status >= 500;
      throw new DingTalkApiError({
        endpoint: options.path,
        httpStatus: response.status,
        dingTalkCode: code,
        retryAfterSec: retryAfterSeconds(response),
        message: safeMessage(
          dingTalkResponseMessage(envelope),
          "DingTalk rejected the request.",
          options.knownSecrets,
        ),
        ambiguousDelivery: ambiguous,
        confirmedNotSent:
          !ambiguous &&
          (rejected || (response.status >= 400 && response.status < 500)),
      });
    }
    state = "complete";
    return envelope as T;
  } catch (error) {
    if (error instanceof DingTalkApiError) {
      if (
        options.nonIdempotent &&
        error.responseBodyLimitExceeded &&
        (error.httpStatus >= 500 ||
          (error.httpStatus >= 200 && error.httpStatus < 300))
      )
        throw new DingTalkApiError({
          endpoint: options.path,
          httpStatus: error.httpStatus,
          dingTalkCode: error.dingTalkCode,
          ambiguousDelivery: true,
          message: "DingTalk POST delivery status is ambiguous.",
          knownSecrets: options.knownSecrets ?? [options.accessToken ?? ""],
        });
      if (error.intentCasConflict || error.ambiguousDelivery) throw error;
      if (
        options.nonIdempotent &&
        physicalFetchStarted &&
        !error.confirmedNotSent
      )
        throw new DingTalkApiError({
          endpoint: options.path,
          httpStatus: error.httpStatus || 502,
          dingTalkCode: error.dingTalkCode,
          ambiguousDelivery: true,
          message: "DingTalk POST delivery status is ambiguous.",
          knownSecrets: options.knownSecrets ?? [options.accessToken ?? ""],
        });
      throw error;
    }
    if (
      error instanceof AirgapBlockedError &&
      options.nonIdempotent &&
      physicalFetchStarted
    )
      throw new DingTalkApiError({
        endpoint: options.path,
        httpStatus: 502,
        ambiguousDelivery: true,
        message: "DingTalk POST delivery status is ambiguous.",
        knownSecrets: options.knownSecrets ?? [options.accessToken ?? ""],
      });
    if (error instanceof DingTalkPermanentError) throw error;
    throw new DingTalkApiError({
      endpoint: options.path,
      httpStatus: 0,
      message: signal.aborted
        ? "DingTalk request was cancelled."
        : "DingTalk request failed during transport.",
      ambiguousDelivery: Boolean(options.nonIdempotent && physicalFetchStarted),
      confirmedNotSent: !physicalFetchStarted,
      knownSecrets: [options.accessToken ?? ""],
    });
  } finally {
    offAirgap();
    if (signal.aborted) state = "cancelled";
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind ?? "rest",
      targetUrlOrHost: host,
      sent: physicalFetchStarted ? sentBytes : 0,
      received,
      state,
    });
  }
}

export interface DingTalkStreamEndpoint {
  readonly endpoint: string;
  readonly ticket: string;
  readonly accessToken: string;
  readonly accessTokenExpiresAtMs: number;
}

export async function fetchDingTalkStreamEndpoint(options: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
}): Promise<DingTalkStreamEndpoint> {
  const knownSecrets = [options.clientSecret, options.clientId];
  let tokenResponse: Record<string, unknown>;
  try {
    tokenResponse = await dingtalkApiRequest<Record<string, unknown>>({
      path: "/v1.0/oauth2/accessToken",
      body: { clientId: options.clientId, clientSecret: options.clientSecret },
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      baseOriginOverride: options.baseOriginOverride,
      activityKind: "oauth_token",
      knownSecrets,
    });
  } catch (error) {
    const permanent = mapPermanentRequestError(error, "oauth", knownSecrets);
    if (permanent) throw permanent;
    throw error;
  }
  const accessToken = credential(
    tokenResponse.accessToken ?? tokenResponse.access_token,
  );
  if (!accessToken)
    throw new DingTalkPermanentError(
      "DINGTALK_UNAUTHORIZED",
      "DingTalk did not return an access token. Check the Client ID and Client Secret.",
      [...knownSecrets, accessToken],
    );
  const expireInRaw = tokenResponse.expireIn ?? tokenResponse.expire_in;
  const expireInSec = Number(expireInRaw);
  const ttlMs =
    Number.isFinite(expireInSec) && expireInSec > 0
      ? Math.min(DINGTALK_ACCESS_TOKEN_MAX_TTL_MS, expireInSec * 1000)
      : DINGTALK_ACCESS_TOKEN_DEFAULT_TTL_MS;
  const accessTokenExpiresAtMs =
    Date.now() + Math.max(1_000, ttlMs - DINGTALK_ACCESS_TOKEN_SAFETY_MS);
  let gateway: Record<string, unknown>;
  try {
    gateway = await dingtalkApiRequest<Record<string, unknown>>({
      path: "/v1.0/gateway/connections/open",
      accessToken,
      body: {
        clientId: options.clientId,
        subscriptions: [
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
        ],
      },
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      baseOriginOverride: options.baseOriginOverride,
      activityKind: "stream_open",
      knownSecrets: [...knownSecrets, accessToken],
    });
  } catch (error) {
    const permanent = mapPermanentRequestError(error, "gateway", [
      ...knownSecrets,
      accessToken,
    ]);
    if (permanent) throw permanent;
    throw error;
  }
  const rawEndpoint = credential(gateway.endpoint);
  const ticket = credential(gateway.ticket);
  if (!rawEndpoint || !ticket)
    throw new DingTalkPermanentError(
      "DINGTALK_STREAM_ENDPOINT_INVALID",
      "DingTalk did not return a Stream endpoint and ticket.",
    );
  return {
    endpoint: assertSafeDingTalkStreamUrl(rawEndpoint),
    ticket,
    accessToken,
    accessTokenExpiresAtMs,
  };
}

function diagnostic(error: unknown): {
  readonly errorCode: string;
  readonly message: string;
} {
  if (error instanceof AirgapBlockedError)
    return {
      errorCode: "AIRGAP_BLOCKED",
      message: "Air-Gapped Mode is active. Turn it off to connect to DingTalk.",
    };
  if (error instanceof DingTalkPermanentError)
    return { errorCode: error.errorCode, message: error.message };
  if (error instanceof DingTalkApiError) {
    if (error.httpStatus === 429)
      return {
        errorCode: "DINGTALK_RATE_LIMITED",
        message:
          "DingTalk temporarily rate limited the connection test. Try again shortly.",
      };
    if (error.httpStatus >= 500)
      return {
        errorCode: "DINGTALK_SERVICE_UNAVAILABLE",
        message:
          "DingTalk is temporarily unavailable. Try the connection test again shortly.",
      };
    if (
      error.httpStatus === 401 ||
      /invalid.?token|invalid.?client|invalid.?credential|unauthor/iu.test(
        error.dingTalkCode ?? "",
      )
    )
      return {
        errorCode: "DINGTALK_INVALID_CREDENTIALS",
        message: "DingTalk rejected the Client ID or Client Secret.",
      };
    if (
      error.httpStatus === 403 ||
      /permission|scope|forbidden/iu.test(error.dingTalkCode ?? "")
    )
      return {
        errorCode: "DINGTALK_PERMISSION_DENIED",
        message:
          "DingTalk denied Stream permission. Enable the bot and Stream mode in the Open Platform.",
      };
    if (error.httpStatus === 0)
      return {
        errorCode: "DINGTALK_NETWORK_ERROR",
        message:
          "Could not reach DingTalk. Check the network or proxy settings.",
      };
  }
  return {
    errorCode: "DINGTALK_CONNECTION_FAILED",
    message: "DingTalk could not verify the app configuration.",
  };
}

export async function testDingTalkConnection(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | undefined,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly baseOriginOverride?: string;
  } = {},
): Promise<ChannelConnectivityTestResult> {
  const clientId = credential(credentials.client_id);
  const clientSecret = credential(credentials.client_secret);
  if (!clientId || !clientSecret)
    return {
      ok: false,
      errorCode: "INVALID_DINGTALK_CREDENTIALS",
      message: "Enter a DingTalk Client ID and Client Secret.",
    };
  try {
    await fetchDingTalkStreamEndpoint({
      clientId,
      clientSecret,
      fetchImpl: options.fetchImpl,
      baseOriginOverride: options.baseOriginOverride,
    });
    const label = credential(config?.display_label);
    return {
      ok: true,
      botId: clientId,
      botUsername: clientId,
      displayLabel: label || "DingTalk",
    };
  } catch (error) {
    return { ok: false, ...diagnostic(error) };
  }
}

function textPayload(text: string): Record<string, unknown> {
  return {
    msgKey: "sampleMarkdown",
    msgParam: JSON.stringify({ title: "LingerX", text }),
  };
}

export async function postDingTalkMessage(options: {
  readonly accessToken: string;
  readonly clientId: string;
  readonly userId: string;
  readonly text: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly knownSecrets?: readonly string[];
}): Promise<{ readonly messageId?: string }> {
  const result = await dingtalkApiRequest<Record<string, unknown>>({
    path: "/v1.0/robot/oToMessages/batchSend",
    accessToken: options.accessToken,
    body: {
      robotCode: options.clientId,
      userIds: [options.userId],
      ...textPayload(options.text),
    },
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    baseOriginOverride: options.baseOriginOverride,
    activityKind: "message_send",
    beforeAttempt: options.beforeAttempt,
    beforePhysicalSend: options.beforePhysicalSend,
    disarmPhysicalSend: options.disarmPhysicalSend,
    nonIdempotent: true,
    knownSecrets: options.knownSecrets ?? [options.accessToken],
  });
  const id = credential(
    result.processQueryKey ?? result.messageId ?? result.msgId,
  );
  return id ? { messageId: id } : {};
}

export async function postDingTalkCard(options: {
  readonly accessToken: string;
  readonly clientId: string;
  readonly userId: string;
  readonly cardTemplateId?: string;
  readonly card: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly knownSecrets?: readonly string[];
}): Promise<{ readonly instanceId?: string }> {
  const result = await dingtalkApiRequest<Record<string, unknown>>({
    path: "/v1.0/card/instances/createAndDeliver",
    accessToken: options.accessToken,
    body: {
      cardTemplateId: options.cardTemplateId ?? "",
      openSpaceId: `dtv1.card://IM_ROBOT.${options.userId}`,
      cardData: options.card,
      outTrackId: credential(options.card.decisionId) || undefined,
    },
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    baseOriginOverride: options.baseOriginOverride,
    activityKind: "card_send",
    beforeAttempt: options.beforeAttempt,
    beforePhysicalSend: options.beforePhysicalSend,
    disarmPhysicalSend: options.disarmPhysicalSend,
    nonIdempotent: true,
    knownSecrets: options.knownSecrets ?? [options.accessToken],
  });
  const id = credential(result.instanceId ?? result.outTrackId);
  return id ? { instanceId: id } : {};
}

export async function updateDingTalkCard(options: {
  readonly accessToken: string;
  readonly instanceId: string;
  readonly card: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly knownSecrets?: readonly string[];
}): Promise<void> {
  await dingtalkApiRequest({
    path: "/v1.0/card/instances",
    method: "PUT",
    accessToken: options.accessToken,
    body: { instanceId: options.instanceId, cardData: options.card },
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    baseOriginOverride: options.baseOriginOverride,
    activityKind: "card_update",
    beforeAttempt: options.beforeAttempt,
    beforePhysicalSend: options.beforePhysicalSend,
    nonIdempotent: true,
    knownSecrets: options.knownSecrets ?? [options.accessToken],
  });
}

export async function downloadDingTalkAttachment(options: {
  readonly accessToken: string;
  readonly url: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
  readonly knownSecrets?: readonly string[];
}): Promise<Uint8Array> {
  const url = assertSafeDingTalkApiUrl(options.url);
  const controller = new AbortController();
  const off = onNodeAirgapChange((enabled) => {
    if (enabled)
      controller.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: DingTalk media is blocked.",
        ),
      );
  });
  const signal = AbortSignal.any([
    mergedSignal(options.signal, DINGTALK_MEDIA_TIMEOUT_MS),
    controller.signal,
  ]);
  const maxBytes = options.maxBytes ?? DINGTALK_MAX_INBOUND_MEDIA_BYTES;
  let received = 0;
  let state: "complete" | "failed" | "cancelled" = "failed";
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${options.accessToken}` },
      signal,
    });
    const declared = Number(response.headers.get("content-length"));
    if (!response.ok || response.status >= 300)
      throw new DingTalkPermanentError(
        "DINGTALK_MEDIA_DOWNLOAD_FAILED",
        "DingTalk rejected the attachment download.",
      );
    if (Number.isFinite(declared) && declared > maxBytes)
      throw new DingTalkPermanentError(
        "DINGTALK_MEDIA_TOO_LARGE",
        "DingTalk attachment exceeded the size limit.",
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
          await reader.cancel("DingTalk attachment exceeded the size limit");
          throw new DingTalkPermanentError(
            "DINGTALK_MEDIA_TOO_LARGE",
            "DingTalk attachment exceeded the size limit.",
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
    off();
    if (signal.aborted) state = "cancelled";
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media_download",
      targetUrlOrHost: DINGTALK_FILE_HOST,
      received,
      state,
    });
  }
}

export async function sendDingTalkOutboundMedia(options: {
  readonly accessToken: string;
  readonly clientId: string;
  readonly userId: string;
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mediaType?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly baseOriginOverride?: string;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  readonly knownSecrets?: readonly string[];
}): Promise<SendOutcome> {
  if (options.bytes.byteLength > DINGTALK_MAX_OUTBOUND_MEDIA_BYTES)
    return {
      ok: false,
      retryable: false,
      confirmedNotSent: true,
      errorCode: "DINGTALK_MEDIA_TOO_LARGE",
    };
  try {
    const response = await dingtalkApiRequest<Record<string, unknown>>({
      path: "/v1.0/robot/oToMessages/batchSend",
      accessToken: options.accessToken,
      body: {
        robotCode: options.clientId,
        userIds: [options.userId],
        msgKey: "sampleImage",
        msgParam: JSON.stringify({
          photoURL: `data:${options.mediaType ?? "application/octet-stream"};base64,${Buffer.from(options.bytes).toString("base64")}`,
          downloadCode: options.filename,
        }),
      },
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      baseOriginOverride: options.baseOriginOverride,
      activityKind: "media_send",
      beforeAttempt: options.beforeAttempt,
      beforePhysicalSend: options.beforePhysicalSend,
      disarmPhysicalSend: options.disarmPhysicalSend,
      nonIdempotent: true,
      knownSecrets: options.knownSecrets ?? [options.accessToken],
    });
    const id = credential(
      response.processQueryKey ?? response.messageId ?? response.msgId,
    );
    return { ok: true, ...(id ? { sentMessageId: id } : {}) };
  } catch (error) {
    if (error instanceof DingTalkApiError) {
      const permanentRejection =
        !error.intentCasConflict &&
        !error.ambiguousDelivery &&
        error.confirmedNotSent &&
        error.httpStatus >= 400 &&
        error.httpStatus < 500 &&
        error.httpStatus !== 401 &&
        error.httpStatus !== 403 &&
        error.httpStatus !== 408 &&
        error.httpStatus !== 409 &&
        error.httpStatus !== 429;
      return {
        ok: false,
        retryable:
          !error.intentCasConflict &&
          !error.ambiguousDelivery &&
          (error.httpStatus === 408 ||
            error.httpStatus === 429 ||
            error.httpStatus >= 500 ||
            error.httpStatus === 0),
        ...(permanentRejection ? { permanentRejection: true } : {}),
        confirmedNotSent: error.intentCasConflict
          ? false
          : error.confirmedNotSent,
        ambiguousDelivery: error.ambiguousDelivery,
        intentCasConflict: error.intentCasConflict,
        errorCode: error.ambiguousDelivery
          ? "CHANNEL_AMBIGUOUS_DELIVERY"
          : error.httpStatus === 429
            ? "DINGTALK_RATE_LIMITED"
            : "DINGTALK_MEDIA_SEND_FAILED",
      };
    }
    return {
      ok: false,
      retryable: false,
      confirmedNotSent: true,
      errorCode:
        error instanceof DingTalkPermanentError
          ? error.errorCode
          : "DINGTALK_MEDIA_SEND_FAILED",
    };
  }
}
