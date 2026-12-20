import type { ChannelCapabilities } from "../../adapter.js";

export type FeishuRegion = "feishu" | "lark";

export const FEISHU_API_ORIGINS: Readonly<Record<FeishuRegion, string>> =
  Object.freeze({
    feishu: "https://open.feishu.cn",
    lark: "https://open.larksuite.com",
  });
export const FEISHU_API_HOSTS: Readonly<Record<FeishuRegion, string>> =
  Object.freeze({
    feishu: "open.feishu.cn",
    lark: "open.larksuite.com",
  });
export const FEISHU_WS_EDGE_HOSTS: Readonly<Record<FeishuRegion, string>> =
  Object.freeze({
    feishu: "msg-frontier.feishu.cn",
    lark: "msg-frontier.larksuite.com",
  });
/** Only documented Feishu/Lark origins are accepted for the long-connection URL. */
export const FEISHU_WS_ALLOWED_HOSTS: Readonly<
  Record<FeishuRegion, readonly string[]>
> = Object.freeze({
  feishu: Object.freeze(["msg-frontier.feishu.cn"]),
  lark: Object.freeze(["msg-frontier.larksuite.com"]),
});
export const FEISHU_MAX_TEXT_CHARS = 4000;
export const FEISHU_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const FEISHU_MAX_OUTBOUND_MEDIA_BYTES = 30 * 1024 * 1024;
export const FEISHU_MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024;
export const FEISHU_API_TIMEOUT_MS = 15_000;
export const FEISHU_MEDIA_TIMEOUT_MS = 60_000;
export const FEISHU_WS_CONNECT_TIMEOUT_MS = 15_000;
export const FEISHU_WS_PING_MIN_MS = 5_000;
export const FEISHU_WS_PING_MAX_MS = 5 * 60_000;
export const FEISHU_WS_DEFAULT_PING_MS = 30_000;
export const FEISHU_MAX_INBOUND_QUEUE = 100;
export const FEISHU_MAX_DEDUP_ENTRIES = 2_000;
export const FEISHU_MAX_FRAGMENT_ENTRIES = 256;
export const FEISHU_MAX_FRAGMENT_BYTES = 8 * 1024 * 1024;
export const FEISHU_FRAGMENT_TTL_MS = 60_000;

export const FEISHU_CAPABILITIES: ChannelCapabilities = Object.freeze({
  maxTextChars: FEISHU_MAX_TEXT_CHARS,
  supportsTyping: false,
  commitWatermarkAfterDelivery: true,
  persistInFlightIntentBeforeSend: true,
  invokesBeforePhysicalSend: true,
});

export class FeishuPermanentError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "FeishuPermanentError";
    this.errorCode = errorCode;
  }
}

export function normalizeFeishuRegion(value: unknown): FeishuRegion {
  const normalized =
    typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized === "lark" ? "lark" : "feishu";
}

export function isFeishuRegion(value: unknown): value is FeishuRegion {
  return value === "feishu" || value === "lark";
}

export function feishuApiOrigin(region: FeishuRegion): string {
  return FEISHU_API_ORIGINS[region];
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
  return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31);
}

export function assertSafeFeishuApiUrl(
  value: string,
  region: FeishuRegion,
  allowedOrigin?: string,
): string {
  const url = new URL(value);
  const expected = new URL(allowedOrigin ?? feishuApiOrigin(region));
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    normalizeHost(url.hostname) !== normalizeHost(expected.hostname) ||
    isPrivateAddress(url.hostname)
  ) {
    throw new Error("Untrusted Feishu API URL");
  }
  return url.toString();
}

export function assertSafeFeishuWsUrl(
  value: string,
  region: FeishuRegion,
): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new FeishuPermanentError(
      "FEISHU_WS_URL_UNTRUSTED",
      "Feishu returned an invalid long-connection URL. Verify the selected region and app configuration.",
    );
  }
  const host = normalizeHost(url.hostname);
  const allowedHosts = FEISHU_WS_ALLOWED_HOSTS[region];
  if (
    url.protocol !== "wss:" ||
    url.username ||
    url.password ||
    url.port ||
    isPrivateAddress(host) ||
    !allowedHosts.includes(host)
  ) {
    throw new FeishuPermanentError(
      "FEISHU_WS_URL_UNTRUSTED",
      "Feishu returned an untrusted long-connection URL. Verify the selected region and app configuration.",
    );
  }
  return url.toString();
}

export interface FeishuHeader {
  readonly key: string;
  readonly value: string;
}

export interface FeishuFrame {
  readonly seqId: number;
  readonly logId: number;
  readonly service: number;
  readonly method: number;
  readonly headers: readonly FeishuHeader[];
  readonly payloadEncoding: string;
  readonly payloadType: string;
  readonly payload: Uint8Array;
  readonly logIdNew?: number;
}

