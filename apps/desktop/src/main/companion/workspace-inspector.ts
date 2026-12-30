import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import * as fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import {
  isCaseInsensitivePlatform,
  isPathWithinRoot,
} from "../local-models-storage.js";
import {
  isDisallowedWindowsWorkspaceRoot,
  normalizeWorkspacePath,
} from "../workspace-grants.js";
import {
  canonicalizeSegmentForSecurityCheck,
  hasGitInternalSegment,
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  isDisallowedPosixSystemPath,
  isHardlinkedRegularFile,
  isSensitiveFilePath,
  isUnsafeWorkingTreeDiffTargetAsync,
  normalizeWorkspaceRelPath,
  readConfinedRegularFileAsync,
  resolveConfinedTarget,
  resolveConfinedTargetAsync,
  tryNativeRealpathSync,
  type ConfinedWorkspaceTarget,
  type WorkspaceInspectError,
} from "./workspace-path-guard.js";

export {
  canonicalizeSegmentForSecurityCheck,
  hasGitInternalSegment,
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
  isSensitiveFilePath,
  normalizeWorkspaceRelPath,
  resolveConfinedTarget,
  resolveConfinedTargetAsync,
  tryNativeRealpathSync,
  type ConfinedWorkspaceTarget,
  type WorkspaceInspectError,
};

const execFileAsync = promisify(execFile);

export const MAX_WORKSPACES = 32;
export const MAX_TREE_ENTRIES = 300;
export const MAX_FILE_READ_BYTES = 256 * 1024;
export const MIN_FILE_READ_BYTES = 1024;
export const MAX_GIT_DIFF_BYTES = 256 * 1024;
const MAX_GIT_DIFF_CAPTURE_BYTES = MAX_GIT_DIFF_BYTES * 2;
export const MAX_GIT_COMMITS = 15;
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 1024 * 1024;
const HERDR_DISCOVERY_TIMEOUT_MS = 1_500;
const BINARY_SNIFF_BYTES = 8 * 1024;

export type WorkspaceSource = "configured" | "herdr";

export interface WorkspaceRootSpec {
  readonly path: string;
  readonly name?: string;
  readonly source?: WorkspaceSource;
}

export interface ResolvedWorkspaceRoot {
  readonly id: string;
  readonly name: string;
  readonly rootReal: string;
  readonly rootBasename: string;
  readonly source: WorkspaceSource;
}

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly root_name: string;
  readonly display_path: string;
  readonly source: WorkspaceSource;
  readonly is_git: boolean;
  readonly branch: string;
  readonly head_sha: string;
  readonly head_subject: string;
  readonly dirty_count: number;
  readonly ahead: number;
  readonly behind: number;
}

export interface WorkspaceTreeEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly size_bytes: number;
  readonly modified_at: string;
  readonly restricted: boolean;
}

export interface WorkspaceTreeResponse {
  readonly workspace_id: string;
  readonly path: string;
  readonly parent_path: string;
  readonly entries: readonly WorkspaceTreeEntry[];
  readonly total_entries: number;
  readonly truncated: boolean;
}

export interface WorkspaceFileResponse {
  readonly workspace_id: string;
  readonly path: string;
  readonly name: string;
  readonly size_bytes: number;
  readonly line_count: number;
  readonly language: string;
  readonly is_binary: boolean;
  readonly truncated: boolean;
  readonly content: string;
}

export interface WorkspaceGitFileChange {
  readonly path: string;
  readonly orig_path?: string;
  readonly index_status: string;
  readonly worktree_status: string;
  readonly staged: boolean;
  readonly untracked: boolean;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface WorkspaceGitCommit {
  readonly sha: string;
  readonly short_sha: string;
  readonly subject: string;
  readonly author: string;
  readonly committed_at: string;
}

export interface WorkspaceGitResponse {
  readonly workspace_id: string;
  readonly is_git: boolean;
  readonly branch: string;
  readonly head_sha: string;
  readonly head_subject: string;
  readonly ahead: number;
  readonly behind: number;
  readonly dirty_count: number;
  readonly files: readonly WorkspaceGitFileChange[];
  readonly commits: readonly WorkspaceGitCommit[];
  readonly diff_path: string;
  readonly staged: boolean;
  readonly diff: string;
  readonly diff_truncated: boolean;
}

export type WorkspaceInspectResult<T> =
  | { readonly ok: true; readonly data: T }
  | WorkspaceInspectError;

const LANGUAGE_BY_EXT: Record<string, string> = {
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

export function workspaceIdForRealPath(
  realPath: string,
  platform = process.platform,
): string {
  const key =
    platform === "win32"
      ? normalizeWorkspacePath(realPath, "win32").toLowerCase()
      : realPath;
  return `ws_${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16)}`;
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  return isPathWithinRoot(rootReal, targetReal, process.platform);
}

function inferLanguage(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "makefile") return "makefile";
  const ext = path.extname(lower);
  return LANGUAGE_BY_EXT[ext] ?? "text";
}

function truncateUtf8(
  input: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text: input, truncated: false };
  }
  let end = maxBytes;
  // Back up if we landed in the middle of a UTF-8 continuation byte sequence.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

const STRIPPED_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_SSH_COMMAND",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]);

const HARDENED_GIT_PREFIX_ARGS = [
  "--no-pager",
  "--literal-pathspecs",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "core.quotepath=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "status.relativePaths=true",
  "-c",
  "diff.external=",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "diff.noprefix=false",
] as const;

function hardenedGitEnv(): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (STRIPPED_GIT_ENV_KEYS.has(key.toUpperCase())) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.GIT_TERMINAL_PROMPT = "0";
  cleaned.GIT_LITERAL_PATHSPECS = "1";
  return cleaned;
}

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<
  { readonly ok: true; readonly stdout: string } | { readonly ok: false }
> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      [...HARDENED_GIT_PREFIX_ARGS, ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
        env: hardenedGitEnv(),
        windowsHide: true,
      },
    );
    return { ok: true, stdout };
  } catch {
    return { ok: false };
  }
}

async function runGitDiffBounded(
  cwd: string,
  args: readonly string[],
  maxCaptureBytes: number,
): Promise<
  | { readonly ok: true; readonly stdout: string; readonly capped: boolean }
  | { readonly ok: false }
> {
  return new Promise((resolve) => {
    const child = spawn("git", [...HARDENED_GIT_PREFIX_ARGS, ...args], {
      cwd,
      env: hardenedGitEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let collected = 0;
    let capped = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (
      result:
        | {
            readonly ok: true;
            readonly stdout: string;
            readonly capped: boolean;
          }
        | { readonly ok: false },
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const terminateChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited child.
        }
      }, 250);
    };

    const timeoutTimer = setTimeout(() => {
      terminateChild();
      finish({ ok: false });
    }, GIT_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      if (capped || settled) return;
      const remaining = maxCaptureBytes - collected;
      if (chunk.byteLength <= remaining) {
        chunks.push(chunk);
        collected += chunk.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          collected += remaining;
        }
        capped = true;
        child.stdout.destroy();
        terminateChild();
      }
    });

    child.on("error", () => finish({ ok: false }));
    child.on("close", (code) => {
      if (capped || code === 0) {
        finish({
          ok: true,
          stdout: Buffer.concat(chunks, collected).toString("utf8"),
          capped,
        });
      } else {
        finish({ ok: false });
      }
    });
  });
}

async function resolveGitTopLevel(
  dirReal: string,
): Promise<string | undefined> {
  const res = await runGit(dirReal, ["rev-parse", "--show-toplevel"]);
  if (!res.ok) return undefined;
  const top = res.stdout.trim();
  if (!top) return undefined;
  try {
    return await fsp.realpath(top);
  } catch {
    return undefined;
  }
}

async function queryHerdrTerminalCwds(
  bridge: HerdrCoreLocalBridge | undefined,
): Promise<readonly string[]> {
  if (!bridge || !bridge.running()) return [];
  const port = bridge.port();
  const token = bridge.token();
  if (port === undefined || !token) return [];

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: "/herdr-core/terminals?all=false",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        timeout: HERDR_DISCOVERY_TIMEOUT_MS,
      },
      (res) => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          res.resume();
          resolve([]);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 512 * 1024) chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(
              Buffer.concat(chunks).toString("utf8"),
            ) as {
              readonly terminals?: readonly {
                readonly address?: string;
                readonly machine?: string;
                readonly cwd?: string;
                readonly foreground_cwd?: string;
                readonly foreground?: { readonly cwd?: string };
              }[];
            };
            const cwds: string[] = [];
            for (const term of parsed.terminals ?? []) {
              const addr = term.address ?? "";
              const machine = (term.machine ?? "").trim().toLowerCase();
              if (
                addr.includes("/") ||
                (machine !== "" && machine !== "local")
              ) {
                continue;
              }
              const cwd =
                term.foreground_cwd?.trim() ||
                term.foreground?.cwd?.trim() ||
                term.cwd?.trim() ||
                "";
              if (cwd) cwds.push(cwd);
            }
            resolve(cwds);
          } catch {
            resolve([]);
          }
        });
        res.on("error", () => resolve([]));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve([]);
    });
    req.on("error", () => resolve([]));
    req.end();
  });
}

function tryRealpath(p: string): string {
  return tryNativeRealpathSync(p);
}

export function isDisallowedAutoWorkspaceRoot(dirReal: string): boolean {
  const trimmed = dirReal.trim();
  if (!trimmed) return true;

  // Reject Win32 device namespace paths, UNC network paths (including subpaths),
  // and disallowed Windows drive/system roots before realpath or path.resolve.
  if (isDisallowedWindowsWorkspaceRoot(trimmed)) return true;

  // Reject sensitive credential directories and .git on both the requested path
  // (e.g. ~/.config/gh symlinked to a dotfiles checkout) and its resolved realpath.
  if (hasSensitiveDirectorySegment(trimmed)) return true;

  const rawTmpDir = os.tmpdir();
  const tmpReal = normalizeWorkspacePath(
    tryRealpath(rawTmpDir),
    process.platform,
  );
  const allowedTempBasesLower = [
    tmpReal.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(),
    rawTmpDir.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(),
  ];

  // Check raw POSIX-style system paths before path.resolve can prepend a drive
  // letter on Windows, so `/etc` and `/var` stay blocked on every platform.
  if (
    trimmed.startsWith("/") &&
    !trimmed.startsWith("//") &&
    isDisallowedPosixSystemPath(trimmed, allowedTempBasesLower)
  ) {
    return true;
  }

  const resolvedRaw = tryRealpath(trimmed);
  if (isDisallowedWindowsWorkspaceRoot(resolvedRaw)) return true;
  const normalized = normalizeWorkspacePath(resolvedRaw, process.platform);
  if (isDisallowedWindowsWorkspaceRoot(normalized)) return true;
  const parsedRoot = path.parse(normalized).root;
  if (normalized === parsedRoot) return true;

  const fold = (value: string) =>
    isCaseInsensitivePlatform(process.platform) ? value.toLowerCase() : value;
  const homeReal = normalizeWorkspacePath(
    tryRealpath(os.homedir()),
    process.platform,
  );
  if (fold(normalized) === fold(homeReal)) return true;
  if (fold(normalized) === fold(tmpReal)) return true;

  if (hasSensitiveDirectorySegment(normalized)) return true;
  return isDisallowedPosixSystemPath(normalized, allowedTempBasesLower);
}

