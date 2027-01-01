import path from "node:path";

export const WINDOWS_UNINSTALLER_FILE = "Uninstall LingerX.exe";
export const WINDOWS_CURRENT_POINTER_FILE = "current.json";
export const WINDOWS_LEGACY_EXE_PREFIX = ".lingerx-legacy-exe-";
export const WINDOWS_LAUNCHER_REL_PARTS = [
  "resources",
  "launcher",
  "LingerX.exe",
] as const;
export const WINDOWS_LEGACY_INSTALLER_SCRIPT_REL_PARTS = [
  "resources",
  "app",
  "dist",
  "installer",
  "installer.js",
] as const;
export const WINDOWS_LEGACY_INSTALLER_STUB_CONTENT =
  "// Forwarded by LingerX thin launcher to the active app-<version> installer.\n";

/**
 * Pure 7-bit ASCII, encoding-independent cmd.exe CLI wrapper for
 * `bin\linger.cmd` and `bin\lingerx.cmd`. Resolves `current.json` (validating
 * `"schema":1` and matching only real `app-*` subdirectories on disk) to
 * `<installDir>\app-<version>\resources\computer\linger-computer-daemon.exe`,
 * with safe fallback to legacy flat `<installDir>\resources\computer\...` or
 * existing `app-*` directories. Preserves `setlocal DisableDelayedExpansion`
 * and `%~dp0`-relative resolution with zero `$INSTDIR` embedding (#2827, #3031).
 */
export const WINDOWS_CLI_CMD_WRAPPER_LINES = [
  "@echo off",
  "setlocal DisableDelayedExpansion",
  'set "LINGER_ROOT=%~dp0.."',
  'set "LINGER_CLI_DAEMON="',
  'if not exist "%LINGER_ROOT%\\current.json" goto :linger_flat_or_scan',
  "if not defined SystemRoot goto :linger_scan_fallback",
  '"%SystemRoot%\\System32\\findstr.exe" /r /c:"\\"schema\\"[ ]*:[ ]*1[,} ]" /c:"\\"schema\\"[ ]*:[ ]*1$" <"%LINGER_ROOT%\\current.json" >nul 2>nul || goto :linger_scan_fallback',
  'for /d %%D in ("%LINGER_ROOT%\\app-*") do if not defined LINGER_CLI_DAEMON if exist "%%~fD\\resources\\computer\\linger-computer-daemon.exe" "%SystemRoot%\\System32\\findstr.exe" /l /c:"\\"dir\\":\\"%%~nxD\\"" /c:"\\"dir\\": \\"%%~nxD\\"" <"%LINGER_ROOT%\\current.json" >nul 2>nul && set "LINGER_CLI_DAEMON=%%~fD\\resources\\computer\\linger-computer-daemon.exe"',
  "if defined LINGER_CLI_DAEMON goto :linger_run",
  ":linger_scan_fallback",
  'for /d %%D in ("%LINGER_ROOT%\\app-*") do if exist "%%~fD\\resources\\computer\\linger-computer-daemon.exe" set "LINGER_CLI_DAEMON=%%~fD\\resources\\computer\\linger-computer-daemon.exe"',
  "if defined LINGER_CLI_DAEMON goto :linger_run",
  ":linger_flat_or_scan",
  'if exist "%LINGER_ROOT%\\resources\\computer\\linger-computer-daemon.exe" set "LINGER_CLI_DAEMON=%LINGER_ROOT%\\resources\\computer\\linger-computer-daemon.exe"',
  "if defined LINGER_CLI_DAEMON goto :linger_run",
  'for /d %%D in ("%LINGER_ROOT%\\app-*") do if exist "%%~fD\\resources\\computer\\linger-computer-daemon.exe" set "LINGER_CLI_DAEMON=%%~fD\\resources\\computer\\linger-computer-daemon.exe"',
  'if not defined LINGER_CLI_DAEMON set "LINGER_CLI_DAEMON=%LINGER_ROOT%\\resources\\computer\\linger-computer-daemon.exe"',
  ":linger_run",
  '"%LINGER_CLI_DAEMON%" cli %*',
] as const;

