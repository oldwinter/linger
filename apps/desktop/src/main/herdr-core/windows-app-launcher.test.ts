import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildWindowsCmdCommandLine,
  getWindowsEnv,
  isSafeWindowsCmdToken,
  planWindowsAppLaunch,
  resolveWindowsAppTarget,
  resolveWindowsCmdExe,
} from "./windows-app-launcher.js";
import {
  HerdrCoreWorktreeService,
  spawnDetachedWindowsExe,
  type HerdrCoreWorktreeFs,
} from "./worktree-service.js";

const UNICODE_SPACE_DIR =
  "C:\\Users\\Alice\\\u6d4b\u8bd5 \u76ee\u5f55\\LingerX \u9879\u76ee";
const WIN_CMD_EXE = "C:\\Windows\\System32\\cmd.exe";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createErrnoError(
  code: string,
  message: string,
  stderr?: string,
): NodeJS.ErrnoException & { stderr?: string } {
  const err = new Error(message) as NodeJS.ErrnoException & { stderr?: string };
  err.code = code;
  if (stderr !== undefined) {
    err.stderr = stderr;
  }
  return err;
}

function createVirtualWindowsFs(options: {
  readonly files?: readonly string[];
  readonly dirs?: readonly string[];
  readonly accessDenied?: readonly string[];
  readonly caseInsensitive?: boolean;
}): HerdrCoreWorktreeFs {
  const fold = (p: string): string => {
    const normalized = path.win32.resolve(p);
    return options.caseInsensitive === false
      ? normalized
      : normalized.toLowerCase();
  };
  const fileSet = new Set((options.files ?? []).map(fold));
  const dirSet = new Set((options.dirs ?? []).map(fold));
  const deniedSet = new Set((options.accessDenied ?? []).map(fold));

  return {
    realpathSync: (targetPath: string): string => {
      const key = fold(targetPath);
      if (deniedSet.has(key)) {
        throw createErrnoError("EACCES", `EACCES: ${targetPath}`);
      }
      if (!fileSet.has(key) && !dirSet.has(key)) {
        throw createErrnoError("ENOENT", `ENOENT: ${targetPath}`);
      }
      return path.win32.resolve(targetPath);
    },
    statSync: (targetPath: string) => {
      const key = fold(targetPath);
      if (deniedSet.has(key)) {
        throw createErrnoError("EACCES", `EACCES: ${targetPath}`);
      }
      const isDir = dirSet.has(key);
      const isRegularFile = fileSet.has(key);
      if (!isDir && !isRegularFile) {
        throw createErrnoError("ENOENT", `ENOENT: ${targetPath}`);
      }
      return {
        isDirectory: () => isDir,
        isFile: () => isRegularFile,
      };
    },
  };
}

function createVirtualPosixFs(options: {
  readonly files?: readonly string[];
  readonly dirs?: readonly string[];
}): HerdrCoreWorktreeFs {
  const fileSet = new Set(
    (options.files ?? []).map((p) => path.posix.resolve(p)),
  );
  const dirSet = new Set(
    (options.dirs ?? []).map((p) => path.posix.resolve(p)),
  );

  return {
    realpathSync: (targetPath: string): string => {
      const normalized = path.posix.resolve(targetPath);
      if (!fileSet.has(normalized) && !dirSet.has(normalized)) {
        throw createErrnoError("ENOENT", `ENOENT: ${targetPath}`);
      }
      return normalized;
    },
    statSync: (targetPath: string) => {
      const normalized = path.posix.resolve(targetPath);
      const isDir = dirSet.has(normalized);
      const isRegularFile = fileSet.has(normalized);
      if (!isDir && !isRegularFile) {
        throw createErrnoError("ENOENT", `ENOENT: ${targetPath}`);
      }
      return {
        isDirectory: () => isDir,
        isFile: () => isRegularFile,
      };
    },
  };
}

