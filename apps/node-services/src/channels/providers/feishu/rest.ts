import { AirgapBlockedError } from "@linger/service-kit/airgap";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import type { SendOutcome } from "../../adapter.js";
import {
  assertSafeFeishuApiUrl,
  FEISHU_API_TIMEOUT_MS,
  FEISHU_MAX_API_RESPONSE_BYTES,
  FEISHU_MAX_INBOUND_MEDIA_BYTES,
  FEISHU_MAX_OUTBOUND_MEDIA_BYTES,
  FEISHU_MEDIA_TIMEOUT_MS,
  feishuApiOrigin,
  type FeishuRegion,
} from "./protocol.js";

const INVALID_TOKEN_CODES = new Set([99991663, 99991661, 99991668]);
const RETRYABLE_CODES = new Set([99991400, 11232]);
const encoder = new TextEncoder();

export interface FeishuApiEnvelope<T> {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: T;
}

export class FeishuApiError extends Error {
  readonly httpStatus: number;
  readonly apiCode: number | undefined;
  readonly retryAfterSec: number | undefined;
  readonly confirmedNotSent: boolean;
  readonly ambiguousDelivery: boolean;

  constructor(params: {
    readonly endpoint: string;
    readonly httpStatus: number;
    readonly apiCode?: number;
    readonly message?: string;
    readonly retryAfterSec?: number;
    readonly confirmedNotSent?: boolean;
    readonly ambiguousDelivery?: boolean;
  }) {
    super(
      params.message?.trim() ||
        `Feishu ${params.endpoint} failed (HTTP ${String(params.httpStatus)})`,
    );
    this.name = "FeishuApiError";
    this.httpStatus = params.httpStatus;
    this.apiCode = params.apiCode;
    this.retryAfterSec = params.retryAfterSec;
    this.ambiguousDelivery = params.ambiguousDelivery ?? false;
    this.confirmedNotSent = this.ambiguousDelivery
      ? false
      : (params.confirmedNotSent ?? params.httpStatus >= 400);
  }
}

export class FeishuTransientError extends Error {
  readonly retryAfterSec: number | undefined;
  readonly receivedBytes: number;

  constructor(message: string, retryAfterSec?: number, receivedBytes = 0) {
    super(message);
    this.name = "FeishuTransientError";
    this.retryAfterSec = retryAfterSec;
    this.receivedBytes = receivedBytes;
  }
}

export function isFeishuTokenInvalidError(error: unknown): boolean {
  return (
    error instanceof FeishuApiError &&
    error.apiCode !== undefined &&
    INVALID_TOKEN_CODES.has(error.apiCode)
  );
}

export function isFeishuRateLimitedError(error: unknown): boolean {
  return (
    error instanceof FeishuApiError &&
    (error.httpStatus === 429 ||
      (error.apiCode !== undefined && RETRYABLE_CODES.has(error.apiCode)))
  );
}

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.min(seconds, 60)
    : undefined;
}

export async function readFeishuResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new FeishuTransientError(
      "Feishu response exceeded the size limit",
      undefined,
      declaredLength,
    );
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
        await reader.cancel("Feishu response exceeded the size limit");
        throw new FeishuTransientError(
          "Feishu response exceeded the size limit",
          undefined,
          received,
        );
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

export async function readFeishuResponseJson<T>(
  response: Response,
  maxBytes = FEISHU_MAX_API_RESPONSE_BYTES,
): Promise<{ readonly value: T; readonly receivedBytes: number }> {
  const bytes = await readFeishuResponseBytes(response, maxBytes);
  const body = new TextDecoder().decode(bytes);
  try {
    return { value: JSON.parse(body) as T, receivedBytes: bytes.byteLength };
  } catch {
    throw new FeishuTransientError(
      "Feishu returned an invalid response",
      undefined,
      bytes.byteLength,
    );
  }
}

