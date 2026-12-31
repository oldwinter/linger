import { randomUUID } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import { lstat, readlink, rename } from "node:fs/promises";
import path from "node:path";

import { errorMessage, isNodeError } from "@linger/service-kit";
import { managedPiModelSource } from "@linger/service-kit/local-pi-model";

import { redactSensitiveText } from "../sensitive-text.js";
import type { UsageLocalRuntimeType } from "../usage-totals.js";

const LOCAL_CAPABLE_RUNTIMES = new Set<UsageLocalRuntimeType>([
  "pi",
  "opencode",
  "hermes",
  "cursor",
  "dsh",
]);

const DIRECT_LOCAL_MODEL_PREFIXES = [
  "localmodels-library/",
  "localmodels-llm/",
  "omlx/",
  "omlx:",
  "local/",
  "local:",
  "ollama/",
  "ollama:",
  "lmstudio/",
  "lmstudio:",
  "lm-studio/",
  "lm-studio:",
  "llamacpp/",
  "llamacpp:",
  "llama.cpp/",
  "llama.cpp:",
  "mlx/",
  "mlx:",
  "vllm/",
  "vllm:",
] as const;

const LOCAL_ENGINE_NAMES = new Set([
  "omlx",
  "local",
  "ollama",
  "lmstudio",
  "lm-studio",
  "llamacpp",
  "llama.cpp",
  "mlx",
  "vllm",
  "localmodels",
  "localmodels-llm",
  "localmodels-library",
]);

const CLOUD_PROVIDER_NAMES = new Set([
  "openai",
  "anthropic",
  "google",
  "gemini",
  "vertex",
  "bedrock",
  "azure",
  "openrouter",
  "xai",
  "groq",
  "cohere",
  "mistral",
  "together",
  "fireworks",
  "perplexity",
  "deepseek",
  "deepseek-official",
  "dashscope",
  "alibaba",
  "moonshot",
  "zhipu",
  "minimax",
  "siliconflow",
  "volcengine",
  "doubao",
  "baichuan",
  "stepfun",
  "hunyuan",
  "codex",
  "claude",
  "antigravity",
  "byok",
  "localmodels-byok",
  "cloud",
  "remote",
]);

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const READY_MODEL_STATUSES = new Set([
  "loaded",
  "ready",
  "running",
  "active",
  "ok",
  "healthy",
]);

const HEALTHY_API_STATUSES = new Set([
  "ok",
  "healthy",
  "ready",
  "running",
  "active",
  "up",
]);

const DARWIN_CANONICAL_SYMLINK_TARGETS = new Map<string, ReadonlySet<string>>([
  ["/tmp", new Set(["private/tmp", "/private/tmp"])],
  ["/var", new Set(["private/var", "/private/var"])],
  ["/etc", new Set(["private/etc", "/private/etc"])],
]);

const POSIX_ROOT_DIRS =
  "Users|home|usr|private|var|tmp|etc|opt|root|Volumes|mnt|srv|Library|Applications|System|proc|sys|bin|sbin|lib|run|snap|nix";

const QUOTED_HOST_PATH_RE = new RegExp(
  `(['"])(?:/(?:${POSIX_ROOT_DIRS})/[^'"\\r\\n]+|[A-Za-z]:[/\\\\][^'"\\r\\n]+|(?:\\\\\\\\|//)[A-Za-z0-9._-]+[/\\\\][^'"\\r\\n]+)\\1`,
  "giu",
);

