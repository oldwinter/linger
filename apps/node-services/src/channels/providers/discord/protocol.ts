import { AirgapBlockedError } from "@linger/service-kit/airgap";

import type { ChannelCapabilities } from "../../adapter.js";

export const DISCORD_API_ORIGIN = "https://discord.com";
export const DISCORD_API_HOST = "discord.com";
export const DISCORD_API_VERSION = "10";
export const DISCORD_API_BASE_PATH = `/api/v${DISCORD_API_VERSION}`;
export const DISCORD_GATEWAY_HOST = "gateway.discord.gg";
export const DISCORD_CDN_HOST = "cdn.discordapp.com";
export const DISCORD_MEDIA_HOST = "media.discordapp.net";
export const DISCORD_USER_AGENT = "LingerX (https://linger.app, 1.0)";

export const DISCORD_MAX_TEXT_CHARS = 2000;
export const DISCORD_MAX_CUSTOM_ID_BYTES = 100;
export const DISCORD_MAX_BUTTON_LABEL_CHARS = 72;
export const DISCORD_MAX_BUTTONS_PER_ROW = 5;
export const DISCORD_MAX_ACTION_ROWS = 5;

export const DISCORD_API_TIMEOUT_MS = 15_000;
export const DISCORD_INTERACTION_ACK_DEADLINE_MS = 2_800;
export const DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS = 3_000;
export const DISCORD_MEDIA_TIMEOUT_MS = 60_000;
export const DISCORD_HELLO_TIMEOUT_MS = 15_000;
export const DISCORD_READY_TIMEOUT_MS = 20_000;
export const DISCORD_MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DISCORD_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const DISCORD_MAX_OUTBOUND_MEDIA_BYTES = 25 * 1024 * 1024;
export const DISCORD_MAX_QUOTE_CACHE_ENTRIES = 80;
export const DISCORD_INITIAL_BACKOFF_MS = 2_000;
export const DISCORD_MAX_BACKOFF_MS = 60_000;
export const DISCORD_DEFAULT_INLINE_RATE_LIMIT_CAP_MS = 5_000;

/** Discord DM channel type constant (API v10). */
export const DISCORD_CHANNEL_TYPE_DM = 1;

/** Minimal Discord Gateway Intents for private DMs + message content (no Guild privileged intents). */
export const DISCORD_INTENT_DIRECT_MESSAGES = 1 << 12;
export const DISCORD_INTENT_MESSAGE_CONTENT = 1 << 15;
export const DISCORD_REQUIRED_INTENTS =
  DISCORD_INTENT_DIRECT_MESSAGES | DISCORD_INTENT_MESSAGE_CONTENT;

/** Discord Gateway v10 opcodes. */
export const DISCORD_GATEWAY_OP = Object.freeze({
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
});

/** Discord Gateway close codes that MUST NOT trigger an infinite reconnect loop. */
export const DISCORD_FATAL_CLOSE_CODES = new Set<number>([
  4004, // Authentication failed
  4010, // Invalid shard
  4011, // Sharding required
  4012, // Invalid API version
  4013, // Invalid intent(s)
  4014, // Disallowed intent(s) — e.g. Message Content Intent disabled
]);

/** Discord Gateway close codes whose session cannot be resumed. */
export const DISCORD_NON_RESUMABLE_CLOSE_CODES = new Set<number>([
  4003, // Not authenticated
  4007, // Invalid seq
  4009, // Session timed out
]);

/** Discord REST error code when the target user disabled DMs or blocked the bot. */
export const DISCORD_ERR_CANNOT_DM_USER = 50007;

export const DISCORD_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: DISCORD_MAX_TEXT_CHARS,
  supportsTyping: true,
  commitWatermarkAfterDelivery: true,
  persistInFlightIntentBeforeSend: true,
  invokesBeforePhysicalSend: true,
});

const DISCORD_TOKEN_MIN_LEN = 8;
const DISCORD_TOKEN_MAX_LEN = 512;
const DISCORD_SNOWFLAKE_RE = /^\d{17,22}$/;
const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const DISCORD_GATEWAY_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.gateway)?\.discord\.gg$/u;
const DISCORD_ALLOWED_CDN_HOSTS = new Set<string>([
  DISCORD_CDN_HOST,
  DISCORD_MEDIA_HOST,
]);

export interface DiscordUser {
  readonly id: string;
  readonly username?: string;
  readonly discriminator?: string;
  readonly global_name?: string | null;
  readonly bot?: boolean;
  readonly system?: boolean;
}

