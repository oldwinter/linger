import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { readBoundedBytes } from "@linger/service-kit/channel-bridge";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import type { ChannelCapabilities } from "../../adapter.js";

export const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
export const TELEGRAM_API_HOST = "api.telegram.org";

export const TELEGRAM_MAX_TEXT_CHARS = 4096;
export const TELEGRAM_MAX_CALLBACK_DATA_BYTES = 64;
export const TELEGRAM_LONG_POLL_TIMEOUT_SEC = 25;
export const TELEGRAM_LONG_POLL_HTTP_TIMEOUT_MS = 35_000;
export const TELEGRAM_API_TIMEOUT_MS = 15_000;
export const TELEGRAM_MEDIA_TIMEOUT_MS = 60_000;
export const TELEGRAM_MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
export const TELEGRAM_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const TELEGRAM_MAX_OUTBOUND_PHOTO_BYTES = 10 * 1024 * 1024;
export const TELEGRAM_MAX_OUTBOUND_MEDIA_BYTES = 50 * 1024 * 1024;
export const TELEGRAM_MAX_QUOTE_CACHE_ENTRIES = 80;
export const TELEGRAM_INITIAL_BACKOFF_MS = 2_000;
export const TELEGRAM_MAX_BACKOFF_MS = 60_000;
export const TELEGRAM_CONFLICT_BACKOFF_MS = 30_000;
export const TELEGRAM_AUTH_EXPIRED_SLEEP_MS = 5 * 60_000;

export const TELEGRAM_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: TELEGRAM_MAX_TEXT_CHARS,
  supportsTyping: true,
  commitWatermarkAfterDelivery: true,
});

const TELEGRAM_BOT_TOKEN_RE = /^\d{3,20}:[A-Za-z0-9_-]{10,256}$/;
const TELEGRAM_SAFE_FILE_PATH_RE = /^[A-Za-z0-9._/-]{1,512}$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface TelegramUser {
  readonly id: number;
  readonly is_bot?: boolean;
  readonly first_name?: string;
  readonly last_name?: string;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: number;
  readonly type: string;
  readonly username?: string;
  readonly first_name?: string;
  readonly last_name?: string;
}

export interface TelegramPhotoSize {
  readonly file_id: string;
  readonly file_unique_id?: string;
  readonly width?: number;
  readonly height?: number;
  readonly file_size?: number;
}

