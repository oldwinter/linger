import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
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
  hasSensitiveDirectorySegment,
  inspectWorkspaceGit,
  isDisallowedAutoWorkspaceRoot,
  listWorkspaceTree,
  readWorkspaceFile,
  type ResolvedWorkspaceRoot,
} from "../companion/workspace-inspector.js";
import {
  isAbsolutePlatformPath,
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import type {
  HerdrCoreWorktreePort,
  WorktreeCreateInput,
  WorktreeFileResponse,
  WorktreeInfo,
  WorktreePRInfo,
  WorktreePruneResult,
  WorktreeRemoveInput,
  WorktreeServiceError,
  WorktreeServiceResult,
  WorktreeStatusResponse,
  WorktreeTreeResponse,
} from "./worktree-types.js";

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
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 1024 * 1024;
const PR_TIMEOUT_MS = 3_000;
const LAUNCH_TIMEOUT_MS = 8_000;
const LEDGER_FILE_NAME = "worktrees.json";

const ALLOWED_OPEN_APPS: ReadonlySet<string> = new Set<DesktopWorktreeOpenApp>([
  "vscode",
  "cursor",
  "finder",
]);

function gitDevNullPath(platform: NodeJS.Platform): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

export function hardenedGitPrefixArgs(
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  return [
    "--no-pager",
    "--literal-pathspecs",
    "-c",
    "core.quotepath=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.hooksPath=${gitDevNullPath(platform)}`,
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "status.relativePaths=true",
    "-c",
    "diff.external=",
    "-c",
    "diff.mnemonicPrefix=false",
    "-c",
    "diff.noprefix=false",
  ];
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

export interface HerdrCoreWorktreeServiceOptions {
  readonly stateDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openPath?: (directoryPath: string) => Promise<string>;
  readonly openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly runAppCommand?: (
    command: string,
    args: readonly string[],
  ) => Promise<void>;
  readonly detectPr?: (dirReal: string) => Promise<WorktreePRInfo | null>;
  readonly getAllowedOpenRoots?: () => Promise<readonly string[]>;
  readonly now?: () => Date;
}

export function hardenedGitEnv(
  env?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase().startsWith("GIT_")) {
      continue;
    }
    cleaned[key] = value;
  }
  cleaned.GIT_TERMINAL_PROMPT = "0";
  cleaned.GIT_LITERAL_PATHSPECS = "1";
  return cleaned;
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

function tryRealpath(rawPath: string): string {
  try {
    return realpathSync(rawPath);
  } catch {
    return path.resolve(rawPath);
  }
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
      const wtPath = tryRealpath(line.slice("worktree ".length).trim());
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
): Promise<WorktreePRInfo | null> {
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
        env: {
          ...hardenedGitEnv(env),
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          GIT_CONFIG_COUNT: "3",
          GIT_CONFIG_KEY_0: "core.fsmonitor",
          GIT_CONFIG_VALUE_0: "false",
          GIT_CONFIG_KEY_1: "core.hooksPath",
          GIT_CONFIG_VALUE_1: gitDevNullPath(platform),
          GIT_CONFIG_KEY_2: "protocol.ext.allow",
          GIT_CONFIG_VALUE_2: "never",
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
      typeof parsed.url !== "string" ||
      !parsed.url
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

async function defaultRunAppCommand(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  await execFileAsync(command, [...args], {
    timeout: LAUNCH_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    env: env ?? process.env,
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

/**
 * Manages Git worktrees, confined workspace/diff inspection (reusing
 * `workspace-inspector` primitives), and allowlisted local IDE/Finder opening
 * for Desktop's direct `herdr-core` bridge.
 */
export class HerdrCoreWorktreeService implements HerdrCoreWorktreePort {
  readonly #stateDir: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #openPath: ((directoryPath: string) => Promise<string>) | undefined;
  readonly #openWithXdg: ((directoryPath: string) => Promise<void>) | undefined;
  readonly #runAppCommand: (
    command: string,
    args: readonly string[],
  ) => Promise<void>;
  readonly #detectPr: (dirReal: string) => Promise<WorktreePRInfo | null>;
  readonly #getAllowedOpenRoots: (() => Promise<readonly string[]>) | undefined;
  readonly #now: () => Date;

  constructor(options: HerdrCoreWorktreeServiceOptions = {}) {
    this.#stateDir = options.stateDir?.trim() || undefined;
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#openPath = options.openPath;
    this.#openWithXdg = options.openWithXdg;
    this.#runAppCommand =
      options.runAppCommand ??
      ((command, args) => defaultRunAppCommand(command, args, this.#env));
    this.#detectPr =
      options.detectPr ??
      ((dirReal) => defaultDetectPr(dirReal, this.#env, this.#platform));
    this.#getAllowedOpenRoots = options.getAllowedOpenRoots;
    this.#now = options.now ?? (() => new Date());
  }

  async #runGit(
    cwd: string,
    args: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly stdout: string }
    | { readonly ok: false; readonly stderr: string }
  > {
    try {
      const { stdout } = await execFileAsync(
        "git",
        [...hardenedGitPrefixArgs(this.#platform), ...args],
        {
          cwd,
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_BUFFER,
          encoding: "utf8",
          env: hardenedGitEnv(this.#env),
        },
      );
      return { ok: true, stdout };
    } catch (error) {
      const stderr =
        typeof (error as { stderr?: unknown } | undefined)?.stderr === "string"
          ? ((error as { stderr: string }).stderr ?? "").trim()
          : errorMessage(error);
      return { ok: false, stderr };
    }
  }

  #validateInspectableRoot(
    rawPath: string | undefined,
  ): { readonly ok: true; readonly rootReal: string } | WorktreeServiceError {
    const trimmed = (rawPath ?? "").trim();
    if (!trimmed || !isAbsolutePlatformPath(trimmed, this.#platform)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Worktree path must be an absolute path.",
      };
    }
    if (isDisallowedAutoWorkspaceRoot(trimmed)) {
      return {
        ok: false,
        status: 403,
        code: "SENSITIVE_FILE_BLOCKED",
        message: "Target directory is not permitted for workspace inspection.",
      };
    }
    let realPath: string;
    try {
      realPath = realpathSync(trimmed);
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
    if (isDisallowedAutoWorkspaceRoot(realPath)) {
      return {
        ok: false,
        status: 403,
        code: "SENSITIVE_FILE_BLOCKED",
        message: "Resolved worktree directory is not permitted.",
      };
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
  ): Promise<
    { readonly ok: true; readonly repoReal: string } | WorktreeServiceError
  > {
    const validated = this.#validateInspectableRoot(repoPath);
    if (!validated.ok) return validated;
    const topRes = await this.#runGit(validated.rootReal, [
      "rev-parse",
      "--show-toplevel",
    ]);
    if (!topRes.ok || !topRes.stdout.trim()) {
      return {
        ok: false,
        status: 400,
        code: "NOT_GIT_REPO",
        message: "Directory is not inside a Git repository.",
      };
    }
    const topReal = tryRealpath(topRes.stdout.trim());
    if (isDisallowedAutoWorkspaceRoot(topReal)) {
      return {
        ok: false,
        status: 403,
        code: "SENSITIVE_FILE_BLOCKED",
        message: "Git repository root is not permitted.",
      };
    }
    const wtList = await this.#listGitWorktrees(topReal);
    if (wtList.ok && wtList.entries.length > 0 && !wtList.entries[0]!.bare) {
      const mainPath = wtList.entries[0]!.path;
      if (!isDisallowedAutoWorkspaceRoot(mainPath)) {
        return { ok: true, repoReal: mainPath };
      }
    }
    return { ok: true, repoReal: topReal };
  }

  async #listGitWorktrees(
    repoReal: string,
  ): Promise<
    | { readonly ok: true; readonly entries: readonly PorcelainWorktree[] }
    | WorktreeServiceError
  > {
    const res = await this.#runGit(repoReal, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    if (!res.ok) {
      return {
        ok: false,
        status: 500,
        code: "GIT_FAILED",
        message: res.stderr || "git worktree list failed.",
      };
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
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
        readonly version?: number;
        readonly entries?: Record<string, WorktreeInfo>;
      };
      if (parsed && parsed.entries && typeof parsed.entries === "object") {
        return { version: 1, entries: { ...parsed.entries } };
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
    const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    try {
      renameSync(tmpPath, filePath);
    } catch {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore missing destination.
      }
      renameSync(tmpPath, filePath);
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
    const repo = await this.#resolveRepoMainRoot(input.repo_path);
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
      if (!isAbsolutePlatformPath(override, this.#platform)) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_PATH",
          message: "worktree_root must be an absolute path.",
        };
      }
      if (isDisallowedAutoWorkspaceRoot(override)) {
        return {
          ok: false,
          status: 403,
          code: "SENSITIVE_FILE_BLOCKED",
          message: "worktree_root is not permitted.",
        };
      }
      managedRoot = path.resolve(override);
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
    const managedRootReal = tryRealpath(managedRoot);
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

    const addRes = await this.#runGit(repo.repoReal, [
      "worktree",
      "add",
      "-b",
      branch,
      "--",
      destPath,
      baseRef,
    ]);
    if (!addRes.ok) {
      const isConflict = addRes.stderr.toLowerCase().includes("already exists");
      return {
        ok: false,
        status: isConflict ? 409 : 500,
        code: isConflict ? "CONFLICT" : "GIT_FAILED",
        message: addRes.stderr || "git worktree add failed.",
      };
    }

    const destReal = tryRealpath(destPath);
    const revRes = await this.#runGit(destReal, ["rev-parse", "HEAD"]);
    const headSha = revRes.ok ? revRes.stdout.trim().slice(0, 8) : "";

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
      ...(input.metadata && Object.keys(input.metadata).length > 0
        ? { metadata: { ...input.metadata } }
        : {}),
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

    const repo = await this.#resolveRepoMainRoot(repoPath);
    if (!repo.ok) return repo;
    const live = await this.#listGitWorktrees(repo.repoReal);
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

  async removeWorktree(
    input: WorktreeRemoveInput,
  ): Promise<
    WorktreeServiceResult<{ readonly removed: true; readonly path: string }>
  > {
    const rawPath = input.path.trim();
    if (!rawPath || !isAbsolutePlatformPath(rawPath, this.#platform)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Worktree path must be an absolute path.",
      };
    }
    if (isDisallowedAutoWorkspaceRoot(rawPath)) {
      return {
        ok: false,
        status: 403,
        code: "SENSITIVE_FILE_BLOCKED",
        message: "Worktree path is not permitted.",
      };
    }

    const targetReal = tryRealpath(rawPath);
    const ledger = this.#readLedger();
    const saved = this.#lookupLedgerByPath(ledger, targetReal);
    const repoHint = input.repo_path?.trim() || saved?.repo_path || targetReal;
    const repo = await this.#resolveRepoMainRoot(repoHint);
    if (!repo.ok) return repo;

    const live = await this.#listGitWorktrees(repo.repoReal);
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

    if (!input.force) {
      const statusRes = await this.#runGit(matched.path, [
        "status",
        "--porcelain=v2",
        "--",
        ".",
      ]);
      if (!statusRes.ok) {
        return {
          ok: false,
          status: 500,
          code: "GIT_FAILED",
          message: statusRes.stderr
            ? `Unable to verify worktree cleanliness before removal: ${statusRes.stderr}`
            : "Unable to verify worktree cleanliness before removal.",
        };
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
    const rmRes = await this.#runGit(repo.repoReal, removeArgs);
    if (!rmRes.ok) {
      return {
        ok: false,
        status: 500,
        code: "GIT_FAILED",
        message: rmRes.stderr || "git worktree remove failed.",
      };
    }

    const branchToDelete = matched.branch || saved?.branch || "";
    if (
      input.delete_branch &&
      branchToDelete.startsWith(DEFAULT_BRANCH_PREFIX) &&
      validateWorktreeBranchName(branchToDelete) === null
    ) {
      await this.#runGit(repo.repoReal, [
        "branch",
        input.force ? "-D" : "-d",
        "--",
        branchToDelete,
      ]);
    }

    this.#deleteLedgerPath(targetReal);
    return { ok: true, data: { removed: true, path: targetReal } };
  }

  async pruneWorktrees(
    repoPath?: string,
  ): Promise<WorktreeServiceResult<WorktreePruneResult>> {
    const ledger = this.#readLedger();
    const repoPaths = new Set<string>();
    if (repoPath?.trim()) {
      const repo = await this.#resolveRepoMainRoot(repoPath);
      if (!repo.ok) return repo;
      repoPaths.add(repo.repoReal);
    } else {
      for (const entry of Object.values(ledger.entries)) {
        if (entry.repo_path) repoPaths.add(entry.repo_path);
      }
    }

    const prunedRepos: string[] = [];
    for (const repo of repoPaths) {
      try {
        if (!statSync(repo).isDirectory()) continue;
      } catch {
        continue;
      }
      const res = await this.#runGit(repo, ["worktree", "prune"]);
      if (res.ok) prunedRepos.push(repo);
    }
    prunedRepos.sort();

    const filterReal = repoPath?.trim() ? tryRealpath(repoPath.trim()) : "";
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

    const wsRoot = this.#toWorkspaceRoot(validated.rootReal);
    const gitRes = await inspectWorkspaceGit(wsRoot, {
      diffPath: options.diffPath,
      staged: options.staged,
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
    );
    const pr =
      gitRes.data.is_git && options.includePr !== false
        ? await this.#detectPr(validated.rootReal)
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

  inspectTree(
    targetPath: string,
    relPath?: string | null,
    queryFilter?: string | null,
  ): WorktreeServiceResult<WorktreeTreeResponse> {
    const validated = this.#validateInspectableRoot(targetPath);
    if (!validated.ok) return validated;

    const wsRoot = this.#toWorkspaceRoot(validated.rootReal);
    const res = listWorkspaceTree(wsRoot, relPath, queryFilter);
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
    maxBytes?: number,
  ): WorktreeServiceResult<WorktreeFileResponse> {
    const validated = this.#validateInspectableRoot(targetPath);
    if (!validated.ok) return validated;

    const wsRoot = this.#toWorkspaceRoot(validated.rootReal);
    const res = readWorkspaceFile(wsRoot, relPath, maxBytes);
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
        name: res.data.name,
        size_bytes: res.data.size_bytes,
        line_count: res.data.line_count,
        language: res.data.language,
        is_binary: res.data.is_binary,
        truncated: res.data.truncated,
        content: res.data.content,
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
    if (!rawPath || !isAbsolutePlatformPath(rawPath, this.#platform)) {
      return {
        ok: false,
        code: "INVALID_PATH",
        message: "Target path must be an absolute directory path.",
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
      realPath = realpathSync(rawPath);
    } catch {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Worktree directory was not found.",
      };
    }
    if (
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
      if (!statSync(realPath).isDirectory()) {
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
    // Never pass a macOS application bundle directory to shell open commands.
    if (realPath.toLowerCase().endsWith(".app")) {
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

    const cleanDir = normalizePlatformPath(realPath, this.#platform);
    return this.#launchAllowedApp(request.app, cleanDir);
  }

  async #isPathAuthorizedForOpen(targetReal: string): Promise<boolean> {
    const roots = new Set<string>();
    const ledger = this.#readLedger();
    for (const entry of Object.values(ledger.entries)) {
      if (entry.path) roots.add(tryRealpath(entry.path));
      if (entry.repo_path) roots.add(tryRealpath(entry.repo_path));
    }
    if (this.#stateDir) {
      roots.add(tryRealpath(this.#stateDir));
    }
    if (this.#getAllowedOpenRoots) {
      try {
        for (const root of await this.#getAllowedOpenRoots()) {
          if (root?.trim()) {
            roots.add(tryRealpath(root.trim()));
          }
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
  ): Promise<WorktreeInfo> {
    const ledger = this.#readLedger();
    const saved = this.#lookupLedgerByPath(ledger, rootReal);
    let repoPath = saved?.repo_path ?? "";
    let isMain = false;
    let resolvedBranch = branch || saved?.branch || "";
    let resolvedHead = headSha.slice(0, 8);

    const live = await this.#listGitWorktrees(rootReal);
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