export const WINDOWS_CLI_CMD_WRAPPER_CONTENT = `${WINDOWS_CLI_CMD_WRAPPER_LINES.join("\r\n")}\r\n`;

const APP_VERSION_DIR_PATTERN = /^app-[0-9A-Za-z][0-9A-Za-z._-]*$/;
const APP_DIR_SEMVER_PATTERN =
  /^app-(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)$/;
const APP_DIR_SUFFIXED_SEMVER_PATTERN =
  /^app-(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)-(\d{10,})(?:-\d+)?$/;

export type WindowsInstallLayout =
  | {
      readonly layout: "versioned";
      readonly installDir: string;
      readonly versionDir: string;
      readonly launcherPath: string;
    }
  | {
      readonly layout: "flat";
      readonly installDir: string;
      readonly launcherPath: string;
    };

export interface WindowsCurrentPointer {
  readonly schema: 1;
  readonly version: string;
  readonly dir: string;
}

export function isWindowsAppVersionDirName(name: string): boolean {
  if (!APP_VERSION_DIR_PATTERN.test(name)) return false;
  return !name.includes("..") && !name.includes("/") && !name.includes("\\");
}

/**
 * Resolves whether a Windows Electron executable belongs to a versioned
 * (`<installDir>\app-<version>\LingerX.exe`) or legacy flat
 * (`<installDir>\LingerX.exe`) NSIS installation. Portable zips have no
 * `Uninstall LingerX.exe` and return `undefined`.
 */
export function parseWindowsInstallLayout(
  execPath: string,
  exists: (file: string) => boolean,
): WindowsInstallLayout | undefined {
  const execDir = path.win32.dirname(execPath);
  const execDirName = path.win32.basename(execDir);
  if (isWindowsAppVersionDirName(execDirName)) {
    const parentDir = path.win32.dirname(execDir);
    if (
      parentDir !== execDir &&
      exists(path.win32.join(parentDir, WINDOWS_UNINSTALLER_FILE))
    ) {
      return {
        layout: "versioned",
        installDir: parentDir,
        versionDir: execDir,
        launcherPath: path.win32.join(parentDir, "LingerX.exe"),
      };
    }
  }
  if (exists(path.win32.join(execDir, WINDOWS_UNINSTALLER_FILE))) {
    return {
      layout: "flat",
      installDir: execDir,
      launcherPath: execPath,
    };
  }
  return undefined;
}

export function parseCurrentPointer(
  raw: string,
): WindowsCurrentPointer | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema !== 1 ||
      typeof parsed.version !== "string" ||
      !parsed.version.trim() ||
      typeof parsed.dir !== "string" ||
      !isWindowsAppVersionDirName(parsed.dir)
    ) {
      return undefined;
    }
    return {
      schema: 1,
      version: parsed.version.trim(),
      dir: parsed.dir,
    };
  } catch {
    return undefined;
  }
}

const LEGACY_FLAT_ROOT_ENTRIES = new Set([
  "locales",
  "swiftshader",
  "chrome_100_percent.pak",
  "chrome_200_percent.pak",
  "d3dcompiler_47.dll",
  "dxcompiler.dll",
  "dxil.dll",
  "ffmpeg.dll",
  "icudtl.dat",
  "libegl.dll",
  "libglesv2.dll",
  "license",
  "licenses.chromium.html",
  "resources.pak",
  "snapshot_blob.bin",
  "v8_context_snapshot.bin",
  "version",
  "vk_swiftshader.dll",
  "vk_swiftshader_icd.json",
  "vulkan-1.dll",
]);

export const WINDOWS_LEGACY_FLAT_RESOURCE_SUBDIRS = [
  "cli",
  "computer",
  "runtime",
  "launcher",
  "linger.ico",
] as const;