export async function discoverWorkspaceRoots(options: {
  readonly getConfiguredRoots?: () => readonly WorkspaceRootSpec[];
  readonly getHerdrCoreBridge?: () => HerdrCoreLocalBridge | undefined;
}): Promise<readonly ResolvedWorkspaceRoot[]> {
  const candidates: WorkspaceRootSpec[] = [];
  if (options.getConfiguredRoots) {
    for (const spec of options.getConfiguredRoots()) {
      if (spec.path && spec.path.trim().length > 0) {
        candidates.push({
          ...spec,
          source: spec.source ?? "configured",
        });
      }
    }
  }

  const herdrCwds = await queryHerdrTerminalCwds(
    options.getHerdrCoreBridge?.(),
  );
  for (const cwd of herdrCwds) {
    candidates.push({ path: cwd, source: "herdr" });
  }

  const seen = new Map<string, ResolvedWorkspaceRoot>();
  for (const spec of candidates) {
    if (seen.size >= MAX_WORKSPACES) break;
    const rawPath = spec.path.trim();
    if (spec.source === "herdr" && isDisallowedAutoWorkspaceRoot(rawPath)) {
      continue;
    }
    let candidateReal: string;
    try {
      candidateReal = await fsp.realpath(rawPath);
      if (!(await fsp.stat(candidateReal)).isDirectory()) continue;
    } catch {
      continue;
    }

    if (
      spec.source === "herdr" &&
      isDisallowedAutoWorkspaceRoot(candidateReal)
    ) {
      continue;
    }

    // Elevate herdr subdirectories to git toplevel while keeping sensitive roots excluded.
    const rootReal =
      spec.source === "herdr"
        ? ((await resolveGitTopLevel(candidateReal)) ?? candidateReal)
        : candidateReal;

    if (spec.source === "herdr" && isDisallowedAutoWorkspaceRoot(rootReal)) {
      continue;
    }

    const id = workspaceIdForRealPath(rootReal);
    if (seen.has(id)) continue;
    const base = path.basename(rootReal) || rootReal;
    seen.set(id, {
      id,
      name: spec.name?.trim() || base,
      rootReal,
      rootBasename: base,
      source: spec.source ?? "configured",
    });
  }

  return [...seen.values()];
}

interface GitHeaderSummary {
  readonly isGit: boolean;
  readonly branch: string;
  readonly headSha: string;
  readonly headSubject: string;
  readonly ahead: number;
  readonly behind: number;
  readonly files: readonly WorkspaceGitFileChange[];
}

function normalizeScopedGitStatusPath(rawPath: string): string | undefined {
  let decoded = rawPath;
  if (decoded.startsWith('"') && decoded.endsWith('"')) {
    const parsed = parseCQuotedToken(decoded, 0);
    if (!parsed || parsed.nextIdx !== decoded.length) return undefined;
    decoded = parsed.value;
  }
  const clean = decoded.replace(/^\/+/u, "");
  if (
    !clean ||
    clean === "." ||
    clean === ".." ||
    clean.startsWith("../") ||
    clean.includes("/../") ||
    clean.endsWith("/..")
  ) {
    return undefined;
  }
  if (hasGitInternalSegment(clean)) return undefined;
  return clean;
}

function parsePorcelainV2Status(stdout: string): {
  readonly branch: string;
  readonly headSha: string;
  readonly ahead: number;
  readonly behind: number;
  readonly files: WorkspaceGitFileChange[];
} {
  let branch = "";
  let headSha = "";
  let ahead = 0;
  let behind = 0;
  const files: WorkspaceGitFileChange[] = [];

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      if (oid !== "(initial)") headSha = oid;
    } else if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/u.exec(line);
      if (m) {
        ahead = Number.parseInt(m[1]!, 10) || 0;
        behind = Number.parseInt(m[2]!, 10) || 0;
      }
    } else if (line.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const parts = line.split(" ");
      if (parts.length >= 9) {
        const xy = parts[1]!;
        const idx = xy[0] ?? ".";
        const wt = xy[1] ?? ".";
        const filePath = normalizeScopedGitStatusPath(parts.slice(8).join(" "));
        if (!filePath) continue;
        files.push({
          path: filePath,
          index_status: idx,
          worktree_status: wt,
          staged: idx !== ".",
          untracked: false,
        });
      }
    } else if (line.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path\torigPath
      const tabIdx = line.indexOf("\t");
      const left = tabIdx === -1 ? line : line.slice(0, tabIdx);
      const rawOrigPath = tabIdx === -1 ? undefined : line.slice(tabIdx + 1);
      const parts = left.split(" ");
      if (parts.length >= 10) {
        const xy = parts[1]!;
        const idx = xy[0] ?? ".";
        const wt = xy[1] ?? ".";
        const filePath = normalizeScopedGitStatusPath(parts.slice(9).join(" "));
        if (!filePath) continue;
        const origPath = rawOrigPath
          ? normalizeScopedGitStatusPath(rawOrigPath)
          : undefined;
        files.push({
          path: filePath,
          ...(origPath ? { orig_path: origPath } : {}),
          index_status: idx,
          worktree_status: wt,
          staged: idx !== ".",
          untracked: false,
        });
      }
    } else if (line.startsWith("u ")) {
      const parts = line.split(" ");
      if (parts.length >= 11) {
        const xy = parts[1]!;
        const filePath = normalizeScopedGitStatusPath(
          parts.slice(10).join(" "),
        );
        if (!filePath) continue;
        files.push({
          path: filePath,
          index_status: xy[0] ?? "U",
          worktree_status: xy[1] ?? "U",
          staged: true,
          untracked: false,
        });
      }
    } else if (line.startsWith("? ")) {
      const filePath = normalizeScopedGitStatusPath(line.slice(2));
      if (filePath) {
        files.push({
          path: filePath,
          index_status: "?",
          worktree_status: "?",
          staged: false,
          untracked: true,
        });
      }
    }
  }
  return { branch, headSha, ahead, behind, files };
}

