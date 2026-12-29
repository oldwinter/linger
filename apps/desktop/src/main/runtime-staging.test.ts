import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createCanSurviveShellRestart,
  prepareStagedShellRuntime,
} from "./deferred-upgrade-wiring.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import {
  isPathInsideRoots,
  prestageRuntimeFromUpdateBundle,
  pruneStagedRuntimes,
  stageBundledNodeBinary,
  stageComputerToolsDirectory,
  stageDaemonBinary,
  stageShellRuntimeAssets,
  stageTeamhubCliDirectory,
  stageWindowsRuntimeTools,
} from "./runtime-staging.js";
import {
  resolveIsolatedCliNodePath,
  resolveToolsNodePath,
} from "./v2-runtime-helpers.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createFakeComputerTools(root: string, payload = "pi-v1"): string {
  const dir = path.join(root, "computer-tools");
  mkdirSync(path.join(dir, "bin"), { recursive: true });
  mkdirSync(path.join(dir, "extensions"), { recursive: true });
  const piBin = path.join(dir, "bin", "pi");
  const piExt = path.join(dir, "extensions", "pi-mcp.mjs");
  writeFileSync(piBin, `#!/bin/sh\necho ${payload}\n`, "utf8");
  chmodSync(piBin, 0o755);
  writeFileSync(piExt, `export const v = "${payload}";\n`, "utf8");
  const manifest = {
    schema_version: 1,
    versions: {
      Playwright: "0.0.86",
      Pi: "1.5.2",
      Cua: "0.35.4",
      QuickJS: "3.6.2",
    },
    playwright_entry: "node_modules/@playwright/mcp/cli.js",
    pi_extension: "extensions/pi-mcp.mjs",
    pi_entry: "bin/pi",
    assets: [
      {
        path: "bin/pi",
        size_bytes: Buffer.byteLength(`#!/bin/sh\necho ${payload}\n`),
      },
      {
        path: "extensions/pi-mcp.mjs",
        size_bytes: Buffer.byteLength(`export const v = "${payload}";\n`),
      },
    ],
  };
  writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  return dir;
}

