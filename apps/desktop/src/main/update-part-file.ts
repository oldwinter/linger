import { createHash, timingSafeEqual, type Hash } from "node:crypto";
import { constants as fsConstants, type RmOptions, type Stats } from "node:fs";
import { lstat, open, realpath, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";

import { redactDiagnostics } from "./diagnostics-redaction.js";
import type { UpdateFailureCode } from "./update-error.js";

export class UpdateError extends Error {
  readonly status?: number;
  readonly failureCode?: UpdateFailureCode;

  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly status?: number;
      readonly failureCode?: UpdateFailureCode;
    },
  ) {
    super(message, options);
    this.status = options?.status;
    this.failureCode = options?.failureCode;
  }
}

export class UpdateVerificationError extends UpdateError {}

export class DownloadLimitError extends UpdateError {}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_TIMER_MS = 2_147_483_647;

// Single-pass URL-preserving redactor for local filesystem paths:
// - Keeps sanitized network URLs (`https://`, `http://`, `ws://`, `wss://`,
//   `socks*://`) intact so error host/endpoint summaries remain readable after
//   `redactDiagnostics` has scrubbed credentials and query secrets.
// - Redacts `file://` URLs, UNC paths (`\\server\share\...`, `\\?\...`),
//   Windows drive paths (`[A-Za-z]:\...` and `[A-Za-z]:/...`), and general
//   POSIX absolute paths (`/root/...`, `/usr/...`, `/srv/...`, `/run/...`,
//   `/mnt/...`, `/workspace/...`, `/Users/...`, etc.) — including unquoted
//   paths containing spaces in directory or file names — without touching HTTP
//   versions (`HTTP/1.1`), counts (`1/2`), MIME types, or trailing error prose.
const SAFE_NETWORK_URL_PART = String.raw`(?:https?|wss?|socks5h?|socks4a?):\/\/[^\s'"\x60,;()[\]{}]+`;
const QUOTED_FILE_URL_PART = String.raw`(?:'file:\/\/[^'\r\n]+'|"file:\/\/[^"\r\n]+")`;
const QUOTED_UNC_PATH_PART = String.raw`(?:'\\\\[^\s'"\\/]+\\[^\s'"\\/]+(?:\\[^'\r\n]*)?'|"\\\\[^\s'"\\/]+\\[^\s'"\\/]+(?:\\[^"\r\n]*)?")`;
const QUOTED_WIN_PATH_PART = String.raw`(?:'[A-Za-z]:[\\/][^'\r\n]+'|"[A-Za-z]:[\\/][^"\r\n]+")`;
const QUOTED_POSIX_PATH_PART = String.raw`(?:'\/(?!\/)[A-Za-z0-9._-]+(?:\/[^'\r\n]+)+'|"\/(?!\/)[A-Za-z0-9._-]+(?:\/[^"\r\n]+)+")`;
const UNQUOTED_FILE_URL_ANCHOR_PART = String.raw`\bfile:\/\/`;
const UNQUOTED_UNC_ANCHOR_PART = String.raw`(?<![A-Za-z0-9\\])\\\\[^\s'"\x60,;()[\]{}\\/]+\\`;
const UNQUOTED_WIN_ANCHOR_PART = String.raw`(?<![A-Za-z0-9_])[A-Za-z]:[\\/]`;
const UNQUOTED_POSIX_ANCHOR_PART = String.raw`(?<![A-Za-z0-9/._\\-])\/(?!\/)[A-Za-z0-9._-]+\/`;

const UPDATE_ERROR_TOKEN_ANCHOR_RE = new RegExp(
  [
    `(?<url>${SAFE_NETWORK_URL_PART})`,
    `(?<qfile>${QUOTED_FILE_URL_PART})`,
    `(?<qunc>${QUOTED_UNC_PATH_PART})`,
    `(?<qwin>${QUOTED_WIN_PATH_PART})`,
    `(?<qposix>${QUOTED_POSIX_PATH_PART})`,
    `(?<ufile>${UNQUOTED_FILE_URL_ANCHOR_PART})`,
    `(?<uunc>${UNQUOTED_UNC_ANCHOR_PART})`,
    `(?<uwin>${UNQUOTED_WIN_ANCHOR_PART})`,
    `(?<uposix>${UNQUOTED_POSIX_ANCHOR_PART})`,
  ].join("|"),
  "gi",
);