function encodeVarint(value: number): number[] {
  let current = Math.max(0, Math.floor(value));
  const bytes: number[] = [];
  do {
    let byte = current % 128;
    current = Math.floor(current / 128);
    if (current > 0) byte |= 0x80;
    bytes.push(byte);
  } while (current > 0);
  return bytes;
}

function decodeVarint(bytes: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < bytes.length && shift <= 49) {
    const byte = bytes[index++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, index];
    shift += 7;
  }
  throw new Error("Invalid Feishu protobuf varint");
}

function encodeField(
  field: number,
  wireType: number,
  value: Uint8Array,
): number[] {
  return [
    ...encodeVarint((field << 3) | wireType),
    ...encodeVarint(value.byteLength),
    ...value,
  ];
}

function encodeStringField(field: number, value: string): number[] {
  return encodeField(field, 2, new TextEncoder().encode(value));
}

function encodeVarintField(field: number, value: number): number[] {
  return [...encodeVarint(field << 3), ...encodeVarint(value)];
}

function encodeHeader(header: FeishuHeader): Uint8Array {
  const parts = [
    ...encodeStringField(1, header.key),
    ...encodeStringField(2, header.value),
  ];
  return Uint8Array.from(parts);
}

export function encodeFeishuFrame(frame: FeishuFrame): Uint8Array {
  const parts: number[] = [
    ...encodeVarintField(1, frame.seqId),
    ...encodeVarintField(2, frame.logId),
    ...encodeVarintField(3, frame.service),
    ...encodeVarintField(4, frame.method),
  ];
  for (const header of frame.headers) {
    parts.push(...encodeField(5, 2, encodeHeader(header)));
  }
  if (frame.payloadEncoding)
    parts.push(...encodeStringField(6, frame.payloadEncoding));
  if (frame.payloadType) parts.push(...encodeStringField(7, frame.payloadType));
  parts.push(...encodeField(8, 2, frame.payload));
  if (frame.logIdNew !== undefined)
    parts.push(...encodeVarintField(9, frame.logIdNew));
  return Uint8Array.from(parts);
}

function skipField(
  bytes: Uint8Array,
  wireType: number,
  offset: number,
): number {
  if (wireType === 0) return decodeVarint(bytes, offset)[1];
  if (wireType === 2) {
    const [size, next] = decodeVarint(bytes, offset);
    const end = next + size;
    if (!Number.isSafeInteger(end) || end > bytes.length)
      throw new Error("Invalid Feishu protobuf field length");
    return end;
  }
  throw new Error("Unsupported Feishu protobuf wire type");
}

function decodeHeader(bytes: Uint8Array): FeishuHeader {
  let offset = 0;
  let key = "";
  let value = "";
  while (offset < bytes.length) {
    const [tag, next] = decodeVarint(bytes, offset);
    offset = next;
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType !== 2) {
      offset = skipField(bytes, wireType, offset);
      continue;
    }
    const [size, body] = decodeVarint(bytes, offset);
    offset = body;
    const end = offset + size;
    if (end > bytes.length) throw new Error("Invalid Feishu protobuf header");
    const text = new TextDecoder().decode(bytes.subarray(offset, end));
    if (field === 1) key = text;
    if (field === 2) value = text;
    offset = end;
  }
  return { key, value };
}

export function decodeFeishuFrame(
  input: Uint8Array | ArrayBuffer,
): FeishuFrame {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let offset = 0;
  let seqId = 0;
  let logId = 0;
  let service = 0;
  let method = 0;
  let payloadEncoding = "";
  let payloadType = "";
  let payload = new Uint8Array();
  let logIdNew: number | undefined;
  const headers: FeishuHeader[] = [];
  while (offset < bytes.length) {
    const [tag, next] = decodeVarint(bytes, offset);
    offset = next;
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 0) {
      const [value, end] = decodeVarint(bytes, offset);
      offset = end;
      if (field === 1) seqId = value;
      else if (field === 2) logId = value;
      else if (field === 3) service = value;
      else if (field === 4) method = value;
      else if (field === 9) logIdNew = value;
      continue;
    }
    if (wireType !== 2) {
      offset = skipField(bytes, wireType, offset);
      continue;
    }
    const [size, body] = decodeVarint(bytes, offset);
    offset = body;
    const end = offset + size;
    if (end > bytes.length) throw new Error("Invalid Feishu protobuf frame");
    const value = bytes.subarray(offset, end);
    if (field === 5) headers.push(decodeHeader(value));
    else if (field === 6) payloadEncoding = new TextDecoder().decode(value);
    else if (field === 7) payloadType = new TextDecoder().decode(value);
    else if (field === 8) payload = new Uint8Array(value);
    offset = end;
  }
  return {
    seqId,
    logId,
    service,
    method,
    headers,
    payloadEncoding,
    payloadType,
    payload,
    ...(logIdNew === undefined ? {} : { logIdNew }),
  };
}

export function framePayloadJson(
  frame: FeishuFrame,
): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(frame.payload));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