describe("runtime-staging", () => {
  it("stages daemon, computer-tools, and teamhub-cli by content hash and keeps verified markers outside computer-tools", async () => {
    const root = await makeTempDir("linger-stage-");
    const home = path.join(root, "home");
    const appDir = path.join(root, "LingerX.app", "Contents", "Resources");
    mkdirSync(path.join(appDir, "computer"), { recursive: true });
    mkdirSync(path.join(appDir, "teamhub-cli"), { recursive: true });

    const daemonSrc = path.join(appDir, "computer", "linger-computer-daemon");
    writeFileSync(daemonSrc, "#!/bin/sh\necho daemon-v1\n", "utf8");
    chmodSync(daemonSrc, 0o755);

    const toolsSrc = createFakeComputerTools(appDir, "tools-v1");
    const cliSrc = path.join(appDir, "teamhub-cli");
    writeFileSync(
      path.join(cliSrc, "teamhub"),
      "#!/bin/sh\necho cli\n",
      "utf8",
    );

    const first = await stageShellRuntimeAssets({
      home,
      daemonPath: daemonSrc,
      computerToolsDir: toolsSrc,
      teamhubCliDir: cliSrc,
    });
    expect(first.daemon.reused).toBe(false);
    expect(first.computerTools?.reused).toBe(false);
    expect(first.teamhubCli?.reused).toBe(false);
    expect(existsSync(first.daemon.path)).toBe(true);
    expect(isPathInsideRoots(first.daemon.path, [appDir])).toBe(false);
    expect(isPathInsideRoots(first.computerTools!.dir, [appDir])).toBe(false);

    // Marker MUST sit beside the directory, never inside computer-tools
    // (Go localtools.Installed() rejects any unlisted file inside computer-tools).
    expect(existsSync(`${first.computerTools!.dir}.verified.json`)).toBe(true);
    expect(
      existsSync(path.join(first.computerTools!.dir, ".verified.json")),
    ).toBe(false);
    expect(
      existsSync(path.join(first.computerTools!.dir, "verified.json")),
    ).toBe(false);

    // Second call with identical contents reuses staged copies cleanly.
    const second = await stageShellRuntimeAssets({
      home,
      daemonPath: daemonSrc,
      computerToolsDir: toolsSrc,
      teamhubCliDir: cliSrc,
    });
    expect(second.daemon.reused).toBe(true);
    expect(second.daemon.path).toBe(first.daemon.path);
    expect(second.computerTools?.reused).toBe(true);
    expect(second.computerTools?.dir).toBe(first.computerTools?.dir);
    expect(second.teamhubCli?.reused).toBe(true);
    expect(second.teamhubCli?.dir).toBe(first.teamhubCli?.dir);
  });

  it("pre-stages runtime assets directly from an unpacked macOS update bundle", async () => {
    const root = await makeTempDir("linger-prestage-");
    const home = path.join(root, "home");
    const bundle = path.join(root, "staged", "LingerX.app");
    const resources = path.join(bundle, "Contents", "Resources");
    mkdirSync(path.join(resources, "computer"), { recursive: true });
    mkdirSync(path.join(resources, "cli"), { recursive: true });
    mkdirSync(path.join(resources, "app", "dist", "teamhub-cli"), {
      recursive: true,
    });

    const daemonSrc = path.join(
      resources,
      "computer",
      "linger-computer-daemon",
    );
    writeFileSync(daemonSrc, "#!/bin/sh\necho daemon-v2\n", "utf8");
    createFakeComputerTools(path.join(resources, "cli"), "tools-v2");
    writeFileSync(
      path.join(resources, "app", "dist", "teamhub-cli", "teamhub"),
      "#!/bin/sh\necho cli-v2\n",
      "utf8",
    );

    const staged = await prestageRuntimeFromUpdateBundle({
      home,
      stagedBundle: bundle,
      platform: "darwin",
    });
    expect(staged).toBeDefined();
    expect(existsSync(staged!.daemon.path)).toBe(true);
    expect(
      existsSync(path.join(staged!.computerTools!.dir, "manifest.json")),
    ).toBe(true);
    expect(existsSync(path.join(staged!.teamhubCli!.dir, "teamhub"))).toBe(
      true,
    );
  });

  it("prunes stale unreferenced staged directories while preserving leased active runtimes", async () => {
    const root = await makeTempDir("linger-prune-");
    const home = path.join(root, "home");

    const daemonV1 = path.join(root, "d1", "linger-computer-daemon");
    const daemonV2 = path.join(root, "d2", "linger-computer-daemon");
    mkdirSync(path.dirname(daemonV1), { recursive: true });
    mkdirSync(path.dirname(daemonV2), { recursive: true });
    writeFileSync(daemonV1, "daemon-binary-v1", "utf8");
    writeFileSync(daemonV2, "daemon-binary-v2", "utf8");

    const stagedV1 = await stageDaemonBinary({ home, sourcePath: daemonV1 });
    const stagedV2 = await stageDaemonBinary({ home, sourcePath: daemonV2 });
    const toolsV1 = await stageComputerToolsDirectory({
      home,
      sourceDir: createFakeComputerTools(path.join(root, "t1"), "v1"),
    });
    const cliDir = path.join(root, "c1");
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(path.join(cliDir, "teamhub"), "cli-v1", "utf8");
    const stagedCli = await stageTeamhubCliDirectory({
      home,
      sourceDir: cliDir,
    });

    // Age all staged entries well past minAgeMs.
    const oldTime = new Date(Date.now() - 48 * 60 * 60_000);
    for (const dir of [
      stagedV1.dir,
      stagedV2.dir,
      toolsV1!.dir,
      stagedCli!.dir,
    ]) {
      utimesSync(dir, oldTime, oldTime);
    }

    // Lease daemonV1 (running detached) and daemonV2 (target) -> neither is pruned,
    // while unleased toolsV1 and stagedCli are pruned cleanly.
    const result = await pruneStagedRuntimes(home, {
      keepPaths: [stagedV1.path, stagedV2.path],
      minAgeMs: 60_000,
    });
    expect(existsSync(stagedV1.path)).toBe(true);
    expect(existsSync(stagedV2.path)).toBe(true);
    expect(existsSync(toolsV1!.dir)).toBe(false);
    expect(existsSync(`${toolsV1!.dir}.verified.json`)).toBe(false);
    expect(existsSync(stagedCli!.dir)).toBe(false);
    expect(result.removed.length).toBe(2);
  });

  it("prefers isolated desktop/node over in-bundle resources/runtime/bin/node and process.execPath", async () => {
    const root = await makeTempDir("linger-isolated-node-");
    const home = path.join(root, "home");
    const resourcesPath = path.join(
      root,
      "LingerX.app",
      "Contents",
      "Resources",
    );
    const bundleNode = path.join(resourcesPath, "runtime", "bin", "node");
    const desktopNode = path.join(
      home,
      "desktop",
      "node",
      "v26.5.0",
      "bin",
      "node",
    );
    mkdirSync(path.dirname(bundleNode), { recursive: true });
    mkdirSync(path.dirname(desktopNode), { recursive: true });
    writeFileSync(bundleNode, "#!/bin/sh\n", "utf8");
    writeFileSync(desktopNode, "#!/bin/sh\n", "utf8");

    expect(
      resolveToolsNodePath({
        home,
        resourcesPath,
        isPackaged: true,
        platform: "darwin",
        env: {},
      }),
    ).toBe(desktopNode);

    expect(
      resolveIsolatedCliNodePath({
        home,
        resourcesPath,
        isPackaged: true,
        platform: "darwin",
        env: {},
        fallbackExecPath: "/Applications/LingerX.app/Contents/MacOS/LingerX",
      }),
    ).toBe(desktopNode);
  });

  it("stages sibling LingerWindowShare.app alongside macOS daemon and invalidates hash on change (P1-5)", async () => {
    const root = await makeTempDir("linger-window-share-");
    const home = path.join(root, "home");
    const computerDir = path.join(
      root,
      "LingerX.app",
      "Contents",
      "Resources",
      "computer",
    );
    const daemonSrc = path.join(computerDir, "linger-computer-daemon");
    const helperBin = path.join(
      computerDir,
      "LingerWindowShare.app",
      "Contents",
      "MacOS",
      "linger-window-share",
    );
    mkdirSync(path.dirname(helperBin), { recursive: true });
    writeFileSync(daemonSrc, "#!/bin/sh\necho daemon\n", "utf8");
    chmodSync(daemonSrc, 0o755);
    writeFileSync(helperBin, "#!/bin/sh\necho share-v1\n", "utf8");
    chmodSync(helperBin, 0o755);

    const first = await stageDaemonBinary({
      home,
      sourcePath: daemonSrc,
      platform: "darwin",
    });
    expect(first.reused).toBe(false);
    expect(first.windowSharePath).toBe(
      path.join(first.dir, "LingerWindowShare.app"),
    );
    expect(
      existsSync(
        path.join(
          first.dir,
          "LingerWindowShare.app",
          "Contents",
          "MacOS",
          "linger-window-share",
        ),
      ),
    ).toBe(true);

    // Identical daemon + helper reuses existing staged directory.
    const second = await stageDaemonBinary({
      home,
      sourcePath: daemonSrc,
      platform: "darwin",
    });
    expect(second.reused).toBe(true);
    expect(second.dir).toBe(first.dir);

    // Changing only LingerWindowShare.app produces a new staged hash directory.
    writeFileSync(helperBin, "#!/bin/sh\necho share-v2\n", "utf8");
    const third = await stageDaemonBinary({
      home,
      sourcePath: daemonSrc,
      platform: "darwin",
    });
    expect(third.reused).toBe(false);
    expect(third.dir).not.toBe(first.dir);
    expect(existsSync(third.windowSharePath!)).toBe(true);
  });

  it("stages full Windows runtime assets (daemon.exe, computer-tools, teamhub-cli, node.exe, pwsh, git-bash) outside installDir (Phase 1B)", async () => {
    const root = await makeTempDir("linger-stage-win32-full-");
    const home = path.join(root, "home");
    const installDir = path.join(root, "LingerX");
    const resources = path.join(installDir, "resources");
    const nodeSrc = path.join(resources, "runtime", "bin", "node.exe");
    const daemonSrc = path.join(
      resources,
      "computer",
      "linger-computer-daemon.exe",
    );
    const toolsSrc = createFakeComputerTools(path.join(resources, "cli"), "v1");
    const cliSrc = path.join(resources, "app", "dist", "teamhub-cli");
    const pwshExe = path.join(resources, "runtime", "pwsh", "pwsh.exe");
    const gitBashExe = path.join(
      resources,
      "runtime",
      "git-bash",
      "bin",
      "bash.exe",
    );
    for (const file of [nodeSrc, daemonSrc, pwshExe, gitBashExe]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `MZ-${path.basename(file)}`, "utf8");
    }
    mkdirSync(cliSrc, { recursive: true });
    writeFileSync(path.join(cliSrc, "teamhub.exe"), "MZ-teamhub", "utf8");

    // Direct Windows node.exe staging outside installDir.
    const stagedNode = await stageBundledNodeBinary({
      home,
      sourcePath: nodeSrc,
      platform: "win32",
    });
    expect(stagedNode).toBeDefined();
    expect(existsSync(stagedNode!.path)).toBe(true);
    expect(isPathInsideRoots(stagedNode!.path, [installDir], "win32")).toBe(
      false,
    );

    // Direct Windows portable tools staging + reuse + prune lease protection.
    const winTools1 = await stageWindowsRuntimeTools({
      home,
      resourcesRuntimeDir: path.join(resources, "runtime"),
      platform: "win32",
    });
    expect(winTools1).toBeDefined();
    expect(winTools1!.reused).toBe(false);
    expect(existsSync(path.join(winTools1!.dir, "pwsh", "pwsh.exe"))).toBe(
      true,
    );
    expect(
      existsSync(path.join(winTools1!.dir, "git-bash", "bin", "bash.exe")),
    ).toBe(true);
    expect(existsSync(`${winTools1!.dir}.verified.json`)).toBe(true);
    expect(isPathInsideRoots(winTools1!.dir, [installDir], "win32")).toBe(
      false,
    );

    const winTools2 = await stageWindowsRuntimeTools({
      home,
      resourcesRuntimeDir: path.join(resources, "runtime"),
      platform: "win32",
    });
    expect(winTools2!.reused).toBe(true);
    expect(winTools2!.dir).toBe(winTools1!.dir);

    // Pre-staging from an unpacked Windows update bundle stages every asset.
    const prestaged = await prestageRuntimeFromUpdateBundle({
      home,
      stagedBundle: installDir,
      platform: "win32",
    });
    expect(prestaged).toBeDefined();
    expect(prestaged!.daemon.path).toMatch(/linger-computer-daemon\.exe$/);
    expect(prestaged!.node?.path).toMatch(/node\.exe$/);
    expect(prestaged!.computerTools?.dir).toBeTruthy();
    expect(prestaged!.teamhubCli?.dir).toBeTruthy();
    expect(prestaged!.windowsRuntime?.dir).toBe(winTools1!.dir);

    // prepareStagedShellRuntime stages all Windows assets outside installDir.
    const winPrepared = await prepareStagedShellRuntime({
      isPackaged: true,
      platform: "win32",
      activeLocalHome: home,
      execPath: path.join(installDir, "LingerX.exe"),
      resourcesPath: resources,
      shellDaemonPath: daemonSrc,
      rawComputerToolsDir: toolsSrc,
      rawTeamhubCliDir: cliSrc,
      updateInstall: { kind: "windows-setup", installDir },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    expect(
      isPathInsideRoots(
        winPrepared.daemonPath,
        winPrepared.installBundleRoots,
        "win32",
      ),
    ).toBe(false);
    expect(
      isPathInsideRoots(
        winPrepared.computerToolsDir,
        winPrepared.installBundleRoots,
        "win32",
      ),
    ).toBe(false);
    expect(
      isPathInsideRoots(
        winPrepared.teamhubCliDir,
        winPrepared.installBundleRoots,
        "win32",
      ),
    ).toBe(false);
    expect(winPrepared.stagedNodePath).toBeDefined();
    expect(
      isPathInsideRoots(
        winPrepared.stagedNodePath!,
        winPrepared.installBundleRoots,
        "win32",
      ),
    ).toBe(false);
    expect(winPrepared.windowsRuntimeDir).toBe(winTools1!.dir);
    expect(winPrepared.hasBundledWindowsRuntime).toBe(true);

    // pruneStagedRuntimes protects leased win-runtime dir and removes unreferenced old copy.
    const staleWinRuntime = path.join(
      home,
      "store",
      "runtime",
      "win-runtime",
      "0000000000000000",
    );
    mkdirSync(staleWinRuntime, { recursive: true });
    writeFileSync(`${staleWinRuntime}.verified.json`, "{}", "utf8");
    const oldTime = new Date(Date.now() - 48 * 60 * 60_000);
    utimesSync(staleWinRuntime, oldTime, oldTime);
    const pruned = await pruneStagedRuntimes(home, {
      keepPaths: [winTools1!.dir],
      platform: "win32",
    });
    expect(pruned.removed).toContain("win-runtime/0000000000000000");
    expect(existsSync(winTools1!.dir)).toBe(true);
    expect(existsSync(staleWinRuntime)).toBe(false);
  });

  it("enforces fail-closed Windows survival gate across daemon, tools, CLI, Node, and pwsh/git-bash paths (Phase 1B)", async () => {
    const root = await makeTempDir("linger-win-survival-gate-");
    const installDir = path.join(root, "LingerX");
    const safeRoot = path.join(root, "home", "store", "runtime");
    const safeTools = path.join(safeRoot, "computer-tools", "abc");
    const safeCli = path.join(safeRoot, "teamhub-cli", "abc");
    const safeWinRuntime = path.join(safeRoot, "win-runtime", "abc");
    const inInstallWinRuntime = path.join(installDir, "resources", "runtime");
    for (const d of [safeTools, safeCli, safeWinRuntime, inInstallWinRuntime]) {
      mkdirSync(d, { recursive: true });
    }

    const makeWinDaemon = (overrides: {
      protocol?: number;
      detachable?: boolean;
      hasDesktopOwnedRuntimeProxy?: boolean;
      executablePath?: string;
      computerToolsDir?: string;
      teamhubCliDirectory?: string;
      cliNodePath?: string;
      toolsNodePath?: string;
      windowsRuntimeDir?: string;
      omitToolsNodePath?: boolean;
      omitWindowsRuntimeDir?: boolean;
    }) =>
      ({
        canDetachForUpdate: () => overrides.detachable ?? true,
        hasDesktopOwnedRuntimeProxy: () =>
          overrides.hasDesktopOwnedRuntimeProxy ?? false,
        observedBridgeProtocolVersion: () => overrides.protocol ?? 1,
        attachedAppVersion: () => "0.17.0",
        activeRuntimePaths: () => ({
          executablePath:
            overrides.executablePath ??
            path.join(safeRoot, "daemon", "abc", "linger-computer-daemon.exe"),
          computerToolsDir: overrides.computerToolsDir ?? safeTools,
          teamhubCliDirectory: overrides.teamhubCliDirectory ?? safeCli,
          cliNodePath:
            overrides.cliNodePath ??
            path.join(safeRoot, "node", "abc", "node.exe"),
          ...(overrides.omitToolsNodePath
            ? {}
            : {
                toolsNodePath:
                  overrides.toolsNodePath ??
                  path.join(safeRoot, "node", "abc", "node.exe"),
              }),
          ...(overrides.omitWindowsRuntimeDir
            ? {}
            : {
                windowsRuntimeDir:
                  overrides.windowsRuntimeDir ?? safeWinRuntime,
              }),
        }),
      }) as unknown as ComputerDaemonModule;

    const assessWin = (
      daemon: ComputerDaemonModule,
      effectiveWindowsRuntimeDir = safeWinRuntime,
    ) =>
      createCanSurviveShellRestart({
        platform: "win32",
        shellVersion: "0.17.0",
        installBundleRoots: [installDir],
        effectiveComputerToolsDir: safeTools,
        effectiveTeamhubCliDir: safeCli,
        effectiveWindowsRuntimeDir,
        hasBundledWindowsRuntime: true,
        getDaemon: () => daemon,
        getBundleStore: () => undefined,
      })({
        targetVersion: "0.17.1",
        minCompatibleBridgeProtocol: 1,
      });

    // All Windows paths staged outside installDir + protocol 1 -> eligible!
    expect(await assessWin(makeWinDaemon({}))).toEqual({ eligible: true });

    // Missing LINGER_WINDOWS_RUNTIME_DIR (e.g. first hop from pre-Phase-1B daemon) -> fail closed!
    expect(
      await assessWin(makeWinDaemon({ omitWindowsRuntimeDir: true })),
    ).toEqual({ eligible: false, reason: "unsafe_runtime_path" });

    // Unstaged pwsh/git-bash inside installDir -> fail closed!
    expect(
      await assessWin(
        makeWinDaemon({ windowsRuntimeDir: inInstallWinRuntime }),
        inInstallWinRuntime,
      ),
    ).toEqual({ eligible: false, reason: "unsafe_runtime_path" });

    // Missing toolsNodePath on Windows -> fail closed!
    expect(await assessWin(makeWinDaemon({ omitToolsNodePath: true }))).toEqual(
      { eligible: false, reason: "unsafe_runtime_path" },
    );

    // Daemon exe still inside installDir -> fail closed!
    expect(
      await assessWin(
        makeWinDaemon({
          executablePath: path.join(
            installDir,
            "resources",
            "computer",
            "linger-computer-daemon.exe",
          ),
        }),
      ),
    ).toEqual({ eligible: false, reason: "unsafe_runtime_path" });

    // Unobserved protocol or non-detachable -> fail closed!
    expect(await assessWin(makeWinDaemon({ protocol: 0 }))).toEqual({
      eligible: false,
      reason: "incompatible_protocol",
    });
    expect(await assessWin(makeWinDaemon({ detachable: false }))).toEqual({
      eligible: false,
      reason: "daemon_not_detachable",
    });
    expect(
      await assessWin(makeWinDaemon({ hasDesktopOwnedRuntimeProxy: true })),
    ).toEqual({
      eligible: false,
      reason: "desktop_owned_runtime_proxy",
    });
  });

  it("fails closed in createCanSurviveShellRestart when CLI/Node paths sit inside install roots or protocol is unobserved/0 (P1-6)", async () => {
    const root = await makeTempDir("linger-survival-gate-");
    const appRoot = path.join(root, "LingerX.app");
    const safeRoot = path.join(root, "home", "store", "runtime");
    const safeTools = path.join(safeRoot, "computer-tools", "abc");
    const safeCli = path.join(safeRoot, "teamhub-cli", "abc");
    const inAppCli = path.join(appRoot, "Contents", "Resources", "teamhub-cli");
    mkdirSync(safeTools, { recursive: true });
    mkdirSync(safeCli, { recursive: true });
    mkdirSync(inAppCli, { recursive: true });

    const makeDaemon = (overrides: {
      protocol?: number;
      hasDesktopOwnedRuntimeProxy?: boolean;
      executablePath?: string;
      computerToolsDir?: string;
      teamhubCliDirectory?: string;
      cliNodePath?: string;
      toolsNodePath?: string;
    }) =>
      ({
        canDetachForUpdate: () => true,
        hasDesktopOwnedRuntimeProxy: () =>
          overrides.hasDesktopOwnedRuntimeProxy ?? false,
        observedBridgeProtocolVersion: () => overrides.protocol,
        attachedAppVersion: () => "0.16.20",
        activeRuntimePaths: () => ({
          executablePath:
            overrides.executablePath ??
            path.join(safeRoot, "daemon", "abc", "linger-computer-daemon"),
          computerToolsDir: overrides.computerToolsDir ?? safeTools,
          teamhubCliDirectory: overrides.teamhubCliDirectory ?? safeCli,
          cliNodePath:
            overrides.cliNodePath ?? path.join(safeRoot, "node", "abc", "node"),
          toolsNodePath:
            overrides.toolsNodePath ??
            path.join(safeRoot, "node", "abc", "node"),
        }),
      }) as unknown as ComputerDaemonModule;

    const assess = (
      daemon: ComputerDaemonModule,
      effectiveTeamhubCliDir = safeCli,
    ) =>
      createCanSurviveShellRestart({
        platform: "darwin",
        shellVersion: "0.16.20",
        installBundleRoots: [appRoot],
        effectiveComputerToolsDir: safeTools,
        effectiveTeamhubCliDir,
        getDaemon: () => daemon,
        getBundleStore: () => undefined,
      })({
        targetVersion: "0.16.21",
        minCompatibleBridgeProtocol: 1,
      });

    // Baseline: all paths outside appRoot and observed protocol 1 -> eligible.
    expect(await assess(makeDaemon({ protocol: 1 }))).toEqual({
      eligible: true,
    });

    // Protocol unobserved (undefined) or 0 -> fail closed incompatible_protocol.
    expect(await assess(makeDaemon({ protocol: undefined }))).toEqual({
      eligible: false,
      reason: "incompatible_protocol",
    });
    expect(await assess(makeDaemon({ protocol: 0 }))).toEqual({
      eligible: false,
      reason: "incompatible_protocol",
    });

    // Any runtime path inside appRoot -> fail closed unsafe_runtime_path.
    expect(
      await assess(
        makeDaemon({
          protocol: 1,
          cliNodePath: path.join(appRoot, "Contents", "MacOS", "LingerX"),
        }),
      ),
    ).toEqual({ eligible: false, reason: "unsafe_runtime_path" });
    expect(
      await assess(
        makeDaemon({
          protocol: 1,
          toolsNodePath: path.join(
            appRoot,
            "Contents",
            "Resources",
            "runtime",
            "bin",
            "node",
          ),
        }),
      ),
    ).toEqual({ eligible: false, reason: "unsafe_runtime_path" });
    expect(
      await assess(
        makeDaemon({
          protocol: 1,
          teamhubCliDirectory: inAppCli,
        }),
      ),
    ).toEqual({ eligible: false, reason: "unsafe_runtime_path" });
    expect(await assess(makeDaemon({ protocol: 1 }), inAppCli)).toEqual({
      eligible: false,
      reason: "unsafe_runtime_path",
    });
  });

  it("normalizes Windows extended prefixes, mixed separators, casing, and symlinks in isPathInsideRoots and pruneStagedRuntimes (P1-3)", async () => {
    const winInstall =
      "C:\\Users\\RunnerAdmin\\AppData\\Local\\Programs\\Linger";
    expect(
      isPathInsideRoots(
        "\\\\?\\c:\\users\\runneradmin\\appdata\\local\\programs\\linger\\resources\\computer\\linger-computer-daemon.exe",
        [winInstall],
        "win32",
      ),
    ).toBe(true);
    expect(
      isPathInsideRoots(
        "c:/USERS/RunnerAdmin/AppData/Local/Programs/Linger/LingerX.exe",
        [`\\\\?\\${winInstall}\\`],
        "win32",
      ),
    ).toBe(true);
    expect(
      isPathInsideRoots(
        "\\\\?\\UNC\\fileserver\\share\\LingerX\\resources\\node.exe",
        ["\\\\FILESERVER\\SHARE\\lingerx"],
        "win32",
      ),
    ).toBe(true);
    expect(
      isPathInsideRoots(
        "C:\\Users\\RunnerAdmin\\.linger\\store\\runtime\\daemon\\abc\\linger-computer-daemon.exe",
        [winInstall],
        "win32",
      ),
    ).toBe(false);

    // Symlinked ancestor keepPath protects staged entry from pruneStagedRuntimes.
    const root = await makeTempDir("linger-prune-win-norm-");
    const home = path.join(root, "home");
    const aliasHome = path.join(root, "home-alias");
    symlinkSync(home, aliasHome);
    const daemonSrc = path.join(root, "src", "linger-computer-daemon.exe");
    mkdirSync(path.dirname(daemonSrc), { recursive: true });
    writeFileSync(daemonSrc, "MZ-daemon", "utf8");
    const staged = await stageDaemonBinary({
      home,
      sourcePath: daemonSrc,
      platform: "win32",
    });
    const oldTime = new Date(Date.now() - 48 * 60 * 60_000);
    utimesSync(staged.dir, oldTime, oldTime);

    const prunedViaAlias = await pruneStagedRuntimes(home, {
      keepPaths: [staged.path.replace(home, aliasHome)],
      minAgeMs: 60_000,
      platform: "win32",
    });
    expect(prunedViaAlias.removed).toEqual([]);
    expect(existsSync(staged.path)).toBe(true);

    // Differing case + \\?\ extended prefix keepPath also protects on win32.
    const prunedViaUpperExtended = await pruneStagedRuntimes(home, {
      keepPaths: [`\\\\?\\${realpathSync(staged.path).toUpperCase()}`],
      minAgeMs: 60_000,
      platform: "win32",
    });
    expect(prunedViaUpperExtended.removed).toEqual([]);
    expect(existsSync(staged.path)).toBe(true);
  });

  it("repairs missing .verified.json in place without renameRetrying and uses fast win-runtime source index with strict invalidation (P2-2)", async () => {
    const root = await makeTempDir("linger-p2-2-repair-index-");
    const home = path.join(root, "home");
    const resources = path.join(root, "LingerX", "resources");
    const daemonSrc = path.join(
      resources,
      "computer",
      "linger-computer-daemon.exe",
    );
    const nodeSrc = path.join(resources, "runtime", "bin", "node.exe");
    const toolsSrc = createFakeComputerTools(path.join(resources, "cli"), "v1");
    const cliSrc = path.join(resources, "app", "dist", "teamhub-cli");
    const pwshExe = path.join(resources, "runtime", "pwsh", "pwsh.exe");
    const pwshModule = path.join(
      resources,
      "runtime",
      "pwsh",
      "Modules",
      "helper.ps1",
    );
    const gitBashExe = path.join(
      resources,
      "runtime",
      "git-bash",
      "bin",
      "bash.exe",
    );
    for (const file of [daemonSrc, nodeSrc, pwshExe, pwshModule, gitBashExe]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `content-${path.basename(file)}`, "utf8");
    }
    mkdirSync(cliSrc, { recursive: true });
    writeFileSync(path.join(cliSrc, "teamhub.exe"), "MZ-cli", "utf8");

    const first = await stageShellRuntimeAssets({
      home,
      daemonPath: daemonSrc,
      computerToolsDir: toolsSrc,
      teamhubCliDir: cliSrc,
      bundledNodePath: nodeSrc,
      windowsRuntimeDir: path.join(resources, "runtime"),
      platform: "win32",
    });
    expect(first.windowsRuntime?.reused).toBe(false);

    const sourceIndexPath = path.join(
      home,
      "store",
      "runtime",
      "win-runtime",
      ".source-index.json",
    );
    expect(existsSync(sourceIndexPath)).toBe(true);

    // 1) Delete ALL .verified.json markers while leaving valid finalDirs on disk.
    // Re-staging with platform="win32" must repair markers directly (fast, zero 30s EPERM wait).
    for (const dir of [
      first.daemon.dir,
      first.node!.dir,
      first.computerTools!.dir,
      first.teamhubCli!.dir,
      first.windowsRuntime!.dir,
    ]) {
      rmSync(`${dir}.verified.json`, { force: true });
    }
    const repairStarted = Date.now();
    const repaired = await stageShellRuntimeAssets({
      home,
      daemonPath: daemonSrc,
      computerToolsDir: toolsSrc,
      teamhubCliDir: cliSrc,
      bundledNodePath: nodeSrc,
      windowsRuntimeDir: path.join(resources, "runtime"),
      platform: "win32",
    });
    expect(Date.now() - repairStarted).toBeLessThan(5_000);
    expect(repaired.daemon.reused).toBe(true);
    expect(repaired.node?.reused).toBe(true);
    expect(repaired.computerTools?.reused).toBe(true);
    expect(repaired.teamhubCli?.reused).toBe(true);
    expect(repaired.windowsRuntime?.reused).toBe(true);
    for (const dir of [
      repaired.daemon.dir,
      repaired.node!.dir,
      repaired.computerTools!.dir,
      repaired.teamhubCli!.dir,
      repaired.windowsRuntime!.dir,
    ]) {
      expect(existsSync(`${dir}.verified.json`)).toBe(true);
    }

    // 2) Second cold start with intact .source-index.json + marker fast-reuses without re-staging.
    const fastReuse = await stageWindowsRuntimeTools({
      home,
      resourcesRuntimeDir: path.join(resources, "runtime"),
      platform: "win32",
    });
    expect(fastReuse?.reused).toBe(true);
    expect(fastReuse?.dir).toBe(first.windowsRuntime!.dir);

    // 3) Modifying a nested file inside pwsh/ invalidates the fast index and stages a new hash dir!
    writeFileSync(pwshModule, "content-helper-v2-updated-payload", "utf8");
    const updated = await stageWindowsRuntimeTools({
      home,
      resourcesRuntimeDir: path.join(resources, "runtime"),
      platform: "win32",
    });
    expect(updated?.reused).toBe(false);
    expect(updated?.dir).not.toBe(first.windowsRuntime!.dir);
    expect(updated?.sha256).not.toBe(first.windowsRuntime!.sha256);

    // 4) pruneStagedRuntimes never deletes .source-index.json.
    await pruneStagedRuntimes(home, {
      keepPaths: [updated!.dir],
      minAgeMs: 0,
      platform: "win32",
    });
    expect(existsSync(sourceIndexPath)).toBe(true);
  });
});
