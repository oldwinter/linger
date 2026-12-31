import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  canonicalizeSegmentForSecurityCheck,
  hasProtectedHomeSubpathSegment,
  hasWindowsAdsPath,
  HOME_EXACT_PROTECTED_CONTAINERS,
  HOME_SENSITIVE_SUBPATHS,
  isProtectedWindowsUserProfileSubpath,
} from "./companion/workspace-path-guard.js";

export { HOME_EXACT_PROTECTED_CONTAINERS, HOME_SENSITIVE_SUBPATHS };
import type { WorkspaceGrant } from "./config.js";
import {
  isAbsolutePlatformPath,
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
  stripWindowsExtendedPrefix,
} from "./local-models-storage.js";
import type { Module, ModuleContext } from "./modules.js";
import { hasControlChars } from "./navigation.js";

const MAX_WORKSPACE_PATH_LENGTH = 4096;

const POSIX_BLOCKED_SYSTEM_ROOTS = [
  "/etc",
  "/private/etc",
  "/System",
  "/Library",
  "/usr",
  "/bin",
  "/sbin",
  "/boot",
  "/dev",
  "/proc",
  "/sys",
  "/root",
  "/Applications",
  "/var/db",
  "/private/var/db",
  "/var/lib",
  "/private/var/lib",
  "/var/log",
  "/private/var/log",
  "/var/run",
  "/private/var/run",
  "/var/root",
  "/private/var/root",
] as const;

function collectHomeProtectedSubtrees(
  platform: NodeJS.Platform,
  normalized: string,
  normalizedHome: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { readonly exactContainerHit: boolean; readonly subtrees: string[] } {
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  const subtrees: string[] = [];
  if (platform === "win32") {
    for (const appRoot of [env.APPDATA, env.LOCALAPPDATA]) {
      if (!appRoot || !isAbsolutePlatformPath(appRoot, "win32")) continue;
      const canonicalApp = normalizeWorkspacePathForSecurityCompare(
        appRoot,
        "win32",
      );
      if (sameWorkspaceGrantPath(normalized, canonicalApp, "win32")) {
        return { exactContainerHit: true, subtrees };
      }
      subtrees.push(
        platformPath.join(canonicalApp, "Linger"),
        platformPath.join(canonicalApp, "LingerX"),
        platformPath.join(canonicalApp, "SimplexAI"),
      );
    }
  }
  if (normalizedHome) {
    for (const container of HOME_EXACT_PROTECTED_CONTAINERS) {
      const candidate = normalizeWorkspacePathForSecurityCompare(
        platformPath.join(normalizedHome, ...container.split("/")),
        platform,
      );
      if (sameWorkspaceGrantPath(normalized, candidate, platform)) {
        return { exactContainerHit: true, subtrees };
      }
    }
    for (const sub of HOME_SENSITIVE_SUBPATHS) {
      subtrees.push(platformPath.join(normalizedHome, ...sub.split("/")));
    }
  }
  if (env.LINGER_HOME && isAbsolutePlatformPath(env.LINGER_HOME, platform)) {
    subtrees.push(
      normalizeWorkspacePathForSecurityCompare(env.LINGER_HOME, platform),
    );
  }
  return { exactContainerHit: false, subtrees };
}

/**
 * Reports whether `candidate` targets a protected user-home app-data path
 * (`HOME_SENSITIVE_SUBPATHS`), exact container (`HOME_EXACT_PROTECTED_CONTAINERS`),
 * `LINGER_HOME`, or Windows `APPDATA`/`LOCALAPPDATA`, folding Windows trailing
 * dots/spaces/ADS aliases consistently across platforms.
 */
export function isProtectedHomeWorkspacePath(
  candidate: string,
  options: ValidateWorkspaceGrantPathOptions = {},
): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || hasControlChars(candidate)) return true;
  const stripped = stripWindowsExtendedPrefix(trimmed);
  const winDrivePath = /^[A-Za-z]:[\\/]/u.test(stripped);
  if (
    winDrivePath &&
    isProtectedWindowsUserProfileSubpath(
      canonicalizeWindowsPathForSecurity(path.win32.normalize(stripped)),
    )
  ) {
    return true;
  }

  const platform = winDrivePath
    ? "win32"
    : (options.platform ?? process.platform);
  if (!isAbsolutePlatformPath(trimmed, platform)) return false;

  const normalized = normalizeWorkspacePathForSecurityCompare(
    trimmed,
    platform,
  );
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const normalizedHome =
    homeDir && isAbsolutePlatformPath(homeDir, platform)
      ? normalizeWorkspacePathForSecurityCompare(homeDir, platform)
      : undefined;
  const rawTempDir = options.tempDir ?? os.tmpdir();
  const normalizedTempDir =
    rawTempDir && isAbsolutePlatformPath(rawTempDir, platform)
      ? normalizeWorkspacePathForSecurityCompare(rawTempDir, platform)
      : undefined;

  if (
    normalizedHome &&
    (sameWorkspaceGrantPath(normalized, normalizedHome, platform) ||
      isWithinWorkspaceGrant(normalized, normalizedHome, platform))
  ) {
    return true;
  }

  const { exactContainerHit, subtrees } = collectHomeProtectedSubtrees(
    platform,
    normalized,
    normalizedHome,
    env,
  );
  if (exactContainerHit) return true;

  for (const blocked of subtrees) {
    if (!isAbsolutePlatformPath(blocked, platform)) continue;
    const canonicalBlocked = normalizeWorkspacePathForSecurityCompare(
      blocked,
      platform,
    );
    if (isWithinWorkspaceGrant(canonicalBlocked, normalized, platform)) {
      const insideSandboxedTempDir =
        options.homeDir === undefined &&
        normalizedTempDir !== undefined &&
        !sameWorkspaceGrantPath(canonicalBlocked, normalized, platform) &&
        isWithinWorkspaceGrant(canonicalBlocked, normalizedTempDir, platform) &&
        isWithinWorkspaceGrant(normalizedTempDir, normalized, platform);
      if (!insideSandboxedTempDir) return true;
    }
    if (isWithinWorkspaceGrant(normalized, canonicalBlocked, platform)) {
      return true;
    }
  }

  const segmentTarget =
    normalizedTempDir !== undefined &&
    !sameWorkspaceGrantPath(normalizedTempDir, normalized, platform) &&
    isWithinWorkspaceGrant(normalizedTempDir, normalized, platform)
      ? (platform === "win32" ? path.win32 : path.posix).relative(
          normalizedTempDir,
          normalized,
        )
      : normalized;
  return hasProtectedHomeSubpathSegment(segmentTarget);
}