const PATH_HARD_STOP_CHARS = new Set([
  "\r",
  "\n",
  "\t",
  "'",
  '"',
  "`",
  ",",
  ";",
  ":",
  "[",
  "]",
  "{",
  "}",
  "<",
  ">",
  "(",
  ")",
]);

const PATH_BOUNDARY_AFTER_SPACED_BASENAME = new Set([
  ":",
  ",",
  ";",
  "\r",
  "\n",
]);

const PATH_PROSE_STOP_WORDS = new Set([
  "and",
  "or",
  "to",
  "from",
  "in",
  "on",
  "at",
  "by",
  "via",
  "for",
  "with",
  "into",
  "onto",
  "is",
  "was",
  "are",
  "were",
  "not",
  "no",
  "such",
  "while",
  "during",
  "after",
  "before",
  "because",
  "due",
  "failed",
  "error",
  "returned",
  "timed",
  "exceeded",
  "cannot",
  "could",
  "permission",
  "denied",
  "invalid",
  "missing",
  "aborted",
  "refused",
  "blocked",
  "rejected",
  "forbidden",
  "unavailable",
  "interrupted",
  "opening",
  "reading",
  "writing",
  "renaming",
  "deleting",
  "open",
  "stat",
  "read",
  "write",
  "rename",
  "copy",
  "mount",
  "exec",
  "connect",
]);

const PATH_ERRNO_RE = /^E[A-Z0-9_]{2,}$/;
const PATH_EXTENSION_RE =
  /[^.\s/\\]\.[A-Za-z][A-Za-z0-9]{0,9}(?:\.[A-Za-z][A-Za-z0-9]{0,9})?$/;
const PATH_URL_OR_SCHEME_START_RE =
  /^(?:https?|wss?|socks5h?|socks4a?|file):\/\//i;
const PATH_DRIVE_START_RE = /^[A-Za-z]:[\\/]/;
const PATH_HTTP_VERSION_RE = /^HTTP\/\d/i;
const CJK_CHAR_RE = /[\u3400-\u9fff]/;
const MAX_SPACED_SEGMENT_WORDS = 6;
const MAX_SPACED_EXTENSIONLESS_WORDS = 3;

function isPathSeparator(ch: string, allowBackslash: boolean): boolean {
  return ch === "/" || (allowBackslash && ch === "\\");
}

function readUnquotedPathWord(
  text: string,
  start: number,
  allowBackslash: boolean,
  allowDriveColon: boolean,
): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || isPathSeparator(ch, allowBackslash)) break;
    if (
      ch === ":" &&
      allowDriveColon &&
      i === start + 1 &&
      /[A-Za-z]/.test(text[start]!)
    ) {
      i += 1;
      continue;
    }
    if (PATH_HARD_STOP_CHARS.has(ch)) {
      if (
        allowBackslash &&
        ch === "(" &&
        text.slice(i, i + 5).toLowerCase() === "(x86)"
      ) {
        i += 5;
        continue;
      }
      break;
    }
    i += 1;
  }
  return i;
}

