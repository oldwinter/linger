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
  type HerdrCoreWorktreeFs,
} from "./worktree-service.js";

const UNICODE_SPACE_DIR =
  "C:\\Users\\Alice\\\u6d4b\u8bd5 \u76ee\u5f55\\LingerX \u9879\u76ee";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createVirtualWindowsFs(options: {
  readonly files?: readonly string[];
  readonly dirs?: readonly string[];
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

  return {
    realpathSync: (targetPath: string): string => {
      const key = fold(targetPath);
      if (!fileSet.has(key) && !dirSet.has(key)) {
        const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return path.win32.resolve(targetPath);
    },
    statSync: (targetPath: string) => {
      const key = fold(targetPath);
      const isDir = dirSet.has(key);
      const isRegularFile = fileSet.has(key);
      if (!isDir && !isRegularFile) {
        const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return {
        isDirectory: () => isDir,
        isFile: () => isRegularFile,
      };
    },
  };
}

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
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd, cursorCmd],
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
      "C:\\Windows\\System32\\cmd.exe",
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
      "C:\\Windows\\System32\\cmd.exe",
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

  it("prefers sibling GUI .exe over .cmd shims (zero cmd.exe), safely allowing & and % in paths", async () => {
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
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      fs: createVirtualWindowsFs({
        files: [
          `${vsCodeBin}\\code`,
          `${vsCodeBin}\\code.cmd`,
          vsCodeExe,
          `${cursorBin}\\cursor`,
          `${cursorBin}\\cursor.cmd`,
          cursorExe,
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

    // Cursor flat bin\cursor.cmd -> ..\Cursor.exe layout is also resolved directly.
    const flatCursorFiles = new Set([
      "c:\\tools\\cursor\\bin\\cursor.cmd",
      "c:\\tools\\cursor\\cursor.exe",
    ]);
    expect(
      resolveWindowsAppTarget("cursor", {
        env: {
          PATH: "C:\\Tools\\cursor\\bin",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
        isFile: (p) => flatCursorFiles.has(p.toLowerCase()),
      }),
    ).toEqual({
      kind: "direct",
      executablePath: "C:\\Tools\\cursor\\Cursor.exe",
      isGuiApp: true,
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
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd],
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
      "C:\\Windows\\System32\\cmd.exe",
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
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
        },
        fs: createVirtualWindowsFs({
          files: [codeCmd],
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
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
        },
        fs: createVirtualWindowsFs({
          files: [hostileShim],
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

  it("validates ComSpec safely and classifies APP_NOT_FOUND vs OPEN_FAILED accurately", async () => {
    expect(
      resolveWindowsCmdExe({ ComSpec: "C:\\Windows\\System32\\cmd.exe" }),
    ).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(
      resolveWindowsCmdExe({ COMSPEC: '"C:\\Windows\\System32\\cmd.exe"' }),
    ).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(resolveWindowsCmdExe({ SystemRoot: "C:\\Windows" })).toBe(
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(resolveWindowsCmdExe({})).toBe("cmd.exe");
    expect(
      resolveWindowsCmdExe({
        ComSpec: "\\\\attacker\\share\\cmd.exe",
        SystemRoot: "C:\\Windows",
      }),
    ).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(resolveWindowsCmdExe({ ComSpec: "C:\\Tools\\powershell.exe" })).toBe(
      "cmd.exe",
    );
    expect(getWindowsEnv({ PATH: undefined, Path: "C:\\Bin" }, "PATH")).toBe(
      "C:\\Bin",
    );

    // 1. Truly missing app on Windows returns APP_NOT_FOUND without spawning anything.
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

    // 2. Non-ENOENT failure (e.g. EINVAL or non-zero exit with stderr) returns OPEN_FAILED with diagnostics.
    const shimDir = "C:\\Tools\\Bin";
    const codeCmd = `${shimDir}\\code.cmd`;
    const failingService = new HerdrCoreWorktreeService({
      stateDir: "C:\\Users\\Alice\\AppData\\Roaming\\LingerX\\worktrees",
      platform: "win32",
      env: {
        PATH: shimDir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      fs: createVirtualWindowsFs({
        files: [codeCmd],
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

    // 3. ENOENT from runAppCommand (e.g. executable disappeared after stat) returns APP_NOT_FOUND.
    const vanishedService = new HerdrCoreWorktreeService({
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
    expect(
      await vanishedService.openInApp({
        app: "vscode",
        path: UNICODE_SPACE_DIR,
      }),
    ).toMatchObject({ ok: false, code: "APP_NOT_FOUND" });

    // 4. Explorer ("finder") on Windows uses openPath directly with the normalized directory.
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

  it("preserves macOS and Linux openInApp behavior and APP_NOT_FOUND classification", async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "linger-open-nonwin-"));
    tempDirs.push(base);
    const repoDir = path.join(base, "repo");
    mkdirSync(repoDir, { recursive: true });

    // Linux: calls CLI binary directly without cmd.exe and maps ENOENT -> APP_NOT_FOUND.
    const linuxRun = vi.fn(async () => undefined);
    const linuxService = new HerdrCoreWorktreeService({
      stateDir: path.join(base, "state"),
      platform: "linux",
      runAppCommand: linuxRun,
      getAllowedOpenRoots: async () => [repoDir],
    });
    expect(
      await linuxService.openInApp({ app: "vscode", path: repoDir }),
    ).toEqual({ ok: true });
    expect(linuxRun).toHaveBeenCalledWith("code", [repoDir]);

    const linuxMissing = new HerdrCoreWorktreeService({
      stateDir: path.join(base, "state"),
      platform: "linux",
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
      stateDir: path.join(base, "state"),
      platform: "darwin",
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
    expect(macCalls.map((c) => c.cmd)).toEqual(["open", "code"]);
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
