import fs from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";

import {
  errorMessage,
  isNodeError,
  isWindowsReservedName,
} from "@linger/service-kit";

import { redactSensitiveText } from "../sensitive-text.js";

export type LoraBackendKind = "mlx" | "unsloth_peft";

export type DatasetFormat = "sft" | "dpo";

export type ThermalState = "nominal" | "fair" | "serious" | "critical";

export type PowerSourceState = "ac" | "battery" | "unknown";

const REMOTE_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:$/u;
const WINDOWS_DRIVE_RELATIVE_PATTERN = /^[a-zA-Z]:(?![/\\]|$)/u;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const MAX_FORGE_HTTP_BODY_BYTES = 256 * 1024;
const MAX_FORGE_ERROR_MESSAGE_LENGTH = 400;

/** Reports whether `key` is a JS prototype-pollution property name. */
export function isDangerousKey(key: string): boolean {
  return DANGEROUS_KEYS.has(key);
}

/** Reports whether `value` contains ASCII control bytes (`0x00-0x1F` or `0x7F`). */
export function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface ValidateForgeIdentifierOptions {
  readonly maxLength?: number;
  readonly allowSpaces?: boolean;
  readonly allowColon?: boolean;
  readonly allowSlash?: boolean;
  readonly forbidLeadingDash?: boolean;
}

/**
 * Validates an identifier used across LoRA Forge (adapter IDs, job IDs,
 * dataset IDs, base model IDs, and adapter display names), blocking control
 * characters, prototype-pollution keys, option injection, and path traversal.
 */
export function validateForgeIdentifier(
  raw: string,
  label: string,
  options: ValidateForgeIdentifierOptions = {},
): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  const maxLength = options.maxLength ?? 128;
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
  if ((options.forbidLeadingDash ?? true) && trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with "-"`);
  }
  if (!options.allowSpaces && /\s/u.test(trimmed)) {
    throw new Error(`${label} must not contain whitespace`);
  }
  if (trimmed.includes("\\")) {
    throw new Error(`${label} must not contain backslashes`);
  }
  if (!options.allowSlash && trimmed.includes("/")) {
    throw new Error(`${label} must not contain path separators`);
  }
  if (!options.allowColon && trimmed.includes(":")) {
    throw new Error(`${label} must not contain ":"`);
  }
  const segments = trimmed.split(/[/\\]+/u);
  for (const segment of segments) {
    if (
      segment === "." ||
      segment === ".." ||
      isDangerousKey(segment) ||
      isWindowsReservedName(segment)
    ) {
      throw new Error(`${label} contains an illegal segment`);
    }
  }
  return trimmed;
}

/**
 * Derives a single safe directory name from an arbitrary display name or model
 * identifier so default paths can never traverse across sibling directories or
 * hit Windows reserved device names.
 */
export function toSafeForgeDirSlug(
  raw: string,
  fallbackPrefix: string,
): string {
  const sanitized = raw
    .trim()
    .replaceAll(/[^A-Za-z0-9._-]+/gu, "_")
    .replaceAll(/^[._-]+|[._-]+$/gu, "")
    .slice(0, 80);
  if (
    sanitized.length === 0 ||
    sanitized === "." ||
    sanitized === ".." ||
    isDangerousKey(sanitized) ||
    isWindowsReservedName(sanitized)
  ) {
    return `${fallbackPrefix}-${String(Date.now())}`;
  }
  return sanitized;
}

function isRelativeEscape(relative: string): boolean {
  return (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    relative.startsWith("../") ||
    relative.startsWith("..\\") ||
    path.isAbsolute(relative)
  );
}

/**
 * Validates that a filesystem path used by LoRA Forge is strictly local,
 * free of control bytes, option injection, UNC/device names, and traversal
 * segments, and lexically contained within an optional allowed root directory.
 */
export function validateLocalForgePath(
  rawPath: string,
  label: string,
  allowedRootDir?: string,
): string {
  if (typeof rawPath !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`${label} contains an illegal null byte`);
  }
  if (hasAsciiControlChars(trimmed)) {
    throw new Error(`${label} contains an illegal control character`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with "-"`);
  }
  if (REMOTE_SCHEME_PATTERN.test(trimmed)) {
    throw new Error(
      `${label} must be a local filesystem path, not a remote URL`,
    );
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    throw new Error(`${label} must not use UNC or device path syntax`);
  }
  if (
    WINDOWS_DRIVE_RELATIVE_PATTERN.test(trimmed) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed)
  ) {
    throw new Error(`${label} must not use a drive-relative path`);
  }

  const segments = trimmed.split(/[/\\]+/u);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    if (segment === "") continue;
    if (segment === "..") {
      throw new Error(
        `${label} must not contain parent-directory traversal ("..")`,
      );
    }
    if (index === 0 && WINDOWS_DRIVE_PREFIX_PATTERN.test(segment)) {
      continue;
    }
    if (segment.includes(":")) {
      throw new Error(`${label} must not contain ":" in path segments`);
    }
    if (isWindowsReservedName(segment)) {
      throw new Error(
        `${label} contains a reserved Windows device name ("${segment}")`,
      );
    }
    if (segment !== "." && (segment.endsWith(".") || segment.endsWith(" "))) {
      throw new Error(
        `${label} contains a trailing dot or space in path segment`,
      );
    }
  }

  const resolved = path.resolve(trimmed);
  if (resolved.startsWith("-")) {
    throw new Error(`${label} must not resolve to a leading-dash path`);
  }
  if (allowedRootDir !== undefined) {
    const resolvedRoot = validateLocalForgePath(
      allowedRootDir,
      "allowedRootDir",
    );
    const relative = path.relative(resolvedRoot, resolved);
    if (isRelativeEscape(relative)) {
      throw new Error(
        `${label} ("${resolved}") escapes allowed root "${resolvedRoot}"`,
      );
    }
  }
  return resolved;
}

