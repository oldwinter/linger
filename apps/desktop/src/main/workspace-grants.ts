import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { WorkspaceGrant } from "./config.js";
import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";
import type { Module, ModuleContext } from "./modules.js";

/**
 * Reports whether canonical `targetReal` lies at or beneath canonical
 * `grantRootReal` without prefix-sibling false positives (`/foo/bar-evil` vs
 * `/foo/bar`), handling Windows drive casing and extended-length prefixes.
 */
export function isWithinWorkspaceGrant(
  grantRootReal: string,
  targetReal: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return isPathWithinRoot(grantRootReal, targetReal, platform);
}

function sameWorkspaceGrantPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalizedLeft = normalizePlatformPath(left, platform);
  const normalizedRight = normalizePlatformPath(right, platform);
  return platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

export interface WorkspaceGrantsOptions {
  // System folder picker. Paths never come from the renderer.
  readonly pickDirectory: () => Promise<string | undefined>;
  // Granted automatically once this computer is connected and nothing else
  // is, so Agents can be created without a setup step. Created if missing.
  readonly defaultDirectory?: string;
}

export interface DefaultWorkspaceGrantFailure {
  readonly directory: string;
  readonly error: string;
}

export class WorkspaceGrantsModule implements Module {
  readonly name = "WorkspaceGrants";
  readonly dependsOn = ["Config"];
  readonly #options: WorkspaceGrantsOptions;
  #ctx: ModuleContext | undefined;
  #offComputerChanged: (() => void) | undefined;
  #ensuringDefault: Promise<void> | undefined;
  #defaultFailure: DefaultWorkspaceGrantFailure | undefined;

  constructor(options: WorkspaceGrantsOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#offComputerChanged = ctx.bus.on("computer.changed", (computerId) => {
      if (computerId) void this.ensureDefault();
    });
    if (ctx.config.get().computerId) await this.ensureDefault();
  }

  async stop(): Promise<void> {
    this.#offComputerChanged?.();
  }

  list(): WorkspaceGrant[] {
    return [...this.#ctx!.config.get().workspaceGrants];
  }

  defaultFailure(): DefaultWorkspaceGrantFailure | undefined {
    return this.#defaultFailure;
  }

  async pick(): Promise<WorkspaceGrant | null> {
    const picked = await this.#options.pickDirectory();
    if (!picked) return null;
    return this.add(picked);
  }

  async add(directory: string): Promise<WorkspaceGrant> {
    const ctx = this.#ctx!;
    if (!directory || directory.includes("\0")) {
      throw new Error("Workspace path is invalid");
    }
    const resolved = normalizePlatformPath(
      await realpath(directory),
      process.platform,
    );
    if (!(await stat(resolved)).isDirectory())
      throw new Error("Workspace must be a directory");
    const existing = this.list().find((g) =>
      sameWorkspaceGrantPath(g.path, resolved),
    );
    if (existing) {
      this.#defaultFailure = undefined;
      return existing;
    }
    const grant: WorkspaceGrant = {
      grantId: `grant_${randomUUID()}`,
      path: resolved,
      label: path.basename(resolved) || resolved,
      access: "read_write",
      createdAt: new Date().toISOString(),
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