const LEGACY_RESOURCES_APP_ROOT_ENTRIES = new Set([
  "package.json",
  "node_modules",
  "app.asar",
  "app.asar.unpacked",
]);

const LEGACY_RESOURCES_APP_DIST_ENTRIES = new Set([
  "main",
  "preload",
  "renderer",
  "web",
  "seed",
  "teamhub-cli",
  "computer",
  "computer-tools",
  "optional-packs",
  "optional-packs-staging",
  "source",
]);

const LEGACY_RESOURCES_APP_INSTALLER_ENTRIES = new Set([
  "native",
  "source",
  "distribution.json",
  "manifest.json",
  "seed-manifest.json",
  "installer.js.map",
]);

const LEGACY_RESOURCES_APP_INSTALLER_PREFIXES = [
  "bundled-localmodels-",
  "teamhub-",
  "runtime-",
] as const;

export function extractVersionFromWindowsAppDir(
  name: string,
): string | undefined {
  if (!isWindowsAppVersionDirName(name)) return undefined;
  const suffixed = APP_DIR_SUFFIXED_SEMVER_PATTERN.exec(name);
  if (suffixed?.[1]) return suffixed[1];
  const exact = APP_DIR_SEMVER_PATTERN.exec(name);
  if (exact?.[1]) return exact[1];
  return undefined;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly pre: readonly string[];
}

function parseSemverLoose(raw: string): ParsedSemver | undefined {
  const trimmed = raw.trim().split("+", 1)[0] ?? "";
  const dashIdx = trimmed.indexOf("-");
  const core = dashIdx >= 0 ? trimmed.slice(0, dashIdx) : trimmed;
  const prePart = dashIdx >= 0 ? trimmed.slice(dashIdx + 1) : "";
  const pre = prePart ? prePart.split(".") : [];
  if (dashIdx >= 0 && (pre.length === 0 || pre.some((p) => !p))) {
    return undefined;
  }
  const parts = core.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) {
    return undefined;
  }
  return {
    major: Number.parseInt(parts[0]!, 10),
    minor: Number.parseInt(parts[1]!, 10),
    patch: Number.parseInt(parts[2]!, 10),
    pre,
  };
}

