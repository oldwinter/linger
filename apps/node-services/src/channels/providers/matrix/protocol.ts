import type { ChannelCapabilities } from "../../adapter.js";
import { splitCommonMarkMarkdown } from "../markdown.js";

export const MATRIX_API_PREFIX = "/_matrix/client/v3";
export const MATRIX_MEDIA_PREFIX = "/_matrix/media/v3";
export const MATRIX_MAX_TEXT_CHARS = 8_000;
export const MATRIX_MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MATRIX_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const MATRIX_MAX_OUTBOUND_MEDIA_BYTES = 50 * 1024 * 1024;
export const MATRIX_SYNC_TIMEOUT_MS = 30_000;
export const MATRIX_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: MATRIX_MAX_TEXT_CHARS,
  supportsTyping: false,
  commitWatermarkAfterDelivery: true,
  persistInFlightIntentBeforeSend: true,
  invokesBeforePhysicalSend: true,
});

export interface MatrixUser {
  readonly user_id: string;
  readonly device_id?: string;
}

export interface MatrixRoomEvent {
  readonly type: string;
  readonly event_id?: string;
  readonly sender?: string;
  readonly origin_server_ts?: number;
  readonly content?: Record<string, unknown>;
  readonly unsigned?: Record<string, unknown>;
  readonly state_key?: string;
}

export interface MatrixSyncResponse {
  readonly next_batch?: string;
  readonly account_data?: { readonly events?: readonly MatrixRoomEvent[] };
  readonly rooms?: {
    readonly join?: Record<
      string,
      {
        readonly state?: { readonly events?: readonly MatrixRoomEvent[] };
        readonly timeline?: { readonly events?: readonly MatrixRoomEvent[] };
      }
    >;
  };
}

export interface MatrixSendResponse {
  readonly event_id?: string;
}

export interface MatrixUploadResponse {
  readonly content_uri?: string;
}

export class MatrixApiError extends Error {
  readonly httpStatus: number;
  readonly matrixCode?: string;
  readonly retryable: boolean;
  readonly confirmedNotSent: boolean;
  readonly ambiguousDelivery: boolean;
  readonly intentCasConflict: boolean;

  constructor(params: {
    readonly path: string;
    readonly httpStatus: number;
    readonly matrixCode?: string;
    readonly message: string;
    readonly retryable?: boolean;
    readonly confirmedNotSent?: boolean;
    readonly ambiguousDelivery?: boolean;
    readonly intentCasConflict?: boolean;
  }) {
    const safePath = params.path.split(/[?#]/u, 1)[0] || "/";
    super(
      `Matrix ${safePath} failed (HTTP ${String(params.httpStatus)}): ${params.message}`,
    );
    this.name = "MatrixApiError";
    this.httpStatus = params.httpStatus;
    this.matrixCode = params.matrixCode;
    this.retryable =
      params.retryable ??
      (params.httpStatus === 429 || params.httpStatus >= 500);
    this.confirmedNotSent =
      params.confirmedNotSent ??
      (params.httpStatus >= 400 &&
        params.httpStatus < 500 &&
        params.httpStatus !== 408);
    this.ambiguousDelivery = params.ambiguousDelivery ?? false;
    this.intentCasConflict = params.intentCasConflict ?? false;
  }
}

export class MatrixAmbiguousDeliveryError extends MatrixApiError {
  constructor(path: string, message: string) {
    super({
      path,
      httpStatus: 0,
      message,
      retryable: false,
      confirmedNotSent: false,
      ambiguousDelivery: true,
    });
    this.name = "MatrixAmbiguousDeliveryError";
  }
}

export class MatrixPreSendBlockedError extends Error {
  readonly confirmedNotSent = true;
  constructor(message: string) {
    super(message);
    this.name = "MatrixPreSendBlockedError";
  }
}

export class MatrixPermanentError extends Error {
  readonly errorCode: string;
  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "MatrixPermanentError";
    this.errorCode = errorCode;
  }
}

export class MatrixIntentCasConflictError extends MatrixApiError {
  constructor(path: string) {
    super({
      path,
      httpStatus: 409,
      message: "Matrix retry authorization could not be released.",
      confirmedNotSent: false,
      intentCasConflict: true,
    });
    this.name = "MatrixIntentCasConflictError";
  }
}

export function redactMatrixToken(value: string, token: string): string {
  return value
    .split(token)
    .join("<redacted>")
    .replace(/Bearer\s+[^\s]+/giu, "Bearer <redacted>");
}

export function isMatrixUserId(value: string): boolean {
  return /^@[^\0\s:]+:[^\0\s:]+$/u.test(value.trim());
}

export function isMatrixDirectRoom(
  roomId: string,
  stateEvents: readonly MatrixRoomEvent[],
  botUserId: string,
  accountDataEvents: readonly MatrixRoomEvent[] = [],
): boolean {
  const direct = [...accountDataEvents, ...stateEvents].find(
    (event) => event.type === "m.direct",
  );
  if (direct?.content && typeof direct.content === "object") {
    for (const rooms of Object.values(direct.content)) {
      if (Array.isArray(rooms) && rooms.some((id) => id === roomId))
        return true;
    }
  }
  const joinRule = stateEvents.find(
    (event) => event.type === "m.room.join_rules",
  );
  if (joinRule?.content?.join_rule === "public") return false;
  const members = stateEvents.filter(
    (event) =>
      event.type === "m.room.member" &&
      event.content?.membership === "join" &&
      typeof event.state_key === "string",
  );
  const identities = new Set(members.map((event) => event.state_key));
  return identities.size === 2 && identities.has(botUserId);
}

export function safeMatrixFormattedBody(markdown: string): string {
  // Keep the source body as plain text and escape every HTML character. This
  // deliberately leaves formatting to the Matrix client and guarantees that
  // untrusted markdown cannot become an executable HTML fragment.
  return markdown
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;")
    .replace(/\n/gu, "<br>");
}

/** Splits CommonMark text while carrying fenced-code state across chunks. */
export function splitMatrixMarkdown(
  text: string,
  maxChars = MATRIX_MAX_TEXT_CHARS,
): readonly string[] {
  return splitCommonMarkMarkdown(text, maxChars);
}

export function extractMatrixPairingCode(text: string): string | undefined {
  const matches = [
    ...text.toUpperCase().matchAll(/(?:^|\b)([A-HJ-NP-Z2-9]{6})(?:\b|$)/gu),
  ].map((match) => match[1]!);
  return matches.find((value) => /[2-9]/u.test(value)) ?? matches[0];
}
