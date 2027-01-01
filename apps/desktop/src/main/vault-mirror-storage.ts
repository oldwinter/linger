import fs from "node:fs/promises";
import path from "node:path";

import { instanceRoot } from "@linger/local-installation/instance";
import { z } from "zod";

import { IPC, type VaultMirrorStorageActionResult } from "../shared/api.js";
import {
  LocalModelsStorage,
  type LocalModelsStorageHost,
  isAbsolutePlatformPath,
  isPathWithinRoot,
  isWindowsUncPath,
  normalizePlatformPath,
} from "./local-models-storage.js";
import { LOCAL_INSTANCE } from "./modules.js";

// Directory extensions that macOS LaunchServices executes as bundles instead
// of opening in Finder when passed to shell.openPath.
const MACOS_PACKAGE_EXTENSIONS = new Set([
  ".action",
  ".app",
  ".appex",
  ".bundle",
  ".component",
  ".framework",
  ".kext",
  ".mdimporter",
  ".mpkg",
  ".pkg",
  ".plugin",
  ".prefpane",
  ".qlgenerator",
  ".saver",
  ".scptd",
  ".service",
  ".slidesaver",
  ".systemextension",
  ".workflow",
  ".xpc",
]);

export interface VaultMirrorStorageFs {
  realpath(filePath: string): Promise<string>;
  stat(
    filePath: string,
  ): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
}

export interface VaultMirrorStorageHost {
  openFolder(targetDir?: string): Promise<VaultMirrorStorageActionResult>;
  revealPath(targetPath: string): Promise<VaultMirrorStorageActionResult>;
  openInObsidian(targetDir: string): Promise<VaultMirrorStorageActionResult>;
}

export function storageHosts(
  daemon: { localmodelsBaseDirectory(): string | undefined },
  localServer: {
    readonly home: string;
    activeHome?: () => Promise<string>;
  },
  shell: {
    openPath(directoryPath: string): Promise<string>;
    showItemInFolder(filePath: string): void;
  },
  openWithXdg: ((directoryPath: string) => Promise<void>) | undefined,
  openExternal: (url: string) => Promise<void>,
  runtime?: {
    readonly platform?: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly openObsidianWithXdg?: (
      url: string,
      options?: { readonly allowedRoots?: readonly string[] },
    ) => Promise<void>;
  },
) {
  const openPath = (d: string) => shell.openPath(d);
  const showItemInFolder = (f: string) => shell.showItemInFolder(f);
  return {
    localModelsStorage: new LocalModelsStorage({
      resolveBaseDir: () => daemon.localmodelsBaseDirectory(),
      openPath,
      openWithXdg,
      showItemInFolder,
    }),
    vaultMirrorStorage: new VaultMirrorStorage({
      platform: runtime?.platform,
      env: runtime?.env,
      resolveLocalHomeDir: async () => {
        const home = localServer.activeHome
          ? await localServer.activeHome()
          : localServer.home;
        return home ? instanceRoot({ name: LOCAL_INSTANCE, home }) : undefined;
      },
      openPath,
      openWithXdg,
      ...(runtime?.openObsidianWithXdg
        ? { openObsidianWithXdg: runtime.openObsidianWithXdg }
        : {}),
      showItemInFolder,
      openExternal,
    }),
  };
}

export interface VaultMirrorStorageOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Resolves the desktop instance root (`<LINGER_HOME>/instances/desktop`). */
  readonly resolveLocalHomeDir: () =>
    | string
    | undefined
    | Promise<string | undefined>;
  readonly fs?: VaultMirrorStorageFs;
  readonly openPath: (directoryPath: string) => Promise<string>;
  readonly openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly openObsidianWithXdg?: (
    url: string,
    options?: { readonly allowedRoots?: readonly string[] },
  ) => Promise<void>;
  readonly showItemInFolder: (filePath: string) => void;
  readonly openExternal: (url: string) => Promise<void>;
}