function consumeUnquotedPathSegments(
  text: string,
  prefixEnd: number,
  allowBackslash: boolean,
  initialAllowDriveColon: boolean,
): number {
  let pos = prefixEnd;
  let allowDriveColon = initialAllowDriveColon;

  while (pos < text.length) {
    const wordEnd = readUnquotedPathWord(
      text,
      pos,
      allowBackslash,
      allowDriveColon,
    );
    if (wordEnd === pos) break;
    const firstWord = text.slice(pos, wordEnd);
    if (
      firstWord === "->" ||
      PATH_URL_OR_SCHEME_START_RE.test(text.slice(pos)) ||
      (!allowDriveColon && PATH_DRIVE_START_RE.test(text.slice(pos)))
    ) {
      break;
    }

    const segEnd = wordEnd;
    if (
      segEnd < text.length &&
      isPathSeparator(text[segEnd]!, allowBackslash)
    ) {
      pos = segEnd + 1;
      allowDriveColon = false;
      continue;
    }
    if (PATH_EXTENSION_RE.test(firstWord)) {
      pos = segEnd;
      break;
    }
    if (segEnd >= text.length || text[segEnd] !== " ") {
      pos = segEnd;
      break;
    }

    // Look ahead across spaces within this segment to consume space-containing
    // directory names (`My Cache/`, `Program Files\`, `team docs\`) or
    // space-containing filenames (`My Update.tar.zst`) without eating trailing
    // error prose or codes.
    let scan = segEnd;
    let candidateEnd = segEnd;
    let dirSepAt = -1;
    let extEnd = -1;
    let words = 0;
    let hasCjkWord = false;
    while (
      words < MAX_SPACED_SEGMENT_WORDS &&
      scan < text.length &&
      text[scan] === " "
    ) {
      const nextStart = scan + 1;
      if (nextStart >= text.length) break;
      const nextFirst = text[nextStart]!;
      if (nextFirst === " " || isPathSeparator(nextFirst, allowBackslash)) {
        break;
      }
      const tail = text.slice(nextStart);
      if (
        PATH_URL_OR_SCHEME_START_RE.test(tail) ||
        PATH_DRIVE_START_RE.test(tail) ||
        PATH_HTTP_VERSION_RE.test(tail)
      ) {
        break;
      }
      const nextEnd = readUnquotedPathWord(
        text,
        nextStart,
        allowBackslash,
        false,
      );
      if (nextEnd === nextStart) break;
      const nextWord = text.slice(nextStart, nextEnd);
      if (
        nextWord === "->" ||
        PATH_ERRNO_RE.test(nextWord) ||
        PATH_PROSE_STOP_WORDS.has(nextWord.toLowerCase())
      ) {
        break;
      }
      words += 1;
      candidateEnd = nextEnd;
      if (CJK_CHAR_RE.test(nextWord)) {
        hasCjkWord = true;
      }
      if (
        nextEnd < text.length &&
        isPathSeparator(text[nextEnd]!, allowBackslash)
      ) {
        dirSepAt = nextEnd;
        break;
      }
      if (PATH_EXTENSION_RE.test(nextWord)) {
        extEnd = nextEnd;
        break;
      }
      scan = nextEnd;
    }

    if (dirSepAt !== -1) {
      pos = dirSepAt + 1;
      allowDriveColon = false;
      continue;
    }
    if (extEnd !== -1) {
      pos = extEnd;
      break;
    }
    if (
      words > 0 &&
      words <= MAX_SPACED_EXTENSIONLESS_WORDS &&
      !hasCjkWord &&
      (candidateEnd === text.length ||
        PATH_BOUNDARY_AFTER_SPACED_BASENAME.has(text[candidateEnd]!))
    ) {
      pos = candidateEnd;
      break;
    }
    pos = segEnd;
    break;
  }

  // Trim a trailing sentence-ending period if followed by whitespace or EOF.
  if (
    pos > prefixEnd + 1 &&
    text[pos - 1] === "." &&
    text[pos - 2] !== "." &&
    !isPathSeparator(text[pos - 2]!, allowBackslash) &&
    (pos === text.length || /\s/.test(text[pos]!))
  ) {
    pos -= 1;
  }
  return pos;
}

/**
 * Redacts credentials, tokens, proxy auth URLs, and local filesystem paths
 * (`file://`, UNC, Windows drive-letter paths, and general POSIX absolute paths,
 * including unquoted paths with spaces) before surfacing update diagnostics to
 * logs, renderer IPC, or tray tooltips.
 */