const UNQUOTED_POSIX_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9._-])/(?:${POSIX_ROOT_DIRS})/(?:[^\\s'",;)}\\]]+(?: [^\\s'",;)}\\]]+){0,3}/)*[^\\s'",;)}\\]]+`,
  "giu",
);

const UNQUOTED_WINDOWS_DRIVE_PATH_RE =
  /\b[A-Za-z]:[/\\](?:[^\s'",;)}\]/\\]+(?: [^\s'",;)}\]/\\]+){0,3}[/\\])*[^\s'",;)}\]]+/gu;

const UNQUOTED_UNC_PATH_RE =
  /(?:(?<![A-Za-z0-9.-])\\\\|(?<![A-Za-z0-9:.-])\/\/)[A-Za-z0-9._-]+[/\\](?:[^\s'",;)}\]/\\]+(?: [^\s'",;)}\]/\\]+){0,3}[/\\])*[^\s'",;)}\]]+/gu;

const INLINE_STACK_FRAME_RE =
  /\s*\bat\s+(?:[^\r\n()]+?\s*\([^)\r\n]*:[0-9]+:[0-9]+\)|[^\s\r\n()]+:[0-9]+:[0-9]+)/gu;

const EXTRA_SENSITIVE_QUERY_RE =
  /([?&#](?:apikey|apitoken|auth|authorization|bearer|credential|credentials|jwt|passwd|passphrase|pwd|private_key|session|session_id|session_token|sig|signature|x-api-key|x-auth-token|x-goog-api-key|x-amz-credential|client_token|oauth_token|csrf_token)=)(?!\[Redacted\])[^&#\s]*/giu;

const MAX_PERSISTED_ISO_LENGTH = 64;

/** Upper USD bound that keeps micro-dollar integer rounding within Number.MAX_SAFE_INTEGER. */
export const MAX_SAFE_LEDGER_USD = 1_000_000_000;

export interface BoundedStreamReadOptions {
  readonly signal?: AbortSignal;
  readonly onLimitExceeded?: (maxBytes: number) => Error;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function abortReasonToError(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

/**
 * Strips stack-trace frames, POSIX/Windows/UNC host filesystem paths (including
 * forward-slash Windows paths and paths with spaces), and extra sensitive query
 * keys so external HTTP errors and structured logs never disclose local paths.
 */
export function redactHostPathsAndStacks(value: string): string {
  const withoutStackLines = value
    .split(/\r?\n/u)
    .filter((line) => !/^\s*at\s+/u.test(line))
    .join(" ");
  return withoutStackLines
    .replace(INLINE_STACK_FRAME_RE, "")
    .replace(EXTRA_SENSITIVE_QUERY_RE, "$1[Redacted]")
    .replace(QUOTED_HOST_PATH_RE, "$1[Redacted path]$1")
    .replace(UNQUOTED_UNC_PATH_RE, "[Redacted path]")
    .replace(UNQUOTED_WINDOWS_DRIVE_PATH_RE, "[Redacted path]")
    .replace(UNQUOTED_POSIX_PATH_RE, "[Redacted path]");
}

/**
 * Redacts explicit runtime secrets, sensitive token patterns, host paths,
 * stack frames, and control characters from an error value.
 */
export function sanitizeHardenedErrorMessage(
  error: unknown,
  maxLength = 300,
  fallback = "Hybrid router request failed",
  extraSecrets?: readonly (string | undefined)[],
): string {
  let raw = errorMessage(error);
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length >= 6) {
        raw = raw.replaceAll(secret, "[Redacted]");
      }
    }
  }
  const redacted = redactHostPathsAndStacks(redactSensitiveText(raw));
  let out = "";
  for (let i = 0; i < redacted.length && out.length < maxLength; i += 1) {
    const code = redacted.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : redacted[i]!;
  }
  const cleaned = out.replace(/\s+/gu, " ").trim();
  return cleaned || fallback;
}

function isSafeLocalLibrarySlug(slug: string): boolean {
  const trimmed = slug.trim();
  if (
    trimmed.length === 0 ||
    DANGEROUS_KEYS.has(trimmed) ||
    CLOUD_PROVIDER_NAMES.has(trimmed) ||
    trimmed.includes("byok")
  ) {
    return false;
  }
  const colonParts = trimmed.split(":");
  for (const part of colonParts) {
    const clean = part.trim();
    if (
      clean.length === 0 ||
      DANGEROUS_KEYS.has(clean) ||
      CLOUD_PROVIDER_NAMES.has(clean)
    ) {
      return false;
    }
  }
  return true;
}

function hasValidLocalModelRemainder(remainder: string): boolean {
  if (
    remainder.length === 0 ||
    remainder.startsWith("/") ||
    remainder.startsWith(":") ||
    remainder.endsWith("/") ||
    remainder.endsWith(":") ||
    remainder.includes("//")
  ) {
    return false;
  }
  if (managedPiModelSource(remainder) === "byok") {
    return false;
  }
  const segments = remainder.split("/");
  const firstSegment = segments[0] ?? "";
  const firstHead = firstSegment.split(":")[0] ?? "";
  if (LOCAL_ENGINE_NAMES.has(firstHead)) {
    return false;
  }
  for (const seg of segments) {
    const trimmedSeg = seg.trim();
    if (trimmedSeg.length === 0 || DANGEROUS_KEYS.has(trimmedSeg)) {
      return false;
    }
    if (
      CLOUD_PROVIDER_NAMES.has(trimmedSeg) ||
      trimmedSeg.startsWith("localmodels-byok")
    ) {
      return false;
    }
    for (const colonPart of trimmedSeg.split(":")) {
      const part = colonPart.trim();
      if (
        part.length === 0 ||
        DANGEROUS_KEYS.has(part) ||
        CLOUD_PROVIDER_NAMES.has(part) ||
        part.startsWith("localmodels-byok")
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Classifies execution target fail-closed: only known local-capable runtimes
 * without an explicit remote provider, using verified local Pi library or local
 * engine prefixes (and no bare, nested-local, cloud-provider, or BYOK
 * remainder) resolve to `"local"`.
 */
export function classifyExecutionTargetHardened(
  runtimeType: UsageLocalRuntimeType,
  model?: string,
  provider?: string,
): "local" | "cloud" {
  if (
    typeof runtimeType !== "string" ||
    !LOCAL_CAPABLE_RUNTIMES.has(runtimeType)
  ) {
    return "cloud";
  }
  if (provider !== undefined) {
    if (typeof provider !== "string" || hasControlChars(provider)) {
      return "cloud";
    }
    const normalizedProvider = provider.trim().toLowerCase();
    if (normalizedProvider.length > 0 && normalizedProvider !== "unknown") {
      const isLocalProvider =
        LOCAL_CAPABLE_RUNTIMES.has(
          normalizedProvider as UsageLocalRuntimeType,
        ) ||
        LOCAL_ENGINE_NAMES.has(normalizedProvider) ||
        (normalizedProvider.startsWith("localmodels-lib-") &&
          isSafeLocalLibrarySlug(
            normalizedProvider.slice("localmodels-lib-".length),
          ));
      if (!isLocalProvider) {
        return "cloud";
      }
    }
  }
  if (typeof model !== "string" || hasControlChars(model)) {
    return "cloud";
  }
  const normalized = model.trim().toLowerCase();
  if (normalized.length === 0 || DANGEROUS_KEYS.has(normalized)) {
    return "cloud";
  }
  const piSource = managedPiModelSource(normalized);
  if (piSource === "byok") {
    return "cloud";
  }
  if (piSource === "local") {
    if (normalized === "localmodels/localmodels-agent") {
      return "local";
    }
    const stripped = normalized.startsWith("localmodels-library/")
      ? normalized.slice("localmodels-library/".length)
      : normalized;
    const slashIdx = stripped.indexOf("/");
    if (slashIdx <= "localmodels-lib-".length) {
      return "cloud";
    }
    const slug = stripped.slice("localmodels-lib-".length, slashIdx);
    if (!isSafeLocalLibrarySlug(slug)) {
      return "cloud";
    }
    const modelPart = stripped.slice(slashIdx + 1).trim();
    return hasValidLocalModelRemainder(modelPart) ? "local" : "cloud";
  }
  for (const prefix of DIRECT_LOCAL_MODEL_PREFIXES) {
    if (!normalized.startsWith(prefix)) continue;
    const remainder = normalized.slice(prefix.length).trim();
    return hasValidLocalModelRemainder(remainder) ? "local" : "cloud";
  }
  return "cloud";
}

/** Validates an optional boolean field strictly so non-booleans cannot flip privacy flags. */
export function assertOptionalBooleanField(
  value: unknown,
  fieldName: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`${fieldName} must be a boolean`);
  }
  return value;
}

/** Validates an optional model ID field on a TokenUsageRecord before state mutation. */
export function assertOptionalRecordModelId(
  value: unknown,
  fieldName: string,
  maxLength = 128,
): void {
  if (value === undefined) return;
  if (typeof value !== "string") {
    throw new Error(`Invalid ${fieldName}`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    hasControlChars(trimmed) ||
    DANGEROUS_KEYS.has(trimmed)
  ) {
    throw new Error(`Invalid ${fieldName}`);
  }
}

/** Adds two non-negative integer counts while saturating at Number.MAX_SAFE_INTEGER. */
export function saturatingAddSafeInt(a: number, b: number): number {
  const safeA =
    Number.isFinite(a) && a > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(a))
      : 0;
  const safeB =
    Number.isFinite(b) && b > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(b))
      : 0;
  if (safeA >= Number.MAX_SAFE_INTEGER - safeB) {
    return Number.MAX_SAFE_INTEGER;
  }
  return safeA + safeB;
}

/** Bounds a finite non-negative integer counter to [0, Number.MAX_SAFE_INTEGER]. */
export function clampSafeIntCounter(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

/** Bounds a USD amount and rounds to micro-dollars, clamping +Infinity to MAX_SAFE_LEDGER_USD. */
export function safeRoundUsd(value: number): number {
  if (value === Number.POSITIVE_INFINITY) return MAX_SAFE_LEDGER_USD;
  if (!Number.isFinite(value) || value <= 0) return 0;
  const clamped = Math.min(MAX_SAFE_LEDGER_USD, value);
  return Math.round(clamped * 1_000_000) / 1_000_000;
}

/** Bounds a USD amount and rounds to cents, clamping +Infinity to MAX_SAFE_LEDGER_USD. */
export function safeRoundSnapshotUsd(value: number): number {
  if (value === Number.POSITIVE_INFINITY) return MAX_SAFE_LEDGER_USD;
  if (!Number.isFinite(value) || value <= 0) return 0;
  const clamped = Math.min(MAX_SAFE_LEDGER_USD, value);
  return Math.round(clamped * 100) / 100;
}

/** Validates a persisted ISO-8601 timestamp string or returns fallbackIso. */
export function sanitizePersistedIsoTimestamp(
  raw: unknown,
  fallbackIso: string,
): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_PERSISTED_ISO_LENGTH
  ) {
    return fallbackIso;
  }
  if (hasControlChars(raw)) return fallbackIso;
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) {
    return fallbackIso;
  }
  const date = new Date(parsedMs);
  if (Number.isNaN(date.getTime())) {
    return fallbackIso;
  }
  return date.toISOString();
}

/** Ensures a UTC year fits the 4-digit YYYY-MM ledger bucket format. */
export function assertValidMonthYear(year: number): void {
  if (!Number.isInteger(year) || year < 0 || year > 9999) {
    throw new Error("Timestamp year must be within 0000-9999");
  }
}

/** Reports whether an oMLX model status string explicitly represents a ready/loaded state. */
export function isReadyModelStatus(statusLower: string): boolean {
  return READY_MODEL_STATUSES.has(statusLower);
}

/** Reports whether a top-level `/api/status` status string represents a healthy server. */
export function isHealthyTopLevelApiStatus(statusLower: string): boolean {
  return HEALTHY_API_STATUSES.has(statusLower);
}

/**
 * Races an async operation against an AbortSignal while cleaning up its
 * listener and suppressing unhandled rejections on the abandoned promise.
 */
export async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw abortReasonToError(signal, "Operation aborted");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      promise.catch(() => undefined);
      reject(abortReasonToError(signal, "Operation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([promise, abortPromise]);
    if (signal.aborted) {
      throw abortReasonToError(signal, "Operation aborted");
    }
    return result;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Reads a ReadableStream into a bounded Buffer:
 * - Copies each chunk immediately on `reader.read()` settlement (before any
 *   downstream microtask or default-HWM `pull()` can overwrite a reused buffer).
 * - Always rejects on AbortSignal (never resolves partial or stalled payloads).
 * - Cancels the stream and releases listeners cleanly in `finally`.
 */
export async function readBoundedStreamBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  options: BoundedStreamReadOptions = {},
): Promise<Buffer> {
  const { signal, onLimitExceeded } = options;
  if (signal?.aborted) {
    await stream.cancel().catch(() => undefined);
    throw abortReasonToError(signal, "Stream read aborted");
  }

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  let abortPromise: Promise<never> | undefined;
  let onAbort: (() => void) | undefined;
  if (signal) {
    abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        // Reject before cancelling reader so abort always wins over `{ done: true }`.
        reject(abortReasonToError(signal, "Stream read aborted"));
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    abortPromise.catch(() => undefined);
  }

  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw abortReasonToError(signal, "Stream read aborted");
      }
      const readAndCopy = reader.read().then((res) => {
        if (res.done) {
          return { done: true as const, bytes: undefined, exceeded: false };
        }
        if (!res.value || res.value.byteLength === 0) {
          return { done: false as const, bytes: undefined, exceeded: false };
        }
        if (totalBytes + res.value.byteLength > maxBytes) {
          return { done: false as const, bytes: undefined, exceeded: true };
        }
        return {
          done: false as const,
          bytes: Buffer.from(res.value),
          exceeded: false,
        };
      });
      const settled = abortPromise
        ? await Promise.race([readAndCopy, abortPromise])
        : await readAndCopy;
      if (signal?.aborted) {
        readAndCopy.catch(() => undefined);
        await reader.cancel().catch(() => undefined);
        throw abortReasonToError(signal, "Stream read aborted");
      }
      if (settled.exceeded) {
        await reader.cancel().catch(() => undefined);
        throw (
          onLimitExceeded?.(maxBytes) ??
          new Error(
            `Payload exceeds maximum allowed size of ${String(maxBytes)} bytes`,
          )
        );
      }
      if (settled.done) break;
      if (settled.bytes) {
        totalBytes += settled.bytes.byteLength;
        chunks.push(settled.bytes);
      }
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
  }
  if (signal?.aborted) {
    throw abortReasonToError(signal, "Stream read aborted");
  }
  return Buffer.concat(chunks, totalBytes);
}

function isDarwinCanonicalSystemSymlinkSync(candidatePath: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  const allowedTargets = DARWIN_CANONICAL_SYMLINK_TARGETS.get(candidatePath);
  if (!allowedTargets) {
    return false;
  }
  try {
    const linkTarget = readlinkSync(candidatePath);
    return allowedTargets.has(linkTarget);
  } catch {
    return false;
  }
}

async function isDarwinCanonicalSystemSymlink(
  candidatePath: string,
): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const allowedTargets = DARWIN_CANONICAL_SYMLINK_TARGETS.get(candidatePath);
  if (!allowedTargets) {
    return false;
  }
  try {
    const linkTarget = await readlink(candidatePath);
    return allowedTargets.has(linkTarget);
  } catch {
    return false;
  }
}

/**
 * Synchronously walks every existing component from filesystem root down to
 * `directoryPath`, rejecting any symlink (except macOS canonical `/tmp`,
 * `/var`, `/etc` OS root symlinks) and any non-directory ancestor.
 */
export function assertNoSymlinkAncestorsSync(
  directoryPath: string,
  label = "Target",
): void {
  const normalized = path.resolve(directoryPath);
  const parsed = path.parse(normalized);
  const relative = normalized.slice(parsed.root.length);
  const segments = relative.split(path.sep).filter((seg) => seg.length > 0);

  let current = parsed.root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      if (isDarwinCanonicalSystemSymlinkSync(current)) {
        continue;
      }
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} parent path must be a directory`);
    }
  }
}

