import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  type Dirent,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";

const execFileAsync = promisify(execFile);

export const MAX_WORKSPACES = 32;
export const MAX_TREE_ENTRIES = 300;
export const MAX_FILE_READ_BYTES = 256 * 1024;
export const MIN_FILE_READ_BYTES = 1024;
export const MAX_GIT_DIFF_BYTES = 256 * 1024;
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

export interface WorkspaceInspectError {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export type WorkspaceInspectResult<T> =
  | { readonly ok: true; readonly data: T }
  | WorkspaceInspectError;

const SENSITIVE_EXACT_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "devices.json",
  "device-sessions.json",
  "local-account.json",
  "local-identity.key",
  "secrets.json",
  "secret.json",
  "master.key",
  "service-account.json",
]);

const SENSITIVE_ALLOWED_ENV_EXAMPLES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.defaults",
]);

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks"]);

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

export function workspaceIdForRealPath(realPath: string): string {
  const digest = createHash("sha256")
    .update(realPath, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `ws_${digest}`;
}

export function isSensitiveFilePath(relPath: string): boolean {
  const segments = relPath.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const base = segments[segments.length - 1]!.toLowerCase();
  if (SENSITIVE_ALLOWED_ENV_EXAMPLES.has(base)) {
    return false;
  }
  if (SENSITIVE_EXACT_NAMES.has(base)) {
    return true;
  }
  if (base.startsWith(".env.")) {
    return true;
  }
  if (
    base.startsWith("id_rsa.") ||
    base.startsWith("id_ed25519.") ||
    base.startsWith("id_ecdsa.")
  ) {
    return !base.endsWith(".pub");
  }
  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  return false;
}

export function normalizeWorkspaceRelPath(
  rawPath: string | null | undefined,
): { readonly ok: true; readonly relPath: string } | WorkspaceInspectError {
  const raw = (rawPath ?? "").trim();
  if (raw === "" || raw === ".") {
    return { ok: true, relPath: "" };
  }
  // Reject control characters, backslashes, absolute roots, or Windows drive letters.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/u.test(raw)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path contains disallowed characters.",
    };
  }
  if (raw.startsWith("/") || /^[A-Za-z]:/u.test(raw)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path must be relative.",
    };
  }
  const parts = raw.split("/").filter((seg) => seg.length > 0);
  for (const seg of parts) {
    if (seg === "." || seg === "..") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Path traversal segments are not permitted.",
      };
    }
    if (seg.toLowerCase() === ".git") {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
        message: "Git internal metadata cannot be accessed directly.",
      };
    }
  }
  return { ok: true, relPath: parts.join("/") };
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  if (targetReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return targetReal.startsWith(prefix);
}

export function resolveConfinedTarget(
  rootReal: string,
  rawRelPath: string | null | undefined,
):
  | {
      readonly ok: true;
      readonly relPath: string;
      readonly absPath: string;
      readonly realPath: string;
    }
  | WorkspaceInspectError {
  const norm = normalizeWorkspaceRelPath(rawRelPath);
  if (!norm.ok) return norm;
  const absPath =
    norm.relPath === "" ? rootReal : path.join(rootReal, norm.relPath);
  if (!isInsideRoot(rootReal, path.resolve(absPath))) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Target path resolves outside the workspace root.",
    };
  }
  let realPath: string;
  try {
    realPath = realpathSync(absPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Target path was not found in workspace.",
      };
    }
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Unable to verify target path confinement.",
    };
  }
  if (!isInsideRoot(rootReal, realPath)) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Symlink resolves outside the workspace root.",
    };
  }
  return { ok: true, relPath: norm.relPath, absPath, realPath };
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

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<
  { readonly ok: true; readonly stdout: string } | { readonly ok: false }
> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["--no-pager", "-c", "core.quotepath=false", ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
    return { ok: true, stdout };
  } catch {
    return { ok: false };
  }
}