function parseNumstatMap(
  stdout: string,
): Map<string, { readonly additions: number; readonly deletions: number }> {
  const stats = new Map<
    string,
    { readonly additions: number; readonly deletions: number }
  >();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = Number.parseInt(parts[0]!, 10);
    const del = Number.parseInt(parts[1]!, 10);
    const filePath = parts[parts.length - 1]!;
    if (!Number.isFinite(add) || !Number.isFinite(del) || !filePath) continue;
    const prev = stats.get(filePath);
    stats.set(filePath, {
      additions: (prev?.additions ?? 0) + add,
      deletions: (prev?.deletions ?? 0) + del,
    });
  }
  return stats;
}

async function readGitHeaderSummary(
  rootReal: string,
): Promise<GitHeaderSummary> {
  const statusRes = await runGit(rootReal, [
    "status",
    "--porcelain=v2",
    "--branch",
    "--",
    ".",
  ]);
  if (!statusRes.ok) {
    return {
      isGit: false,
      branch: "",
      headSha: "",
      headSubject: "",
      ahead: 0,
      behind: 0,
      files: [],
    };
  }
  const parsed = parsePorcelainV2Status(statusRes.stdout);
  let headSubject = "";
  if (parsed.headSha) {
    const logRes = await runGit(rootReal, [
      "log",
      "-1",
      "--format=%s",
      "--",
      ".",
    ]);
    if (logRes.ok) {
      headSubject = logRes.stdout.trim();
    }
  }
  return {
    isGit: true,
    branch: parsed.branch,
    headSha: parsed.headSha,
    headSubject,
    ahead: parsed.ahead,
    behind: parsed.behind,
    files: parsed.files,
  };
}

function formatDisplayPath(realPath: string): string {
  const home = os.homedir();
  if (home && (realPath === home || realPath.startsWith(home + path.sep))) {
    const rest = realPath.slice(home.length).split(path.sep).join("/");
    return `~${rest}`;
  }
  return realPath.split(path.sep).join("/");
}

export async function summarizeWorkspace(
  ws: ResolvedWorkspaceRoot,
): Promise<WorkspaceSummary> {
  const git = await readGitHeaderSummary(ws.rootReal);
  return {
    id: ws.id,
    name: ws.name,
    root_name: ws.rootBasename,
    display_path: formatDisplayPath(ws.rootReal),
    source: ws.source,
    is_git: git.isGit,
    branch: git.branch,
    head_sha: git.headSha ? git.headSha.slice(0, 8) : "",
    head_subject: git.headSubject,
    dirty_count: git.files.length,
    ahead: git.ahead,
    behind: git.behind,
  };
}