export interface TelegramDocument {
  readonly file_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramVoice {
  readonly file_id: string;
  readonly duration?: number;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramAudio {
  readonly file_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramVideo {
  readonly file_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly date?: number;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly text?: string;
  readonly caption?: string;
  readonly reply_to_message?: TelegramMessage;
  readonly photo?: readonly TelegramPhotoSize[];
  readonly document?: TelegramDocument;
  readonly voice?: TelegramVoice;
  readonly audio?: TelegramAudio;
  readonly video?: TelegramVideo;
  readonly animation?: TelegramDocument;
  readonly video_note?: TelegramVideo;
  readonly sticker?: TelegramDocument;
}

/** Reports whether a Telegram message carries media/attachment payloads or a media caption. */
export function hasTelegramInboundMedia(msg: TelegramMessage): boolean {
  return Boolean(
    (Array.isArray(msg.photo) && msg.photo.length > 0) ||
    msg.document ||
    msg.voice ||
    msg.audio ||
    msg.video ||
    msg.animation ||
    msg.video_note ||
    msg.sticker ||
    msg.caption !== undefined,
  );
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly message?: TelegramMessage;
  readonly data?: string;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
  readonly callback_query?: TelegramCallbackQuery;
}

export interface TelegramFile {
  readonly file_id: string;
  readonly file_size?: number;
  readonly file_path?: string;
}

export interface TelegramApiEnvelope<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly error_code?: number;
  readonly description?: string;
  readonly parameters?: {
    readonly retry_after?: number;
  };
}

export interface TelegramInlineKeyboardButton {
  readonly text: string;
  readonly callback_data: string;
}

export interface TelegramInlineKeyboardMarkup {
  readonly inline_keyboard: readonly (readonly TelegramInlineKeyboardButton[])[];
}

export class TelegramApiError extends Error {
  readonly httpStatus: number;
  readonly errorCode: number | undefined;
  readonly description: string;
  readonly retryAfterSec: number | undefined;

  constructor(params: {
    readonly method: string;
    readonly httpStatus: number;
    readonly errorCode?: number;
    readonly description: string;
    readonly retryAfterSec?: number;
  }) {
    super(
      `Telegram ${params.method} failed (HTTP ${String(params.httpStatus)}): ${params.description}`,
    );
    this.name = "TelegramApiError";
    this.httpStatus = params.httpStatus;
    this.errorCode = params.errorCode;
    this.description = params.description;
    this.retryAfterSec = params.retryAfterSec;
  }
}

export class TelegramTransientError extends Error {
  readonly retryAfterSec: number | undefined;

  constructor(message: string, retryAfterSec?: number) {
    super(message);
    this.name = "TelegramTransientError";
    this.retryAfterSec = retryAfterSec;
  }
}

export function isTransientTelegramError(err: unknown): boolean {
  if (err instanceof AirgapBlockedError) return false;
  if (err instanceof TelegramTransientError) return true;
  if (err instanceof TelegramApiError) {
    if (err.httpStatus === 429 || err.errorCode === 429) return true;
    if (
      err.httpStatus === 408 ||
      err.httpStatus >= 500 ||
      (err.errorCode !== undefined && err.errorCode >= 500)
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export function isValidTelegramBotToken(raw: string): boolean {
  return TELEGRAM_BOT_TOKEN_RE.test(raw.trim());
}

/** Extracts the immutable numeric bot ID prefix from a validated Telegram Bot Token. */
export function extractTelegramBotIdFromToken(botToken: string): string {
  const token = botToken.trim();
  const sep = token.indexOf(":");
  if (sep <= 0) return "";
  return token.slice(0, sep);
}

/** Scrubs bot token segments from arbitrary error text before logging or returning to callers. */
export function redactTelegramToken(text: string, botToken?: string): string {
  let out = text.replace(/bot\d{3,20}:[A-Za-z0-9_-]{10,256}/g, "bot<redacted>");
  if (botToken && botToken.trim()) {
    out = out.split(botToken.trim()).join("<redacted>");
  }
  return out;
}

/**
 * Validates that a Telegram Bot API URL strictly targets https://api.telegram.org
 * (no userinfo, no non-standard port, no subdomains, no IP literals), except when
 * unit tests explicitly supply a local `allowedOrigin`.
 */
export function assertSafeTelegramUrl(
  rawUrl: string,
  allowedOrigin?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Untrusted Telegram URL: malformed URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Untrusted Telegram URL: credentials are not allowed");
  }
  if (
    allowedOrigin &&
    allowedOrigin !== "null" &&
    parsed.origin === allowedOrigin
  ) {
    return parsed.toString();
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Untrusted Telegram URL: https is required");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new Error("Untrusted Telegram URL: non-standard port is not allowed");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== TELEGRAM_API_HOST) {
    throw new Error("Untrusted Telegram URL: host must be api.telegram.org");
  }
  return parsed.toString();
}

export function buildTelegramMethodUrl(
  baseOrigin: string,
  botToken: string,
  method: string,
  allowedOrigin?: string,
): string {
  const token = botToken.trim();
  if (!isValidTelegramBotToken(token)) {
    throw new Error("Invalid Telegram bot token");
  }
  if (!/^[A-Za-z][A-Za-z0-9_]{1,64}$/.test(method)) {
    throw new Error("Invalid Telegram API method name");
  }
  const url = `${baseOrigin.replace(/\/+$/, "")}/bot${token}/${method}`;
  return assertSafeTelegramUrl(url, allowedOrigin);
}

export function buildTelegramFileUrl(
  baseOrigin: string,
  botToken: string,
  filePath: string,
  allowedOrigin?: string,
): string {
  const token = botToken.trim();
  if (!isValidTelegramBotToken(token)) {
    throw new Error("Invalid Telegram bot token");
  }
  const cleaned = filePath.trim();
  if (
    !TELEGRAM_SAFE_FILE_PATH_RE.test(cleaned) ||
    cleaned.startsWith("/") ||
    cleaned.includes("..") ||
    cleaned.includes("//")
  ) {
    throw new Error("Unsafe Telegram file_path");
  }
  const url = `${baseOrigin.replace(/\/+$/, "")}/file/bot${token}/${cleaned}`;
  return assertSafeTelegramUrl(url, allowedOrigin);
}

export function computeExponentialBackoffMs(
  consecutiveFailures: number,
): number {
  const step = Math.max(0, Math.min(consecutiveFailures - 1, 10));
  return Math.min(
    TELEGRAM_INITIAL_BACKOFF_MS * 2 ** step,
    TELEGRAM_MAX_BACKOFF_MS,
  );
}

export interface TelegramCallOptions {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly method: string;
  readonly body?: Record<string, unknown>;
  readonly activityKind: "auth" | "sync" | "text" | "media";
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}

function parseRetryAfterHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return undefined;
}

/**
 * Combines a timeout signal, an optional caller AbortSignal, and a live
 * Air-Gapped Mode abort controller so toggling Air-Gapped Mode ON aborts
 * in-flight outbound HTTP/upload requests immediately.
 */
function buildGuardedAbortSignal(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  activityKind: "auth" | "sync" | "text" | "media",
): {
  readonly signal: AbortSignal;
  readonly isAirgapAborted: () => boolean;
  readonly cleanup: () => void;
} {
  const airgapController = new AbortController();
  const off = onNodeAirgapChange((blocking) => {
    if (blocking && !airgapController.signal.aborted) {
      recordNodeAirgapBlocked("channel", activityKind, TELEGRAM_API_HOST);
      airgapController.abort(
        new AirgapBlockedError(
          "Air-Gapped Mode is active: Telegram API request aborted.",
        ),
      );
    }
  });
  if (isNodeAirgapBlockingOutbound() && !airgapController.signal.aborted) {
    recordNodeAirgapBlocked("channel", activityKind, TELEGRAM_API_HOST);
    airgapController.abort(
      new AirgapBlockedError(
        "Air-Gapped Mode is active: Telegram API request aborted.",
      ),
    );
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

/** Executes a Telegram Bot API JSON POST with airgap, SSRF, redirect, size, and telemetry guards. */
export async function telegramApiCall<T>(
  options: TelegramCallOptions,
): Promise<T> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", options.activityKind, TELEGRAM_API_HOST);
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Telegram API requests are blocked.",
    );
  }
  const url = buildTelegramMethodUrl(
    options.baseOrigin,
    options.botToken,
    options.method,
    options.allowedOrigin,
  );
  const serialized = JSON.stringify(options.body ?? {});
  const sentBytes = textEncoder.encode(serialized).byteLength;
  const guarded = buildGuardedAbortSignal(
    options.timeoutMs ?? TELEGRAM_API_TIMEOUT_MS,
    options.abortSignal,
    options.activityKind,
  );

  let res: Response;
  try {
    res = await options.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: serialized,
      redirect: "error",
      signal: guarded.signal,
    });
  } catch (err) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received: 0,
      state:
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
    });
    guarded.cleanup();
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Telegram API requests are blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw fetch errors may embed the /bot<token> request URL.
    throw new Error(redactTelegramToken(String(err), options.botToken));
  }

  let rawBytes: Uint8Array | undefined;
  try {
    rawBytes = await readBoundedBytes(res, TELEGRAM_MAX_API_RESPONSE_BYTES);
  } catch (err) {
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Telegram API requests are blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw body errors may embed request metadata.
    throw new Error(redactTelegramToken(String(err), options.botToken));
  } finally {
    guarded.cleanup();
  }
  if (!rawBytes) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received: TELEGRAM_MAX_API_RESPONSE_BYTES,
      estimated: true,
      state: "failed",
    });
    throw new Error(
      `Telegram ${options.method} response exceeded ${String(TELEGRAM_MAX_API_RESPONSE_BYTES)} bytes`,
    );
  }

  const receivedBytes = rawBytes.byteLength;
  let envelope: TelegramApiEnvelope<T>;
  try {
    envelope = JSON.parse(
      textDecoder.decode(rawBytes),
    ) as TelegramApiEnvelope<T>;
  } catch {
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received: receivedBytes,
      state: "failed",
    });
    throw new TelegramApiError({
      method: options.method,
      httpStatus: res.status,
      description: `malformed JSON response (HTTP ${String(res.status)})`,
    });
  }

  if (!res.ok || !envelope.ok) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received: receivedBytes,
      state: "failed",
    });
    const retryAfter =
      typeof envelope.parameters?.retry_after === "number" &&
      Number.isFinite(envelope.parameters.retry_after) &&
      envelope.parameters.retry_after > 0
        ? Math.ceil(envelope.parameters.retry_after)
        : undefined;
    throw new TelegramApiError({
      method: options.method,
      httpStatus: res.status,
      ...(typeof envelope.error_code === "number"
        ? { errorCode: envelope.error_code }
        : {}),
      description: redactTelegramToken(
        envelope.description?.trim() || `HTTP ${String(res.status)}`,
        options.botToken,
      ),
      ...(retryAfter !== undefined ? { retryAfterSec: retryAfter } : {}),
    });
  }

  recordNodeNetworkActivity({
    source: "channel",
    kind: options.activityKind,
    targetUrlOrHost: TELEGRAM_API_HOST,
    boundary: "internet",
    sent: sentBytes,
    received: receivedBytes,
    state: "complete",
  });
  return envelope.result as T;
}

