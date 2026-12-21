import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  composeProject,
  instanceRoot,
} from "@linger/local-installation/instance";
import { describe, expect, it, vi } from "vitest";

import { NODE_RUNTIME_VERSION } from "../../../../scripts/local-computer-node-distributions.mjs";
import { CredentialStore } from "./computer-credential.js";
import { ComputerDaemonModule } from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { EnrollmentModule } from "./enrollment.js";
import { GatewayModeController } from "./gateway-mode-controller.js";
import { LocalServerModule } from "./local-server.js";
import { EventBus, ModuleHost } from "./modules.js";
import { ResourceManagerBridge } from "./resource-manager.js";
import { fixtureNode, stubModule, tempDirectory } from "./test-support.js";

vi.setConfig({ testTimeout: process.platform === "win32" ? 20_000 : 15_000 });

function createGatewayLocalServerFixture(options: {
  installerScript?: string | null;
  withRecord?: boolean;
  beforeResume?: () => Promise<void>;
  initialConfig?: Parameters<ConfigStore["update"]>[0];
}) {
  const root = tempDirectory();
  const home = path.join(root, "home");
  const installerDirectory = path.join(root, "installer");
  mkdirSync(installerDirectory, { recursive: true });
  writeFileSync(
    path.join(installerDirectory, "package.json"),
    '{"type":"commonjs"}',
  );
  if (options.installerScript !== null) {
    writeFileSync(
      path.join(installerDirectory, "installer.js"),
      options.installerScript ?? "process.exit(0);\n",
    );
  }
  const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
  mkdirSync(path.join(node, "bin"), { recursive: true });
  fixtureNode(path.join(node, "bin", "node"));

  if (options.withRecord !== false) {
    mkdirSync(path.join(home, "desktop"), { recursive: true });
    writeFileSync(
      path.join(home, "desktop", "local-server.json"),
      JSON.stringify({
        home,
        repo: "/source",
        origin: "http://localhost:3000",
      }),
    );
    const instRoot = instanceRoot({ name: "desktop", home });
    mkdirSync(instRoot, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(instRoot, "instance.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "desktop",
        mode: "source-native",
        root: instRoot,
        project: composeProject(instRoot, "desktop"),
        origin: "http://localhost:3000",
        port: 3000,
        releaseDir: "/source",
        computerConfig: path.join(instRoot, "computer", "config.json"),
        computerExecutable: "linger-computer",
      }),
      { mode: 0o600 },
    );
    writeFileSync(path.join(instRoot, "native.env"), "", { mode: 0o600 });
  }

  const bus = new EventBus();
  const config = new ConfigStore(path.join(root, "config.json"), {
    serverUrl: "http://localhost:3000",
    localServer: true,
    computerId: "cmp_1",
    appMode: "gateway",
    ...options.initialConfig,
  });

  const module = new LocalServerModule({
    home,
    version: "0.16.20",
    installerDirectory,
    platform: process.platform,
    arch: process.arch,
    pollMs: 10,
    skipAutoResume: () => true,
    signIn: async () => {},
    fetch: async () => {
      throw new Error("offline");
    },
    ...(options.beforeResume ? { beforeResume: options.beforeResume } : {}),
  });

  const host = new ModuleHost(
    [
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      stubModule("Enrollment"),
      {
        ...stubModule("WindowManager"),
        showStartFailed: vi.fn(),
        showStarting: vi.fn(),
        showUpdating: vi.fn(),
        loadServer: vi.fn(),
      } as never,
      module,
    ],
    {
      config,
      bus,
      log: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    },
  );

  return { root, home, module, host, config };
}

