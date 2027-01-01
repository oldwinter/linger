import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net, { createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type * as childProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  composeProject,
  instanceRoot,
} from "@linger/local-installation/instance";

import { CredentialStore } from "./computer-credential.js";
import { ComputerDaemonModule, spawnDaemon } from "./computer-daemon.js";
import { desktopBridgeTokenPath } from "./computer-daemon-bridge.js";
import { ConfigStore } from "./config.js";
import { CoreModulesController } from "./core-modules-controller.js";
import { registerResourceManagerIpcHandlers } from "./desktop-ipc-resource-manager.js";
import { EnrollmentModule } from "./enrollment.js";
import {
  GATEWAY_STOPPED_SERVICES,
  GatewayModeController,
  formatControllerError,
  isLoopbackHostname,
  type GatewayModeTargets,
} from "./gateway-mode-controller.js";
import { HerdrCoreBridgeModule } from "./herdr-core/module.js";
import { EventBus, type ModuleContext } from "./modules.js";
import { ResourceManagerBridge } from "./resource-manager.js";
import { UnifiedGatewayBridge } from "./unified-gateway.js";
import { IPC } from "../shared/api.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTestContext(initialAppMode: "full" | "gateway" = "full") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-mode-test-"));
  tempDirs.push(dir);
  const config = new ConfigStore(path.join(dir, "config.json"), {
    appMode: initialAppMode,
  });
  const bus = new EventBus();
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    flushSync: vi.fn(),
  };
  const ctx: ModuleContext = {
    config,
    bus,
    log,
    get: () => {
      throw new Error("unexpected ctx.get");
    },
  };
  return { config, bus, log, ctx };
}

function createFakeTargets() {
  const events: string[] = [];
  let runningOps = 0;
  let modelInvokes = 0;
  let voiceActive = false;
  let updateTransitioning = false;
  let daemonModeResult:
    | { ok: boolean; mode?: string; error?: string }
    | undefined;
  let actualDaemonMode: "full" | "gateway_only" | undefined = "full";
  let stopServicesErr: Error | null = null;
  let resumeServicesErr: Error | null = null;
  let resumeServicesReturn = true;
  let recoveryHeld = 0;

  const targets: GatewayModeTargets = {
    daemon: {
      running: () => runningOps,
      modelInvokes: () => modelInvokes,
      setDaemonMode: vi.fn(async (mode) => {
        events.push(`daemon:${mode}`);
        if (daemonModeResult) {
          if (daemonModeResult.ok) actualDaemonMode = mode;
          return daemonModeResult;
        }
        actualDaemonMode = mode;
        return { ok: true, mode };
      }),
      getDaemonMode: vi.fn(async () => {
        events.push("daemon:readback");
        return actualDaemonMode;
      }),
    },
    localServer: {
      suspendRecovery: vi.fn(async (reason) => {
        events.push(`suspend:${reason ?? ""}`);
        recoveryHeld += 1;
        return () => {
          recoveryHeld -= 1;
          events.push("release-recovery");
        };
      }),
      stopLocalServicesForGatewayMode: vi.fn(async () => {
        events.push("stop-services");
        if (stopServicesErr) throw stopServicesErr;
      }),
      reconcileGatewayModeStrayServices: vi.fn(async () => {
        events.push("reconcile-stray");
      }),
      resumeLocalServicesFromGatewayMode: vi.fn(async () => {
        events.push("resume-services");
        if (resumeServicesErr) throw resumeServicesErr;
        return resumeServicesReturn;
      }),
    },
    coreModules: {
      setGatewayModeSuspended: vi.fn(async (suspended) => {
        events.push(`modules:${suspended ? "suspend" : "restore"}`);
      }),
    },
    windows: {
      hasVoiceWindow: () => voiceActive,
      showGatewayConsole: vi.fn(() => {
        events.push("win:gateway");
      }),
      exitGatewayConsole: vi.fn((opts) => {
        events.push(`win:full:${opts?.preferredInterfaceMode ?? "keep"}`);
      }),
      show: vi.fn(),
    },
    releaseOrchestrator: {
      isTransitioning: () => updateTransitioning,
    },
    pinnedCards: {
      closeAll: vi.fn(() => events.push("pinned:closeAll")),
    },
    piPrewarmer: {
      stop: vi.fn(() => {
        events.push("prewarmer:stop");
      }),
    },
  };

  return {
    targets,
    events,
    getRecoveryHeld: () => recoveryHeld,
    setBusy: (opts: {
      runningOps?: number;
      modelInvokes?: number;
      voiceActive?: boolean;
      updateTransitioning?: boolean;
    }) => {
      if (opts.runningOps !== undefined) runningOps = opts.runningOps;
      if (opts.modelInvokes !== undefined) modelInvokes = opts.modelInvokes;
      if (opts.voiceActive !== undefined) voiceActive = opts.voiceActive;
      if (opts.updateTransitioning !== undefined)
        updateTransitioning = opts.updateTransitioning;
    },
    setDaemonModeResult: (
      res: { ok: boolean; mode?: string; error?: string } | undefined,
    ) => {
      daemonModeResult = res;
    },
    setActualDaemonMode: (mode: "full" | "gateway_only" | undefined) => {
      actualDaemonMode = mode;
    },
    setStopServicesErr: (err: Error | null) => {
      stopServicesErr = err;
    },
    setResumeServicesErr: (err: Error | null) => {
      resumeServicesErr = err;
    },
    setResumeServicesReturn: (value: boolean) => {
      resumeServicesReturn = value;
    },
  };
}

