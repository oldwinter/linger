import {
  chmodSync,
  existsSync,
  mkdirSync,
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

  it("stages bundled node outside the app bundle on POSIX and skips runtime staging on win32 (P0-1 / P1-6)", async () => {
    const root = await makeTempDir("linger-stage-node-win32-");
    const home = path.join(root, "home");
    const resources = path.join(root, "LingerX.app", "Contents", "Resources");
    const nodeSrc = path.join(resources, "runtime", "bin", "node");
    const daemonSrc = path.join(
      resources,
      "computer",
      "linger-computer-daemon",
    );
    const toolsSrc = createFakeComputerTools(path.join(resources, "cli"), "v1");
    const cliSrc = path.join(resources, "app", "dist", "teamhub-cli");
    mkdirSync(path.dirname(nodeSrc), { recursive: true });
    mkdirSync(path.dirname(daemonSrc), { recursive: true });
    mkdirSync(cliSrc, { recursive: true });
    writeFileSync(nodeSrc, "#!/bin/sh\necho node\n", "utf8");
    writeFileSync(daemonSrc, "#!/bin/sh\necho daemon\n", "utf8");
    writeFileSync(path.join(cliSrc, "teamhub"), "#!/bin/sh\n", "utf8");

    const stagedNode = await stageBundledNodeBinary({
      home,
      sourcePath: nodeSrc,
      platform: "darwin",
    });
    expect(stagedNode).toBeDefined();
    expect(existsSync(stagedNode!.path)).toBe(true);
    expect(isPathInsideRoots(stagedNode!.path, [resources])).toBe(false);

    // Windows skips pre-staging and shell runtime staging in Phase 1A so
    // Windows pwsh.exe / git-bash path resolution remains intact.
    expect(
      await prestageRuntimeFromUpdateBundle({
        home,
        stagedBundle: path.join(root, "LingerX.app"),
        platform: "win32",
      }),
    ).toBeUndefined();

    const winPrepared = await prepareStagedShellRuntime({
      isPackaged: true,
      platform: "win32",
      activeLocalHome: home,
      execPath: "C:\\Program Files\\LingerX\\LingerX.exe",
      resourcesPath: resources,
      shellDaemonPath: daemonSrc,
      rawComputerToolsDir: toolsSrc,
      rawTeamhubCliDir: cliSrc,
      updateInstall: undefined,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    expect(winPrepared.daemonPath).toBe(daemonSrc);
    expect(winPrepared.computerToolsDir).toBe(toolsSrc);
    expect(winPrepared.teamhubCliDir).toBe(cliSrc);
    expect(winPrepared.stagedNodePath).toBeUndefined();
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
      executablePath?: string;
      computerToolsDir?: string;
      teamhubCliDirectory?: string;
      cliNodePath?: string;
      toolsNodePath?: string;
    }) =>
      ({
        canDetachForUpdate: () => true,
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
});