function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasMacOSPackageSegment(
  cleanPath: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform !== "darwin") return false;
  const segments = cleanPath.split("/");
  for (const segment of segments) {
    if (!segment) continue;
    const ext = path.posix.extname(segment).toLowerCase();
    if (ext && MACOS_PACKAGE_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  return false;
}

/**
 * Scoped main-process opener for the readable Agent Vault Mirror.
 * Every path is canonicalized via `realpath` and pinned strictly inside
 * `<localHome>/data/vault-mirror` (never touching `local-recovery/` or any
 * external path). macOS bundle directories (`.app`, `.bundle`, etc.) are
 * refused by `openFolder`/`openInObsidian`, and individual files are only
 * ever revealed via `showItemInFolder`.
 */
export class VaultMirrorStorage implements VaultMirrorStorageHost {
  readonly #platform: NodeJS.Platform;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #resolveLocalHomeDir: () =>
    | string
    | undefined
    | Promise<string | undefined>;
  readonly #fs: VaultMirrorStorageFs;
  readonly #openPath: (directoryPath: string) => Promise<string>;
  readonly #openWithXdg: ((directoryPath: string) => Promise<void>) | undefined;
  readonly #openObsidianWithXdg:
    | ((
        url: string,
        options?: { readonly allowedRoots?: readonly string[] },
      ) => Promise<void>)
    | undefined;
  readonly #showItemInFolder: (filePath: string) => void;
  readonly #openExternal: (url: string) => Promise<void>;

  constructor(options: VaultMirrorStorageOptions) {
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#resolveLocalHomeDir = options.resolveLocalHomeDir;
    this.#fs = options.fs ?? fs;
    this.#openPath = options.openPath;
    this.#openWithXdg = options.openWithXdg;
    this.#openObsidianWithXdg = options.openObsidianWithXdg;
    this.#showItemInFolder = options.showItemInFolder;
    this.#openExternal = options.openExternal;
  }

  async openFolder(
    targetDir?: string,
  ): Promise<VaultMirrorStorageActionResult> {
    const resolvedRoot = await this.#resolveCanonicalVaultMirrorRoot();
    if (!resolvedRoot.ok) return resolvedRoot.result;

    if (!targetDir) {
      if (hasMacOSPackageSegment(resolvedRoot.cleanRoot, this.#platform)) {
        return { ok: false, code: "INVALID_PATH" };
      }
      return this.#openVerifiedDirectory(resolvedRoot.cleanRoot);
    }

    const verified = await this.#resolveContainedDirectory(
      resolvedRoot.rootReal,
      targetDir,
    );
    if (!verified.ok) return verified.result;
    return this.#openVerifiedDirectory(verified.cleanTarget);
  }

  async revealPath(
    targetPath: string,
  ): Promise<VaultMirrorStorageActionResult> {
    if (
      typeof targetPath !== "string" ||
      !isAbsolutePlatformPath(targetPath, this.#platform)
    ) {
      return { ok: false, code: "INVALID_PATH" };
    }
    const resolvedRoot = await this.#resolveCanonicalVaultMirrorRoot();
    if (!resolvedRoot.ok) return resolvedRoot.result;
    if (
      this.#platform === "win32" &&
      isWindowsUncPath(targetPath) &&
      !isWindowsUncPath(resolvedRoot.rootReal)
    ) {
      return { ok: false, code: "OUTSIDE_ROOT" };
    }

    let targetReal: string;
    try {
      targetReal = await this.#fs.realpath(targetPath);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, code: "NOT_FOUND" };
      }
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }

    if (
      (this.#platform === "win32" &&
        isWindowsUncPath(targetReal) &&
        !isWindowsUncPath(resolvedRoot.rootReal)) ||
      !isPathWithinRoot(resolvedRoot.rootReal, targetReal, this.#platform)
    ) {
      return { ok: false, code: "OUTSIDE_ROOT" };
    }

    let targetStat: { isDirectory(): boolean; isFile(): boolean };
    try {
      targetStat = await this.#fs.stat(targetReal);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, code: "NOT_FOUND" };
      }
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }

    const cleanTarget = normalizePlatformPath(targetReal, this.#platform);
    if (targetStat.isFile() || targetStat.isDirectory()) {
      return this.#revealInFolder(cleanTarget);
    }
    return { ok: false, code: "INVALID_PATH" };
  }

  async openInObsidian(
    targetDir: string,
  ): Promise<VaultMirrorStorageActionResult> {
    const resolvedRoot = await this.#resolveCanonicalVaultMirrorRoot();
    if (!resolvedRoot.ok) return resolvedRoot.result;

    const verified = await this.#resolveContainedDirectory(
      resolvedRoot.rootReal,
      targetDir,
    );
    if (!verified.ok) return verified.result;

    if (this.#platform === "linux" && !this.#hasLinuxDisplay()) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: "No graphical desktop session is available.",
      };
    }

    const obsidianUrl = `obsidian://open?path=${encodeURIComponent(verified.cleanTarget)}`;
    try {
      if (this.#platform === "linux" && this.#openObsidianWithXdg) {
        await this.#openObsidianWithXdg(obsidianUrl, {
          allowedRoots: [resolvedRoot.rootReal],
        });
      } else {
        await this.#openExternal(obsidianUrl);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }
  }

  async #resolveContainedDirectory(
    rootReal: string,
    targetDir: string,
  ): Promise<
    | { readonly ok: true; readonly cleanTarget: string }
    | { readonly ok: false; readonly result: VaultMirrorStorageActionResult }
  > {
    if (
      typeof targetDir !== "string" ||
      !isAbsolutePlatformPath(targetDir, this.#platform)
    ) {
      return { ok: false, result: { ok: false, code: "INVALID_PATH" } };
    }
    if (
      this.#platform === "win32" &&
      isWindowsUncPath(targetDir) &&
      !isWindowsUncPath(rootReal)
    ) {
      return { ok: false, result: { ok: false, code: "OUTSIDE_ROOT" } };
    }
    let targetReal: string;
    try {
      targetReal = await this.#fs.realpath(targetDir);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
      return {
        ok: false,
        result: {
          ok: false,
          code: "OPEN_FAILED",
          message: errorMessage(error),
        },
      };
    }
    if (
      (this.#platform === "win32" &&
        isWindowsUncPath(targetReal) &&
        !isWindowsUncPath(rootReal)) ||
      !isPathWithinRoot(rootReal, targetReal, this.#platform)
    ) {
      return { ok: false, result: { ok: false, code: "OUTSIDE_ROOT" } };
    }
    let targetStat: { isDirectory(): boolean; isFile(): boolean };
    try {
      targetStat = await this.#fs.stat(targetReal);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
      return {
        ok: false,
        result: {
          ok: false,
          code: "OPEN_FAILED",
          message: errorMessage(error),
        },
      };
    }
    if (!targetStat.isDirectory()) {
      return { ok: false, result: { ok: false, code: "INVALID_PATH" } };
    }
    const cleanTarget = normalizePlatformPath(targetReal, this.#platform);
    if (hasMacOSPackageSegment(cleanTarget, this.#platform)) {
      return { ok: false, result: { ok: false, code: "INVALID_PATH" } };
    }
    return { ok: true, cleanTarget };
  }

  async #resolveCanonicalVaultMirrorRoot(): Promise<
    | {
        readonly ok: true;
        readonly rootReal: string;
        readonly cleanRoot: string;
      }
    | { readonly ok: false; readonly result: VaultMirrorStorageActionResult }
  > {
    let homeDir: string | undefined;
    try {
      homeDir = await this.#resolveLocalHomeDir();
    } catch {
      return { ok: false, result: { ok: false, code: "NOT_AVAILABLE" } };
    }
    if (!homeDir || !isAbsolutePlatformPath(homeDir, this.#platform)) {
      return { ok: false, result: { ok: false, code: "NOT_AVAILABLE" } };
    }
    const platformPath = this.#platform === "win32" ? path.win32 : path.posix;
    const mirrorRoot = platformPath.join(homeDir, "data", "vault-mirror");
    let rootReal: string;
    try {
      rootReal = await this.#fs.realpath(mirrorRoot);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
      return {
        ok: false,
        result: {
          ok: false,
          code: "OPEN_FAILED",
          message: errorMessage(error),
        },
      };
    }
    try {
      const rootStat = await this.#fs.stat(rootReal);
      if (!rootStat.isDirectory()) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
      return {
        ok: false,
        result: {
          ok: false,
          code: "OPEN_FAILED",
          message: errorMessage(error),
        },
      };
    }
    return {
      ok: true,
      rootReal,
      cleanRoot: normalizePlatformPath(rootReal, this.#platform),
    };
  }

  #hasLinuxDisplay(): boolean {
    return Boolean(this.#env.DISPLAY || this.#env.WAYLAND_DISPLAY);
  }

  async #openVerifiedDirectory(
    cleanDirectory: string,
  ): Promise<VaultMirrorStorageActionResult> {
    if (this.#platform === "linux") {
      if (!this.#hasLinuxDisplay()) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: "No graphical desktop session is available.",
        };
      }
      if (this.#openWithXdg) {
        try {
          await this.#openWithXdg(cleanDirectory);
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
    try {
      const failure = await this.#openPath(cleanDirectory);
      if (failure) {
        return { ok: false, code: "OPEN_FAILED", message: failure };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }
  }

  #revealInFolder(cleanTarget: string): VaultMirrorStorageActionResult {
    if (this.#platform === "linux" && !this.#hasLinuxDisplay()) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: "No graphical desktop session is available.",
      };
    }
    try {
      this.#showItemInFolder(cleanTarget);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }
  }
}

const storageTargetPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  }, "Path must not contain control characters");

export function registerStorageIpc(options: {
  readonly handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly localModelsStorage: LocalModelsStorageHost | undefined;
  readonly vaultMirrorStorage: VaultMirrorStorageHost | undefined;
}): void {
  const { handleMainFrame, localModelsStorage, vaultMirrorStorage } = options;
  if (localModelsStorage) {
    handleMainFrame(IPC.localModelsStorageOpenFolder, () =>
      localModelsStorage.openFolder(),
    );
    handleMainFrame(IPC.localModelsStorageRevealPath, (targetPath) => {
      const parsed = storageTargetPathSchema.safeParse(targetPath);
      if (!parsed.success) {
        return { ok: false, code: "INVALID_PATH" } as const;
      }
      return localModelsStorage.revealPath(parsed.data);
    });
  }
  if (vaultMirrorStorage) {
    handleMainFrame(IPC.vaultMirrorOpenFolder, (targetDir) => {
      if (targetDir === undefined || targetDir === null || targetDir === "") {
        return vaultMirrorStorage.openFolder();
      }
      const parsed = storageTargetPathSchema.safeParse(targetDir);
      if (!parsed.success) {
        return { ok: false, code: "INVALID_PATH" } as const;
      }
      return vaultMirrorStorage.openFolder(parsed.data);
    });
    handleMainFrame(IPC.vaultMirrorRevealPath, (targetPath) => {
      const parsed = storageTargetPathSchema.safeParse(targetPath);
      if (!parsed.success) {
        return { ok: false, code: "INVALID_PATH" } as const;
      }
      return vaultMirrorStorage.revealPath(parsed.data);
    });
    handleMainFrame(IPC.vaultMirrorOpenInObsidian, (targetDir) => {
      const parsed = storageTargetPathSchema.safeParse(targetDir);
      if (!parsed.success) {
        return { ok: false, code: "INVALID_PATH" } as const;
      }
      return vaultMirrorStorage.openInObsidian(parsed.data);
    });
  }
}