export function compareWindowsAppVersionDirs(a: string, b: string): number {
  const verA = extractVersionFromWindowsAppDir(a);
  const verB = extractVersionFromWindowsAppDir(b);
  const pa = verA ? parseSemverLoose(verA) : undefined;
  const pb = verB ? parseSemverLoose(verB) : undefined;
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    if (pa.patch !== pb.patch) return pa.patch - pb.patch;
    if (pa.pre.length === 0 && pb.pre.length === 0) {
      return a < b ? -1 : a > b ? 1 : 0;
    }
    if (pa.pre.length === 0) return 1;
    if (pb.pre.length === 0) return -1;
    const len = Math.min(pa.pre.length, pb.pre.length);
    for (let i = 0; i < len; i++) {
      const lhs = pa.pre[i]!;
      const rhs = pb.pre[i]!;
      if (lhs === rhs) continue;
      const lhsNum = /^\d+$/.test(lhs);
      const rhsNum = /^\d+$/.test(rhs);
      if (lhsNum && rhsNum) {
        return Number.parseInt(lhs, 10) - Number.parseInt(rhs, 10);
      }
      if (lhsNum) return -1;
      if (rhsNum) return 1;
      return lhs < rhs ? -1 : 1;
    }
    if (pa.pre.length !== pb.pre.length) return pa.pre.length - pb.pre.length;
  } else if (pa) {
    return 1;
  } else if (pb) {
    return -1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Explicit allowlist of confirmed Electron/Chromium/LingerX legacy flat root
 * entries safe to sweep ONLY after a versioned `app-<version>` install has
 * verified healthy startup. Never uses wildcard extension matching so unknown
 * user files (including unknown `.dll`, `.pak`, `.bin`, `.dat`) are preserved.
 */
export function isWindowsLegacyFlatRootCleanupCandidate(name: string): boolean {
  const lower = name.toLowerCase();
  if (
    lower.startsWith(WINDOWS_LEGACY_EXE_PREFIX) ||
    lower.startsWith(".linger-legacy-exe-")
  ) {
    return true;
  }
  return LEGACY_FLAT_ROOT_ENTRIES.has(lower);
}

/**
 * Explicit allowlist of confirmed LingerX-owned entries along legacy flat
 * `resources/app` (depth 0), `resources/app/dist` (depth 1), and
 * `resources/app/dist/installer` (depth 2). Unknown user files at any level
 * are preserved.
 */
export function isWindowsLegacyResourcesAppCleanupCandidate(
  depth: 0 | 1 | 2,
  name: string,
): boolean {
  const lower = name.toLowerCase();
  if (depth === 0) {
    return LEGACY_RESOURCES_APP_ROOT_ENTRIES.has(lower);
  }
  if (depth === 1) {
    return LEGACY_RESOURCES_APP_DIST_ENTRIES.has(lower);
  }
  if (LEGACY_RESOURCES_APP_INSTALLER_ENTRIES.has(lower)) {
    return true;
  }
  return LEGACY_RESOURCES_APP_INSTALLER_PREFIXES.some((prefix) =>
    lower.startsWith(prefix),
  );
}

export interface LoginItemController {
  getLoginItemSettings(options?: {
    readonly path?: string;
    readonly args?: string[];
  }): { readonly openAtLogin: boolean };
  setLoginItemSettings(settings: {
    readonly openAtLogin: boolean;
    readonly path?: string;
    readonly args?: string[];
  }): void;
}

export interface DesktopLoginItemAdapter {
  readonly get: () => boolean;
  readonly set: (on: boolean) => void;
  readonly reconcile: () => boolean;
}

/**
 * Pins Windows "Open at login" (HKCU\...\Run\<AppUserModelID>) to the stable
 * outer thin launcher (`<installDir>\Linger.exe`) on versioned installations
 * so auto-start never breaks after an old `app-<version>` directory is swept.
 *
 * Note: Electron's Windows `setLoginItemSettings` writes or deletes a single
 * registry value keyed by `AppUserModelID` (ignoring `path` when
 * `openAtLogin: false`). Writing `openAtLogin: true` with `targetPath`
 * overwrites any stale per-version `app-<ver>\Linger.exe` value in place, so
 * callers must NOT follow it with `openAtLogin: false`.
 */
export function createDesktopLoginItemAdapter(options: {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly stableLauncherPath?: string;
  readonly app: LoginItemController;
}): DesktopLoginItemAdapter {
  const args = ["--background"];
  const useStablePath =
    options.platform === "win32" &&
    options.stableLauncherPath !== undefined &&
    options.stableLauncherPath.toLowerCase() !== options.execPath.toLowerCase();
  const targetPath = useStablePath ? options.stableLauncherPath : undefined;

  return {
    get: () =>
      targetPath
        ? options.app.getLoginItemSettings({ path: targetPath, args })
            .openAtLogin ||
          options.app.getLoginItemSettings({ path: options.execPath, args })
            .openAtLogin
        : options.app.getLoginItemSettings().openAtLogin,
    set: (on) => {
      if (targetPath) {
        options.app.setLoginItemSettings({
          openAtLogin: on,
          path: targetPath,
          args,
        });
        return;
      }
      options.app.setLoginItemSettings({ openAtLogin: on, args });
    },
    reconcile: () => {
      if (!targetPath) return false;
      const stale = options.app.getLoginItemSettings({
        path: options.execPath,
        args,
      }).openAtLogin;
      if (!stale) return false;
      options.app.setLoginItemSettings({
        openAtLogin: true,
        path: targetPath,
        args,
      });
      return true;
    },
  };
}
