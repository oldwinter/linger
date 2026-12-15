import { isRecord, sleep } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { readBoundedBytes } from "@linger/service-kit/channel-bridge";

import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
  recordNodeNetworkActivity,
} from "../../../airgap-runtime.js";
import type { ChannelConnectivityTestResult } from "../../providers/types.js";
import {
  assertSafeDiscordGatewayUrl,
  buildDiscordApiUrl,
  DISCORD_API_HOST,
  DISCORD_API_ORIGIN,
  DISCORD_API_TIMEOUT_MS,
  DISCORD_DEFAULT_INLINE_RATE_LIMIT_CAP_MS,
  DISCORD_MAX_API_RESPONSE_BYTES,
  DISCORD_MEDIA_TIMEOUT_MS,
  DISCORD_USER_AGENT,
  DiscordApiError,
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

async function discordRestCallOnce<T>(
  options: DiscordRestCallOptions,
): Promise<T> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", options.activityKind, DISCORD_API_HOST);
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Discord API requests are blocked.",
    );
  }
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
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: DISCORD_API_HOST,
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
        "Air-Gapped Mode is active: Discord API requests are blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw fetch errors may embed sensitive headers.
    throw new Error(redactDiscordToken(String(err), options.botToken));
  }

  let rawBytes: Uint8Array | undefined;
  try {
    rawBytes = await readBoundedBytes(res, DISCORD_MAX_API_RESPONSE_BYTES);
  } catch (err) {
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Discord API requests are blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw body errors may embed metadata.
    throw new Error(redactDiscordToken(String(err), options.botToken));
  } finally {
    guarded.cleanup();
  }

  if (!rawBytes) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: DISCORD_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received: DISCORD_MAX_API_RESPONSE_BYTES,
      estimated: true,
      state: "failed",
    });
    throw new Error(
      `Discord ${options.path} response exceeded ${String(DISCORD_MAX_API_RESPONSE_BYTES)} bytes`,
    );
  }

  const receivedBytes = rawBytes.byteLength;
  if (res.status === 204 || (res.ok && receivedBytes === 0)) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: DISCORD_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received: receivedBytes,
      state: "complete",
    });
    return undefined as T;
  }

  let parsed: unknown;
  if (receivedBytes > 0) {
    try {
      parsed = JSON.parse(textDecoder.decode(rawBytes));
    } catch {
      parsed = undefined;
    }
  }

  if (!res.ok) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: options.activityKind,
      targetUrlOrHost: DISCORD_API_HOST,
      boundary: "internet",
      sent: sentBytes,
      received: receivedBytes,
      state: "failed",
    });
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

  recordNodeNetworkActivity({
    source: "channel",
    kind: options.activityKind,
    targetUrlOrHost: DISCORD_API_HOST,
    boundary: "internet",
    sent: sentBytes,
    received: receivedBytes,
    state: "complete",
  });
  return parsed as T;
}

/**
 * Executes a Discord REST API v10 request with airgap, redirect, size, and
 * bounded AbortSignal-interruptible HTTP 429 retry protection.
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
      const guardedWait = buildDiscordGuardedSignal(
        waitMs + 1_000,
        options.abortSignal,
        options.activityKind,
      );
      try {
        await sleepFn(waitMs, guardedWait.signal);
      } finally {
        guardedWait.cleanup();
      }
      if (isNodeAirgapBlockingOutbound()) {
        throw new AirgapBlockedError(
          "Air-Gapped Mode is active: Discord API retry aborted.",
        );
      }
      if (options.abortSignal?.aborted) {
        throw new Error("Discord request aborted during rate-limit wait", {
          cause: err,
        });
      }
    }
  }
}

/** Uploads a Discord multipart/form-data attachment message with airgap and AbortSignal guards. */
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
}): Promise<DiscordMessage> {
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "media", DISCORD_API_HOST);
    throw new AirgapBlockedError(
      "Air-Gapped Mode is active: Discord media upload is blocked.",
    );
  }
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
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: DISCORD_API_HOST,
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
        "Air-Gapped Mode is active: Discord media upload is blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw fetch errors may embed request headers.
    throw new Error(redactDiscordToken(String(err), options.botToken));
  }

  let rawBytes: Uint8Array | undefined;
  try {
    rawBytes = await readBoundedBytes(res, DISCORD_MAX_API_RESPONSE_BYTES);
  } catch (err) {
    if (guarded.isAirgapAborted() || err instanceof AirgapBlockedError) {
      throw new AirgapBlockedError(
        "Air-Gapped Mode is active: Discord media upload is blocked.",
      );
    }
    // eslint-disable-next-line preserve-caught-error -- Raw body errors may embed metadata.
    throw new Error(redactDiscordToken(String(err), options.botToken));
  } finally {
    guarded.cleanup();
  }

  if (!rawBytes) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: DISCORD_API_HOST,
      boundary: "internet",
      sent: options.sentBytesEstimate,
      received: DISCORD_MAX_API_RESPONSE_BYTES,
      estimated: true,
      state: "failed",
    });
    throw new Error("Discord media upload response exceeded size limit");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(rawBytes));
  } catch {
    parsed = undefined;
  }

  if (!res.ok) {
    recordNodeNetworkActivity({
      source: "channel",
      kind: "media",
      targetUrlOrHost: DISCORD_API_HOST,
      boundary: "internet",
      sent: options.sentBytesEstimate,
      received: rawBytes.byteLength,
      estimated: true,
      state: "failed",
    });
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

  recordNodeNetworkActivity({
    source: "channel",
    kind: "media",
    targetUrlOrHost: DISCORD_API_HOST,
    boundary: "internet",
    sent: options.sentBytesEstimate,
    received: rawBytes.byteLength,
    estimated: true,
    state: "complete",
  });
  return parsed as DiscordMessage;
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
  });
  const id = typeof res?.id === "string" ? res.id.trim() : "";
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
}): Promise<DiscordMessage> {
  return discordRestCall<DiscordMessage>({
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
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    fetchImpl: params.fetchImpl,
    ...(params.sleepImpl ? { sleepImpl: params.sleepImpl } : {}),
    ...(params.maxInlineRateLimitWaitMs !== undefined
      ? { maxInlineRateLimitWaitMs: params.maxInlineRateLimitWaitMs }
      : {}),
  });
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
  readonly abortSignal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  await discordRestCall<void>({
    baseOrigin: params.baseOrigin,
    ...(params.allowedOrigin ? { allowedOrigin: params.allowedOrigin } : {}),
    botToken: params.botToken,
    method: "POST",
    path: `/interactions/${encodeURIComponent(params.interactionId)}/${encodeURIComponent(params.interactionToken)}/callback`,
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
    const botId = typeof me?.id === "string" ? me.id.trim() : "";
    const rawUsername =
      typeof me?.username === "string" ? me.username.trim() : "";
    const discrim =
      typeof me?.discriminator === "string" ? me.discriminator.trim() : "";
    const botUsername =
      rawUsername && discrim && discrim !== "0"
        ? `${rawUsername}#${discrim}`
        : rawUsername;
    const displayLabel =
      me?.global_name?.trim() || (botUsername ? `@${botUsername}` : "Discord");
    return {
      ok: true,
      ...(botId ? { botId } : {}),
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
