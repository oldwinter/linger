import type { ChannelCapabilities } from "../../adapter.js";

export const MATTERMOST_API_PREFIX = "/api/v4";
export const MATTERMOST_MAX_TEXT_CHARS = 16_000;
export const MATTERMOST_MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MATTERMOST_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const MATTERMOST_MAX_OUTBOUND_MEDIA_BYTES = 50 * 1024 * 1024;
export const MATTERMOST_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: MATTERMOST_MAX_TEXT_CHARS,
  supportsTyping: false,
  commitWatermarkAfterDelivery: true,
  persistInFlightIntentBeforeSend: true,
  invokesBeforePhysicalSend: true,
});

export interface MattermostUser {
  readonly id: string;
  readonly username?: string;
  readonly first_name?: string;
  readonly last_name?: string;
}
export interface MattermostChannel {
  readonly id: string;
  readonly type?: string;
  readonly display_name?: string;
}
export interface MattermostPost {
  readonly id: string;
  readonly user_id: string;
  readonly channel_id: string;
  readonly message?: string;
  readonly create_at?: number;
  readonly root_id?: string;
  readonly file_ids?: readonly string[];
}
export interface MattermostWebSocketEvent {
  readonly event?: string;
  readonly data?: Record<string, unknown>;
  readonly broadcast?: Record<string, unknown>;
  readonly seq?: number;
}
export interface MattermostFileInfo {
  readonly id?: string;
  readonly name?: string;
  readonly mime_type?: string;
  readonly size?: number;
}

export class MattermostApiError extends Error {
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly confirmedNotSent: boolean;
  readonly ambiguousDelivery: boolean;
  constructor(params: {
    readonly path: string;
    readonly httpStatus: number;
    readonly message: string;
    readonly retryable?: boolean;
    readonly confirmedNotSent?: boolean;
    readonly ambiguousDelivery?: boolean;
  }) {
    super(
      `Mattermost ${params.path} failed (HTTP ${String(params.httpStatus)}): ${params.message}`,
    );
    this.name = "MattermostApiError";
    this.httpStatus = params.httpStatus;
    this.retryable =
      params.retryable ??
      (params.httpStatus === 429 || params.httpStatus >= 500);
    this.confirmedNotSent =
      params.confirmedNotSent ??
      (params.httpStatus >= 400 &&
        params.httpStatus < 500 &&
        params.httpStatus !== 408);
    this.ambiguousDelivery = params.ambiguousDelivery ?? false;
  }
}

export class MattermostAmbiguousDeliveryError extends MattermostApiError {
  constructor(path: string, message: string) {
    super({
      path,
      httpStatus: 0,
      message,
      retryable: true,
      confirmedNotSent: false,
      ambiguousDelivery: true,
    });
    this.name = "MattermostAmbiguousDeliveryError";
  }
}

export class MattermostPreSendBlockedError extends Error {
  readonly confirmedNotSent = true;
  constructor(message: string) {
    super(message);
    this.name = "MattermostPreSendBlockedError";
  }
}

export function redactMattermostToken(value: string, token: string): string {
  return value
    .split(token)
    .join("<redacted>")
    .replace(/(?:token|authorization)\s*[:=]\s*[^\s,]+/giu, "$1=<redacted>");
}
export function splitMattermostMarkdown(
  text: string,
  maxChars = MATTERMOST_MAX_TEXT_CHARS,
): readonly string[] {
  if (text.length <= maxChars) return [text];
  const out: string[] = [];
  let rest = text;
  let fence: string | undefined;
  while (rest.length > maxChars) {
    const cut = Math.max(
      1,
      rest.lastIndexOf("\n", maxChars) > maxChars / 2
        ? rest.lastIndexOf("\n", maxChars)
        : rest.lastIndexOf(" ", maxChars) > maxChars / 2
          ? rest.lastIndexOf(" ", maxChars)
          : maxChars,
    );
    let chunk = rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).trimStart();
    for (const line of chunk.split("\n")) {
      const match = /^\s*(`{3,}|~{3,})/u.exec(line);
      if (!match) continue;
      if (fence && match[1]!.startsWith(fence[0]!)) fence = undefined;
      else if (!fence) fence = match[1]!;
    }
    if (fence) chunk += `\n${fence}`;
    out.push(chunk);
    if (fence) rest = `${fence}\n${rest}`;
  }
  if (rest) out.push(rest);
  return out;
}

export function extractMattermostPairingCode(text: string): string | undefined {
  const matches = [
    ...text.toUpperCase().matchAll(/(?:^|\b)([A-HJ-NP-Z2-9]{6})(?:\b|$)/gu),
  ].map((match) => match[1]!);
  return matches.find((value) => /[2-9]/u.test(value)) ?? matches[0];
}
