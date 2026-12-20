import type { ChannelCapabilities } from "../../adapter.js";

export const SLACK_API_ORIGIN = "https://slack.com";
export const SLACK_API_HOST = "slack.com";
export const SLACK_FILES_HOST = "files.slack.com";
export const SLACK_MAX_TEXT_CHARS = 3900;
export const SLACK_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const SLACK_MAX_OUTBOUND_MEDIA_BYTES = 30 * 1024 * 1024;
export const SLACK_MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
export const SLACK_API_TIMEOUT_MS = 15_000;
export const SLACK_MEDIA_TIMEOUT_MS = 60_000;
export const SLACK_SOCKET_MODE_WS_HOSTS = Object.freeze(
  new Set(["wss-primary.slack.com", "wss-backup.slack.com"]),
);
export const SLACK_WS_CONNECT_TIMEOUT_MS = 15_000;
export const SLACK_WS_RECONNECT_BASE_MS = 500;
export const SLACK_WS_RECONNECT_MAX_MS = 30_000;
export const SLACK_INTERACTION_ACK_DEADLINE_MS = 2_500;
export const SLACK_MAX_INBOUND_QUEUE = 200;
export const SLACK_MAX_DEDUP_ENTRIES = 2_000;
export const SLACK_MAX_DEDUP_TTL_MS = 15 * 60_000;
export const SLACK_MAX_BUTTON_LABEL_CHARS = 75;
export const SLACK_MAX_BUTTONS_PER_GROUP = 5;
export const SLACK_MAX_BLOCK_ACTION_ID_BYTES = 200;

export const SLACK_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: SLACK_MAX_TEXT_CHARS,
  supportsTyping: false,
  commitWatermarkAfterDelivery: true,
  persistInFlightIntentBeforeSend: true,
  invokesBeforePhysicalSend: true,
});

export class SlackPermanentError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "SlackPermanentError";
    this.errorCode = errorCode;
  }
}

export class SlackApiError extends Error {
  readonly endpoint: string;
  readonly httpStatus: number;
  readonly slackCode: string | undefined;
  readonly retryAfterSec: number | undefined;
  readonly confirmedNotSent: boolean;
  readonly ambiguousDelivery: boolean;
  readonly intentCasConflict: boolean;

  constructor(options: {
    readonly endpoint: string;
    readonly httpStatus: number;
    readonly slackCode?: string;
    readonly message?: string;
    readonly retryAfterSec?: number;
    readonly confirmedNotSent?: boolean;
    readonly ambiguousDelivery?: boolean;
    readonly intentCasConflict?: boolean;
  }) {
    super(
      options.message?.trim() ||
        `Slack ${options.endpoint} failed (HTTP ${String(options.httpStatus)})`,
    );
    this.name = "SlackApiError";
    this.endpoint = options.endpoint;
    this.httpStatus = options.httpStatus;
    this.slackCode = options.slackCode;
    this.retryAfterSec = options.retryAfterSec;
    this.ambiguousDelivery = options.ambiguousDelivery ?? false;
    this.intentCasConflict = options.intentCasConflict ?? false;
    this.confirmedNotSent = this.ambiguousDelivery
      ? false
      : (options.confirmedNotSent ?? options.httpStatus >= 400);
  }
}

/** Scrubs Slack App-Level and Bot tokens from arbitrary error or log text. */
export function redactSlackToken(
  value: string,
  ...knownTokens: readonly string[]
): string {
  let output = value.replace(
    /\bx(?:app|oxb)-[A-Za-z0-9._-]{1,512}\b/gu,
    "<redacted>",
  );
  for (const token of knownTokens) {
    if (token.trim()) output = output.split(token.trim()).join("<redacted>");
  }
  return output;
}

export function isValidSlackAppToken(value: string): boolean {
  return isValidSlackToken(value, "xapp-");
}

export function isValidSlackBotToken(value: string): boolean {
  return isValidSlackToken(value, "xoxb-");
}

function isValidSlackToken(value: string, prefix: string): boolean {
  const token = value.trim();
  if (
    !token.startsWith(prefix) ||
    token.length <= prefix.length ||
    token.length > 512
  )
    return false;
  for (const char of token) {
    if (char < "!" || char > "~") return false;
  }
  return true;
}

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/u, "");
}