async function readJson<T>(response: Response): Promise<{
  readonly envelope: FeishuApiEnvelope<T>;
  readonly receivedBytes: number;
}> {
  const result = await readFeishuResponseJson<FeishuApiEnvelope<T>>(response);
  return { envelope: result.value, receivedBytes: result.receivedBytes };
}

function combineSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function safeMessage(message: unknown): string {
  return typeof message === "string" && message.trim()
    ? message.trim().slice(0, 400)
    : "Feishu request failed";
}

export interface FeishuRequestOptions {
  readonly region: FeishuRegion;
  readonly appId?: string;
  readonly appSecret?: string;
  readonly accessToken?: string;
  readonly path: string;
  readonly method?: "GET" | "POST" | "PATCH";
  readonly body?: unknown;
  readonly activityKind: string;
  readonly abortSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly baseOriginOverride?: string;
  readonly beforePhysicalSend?: () => Promise<boolean>;
  readonly disarmPhysicalSend?: () => Promise<unknown>;
}

async function feishuRequestOnce<T>(options: FeishuRequestOptions): Promise<T> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked(
      "channel",
      options.activityKind,
      feishuApiOrigin(options.region),
    );
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Feishu traffic is blocked.",
    );
  }
  const origin = options.baseOriginOverride ?? feishuApiOrigin(options.region);
  const url = assertSafeFeishuApiUrl(
    new URL(options.path, origin).toString(),
    options.region,
    options.baseOriginOverride,
  );
  const host = new URL(url).hostname;
  const method = options.method ?? "GET";
  const controller = new AbortController();
  const offAirgap = onNodeAirgapChange((enabled) => {
    if (enabled && !controller.signal.aborted) {
      recordNodeAirgapBlocked("channel", options.activityKind, host);
      controller.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Feishu request aborted.",
        ),
      );
    }
  });
  const signal = combineSignal(
    options.abortSignal,
    options.timeoutMs ?? FEISHU_API_TIMEOUT_MS,
  );
  const mergedSignal = AbortSignal.any([signal, controller.signal]);
  let sent = 0;
  let receivedBytes = 0;
  let succeeded = false;
  let physicalFetchStarted = false;
  try {
    if (options.beforePhysicalSend && !(await options.beforePhysicalSend())) {
      throw new FeishuApiError({
        endpoint: options.path,
        httpStatus: 409,
        confirmedNotSent: true,
      });
    }
    const body =
      options.body === undefined ? undefined : JSON.stringify(options.body);
    const bodyBytes = body ? encoder.encode(body).byteLength : 0;
    if (mergedSignal.aborted) {
      throw mergedSignal.reason ?? new DOMException("Aborted", "AbortError");
    }
    physicalFetchStarted = true;
    sent = bodyBytes;
    const response = await (options.fetchImpl ?? fetch)(url, {
      method,
      redirect: "error",
      signal: mergedSignal,
      headers: {
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
        ...(options.accessToken
          ? { authorization: `Bearer ${options.accessToken}` }
          : {}),
      },
      ...(body ? { body } : {}),
    });
    const result = await readJson<T>(response);
    receivedBytes = result.receivedBytes;
    const envelope = result.envelope;
    if (
      !response.ok ||
      (typeof envelope.code === "number" && envelope.code !== 0)
    ) {
      const status = response.status || 502;
      const apiCode =
        typeof envelope.code === "number" ? envelope.code : undefined;
      if (
        status === 429 ||
        (apiCode !== undefined && RETRYABLE_CODES.has(apiCode))
      ) {
        await options.disarmPhysicalSend?.().catch(() => undefined);
      }
      if (status >= 500 || status === 429) {
        if (method === "POST" && status >= 500) {
          throw new FeishuApiError({
            endpoint: options.path,
            httpStatus: status,
            apiCode,
            message: safeMessage(envelope.msg),
            retryAfterSec: retryAfterSeconds(response),
            ambiguousDelivery: true,
          });
        }
        if (status === 429) {
          throw new FeishuApiError({
            endpoint: options.path,
            httpStatus: status,
            apiCode,
            message: safeMessage(envelope.msg),
            retryAfterSec: retryAfterSeconds(response),
            confirmedNotSent: true,
          });
        }
        throw new FeishuTransientError(
          safeMessage(envelope.msg),
          retryAfterSeconds(response),
        );
      }
      throw new FeishuApiError({
        endpoint: options.path,
        httpStatus: status,
        ...(apiCode === undefined ? {} : { apiCode }),
        message: safeMessage(envelope.msg),
        retryAfterSec: retryAfterSeconds(response),
        confirmedNotSent: status < 500,
      });
    }
    succeeded = true;
    return envelope.data ?? (envelope as unknown as T);
  } catch (error) {
    if (error instanceof FeishuTransientError)
      receivedBytes = error.receivedBytes;
    if (
      method === "POST" &&
      physicalFetchStarted &&
      !(error instanceof FeishuApiError && error.confirmedNotSent) &&
      !(error instanceof FeishuApiError && error.ambiguousDelivery)
    ) {
      throw new FeishuApiError({
        endpoint: options.path,
        httpStatus: 502,
        message: "Feishu POST delivery status is ambiguous",
        ambiguousDelivery: true,
      });
    }
    throw error;
  } finally {
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: host,
      boundary: "internet",
      sent,
      received: receivedBytes,
      state:
        controller.signal.aborted || options.abortSignal?.aborted
          ? "cancelled"
          : succeeded
            ? "complete"
            : "failed",
    });
  }
}