/**
 * Normalizes a canonical path for `platform` and strips redundant trailing
 * separators while preserving filesystem roots (`/`, `C:\`, `\\host\share`).
 */
export function normalizeWorkspacePath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizePlatformPath(rawPath, platform);
  if (platform === "win32") {
    if (normalized === "\\" || /^[A-Za-z]:\\$/.test(normalized)) {
      return normalized;
    }
    return normalized.replace(/\\+$/, "");
  }
  if (normalized === "/") return "/";
  return normalized.replace(/\/+$/, "");
}

const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/u;

function canonicalizeWindowsPathForSecurity(normalizedWinPath: string): string {
  const segments = normalizedWinPath.split("\\");
  const drive = segments[0] ?? "";
  const cleaned: string[] = [drive];
  for (let i = 1; i < segments.length; i += 1) {
    const seg = canonicalizeSegmentForSecurityCheck(segments[i]!);
    if (seg.length > 0) cleaned.push(seg);
  }
  return cleaned.length <= 1 ? `${drive}\\` : cleaned.join("\\");
}

function normalizeWorkspacePathForSecurityCompare(
  rawPath: string,
  platform: NodeJS.Platform,
): string {
  const normalized = normalizeWorkspacePath(rawPath, platform);
  return platform === "win32"
    ? canonicalizeWindowsPathForSecurity(normalized)
    : normalized;
}

/**
 * Reports whether `candidate` names a disallowed Windows root (control chars,
 * Win32 device namespace, UNC network path or subpath, NTFS ADS alias,
 * drive-relative path, drive root, `C:\Users`, or OS/system directories) after
 * stripping valid `\\?\` / `\\?\UNC\` extended prefixes and canonicalizing
 * segments. Safe to call on any host platform.
 */
