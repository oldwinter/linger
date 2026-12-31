import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs, {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  read,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type {
  DesktopWorktreeOpenApp,
  DesktopWorktreeOpenRequest,
  DesktopWorktreeOpenResult,
} from "../../shared/api.js";
import {
  buildHardenedGitSubprocessEnv,
  createGitHardeningSession,
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  hasBrokenGitDirFile,
  runHardenedGitWithStderr,
  unsafeGitConfigError,
  verifyConfinedWorktreeMainRoot,
  type GitHardeningSession,
  type HardenedGitStderrResult,
} from "../companion/git-hardening.js";
import {
  validateBigIntFileSize,
  validateOpenedRegularFileIdentity,
  validatePreOpenRegularFileIdentity,
} from "../companion/workspace-path-guard.js";
import {
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  inspectWorkspaceGit,
  isDisallowedAutoWorkspaceRoot,
  isSensitiveFilePath,
  listWorkspaceTree,
  MAX_FILE_READ_BYTES,
  MIN_FILE_READ_BYTES,
  normalizeWorkspaceRelPath,
  resolveConfinedTarget,
  tryNativeRealpathSync,
  type ResolvedWorkspaceRoot,
} from "../companion/workspace-inspector.js";
import {
  isAbsolutePlatformPath,
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { normalizeWorkspacePath } from "../workspace-grants.js";
import {
  planWindowsAppLaunch,
  type WindowsFileProbeResult,
} from "./windows-app-launcher.js";
import type {
  HerdrCoreWorktreePort,
  WorktreeCreateInput,
  WorktreeFileResponse,
  WorktreeInfo,
  WorktreeLineRange,
  WorktreePRInfo,
  WorktreePruneResult,
  WorktreeRemoveInput,
  WorktreeServiceError,
  WorktreeServiceResult,
  WorktreeStatusResponse,
  WorktreeTreeResponse,
} from "./worktree-types.js";

export { hardenedGitEnv, hardenedGitPrefixArgs };

export type {
  HerdrCoreWorktreePort,
  WorktreeCreateInput,
  WorktreeFileChange,
  WorktreeFileResponse,
  WorktreeInfo,
  WorktreePRInfo,
  WorktreePruneResult,
  WorktreeRemoveInput,
  WorktreeServiceError,
  WorktreeServiceResult,
  WorktreeStatusResponse,
  WorktreeTreeEntry,
  WorktreeTreeResponse,
} from "./worktree-types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_BRANCH_PREFIX = "linger/";
const GIT_HEAD_REF_RE = /^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/u;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 1024 * 1024;
const PR_TIMEOUT_MS = 3_000;
const LAUNCH_TIMEOUT_MS = 8_000;
const LEDGER_FILE_NAME = "worktrees.json";
const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
const MAX_METADATA_ENTRIES = 32;
const MAX_METADATA_KEY_LEN = 64;
const MAX_METADATA_VALUE_LEN = 512;
const BINARY_SNIFF_BYTES = 8 * 1024;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/u;

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const BLOCKED_BUNDLE_EXTENSIONS = [
  ".app",
  ".pkg",
  ".mpkg",
  ".workflow",
  ".action",
  ".scptd",
  ".prefpane",
] as const;

const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".go": "go",
  ".rs": "rust",
  ".py": "python",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".md": "markdown",
  ".mdx": "markdown",
  ".sh": "shell",
  ".bash": "shell",
  ".zsh": "shell",
  ".sql": "sql",
  ".css": "css",
  ".scss": "css",
  ".html": "html",
  ".xml": "xml",
  ".swift": "swift",
  ".kt": "kotlin",
  ".java": "java",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".dockerfile": "dockerfile",
};

const ALLOWED_OPEN_APPS: ReadonlySet<string> = new Set<DesktopWorktreeOpenApp>([
  "vscode",
  "cursor",
  "finder",
]);

function isNetworkOrDevicePath(rawPath: string): boolean {
  return rawPath.startsWith("\\\\") || rawPath.startsWith("//");
}

function isBlockedWorktreeRoot(rawPath: string): boolean {
  return (
    isNetworkOrDevicePath(rawPath) || isDisallowedAutoWorkspaceRoot(rawPath)
  );
}

function isSafeLocalAbsolutePath(
  rawPath: string,
  platform: NodeJS.Platform,
): boolean {
  if (!rawPath || CONTROL_CHAR_PATTERN.test(rawPath)) {
    return false;
  }
  if (isNetworkOrDevicePath(rawPath) || hasWindowsAdsPath(rawPath, platform)) {
    return false;
  }
  return isAbsolutePlatformPath(rawPath, platform);
}

function hasBlockedBundleExtension(targetPath: string): boolean {
  const lower = targetPath.replace(/[\\/]+$/u, "").toLowerCase();
  return BLOCKED_BUNDLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function inferLanguage(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "makefile") return "makefile";
  const ext = path.extname(lower);
  return LANGUAGE_BY_EXT[ext] ?? "text";
}

function sanitizeMetadata(
  raw: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= MAX_METADATA_ENTRIES) break;
    const key = k.trim();
    if (
      !key ||
      key.length > MAX_METADATA_KEY_LEN ||
      FORBIDDEN_OBJECT_KEYS.has(key) ||
      CONTROL_CHAR_PATTERN.test(key) ||
      typeof v !== "string"
    ) {
      continue;
    }
    out[key] = v.slice(0, MAX_METADATA_VALUE_LEN);
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/**
 * Resolves the canonical path for a directory that may not yet exist by
 * walking up to its nearest existing ancestor, resolving symlinks on that
 * ancestor via `realpathSync`, and re-attaching the remaining segments.
 * Prevents symlink + nonexistent-child escapes before `mkdirSync`.
 */
function resolveProjectedCanonicalPath(
  candidatePath: string,
  platform: NodeJS.Platform,
): string | null {
  const resolved = path.resolve(candidatePath);
  const trailingSegments: string[] = [];
  let cursor = resolved;

  for (let depth = 0; depth < 128; depth += 1) {
    try {
      const ancestorReal = normalizePlatformPath(
        realpathSync.native(cursor),
        platform,
      );
      if (trailingSegments.length === 0) {
        return ancestorReal;
      }
      const pathApi = platform === "win32" ? path.win32 : path.posix;
      return normalizePlatformPath(
        pathApi.join(ancestorReal, ...trailingSegments.reverse()),
        platform,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return null;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return null;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
  return null;
}

function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || CONTROL_CHAR_PATTERN.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

interface PorcelainWorktree {
  readonly path: string;
  readonly headSha: string;
  readonly branch: string;
  readonly bare: boolean;
  readonly isMain: boolean;
}

interface LedgerState {
  version: number;
  entries: Record<string, WorktreeInfo>;
}

export interface WorktreeRunAppCommandOptions {
  readonly windowsVerbatimArguments?: boolean;
}

export interface HerdrCoreWorktreeFs {
  readonly realpathSync?: (filePath: string) => string;
  readonly statSync?: (filePath: string) => {
    readonly isDirectory: () => boolean;
    readonly isFile: () => boolean;
  };
}

export interface HerdrCoreWorktreeServiceOptions {
  readonly stateDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fs?: HerdrCoreWorktreeFs;
  readonly openPath?: (directoryPath: string) => Promise<string>;
  readonly openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly runAppCommand?: (
    command: string,
    args: readonly string[],
    options?: WorktreeRunAppCommandOptions,
  ) => Promise<void>;
  readonly detectPr?: (dirReal: string) => Promise<WorktreePRInfo | null>;
  readonly getAllowedOpenRoots?: () => Promise<readonly string[]>;
  readonly now?: () => Date;
}

function countPorcelainV2DirtyEntries(stdout: string): number {
  let count = 0;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    if (!line || line.startsWith("# ")) continue;
    count += 1;
  }
  return count;
}

function blockedError(message: string): WorktreeServiceError {
  return { ok: false, status: 403, code: "SENSITIVE_FILE_BLOCKED", message };
}

function gitFailedError(message: string): WorktreeServiceError {
  return { ok: false, status: 500, code: "GIT_FAILED", message };
}

function sameCanonicalPath(
  a: string,
  b: string,
  platform: NodeJS.Platform,
): boolean {
  const left = normalizePlatformPath(a, platform);
  const right = normalizePlatformPath(b, platform);
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function worktreeIdForPath(
  realPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = platform === "win32" ? realPath.toLowerCase() : realPath;
  const digest = createHash("sha256")
    .update(normalized, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `wt_${digest}`;
}

export function sanitizeWorktreeSlug(raw: string | undefined): string {
  const lowered = (raw ?? "").trim().toLowerCase();
  let out = "";
  let lastDash = false;
  for (const ch of lowered) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      out += ch;
      lastDash = false;
    } else if (!lastDash && out.length > 0) {
      out += "-";
      lastDash = true;
    }
    if (out.length >= 48) break;
  }
  return out.replace(/^-+|-+$/gu, "");
}

function sanitizeShortTaskId(taskId: string | undefined): string {
  const trimmed = (taskId ?? "")
    .trim()
    .replace(/^workitem_/u, "")
    .replace(/^task_/u, "")
    .toLowerCase();
  let out = "";
  for (const ch of trimmed) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      out += ch;
      if (out.length === 8) break;
    }
  }
  return out;
}

export function buildWorktreeBranchName(
  taskId?: string,
  slug?: string,
): string {
  const shortId = sanitizeShortTaskId(taskId) || randomBytes(4).toString("hex");
  const cleanSlug = sanitizeWorktreeSlug(slug);
  return cleanSlug
    ? `${DEFAULT_BRANCH_PREFIX}${shortId}-${cleanSlug}`
    : `${DEFAULT_BRANCH_PREFIX}${shortId}`;
}

function validateGitRefCore(
  value: string,
  code: string,
  label: string,
): WorktreeServiceError | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) {
    return {
      ok: false,
      status: 400,
      code,
      message: `${label} must be non-empty without surrounding whitespace.`,
    };
  }
  if (trimmed.length > 128) {
    return {
      ok: false,
      status: 400,
      code,
      message: `${label} exceeds maximum length of 128 characters.`,
    };
  }
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".")
  ) {
    return {
      ok: false,
      status: 400,
      code,
      message: `${label} contains a disallowed leading or trailing character.`,
    };
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    trimmed === "@"
  ) {
    return {
      ok: false,
      status: 400,
      code,
      message: `${label} contains a disallowed Git ref sequence.`,
    };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\\s]/u.test(trimmed)) {
    return {
      ok: false,
      status: 400,
      code,
      message: `${label} contains disallowed Git ref characters.`,
    };
  }
  for (const seg of trimmed.split("/")) {
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.startsWith(".") ||
      seg.endsWith(".lock")
    ) {
      return {
        ok: false,
        status: 400,
        code,
        message: `${label} contains an invalid path component.`,
      };
    }
  }
  return null;
}