export async function feishuApiCall<T>(
  options: FeishuRequestOptions,
): Promise<T> {
  try {
    return await feishuRequestOnce(options);
  } catch (error) {
    if (
      options.method !== "POST" &&
      options.method !== "PATCH" &&
      isFeishuTokenInvalidError(error) &&
      options.appId &&
      options.appSecret
    ) {
      const token = await issueTenantAccessToken({
        region: options.region,
        appId: options.appId,
        appSecret: options.appSecret,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      return await feishuRequestOnce({ ...options, accessToken: token });
    }
    throw error;
  }
}

export interface TenantAccessTokenResponse {
  readonly tenant_access_token?: string;
  readonly expire?: number;
  readonly app_name?: string;
}

export async function issueTenantAccessToken(options: {
  readonly region: FeishuRegion;
  readonly appId: string;
  readonly appSecret: string;
  readonly fetchImpl?: typeof fetch;
  readonly abortSignal?: AbortSignal;
  readonly baseOriginOverride?: string;
}): Promise<string> {
  const response = await requestTenantAccessToken(options);
  return response.tenant_access_token!;
}

async function requestTenantAccessToken(options: {
  readonly region: FeishuRegion;
  readonly appId: string;
  readonly appSecret: string;
  readonly fetchImpl?: typeof fetch;
  readonly abortSignal?: AbortSignal;
  readonly baseOriginOverride?: string;
}): Promise<TenantAccessTokenResponse> {
  const response = await feishuRequestOnce<TenantAccessTokenResponse>({
    region: options.region,
    path: "/open-apis/auth/v3/tenant_access_token/internal",
    method: "POST",
    body: { app_id: options.appId, app_secret: options.appSecret },
    activityKind: "auth",
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    ...(options.baseOriginOverride
      ? { baseOriginOverride: options.baseOriginOverride }
      : {}),
  });
  const token = response.tenant_access_token?.trim();
  if (!token)
    throw new FeishuApiError({
      endpoint: "tenant_access_token",
      httpStatus: 502,
    });
  return { ...response, tenant_access_token: token };
}

export class TenantAccessTokenManager {
  readonly #region: FeishuRegion;
  readonly #appId: string;
  readonly #appSecret: string;
  readonly #fetchImpl: typeof fetch;
  readonly #baseOriginOverride: string | undefined;
  #token: string | undefined;
  #expiresAtMs = 0;
  #flight: Promise<string> | undefined;

  constructor(options: {
    readonly region: FeishuRegion;
    readonly appId: string;
    readonly appSecret: string;
    readonly fetchImpl?: typeof fetch;
    readonly baseOriginOverride?: string;
  }) {
    this.#region = options.region;
    this.#appId = options.appId;
    this.#appSecret = options.appSecret;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#baseOriginOverride = options.baseOriginOverride;
  }

  async get(signal?: AbortSignal): Promise<string> {
    if (this.#token && this.#expiresAtMs > Date.now() + 120_000)
      return this.#token;
    if (!this.#flight) {
      this.#flight = requestTenantAccessToken({
        region: this.#region,
        appId: this.#appId,
        appSecret: this.#appSecret,
        fetchImpl: this.#fetchImpl,
        ...(this.#baseOriginOverride
          ? { baseOriginOverride: this.#baseOriginOverride }
          : {}),
        ...(signal ? { abortSignal: signal } : {}),
      })
        .then((response) => {
          this.#token = response.tenant_access_token!;
          const expiresInSec = Number(response.expire);
          const lifetimeMs =
            Number.isFinite(expiresInSec) && expiresInSec > 0
              ? expiresInSec * 1000
              : 10 * 60_000;
          this.#expiresAtMs = Date.now() + lifetimeMs;
          return this.#token;
        })
        .finally(() => {
          this.#flight = undefined;
        });
    }
    return this.#flight;
  }

  clear(): void {
    this.#token = undefined;
    this.#expiresAtMs = 0;
  }
}

export interface FeishuBotInfo {
  readonly app_name?: string;
  readonly open_id?: string;
}

export async function testFeishuConnection(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | undefined,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly baseOriginOverride?: string;
  } = {},
): Promise<{
  readonly ok: boolean;
  readonly botId?: string;
  readonly botUsername?: string;
  readonly displayLabel?: string;
  readonly errorCode?: string;
  readonly message?: string;
}> {
  const appId =
    typeof credentials.app_id === "string" ? credentials.app_id.trim() : "";
  const appSecret =
    typeof credentials.app_secret === "string"
      ? credentials.app_secret.trim()
      : "";
  const region: FeishuRegion = config?.region === "lark" ? "lark" : "feishu";
  if (!appId || !appSecret)
    return {
      ok: false,
      errorCode: "INVALID_FEISHU_CREDENTIALS",
      message: "Enter a non-empty Feishu App ID and App Secret.",
    };
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "auth", feishuApiOrigin(region));
    return {
      ok: false,
      errorCode: "AIRGAP_BLOCKED",
      message: "Air-Gapped Mode is active. Turn it off to test Feishu / Lark.",
    };
  }
  try {
    const token = await issueTenantAccessToken({
      region,
      appId,
      appSecret,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.baseOriginOverride
        ? { baseOriginOverride: options.baseOriginOverride }
        : {}),
    });
    const bot = await feishuApiCall<FeishuBotInfo>({
      region,
      path: "/open-apis/bot/v3/info/",
      accessToken: token,
      activityKind: "auth",
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.baseOriginOverride
        ? { baseOriginOverride: options.baseOriginOverride }
        : {}),
    });
    const label = bot.app_name?.trim() || "Feishu Bot";
    return {
      ok: true,
      ...(bot.open_id ? { botId: bot.open_id } : {}),
      displayLabel: label,
    };
  } catch (error) {
    if (error instanceof AirgapBlockedError)
      return {
        ok: false,
        errorCode: "AIRGAP_BLOCKED",
        message:
          "Air-Gapped Mode is active. Turn it off to test Feishu / Lark.",
      };
    if (error instanceof FeishuApiError) {
      if (error.httpStatus === 401 || error.apiCode === 99991663)
        return {
          ok: false,
          errorCode: "FEISHU_UNAUTHORIZED",
          message: "Feishu rejected the App ID or App Secret.",
        };
      if (error.httpStatus === 403)
        return {
          ok: false,
          errorCode: "FEISHU_PERMISSION_DENIED",
          message:
            "Enable the Feishu bot capability and required IM permissions, then publish the app.",
        };
      return {
        ok: false,
        errorCode: "FEISHU_API_ERROR",
        message: "Feishu could not verify this app. Check the selected region.",
      };
    }
    return {
      ok: false,
      errorCode: "FEISHU_NETWORK_ERROR",
      message:
        "Could not reach Feishu / Lark. Check your connection and selected region.",
    };
  }
}