export async function listWorkspaceTree(
  ws: ResolvedWorkspaceRoot,
  relPath: string | null | undefined,
  queryFilter: string | null | undefined,
): Promise<WorkspaceInspectResult<WorkspaceTreeResponse>> {
  if (hasSensitiveDirectorySegment(ws.rootReal)) {
    return {
      ok: false,
      status: 403,
      code: "SENSITIVE_FILE_BLOCKED",
      message:
        "Sensitive credential directories cannot be listed over companion gateway.",
    };
  }
  const resolved = await resolveConfinedTargetAsync(ws.rootReal, relPath);
  if (!resolved.ok) return resolved;

  let st: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    st = await fsp.stat(resolved.realPath);
  } catch {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Directory not found.",
    };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      status: 400,
      code: "NOT_A_DIRECTORY",
      message: "Target path is not a directory.",
    };
  }

  const filterNeedle = (queryFilter ?? "").trim().slice(0, 120).toLowerCase();
  const entries: WorkspaceTreeEntry[] = [];
  let truncated = false;

  if (filterNeedle) {
    // Bounded recursive search under resolved.realPath with visited canonical directory tracking
    // so symlink loops cannot explode or duplicate search results.
    const SKIP_DIRS = new Set([
      ".git",
      "node_modules",
      "dist",
      "build",
      "target",
      ".next",
      ".turbo",
      ".cache",
      "__pycache__",
    ]);
    const MAX_SEARCH_VISITED_DIRS = 120;
    const visitedRealDirs = new Set<string>([resolved.realPath]);
    const queue: Array<{ absDir: string; relDir: string }> = [
      { absDir: resolved.realPath, relDir: resolved.relPath },
    ];
    let visitedDirs = 0;

    while (queue.length > 0 && visitedDirs < MAX_SEARCH_VISITED_DIRS) {
      const cur = queue.shift()!;
      visitedDirs += 1;
      let dirents: Dirent[];
      try {
        dirents = await fsp.readdir(cur.absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const dirent of dirents) {
        const name = String(dirent.name);
        const canonicalLower =
          canonicalizeSegmentForSecurityCheck(name).toLowerCase();
        if (canonicalLower === ".git") continue;
        const entryRel = cur.relDir ? `${cur.relDir}/${name}` : name;
        if (!normalizeWorkspaceRelPath(entryRel).ok) continue;
        const entryAbs = path.join(cur.absDir, name);
        let kind: "dir" | "file";
        let sizeBytes = 0;
        let modifiedAt: string;
        let targetRel = entryRel;
        let dirReal = "";
        let isHardlink = false;
        try {
          const lst = await fsp.lstat(entryAbs);
          if (lst.isSymbolicLink()) {
            const targetReal = await fsp.realpath(entryAbs);
            if (!isInsideRoot(ws.rootReal, targetReal)) continue;
            targetRel = path
              .relative(ws.rootReal, targetReal)
              .split(path.sep)
              .join("/");
            if (
              hasGitInternalSegment(targetRel) ||
              !normalizeWorkspaceRelPath(targetRel).ok
            ) {
              continue;
            }
            const tst = await fsp.stat(targetReal);
            if (tst.isDirectory()) {
              kind = "dir";
              dirReal = targetReal;
            } else if (tst.isFile()) {
              kind = "file";
              sizeBytes = tst.size;
              isHardlink = isHardlinkedRegularFile(tst);
            } else {
              continue;
            }
            modifiedAt = tst.mtime.toISOString();
          } else if (lst.isDirectory()) {
            kind = "dir";
            dirReal = await fsp.realpath(entryAbs);
            modifiedAt = lst.mtime.toISOString();
          } else if (lst.isFile()) {
            kind = "file";
            sizeBytes = lst.size;
            isHardlink = isHardlinkedRegularFile(lst);
            modifiedAt = lst.mtime.toISOString();
          } else {
            continue;
          }
        } catch {
          continue;
        }

        if (
          kind === "dir" &&
          !SKIP_DIRS.has(canonicalLower) &&
          !hasSensitiveDirectorySegment(entryRel) &&
          !hasSensitiveDirectorySegment(targetRel) &&
          dirReal &&
          !visitedRealDirs.has(dirReal)
        ) {
          visitedRealDirs.add(dirReal);
          queue.push({ absDir: entryAbs, relDir: entryRel });
        }
        if (
          name.toLowerCase().includes(filterNeedle) ||
          entryRel.toLowerCase().includes(filterNeedle)
        ) {
          entries.push({
            name,
            path: entryRel,
            kind,
            size_bytes: sizeBytes,
            modified_at: modifiedAt,
            restricted:
              kind === "file" &&
              (isHardlink ||
                isSensitiveFilePath(entryRel) ||
                isSensitiveFilePath(targetRel)),
          });
          if (entries.length > MAX_TREE_ENTRIES) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }
    if (queue.length > 0 && visitedDirs >= MAX_SEARCH_VISITED_DIRS) {
      truncated = true;
    }
  } else {
    let dirents: Dirent[];
    try {
      dirents = await fsp.readdir(resolved.realPath, { withFileTypes: true });
    } catch {
      return {
        ok: false,
        status: 403,
        code: "READ_FAILED",
        message: "Unable to list workspace directory.",
      };
    }

    for (const dirent of dirents) {
      const name = String(dirent.name);
      const canonicalLower =
        canonicalizeSegmentForSecurityCheck(name).toLowerCase();
      if (canonicalLower === ".git") continue;

      const entryRel = resolved.relPath ? `${resolved.relPath}/${name}` : name;
      if (!normalizeWorkspaceRelPath(entryRel).ok) continue;
      const entryAbs = path.join(resolved.realPath, name);
      let kind: "dir" | "file";
      let sizeBytes = 0;
      let modifiedAt: string;
      let targetRel = entryRel;
      let isHardlink = false;

      try {
        const lst = await fsp.lstat(entryAbs);
        if (lst.isSymbolicLink()) {
          // Hide symlinks that escape the workspace root or point into .git metadata.
          const targetReal = await fsp.realpath(entryAbs);
          if (!isInsideRoot(ws.rootReal, targetReal)) continue;
          targetRel = path
            .relative(ws.rootReal, targetReal)
            .split(path.sep)
            .join("/");
          if (
            hasGitInternalSegment(targetRel) ||
            !normalizeWorkspaceRelPath(targetRel).ok
          ) {
            continue;
          }
          const tst = await fsp.stat(targetReal);
          if (tst.isDirectory()) {
            kind = "dir";
          } else if (tst.isFile()) {
            kind = "file";
            sizeBytes = tst.size;
            isHardlink = isHardlinkedRegularFile(tst);
          } else {
            continue;
          }
          modifiedAt = tst.mtime.toISOString();
        } else if (lst.isDirectory()) {
          kind = "dir";
          modifiedAt = lst.mtime.toISOString();
        } else if (lst.isFile()) {
          kind = "file";
          sizeBytes = lst.size;
          isHardlink = isHardlinkedRegularFile(lst);
          modifiedAt = lst.mtime.toISOString();
        } else {
          continue;
        }
      } catch {
        continue;
      }

      entries.push({
        name,
        path: entryRel,
        kind,
        size_bytes: sizeBytes,
        modified_at: modifiedAt,
        restricted:
          kind === "file" &&
          (isHardlink ||
            isSensitiveFilePath(entryRel) ||
            isSensitiveFilePath(targetRel)),
      });
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  const totalEntries = entries.length;
  if (totalEntries > MAX_TREE_ENTRIES) {
    truncated = true;
  }
  const bounded = truncated ? entries.slice(0, MAX_TREE_ENTRIES) : entries;
  const parentPath =
    resolved.relPath === ""
      ? ""
      : resolved.relPath.includes("/")
        ? resolved.relPath.slice(0, resolved.relPath.lastIndexOf("/"))
        : "";

  return {
    ok: true,
    data: {
      workspace_id: ws.id,
      path: resolved.relPath,
      parent_path: parentPath,
      entries: bounded,
      total_entries: totalEntries,
      truncated,
    },
  };
}

export async function readWorkspaceFile(
  ws: ResolvedWorkspaceRoot,
  relPath: string | null | undefined,
  requestedMaxBytes?: number,
): Promise<WorkspaceInspectResult<WorkspaceFileResponse>> {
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
    hasSensitiveDirectorySegment(ws.rootReal) ||
    isSensitiveFilePath(norm.relPath)
  ) {
    return {
      ok: false,
      status: 403,
      code: "SENSITIVE_FILE_BLOCKED",
      message:
        "Sensitive credential files cannot be read over companion gateway.",
    };
  }

  const resolved = await resolveConfinedTargetAsync(ws.rootReal, norm.relPath);
  if (!resolved.ok) return resolved;

  // Re-check resolved basename in case a non-sensitive symlink points to .env or a private key.
  if (isSensitiveFilePath(resolved.relFromRoot)) {
    return {
      ok: false,
      status: 403,
      code: "SENSITIVE_FILE_BLOCKED",
      message:
        "Sensitive credential files cannot be read over companion gateway.",
    };
  }

  const maxBytes =
    requestedMaxBytes !== undefined && Number.isFinite(requestedMaxBytes)
      ? Math.max(
          MIN_FILE_READ_BYTES,
          Math.min(MAX_FILE_READ_BYTES, Math.floor(requestedMaxBytes)),
        )
      : MAX_FILE_READ_BYTES;

  const readRes = await readConfinedRegularFileAsync(
    resolved.realPath,
    maxBytes,
  );
  if (!readRes.ok) return readRes;

  const slice = readRes.bytes;
  const sniffLen = Math.min(slice.byteLength, BINARY_SNIFF_BYTES);
  let isBinary = false;
  for (let i = 0; i < sniffLen; i += 1) {
    if (slice[i] === 0) {
      isBinary = true;
      break;
    }
  }

  const name = path.basename(resolved.relPath);
  if (isBinary) {
    return {
      ok: true,
      data: {
        workspace_id: ws.id,
        path: resolved.relPath,
        name,
        size_bytes: readRes.sizeBytes,
        line_count: 0,
        language: "binary",
        is_binary: true,
        truncated: false,
        content: "",
      },
    };
  }

  const truncated = readRes.sizeBytes > slice.byteLength;
  const content = slice.toString("utf8");
  const lineCount =
    content.length === 0 ? 0 : content.replace(/\n$/u, "").split("\n").length;

  return {
    ok: true,
    data: {
      workspace_id: ws.id,
      path: resolved.relPath,
      name,
      size_bytes: readRes.sizeBytes,
      line_count: lineCount,
      language: inferLanguage(name),
      is_binary: false,
      truncated,
      content,
    },
  };
}

function parseCQuotedToken(
  input: string,
  startIdx: number,
): { readonly value: string; readonly nextIdx: number } | undefined {
  if (input[startIdx] !== '"') return undefined;
  const bytes: number[] = [];
  let i = startIdx + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') {
      return { value: Buffer.from(bytes).toString("utf8"), nextIdx: i + 1 };
    }
    if (ch === "\\") {
      i += 1;
      if (i >= input.length) return undefined;
      const esc = input[i]!;
      if (esc >= "0" && esc <= "7") {
        const oct = input.slice(i, i + 3);
        if (!/^[0-7]{3}$/u.test(oct)) return undefined;
        bytes.push(Number.parseInt(oct, 8));
        i += 3;
        continue;
      }
      const simple: Record<string, number> = {
        a: 0x07,
        b: 0x08,
        f: 0x0c,
        n: 0x0a,
        r: 0x0d,
        t: 0x09,
        v: 0x0b,
        '"': 0x22,
        "\\": 0x5c,
      };
      const mapped = simple[esc];
      if (mapped === undefined) return undefined;
      bytes.push(mapped);
      i += 1;
      continue;
    }
    const encoded = Buffer.from(ch, "utf8");
    for (const b of encoded) bytes.push(b);
    i += 1;
  }
  return undefined;
}

function stripDiffSidePrefix(
  token: string,
  prefix: "a/" | "b/",
): string | undefined {
  if (!token.startsWith(prefix)) return undefined;
  const rest = token.slice(prefix.length);
  return rest.length > 0 ? rest : undefined;
}

export function parseGitDiffHeaderPaths(
  line: string,
): readonly [string, string] | undefined {
  if (!line.startsWith("diff --git ")) return undefined;
  const rest = line.slice("diff --git ".length);
  if (!rest) return undefined;

  // Case 1: Left side is C-quoted ("a/...").
  if (rest.startsWith('"')) {
    const left = parseCQuotedToken(rest, 0);
    if (!left || rest[left.nextIdx] !== " ") return undefined;
    const rightStart = left.nextIdx + 1;
    let rightVal: string;
    if (rest[rightStart] === '"') {
      const right = parseCQuotedToken(rest, rightStart);
      if (!right || right.nextIdx !== rest.length) return undefined;
      rightVal = right.value;
    } else {
      rightVal = rest.slice(rightStart);
    }
    const aPath = stripDiffSidePrefix(left.value, "a/");
    const bPath = stripDiffSidePrefix(rightVal, "b/");
    if (!aPath || !bPath) return undefined;
    return [aPath, bPath];
  }

  // Case 2: Left side unquoted, right side C-quoted (a/... "b/...").
  if (rest.endsWith('"')) {
    const splitIdx = rest.lastIndexOf(' "b/');
    if (splitIdx <= 0) return undefined;
    const leftVal = rest.slice(0, splitIdx);
    const right = parseCQuotedToken(rest, splitIdx + 1);
    if (!right || right.nextIdx !== rest.length) return undefined;
    const aPath = stripDiffSidePrefix(leftVal, "a/");
    const bPath = stripDiffSidePrefix(right.value, "b/");
    if (!aPath || !bPath) return undefined;
    return [aPath, bPath];
  }

  // Case 3: Both sides unquoted (a/<left> b/<right>).
  if (!rest.startsWith("a/")) return undefined;
  const candidates: Array<readonly [string, string]> = [];
  let searchFrom = 2;
  while (searchFrom < rest.length) {
    const sepIdx = rest.indexOf(" b/", searchFrom);
    if (sepIdx === -1) break;
    const aPath = rest.slice(2, sepIdx);
    const bPath = rest.slice(sepIdx + 3);
    if (aPath && bPath) {
      candidates.push([aPath, bPath]);
    }
    searchFrom = sepIdx + 1;
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  if (candidates.length > 1) {
    // Disambiguate identical-path edits unambiguously (a/foo b/bar b/foo b/bar).
    const exact = candidates.filter(([a, b]) => a === b);
    if (exact.length === 1) {
      return exact[0];
    }
  }
  return undefined;
}

function isBlockedDiffPath(relPath: string): boolean {
  if (
    !relPath ||
    relPath === ".." ||
    relPath.startsWith("../") ||
    relPath.includes("/../") ||
    relPath.startsWith("/")
  ) {
    return true;
  }
  return hasGitInternalSegment(relPath) || isSensitiveFilePath(relPath);
}

function parseSingleDiffPathToken(raw: string): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith('"')) {
    const parsed = parseCQuotedToken(raw, 0);
    if (!parsed || parsed.nextIdx !== raw.length) return undefined;
    return parsed.value || undefined;
  }
  return raw;
}