describe("Windows openInApp resolution and safe .cmd launcher (#2826)", () => {
  it("reproduces #2826: launches code.cmd and cursor.cmd from PATH for a CJK + space worktree path", async () => {
    const shimDir = "C:\\Tools\\WinBin";
    const codeCmd = `${shimDir}\\code.cmd`;
    const cursorCmd = `${shimDir}\\cursor.cmd`;
    const runAppCommand = vi.fn(async () => undefined);

    const service = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        Path: shimDir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: WIN_CMD_EXE,
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd, cursorCmd, WIN_CMD_EXE],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });

    const vscodeRes = await service.openInApp({
      app: "vscode",
      path: UNICODE_SPACE_DIR,
    });
    expect(vscodeRes).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenNthCalledWith(
      1,
      WIN_CMD_EXE,
      ["/d", "/s", "/c", `""${codeCmd}" "${UNICODE_SPACE_DIR}""`],
      { windowsVerbatimArguments: true },
    );

    const cursorRes = await service.openInApp({
      app: "cursor",
      path: UNICODE_SPACE_DIR,
    });
    expect(cursorRes).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenNthCalledWith(
      2,
      WIN_CMD_EXE,
      ["/d", "/s", "/c", `""${cursorCmd}" "${UNICODE_SPACE_DIR}""`],
      { windowsVerbatimArguments: true },
    );
  });

  it("handles spaces in BOTH the resolved .cmd shim path and the CJK + space worktree path", async () => {
    const spacedBin = "C:\\Program Files\\Test Bin";
    const codeCmd = `${spacedBin}\\code.cmd`;
    const runAppCommand = vi.fn(async () => undefined);

    const service = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        // Quoted PATH entry with trailing backslash and spaces, matching Windows PATH syntax.
        PATH: `"${spacedBin}\\"`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });

    const res = await service.openInApp({
      app: "vscode",
      path: `${UNICODE_SPACE_DIR}\\`,
    });
    expect(res).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenCalledTimes(1);
    expect(runAppCommand).toHaveBeenCalledWith(
      "cmd.exe",
      ["/d", "/s", "/c", `""${codeCmd}" "${UNICODE_SPACE_DIR}""`],
      { windowsVerbatimArguments: true },
    );
  });

  it("parses quoted PATH entries containing both spaces and semicolons without splitting inside quotes", async () => {
    const semiBin = "C:\\Program Files\\Editor;Preview\\bin";
    const codeCmd = `${semiBin}\\code.cmd`;
    const cursorExe = "C:\\Tools\\Other\\cursor.exe";
    const runAppCommand = vi.fn(async () => undefined);

    const service = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: `"${semiBin}";C:\\Tools\\Other`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: WIN_CMD_EXE,
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd, cursorExe, WIN_CMD_EXE],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });

    expect(
      await service.openInApp({ app: "vscode", path: UNICODE_SPACE_DIR }),
    ).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenNthCalledWith(
      1,
      WIN_CMD_EXE,
      ["/d", "/s", "/c", `""${codeCmd}" "${UNICODE_SPACE_DIR}""`],
      { windowsVerbatimArguments: true },
    );

    expect(
      await service.openInApp({ app: "cursor", path: UNICODE_SPACE_DIR }),
    ).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenNthCalledWith(2, cursorExe, [
      UNICODE_SPACE_DIR,
    ]);
  });

  it("prefers companion GUI .exe matching the shim directory layout (zero cmd.exe), safely allowing & and % in paths", async () => {
    const vsCodeRoot =
      "C:\\Users\\Alice\\AppData\\Local\\Programs\\Microsoft VS Code";
    const vsCodeBin = `${vsCodeRoot}\\bin`;
    const vsCodeExe = `${vsCodeRoot}\\Code.exe`;
    const cursorRoot = "C:\\Users\\Alice\\AppData\\Local\\Programs\\cursor";
    const cursorBin = `${cursorRoot}\\resources\\app\\bin`;
    const cursorExe = `${cursorRoot}\\Cursor.exe`;
    const specialDir = "C:\\Users\\Alice\\R&D 100% Work\\project";
    const runAppCommand = vi.fn(async () => undefined);

    const service = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: `${vsCodeBin};${cursorBin}`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: WIN_CMD_EXE,
      },
      fs: createVirtualWindowsFs({
        files: [
          `${vsCodeBin}\\code`,
          `${vsCodeBin}\\code.cmd`,
          vsCodeExe,
          `${cursorBin}\\cursor`,
          `${cursorBin}\\cursor.cmd`,
          cursorExe,
          WIN_CMD_EXE,
        ],
        dirs: [specialDir],
      }),
      runAppCommand,
      getAllowedOpenRoots: async () => [specialDir],
    });

    expect(
      await service.openInApp({ app: "vscode", path: specialDir }),
    ).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenNthCalledWith(1, vsCodeExe, [specialDir]);

    expect(
      await service.openInApp({ app: "cursor", path: specialDir }),
    ).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenNthCalledWith(2, cursorExe, [specialDir]);
  });

  it("matches companion GUI .exe strictly by shim layout so Preview\\bin\\cursor.cmd never jumps 3 levels up", () => {
    const nestedAndFlatFiles = new Set([
      "d:\\apps\\cursor.exe",
      "d:\\apps\\versions\\preview\\cursor.exe",
      "d:\\apps\\versions\\preview\\bin\\cursor.cmd",
      "d:\\apps\\official\\cursor.exe",
      "d:\\apps\\official\\resources\\app\\bin\\cursor.cmd",
      "c:\\tools\\code.exe",
      "c:\\tools\\customshim\\code.cmd",
    ]);
    const isFile = (p: string) => nestedAndFlatFiles.has(p.toLowerCase());

    // Flat ...\bin\cursor.cmd picks sibling ..\Cursor.exe even when ..\..\..\Cursor.exe also exists.
    expect(
      resolveWindowsAppTarget("cursor", {
        env: {
          PATH: "D:\\Apps\\Versions\\Preview\\bin",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        isFile,
      }),
    ).toEqual({
      kind: "direct",
      executablePath: "D:\\Apps\\Versions\\Preview\\Cursor.exe",
      isGuiApp: true,
    });

    // Official ...\resources\app\bin\cursor.cmd picks 3-level parent Cursor.exe.
    expect(
      resolveWindowsAppTarget("cursor", {
        env: {
          PATH: "D:\\Apps\\Official\\resources\\app\\bin",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        isFile,
      }),
    ).toEqual({
      kind: "direct",
      executablePath: "D:\\Apps\\Official\\Cursor.exe",
      isGuiApp: true,
    });

    // Standalone shim outside a bin\ layout does not jump to an unrelated parent Code.exe.
    expect(
      resolveWindowsAppTarget("vscode", {
        env: {
          PATH: "C:\\Tools\\CustomShim",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        isFile,
      }),
    ).toEqual({
      kind: "batch",
      executablePath: "C:\\Tools\\CustomShim\\code.cmd",
    });
  });

  it("resolves standard Windows install .exe paths when neither code nor cursor is on PATH", async () => {
    const specialDir = "C:\\Users\\Alice\\Work&Test %20\\repo";

    const standardCases = [
      {
        app: "vscode" as const,
        env: {
          PATH: "C:\\Windows\\System32",
          LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        },
        exe: "C:\\Users\\Alice\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
      },
      {
        app: "vscode" as const,
        env: {
          PATH: "",
          ProgramFiles: "C:\\Program Files",
        },
        exe: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
      },
      {
        app: "vscode" as const,
        env: {
          PATH: "",
          "ProgramFiles(x86)": "C:\\Program Files (x86)",
        },
        exe: "C:\\Program Files (x86)\\Microsoft VS Code\\Code.exe",
      },
      {
        app: "cursor" as const,
        env: {
          PATH: "",
          LocalAppData: "C:\\Users\\Alice\\AppData\\Local",
        },
        exe: "C:\\Users\\Alice\\AppData\\Local\\Programs\\cursor\\Cursor.exe",
      },
      {
        app: "cursor" as const,
        env: {
          PATH: "",
          PROGRAMFILES: "C:\\Program Files",
        },
        exe: "C:\\Program Files\\cursor\\Cursor.exe",
      },
    ];

    for (const tc of standardCases) {
      const runAppCommand = vi.fn(async () => undefined);
      const service = new HerdrCoreWorktreeService({
        stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
        platform: "win32",
        env: tc.env,
        fs: createVirtualWindowsFs({
          files: [tc.exe],
          dirs: [specialDir],
        }),
        runAppCommand,
        getAllowedOpenRoots: async () => [specialDir],
      });

      const res = await service.openInApp({ app: tc.app, path: specialDir });
      expect(res).toEqual({ ok: true });
      expect(runAppCommand).toHaveBeenCalledTimes(1);
      expect(runAppCommand).toHaveBeenCalledWith(tc.exe, [specialDir]);
    }
  });

  it("checks .exe/.com before .cmd/.bat within a directory while respecting exact PATH directory priority", () => {
    const sameDirFiles = new Set([
      "c:\\bin\\code.cmd",
      "c:\\bin\\code.exe",
      "c:\\bin\\cursor.bat",
      "c:\\bin\\cursor.com",
    ]);
    const isFileSameDir = (p: string) => sameDirFiles.has(p.toLowerCase());

    // Even when PATHEXT lists .CMD/.BAT first, direct .exe/.com wins in the same directory.
    expect(
      resolveWindowsAppTarget("vscode", {
        env: { PATH: "C:\\bin", PATHEXT: ".CMD;.BAT;.EXE;.COM" },
        isFile: isFileSameDir,
      }),
    ).toEqual({
      kind: "direct",
      executablePath: "C:\\bin\\code.exe",
      isGuiApp: true,
    });

    expect(
      resolveWindowsAppTarget("cursor", {
        env: { PATH: "C:\\bin", PATHEXT: ".CMD;.BAT;.COM" },
        isFile: isFileSameDir,
      }),
    ).toEqual({
      kind: "direct",
      executablePath: "C:\\bin\\cursor.com",
      isGuiApp: false,
    });

    // Across directories, earlier PATH directory takes precedence over later PATH directory.
    const multiDirFiles = new Set([
      "c:\\first\\code.cmd",
      "c:\\second\\code.exe",
    ]);
    expect(
      resolveWindowsAppTarget("vscode", {
        env: { PATH: "C:\\first;C:\\second", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        isFile: (p) => multiDirFiles.has(p.toLowerCase()),
      }),
    ).toEqual({
      kind: "batch",
      executablePath: "C:\\first\\code.cmd",
    });

    // Ignores relative, UNC, and non-batch/non-exe PATHEXT entries (.vbs/.js).
    const unsafeEnvFiles = new Set([
      "\\\\evil\\share\\code.exe",
      "c:\\bin\\code.js",
      "c:\\bin\\code.vbs",
    ]);
    expect(
      resolveWindowsAppTarget("vscode", {
        env: {
          PATH: ".;relative;\\\\evil\\share;C:\\bin",
          PATHEXT: ".VBS;.JS;.EXE;.CMD",
        },
        isFile: (p) => unsafeEnvFiles.has(p.toLowerCase()),
      }),
    ).toBeNull();
  });

  it("skips a directory named code.exe on PATH and falls back to code.cmd file", async () => {
    const binDir = "C:\\Tools\\Bin";
    const fakeExeDir = `${binDir}\\code.exe`;
    const codeCmd = `${binDir}\\code.cmd`;
    const runAppCommand = vi.fn(async () => undefined);

    const service = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: binDir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: WIN_CMD_EXE,
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd, WIN_CMD_EXE],
        dirs: [fakeExeDir, UNICODE_SPACE_DIR],
      }),
      runAppCommand,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });

    const res = await service.openInApp({
      app: "vscode",
      path: UNICODE_SPACE_DIR,
    });
    expect(res).toEqual({ ok: true });
    expect(runAppCommand).toHaveBeenCalledWith(
      WIN_CMD_EXE,
      ["/d", "/s", "/c", `""${codeCmd}" "${UNICODE_SPACE_DIR}""`],
      { windowsVerbatimArguments: true },
    );
  });

  it("blocks CVE-2024-27980 cmd.exe metacharacter injection when only a .cmd shim exists", async () => {
    const shimDir = "C:\\Tools\\Bin";
    const codeCmd = `${shimDir}\\code.cmd`;

    const hostilePaths = [
      "C:\\Users\\Alice\\tmp\\a&whoami",
      "C:\\Users\\Alice\\tmp\\a|whoami",
      "C:\\Users\\Alice\\tmp\\a>pwn.txt",
      "C:\\Users\\Alice\\tmp\\a<secret",
      "C:\\Users\\Alice\\tmp\\%TEMP%",
      "C:\\Users\\Alice\\tmp\\!VAR!",
      "C:\\Users\\Alice\\tmp\\a^b",
      "C:\\Users\\Alice\\tmp\\a(b)",
      "C:\\Users\\Alice\\tmp\\a) calc",
      "C:\\Users\\Alice\\tmp\\a`whoami",
      'C:\\Users\\Alice\\tmp\\a" & calc',
      "C:\\Users\\Alice\\tmp\\a\r\nwhoami",
      "C:\\Users\\Alice\\tmp\\a\nwhoami",
      "C:\\Users\\Alice\\tmp\\a\0b",
    ];

    for (const hostileDir of hostilePaths) {
      const runAppCommand = vi.fn(async () => undefined);
      const service = new HerdrCoreWorktreeService({
        stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
        platform: "win32",
        env: {
          PATH: shimDir,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          ComSpec: WIN_CMD_EXE,
        },
        fs: createVirtualWindowsFs({
          files: [codeCmd, WIN_CMD_EXE],
          dirs: [hostileDir],
        }),
        runAppCommand,
        getAllowedOpenRoots: async () => [hostileDir],
      });

      const res = await service.openInApp({ app: "vscode", path: hostileDir });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(["OPEN_FAILED", "INVALID_PATH"]).toContain(res.code);
        expect(res.code).not.toBe("APP_NOT_FOUND");
      }
      expect(runAppCommand).not.toHaveBeenCalled();

      // Also verify defense-in-depth directly at the launcher planner boundary.
      const plan = planWindowsAppLaunch("vscode", hostileDir, {
        env: { PATH: shimDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        isFile: (p) => p.toLowerCase() === codeCmd.toLowerCase(),
      });
      expect(plan).toMatchObject({ ok: false, code: "UNSAFE_BATCH_ARGUMENT" });
    }

    // Hostile characters inside the .cmd shim path itself are also rejected before spawning cmd.exe.
    for (const hostileShimDir of [
      "C:\\Tools\\bad&dir",
      "C:\\Tools\\%TEMP%",
      "C:\\Tools\\!DELAYED!",
    ]) {
      const hostileShim = `${hostileShimDir}\\code.cmd`;
      const runAppCommand = vi.fn(async () => undefined);
      const service = new HerdrCoreWorktreeService({
        stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
        platform: "win32",
        env: {
          PATH: hostileShimDir,
          PATHEXT: ".CMD",
          ComSpec: WIN_CMD_EXE,
        },
        fs: createVirtualWindowsFs({
          files: [hostileShim, WIN_CMD_EXE],
          dirs: [UNICODE_SPACE_DIR],
        }),
        runAppCommand,
        getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
      });

      const res = await service.openInApp({
        app: "vscode",
        path: UNICODE_SPACE_DIR,
      });
      expect(res).toMatchObject({ ok: false, code: "OPEN_FAILED" });
      expect(runAppCommand).not.toHaveBeenCalled();
    }

    // Trailing backslashes are rejected by the raw batch token validator so \" cannot escape quotes.
    expect(isSafeWindowsCmdToken("C:\\Users\\Alice\\repo\\")).toBe(false);
    expect(
      buildWindowsCmdCommandLine(codeCmd, ["C:\\Users\\Alice\\repo\\"]),
    ).toBeNull();
  });

  it("falls back past stale ComSpec to SystemRoot and distinguishes missing cmd.exe (OPEN_FAILED) from missing editors (APP_NOT_FOUND)", async () => {
    const existingCmdOnly = (p: string) =>
      p.toLowerCase() === WIN_CMD_EXE.toLowerCase();

    expect(
      resolveWindowsCmdExe({ ComSpec: WIN_CMD_EXE }, existingCmdOnly),
    ).toBe(WIN_CMD_EXE);
    expect(
      resolveWindowsCmdExe({ COMSPEC: `"${WIN_CMD_EXE}"` }, existingCmdOnly),
    ).toBe(WIN_CMD_EXE);
    // Stale ComSpec that does not exist falls back to existing %SystemRoot%\System32\cmd.exe.
    expect(
      resolveWindowsCmdExe(
        {
          ComSpec: "C:\\Stale\\OldShell\\cmd.exe",
          SystemRoot: "C:\\Windows",
        },
        existingCmdOnly,
      ),
    ).toBe(WIN_CMD_EXE);
    // When both ComSpec and SystemRoot\System32\cmd.exe are missing, falls back to "cmd.exe".
    expect(
      resolveWindowsCmdExe(
        {
          ComSpec: "C:\\Stale\\OldShell\\cmd.exe",
          SystemRoot: "C:\\StaleWindows",
        },
        existingCmdOnly,
      ),
    ).toBe("cmd.exe");
    expect(resolveWindowsCmdExe({})).toBe("cmd.exe");
    expect(
      resolveWindowsCmdExe(
        {
          ComSpec: "\\\\attacker\\share\\cmd.exe",
          SystemRoot: "C:\\Windows",
        },
        existingCmdOnly,
      ),
    ).toBe(WIN_CMD_EXE);
    expect(resolveWindowsCmdExe({ ComSpec: "C:\\Tools\\powershell.exe" })).toBe(
      "cmd.exe",
    );
    expect(getWindowsEnv({ PATH: undefined, Path: "C:\\Bin" }, "PATH")).toBe(
      "C:\\Bin",
    );

    const shimDir = "C:\\Tools\\Bin";
    const codeCmd = `${shimDir}\\code.cmd`;

    // 1. Stale ComSpec in openInApp falls back to %SystemRoot%\System32\cmd.exe end-to-end.
    const staleComSpecRun = vi.fn(async () => undefined);
    const staleComSpecService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: shimDir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: "C:\\Missing\\cmd.exe",
        SystemRoot: "C:\\Windows",
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd, WIN_CMD_EXE],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand: staleComSpecRun,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    expect(
      await staleComSpecService.openInApp({
        app: "vscode",
        path: UNICODE_SPACE_DIR,
      }),
    ).toEqual({ ok: true });
    expect(staleComSpecRun).toHaveBeenCalledWith(
      WIN_CMD_EXE,
      ["/d", "/s", "/c", `""${codeCmd}" "${UNICODE_SPACE_DIR}""`],
      { windowsVerbatimArguments: true },
    );

    // 2. Truly missing app on Windows returns APP_NOT_FOUND without spawning anything.
    const missingRun = vi.fn(async () => undefined);
    const missingService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: { PATH: "C:\\EmptyBin", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      fs: createVirtualWindowsFs({ dirs: [UNICODE_SPACE_DIR] }),
      runAppCommand: missingRun,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    expect(
      await missingService.openInApp({
        app: "vscode",
        path: UNICODE_SPACE_DIR,
      }),
    ).toMatchObject({ ok: false, code: "APP_NOT_FOUND" });
    expect(missingRun).not.toHaveBeenCalled();

    // 3. When a .cmd shim WAS located but spawning cmd.exe hits ENOENT, report OPEN_FAILED (never APP_NOT_FOUND).
    const missingCmdExeService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: { PATH: shimDir, PATHEXT: ".CMD" },
      fs: createVirtualWindowsFs({
        files: [codeCmd],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand: async () => {
        throw createErrnoError("ENOENT", "spawn cmd.exe ENOENT");
      },
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    const missingCmdRes = await missingCmdExeService.openInApp({
      app: "vscode",
      path: UNICODE_SPACE_DIR,
    });
    expect(missingCmdRes).toMatchObject({ ok: false, code: "OPEN_FAILED" });
    if (!missingCmdRes.ok) {
      expect(missingCmdRes.message).toContain("spawn cmd.exe ENOENT");
    }

    // 4. When a direct .exe disappears before spawn (ENOENT), report APP_NOT_FOUND.
    const directExe = "C:\\Program Files\\Microsoft VS Code\\Code.exe";
    const vanishedDirectService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: { PATH: "", ProgramFiles: "C:\\Program Files" },
      fs: createVirtualWindowsFs({
        files: [directExe],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand: async () => {
        throw createErrnoError("ENOENT", `spawn ${directExe} ENOENT`);
      },
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    expect(
      await vanishedDirectService.openInApp({
        app: "vscode",
        path: UNICODE_SPACE_DIR,
      }),
    ).toMatchObject({ ok: false, code: "APP_NOT_FOUND" });

    // 5. Non-ENOENT failure (e.g. EINVAL or non-zero exit with stderr) returns OPEN_FAILED with diagnostics.
    const failingService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: shimDir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: WIN_CMD_EXE,
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd, WIN_CMD_EXE],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand: async () => {
        throw createErrnoError("EINVAL", "spawn EINVAL", "batch launch failed");
      },
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    const failedRes = await failingService.openInApp({
      app: "vscode",
      path: UNICODE_SPACE_DIR,
    });
    expect(failedRes).toMatchObject({ ok: false, code: "OPEN_FAILED" });
    if (!failedRes.ok) {
      expect(failedRes.message).toContain("batch launch failed");
    }

    // 6. Explorer ("finder") on Windows uses openPath directly with the normalized directory.
    const openPath = vi.fn(async () => "");
    const explorerService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      openPath,
      fs: createVirtualWindowsFs({ dirs: [UNICODE_SPACE_DIR] }),
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    expect(
      await explorerService.openInApp({
        app: "finder",
        path: UNICODE_SPACE_DIR,
      }),
    ).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledWith(UNICODE_SPACE_DIR);
  });

  it("returns OPEN_FAILED when sole installation is inaccessible (EACCES) while still checking later candidates", async () => {
    const lockedExe =
      "C:\\Users\\Alice\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe";
    const fallbackExe = "C:\\Program Files\\Microsoft VS Code\\Code.exe";

    // 1. Sole candidate fails statSync with EACCES -> reports OPEN_FAILED, never APP_NOT_FOUND.
    const lockedRun = vi.fn(async () => undefined);
    const lockedOnlyService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: "",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      },
      fs: createVirtualWindowsFs({
        accessDenied: [lockedExe],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand: lockedRun,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    const lockedRes = await lockedOnlyService.openInApp({
      app: "vscode",
      path: UNICODE_SPACE_DIR,
    });
    expect(lockedRes).toMatchObject({ ok: false, code: "OPEN_FAILED" });
    expect(lockedRun).not.toHaveBeenCalled();

    // 2. First candidate returns EACCES, second candidate is accessible -> succeeds with second candidate.
    const fallbackRun = vi.fn(async () => undefined);
    const fallbackService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: "",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        ProgramFiles: "C:\\Program Files",
      },
      fs: createVirtualWindowsFs({
        accessDenied: [lockedExe],
        files: [fallbackExe],
        dirs: [UNICODE_SPACE_DIR],
      }),
      runAppCommand: fallbackRun,
      getAllowedOpenRoots: async () => [UNICODE_SPACE_DIR],
    });
    expect(
      await fallbackService.openInApp({
        app: "vscode",
        path: UNICODE_SPACE_DIR,
      }),
    ).toEqual({ ok: true });
    expect(fallbackRun).toHaveBeenCalledWith(fallbackExe, [UNICODE_SPACE_DIR]);
  });

  it("blocks Windows drive root C:\\ with PATH_NOT_ALLOWED without spawning anything", async () => {
    const runAppCommand = vi.fn(async () => undefined);
    const openPath = vi.fn(async () => "");
    const codeExe = "C:\\Program Files\\Microsoft VS Code\\Code.exe";

    const service = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: { PATH: "", ProgramFiles: "C:\\Program Files" },
      fs: createVirtualWindowsFs({
        files: [codeExe],
        dirs: ["C:\\"],
      }),
      runAppCommand,
      openPath,
      getAllowedOpenRoots: async () => ["C:\\"],
    });

    for (const app of ["vscode", "cursor", "finder"] as const) {
      const res = await service.openInApp({ app, path: "C:\\" });
      expect(res).toEqual({
        ok: false,
        code: "PATH_NOT_ALLOWED",
        message: "Opening system or credential directories is not permitted.",
      });
    }
    expect(runAppCommand).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });

  it("handles spawnDetachedWindowsExe synchronous throw, async error event, and spawn -> unref ordering", async () => {
    const exePath = "C:\\Program Files\\Microsoft VS Code\\Code.exe";
    const env: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows" };

    // 1. Synchronous throw from spawn rejects cleanly.
    const syncThrowSpawn = vi.fn(() => {
      throw createErrnoError("EINVAL", "sync spawn failure");
    }) as unknown as typeof spawn;
    await expect(
      spawnDetachedWindowsExe(
        exePath,
        [UNICODE_SPACE_DIR],
        env,
        syncThrowSpawn,
      ),
    ).rejects.toThrow("sync spawn failure");

    // 2. Asynchronous error event rejects without calling unref and cleans up listeners.
    const errorChild = Object.assign(new EventEmitter(), {
      unref: vi.fn(),
    });
    const asyncErrorSpawn = vi.fn(
      () => errorChild as unknown as ChildProcess,
    ) as unknown as typeof spawn;
    const errorPromise = spawnDetachedWindowsExe(
      exePath,
      [UNICODE_SPACE_DIR],
      env,
      asyncErrorSpawn,
    );
    errorChild.emit("error", createErrnoError("ENOENT", "spawn ENOENT"));
    await expect(errorPromise).rejects.toMatchObject({ code: "ENOENT" });
    expect(errorChild.unref).not.toHaveBeenCalled();
    expect(errorChild.listenerCount("error")).toBe(0);
    expect(errorChild.listenerCount("spawn")).toBe(0);

    // 3. Asynchronous spawn event calls unref() before resolving and passes detached/non-shell options.
    const order: string[] = [];
    const okChild = Object.assign(new EventEmitter(), {
      unref: vi.fn(() => {
        order.push("unref");
      }),
    });
    const okSpawn = vi.fn(
      () => okChild as unknown as ChildProcess,
    ) as unknown as typeof spawn;
    const okPromise = spawnDetachedWindowsExe(
      exePath,
      [UNICODE_SPACE_DIR],
      env,
      okSpawn,
    ).then(() => {
      order.push("resolved");
    });
    order.push("spawn");
    okChild.emit("spawn");
    await okPromise;

    expect(order).toEqual(["spawn", "unref", "resolved"]);
    expect(okSpawn).toHaveBeenCalledWith(exePath, [UNICODE_SPACE_DIR], {
      detached: true,
      stdio: "ignore",
      shell: false,
      env,
    });
    expect(okChild.listenerCount("error")).toBe(0);
    expect(okChild.listenerCount("spawn")).toBe(0);
  });

  it("preserves macOS and Linux openInApp behavior and APP_NOT_FOUND classification across all host OSes", async () => {
    const repoDir = "/workspace/demo-repo";
    const posixFs = createVirtualPosixFs({ dirs: [repoDir] });

    // Linux: calls CLI binary directly without cmd.exe and maps ENOENT -> APP_NOT_FOUND.
    const linuxRun = vi.fn(async () => undefined);
    const linuxService = new HerdrCoreWorktreeService({
      stateDir: "/workspace/state",
      platform: "linux",
      fs: posixFs,
      runAppCommand: linuxRun,
      getAllowedOpenRoots: async () => [repoDir],
    });
    expect(
      await linuxService.openInApp({ app: "vscode", path: repoDir }),
    ).toEqual({ ok: true });
    expect(linuxRun).toHaveBeenCalledWith("code", [repoDir]);

    const linuxMissing = new HerdrCoreWorktreeService({
      stateDir: "/workspace/state",
      platform: "linux",
      fs: posixFs,
      runAppCommand: async () => {
        throw createErrnoError("ENOENT", "spawn cursor ENOENT");
      },
      getAllowedOpenRoots: async () => [repoDir],
    });
    expect(
      await linuxMissing.openInApp({ app: "cursor", path: repoDir }),
    ).toMatchObject({ ok: false, code: "APP_NOT_FOUND" });

    // macOS: open -a fails -> falls back to CLI binary -> ENOENT maps to APP_NOT_FOUND.
    const macCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const macMissing = new HerdrCoreWorktreeService({
      stateDir: "/workspace/state",
      platform: "darwin",
      fs: posixFs,
      runAppCommand: async (cmd, args) => {
        macCalls.push({ cmd, args });
        if (cmd === "open") {
          throw new Error("Unable to find application");
        }
        throw createErrnoError("ENOENT", "spawn code ENOENT");
      },
      getAllowedOpenRoots: async () => [repoDir],
    });
    expect(
      await macMissing.openInApp({ app: "vscode", path: repoDir }),
    ).toMatchObject({ ok: false, code: "APP_NOT_FOUND" });
    expect(macCalls).toEqual([
      { cmd: "open", args: ["-a", "Visual Studio Code", "--", repoDir] },
      { cmd: "code", args: [repoDir] },
    ]);
  });

  it.runIf(process.platform === "win32")(
    "executes real Windows code.cmd and cursor.cmd shims in a spaced path with a CJK + space worktree directory",
    async () => {
      const base = mkdtempSync(path.join(os.tmpdir(), "linger-win-cmd-"));
      tempDirs.push(base);
      const binDir = path.join(base, "Test Bin");
      const targetDir = path.join(
        base,
        "\u6d4b\u8bd5 \u76ee\u5f55",
        "LingerX \u9879\u76ee",
      );
      mkdirSync(binDir, { recursive: true });
      mkdirSync(targetDir, { recursive: true });
      const realTargetDir = realpathSync(targetDir);

      const codeOut = path.join(base, "code-arg.txt");
      const cursorOut = path.join(base, "cursor-arg.txt");
      const writerScript = (outPath: string): string =>
        `@echo off\r\n"${process.execPath}" -e "require('node:fs').writeFileSync(process.argv[1], process.argv[2], 'utf8')" "${outPath}" "%~1"\r\n`;

      writeFileSync(
        path.join(binDir, "code.cmd"),
        writerScript(codeOut),
        "utf8",
      );
      writeFileSync(
        path.join(binDir, "cursor.cmd"),
        writerScript(cursorOut),
        "utf8",
      );

      const service = new HerdrCoreWorktreeService({
        stateDir: path.join(base, "state"),
        platform: "win32",
        env: {
          ...process.env,
          PATH: binDir,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        getAllowedOpenRoots: async () => [realTargetDir],
      });

      expect(
        await service.openInApp({ app: "vscode", path: realTargetDir }),
      ).toEqual({ ok: true });
      expect(readFileSync(codeOut, "utf8")).toBe(realTargetDir);

      expect(
        await service.openInApp({ app: "cursor", path: realTargetDir }),
      ).toEqual({ ok: true });
      expect(readFileSync(cursorOut, "utf8")).toBe(realTargetDir);
    },
  );
});
