import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalVaultsBridge,
  buildSafeObsidianOpenUri,
  createDaemonControlRequester,
  installWindowsCliWrappers,
  isWindowsCliInstalled,
  planWindowsCliWrapper,
  resolveDaemonControlSocketPath,
  type DaemonControlRequester,
} from "./local-vaults.js";

const tempDirs: string[] = [];
function makeTempDir(prefix = "linger-local-vaults-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("LocalVaultsBridge security and native interop", () => {
  it("constructs safe obsidian://open URIs only from verified metadata", () => {
    expect(
      buildSafeObsidianOpenUri({
        vaultName: "My Research Vault",
        relativePath: "Projects/RAG Design.md",
        heading: "CJK Search",
      }),
    ).toBe(
      "obsidian://open?vault=My%20Research%20Vault&file=Projects%2FRAG%20Design.md%23CJK%20Search",
    );

    expect(() =>
      buildSafeObsidianOpenUri({
        vaultName: "MyVault",
        relativePath: "../../etc/passwd",
      }),
    ).toThrow();
  });

  it("verifies vault & relative path via Daemon before opening Obsidian or revealing file", async () => {
    const openObsidianUri = vi.fn(async () => {});
    const showItemInFolder = vi.fn();
    const requestDaemon: DaemonControlRequester = vi.fn(
      async (_method, reqPath, payload) => {
        if (reqPath === "/vaults/resolve-file") {
          const body = payload as { vault: string; relative_path: string };
          if (
            body.vault === "lvlt_12345678abcd" &&
            body.relative_path === "Notes/Architecture.md"
          ) {
            return {
              status: 200,
              body: {
                vault_id: "lvlt_12345678abcd",
                vault_name: "Team Vault",
                label: "Display name only",
                is_obsidian_vault: true,
                rel_path: "Notes/Architecture.md",
                real_path: "/Users/demo/Team Vault/Notes/Architecture.md",
              },
            };
          }
          return {
            status: 403,
            body: {
              error: { code: "VAULT_SYMLINK_ESCAPE", message: "blocked" },
            },
          };
        }
        return { status: 404, body: {} };
      },
    );

    const bridge = new LocalVaultsBridge({
      requestDaemon,
      pickDirectory: async () => undefined,
      openObsidianUri,
      showItemInFolder,
      resolveDaemonExecutable: () => "/nonexistent/daemon",
    });

    const okOpen = await bridge.openInObsidian({
      vaultId: "lvlt_12345678abcd",
      relativePath: "Notes/Architecture.md",
      heading: "Summary",
    });
    expect(okOpen.ok).toBe(true);
    expect(openObsidianUri).toHaveBeenCalledWith(
      "obsidian://open?vault=Team%20Vault&file=Notes%2FArchitecture.md%23Summary",
    );

    const okReveal = await bridge.revealFile({
      vaultId: "lvlt_12345678abcd",
      relativePath: "Notes/Architecture.md",
    });
    expect(okReveal.ok).toBe(true);
    expect(showItemInFolder).toHaveBeenCalledWith(
      "/Users/demo/Team Vault/Notes/Architecture.md",
    );

    // Attack: invalid vault ID or traversal path rejected without calling shell
    const badVault = await bridge.openInObsidian({
      vaultId: "../evil",
      relativePath: "a.md",
    });
    expect(badVault.ok).toBe(false);

    const badFile = await bridge.openInObsidian({
      vaultId: "lvlt_12345678abcd",
      relativePath: "../../etc/passwd",
    });
    expect(badFile.ok).toBe(false);
    expect(openObsidianUri).toHaveBeenCalledTimes(1);
  });

  it("Red-Team: pickAndMount rejects sensitive directories before calling Daemon", async () => {
    const fakeHome = makeTempDir("linger-home-");
    const sshDir = path.join(fakeHome, ".ssh");
    const lingerDir = path.join(fakeHome, ".lingerx");
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(lingerDir, { recursive: true });

    const requestDaemon = vi.fn(async () => ({ status: 201, body: {} }));
    for (const blockedPath of [fakeHome, sshDir, lingerDir]) {
      const bridge = new LocalVaultsBridge({
        requestDaemon,
        pickDirectory: async () => blockedPath,
        openObsidianUri: async () => {},
        showItemInFolder: () => {},
        resolveDaemonExecutable: () => "/nonexistent/daemon",
        homeDir: fakeHome,
      });
      await expect(bridge.pickAndMount()).rejects.toThrow();
    }
    expect(requestDaemon).not.toHaveBeenCalled();
  });

  it("installs user-space linger and lingerx CLI wrappers cleanly, handles dangling symlinks, and resolves async bundle daemon + PATH", async () => {
    const fakeHome = makeTempDir("linger-cli-home-");
    const isWin = process.platform === "win32";
    const fakeDaemonV1 = path.join(
      fakeHome,
      isWin ? "linger-computer-daemon-v1.exe" : "linger-computer-daemon-v1",
    );
    const fakeDaemonV2 = path.join(
      fakeHome,
      isWin ? "linger-computer-daemon-v2.exe" : "linger-computer-daemon-v2",
    );
    writeFileSync(fakeDaemonV2, "#!/bin/sh\n", { mode: 0o755 });

    const localAppData = path.join(fakeHome, "AppData", "Local");
    const binDir = isWin
      ? path.win32.join(localAppData, "Programs", "LingerX", "bin")
      : path.join(fakeHome, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    if (!isWin) {
      // Pre-create a dangling symlink at ~/.local/bin/linger pointing at deleted v1 binary.
      symlinkSync(fakeDaemonV1, path.join(binDir, "linger"));
    }

    const bridge = new LocalVaultsBridge({
      requestDaemon: async () => ({ status: 200, body: {} }),
      pickDirectory: async () => undefined,
      openObsidianUri: async () => {},
      showItemInFolder: () => {},
      resolveDaemonExecutable: async () => fakeDaemonV2,
      resolveEnv: async () =>
        isWin
          ? {
              LOCALAPPDATA: localAppData,
              PATH: `${binDir};C:\\Windows\\System32`,
            }
          : { PATH: `${binDir}:/usr/bin` },
      homeDir: fakeHome,
    });

    const before = await bridge.getCliStatus();
    expect(before.supported).toBe(true);
    expect(before.installed).toBe(false);
    expect(before.onPath).toBe(true);
    expect(before.daemonPath).toBe(fakeDaemonV2);

    const installed = await bridge.installCli();
    expect(installed.ok).toBe(true);
    expect(installed.installed).toBe(true);
    expect(existsSync(installed.lingerPath)).toBe(true);
    expect(existsSync(installed.lingerxPath)).toBe(true);
    if (isWin) {
      const cmdRaw = readFileSync(installed.lingerPath, "utf8");
      expect(cmdRaw).toContain("setlocal DisableDelayedExpansion\r\n");
      expect(/^[\r\n\x20-\x7e]+$/.test(cmdRaw)).toBe(true);
    } else {
      expect(readlinkSync(installed.lingerPath)).toBe(fakeDaemonV2);
    }
  });

  it("plans strictly pure-ASCII DisableDelayedExpansion Windows CLI wrappers across standard, CJK, cross-drive, and UNC paths (#3031)", () => {
    const assertPureAscii = (content: string, label: string) => {
      expect(/^[\r\n\x20-\x7e]+$/.test(content), `${label} must be ASCII`).toBe(
        true,
      );
    };

    // 1. Standard install under CJK + !VAR! + %OS% + metachar user profile:
    // relative path cancels the shared prefix into the exact 109-byte NSIS wrapper.
    const standard = planWindowsCliWrapper({
      targetDir:
        "c:\\Users\\\u6d4b\u8bd5!HIJACK_VAR!100%OS%&(1)\\AppData\\Local\\Programs\\LingerX\\bin",
      daemonPath:
        "C:\\Users\\\u6d4b\u8bd5!HIJACK_VAR!100%OS%&(1)\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    expect(standard).toEqual({
      kind: "direct",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n',
    });
    expect(Buffer.byteLength(standard.cmdContent, "ascii")).toBe(109);

    // 2. Staged/hot-updated daemon under the same CJK user profile with \\?\ extended prefix:
    const hotUpdated = planWindowsCliWrapper({
      targetDir:
        "C:\\Users\\\u6d4b\u8bd5\\AppData\\Local\\Programs\\LingerX\\bin",
      daemonPath:
        "\\\\?\\C:\\Users\\\u6d4b\u8bd5\\.lingerx\\store\\runtime\\daemon\\abc123\\linger-computer-daemon.exe",
    });
    expect(hotUpdated).toEqual({
      kind: "direct",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\..\\..\\..\\..\\.lingerx\\store\\runtime\\daemon\\abc123\\linger-computer-daemon.exe" cli %*\r\n',
    });

    // 3. Lowercase \\?\unc\ extended UNC prefix on the same share normalizes cleanly:
    const sameShareUnc = planWindowsCliWrapper({
      targetDir: "\\\\fileserver\\share\\LingerX\\bin",
      daemonPath:
        "\\\\?\\unc\\fileserver\\share\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    expect(sameShareUnc).toEqual({
      kind: "direct",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n',
    });

    // 4. Cross-drive pure-ASCII fallback keeps DisableDelayedExpansion and doubles literal "%":
    const crossDriveAscii = planWindowsCliWrapper({
      targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
      daemonPath: "D:\\Tools\\dir_100%OS%_!HIJACK!\\linger-computer-daemon.exe",
    });
    expect(crossDriveAscii).toEqual({
      kind: "direct",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"D:\\Tools\\dir_100%%OS%%_!HIJACK!\\linger-computer-daemon.exe" cli %*\r\n',
    });

    // 5. Cross-UNC-share pure-ASCII fallback never climbs above share root:
    const crossShareAscii = planWindowsCliWrapper({
      targetDir: "\\\\server\\share1\\LingerX\\bin",
      daemonPath:
        "\\\\?\\unc\\server\\share2\\LingerX\\linger-computer-daemon.exe",
    });
    expect(crossShareAscii).toEqual({
      kind: "direct",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"\\\\server\\share2\\LingerX\\linger-computer-daemon.exe" cli %*\r\n',
    });

    // 6. Same-drive uncancelled CJK (e.g. dev mode C:\dev\<cjk>\...): uses pure-ASCII NTFS junction.
    const sameDriveUncancelledCjk = planWindowsCliWrapper({
      targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
      daemonPath: "C:\\dev\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
    });
    expect(sameDriveUncancelledCjk).toEqual({
      kind: "junction",
      junctionName: ".linger-daemon-target",
      junctionTargetDir: "C:\\dev\\\u6d4b\u8bd5",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0.linger-daemon-target\\linger-computer-daemon.exe" cli %*\r\n',
    });
    assertPureAscii(sameDriveUncancelledCjk.cmdContent, "same-drive CJK .cmd");

    // 7. Cross-drive CJK (D:\<cjk>\...): uses pure-ASCII NTFS junction.
    const crossDriveCjk = planWindowsCliWrapper({
      targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
      daemonPath: "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
    });
    expect(crossDriveCjk).toEqual({
      kind: "junction",
      junctionName: ".linger-daemon-target",
      junctionTargetDir: "D:\\\u6d4b\u8bd5",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0.linger-daemon-target\\linger-computer-daemon.exe" cli %*\r\n',
    });
    assertPureAscii(crossDriveCjk.cmdContent, "cross-drive CJK .cmd");

    // 8. UNC CJK (\\server\<cjk>\... and lowercase \\?\unc\server\<cjk>\...):
    // uses pure-ASCII .cjs Node launcher with \uXXXX target escape (no raw UTF-8 in .cmd!).
    for (const uncDaemon of [
      "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
      "\\\\?\\unc\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
    ]) {
      const uncPlan = planWindowsCliWrapper({
        targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
        daemonPath: uncDaemon,
      });
      expect(uncPlan.kind).toBe("node-launcher");
      if (uncPlan.kind === "node-launcher") {
        assertPureAscii(uncPlan.cmdContent, `UNC CJK .cmd (${uncDaemon})`);
        assertPureAscii(uncPlan.launcherContent, `UNC CJK .cjs (${uncDaemon})`);
        expect(uncPlan.cmdContent).toBe(
          [
            "@echo off",
            "setlocal DisableDelayedExpansion",
            'set "LINGER_NODE=node.exe"',
            'if exist "%~dp0..\\resources\\runtime\\bin\\node.exe" set "LINGER_NODE=%~dp0..\\resources\\runtime\\bin\\node.exe"',
            '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
            "",
          ].join("\r\n"),
        );
        // Must never use goto :eof (which can swallow exit codes 2/6) or
        // place %* inside a parenthesized if (...) block.
        expect(uncPlan.cmdContent.toLowerCase()).not.toContain("goto :eof");
        expect(uncPlan.cmdContent).not.toMatch(/\([^)]*%\*/);
        expect(
          uncPlan.launcherContent.startsWith("// lingerx-cli-launcher:v1\r\n"),
        ).toBe(true);
        expect(uncPlan.launcherContent).toContain(
          'const target = "\\\\\\\\server\\\\\\u5171\\u4eab\\\\linger-computer-daemon.exe";',
        );
      }
    }

    // 9. Junction fallback (allowJunction: false) with explicit ASCII nodePath:
    const noJunctionFallback = planWindowsCliWrapper({
      targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
      daemonPath: "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
      nodePath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\runtime\\bin\\node.exe",
      allowJunction: false,
    });
    expect(noJunctionFallback.kind).toBe("node-launcher");
    if (noJunctionFallback.kind === "node-launcher") {
      assertPureAscii(noJunctionFallback.cmdContent, "fallback .cmd");
      assertPureAscii(noJunctionFallback.launcherContent, "fallback .cjs");
      expect(noJunctionFallback.cmdContent).toBe(
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\resources\\runtime\\bin\\node.exe" "%~dp0.linger-cli-launch.cjs" %*\r\n',
      );
      expect(noJunctionFallback.launcherContent).toContain(
        'const target = "D:\\\\\\u6d4b\\u8bd5\\\\linger-computer-daemon.exe";',
      );
    }

    // 9b. Explicit non-ASCII nodePath must fail closed instead of emitting non-ASCII or silently falling back.
    expect(() =>
      planWindowsCliWrapper({
        targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        nodePath: "D:\\\u6d4b\u8bd5\\node.exe",
      }),
    ).toThrow(/non-ASCII node executable/);

    // 10. Reject Win32 device namespaces, Volume GUIDs, relative paths, control chars, and quotes.
    for (const badPath of [
      "",
      "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\LingerX\\linger-computer-daemon.exe",
      "\\\\.\\C:\\LingerX\\linger-computer-daemon.exe",
      "\\??\\C:\\LingerX\\linger-computer-daemon.exe",
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\linger-computer-daemon.exe",
      "\\\\?\\C:",
      "C:relative\\linger-computer-daemon.exe",
      "\\root-relative\\linger-computer-daemon.exe",
      'C:\\evil" & calc.exe',
      "C:\\evil\r\ncalc.exe",
      "C:\\evil\ncalc.exe",
      "C:\\evil\0daemon.exe",
    ]) {
      expect(
        () =>
          planWindowsCliWrapper({
            targetDir:
              "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
            daemonPath: badPath,
          }),
        `expected rejection for ${JSON.stringify(badPath)}`,
      ).toThrow();
    }
  });

  it("fails closed in installCli before mkdir or unlink when Windows wrapper validation rejects an existing daemon path (#3031)", async () => {
    const work = makeTempDir("linger-cli-preserve-");

    if (process.platform === "win32") {
      const targetDir = path.win32.join(work, "Programs", "LingerX", "bin");
      mkdirSync(targetDir, { recursive: true });
      const existingLinger = path.join(targetDir, "linger.cmd");
      const existingLingerx = path.join(targetDir, "lingerx.cmd");
      const sentinel =
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n';
      writeFileSync(existingLinger, sentinel, "ascii");
      writeFileSync(existingLingerx, sentinel, "ascii");

      // \\.\NUL exists on every Windows host (so status.supported === true)
      // and must be rejected as a Win32 device namespace BEFORE touching files.
      const bridge = new LocalVaultsBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        pickDirectory: async () => undefined,
        openObsidianUri: async () => {},
        showItemInFolder: () => {},
        resolveDaemonExecutable: () => "\\\\.\\NUL",
        platform: "win32",
        env: { LOCALAPPDATA: work, PATH: targetDir },
        homeDir: work,
      });

      const result = await bridge.installCli();
      expect(result.ok).toBe(false);
      expect(result.code).toBe("CLI_INSTALL_FAILED");
      expect(readFileSync(existingLinger, "utf8")).toBe(sentinel);
      expect(readFileSync(existingLingerx, "utf8")).toBe(sentinel);
    } else {
      const existingPosixFile = path.join(work, "non-windows-daemon");
      writeFileSync(existingPosixFile, "stub", "utf8");
      const fakeWinAppData = `C:\\NonExistent-${path.basename(work)}`;
      const fakeWinTarget = path.win32.join(
        fakeWinAppData,
        "Programs",
        "LingerX",
        "bin",
      );

      const bridge = new LocalVaultsBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        pickDirectory: async () => undefined,
        openObsidianUri: async () => {},
        showItemInFolder: () => {},
        resolveDaemonExecutable: () => existingPosixFile,
        platform: "win32",
        env: { LOCALAPPDATA: fakeWinAppData, PATH: fakeWinTarget },
        homeDir: work,
      });

      const result = await bridge.installCli();
      expect(result.ok).toBe(false);
      expect(result.code).toBe("CLI_INSTALL_FAILED");
      expect(existsSync(fakeWinTarget)).toBe(false);
    }
  });

  it("refuses unowned helper collisions, never writes through symlinks, rolls back mid-way wrapper failures, and reports accurate status (#3031)", () => {
    const winTargetDir =
      "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin";

    // 1. Pre-existing regular file at .linger-daemon-target must be refused & left intact.
    const dirRegFile = makeTempDir("linger-own-junc-file-");
    const unownedJunctionFile = path.join(dirRegFile, ".linger-daemon-target");
    writeFileSync(unownedJunctionFile, "user-important-data", "utf8");
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: dirRegFile,
        daemonPath: "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
      }),
    ).toThrow(/unowned/);
    expect(readFileSync(unownedJunctionFile, "utf8")).toBe(
      "user-important-data",
    );
    expect(existsSync(path.join(dirRegFile, "linger.cmd"))).toBe(false);

    // 2. Pre-existing empty directory at .linger-daemon-target must be refused & left intact.
    const dirEmpty = makeTempDir("linger-own-junc-dir-");
    const unownedJunctionDir = path.join(dirEmpty, ".linger-daemon-target");
    mkdirSync(unownedJunctionDir);
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: dirEmpty,
        daemonPath: "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
      }),
    ).toThrow(/unowned/);
    expect(existsSync(unownedJunctionDir)).toBe(true);
    expect(existsSync(path.join(dirEmpty, "linger.cmd"))).toBe(false);

    // 3. Pre-existing unowned regular file at .linger-cli-launch.cjs must be refused & left intact.
    const dirUnownedCjs = makeTempDir("linger-own-cjs-file-");
    const unownedLauncher = path.join(dirUnownedCjs, ".linger-cli-launch.cjs");
    writeFileSync(unownedLauncher, "console.log('user script');\n", "utf8");
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: dirUnownedCjs,
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
      }),
    ).toThrow(/unowned/);
    expect(readFileSync(unownedLauncher, "utf8")).toBe(
      "console.log('user script');\n",
    );
    expect(existsSync(path.join(dirUnownedCjs, "linger.cmd"))).toBe(false);

    // 4. Pre-existing symlink at .linger-cli-launch.cjs must be refused & its target left untouched.
    if (process.platform !== "win32") {
      const dirSymCjs = makeTempDir("linger-own-cjs-sym-");
      const victimFile = path.join(dirSymCjs, "victim.txt");
      writeFileSync(victimFile, "do-not-overwrite", "utf8");
      symlinkSync(victimFile, path.join(dirSymCjs, ".linger-cli-launch.cjs"));
      expect(() =>
        installWindowsCliWrappers({
          targetDir: winTargetDir,
          fsTargetDir: dirSymCjs,
          daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        }),
      ).toThrow(/symbolic link/);
      expect(readFileSync(victimFile, "utf8")).toBe("do-not-overwrite");
      expect(existsSync(path.join(dirSymCjs, "linger.cmd"))).toBe(false);
    }

    // 5. Mid-way failure replacing lingerx.cmd must roll back linger.cmd AND keep the prior
    //    helper intact (never deleting old helpers before both wrappers commit).
    const dirRollback = makeTempDir("linger-rollback-");
    const initialPlan = installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: dirRollback,
      daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
    });
    expect(initialPlan.kind).toBe("node-launcher");
    const origLinger = readFileSync(
      path.join(dirRollback, "linger.cmd"),
      "utf8",
    );
    const origLingerx = readFileSync(
      path.join(dirRollback, "lingerx.cmd"),
      "utf8",
    );
    const origLauncher = readFileSync(
      path.join(dirRollback, ".linger-cli-launch.cjs"),
      "utf8",
    );

    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: dirRollback,
        daemonPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
        replaceFile: (tmpPath, destPath) => {
          if (destPath.endsWith("lingerx.cmd")) {
            throw new Error("EBUSY: lingerx.cmd is locked");
          }
          renameSync(tmpPath, destPath);
        },
      }),
    ).toThrow(/EBUSY/);
    expect(readFileSync(path.join(dirRollback, "linger.cmd"), "utf8")).toBe(
      origLinger,
    );
    expect(readFileSync(path.join(dirRollback, "lingerx.cmd"), "utf8")).toBe(
      origLingerx,
    );
    expect(
      readFileSync(path.join(dirRollback, ".linger-cli-launch.cjs"), "utf8"),
    ).toBe(origLauncher);

    // 6. Status check verifies BOTH linger.cmd & lingerx.cmd AND required helper / Node binary.
    const dirStatusRoot = makeTempDir("linger-status-");
    const dirStatusBin = path.join(dirStatusRoot, "bin");
    const dirStatusNodeDir = path.join(
      dirStatusRoot,
      "resources",
      "runtime",
      "bin",
    );
    mkdirSync(dirStatusBin, { recursive: true });
    mkdirSync(dirStatusNodeDir, { recursive: true });
    const fakeBundledNode = path.join(dirStatusNodeDir, "node.exe");
    writeFileSync(fakeBundledNode, "MZ", "ascii");

    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: dirStatusBin,
      daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
    });
    const statusOpts = {
      targetDir: winTargetDir,
      fsTargetDir: dirStatusBin,
      lingerPath: path.join(dirStatusBin, "linger.cmd"),
      lingerxPath: path.join(dirStatusBin, "lingerx.cmd"),
      rawPath: "",
    };
    expect(isWindowsCliInstalled(statusOpts)).toBe(true);

    // Deleting bundled node.exe (with empty PATH) must report installed: false.
    unlinkSync(fakeBundledNode);
    expect(isWindowsCliInstalled(statusOpts)).toBe(false);
    writeFileSync(fakeBundledNode, "MZ", "ascii");
    expect(isWindowsCliInstalled(statusOpts)).toBe(true);

    // Deleting .linger-cli-launch.cjs must report installed: false.
    const savedLauncher = readFileSync(
      path.join(dirStatusBin, ".linger-cli-launch.cjs"),
    );
    unlinkSync(path.join(dirStatusBin, ".linger-cli-launch.cjs"));
    expect(isWindowsCliInstalled(statusOpts)).toBe(false);
    writeFileSync(
      path.join(dirStatusBin, ".linger-cli-launch.cjs"),
      savedLauncher,
    );
    expect(isWindowsCliInstalled(statusOpts)).toBe(true);

    // Deleting lingerx.cmd alias must report installed: false.
    unlinkSync(path.join(dirStatusBin, "lingerx.cmd"));
    expect(isWindowsCliInstalled(statusOpts)).toBe(false);

    // Junction mode: deleting .linger-daemon-target must report installed: false.
    if (process.platform !== "win32") {
      const dirJuncStatus = makeTempDir("linger-junc-status-");
      const fakeDaemonTargetDir = makeTempDir("linger-junc-target-");
      writeFileSync(
        path.join(fakeDaemonTargetDir, "linger-computer-daemon.exe"),
        "MZ",
        "ascii",
      );
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: dirJuncStatus,
        daemonPath: "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
        createJunction: (_target, linkPath) =>
          symlinkSync(fakeDaemonTargetDir, linkPath),
      });
      const juncStatusOpts = {
        targetDir: winTargetDir,
        fsTargetDir: dirJuncStatus,
        lingerPath: path.join(dirJuncStatus, "linger.cmd"),
        lingerxPath: path.join(dirJuncStatus, "lingerx.cmd"),
      };
      expect(isWindowsCliInstalled(juncStatusOpts)).toBe(true);
      unlinkSync(path.join(dirJuncStatus, ".linger-daemon-target"));
      expect(isWindowsCliInstalled(juncStatusOpts)).toBe(false);
    }
  });

  it.runIf(process.platform === "win32")(
    "executes real Windows cmd.exe wrappers from installCli for uncancelled CJK paths via junction, explicit node launcher, and PATH node launcher under chcp 65001 and chcp 936 (#3031)",
    async () => {
      const work = makeTempDir("linger-local-vaults-win-3031-");
      const probeCwd = path.join(work, "probe-cwd");
      mkdirSync(probeCwd, { recursive: true });
      writeFileSync(
        path.join(probeCwd, "package.json"),
        '{"type":"commonjs"}\n',
        "utf8",
      );
      writeFileSync(
        path.join(probeCwd, "cli"),
        [
          'const fs = require("node:fs");',
          "const outFile = process.env.LINGER_TEST_PROBE_OUT;",
          "if (!outFile) process.exit(97);",
          "fs.writeFileSync(",
          "  outFile,",
          "  JSON.stringify({ execPath: process.execPath, argv: process.argv.slice(2) }),",
          '  "utf8",',
          ");",
          'const exitIdx = process.argv.indexOf("--exit-code");',
          "if (exitIdx !== -1) {",
          '  const code = Number.parseInt(process.argv[exitIdx + 1] ?? "1", 10);',
          "  process.exit(Number.isNaN(code) ? 1 : code);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const probeOut = path.join(probeCwd, "probe-out.json");
      const currentPath =
        Object.entries(process.env).find(
          ([key]) => key.toUpperCase() === "PATH",
        )?.[1] ?? "";
      const comspec =
        Object.entries(process.env).find(
          ([key]) => key.toUpperCase() === "COMSPEC",
        )?.[1] ?? "cmd.exe";
      const mergeEnv = (overrides: Readonly<Record<string, string>>) => {
        const merged: NodeJS.ProcessEnv = {};
        const overrideUpper = new Set(
          Object.keys(overrides).map((key) => key.toUpperCase()),
        );
        for (const [key, value] of Object.entries(process.env)) {
          if (!overrideUpper.has(key.toUpperCase())) merged[key] = value;
        }
        for (const [key, value] of Object.entries(overrides)) {
          merged[key] = value;
        }
        return merged;
      };
      const runCmdLine = (
        command: string,
        env: NodeJS.ProcessEnv,
        delayedExpansion = true,
      ) =>
        spawnSync(
          comspec,
          [
            ...(delayedExpansion
              ? ["/d", "/v:on", "/s", "/c"]
              : ["/d", "/s", "/c"]),
            `"${command}"`,
          ],
          {
            cwd: probeCwd,
            env,
            encoding: "utf8",
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        );

      // Case A: Same-drive uncancelled CJK daemon directory (junction path).
      // Case B: Non-ASCII executable basename with explicit nodeExecutable.
      // Case C: Non-ASCII executable basename WITHOUT nodeExecutable (exercises
      //         LINGER_NODE=node.exe / bundled if-exist branch and exit codes 0/2/6).
      const scenarios = [
        {
          label: "junction-cjk",
          expectedKind: "junction",
          daemonDir: path.join(work, "dev_\u6d4b\u8bd5_dir"),
          daemonFile: "linger-computer-daemon.exe",
          injectNode: true,
        },
        {
          label: "node-launcher-explicit-cjk",
          expectedKind: "node-launcher",
          daemonDir: path.join(work, "launcher_\u6d4b\u8bd5_dir"),
          daemonFile: "linger-\u6d4b\u8bd5-daemon.exe",
          injectNode: true,
        },
        {
          label: "node-launcher-path-cjk",
          expectedKind: "node-launcher",
          daemonDir: path.join(work, "launcher_path_\u6d4b\u8bd5_dir"),
          daemonFile: "linger-\u6d4b\u8bd5-path-daemon.exe",
          injectNode: false,
        },
      ] as const;

      const cjkArg = "\u4e2d\u6587\u53c2\u6570";
      const readProbe = () => {
        const parsed: unknown = JSON.parse(readFileSync(probeOut, "utf8"));
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          !("execPath" in parsed) ||
          typeof parsed.execPath !== "string" ||
          !("argv" in parsed) ||
          !Array.isArray(parsed.argv) ||
          !parsed.argv.every((item): item is string => typeof item === "string")
        ) {
          throw new Error(
            `Unexpected probe payload: ${JSON.stringify(parsed)}`,
          );
        }
        return { execPath: parsed.execPath, argv: parsed.argv };
      };

      const nodeDir = path.dirname(process.execPath);

      for (const scenario of scenarios) {
        const localAppData = path.join(work, `appdata_${scenario.label}`);
        mkdirSync(scenario.daemonDir, { recursive: true });
        const daemonExe = path.join(scenario.daemonDir, scenario.daemonFile);
        copyFileSync(process.execPath, daemonExe);

        const bridge = new LocalVaultsBridge({
          requestDaemon: async () => ({ status: 200, body: {} }),
          pickDirectory: async () => undefined,
          openObsidianUri: async () => {},
          showItemInFolder: () => {},
          resolveDaemonExecutable: () => daemonExe,
          ...(scenario.injectNode ? { nodeExecutable: process.execPath } : {}),
          env: {
            LOCALAPPDATA: localAppData,
            PATH: `${nodeDir};${currentPath}`,
          },
          homeDir: work,
        });

        const installed = await bridge.installCli();
        expect(installed.ok, scenario.label).toBe(true);
        expect(installed.installed, scenario.label).toBe(true);
        const lingerCmdRaw = readFileSync(installed.lingerPath, "utf8");
        expect(/^[\r\n\x20-\x7e]+$/.test(lingerCmdRaw), scenario.label).toBe(
          true,
        );
        if (scenario.expectedKind === "junction") {
          expect(
            existsSync(path.join(installed.targetDir, ".linger-daemon-target")),
            scenario.label,
          ).toBe(true);
        } else {
          const launcherPath = path.join(
            installed.targetDir,
            ".linger-cli-launch.cjs",
          );
          expect(existsSync(launcherPath), scenario.label).toBe(true);
          expect(
            /^[\r\n\x20-\x7e]+$/.test(readFileSync(launcherPath, "utf8")),
            `${scenario.label} .cjs must be pure ASCII`,
          ).toBe(true);
        }

        const env = mergeEnv({
          HIJACK_VAR: "PWNED",
          LINGER_TEST_PROBE_OUT: probeOut,
          PATH: `${installed.targetDir};${nodeDir};${currentPath}`,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        });

        const runAndCheck = (
          command: string,
          expectedStatus: number,
          expectedArgv: readonly string[],
          delayedExpansion = true,
        ) => {
          rmSync(probeOut, { force: true });
          const res = runCmdLine(command, env, delayedExpansion);
          expect(res.error, scenario.label).toBeUndefined();
          expect(res.status, `${scenario.label} stderr: ${res.stderr}`).toBe(
            expectedStatus,
          );
          const probe = readProbe();
          expect(realpathSync.native(probe.execPath).toLowerCase()).toBe(
            realpathSync.native(daemonExe).toLowerCase(),
          );
          expect(probe.argv).toEqual(expectedArgv);
        };

        runAndCheck(
          `chcp 65001 >nul && linger --version --mode utf8 --title "${cjkArg}"`,
          0,
          ["--version", "--mode", "utf8", "--title", cjkArg],
        );
        for (const expectedCode of [0, 2, 6] as const) {
          runAndCheck(`linger --exit-code ${expectedCode}`, expectedCode, [
            "--exit-code",
            String(expectedCode),
          ]);
        }

        // Verify parenthesized EnableDelayedExpansion caller preserves literal !HIJACK_VAR! and %TEMP%.
        const callerDelayed = path.join(
          probeCwd,
          `caller-delayed-${scenario.label}.bat`,
        );
        writeFileSync(
          callerDelayed,
          [
            "@echo off",
            "setlocal DisableDelayedExpansion",
            'set "ARG_BANG=!HIJACK_VAR!"',
            'set "ARG_PCT=%%TEMP%%"',
            "setlocal EnableDelayedExpansion",
            "(",
            '  linger --bang "!ARG_BANG!" --env "!ARG_PCT!"',
            ")",
            "",
          ].join("\r\n"),
          "ascii",
        );
        runAndCheck(`"${callerDelayed}"`, 0, [
          "--bang",
          "!HIJACK_VAR!",
          "--env",
          "%TEMP%",
        ]);

        const cp936Probe = runCmdLine("chcp 936 >nul", env, false);
        if (cp936Probe.status === 0) {
          runAndCheck(
            `chcp 936 >nul && linger --version --mode cp936 --title "${cjkArg}"`,
            0,
            ["--version", "--mode", "cp936", "--title", cjkArg],
          );
        }
      }
    },
  );
});

