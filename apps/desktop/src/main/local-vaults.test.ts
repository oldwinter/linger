import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LocalVaultsBridge,
  buildSafeObsidianOpenUri,
  buildWindowsCliCmdWrapper,
  createDaemonControlRequester,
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

  it("installs user-space linger and lingerx CLI symlinks cleanly, handles dangling symlinks, and resolves async bundle daemon + loginShell PATH", async () => {
    const fakeHome = makeTempDir("linger-cli-home-");
    const fakeDaemonV1 = path.join(fakeHome, "linger-computer-daemon-v1");
    const fakeDaemonV2 = path.join(fakeHome, "linger-computer-daemon-v2");
    writeFileSync(fakeDaemonV2, "#!/bin/sh\n", { mode: 0o755 });

    // Pre-create a dangling symlink at ~/.local/bin/linger pointing at deleted v1 binary.
    const binDir = path.join(fakeHome, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    if (process.platform !== "win32") {
      symlinkSync(fakeDaemonV1, path.join(binDir, "linger"));
    }

    const bridge = new LocalVaultsBridge({
      requestDaemon: async () => ({ status: 200, body: {} }),
      pickDirectory: async () => undefined,
      openObsidianUri: async () => {},
      showItemInFolder: () => {},
      resolveDaemonExecutable: async () => fakeDaemonV2,
      resolveEnv: async () => ({ PATH: `${binDir}:/usr/bin` }),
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
    if (process.platform !== "win32") {
      expect(readlinkSync(installed.lingerPath)).toBe(fakeDaemonV2);
    }
  });

  it("builds pure-ASCII DisableDelayedExpansion Windows CLI wrappers using %~dp0 when sharing a root and escapes % on fallback (#3031)", () => {
    // Standard install with CJK username, !VAR!, %OS%, and batch metacharacters:
    // relative path cancels the shared prefix into pure 7-bit ASCII matching NSIS.
    const standard = buildWindowsCliCmdWrapper(
      "c:\\Users\\\u6d4b\u8bd5!HIJACK_VAR!100%OS%&(1)\\AppData\\Local\\Programs\\LingerX\\bin",
      "C:\\Users\\\u6d4b\u8bd5!HIJACK_VAR!100%OS%&(1)\\AppData\\Local\\Programs\\LingerX\\resources\\computer\\linger-computer-daemon.exe",
    );
    expect(standard).toBe(
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\resources\\computer\\linger-computer-daemon.exe" cli %*\r\n',
    );

    // Hot-updated daemon under the same user profile with extended-length prefix:
    const hotUpdated = buildWindowsCliCmdWrapper(
      "C:\\Users\\\u6d4b\u8bd5\\AppData\\Local\\Programs\\LingerX\\bin",
      "\\\\?\\C:\\Users\\\u6d4b\u8bd5\\.lingerx\\store\\runtime\\daemon\\abc123\\linger-computer-daemon.exe",
    );
    expect(hotUpdated).toBe(
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%~dp0..\\..\\..\\..\\..\\.lingerx\\store\\runtime\\daemon\\abc123\\linger-computer-daemon.exe" cli %*\r\n',
    );

    // Cross-drive fallback keeps DisableDelayedExpansion and doubles literal "%".
    const crossDrive = buildWindowsCliCmdWrapper(
      "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
      "D:\\Tools\\dir_100%OS%_!HIJACK!\\linger-computer-daemon.exe",
    );
    expect(crossDrive).toBe(
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"D:\\Tools\\dir_100%%OS%%_!HIJACK!\\linger-computer-daemon.exe" cli %*\r\n',
    );

    // Cross-UNC-share fallback must not emit invalid "..\\.." above share root.
    const crossShare = buildWindowsCliCmdWrapper(
      "\\\\server\\share1\\LingerX\\bin",
      "\\\\server\\share2\\LingerX\\linger-computer-daemon.exe",
    );
    expect(crossShare).toBe(
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"\\\\server\\share2\\LingerX\\linger-computer-daemon.exe" cli %*\r\n',
    );

    // Reject control characters and embedded quotes that could inject batch lines.
    for (const badPath of [
      "",
      'C:\\evil" & calc.exe',
      "C:\\evil\r\ncalc.exe",
      "C:\\evil\ncalc.exe",
      "C:\\evil\0daemon.exe",
    ]) {
      expect(() =>
        buildWindowsCliCmdWrapper(
          "C:\\Users\\Alice\\AppData\\Local\\Programs\\LingerX\\bin",
          badPath,
        ),
      ).toThrow();
    }
  });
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