export interface DiscordAttachment {
  readonly id: string;
  readonly filename?: string;
  readonly content_type?: string;
  readonly size?: number;
  readonly url?: string;
  readonly proxy_url?: string;
}

export interface DiscordMessageReference {
  readonly message_id?: string;
  readonly channel_id?: string;
  readonly guild_id?: string;
}

export interface DiscordMessage {
  readonly id: string;
  readonly channel_id: string;
  readonly guild_id?: string;
  readonly channel_type?: number;
  readonly member?: unknown;
  readonly author?: DiscordUser;
  readonly webhook_id?: string;
  readonly content?: string;
  readonly timestamp?: string;
  readonly attachments?: readonly DiscordAttachment[];
  readonly sticker_items?: readonly {
    readonly id: string;
    readonly name?: string;
  }[];
  readonly message_reference?: DiscordMessageReference;
  readonly referenced_message?: DiscordMessage | null;
}

export interface DiscordDmChannel {
  readonly id: string;
  readonly type?: number;
}

export interface DiscordGatewayBotResponse {
  readonly url: string;
  readonly shards?: number;
}

export interface DiscordButtonComponent {
  readonly type: 2;
  readonly style: 1 | 2 | 3 | 4;
  readonly label: string;
  readonly custom_id: string;
  readonly disabled?: boolean;
}

export interface DiscordActionRowComponent {
  readonly type: 1;
  readonly components: readonly DiscordButtonComponent[];
}

export interface DiscordInteractionData {
  readonly custom_id?: string;
  readonly component_type?: number;
}

export interface DiscordInteraction {
  readonly id: string;
  readonly application_id?: string;
  readonly token: string;
  readonly type: number;
  readonly guild_id?: string;
  readonly channel_id?: string;
  readonly channel?: { readonly id?: string; readonly type?: number };
  readonly user?: DiscordUser;
  readonly member?: { readonly user?: DiscordUser };
  readonly message?: DiscordMessage;
  readonly data?: DiscordInteractionData;
}

export interface DiscordGatewayPayload {
  readonly op: number;
  readonly d?: unknown;
  readonly s?: number | null;
  readonly t?: string | null;
}

export interface DiscordReadyDispatch {
  readonly session_id?: string;
  readonly resume_gateway_url?: string;
  readonly user?: DiscordUser;
}

export class DiscordApiError extends Error {
  readonly httpStatus: number;
  readonly discordCode: number | undefined;
  readonly description: string;
  readonly retryAfterSec: number | undefined;

  constructor(params: {
    readonly endpoint: string;
    readonly httpStatus: number;
    readonly discordCode?: number;
    readonly description: string;
    readonly retryAfterSec?: number;
  }) {
    super(
      `Discord ${params.endpoint} failed (HTTP ${String(params.httpStatus)}): ${params.description}`,
    );
    this.name = "DiscordApiError";
    this.httpStatus = params.httpStatus;
    this.discordCode = params.discordCode;
    this.description = params.description;
    this.retryAfterSec = params.retryAfterSec;
  }
}

export class DiscordTransientError extends Error {
  readonly retryAfterSec: number | undefined;

  constructor(message: string, retryAfterSec?: number) {
    super(message);
    this.name = "DiscordTransientError";
    this.retryAfterSec = retryAfterSec;
  }
}

export class DiscordRequestAbortedError extends Error {
  readonly confirmedNotSent: boolean;

  constructor(
    message = "Discord request aborted or unauthorized",
    confirmedNotSent = false,
  ) {
    super(message);
    this.name = "DiscordRequestAbortedError";
    this.confirmedNotSent = confirmedNotSent;
  }
}

export class DiscordPreSendAirgapError extends AirgapBlockedError {
  readonly confirmedNotSent = true;

  constructor(message: string) {
    super(message);
    this.name = "DiscordPreSendAirgapError";
  }
}

export class DiscordPreSendRateLimitError extends Error {
  readonly cooldownUntilMs: number;
  readonly confirmedNotSent = true;

  constructor(cooldownUntilMs: number) {
    super(
      `Discord request blocked before send by active rate-limit cooldown until ${new Date(cooldownUntilMs).toISOString()}`,
    );
    this.name = "DiscordPreSendRateLimitError";
    this.cooldownUntilMs = cooldownUntilMs;
  }
}

export class DiscordAmbiguousDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscordAmbiguousDeliveryError";
  }
}

