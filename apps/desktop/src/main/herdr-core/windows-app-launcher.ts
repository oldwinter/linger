import path from "node:path";

import {
  isAbsolutePlatformPath,
  normalizePlatformPath,
} from "../local-models-storage.js";

export type WindowsEditorApp = "vscode" | "cursor";

export type WindowsFileProbeResult = "file" | "missing" | "access_denied";

export type ResolvedWindowsAppTarget =
  | {
      readonly kind: "direct";
      readonly executablePath: string;
      readonly isGuiApp: boolean;
    }
  | {
      readonly kind: "batch";
      readonly executablePath: string;
    }
  | {
      readonly kind: "access_denied";
      readonly candidatePath: string;
    };

export type WindowsAppLaunchPlan =
  | {
      readonly ok: true;
      readonly kind: "direct";
      readonly command: string;
      readonly args: readonly string[];
      readonly detached: boolean;
    }
  | {
      readonly ok: true;
      readonly kind: "batch";
      readonly command: string;
      readonly args: readonly string[];
      readonly windowsVerbatimArguments: true;
    }
  | {
      readonly ok: false;
      readonly code:
        | "APP_NOT_FOUND"
        | "APP_ACCESS_DENIED"
        | "UNSAFE_BATCH_ARGUMENT";
      readonly message: string;
    };

export interface ResolveWindowsAppOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isFile?: (candidatePath: string) => boolean;
  readonly probeFile?: (candidatePath: string) => WindowsFileProbeResult;
}

interface WindowsStandardInstallLocation {
  readonly envVar: "LOCALAPPDATA" | "ProgramFiles" | "ProgramFiles(x86)";
  readonly segments: readonly string[];
}

interface WindowsShimCompanionRule {
  readonly requiredTrailingDirs: readonly string[];
  readonly relativeExeSegments: readonly string[];
}

interface WindowsAppDefinition {
  readonly cliBin: string;
  readonly displayName: string;
  readonly guiExeName: string;
  readonly companionRules: readonly WindowsShimCompanionRule[];
  readonly standardInstallSubpaths: readonly WindowsStandardInstallLocation[];
}

interface ParsedWindowsPathext {
  readonly directExts: readonly string[];
  readonly batchExts: readonly string[];
}

const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const DIRECT_EXTENSIONS: ReadonlySet<string> = new Set([".exe", ".com"]);
const BATCH_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat"]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/u;