export function isDisallowedWindowsWorkspaceRoot(candidate: string): boolean {
  if (hasControlChars(candidate)) return true;
  const trimmed = candidate.trim();
  if (isWindowsDeviceNamespacePath(trimmed)) return true;
  const stripped = stripWindowsExtendedPrefix(trimmed);
  if (/^[\\/]{2}/u.test(stripped)) {
    return true;
  }
  if (/^[A-Za-z]:/u.test(stripped)) {
    if (hasWindowsAdsPath(trimmed, "win32")) {
      return true;
    }
    if (WINDOWS_DRIVE_RELATIVE_RE.test(stripped)) {
      return true;
    }
    const winPosix = canonicalizeWindowsPathForSecurity(
      path.win32.normalize(stripped),
    )
      .replace(/\\/gu, "/")
      .replace(/\/+$/u, "")
      .toLowerCase();
    return (
      /^[a-z]:$/u.test(winPosix) ||
      /^[a-z]:\/users$/u.test(winPosix) ||
      /^[a-z]:\/(windows|program files|program files \(x86\)|programdata|system volume information)(\/|$)/u.test(
        winPosix,
      )
    );
  }
  if (
    (stripped.startsWith("\\") || /::\$[A-Za-z0-9_]+/u.test(stripped)) &&
    hasWindowsAdsPath(trimmed, "win32")
  ) {
    return true;
  }
  return false;
}

function isFilesystemRoot(
  normalizedPath: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    const parsed = path.win32.parse(normalizedPath);
    const trimmedRoot = parsed.root.replace(/\\+$/, "");
    const trimmedPath = normalizedPath.replace(/\\+$/, "");
    return trimmedPath.length === 0 || trimmedPath === trimmedRoot;
  }
  return normalizedPath === "/";
}

/**
 * Reports whether canonical `targetReal` lies at or beneath canonical
 * `grantRootReal` without prefix-sibling false positives (`/foo/bar-evil` vs
 * `/foo/bar`), handling Windows drive casing, trailing separators, and
 * extended-length prefixes.
 */
export function isWithinWorkspaceGrant(
  grantRootReal: string,
  targetReal: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (
    typeof grantRootReal !== "string" ||
    typeof targetReal !== "string" ||
    hasControlChars(grantRootReal) ||
    hasControlChars(targetReal) ||
    !isAbsolutePlatformPath(grantRootReal, platform) ||
    !isAbsolutePlatformPath(targetReal, platform)
  ) {
    return false;
  }
  return isPathWithinRoot(
    normalizeWorkspacePath(grantRootReal, platform),
    normalizeWorkspacePath(targetReal, platform),
    platform,
  );
}

function sameWorkspaceGrantPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalizedLeft = normalizeWorkspacePath(left, platform);
  const normalizedRight = normalizeWorkspacePath(right, platform);
  return isCaseInsensitivePlatform(platform)
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

export interface ValidateWorkspaceGrantPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly protectedPaths?: readonly string[];
  readonly tempDir?: string;
}

/**
 * Rejects filesystem roots, the user's home root, OS system directories, and
 * sensitive credential/keychain/LingerX internal state directories so Agents
 * cannot be granted blanket read/write access to host secrets.
 */
