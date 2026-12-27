import { createHash, timingSafeEqual } from "node:crypto";
import { isRecord } from "@linger/service-kit";

export const JSONRPC_VERSION = "2.0" as const;

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-03-26",
  "2024-11-05",
] as const;

export type McpProtocolVersion =
  (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number];

export const DEFAULT_MCP_PROTOCOL_VERSION: McpProtocolVersion = "2025-03-26";

export const MAX_MCP_BODY_BYTES = 1024 * 1024; // 1 MiB

export const JSONRPC_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  SERVER_ERROR: -32000,
  UNAUTHORIZED: -32001,
  RESOURCE_NOT_FOUND: -32002,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export class McpProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpProtocolError";
  }
}

export function jsonRpcSuccess(
  id: JsonRpcId,
  result: unknown,
): JsonRpcSuccessResponse {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    result,
  };
}

export function jsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    error: {
      code,
      message: sanitizeSingleLineText(message, 512),
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function findForbiddenObjectKey(
  value: unknown,
  depth = 0,
): string | undefined {
  if (depth > 16 || value === null || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenObjectKey(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      return key;
    }
    const found = findForbiddenObjectKey(
      (value as Record<string, unknown>)[key],
      depth + 1,
    );
    if (found) return found;
  }
  return undefined;
}

export function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function negotiateProtocolVersion(raw: unknown): McpProtocolVersion {
  if (
    typeof raw === "string" &&
    (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(raw)
  ) {
    return raw as McpProtocolVersion;
  }
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

const BIDI_CONTROLS_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const CONTROL_AND_LINE_SEPARATORS_RE = /[\p{Cc}\u2028\u2029]/gu;
const SECRET_BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;
const TEAMHUB_TOKEN_RE = /\bth_(?:agent|run)_[A-Za-z0-9._-]{4,}/gu;

export function sanitizeSingleLineText(value: string, maxLength = 512): string {
  const cleaned = value
    .replace(BIDI_CONTROLS_RE, "")
    .replace(CONTROL_AND_LINE_SEPARATORS_RE, " ")
    .replace(SECRET_BEARER_RE, "$1[REDACTED]")
    .replace(TEAMHUB_TOKEN_RE, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length <= maxLength) return cleaned;
  return chars.slice(0, Math.max(0, maxLength - 3)).join("") + "...";
}

export function normalizeLoopbackHost(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  if (
    unbracketed === "127.0.0.1" ||
    unbracketed === "::1" ||
    unbracketed === "localhost"
  ) {
    return unbracketed;
  }
  return undefined;
}

function isValidPortString(port: string | undefined): boolean {
  if (port === undefined) return true;
  if (!/^[1-9]\d{0,4}$/u.test(port)) return false;
  const num = Number(port);
  return Number.isSafeInteger(num) && num >= 1 && num <= 65535;
}

const LOOPBACK_HOST_HEADER_RE =
  /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/iu;

export function isAllowedLoopbackHostHeader(
  rawHeader: string | string[] | undefined,
): boolean {
  if (typeof rawHeader !== "string") return false;
  const trimmed = rawHeader.trim();
  const match = LOOPBACK_HOST_HEADER_RE.exec(trimmed);
  if (!match) return false;
  return isValidPortString(match[1]);
}

const LOOPBACK_ORIGIN_HEADER_RE =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/iu;

export function isAllowedLoopbackOrigin(
  rawOrigin: string | string[] | undefined,
): boolean {
  if (rawOrigin === undefined) return true;
  if (typeof rawOrigin !== "string") return false;
  const trimmed = rawOrigin.trim();
  const match = LOOPBACK_ORIGIN_HEADER_RE.exec(trimmed);
  if (!match) return false;
  return isValidPortString(match[1]);
}

export function timingSafeTokenEqual(
  provided: string,
  expected: string,
): boolean {
  if (!provided || !expected) {
    return false;
  }
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedDigest = createHash("sha256").update(providedBuf).digest();
  const expectedDigest = createHash("sha256").update(expectedBuf).digest();
  const digestMatches = timingSafeEqual(providedDigest, expectedDigest);
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return digestMatches && timingSafeEqual(providedBuf, expectedBuf);
}

export const SAFE_AUTH_TOKEN_RE = /^[\x21-\x7e]{8,512}$/u;

export function isValidHttpAuthToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.trim() === token &&
    SAFE_AUTH_TOKEN_RE.test(token)
  );
}

export function formatLoopbackUrlHost(host: string): string {
  return host === "::1" ? "[::1]" : host;
}