// Reject ASCII control chars, quotes, and cmd.exe metacharacters (command
// chaining, pipes, redirection, env/delayed expansion, escaping, parenthesized
// block breakout, and backticks) before invoking cmd.exe /d /s /c.
// eslint-disable-next-line no-control-regex
const UNSAFE_CMD_TOKEN_PATTERN = /[\x00-\x1f\x7f"%!&|<>^()`]/u;

const WINDOWS_APP_DEFINITIONS: Readonly<
  Record<WindowsEditorApp, WindowsAppDefinition>
> = {
  vscode: {
    cliBin: "code",
    displayName: "Visual Studio Code",
    guiExeName: "Code.exe",
    // Match the most specific shim layout first so a flat ...\bin\code.cmd
    // never jumps three levels up to an unrelated install.
    companionRules: [
      {
        requiredTrailingDirs: ["resources", "app", "bin"],
        relativeExeSegments: ["..", "..", "..", "Code.exe"],
      },
      {
        requiredTrailingDirs: ["bin"],
        relativeExeSegments: ["..", "Code.exe"],
      },
    ],
    standardInstallSubpaths: [
      {
        envVar: "LOCALAPPDATA",
        segments: ["Programs", "Microsoft VS Code", "Code.exe"],
      },
      {
        envVar: "ProgramFiles",
        segments: ["Microsoft VS Code", "Code.exe"],
      },
      {
        envVar: "ProgramFiles(x86)",
        segments: ["Microsoft VS Code", "Code.exe"],
      },
    ],
  },
  cursor: {
    cliBin: "cursor",
    displayName: "Cursor",
    guiExeName: "Cursor.exe",
    // Official Cursor installs put cursor.cmd under ...\resources\app\bin\;
    // flat ...\bin\cursor.cmd installs only check sibling ..\Cursor.exe.
    companionRules: [
      {
        requiredTrailingDirs: ["resources", "app", "bin"],
        relativeExeSegments: ["..", "..", "..", "Cursor.exe"],
      },
      {
        requiredTrailingDirs: ["bin"],
        relativeExeSegments: ["..", "Cursor.exe"],
      },
    ],
    standardInstallSubpaths: [
      {
        envVar: "LOCALAPPDATA",
        segments: ["Programs", "cursor", "Cursor.exe"],
      },
      {
        envVar: "LOCALAPPDATA",
        segments: ["Programs", "Cursor", "Cursor.exe"],
      },
      {
        envVar: "ProgramFiles",
        segments: ["cursor", "Cursor.exe"],
      },
      {
        envVar: "ProgramFiles",
        segments: ["Cursor", "Cursor.exe"],
      },
      {
        envVar: "ProgramFiles(x86)",
        segments: ["cursor", "Cursor.exe"],
      },
      {
        envVar: "ProgramFiles(x86)",
        segments: ["Cursor", "Cursor.exe"],
      },
    ],
  },
};

function isSafeWin32LocalAbsolutePath(rawPath: string): boolean {
  if (!rawPath || CONTROL_CHAR_PATTERN.test(rawPath)) {
    return false;
  }
  if (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) {
    return false;
  }
  return isAbsolutePlatformPath(rawPath, "win32");
}

function normalizeWin32Path(rawPath: string): string {
  return path.win32.resolve(normalizePlatformPath(rawPath, "win32"));
}

function hasTrailingDirSegments(
  dir: string,
  expected: readonly string[],
): boolean {
  let cursor = normalizeWin32Path(dir);
  for (let i = expected.length - 1; i >= 0; i -= 1) {
    const base = path.win32.basename(cursor).toLowerCase();
    if (!base || base !== expected[i]!.toLowerCase()) {
      return false;
    }
    const parent = path.win32.dirname(cursor);
    if (parent === cursor) {
      return false;
    }
    cursor = parent;
  }
  return true;
}

function splitWindowsPathEntries(rawPath: string): string[] {
  const entries: string[] = [];
  let current = "";
  let inQuotes = false;

  for (const ch of rawPath) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ";" && !inQuotes) {
      entries.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  entries.push(current);
  return entries;
}

/**
 * Case-insensitive environment lookup matching Windows semantics even when
 * running unit tests on POSIX hosts.
 */
export function getWindowsEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  if (
    Object.prototype.hasOwnProperty.call(env, name) &&
    typeof env[name] === "string"
  ) {
    return env[name];
  }
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function parseWindowsPathext(
  rawPathext: string | undefined,
): ParsedWindowsPathext {
  const source = rawPathext?.trim() || DEFAULT_WINDOWS_PATHEXT;
  const directFound = new Set<string>();
  const batchExts: string[] = [];
  const batchSeen = new Set<string>();

  for (const rawExt of source.split(";")) {
    const trimmed = rawExt.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (DIRECT_EXTENSIONS.has(ext)) {
      directFound.add(ext);
    } else if (BATCH_EXTENSIONS.has(ext) && !batchSeen.has(ext)) {
      batchSeen.add(ext);
      batchExts.push(ext);
    }
  }

  const directExts: string[] = [];
  if (directFound.has(".exe")) directExts.push(".exe");
  if (directFound.has(".com")) directExts.push(".com");
  return { directExts, batchExts };
}

function parseWindowsPathDirs(rawPath: string | undefined): string[] {
  if (!rawPath) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];

  for (const rawEntry of splitWindowsPathEntries(rawPath)) {
    let entry = rawEntry.trim();
    if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
      entry = entry.slice(1, -1).trim();
    }
    if (!entry || entry.includes('"') || !isSafeWin32LocalAbsolutePath(entry)) {
      continue;
    }
    const normalized = normalizeWin32Path(entry);
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(normalized);
  }
  return dirs;
}

/**
 * Reports whether `value` can be safely double-quoted inside a
 * `cmd.exe /d /s /c` invocation without risk of quote breakout, variable
 * expansion, or shell command injection (CVE-2024-27980).
 */