export interface FeishuSendOptions {
  readonly region: FeishuRegion;
  readonly tokenManager: TenantAccessTokenManager;
  readonly receiveId: string;
  readonly content: string;
  readonly messageType?: "text" | "interactive" | "image" | "file";
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly beforePhysicalSend?: () => Promise<boolean>;
  readonly disarmPhysicalSend?: () => Promise<unknown>;
}

export async function uploadFeishuMedia(options: {
  readonly region: FeishuRegion;
  readonly tokenManager: TenantAccessTokenManager;
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mediaType?: string;
  readonly kind: "image" | "file";
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly beforePhysicalSend?: () => Promise<boolean>;
  readonly disarmPhysicalSend?: () => Promise<unknown>;
}): Promise<{ readonly kind: "image" | "file"; readonly key: string }> {
  const token = await options.tokenManager.get(options.signal);
  if (options.beforePhysicalSend && !(await options.beforePhysicalSend())) {
    throw new FeishuApiError({
      endpoint:
        options.kind === "image"
          ? "/open-apis/im/v1/images"
          : "/open-apis/im/v1/files",
      httpStatus: 409,
      confirmedNotSent: true,
    });
  }
  const path =
    options.kind === "image"
      ? "/open-apis/im/v1/images"
      : "/open-apis/im/v1/files";
  const url = assertSafeFeishuApiUrl(
    new URL(path, feishuApiOrigin(options.region)).toString(),
    options.region,
  );
  const form = new FormData();
  const maxBytes = FEISHU_MAX_OUTBOUND_MEDIA_BYTES;
  if (options.bytes.byteLength > maxBytes) {
    throw new FeishuApiError({
      endpoint: path,
      httpStatus: 413,
      confirmedNotSent: true,
      message: "Feishu outbound media exceeded the size limit",
    });
  }
  if (options.kind === "image") {
    form.append("image_type", "message");
    form.append(
      "image",
      new Blob([options.bytes as BlobPart], {
        type: options.mediaType ?? "application/octet-stream",
      }),
      options.filename,
    );
  } else {
    form.append("file_type", "stream");
    form.append(
      "file",
      new Blob([options.bytes as BlobPart], {
        type: options.mediaType ?? "application/octet-stream",
      }),
      options.filename,
    );
  }
  const controller = new AbortController();
  const offAirgap = onNodeAirgapChange((enabled) => {
    if (enabled && !controller.signal.aborted) {
      recordNodeAirgapBlocked("channel", "media", new URL(url).hostname);
      controller.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Feishu media request aborted.",
        ),
      );
    }
  });
  const signal = options.signal
    ? AbortSignal.any([
        options.signal,
        controller.signal,
        AbortSignal.timeout(FEISHU_MEDIA_TIMEOUT_MS),
      ])
    : AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(FEISHU_MEDIA_TIMEOUT_MS),
      ]);
  let sent = 0;
  let receivedBytes = 0;
  let succeeded = false;
  let physicalFetchStarted = false;
  try {
    if (signal.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    physicalFetchStarted = true;
    sent = options.bytes.byteLength;
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    const result = await readJson<{ image_key?: string; file_key?: string }>(
      response,
    );
    const envelope = result.envelope;
    receivedBytes = result.receivedBytes;
    if (
      !response.ok ||
      (typeof envelope.code === "number" && envelope.code !== 0)
    ) {
      if (response.status === 429 || response.status >= 500)
        await options.disarmPhysicalSend?.().catch(() => undefined);
      throw new FeishuApiError({
        endpoint: path,
        httpStatus: response.status || 502,
        apiCode: envelope.code,
        retryAfterSec: retryAfterSeconds(response),
        ...(response.status >= 500
          ? { ambiguousDelivery: true }
          : { confirmedNotSent: true }),
      });
    }
    const key =
      options.kind === "image"
        ? envelope.data?.image_key
        : envelope.data?.file_key;
    if (!key)
      throw new FeishuTransientError("Feishu did not return a media key");
    succeeded = true;
    return { kind: options.kind, key };
  } catch (error) {
    if (error instanceof FeishuTransientError)
      receivedBytes = error.receivedBytes;
    if (!physicalFetchStarted || error instanceof FeishuApiError) throw error;
    throw new FeishuApiError({
      endpoint: path,
      httpStatus: 502,
      message: "Feishu media upload delivery status is ambiguous",
      ambiguousDelivery: true,
    });
  } finally {
    offAirgap();
    sent = Math.max(0, sent);
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: new URL(url).hostname,
      boundary: "internet",
      sent,
      received: receivedBytes,
      state: signal.aborted ? "cancelled" : succeeded ? "complete" : "failed",
    });
  }
}

