import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  composeProject,
  instanceRoot,
} from "@linger/local-installation/instance";
import { describe, expect, it, vi } from "vitest";

import { NODE_RUNTIME_VERSION } from "../../../../scripts/local-computer-node-distributions.mjs";
import { ConfigStore } from "./config.js";
import { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import { buildStagedRuntimeEnv } from "./deferred-upgrade-wiring.js";
import { LocalServerModule } from "./local-server.js";
import { EventBus, ModuleHost } from "./modules.js";
import {
  fixtureNode,
  stubModule,
  tempDirectory,
  waitForInstaller,
} from "./test-support.js";

vi.setConfig({ testTimeout: process.platform === "win32" ? 20_000 : 15_000 });

function writeAppliedInstance(home: string, applied = true): void {
  const root = instanceRoot({ name: "desktop", home });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(root, "instance.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "desktop",
      mode: "source-native",
      root,
      project: composeProject(root, "desktop"),
      origin: "http://localhost:3000",
      port: 3000,
      releaseDir: "/source",
      computerConfig: path.join(root, "computer", "config.json"),
      computerExecutable: "linger-computer",
    }),
    { mode: 0o600 },
  );
  if (applied)
    writeFileSync(path.join(root, "native.env"), "", { mode: 0o600 });
}

function createValidRepo(root: string): string {
  const repo = path.join(root, "valid-repo");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({ name: "linger" }),
  );
  writeFileSync(path.join(repo, "scripts", "source-native.mjs"), "// stub\n");
  return repo;
}