export function sanitizeUpdateErrorText(text: string): string {
  const redacted = redactDiagnostics(text);
  const out: string[] = [];
  let cursor = 0;
  UPDATE_ERROR_TOKEN_ANCHOR_RE.lastIndex = 0;

  for (;;) {
    const match = UPDATE_ERROR_TOKEN_ANCHOR_RE.exec(redacted);
    if (!match) break;
    const start = match.index;
    if (start < cursor) {
      UPDATE_ERROR_TOKEN_ANCHOR_RE.lastIndex = cursor;
      continue;
    }
    out.push(redacted.slice(cursor, start));

    const groups = match.groups ?? {};
    const anchorEnd = start + match[0].length;

    if (groups.url !== undefined) {
      out.push(match[0]);
      cursor = anchorEnd;
      continue;
    }

    const quoted = groups.qfile ?? groups.qunc ?? groups.qwin ?? groups.qposix;
    if (quoted !== undefined) {
      const quote = quoted[0] ?? "'";
      out.push(`${quote}[REDACTED_PATH]${quote}`);
      cursor = anchorEnd;
      continue;
    }

    let consumedEnd = anchorEnd;
    if (groups.ufile !== undefined) {
      const rest = redacted.slice(anchorEnd);
      const winDriveMatch = /^\/?[A-Za-z]:[\\/]/.exec(rest);
      const posixRootMatch = /^\/[A-Za-z0-9._-]+\//.exec(rest);
      if (winDriveMatch) {
        consumedEnd = consumeUnquotedPathSegments(
          redacted,
          anchorEnd + winDriveMatch[0].length,
          true,
          false,
        );
      } else if (posixRootMatch) {
        consumedEnd = consumeUnquotedPathSegments(
          redacted,
          anchorEnd + posixRootMatch[0].length,
          false,
          false,
        );
      } else {
        consumedEnd = readUnquotedPathWord(redacted, anchorEnd, true, false);
      }
    } else if (groups.uunc !== undefined) {
      const isExtendedPrefix = match[0].startsWith("\\\\?\\");
      consumedEnd = consumeUnquotedPathSegments(
        redacted,
        anchorEnd,
        true,
        isExtendedPrefix,
      );
      if (consumedEnd === anchorEnd) {
        out.push(match[0]);
        cursor = anchorEnd;
        continue;
      }
    } else if (groups.uwin !== undefined) {
      consumedEnd = consumeUnquotedPathSegments(
        redacted,
        anchorEnd,
        true,
        false,
      );
      if (consumedEnd === anchorEnd) {
        out.push(match[0]);
        cursor = anchorEnd;
        continue;
      }
    } else if (groups.uposix !== undefined) {
      consumedEnd = consumeUnquotedPathSegments(
        redacted,
        anchorEnd,
        false,
        false,
      );
      if (consumedEnd === anchorEnd) {
        out.push(match[0]);
        cursor = anchorEnd;
        continue;
      }
    }

    out.push("[REDACTED_PATH]");
    cursor = consumedEnd;
    UPDATE_ERROR_TOKEN_ANCHOR_RE.lastIndex = cursor;
  }

  out.push(redacted.slice(cursor));
  return out.join("");
}

export interface DownloadDeadline {
  readonly signal: AbortSignal;
  readonly error: DownloadLimitError;
  check(): void;
  dispose(): void;
}

/**
 * Creates a wall-clock + injected-clock deadline guard that aborts in-flight
 * fetch requests and stream readers once `maxDurationMs` elapses, preventing
 * slow-drip 1-byte streams from bypassing the overall download duration cap.
 */