export async function sendFeishuMessage(
  options: FeishuSendOptions,
): Promise<{ readonly messageId?: string; readonly createTimeMs?: number }> {
  const token = await options.tokenManager.get(options.signal);
  const result = await feishuApiCall<{
    message_id?: string;
    create_time?: string;
  }>({
    region: options.region,
    path: "/open-apis/im/v1/messages?receive_id_type=open_id",
    method: "POST",
    accessToken: token,
    body: {
      receive_id: options.receiveId,
      msg_type: options.messageType ?? "text",
      content: options.content,
    },
    activityKind: "text",
    ...(options.signal ? { abortSignal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.beforePhysicalSend
      ? { beforePhysicalSend: options.beforePhysicalSend }
      : {}),
    ...(options.disarmPhysicalSend
      ? { disarmPhysicalSend: options.disarmPhysicalSend }
      : {}),
  });
  const id = result.message_id?.trim();
  return {
    ...(id ? { messageId: id } : {}),
    ...(result.create_time && Number.isFinite(Number(result.create_time))
      ? { createTimeMs: Number(result.create_time) }
      : {}),
  };
}

export async function updateFeishuInteractiveCard(options: {
  readonly region: FeishuRegion;
  readonly tokenManager: TenantAccessTokenManager;
  readonly messageId: string;
  readonly card: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<void> {
  const token = await options.tokenManager.get(options.signal);
  await feishuApiCall({
    region: options.region,
    path: `/open-apis/im/v1/messages/${encodeURIComponent(options.messageId)}`,
    method: "PATCH",
    accessToken: token,
    body: { content: JSON.stringify(options.card) },
    activityKind: "card",
    ...(options.signal ? { abortSignal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}

export async function downloadFeishuResource(options: {
  readonly region: FeishuRegion;
  readonly tokenManager: TenantAccessTokenManager;
  readonly messageId: string;
  readonly fileKey: string;
  readonly type: "image" | "file";
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
}): Promise<Uint8Array> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked(
      "channel",
      "media",
      feishuApiOrigin(options.region),
    );
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Feishu media is blocked.",
    );
  }
  const token = await options.tokenManager.get(options.signal);
  const path = `/open-apis/im/v1/messages/${encodeURIComponent(options.messageId)}/resources/${encodeURIComponent(options.fileKey)}?type=${options.type}`;
  const origin = feishuApiOrigin(options.region);
  const url = assertSafeFeishuApiUrl(
    new URL(path, origin).toString(),
    options.region,
  );
  const host = new URL(url).hostname;
  const controller = new AbortController();
  const offAirgap = onNodeAirgapChange((enabled) => {
    if (enabled && !controller.signal.aborted) {
      recordNodeAirgapBlocked("channel", "media", host);
      controller.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Feishu media request aborted.",
        ),
      );
    }
  });
  const signal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(FEISHU_MEDIA_TIMEOUT_MS),
    controller.signal,
  ]);
  let received = 0;
  let succeeded = false;
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: "GET",
      redirect: "error",
      headers: { authorization: `Bearer ${token}` },
      signal,
    });
    if (!response.ok)
      throw new FeishuApiError({ endpoint: path, httpStatus: response.status });
    const length = Number(response.headers.get("content-length"));
    const maxBytes = options.maxBytes ?? FEISHU_MAX_INBOUND_MEDIA_BYTES;
    if (Number.isFinite(length) && length > maxBytes)
      throw new FeishuApiError({ endpoint: path, httpStatus: 413 });
    const buffer = await readFeishuResponseBytes(response, maxBytes);
    received = buffer.byteLength;
    succeeded = true;
    return buffer;
  } catch (error) {
    if (error instanceof FeishuTransientError) received = error.receivedBytes;
    if (
      error instanceof FeishuApiError ||
      error instanceof AirgapBlockedError ||
      options.signal?.aborted ||
      isNodeAirgapBlockingOutbound()
    )
      throw error;
    throw new FeishuTransientError("Feishu media download failed.");
  } finally {
    offAirgap();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: host,
      sent: 0,
      received,
      state:
        controller.signal.aborted || options.signal?.aborted
          ? "cancelled"
          : succeeded
            ? "complete"
            : "failed",
    });
  }
}

