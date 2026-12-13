import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type {
  BaseWindow,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";

import type {
  DesktopAgentPackageRevealResult,
  DesktopAgentPackageSaveRequest,
  DesktopAgentPackageSaveResult,
} from "../shared/api.js";
import { sanitizeFolderSegment } from "./artifact-fs.js";

export const MAX_DESKTOP_AGENT_PACKAGE_BYTES = 50 * 1024 * 1024;
const MAX_TRACKED_SAVED_PATHS = 64;

export interface AgentPackagesHost {
  savePackage(
    request: DesktopAgentPackageSaveRequest,
  ): Promise<DesktopAgentPackageSaveResult>;
  revealSavedPackage(
    savedPath: string,
  ): Promise<DesktopAgentPackageRevealResult>;
}

export interface AgentPackagesOptions {
  readonly downloadsDir: string;
  readonly showSaveDialog: (
    options: SaveDialogOptions,
  ) => Promise<SaveDialogReturnValue>;
  readonly showItemInFolder: (targetPath: string) => void;
}

function normalizePackageFilename(rawFilename: string): string {
  const base = sanitizeFolderSegment(path.basename(rawFilename.trim()));
  const lower = base.toLowerCase();
  if (lower.endsWith(".enc")) {
    return base;
  }
  if (lower.endsWith(".zip")) {
    return base;
  }
  return base ? `${base}.linger-agent.zip` : "agent.linger-agent.zip";
}

function dialogFiltersForFilename(filename: string) {
  if (filename.toLowerCase().endsWith(".enc")) {
    return [{ name: "LingerX Encrypted Backup", extensions: ["enc"] }];
  }
  return [{ name: "LingerX Agent Package", extensions: ["zip"] }];
}

/**
 * Handles native Save As and session-scoped Reveal in Finder / Explorer for
 * exported Agent packages and encrypted full-machine backups. Only paths saved
 * during this app session can be revealed via `revealSavedPackage`.
 */
export class AgentPackages implements AgentPackagesHost {
  readonly #downloadsDir: string;
  readonly #showSaveDialog: (
    options: SaveDialogOptions,
  ) => Promise<SaveDialogReturnValue>;
  readonly #showItemInFolder: (targetPath: string) => void;
  readonly #savedPaths = new Set<string>();

  constructor(options: AgentPackagesOptions) {
    this.#downloadsDir = options.downloadsDir;
    this.#showSaveDialog = options.showSaveDialog;
    this.#showItemInFolder = options.showItemInFolder;
  }

  #rememberPath(realTarget: string): void {
    this.#savedPaths.delete(realTarget);
    this.#savedPaths.add(realTarget);
    if (this.#savedPaths.size > MAX_TRACKED_SAVED_PATHS) {
      const oldest = this.#savedPaths.values().next().value;
      if (oldest) this.#savedPaths.delete(oldest);
    }
  }

  async savePackage(
    request: DesktopAgentPackageSaveRequest,
  ): Promise<DesktopAgentPackageSaveResult> {
    if (
      !request ||
      typeof request.filename !== "string" ||
      !(request.bytes instanceof Uint8Array)
    ) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    if (request.bytes.byteLength === 0) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    if (request.bytes.byteLength > MAX_DESKTOP_AGENT_PACKAGE_BYTES) {
      return { ok: false, code: "FILE_TOO_LARGE" };
    }

    const safeFilename = normalizePackageFilename(request.filename);
    const defaultPath = path.join(this.#downloadsDir, safeFilename);

    let chosen: SaveDialogReturnValue;
    try {
      chosen = await this.#showSaveDialog({
        defaultPath,
        filters: dialogFiltersForFilename(safeFilename),
        showsTagField: false,
      });
    } catch (error) {
      return {
        ok: false,
        code: "SAVE_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (chosen.canceled || !chosen.filePath) {
      return { ok: false, code: "CANCELLED" };
    }

    const targetPath = path.resolve(chosen.filePath);
    const parentDir = path.dirname(targetPath);
    const tempPath = path.join(
      parentDir,
      `.linger-pkg-${randomBytes(8).toString("hex")}.tmp`,
    );

    try {
      await fs.mkdir(parentDir, { recursive: true });
      await fs.writeFile(tempPath, request.bytes, { mode: 0o600 });
      await fs.rename(tempPath, targetPath);
      const canonical = await fs.realpath(targetPath).catch(() => targetPath);
      this.#rememberPath(canonical);
      this.#rememberPath(targetPath);
      return {
        ok: true,
        path: canonical,
        filename: path.basename(canonical),
        sizeBytes: request.bytes.byteLength,
      };
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        code: "SAVE_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async revealSavedPackage(
    savedPath: string,
  ): Promise<DesktopAgentPackageRevealResult> {
    if (typeof savedPath !== "string" || !savedPath.trim()) {
      return { ok: false, code: "NOT_ALLOWED" };
    }
    const resolved = path.resolve(savedPath);
    if (!this.#savedPaths.has(savedPath) && !this.#savedPaths.has(resolved)) {
      return { ok: false, code: "NOT_ALLOWED" };
    }
    try {
      const stat = await fs.lstat(resolved);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return { ok: false, code: "NOT_FOUND" };
      }
      const canonical = await fs.realpath(resolved);
      if (!this.#savedPaths.has(canonical) && !this.#savedPaths.has(resolved)) {
        return { ok: false, code: "NOT_ALLOWED" };
      }
      this.#showItemInFolder(canonical);
      return { ok: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return { ok: false, code: "NOT_FOUND" };
      }
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export function createWindowAgentPackages(
  downloadsDir: string,
  showSave: {
    showSaveDialog(
      window: BaseWindow,
      options: SaveDialogOptions,
    ): Promise<SaveDialogReturnValue>;
    showSaveDialog(options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  },
  showItemInFolder: (targetPath: string) => void,
  getWindow: () => BaseWindow | undefined,
): AgentPackages {
  return new AgentPackages({
    downloadsDir,
    showSaveDialog: (options) => {
      const parent = getWindow();
      return parent && !parent.isDestroyed?.()
        ? showSave.showSaveDialog(parent, options)
        : showSave.showSaveDialog(options);
    },
    showItemInFolder,
  });
}