/** Executes a Telegram Bot API multipart upload (sendPhoto/sendVoice/sendAudio/sendDocument). */
export async function telegramUploadMultipart<T>(options: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly method: string;
  readonly form: FormData;
  readonly sentBytesEstimate: number;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<T> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "media", TELEGRAM_API_HOST);
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Telegram media upload is blocked.",
    );
  }
  const url = buildTelegramMethodUrl(
    options.baseOrigin,
    options.botToken,
    options.method,
    options.allowedOrigin,
  );
  const guarded = buildGuardedAbortSignal(
    options.timeoutMs ?? TELEGRAM_MEDIA_TIMEOUT_MS,
    options.abortSignal,
    "media",
  );

  let res: Response;
  try {
    res = await options.fetchImpl(url, {
      method: "POST",
      body: options.form,
      redirect: "error",
      signal: guarded.signal,
    });
  } catch (err) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: options.sentBytesEstimate,
      received: 0,
      estimated: true,
      state:
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
    });
    guarded.cleanup();
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Telegram media upload is blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw fetch errors may embed the /bot<token> request URL.
    throw new Error(redactTelegramToken(String(err), options.botToken));
  }

  let rawBytes: Uint8Array | undefined;
  try {
    rawBytes = await readBoundedBytes(res, TELEGRAM_MAX_API_RESPONSE_BYTES);
  } catch (err) {
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Telegram media upload is blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw body errors may embed request metadata.
    throw new Error(redactTelegramToken(String(err), options.botToken));
  } finally {
    guarded.cleanup();
  }
  if (!rawBytes) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: options.sentBytesEstimate,
      received: TELEGRAM_MAX_API_RESPONSE_BYTES,
      estimated: true,
      state: "failed",
    });
    throw new Error(`Telegram ${options.method} response exceeded limit`);
  }

  let envelope: TelegramApiEnvelope<T>;
  try {
    envelope = JSON.parse(
      textDecoder.decode(rawBytes),
    ) as TelegramApiEnvelope<T>;
  } catch {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: options.sentBytesEstimate,
      received: rawBytes.byteLength,
      estimated: true,
      state: "failed",
    });
    throw new TelegramApiError({
      method: options.method,
      httpStatus: res.status,
      description: `malformed JSON response (HTTP ${String(res.status)})`,
    });
  }

  if (!res.ok || !envelope.ok) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: options.sentBytesEstimate,
      received: rawBytes.byteLength,
      estimated: true,
      state: "failed",
    });
    const retryAfter =
      typeof envelope.parameters?.retry_after === "number" &&
      Number.isFinite(envelope.parameters.retry_after) &&
      envelope.parameters.retry_after > 0
        ? Math.ceil(envelope.parameters.retry_after)
        : undefined;
    throw new TelegramApiError({
      method: options.method,
      httpStatus: res.status,
      ...(typeof envelope.error_code === "number"
        ? { errorCode: envelope.error_code }
        : {}),
      description: redactTelegramToken(
        envelope.description?.trim() || `HTTP ${String(res.status)}`,
        options.botToken,
      ),
      ...(retryAfter !== undefined ? { retryAfterSec: retryAfter } : {}),
    });
  }

  recordNodeNetworkActivity({
    source: "channel",
    kind: "media",
    targetUrlOrHost: TELEGRAM_API_HOST,
    boundary: "internet",
    sent: options.sentBytesEstimate,
    received: rawBytes.byteLength,
    estimated: true,
    state: "complete",
  });
  return envelope.result as T;
}