export function mapFeishuSendError(
  error: unknown,
  signal?: AbortSignal,
): SendOutcome {
  if (error instanceof FeishuApiError && error.ambiguousDelivery)
    return {
      ok: false,
      retryable: false,
      ambiguousDelivery: true,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
    };
  if (error instanceof AirgapBlockedError || isNodeAirgapBlockingOutbound())
    return {
      ok: false,
      retryable: false,
      errorCode: "AIRGAP_BLOCKED",
      confirmedNotSent: true,
    };
  if (signal?.aborted)
    return {
      ok: false,
      retryable: false,
      errorCode: "CHANNEL_ABORTED",
      confirmedNotSent: true,
    };
  if (error instanceof FeishuTransientError)
    return { ok: false, retryable: true, errorCode: "FEISHU_NETWORK_ERROR" };
  if (error instanceof FeishuApiError) {
    if (isFeishuRateLimitedError(error))
      return {
        ok: false,
        retryable: true,
        errorCode: "FEISHU_RATE_LIMITED",
        confirmedNotSent: error.confirmedNotSent,
        cooldownSec: error.retryAfterSec,
      };
    if (error.httpStatus === 401 || isFeishuTokenInvalidError(error))
      return {
        ok: false,
        retryable: false,
        runtimeStatus: "auth_expired",
        errorCode: "FEISHU_UNAUTHORIZED",
      };
    if (error.httpStatus === 408)
      return {
        ok: false,
        retryable: true,
        confirmedNotSent: error.confirmedNotSent,
        errorCode: "FEISHU_NETWORK_ERROR",
      };
    if (error.httpStatus >= 400 && error.httpStatus < 500)
      return {
        ok: false,
        retryable: false,
        permanentRejection: true,
        confirmedNotSent: true,
        errorCode: "FEISHU_SEND_REJECTED",
      };
  }
  return { ok: false, retryable: true, errorCode: "FEISHU_NETWORK_ERROR" };
}
