import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigStore } from "./config.js";
import {
  GATEWAY_STOPPED_SERVICES,
  GatewayModeController,
  type GatewayModeTargets,
} from "./gateway-mode-controller.js";
import { EventBus, type ModuleContext } from "./modules.js";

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
  let daemonModeResult: { ok: boolean; error?: string } = { ok: true };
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
        if (daemonModeResult.ok) actualDaemonMode = mode;
        return daemonModeResult;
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
    setDaemonModeResult: (res: { ok: boolean; error?: string }) => {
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
});