export function isSafeWindowsCmdToken(value: string): boolean {
  if (!value) return false;
  if (UNSAFE_CMD_TOKEN_PATTERN.test(value)) return false;
  // A trailing backslash before a closing quote is parsed as an escaped quote
  // by CommandLineToArgvW when a .cmd wrapper forwards %* to a child binary.
  if (value.endsWith("\\")) return false;
  return true;
}

/**
 * Resolves `ComSpec` (validating that it is a safe local absolute `cmd.exe`
 * path and verifying existence when `isFile` is provided), falling back to
 * `%SystemRoot%\System32\cmd.exe` and finally `"cmd.exe"`.
 */
export function resolveWindowsCmdExe(
  env: Readonly<Record<string, string | undefined>>,
  isFile?: (candidatePath: string) => boolean,
): string {
  const rawComSpec = getWindowsEnv(env, "ComSpec")?.trim();
  if (rawComSpec) {
    const unquoted =
      rawComSpec.length >= 2 &&
      rawComSpec.startsWith('"') &&
      rawComSpec.endsWith('"')
        ? rawComSpec.slice(1, -1).trim()
        : rawComSpec;
    if (
      !unquoted.includes('"') &&
      isSafeWin32LocalAbsolutePath(unquoted) &&
      path.win32.basename(unquoted).toLowerCase() === "cmd.exe"
    ) {
      const normalizedComSpec = normalizeWin32Path(unquoted);
      if (!isFile || isFile(normalizedComSpec)) {
        return normalizedComSpec;
      }
    }
  }
  const rawSystemRoot = getWindowsEnv(env, "SystemRoot")?.trim();
  if (rawSystemRoot && isSafeWin32LocalAbsolutePath(rawSystemRoot)) {
    const systemCmd = path.win32.join(
      normalizeWin32Path(rawSystemRoot),
      "System32",
      "cmd.exe",
    );
    if (!isFile || isFile(systemCmd)) {
      return systemCmd;
    }
  }
  return "cmd.exe";
}

/**
 * Builds the verbatim command string for `cmd.exe /d /s /c <commandLine>`
 * wrapped in one outer pair of double quotes so `/s` strips only the outer pair
 * and preserves quotes around both the `.cmd`/`.bat` path and every argument.
 * Returns `null` if any token contains unsafe `cmd.exe` characters.
 */
export function buildWindowsCmdCommandLine(
  batchPath: string,
  args: readonly string[],
): string | null {
  if (!isSafeWindowsCmdToken(batchPath)) return null;
  for (const arg of args) {
    if (!isSafeWindowsCmdToken(arg)) return null;
  }
  const tokens = [batchPath, ...args].map((token) => `"${token}"`);
  return `"${tokens.join(" ")}"`;
}

function makeFileProber(
  options: ResolveWindowsAppOptions,
): (candidatePath: string) => WindowsFileProbeResult {
  if (options.probeFile) {
    return options.probeFile;
  }
  return (candidatePath: string): WindowsFileProbeResult =>
    options.isFile?.(candidatePath) ? "file" : "missing";
}

/**
 * Resolves the Windows executable target for an allowlisted editor (`vscode` or
 * `cursor`). Walks `PATH` in exact directory order, preferring direct `.exe`/
 * `.com` binaries and official companion GUI `.exe` binaries matching the
 * shim's parent layout over spawning `cmd.exe`, then falls back to standard
 * Windows installation directories when nothing is on `PATH`.
 */