describe("LocalServerModule deferred Shell source upgrade", () => {
  it("defers a Shell source upgrade when active detached work runs on a reachable prior server and applies it later on demand", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const installerDirectory = path.join(root, "installer");
    mkdirSync(installerDirectory, { recursive: true });
    // Existing installation runs version 0.16.19 from an older source directory.
    const oldRepo = createValidRepo(path.join(root, "old-source"));
    // Pre-stage the newer valid source directory directly at `<home>/desktop/source/<sha16>`.
    const newSha = "2".repeat(64);
    const newRepo = path.join(home, "desktop", "source", newSha.slice(0, 16));
    mkdirSync(path.join(newRepo, "scripts"), { recursive: true });
    writeFileSync(
      path.join(newRepo, "package.json"),
      JSON.stringify({ name: "linger" }),
    );
    writeFileSync(
      path.join(newRepo, "scripts", "source-native.mjs"),
      "// stub\n",
    );
    writeFileSync(
      path.join(installerDirectory, "installer.js"),
      `
        const fs = require("node:fs");
        const path = require("node:path");
        const countFile = path.join(__dirname, "resume-count.txt");
        const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
        fs.writeFileSync(countFile, String(count + 1));
        process.stdout.write(JSON.stringify({ code: 0, details: { origin: "http://localhost:3000", source: ${JSON.stringify(newRepo)} } }) + "\\n");
      `,
    );
    writeFileSync(
      path.join(installerDirectory, "package.json"),
      '{"type":"commonjs"}',
    );
    const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
    mkdirSync(path.join(node, "bin"), { recursive: true });
    fixtureNode(path.join(node, "bin", "node"));

    mkdirSync(path.join(home, "desktop"), { recursive: true });
    writeFileSync(
      path.join(home, "desktop", "local-server.json"),
      JSON.stringify({
        home,
        repo: oldRepo,
        origin: "http://localhost:3000",
        version: "0.16.19",
      }),
    );
    writeAppliedInstance(home, true);

    const deferredCalls: Array<{
      readonly runningVersion?: string;
      readonly targetVersion: string;
    }> = [];
    const logs: Array<{
      level: string;
      event: string;
      fields?: Record<string, unknown>;
    }> = [];
    const setServer = vi.fn(() => true);
    const bus = new EventBus();
    const config = new ConfigStore(path.join(root, "config.json"), {
      serverUrl: "http://localhost:3000",
      computerId: "cmp_1",
    });

    const module = new LocalServerModule({
      home,
      version: "0.16.20",
      installerDirectory,
      platform: "linux",
      arch: "x64",
      pollMs: 10,
      sourceArchive: {
        url: "https://example.invalid/source.tar.gz",
        sha256: newSha,
      },
      signIn: async () => {},
      fetch: async () => new Response("ok", { status: 200 }),
      waitForActiveDetachedWork: async () => ({
        activeWork: 2,
        attachedVersion: "0.16.19",
        pendingBinaryRotation: true,
      }),
      onDeferredSourceUpgrade: (info) => deferredCalls.push(info),
    });

    const host = new ModuleHost(
      [
        stubModule("Config"),
        {
          ...stubModule("WindowManager"),
          setServer,
          hide: vi.fn(),
          loadServer: vi.fn(),
          showStarting: vi.fn(),
          showUpdating: vi.fn(),
          showStartFailed: vi.fn(),
        } as never,
        {
          ...stubModule("Enrollment"),
          unenroll: vi.fn(async () => {}),
        } as never,
        module,
      ],
      {
        config,
        bus,
        log: {
          info: (event, fields) => logs.push({ level: "info", event, fields }),
          warn: (event, fields) => logs.push({ level: "warn", event, fields }),
          error: (event, fields) =>
            logs.push({ level: "error", event, fields }),
        },
      },
    );

    await host.start();
    try {
      await waitForInstaller(() => expect(module.status().phase).toBe("ready"));
      // Installer --resume must NOT have been spawned while detached work was active!
      expect(
        existsSync(path.join(installerDirectory, "resume-count.txt")),
      ).toBe(false);
      expect(module.hasDeferredSourceUpgrade()).toBe(true);
      expect(deferredCalls).toEqual([
        { runningVersion: "0.16.19", targetVersion: "0.16.20" },
      ]);
      expect(
        logs.find((e) => e.event === "local_server.source_update_deferred"),
      ).toMatchObject({
        fields: {
          active_work: 2,
          from_version: "0.16.19",
          target_version: "0.16.20",
        },
      });
      expect(setServer).toHaveBeenCalledWith(
        "http://localhost:3000",
        "http://localhost:3000",
        { reason: "resume_ready" },
      );

      // Once idle, coordinator calls applyDeferredSourceUpgrade() which runs the installer.
      await module.applyDeferredSourceUpgrade();
      expect(module.hasDeferredSourceUpgrade()).toBe(false);
      expect(
        readFileSync(path.join(installerDirectory, "resume-count.txt"), "utf8"),
      ).toBe("1");
    } finally {
      await host.stop("quit");
    }
  });

  it("rethrows when applyDeferredSourceUpgrade fails so coordinator enters failed and preserves pending seed & old bundles (P0-3)", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const installerDirectory = path.join(root, "installer");
    mkdirSync(installerDirectory, { recursive: true });
    const oldRepo = createValidRepo(path.join(root, "old-source"));
    const newSha = "3".repeat(64);
    const newRepo = path.join(home, "desktop", "source", newSha.slice(0, 16));
    mkdirSync(path.join(newRepo, "scripts"), { recursive: true });
    writeFileSync(
      path.join(newRepo, "package.json"),
      JSON.stringify({ name: "linger" }),
    );
    writeFileSync(
      path.join(newRepo, "scripts", "source-native.mjs"),
      "// stub\n",
    );
    // Failing installer: returns non-zero code on --resume.
    writeFileSync(
      path.join(installerDirectory, "installer.js"),
      `process.stderr.write("simulated migration failure\\n"); process.exit(1);\n`,
    );
    writeFileSync(
      path.join(installerDirectory, "package.json"),
      '{"type":"commonjs"}',
    );
    const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
    mkdirSync(path.join(node, "bin"), { recursive: true });
    fixtureNode(path.join(node, "bin", "node"));

    mkdirSync(path.join(home, "desktop"), { recursive: true });
    writeFileSync(
      path.join(home, "desktop", "local-server.json"),
      JSON.stringify({
        home,
        repo: oldRepo,
        origin: "http://localhost:3000",
        version: "0.16.19",
      }),
    );
    writeAppliedInstance(home, true);

    const bus = new EventBus();
    const config = new ConfigStore(path.join(root, "config.json"), {
      serverUrl: "http://localhost:3000",
      computerId: "cmp_1",
    });

    const localServer = new LocalServerModule({
      home,
      version: "0.16.20",
      installerDirectory,
      platform: "linux",
      arch: "x64",
      pollMs: 10,
      sourceArchive: {
        url: "https://example.invalid/source.tar.gz",
        sha256: newSha,
      },
      signIn: async () => {},
      fetch: async () => new Response("ok", { status: 200 }),
      waitForActiveDetachedWork: async () => ({
        activeWork: 1,
        attachedVersion: "0.16.19",
      }),
    });

    const commitSeed = vi.fn(async () => {});
    const onSwitchCompleted = vi.fn();
    const fakeDaemon = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
      modelInvokes: () => 0,
      pendingBinaryRotation: () => false,
      attachedAppVersion: () => "0.16.19",
      expectedAppVersion: () => "0.16.20",
      enterUpdateDrain: vi.fn(),
      enterUpdateDrainConfirmed: vi.fn(async () => ({
        confirmed: true,
        draining: true,
        activeOperations: 0,
        activeModelInvokes: 0,
      })),
      exitUpdateDrain: vi.fn(),
      interruptActiveForUpdate: vi.fn(async () => {}),
    };
    const coordinator = new DeferredBackgroundUpgradeCoordinator({
      idleDebounceMs: 10,
      drainSettleMs: 5,
      applyDeferredBackendUpgrade: () =>
        localServer.applyDeferredSourceUpgrade(),
      commitDeferredSeed: commitSeed,
      onSwitchCompleted,
    });

    const host = new ModuleHost(
      [
        stubModule("Config"),
        {
          ...stubModule("WindowManager"),
          setServer: vi.fn(() => true),
          hide: vi.fn(),
          loadServer: vi.fn(),
          showStarting: vi.fn(),
          showUpdating: vi.fn(),
          showStartFailed: vi.fn(),
        } as never,
        {
          ...stubModule("Enrollment"),
          unenroll: vi.fn(async () => {}),
        } as never,
        fakeDaemon,
        coordinator,
        localServer,
      ],
      {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
    );

    await host.start();
    try {
      await waitForInstaller(() =>
        expect(localServer.status().phase).toBe("ready"),
      );
      expect(localServer.hasDeferredSourceUpgrade()).toBe(true);

      coordinator.registerPending({
        component: "backend",
        runningVersion: "0.16.19",
        targetVersion: "0.16.20",
      });
      coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.19",
        targetVersion: "0.16.20",
      });

      await vi.waitFor(() => expect(coordinator.state().phase).toBe("failed"));
      expect(localServer.hasDeferredSourceUpgrade()).toBe(true);
      expect(commitSeed).not.toHaveBeenCalled();
      expect(onSwitchCompleted).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });

  it("forwards staged LINGER_COMPUTER_TOOLS_DIR, LINGER_TOOLS_NODE_PATH, and LINGER_WINDOWS_RUNTIME_DIR into installer.js env (Round-2 Polish #1)", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const installerDirectory = path.join(root, "installer");
    const stagedTools = path.join(
      home,
      "store",
      "runtime",
      "computer-tools",
      "abc",
    );
    const stagedNode = path.join(
      home,
      "store",
      "runtime",
      "node",
      "abc",
      "node",
    );
    const stagedWinRuntime = path.join(
      home,
      "store",
      "runtime",
      "win-runtime",
      "abc",
    );
    mkdirSync(installerDirectory, { recursive: true });
    mkdirSync(stagedTools, { recursive: true });
    mkdirSync(path.dirname(stagedNode), { recursive: true });
    mkdirSync(stagedWinRuntime, { recursive: true });
    writeFileSync(stagedNode, "#!/bin/sh\n", "utf8");

    expect(
      buildStagedRuntimeEnv({
        computerToolsDir: stagedTools,
        toolsNodePath: stagedNode,
        windowsRuntimeDir: stagedWinRuntime,
      }),
    ).toEqual({
      LINGER_COMPUTER_TOOLS_DIR: stagedTools,
      LINGER_TOOLS_NODE_PATH: stagedNode,
      LINGER_WINDOWS_RUNTIME_DIR: stagedWinRuntime,
    });

    const oldRepo = createValidRepo(path.join(root, "old-source"));
    const capturedEnvFile = path.join(installerDirectory, "captured-env.json");
    writeFileSync(
      path.join(installerDirectory, "installer.js"),
      `
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(${JSON.stringify(capturedEnvFile)}, JSON.stringify({
  toolsDir: process.env.LINGER_COMPUTER_TOOLS_DIR || "",
  toolsNode: process.env.LINGER_TOOLS_NODE_PATH || "",
  winRuntime: process.env.LINGER_WINDOWS_RUNTIME_DIR || "",
}));
process.stdout.write(JSON.stringify({ ok: true, origin: "http://localhost:3000" }) + "\\n");
`,
    );
    writeFileSync(
      path.join(installerDirectory, "package.json"),
      '{"type":"commonjs"}',
    );
    const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
    mkdirSync(path.join(node, "bin"), { recursive: true });
    fixtureNode(path.join(node, "bin", "node"));

    mkdirSync(path.join(home, "desktop"), { recursive: true });
    writeFileSync(
      path.join(home, "desktop", "local-server.json"),
      JSON.stringify({
        home,
        repo: oldRepo,
        origin: "http://localhost:3000",
        version: "0.16.19",
      }),
    );
    writeAppliedInstance(home, true);

    const localServer = new LocalServerModule({
      home,
      version: "0.16.20",
      installerDirectory,
      platform: "linux",
      arch: "x64",
      pollMs: 10,
      signIn: async () => {},
      fetch: async () => new Response("ok", { status: 200 }),
      stagedRuntimeEnv: () =>
        buildStagedRuntimeEnv({
          computerToolsDir: stagedTools,
          toolsNodePath: stagedNode,
          windowsRuntimeDir: stagedWinRuntime,
        }),
    });

    const host = new ModuleHost(
      [
        stubModule("Config"),
        {
          ...stubModule("WindowManager"),
          setServer: vi.fn(() => true),
          hide: vi.fn(),
          loadServer: vi.fn(),
          showStarting: vi.fn(),
          showUpdating: vi.fn(),
          showStartFailed: vi.fn(),
        } as never,
        {
          ...stubModule("Enrollment"),
          unenroll: vi.fn(async () => {}),
        } as never,
        localServer,
      ],
      {
        config: new ConfigStore(path.join(root, "config.json"), {
          serverUrl: "http://localhost:3000",
          computerId: "cmp_1",
        }),
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
    );

    await host.start();
    try {
      await vi.waitFor(() => expect(existsSync(capturedEnvFile)).toBe(true), {
        timeout: 5_000,
      });
      const captured = JSON.parse(readFileSync(capturedEnvFile, "utf8")) as {
        toolsDir: string;
        toolsNode: string;
        winRuntime: string;
      };
      expect(captured).toEqual({
        toolsDir: stagedTools,
        toolsNode: stagedNode,
        winRuntime: stagedWinRuntime,
      });
    } finally {
      await host.stop("quit");
    }
  });
});