export function validateWorktreeBranchName(
  branch: string,
): WorktreeServiceError | null {
  const err = validateGitRefCore(branch, "INVALID_BRANCH", "branch");
  if (err) return err;
  if (branch.toUpperCase() === "HEAD") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_BRANCH",
      message: "branch name cannot be HEAD.",
    };
  }
  return null;
}

export function validateWorktreeRefName(
  ref: string,
): WorktreeServiceError | null {
  return validateGitRefCore(ref, "INVALID_REF", "base_ref");
}

function parseWorktreeListPorcelain(stdout: string): PorcelainWorktree[] {
  const entries: PorcelainWorktree[] = [];
  let current: {
    path: string;
    headSha: string;
    branch: string;
    bare: boolean;
  } | null = null;

  const flush = (): void => {
    if (!current || !current.path) return;
    entries.push({
      path: current.path,
      headSha: current.headSha,
      branch: current.branch,
      bare: current.bare,
      isMain: entries.length === 0,
    });
    current = null;
  };

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      const wtPath = tryNativeRealpathSync(
        line.slice("worktree ".length).trim(),
      );
      current = { path: wtPath, headSha: "", branch: "", bare: false };
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.headSha = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .trim()
        .replace(/^refs\/heads\//u, "");
    } else if (line === "bare") {
      current.bare = true;
    }
  }
  flush();
  return entries;
}

async function defaultDetectPr(
  dirReal: string,
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  probeSession?: GitHardeningSession,
): Promise<WorktreePRInfo | null> {
  const hardened = await buildHardenedGitSubprocessEnv(dirReal, {
    platform,
    env,
    probeSession,
  });
  if (!hardened.ok) return null;
  try {
    const { stdout } = await execFileAsync(
      "gh",
      [
        "pr",
        "view",
        "--json",
        "number,title,url,state,headRefName,baseRefName,isDraft",
      ],
      {
        cwd: dirReal,
        timeout: PR_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...hardened.env,
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
        },
      },
    );
    const parsed = JSON.parse(stdout) as {
      readonly number?: unknown;
      readonly title?: unknown;
      readonly url?: unknown;
      readonly state?: unknown;
      readonly headRefName?: unknown;
      readonly baseRefName?: unknown;
      readonly isDraft?: unknown;
    };
    if (
      typeof parsed.number !== "number" ||
      parsed.number <= 0 ||
      !isSafeHttpUrl(parsed.url)
    ) {
      return null;
    }
    return {
      number: parsed.number,
      title: typeof parsed.title === "string" ? parsed.title : "",
      url: parsed.url,
      state: typeof parsed.state === "string" ? parsed.state : "OPEN",
      ...(typeof parsed.headRefName === "string" && parsed.headRefName
        ? { head_ref_name: parsed.headRefName }
        : {}),
      ...(typeof parsed.baseRefName === "string" && parsed.baseRefName
        ? { base_ref_name: parsed.baseRefName }
        : {}),
      is_draft: Boolean(parsed.isDraft),
    };
  } catch {
    return null;
  }
}

export async function spawnDetachedWindowsExe(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  spawnFn?: typeof spawn,
): Promise<void> {
  // detached: true sets DETACHED_PROCESS so console shims do not allocate a
  // console window, while omitting windowsHide avoids forcing SW_HIDE onto
  // the GUI editor's initial ShowWindow call.
  const spawnProcess = spawnFn ?? spawn;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawnProcess(command, [...args], {
      detached: true,
      stdio: "ignore",
      shell: false,
      env,
    });
    const cleanup = (): void => {
      child.off("error", onError);
      child.off("spawn", onSpawn);
    };
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onSpawn = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.unref();
      resolve();
    };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