export function createDownloadDeadline(options: {
  readonly deadlineAt: number;
  readonly maxDurationMs: number;
  readonly now: () => number;
  readonly label: string;
}): DownloadDeadline {
  const { deadlineAt, maxDurationMs, now, label } = options;
  const error = new DownloadLimitError(
    `${label} exceeded max duration (${maxDurationMs}ms)`,
  );
  const remainingMs = deadlineAt - now();
  if (remainingMs <= 0) {
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => {
      controller.abort(error);
    },
    Math.min(remainingMs, MAX_TIMER_MS),
  );
  timer.unref?.();

  return {
    signal: controller.signal,
    error,
    check() {
      if (controller.signal.aborted || now() >= deadlineAt) {
        if (!controller.signal.aborted) {
          controller.abort(error);
        }
        throw error;
      }
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}

export interface SafePartOptions {
  readonly platform?: NodeJS.Platform;
  readonly expectedUid?: number;
  readonly rmOptions?: RmOptions;
  readonly signal?: AbortSignal;
}

export interface ExpectedDownloadIntegrity {
  readonly size: number;
  readonly sha256: string;
}

export interface VerifyPartAndPromoteOptions extends SafePartOptions {
  /**
   * Optional test-only hook invoked right after `.part` integrity verification
   * succeeds and right before `rename`, allowing tests to verify swap-attack
   * detection deterministically on both POSIX and Windows semantics.
   */
  readonly beforeRename?: () => Promise<void>;
}

function effectivePlatform(options?: SafePartOptions): NodeJS.Platform {
  return options?.platform ?? process.platform;
}

function effectiveExpectedUid(options?: SafePartOptions): number | undefined {
  if (effectivePlatform(options) === "win32") return undefined;
  return options?.expectedUid ?? process.getuid?.();
}

function readOnlyNoFollowFlags(platform: NodeJS.Platform): number {
  const noFollow = platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  return fsConstants.O_RDONLY | noFollow;
}

function writeExclusiveNoFollowFlags(platform: NodeJS.Platform): number {
  const noFollow = platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  return (
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow
  );
}

function readWriteAppendNoFollowFlags(platform: NodeJS.Platform): number {
  const noFollow = platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  return fsConstants.O_RDWR | fsConstants.O_APPEND | noFollow;
}

function normalizePathForCompare(p: string, isWin: boolean): string {
  const resolved = path.normalize(p);
  return isWin ? resolved.toLowerCase() : resolved;
}

function assertPosixOwnerAndMode(
  info: Stats,
  expectedUid: number | undefined,
): void {
  if (expectedUid !== undefined && info.uid !== expectedUid) {
    throw new UpdateVerificationError(
      "Update partial file is not owned by the current user",
    );
  }
  if ((info.mode & 0o077) !== 0) {
    throw new UpdateVerificationError(
      "Update partial file has unsafe permissions",
    );
  }
}

async function verifyOpenedFileHandle(
  handle: FileHandle,
  filePath: string,
  options?: SafePartOptions,
): Promise<Stats> {
  const platform = effectivePlatform(options);
  const isWin = platform === "win32";
  const fdInfo = await handle.stat();
  if (!fdInfo.isFile()) {
    throw new UpdateVerificationError(
      "Update partial file is not a regular file",
    );
  }
  if (!isWin) {
    assertPosixOwnerAndMode(fdInfo, effectiveExpectedUid(options));
    return fdInfo;
  }

  // On Windows O_NOFOLLOW is 0: combine handle-level fstat() with lstat()
  // symlink/reparse rejection, (dev, ino, size) identity equality, and
  // canonical directory realpath verification.
  const pathInfo = await lstat(filePath).catch(() => undefined);
  if (!pathInfo || pathInfo.isSymbolicLink() || !pathInfo.isFile()) {
    throw new UpdateVerificationError(
      "Update partial file is not a regular file",
    );
  }
  if (
    fdInfo.dev !== pathInfo.dev ||
    fdInfo.ino !== pathInfo.ino ||
    fdInfo.size !== pathInfo.size
  ) {
    throw new UpdateVerificationError(
      "Update partial file identity changed during open",
    );
  }
  const [canonicalDir, canonicalFile] = await Promise.all([
    realpath(path.dirname(filePath)).catch(() => undefined),
    realpath(filePath).catch(() => undefined),
  ]);
  if (!canonicalDir || !canonicalFile) {
    throw new UpdateVerificationError(
      "Update partial file path could not be canonicalized",
    );
  }
  if (
    normalizePathForCompare(path.dirname(canonicalFile), true) !==
      normalizePathForCompare(canonicalDir, true) ||
    normalizePathForCompare(path.basename(canonicalFile), true) !==
      normalizePathForCompare(path.basename(filePath), true)
  ) {
    throw new UpdateVerificationError(
      "Update partial file resolved outside expected cache directory",
    );
  }
  return fdInfo;
}

function sha256HexEquals(actualHex: string, expectedHex: string): boolean {
  if (!SHA256_HEX_RE.test(actualHex) || !SHA256_HEX_RE.test(expectedHex)) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(actualHex, "hex"),
    Buffer.from(expectedHex, "hex"),
  );
}

async function hashOpenHandleExact(
  handle: FileHandle,
  expectedLength: number,
  signal?: AbortSignal,
): Promise<Hash | undefined> {
  const hash = createHash("sha256");
  let total = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > expectedLength) return undefined;
    hash.update(buffer.subarray(0, bytesRead));
  }
  return total === expectedLength ? hash : undefined;
}