export class DiscordIntentConflictError extends Error {
  constructor(message = "Discord outbound intent CAS conflict") {
    super(message);
    this.name = "DiscordIntentConflictError";
  }
}

/**
 * Validates a Discord Bot Token without over-constraining future token layouts:
 * rejects empty strings, control characters, whitespace, non-ASCII, and huge inputs.
 */
export function isValidDiscordBotToken(raw: string): boolean {
  const token = raw.trim();
  if (
    token.length < DISCORD_TOKEN_MIN_LEN ||
    token.length > DISCORD_TOKEN_MAX_LEN
  ) {
    return false;
  }
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/** Best-effort extraction of the numeric Discord bot snowflake from a standard dot-separated token. */
export function extractDiscordBotIdFromToken(botToken: string): string {
  const token = botToken.trim();
  const dot = token.indexOf(".");
  if (dot <= 0) return "";
  try {
    const decoded = Buffer.from(token.slice(0, dot), "base64url")
      .toString("utf8")
      .trim();
    return DISCORD_SNOWFLAKE_RE.test(decoded) ? decoded : "";
  } catch {
    return "";
  }
}

/** Scrubs Discord bot tokens and Bot authorization headers from error/log text. */
export function redactDiscordToken(text: string, botToken?: string): string {
  let out = text
    .replace(/\bBot\s+[A-Za-z0-9._-]{8,512}/gi, "Bot <redacted>")
    .replace(
      /\b[A-Za-z0-9_-]{18,40}\.[A-Za-z0-9_-]{4,12}\.[A-Za-z0-9_-]{18,128}\b/g,
      "<redacted>",
    );
  const trimmed = botToken?.trim();
  if (trimmed) {
    out = out.split(trimmed).join("<redacted>");
  }
  return out;
}

export function isAllowedDiscordGatewayHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (!normalized || normalized.endsWith(".")) return false;
  return (
    normalized === DISCORD_GATEWAY_HOST ||
    DISCORD_GATEWAY_HOST_RE.test(normalized)
  );
}

/** Validates a Discord REST API URL strictly against https://discord.com/api/v10/*. */
export function assertSafeDiscordApiUrl(
  rawUrl: string,
  allowedOrigin?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Untrusted Discord API URL: malformed URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Untrusted Discord API URL: credentials are not allowed");
  }
  if (
    allowedOrigin &&
    allowedOrigin !== "null" &&
    parsed.origin === allowedOrigin
  ) {
    return parsed.toString();
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Untrusted Discord API URL: https is required");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new Error("Untrusted Discord API URL: non-standard port not allowed");
  }
  if (parsed.hostname.toLowerCase() !== DISCORD_API_HOST) {
    throw new Error("Untrusted Discord API URL: host must be discord.com");
  }
  if (!parsed.pathname.startsWith(`${DISCORD_API_BASE_PATH}/`)) {
    throw new Error("Untrusted Discord API URL: path must target /api/v10/");
  }
  return parsed.toString();
}

/**
 * Validates a Discord Gateway WebSocket URL against official Discord gateway
 * hosts (`gateway.discord.gg` and single-label `*.discord.gg` / `*.gateway.discord.gg`)
 * and pins `?v=10&encoding=json`.
 */
export function assertSafeDiscordGatewayUrl(
  rawUrl: string,
  allowedGatewayOrigin?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Untrusted Discord Gateway URL: malformed URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "Untrusted Discord Gateway URL: credentials are not allowed",
    );
  }
  const testAllowed =
    Boolean(allowedGatewayOrigin) &&
    allowedGatewayOrigin !== "null" &&
    parsed.origin === allowedGatewayOrigin &&
    (parsed.protocol === "ws:" || parsed.protocol === "wss:");
  if (!testAllowed) {
    if (parsed.protocol !== "wss:") {
      throw new Error("Untrusted Discord Gateway URL: wss is required");
    }
    if (parsed.port !== "" && parsed.port !== "443") {
      throw new Error(
        "Untrusted Discord Gateway URL: non-standard port not allowed",
      );
    }
    if (!isAllowedDiscordGatewayHost(parsed.hostname)) {
      throw new Error(
        "Untrusted Discord Gateway URL: host is not an official Discord gateway",
      );
    }
  }
  parsed.searchParams.set("v", DISCORD_API_VERSION);
  parsed.searchParams.set("encoding", "json");
  return parsed.toString();
}