describe("GatewayModeController", () => {
  it("blocks entering Gateway Mode when tasks, voice, or updates are active unless forced", async () => {
    const { ctx, config } = createTestContext("full");
    const fake = createFakeTargets();
    fake.setBusy({ runningOps: 2, modelInvokes: 1, voiceActive: true });

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
      now: () => "2026-12-21T00:00:00.000Z",
    });
    await ctrl.start(ctx);

    const blocked = await ctrl.enter();
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("BUSY_TASKS");
      expect(blocked.busyDetails).toEqual({
        busy: true,
        activeOperations: 2,
        activeModelInvokes: 1,
        voiceActive: true,
        updateTransitioning: false,
      });
    }
    expect(config.get().appMode).toBe("full");
    expect(fake.events).toEqual([]);

    // Forced enter proceeds cleanly.
    const forced = await ctrl.enter({ force: true });
    expect(forced.ok).toBe(true);
    expect(config.get().appMode).toBe("gateway");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(ctrl.getState().stoppedServices).toEqual([
      ...GATEWAY_STOPPED_SERVICES,
    ]);
  });

  it("hot-enters Gateway Mode in exact order, tolerates gateway port conflict, and hot-exits restoring preferredInterfaceMode", async () => {
    const { ctx, config, bus } = createTestContext("full");
    const fake = createFakeTargets();
    const phases: string[] = [];
    const gwStart = vi.fn(async () => ({
      ok: false as const,
      code: "GATEWAY_PORT_IN_USE",
      message: "Port 23333 is already in use",
    }));

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
      unifiedGateway: {
        getStatus: vi.fn(async () => ({
          daemonReachable: true,
          running: false,
          enabled: false,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          endpoints: {
            base: "http://127.0.0.1:23333/v1",
            openaiChat: "http://127.0.0.1:23333/v1/chat/completions",
            openaiResponses: "http://127.0.0.1:23333/v1/responses",
            anthropicMessages: "http://127.0.0.1:23333/v1/messages",
            openaiEmbeddings: "http://127.0.0.1:23333/v1/embeddings",
            audioTranscriptions:
              "http://127.0.0.1:23333/v1/audio/transcriptions",
            audioSpeech: "http://127.0.0.1:23333/v1/audio/speech",
            models: "http://127.0.0.1:23333/v1/models",
          },
          lanEnabled: false,
          lanEffective: false,
          lanAddresses: [],
          lanBaseUrls: [],
          airgapEnabled: false,
          airgapLanSuspended: false,
          allowUnauthenticatedLocalhost: false,
          authRequiredEffective: true,
          autoLoadIdle: true,
          idleUnloadTtlSec: 0,
          activeRequests: 0,
          hasApiKey: true,
          maskedApiKey: "sk-lx-****1234",
          modelCount: 1,
          exposedModelCount: 1,
          loadedModelCount: 1,
          modelExposure: {},
        })),
        start: gwStart,
      },
      now: () => "2026-12-21T00:00:00.000Z",
    });

    bus.on("gateway-mode.changed", () => {
      phases.push(`${ctrl.getState().phase}:${ctrl.getState().step ?? ""}`);
    });

    await ctrl.start(ctx);
    const enterRes = await ctrl.enter();
    expect(enterRes.ok).toBe(true);
    expect(ctrl.getState().gatewayAutoStartError).toBe(
      "Port 23333 is already in use",
    );
    expect(fake.getRecoveryHeld()).toBe(1);
    expect(fake.events).toEqual([
      "win:gateway",
      "modules:suspend",
      "pinned:closeAll",
      "prewarmer:stop",
      "daemon:gateway_only",
      "suspend:gateway_mode",
      "stop-services",
    ]);

    fake.events.length = 0;
    const exitRes = await ctrl.exit({ preferredInterfaceMode: "simple" });
    expect(exitRes.ok).toBe(true);
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().phase).toBe("full");
    expect(fake.getRecoveryHeld()).toBe(0);
    expect(fake.events).toEqual([
      "release-recovery",
      "resume-services",
      "daemon:full",
      "modules:restore",
      "win:full:simple",
    ]);
    expect(phases).toContain("entering_gateway:stopping_services");
    expect(phases).toContain("exiting_gateway:starting_services");
  });

  it("rolls back cleanly when stopping services fails mid-enter", async () => {
    const { ctx, config } = createTestContext("full");
    const fake = createFakeTargets();
    fake.setStopServicesErr(new Error("installer stop crashed"));

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);

    const res = await ctrl.enter();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("TRANSITION_FAILED");
      expect(res.message).toContain("installer stop crashed");
    }
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().phase).toBe("full");
    expect(fake.getRecoveryHeld()).toBe(0);
    expect(fake.events).toContain("resume-services");
    expect(fake.events).toContain("daemon:full");
    expect(fake.events).toContain("modules:restore");
    expect(fake.events).toContain("win:full:keep");
  });

  it("cold-boots directly into Gateway Mode without launching local backend services", async () => {
    const { ctx } = createTestContext("gateway");
    const fake = createFakeTargets();

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);

    expect(ctrl.getState().phase).toBe("gateway");
    expect(ctrl.getState().appMode).toBe("gateway");
    expect(fake.getRecoveryHeld()).toBe(1);
    expect(fake.events).toEqual([
      "suspend:gateway_mode",
      "win:gateway",
      "modules:suspend",
      "reconcile-stray",
      "daemon:gateway_only",
    ]);
    expect(fake.targets.windows?.showGatewayConsole).toHaveBeenCalledWith({
      respectBackground: true,
    });
  });

  it("serializes concurrent enter and exit calls without racing", async () => {
    const { ctx } = createTestContext("full");
    const fake = createFakeTargets();

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);

    const [r1, r2] = await Promise.all([ctrl.enter(), ctrl.exit()]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(ctrl.getState().phase).toBe("full");
  });

  it("re-checks busy guard AFTER baseline sampling and aborts before any destructive action", async () => {
    const { ctx, config } = createTestContext("full");
    const fake = createFakeTargets();

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
      resourceManager: {
        getSnapshot: vi.fn(async () => {
          // Simulate a new Agent task starting while baseline RSS is sampled.
          fake.setBusy({ runningOps: 1 });
          return {
            summary: { totalLingerXMemoryBytes: 1_500_000_000 },
            coreServices: [],
          };
        }),
      },
    });
    await ctrl.start(ctx);

    const res = await ctrl.enter();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("BUSY_TASKS");
      expect(res.busyDetails?.activeOperations).toBe(1);
    }
    expect(config.get().appMode).toBe("full");
    expect(fake.events).toEqual([]);
  });

  it("fails closed on exit when resumeLocalServicesFromGatewayMode returns false", async () => {
    const { ctx, config } = createTestContext("gateway");
    const fake = createFakeTargets();
    fake.setResumeServicesReturn(false);

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);
    fake.events.length = 0;

    const res = await ctrl.exit();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("TRANSITION_FAILED");
    }
    expect(config.get().appMode).toBe("gateway");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(fake.getRecoveryHeld()).toBe(1);
    expect(fake.events).toContain("stop-services");
    expect(fake.events).not.toContain("daemon:full");
    expect(fake.events).not.toContain("win:full:keep");
  });

  it("reconciles lost daemon ACK via readback on enter and exit, and reverse-compensates on true failure", async () => {
    const { ctx, config } = createTestContext("full");
    const fake = createFakeTargets();
    // Simulate ACK lost on enter, but daemon actually switched to gateway_only.
    fake.setDaemonModeResult({ ok: false, error: "ACK timeout" });
    fake.setActualDaemonMode("gateway_only");

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);

    const enterRecovered = await ctrl.enter();
    expect(enterRecovered.ok).toBe(true);
    expect(config.get().appMode).toBe("gateway");
    expect(fake.events).toContain("daemon:readback");

    // Simulate ACK lost on exit AND daemon stayed in gateway_only -> must reverse-compensate services!
    fake.events.length = 0;
    fake.setDaemonModeResult({ ok: false, error: "ACK timeout" });
    fake.setActualDaemonMode("gateway_only");
    const exitFailed = await ctrl.exit();
    expect(exitFailed.ok).toBe(false);
    expect(config.get().appMode).toBe("gateway");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(fake.getRecoveryHeld()).toBe(1);
    expect(fake.events).toEqual([
      "release-recovery",
      "resume-services",
      "daemon:full",
      "daemon:readback",
      "suspend:gateway_mode",
      "stop-services",
    ]);

    // Simulate ACK lost on exit where daemon actually DID switch to full -> recovers cleanly!
    fake.events.length = 0;
    fake.setActualDaemonMode("full");
    const exitRecovered = await ctrl.exit();
    expect(exitRecovered.ok).toBe(true);
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().phase).toBe("full");
    expect(fake.events).toContain("daemon:readback");
  });

  it("serializes stop() behind in-flight enter() without throwing on cleared ctx and rejects new transitions", async () => {
    const { ctx } = createTestContext("full");
    const fake = createFakeTargets();
    let releaseStopServices!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStopServices = resolve;
    });
    let markInStopServices!: () => void;
    const inStopServices = new Promise<void>((resolve) => {
      markInStopServices = resolve;
    });
    vi.mocked(
      fake.targets.localServer!.stopLocalServicesForGatewayMode,
    ).mockImplementation(async () => {
      fake.events.push("stop-services");
      markInStopServices();
      await stopGate;
    });

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);

    const enterPromise = ctrl.enter();
    await inStopServices;

    // stop() arrives mid-enter: must wait for enter() to finish before clearing ctx.
    const stopPromise = ctrl.stop();
    const rejectedAfterStop = await ctrl.exit();
    expect(rejectedAfterStop.ok).toBe(false);
    if (!rejectedAfterStop.ok) {
      expect(rejectedAfterStop.code).toBe("UNAVAILABLE");
    }

    releaseStopServices();
    const enterRes = await enterPromise;
    await stopPromise;
    expect(enterRes.ok).toBe(true);
    expect(fake.getRecoveryHeld()).toBe(0);
  });

  it("invokes real UnifiedGatewayBridge.getDaemonMode() with bound this and surfaces compensation failures honestly (P1-6)", async () => {
    const { ctx, config } = createTestContext("full");
    let daemonMode: "full" | "gateway_only" = "full";
    let getDaemonModeCalls = 0;
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (method === "GET" && reqPath === "/v1/daemon-mode") {
          getDaemonModeCalls += 1;
          return {
            status: 200,
            body: { ok: true, data: { mode: daemonMode } },
          };
        }
        return {
          status: 200,
          body: { ok: true, data: { running: true } },
        };
      },
    });

    const fake = createFakeTargets();
    // Remove targets.daemon.getDaemonMode so GatewayModeController MUST invoke
    // options.unifiedGateway.getDaemonMode() on the real class instance (with #requestDaemon).
    const daemonWithoutReader: NonNullable<GatewayModeTargets["daemon"]> = {
      running: fake.targets.daemon!.running,
      modelInvokes: fake.targets.daemon!.modelInvokes,
      setDaemonMode: vi.fn(async (mode) => {
        fake.events.push(`daemon:${mode}`);
        return { ok: false, error: "bridge ACK lost" };
      }),
    };
    const targets: GatewayModeTargets = {
      ...fake.targets,
      daemon: daemonWithoutReader,
    };

    const ctrl = new GatewayModeController({
      unifiedGateway: bridge,
      resolveTargets: () => targets,
    });
    await ctrl.start(ctx);

    // 1. Enter ACK lost, but daemon actually switched to gateway_only -> real GET readback recovers!
    daemonMode = "gateway_only";
    const enterRes = await ctrl.enter();
    expect(enterRes.ok).toBe(true);
    expect(getDaemonModeCalls).toBe(1);
    expect(config.get().appMode).toBe("gateway");

    // 2. Exit ACK lost while daemon stayed gateway_only -> real GET readback sees gateway_only and compensates!
    fake.events.length = 0;
    const exitRes = await ctrl.exit();
    expect(exitRes.ok).toBe(false);
    expect(getDaemonModeCalls).toBe(2);
    expect(config.get().appMode).toBe("gateway");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(fake.events).toContain("stop-services");

    // 3. Enter rollback where daemon stays gateway_only and refuses rollback to full ->
    // MUST surface rollback error AND keep config/state aligned with gateway_only (never write "full").
    const { ctx: ctx2, config: config2 } = createTestContext("full");
    let daemon2Mode: "full" | "gateway_only" = "full";
    const bridge2 = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (method === "GET" && reqPath === "/v1/daemon-mode") {
          return {
            status: 200,
            body: { ok: true, data: { mode: daemon2Mode } },
          };
        }
        return { status: 200, body: { ok: true, data: { running: true } } };
      },
    });
    const fake2 = createFakeTargets();
    fake2.setStopServicesErr(new Error("stop-services failed"));
    const targets2: GatewayModeTargets = {
      ...fake2.targets,
      daemon: {
        running: () => 0,
        modelInvokes: () => 0,
        setDaemonMode: vi.fn(async (mode) => {
          fake2.events.push(`daemon:${mode}`);
          if (mode === "gateway_only") {
            daemon2Mode = "gateway_only";
            return { ok: true, mode };
          }
          // Rollback to "full" fails while daemon remains in gateway_only!
          return { ok: false, error: "daemon stuck in gateway_only" };
        }),
      },
    };
    const ctrl2 = new GatewayModeController({
      unifiedGateway: bridge2,
      resolveTargets: () => targets2,
    });
    await ctrl2.start(ctx2);

    const enterRollbackFailed = await ctrl2.enter();
    expect(enterRollbackFailed.ok).toBe(false);
    if (!enterRollbackFailed.ok) {
      expect(enterRollbackFailed.message).toContain("Rollback incomplete");
      expect(enterRollbackFailed.message).toContain(
        "daemon stuck in gateway_only",
      );
    }
    expect(ctrl2.getState().lastError).toContain("Rollback incomplete");
    expect(ctrl2.getState().phase).toBe("gateway");
    expect(ctrl2.getState().appMode).toBe("gateway");
    expect(config2.get().appMode).toBe("gateway");
    expect(fake2.events).not.toContain("win:full:keep");

    // 4. Exit rollback where daemon switches to "full", coreModules throws, and
    // rollback back to "gateway_only" fails while GET /v1/daemon-mode confirms
    // daemon is STILL "full" and services are running -> MUST NOT re-stop
    // services or split-brain UI/config away from the confirmed "full" daemon!
    const { ctx: ctx3, config: config3 } = createTestContext("gateway");
    let daemon3Mode: "full" | "gateway_only" = "gateway_only";
    const bridge3 = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (method === "GET" && reqPath === "/v1/daemon-mode") {
          return {
            status: 200,
            body: { ok: true, data: { mode: daemon3Mode } },
          };
        }
        return { status: 200, body: { ok: true, data: { running: true } } };
      },
    });
    const fake3 = createFakeTargets();
    vi.mocked(
      fake3.targets.coreModules!.setGatewayModeSuspended,
    ).mockImplementation(async (suspended) => {
      if (!suspended) throw new Error("core module bind failed");
    });
    const targets3: GatewayModeTargets = {
      ...fake3.targets,
      daemon: {
        running: () => 0,
        modelInvokes: () => 0,
        setDaemonMode: vi.fn(async (mode) => {
          fake3.events.push(`daemon:${mode}`);
          if (mode === "full") {
            daemon3Mode = "full";
            return { ok: true, mode };
          }
          if (daemon3Mode === "gateway_only") {
            return { ok: true, mode };
          }
          return {
            ok: false,
            errorCode: "ACK_TIMEOUT" as const,
            error: "daemon stuck in full",
          };
        }),
      },
    };
    const ctrl3 = new GatewayModeController({
      unifiedGateway: bridge3,
      resolveTargets: () => targets3,
    });
    await ctrl3.start(ctx3);
    fake3.events.length = 0;

    const exitRollbackFailed = await ctrl3.exit();
    expect(exitRollbackFailed.ok).toBe(false);
    if (!exitRollbackFailed.ok) {
      expect(exitRollbackFailed.message).toContain("core module bind failed");
      expect(exitRollbackFailed.message).toContain("Rollback incomplete");
      expect(exitRollbackFailed.message).toContain("daemon stuck in full");
    }
    // Zero split-brain: services stay running, recovery hold stays released,
    // full window & config align with confirmed "full" daemon!
    expect(fake3.events).not.toContain("stop-services");
    expect(fake3.events).not.toContain("suspend:gateway_mode");
    expect(fake3.getRecoveryHeld()).toBe(0);
    expect(fake3.events).toContain("win:full:keep");
    expect(config3.get().appMode).toBe("full");
    expect(ctrl3.getState().phase).toBe("full");
    expect(ctrl3.getState().appMode).toBe("full");
    expect(ctrl3.getState().lastError).toContain("Rollback incomplete");
    expect(ctrl3.getState().lastError).toContain("daemon stuck in full");
  });

  it("refuses to treat DAEMON_NOT_RUNNING as lost ACK even if an external socket returns gateway_only (P1-6a)", async () => {
    const { ctx, config } = createTestContext("full");
    const daemonDir = mkdtempSync(
      path.join(os.tmpdir(), "linger-gw-nochild-test-"),
    );
    tempDirs.push(daemonDir);
    const realDaemonNoChild = new ComputerDaemonModule({
      spawn: () => {
        throw new Error("should not spawn");
      },
      credentials: new CredentialStore(path.join(daemonDir, "cred.json")),
      directory: daemonDir,
      platform: process.platform,
    });

    let externalSocketReads = 0;
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (method === "GET" && reqPath === "/v1/daemon-mode") {
          externalSocketReads += 1;
          return {
            status: 200,
            body: { ok: true, data: { mode: "gateway_only" } },
          };
        }
        return { status: 200, body: { ok: true, data: { running: true } } };
      },
    });
    const fake = createFakeTargets();
    const ctrl = new GatewayModeController({
      unifiedGateway: bridge,
      resolveTargets: () => ({
        ...fake.targets,
        daemon: realDaemonNoChild,
      }),
    });
    await ctrl.start(ctx);

    const res = await ctrl.enter();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("TRANSITION_FAILED");
      expect(res.message).toContain("not running");
    }
    // Must NEVER probe external socket when daemon_mode.set was not sent!
    expect(externalSocketReads).toBe(0);
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().phase).toBe("full");
    expect(fake.events).toContain("modules:restore");
    expect(fake.events).toContain("win:full:keep");
  });

  it("never overwrites config.json to gateway on enter() rollback when daemon readback is unknown while services resume (P1-6b)", async () => {
    const { ctx, config } = createTestContext("full");
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (method === "GET" && reqPath === "/v1/daemon-mode") {
          throw new Error("control.sock timeout during rollback");
        }
        return { status: 200, body: { ok: true, data: { running: true } } };
      },
    });
    const fake = createFakeTargets();
    fake.setStopServicesErr(new Error("installer exited non-zero"));

    const ctrl = new GatewayModeController({
      unifiedGateway: bridge,
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          running: () => 0,
          modelInvokes: () => 0,
          setDaemonMode: vi.fn(async (mode) => {
            fake.events.push(`daemon:${mode}`);
            if (mode === "gateway_only") return { ok: true, mode };
            // Daemon switched back to full, ACK was lost, AND GET readback fails -> unknown!
            return {
              ok: false,
              errorCode: "ACK_TIMEOUT" as const,
              error: "rollback ACK timed out",
            };
          }),
        },
      }),
    });
    await ctrl.start(ctx);

    const res = await ctrl.enter();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain("Rollback incomplete");
      expect(res.message).toContain("rollback ACK timed out");
    }
    // Config MUST remain "full", services resumed, recovery hold released, full UI restored!
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().appMode).toBe("full");
    expect(ctrl.getState().phase).toBe("full");
    expect(ctrl.getState().lastError).toContain("Rollback incomplete");
    expect(fake.getRecoveryHeld()).toBe(0);
    expect(fake.events).toContain("resume-services");
    expect(fake.events).toContain("modules:restore");
    expect(fake.events).toContain("win:full:keep");
  });

  it("re-suspends partially restored modules on HerdrCore listen failure and retries cleanly on next exit (P1-B)", async () => {
    const { ctx, config } = createTestContext("full");
    const fake = createFakeTargets();

    // Reserve a free loopback port, release it for initial Full Mode boot, then
    // occupy it while in Gateway Mode so the first exit genuinely fails EADDRINUSE.
    const probe = net.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = probe.address();
    if (!addr || typeof addr === "string") {
      probe.close();
      throw new Error("Expected numeric TCP address");
    }
    const contestedPort = addr.port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    let blocker: net.Server | undefined;
    let shortcutsSuspended = false;
    let mobileSuspended = false;
    const herdr = new HerdrCoreBridgeModule({
      port: contestedPort,
    });
    await herdr.start(ctx);
    expect(herdr.isRunning()).toBe(true);

    const coreModules = new CoreModulesController({
      resolveTargets: () => ({
        globalShortcut: {
          setModuleSuspended(s) {
            shortcutsSuspended = s;
          },
          isModuleSuspended: () => shortcutsSuspended,
        },
        herdrCore: herdr,
        mobileCompanion: {
          async setModuleSuspended(s) {
            mobileSuspended = s;
          },
          isRunning: () => !mobileSuspended,
        },
      }),
    });
    await coreModules.start(ctx);

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        coreModules,
      }),
    });
    await ctrl.start(ctx);

    try {
      // Enter Gateway Mode: shortcuts, herdr, mobileCompanion all suspended.
      const enterRes = await ctrl.enter();
      expect(enterRes.ok).toBe(true);
      expect(shortcutsSuspended).toBe(true);
      expect(mobileSuspended).toBe(true);
      expect(herdr.isRunning()).toBe(false);
      expect(coreModules.isGatewayModeSuspended()).toBe(true);

      // Occupy contestedPort while in Gateway Mode so first exit fails EADDRINUSE.
      blocker = net.createServer();
      await new Promise<void>((resolve, reject) => {
        blocker!.once("error", reject);
        blocker!.listen(contestedPort, "127.0.0.1", () => resolve());
      });

      // First exit: shortcuts re-enable, then herdr.setModuleSuspended(false)
      // fails with EADDRINUSE on contestedPort before mobileCompanion is reached!
      const failedExit = await ctrl.exit();
      expect(failedExit.ok).toBe(false);
      expect(ctrl.getState().phase).toBe("gateway");
      expect(config.get().appMode).toBe("gateway");
      // Rollback MUST re-suspend shortcuts so they aren't left active in Gateway Mode.
      expect(shortcutsSuspended).toBe(true);
      expect(mobileSuspended).toBe(true);
      expect(herdr.isRunning()).toBe(false);
      expect(coreModules.isGatewayModeSuspended()).toBe(true);

      // Release contested port so retry can bind HerdrCoreBridge.
      const activeBlocker = blocker;
      blocker = undefined;
      await new Promise<void>((resolve) =>
        activeBlocker.close(() => resolve()),
      );

      // Second exit MUST genuinely retry herdr AND restore mobileCompanion!
      const retryExit = await ctrl.exit();
      expect(retryExit.ok).toBe(true);
      expect(ctrl.getState().phase).toBe("full");
      expect(config.get().appMode).toBe("full");
      expect(shortcutsSuspended).toBe(false);
      expect(herdr.isRunning()).toBe(true);
      expect(mobileSuspended).toBe(false);
      expect(coreModules.isGatewayModeSuspended()).toBe(false);
    } finally {
      if (blocker) {
        const b = blocker;
        await new Promise<void>((resolve) => b.close(() => resolve()));
      }
      await herdr.stop();
    }
  });

  it("surfaces cold-boot reconcile and daemon-mode errors honestly instead of claiming 6 services stopped (P1-4)", async () => {
    const { ctx } = createTestContext("gateway");
    const fake = createFakeTargets();
    vi.mocked(
      fake.targets.localServer!.reconcileGatewayModeStrayServices!,
    ).mockRejectedValue(new Error("missing installation record"));
    fake.setDaemonModeResult({ ok: false, error: "daemon bridge offline" });
    fake.setActualDaemonMode("full");

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);

    const state = ctrl.getState();
    expect(state.phase).toBe("gateway");
    expect(state.stoppedServicesCount).toBe(0);
    expect(state.stoppedServices).toEqual([]);
    expect(state.estimatedSavedBytes).toBe(0);
    expect(state.lastError).toContain("missing installation record");
    expect(state.lastError).toContain("daemon bridge offline");
  });

  it("re-stops partially started services when resumeLocalServicesFromGatewayMode throws mid-exit (P1-5)", async () => {
    const { ctx, config } = createTestContext("gateway");
    const fake = createFakeTargets();
    fake.setResumeServicesErr(
      new Error("node-services failed after postgres started"),
    );

    const ctrl = new GatewayModeController({
      resolveTargets: () => fake.targets,
    });
    await ctrl.start(ctx);
    fake.events.length = 0;

    const res = await ctrl.exit();
    expect(res.ok).toBe(false);
    expect(config.get().appMode).toBe("gateway");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(fake.getRecoveryHeld()).toBe(1);
    expect(fake.events).toEqual([
      "release-recovery",
      "resume-services",
      "suspend:gateway_mode",
      "stop-services",
    ]);
  });

  it("never triggers GET /v1/daemon-mode readback or spurious rollback on REJECTED without a mode field (P1-6a)", async () => {
    const { ctx, config } = createTestContext("full");
    let readbackCalls = 0;
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (method === "GET" && reqPath === "/v1/daemon-mode") {
          readbackCalls += 1;
          return {
            status: 200,
            body: { ok: true, data: { mode: "gateway_only" } },
          };
        }
        return { status: 200, body: { ok: true, data: { running: true } } };
      },
    });
    const fake = createFakeTargets();
    const setDaemonMode = vi.fn(async () => ({
      ok: false,
      errorCode: "REJECTED" as const,
      error: "daemon rejected mode switch due to active work",
    }));
    const ctrl = new GatewayModeController({
      unifiedGateway: bridge,
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          running: () => 0,
          modelInvokes: () => 0,
          setDaemonMode,
        },
      }),
    });
    await ctrl.start(ctx);

    const res = await ctrl.enter();
    expect(res.ok).toBe(false);
    expect(readbackCalls).toBe(0);
    expect(setDaemonMode).toHaveBeenCalledTimes(1);
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().phase).toBe("full");
  });

  it("preserves confirmed full daemon mode across NOT_SENT rollback and recovers suspended CoreModules on retry exit() (P1-6b)", async () => {
    const { ctx, config } = createTestContext("gateway");
    const fake = createFakeTargets();

    let herdrFailFirst = true;
    let herdrRunning = false;
    let mobileSuspended = false;
    let shortcutsSuspended = false;

    const coreModules = new CoreModulesController({
      resolveTargets: () => ({
        globalShortcut: {
          setModuleSuspended(s) {
            shortcutsSuspended = s;
          },
          isModuleSuspended: () => shortcutsSuspended,
        },
        herdrCore: {
          async setModuleSuspended(s) {
            if (!s && herdrFailFirst) {
              throw new Error("herdr bridge port busy");
            }
            herdrRunning = !s;
          },
          isRunning: () => herdrRunning,
        },
        mobileCompanion: {
          async setModuleSuspended(s) {
            mobileSuspended = s;
          },
          isRunning: () => !mobileSuspended,
        },
      }),
    });
    await coreModules.start(ctx);

    const setDaemonMode = vi.fn(async (mode: "full" | "gateway_only") => {
      fake.events.push(`daemon:${mode}`);
      if (mode === "full") {
        return { ok: true, mode: "full" };
      }
      // On rollback back to gateway_only, bridge disconnected before send -> NOT_SENT!
      return {
        ok: false,
        errorCode: "NOT_SENT" as const,
        error: "bridge disconnected before rollback write",
      };
    });

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        coreModules,
        daemon: {
          running: () => 0,
          modelInvokes: () => 0,
          setDaemonMode,
        },
      }),
    });
    await ctrl.start(ctx);
    expect(coreModules.isGatewayModeSuspended()).toBe(true);
    expect(mobileSuspended).toBe(true);
    fake.events.length = 0;

    // 1. First exit: daemon confirms "full", coreModules fails, rollback gets NOT_SENT.
    // MUST preserve confirmed "full" mode: do NOT re-stop running services or split-brain!
    const degradedExit = await ctrl.exit();
    expect(degradedExit.ok).toBe(false);
    if (!degradedExit.ok) {
      expect(degradedExit.message).toContain("herdr bridge port busy");
      expect(degradedExit.message).toContain("Rollback incomplete");
    }
    expect(fake.events).not.toContain("stop-services");
    expect(fake.events).not.toContain("suspend:gateway_mode");
    expect(fake.getRecoveryHeld()).toBe(0);
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().phase).toBe("full");
    expect(coreModules.isGatewayModeSuspended()).toBe(true);
    expect(mobileSuspended).toBe(true);
    expect(herdrRunning).toBe(false);

    // 2. Fix herdr port issue and retry exit(): MUST NOT early-return no-op!
    // MUST genuinely recover HerdrCore and MobileCompanion and clear degraded state!
    herdrFailFirst = false;
    const recoveredExit = await ctrl.exit({
      preferredInterfaceMode: "expert",
    });
    expect(recoveredExit.ok).toBe(true);
    expect(ctrl.getState().phase).toBe("full");
    expect(ctrl.getState().lastError).toBeUndefined();
    expect(coreModules.isGatewayModeSuspended()).toBe(false);
    expect(herdrRunning).toBe(true);
    expect(mobileSuspended).toBe(false);
    expect(shortcutsSuspended).toBe(false);
    expect(fake.events).toContain("win:full:expert");
  });

  it("preserves confirmed gateway_only over real Unix socket when enter() rollback hits NOT_SENT and restores full on exit() after reconnect (P1-1)", async () => {
    if (process.platform === "win32") return;
    const sockRoot = mkdtempSync(path.join("/tmp", "lx-gw-p1-1-"));
    tempDirs.push(sockRoot);
    const sockPath = path.join(sockRoot, "desktop-bridge.sock");
    const tokenPath = desktopBridgeTokenPath(sockPath);
    const validToken = "d".repeat(64);
    const daemonDir = path.join(sockRoot, "daemon");
    mkdirSync(daemonDir, { recursive: true, mode: 0o700 });

    const { config, bus, log } = createTestContext("full");
    config.update({
      serverUrl: "http://127.0.0.1:3000",
      computerId: "computer-1",
      tenantId: "tenant-1",
      displayName: "Studio Mac",
      workspaceGrants: [],
    });
    const credentials = new CredentialStore(
      path.join(daemonDir, "credential.json"),
    );
    credentials.write({
      computerId: "computer-1",
      token: "secret-token-never-exposed-0123456789abcdef",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
    });

    const ctx: ModuleContext = {
      config,
      bus,
      log,
      get: (name) => {
        if (name === "WorkspaceGrants") {
          return { list: () => [], onChanged: () => () => {} } as never;
        }
        throw new Error(`unexpected ctx.get(${name})`);
      },
    };

    let daemonMode: "full" | "gateway_only" = "full";
    let connectionCount = 0;
    let activeConn: Socket | undefined;
    const modeSwitchRequests: Array<{ conn: number; mode: string }> = [];

    const server = createServer((conn) => {
      connectionCount += 1;
      const myConn = connectionCount;
      activeConn = conn;
      const rl = createInterface({ input: conn });
      rl.on("line", (line) => {
        const msg = JSON.parse(line) as {
          type?: string;
          id?: string;
          mode?: string;
        };
        if (msg.type === "hello") {
          conn.write(
            `${JSON.stringify({
              type: "status",
              gateway_state: "connected",
              active_operations: 0,
              active_model_invokes: 0,
              computer_id: "computer-1",
              bridge_protocol_version: 1,
            })}\n`,
          );
        } else if (
          msg.type === "daemon_mode.set" &&
          typeof msg.id === "string" &&
          (msg.mode === "full" || msg.mode === "gateway_only")
        ) {
          daemonMode = msg.mode;
          modeSwitchRequests.push({ conn: myConn, mode: msg.mode });
          conn.write(
            `${JSON.stringify({
              type: "daemon_mode.ack",
              id: msg.id,
              ok: true,
              mode: daemonMode,
              active_operations: 0,
              active_model_invokes: 0,
            })}\n`,
          );
        } else if (msg.type === "shutdown") {
          conn.destroy();
          stubProc.kill();
        }
      });
    });

    class StubDaemonProcess extends EventEmitter {
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      readonly pid = 999_998;
      readonly kill = vi.fn(() => {
        this.exitCode = 0;
        this.emit("exit", 0);
        return true;
      });
      readonly unref = vi.fn();
    }
    const stubProc = new StubDaemonProcess();

    try {
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      chmodSync(sockPath, 0o600);
      writeFileSync(tokenPath, `${validToken}\n`, { mode: 0o600 });
      chmodSync(tokenPath, 0o600);

      const daemon = new ComputerDaemonModule({
        spawn: spawnDaemon(
          "/opt/fake-daemon",
          path.join(sockRoot, "daemon.log"),
          {
            spawnProcess: (() =>
              stubProc) as unknown as typeof childProcess.spawn,
            maxReconnectAttempts: 5,
            reconnectBaseDelayMs: 180,
          },
        ),
        credentials,
        directory: daemonDir,
        detachedSocket: true,
        desktopSocketPath: sockPath,
        platform: process.platform,
        attachSocket: async () => undefined,
      });

      const fake = createFakeTargets();
      vi.mocked(
        fake.targets.localServer!.stopLocalServicesForGatewayMode,
      ).mockImplementation(async () => {
        fake.events.push("stop-services");
        // Drop the real Unix socket connection right before stop fails so
        // enter()'s rollback write encounters a genuine NOT_SENT.
        const connToDrop = activeConn;
        if (connToDrop && !connToDrop.destroyed) {
          await new Promise<void>((resolve) => {
            connToDrop.once("close", () => resolve());
            connToDrop.destroy();
          });
        }
        await new Promise((r) => setTimeout(r, 25));
        throw new Error("installer stop failed while bridge disconnected");
      });

      const ctrl = new GatewayModeController({
        resolveTargets: () => ({
          ...fake.targets,
          daemon,
        }),
      });

      await daemon.start(ctx);
      await ctrl.start(ctx);
      try {
        await vi.waitFor(
          () => {
            expect(connectionCount).toBe(1);
            expect(daemon.state()).toBe("ready");
          },
          { timeout: 3_000 },
        );

        // 1. enter() ACKs gateway_only -> stopLocalServices throws & drops bridge
        // -> rollback daemon_mode.set("full") returns NOT_SENT!
        const enterRes = await ctrl.enter();
        expect(enterRes.ok).toBe(false);
        if (!enterRes.ok) {
          expect(enterRes.message).toContain(
            "installer stop failed while bridge disconnected",
          );
          expect(enterRes.message).toContain("Rollback incomplete");
        }
        expect(daemonMode).toBe("gateway_only");
        expect(modeSwitchRequests).toEqual([{ conn: 1, mode: "gateway_only" }]);
        // Must preserve confirmed gateway_only state rather than falsely resetting
        // phase/config to "full" and stranding the daemon in gateway_only!
        expect(ctrl.getState().phase).toBe("gateway");
        expect(ctrl.getState().appMode).toBe("gateway");
        expect(ctrl.getState().serviceReconcileVerified).toBe(false);
        expect(ctrl.getState().stoppedServicesCount).toBe(0);
        expect(ctrl.getState().estimatedSavedBytes).toBe(0);
        expect(config.get().appMode).toBe("gateway");
        expect(fake.getRecoveryHeld()).toBe(1);
        expect(fake.events).not.toContain("win:full:keep");

        // 2. Wait for real Unix socket bridge automatic reconnect.
        await vi.waitFor(() => expect(connectionCount).toBe(2), {
          timeout: 3_000,
        });
        await new Promise((r) => setTimeout(r, 30));
        // No stale queued daemon_mode.set was replayed automatically on reconnect.
        expect(daemonMode).toBe("gateway_only");

        // 3. Call exit() after reconnect: MUST genuinely send and confirm "full"!
        const exitRes = await ctrl.exit();
        expect(exitRes.ok).toBe(true);
        expect(daemonMode).toBe("full");
        expect(modeSwitchRequests).toEqual([
          { conn: 1, mode: "gateway_only" },
          { conn: 2, mode: "full" },
        ]);
        expect(ctrl.getState().phase).toBe("full");
        expect(ctrl.getState().appMode).toBe("full");
        expect(ctrl.getState().lastError).toBeUndefined();
        expect(config.get().appMode).toBe("full");
        expect(fake.getRecoveryHeld()).toBe(0);
      } finally {
        await ctrl.stop();
        await daemon.stop("quit");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("never early-returns in exit() when enter() rollback left unconfirmed daemon mode in phase='full' (P1-1)", async () => {
    const { ctx, config } = createTestContext("full");
    const fake = createFakeTargets();
    fake.setStopServicesErr(new Error("stop-services failed"));

    let daemonMode: "full" | "gateway_only" = "full";
    let failRollbackFull = true;
    const sentModes: Array<"full" | "gateway_only"> = [];

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          running: () => 0,
          modelInvokes: () => 0,
          setDaemonMode: vi.fn(async (mode) => {
            sentModes.push(mode);
            if (mode === "gateway_only") {
              daemonMode = "gateway_only";
              return { ok: true, mode };
            }
            if (failRollbackFull) {
              return {
                ok: false,
                errorCode: "ACK_TIMEOUT" as const,
                error: "rollback ACK timed out",
              };
            }
            daemonMode = "full";
            return { ok: true, mode };
          }),
          getDaemonMode: vi.fn(async () => {
            throw new Error("control socket unreachable");
          }),
        },
      }),
    });
    await ctrl.start(ctx);

    // Rollback gets ACK_TIMEOUT + failed readback -> phase returns to "full",
    // but degradedDaemonModePendingFull stays armed!
    const failedEnter = await ctrl.enter();
    expect(failedEnter.ok).toBe(false);
    expect(ctrl.getState().phase).toBe("full");
    expect(config.get().appMode).toBe("full");
    expect(daemonMode).toBe("gateway_only");

    // Calling exit() while bridge is still broken MUST NOT early-return ok:true!
    const retryWhileDown = await ctrl.exit();
    expect(retryWhileDown.ok).toBe(false);
    expect(daemonMode).toBe("gateway_only");

    // Once bridge recovers, calling exit() genuinely sends and confirms "full"!
    failRollbackFull = false;
    const recovered = await ctrl.exit();
    expect(recovered.ok).toBe(true);
    expect(daemonMode).toBe("full");
    expect(sentModes).toEqual(["gateway_only", "full", "full", "full"]);
    expect(ctrl.getState().phase).toBe("full");
    expect(ctrl.getState().lastError).toBeUndefined();
  });

  it("dynamically recomputes stoppedServicesCount and estimatedSavedBytes when teamhub.json becomes 0-byte unknown after healthy cold boot (P1-2)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "linger-gw-p1-2-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const instRoot = instanceRoot({ name: "desktop", home });
    mkdirSync(path.join(instRoot, "native", "processes"), {
      recursive: true,
      mode: 0o700,
    });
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

    const resourceManager = new ResourceManagerBridge({
      requestDaemon: async () => ({ status: 200, body: {} }),
      getAppMetrics: () => [],
      resolveLocalServerHome: () => home,
      homeDir: home,
    });

    const { ctx, bus } = createTestContext("gateway");
    const fake = createFakeTargets();
    const ctrl = new GatewayModeController({
      resourceManager,
      resolveTargets: () => fake.targets,
      now: () => "2026-12-22T00:00:00.000Z",
    });

    await ctrl.start(ctx);
    // Healthy cold boot: all 6 services verified stopped -> 720 MiB saved.
    expect(ctrl.getState().stoppedServicesCount).toBe(6);
    expect(ctrl.getState().stoppedServices).toEqual([
      ...GATEWAY_STOPPED_SERVICES,
    ]);
    expect(ctrl.getState().estimatedSavedBytes).toBe(720 * 1024 * 1024);

    // Dynamically truncate teamhub.json to 0 bytes -> ResourceManagerBridge marks
    // teamhub as status="unknown". Controller MUST drop teamhub from stopped count
    // and recompute estimatedSavedBytes below 720 MiB (5 * 120 MiB = 600 MiB)!
    let changedEvents = 0;
    bus.on("gateway-mode.changed", () => {
      changedEvents += 1;
    });
    writeFileSync(
      path.join(instRoot, "native", "processes", "teamhub.json"),
      "",
      { mode: 0o600 },
    );

    const refreshed = await ctrl.refreshResourceState();
    expect(changedEvents).toBe(1);
    expect(refreshed.stoppedServicesCount).toBe(5);
    expect(refreshed.stoppedServices).not.toContain("teamhub");
    expect(refreshed.estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(refreshed.estimatedSavedBytes).toBeLessThan(720 * 1024 * 1024);

    // Also verify hot-enter per-service RSS baseline excludes a service that later
    // becomes unknown instead of crediting its measured memory!
    const { ctx: hotCtx } = createTestContext("full");
    const hotFake = createFakeTargets();
    const hotCtrl = new GatewayModeController({
      resourceManager: {
        getSnapshot: vi.fn(async () => ({
          summary: { totalLingerXMemoryBytes: 1_200 * 1024 * 1024 },
          coreServices: [
            { id: "postgres", running: true, memoryBytes: 100 * 1024 * 1024 },
            { id: "teamhub", running: true, memoryBytes: 240 * 1024 * 1024 },
            {
              id: "node-services",
              running: true,
              memoryBytes: 160 * 1024 * 1024,
            },
            { id: "web", running: true, memoryBytes: 60 * 1024 * 1024 },
            { id: "livekit", running: true, memoryBytes: 80 * 1024 * 1024 },
            { id: "rustxng", running: true, memoryBytes: 40 * 1024 * 1024 },
          ],
        })),
      },
      resolveTargets: () => hotFake.targets,
    });
    await hotCtrl.start(hotCtx);
    const hotEntered = await hotCtrl.enter();
    expect(hotEntered.ok).toBe(true);
    // 680 MiB services + 180 MiB SPA = 860 MiB.
    expect(hotCtrl.getState().estimatedSavedBytes).toBe(860 * 1024 * 1024);

    const afterUnknown = hotCtrl.syncResourceSnapshot({
      coreServices: [
        { id: "postgres", running: false, status: "stopped", memoryBytes: 0 },
        {
          id: "teamhub",
          running: false,
          status: "unknown",
          inspectionError: "Invalid native process identity record",
          memoryBytes: null,
        },
        {
          id: "node-services",
          running: false,
          status: "stopped",
          memoryBytes: 0,
        },
        { id: "web", running: false, status: "stopped", memoryBytes: 0 },
        { id: "livekit", running: false, status: "stopped", memoryBytes: 0 },
        { id: "rustxng", running: false, status: "stopped", memoryBytes: 0 },
      ],
    });
    // Excludes teamhub's 240 MiB + 1/6 of 180 MiB SPA (30 MiB) => 590 MiB.
    expect(afterUnknown.stoppedServicesCount).toBe(5);
    expect(afterUnknown.stoppedServices).not.toContain("teamhub");
    expect(afterUnknown.estimatedSavedBytes).toBe(590 * 1024 * 1024);
  });

  it("drops stale out-of-order IPC and cross-channel resource snapshots via monotonic seq and never lets failed requests advance seq (Round-6 P1)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r6-seq-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const instRoot = instanceRoot({ name: "desktop", home });
    mkdirSync(path.join(instRoot, "native", "processes"), {
      recursive: true,
      mode: 0o700,
    });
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

    const realBridge = new ResourceManagerBridge({
      requestDaemon: async () => ({ status: 200, body: {} }),
      getAppMetrics: () => [],
      resolveLocalServerHome: () => home,
      homeDir: home,
    });

    const { ctx, bus } = createTestContext("gateway");
    const fake = createFakeTargets();
    const ctrl = new GatewayModeController({
      resourceManager: realBridge,
      resolveTargets: () => fake.targets,
      now: () => "2026-12-22T02:00:00.000Z",
    });
    await ctrl.start(ctx);
    expect(ctrl.getState().stoppedServicesCount).toBe(6);
    expect(ctrl.getState().estimatedSavedBytes).toBe(720 * 1024 * 1024);

    // 1. Concurrent IPC snapshots: delayed healthy A starts first, teamhub.json
    // is truncated to 0 bytes, fresher B resolves first (5/6, 600 MiB), then A
    // resolves later and MUST be dropped without overwriting controller state!
    let releaseDelayedA!: () => void;
    const delayedAGate = new Promise<void>((resolve) => {
      releaseDelayedA = resolve;
    });
    let callIdx = 0;
    let shouldFailNext = false;
    const controllableBridge = {
      getHealth: () => realBridge.getHealth(),
      getSnapshot: async () => {
        callIdx += 1;
        if (shouldFailNext) {
          shouldFailNext = false;
          throw new Error("transient snapshot IPC error");
        }
        const snap = await realBridge.getSnapshot();
        if (callIdx === 1) {
          // Hold healthy 6/6 snapshot A until after B completes.
          await delayedAGate;
        }
        return snap;
      },
      runAction: realBridge.runAction.bind(realBridge),
      getPolicy: realBridge.getPolicy.bind(realBridge),
      setPolicy: realBridge.setPolicy.bind(realBridge),
      exportSnapshot: realBridge.exportSnapshot.bind(realBridge),
    } as unknown as ResourceManagerBridge;

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerResourceManagerIpcHandlers(
      (channel, handler) => {
        handlers.set(channel, handler);
      },
      (v) => v,
      controllableBridge,
      {
        begin: () => ctrl.beginResourceSnapshotSync(),
        apply: (snapshot, seq) => {
          ctrl.syncResourceSnapshot(snapshot, seq);
        },
      },
    );
    const invokeGetSnapshot = handlers.get(IPC.resourcesGetSnapshot)!;

    let changedCount = 0;
    bus.on("gateway-mode.changed", () => {
      changedCount += 1;
    });

    // Fire delayed A while teamhub.json is still healthy (6/6).
    const reqA = invokeGetSnapshot() as Promise<unknown>;
    await new Promise((r) => setTimeout(r, 20));

    // Truncate teamhub.json to 0 bytes -> fire fresher B which completes first.
    writeFileSync(
      path.join(instRoot, "native", "processes", "teamhub.json"),
      "",
      { mode: 0o600 },
    );
    await invokeGetSnapshot();

    expect(ctrl.getState().stoppedServicesCount).toBe(5);
    expect(ctrl.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrl.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(changedCount).toBe(1);

    // Release delayed stale A (6/6) -> MUST NOT revert controller to 6/6 or 720 MiB!
    releaseDelayedA();
    await reqA;

    expect(ctrl.getState().stoppedServicesCount).toBe(5);
    expect(ctrl.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrl.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(changedCount).toBe(1);

    // 2. Failed newer request MUST NOT advance latestAppliedSeq so a valid
    // in-flight request still updates the controller when it resolves!
    rmSync(path.join(instRoot, "native", "processes", "teamhub.json"), {
      force: true,
    });
    let releaseValidC!: () => void;
    const validCGate = new Promise<void>((resolve) => {
      releaseValidC = resolve;
    });
    const origGetSnapshot = controllableBridge.getSnapshot;
    let cStarted = false;
    controllableBridge.getSnapshot = async () => {
      if (!cStarted) {
        cStarted = true;
        const snap = await realBridge.getSnapshot();
        await validCGate;
        return snap;
      }
      return origGetSnapshot();
    };

    const reqC = invokeGetSnapshot() as Promise<unknown>;
    await new Promise((r) => setTimeout(r, 20));

    // Fire failing newer request D while C is still in flight.
    shouldFailNext = true;
    await expect(invokeGetSnapshot()).rejects.toThrow(
      "transient snapshot IPC error",
    );

    // Release valid C (repaired 6/6) -> MUST still apply because failed D did
    // not advance latestAppliedSeq!
    releaseValidC();
    await reqC;
    expect(ctrl.getState().stoppedServicesCount).toBe(6);
    expect(ctrl.getState().estimatedSavedBytes).toBe(720 * 1024 * 1024);

    // 3. Cross-channel race: IPC starts stale seq, direct refreshResourceState()
    // starts newer seq and finishes first after truncating teamhub.json again ->
    // stale IPC snapshot MUST be rejected by controller!
    const staleSeq = ctrl.beginResourceSnapshotSync();
    const staleSnap = await realBridge.getSnapshot();
    writeFileSync(
      path.join(instRoot, "native", "processes", "teamhub.json"),
      "",
      { mode: 0o600 },
    );
    const freshState = await ctrl.refreshResourceState();
    expect(freshState.stoppedServicesCount).toBe(5);
    expect(freshState.estimatedSavedBytes).toBe(600 * 1024 * 1024);

    ctrl.syncResourceSnapshot(staleSnap, staleSeq);
    expect(ctrl.getState().stoppedServicesCount).toBe(5);
    expect(ctrl.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrl.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
  });

  it("never lets a timed-out cold-boot probe block an earlier valid IPC snapshot, adopts newer snapshots arriving mid-cold-boot, and preserves stats on failed/timed-out refreshResourceState (Round-7 P1)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r7-seq-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const instRoot = instanceRoot({ name: "desktop", home });
    mkdirSync(path.join(instRoot, "native", "processes"), {
      recursive: true,
      mode: 0o700,
    });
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

    const realBridge = new ResourceManagerBridge({
      requestDaemon: async () => ({ status: 200, body: {} }),
      getAppMetrics: () => [],
      resolveLocalServerHome: () => home,
      homeDir: home,
    });

    // Scenario 1: Cold-boot probe times out (1500ms) while an earlier valid IPC
    // snapshot (5/6, 600 MiB) was already in flight -> timed-out cold-boot probe
    // MUST NOT advance latestAppliedResourceSnapshotSeq and block the earlier IPC!
    writeFileSync(
      path.join(instRoot, "native", "processes", "teamhub.json"),
      "",
      { mode: 0o600 },
    );
    const { ctx: ctx1 } = createTestContext("gateway");
    const fake1 = createFakeTargets();
    let releaseHungColdBoot!: () => void;
    const hungColdBoot = new Promise<never>(() => {
      releaseHungColdBoot = () => undefined;
    });
    const ctrl1 = new GatewayModeController({
      resourceManager: {
        getSnapshot: () => hungColdBoot,
      },
      resolveTargets: () => fake1.targets,
      now: () => "2026-12-22T02:10:00.000Z",
    });

    // Earlier IPC allocates seq=1 before cold-boot probe allocates seq=2 and times out.
    const earlierIpcSeq = ctrl1.beginResourceSnapshotSync();
    const earlierIpcSnap = await realBridge.getSnapshot();
    await ctrl1.start(ctx1);
    releaseHungColdBoot();

    // Cold boot timed out -> fallback 6/6, 720 MiB without advancing seq.
    expect(ctrl1.getState().phase).toBe("gateway");
    expect(ctrl1.getState().resourceSnapshotSeq).toBeUndefined();

    // Earlier valid IPC snapshot (seq=1, 5/6 + 1 unknown, 600 MiB) now resolves ->
    // MUST apply cleanly instead of being dropped by the timed-out cold-boot seq!
    ctrl1.syncResourceSnapshot(earlierIpcSnap, earlierIpcSeq);
    expect(ctrl1.getState().stoppedServicesCount).toBe(5);
    expect(ctrl1.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrl1.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(ctrl1.getState().resourceSnapshotSeq).toBe(earlierIpcSeq);

    // Scenario 2: During cold boot (phase still "full"), cold-boot probe A (seq=1)
    // captures stale healthy 6/6 and pauses, then teamhub.json is truncated and
    // newer IPC B (seq=2) completes with 5/6, 600 MiB BEFORE cold boot finishes ->
    // cold boot MUST adopt B instead of reverting to stale A!
    rmSync(path.join(instRoot, "native", "processes", "teamhub.json"), {
      force: true,
    });
    const { ctx: ctx2 } = createTestContext("gateway");
    const fake2 = createFakeTargets();
    let releaseColdBootProbeA!: () => void;
    const coldBootProbeAGate = new Promise<void>((resolve) => {
      releaseColdBootProbeA = resolve;
    });
    let markColdBootProbeStarted!: () => void;
    const coldBootProbeStarted = new Promise<void>((resolve) => {
      markColdBootProbeStarted = resolve;
    });

    const ctrl2 = new GatewayModeController({
      resourceManager: {
        getSnapshot: async () => {
          const snap = await realBridge.getSnapshot();
          markColdBootProbeStarted();
          await coldBootProbeAGate;
          return snap;
        },
      },
      resolveTargets: () => fake2.targets,
      now: () => "2026-12-22T02:11:00.000Z",
    });

    const startPromise2 = ctrl2.start(ctx2);
    await coldBootProbeStarted;
    // Cold boot is mid-flight (phase still "full"). Truncate teamhub.json and
    // deliver newer IPC snapshot B (seq=2) before cold-boot probe A (seq=1) finishes.
    expect(ctrl2.getState().phase).toBe("full");
    writeFileSync(
      path.join(instRoot, "native", "processes", "teamhub.json"),
      "",
      { mode: 0o600 },
    );
    const newerIpcSeq = ctrl2.beginResourceSnapshotSync();
    const newerIpcSnap = await realBridge.getSnapshot();
    ctrl2.syncResourceSnapshot(newerIpcSnap, newerIpcSeq);

    // Now let stale cold-boot probe A finish and converge cold boot.
    releaseColdBootProbeA();
    await startPromise2;

    expect(ctrl2.getState().phase).toBe("gateway");
    expect(ctrl2.getState().stoppedServicesCount).toBe(5);
    expect(ctrl2.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrl2.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(ctrl2.getState().resourceSnapshotSeq).toBe(newerIpcSeq);

    // Scenario 3: refreshResourceState() rejection or timeout MUST NOT clear
    // existing valid stats and MUST NOT advance latestAppliedResourceSnapshotSeq
    // to block an earlier in-flight IPC snapshot.
    rmSync(path.join(instRoot, "native", "processes", "teamhub.json"), {
      force: true,
    });
    const { ctx: ctx3 } = createTestContext("gateway");
    const fake3 = createFakeTargets();
    let probeMode: "ok" | "reject" | "timeout" = "ok";
    const ctrl3 = new GatewayModeController({
      resourceManager: {
        getSnapshot: () => {
          if (probeMode === "reject") {
            return Promise.reject(new Error("daemon snapshot error"));
          }
          if (probeMode === "timeout") {
            return new Promise<never>(() => {});
          }
          return realBridge.getSnapshot();
        },
      },
      resolveTargets: () => fake3.targets,
      now: () => "2026-12-22T02:12:00.000Z",
    });
    await ctrl3.start(ctx3);
    expect(ctrl3.getState().stoppedServicesCount).toBe(6);
    expect(ctrl3.getState().estimatedSavedBytes).toBe(720 * 1024 * 1024);
    const initialSeq3 = ctrl3.getState().resourceSnapshotSeq!;

    // Earlier IPC starts while teamhub.json becomes 0-byte.
    writeFileSync(
      path.join(instRoot, "native", "processes", "teamhub.json"),
      "",
      { mode: 0o600 },
    );
    const inflightIpcSeq = ctrl3.beginResourceSnapshotSync();
    const inflightIpcSnap = await realBridge.getSnapshot();

    // Direct refreshResourceState() rejects -> MUST preserve 6/6, 720 MiB and initialSeq3.
    probeMode = "reject";
    await ctrl3.refreshResourceState();
    expect(ctrl3.getState().stoppedServicesCount).toBe(6);
    expect(ctrl3.getState().estimatedSavedBytes).toBe(720 * 1024 * 1024);
    expect(ctrl3.getState().resourceSnapshotSeq).toBe(initialSeq3);

    // Direct refreshResourceState() times out -> MUST still preserve 6/6, 720 MiB and initialSeq3.
    probeMode = "timeout";
    await ctrl3.refreshResourceState();
    expect(ctrl3.getState().stoppedServicesCount).toBe(6);
    expect(ctrl3.getState().estimatedSavedBytes).toBe(720 * 1024 * 1024);
    expect(ctrl3.getState().resourceSnapshotSeq).toBe(initialSeq3);

    // Earlier in-flight IPC (inflightIpcSeq < failed/timed-out refreshResourceState seqs)
    // now resolves -> MUST STILL APPLY because neither failure advanced latestApplied!
    ctrl3.syncResourceSnapshot(inflightIpcSnap, inflightIpcSeq);
    expect(ctrl3.getState().stoppedServicesCount).toBe(5);
    expect(ctrl3.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrl3.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(ctrl3.getState().resourceSnapshotSeq).toBe(inflightIpcSeq);
  });

  it("retains valid IPC seq=1 completed BEFORE start() and adopts it when cold-boot probe rejects or times out (Round-8 P1)", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r8-prestart-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const instRoot = instanceRoot({ name: "desktop", home });
    mkdirSync(path.join(instRoot, "native", "processes"), {
      recursive: true,
      mode: 0o700,
    });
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
    writeFileSync(
      path.join(instRoot, "native", "processes", "teamhub.json"),
      "",
      { mode: 0o600 },
    );

    const realBridge = new ResourceManagerBridge({
      requestDaemon: async () => ({ status: 200, body: {} }),
      getAppMetrics: () => [],
      resolveLocalServerHome: () => home,
      homeDir: home,
    });
    const preStartSnap = await realBridge.getSnapshot();

    // Case A: IPC seq=1 completes BEFORE start() is called, then cold-boot probe rejects.
    const { ctx: ctxReject } = createTestContext("gateway");
    const fakeReject = createFakeTargets();
    const ctrlReject = new GatewayModeController({
      resourceManager: {
        getSnapshot: () => Promise.reject(new Error("cold boot probe failed")),
      },
      resolveTargets: () => fakeReject.targets,
      now: () => "2026-12-22T02:25:00.000Z",
    });

    const seqBeforeStartA = ctrlReject.beginResourceSnapshotSync();
    expect(seqBeforeStartA).toBe(1);
    ctrlReject.syncResourceSnapshot(preStartSnap, seqBeforeStartA);

    await ctrlReject.start(ctxReject);
    expect(ctrlReject.getState().phase).toBe("gateway");
    expect(ctrlReject.getState().stoppedServicesCount).toBe(5);
    expect(ctrlReject.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrlReject.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(ctrlReject.getState().resourceSnapshotSeq).toBe(1);

    // Case B: IPC seq=1 completes BEFORE start() is called, then cold-boot probe times out (1500ms).
    const { ctx: ctxTimeout } = createTestContext("gateway");
    const fakeTimeout = createFakeTargets();
    const ctrlTimeout = new GatewayModeController({
      resourceManager: {
        getSnapshot: () => new Promise<never>(() => {}),
      },
      resolveTargets: () => fakeTimeout.targets,
      now: () => "2026-12-22T02:26:00.000Z",
    });

    const seqBeforeStartB = ctrlTimeout.beginResourceSnapshotSync();
    expect(seqBeforeStartB).toBe(1);
    ctrlTimeout.syncResourceSnapshot(preStartSnap, seqBeforeStartB);

    await ctrlTimeout.start(ctxTimeout);
    expect(ctrlTimeout.getState().phase).toBe("gateway");
    expect(ctrlTimeout.getState().stoppedServicesCount).toBe(5);
    expect(ctrlTimeout.getState().stoppedServices).not.toContain("teamhub");
    expect(ctrlTimeout.getState().estimatedSavedBytes).toBe(600 * 1024 * 1024);
    expect(ctrlTimeout.getState().resourceSnapshotSeq).toBe(1);
  });

  it("cold-boots zero-DB standalone gateway without touching LocalServer recovery or reporting fake stopped services", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-standalone-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    const prepareStandalone = vi.fn(async () => undefined);
    const ensureStandalone = vi.fn(async () => true);

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        localServer: {
          ...fake.targets.localServer!,
          prepareStandaloneLocalModelsRuntime: prepareStandalone,
        },
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: ensureStandalone,
        },
      }),
      now: () => "2026-12-27T01:00:00.000Z",
    });

    await ctrl.start(ctx);
    expect(ctrl.getState()).toMatchObject({
      appMode: "gateway",
      installKind: "standalone",
      phase: "gateway",
      stoppedServicesCount: 0,
      stoppedServices: [],
      estimatedSavedBytes: 0,
    });
    expect(prepareStandalone).toHaveBeenCalledTimes(1);
    expect(ensureStandalone).toHaveBeenCalledTimes(1);
    expect(fake.targets.localServer!.suspendRecovery).not.toHaveBeenCalled();
    expect(
      fake.targets.localServer!.reconcileGatewayModeStrayServices,
    ).not.toHaveBeenCalled();

    // Syncing a resource snapshot in standalone mode must never invent stopped services.
    ctrl.syncResourceSnapshot({
      coreServices: [{ id: "postgres", running: false, memoryBytes: 0 }],
    });
    expect(ctrl.getState().stoppedServicesCount).toBe(0);
    expect(ctrl.getState().estimatedSavedBytes).toBe(0);
  });

  it("supports enterStandaloneGateway with rollback on daemon failure, lossless upgradeStandaloneToFull, and completeStandaloneUpgrade", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-upgrade-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"));
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    let daemonReady = false;
    const ensureStandalone = vi.fn(async () => daemonReady);
    const stopStandalone = vi.fn(async () => undefined);
    const openForStandaloneUpgrade = vi.fn();

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: ensureStandalone,
          stopStandaloneGateway: stopStandalone,
        },
        setupWindow: { openForStandaloneUpgrade },
      }),
      now: () => "2026-12-27T01:05:00.000Z",
    });
    await ctrl.start(ctx);

    // Failure rolls back standaloneGatewaySetup, appMode, AND stops spawned standalone daemon (P2-2).
    const failed = await ctrl.enterStandaloneGateway();
    expect(failed.ok).toBe(false);
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);
    expect(stopStandalone).toHaveBeenCalledWith("standalone_enter_rollback");

    // Success transitions cleanly to standalone zero-DB gateway.
    daemonReady = true;
    const entered = await ctrl.enterStandaloneGateway();
    expect(entered.ok).toBe(true);
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrl.getState().installKind).toBe("standalone");
    expect(ctrl.getState().stoppedServicesCount).toBe(0);

    // exit() refuses standalone mode until full LingerX is initialized.
    const directExit = await ctrl.exit();
    expect(directExit.ok).toBe(false);
    if (!directExit.ok) expect(directExit.code).toBe("INVALID_REQUEST");

    // upgradeStandaloneToFull opens Setup WITHOUT mutating standalone config (lossless cancel).
    const opened = await ctrl.upgradeStandaloneToFull();
    expect(opened.ok).toBe(true);
    expect(openForStandaloneUpgrade).toHaveBeenCalledTimes(1);
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(config.get().appMode).toBe("gateway");

    // Calling completeStandaloneUpgrade before enrollment completes MUST fail closed.
    const unenrolledUpgrade = await ctrl.completeStandaloneUpgrade();
    expect(unenrolledUpgrade.ok).toBe(false);
    if (!unenrolledUpgrade.ok) {
      expect(unenrolledUpgrade.code).toBe("INVALID_REQUEST");
    }
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(config.get().appMode).toBe("gateway");
    expect(ctrl.getState().installKind).toBe("standalone");
    expect(ctrl.getState().phase).toBe("gateway");

    // Simulate completed enrollment before finalizing standalone upgrade.
    config.update({ computerId: "cmp_enrolled", localServer: true });
    stopStandalone.mockClear();

    // P2-4: If restoring coreModules fails during completeStandaloneUpgrade,
    // config and state MUST stay cleanly in standalone gateway (no premature commit).
    vi.mocked(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).mockRejectedValueOnce(new Error("core module resume failed"));
    const failedUpgrade = await ctrl.completeStandaloneUpgrade();
    expect(failedUpgrade.ok).toBe(false);
    expect(stopStandalone).toHaveBeenCalledWith("standalone_upgrade_complete");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(config.get().appMode).toBe("gateway");
    expect(ctrl.getState().installKind).toBe("standalone");
    expect(ctrl.getState().phase).toBe("gateway");

    // completeStandaloneUpgrade stops standalone daemon, restores modules, and exits console BEFORE committing config.
    const completed = await ctrl.completeStandaloneUpgrade();
    expect(completed.ok).toBe(true);
    expect(stopStandalone).toHaveBeenCalledTimes(2);
    expect(config.get().standaloneGatewaySetup).toBe(false);
    expect(config.get().appMode).toBe("full");
    expect(ctrl.getState().appMode).toBe("full");
    expect(ctrl.getState().installKind).toBe("managed");
    expect(ctrl.getState().phase).toBe("full");
    expect(fake.targets.windows!.exitGatewayConsole).toHaveBeenCalledTimes(1);
    expect(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).toHaveBeenLastCalledWith(false);
  });

  it("fails closed in completeStandaloneUpgrade when unenrolled, when stopping standalone daemon fails, or when enrollment clears mid-upgrade (#2686)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-upgrade-2686-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    const callOrder: string[] = [];
    let stopImpl: (reason?: string) => Promise<void> = async () => {
      callOrder.push(
        `stop:${config.get().appMode}:${String(config.get().standaloneGatewaySetup)}`,
      );
    };
    const stopStandalone = vi.fn((reason?: string) => stopImpl(reason));
    const ensureStandalone = vi.fn(async () => true);

    vi.mocked(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).mockImplementation(async (suspended) => {
      callOrder.push(`modules:${suspended ? "suspend" : "restore"}`);
    });
    vi.mocked(fake.targets.windows!.exitGatewayConsole).mockImplementation(
      () => {
        callOrder.push(
          `exitConsole:${config.get().appMode}:${String(config.get().standaloneGatewaySetup)}`,
        );
      },
    );

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: ensureStandalone,
          stopStandaloneGateway: stopStandalone,
        },
      }),
      now: () => "2026-12-27T02:00:00.000Z",
    });
    await ctrl.start(ctx);
    expect(ctrl.getState()).toMatchObject({
      appMode: "gateway",
      installKind: "standalone",
      phase: "gateway",
    });
    callOrder.length = 0;

    // 1. Unenrolled (computerId & localServer undefined) -> fail closed, no mutations, no daemon stop.
    const unenrolled = await ctrl.completeStandaloneUpgrade();
    expect(unenrolled.ok).toBe(false);
    if (!unenrolled.ok) expect(unenrolled.code).toBe("INVALID_REQUEST");
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrl.getState().appMode).toBe("gateway");
    expect(ctrl.getState().installKind).toBe("standalone");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(stopStandalone).not.toHaveBeenCalled();
    expect(fake.targets.windows!.exitGatewayConsole).not.toHaveBeenCalled();

    // 2. Partial setup (localServer=true, blank computerId) -> STILL fail closed.
    config.update({ localServer: true, computerId: "   " });
    const blankComputer = await ctrl.completeStandaloneUpgrade();
    expect(blankComputer.ok).toBe(false);
    if (!blankComputer.ok) expect(blankComputer.code).toBe("INVALID_REQUEST");
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrl.getState().installKind).toBe("standalone");
    expect(stopStandalone).not.toHaveBeenCalled();

    // 3. Enrolled, but stopping standalone daemon fails -> fail closed (no split-brain full commit).
    config.update({ computerId: "cmp_2686_enrolled", localServer: true });
    stopImpl = async () => {
      throw new Error("standalone daemon refused shutdown");
    };
    const stopFailed = await ctrl.completeStandaloneUpgrade();
    expect(stopFailed.ok).toBe(false);
    if (!stopFailed.ok) {
      expect(stopFailed.code).toBe("TRANSITION_FAILED");
      expect(stopFailed.message).toContain(
        "standalone daemon refused shutdown",
      );
    }
    expect(stopStandalone).toHaveBeenCalledTimes(1);
    expect(stopStandalone).toHaveBeenCalledWith("standalone_upgrade_complete");
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrl.getState().appMode).toBe("gateway");
    expect(ctrl.getState().installKind).toBe("standalone");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(callOrder).toEqual([]);

    // 4. Enrolled when called, but enrollment is cleared while stopStandaloneGateway is awaiting -> abort!
    stopImpl = async () => {
      callOrder.push("stop:before-unenroll");
      config.update({ computerId: undefined });
    };
    const clearedMidStop = await ctrl.completeStandaloneUpgrade();
    expect(clearedMidStop.ok).toBe(false);
    if (!clearedMidStop.ok) expect(clearedMidStop.code).toBe("INVALID_REQUEST");
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrl.getState().appMode).toBe("gateway");
    expect(ctrl.getState().installKind).toBe("standalone");
    expect(ctrl.getState().phase).toBe("gateway");
    expect(callOrder).toEqual(["stop:before-unenroll"]);
    expect(fake.targets.windows!.exitGatewayConsole).not.toHaveBeenCalled();

    // 5. Enrolled (including remote server where localServer=false) + concurrent duplicate calls:
    //    stops standalone daemon FIRST (once!), restores modules, exits console, then commits full/managed.
    config.update({ computerId: "cmp_2686_remote", localServer: false });
    callOrder.length = 0;
    stopStandalone.mockClear();
    let suspended = true;
    fake.targets.coreModules!.isGatewayModeSuspended = () => suspended;
    vi.mocked(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).mockImplementation(async (nextSuspended) => {
      suspended = nextSuspended;
      callOrder.push(`modules:${nextSuspended ? "suspend" : "restore"}`);
    });
    stopImpl = async () => {
      callOrder.push(
        `stop:${config.get().appMode}:${String(config.get().standaloneGatewaySetup)}`,
      );
    };

    const [firstRes, secondRes] = await Promise.all([
      ctrl.completeStandaloneUpgrade(),
      ctrl.completeStandaloneUpgrade(),
    ]);
    expect(firstRes.ok).toBe(true);
    expect(secondRes.ok).toBe(true);
    expect(stopStandalone).toHaveBeenCalledTimes(1);
    expect(stopStandalone).toHaveBeenCalledWith("standalone_upgrade_complete");
    expect(callOrder).toEqual([
      "stop:gateway:true",
      "modules:restore",
      "exitConsole:gateway:true",
    ]);
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);
    expect(ctrl.getState()).toMatchObject({
      appMode: "full",
      installKind: "managed",
      phase: "full",
    });
  });

  it("fails closed when daemon stop target is missing and waits for real standalone daemon exit across all 3 upgrade entry points (P1-1, P1-2)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-p1-1-2-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();

    // 1. Missing targets.daemon -> MUST fail closed (never silently pass ok: true).
    const ctrlNoDaemon = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: undefined,
      }),
      now: () => "2026-12-27T03:00:00.000Z",
    });
    await ctrlNoDaemon.start(ctx);
    config.update({ computerId: "cmp_no_daemon", localServer: false });

    const noDaemonRes = await ctrlNoDaemon.completeStandaloneUpgrade();
    expect(noDaemonRes.ok).toBe(false);
    if (!noDaemonRes.ok) {
      expect(noDaemonRes.code).toBe("TRANSITION_FAILED");
    }
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrlNoDaemon.getState()).toMatchObject({
      appMode: "gateway",
      installKind: "standalone",
      phase: "gateway",
    });

    // 2. Real ComputerDaemonModule: standalone child running after enrollment ->
    //    completeStandaloneUpgrade, exit, and upgradeStandaloneToFull MUST wait for
    //    confirmed child exit before committing full / standaloneGatewaySetup=false.
    for (const entryPoint of [
      "completeStandaloneUpgrade",
      "exit",
      "upgradeStandaloneToFull",
    ] as const) {
      const entryDir = mkdtempSync(
        path.join(os.tmpdir(), `linger-gw-entry-${entryPoint}-`),
      );
      tempDirs.push(entryDir);
      const entryConfig = new ConfigStore(path.join(entryDir, "config.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const entryCredentials = new CredentialStore(
        path.join(entryDir, "cred.json"),
      );
      const entryBus = new EventBus();
      const entryCtx: ModuleContext = {
        config: entryConfig,
        bus: entryBus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };
      let childPresent = false;
      let releaseChildExit!: () => void;
      const entryDaemon = new ComputerDaemonModule({
        directory: path.join(entryDir, "computer"),
        credentials: entryCredentials,
        env: {},
        stopGraceMs: 5_000,
        killFallbackMs: 5_000,
        spawn: () => {
          const exits: Array<(code: number | null, reason?: string) => void> =
            [];
          const lines: Array<(line: string) => void> = [];
          childPresent = true;
          const finishExit = () => {
            childPresent = false;
            for (const listener of exits.splice(0)) listener(0);
          };
          releaseChildExit = finishExit;
          queueMicrotask(() => {
            const statusFrame = JSON.stringify({
              type: "status",
              gateway_state: "gateway_only",
              active_operations: 0,
            });
            for (const listener of lines) listener(statusFrame);
          });
          return {
            mode: "stdio" as const,
            onExit: (listener) => {
              if (!childPresent) listener(0);
              else exits.push(listener);
            },
            onLine: (listener) => {
              lines.push(listener);
            },
            write: () => {},
            stop: () => {
              // Deliberately hold exit until test releases it.
            },
            kill: () => {
              finishExit();
            },
          };
        },
      });
      await entryDaemon.start(entryCtx);
      await vi.waitFor(() => expect(entryDaemon.state()).toBe("ready"));
      expect(childPresent).toBe(true);

      const entryFake = createFakeTargets();
      const entryCtrl = new GatewayModeController({
        resolveTargets: () => ({
          ...entryFake.targets,
          daemon: entryDaemon,
        }),
        now: () => "2026-12-27T03:05:00.000Z",
      });
      await entryCtrl.start(entryCtx);

      entryConfig.update({
        computerId: `cmp_real_${entryPoint}`,
        tenantId: "tenant_1",
        localServer: false,
      });

      let resolved = false;
      const invoke = () => {
        if (entryPoint === "completeStandaloneUpgrade") {
          return entryCtrl.completeStandaloneUpgrade();
        }
        if (entryPoint === "exit") {
          return entryCtrl.exit();
        }
        return entryCtrl.upgradeStandaloneToFull();
      };
      const upgradePromise = invoke().then((res) => {
        resolved = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(resolved).toBe(false);
      expect(childPresent).toBe(true);
      expect(entryConfig.get().appMode).toBe("gateway");
      expect(entryConfig.get().standaloneGatewaySetup).toBe(true);

      releaseChildExit();
      const upgradeRes = await upgradePromise;
      expect(upgradeRes.ok).toBe(true);
      expect(childPresent).toBe(false);
      expect(entryConfig.get().appMode).toBe("full");
      expect(entryConfig.get().standaloneGatewaySetup).toBe(false);
      expect(entryCtrl.getState()).toMatchObject({
        appMode: "full",
        installKind: "managed",
        phase: "full",
      });
      await entryDaemon.stop("quit");
    }

    // 3. Real EnrollmentModule + GatewayModeController (P1-2):
    //    Enrollment persists computerId WITHOUT prematurely flipping appMode or
    //    standaloneGatewaySetup, so failing stop or module restore keeps config
    //    aligned with gateway / standalone until completeStandaloneUpgrade succeeds.
    const enrollDir = mkdtempSync(
      path.join(os.tmpdir(), "linger-gw-enroll-p1-2-"),
    );
    tempDirs.push(enrollDir);
    const enrollConfig = new ConfigStore(path.join(enrollDir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
      serverUrl: "https://team.linger.example",
      localServer: false,
    });
    const enrollCredentials = new CredentialStore(
      path.join(enrollDir, "cred.json"),
    );
    const enrollBus = new EventBus();
    const tokenClaims = Buffer.from(
      JSON.stringify({
        runner_id: "cmp_enrolled_real",
        tenant_owners: [
          { tenant_id: "tenant_real", owner_actor_id: "actor_real" },
        ],
      }),
    ).toString("base64url");
    const enrollToken = `sr1.${tokenClaims}.${"s".repeat(43)}`;
    let challenge = "";
    const enrollFetch = (async (input: URL, init?: RequestInit) => {
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      if (input.pathname === "/v0/me") {
        return Response.json({
          actors: [
            { kind: "human", tenant_id: "tenant_real", id: "actor_real" },
          ],
          server_capabilities: ["local_computer_enrollment_daemon_id"],
        });
      }
      if (input.pathname.endsWith("/local-computer-enrollments")) {
        challenge = String(body?.code_challenge);
        return Response.json({
          enrollment_id: "enr_real",
          computer_id: "cmp_enrolled_real",
          authorization_code: "code_real",
          expires_at: "2026-12-28T00:00:00Z",
        });
      }
      const verifier = String(body?.code_verifier);
      if (
        createHash("sha256").update(verifier).digest("base64url") !== challenge
      ) {
        return new Response("{}", { status: 400 });
      }
      return Response.json({
        computer_id: "cmp_enrolled_real",
        tenant_id: "tenant_real",
        gateway_url: "wss://team.linger.example/v1/runner",
        gateway_token: enrollToken,
        credential_expires_at: "2027-01-01T00:00:00Z",
      });
    }) as typeof fetch;

    const enrollCtx: ModuleContext = {
      config: enrollConfig,
      bus: enrollBus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: <T>(name: string): T => {
        if (name === "WorkspaceGrants") {
          return { ensureDefault: async () => undefined } as T;
        }
        throw new Error(`unexpected ctx.get(${name})`);
      },
    };
    const enrollment = new EnrollmentModule({
      sessionCookie: async () => "teamhub_session=real",
      defaultDisplayName: "Desk",
      credentials: enrollCredentials,
      fetch: enrollFetch,
    });
    await enrollment.start(enrollCtx);

    const enrollFake = createFakeTargets();
    let failStop = true;
    const stopForEnroll = vi.fn(async () => {
      if (failStop) throw new Error("standalone stop failed after enroll");
    });
    const enrollCtrl = new GatewayModeController({
      resolveTargets: () => ({
        ...enrollFake.targets,
        daemon: {
          ...enrollFake.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: stopForEnroll,
        },
      }),
      now: () => "2026-12-27T03:10:00.000Z",
    });
    await enrollCtrl.start(enrollCtx);

    await enrollment.enroll();
    expect(enrollConfig.get().computerId).toBe("cmp_enrolled_real");
    expect(enrollConfig.get().appMode).toBe("gateway");
    expect(enrollConfig.get().standaloneGatewaySetup).toBe(true);

    // Standalone stop fails -> persisted config stays gateway + standaloneGatewaySetup=true.
    const stopFailAfterEnroll = await enrollCtrl.completeStandaloneUpgrade();
    expect(stopFailAfterEnroll.ok).toBe(false);
    expect(enrollConfig.get().appMode).toBe("gateway");
    expect(enrollConfig.get().standaloneGatewaySetup).toBe(true);
    expect(enrollCtrl.getState()).toMatchObject({
      appMode: "gateway",
      installKind: "standalone",
      phase: "gateway",
    });

    // Core modules restore fails -> persisted config STILL stays gateway + standaloneGatewaySetup=true.
    failStop = false;
    vi.mocked(
      enrollFake.targets.coreModules!.setGatewayModeSuspended,
    ).mockRejectedValueOnce(new Error("restore boom"));
    const restoreFailAfterEnroll = await enrollCtrl.completeStandaloneUpgrade();
    expect(restoreFailAfterEnroll.ok).toBe(false);
    expect(enrollConfig.get().appMode).toBe("gateway");
    expect(enrollConfig.get().standaloneGatewaySetup).toBe(true);
    expect(enrollCtrl.getState()).toMatchObject({
      appMode: "gateway",
      installKind: "standalone",
      phase: "gateway",
    });

    // Final retry succeeds -> commits appMode="full" and standaloneGatewaySetup=false atomically.
    const finalOk = await enrollCtrl.completeStandaloneUpgrade();
    expect(finalOk.ok).toBe(true);
    expect(enrollConfig.get().appMode).toBe("full");
    expect(enrollConfig.get().standaloneGatewaySetup).toBe(false);
    expect(enrollCtrl.getState()).toMatchObject({
      appMode: "full",
      installKind: "managed",
      phase: "full",
    });
    await enrollment.stop();
  });

  it("aborts and rolls back on concurrent computerId/mode mutations across awaits and enforces localServer target distinction (P2-2)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-p2-2-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    let stopAction: () => Promise<void> = async () => {};
    let moduleRestoreAction: (
      suspended: boolean,
    ) => Promise<void> = async () => {};
    let includeLocalServer = false;

    const stopStandalone = vi.fn(async () => {
      await stopAction();
    });
    const ensureStandalone = vi.fn(async () => true);
    vi.mocked(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).mockImplementation(async (suspended) => {
      await moduleRestoreAction(suspended);
    });

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        localServer: includeLocalServer ? fake.targets.localServer : undefined,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: ensureStandalone,
          stopStandaloneGateway: stopStandalone,
        },
      }),
      now: () => "2026-12-27T04:00:00.000Z",
    });
    await ctrl.start(ctx);

    // 1. Missing targets.localServer with localServer=true MUST fail closed BEFORE stopping daemon.
    config.update({
      computerId: "cmp_local_missing",
      localServer: true,
      serverUrl: "http://127.0.0.1:3000",
    });
    const missingLocalRes = await ctrl.completeStandaloneUpgrade();
    expect(missingLocalRes.ok).toBe(false);
    if (!missingLocalRes.ok) {
      expect(missingLocalRes.code).toBe("TRANSITION_FAILED");
      expect(missingLocalRes.message).toMatch(/local server/i);
    }
    expect(stopStandalone).not.toHaveBeenCalled();
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);

    // 2. Missing targets.localServer when localServer is undefined + loopback URL -> STILL fails closed.
    config.update({
      computerId: "cmp_loopback_missing",
      localServer: undefined,
      serverUrl: "http://127.0.0.1:3000",
    });
    const missingLoopbackRes = await ctrl.completeStandaloneUpgrade();
    expect(missingLoopbackRes.ok).toBe(false);
    expect(stopStandalone).not.toHaveBeenCalled();

    // 3. Concurrent computerId re-enrollment mid-stopStandaloneGateway -> aborts with INVALID_REQUEST.
    includeLocalServer = true;
    config.update({
      computerId: "cmp_v1",
      localServer: true,
      serverUrl: "http://127.0.0.1:3000",
    });
    stopAction = async () => {
      config.update({ computerId: "cmp_v2" });
    };
    const reEnrolledRes = await ctrl.completeStandaloneUpgrade();
    expect(reEnrolledRes.ok).toBe(false);
    if (!reEnrolledRes.ok) expect(reEnrolledRes.code).toBe("INVALID_REQUEST");
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrl.getState()).toMatchObject({
      appMode: "gateway",
      installKind: "standalone",
      phase: "gateway",
    });
    expect(fake.targets.windows!.exitGatewayConsole).not.toHaveBeenCalled();

    // 4. Concurrent mode mutation mid-module-restore -> aborts, rolls back modules,
    //    and MUST NOT overwrite appMode="gateway".
    stopAction = async () => {};
    config.update({
      computerId: "cmp_mode_race",
      localServer: false,
      appMode: "full",
      standaloneGatewaySetup: true,
    });
    const moduleCalls: boolean[] = [];
    moduleRestoreAction = async (suspended) => {
      moduleCalls.push(suspended);
      if (!suspended) {
        // Concurrent switch back to gateway while coreModules restore is awaiting.
        config.update({ appMode: "gateway" });
      }
    };
    const modeRaceRes = await ctrl.completeStandaloneUpgrade();
    expect(modeRaceRes.ok).toBe(false);
    if (!modeRaceRes.ok) expect(modeRaceRes.code).toBe("INVALID_REQUEST");
    expect(moduleCalls).toEqual([false, true]);
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(fake.targets.windows!.exitGatewayConsole).not.toHaveBeenCalled();

    // 5. Explicit remote server (localServer=false OR remote non-loopback serverUrl)
    //    with missing targets.localServer SUCCEEDS cleanly.
    includeLocalServer = false;
    moduleRestoreAction = async () => {};
    config.update({
      computerId: "cmp_remote_ok",
      localServer: undefined,
      serverUrl: "https://team.linger.example",
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const remoteRes = await ctrl.completeStandaloneUpgrade();
    expect(remoteRes.ok).toBe(true);
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);
    expect(ctrl.getState()).toMatchObject({
      appMode: "full",
      installKind: "managed",
      phase: "full",
    });
  });

  it("re-suspends already-restored core modules when setGatewayModeSuspended(false) fails mid-restore (P2-3)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-p2-3-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };

    let hudSuspended = false;
    let failTerminalRestore = true;
    const coreModules = new CoreModulesController({
      resolveTargets: () => ({
        hudIsland: {
          setModuleSuspended: (suspended) => {
            hudSuspended = suspended;
          },
          isEnabled: () => true,
        },
        herdrCore: {
          setModuleSuspended: async (suspended) => {
            if (!suspended && failTerminalRestore) {
              throw new Error("terminal workspace resume failed");
            }
          },
          isRunning: () => false,
        },
      }),
    });
    await coreModules.start(ctx);
    expect(hudSuspended).toBe(true);

    const fake = createFakeTargets();
    const stopStandalone = vi.fn(async () => undefined);
    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        coreModules,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: stopStandalone,
        },
      }),
      now: () => "2026-12-27T05:00:00.000Z",
    });
    await ctrl.start(ctx);
    expect(hudSuspended).toBe(true);

    config.update({ computerId: "cmp_partial_restore", localServer: false });

    // Partial restore: hudIsland restores to false, then herdrCore throws.
    // Rollback MUST invoke setGatewayModeSuspended(true) so hudSuspended returns to true!
    const failedRes = await ctrl.completeStandaloneUpgrade();
    expect(failedRes.ok).toBe(false);
    if (!failedRes.ok) {
      expect(failedRes.code).toBe("TRANSITION_FAILED");
      expect(failedRes.message).toContain("terminal workspace resume failed");
    }
    expect(hudSuspended).toBe(true);
    expect(coreModules.isGatewayModeSuspended()).toBe(true);
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(ctrl.getState()).toMatchObject({
      appMode: "gateway",
      installKind: "standalone",
      phase: "gateway",
    });

    // Retry once terminal workspace succeeds -> cleanly restores HUD and commits full mode.
    failTerminalRestore = false;
    const okRes = await ctrl.completeStandaloneUpgrade();
    expect(okRes.ok).toBe(true);
    expect(hudSuspended).toBe(false);
    expect(coreModules.isGatewayModeSuspended()).toBe(false);
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);
    await coreModules.stop();
  });

  it("preserves preferredInterfaceMode when exit({ preferredInterfaceMode: 'expert' }) delegates through standalone upgrade (P3-1)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-p3-1-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    const stopStandalone = vi.fn(async () => undefined);

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: stopStandalone,
        },
      }),
      now: () => "2026-12-27T06:00:00.000Z",
    });
    await ctrl.start(ctx);
    config.update({ computerId: "cmp_expert_exit", localServer: false });

    const exitRes = await ctrl.exit({ preferredInterfaceMode: "expert" });
    expect(exitRes.ok).toBe(true);
    expect(stopStandalone).toHaveBeenCalledWith("standalone_upgrade_complete");
    expect(fake.targets.windows!.exitGatewayConsole).toHaveBeenCalledWith({
      preferredInterfaceMode: "expert",
    });
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);
    expect(ctrl.getState()).toMatchObject({
      appMode: "full",
      installKind: "managed",
      phase: "full",
    });
  });

  it("routes completeStandaloneUpgrade, exit, and upgradeStandaloneToFull through mandatory standalone teardown when enrollment precedes controller start (R2 P1-3)", async () => {
    for (const initialAppMode of ["gateway", "full"] as const) {
      for (const entryPoint of [
        "completeStandaloneUpgrade",
        "exit",
        "upgradeStandaloneToFull",
      ] as const) {
        const dir = mkdtempSync(
          path.join(os.tmpdir(), `linger-gw-r2-p1-3-${initialAppMode}-`),
        );
        tempDirs.push(dir);
        // Enrollment already completed BEFORE GatewayModeController.start(ctx) runs:
        // computerId is populated while persisted standaloneGatewaySetup is still true.
        const config = new ConfigStore(path.join(dir, "config.json"), {
          appMode: initialAppMode,
          standaloneGatewaySetup: true,
          computerId: `cmp_pre_start_${entryPoint}`,
          tenantId: "tenant_pre_start",
          serverUrl: "https://team.linger.example",
          localServer: false,
        });
        const bus = new EventBus();
        const ctx: ModuleContext = {
          config,
          bus,
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          get: () => {
            throw new Error("not used");
          },
        };

        const invoke = (ctrl: GatewayModeController) => {
          if (entryPoint === "completeStandaloneUpgrade") {
            return ctrl.completeStandaloneUpgrade();
          }
          if (entryPoint === "exit") {
            return ctrl.exit();
          }
          return ctrl.upgradeStandaloneToFull();
        };

        // 1. Missing targets.daemon -> MUST fail closed (never silently succeed).
        const fakeMissingDaemon = createFakeTargets();
        const ctrlMissingDaemon = new GatewayModeController({
          resolveTargets: () => ({
            ...fakeMissingDaemon.targets,
            daemon: undefined,
          }),
          now: () => "2026-12-27T07:00:00.000Z",
        });
        await ctrlMissingDaemon.start(ctx);
        if (initialAppMode === "gateway") {
          expect(ctrlMissingDaemon.getState().installKind).toBe("standalone");
        }
        const missingDaemonRes = await invoke(ctrlMissingDaemon);
        expect(missingDaemonRes.ok).toBe(false);
        if (!missingDaemonRes.ok) {
          expect(missingDaemonRes.code).toBe("TRANSITION_FAILED");
        }
        expect(config.get().standaloneGatewaySetup).toBe(true);
        expect(config.get().appMode).toBe(initialAppMode);

        // 2. targets.daemon present WITHOUT stopStandaloneGateway -> MUST fail closed.
        const fakeMissingStop = createFakeTargets();
        const ctrlMissingStop = new GatewayModeController({
          resolveTargets: () => ({
            ...fakeMissingStop.targets,
            daemon: {
              ...fakeMissingStop.targets.daemon!,
              stopStandaloneGateway: undefined,
            },
          }),
          now: () => "2026-12-27T07:01:00.000Z",
        });
        await ctrlMissingStop.start(ctx);
        const missingStopRes = await invoke(ctrlMissingStop);
        expect(missingStopRes.ok).toBe(false);
        if (!missingStopRes.ok) {
          expect(missingStopRes.code).toBe("TRANSITION_FAILED");
        }
        expect(config.get().standaloneGatewaySetup).toBe(true);
        expect(config.get().appMode).toBe(initialAppMode);

        // 3. With stopStandaloneGateway wired -> MUST invoke mandatory teardown before committing.
        const fakeOk = createFakeTargets();
        const stopStandalone = vi.fn(async () => undefined);
        const ctrlOk = new GatewayModeController({
          resolveTargets: () => ({
            ...fakeOk.targets,
            daemon: {
              ...fakeOk.targets.daemon!,
              stopStandaloneGateway: stopStandalone,
            },
          }),
          now: () => "2026-12-27T07:02:00.000Z",
        });
        await ctrlOk.start(ctx);
        const okRes = await invoke(ctrlOk);
        expect(okRes.ok).toBe(true);
        expect(stopStandalone).toHaveBeenCalledTimes(1);
        expect(stopStandalone).toHaveBeenCalledWith(
          "standalone_upgrade_complete",
        );
        expect(config.get().standaloneGatewaySetup).toBe(false);
        expect(config.get().appMode).toBe("full");
        expect(ctrlOk.getState()).toMatchObject({
          appMode: "full",
          installKind: "managed",
          phase: "full",
        });
      }
    }
  });

  it("requires replacement managed daemon to confirm full mode and fails closed with rollback when it rejects or stays gateway_only (R2 P1-4)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r2-p1-4-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const credentials = new CredentialStore(path.join(dir, "cred.json"));
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };

    type ManagedAckBehavior = "reject" | "stay_gateway_only" | "ack_full";
    let ackBehavior: ManagedAckBehavior = "reject";
    let managedCurrentMode: "gateway_only" | "full" = "gateway_only";
    const managedModeHistory: string[] = [];
    let spawnCount = 0;

    const daemon = new ComputerDaemonModule({
      directory: path.join(dir, "computer"),
      credentials,
      env: {},
      initialGatewayOnly: () => config.get().appMode === "gateway",
      stopGraceMs: 500,
      killFallbackMs: 500,
      spawn: (_configFile, _env, launchOptions) => {
        spawnCount += 1;
        const isStandalone = launchOptions?.standaloneGateway === true;
        const exits: Array<(code: number | null, reason?: string) => void> = [];
        const lines: Array<(line: string) => void> = [];
        let exited = false;
        const finishExit = () => {
          if (exited) return;
          exited = true;
          for (const listener of exits.splice(0)) listener(0);
        };
        if (!isStandalone) {
          managedCurrentMode = launchOptions?.gatewayOnly
            ? "gateway_only"
            : "full";
          managedModeHistory.push(`spawn:${managedCurrentMode}`);
        }
        queueMicrotask(() => {
          const frame = JSON.stringify({
            type: "status",
            gateway_state: isStandalone ? "gateway_only" : "connected",
            active_operations: 0,
          });
          for (const listener of lines) listener(frame);
        });
        return {
          mode: "stdio" as const,
          onExit: (listener) => {
            if (exited) listener(0);
            else exits.push(listener);
          },
          onLine: (listener) => {
            lines.push(listener);
          },
          write: (raw) => {
            const msg = JSON.parse(raw) as {
              type?: string;
              id?: string;
              mode?: string;
            };
            if (!isStandalone && msg.type === "daemon_mode.set" && msg.id) {
              if (msg.mode === "gateway_only") {
                managedCurrentMode = "gateway_only";
                managedModeHistory.push("set:gateway_only");
                const ack = JSON.stringify({
                  type: "daemon_mode.ack",
                  id: msg.id,
                  ok: true,
                  mode: "gateway_only",
                });
                queueMicrotask(() => {
                  for (const listener of lines) listener(ack);
                });
                return;
              }
              if (ackBehavior === "reject") {
                managedModeHistory.push("reject:full");
                const ack = JSON.stringify({
                  type: "daemon_mode.ack",
                  id: msg.id,
                  ok: false,
                  mode: "gateway_only",
                  error: "daemon refused full mode",
                });
                queueMicrotask(() => {
                  for (const listener of lines) listener(ack);
                });
                return;
              }
              if (ackBehavior === "stay_gateway_only") {
                managedModeHistory.push("noop:gateway_only");
                const ack = JSON.stringify({
                  type: "daemon_mode.ack",
                  id: msg.id,
                  ok: true,
                  mode: "gateway_only",
                });
                queueMicrotask(() => {
                  for (const listener of lines) listener(ack);
                });
                return;
              }
              managedCurrentMode = "full";
              managedModeHistory.push("set:full");
              const ack = JSON.stringify({
                type: "daemon_mode.ack",
                id: msg.id,
                ok: true,
                mode: "full",
              });
              queueMicrotask(() => {
                for (const listener of lines) listener(ack);
              });
            }
          },
          stop: () => {
            finishExit();
          },
          kill: () => {
            finishExit();
          },
        };
      },
    });

    await daemon.start(ctx);
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
    expect(spawnCount).toBe(1);

    const fake = createFakeTargets();
    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon,
      }),
      getDaemonMode: async () => managedCurrentMode,
      now: () => "2026-12-27T08:00:00.000Z",
    });
    await ctrl.start(ctx);

    // Simulate enrollment completing: credentials written, computerId saved while
    // appMode stays "gateway" and standaloneGatewaySetup stays true; computer.changed
    // triggers replacement managed daemon spawn in gateway_only mode.
    credentials.write({
      computerId: "cmp_p1_4",
      gatewayUrl: "wss://team.linger.example/v1/runner-gateway",
      token: "sr1.test-credential-0123456789abcdefghij",
    });
    config.update({
      computerId: "cmp_p1_4",
      tenantId: "tenant_1",
      localServer: false,
    });
    bus.emit("computer.changed", "cmp_p1_4");
    await vi.waitFor(() => expect(spawnCount).toBe(2));
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
    expect(managedCurrentMode).toBe("gateway_only");

    // 1. Replacement managed daemon rejects switching to full -> fail closed!
    ackBehavior = "reject";
    const rejectedRes = await ctrl.completeStandaloneUpgrade();
    expect(rejectedRes.ok).toBe(false);
    if (!rejectedRes.ok) {
      expect(rejectedRes.code).toBe("TRANSITION_FAILED");
      expect(rejectedRes.message).toContain("daemon refused full mode");
    }
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(managedCurrentMode).toBe("gateway_only");

    // 2. Replacement managed daemon reports ok: true but stays gateway_only -> fail closed!
    ackBehavior = "stay_gateway_only";
    const stayedRes = await ctrl.completeStandaloneUpgrade();
    expect(stayedRes.ok).toBe(false);
    if (!stayedRes.ok) {
      expect(stayedRes.code).toBe("TRANSITION_FAILED");
      expect(stayedRes.message).toMatch(/gateway_only/i);
    }
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(managedCurrentMode).toBe("gateway_only");

    // 3. Replacement managed daemon ACKs full, then coreModules throws ->
    //    rollback MUST switch replacement managed daemon back to gateway_only!
    ackBehavior = "ack_full";
    vi.mocked(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).mockRejectedValueOnce(new Error("modules failed after daemon full"));
    const rollbackRes = await ctrl.completeStandaloneUpgrade();
    expect(rollbackRes.ok).toBe(false);
    expect(managedCurrentMode).toBe("gateway_only");
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);

    // 4. Replacement managed daemon ACKs full and modules succeed -> commits full!
    const okRes = await ctrl.completeStandaloneUpgrade();
    expect(okRes.ok).toBe(true);
    expect(managedCurrentMode).toBe("full");
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);
    expect(ctrl.getState()).toMatchObject({
      appMode: "full",
      installKind: "managed",
      phase: "full",
    });
    expect(managedModeHistory).toEqual([
      "spawn:gateway_only",
      "reject:full",
      "noop:gateway_only",
      "set:full",
      "set:gateway_only",
      "set:full",
    ]);

    await daemon.stop("quit");
  });

  it("performs final pre-commit check synchronously with zero await before config.update so late mutations are never overwritten (R2 P1-5)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r2-p1-5-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    const stopStandalone = vi.fn(async () => undefined);
    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: stopStandalone,
        },
      }),
      now: () => "2026-12-27T09:00:00.000Z",
    });
    await ctrl.start(ctx);

    // 1. Synchronous mutation inside exitGatewayConsole MUST be caught synchronously
    //    before config.update and MUST NOT overwrite the mutated config.
    const origUpdate = config.update.bind(config);
    config.update({
      computerId: "cmp_sync_race",
      localServer: false,
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const updateSpy = vi.spyOn(config, "update");
    vi.mocked(fake.targets.windows!.exitGatewayConsole).mockImplementationOnce(
      () => {
        config.update({ computerId: undefined });
      },
    );
    const syncAbort = await ctrl.completeStandaloneUpgrade();
    expect(syncAbort.ok).toBe(false);
    if (!syncAbort.ok) expect(syncAbort.code).toBe("INVALID_REQUEST");
    expect(config.get().computerId).toBeUndefined();
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    // Only the test's own unenroll update ran; controller never wrote appMode="full".
    expect(updateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ appMode: "full" }),
    );
    expect(fake.targets.windows!.showGatewayConsole).toHaveBeenCalled();

    // 2. Microtask queued during exitGatewayConsole MUST execute AFTER controller's
    //    synchronous config.update (proving ZERO await between final validation and write),
    //    so the late reset is NEVER overwritten by a stale post-yield commit.
    updateSpy.mockClear();
    config.update({
      computerId: "cmp_microtask_race",
      localServer: false,
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const order: string[] = [];
    let microtaskDone!: () => void;
    const microtaskSettled = new Promise<void>((resolve) => {
      microtaskDone = resolve;
    });
    updateSpy.mockImplementation((patch) => {
      if (patch.appMode === "full" && patch.standaloneGatewaySetup === false) {
        order.push("controller:commit");
      }
      return origUpdate(patch);
    });
    vi.mocked(fake.targets.windows!.exitGatewayConsole).mockImplementationOnce(
      () => {
        order.push("window:exit");
        queueMicrotask(() => {
          order.push("microtask:late_reset");
          origUpdate({
            computerId: undefined,
            appMode: "gateway",
            standaloneGatewaySetup: true,
          });
          microtaskDone();
        });
      },
    );

    const commitRes = await ctrl.completeStandaloneUpgrade();
    await microtaskSettled;
    expect(commitRes.ok).toBe(true);
    // Controller committed synchronously BEFORE the microtask ran; microtask won cleanly.
    expect(order).toEqual([
      "window:exit",
      "controller:commit",
      "microtask:late_reset",
    ]);
    expect(config.get().computerId).toBeUndefined();
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    updateSpy.mockRestore();
  });

  it("recognizes all loopback URL aliases as local and non-loopback hosts as remote (R2 P2-1)", async () => {
    const loopbackUrls = [
      "http://localhost:3000",
      "http://LOCALHOST:3000",
      "http://localhost.:3000",
      "http://foo.localhost:3000",
      "http://a.b.localhost.:3000",
      "http://127.0.0.1:3000",
      "http://127.0.0.2:3000",
      "http://127.255.255.254:3000",
      "http://[::1]:3000",
      "http://[0:0:0:0:0:0:0:1]:3000",
      "http://[::ffff:127.0.0.1]:3000",
      "http://[::ffff:127.0.0.2]:3000",
      "http://[0:0:0:0:0:ffff:127.0.0.1]:3000",
    ];
    for (const url of loopbackUrls) {
      expect(isLoopbackHostname(new URL(url).hostname), url).toBe(true);
    }
    // Also verify expanded un-normalized hostnames directly.
    expect(isLoopbackHostname("0:0:0:0:0:0:0:1")).toBe(true);
    expect(
      isLoopbackHostname("[0000:0000:0000:0000:0000:0000:0000:0001]"),
    ).toBe(true);
    expect(isLoopbackHostname("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("0:0:0:0:0:ffff:127.255.0.1")).toBe(true);

    const remoteUrls = [
      "https://team.linger.example",
      "http://localhost.example.com:3000",
      "http://notlocalhost:3000",
      "http://128.0.0.1:3000",
      "http://126.255.255.255:3000",
      "http://[::2]:3000",
      "http://[::ffff:192.168.1.1]:3000",
      "http://[::ffff:128.0.0.1]:3000",
    ];
    for (const url of remoteUrls) {
      expect(isLoopbackHostname(new URL(url).hostname), url).toBe(false);
    }

    // End-to-end check: with targets.localServer missing and localServer config unset,
    // EVERY loopback alias MUST fail closed before calling stopStandaloneGateway,
    // while remote hosts MUST succeed without localServer.
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r2-p2-1-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    const stopStandalone = vi.fn(async () => undefined);
    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        localServer: undefined,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: stopStandalone,
        },
      }),
      now: () => "2026-12-27T10:00:00.000Z",
    });
    await ctrl.start(ctx);

    for (const url of loopbackUrls) {
      config.update({
        computerId: "cmp_loopback_check",
        localServer: undefined,
        serverUrl: url,
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const res = await ctrl.completeStandaloneUpgrade();
      expect(res.ok, `expected local fail-closed for ${url}`).toBe(false);
      expect(stopStandalone).not.toHaveBeenCalled();
    }

    config.update({
      computerId: "cmp_remote_check",
      localServer: undefined,
      serverUrl: "http://[::ffff:192.168.1.1]:3000",
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const remoteRes = await ctrl.completeStandaloneUpgrade();
    expect(remoteRes.ok).toBe(true);
    expect(stopStandalone).toHaveBeenCalledTimes(1);
  });

  it("compensates with showGatewayConsole when exitGatewayConsole partially mutates window state and throws (R2 P2-2)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r2-p2-2-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    const fake = createFakeTargets();
    let consoleVisible = true;
    vi.mocked(fake.targets.windows!.showGatewayConsole).mockImplementation(
      () => {
        consoleVisible = true;
      },
    );
    vi.mocked(fake.targets.windows!.exitGatewayConsole).mockImplementation(
      () => {
        // Partially tear down console window before throwing.
        consoleVisible = false;
        throw new Error("window transition crashed midway");
      },
    );
    const stopStandalone = vi.fn(async () => undefined);

    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: stopStandalone,
        },
      }),
      now: () => "2026-12-27T11:00:00.000Z",
    });
    await ctrl.start(ctx);
    vi.mocked(fake.targets.windows!.showGatewayConsole).mockClear();

    config.update({ computerId: "cmp_partial_window", localServer: false });
    const res = await ctrl.completeStandaloneUpgrade();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("TRANSITION_FAILED");
      expect(res.message).toContain("window transition crashed midway");
    }
    expect(fake.targets.windows!.showGatewayConsole).toHaveBeenCalledTimes(1);
    expect(consoleVisible).toBe(true);
    expect(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).toHaveBeenLastCalledWith(true);
    expect(fake.targets.daemon!.setDaemonMode).toHaveBeenLastCalledWith(
      "gateway_only",
    );
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
  });

  it("reports rollback failures explicitly in result, state, and error logs when compensation throws on abort or failure (R2 P2-3)", async () => {
    // Case A: Concurrent enrollment clear triggers abort rollback, and
    // setGatewayModeSuspended(true) throws during rollback.
    const dirA = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r2-p2-3a-"));
    tempDirs.push(dirA);
    const configA = new ConfigStore(path.join(dirA, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const logA = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ctxA: ModuleContext = {
      config: configA,
      bus: new EventBus(),
      log: logA,
      get: () => {
        throw new Error("not used");
      },
    };
    const fakeA = createFakeTargets();
    const ctrlA = new GatewayModeController({
      resolveTargets: () => ({
        ...fakeA.targets,
        daemon: {
          ...fakeA.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: vi.fn(async () => undefined),
        },
      }),
      now: () => "2026-12-27T12:00:00.000Z",
    });
    await ctrlA.start(ctxA);

    configA.update({ computerId: "cmp_rollback_abort", localServer: false });
    vi.mocked(
      fakeA.targets.coreModules!.setGatewayModeSuspended,
    ).mockImplementation(async (suspended) => {
      if (!suspended) {
        configA.update({ computerId: undefined });
        return;
      }
      throw new Error("module re-suspend failed");
    });

    const abortRes = await ctrlA.completeStandaloneUpgrade();
    expect(abortRes.ok).toBe(false);
    if (!abortRes.ok) {
      expect(abortRes.message).toMatch(/rollback incomplete/i);
      expect(abortRes.message).toContain("module re-suspend failed");
    }
    expect(abortRes.state.lastError).toMatch(/rollback incomplete/i);
    expect(abortRes.state.lastError).toContain("module re-suspend failed");
    expect(ctrlA.getState().lastError).toContain("module re-suspend failed");
    expect(logA.error).toHaveBeenCalledWith(
      "gateway_mode.standalone_upgrade_rollback_incomplete",
      expect.objectContaining({
        stage: "post_modules",
      }),
    );

    // Case B: Controller stopping triggers abort rollback, and rollback throws.
    const dirB = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r2-p2-3b-"));
    tempDirs.push(dirB);
    const configB = new ConfigStore(path.join(dirB, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const logB = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ctxB: ModuleContext = {
      config: configB,
      bus: new EventBus(),
      log: logB,
      get: () => {
        throw new Error("not used");
      },
    };
    const fakeB = createFakeTargets();
    const ctrlB = new GatewayModeController({
      resolveTargets: () => ({
        ...fakeB.targets,
        daemon: {
          ...fakeB.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: vi.fn(async () => undefined),
        },
      }),
      now: () => "2026-12-27T12:01:00.000Z",
    });
    await ctrlB.start(ctxB);

    configB.update({ computerId: "cmp_rollback_stop", localServer: false });
    let stopPromise: Promise<void> | undefined;
    vi.mocked(
      fakeB.targets.coreModules!.setGatewayModeSuspended,
    ).mockImplementation(async (suspended) => {
      if (!suspended) {
        stopPromise = ctrlB.stop();
        return;
      }
      throw new Error("stop rollback module suspend failed");
    });

    const stopAbortRes = await ctrlB.completeStandaloneUpgrade();
    await stopPromise;
    expect(stopAbortRes.ok).toBe(false);
    if (!stopAbortRes.ok) {
      expect(stopAbortRes.code).toBe("UNAVAILABLE");
      expect(stopAbortRes.message).toMatch(/rollback incomplete/i);
      expect(stopAbortRes.message).toContain(
        "stop rollback module suspend failed",
      );
    }
    expect(stopAbortRes.state.lastError).toContain(
      "stop rollback module suspend failed",
    );
    expect(logB.error).toHaveBeenCalledWith(
      "gateway_mode.standalone_upgrade_rollback_incomplete",
      expect.objectContaining({
        stage: "post_modules",
      }),
    );

    // Case C: Primary exitGatewayConsole throws AND rollback showGatewayConsole throws.
    const dirC = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r2-p2-3c-"));
    tempDirs.push(dirC);
    const configC = new ConfigStore(path.join(dirC, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const logC = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ctxC: ModuleContext = {
      config: configC,
      bus: new EventBus(),
      log: logC,
      get: () => {
        throw new Error("not used");
      },
    };
    const fakeC = createFakeTargets();
    const ctrlC = new GatewayModeController({
      resolveTargets: () => ({
        ...fakeC.targets,
        daemon: {
          ...fakeC.targets.daemon!,
          ensureStandaloneGatewayStarted: vi.fn(async () => true),
          stopStandaloneGateway: vi.fn(async () => undefined),
        },
      }),
      now: () => "2026-12-27T12:02:00.000Z",
    });
    await ctrlC.start(ctxC);

    configC.update({ computerId: "cmp_rollback_window", localServer: false });
    vi.mocked(fakeC.targets.windows!.exitGatewayConsole).mockImplementation(
      () => {
        throw new Error("primary window exit failed");
      },
    );
    vi.mocked(fakeC.targets.windows!.showGatewayConsole).mockImplementation(
      () => {
        throw new Error("restore console window failed");
      },
    );

    const catchRollbackRes = await ctrlC.completeStandaloneUpgrade();
    expect(catchRollbackRes.ok).toBe(false);
    if (!catchRollbackRes.ok) {
      expect(catchRollbackRes.code).toBe("TRANSITION_FAILED");
      expect(catchRollbackRes.message).toContain("primary window exit failed");
      expect(catchRollbackRes.message).toMatch(/rollback incomplete/i);
      expect(catchRollbackRes.message).toContain(
        "restore console window failed",
      );
    }
    expect(catchRollbackRes.state.lastError).toContain(
      "restore console window failed",
    );
    expect(logC.error).toHaveBeenCalledWith(
      "gateway_mode.standalone_upgrade_rollback_incomplete",
      expect.objectContaining({
        stage: "catch",
      }),
    );
  });

  it("rejects empty or missing mode in daemon_mode.ack unless authoritative readback confirms full (R3 P1-4)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r3-p1-4-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const credentials = new CredentialStore(path.join(dir, "cred.json"));
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };

    type EmptyAckStyle = "missing_mode" | "empty_string_mode";
    let ackStyle: EmptyAckStyle = "missing_mode";
    let readbackMode: "full" | "gateway_only" | undefined = "gateway_only";
    let readbackCalls = 0;
    let spawnCount = 0;

    const daemon = new ComputerDaemonModule({
      directory: path.join(dir, "computer"),
      credentials,
      env: {},
      initialGatewayOnly: () => config.get().appMode === "gateway",
      stopGraceMs: 500,
      killFallbackMs: 500,
      spawn: (_configFile, _env, launchOptions) => {
        spawnCount += 1;
        const isStandalone = launchOptions?.standaloneGateway === true;
        const exits: Array<(code: number | null, reason?: string) => void> = [];
        const lines: Array<(line: string) => void> = [];
        let exited = false;
        const finishExit = () => {
          if (exited) return;
          exited = true;
          for (const listener of exits.splice(0)) listener(0);
        };
        queueMicrotask(() => {
          const frame = JSON.stringify({
            type: "status",
            gateway_state: isStandalone ? "gateway_only" : "connected",
            active_operations: 0,
          });
          for (const listener of lines) listener(frame);
        });
        return {
          mode: "stdio" as const,
          onExit: (listener) => {
            if (exited) listener(0);
            else exits.push(listener);
          },
          onLine: (listener) => {
            lines.push(listener);
          },
          write: (raw) => {
            const msg = JSON.parse(raw) as {
              type?: string;
              id?: string;
              mode?: string;
            };
            if (!isStandalone && msg.type === "daemon_mode.set" && msg.id) {
              if (msg.mode === "gateway_only") {
                const ack = JSON.stringify({
                  type: "daemon_mode.ack",
                  id: msg.id,
                  ok: true,
                  mode: "gateway_only",
                });
                queueMicrotask(() => {
                  for (const listener of lines) listener(ack);
                });
                return;
              }
              const ackPayload =
                ackStyle === "missing_mode"
                  ? { type: "daemon_mode.ack", id: msg.id, ok: true }
                  : { type: "daemon_mode.ack", id: msg.id, ok: true, mode: "" };
              const ack = JSON.stringify(ackPayload);
              queueMicrotask(() => {
                for (const listener of lines) listener(ack);
              });
            }
          },
          stop: () => finishExit(),
          kill: () => finishExit(),
        };
      },
    });

    await daemon.start(ctx);
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

    const fake = createFakeTargets();
    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon,
      }),
      getDaemonMode: async () => {
        readbackCalls += 1;
        return readbackMode;
      },
      now: () => "2026-12-27T13:00:00.000Z",
    });
    await ctrl.start(ctx);

    credentials.write({
      computerId: "cmp_r3_p1_4",
      gatewayUrl: "wss://team.linger.example/v1/runner-gateway",
      token: "sr1.test-credential-0123456789abcdefghij",
    });
    config.update({
      computerId: "cmp_r3_p1_4",
      tenantId: "tenant_1",
      localServer: false,
    });
    bus.emit("computer.changed", "cmp_r3_p1_4");
    await vi.waitFor(() => expect(spawnCount).toBe(2));
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

    // 1. Missing mode in ACK + readback sees gateway_only -> MUST fail closed!
    ackStyle = "missing_mode";
    readbackMode = "gateway_only";
    const missingFail = await ctrl.completeStandaloneUpgrade();
    expect(missingFail.ok).toBe(false);
    if (!missingFail.ok) expect(missingFail.code).toBe("TRANSITION_FAILED");
    expect(readbackCalls).toBe(1);
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);

    // 2. Empty string mode in ACK + readback returns undefined -> MUST fail closed!
    ackStyle = "empty_string_mode";
    readbackMode = undefined;
    const emptyFail = await ctrl.completeStandaloneUpgrade();
    expect(emptyFail.ok).toBe(false);
    if (!emptyFail.ok) expect(emptyFail.code).toBe("TRANSITION_FAILED");
    expect(readbackCalls).toBeGreaterThanOrEqual(2);
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);

    // 3. Missing mode in ACK + no readback reader configured -> MUST fail closed!
    const ctrlNoReader = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon,
      }),
      now: () => "2026-12-27T13:01:00.000Z",
    });
    await ctrlNoReader.start(ctx);
    ackStyle = "missing_mode";
    const noReaderFail = await ctrlNoReader.completeStandaloneUpgrade();
    expect(noReaderFail.ok).toBe(false);
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);

    // 4. Empty string mode in ACK + authoritative readback confirms "full" -> commits cleanly!
    ackStyle = "empty_string_mode";
    readbackMode = "full";
    const verifiedOk = await ctrl.completeStandaloneUpgrade();
    expect(verifiedOk.ok).toBe(true);
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);
    expect(daemon.daemonInstanceSnapshot().mode).toBe("full");

    await daemon.stop("quit");
  });

  it("rejects stale full-mode ACK when managed daemon restarts or swaps generation during module restore or window exit (R3 P1-5)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-gw-r3-p1-5-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const credentials = new CredentialStore(path.join(dir, "cred.json"));
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };

    const spawned: Array<{
      readonly isStandalone: boolean;
      mode: "gateway_only" | "full";
      readonly crash: () => void;
    }> = [];

    const daemon = new ComputerDaemonModule({
      directory: path.join(dir, "computer"),
      credentials,
      env: {},
      initialGatewayOnly: () => config.get().appMode === "gateway",
      stopGraceMs: 500,
      killFallbackMs: 500,
      spawn: (_configFile, _env, launchOptions) => {
        const isStandalone = launchOptions?.standaloneGateway === true;
        const exits: Array<(code: number | null, reason?: string) => void> = [];
        const lines: Array<(line: string) => void> = [];
        let exited = false;
        const initialMode: "gateway_only" | "full" = launchOptions?.gatewayOnly
          ? "gateway_only"
          : "full";
        const record = {
          isStandalone,
          mode: initialMode,
          crash: () => {
            if (exited) return;
            exited = true;
            for (const listener of exits.splice(0))
              listener(1, "simulated crash");
          },
        };
        spawned.push(record);
        const finishExit = () => {
          if (exited) return;
          exited = true;
          for (const listener of exits.splice(0)) listener(0);
        };
        queueMicrotask(() => {
          const frame = JSON.stringify({
            type: "status",
            gateway_state: isStandalone ? "gateway_only" : "connected",
            active_operations: 0,
          });
          for (const listener of lines) listener(frame);
        });
        return {
          mode: "stdio" as const,
          onExit: (listener) => {
            if (exited) listener(0);
            else exits.push(listener);
          },
          onLine: (listener) => {
            lines.push(listener);
          },
          write: (raw) => {
            const msg = JSON.parse(raw) as {
              type?: string;
              id?: string;
              mode?: string;
            };
            if (
              !isStandalone &&
              msg.type === "daemon_mode.set" &&
              msg.id &&
              (msg.mode === "full" || msg.mode === "gateway_only")
            ) {
              record.mode = msg.mode;
              const ack = JSON.stringify({
                type: "daemon_mode.ack",
                id: msg.id,
                ok: true,
                mode: msg.mode,
              });
              queueMicrotask(() => {
                for (const listener of lines) listener(ack);
              });
            }
          },
          stop: () => finishExit(),
          kill: () => finishExit(),
        };
      },
    });

    await daemon.start(ctx);
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
    expect(spawned).toHaveLength(1);

    const fake = createFakeTargets();
    const ctrl = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon,
      }),
      now: () => "2026-12-27T14:00:00.000Z",
    });
    await ctrl.start(ctx);

    credentials.write({
      computerId: "cmp_r3_p1_5",
      gatewayUrl: "wss://team.linger.example/v1/runner-gateway",
      token: "sr1.test-credential-0123456789abcdefghij",
    });
    config.update({
      computerId: "cmp_r3_p1_5",
      tenantId: "tenant_1",
      localServer: false,
    });
    bus.emit("computer.changed", "cmp_r3_p1_5");
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
    const genBeforeSwap = daemon.daemonInstanceGeneration();
    expect(daemon.daemonInstanceSnapshot()).toMatchObject({
      generation: genBeforeSwap,
      connected: true,
      kind: "managed",
      mode: "gateway_only",
    });

    // 1. Managed daemon rotates to a brand-new gateway_only generation DURING
    //    await targets.coreModules.setGatewayModeSuspended(false)!
    vi.mocked(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).mockImplementationOnce(async (suspended) => {
      if (!suspended) {
        await daemon.rotateToExpectedBinaryNow();
        await vi.waitFor(() => expect(spawned).toHaveLength(3));
        await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
      }
    });

    const swappedRes = await ctrl.completeStandaloneUpgrade();
    expect(swappedRes.ok).toBe(false);
    if (!swappedRes.ok) {
      expect(swappedRes.code).toBe("TRANSITION_FAILED");
    }
    // New generation came up in gateway_only; controller MUST NOT commit full!
    expect(daemon.daemonInstanceGeneration()).toBeGreaterThan(genBeforeSwap);
    expect(daemon.daemonInstanceSnapshot().mode).toBe("gateway_only");
    expect(spawned[2]!.mode).toBe("gateway_only");
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).toHaveBeenLastCalledWith(true);
    expect(fake.targets.windows!.exitGatewayConsole).not.toHaveBeenCalled();

    // 2. Managed daemon crashes synchronously DURING exitGatewayConsole right before
    //    ctx.config.update -> zero-await pre-commit check catches it and rolls back!
    vi.mocked(fake.targets.windows!.exitGatewayConsole).mockImplementationOnce(
      () => {
        spawned[2]!.crash();
      },
    );
    const preCommitCrashRes = await ctrl.completeStandaloneUpgrade();
    expect(preCommitCrashRes.ok).toBe(false);
    if (!preCommitCrashRes.ok) {
      expect(preCommitCrashRes.code).toBe("TRANSITION_FAILED");
    }
    expect(config.get().appMode).toBe("gateway");
    expect(config.get().standaloneGatewaySetup).toBe(true);
    expect(fake.targets.windows!.showGatewayConsole).toHaveBeenCalled();
    expect(
      fake.targets.coreModules!.setGatewayModeSuspended,
    ).toHaveBeenLastCalledWith(true);

    // 3. After managed daemon recovers via rotateToExpectedBinaryNow, retry
    //    confirms "full" on the live generation and commits cleanly!
    await daemon.rotateToExpectedBinaryNow();
    await vi.waitFor(() => expect(spawned).toHaveLength(4));
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
    expect(daemon.daemonInstanceSnapshot().mode).toBe("gateway_only");

    const okRes = await ctrl.completeStandaloneUpgrade();
    expect(okRes.ok).toBe(true);
    expect(daemon.daemonInstanceSnapshot().mode).toBe("full");
    expect(spawned[3]!.mode).toBe("full");
    expect(config.get().appMode).toBe("full");
    expect(config.get().standaloneGatewaySetup).toBe(false);

    await daemon.stop("quit");
  });

  it("formats non-Error rejections and contaminated [object Object] payloads cleanly without raw object placeholders (F3)", async () => {
    const cycle: Record<string, unknown> = {};
    cycle.error = cycle;
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.detail = "Socket closed";
    const throwingObj = {};
    Object.defineProperty(throwingObj, "message", {
      get() {
        throw new Error("getter boom");
      },
    });

    expect(formatControllerError({})).toBe("Unknown error");
    expect(formatControllerError({ ok: false })).toBe("Unknown error");
    expect(formatControllerError("[object Object]")).toBe("Unknown error");
    expect(
      formatControllerError("Standalone daemon failed: [object Object]"),
    ).toBe("Unknown error");
    expect(
      formatControllerError({
        message: "Wrap: [object Object]",
        code: "DAEMON_CRASHED",
      }),
    ).toBe("DAEMON_CRASHED");
    expect(formatControllerError({ error: "Daemon binary missing" })).toBe(
      "Daemon binary missing",
    );
    expect(formatControllerError({ reason: "Permission denied" })).toBe(
      "Permission denied",
    );
    expect(formatControllerError(nullProto)).toBe("Socket closed");
    expect(formatControllerError(cycle)).toBe("Unknown error");
    expect(formatControllerError(throwingObj)).toBe("Unknown error");
    expect(formatControllerError(new Error("boom"))).toBe("boom");

    // Standalone cold-boot rejecting with a bare object {} or structured { error } never emits [object Object].
    const { ctx, config } = createTestContext("gateway");
    config.update({
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const fake = createFakeTargets();
    const bareRejection: unknown = {};
    const structuredStartRejection: unknown = {
      error: "Gateway listen socket busy",
    };
    const ctrlBare = new GatewayModeController({
      resolveTargets: () => ({
        ...fake.targets,
        daemon: {
          ...fake.targets.daemon!,
          ensureStandaloneGatewayStarted: () => Promise.reject(bareRejection),
        },
      }),
      unifiedGateway: {
        getStatus: async () => ({
          daemonReachable: true,
          running: false,
          enabled: true,
          port: 23333,
          baseUrl: "http://127.0.0.1:23333/v1",
          endpoints: {
            base: "http://127.0.0.1:23333/v1",
            openaiChat: "http://127.0.0.1:23333/v1/chat/completions",
            openaiResponses: "http://127.0.0.1:23333/v1/responses",
            anthropicMessages: "http://127.0.0.1:23333/v1/messages",
            openaiEmbeddings: "http://127.0.0.1:23333/v1/embeddings",
            audioTranscriptions:
              "http://127.0.0.1:23333/v1/audio/transcriptions",
            audioSpeech: "http://127.0.0.1:23333/v1/audio/speech",
            imagesGenerations: "http://127.0.0.1:23333/v1/images/generations",
            models: "http://127.0.0.1:23333/v1/models",
          },
          lanEnabled: false,
          lanEffective: false,
          lanAddresses: [],
          lanBaseUrls: [],
          airgapEnabled: false,
          airgapLanSuspended: false,
          allowUnauthenticatedLocalhost: false,
          authRequiredEffective: true,
          autoLoadIdle: true,
          idleUnloadTtlSec: 0,
          activeRequests: 0,
          hasApiKey: true,
          maskedApiKey: "sk-lx-****1234",
          modelCount: 0,
          exposedModelCount: 0,
          loadedModelCount: 0,
          modelExposure: {},
        }),
        start: () => Promise.reject(structuredStartRejection),
      },
      now: () => "2026-12-29T18:45:00.000Z",
    });
    await ctrlBare.start(ctx);
    expect(ctrlBare.getState().lastError).toBe(
      "Standalone daemon failed: Unknown error",
    );
    expect(ctrlBare.getState().lastError).not.toContain("[object Object]");
    expect(ctrlBare.getState().gatewayAutoStartError).toBe(
      "Gateway listen socket busy",
    );
    expect(ctrlBare.getState().gatewayAutoStartError).not.toContain(
      "[object Object]",
    );
  });
});