async function resolveRealpathWithMissingTail(
  targetPath: string,
): Promise<string> {
  const missingSegments: string[] = [];
  let cursor = path.resolve(targetPath);

  while (true) {
    try {
      const real = await fs.realpath(cursor);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.resolve(targetPath);
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Validates `rawPath` lexically and also checks the live filesystem so no
 * symbolic link inside `allowedRootDir` (or at the target itself) can escape
 * confinement.
 */
export async function assertSafeLocalForgePath(
  rawPath: string,
  label: string,
  allowedRootDir?: string,
): Promise<string> {
  const resolved = validateLocalForgePath(rawPath, label, allowedRootDir);

  if (allowedRootDir !== undefined) {
    const resolvedRoot = validateLocalForgePath(
      allowedRootDir,
      "allowedRootDir",
    );

    // Reject any symbolic link component inside allowedRootDir.
    let cursor = resolved;
    while (cursor !== resolvedRoot) {
      try {
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink()) {
          throw new Error(
            `${label} ("${resolved}") must not traverse symbolic links`,
          );
        }
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) {
          throw error;
        }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }

    const [realRoot, realTarget] = await Promise.all([
      resolveRealpathWithMissingTail(resolvedRoot),
      resolveRealpathWithMissingTail(resolved),
    ]);
    const realRelative = path.relative(realRoot, realTarget);
    if (isRelativeEscape(realRelative)) {
      throw new Error(
        `${label} ("${resolved}") escapes allowed root "${resolvedRoot}" via symbolic link`,
      );
    }
    return resolved;
  }

  // Without an allowedRootDir, still refuse direct symlink targets.
  try {
    const stat = await fs.lstat(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error(`${label} ("${resolved}") must not be a symbolic link`);
    }
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw error;
    }
  }
  return resolved;
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isIpv4Loopback(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const parts = host.split(".");
  return parts.length === 4 && Number(parts[0]) === 127;
}

function isIpv6Loopback(host: string): boolean {
  const unbracketed = stripIpv6Brackets(host).toLowerCase();
  if (isIP(unbracketed) !== 6 || unbracketed.includes(".")) return false;
  if (unbracketed === "::1") return true;
  const halves = unbracketed.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return false;
  if (halves.length === 2 && missing < 0) return false;
  const full = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (full.length !== 8) return false;
  for (let i = 0; i < 7; i += 1) {
    if (Number.parseInt(full[i] ?? "", 16) !== 0) return false;
  }
  return Number.parseInt(full[7] ?? "", 16) === 1;
}

/**
 * Validates that any inference endpoint URL used by LoRA Forge sandbox runs is
 * strictly local loopback (never remote, credentialed, or query-injected).
 */
export function assertLoopbackForgeUrl(rawUrl: string): URL {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.trim().length === 0 ||
    rawUrl.includes("\\") ||
    hasAsciiControlChars(rawUrl)
  ) {
    throw new Error("Invalid loopback forge URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid loopback forge URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Loopback forge endpoint must use http or https, got ${parsed.protocol}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Loopback forge endpoint must not embed credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      "Loopback forge endpoint must not contain query parameters or fragments",
    );
  }
  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("Loopback forge endpoint specifies an invalid port");
    }
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" ||
    isIpv4Loopback(hostname) ||
    isIpv6Loopback(hostname);
  if (!isLoopback) {
    throw new Error(
      `LoRA Forge refuses non-loopback endpoint host "${parsed.hostname}"`,
    );
  }
  return parsed;
}

export class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(
      `Request body exceeds maximum allowed size of ${String(maxBytes)} bytes`,
    );
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Reads and parses a JSON HTTP request body while enforcing a hard byte limit.
 */
export async function readBoundedJsonRequest(
  request: Request,
  maxBytes: number = MAX_FORGE_HTTP_BODY_BYTES,
): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsedLen = Number(declared);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }
  if (!request.body) {
    throw new SyntaxError("Empty JSON request body");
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
          throw new PayloadTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = Buffer.concat(chunks, totalBytes).toString("utf8");
  return JSON.parse(merged) as unknown;
}

/** Redacts sensitive secrets, strips control chars, and bounds error messages. */
export function sanitizeForgeErrorMessage(error: unknown): string {
  const raw = redactSensitiveText(errorMessage(error));
  let cleaned = "";
  for (
    let i = 0;
    i < raw.length && cleaned.length < MAX_FORGE_ERROR_MESSAGE_LENGTH;
    i += 1
  ) {
    const code = raw.charCodeAt(i);
    cleaned += code <= 0x1f || code === 0x7f ? " " : raw[i]!;
  }
  return cleaned.trim() || "Internal LoRA Forge error";
}