function isPrivateAddress(hostname: string): boolean {
  const host = normalizeHost(hostname).replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "::1" || host === "0.0.0.0") return true;
  if (/^127(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (/^10(?:\.\d{1,3}){3}$/u.test(host)) return true;
  if (/^192\.168(?:\.\d{1,3}){2}$/u.test(host)) return true;
  const match = /^172\.(\d{1,3})(?:\.\d{1,3}){2}$/u.exec(host);
  if (match && Number(match[1]) >= 16 && Number(match[1]) <= 31) return true;
  if (/^(?:169\.254|198\.18|198\.19)(?:\.\d{1,3}){2}$/u.test(host)) return true;
  return host.endsWith(".local") || host.endsWith(".internal");
}

export function assertSafeSlackApiUrl(
  value: string,
  allowedOrigin?: string,
): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SlackPermanentError(
      "SLACK_API_URL_UNTRUSTED",
      "Slack returned an invalid API URL.",
    );
  }
  let expected: URL;
  try {
    expected = new URL(allowedOrigin ?? SLACK_API_ORIGIN);
  } catch {
    throw new SlackPermanentError(
      "SLACK_API_URL_UNTRUSTED",
      "Slack API origin could not be parsed safely.",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    normalizeHost(url.hostname) !== normalizeHost(expected.hostname) ||
    isPrivateAddress(url.hostname)
  ) {
    throw new SlackPermanentError(
      "SLACK_API_URL_UNTRUSTED",
      "Slack returned an untrusted API URL.",
    );
  }
  return url.toString();
}

export function isAllowedSlackWsHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return SLACK_SOCKET_MODE_WS_HOSTS.has(host);
}

export function assertSafeSlackWsUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SlackPermanentError(
      "SLACK_WS_URL_UNTRUSTED",
      "Slack returned an invalid Socket Mode WebSocket URL.",
    );
  }
  if (
    url.protocol !== "wss:" ||
    url.username ||
    url.password ||
    url.port ||
    isPrivateAddress(url.hostname) ||
    !isAllowedSlackWsHost(url.hostname)
  ) {
    throw new SlackPermanentError(
      "SLACK_WS_URL_UNTRUSTED",
      "Slack returned an untrusted Socket Mode WebSocket URL.",
    );
  }
  return url.toString();
}

export function assertSafeSlackFileUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SlackPermanentError(
      "SLACK_MEDIA_URL_UNTRUSTED",
      "Slack returned an invalid attachment URL.",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    normalizeHost(url.hostname) !== SLACK_FILES_HOST ||
    isPrivateAddress(url.hostname)
  ) {
    throw new SlackPermanentError(
      "SLACK_MEDIA_URL_UNTRUSTED",
      "Slack attachment URL is outside Slack's approved files host.",
    );
  }
  return url.toString();
}

export function slackApiUrl(
  path: string,
  baseOrigin = SLACK_API_ORIGIN,
): string {
  try {
    return assertSafeSlackApiUrl(
      new URL(path, baseOrigin).toString(),
      baseOrigin,
    );
  } catch (error) {
    if (error instanceof SlackPermanentError) throw error;
    throw new SlackPermanentError(
      "SLACK_API_URL_UNTRUSTED",
      "Slack API URL could not be parsed safely.",
    );
  }
}

export interface SlackEnvelope {
  readonly envelope_id?: string;
  readonly type?: string;
  readonly payload?: unknown;
  readonly accepts_response_payload?: boolean;
}

export interface SlackUser {
  readonly id?: string;
  readonly name?: string;
  readonly real_name?: string;
}

export interface SlackMessage {
  readonly type?: string;
  readonly subtype?: string;
  readonly user?: string;
  readonly bot_id?: string;
  readonly text?: string;
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly channel?: string;
  readonly channel_type?: string;
  readonly event_id?: string;
  readonly files?: readonly SlackFile[];
}

export interface SlackFile {
  readonly id?: string;
  readonly name?: string;
  readonly title?: string;
  readonly mimetype?: string;
  readonly filetype?: string;
  readonly url_private?: string;
  readonly url_private_download?: string;
}

export function slackResponseOk(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === "object" &&
    (value as { ok?: unknown }).ok === true,
  );
}

export function slackResponseRejected(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === "object" &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { error?: unknown }).error === "string" &&
    Boolean((value as { error?: string }).error?.trim()),
  );
}

export function slackResponseError(value: unknown): string | undefined {
  const error =
    value && typeof value === "object"
      ? (value as { error?: unknown }).error
      : undefined;
  return typeof error === "string" && error.trim() ? error.trim() : undefined;
}