export function validateWorkspaceGrantPath(
  resolvedPath: string,
  options: ValidateWorkspaceGrantPathOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  if (
    typeof resolvedPath !== "string" ||
    resolvedPath.length === 0 ||
    resolvedPath.length > MAX_WORKSPACE_PATH_LENGTH ||
    hasControlChars(resolvedPath)
  ) {
    throw new Error("Workspace path is invalid");
  }
  if (platform === "win32" && isWindowsDeviceNamespacePath(resolvedPath)) {
    throw new Error(
      "Refusing to grant Windows device namespace path as a workspace",
    );
  }
  if (platform === "win32" && hasWindowsAdsPath(resolvedPath, "win32")) {
    throw new Error(
      "Refusing to grant Windows alternate data stream path as a workspace",
    );
  }
  if (platform === "win32" && isDisallowedWindowsWorkspaceRoot(resolvedPath)) {
    throw new Error(
      "Refusing to grant disallowed Windows root directory as a workspace",
    );
  }
  if (!isAbsolutePlatformPath(resolvedPath, platform)) {
    throw new Error("Workspace path is invalid");
  }

  const normalized = normalizeWorkspacePathForSecurityCompare(
    resolvedPath,
    platform,
  );
  if (isFilesystemRoot(normalized, platform)) {
    throw new Error("Refusing to grant filesystem root as a workspace");
  }

  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const normalizedHome =
    homeDir && isAbsolutePlatformPath(homeDir, platform)
      ? normalizeWorkspacePathForSecurityCompare(homeDir, platform)
      : undefined;

  if (
    normalizedHome &&
    (sameWorkspaceGrantPath(normalized, normalizedHome, platform) ||
      isWithinWorkspaceGrant(normalized, normalizedHome, platform))
  ) {
    throw new Error(
      "Refusing to grant the home directory root or an ancestor of it as a workspace",
    );
  }

  const blockedSubtrees: string[] = [];
  if (platform === "win32") {
    const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
    const systemDrive = env.SystemDrive || "C:";
    blockedSubtrees.push(
      systemRoot,
      `${systemDrive}\\Program Files`,
      `${systemDrive}\\Program Files (x86)`,
      `${systemDrive}\\ProgramData`,
      `${systemDrive}\\System Volume Information`,
    );
  } else {
    blockedSubtrees.push(...POSIX_BLOCKED_SYSTEM_ROOTS);
  }

  const homeProtected = collectHomeProtectedSubtrees(
    platform,
    normalized,
    normalizedHome,
    env,
  );
  if (homeProtected.exactContainerHit) {
    throw new Error(
      "Refusing to grant sensitive system or application container as a workspace",
    );
  }
  blockedSubtrees.push(...homeProtected.subtrees);

  const rawTempDir = options.tempDir ?? os.tmpdir();
  const normalizedTempDir =
    rawTempDir && isAbsolutePlatformPath(rawTempDir, platform)
      ? normalizeWorkspacePathForSecurityCompare(rawTempDir, platform)
      : undefined;

  if (options.protectedPaths) {
    for (const extra of options.protectedPaths) {
      if (extra && isAbsolutePlatformPath(extra, platform)) {
        blockedSubtrees.push(extra);
      }
    }
  }

  for (const blocked of blockedSubtrees) {
    if (!isAbsolutePlatformPath(blocked, platform)) continue;
    const canonicalBlocked = normalizeWorkspacePathForSecurityCompare(
      blocked,
      platform,
    );
    if (isWithinWorkspaceGrant(canonicalBlocked, normalized, platform)) {
      // Allow sandboxed test runners whose TMPDIR lives inside LingerX's
      // application-data directory without relaxing protection of the app-data
      // root itself or any non-temp path.
      const insideSandboxedTempDir =
        options.homeDir === undefined &&
        normalizedTempDir !== undefined &&
        !sameWorkspaceGrantPath(canonicalBlocked, normalized, platform) &&
        isWithinWorkspaceGrant(canonicalBlocked, normalizedTempDir, platform) &&
        isWithinWorkspaceGrant(normalizedTempDir, normalized, platform);
      if (insideSandboxedTempDir) continue;
      throw new Error(
        "Refusing to grant sensitive system or credential directory as a workspace",
      );
    }
    if (isWithinWorkspaceGrant(normalized, canonicalBlocked, platform)) {
      throw new Error(
        "Refusing to grant an ancestor directory enclosing a sensitive system or credential path as a workspace",
      );
    }
  }
}

export interface WorkspaceGrantsOptions {
  // System folder picker. Paths never come from the renderer.
  readonly pickDirectory: () => Promise<string | undefined>;
  // Granted automatically once this computer is connected and nothing else
  // is, so Agents can be created without a setup step. Created if missing.
  readonly defaultDirectory?: string;
  // Optional overrides for sensitive-path policy checks (mainly tests / userData).
  readonly homeDir?: string;
  readonly protectedPaths?: readonly string[];
}

export interface DefaultWorkspaceGrantFailure {
  readonly directory: string;
  readonly error: string;
}

export class WorkspaceGrantReadOnlyConflictError extends Error {
  readonly code = "READ_ONLY_GRANT" as const;
  readonly directory: string;

