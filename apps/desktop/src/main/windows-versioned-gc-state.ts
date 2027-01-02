import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  WINDOWS_HEALTHY_VERSIONS_FILE,
  WINDOWS_LAUNCHER_REL_PARTS,
  extractVersionFromWindowsAppDir,
} from "./windows-install-layout.js";

const MANAGED_DESKTOP_PACKAGE_NAMES = new Set([
  "lingerx-desktop",
  "linger-desktop",
]);

export type SafeDirStatus = "ok" | "missing" | "unsafe";

export function rmOptions(recursive = false): {
  recursive?: boolean;
  force: true;
  maxRetries: number;
  retryDelay: number;
} {
  return {
    ...(recursive ? { recursive: true } : {}),
    force: true,
    maxRetries: 4,
    retryDelay: 50,
  };
}

export async function verifyInstallDirRoot(
  installDir: string,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const resolvedInstall = path.resolve(installDir);
  const parentDir = path.dirname(resolvedInstall);
  if (parentDir === resolvedInstall) return undefined;
  let info;
  try {
    info = await lstat(resolvedInstall);
  } catch {
    return undefined;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
  try {
    const [parentReal, realInstallDir] = await Promise.all([
      realpath(parentDir),
      realpath(resolvedInstall),
    ]);
    const expectedReal = path.join(parentReal, path.basename(resolvedInstall));
    if (
      normalizeWindowsGcPath(realInstallDir, platform) !==
      normalizeWindowsGcPath(expectedReal, platform)
    ) {
      return undefined;
    }
    return realInstallDir;
  } catch {
    return undefined;
  }
}

export function normalizeWindowsGcPath(
  target: string,
  platform: NodeJS.Platform,
): string {
  const resolved = path.resolve(target);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function inspectSafeDirSegment(
  dirPath: string,
  expectedRealPath: string,
  platform: NodeJS.Platform,
): Promise<SafeDirStatus> {
  let info;
  try {
    info = await lstat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "unsafe";
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return "unsafe";
  try {
    const resolved = await realpath(dirPath);
    if (
      normalizeWindowsGcPath(resolved, platform) !==
      normalizeWindowsGcPath(expectedRealPath, platform)
    ) {
      return "unsafe";
    }
  } catch {
    return "unsafe";
  }
  return "ok";
}

export async function isSafeRegularOrMissingFile(
  filePath: string,
  expectedParentRealPath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (info.isSymbolicLink() || !info.isFile()) return false;
  try {
    const resolved = await realpath(filePath);
    return (
      normalizeWindowsGcPath(path.dirname(resolved), platform) ===
      normalizeWindowsGcPath(expectedParentRealPath, platform)
    );
  } catch {
    return false;
  }
}

/**
 * Requires positive evidence that an `app-*` entry under `installDir` is a
 * managed LingerX version directory (never deleting unrelated user files like
 * `app-notes.txt` or unknown user folders like `app-data/personal.md`).
 */
export async function isManagedWindowsVersionDir(
  installDir: string,
  realInstallDir: string,
  name: string,
  platform: NodeJS.Platform,
): Promise<{ readonly managed: boolean; readonly hasExe: boolean }> {
  if (!extractVersionFromWindowsAppDir(name)) {
    return { managed: false, hasExe: false };
  }
  const full = path.join(installDir, name);
  const expectedReal = path.join(realInstallDir, name);
  const dirStatus = await inspectSafeDirSegment(full, expectedReal, platform);
  if (dirStatus !== "ok") {
    return { managed: false, hasExe: false };
  }
  const exePath = path.join(full, "LingerX.exe");
  const exeStat = await lstat(exePath).catch(() => undefined);
  const hasExe = Boolean(exeStat?.isFile() && !exeStat.isSymbolicLink());
  if (hasExe) {
    return { managed: true, hasExe: true };
  }
  const launcherPath = path.join(full, ...WINDOWS_LAUNCHER_REL_PARTS);
  const launcherStat = await lstat(launcherPath).catch(() => undefined);
  if (launcherStat?.isFile() && !launcherStat.isSymbolicLink()) {
    return { managed: true, hasExe: false };
  }
  const pkgPath = path.join(full, "resources", "app", "package.json");
  const pkgStat = await lstat(pkgPath).catch(() => undefined);
  if (
    pkgStat?.isFile() &&
    !pkgStat.isSymbolicLink() &&
    pkgStat.size <= 64 * 1024
  ) {
    try {
      const parsed = JSON.parse(await readFile(pkgPath, "utf8")) as Record<
        string,
        unknown
      >;
      if (
        typeof parsed?.name === "string" &&
        MANAGED_DESKTOP_PACKAGE_NAMES.has(parsed.name.trim().toLowerCase())
      ) {
        return { managed: true, hasExe: false };
      }
    } catch {
      // Unparseable package.json is not positive managed evidence.
    }
  }
  return { managed: false, hasExe: false };
}

export async function readHealthyVersionDirs(
  installDir: string,
  realInstallDir: string,
  platform: NodeJS.Platform,
): Promise<readonly string[]> {
  const filePath = path.join(installDir, WINDOWS_HEALTHY_VERSIONS_FILE);
  if (!(await isSafeRegularOrMissingFile(filePath, realInstallDir, platform))) {
    return [];
  }
  const raw = await readFile(filePath, "utf8").catch(() => undefined);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema !== 1 ||
      !Array.isArray(parsed.verified)
    ) {
      return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed.verified) {
      if (
        typeof entry !== "string" ||
        !extractVersionFromWindowsAppDir(entry)
      ) {
        continue;
      }
      const key = entry.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

export async function writeHealthyVersionDirs(options: {
  readonly installDir: string;
  readonly realInstallDir: string;
  readonly activeDirName: string;
  readonly priorVerified: readonly string[];
  readonly existingManagedNames: ReadonlySet<string>;
  readonly platform: NodeJS.Platform;
  readonly doRename: (from: string, to: string) => Promise<void>;
}): Promise<void> {
  const filePath = path.join(options.installDir, WINDOWS_HEALTHY_VERSIONS_FILE);
  if (
    !(await isSafeRegularOrMissingFile(
      filePath,
      options.realInstallDir,
      options.platform,
    ))
  ) {
    return;
  }
  const next: string[] = [options.activeDirName];
  const seen = new Set<string>([options.activeDirName.toLowerCase()]);
  for (const dirName of options.priorVerified) {
    const key = dirName.toLowerCase();
    if (seen.has(key) || !options.existingManagedNames.has(key)) continue;
    seen.add(key);
    next.push(dirName);
    if (next.length >= 16) break;
  }
  const tempPath = path.join(
    options.installDir,
    `.${WINDOWS_HEALTHY_VERSIONS_FILE}.${randomUUID().slice(0, 8)}.tmp`,
  );
  try {
    await writeFile(
      tempPath,
      `${JSON.stringify({ schema: 1, verified: next })}\n`,
      { mode: 0o600 },
    );
    await options.doRename(tempPath, filePath);
  } catch {
    await rm(tempPath, { force: true, maxRetries: 4, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
}
