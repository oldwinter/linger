import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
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
  parseOwnedWindowsCliWrapper,
  parseOwnedWindowsLauncher,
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
  it("binds search mode to the enrolled tenant and owner", async () => {
    const requestDaemon = vi.fn(async () => ({
      status: 200,
      body: {
        hits: [],
        degraded: true,
        searchedScope: "none",
        contentIndexState: "disabled",
      },
    }));
    const bridge = new LocalVaultsBridge({
      requestDaemon,
      pickDirectory: async () => undefined,
      openObsidianUri: async () => {},
      showItemInFolder: vi.fn(),
      resolveDaemonExecutable: () => "/nonexistent/daemon",
      resolveTenantId: () => "tenant",
      resolveOwnerActorId: () => "actor",
    });
    await expect(
      bridge.search({ tenantId: "other", query: "report", mode: "filename" }),
    ).rejects.toThrow();
    expect(requestDaemon).not.toHaveBeenCalled();
    const result = await bridge.search({
      tenantId: "tenant",
      query: "report",
      mode: "content",
    });
    expect(requestDaemon).toHaveBeenCalledWith("POST", "/vaults/search", {
      query: "report",
      mode: "content",
      caller: { tenant_id: "tenant", owner_actor_id: "actor" },
    });
    expect(result.contentIndexState).toBe("disabled");
  });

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

    // 6. Unified Tier 3 non-ASCII fallback (dev CJK C:\dev\<cjk>\..., cross-drive D:\<cjk>\...,
    // UNC \\server\<cjk>\..., lowercase \\?\unc\server\<cjk>\...): ALL emit strictly pure 7-bit ASCII
    // LINGER_NODE .cmd (ZERO goto :eof, ZERO junctions) + .linger-cli-launch.cjs with \uXXXX target!
    for (const [label, nonAsciiDaemon, expectedEncodedTarget] of [
      [
        "same-drive uncancelled CJK",
        "C:\\dev\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
        '"C:\\\\dev\\\\\\u6d4b\\u8bd5\\\\linger-computer-daemon.exe"',
      ],
      [
        "cross-drive CJK",
        "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
        '"D:\\\\\\u6d4b\\u8bd5\\\\linger-computer-daemon.exe"',
      ],
      [
        "UNC CJK",
        "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        '"\\\\\\\\server\\\\\\u5171\\u4eab\\\\linger-computer-daemon.exe"',
      ],
      [
        "lowercase extended UNC CJK",
        "\\\\?\\unc\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        '"\\\\\\\\server\\\\\\u5171\\u4eab\\\\linger-computer-daemon.exe"',
      ],
    ] as const) {
      const plan = planWindowsCliWrapper({
        targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
        daemonPath: nonAsciiDaemon,
      });
      expect(plan.kind, label).toBe("node-launcher");
      if (plan.kind === "node-launcher") {
        assertPureAscii(plan.cmdContent, `${label} .cmd`);
        assertPureAscii(plan.launcherContent, `${label} .cjs`);
        expect(plan.cmdContent, label).toBe(
          [
            "@echo off",
            "setlocal DisableDelayedExpansion",
            'set "LINGER_NODE=node.exe"',
            'if exist "%~dp0..\\resources\\runtime\\bin\\node.exe" if not exist "%~dp0..\\resources\\runtime\\bin\\node.exe\\" set "LINGER_NODE=%~dp0..\\resources\\runtime\\bin\\node.exe"',
            '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
            "",
          ].join("\r\n"),
        );
        expect(plan.cmdContent.toLowerCase()).not.toContain("goto :eof");
        expect(plan.cmdContent).not.toMatch(/\([^)]*%\*/);
        expect(parseOwnedWindowsCliWrapper(plan.cmdContent)).toEqual({
          kind: "node-launcher",
          version: "v1",
          defaultNodeExpr: "node.exe",
          bundledNodeExpr: "%~dp0..\\resources\\runtime\\bin\\node.exe",
        });
        expect(plan.launcherContent).toContain(
          `const target = ${expectedEncodedTarget};`,
        );
        expect(parseOwnedWindowsLauncher(plan.launcherContent)?.target).toBe(
          JSON.parse(expectedEncodedTarget),
        );
      }
    }

    // 7. Tier 3 with explicit pure-ASCII nodePath emits 4-line LINGER_NODE template:
    const explicitNodePlan = planWindowsCliWrapper({
      targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
      daemonPath: "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
      nodePath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\runtime\\bin\\node.exe",
    });
    expect(explicitNodePlan.kind).toBe("node-launcher");
    if (explicitNodePlan.kind === "node-launcher") {
      assertPureAscii(explicitNodePlan.cmdContent, "explicit node .cmd");
      assertPureAscii(explicitNodePlan.launcherContent, "explicit node .cjs");
      expect(explicitNodePlan.cmdContent).toBe(
        [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          'set "LINGER_NODE=%~dp0..\\resources\\runtime\\bin\\node.exe"',
          '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
          "",
        ].join("\r\n"),
      );
      expect(parseOwnedWindowsCliWrapper(explicitNodePlan.cmdContent)).toEqual({
        kind: "node-launcher",
        version: "v1",
        defaultNodeExpr: "%~dp0..\\resources\\runtime\\bin\\node.exe",
      });
    }

    // 8. Explicit non-ASCII nodePath must fail closed instead of emitting non-ASCII or silently falling back.
    expect(() =>
      planWindowsCliWrapper({
        targetDir: "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        nodePath: "D:\\\u6d4b\u8bd5\\node.exe",
      }),
    ).toThrow(/non-ASCII node executable/);

    // 9. Reject Win32 device namespaces, Volume GUIDs, relative paths, control chars, and quotes.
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

      // Win32 device namespaces (e.g. \\.\NUL, \\?\Volume{...}) must be rejected
      // with CLI_INSTALL_FAILED BEFORE existsSync/statSync or touching files.
      for (const deviceDaemon of [
        "\\\\.\\NUL",
        "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\LingerX\\linger-computer-daemon.exe",
      ]) {
        const bridge = new LocalVaultsBridge({
          requestDaemon: async () => ({ status: 200, body: {} }),
          pickDirectory: async () => undefined,
          openObsidianUri: async () => {},
          showItemInFolder: () => {},
          resolveDaemonExecutable: () => deviceDaemon,
          platform: "win32",
          env: { LOCALAPPDATA: work, PATH: targetDir },
          homeDir: work,
        });

        const result = await bridge.installCli();
        expect(result.ok, deviceDaemon).toBe(false);
        expect(result.supported, deviceDaemon).toBe(false);
        expect(result.code, deviceDaemon).toBe("CLI_INSTALL_FAILED");
        expect(result.message, deviceDaemon).toMatch(/device namespace/i);
        expect(readFileSync(existingLinger, "utf8")).toBe(sentinel);
        expect(readFileSync(existingLingerx, "utf8")).toBe(sentinel);
      }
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

      for (const badDaemon of [
        existingPosixFile,
        "\\\\.\\NUL",
        "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\LingerX\\linger-computer-daemon.exe",
      ]) {
        const bridge = new LocalVaultsBridge({
          requestDaemon: async () => ({ status: 200, body: {} }),
          pickDirectory: async () => undefined,
          openObsidianUri: async () => {},
          showItemInFolder: () => {},
          resolveDaemonExecutable: () => badDaemon,
          platform: "win32",
          env: { LOCALAPPDATA: fakeWinAppData, PATH: fakeWinTarget },
          homeDir: work,
        });

        const result = await bridge.installCli();
        expect(result.ok, badDaemon).toBe(false);
        expect(result.code, badDaemon).toBe("CLI_INSTALL_FAILED");
        expect(existsSync(fakeWinTarget)).toBe(false);
      }
    }
  });

  it("enforces strict ownership, preflight Node verification, zero-allocation ENOSPC rollback, EIO temp cleanup, and strict status checks (#3031)", async () => {
    const winTargetDir =
      "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin";

    const createBundledNodeEnv = (prefix: string) => {
      const root = makeTempDir(prefix);
      const binDir = path.join(root, "bin");
      const nodeDir = path.join(root, "resources", "runtime", "bin");
      const daemonDir = path.join(root, "resources", "computer");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(nodeDir, { recursive: true });
      mkdirSync(daemonDir, { recursive: true });
      const bundledNode = path.join(nodeDir, "node.exe");
      const bundledDaemon = path.join(daemonDir, "linger-computer-daemon.exe");
      writeFileSync(bundledNode, "MZ", "ascii");
      writeFileSync(bundledDaemon, "MZ", "ascii");
      return { root, binDir, bundledNode, bundledDaemon };
    };

    // 1. Strict ownership: a custom script containing `rem linger-computer-daemon.exe`
    //    must be rejected as unowned and NEVER overwritten!
    const customRemDir = createBundledNodeEnv("linger-own-rem-");
    const customRemScript =
      "@echo off\r\nrem linger-computer-daemon.exe\r\necho my custom user tool\r\n";
    writeFileSync(
      path.join(customRemDir.binDir, "linger.cmd"),
      customRemScript,
      "utf8",
    );
    expect(parseOwnedWindowsCliWrapper(customRemScript)).toBeNull();
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: customRemDir.binDir,
        daemonPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
      }),
    ).toThrow(/unowned/);
    expect(
      readFileSync(path.join(customRemDir.binDir, "linger.cmd"), "utf8"),
    ).toBe(customRemScript);
    expect(existsSync(path.join(customRemDir.binDir, "lingerx.cmd"))).toBe(
      false,
    );

    // 2. Unowned regular file or spoofed header at .linger-cli-launch.cjs must be refused.
    const unownedCjsDir = createBundledNodeEnv("linger-own-cjs-file-");
    const spoofedLauncher =
      "// lingerx-cli-launcher:v1\r\nconsole.log('user custom script');\r\n";
    writeFileSync(
      path.join(unownedCjsDir.binDir, ".linger-cli-launch.cjs"),
      spoofedLauncher,
      "utf8",
    );
    expect(parseOwnedWindowsLauncher(spoofedLauncher)).toBeNull();
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: unownedCjsDir.binDir,
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
      }),
    ).toThrow(/unowned/);
    expect(
      readFileSync(
        path.join(unownedCjsDir.binDir, ".linger-cli-launch.cjs"),
        "utf8",
      ),
    ).toBe(spoofedLauncher);
    expect(existsSync(path.join(unownedCjsDir.binDir, "linger.cmd"))).toBe(
      false,
    );

    // 3. Symlink at .linger-cli-launch.cjs or linger.cmd must be refused & symlink targets untouched.
    if (process.platform !== "win32") {
      const symCjsDir = createBundledNodeEnv("linger-own-cjs-sym-");
      const victimFile = path.join(symCjsDir.root, "victim.txt");
      writeFileSync(victimFile, "do-not-overwrite", "utf8");
      symlinkSync(
        victimFile,
        path.join(symCjsDir.binDir, ".linger-cli-launch.cjs"),
      );
      expect(() =>
        installWindowsCliWrappers({
          targetDir: winTargetDir,
          fsTargetDir: symCjsDir.binDir,
          daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        }),
      ).toThrow(/symbolic link/);
      expect(readFileSync(victimFile, "utf8")).toBe("do-not-overwrite");
      expect(existsSync(path.join(symCjsDir.binDir, "linger.cmd"))).toBe(false);

      const symCmdDir = createBundledNodeEnv("linger-own-cmd-sym-");
      const victimCmd = path.join(symCmdDir.root, "victim.cmd");
      writeFileSync(victimCmd, "@echo off\r\necho keep-me\r\n", "utf8");
      symlinkSync(victimCmd, path.join(symCmdDir.binDir, "linger.cmd"));
      expect(() =>
        installWindowsCliWrappers({
          targetDir: winTargetDir,
          fsTargetDir: symCmdDir.binDir,
          daemonPath:
            "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
        }),
      ).toThrow(/symbolic link/);
      expect(readFileSync(victimCmd, "utf8")).toBe(
        "@echo off\r\necho keep-me\r\n",
      );
      expect(existsSync(path.join(symCmdDir.binDir, "lingerx.cmd"))).toBe(
        false,
      );
    }

    // Reject non-canonical wrappers: unowned custom 3-line exe without marker,
    // arbitrary :: comment, non-node.exe LINGER_NODE (calc.exe / notes.txt / dir),
    // or spoofed if-exist.
    expect(
      parseOwnedWindowsCliWrapper(
        [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          '"D:\\dev\\custom-daemon.exe" cli %*',
          "",
        ].join("\r\n"),
      ),
    ).toBeNull();
    expect(
      parseOwnedWindowsCliWrapper(
        [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          ":: arbitrary user comment",
          '"D:\\dev\\custom-daemon.exe" cli %*',
          "",
        ].join("\r\n"),
      ),
    ).toBeNull();
    expect(
      parseOwnedWindowsCliWrapper(
        [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          'set "LINGER_NODE=C:\\evil\\calc.exe"',
          '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
          "",
        ].join("\r\n"),
      ),
    ).toBeNull();
    expect(
      parseOwnedWindowsCliWrapper(
        [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          'set "LINGER_NODE=%~dp0notes.txt"',
          '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
          "",
        ].join("\r\n"),
      ),
    ).toBeNull();
    expect(
      parseOwnedWindowsCliWrapper(
        [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          'set "LINGER_NODE=C:\\dir\\"',
          '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
          "",
        ].join("\r\n"),
      ),
    ).toBeNull();
    expect(
      parseOwnedWindowsCliWrapper(
        [
          "@echo off",
          "setlocal DisableDelayedExpansion",
          'set "LINGER_NODE=node.exe"',
          'if exist "C:\\evil\\node.exe" set "LINGER_NODE=C:\\evil\\node.exe"',
          '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
          "",
        ].join("\r\n"),
      ),
    ).toBeNull();

    // 4. P2-1: Tier 3 with NO explicit, NO bundled, and NO PATH node.exe must fail
    //    closed BEFORE modifying pre-existing working aliases!
    const noNodeDir = createBundledNodeEnv("linger-no-node-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: noNodeDir.binDir,
      daemonPath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    const priorDirectLinger = readFileSync(
      path.join(noNodeDir.binDir, "linger.cmd"),
      "utf8",
    );
    const priorDirectLingerx = readFileSync(
      path.join(noNodeDir.binDir, "lingerx.cmd"),
      "utf8",
    );
    unlinkSync(noNodeDir.bundledNode);
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: noNodeDir.binDir,
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        rawPath: "",
      }),
    ).toThrow(/node\.exe/);
    expect(
      readFileSync(path.join(noNodeDir.binDir, "linger.cmd"), "utf8"),
    ).toBe(priorDirectLinger);
    expect(
      readFileSync(path.join(noNodeDir.binDir, "lingerx.cmd"), "utf8"),
    ).toBe(priorDirectLingerx);
    expect(
      existsSync(path.join(noNodeDir.binDir, ".linger-cli-launch.cjs")),
    ).toBe(false);

    // 5. P2-3: closeSync EIO during staging must unlink temp file (zero leaked .linger-tmp-*).
    const eioDir = createBundledNodeEnv("linger-eio-close-");
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: eioDir.binDir,
        daemonPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
        fsOps: {
          closeSync: (fd) => {
            closeSync(fd);
            throw Object.assign(new Error("EIO: i/o error on close"), {
              code: "EIO",
            });
          },
        },
      }),
    ).toThrow(/EIO/);
    expect(readdirSync(eioDir.binDir)).toEqual([]);

    // 6. P1-2: ENOSPC on second alias commit triggers zero-allocation rename rollback
    //    (zero new openSync calls during rollback!) restoring first alias AND keeping
    //    the referenced .linger-cli-launch.cjs intact.
    const enospcDir = createBundledNodeEnv("linger-enospc-rollback-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: enospcDir.binDir,
      daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
    });
    const origLinger = readFileSync(
      path.join(enospcDir.binDir, "linger.cmd"),
      "utf8",
    );
    const origLingerx = readFileSync(
      path.join(enospcDir.binDir, "lingerx.cmd"),
      "utf8",
    );
    const origLauncher = readFileSync(
      path.join(enospcDir.binDir, ".linger-cli-launch.cjs"),
      "utf8",
    );
    let commitStarted = false;
    let openCallsDuringRollback = 0;
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: enospcDir.binDir,
        daemonPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
        fsOps: {
          openSync: (filePath, flags, mode) => {
            if (commitStarted) openCallsDuringRollback += 1;
            return openSync(filePath, flags, mode);
          },
          renameSync: (src, dst) => {
            commitStarted = true;
            if (
              String(dst).endsWith("lingerx.cmd") &&
              String(src).includes(".linger-tmp-")
            ) {
              throw Object.assign(
                new Error("ENOSPC: no space left on device"),
                {
                  code: "ENOSPC",
                },
              );
            }
            renameSync(src, dst);
          },
        },
      }),
    ).toThrow(/ENOSPC/);
    expect(openCallsDuringRollback).toBe(0);
    expect(
      readFileSync(path.join(enospcDir.binDir, "linger.cmd"), "utf8"),
    ).toBe(origLinger);
    expect(
      readFileSync(path.join(enospcDir.binDir, "lingerx.cmd"), "utf8"),
    ).toBe(origLingerx);
    expect(
      readFileSync(
        path.join(enospcDir.binDir, ".linger-cli-launch.cjs"),
        "utf8",
      ),
    ).toBe(origLauncher);
    expect(
      readdirSync(enospcDir.binDir).filter(
        (name) =>
          name.includes(".linger-tmp-") || name.includes(".linger-bak-"),
      ),
    ).toEqual([]);

    // 7. P1-2: Rollback failure must be explicitly surfaced AND referenced .linger-cli-launch.cjs preserved.
    const rbFailDir = createBundledNodeEnv("linger-rb-fail-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: rbFailDir.binDir,
      daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
    });
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: rbFailDir.binDir,
        daemonPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
        fsOps: {
          renameSync: (src, dst) => {
            const srcStr = String(src);
            const dstStr = String(dst);
            if (
              dstStr.endsWith("lingerx.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              throw new Error("EPERM: lingerx.cmd locked");
            }
            if (
              dstStr.endsWith("linger.cmd") &&
              srcStr.includes(".linger-bak-")
            ) {
              throw new Error("EIO: rollback rename failed");
            }
            renameSync(src, dst);
          },
        },
      }),
    ).toThrow(/rollback failed.*restore linger\.cmd.*EIO/);
    expect(
      existsSync(path.join(rbFailDir.binDir, ".linger-cli-launch.cjs")),
    ).toBe(true);

    // 8. P2-2: Strict status checks for Windows (truncating %*, deleting daemon,
    //    deleting launcher, removing Node, deleting alias) AND POSIX (empty file).
    const statusEnv = createBundledNodeEnv("linger-status-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: statusEnv.binDir,
      daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
    });
    const tier3StatusOpts = {
      targetDir: winTargetDir,
      fsTargetDir: statusEnv.binDir,
      lingerPath: path.join(statusEnv.binDir, "linger.cmd"),
      lingerxPath: path.join(statusEnv.binDir, "lingerx.cmd"),
      rawPath: "",
    };
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(true);

    // Truncating trailing `%*` from linger.cmd must report installed: false.
    const origTier3Linger = readFileSync(tier3StatusOpts.lingerPath, "utf8");
    writeFileSync(
      tier3StatusOpts.lingerPath,
      origTier3Linger.replace(" %*\r\n", "\r\n"),
      "ascii",
    );
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(false);
    writeFileSync(tier3StatusOpts.lingerPath, origTier3Linger, "ascii");
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(true);

    // Deleting bundled node.exe (with empty PATH) must report installed: false.
    unlinkSync(statusEnv.bundledNode);
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(false);
    writeFileSync(statusEnv.bundledNode, "MZ", "ascii");
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(true);

    // Deleting .linger-cli-launch.cjs must report installed: false.
    const savedLauncher = readFileSync(
      path.join(statusEnv.binDir, ".linger-cli-launch.cjs"),
    );
    unlinkSync(path.join(statusEnv.binDir, ".linger-cli-launch.cjs"));
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(false);
    writeFileSync(
      path.join(statusEnv.binDir, ".linger-cli-launch.cjs"),
      savedLauncher,
    );
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(true);

    // Deleting lingerx.cmd alias must report installed: false.
    unlinkSync(tier3StatusOpts.lingerxPath);
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(false);

    // Tier 1 direct wrapper: deleting referenced daemon binary must report installed: false,
    // and committing Tier 1 cleanly removes obsolete owned .linger-cli-launch.cjs.
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: statusEnv.binDir,
      daemonPath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    expect(
      existsSync(path.join(statusEnv.binDir, ".linger-cli-launch.cjs")),
    ).toBe(false);
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(true);
    unlinkSync(statusEnv.bundledDaemon);
    expect(isWindowsCliInstalled(tier3StatusOpts)).toBe(false);

    // POSIX: empty regular files at ~/.local/bin/{linger,lingerx} must report installed: false.
    if (process.platform !== "win32") {
      const posixHome = makeTempDir("linger-posix-empty-");
      const posixBin = path.join(posixHome, ".local", "bin");
      mkdirSync(posixBin, { recursive: true });
      const posixDaemon = path.join(posixHome, "linger-computer-daemon");
      writeFileSync(posixDaemon, "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(path.join(posixBin, "linger"), "", { mode: 0o755 });
      writeFileSync(path.join(posixBin, "lingerx"), "", { mode: 0o755 });
      const posixBridge = new LocalVaultsBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        pickDirectory: async () => undefined,
        openObsidianUri: async () => {},
        showItemInFolder: () => {},
        resolveDaemonExecutable: () => posixDaemon,
        homeDir: posixHome,
        env: { PATH: posixBin },
      });
      expect((await posixBridge.getCliStatus()).installed).toBe(false);
    }
  });

  it("handles Round 4 edge cases: Direct->Tier3 locked rollback, same-dir & custom daemon round-trip, bundled node dir guard, and EACCES cleanup reporting (#3031)", async () => {
    const winTargetDir =
      "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin";

    const makeWinFixture = (prefix: string) => {
      const root = makeTempDir(prefix);
      const binDir = path.join(root, "bin");
      const nodeDir = path.join(root, "resources", "runtime", "bin");
      const daemonDir = path.join(root, "resources", "computer");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(nodeDir, { recursive: true });
      mkdirSync(daemonDir, { recursive: true });
      const bundledNode = path.join(nodeDir, "node.exe");
      const bundledDaemon = path.join(daemonDir, "linger-computer-daemon.exe");
      writeFileSync(bundledNode, "MZ", "ascii");
      writeFileSync(bundledDaemon, "MZ", "ascii");
      return { root, binDir, nodeDir, bundledNode, bundledDaemon };
    };

    // 1. P1: Direct -> Tier 3 upgrade where Alias 2 (lingerx.cmd) hits EPERM on
    //    commit AND Alias 1 (linger.cmd) is locked during rollback must preserve
    //    .linger-cli-launch.cjs AND live status must report installed: false.
    const d2t3 = makeWinFixture("linger-r4-p1-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: d2t3.binDir,
      daemonPath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    const d2t3StatusOpts = {
      targetDir: winTargetDir,
      fsTargetDir: d2t3.binDir,
      lingerPath: path.join(d2t3.binDir, "linger.cmd"),
      lingerxPath: path.join(d2t3.binDir, "lingerx.cmd"),
      rawPath: "",
    };
    expect(isWindowsCliInstalled(d2t3StatusOpts)).toBe(true);
    expect(existsSync(path.join(d2t3.binDir, ".linger-cli-launch.cjs"))).toBe(
      false,
    );

    let lingerCommitted = false;
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: d2t3.binDir,
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        fsOps: {
          renameSync: (src, dst) => {
            const srcStr = String(src);
            const dstStr = String(dst);
            if (
              dstStr.endsWith("linger.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              renameSync(src, dst);
              lingerCommitted = true;
              return;
            }
            if (
              dstStr.endsWith("lingerx.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              throw Object.assign(new Error("EPERM: lingerx.cmd locked"), {
                code: "EPERM",
              });
            }
            if (
              lingerCommitted &&
              dstStr.endsWith("linger.cmd") &&
              srcStr.includes(".linger-bak-")
            ) {
              throw Object.assign(
                new Error("EPERM: linger.cmd locked on rollback"),
                { code: "EPERM" },
              );
            }
            renameSync(src, dst);
          },
          unlinkSync: (target) => {
            if (lingerCommitted && String(target).endsWith("linger.cmd")) {
              throw Object.assign(
                new Error("EPERM: linger.cmd locked on unlink"),
                { code: "EPERM" },
              );
            }
            unlinkSync(target);
          },
        },
      }),
    ).toThrow(/rollback failed.*restore linger\.cmd.*EPERM/);
    // Live linger.cmd still references .linger-cli-launch.cjs -> MUST NOT be deleted!
    expect(existsSync(path.join(d2t3.binDir, ".linger-cli-launch.cjs"))).toBe(
      true,
    );
    expect(readFileSync(d2t3StatusOpts.lingerPath, "utf8")).toContain(
      ".linger-cli-launch.cjs",
    );
    expect(readFileSync(d2t3StatusOpts.lingerxPath, "utf8")).not.toContain(
      ".linger-cli-launch.cjs",
    );
    // Split-brain between linger.cmd (Tier 3) and lingerx.cmd (Direct) -> installed: false!
    expect(isWindowsCliInstalled(d2t3StatusOpts)).toBe(false);

    // Also verify fail-safe when live linger.cmd cannot be read (EACCES) during rollback:
    const unreadEnv = makeWinFixture("linger-r4-p1-unread-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: unreadEnv.binDir,
      daemonPath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    let unreadLingerCommitted = false;
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: unreadEnv.binDir,
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        fsOps: {
          readFileSync: (filePath, encoding) => {
            if (unreadLingerCommitted && filePath.endsWith("linger.cmd")) {
              throw Object.assign(new Error("EACCES: cannot read linger.cmd"), {
                code: "EACCES",
              });
            }
            return readFileSync(filePath, encoding);
          },
          renameSync: (src, dst) => {
            const srcStr = String(src);
            const dstStr = String(dst);
            if (
              dstStr.endsWith("linger.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              renameSync(src, dst);
              unreadLingerCommitted = true;
              return;
            }
            if (
              dstStr.endsWith("lingerx.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              throw Object.assign(new Error("EPERM: lingerx.cmd locked"), {
                code: "EPERM",
              });
            }
            if (
              unreadLingerCommitted &&
              dstStr.endsWith("linger.cmd") &&
              srcStr.includes(".linger-bak-")
            ) {
              throw Object.assign(new Error("EPERM: rollback locked"), {
                code: "EPERM",
              });
            }
            renameSync(src, dst);
          },
          unlinkSync: (target) => {
            if (
              unreadLingerCommitted &&
              String(target).endsWith("linger.cmd")
            ) {
              throw Object.assign(new Error("EPERM: unlink locked"), {
                code: "EPERM",
              });
            }
            unlinkSync(target);
          },
        },
      }),
    ).toThrow(/rollback failed/);
    expect(
      existsSync(path.join(unreadEnv.binDir, ".linger-cli-launch.cjs")),
    ).toBe(true);

    // P1 live-status recomputation on LocalVaultsBridge.installCli() failure:
    // installed must NEVER return stale `true` when failure leaves CLI broken!
    if (process.platform === "win32") {
      const bridgeWork = makeTempDir("linger-r4-bridge-win-");
      const localAppData = path.join(bridgeWork, "AppData");
      const bundledNodeDir = path.join(
        localAppData,
        "Programs",
        "LingerX",
        "resources",
        "runtime",
        "bin",
      );
      const bundledDaemonDir = path.join(
        localAppData,
        "Programs",
        "LingerX",
        "resources",
        "computer",
      );
      mkdirSync(bundledNodeDir, { recursive: true });
      mkdirSync(bundledDaemonDir, { recursive: true });
      writeFileSync(path.join(bundledNodeDir, "node.exe"), "MZ", "ascii");
      const directDaemon = path.join(
        bundledDaemonDir,
        "linger-computer-daemon.exe",
      );
      writeFileSync(directDaemon, "MZ", "ascii");
      const cjkDaemonDir = path.join(bridgeWork, "dev_\u6d4b\u8bd5");
      mkdirSync(cjkDaemonDir, { recursive: true });
      const cjkDaemon = path.join(cjkDaemonDir, "linger-computer-daemon.exe");
      writeFileSync(cjkDaemon, "MZ", "ascii");

      let currentDaemon = directDaemon;
      let injectLockedRollback = false;
      let winLingerCommitted = false;
      const winBridge = new LocalVaultsBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        pickDirectory: async () => undefined,
        openObsidianUri: async () => {},
        showItemInFolder: () => {},
        resolveDaemonExecutable: () => currentDaemon,
        env: { LOCALAPPDATA: localAppData, PATH: "" },
        homeDir: bridgeWork,
        windowsCliFsOps: {
          renameSync: (src, dst) => {
            if (injectLockedRollback) {
              const srcStr = String(src);
              const dstStr = String(dst);
              if (
                dstStr.endsWith("linger.cmd") &&
                srcStr.includes(".linger-tmp-")
              ) {
                renameSync(src, dst);
                winLingerCommitted = true;
                return;
              }
              if (
                dstStr.endsWith("lingerx.cmd") &&
                srcStr.includes(".linger-tmp-")
              ) {
                throw Object.assign(new Error("EPERM: lingerx.cmd locked"), {
                  code: "EPERM",
                });
              }
              if (
                winLingerCommitted &&
                dstStr.endsWith("linger.cmd") &&
                srcStr.includes(".linger-bak-")
              ) {
                throw Object.assign(new Error("EPERM: linger.cmd locked"), {
                  code: "EPERM",
                });
              }
            }
            renameSync(src, dst);
          },
          unlinkSync: (target) => {
            if (
              injectLockedRollback &&
              winLingerCommitted &&
              String(target).endsWith("linger.cmd")
            ) {
              throw Object.assign(new Error("EPERM: linger.cmd locked"), {
                code: "EPERM",
              });
            }
            unlinkSync(target);
          },
        },
      });
      const firstInstall = await winBridge.installCli();
      expect(firstInstall.ok).toBe(true);
      expect(firstInstall.installed).toBe(true);

      currentDaemon = cjkDaemon;
      injectLockedRollback = true;
      const failedUpgrade = await winBridge.installCli();
      const freshStatus = await winBridge.getCliStatus();
      expect(failedUpgrade.ok).toBe(false);
      expect(failedUpgrade.installed).toBe(false);
      expect(failedUpgrade.installed).toBe(freshStatus.installed);
      expect(
        existsSync(path.join(firstInstall.targetDir, ".linger-cli-launch.cjs")),
      ).toBe(true);
    } else {
      const posixHome = makeTempDir("linger-r4-bridge-posix-");
      const posixBin = path.join(posixHome, ".local", "bin");
      const posixDaemon = path.join(posixHome, "linger-computer-daemon");
      writeFileSync(posixDaemon, "#!/bin/sh\n", { mode: 0o755 });
      let corruptOnNextEnv = false;
      const posixBridge = new LocalVaultsBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        pickDirectory: async () => undefined,
        openObsidianUri: async () => {},
        showItemInFolder: () => {},
        resolveDaemonExecutable: () => posixDaemon,
        resolveEnv: () => {
          if (corruptOnNextEnv) {
            corruptOnNextEnv = false;
            const lingerxPath = path.join(posixBin, "lingerx");
            unlinkSync(lingerxPath);
            mkdirSync(lingerxPath);
            writeFileSync(path.join(lingerxPath, "blocker"), "x");
          }
          return { PATH: posixBin };
        },
        homeDir: posixHome,
      });
      const first = await posixBridge.installCli();
      expect(first.ok).toBe(true);
      expect(first.installed).toBe(true);

      // Simulate status.installed === true at entry, then failure leaving CLI broken:
      corruptOnNextEnv = true;
      const failed = await posixBridge.installCli();
      const fresh = await posixBridge.getCliStatus();
      expect(failed.ok).toBe(false);
      expect(failed.installed).toBe(false);
      expect(failed.installed).toBe(fresh.installed);
    }

    // 2. P2-1: Round-trip (install -> installed: true -> reinstall -> installed: true)
    //    for same-dir %~dp0linger-computer-daemon.exe, same-dir %~dp0node.exe, and
    //    custom LINGER_COMPUTER_DAEMON basenames (ASCII and non-ASCII).
    const sameDirEnv = makeWinFixture("linger-r4-p2-1-samedir-");
    writeFileSync(
      path.join(sameDirEnv.binDir, "linger-computer-daemon.exe"),
      "MZ",
      "ascii",
    );
    const sameDirDaemon = `${winTargetDir}\\linger-computer-daemon.exe`;
    const sameDirPlan = installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: sameDirEnv.binDir,
      daemonPath: sameDirDaemon,
    });
    expect(sameDirPlan).toEqual({
      kind: "direct",
      cmdContent:
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0linger-computer-daemon.exe" cli %*\r\n',
    });
    const sameDirStatus = {
      targetDir: winTargetDir,
      fsTargetDir: sameDirEnv.binDir,
      lingerPath: path.join(sameDirEnv.binDir, "linger.cmd"),
      lingerxPath: path.join(sameDirEnv.binDir, "lingerx.cmd"),
      rawPath: "",
    };
    expect(isWindowsCliInstalled(sameDirStatus)).toBe(true);
    // Reinstall must recognize same-dir wrapper as owned:
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: sameDirEnv.binDir,
        daemonPath: sameDirDaemon,
      }),
    ).not.toThrow();
    expect(isWindowsCliInstalled(sameDirStatus)).toBe(true);

    // Same-dir %~dp0node.exe in Tier 3 explicit mode:
    writeFileSync(path.join(sameDirEnv.binDir, "node.exe"), "MZ", "ascii");
    const sameDirNodePlan = installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: sameDirEnv.binDir,
      daemonPath: "D:\\\u6d4b\u8bd5\\custom-daemon.exe",
      nodePath: `${winTargetDir}\\node.exe`,
    });
    expect(sameDirNodePlan.kind).toBe("node-launcher");
    expect(sameDirNodePlan.cmdContent).toContain(
      'set "LINGER_NODE=%~dp0node.exe"',
    );
    expect(isWindowsCliInstalled(sameDirStatus)).toBe(true);
    // Reinstall must recognize %~dp0node.exe wrapper as owned:
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: sameDirEnv.binDir,
        daemonPath: "D:\\\u6d4b\u8bd5\\custom-daemon.exe",
        nodePath: `${winTargetDir}\\node.exe`,
      }),
    ).not.toThrow();
    expect(isWindowsCliInstalled(sameDirStatus)).toBe(true);

    // Custom ASCII LINGER_COMPUTER_DAEMON=D:\dev\custom-daemon.exe emits exact
    // 4-line marker wrapper (`:: lingerx-cli-wrapper:v1`) and round-trips cleanly:
    const customEnv = makeWinFixture("linger-r4-p2-1-custom-");
    const customStatus = {
      targetDir: winTargetDir,
      fsTargetDir: customEnv.binDir,
      lingerPath: path.join(customEnv.binDir, "linger.cmd"),
      lingerxPath: path.join(customEnv.binDir, "lingerx.cmd"),
      rawPath: "",
    };
    const customAsciiPlan = installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: customEnv.binDir,
      daemonPath: "D:\\dev\\custom-daemon.exe",
    });
    expect(customAsciiPlan).toEqual({
      kind: "direct",
      cmdContent: [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        ":: lingerx-cli-wrapper:v1",
        '"D:\\dev\\custom-daemon.exe" cli %*',
        "",
      ].join("\r\n"),
    });
    expect(isWindowsCliInstalled(customStatus)).toBe(true);
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: customEnv.binDir,
        daemonPath: "D:\\dev\\custom-daemon.exe",
      }),
    ).not.toThrow();
    expect(isWindowsCliInstalled(customStatus)).toBe(true);

    // Custom same-dir basename also round-trips cleanly:
    writeFileSync(
      path.join(customEnv.binDir, "custom-daemon.exe"),
      "MZ",
      "ascii",
    );
    const customSameDirPlan = installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: customEnv.binDir,
      daemonPath: `${winTargetDir}\\custom-daemon.exe`,
    });
    expect(customSameDirPlan.cmdContent).toContain(":: lingerx-cli-wrapper:v1");
    expect(customSameDirPlan.cmdContent).toContain(
      '"%~dp0custom-daemon.exe" cli %*',
    );
    expect(isWindowsCliInstalled(customStatus)).toBe(true);

    // 3. P2-2: Bundled node.exe being a directory must NOT satisfy preflight or
    //    status, and when PATH has a real node.exe the generated .cmd guards with
    //    trailing-backslash `if not exist "...\"` so Win11 26200+ cmd.exe skips the directory.
    const dirNodeEnv = makeWinFixture("linger-r4-p2-2-nodedir-");
    unlinkSync(dirNodeEnv.bundledNode);
    mkdirSync(dirNodeEnv.bundledNode); // bundled node.exe is now a DIRECTORY!
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: dirNodeEnv.binDir,
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        rawPath: "",
      }),
    ).toThrow(/node\.exe/);

    const pathNodeBin = path.join(dirNodeEnv.root, "path-node");
    mkdirSync(pathNodeBin, { recursive: true });
    const pathNodeExe = path.join(pathNodeBin, "node.exe");
    writeFileSync(pathNodeExe, "MZ", "ascii");

    const dirNodePlan = installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: dirNodeEnv.binDir,
      daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
      rawPath: pathNodeBin,
    });
    expect(dirNodePlan.cmdContent).toContain(
      'if exist "%~dp0..\\resources\\runtime\\bin\\node.exe" if not exist "%~dp0..\\resources\\runtime\\bin\\node.exe\\" set "LINGER_NODE=%~dp0..\\resources\\runtime\\bin\\node.exe"',
    );
    const dirNodeStatus = {
      targetDir: winTargetDir,
      fsTargetDir: dirNodeEnv.binDir,
      lingerPath: path.join(dirNodeEnv.binDir, "linger.cmd"),
      lingerxPath: path.join(dirNodeEnv.binDir, "lingerx.cmd"),
      rawPath: pathNodeBin,
    };
    expect(isWindowsCliInstalled(dirNodeStatus)).toBe(true);
    // Removing PATH node.exe flips installed -> false even though bundled node.exe dir exists!
    unlinkSync(pathNodeExe);
    expect(isWindowsCliInstalled(dirNodeStatus)).toBe(false);
    // Legacy unguarded or \NUL 5-line wrappers are owned for upgrade yet report
    // installed: false so they get upgraded to the Win11 trailing-backslash guard.
    for (const legacyLine3 of [
      'if exist "%~dp0..\\resources\\runtime\\bin\\node.exe" set "LINGER_NODE=%~dp0..\\resources\\runtime\\bin\\node.exe"',
      'if exist "%~dp0..\\resources\\runtime\\bin\\node.exe" if not exist "%~dp0..\\resources\\runtime\\bin\\node.exe\\NUL" set "LINGER_NODE=%~dp0..\\resources\\runtime\\bin\\node.exe"',
    ]) {
      const legacy5Line = [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        'set "LINGER_NODE=node.exe"',
        legacyLine3,
        '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
        "",
      ].join("\r\n");
      writeFileSync(pathNodeExe, "MZ", "ascii");
      writeFileSync(dirNodeStatus.lingerPath, legacy5Line, "ascii");
      writeFileSync(dirNodeStatus.lingerxPath, legacy5Line, "ascii");
      expect(parseOwnedWindowsCliWrapper(legacy5Line)?.version).toBe("legacy");
      expect(isWindowsCliInstalled(dirNodeStatus)).toBe(false);
      expect(() =>
        installWindowsCliWrappers({
          targetDir: winTargetDir,
          fsTargetDir: dirNodeEnv.binDir,
          daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
          rawPath: pathNodeBin,
        }),
      ).not.toThrow();
      expect(isWindowsCliInstalled(dirNodeStatus)).toBe(true);
    }

    // 4. P2-3: Temp/backup unlink EACCES must be surfaced (never silently swallowed)
    //    alongside the primary error and exact surviving file path.
    // 4a. closeSync EIO + temp unlink EACCES:
    const eioEaccesEnv = makeWinFixture("linger-r4-p2-3-eio-");
    let capturedEioErr = "";
    try {
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: eioEaccesEnv.binDir,
        daemonPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
        fsOps: {
          closeSync: (fd) => {
            closeSync(fd);
            throw Object.assign(new Error("EIO: i/o error on close"), {
              code: "EIO",
            });
          },
          unlinkSync: (target) => {
            if (String(target).includes(".linger-tmp-")) {
              throw Object.assign(new Error("permission denied"), {
                code: "EACCES",
              });
            }
            unlinkSync(target);
          },
        },
      });
    } catch (err) {
      capturedEioErr = err instanceof Error ? err.message : String(err);
    }
    const survivingEioTemps = readdirSync(eioEaccesEnv.binDir).filter((name) =>
      name.includes(".linger-tmp-"),
    );
    expect(survivingEioTemps).toHaveLength(1);
    const survivingEioTempPath = path.join(
      eioEaccesEnv.binDir,
      survivingEioTemps[0]!,
    );
    expect(capturedEioErr).toContain("EIO");
    expect(capturedEioErr).toContain("EACCES");
    expect(capturedEioErr).toContain(survivingEioTempPath);

    // 4b. Commit ENOSPC + temp unlink EACCES:
    const enospcEaccesEnv = makeWinFixture("linger-r4-p2-3-enospc-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: enospcEaccesEnv.binDir,
      daemonPath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    let capturedEnospcErr = "";
    try {
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: enospcEaccesEnv.binDir,
        daemonPath: "\\\\server\\\u5171\u4eab\\linger-computer-daemon.exe",
        fsOps: {
          renameSync: (src, dst) => {
            if (
              String(dst).endsWith("lingerx.cmd") &&
              String(src).includes(".linger-tmp-")
            ) {
              throw Object.assign(new Error("no space left on device"), {
                code: "ENOSPC",
              });
            }
            renameSync(src, dst);
          },
          unlinkSync: (target) => {
            if (String(target).includes(".linger-tmp-")) {
              throw Object.assign(new Error("permission denied"), {
                code: "EACCES",
              });
            }
            unlinkSync(target);
          },
        },
      });
    } catch (err) {
      capturedEnospcErr = err instanceof Error ? err.message : String(err);
    }
    const survivingEnospcTemps = readdirSync(enospcEaccesEnv.binDir).filter(
      (name) => name.includes(".linger-tmp-"),
    );
    expect(survivingEnospcTemps).toHaveLength(1);
    const survivingEnospcTempPath = path.join(
      enospcEaccesEnv.binDir,
      survivingEnospcTemps[0]!,
    );
    expect(capturedEnospcErr).toContain("ENOSPC");
    expect(capturedEnospcErr).toContain("EACCES");
    expect(capturedEnospcErr).toContain(survivingEnospcTempPath);

    // 4c. Post-commit backup unlink EACCES must surface surviving backup path + EACCES:
    const bakEaccesEnv = makeWinFixture("linger-r4-p2-3-bak-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: bakEaccesEnv.binDir,
      daemonPath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    let capturedBakErr = "";
    try {
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: bakEaccesEnv.binDir,
        daemonPath:
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
        fsOps: {
          unlinkSync: (target) => {
            if (String(target).includes(".linger-bak-")) {
              throw Object.assign(new Error("permission denied"), {
                code: "EACCES",
              });
            }
            unlinkSync(target);
          },
        },
      });
    } catch (err) {
      capturedBakErr = err instanceof Error ? err.message : String(err);
    }
    const survivingBaks = readdirSync(bakEaccesEnv.binDir).filter((name) =>
      name.includes(".linger-bak-"),
    );
    expect(survivingBaks.length).toBeGreaterThanOrEqual(1);
    expect(capturedBakErr).toContain("EACCES");
    expect(capturedBakErr).toContain(
      path.join(bakEaccesEnv.binDir, survivingBaks[0]!),
    );

    // 5. Round 5 P1: Tier 3 -> Tier 3 has-backup rollback when Alias 2 hits EPERM
    //    on commit AND Alias 1 is locked on rollback must KEEP the live new
    //    .linger-cli-launch.cjs AND preserve its old backup (never overwrite/wipe!).
    const t3ToT3Env = makeWinFixture("linger-r5-p1-hasbak-");
    const oldTier3Daemon =
      "\\\\server\\\u5171\u4eab\\old\\linger-computer-daemon.exe";
    const newTier3Daemon =
      "\\\\server\\\u5171\u4eab\\new\\linger-computer-daemon.exe";
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: t3ToT3Env.binDir,
      daemonPath: oldTier3Daemon,
    });
    const oldLauncherContent = readFileSync(
      path.join(t3ToT3Env.binDir, ".linger-cli-launch.cjs"),
      "utf8",
    );
    expect(parseOwnedWindowsLauncher(oldLauncherContent)?.target).toBe(
      oldTier3Daemon,
    );

    let t3LingerCommitted = false;
    let t3RollbackErr = "";
    try {
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: t3ToT3Env.binDir,
        daemonPath: newTier3Daemon,
        fsOps: {
          renameSync: (src, dst) => {
            const srcStr = String(src);
            const dstStr = String(dst);
            if (
              dstStr.endsWith("linger.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              renameSync(src, dst);
              t3LingerCommitted = true;
              return;
            }
            if (
              dstStr.endsWith("lingerx.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              throw Object.assign(new Error("EPERM: lingerx.cmd locked"), {
                code: "EPERM",
              });
            }
            if (
              t3LingerCommitted &&
              dstStr.endsWith("linger.cmd") &&
              srcStr.includes(".linger-bak-")
            ) {
              throw Object.assign(
                new Error("EPERM: linger.cmd locked on rollback"),
                { code: "EPERM" },
              );
            }
            if (
              t3LingerCommitted &&
              srcStr.endsWith("linger.cmd") &&
              dstStr.includes(".linger-displaced-")
            ) {
              throw Object.assign(
                new Error("EPERM: linger.cmd locked on displace"),
                { code: "EPERM" },
              );
            }
            renameSync(src, dst);
          },
        },
      });
    } catch (err) {
      t3RollbackErr = err instanceof Error ? err.message : String(err);
    }
    const launcherAfterHasBakRollback = readFileSync(
      path.join(t3ToT3Env.binDir, ".linger-cli-launch.cjs"),
      "utf8",
    );
    expect(parseOwnedWindowsLauncher(launcherAfterHasBakRollback)?.target).toBe(
      newTier3Daemon,
    );
    const launcherBackups = readdirSync(t3ToT3Env.binDir).filter((name) =>
      name.startsWith(".linger-cli-launch.cjs.linger-bak-"),
    );
    expect(launcherBackups).toHaveLength(1);
    expect(
      readFileSync(path.join(t3ToT3Env.binDir, launcherBackups[0]!), "utf8"),
    ).toBe(oldLauncherContent);
    expect(t3RollbackErr).toContain(".linger-cli-launch.cjs");
    expect(t3RollbackErr).toContain(launcherBackups[0]!);

    // 5a-2. Round 6 P1: Old Tier 3 -> New Tier 3 where EVERY renameSync(..., lingerx.cmd)
    //       throws EPERM (both staged commit AND backup restore fail, leaving lingerx.cmd ENOENT)
    //       must ALSO set aliasRollbackFailed and preserve BOTH live new .cjs AND old backup!
    const t3Alias2RestoreFailEnv = makeWinFixture("linger-r6-p1-alias2-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: t3Alias2RestoreFailEnv.binDir,
      daemonPath: oldTier3Daemon,
    });
    const oldAlias2Launcher = readFileSync(
      path.join(t3Alias2RestoreFailEnv.binDir, ".linger-cli-launch.cjs"),
      "utf8",
    );
    let alias2RestoreErr = "";
    try {
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: t3Alias2RestoreFailEnv.binDir,
        daemonPath: newTier3Daemon,
        fsOps: {
          renameSync: (src, dst) => {
            if (String(dst).endsWith("lingerx.cmd")) {
              throw Object.assign(new Error("EPERM: lingerx.cmd denied"), {
                code: "EPERM",
              });
            }
            renameSync(src, dst);
          },
        },
      });
    } catch (err) {
      alias2RestoreErr = err instanceof Error ? err.message : String(err);
    }
    expect(
      parseOwnedWindowsLauncher(
        readFileSync(
          path.join(t3Alias2RestoreFailEnv.binDir, ".linger-cli-launch.cjs"),
          "utf8",
        ),
      )?.target,
    ).toBe(newTier3Daemon);
    const alias2LauncherBackups = readdirSync(
      t3Alias2RestoreFailEnv.binDir,
    ).filter((name) => name.startsWith(".linger-cli-launch.cjs.linger-bak-"));
    expect(alias2LauncherBackups).toHaveLength(1);
    expect(
      readFileSync(
        path.join(t3Alias2RestoreFailEnv.binDir, alias2LauncherBackups[0]!),
        "utf8",
      ),
    ).toBe(oldAlias2Launcher);
    expect(alias2RestoreErr).toContain("restore lingerx.cmd");
    expect(alias2RestoreErr).toContain(".linger-cli-launch.cjs");
    expect(alias2RestoreErr).toContain(alias2LauncherBackups[0]!);

    // 5b. Non-destructive displace-and-restore when all aliases roll back cleanly:
    //     direct renameSync throws EEXIST (non-overwriting FS), displace succeeds,
    //     and if restoring backup then throws EIO, displaced live .cjs is put right back!
    const nonDestructiveEnv = makeWinFixture("linger-r5-p1-nondest-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: nonDestructiveEnv.binDir,
      daemonPath: oldTier3Daemon,
    });
    let launcherRestoreAttempts = 0;
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: nonDestructiveEnv.binDir,
        daemonPath: newTier3Daemon,
        fsOps: {
          renameSync: (src, dst) => {
            const srcStr = String(src);
            const dstStr = String(dst);
            if (
              dstStr.endsWith("lingerx.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              throw Object.assign(new Error("EPERM: lingerx.cmd locked"), {
                code: "EPERM",
              });
            }
            if (
              srcStr.includes(".linger-cli-launch.cjs.linger-bak-") &&
              dstStr.endsWith(".linger-cli-launch.cjs")
            ) {
              launcherRestoreAttempts += 1;
              if (launcherRestoreAttempts === 1) {
                throw Object.assign(new Error("EEXIST: target exists"), {
                  code: "EEXIST",
                });
              }
              throw Object.assign(new Error("EIO: backup restore failed"), {
                code: "EIO",
              });
            }
            renameSync(src, dst);
          },
        },
      }),
    ).toThrow(/rollback failed.*restore \.linger-cli-launch\.cjs.*EIO/);
    // Neither live .cjs nor backup was wiped!
    expect(
      parseOwnedWindowsLauncher(
        readFileSync(
          path.join(nonDestructiveEnv.binDir, ".linger-cli-launch.cjs"),
          "utf8",
        ),
      )?.target,
    ).toBe(newTier3Daemon);
    expect(
      readdirSync(nonDestructiveEnv.binDir).filter((name) =>
        name.startsWith(".linger-cli-launch.cjs.linger-bak-"),
      ),
    ).toHaveLength(1);
    expect(
      readdirSync(nonDestructiveEnv.binDir).filter((name) =>
        name.includes(".linger-displaced-"),
      ),
    ).toEqual([]);

    // 5c. Non-destructive displace-and-restore succeeds cleanly on EEXIST FS:
    const eexistRestoreEnv = makeWinFixture("linger-r5-p1-eexist-ok-");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: eexistRestoreEnv.binDir,
      daemonPath: oldTier3Daemon,
    });
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: eexistRestoreEnv.binDir,
        daemonPath: newTier3Daemon,
        fsOps: {
          renameSync: (src, dst) => {
            const srcStr = String(src);
            const dstStr = String(dst);
            if (
              dstStr.endsWith("lingerx.cmd") &&
              srcStr.includes(".linger-tmp-")
            ) {
              throw Object.assign(new Error("EPERM: lingerx.cmd locked"), {
                code: "EPERM",
              });
            }
            if (
              srcStr.includes(".linger-cli-launch.cjs.linger-bak-") &&
              dstStr.endsWith(".linger-cli-launch.cjs") &&
              existsSync(dstStr)
            ) {
              throw Object.assign(new Error("EEXIST: target exists"), {
                code: "EEXIST",
              });
            }
            renameSync(src, dst);
          },
        },
      }),
    ).toThrow(/EPERM/);
    expect(
      parseOwnedWindowsLauncher(
        readFileSync(
          path.join(eexistRestoreEnv.binDir, ".linger-cli-launch.cjs"),
          "utf8",
        ),
      )?.target,
    ).toBe(oldTier3Daemon);
    expect(
      readdirSync(eexistRestoreEnv.binDir).filter(
        (name) =>
          name.includes(".linger-bak-") ||
          name.includes(".linger-displaced-") ||
          name.includes(".linger-tmp-"),
      ),
    ).toEqual([]);

    // 6. Round 5 P2: Strict node.exe basename validation rejects existing notes.txt
    //    WITHOUT touching pre-existing valid aliases!
    const notesNodeEnv = makeWinFixture("linger-r5-p2-notes-");
    writeFileSync(path.join(notesNodeEnv.binDir, "notes.txt"), "hello", "utf8");
    installWindowsCliWrappers({
      targetDir: winTargetDir,
      fsTargetDir: notesNodeEnv.binDir,
      daemonPath:
        "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    });
    const priorLingerForNotes = readFileSync(
      path.join(notesNodeEnv.binDir, "linger.cmd"),
      "utf8",
    );
    const priorLingerxForNotes = readFileSync(
      path.join(notesNodeEnv.binDir, "lingerx.cmd"),
      "utf8",
    );
    expect(() =>
      installWindowsCliWrappers({
        targetDir: winTargetDir,
        fsTargetDir: notesNodeEnv.binDir,
        daemonPath: "D:\\\u6d4b\u8bd5\\linger-computer-daemon.exe",
        nodePath: `${winTargetDir}\\notes.txt`,
      }),
    ).toThrow(/non-node\.exe/);
    expect(
      readFileSync(path.join(notesNodeEnv.binDir, "linger.cmd"), "utf8"),
    ).toBe(priorLingerForNotes);
    expect(
      readFileSync(path.join(notesNodeEnv.binDir, "lingerx.cmd"), "utf8"),
    ).toBe(priorLingerxForNotes);
    expect(
      existsSync(path.join(notesNodeEnv.binDir, ".linger-cli-launch.cjs")),
    ).toBe(false);
    // And isWindowsCliInstalled must return false if a wrapper points LINGER_NODE at notes.txt:
    const badNotesCmd = [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      'set "LINGER_NODE=%~dp0notes.txt"',
      '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
      "",
    ].join("\r\n");
    writeFileSync(
      path.join(notesNodeEnv.binDir, "linger.cmd"),
      badNotesCmd,
      "ascii",
    );
    writeFileSync(
      path.join(notesNodeEnv.binDir, "lingerx.cmd"),
      badNotesCmd,
      "ascii",
    );
    expect(
      isWindowsCliInstalled({
        targetDir: winTargetDir,
        fsTargetDir: notesNodeEnv.binDir,
        lingerPath: path.join(notesNodeEnv.binDir, "linger.cmd"),
        lingerxPath: path.join(notesNodeEnv.binDir, "lingerx.cmd"),
        rawPath: "",
      }),
    ).toBe(false);

    // 7. Round 8 P2: Zero statSync/lstatSync probes on Win32 device namespace paths
    //    across getCliStatus, installCli, and isWindowsCliInstalled (including when
    //    an existing direct wrapper points to a Volume GUID or a launcher targets \\.\NUL).
    const devProbeEnv = makeWinFixture("linger-r8-p2-devprobe-");
    const volumeGuidDaemon =
      "\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\LingerX\\linger-computer-daemon.exe";
    const nulDeviceDaemon = "\\\\.\\NUL";
    const probedStatPaths: string[] = [];
    const probedLstatPaths: string[] = [];
    const spyFsOps = {
      statSync: (filePath: string) => {
        probedStatPaths.push(filePath);
        return statSync(filePath);
      },
      lstatSync: (filePath: string) => {
        probedLstatPaths.push(filePath);
        return lstatSync(filePath);
      },
    };

    // 7a. Existing direct wrapper pointing to Volume GUID -> installed: false with 0 statSync probes!
    const volumeGuidWrapper = [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      `"${volumeGuidDaemon}" cli %*`,
      "",
    ].join("\r\n");
    writeFileSync(
      path.join(devProbeEnv.binDir, "linger.cmd"),
      volumeGuidWrapper,
      "ascii",
    );
    writeFileSync(
      path.join(devProbeEnv.binDir, "lingerx.cmd"),
      volumeGuidWrapper,
      "ascii",
    );
    for (const targetDirCandidate of [winTargetDir, devProbeEnv.binDir]) {
      probedStatPaths.length = 0;
      expect(
        isWindowsCliInstalled({
          targetDir: targetDirCandidate,
          fsTargetDir: devProbeEnv.binDir,
          lingerPath: path.join(devProbeEnv.binDir, "linger.cmd"),
          lingerxPath: path.join(devProbeEnv.binDir, "lingerx.cmd"),
          rawPath: "",
          fsOps: spyFsOps,
        }),
      ).toBe(false);
      expect(probedStatPaths).toEqual([]);
    }

    // 7b. Existing Tier 3 wrapper + launcher targeting \\.\NUL -> installed: false with 0 statSync probes!
    const tier3Cmd = [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      'set "LINGER_NODE=node.exe"',
      'if exist "%~dp0..\\resources\\runtime\\bin\\node.exe" if not exist "%~dp0..\\resources\\runtime\\bin\\node.exe\\" set "LINGER_NODE=%~dp0..\\resources\\runtime\\bin\\node.exe"',
      '"%LINGER_NODE%" "%~dp0.linger-cli-launch.cjs" %*',
      "",
    ].join("\r\n");
    const nulLauncher = [
      "// lingerx-cli-launcher:v1",
      '"use strict";',
      'const { spawnSync } = require("node:child_process");',
      `const target = ${JSON.stringify(nulDeviceDaemon)};`,
      'const result = spawnSync(target, ["cli", ...process.argv.slice(2)], {',
      '  stdio: "inherit",',
      "  windowsHide: false,",
      "});",
      "if (result.error) {",
      "  process.stderr.write(`${result.error.message}\\n`);",
      "  process.exit(1);",
      "}",
      'process.exit(typeof result.status === "number" ? result.status : 1);',
      "",
    ].join("\r\n");
    writeFileSync(
      path.join(devProbeEnv.binDir, "linger.cmd"),
      tier3Cmd,
      "ascii",
    );
    writeFileSync(
      path.join(devProbeEnv.binDir, "lingerx.cmd"),
      tier3Cmd,
      "ascii",
    );
    writeFileSync(
      path.join(devProbeEnv.binDir, ".linger-cli-launch.cjs"),
      nulLauncher,
      "ascii",
    );
    for (const targetDirCandidate of [winTargetDir, devProbeEnv.binDir]) {
      probedStatPaths.length = 0;
      expect(
        isWindowsCliInstalled({
          targetDir: targetDirCandidate,
          fsTargetDir: devProbeEnv.binDir,
          lingerPath: path.join(devProbeEnv.binDir, "linger.cmd"),
          lingerxPath: path.join(devProbeEnv.binDir, "lingerx.cmd"),
          rawPath: "",
          fsOps: spyFsOps,
        }),
      ).toBe(false);
      expect(probedStatPaths).toEqual([]);
    }

    // 7c. LocalVaultsBridge.getCliStatus() & installCli() short-circuit Win32 device
    //     daemon paths with 0 statSync and 0 lstatSync probes even when wrappers exist!
    for (const deviceDaemon of [nulDeviceDaemon, volumeGuidDaemon]) {
      probedStatPaths.length = 0;
      probedLstatPaths.length = 0;
      const devBridge = new LocalVaultsBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        pickDirectory: async () => undefined,
        openObsidianUri: async () => {},
        showItemInFolder: () => {},
        resolveDaemonExecutable: () => deviceDaemon,
        platform: "win32",
        env: { LOCALAPPDATA: devProbeEnv.root, PATH: "" },
        homeDir: devProbeEnv.root,
        windowsCliFsOps: spyFsOps,
      });
      const statusRes = await devBridge.getCliStatus();
      expect(statusRes.supported, deviceDaemon).toBe(false);
      expect(statusRes.installed, deviceDaemon).toBe(false);
      const installRes = await devBridge.installCli();
      expect(installRes.ok, deviceDaemon).toBe(false);
      expect(installRes.supported, deviceDaemon).toBe(false);
      expect(installRes.installed, deviceDaemon).toBe(false);
      expect(installRes.code, deviceDaemon).toBe("CLI_INSTALL_FAILED");
      expect(probedStatPaths, deviceDaemon).toEqual([]);
      expect(probedLstatPaths, deviceDaemon).toEqual([]);
    }
  });

  it.runIf(process.platform === "win32")(
    "executes real Windows cmd.exe Tier 3 wrappers from installCli with bundled Node, PATH Node, and explicit Node (direct & call exit codes 0, 2, 6 under chcp 65001 and chcp 936) (#3031)",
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

      const nodeDir = path.dirname(process.execPath);
      const pathWithoutNode = currentPath
        .split(";")
        .filter(
          (entry) =>
            entry.trim().toLowerCase() !== nodeDir.trim().toLowerCase(),
        )
        .join(";");

      // All 4 Tier 3 runtime resolution paths on real Windows 11 cmd.exe:
      // A: Bundled node.exe at ..\resources\runtime\bin\node.exe (uninjected, NOT on PATH)
      // B: PATH node.exe (uninjected, NO bundled node.exe)
      // C: Bundled node.exe is a DIRECTORY -> `if not exist "...\"` skips dir & uses PATH node.exe
      // D: Explicit nodeExecutable (4-line LINGER_NODE template)
      const scenarios = [
        {
          label: "tier3-bundled-node",
          daemonDir: path.join(work, "dev_\u6d4b\u8bd5_bundled"),
          daemonFile: "linger-computer-daemon.exe",
          stageBundledNode: "file",
          injectNode: false,
          includeNodeOnPath: false,
        },
        {
          label: "tier3-path-node",
          daemonDir: path.join(work, "dev_\u6d4b\u8bd5_path"),
          daemonFile: "linger-\u6d4b\u8bd5-path-daemon.exe",
          stageBundledNode: "none",
          injectNode: false,
          includeNodeOnPath: true,
        },
        {
          label: "tier3-bundled-dir-fallback-path-node",
          daemonDir: path.join(work, "dev_\u6d4b\u8bd5_nodedir"),
          daemonFile: "linger-computer-daemon.exe",
          stageBundledNode: "dir",
          injectNode: false,
          includeNodeOnPath: true,
        },
        {
          label: "tier3-explicit-node",
          daemonDir: path.join(work, "dev_\u6d4b\u8bd5_explicit"),
          daemonFile: "linger-\u6d4b\u8bd5-explicit-daemon.exe",
          stageBundledNode: "none",
          injectNode: true,
          includeNodeOnPath: false,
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

      for (const scenario of scenarios) {
        const localAppData = path.join(work, `appdata_${scenario.label}`);
        mkdirSync(scenario.daemonDir, { recursive: true });
        const daemonExe = path.join(scenario.daemonDir, scenario.daemonFile);
        copyFileSync(process.execPath, daemonExe);

        if (scenario.stageBundledNode !== "none") {
          const bundledNodeDir = path.join(
            localAppData,
            "Programs",
            "LingerX",
            "resources",
            "runtime",
            "bin",
          );
          mkdirSync(bundledNodeDir, { recursive: true });
          const bundledNodePath = path.join(bundledNodeDir, "node.exe");
          if (scenario.stageBundledNode === "file") {
            copyFileSync(process.execPath, bundledNodePath);
          } else {
            mkdirSync(bundledNodePath, { recursive: true });
          }
        }

        const basePath = scenario.includeNodeOnPath
          ? `${nodeDir};${pathWithoutNode}`
          : pathWithoutNode;

        const bridge = new LocalVaultsBridge({
          requestDaemon: async () => ({ status: 200, body: {} }),
          pickDirectory: async () => undefined,
          openObsidianUri: async () => {},
          showItemInFolder: () => {},
          resolveDaemonExecutable: () => daemonExe,
          ...(scenario.injectNode ? { nodeExecutable: process.execPath } : {}),
          env: { LOCALAPPDATA: localAppData, PATH: basePath },
          homeDir: work,
        });

        const installed = await bridge.installCli();
        expect(installed.ok, scenario.label).toBe(true);
        expect(installed.installed, scenario.label).toBe(true);
        const lingerCmdRaw = readFileSync(installed.lingerPath, "utf8");
        expect(/^[\r\n\x20-\x7e]+$/.test(lingerCmdRaw), scenario.label).toBe(
          true,
        );
        const launcherPath = path.join(
          installed.targetDir,
          ".linger-cli-launch.cjs",
        );
        expect(existsSync(launcherPath), scenario.label).toBe(true);
        expect(
          /^[\r\n\x20-\x7e]+$/.test(readFileSync(launcherPath, "utf8")),
          `${scenario.label} .cjs must be pure ASCII`,
        ).toBe(true);

        const env = mergeEnv({
          HIJACK_VAR: "PWNED",
          LINGER_TEST_PROBE_OUT: probeOut,
          PATH: `${installed.targetDir};${basePath}`,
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

        // 1. Direct cmd /c exit codes 0, 2, 6 (even with shadowed ERRORLEVEL env var).
        for (const expectedCode of [0, 2, 6] as const) {
          rmSync(probeOut, { force: true });
          const res = runCmdLine(
            `linger --exit-code ${expectedCode}`,
            mergeEnv({
              ERRORLEVEL: expectedCode === 0 ? "99" : "0",
              HIJACK_VAR: "PWNED",
              LINGER_TEST_PROBE_OUT: probeOut,
              PATH: `${installed.targetDir};${basePath}`,
              PATHEXT: ".COM;.EXE;.BAT;.CMD",
            }),
            true,
          );
          expect(res.error, scenario.label).toBeUndefined();
          expect(
            res.status,
            `${scenario.label} direct exit ${expectedCode} stderr: ${res.stderr}`,
          ).toBe(expectedCode);
          expect(realpathSync.native(readProbe().execPath).toLowerCase()).toBe(
            realpathSync.native(daemonExe).toLowerCase(),
          );
        }

        // 2. `call linger` / `call lingerx` from parent .bat with EnableDelayedExpansion:
        //    preserves exit codes 0, 2, 6 and caller delayed expansion state.
        const parentCallBat = path.join(
          probeCwd,
          `parent-call-${scenario.label}.bat`,
        );
        writeFileSync(
          parentCallBat,
          [
            "@echo off",
            "setlocal EnableDelayedExpansion",
            'set "CALLER_VAR=PRESERVED"',
            "call linger --exit-code 0",
            'set "RC_ZERO=!ERRORLEVEL!"',
            "call linger --exit-code 2",
            'set "RC_TWO=!ERRORLEVEL!"',
            "call lingerx --exit-code 6",
            'set "RC_SIX=!ERRORLEVEL!"',
            "echo RC_ZERO=!RC_ZERO! RC_TWO=!RC_TWO! RC_SIX=!RC_SIX! CALLER=!CALLER_VAR!",
            "",
          ].join("\r\n"),
          "ascii",
        );
        const callRes = runCmdLine(`"${parentCallBat}"`, env, false);
        expect(callRes.error, scenario.label).toBeUndefined();
        expect(
          callRes.status,
          `${scenario.label} stderr: ${callRes.stderr}`,
        ).toBe(0);
        expect(callRes.stdout, scenario.label).toMatch(
          /RC_ZERO=0 RC_TWO=2 RC_SIX=6 CALLER=PRESERVED/,
        );

        // 3. UTF-8 (chcp 65001) + CJK args.
        runAndCheck(
          `chcp 65001 >nul && linger --version --mode utf8 --title "${cjkArg}"`,
          0,
          ["--version", "--mode", "utf8", "--title", cjkArg],
        );

        // 4. Parenthesized EnableDelayedExpansion caller preserves literal !HIJACK_VAR! and %TEMP%.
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

        // 5. CP936 (when supported) + CJK args.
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