export function resolveWindowsAppTarget(
  app: WindowsEditorApp,
  options: ResolveWindowsAppOptions,
): ResolvedWindowsAppTarget | null {
  const def = WINDOWS_APP_DEFINITIONS[app];
  const probe = makeFileProber(options);
  const pathDirs = parseWindowsPathDirs(getWindowsEnv(options.env, "PATH"));
  const { directExts, batchExts } = parseWindowsPathext(
    getWindowsEnv(options.env, "PATHEXT"),
  );

  let firstAccessDeniedPath: string | undefined;
  const checkFile = (candidate: string): boolean => {
    const result = probe(candidate);
    if (result === "file") return true;
    if (result === "access_denied" && !firstAccessDeniedPath) {
      firstAccessDeniedPath = candidate;
    }
    return false;
  };

  for (const dir of pathDirs) {
    for (const ext of directExts) {
      const candidate = path.win32.join(dir, `${def.cliBin}${ext}`);
      if (checkFile(candidate)) {
        return {
          kind: "direct",
          executablePath: candidate,
          isGuiApp: ext === ".exe",
        };
      }
      if (
        ext === ".exe" &&
        def.guiExeName !== `${def.cliBin}${ext}` &&
        def.guiExeName.toLowerCase() === `${def.cliBin}${ext}`
      ) {
        const guiNamed = path.win32.join(dir, def.guiExeName);
        if (checkFile(guiNamed)) {
          return {
            kind: "direct",
            executablePath: guiNamed,
            isGuiApp: true,
          };
        }
      }
    }

    for (const ext of batchExts) {
      const shimCandidate = path.win32.join(dir, `${def.cliBin}${ext}`);
      if (!checkFile(shimCandidate)) continue;

      for (const rule of def.companionRules) {
        if (!hasTrailingDirSegments(dir, rule.requiredTrailingDirs)) {
          continue;
        }
        const companion = path.win32.resolve(dir, ...rule.relativeExeSegments);
        if (isSafeWin32LocalAbsolutePath(companion) && checkFile(companion)) {
          return {
            kind: "direct",
            executablePath: companion,
            isGuiApp: true,
          };
        }
        // Only apply the most specific matching layout rule so a nested
        // resources\app\bin shim does not probe unrelated parent directories.
        break;
      }

      return {
        kind: "batch",
        executablePath: shimCandidate,
      };
    }
  }

  for (const loc of def.standardInstallSubpaths) {
    const baseDir = getWindowsEnv(options.env, loc.envVar)?.trim();
    if (!baseDir || !isSafeWin32LocalAbsolutePath(baseDir)) continue;
    const candidate = path.win32.join(
      normalizeWin32Path(baseDir),
      ...loc.segments,
    );
    if (isSafeWin32LocalAbsolutePath(candidate) && checkFile(candidate)) {
      return {
        kind: "direct",
        executablePath: candidate,
        isGuiApp: true,
      };
    }
  }

  if (firstAccessDeniedPath) {
    return {
      kind: "access_denied",
      candidatePath: firstAccessDeniedPath,
    };
  }

  return null;
}

/**
 * Produces a verified, fail-closed launch plan for opening `targetDir` in
 * `vscode` or `cursor` on Windows.
 */
export function planWindowsAppLaunch(
  app: WindowsEditorApp,
  targetDir: string,
  options: ResolveWindowsAppOptions,
): WindowsAppLaunchPlan {
  const def = WINDOWS_APP_DEFINITIONS[app];
  const probe = makeFileProber(options);
  const resolved = resolveWindowsAppTarget(app, options);
  if (!resolved) {
    return {
      ok: false,
      code: "APP_NOT_FOUND",
      message: `${def.displayName} (${def.cliBin}) is not installed.`,
    };
  }

  if (resolved.kind === "access_denied") {
    return {
      ok: false,
      code: "APP_ACCESS_DENIED",
      message: `${def.displayName} (${def.cliBin}) could not be accessed due to filesystem permissions.`,
    };
  }

  if (resolved.kind === "direct") {
    return {
      ok: true,
      kind: "direct",
      command: resolved.executablePath,
      args: [targetDir],
      detached: resolved.isGuiApp,
    };
  }

  const commandLine = buildWindowsCmdCommandLine(resolved.executablePath, [
    targetDir,
  ]);
  if (!commandLine) {
    return {
      ok: false,
      code: "UNSAFE_BATCH_ARGUMENT",
      message: `Cannot safely launch ${def.displayName} through a Windows batch wrapper because the executable or folder path contains shell metacharacters.`,
    };
  }

  return {
    ok: true,
    kind: "batch",
    command: resolveWindowsCmdExe(
      options.env,
      (candidate) => probe(candidate) === "file",
    ),
    args: ["/d", "/s", "/c", commandLine],
    windowsVerbatimArguments: true,
  };
}