/**
 * Safely deletes a regular, owned file without ever following or removing a
 * symlink or directory.
 */
export async function removeRegularFileIfSafe(
  filePath: string,
  options?: SafePartOptions,
): Promise<void> {
  const info = await lstat(filePath).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return undefined;
    throw error;
  });
  if (!info || info.isSymbolicLink() || !info.isFile()) return;
  const platform = effectivePlatform(options);
  if (platform !== "win32") {
    const expectedUid = effectiveExpectedUid(options);
    if (expectedUid !== undefined && info.uid !== expectedUid) return;
  }
  await rm(filePath, { force: true, ...options?.rmOptions });
}

/**
 * Reads an existing `.part` file size safely via `O_NOFOLLOW` (POSIX) or
 * handle-identity + canonical-path checks (Windows). Rejects symlinks,
 * non-regular files, and unsafe POSIX ownership/permissions.
 */
export async function peekSafePartSize(
  partPath: string,
  maxSize: number,
  options?: SafePartOptions,
): Promise<number> {
  const platform = effectivePlatform(options);
  if (platform === "win32") {
    const linkInfo = await lstat(partPath).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return undefined;
      throw error;
    });
    if (!linkInfo) return 0;
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
  }
  let handle: FileHandle;
  try {
    handle = await open(partPath, readOnlyNoFollowFlags(platform));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return 0;
    if (code === "ELOOP" || code === "EISDIR") {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
    throw error;
  }
  try {
    const fdInfo = await verifyOpenedFileHandle(handle, partPath, options);
    if (fdInfo.size <= 0 || fdInfo.size > maxSize) return 0;
    return fdInfo.size;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Creates a brand-new `.part` file with `O_CREAT | O_EXCL` (+ `O_NOFOLLOW` on
 * POSIX), rejecting any symlink, directory, or foreign-owned file at `partPath`.
 */
export async function openFreshPartSafe(
  partPath: string,
  options?: SafePartOptions,
): Promise<FileHandle> {
  const platform = effectivePlatform(options);
  const existing = await lstat(partPath).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
    if (platform !== "win32") {
      assertPosixOwnerAndMode(existing, effectiveExpectedUid(options));
    }
    await rm(partPath, { force: true, ...options?.rmOptions });
  }
  let handle: FileHandle;
  try {
    handle = await open(partPath, writeExclusiveNoFollowFlags(platform), 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP" || code === "EISDIR" || code === "EEXIST") {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
    throw error;
  }
  try {
    await verifyOpenedFileHandle(handle, partPath, options);
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Atomically opens an existing `.part` file for read+append without following
 * symlinks, verifies handle identity/ownership/permissions, hashes `[0, offset)`
 * directly from that same open handle, and returns the open handle + seeded hash.
 * Returns `undefined` if the file disappeared or its size drifted from `offset`.
 */
export async function openResumablePartAndSeedHashSafe(
  partPath: string,
  expectedOffset: number,
  options?: SafePartOptions,
): Promise<{ readonly handle: FileHandle; readonly hash: Hash } | undefined> {
  const platform = effectivePlatform(options);
  if (platform === "win32") {
    const linkInfo = await lstat(partPath).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return undefined;
      throw error;
    });
    if (!linkInfo) return undefined;
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
  }
  let handle: FileHandle;
  try {
    handle = await open(
      partPath,
      readWriteAppendNoFollowFlags(platform),
      0o600,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP" || code === "EISDIR") {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
    throw error;
  }
  let keepOpen = false;
  try {
    const fdInfo = await verifyOpenedFileHandle(handle, partPath, options);
    if (fdInfo.size !== expectedOffset) return undefined;
    const hash = await hashOpenHandleExact(
      handle,
      expectedOffset,
      options?.signal,
    );
    if (!hash) return undefined;
    const afterInfo = await verifyOpenedFileHandle(handle, partPath, options);
    if (
      afterInfo.dev !== fdInfo.dev ||
      afterInfo.ino !== fdInfo.ino ||
      afterInfo.size !== expectedOffset
    ) {
      return undefined;
    }
    keepOpen = true;
    return { handle, hash };
  } finally {
    if (!keepOpen) {
      await handle.close().catch(() => undefined);
    }
  }
}

/**
 * Verifies the full on-disk SHA-256 and handle integrity of `partPath`, then
 * promotes it to `targetPath` without a post-verification swap window:
 * - POSIX: keeps the verified `FileHandle` open across `rename` and confirms
 *   `lstat(targetPath)` matches the open handle's `(dev, ino, size)` before
 *   closing it; unlinks `targetPath` and throws `UpdateVerificationError` if swapped.
 * - Windows: closes before `renameRetrying`, then immediately re-opens
 *   `targetPath` with canonical-dir/identity validation and re-verifies the full
 *   SHA-256; removes `targetPath` and throws `UpdateVerificationError` on mismatch.
 */
export async function verifyPartAndPromoteSafe(
  partPath: string,
  targetPath: string,
  expected: ExpectedDownloadIntegrity,
  options?: VerifyPartAndPromoteOptions,
): Promise<void> {
  const platform = effectivePlatform(options);
  const isWin = platform === "win32";
  if (isWin) {
    const linkInfo = await lstat(partPath).catch(() => undefined);
    if (!linkInfo || linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
  }
  let verifiedHandle: FileHandle | undefined;
  try {
    verifiedHandle = await open(partPath, readOnlyNoFollowFlags(platform));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP" || code === "EISDIR") {
      throw new UpdateVerificationError(
        "Update partial file is not a regular file",
      );
    }
    throw new UpdateVerificationError(
      "Update package could not be verified on disk",
    );
  }

  let closedEarly = false;
  try {
    const fdInfo = await verifyOpenedFileHandle(
      verifiedHandle,
      partPath,
      options,
    );
    if (fdInfo.size !== expected.size) {
      throw new UpdateVerificationError(
        "Update package does not match its checksum",
      );
    }
    const hash = await hashOpenHandleExact(
      verifiedHandle,
      expected.size,
      options?.signal,
    );
    if (!hash || !sha256HexEquals(hash.digest("hex"), expected.sha256)) {
      throw new UpdateVerificationError(
        "Update package does not match its checksum",
      );
    }
    const afterVerifyInfo = await verifyOpenedFileHandle(
      verifiedHandle,
      partPath,
      options,
    );
    if (
      afterVerifyInfo.dev !== fdInfo.dev ||
      afterVerifyInfo.ino !== fdInfo.ino ||
      afterVerifyInfo.size !== expected.size
    ) {
      throw new UpdateVerificationError(
        "Update package does not match its checksum",
      );
    }

    if (!isWin) {
      if (options?.beforeRename) {
        await options.beforeRename();
      }
      // POSIX: keep `verifiedHandle` open across rename so the verified inode
      // cannot be reused or swapped undetected.
      await removeRegularFileIfSafe(targetPath, options).catch(() => undefined);
      await renameRetrying(partPath, targetPath, {
        platform,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const targetInfo = await lstat(targetPath).catch(() => undefined);
      const openInfo = await verifiedHandle.stat();
      if (
        !targetInfo ||
        targetInfo.isSymbolicLink() ||
        !targetInfo.isFile() ||
        targetInfo.dev !== openInfo.dev ||
        targetInfo.ino !== openInfo.ino ||
        targetInfo.size !== expected.size
      ) {
        if (targetInfo && !targetInfo.isDirectory()) {
          await rm(targetPath, { force: true, ...options?.rmOptions }).catch(
            () => undefined,
          );
        }
        throw new UpdateVerificationError(
          "Update package was modified during promotion",
        );
      }
      return;
    }

    // Windows: close handle before rename, then re-open targetPath safely and
    // verify full on-disk SHA-256 + canonical path before returning.
    await verifiedHandle.close();
    closedEarly = true;
    if (options?.beforeRename) {
      await options.beforeRename();
    }
    await removeRegularFileIfSafe(targetPath, options).catch(() => undefined);
    await renameRetrying(partPath, targetPath, {
      platform,
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    let promotedHandle: FileHandle | undefined;
    try {
      const targetLink = await lstat(targetPath).catch(() => undefined);
      if (!targetLink || targetLink.isSymbolicLink() || !targetLink.isFile()) {
        throw new UpdateVerificationError(
          "Update package was modified during promotion",
        );
      }
      promotedHandle = await open(targetPath, readOnlyNoFollowFlags(platform));
      const promotedInfo = await verifyOpenedFileHandle(
        promotedHandle,
        targetPath,
        options,
      );
      if (promotedInfo.size !== expected.size) {
        throw new UpdateVerificationError(
          "Update package was modified during promotion",
        );
      }
      const promotedHash = await hashOpenHandleExact(
        promotedHandle,
        expected.size,
        options?.signal,
      );
      if (
        !promotedHash ||
        !sha256HexEquals(promotedHash.digest("hex"), expected.sha256)
      ) {
        throw new UpdateVerificationError(
          "Update package was modified during promotion",
        );
      }
    } catch (verifyError) {
      if (promotedHandle) {
        await promotedHandle.close().catch(() => undefined);
        promotedHandle = undefined;
      }
      const swappedInfo = await lstat(targetPath).catch(() => undefined);
      if (swappedInfo && !swappedInfo.isDirectory()) {
        await rm(targetPath, { force: true, ...options?.rmOptions }).catch(
          () => undefined,
        );
      }
      if (verifyError instanceof UpdateVerificationError) {
        throw verifyError;
      }
      throw new UpdateVerificationError(
        "Update package was modified during promotion",
      );
    } finally {
      if (promotedHandle) {
        await promotedHandle.close().catch(() => undefined);
      }
    }
  } finally {
    if (!closedEarly) {
      await verifiedHandle.close().catch(() => undefined);
    }
  }
}

/**
 * Checks whether an existing `.part` file already has the exact expected size
 * and SHA-256 and promotes it safely to `targetPath`. Removes corrupt regular
 * `.part` files and returns `false` so the caller can download fresh.
 */
export async function tryPromoteCompletePartSafe(
  partPath: string,
  targetPath: string,
  expected: ExpectedDownloadIntegrity,
  options?: SafePartOptions,
): Promise<boolean> {
  const existingSize = await peekSafePartSize(partPath, expected.size, options);
  if (existingSize !== expected.size) {
    return false;
  }
  try {
    await verifyPartAndPromoteSafe(partPath, targetPath, expected, options);
    return true;
  } catch (error) {
    if (error instanceof UpdateVerificationError) {
      // Only remove if it's a regular owned file (never swallow symlink attacks).
      const info = await lstat(partPath).catch(() => undefined);
      if (info?.isSymbolicLink()) {
        throw error;
      }
      await removeRegularFileIfSafe(partPath, options).catch(() => undefined);
      return false;
    }
    throw error;
  }
}
