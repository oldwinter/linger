import { errorMessage, isRecord } from "@linger/service-kit";

import { redactSensitiveText } from "../sensitive-text.js";

export {
  assertLoopbackUrl,
  createLoopbackLlmCaller,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  LocalChatRuntimeUnavailableError,
  normalizeLoopbackChatCompletionsUrl,
  OMLX_CACHE_STORE_HEADER,
  throwIfAborted,
  type LocalLlmCacheStoreMode,
  type LocalLlmCaller,
  type LocalLlmMessage,
  type LocalLlmRequest,
  type LocalLlmResponse,
  type LocalLlmRole,
  type LoopbackLlmCallerOptions,
} from "./loopback-llm-caller.js";

const MAX_JSON_EXTRACT_CHARS = 512 * 1024;
export const MAX_ARENA_HTTP_BODY_BYTES = 256 * 1024;
const MAX_ARENA_ERROR_LENGTH = 400;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Reports whether a string is a prototype-pollution property key. */
export function isDangerousKey(value: string): boolean {
  return DANGEROUS_KEYS.has(value);
}

/** Reports whether a string contains ASCII control characters (`0x00-0x1F` or `0x7F`). */
export function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Reports whether a string contains disallowed control bytes (allowing `\n` and `\t` for multiline prose). */
export function hasDisallowedMultilineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

/** Sanitizes a short single-line label by replacing control bytes and newlines with spaces. */
export function sanitizeSingleLine(value: string, maxLength: number): string {
  let out = "";
  const trimmed = value.trim();
  for (let i = 0; i < trimmed.length && out.length < maxLength; i += 1) {
    const code = trimmed.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : trimmed[i]!;
  }
  return out.replaceAll(/\s+/gu, " ").trim();
}

const UNTRUSTED_DATA_TAG_PATTERN = /<\/?\s*untrusted_[a-z0-9_]*/giu;

/**
 * Wraps untrusted text inside explicit XML data delimiters while neutralizing
 * any embedded delimiter tags (including whitespace and cross-tag breakouts
 * across all `untrusted_*` fences) so user content cannot escape data fences.
 */
export function wrapUntrustedData(tagName: string, raw: string): string {
  const escapedTagName = tagName.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const specificTagPattern = new RegExp(`<\\/?\\s*${escapedTagName}\\b`, "giu");
  const escaped = raw
    .replaceAll(UNTRUSTED_DATA_TAG_PATTERN, (match) =>
      match.replace("<", "&lt;"),
    )
    .replaceAll(specificTagPattern, (match) => match.replace("<", "&lt;"))
    .trim();
  return `<${tagName}>\n${escaped}\n</${tagName}>`;
}

/** Validates a local model identifier (non-empty, bounded, safe chars, not a dangerous key). */
export function validateLocalModelId(raw: string, label = "modelId"): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.length > 200) {
    throw new Error(`${label} exceeds maximum length of 200 characters`);
  }
  if (hasAsciiControlChars(trimmed)) {
    throw new Error(`${label} must not contain control characters`);
  }
  if (isDangerousKey(trimmed)) {
    throw new Error(`${label} must not use a reserved property name`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with "-"`);
  }
  return trimmed;
}

/** Validates an arena identifier (battleId, proposalId, personaId, variantId). */
export function validateArenaIdentifier(
  raw: string,
  label: string,
  maxLength = 128,
): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw new Error(
      `${label} exceeds maximum length of ${String(maxLength)} characters`,
    );
  }
  if (hasAsciiControlChars(trimmed)) {
    throw new Error(`${label} must not contain control characters`);
  }
  if (isDangerousKey(trimmed)) {
    throw new Error(`${label} must not use a reserved property name`);
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    throw new Error(`${label} contains illegal path characters`);
  }
  return trimmed;
}

/** Sanitizes an error message before returning it over HTTP. */
export function sanitizeArenaErrorMessage(error: unknown): string {
  const redacted = redactSensitiveText(errorMessage(error));
  const cleaned = sanitizeSingleLine(redacted, MAX_ARENA_ERROR_LENGTH);
  return cleaned || "Local arena request failed";
}

export class ArenaPayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(
      `Request body exceeds maximum allowed size of ${String(maxBytes)} bytes`,
    );
    this.name = "ArenaPayloadTooLargeError";
  }
}

/** Reads an HTTP request body as UTF-8 text while enforcing a hard byte limit. */
export async function readBoundedArenaText(
  request: Request,
  maxBytes: number = MAX_ARENA_HTTP_BODY_BYTES,
): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsedLen = Number(declared);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new ArenaPayloadTooLargeError(maxBytes);
    }
  }
  if (!request.body) {
    return "";
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ArenaPayloadTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

/** Reads and parses a JSON HTTP request body while enforcing a hard byte limit. */
export async function readBoundedArenaJson(
  request: Request,
  maxBytes: number = MAX_ARENA_HTTP_BODY_BYTES,
): Promise<unknown> {
  const text = await readBoundedArenaText(request, maxBytes);
  if (text.trim().length === 0) {
    throw new SyntaxError("Empty JSON request body");
  }
  return JSON.parse(text) as unknown;
}

/**
 * Rough token estimator used when a local runtime omits token usage fields,
 * keeping budget enforcement deterministic without external tokenizer deps.
 */
export function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

/**
 * Extracts a JSON object from raw model output, tolerating markdown code fences
 * using linear scanning to prevent regex backtracking on large outputs.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.slice(0, MAX_JSON_EXTRACT_CHARS).trim();
  if (trimmed.length === 0) return null;

  const candidates: string[] = [trimmed];
  const fenceStart = trimmed.indexOf("```");
  if (fenceStart >= 0) {
    const afterStart = trimmed.indexOf("\n", fenceStart + 3);
    const bodyStart = afterStart >= 0 ? afterStart + 1 : fenceStart + 3;
    const fenceEnd = trimmed.indexOf("```", bodyStart);
    if (fenceEnd > bodyStart) {
      const inside = trimmed.slice(bodyStart, fenceEnd).trim();
      if (inside.length > 0) {
        candidates.unshift(inside);
      }
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Try next extraction candidate.
    }
  }
  return null;
}