async function defaultRunAppCommand(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
  options?: WorktreeRunAppCommandOptions,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const effectiveEnv: NodeJS.ProcessEnv = env ? { ...env } : process.env;
  // Direct Windows GUI executables (Code.exe / Cursor.exe) stay open until the
  // user closes the editor, so spawn them detached instead of waiting for exit
  // under LAUNCH_TIMEOUT_MS (which would terminate the freshly opened window).
  if (
    platform === "win32" &&
    !options?.windowsVerbatimArguments &&
    command.toLowerCase().endsWith(".exe")
  ) {
    await spawnDetachedWindowsExe(command, args, effectiveEnv);
    return;
  }
  await execFileAsync(command, [...args], {
    timeout: LAUNCH_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    env: effectiveEnv,
    shell: false,
    ...(options?.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
    windowsHide: true,
  });
}

function isCommandMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatAppLaunchFailureDetail(error: unknown): string {
  const stderr =
    typeof error === "object" &&
    error !== null &&
    "stderr" in error &&
    typeof error.stderr === "string"
      ? error.stderr.trim()
      : "";
  const raw = stderr || errorMessage(error).trim();
  const singleLine = raw.replace(/\s+/gu, " ").trim();
  if (!singleLine) return "";
  return singleLine.length > 240
    ? `${singleLine.slice(0, 237)}...`
    : singleLine;
}

const readChunk = promisify(read);
const readAborted = {
  ok: false,
  status: 408,
  code: "READ_ABORTED",
  message: "The file read was canceled or timed out.",
} as const;

// Own the already verified descriptor. Scan for LF in bytes (never part of
// a UTF-8 continuation), then decode the complete requested slice exactly once.
async function readLineRange(
  fd: number,
  file: Pick<
    WorktreeFileResponse,
    "worktree_path" | "path" | "name" | "size_bytes"
  >,
  maxBytes: number,
  { startLine, lineCount }: WorktreeLineRange,
  signal?: AbortSignal,
): Promise<WorktreeServiceResult<WorktreeFileResponse>> {
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const slice = Buffer.allocUnsafe(maxBytes);
    let position = 0;
    let skip = startLine - 1;
    let returnedLines = 0;
    let length = 0;
    let hasMore = false;
    let binary = false;
    while (position < file.size_bytes) {
      if (signal?.aborted) return readAborted;
      const size = Math.min(chunk.length, file.size_bytes - position);
      const { bytesRead } = await readChunk(fd, chunk, 0, size, position);
      if (signal?.aborted) return readAborted;
      if (!bytesRead) break;
      const bytes = chunk.subarray(0, bytesRead);
      if (
        position < BINARY_SNIFF_BYTES &&
        bytes.subarray(0, BINARY_SNIFF_BYTES - position).includes(0)
      ) {
        binary = true;
        break;
      }
      position += bytesRead;
      let offset = 0;
      while (skip > 0 && offset < bytesRead) {
        const lf = bytes.indexOf(10, offset);
        if (lf < 0) {
          offset = bytesRead;
          break;
        }
        skip--;
        offset = lf + 1;
      }
      if (offset === bytesRead) continue;
      let end = offset;
      while (returnedLines < lineCount && end < bytesRead) {
        const lf = bytes.indexOf(10, end);
        if (lf < 0) {
          end = bytesRead;
          break;
        }
        returnedLines++;
        end = lf + 1;
      }
      if (length + end - offset > maxBytes) {
        return {
          ok: false,
          status: 413,
          code: "RANGE_TOO_LARGE",
          message: "Requested lines exceed the file read byte limit.",
        };
      }
      length += bytes.copy(slice, length, offset, end);
      if (returnedLines === lineCount) {
        hasMore = end < bytesRead;
        if (!hasMore) {
          hasMore = (await readChunk(fd, chunk, 0, 1, position)).bytesRead > 0;
          if (signal?.aborted) return readAborted;
          binary = hasMore && position < BINARY_SNIFF_BYTES && chunk[0] === 0;
        }
        break;
      }
    }
    if (binary) {
      returnedLines = 0;
      hasMore = false;
    } else if (length && slice[length - 1] !== 10) returnedLines++;
    return {
      ok: true,
      data: {
        ...file,
        content: binary ? "" : slice.toString("utf8", 0, length),
        language: binary ? "binary" : inferLanguage(file.name),
        is_binary: binary,
        truncated: hasMore,
        line_count: returnedLines,
        startLine,
        endLine: startLine + returnedLines - 1,
        returnedLines,
        hasMore,
      },
    };
  } catch {
    return {
      ok: false,
      status: 403,
      code: "READ_FAILED",
      message: "Unable to read workspace file.",
    };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // A close failure must not replace the read result.
    }
  }
}

/**
 * Manages Git worktrees, confined workspace/diff inspection (reusing
 * `workspace-inspector` primitives), and allowlisted local IDE/Finder opening
 * for Desktop's direct `herdr-core` bridge.
 */