describe("createDaemonControlRequester Unix socket failure resilience", () => {
  it("rejects promptly on truncated Content-Length response and hung socket timeout/abort", async () => {
    if (process.platform === "win32") return;

    const stateDir = makeTempDir("linger-ctrl-sock-");
    const socketPath = resolveDaemonControlSocketPath(stateDir, "darwin");
    mkdirSync(path.dirname(socketPath), { recursive: true });

    let mode: "truncated" | "hang" = "truncated";
    const openSockets = new Set<net.Socket>();
    const server = net.createServer((sock) => {
      openSockets.add(sock);
      sock.on("close", () => openSockets.delete(sock));
      sock.once("data", () => {
        if (mode === "truncated") {
          // Send HTTP 200 with Content-Length: 500, write partial JSON, and abruptly drop.
          sock.write(
            'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"ok":true',
          );
          sock.destroy();
          return;
        }
        // Hang after sending headers without finishing the body.
        sock.write(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n",
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const requestDaemon = createDaemonControlRequester(
        () => stateDir,
        "darwin",
      );

      // 1. Truncated body must reject immediately (never stay pending).
      mode = "truncated";
      await expect(
        requestDaemon("POST", "/v1/unified-gateway/airgap-sync", {
          enabled: true,
        }),
      ).rejects.toThrow(/aborted|prematurely|closed|reset/i);

      // 2. Hung body must reject when overall timeout fires.
      mode = "hang";
      const started = Date.now();
      await expect(
        requestDaemon(
          "POST",
          "/v1/unified-gateway/airgap-sync",
          { enabled: true },
          { timeoutMs: 80 },
        ),
      ).rejects.toThrow(/timed out/i);
      expect(Date.now() - started).toBeLessThan(1_000);

      // 3. Hung body must reject immediately when AbortSignal aborts.
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      await expect(
        requestDaemon(
          "POST",
          "/v1/unified-gateway/airgap-sync",
          { enabled: true },
          { signal: ac.signal, timeoutMs: 5_000 },
        ),
      ).rejects.toThrow(/aborted/i);
    } finally {
      for (const sock of openSockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