describe("LocalServerModule Gateway Mode fail-closed stop & resume", () => {
  it("fails closed when the bundled installer script is missing during stopLocalServicesForGatewayMode", async () => {
    const f = createGatewayLocalServerFixture({ installerScript: null });
    await f.host.start();
    try {
      await expect(
        f.module.stopLocalServicesForGatewayMode({ timeoutMs: 2_000 }),
      ).rejects.toThrow(/missing/i);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("fails closed when installer --stop exits non-zero and preserves --skip-localmodels", async () => {
    const argsFile = path.join(tempDirectory(), "args.json");
    const f = createGatewayLocalServerFixture({
      installerScript: `
        const fs = require("node:fs");
        fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
        process.exit(2);
      `,
    });
    await f.host.start();
    try {
      await expect(
        f.module.stopLocalServicesForGatewayMode({ timeoutMs: 5_000 }),
      ).rejects.toThrow(/exit code 2/i);
      const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
      expect(args).toContain("--stop");
      expect(args).toContain("--skip-localmodels");
    } finally {
      await f.host.stop("quit");
    }
  });

  it("kills timed-out stop helper process before rejecting so it cannot race a later resume", async () => {
    const pidFile = path.join(tempDirectory(), "hung-stop.pid");
    const f = createGatewayLocalServerFixture({
      installerScript: `
        const fs = require("node:fs");
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        setInterval(() => {}, 10_000);
      `,
    });
    await f.host.start();
    try {
      await expect(
        f.module.stopLocalServicesForGatewayMode({ timeoutMs: 1_000 }),
      ).rejects.toThrow(/Timed out/i);
      expect(existsSync(pidFile)).toBe(true);
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      // Verify the timed-out helper process was actually terminated.
      let alive = true;
      for (let i = 0; i < 20; i += 1) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("skips local resume for remote servers, fails closed on missing record, and enforces beforeResume & manual recovery blocks", async () => {
    // 1. Remote server ignores stale local-server.json and succeeds cleanly.
    const remote = createGatewayLocalServerFixture({
      initialConfig: {
        serverUrl: "https://team.example.com",
        localServer: false,
      },
    });
    await remote.host.start();
    try {
      expect(await remote.module.resumeLocalServicesFromGatewayMode()).toBe(
        true,
      );
    } finally {
      await remote.host.stop("quit");
    }

    // 2. Managed local server with missing record throws fail-closed.
    const missingRecord = createGatewayLocalServerFixture({
      withRecord: false,
    });
    await missingRecord.host.start();
    try {
      await expect(
        missingRecord.module.resumeLocalServicesFromGatewayMode(),
      ).rejects.toThrow(/missing/i);
    } finally {
      await missingRecord.host.stop("quit");
    }

    // 3. Managed local server where beforeResume fails MUST throw and block resume.
    const blockedBefore = createGatewayLocalServerFixture({
      beforeResume: async () => {
        throw new Error("V2 database restore failed");
      },
    });
    await blockedBefore.host.start();
    try {
      await expect(
        blockedBefore.module.resumeLocalServicesFromGatewayMode(),
      ).rejects.toThrow("V2 database restore failed");
    } finally {
      await blockedBefore.host.stop("quit");
    }

    // 4. Managed local server blocked via blockForManualRecovery() MUST throw.
    const manualBlock = createGatewayLocalServerFixture({});
    await manualBlock.host.start();
    try {
      manualBlock.module.blockForManualRecovery(
        "Manual database recovery required",
      );
      await expect(
        manualBlock.module.resumeLocalServicesFromGatewayMode(),
      ).rejects.toThrow("Manual database recovery required");
    } finally {
      await manualBlock.host.stop("quit");
    }
  });

  it("never stops stale local records when connected to a remote server, and fails closed when managed local record is missing on stop/reconcile (P1-4)", async () => {
    // 1. Remote server with stale local-server.json on disk: MUST NOT invoke installer --stop!
    const markerFile = path.join(tempDirectory(), "remote-stop-marker.txt");
    const remote = createGatewayLocalServerFixture({
      withRecord: true,
      installerScript: `
        const fs = require("node:fs");
        fs.writeFileSync(${JSON.stringify(markerFile)}, "INVOKED");
        process.exit(0);
      `,
      initialConfig: {
        serverUrl: "https://team.example.com",
        localServer: false,
      },
    });
    await remote.host.start();
    try {
      await remote.module.stopLocalServicesForGatewayMode({ timeoutMs: 2_000 });
      await remote.module.reconcileGatewayModeStrayServices({
        timeoutMs: 2_000,
      });
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      await remote.host.stop("quit");
    }

    // 2. Managed local server with missing local-server.json: MUST fail closed on stop AND reconcile!
    const missingRecord = createGatewayLocalServerFixture({
      withRecord: false,
      initialConfig: {
        serverUrl: "http://localhost:3000",
        localServer: true,
      },
    });
    await missingRecord.host.start();
    try {
      await expect(
        missingRecord.module.stopLocalServicesForGatewayMode({
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow(/missing/i);
      await expect(
        missingRecord.module.reconcileGatewayModeStrayServices({
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow(/missing/i);
    } finally {
      await missingRecord.host.stop("quit");
    }
  });

  it("preserves managed ownership without resetting/unenrolling on Gateway Mode cold boot with missing record and surfaces unknown service state (P1-4)", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const installerDirectory = path.join(root, "installer");
    mkdirSync(home, { recursive: true });
    mkdirSync(installerDirectory, { recursive: true });
    // Even if a stale valid instance.json (with no process records) remains in
    // the default home while local-server.json is missing, resource inspection
    // MUST NOT fall back to that directory and fabricate 6 stopped services!
    const staleInstRoot = instanceRoot({ name: "desktop", home });
    mkdirSync(staleInstRoot, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(staleInstRoot, "instance.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "desktop",
        mode: "source-native",
        root: staleInstRoot,
        project: composeProject(staleInstRoot, "desktop"),
        origin: "http://localhost:3000",
        port: 3000,
        releaseDir: "/source",
        computerConfig: path.join(staleInstRoot, "computer", "config.json"),
        computerExecutable: "linger-computer",
      }),
      { mode: 0o600 },
    );
    writeFileSync(path.join(staleInstRoot, "native.env"), "", { mode: 0o600 });

    const bus = new EventBus();
    let setupOpenCount = 0;
    bus.on("setup.open", () => {
      setupOpenCount += 1;
    });

    const config = new ConfigStore(path.join(root, "config.json"), {
      serverUrl: "http://localhost:3000",
      localServer: true,
      computerId: "cmp_1",
      appMode: "gateway",
    });
    const credentials = new CredentialStore(path.join(root, "cred.json"));
    const enrollment = new EnrollmentModule({
      sessionCookie: async () => undefined,
      defaultDisplayName: "Desk",
      credentials,
    });
    const unenrollSpy = vi.spyOn(enrollment, "unenroll");

    const daemon = new ComputerDaemonModule({
      spawn: () => {
        throw new Error("should not spawn");
      },
      credentials,
      directory: path.join(root, "daemon"),
      platform: process.platform,
    });

    const localServer = new LocalServerModule({
      home,
      version: "0.16.20",
      installerDirectory,
      platform: process.platform,
      arch: process.arch,
      pollMs: 10,
      skipAutoResume: () => config.get().appMode === "gateway",
      signIn: async () => {},
      fetch: async () => {
        throw new Error("offline");
      },
    });

    const gatewayModeController = new GatewayModeController({
      now: () => "2026-12-22T00:00:00.000Z",
    });

    const host = new ModuleHost(
      [
        stubModule("Config"),
        {
          ...stubModule("WorkspaceGrants"),
          list: () => [],
          onChanged: () => () => {},
        } as never,
        enrollment,
        daemon,
        {
          ...stubModule("WindowManager"),
          showGatewayConsole: vi.fn(),
          exitGatewayConsole: vi.fn(),
          hasVoiceWindow: () => false,
          show: vi.fn(),
          hide: vi.fn(),
          loadServer: vi.fn(),
          showStartFailed: vi.fn(),
          showStarting: vi.fn(),
          showUpdating: vi.fn(),
        } as never,
        localServer,
        {
          ...stubModule("CoreModulesController"),
          setGatewayModeSuspended: vi.fn(async () => {}),
        } as never,
        gatewayModeController,
      ],
      {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
    );

    await host.start();
    try {
      // Gateway Mode cold boot MUST NOT reset/unenroll managed local ownership!
      expect(unenrollSpy).not.toHaveBeenCalled();
      expect(setupOpenCount).toBe(0);
      expect(config.get().serverUrl).toBe("http://localhost:3000");
      expect(config.get().localServer).toBe(true);

      // Controller MUST surface the missing-record reconciliation failure
      // honestly instead of claiming 6 stopped services / 720 MiB saved!
      const state = gatewayModeController.getState();
      expect(state.phase).toBe("gateway");
      expect(state.serviceReconcileVerified).toBe(false);
      expect(state.stoppedServicesCount).toBe(0);
      expect(state.stoppedServices).toEqual([]);
      expect(state.estimatedSavedBytes).toBe(0);
      expect(state.lastError).toMatch(/missing/i);
      expect(localServer.isGatewayManagedRecordMissing()).toBe(true);

      // ResourceManager wired via local-vaults-wiring MUST report all 6
      // managed services as status="unknown" instead of falling back to the
      // stale default instance.json and returning 6 stopped services!
      const resourceManager = new ResourceManagerBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        getAppMetrics: () => [],
        resolveLocalServerHome: () => localServer.home,
        resolveLocalServerInspectionError: () =>
          localServer.isGatewayManagedRecordMissing()
            ? "Managed local server installation record is missing."
            : undefined,
        homeDir: home,
      });
      const snap = await resourceManager.getSnapshot();
      for (const id of [
        "postgres",
        "teamhub",
        "node-services",
        "web",
        "livekit",
        "rustxng",
      ]) {
        const entry = snap.coreServices.find((s) => s.id === id);
        expect(entry?.status).toBe("unknown");
        expect(entry?.inspectionError).toMatch(/missing/i);
      }
    } finally {
      await host.stop("quit");
    }
  });

  it("treats a 0-byte truncated teamhub.json process record as corrupt/unknown during Gateway Mode reconciliation (P1-4)", async () => {
    const f = createGatewayLocalServerFixture({});
    const instRoot = instanceRoot({ name: "desktop", home: f.home });
    const processesDir = path.join(instRoot, "native", "processes");
    mkdirSync(processesDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(processesDir, "teamhub.json"), "", { mode: 0o600 });

    await f.host.start();
    try {
      await expect(
        f.module.reconcileGatewayModeStrayServices({ timeoutMs: 2_000 }),
      ).rejects.toThrow(/Invalid native process identity record/i);
    } finally {
      await f.host.stop("quit");
    }
  });
});