export function parseCombinedDiffHeaderPath(line: string): string | undefined {
  let rest: string;
  if (line.startsWith("diff --cc ")) {
    rest = line.slice("diff --cc ".length);
  } else if (line.startsWith("diff --combined ")) {
    rest = line.slice("diff --combined ".length);
  } else {
    return undefined;
  }
  return parseSingleDiffPathToken(rest);
}

function collectDiffHeaderPaths(rawDiff: string): Set<string> {
  const paths = new Set<string>();
  for (const line of rawDiff.split("\n")) {
    if (line.startsWith("* Unmerged path ")) {
      const unmerged = parseSingleDiffPathToken(
        line.slice("* Unmerged path ".length).trim(),
      );
      if (unmerged) paths.add(unmerged);
    } else if (line.startsWith("diff --git ")) {
      const parsed = parseGitDiffHeaderPaths(line);
      if (parsed) {
        paths.add(parsed[0]);
        paths.add(parsed[1]);
      }
    } else if (
      line.startsWith("diff --cc ") ||
      line.startsWith("diff --combined ")
    ) {
      const combinedPath = parseCombinedDiffHeaderPath(line);
      if (combinedPath) paths.add(combinedPath);
    }
  }
  return paths;
}

export function filterSensitiveDiffSections(
  rawDiff: string,
  extraBlockedPaths?: ReadonlySet<string>,
): string {
  if (!rawDiff) return "";
  const isBlocked = (relPath: string): boolean =>
    isBlockedDiffPath(relPath) || Boolean(extraBlockedPaths?.has(relPath));
  const lines = rawDiff.split("\n");
  const out: string[] = [];
  // Fail closed until a verified safe diff section header begins.
  let skipSection = true;
  for (const line of lines) {
    if (line.startsWith("* Unmerged path ")) {
      skipSection = true;
      const unmerged = parseSingleDiffPathToken(
        line.slice("* Unmerged path ".length).trim(),
      );
      if (unmerged && !isBlocked(unmerged)) {
        out.push(line);
      }
      continue;
    }
    if (/^diff\s+/u.test(line)) {
      if (line.startsWith("diff --git ")) {
        const parsed = parseGitDiffHeaderPaths(line);
        // Fail closed: if a diff header cannot be parsed unambiguously, drop the section.
        if (!parsed) {
          skipSection = true;
        } else {
          skipSection = isBlocked(parsed[0]) || isBlocked(parsed[1]);
        }
      } else if (
        line.startsWith("diff --cc ") ||
        line.startsWith("diff --combined ")
      ) {
        const combinedPath = parseCombinedDiffHeaderPath(line);
        skipSection = !combinedPath || isBlocked(combinedPath);
      } else {
        // Any unrecognized diff header format fails closed.
        skipSection = true;
      }
    }
    if (!skipSection) {
      out.push(line);
    }
  }
  return out.join("\n");
}