  constructor(directory: string) {
    super(
      "Folder is currently authorized as read-only and cannot be used as a writable assistant workspace",
    );
    this.name = "WorkspaceGrantReadOnlyConflictError";
    this.directory = directory;
  }
}

export interface EnsureAuthorizedPathResult {
  readonly grant: WorkspaceGrant;
  readonly created: boolean;
}

/**
 * Checks whether an auto-managed `assistant_workspaces` grant is still
 * referenced by ANY persisted instance (`scoped[*]` or legacy unscoped fields)
 * either via `autoGrantRefs` or via an active `defaultRoot` / `customPath`.
 */
export function isAssistantAutoGrantReferencedAcrossConfig(
  assistantWorkspaces:
    | import("./config.js").AssistantWorkspacesConfig
    | undefined,
  grant: Pick<WorkspaceGrant, "grantId" | "path">,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!assistantWorkspaces) return false;
  const entries: readonly import("./config.js").AssistantWorkspacesScopedConfig[] =
    assistantWorkspaces.scoped &&
    Object.keys(assistantWorkspaces.scoped).length > 0
      ? Object.values(assistantWorkspaces.scoped)
      : [
          {
            ...(assistantWorkspaces.defaultRoot
              ? { defaultRoot: assistantWorkspaces.defaultRoot }
              : {}),
            ...(assistantWorkspaces.overrides
              ? { overrides: assistantWorkspaces.overrides }
              : {}),
            ...(assistantWorkspaces.autoGrantRefs
              ? { autoGrantRefs: assistantWorkspaces.autoGrantRefs }
              : {}),
          },
        ];

  const normalizedGrantPath = normalizeWorkspacePath(grant.path, platform);
  for (const entry of entries) {
    if ((entry.autoGrantRefs?.[grant.grantId]?.length ?? 0) > 0) {
      return true;
    }
    if (entry.pendingRetainedGrantIds?.includes(grant.grantId)) {
      return true;
    }
    if (entry.defaultRoot) {
      const normDefault = normalizeWorkspacePath(entry.defaultRoot, platform);
      if (
        normDefault === normalizedGrantPath ||
        isWithinWorkspaceGrant(normalizedGrantPath, normDefault, platform)
      ) {
        return true;
      }
    }
    if (entry.overrides) {
      for (const ov of Object.values(entry.overrides)) {
        if (!ov?.customPath) continue;
        const normCustom = normalizeWorkspacePath(ov.customPath, platform);
        if (
          normCustom === normalizedGrantPath ||
          isWithinWorkspaceGrant(normalizedGrantPath, normCustom, platform)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export class WorkspaceGrantsModule implements Module {
  readonly name = "WorkspaceGrants";
  readonly dependsOn = ["Config"];
  readonly #options: WorkspaceGrantsOptions;
  #ctx: ModuleContext | undefined;
  #offComputerChanged: (() => void) | undefined;
  #ensuringDefault: Promise<void> | undefined;
  #mutationChain: Promise<unknown> = Promise.resolve();
  #defaultFailure: DefaultWorkspaceGrantFailure | undefined;

  constructor(options: WorkspaceGrantsOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    await this.reconcileOrphanedAssistantAutoGrants();
    this.#offComputerChanged = ctx.bus.on("computer.changed", (computerId) => {
      if (computerId) void this.ensureDefault();
    });
    if (ctx.config.get().computerId) await this.ensureDefault();
  }

  async stop(): Promise<void> {
    this.#offComputerChanged?.();
    this.#offComputerChanged = undefined;
    await this.#ensuringDefault?.catch(() => undefined);
    await this.#mutationChain.catch(() => undefined);
  }

  list(): WorkspaceGrant[] {
    return [...this.#ctx!.config.get().workspaceGrants];
  }

  defaultFailure(): DefaultWorkspaceGrantFailure | undefined {
    return this.#defaultFailure;
  }

  async pick(options?: {
    readonly access?: WorkspaceGrant["access"];
  }): Promise<WorkspaceGrant | null> {
    const picked = await this.#options.pickDirectory();
    if (!picked) return null;
    return this.add(picked, options);
  }

  add(
    directory: string,
    options?: {
      readonly access?: WorkspaceGrant["access"];
      readonly managedBy?: WorkspaceGrant["managedBy"];
    },
  ): Promise<WorkspaceGrant> {
    const run = this.#mutationChain.then(() =>
      this.#addSerialized(directory, options),
    );
    this.#mutationChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Ensures `directory` is covered by a writable (`read_write`) workspace grant
   * so an assistant configured to save outputs there is never blocked by grant
   * checks. Serialized on `#mutationChain`. Refuses to silently treat an
   * existing exact-path `read_only` grant as writable (throws
   * `WorkspaceGrantReadOnlyConflictError`). Returns `{ grant, created }` so
   * callers can refcount and safely reclaim auto-created grants without ever
   * revoking user-created grants.
   */
  ensureAuthorizedPath(
    directory: string,
    options?: { readonly managedBy?: WorkspaceGrant["managedBy"] },
  ): Promise<EnsureAuthorizedPathResult> {
    const run = this.#mutationChain.then(() =>
      this.#ensureAuthorizedPathSerialized(directory, options),
    );
    this.#mutationChain = run.catch(() => undefined);
    return run;
  }

  async #ensureAuthorizedPathSerialized(
    directory: string,
    options?: { readonly managedBy?: WorkspaceGrant["managedBy"] },
  ): Promise<EnsureAuthorizedPathResult> {
    const resolved = normalizeWorkspacePath(
      await realpath(directory).catch(() => directory),
      process.platform,
    );
    const exactExisting = this.list().find((grant) =>
      sameWorkspaceGrantPath(grant.path, resolved),
    );
    if (exactExisting) {
      if (exactExisting.access !== "read_write") {
        throw new WorkspaceGrantReadOnlyConflictError(resolved);
      }
      return { grant: exactExisting, created: false };
    }
    const covering = this.list().find(
      (grant) =>
        grant.access === "read_write" &&
        isWithinWorkspaceGrant(grant.path, resolved, process.platform),
    );
    if (covering) {
      return { grant: covering, created: false };
    }
    const grant = await this.#addSerialized(directory, {
      access: "read_write",
      ...(options?.managedBy ? { managedBy: options.managedBy } : {}),
    });
    return { grant, created: true };
  }

  /**
   * Startup and on-demand reconciliation: compares all `assistant_workspaces`
   * auto-managed grants against EVERY persisted instance's `autoGrantRefs` and
   * configured paths, reclaiming crash-orphaned auto-grants while never
   * touching user-added grants or grants still used by any instance.
   */
  reconcileOrphanedAssistantAutoGrants(): Promise<readonly string[]> {
    const run = this.#mutationChain.then(() => {
      const ctx = this.#ctx;
      if (!ctx) return [];
      const cfg = ctx.config.get();
      const current = cfg.workspaceGrants;
      const removedIds: string[] = [];
      const downgradedIds: string[] = [];
      const remaining: WorkspaceGrant[] = [];
      for (const grant of current) {
        if (
          grant.managedBy === "assistant_workspaces" &&
          !isAssistantAutoGrantReferencedAcrossConfig(
            cfg.assistantWorkspaces,
            grant,
            process.platform,
          )
        ) {
          if (grant.userAccess === "read_only") {
            // Preserve the user's explicit read-only grant while revoking the
            // assistant-managed read_write elevation (P1-08).
            remaining.push({
              grantId: grant.grantId,
              path: grant.path,
              label: grant.label,
              access: "read_only",
              createdAt: grant.createdAt,
            });
            downgradedIds.push(grant.grantId);
            continue;
          }
          removedIds.push(grant.grantId);
          continue;
        }
        remaining.push(grant);
      }
      if (removedIds.length > 0 || downgradedIds.length > 0) {
        ctx.config.update({ workspaceGrants: remaining });
        ctx.bus.emit("grants.changed");
        if (removedIds.length > 0) {
          ctx.log.info("workspace_grant.auto_reconciled_orphans", {
            count: removedIds.length,
            grant_ids: removedIds,
          });
        }
        if (downgradedIds.length > 0) {
          ctx.log.info("workspace_grant.downgraded_to_user_read_only", {
            count: downgradedIds.length,
            grant_ids: downgradedIds,
          });
        }
      }
      return [...removedIds, ...downgradedIds];
    });
    this.#mutationChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Revokes a grant ONLY if it was auto-created by `assistant_workspaces` and
   * is no longer referenced by ANY persisted instance in `config.assistantWorkspaces`.
   * User-added grants (`managedBy === undefined`) are never removed.
   */
  revokeAutoManaged(grantId: string): Promise<boolean> {
    const run = this.#mutationChain.then(() => {
      const ctx = this.#ctx!;
      const cfg = ctx.config.get();
      const current = cfg.workspaceGrants;
      const target = current.find((g) => g.grantId === grantId);
      if (!target || target.managedBy !== "assistant_workspaces") {
        return false;
      }
      if (
        isAssistantAutoGrantReferencedAcrossConfig(
          cfg.assistantWorkspaces,
          target,
          process.platform,
        )
      ) {
        return false;
      }
      if (target.userAccess === "read_only") {
        const updated = current.map((g) =>
          g.grantId === grantId
            ? {
                grantId: g.grantId,
                path: g.path,
                label: g.label,
                access: "read_only" as const,
                createdAt: g.createdAt,
              }
            : g,
        );
        ctx.config.update({ workspaceGrants: updated });
        ctx.bus.emit("grants.changed");
        ctx.log.info("workspace_grant.downgraded_to_user_read_only", {
          grant_id: grantId,
        });
        return true;
      }
      const remaining = current.filter((g) => g.grantId !== grantId);
      ctx.config.update({ workspaceGrants: remaining });
      ctx.bus.emit("grants.changed");
      ctx.log.info("workspace_grant.auto_revoked", { grant_id: grantId });
      return true;
    });
    this.#mutationChain = run.catch(() => undefined);
    return run;
  }

  async #addSerialized(
    directory: string,
    options?: {
      readonly access?: WorkspaceGrant["access"];
      readonly managedBy?: WorkspaceGrant["managedBy"];
    },
  ): Promise<WorkspaceGrant> {
    const ctx = this.#ctx!;
    if (
      typeof directory !== "string" ||
      directory.length === 0 ||
      directory.length > MAX_WORKSPACE_PATH_LENGTH ||
      hasControlChars(directory)
    ) {
      throw new Error("Workspace path is invalid");
    }
    if (
      process.platform === "win32" &&
      isWindowsDeviceNamespacePath(directory)
    ) {
      throw new Error(
        "Refusing to grant Windows device namespace path as a workspace",
      );
    }
    if (!isAbsolutePlatformPath(directory, process.platform)) {
      throw new Error("Workspace path is invalid");
    }
    const rawHomeDir = this.#options.homeDir ?? os.homedir();
    const realHomeDir = rawHomeDir
      ? await realpath(rawHomeDir).catch(() => rawHomeDir)
      : undefined;
    const validationOpts: ValidateWorkspaceGrantPathOptions = {
      ...(this.#options.homeDir !== undefined
        ? { homeDir: this.#options.homeDir }
        : {}),
      ...(this.#options.protectedPaths !== undefined
        ? { protectedPaths: this.#options.protectedPaths }
        : {}),
    };
    const resolvedValidationOpts: ValidateWorkspaceGrantPathOptions = {
      ...(realHomeDir !== undefined ? { homeDir: realHomeDir } : {}),
      ...(this.#options.protectedPaths !== undefined
        ? { protectedPaths: this.#options.protectedPaths }
        : {}),
    };
    validateWorkspaceGrantPath(directory, validationOpts);
    const resolved = normalizeWorkspacePath(
      await realpath(directory),
      process.platform,
    );
    validateWorkspaceGrantPath(resolved, validationOpts);
    if (realHomeDir && realHomeDir !== rawHomeDir) {
      validateWorkspaceGrantPath(resolved, resolvedValidationOpts);
    }
    if (!(await stat(resolved)).isDirectory())
      throw new Error("Workspace must be a directory");
    const existing = this.list().find((g) =>
      sameWorkspaceGrantPath(g.path, resolved),
    );
    if (existing) {
      const requestedAccess = options?.access ?? "read_write";
      if (
        requestedAccess === "read_write" &&
        existing.access !== "read_write"
      ) {
        throw new WorkspaceGrantReadOnlyConflictError(resolved);
      }
      // When a user manually adds/picks a folder (`managedBy === undefined`)
      // that currently exists only as an auto-managed assistant grant:
      // - If the user requests `read_write` (or the existing grant is already
      //   `read_only`), promote it to user-owned (strip `managedBy`/`userAccess`).
      // - If the user requests `read_only` on an auto `read_write` grant (e.g.
      //   onboarding read-only folder selection), record `userAccess: "read_only"`
      //   without permanently escalating to manual `read_write`; once no assistant
      //   references it, revocation/reconciliation downgrades it to manual
      //   `read_only` (P1-08).
      if (
        !options?.managedBy &&
        existing.managedBy === "assistant_workspaces"
      ) {
        if (
          requestedAccess === "read_only" &&
          existing.access === "read_write"
        ) {
          if (existing.userAccess === "read_only") {
            this.#defaultFailure = undefined;
            return existing;
          }
          const withUserIntent: WorkspaceGrant = {
            ...existing,
            userAccess: "read_only",
          };
          const updated = this.list().map((g) =>
            g.grantId === existing.grantId ? withUserIntent : g,
          );
          ctx.config.update({ workspaceGrants: updated });
          this.#defaultFailure = undefined;
          ctx.bus.emit("grants.changed");
          ctx.log.info("workspace_grant.recorded_user_read_only", {
            grant_id: existing.grantId,
          });
          return withUserIntent;
        }
        const promoted: WorkspaceGrant = {
          grantId: existing.grantId,
          path: existing.path,
          label: existing.label,
          access: existing.access,
          createdAt: existing.createdAt,
        };
        const updated = this.list().map((g) =>
          g.grantId === existing.grantId ? promoted : g,
        );
        ctx.config.update({ workspaceGrants: updated });
        this.#defaultFailure = undefined;
        ctx.bus.emit("grants.changed");
        ctx.log.info("workspace_grant.promoted_to_user_owned", {
          grant_id: existing.grantId,
        });
        return promoted;
      }
      this.#defaultFailure = undefined;
      return existing;
    }
    const grant: WorkspaceGrant = {
      grantId: `grant_${randomUUID()}`,
      path: resolved,
      label: path.basename(resolved) || resolved,
      access: options?.access ?? "read_write",
      createdAt: new Date().toISOString(),
      ...(options?.managedBy ? { managedBy: options.managedBy } : {}),
    };
    ctx.config.update({ workspaceGrants: [...this.list(), grant] });
    this.#defaultFailure = undefined;
    ctx.bus.emit("grants.changed");
    ctx.log.info("workspace_grant.added", { grant_id: grant.grantId });
    return grant;
  }

  // Ensures the default workspace grant exists before the daemon connects.
  // Concurrent callers share one in-flight call so duplicate grants are never
  // added.
  ensureDefault(): Promise<void> {
    this.#ensuringDefault ??= this.#ensureDefault().finally(() => {
      this.#ensuringDefault = undefined;
    });
    return this.#ensuringDefault;
  }

  async #ensureDefault(): Promise<void> {
    const directory = this.#options.defaultDirectory;
    if (!directory) return;
    if (this.list().length > 0) {
      this.#defaultFailure = undefined;
      return;
    }
    try {
      const existingInfo = await lstat(directory).catch(() => undefined);
      if (existingInfo?.isSymbolicLink()) {
        throw new Error("Default workspace path must not be a symlink");
      }
      await mkdir(directory, { recursive: true, mode: 0o755 });
      const postInfo = await lstat(directory);
      if (postInfo.isSymbolicLink() || !postInfo.isDirectory()) {
        throw new Error("Default workspace path must be a regular directory");
      }
      await this.add(directory);
      this.#defaultFailure = undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#ctx!.log.error("workspace_grant.default_failed", {
        directory,
        error: reason,
      });
      this.#defaultFailure = {
        directory,
        error: reason,
      };
    }
  }

  revoke(grantId: string): void {
    const ctx = this.#ctx!;
    const remaining = this.list().filter((g) => g.grantId !== grantId);
    if (remaining.length === this.list().length) return;
    ctx.config.update({ workspaceGrants: remaining });
    ctx.bus.emit("grants.changed");
    ctx.log.info("workspace_grant.revoked", { grant_id: grantId });
  }
}