async function resolveGitTopLevel(
  dirReal: string,
): Promise<string | undefined> {
  const res = await runGit(dirReal, ["rev-parse", "--show-toplevel"]);
  if (!res.ok) return undefined;
  const top = res.stdout.trim();
  if (!top) return undefined;
  try {
    return realpathSync(top);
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
    let candidateReal: string;
    try {
      candidateReal = realpathSync(spec.path.trim());
      if (!statSync(candidateReal).isDirectory()) continue;
    } catch {
      continue;
    }

    // For herdr terminal subdirectories, elevate to git toplevel when inside a git repo.
    const rootReal =
      spec.source === "herdr"
        ? ((await resolveGitTopLevel(candidateReal)) ?? candidateReal)
        : candidateReal;

    if (seen.has(rootReal)) continue;
    const base = path.basename(rootReal) || rootReal;
    seen.set(rootReal, {
      id: workspaceIdForRealPath(rootReal),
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
        const filePath = parts.slice(8).join(" ");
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
      const origPath = tabIdx === -1 ? undefined : line.slice(tabIdx + 1);
      const parts = left.split(" ");
      if (parts.length >= 10) {
        const xy = parts[1]!;
        const idx = xy[0] ?? ".";
        const wt = xy[1] ?? ".";
        const filePath = parts.slice(9).join(" ");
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
        const filePath = parts.slice(10).join(" ");
        files.push({
          path: filePath,
          index_status: xy[0] ?? "U",
          worktree_status: xy[1] ?? "U",
          staged: true,
          untracked: false,
        });
      }
    } else if (line.startsWith("? ")) {
      const filePath = line.slice(2);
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
    const logRes = await runGit(rootReal, ["log", "-1", "--format=%s"]);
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

export function listWorkspaceTree(
  ws: ResolvedWorkspaceRoot,
  relPath: string | null | undefined,
  queryFilter: string | null | undefined,
): WorkspaceInspectResult<WorkspaceTreeResponse> {
  const resolved = resolveConfinedTarget(ws.rootReal, relPath);
  if (!resolved.ok) return resolved;

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(resolved.realPath);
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
    // Bounded recursive search under resolved.realPath so mobile file search finds nested files cleanly.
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
    const queue: Array<{ absDir: string; relDir: string }> = [
      { absDir: resolved.realPath, relDir: resolved.relPath },
    ];
    let visitedDirs = 0;

    while (queue.length > 0 && visitedDirs < MAX_SEARCH_VISITED_DIRS) {
      const cur = queue.shift()!;
      visitedDirs += 1;
      let dirents: Dirent[];
      try {
        dirents = readdirSync(cur.absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const dirent of dirents) {
        const name = String(dirent.name);
        if (name === ".git") continue;
        const entryRel = cur.relDir ? `${cur.relDir}/${name}` : name;
        const entryAbs = path.join(cur.absDir, name);
        let kind: "dir" | "file";
        let sizeBytes = 0;
        let modifiedAt: string;
        try {
          const lst = lstatSync(entryAbs);
          if (lst.isSymbolicLink()) {
            const targetReal = realpathSync(entryAbs);
            if (!isInsideRoot(ws.rootReal, targetReal)) continue;
            const tst = statSync(targetReal);
            if (tst.isDirectory()) {
              kind = "dir";
            } else if (tst.isFile()) {
              kind = "file";
              sizeBytes = tst.size;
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
            modifiedAt = lst.mtime.toISOString();
          } else {
            continue;
          }
        } catch {
          continue;
        }

        if (kind === "dir" && !SKIP_DIRS.has(name)) {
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
            restricted: kind === "file" && isSensitiveFilePath(entryRel),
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
      dirents = readdirSync(resolved.realPath, { withFileTypes: true });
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
      if (name === ".git") continue;

      const entryRel = resolved.relPath ? `${resolved.relPath}/${name}` : name;
      const entryAbs = path.join(resolved.realPath, name);
      let kind: "dir" | "file";
      let sizeBytes = 0;
      let modifiedAt: string;

      try {
        const lst = lstatSync(entryAbs);
        if (lst.isSymbolicLink()) {
          // Hide symlinks that escape the workspace root.
          const targetReal = realpathSync(entryAbs);
          if (!isInsideRoot(ws.rootReal, targetReal)) continue;
          const tst = statSync(targetReal);
          if (tst.isDirectory()) {
            kind = "dir";
          } else if (tst.isFile()) {
            kind = "file";
            sizeBytes = tst.size;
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
        restricted: kind === "file" && isSensitiveFilePath(entryRel),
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

export function readWorkspaceFile(
  ws: ResolvedWorkspaceRoot,
  relPath: string | null | undefined,
  requestedMaxBytes?: number,
): WorkspaceInspectResult<WorkspaceFileResponse> {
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
  if (isSensitiveFilePath(norm.relPath)) {
    return {
      ok: false,
      status: 403,
      code: "SENSITIVE_FILE_BLOCKED",
      message:
        "Sensitive credential files cannot be read over companion gateway.",
    };
  }

  const resolved = resolveConfinedTarget(ws.rootReal, norm.relPath);
  if (!resolved.ok) return resolved;

  // Re-check resolved basename in case a non-sensitive symlink points to .env or a private key.
  const relFromRoot = path
    .relative(ws.rootReal, resolved.realPath)
    .split(path.sep)
    .join("/");
  if (isSensitiveFilePath(relFromRoot)) {
    return {
      ok: false,
      status: 403,
      code: "SENSITIVE_FILE_BLOCKED",
      message:
        "Sensitive credential files cannot be read over companion gateway.",
    };
  }

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(resolved.realPath);
  } catch {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "File not found.",
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      status: 400,
      code: "NOT_A_FILE",
      message: "Target path is not a regular file.",
    };
  }

  const maxBytes =
    requestedMaxBytes !== undefined && Number.isFinite(requestedMaxBytes)
      ? Math.max(
          MIN_FILE_READ_BYTES,
          Math.min(MAX_FILE_READ_BYTES, Math.floor(requestedMaxBytes)),
        )
      : MAX_FILE_READ_BYTES;

  const toRead = Math.min(st.size, maxBytes);
  const buf = Buffer.alloc(toRead);
  let bytesRead = 0;
  let fd: number | undefined;
  try {
    fd = openSync(resolved.realPath, "r");
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch {
    return {
      ok: false,
      status: 403,
      code: "READ_FAILED",
      message: "Unable to read workspace file.",
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const slice = buf.subarray(0, bytesRead);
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
        size_bytes: st.size,
        line_count: 0,
        language: "binary",
        is_binary: true,
        truncated: false,
        content: "",
      },
    };
  }

  const truncated = st.size > bytesRead;
  const content = slice.toString("utf8");
  const lineCount =
    content.length === 0 ? 0 : content.replace(/\n$/u, "").split("\n").length;

  return {
    ok: true,
    data: {
      workspace_id: ws.id,
      path: resolved.relPath,
      name,
      size_bytes: st.size,
      line_count: lineCount,
      language: inferLanguage(name),
      is_binary: false,
      truncated,
      content,
    },
  };
}

function filterSensitiveDiffSections(rawDiff: string): string {
  if (!rawDiff) return "";
  const lines = rawDiff.split("\n");
  const out: string[] = [];
  let skipSection = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      // Format: diff --git a/<path> b/<path>
      const m = /^diff --git a\/(.+) b\/(.+)$/u.exec(line);
      if (m) {
        skipSection = isSensitiveFilePath(m[1]!) || isSensitiveFilePath(m[2]!);
      } else {
        skipSection = false;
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
  const staged = Boolean(options.staged);
  let diffRelPath = "";
  if (options.diffPath && options.diffPath.trim() !== "") {
    const norm = normalizeWorkspaceRelPath(options.diffPath);
    if (!norm.ok) return norm;
    if (norm.relPath.startsWith("-")) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Diff path cannot begin with '-'.",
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
    // If the file still exists on disk (i.e. not deleted), verify symlink confinement.
    const candidateAbs = path.join(ws.rootReal, norm.relPath);
    let existsOnDisk: boolean;
    try {
      lstatSync(candidateAbs);
      existsOnDisk = true;
    } catch {
      existsOnDisk = false;
    }
    if (existsOnDisk) {
      const confined = resolveConfinedTarget(ws.rootReal, norm.relPath);
      if (!confined.ok) return confined;
      const relFromRoot = path
        .relative(ws.rootReal, confined.realPath)
        .split(path.sep)
        .join("/");
      if (isSensitiveFilePath(relFromRoot)) {
        return {
          ok: false,
          status: 403,
          code: "SENSITIVE_FILE_BLOCKED",
          message:
            "Sensitive credential files cannot be diffed over companion gateway.",
        };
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

  // Merge unstaged + staged numstat counts for changed files.
  const [wtStat, cachedStat, logRes] = await Promise.all([
    runGit(ws.rootReal, ["diff", "--numstat"]),
    runGit(ws.rootReal, ["diff", "--cached", "--numstat"]),
    runGit(ws.rootReal, [
      "log",
      `-n`,
      String(MAX_GIT_COMMITS),
      "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI",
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
    const fileRes = readWorkspaceFile(ws, diffRelPath, MAX_GIT_DIFF_BYTES);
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
    const diffArgs = ["diff", "--no-color"];
    if (staged) diffArgs.push("--cached");
    if (diffRelPath) {
      diffArgs.push("--", diffRelPath);
    }
    const diffRes = await runGit(ws.rootReal, diffArgs);
    if (diffRes.ok) {
      const sanitized = filterSensitiveDiffSections(diffRes.stdout);
      const bounded = truncateUtf8(sanitized, MAX_GIT_DIFF_BYTES);
      diffText = bounded.text;
      diffTruncated = bounded.truncated;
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