export async function inspectWorkspaceGit(
  ws: ResolvedWorkspaceRoot,
  options: {
    readonly diffPath?: string | null;
    readonly staged?: boolean;
  } = {},
): Promise<WorkspaceInspectResult<WorkspaceGitResponse>> {
  if (hasSensitiveDirectorySegment(ws.rootReal)) {
    return {
      ok: false,
      status: 403,
      code: "SENSITIVE_FILE_BLOCKED",
      message:
        "Sensitive credential directories cannot be inspected over companion gateway.",
    };
  }
  const staged = Boolean(options.staged);
  let diffRelPath = "";
  if (typeof options.diffPath === "string" && options.diffPath.length > 0) {
    const norm = normalizeWorkspaceRelPath(options.diffPath);
    if (!norm.ok) return norm;
    if (norm.relPath.startsWith("-") || norm.relPath.startsWith(":")) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Diff path cannot begin with '-' or Git pathspec magic ':'.",
      };
    }
    if (isSensitiveFilePath(norm.relPath)) {
      return {
        ok: false,
        status: 403,
        code: "SENSITIVE_FILE_BLOCKED",
        message:
          "Sensitive credential files cannot be diffed over companion gateway.",
      };
    }
    if (norm.relPath) {
      // If the file exists on disk (not deleted), verify hardlink and symlink confinement.
      const candidateAbs = path.join(ws.rootReal, norm.relPath);
      let existsOnDisk = false;
      try {
        const lst = await fsp.lstat(candidateAbs);
        if (isHardlinkedRegularFile(lst)) {
          return {
            ok: false,
            status: 403,
            code: "FORBIDDEN_PATH",
            message: "Hardlinked files cannot be diffed.",
          };
        }
        existsOnDisk = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return {
            ok: false,
            status: 403,
            code: "PATH_OUTSIDE_WORKSPACE",
            message: "Unable to verify diff target path confinement.",
          };
        }
      }
      if (existsOnDisk) {
        const confined = await resolveConfinedTargetAsync(
          ws.rootReal,
          norm.relPath,
        );
        if (!confined.ok) return confined;
        if (isSensitiveFilePath(confined.relFromRoot)) {
          return {
            ok: false,
            status: 403,
            code: "SENSITIVE_FILE_BLOCKED",
            message:
              "Sensitive credential files cannot be diffed over companion gateway.",
          };
        }
      }
    }
    diffRelPath = norm.relPath;
  }

  const header = await readGitHeaderSummary(ws.rootReal);
  if (!header.isGit) {
    return {
      ok: true,
      data: {
        workspace_id: ws.id,
        is_git: false,
        branch: "",
        head_sha: "",
        head_subject: "",
        ahead: 0,
        behind: 0,
        dirty_count: 0,
        files: [],
        commits: [],
        diff_path: diffRelPath,
        staged,
        diff: "",
        diff_truncated: false,
      },
    };
  }

  // Merge unstaged + staged numstat counts scoped strictly to ws.rootReal.
  const [wtStat, cachedStat, logRes] = await Promise.all([
    runGit(ws.rootReal, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--relative",
      "--numstat",
      "--",
      ".",
    ]),
    runGit(ws.rootReal, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--relative",
      "--cached",
      "--numstat",
      "--",
      ".",
    ]),
    runGit(ws.rootReal, [
      "log",
      `-n`,
      String(MAX_GIT_COMMITS),
      "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI",
      "--",
      ".",
    ]),
  ]);

  const numstats = new Map<
    string,
    { readonly additions: number; readonly deletions: number }
  >();
  for (const res of [wtStat, cachedStat]) {
    if (!res.ok) continue;
    for (const [k, v] of parseNumstatMap(res.stdout)) {
      const prev = numstats.get(k);
      numstats.set(k, {
        additions: (prev?.additions ?? 0) + v.additions,
        deletions: (prev?.deletions ?? 0) + v.deletions,
      });
    }
  }

  const files: WorkspaceGitFileChange[] = header.files.map((f) => {
    const stat = numstats.get(f.path);
    return stat
      ? { ...f, additions: stat.additions, deletions: stat.deletions }
      : f;
  });

  const commits: WorkspaceGitCommit[] = [];
  if (logRes.ok) {
    for (const line of logRes.stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\x1f");
      if (parts.length < 5) continue;
      commits.push({
        sha: parts[0]!,
        short_sha: parts[1]!,
        subject: parts[2]!,
        author: parts[3]!,
        committed_at: parts[4]!,
      });
    }
  }

  let diffText = "";
  let diffTruncated = false;

  const targetChange = diffRelPath
    ? files.find((f) => f.path === diffRelPath)
    : undefined;

  if (diffRelPath && targetChange?.untracked) {
    // Reuse confined file reader for untracked files so symlink/sensitive/binary guards always hold.
    const fileRes = await readWorkspaceFile(
      ws,
      diffRelPath,
      MAX_GIT_DIFF_BYTES,
    );
    if (!fileRes.ok) return fileRes;
    if (fileRes.data.is_binary) {
      diffText = `Binary untracked file: ${diffRelPath} (${fileRes.data.size_bytes} bytes)`;
    } else {
      const lines = fileRes.data.content.split("\n");
      const rendered = [
        `diff --git a/${diffRelPath} b/${diffRelPath}`,
        "new file",
        "--- /dev/null",
        `+++ b/${diffRelPath}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((l) => `+${l}`),
      ].join("\n");
      const bounded = truncateUtf8(rendered, MAX_GIT_DIFF_BYTES);
      diffText = bounded.text;
      diffTruncated = fileRes.data.truncated || bounded.truncated;
    }
  } else {
    const diffArgs = [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--relative",
    ];
    if (staged) diffArgs.push("--cached");
    diffArgs.push("--", diffRelPath || ".");
    const diffRes = await runGitDiffBounded(
      ws.rootReal,
      diffArgs,
      MAX_GIT_DIFF_CAPTURE_BYTES,
    );
    if (diffRes.ok) {
      const extraBlocked = new Set<string>();
      for (const candidatePath of collectDiffHeaderPaths(diffRes.stdout)) {
        if (isBlockedDiffPath(candidatePath)) continue;
        if (
          await isUnsafeWorkingTreeDiffTargetAsync(ws.rootReal, candidatePath)
        ) {
          extraBlocked.add(candidatePath);
        }
      }
      const sanitized = filterSensitiveDiffSections(
        diffRes.stdout,
        extraBlocked,
      );
      const bounded = truncateUtf8(sanitized, MAX_GIT_DIFF_BYTES);
      diffText = bounded.text;
      diffTruncated = diffRes.capped || bounded.truncated;
    }
  }

  return {
    ok: true,
    data: {
      workspace_id: ws.id,
      is_git: true,
      branch: header.branch,
      head_sha: header.headSha ? header.headSha.slice(0, 8) : "",
      head_subject: header.headSubject,
      ahead: header.ahead,
      behind: header.behind,
      dirty_count: files.length,
      files,
      commits,
      diff_path: diffRelPath,
      staged,
      diff: diffText,
      diff_truncated: diffTruncated,
    },
  };
}