/** Validates a Discord CDN attachment URL strictly against cdn.discordapp.com / media.discordapp.net. */
export function assertSafeDiscordCdnUrl(
  rawUrl: string,
  allowedCdnOrigin?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Untrusted Discord CDN URL: malformed URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Untrusted Discord CDN URL: credentials are not allowed");
  }
  if (
    allowedCdnOrigin &&
    allowedCdnOrigin !== "null" &&
    parsed.origin === allowedCdnOrigin
  ) {
    return parsed.toString();
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Untrusted Discord CDN URL: https is required");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new Error("Untrusted Discord CDN URL: non-standard port not allowed");
  }
  if (!DISCORD_ALLOWED_CDN_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      "Untrusted Discord CDN URL: host must be cdn.discordapp.com or media.discordapp.net",
    );
  }
  return parsed.toString();
}

export function buildDiscordApiUrl(
  baseOrigin: string,
  apiPath: string,
  allowedOrigin?: string,
): string {
  const cleanOrigin = baseOrigin.replace(/\/+$/, "");
  const cleanPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
  const fullPath = cleanPath.startsWith(DISCORD_API_BASE_PATH)
    ? cleanPath
    : `${DISCORD_API_BASE_PATH}${cleanPath}`;
  return assertSafeDiscordApiUrl(`${cleanOrigin}${fullPath}`, allowedOrigin);
}

/** Extracts Unix millisecond timestamp from a Discord snowflake ID when valid. */
export function discordSnowflakeToTimestampMs(
  snowflake: string | undefined,
): number | undefined {
  if (!snowflake || !DISCORD_SNOWFLAKE_RE.test(snowflake.trim())) {
    return undefined;
  }
  try {
    const ms = (BigInt(snowflake.trim()) >> 22n) + DISCORD_EPOCH_MS;
    const asNumber = Number(ms);
    return Number.isFinite(asNumber) && asNumber > 0 ? asNumber : undefined;
  } catch {
    return undefined;
  }
}

export function formatDiscordDisplayName(
  user: DiscordUser | undefined,
): string {
  if (!user) return "";
  const globalName = user.global_name?.trim();
  const username = user.username?.trim();
  if (username) return `@${username}`;
  if (globalName) return globalName;
  return user.id;
}

export function hasDiscordInboundMedia(msg: DiscordMessage): boolean {
  return Boolean(
    (Array.isArray(msg.attachments) && msg.attachments.length > 0) ||
    (Array.isArray(msg.sticker_items) && msg.sticker_items.length > 0),
  );
}

export function computeDiscordBackoffMs(
  consecutiveFailures: number,
  random = Math.random,
): number {
  const step = Math.max(0, Math.min(consecutiveFailures - 1, 10));
  const base = Math.min(
    DISCORD_INITIAL_BACKOFF_MS * 2 ** step,
    DISCORD_MAX_BACKOFF_MS,
  );
  const jitterFactor = 0.75 + Math.min(Math.max(random(), 0), 1) * 0.5;
  return Math.max(100, Math.round(base * jitterFactor));
}

export function classifyDiscordFatalClose(code: number):
  | {
      readonly errorCode: string;
      readonly runtimeStatus: "auth_expired" | "error";
      readonly diagnostic: string;
    }
  | undefined {
  if (code === 4004) {
    return {
      errorCode: "DISCORD_UNAUTHORIZED",
      runtimeStatus: "auth_expired",
      diagnostic:
        "Discord rejected the bot token (close 4004). Reset and update the Bot Token in Discord Developer Portal.",
    };
  }
  if (code === 4014) {
    return {
      errorCode: "DISCORD_DISALLOWED_INTENTS",
      runtimeStatus: "error",
      diagnostic:
        "Discord closed the gateway with 4014 (Disallowed Intents). Enable Message Content Intent in Discord Developer Portal > Bot and retry.",
    };
  }
  if (code === 4013) {
    return {
      errorCode: "DISCORD_INVALID_INTENTS",
      runtimeStatus: "error",
      diagnostic:
        "Discord closed the gateway with 4013 (Invalid Intents). Check bot intent configuration.",
    };
  }
  if (DISCORD_FATAL_CLOSE_CODES.has(code)) {
    return {
      errorCode: "DISCORD_GATEWAY_FATAL",
      runtimeStatus: "error",
      diagnostic: `Discord closed the gateway with non-recoverable code ${String(code)}.`,
    };
  }
  return undefined;
}
