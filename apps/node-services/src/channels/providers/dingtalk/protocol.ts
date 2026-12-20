import type { ChannelCapabilities } from "../../adapter.js";

export const DINGTALK_API_ORIGIN = "https://api.dingtalk.com";
export const DINGTALK_API_HOST = "api.dingtalk.com";
export const DINGTALK_OAPI_HOST = "oapi.dingtalk.com";
export const DINGTALK_STREAM_HOST = "wss-open-connection.dingtalk.com";
export const DINGTALK_FILE_HOST = "api.dingtalk.com";
export const DINGTALK_ALLOWED_HTTPS_HOSTS = Object.freeze(
  new Set([DINGTALK_API_HOST, DINGTALK_OAPI_HOST]),
);
export const DINGTALK_ALLOWED_STREAM_HOSTS = Object.freeze(
  new Set([DINGTALK_STREAM_HOST]),
);
export const DINGTALK_MAX_TEXT_CHARS = 4000;
export const DINGTALK_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const DINGTALK_MAX_OUTBOUND_MEDIA_BYTES = 30 * 1024 * 1024;
export const DINGTALK_MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DINGTALK_API_TIMEOUT_MS = 15_000;
export const DINGTALK_MEDIA_TIMEOUT_MS = 60_000;
export const DINGTALK_WS_CONNECT_TIMEOUT_MS = 15_000;
export const DINGTALK_WS_RECONNECT_BASE_MS = 500;
export const DINGTALK_WS_RECONNECT_MAX_MS = 30_000;
export const DINGTALK_ACCESS_TOKEN_DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
export const DINGTALK_ACCESS_TOKEN_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const DINGTALK_ACCESS_TOKEN_SAFETY_MS = 30_000;
export const DINGTALK_MAX_INBOUND_QUEUE = 100;
export const DINGTALK_MAX_DEDUP_ENTRIES = 2_000;
export const DINGTALK_MAX_DEDUP_TTL_MS = 15 * 60_000;
export const DINGTALK_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: DINGTALK_MAX_TEXT_CHARS,
  supportsTyping: false,
  commitWatermarkAfterDelivery: true,
  persistInFlightIntentBeforeSend: true,
  invokesBeforePhysicalSend: true,
});

export class DingTalkPermanentError extends Error {
  readonly errorCode: string;
  constructor(
    errorCode: string,
    message: string,
    knownSecrets: readonly string[] = [],
  ) {
    super(sanitizeDingTalkMessage(message, knownSecrets));
    this.name = "DingTalkPermanentError";
    this.errorCode = errorCode;
  }
}

export class DingTalkApiError extends Error {
  readonly endpoint: string;
  readonly httpStatus: number;
  readonly dingTalkCode?: string;
  readonly retryAfterSec?: number;
  readonly confirmedNotSent: boolean;
  readonly ambiguousDelivery: boolean;
  readonly intentCasConflict: boolean;
  readonly responseBodyLimitExceeded: boolean;
  constructor(options: {
    readonly endpoint: string;
    readonly httpStatus: number;
    readonly dingTalkCode?: string;
    readonly message?: string;
    readonly retryAfterSec?: number;
    readonly confirmedNotSent?: boolean;
    readonly ambiguousDelivery?: boolean;
    readonly intentCasConflict?: boolean;
    readonly responseBodyLimitExceeded?: boolean;
    readonly knownSecrets?: readonly string[];
  }) {
    super(
      sanitizeDingTalkMessage(
        options.message?.trim() ||
          `DingTalk request failed (HTTP ${String(options.httpStatus)})`,
        options.knownSecrets ?? [],
      ),
    );
    this.name = "DingTalkApiError";
    this.endpoint = redactDingTalkUrl(options.endpoint);
    this.httpStatus = options.httpStatus;
    this.dingTalkCode = options.dingTalkCode;
    this.retryAfterSec = options.retryAfterSec;
    this.ambiguousDelivery = options.ambiguousDelivery ?? false;
    this.intentCasConflict = options.intentCasConflict ?? false;
    this.responseBodyLimitExceeded = options.responseBodyLimitExceeded ?? false;
    this.confirmedNotSent = this.ambiguousDelivery
      ? false
      : (options.confirmedNotSent ?? options.httpStatus >= 400);
  }
}

export interface DingTalkMessage {
  readonly type?: string;
  readonly topic?: string;
  readonly headers?: Record<string, unknown>;
  readonly data?: unknown;
  readonly messageId?: string;
  readonly eventId?: string;
  readonly msgId?: string;
  readonly conversationType?: string;
  readonly senderId?: string;
  readonly senderStaffId?: string;
  readonly senderNick?: string;
  readonly text?: unknown;
  readonly content?: unknown;
  readonly msgtype?: string;
  readonly picture?: unknown;
  readonly file?: unknown;
  readonly isReply?: boolean;
  readonly quoteMessageId?: string;
  readonly [key: string]: unknown;
}

function normalizedHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/u, "");
}