/** Downloads a Telegram Bot file strictly from api.telegram.org with redirect disabled and byte cap enforced. */
export async function telegramDownloadFile(options: {
  readonly baseOrigin: string;
  readonly allowedOrigin?: string;
  readonly botToken: string;
  readonly filePath: string;
  readonly maxBytes: number;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<Uint8Array | undefined> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "media", TELEGRAM_API_HOST);
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Telegram file download is blocked.",
    );
  }
  const url = buildTelegramFileUrl(
    options.baseOrigin,
    options.botToken,
    options.filePath,
    options.allowedOrigin,
  );
  const guarded = buildGuardedAbortSignal(
    options.timeoutMs ?? TELEGRAM_MEDIA_TIMEOUT_MS,
    options.abortSignal,
    "media",
  );

  let res: Response;
  try {
    res = await options.fetchImpl(url, {
      method: "GET",
      redirect: "error",
      signal: guarded.signal,
    });
  } catch (err) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: 0,
      received: 0,
      state:
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
    });
    guarded.cleanup();
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Telegram file download is blocked.",
      );
    }
    if (options.abortSignal?.aborted) {
      throw err;
    }
    throw new TelegramTransientError(
      `Telegram file download failed: ${redactTelegramToken(String(err), options.botToken)}`,
    );
  }

  if (!res.ok) {
    const retryAfterSec = parseRetryAfterHeader(res.headers.get("retry-after"));
    await res.body?.cancel().catch(() => undefined);
    guarded.cleanup();
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: 0,
      received: 0,
      state: "failed",
    });
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      throw new TelegramTransientError(
        `Telegram file download failed with HTTP ${String(res.status)}`,
        retryAfterSec,
      );
    }
    return undefined;
  }

  let bytes: Uint8Array | undefined;
  try {
    bytes = await readBoundedBytes(res, options.maxBytes);
  } catch (err) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: TELEGRAM_API_HOST,
      boundary: "internet",
      sent: 0,
      received: 0,
      state:
        options.abortSignal?.aborted || guarded.isAirgapAborted()
          ? "cancelled"
          : "failed",
    });
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Telegram file download is blocked.",
      );
    }
    if (options.abortSignal?.aborted) {
      throw err;
    }
    throw new TelegramTransientError(
      "Telegram file download stream interrupted",
    );
  } finally {
    guarded.cleanup();
  }
  recordNodeNetworkActivity({
    source: "channel",
    kind: "media",
    targetUrlOrHost: TELEGRAM_API_HOST,
    boundary: "internet",
    sent: 0,
    received: bytes ? bytes.byteLength : options.maxBytes,
    estimated: !bytes,
    state: bytes ? "complete" : "failed",
  });
  return bytes;
}