export class HerdrCoreWorktreeService implements HerdrCoreWorktreePort {
  readonly #stateDir: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #realpathSync: (filePath: string) => string;
  readonly #statSync: (filePath: string) => {
    readonly isDirectory: () => boolean;
    readonly isFile: () => boolean;
  };
  readonly #openPath: ((directoryPath: string) => Promise<string>) | undefined;
  readonly #openWithXdg: ((directoryPath: string) => Promise<void>) | undefined;
  readonly #runAppCommand: (
    command: string,
    args: readonly string[],
    options?: WorktreeRunAppCommandOptions,
  ) => Promise<void>;
  readonly #detectPr: (
    dirReal: string,
    probeSession?: GitHardeningSession,
  ) => Promise<WorktreePRInfo | null>;
  readonly #getAllowedOpenRoots: (() => Promise<readonly string[]>) | undefined;
  readonly #now: () => Date;

  constructor(options: HerdrCoreWorktreeServiceOptions = {}) {
    this.#stateDir = options.stateDir?.trim() || undefined;
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#realpathSync = options.fs?.realpathSync ?? realpathSync.native;
    this.#statSync = options.fs?.statSync ?? statSync;
    this.#openPath = options.openPath;
    this.#openWithXdg = options.openWithXdg;
    this.#runAppCommand =
      options.runAppCommand ??
      ((command, args, runOptions) =>
        defaultRunAppCommand(
          command,
          args,
          this.#env,
          runOptions,
          this.#platform,
        ));
    this.#detectPr =
      options.detectPr ??
      ((dirReal, probeSession) =>
        defaultDetectPr(dirReal, this.#env, this.#platform, probeSession));
    this.#getAllowedOpenRoots = options.getAllowedOpenRoots;
    this.#now = options.now ?? (() => new Date());
  }

  #tryRealpathForPlatform(rawPath: string): string {
    try {
      return this.#realpathSync(rawPath);
    } catch {
      const pathApi = this.#platform === "win32" ? path.win32 : path.posix;
      return pathApi.resolve(rawPath);
    }
  }

  #probeFile(candidatePath: string): WindowsFileProbeResult {
    try {
      return this.#statSync(candidatePath).isFile() ? "file" : "missing";
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return "missing";
      }
      if (code === "EACCES" || code === "EPERM") {
        return "access_denied";
      }
      return "missing";
    }
  }

  #runGit(
    cwd: string,
    args: readonly string[],
    probeSession?: GitHardeningSession,
    extraProbeDir?: string,
  ): Promise<HardenedGitStderrResult> {
    return runHardenedGitWithStderr(cwd, args, {
      timeoutMs: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      platform: this.#platform,
      env: this.#env,
      probeSession,
      extraProbeDir,
    });
  }

  #validateInspectableRoot(
    rawPath: string | undefined,
  ): { readonly ok: true; readonly rootReal: string } | WorktreeServiceError {
    const trimmed = (rawPath ?? "").trim();
    if (!isSafeLocalAbsolutePath(trimmed, this.#platform)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Worktree path must be a local absolute path.",
      };
    }
    if (isDisallowedAutoWorkspaceRoot(trimmed)) {
      return blockedError(
        "Target directory is not permitted for workspace inspection.",
      );
    }
    let realPath: string;
    try {
      realPath = normalizePlatformPath(
        realpathSync.native(trimmed),
        this.#platform,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          message: "Worktree directory was not found.",
        };
      }
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Unable to resolve worktree path.",
      };
    }
    if (isBlockedWorktreeRoot(realPath)) {
      return blockedError("Resolved worktree directory is not permitted.");
    }
    try {
      if (!statSync(realPath).isDirectory()) {
        return {
          ok: false,
          status: 400,
          code: "NOT_A_DIRECTORY",
          message: "Worktree path is not a directory.",
        };
      }
    } catch {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Worktree directory was not found.",
      };
    }
    return { ok: true, rootReal: realPath };
  }

  async #resolveRepoMainRoot(
    repoPath: string | undefined,
    probeSession?: GitHardeningSession,
  ): Promise<
    { readonly ok: true; readonly repoReal: string } | WorktreeServiceError
  > {
    const validated = this.#validateInspectableRoot(repoPath);
    if (!validated.ok) return validated;
    const topRes = await this.#runGit(
      validated.rootReal,
      ["rev-parse", "--show-toplevel"],
      probeSession,
    );
    if (!topRes.ok && topRes.blocked)
      return unsafeGitConfigError(topRes.stderr);
    if (!topRes.ok || !topRes.stdout.trim()) {
      return {
        ok: false,
        status: 400,
        code: "NOT_GIT_REPO",
        message: "Directory is not inside a Git repository.",
      };
    }
    const topReal = normalizePlatformPath(
      tryNativeRealpathSync(topRes.stdout.trim()),
      this.#platform,
    );
    if (isBlockedWorktreeRoot(topReal)) {
      return blockedError("Git repository root is not permitted.");
    }
    const wtList = await this.#listGitWorktrees(topReal, probeSession);
    if (!wtList.ok && wtList.code === "UNSAFE_GIT_CONFIG") return wtList;
    const rawMain =
      wtList.ok && wtList.entries.length > 0 && !wtList.entries[0]!.bare
        ? normalizePlatformPath(wtList.entries[0]!.path, this.#platform)
        : undefined;
    const repoReal = await verifyConfinedWorktreeMainRoot(
      validated.rootReal,
      topReal,
      rawMain,
      this.#platform,
    );
    if (!repoReal) {
      return unsafeGitConfigError(
        "Refusing to access Git repository outside verified workspace boundary.",
      );
    }
    if (isBlockedWorktreeRoot(repoReal)) {
      return blockedError("Main Git repository root is not permitted.");
    }
    return { ok: true, repoReal };
  }

  async #listGitWorktrees(
    repoReal: string,
    probeSession?: GitHardeningSession,
  ): Promise<
    | { readonly ok: true; readonly entries: readonly PorcelainWorktree[] }
    | WorktreeServiceError
  > {
    const res = await this.#runGit(
      repoReal,
      ["worktree", "list", "--porcelain"],
      probeSession,
    );
    if (!res.ok) {
      if (res.blocked) return unsafeGitConfigError(res.stderr);
      return gitFailedError(res.stderr || "git worktree list failed.");
    }
    return { ok: true, entries: parseWorktreeListPorcelain(res.stdout) };
  }

  #ledgerPath(): string | undefined {
    return this.#stateDir
      ? path.join(this.#stateDir, LEDGER_FILE_NAME)
      : undefined;
  }

  #readLedger(): LedgerState {
    const filePath = this.#ledgerPath();
    if (!filePath) return { version: 1, entries: {} };
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LEDGER_BYTES) {
        return { version: 1, entries: {} };
      }
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
        readonly version?: number;
        readonly entries?: Record<string, WorktreeInfo>;
      };
      if (
        parsed &&
        parsed.entries &&
        typeof parsed.entries === "object" &&
        !Array.isArray(parsed.entries)
      ) {
        const cleanEntries: Record<string, WorktreeInfo> = {};
        for (const [id, entry] of Object.entries(parsed.entries)) {
          if (
            FORBIDDEN_OBJECT_KEYS.has(id) ||
            !entry ||
            typeof entry !== "object" ||
            typeof entry.id !== "string" ||
            typeof entry.path !== "string"
          ) {
            continue;
          }
          cleanEntries[id] = entry;
        }
        return { version: 1, entries: cleanEntries };
      }
    } catch {
      // Missing or invalid ledger starts fresh.
    }
    return { version: 1, entries: {} };
  }

  #writeLedger(state: LedgerState): void {
    const filePath = this.#ledgerPath();
    if (!filePath) return;
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o750 });
    try {
      const existing = lstatSync(filePath);
      if (existing.isSymbolicLink()) {
        return;
      }
    } catch {
      // Destination file does not exist yet.
    }
    const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    try {
      renameSync(tmpPath, filePath);
    } catch {
      try {
        try {
          unlinkSync(filePath);
        } catch {
          // Ignore missing destination.
        }
        renameSync(tmpPath, filePath);
      } catch (err) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore failed temp cleanup.
        }
        throw err;
      }
    }
  }

  #lookupLedgerByPath(
    ledger: LedgerState,
    targetReal: string,
  ): WorktreeInfo | undefined {
    const direct =
      ledger.entries[worktreeIdForPath(targetReal, this.#platform)];
    if (direct && sameCanonicalPath(direct.path, targetReal, this.#platform)) {
      return direct;
    }
    for (const entry of Object.values(ledger.entries)) {
      if (sameCanonicalPath(entry.path, targetReal, this.#platform)) {
        return entry;
      }
    }
    return undefined;
  }

  #upsertLedger(info: WorktreeInfo): void {
    const state = this.#readLedger();
    state.entries[info.id] = info;
    this.#writeLedger(state);
  }

  #deleteLedgerPath(targetReal: string): void {
    const state = this.#readLedger();
    let changed = false;
    for (const [id, entry] of Object.entries(state.entries)) {
      if (sameCanonicalPath(entry.path, targetReal, this.#platform)) {
        delete state.entries[id];
        changed = true;
      }
    }
    if (changed) {
      this.#writeLedger(state);
    }
  }

  findByTerminal(address: string): WorktreeInfo | undefined {
    const trimmed = address.trim();
    if (!trimmed) return undefined;
    const ledger = this.#readLedger();
    let best: WorktreeInfo | undefined;
    for (const entry of Object.values(ledger.entries)) {
      if (entry.terminal_address === trimmed) {
        if (!best || (entry.created_at ?? "") > (best.created_at ?? "")) {
          best = entry;
        }
      }
    }
    return best;
  }

  async bindTerminal(
    worktreePath: string,
    terminalAddress: string,
  ): Promise<WorktreeServiceResult<WorktreeInfo>> {
    const addr = terminalAddress.trim();
    if (!addr) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "terminal_address is required.",
      };
    }
    const validated = this.#validateInspectableRoot(worktreePath);
    if (!validated.ok) return validated;
    const described = await this.#describeWorktree(
      validated.rootReal,
      "",
      "",
      0,
      createGitHardeningSession(),
    );
    const updated: WorktreeInfo = {
      ...described,
      terminal_address: addr,
      created_at: described.created_at || this.#now().toISOString(),
    };
    this.#upsertLedger(updated);
    return { ok: true, data: updated };
  }

  async createWorktree(
    input: WorktreeCreateInput,
  ): Promise<WorktreeServiceResult<WorktreeInfo>> {
    const probeSession = createGitHardeningSession();
    const repo = await this.#resolveRepoMainRoot(input.repo_path, probeSession);
    if (!repo.ok) return repo;

    const branch =
      input.branch?.trim() ||
      buildWorktreeBranchName(input.task_id, input.slug);
    const branchErr = validateWorktreeBranchName(branch);
    if (branchErr) return branchErr;

    const baseRef = input.base_ref?.trim() || "HEAD";
    const refErr = validateWorktreeRefName(baseRef);
    if (refErr) return refErr;

    let managedRoot: string;
    if (input.worktree_root?.trim()) {
      const override = input.worktree_root.trim();
      if (!isSafeLocalAbsolutePath(override, this.#platform)) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_PATH",
          message: "worktree_root must be a local absolute path.",
        };
      }
      if (
        isDisallowedAutoWorkspaceRoot(override) ||
        hasSensitiveDirectorySegment(override) ||
        hasBlockedBundleExtension(override)
      ) {
        return blockedError("worktree_root is not permitted.");
      }
      // Resolve symlink ancestors before mkdirSync so a symlinked parent
      // with a nonexistent child cannot create directories inside sensitive
      // or disallowed system/credential trees.
      const projected = resolveProjectedCanonicalPath(override, this.#platform);
      if (
        !projected ||
        isNetworkOrDevicePath(projected) ||
        isDisallowedAutoWorkspaceRoot(projected) ||
        hasSensitiveDirectorySegment(projected) ||
        hasBlockedBundleExtension(projected)
      ) {
        return blockedError("Resolved worktree_root is not permitted.");
      }
      managedRoot = projected;
    } else if (this.#stateDir) {
      const repoSlug =
        sanitizeWorktreeSlug(path.basename(repo.repoReal)) || "repo";
      const repoHash = createHash("sha256")
        .update(repo.repoReal, "utf8")
        .digest("hex")
        .slice(0, 8);
      managedRoot = path.join(this.#stateDir, `${repoSlug}-${repoHash}`);
    } else {
      return {
        ok: false,
        status: 503,
        code: "WORKTREE_UNAVAILABLE",
        message: "Worktree state directory is not configured.",
      };
    }

    mkdirSync(managedRoot, { recursive: true, mode: 0o750 });
    let managedRootReal: string;
    try {
      managedRootReal = normalizePlatformPath(
        realpathSync.native(managedRoot),
        this.#platform,
      );
      if (!statSync(managedRootReal).isDirectory()) {
        return {
          ok: false,
          status: 400,
          code: "NOT_A_DIRECTORY",
          message: "Resolved worktree_root is not a directory.",
        };
      }
    } catch {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Unable to resolve managed worktree root.",
      };
    }
    if (
      isNetworkOrDevicePath(managedRootReal) ||
      isDisallowedAutoWorkspaceRoot(managedRootReal) ||
      hasSensitiveDirectorySegment(managedRootReal) ||
      hasBlockedBundleExtension(managedRootReal)
    ) {
      return blockedError("Resolved worktree_root is not permitted.");
    }
    const dirBase =
      sanitizeWorktreeSlug(branch.replace(/^linger\//u, "")) || "worktree";

    let destPath = path.join(managedRootReal, dirBase);
    let allocated = false;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate =
        attempt === 0
          ? destPath
          : path.join(
              managedRootReal,
              `${dirBase}-${randomBytes(2).toString("hex")}`,
            );
      try {
        lstatSync(candidate);
      } catch {
        destPath = candidate;
        allocated = true;
        break;
      }
    }
    if (!allocated) {
      return {
        ok: false,
        status: 409,
        code: "CONFLICT",
        message: "Unable to allocate unique worktree directory.",
      };
    }
    if (!isPathWithinRoot(managedRootReal, destPath, this.#platform)) {
      return {
        ok: false,
        status: 403,
        code: "PATH_OUTSIDE_WORKSPACE",
        message: "Computed worktree path escaped managed root.",
      };
    }

    const addRes = await this.#runGit(
      repo.repoReal,
      ["worktree", "add", "-b", branch, "--", destPath, baseRef],
      probeSession,
    );
    if (!addRes.ok) {
      if (addRes.blocked) return unsafeGitConfigError(addRes.stderr);
      const isConflict = addRes.stderr.toLowerCase().includes("already exists");
      return {
        ok: false,
        status: isConflict ? 409 : 500,
        code: isConflict ? "CONFLICT" : "GIT_FAILED",
        message: addRes.stderr || "git worktree add failed.",
      };
    }

    const destReal = tryNativeRealpathSync(destPath);
    const revRes = await this.#runGit(
      destReal,
      ["rev-parse", "HEAD"],
      probeSession,
    );
    const headSha = revRes.ok ? revRes.stdout.trim().slice(0, 8) : "";

    const cleanMetadata = sanitizeMetadata(input.metadata);
    const info: WorktreeInfo = {
      id: worktreeIdForPath(destReal, this.#platform),
      repo_path: repo.repoReal,
      path: destReal,
      branch,
      base_ref: baseRef,
      head_sha: headSha,
      ...(input.slug ? { slug: sanitizeWorktreeSlug(input.slug) } : {}),
      ...(input.task_id?.trim() ? { task_id: input.task_id.trim() } : {}),
      ...(input.terminal_address?.trim()
        ? { terminal_address: input.terminal_address.trim() }
        : {}),
      dirty_count: 0,
      is_main: false,
      managed: true,
      created_at: this.#now().toISOString(),
      ...(cleanMetadata ? { metadata: cleanMetadata } : {}),
    };
    this.#upsertLedger(info);
    return { ok: true, data: info };
  }

  async listWorktrees(
    repoPath?: string,
  ): Promise<WorktreeServiceResult<readonly WorktreeInfo[]>> {
    const ledger = this.#readLedger();
    if (!repoPath?.trim()) {
      const tracked = Object.values(ledger.entries)
        .filter((entry) => {
          try {
            return statSync(entry.path).isDirectory();
          } catch {
            return false;
          }
        })
        .sort((a, b) => {
          const timeCmp = (b.created_at ?? "").localeCompare(
            a.created_at ?? "",
          );
          return timeCmp !== 0 ? timeCmp : a.path.localeCompare(b.path);
        });
      return { ok: true, data: tracked };
    }

    const probeSession = createGitHardeningSession();
    const repo = await this.#resolveRepoMainRoot(repoPath, probeSession);
    if (!repo.ok) return repo;
    const live = await this.#listGitWorktrees(repo.repoReal, probeSession);
    if (!live.ok) return live;

    const items: WorktreeInfo[] = [];
    for (const wt of live.entries) {
      if (wt.bare) continue;
      const saved = this.#lookupLedgerByPath(ledger, wt.path);
      items.push({
        id: worktreeIdForPath(wt.path, this.#platform),
        repo_path: repo.repoReal,
        path: wt.path,
        branch: wt.branch,
        head_sha: wt.headSha.slice(0, 8),
        dirty_count: 0,
        is_main: wt.isMain,
        managed: saved?.managed ?? false,
        ...(saved?.base_ref ? { base_ref: saved.base_ref } : {}),
        ...(saved?.slug ? { slug: saved.slug } : {}),
        ...(saved?.task_id ? { task_id: saved.task_id } : {}),
        ...(saved?.terminal_address
          ? { terminal_address: saved.terminal_address }
          : {}),
        ...(saved?.created_at ? { created_at: saved.created_at } : {}),
        ...(saved?.metadata ? { metadata: saved.metadata } : {}),
      });
    }
    return { ok: true, data: items };
  }

  #isRegisteredLinkedWorktree(repoHint: string, target: string): boolean {
    const p = this.#platform === "win32" ? path.win32 : path.posix;
    const safe = <T>(fn: () => T): T | undefined => {
      try {
        return fn();
      } catch {
        return undefined;
      }
    };
    const isDir = (fp: string, sym = false) =>
      safe(() => (sym ? statSync(fp) : lstatSync(fp)).isDirectory()) ?? false;
    const read = (fp: string) =>
      safe(() => {
        const s = lstatSync(fp);
        return s.isFile() && s.size > 0 && s.size <= 4096
          ? readFileSync(fp, "utf8").replace(/[\r\n]+$/u, "")
          : "";
      }) ?? "";
    const commonOf = (gd: string) =>
      p.resolve(gd, read(p.join(gd, "commondir")) || ".");
    const isGitDir = (gd: string) => {
      const hp = p.join(gd, "HEAD");
      const ok = safe(() => {
        const s = lstatSync(hp);
        if (s.isSymbolicLink()) return fs.readlinkSync(hp).startsWith("refs/");
        if (!s.isFile()) return false;
        const fd = fs.openSync(hp, "r");
        try {
          const b = Buffer.alloc(255);
          const n = readSync(fd, b, 0, 255, 0);
          return GIT_HEAD_REF_RE.test(b.toString("latin1", 0, n));
        } finally {
          closeSync(fd);
        }
      });
      const cd = ok ? commonOf(gd) : "";
      return cd && ["objects", "refs"].every((n) => isDir(p.join(cd, n), true))
        ? cd
        : "";
    };
    let common = "";
    for (
      let d = repoHint;
      !isDisallowedAutoWorkspaceRoot(d);
      d = p.dirname(d)
    ) {
      const dg = p.join(d, ".git");
      const s = safe(() => lstatSync(dg));
      if (s) {
        if (s.isDirectory()) common = isGitDir(dg);
        else if (s.isFile()) {
          const m = /^gitdir:\s*(.+)$/u.exec(read(dg).trim());
          if (m?.[1]) common = commonOf(p.resolve(d, m[1]));
        }
        if (common || !s.isDirectory()) break;
      }
      common = isGitDir(d);
      if (common || p.dirname(d) === d) break;
    }
    const wtDir = common ? p.join(common, "worktrees") : "";
    if (!wtDir || !isDir(wtDir)) return false;
    const entries = safe(() => fs.readdirSync(wtDir, { withFileTypes: true }));
    for (const e of entries ?? []) {
      if (e.isSymbolicLink() || !e.isDirectory()) continue;
      const raw = read(p.join(wtDir, e.name, "gitdir"));
      const f = raw ? p.resolve(wtDir, e.name, raw) : "";
      if (p.basename(f) !== ".git") continue;
      const dir = safe(() => tryNativeRealpathSync(p.dirname(f)));
      if (dir && sameCanonicalPath(dir, target, this.#platform)) return true;
    }
    return false;
  }

  async removeWorktree(
    input: WorktreeRemoveInput,
  ): Promise<
    WorktreeServiceResult<{ readonly removed: true; readonly path: string }>
  > {
    const rawPath = input.path.trim();
    if (!isSafeLocalAbsolutePath(rawPath, this.#platform)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Worktree path must be a local absolute path.",
      };
    }
    if (isDisallowedAutoWorkspaceRoot(rawPath)) {
      return blockedError("Worktree path is not permitted.");
    }
    const targetReal = normalizePlatformPath(
      tryNativeRealpathSync(rawPath),
      this.#platform,
    );
    if (isBlockedWorktreeRoot(targetReal)) {
      return blockedError("Resolved worktree path is not permitted.");
    }
    const probeSession = createGitHardeningSession();
    const ledger = this.#readLedger();
    const saved = this.#lookupLedgerByPath(ledger, targetReal);
    const repoHint = input.repo_path?.trim() || saved?.repo_path || targetReal;
    if (!input.force && (await hasBrokenGitDirFile(targetReal))) {
      const vr = this.#validateInspectableRoot(repoHint);
      if (!vr.ok) return vr;
      if (
        !sameCanonicalPath(vr.rootReal, targetReal, this.#platform) &&
        this.#isRegisteredLinkedWorktree(vr.rootReal, targetReal)
      ) {
        return gitFailedError(
          "Unable to verify worktree cleanliness before removal: worktree .git pointer references a missing gitdir.",
        );
      }
    }
    const repo = await this.#resolveRepoMainRoot(repoHint, probeSession);
    if (!repo.ok) return repo;

    const live = await this.#listGitWorktrees(repo.repoReal, probeSession);
    if (!live.ok) return live;
    const matched = live.entries.find((entry) =>
      sameCanonicalPath(entry.path, targetReal, this.#platform),
    );
    if (!matched) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Worktree was not found in repository.",
      };
    }
    if (matched.isMain) {
      return {
        ok: false,
        status: 403,
        code: "MAIN_WORKTREE_PROTECTED",
        message: "Main repository working tree cannot be removed.",
      };
    }
    if (isBlockedWorktreeRoot(matched.path)) {
      return blockedError("Resolved worktree path is not permitted.");
    }

    if (!input.force) {
      const statusRes = await this.#runGit(
        matched.path,
        ["status", "--porcelain=v2", "--ignore-submodules=all", "--", "."],
        probeSession,
      );
      if (!statusRes.ok) {
        if (statusRes.blocked) return unsafeGitConfigError(statusRes.stderr);
        return gitFailedError(
          statusRes.stderr
            ? `Unable to verify worktree cleanliness before removal: ${statusRes.stderr}`
            : "Unable to verify worktree cleanliness before removal.",
        );
      }
      const dirtyCount = countPorcelainV2DirtyEntries(statusRes.stdout);
      if (dirtyCount > 0) {
        return {
          ok: false,
          status: 409,
          code: "WORKTREE_DIRTY",
          message: `Worktree has ${dirtyCount} uncommitted change(s); confirm force removal to proceed.`,
        };
      }
    }

    const removeArgs = ["worktree", "remove"];
    if (input.force) removeArgs.push("--force");
    removeArgs.push("--", matched.path);
    const rmRes = await this.#runGit(
      repo.repoReal,
      removeArgs,
      probeSession,
      matched.path,
    );
    if (!rmRes.ok) {
      if (rmRes.blocked) return unsafeGitConfigError(rmRes.stderr);
      return gitFailedError(rmRes.stderr || "git worktree remove failed.");
    }

    const branchToDelete = matched.branch || saved?.branch || "";
    if (
      input.delete_branch &&
      branchToDelete.startsWith(DEFAULT_BRANCH_PREFIX) &&
      validateWorktreeBranchName(branchToDelete) === null
    ) {
      await this.#runGit(
        repo.repoReal,
        ["branch", input.force ? "-D" : "-d", "--", branchToDelete],
        probeSession,
      );
    }

    this.#deleteLedgerPath(targetReal);
    return { ok: true, data: { removed: true, path: targetReal } };
  }

  async pruneWorktrees(
    repoPath?: string,
  ): Promise<WorktreeServiceResult<WorktreePruneResult>> {
    const probeSession = createGitHardeningSession();
    const ledger = this.#readLedger();
    const repoPaths = new Set<string>();
    let filterReal = "";
    if (repoPath?.trim()) {
      const repo = await this.#resolveRepoMainRoot(repoPath, probeSession);
      if (!repo.ok) return repo;
      repoPaths.add(repo.repoReal);
      filterReal = repo.repoReal;
    } else {
      for (const entry of Object.values(ledger.entries)) {
        const candidate = entry.repo_path?.trim();
        if (
          candidate &&
          isSafeLocalAbsolutePath(candidate, this.#platform) &&
          !isDisallowedAutoWorkspaceRoot(candidate)
        ) {
          repoPaths.add(candidate);
        }
      }
    }

    const prunedRepos: string[] = [];
    for (const repo of repoPaths) {
      try {
        if (!statSync(repo).isDirectory()) continue;
      } catch {
        continue;
      }
      const res = await this.#runGit(repo, ["worktree", "prune"], probeSession);
      if (res.ok) prunedRepos.push(repo);
    }
    prunedRepos.sort();

    const removedPaths: string[] = [];
    let changed = false;
    for (const [id, entry] of Object.entries(ledger.entries)) {
      if (
        filterReal &&
        !sameCanonicalPath(entry.repo_path, filterReal, this.#platform)
      ) {
        continue;
      }
      try {
        statSync(entry.path);
      } catch {
        removedPaths.push(entry.path);
        delete ledger.entries[id];
        changed = true;
      }
    }
    removedPaths.sort();
    if (changed) {
      this.#writeLedger(ledger);
    }
    return {
      ok: true,
      data: {
        pruned_repos: prunedRepos,
        removed_paths: removedPaths,
      },
    };
  }

  async inspectStatus(
    targetPath: string,
    options: {
      readonly diffPath?: string | null;
      readonly staged?: boolean;
      readonly includePr?: boolean;
    } = {},
  ): Promise<WorktreeServiceResult<WorktreeStatusResponse>> {
    const validated = this.#validateInspectableRoot(targetPath);
    if (!validated.ok) return validated;

    const probeSession = createGitHardeningSession();
    const wsRoot = this.#toWorkspaceRoot(validated.rootReal);
    const gitRes = await inspectWorkspaceGit(wsRoot, {
      diffPath: options.diffPath,
      staged: options.staged,
      env: this.#env,
      platform: this.#platform,
      probeSession,
    });
    if (!gitRes.ok) {
      return {
        ok: false,
        status: gitRes.status,
        code: gitRes.code,
        message: gitRes.message,
      };
    }

    const described = await this.#describeWorktree(
      validated.rootReal,
      gitRes.data.branch,
      gitRes.data.head_sha,
      gitRes.data.dirty_count,
      probeSession,
    );
    const pr =
      gitRes.data.is_git && options.includePr !== false
        ? await this.#detectPr(validated.rootReal, probeSession)
        : null;
    const worktree: WorktreeInfo = pr ? { ...described, pr } : described;

    return {
      ok: true,
      data: {
        worktree,
        is_git: gitRes.data.is_git,
        branch: gitRes.data.branch,
        head_sha: gitRes.data.head_sha,
        head_subject: gitRes.data.head_subject,
        ahead: gitRes.data.ahead,
        behind: gitRes.data.behind,
        dirty_count: gitRes.data.dirty_count,
        files: gitRes.data.files,
        diff_path: gitRes.data.diff_path,
        staged: gitRes.data.staged,
        diff: gitRes.data.diff,
        diff_truncated: gitRes.data.diff_truncated,
        ...(pr ? { pr } : {}),
      },
    };
  }

  async inspectTree(
    targetPath: string,
    relPath?: string | null,
    queryFilter?: string | null,
  ): Promise<WorktreeServiceResult<WorktreeTreeResponse>> {
    const validated = this.#validateInspectableRoot(targetPath);
    if (!validated.ok) return validated;

    const wsRoot = this.#toWorkspaceRoot(validated.rootReal);
    const res = await listWorkspaceTree(wsRoot, relPath, queryFilter);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: res.code,
        message: res.message,
      };
    }
    return {
      ok: true,
      data: {
        worktree_path: validated.rootReal,
        path: res.data.path,
        parent_path: res.data.parent_path,
        entries: res.data.entries,
        total_entries: res.data.total_entries,
        truncated: res.data.truncated,
      },
    };
  }

  inspectFile(
    targetPath: string,
    relPath: string | null | undefined,
    requestedMaxBytes?: number,
  ): WorktreeServiceResult<WorktreeFileResponse>;
  inspectFile(
    targetPath: string,
    relPath: string | null | undefined,
    requestedMaxBytes: number | undefined,
    range: WorktreeLineRange | undefined,
    signal?: AbortSignal,
  ):
    | WorktreeServiceResult<WorktreeFileResponse>
    | Promise<WorktreeServiceResult<WorktreeFileResponse>>;
  inspectFile(
    targetPath: string,
    relPath: string | null | undefined,
    requestedMaxBytes?: number,
    range?: WorktreeLineRange,
    signal?: AbortSignal,
  ):
    | WorktreeServiceResult<WorktreeFileResponse>
    | Promise<WorktreeServiceResult<WorktreeFileResponse>> {
    if (
      range &&
      (!Number.isSafeInteger(range.startLine) ||
        range.startLine < 1 ||
        !Number.isSafeInteger(range.lineCount) ||
        range.lineCount < 1 ||
        range.lineCount > 10_000)
    ) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_RANGE",
        message:
          "Expected a positive start_line and line_count from 1 to 10000.",
      };
    }
    if (signal?.aborted) return readAborted;
    const validated = this.#validateInspectableRoot(targetPath);
    if (!validated.ok) return validated;

    const norm = normalizeWorkspaceRelPath(relPath);
    if (!norm.ok) return norm;
    if (!norm.relPath) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "File path is required.",
      };
    }
    if (
      hasSensitiveDirectorySegment(validated.rootReal) ||
      isSensitiveFilePath(norm.relPath)
    ) {
      return blockedError("Sensitive credential files cannot be read.");
    }

    const resolved = resolveConfinedTarget(validated.rootReal, norm.relPath);
    if (!resolved.ok) return resolved;

    if (isSensitiveFilePath(resolved.relFromRoot)) {
      return blockedError("Sensitive credential files cannot be read.");
    }

    const maxBytes =
      requestedMaxBytes !== undefined && Number.isFinite(requestedMaxBytes)
        ? Math.max(
            MIN_FILE_READ_BYTES,
            Math.min(MAX_FILE_READ_BYTES, Math.floor(requestedMaxBytes)),
          )
        : MAX_FILE_READ_BYTES;

    // Validate pre-open BigInt lstat against post-open BigInt fstat so TOCTOU
    // swaps, hardlinks, FIFOs, and zero/mismatched 64-bit inodes fail closed.
    const openFlags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);

    let fd: number | undefined;
    let fileSize: number;
    let bytesRead = 0;
    let buf: Buffer;
    try {
      const preOpenStat = fs.lstatSync(resolved.realPath, { bigint: true });
      const preErr = validatePreOpenRegularFileIdentity(preOpenStat);
      if (preErr) return preErr;
      fd = fs.openSync(resolved.realPath, openFlags);
      const st = fs.fstatSync(fd, { bigint: true });
      const postErr = validateOpenedRegularFileIdentity(preOpenStat, st);
      if (postErr) return postErr;
      const sizeCheck = validateBigIntFileSize(st.size);
      if (!sizeCheck.ok) return sizeCheck;
      fileSize = sizeCheck.sizeBytes;
      if (range) {
        const result = readLineRange(
          fd,
          {
            worktree_path: validated.rootReal,
            path: resolved.relPath,
            name: path.basename(resolved.relPath),
            size_bytes: fileSize,
          },
          maxBytes,
          range,
          signal,
        );
        fd = undefined;
        return result;
      }
      const maxBytesBig = BigInt(maxBytes);
      const toRead = Number(st.size < maxBytesBig ? st.size : maxBytesBig);
      buf = Buffer.alloc(toRead);
      while (bytesRead < toRead) {
        const n = readSync(fd, buf, bytesRead, toRead - bytesRead, bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          message: "File not found.",
        };
      }
      if (code === "EISDIR") {
        return {
          ok: false,
          status: 400,
          code: "NOT_A_FILE",
          message: "Target path is not a regular file.",
        };
      }
      if (code === "EPERM" && this.#platform === "win32") {
        try {
          if (statSync(resolved.realPath).isDirectory()) {
            return {
              ok: false,
              status: 400,
              code: "NOT_A_FILE",
              message: "Target path is not a regular file.",
            };
          }
        } catch {
          // Fall through to READ_FAILED.
        }
      }
      if (code === "ELOOP") {
        return {
          ok: false,
          status: 403,
          code: "PATH_OUTSIDE_WORKSPACE",
          message: "Unexpected symlink swap while opening workspace file.",
        };
      }
      return {
        ok: false,
        status: 403,
        code: "READ_FAILED",
        message: "Unable to read workspace file.",
      };
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }

    const rawSlice = buf.subarray(0, bytesRead);
    const sniffLen = Math.min(rawSlice.byteLength, BINARY_SNIFF_BYTES);
    let isBinary = false;
    for (let i = 0; i < sniffLen; i += 1) {
      if (rawSlice[i] === 0) {
        isBinary = true;
        break;
      }
    }

    const name = path.basename(resolved.relPath);
    if (isBinary) {
      return {
        ok: true,
        data: {
          worktree_path: validated.rootReal,
          path: resolved.relPath,
          name,
          size_bytes: fileSize,
          line_count: 0,
          language: "binary",
          is_binary: true,
          truncated: false,
          content: "",
        },
      };
    }

    const truncated = fileSize > bytesRead;
    let slice = rawSlice;
    if (truncated && slice.byteLength > 0) {
      // Avoid splitting a trailing multi-byte UTF-8 sequence when truncated.
      let end = slice.byteLength;
      while (end > 0 && (slice[end - 1]! & 0xc0) === 0x80) {
        end -= 1;
      }
      if (end > 0 && (slice[end - 1]! & 0x80) !== 0) {
        const lead = slice[end - 1]!;
        let expectedLen = 1;
        if ((lead & 0xe0) === 0xc0) expectedLen = 2;
        else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
        else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
        if (slice.byteLength - (end - 1) < expectedLen) {
          slice = slice.subarray(0, end - 1);
        }
      }
    }
    const content = slice.toString("utf8");
    const lineCount =
      content.length === 0 ? 0 : content.replace(/\n$/u, "").split("\n").length;

    return {
      ok: true,
      data: {
        worktree_path: validated.rootReal,
        path: resolved.relPath,
        name,
        size_bytes: fileSize,
        line_count: lineCount,
        language: inferLanguage(name),
        is_binary: false,
        truncated,
        content,
      },
    };
  }

  /**
   * Opens a verified local worktree directory in one strictly allowlisted desktop
   * application (`vscode`, `cursor`, or `finder`). Rejects non-allowlisted apps,
   * disallowed/sensitive directories, macOS `.app` bundles, and paths outside
   * verified worktree, terminal, or granted workspace roots.
   */
  async openInApp(
    request: DesktopWorktreeOpenRequest,
  ): Promise<DesktopWorktreeOpenResult> {
    if (
      !request ||
      typeof request.app !== "string" ||
      !ALLOWED_OPEN_APPS.has(request.app)
    ) {
      return {
        ok: false,
        code: "UNSUPPORTED_APP",
        message: "Only VS Code, Cursor, and Finder are permitted.",
      };
    }
    const rawPath = typeof request.path === "string" ? request.path.trim() : "";
    if (!isSafeLocalAbsolutePath(rawPath, this.#platform)) {
      return {
        ok: false,
        code: "INVALID_PATH",
        message: "Target path must be a local absolute directory path.",
      };
    }
    if (
      isDisallowedAutoWorkspaceRoot(rawPath) ||
      hasSensitiveDirectorySegment(rawPath)
    ) {
      return {
        ok: false,
        code: "PATH_NOT_ALLOWED",
        message: "Opening system or credential directories is not permitted.",
      };
    }

    let realPath: string;
    try {
      realPath = normalizePlatformPath(
        this.#realpathSync(rawPath),
        this.#platform,
      );
    } catch {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Worktree directory was not found.",
      };
    }
    if (
      isNetworkOrDevicePath(realPath) ||
      isDisallowedAutoWorkspaceRoot(realPath) ||
      hasSensitiveDirectorySegment(realPath)
    ) {
      return {
        ok: false,
        code: "PATH_NOT_ALLOWED",
        message: "Resolved directory is not permitted.",
      };
    }
    try {
      if (!this.#statSync(realPath).isDirectory()) {
        return {
          ok: false,
          code: "INVALID_PATH",
          message: "Only verified directories can be opened.",
        };
      }
    } catch {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Worktree directory was not found.",
      };
    }
    // Never pass macOS application or executable bundle directories to shell open commands.
    if (hasBlockedBundleExtension(realPath)) {
      return {
        ok: false,
        code: "PATH_NOT_ALLOWED",
        message: "Application bundles cannot be opened as workspaces.",
      };
    }

    const allowed = await this.#isPathAuthorizedForOpen(realPath);
    if (!allowed) {
      return {
        ok: false,
        code: "PATH_NOT_ALLOWED",
        message:
          "Directory is not a verified worktree, active terminal workspace, or granted folder.",
      };
    }

    const cleanDir = normalizeWorkspacePath(realPath, this.#platform);
    return this.#launchAllowedApp(request.app, cleanDir);
  }

  async #isPathAuthorizedForOpen(targetReal: string): Promise<boolean> {
    const roots = new Set<string>();
    const addCandidateRoot = (raw: string | undefined): void => {
      const trimmed = raw?.trim();
      if (!trimmed || !isSafeLocalAbsolutePath(trimmed, this.#platform)) {
        return;
      }
      const resolved = normalizePlatformPath(
        this.#tryRealpathForPlatform(trimmed),
        this.#platform,
      );
      // Never allow broad system/home/tmp/credential roots (such as a terminal
      // sitting in $HOME or /) to authorize opening arbitrary subdirectories.
      if (
        isNetworkOrDevicePath(resolved) ||
        isDisallowedAutoWorkspaceRoot(resolved) ||
        hasSensitiveDirectorySegment(resolved)
      ) {
        return;
      }
      roots.add(resolved);
    };

    const ledger = this.#readLedger();
    for (const entry of Object.values(ledger.entries)) {
      addCandidateRoot(entry.path);
      addCandidateRoot(entry.repo_path);
    }
    if (this.#stateDir) {
      addCandidateRoot(this.#stateDir);
    }
    if (this.#getAllowedOpenRoots) {
      try {
        for (const root of await this.#getAllowedOpenRoots()) {
          addCandidateRoot(root);
        }
      } catch {
        // Ignore root discovery errors and continue with remaining roots.
      }
    }
    for (const root of roots) {
      if (isPathWithinRoot(root, targetReal, this.#platform)) {
        return true;
      }
    }
    return false;
  }

  async #launchAllowedApp(
    app: DesktopWorktreeOpenApp,
    cleanDir: string,
  ): Promise<DesktopWorktreeOpenResult> {
    if (app === "finder") {
      if (this.#platform === "linux") {
        if (!this.#env.DISPLAY && !this.#env.WAYLAND_DISPLAY) {
          return {
            ok: false,
            code: "OPEN_FAILED",
            message: "No graphical desktop session is available.",
          };
        }
        if (this.#openWithXdg) {
          try {
            await this.#openWithXdg(cleanDir);
            return { ok: true };
          } catch (error) {
            return {
              ok: false,
              code: "OPEN_FAILED",
              message: errorMessage(error),
            };
          }
        }
      }
      if (!this.#openPath) {
        return {
          ok: false,
          code: "NOT_AVAILABLE",
          message: "Desktop file manager integration is unavailable.",
        };
      }
      try {
        const failure = await this.#openPath(cleanDir);
        if (failure) {
          return { ok: false, code: "OPEN_FAILED", message: failure };
        }
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: errorMessage(error),
        };
      }
    }

    const macAppName = app === "cursor" ? "Cursor" : "Visual Studio Code";
    const cliBin = app === "cursor" ? "cursor" : "code";

    if (this.#platform === "darwin") {
      try {
        await this.#runAppCommand("open", ["-a", macAppName, "--", cleanDir]);
        return { ok: true };
      } catch {
        // Fallback to CLI binary when available in PATH.
        try {
          await this.#runAppCommand(cliBin, [cleanDir]);
          return { ok: true };
        } catch (fallbackError) {
          return {
            ok: false,
            code: isCommandMissingError(fallbackError)
              ? "APP_NOT_FOUND"
              : "OPEN_FAILED",
            message: `${macAppName} is not installed or could not open the folder.`,
          };
        }
      }
    }

    if (this.#platform === "win32") {
      const plan = planWindowsAppLaunch(app, cleanDir, {
        env: this.#env,
        probeFile: (candidate) => this.#probeFile(candidate),
      });
      if (!plan.ok) {
        return {
          ok: false,
          code: plan.code === "APP_NOT_FOUND" ? "APP_NOT_FOUND" : "OPEN_FAILED",
          message: plan.message,
        };
      }
      try {
        if (plan.kind === "batch") {
          await this.#runAppCommand(plan.command, plan.args, {
            windowsVerbatimArguments: true,
          });
        } else {
          await this.#runAppCommand(plan.command, plan.args);
        }
        return { ok: true };
      } catch (error) {
        // Reserve APP_NOT_FOUND for missing editor targets; when an already
        // located .cmd shim fails because the cmd.exe interpreter is missing,
        // surface OPEN_FAILED with diagnostics instead.
        if (plan.kind === "direct" && isCommandMissingError(error)) {
          return {
            ok: false,
            code: "APP_NOT_FOUND",
            message: `${macAppName} (${cliBin}) is not installed or could not open the folder.`,
          };
        }
        const detail = formatAppLaunchFailureDetail(error);
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: detail
            ? `${macAppName} (${cliBin}) could not open the folder: ${detail}`
            : `${macAppName} (${cliBin}) could not open the folder.`,
        };
      }
    }

    try {
      await this.#runAppCommand(cliBin, [cleanDir]);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: isCommandMissingError(error) ? "APP_NOT_FOUND" : "OPEN_FAILED",
        message: `${macAppName} (${cliBin}) is not installed or could not open the folder.`,
      };
    }
  }

  async #describeWorktree(
    rootReal: string,
    branch: string,
    headSha: string,
    dirtyCount: number,
    probeSession?: GitHardeningSession,
  ): Promise<WorktreeInfo> {
    const ledger = this.#readLedger();
    const saved = this.#lookupLedgerByPath(ledger, rootReal);
    let repoPath = saved?.repo_path ?? "";
    let isMain = false;
    let resolvedBranch = branch || saved?.branch || "";
    let resolvedHead = headSha.slice(0, 8);

    const live = await this.#listGitWorktrees(rootReal, probeSession);
    if (live.ok && live.entries.length > 0) {
      if (!repoPath) repoPath = live.entries[0]!.path;
      const match = live.entries.find((wt) =>
        sameCanonicalPath(wt.path, rootReal, this.#platform),
      );
      if (match) {
        isMain = match.isMain;
        if (!resolvedBranch) resolvedBranch = match.branch;
        if (!resolvedHead && match.headSha) {
          resolvedHead = match.headSha.slice(0, 8);
        }
      }
    }

    return {
      id: worktreeIdForPath(rootReal, this.#platform),
      repo_path: repoPath,
      path: rootReal,
      branch: resolvedBranch,
      ...(saved?.base_ref ? { base_ref: saved.base_ref } : {}),
      ...(resolvedHead ? { head_sha: resolvedHead } : {}),
      ...(saved?.slug ? { slug: saved.slug } : {}),
      ...(saved?.task_id ? { task_id: saved.task_id } : {}),
      ...(saved?.terminal_address
        ? { terminal_address: saved.terminal_address }
        : {}),
      dirty_count: dirtyCount,
      is_main: isMain,
      managed: saved?.managed ?? false,
      ...(saved?.created_at ? { created_at: saved.created_at } : {}),
      ...(saved?.metadata ? { metadata: saved.metadata } : {}),
    };
  }

  #toWorkspaceRoot(rootReal: string): ResolvedWorkspaceRoot {
    const base = path.basename(rootReal) || rootReal;
    return {
      id: worktreeIdForPath(rootReal, this.#platform),
      name: base,
      rootReal,
      rootBasename: base,
      source: "herdr",
    };
  }
}