/**
 * Walks every existing component from filesystem root down to `directoryPath`,
 * rejecting any symlink (except macOS canonical `/tmp`, `/var`, `/etc` OS root
 * symlinks) and any non-directory ancestor.
 */
export async function assertNoSymlinkAncestors(
  directoryPath: string,
  label = "Target",
): Promise<void> {
  const normalized = path.resolve(directoryPath);
  const parsed = path.parse(normalized);
  const relative = normalized.slice(parsed.root.length);
  const segments = relative.split(path.sep).filter((seg) => seg.length > 0);

  let current = parsed.root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      if (await isDarwinCanonicalSystemSymlink(current)) {
        continue;
      }
      throw new Error(`${label} directory must not be a symlink`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${label} parent path must be a directory`);
    }
  }
}

/**
 * Walks every ancestor from filesystem root down to `targetPath`, rejecting any
 * symlink at any depth (except macOS canonical `/tmp`, `/var`, `/etc` OS root
 * symlinks when traversed as ancestors) and ensuring any existing leaf is a
 * regular file.
 */
export async function assertSafeLedgerPaths(targetPath: string): Promise<void> {
  const normalized = path.resolve(targetPath);
  const parsed = path.parse(normalized);
  const relative = normalized.slice(parsed.root.length);
  const segments = relative.split(path.sep).filter((seg) => seg.length > 0);
  if (segments.length === 0) {
    throw new Error("Savings ledger stateFilePath must be a regular file");
  }

  let current = parsed.root;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]!);
    const isLeaf = i === segments.length - 1;
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        break;
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      if (!isLeaf && (await isDarwinCanonicalSystemSymlink(current))) {
        continue;
      }
      throw new Error(
        isLeaf
          ? "Savings ledger stateFilePath must not be a symlink"
          : "Savings ledger directory must not be a symlink",
      );
    }
    if (isLeaf) {
      if (!stat.isFile()) {
        throw new Error("Savings ledger stateFilePath must be a regular file");
      }
    } else if (!stat.isDirectory()) {
      throw new Error("Savings ledger parent path must be a directory");
    }
  }
}

/**
 * Moves a corrupt or invalid regular ledger file aside so subsequent valid
 * writes never silently destroy forensic evidence of disk corruption.
 */
export async function quarantineCorruptLedgerFile(
  targetPath: string,
  nowMs: number,
): Promise<string | undefined> {
  try {
    await assertSafeLedgerPaths(targetPath);
    const stat = await lstat(targetPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return undefined;
    }
    const safeStamp = Math.max(0, Math.trunc(nowMs));
    const quarantineName = `.${path.basename(targetPath)}.corrupt.${String(safeStamp)}.${randomUUID().slice(0, 8)}.bak`;
    const quarantinePath = path.join(path.dirname(targetPath), quarantineName);
    try {
      await lstat(quarantinePath);
      return undefined;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        return undefined;
      }
    }
    await rename(targetPath, quarantinePath);
    return quarantineName;
  } catch {
    return undefined;
  }
}

/** Reports whether an error from setDefaultReferenceModel is a client validation error. */
export function isUnknownReferenceModelError(error: unknown): boolean {
  const msg = errorMessage(error);
  return (
    msg.includes("Unknown reference cloud pricing model") ||
    msg.includes("Invalid reference cloud model")
  );
}