function isPrivateAddress(hostname: string): boolean {
  const host = normalizedHost(hostname).replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
  if (/^127(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (/^10(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (/^192\.168(?:\.\d{1,3}){2}$/u.test(host)) return true;
  const match = /^172\.(\d{1,3})(?:\.\d{1,3}){2}$/u.exec(host);
  return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
}

export function redactDingTalkUrl(value: string): string {
  try {
    const url = new URL(value);
    for (const key of [
      "access_token",
      "ticket",
      "sessionWebhook",
      "session_webhook",
      "token",
    ]) {
      if (url.searchParams.has(key)) url.searchParams.set(key, "<redacted>");
    }
    return url.toString();
  } catch {
    return value.replace(
      /(access_token|ticket|sessionWebhook|session_webhook|token)=([^&\s]+)/giu,
      "$1=<redacted>",
    );
  }
}

export function redactDingTalkToken(
  value: string,
  ...known: readonly string[]
): string {
  let output = value.replace(
    /((?:access_token|accessToken|client_secret|clientSecret|app_secret|appSecret|ticket|sessionWebhook|session_webhook)\s*["']?\s*[:=]\s*["']?)([^&\s,"'}]+)/giu,
    "$1<redacted>",
  );
  output = output.replace(/[A-Za-z0-9._-]{16,}/gu, (candidate) => {
    if (known.some((token) => token.trim() === candidate)) return "<redacted>";
    return candidate;
  });
  for (const token of known)
    if (token.trim()) output = output.split(token.trim()).join("<redacted>");
  return output;
}

/** Redacts provider credentials from diagnostics before they reach logs or UI. */
export function sanitizeDingTalkMessage(
  value: string,
  knownSecrets: readonly string[] = [],
): string {
  return redactDingTalkToken(redactDingTalkUrl(value), ...knownSecrets).slice(
    0,
    300,
  );
}

export function assertSafeDingTalkApiUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DingTalkPermanentError(
      "DINGTALK_API_URL_UNTRUSTED",
      "DingTalk returned an invalid API URL.",
    );
  }
  const host = normalizedHost(url.hostname);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    isPrivateAddress(host) ||
    !DINGTALK_ALLOWED_HTTPS_HOSTS.has(host)
  ) {
    throw new DingTalkPermanentError(
      "DINGTALK_API_URL_UNTRUSTED",
      "DingTalk returned an untrusted API URL.",
    );
  }
  return url.toString();
}

export function assertSafeDingTalkStreamUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DingTalkPermanentError(
      "DINGTALK_STREAM_URL_UNTRUSTED",
      "DingTalk returned an invalid Stream endpoint.",
    );
  }
  const host = normalizedHost(url.hostname);
  if (
    url.protocol !== "wss:" ||
    url.username ||
    url.password ||
    url.port ||
    isPrivateAddress(host) ||
    !DINGTALK_ALLOWED_STREAM_HOSTS.has(host)
  ) {
    throw new DingTalkPermanentError(
      "DINGTALK_STREAM_URL_UNTRUSTED",
      "DingTalk returned an untrusted Stream endpoint.",
    );
  }
  return url.toString();
}

export function dingTalkApiUrl(
  path: string,
  origin = DINGTALK_API_ORIGIN,
): string {
  try {
    return assertSafeDingTalkApiUrl(new URL(path, origin).toString());
  } catch (error) {
    if (error instanceof DingTalkPermanentError) throw error;
    throw new DingTalkPermanentError(
      "DINGTALK_API_URL_UNTRUSTED",
      "DingTalk API URL could not be parsed safely.",
    );
  }
}

export function dingTalkResponseOk(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.errcode !== undefined) return record.errcode === 0;
  if (record.code !== undefined)
    return record.code === 0 || record.code === "0";
  return true;
}

export function dingTalkResponseRejected(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.errcode !== undefined) return record.errcode !== 0;
  if (record.code !== undefined)
    return record.code !== 0 && record.code !== "0";
  return false;
}

export function dingTalkResponseError(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["errcode", "code"]) {
    const candidate = record[key];
    if (typeof candidate === "string" || typeof candidate === "number") {
      const text = String(candidate).trim();
      if (text && text !== "0") return text;
    }
  }
  return undefined;
}

export function dingTalkResponseMessage(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["errmsg", "message", "errorMessage", "subMessage"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim())
      return candidate.trim();
  }
  return undefined;
}

export interface DingTalkStreamFrame {
  readonly type?: string;
  readonly topic?: string;
  readonly headers?: Record<string, unknown>;
  readonly data?: unknown;
  readonly messageId?: string;
  readonly eventId?: string;
  readonly [key: string]: unknown;
}

export function parseDingTalkStreamFrame(
  raw: unknown,
): DingTalkStreamFrame | undefined {
  if (
    typeof raw !== "string" &&
    !(raw instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(raw)
  )
    return undefined;
  let text: string;
  if (typeof raw === "string") text = raw;
  else if (raw instanceof ArrayBuffer)
    text = new TextDecoder().decode(new Uint8Array(raw));
  else
    text = new TextDecoder().decode(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    );
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as DingTalkStreamFrame)
      : undefined;
  } catch {
    return undefined;
  }
}

export function dingTalkFrameText(frame: DingTalkStreamFrame): string {
  const direct = frame.data;
  if (typeof direct === "string") {
    try {
      const parsed: unknown = JSON.parse(direct);
      if (parsed && typeof parsed === "object")
        return dingTalkFrameText(parsed as DingTalkStreamFrame);
    } catch {
      return direct;
    }
  }
  if (direct && typeof direct === "object") {
    const value = direct as Record<string, unknown>;
    for (const key of ["content", "text", "msg", "message"]) {
      const candidate = value[key];
      if (typeof candidate === "string") return candidate;
    }
  }
  return typeof frame.message === "string" ? frame.message : "";
}
