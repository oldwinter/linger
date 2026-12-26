import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  composeProject,
  instanceRoot,
  loadInstance,
} from "@linger/local-installation/instance";
import { describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import type { DesktopResourceHealth } from "../shared/resource-manager-api.js";
import { translator } from "../i18n/language.js";
import { CredentialStore } from "./computer-credential.js";
import { ComputerDaemonModule } from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { EventBus, type ModuleContext } from "./modules.js";
import {
  parseResourceActionRequest,
  parseResourcePolicy,
  registerResourceManagerIpcHandlers,
} from "./desktop-ipc-resource-manager.js";
import { resolveDaemonControlSocketPathAsync } from "./local-vaults.js";
import { executeRestartCoreService } from "./local-server-restart.js";
import { LocalServerModule } from "./local-server.js";
import {
  DEFAULT_POLICY,
  mapPolicyFromDaemon,
} from "./resource-manager-wire.js";
import {
  ResourceManagerBridge,
  asStartTimeNsString,
  isAllowlistedRestartService,
  type ElectronProcessMetricLike,
} from "./resource-manager.js";
import { trayMenu, type TrayMenuItem } from "./tray-menu.js";

const SAMPLE_ELECTRON_METRICS: readonly ElectronProcessMetricLike[] = [
  {
    pid: 1001,
    type: "Browser",
    cpu: { percentCPUUsage: 2.4 },
    memory: { workingSetSize: 120 * 1024 },
  },
  {
    pid: 1002,
    type: "Tab",
    name: "LingerX Main",
    cpu: { percentCPUUsage: 5.1 },
    memory: { workingSetSize: 280 * 1024 },
  },
  {
    pid: 1003,
    type: "GPU",
    cpu: { percentCPUUsage: 1.2 },
    memory: { workingSetSize: 90 * 1024 },
  },
];

async function setupLocalRestartTestEnv(withInstance: boolean) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "linger-rm-restart-"));
  const home = path.join(tmpRoot, "home");
  await mkdir(path.join(home, "desktop"), { recursive: true });
  await mkdir(path.join(home, "state"), { recursive: true });
  await writeFile(
    path.join(home, "desktop", "local-server.json"),
    JSON.stringify({
      home,
      repo: tmpRoot,
      origin: "http://127.0.0.1:4173",
      version: "0.8.5",
    }),
    "utf8",
  );
  await writeFile(
    path.join(home, "state", "current.json"),
    JSON.stringify({ appVersion: "0.8.5" }),
    "utf8",
  );
  const writeInstanceFile = async () => {
    const instRoot = instanceRoot({ name: "desktop", home });
    await mkdir(path.join(instRoot, "native", "processes"), {
      recursive: true,
    });
    await writeFile(
      path.join(instRoot, "instance.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "desktop",
        mode: "source-native",
        root: instRoot,
        project: composeProject(instRoot, "desktop"),
        origin: "http://localhost:14173",
        port: 14173,
        releaseDir: tmpRoot,
        computerConfig: path.join(instRoot, "computer", "config.json"),
        computerExecutable: "/bin/true",
        source: {
          repo: tmpRoot,
          ports: {
            web: 14173,
            teamhub: 14180,
            nodeServices: 14181,
            document: 14182,
            postgres: 14532,
          },
        },
      }),
      { encoding: "utf8", mode: 0o600 },
    );
  };
  if (withInstance) {
    await writeInstanceFile();
  }
  const createLocalServer = (
    switchRelease = vi.fn(async () => undefined),
    signIn = vi.fn(async () => undefined),
  ) => {
    const localServer = new LocalServerModule({
      home,
      version: "0.8.5",
      installerDirectory: tmpRoot,
      signIn,
      fetch: vi.fn(async () => new Response("ok", { status: 200 })),
    });
    localServer.switchRelease = switchRelease;
    return { localServer, switchRelease, signIn };
  };
  return {
    tmpRoot,
    home,
    writeInstanceFile,
    createLocalServer,
    cleanup: () => rm(tmpRoot, { recursive: true, force: true }),
  };
}

async function runDaemonRestartCase(
  onHealth: (step: number) => Promise<{ status: number; body: unknown }>,
  opts?: {
    restartCoreService?: () => Promise<void | {
      readonly launchedPid?: number;
      readonly bootToken?: string;
    }>;
    readProcessStartTimeMs?: (pid: number) => Promise<number | undefined>;
    now?: () => number;
    timeoutMs?: number;
    preProbeAttempts?: number;
  },
) {
  let step = 0;
  const bridge = new ResourceManagerBridge({
    requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
      if (reqPath !== "/v1/resources/health") return { status: 404, body: {} };
      step += 1;
      return onHealth(step);
    }),
    getAppMetrics: () => [],
    restartCoreService: opts?.restartCoreService ?? (async () => undefined),
    readProcessStartTimeMs:
      opts?.readProcessStartTimeMs ?? (async () => undefined),
    ...(opts?.now ? { now: opts.now } : {}),
    daemonRestartReadyTimeoutMs: opts?.timeoutMs ?? 120,
    daemonRestartPollMs: 25,
    ...(opts?.preProbeAttempts !== undefined
      ? { daemonPreProbeAttempts: opts.preProbeAttempts }
      : {}),
    homeDir: "/Users/alice",
  });
  const result = await bridge.runAction({
    action: "restart_core_service",
    serviceId: "computer-daemon",
  });
  return { result, getStep: () => step };
}

describe("ResourceManagerBridge", () => {
  it("aggregates Electron, local-server services, and daemon snapshot directly over control socket", async () => {
    const requestDaemon = vi.fn(async (method: string, reqPath: string) => {
      if (method === "GET" && reqPath === "/v1/resources/snapshot") {
        return {
          status: 200,
          body: {
            sampled_at_ms: 1_700_000_000_000,
            host: {
              platform: "darwin",
              ram_total_bytes: 24 * 1024 ** 3,
              ram_used_bytes: 12 * 1024 ** 3,
              ram_available_bytes: 12 * 1024 ** 3,
              compressed_bytes: 2 * 1024 ** 3,
              swap_used_bytes: 1 * 1024 ** 3,
              swap_total_bytes: 8 * 1024 ** 3,
              memory_pressure: "normal",
              backpressure_active: false,
              load_avg: [1.5, 1.4, 1.2],
              cpu_cores: 10,
            },
            summary: {
              total_lingerx_memory_bytes: 512 * 1024 ** 2,
              active_tasks_bytes: 300 * 1024 ** 2,
              local_models_bytes: 0,
              parked_residents_bytes: 100 * 1024 ** 2,
              core_engine_bytes: 112 * 1024 ** 2,
              orphan_bytes: 0,
              reclaimable_estimate_bytes: 100 * 1024 ** 2,
              active_operations_count: 1,
              orphan_count: 0,
              parked_residents_count: 1,
              loaded_models_count: 0,
              total_process_count: 3,
            },
            groups: [
              {
                id: "orphans",
                memory_bytes: 0,
                process_count: 0,
                orphan_count: 0,
              },
              {
                id: "active_tasks",
                memory_bytes: 300 * 1024 ** 2,
                process_count: 1,
                orphan_count: 0,
              },
              {
                id: "local_models",
                memory_bytes: 0,
                process_count: 0,
                orphan_count: 0,
              },
              {
                id: "parked_residents",
                memory_bytes: 100 * 1024 ** 2,
                process_count: 1,
                orphan_count: 0,
              },
              {
                id: "core_engine",
                memory_bytes: 112 * 1024 ** 2,
                process_count: 1,
                orphan_count: 0,
              },
            ],
            tasks: [
              {
                operation_id: "op-1",
                agent_id: "agent-coder",
                runtime_type: "codex",
                elapsed_ms: 45_000,
                subtree_memory_bytes: 300 * 1024 ** 2,
                cpu_pct: 12.5,
                process_count: 2,
                root_pids: [2001],
                staggered: false,
              },
            ],
            models: [],
            processes: [
              {
                pid: 2000,
                ppid: 1001,
                pgid: 2000,
                start_time_ns: "1797331200123456789",
                name: "linger-computer-daemon",
                role: "core",
                category: "core_engine",
                attribution_tier: 1,
                command_summary: "linger-computer-daemon --config ~/.linger",
                memory_bytes: 112 * 1024 ** 2,
                subtree_memory_bytes: 112 * 1024 ** 2,
                cpu_pct: 0.8,
                elapsed_ms: 120_000,
                is_orphan: false,
                can_kill: false,
                kill_scope: "none",
              },
            ],
            policy: {
              child_resource_guard: "balanced",
              pressure_stagger_enabled: true,
              swap_warning_gb: 4,
              swap_critical_gb: 8,
              ram_warning_avail_pct: 15,
              ram_critical_avail_pct: 8,
              resident_idle_ttl_minutes: 15,
              shared_resident_idle_cap: 6,
              updated_at_ms: 1000,
            },
          },
        };
      }
      return { status: 404, body: {} };
    });

    const bridge = new ResourceManagerBridge({
      requestDaemon,
      getAppMetrics: () => SAMPLE_ELECTRON_METRICS,
      resolveLocalServerHome: () => "/Users/alice/.linger",
      inspectLocalServices: async () => [
        {
          id: "postgres",
          pid: 3001,
          running: true,
          memoryBytes: 150 * 1024 ** 2,
        },
        {
          id: "teamhub",
          pid: 3002,
          running: true,
          memoryBytes: 80 * 1024 ** 2,
        },
        {
          id: "node-services",
          pid: 3003,
          running: true,
          memoryBytes: 190 * 1024 ** 2,
        },
        { id: "web", pid: 3004, running: true, memoryBytes: 40 * 1024 ** 2 },
      ],
      homeDir: "/Users/alice",
    });

    const snap = await bridge.getSnapshot();
    expect(snap.daemonReachable).toBe(true);
    expect(snap.coreServices.map((s) => s.id)).toContain("computer-daemon");
    expect(snap.coreServices.map((s) => s.id)).toContain("postgres");
    expect(snap.coreServices.map((s) => s.id)).toContain("node-services");
    expect(snap.coreServices.find((s) => s.id === "postgres")?.canRestart).toBe(
      false,
    );
    expect(
      snap.coreServices.find((s) => s.id === "node-services")?.canRestart,
    ).toBe(true);
    expect(snap.summary.totalProcessCount).toBeGreaterThan(3);
    expect(snap.summary.coreEngineBytes).toBeGreaterThan(500 * 1024 ** 2);
  });

  it("degrades gracefully when daemon socket is unreachable", async () => {
    const bridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => {
        throw new Error("ENOENT control.sock");
      }),
      getAppMetrics: () => SAMPLE_ELECTRON_METRICS,
      homeDir: "/Users/alice",
    });

    const health = await bridge.getHealth();
    expect(health.daemonReachable).toBe(false);
    expect(health.electronMemoryBytes).toBe(490 * 1024 * 1024);

    const snap = await bridge.getSnapshot();
    expect(snap.daemonReachable).toBe(false);
    expect(
      snap.coreServices.find((s) => s.id === "computer-daemon")?.running,
    ).toBe(false);
    expect(
      snap.coreServices.find((s) => s.id === "computer-daemon")?.canRestart,
    ).toBe(true);
  });

  it("enforces strict allowlist for restart_core_service and rejects unauthorized services", async () => {
    const restarted: string[] = [];
    const bridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({ status: 200, body: {} })),
      getAppMetrics: () => [],
      restartCoreService: async (serviceId) => {
        restarted.push(serviceId);
      },
      homeDir: "/Users/alice",
    });

    expect(isAllowlistedRestartService("node-services")).toBe(true);
    expect(isAllowlistedRestartService("teamhub")).toBe(true);
    expect(isAllowlistedRestartService("computer-daemon")).toBe(true);
    expect(isAllowlistedRestartService("postgres")).toBe(false);
    expect(isAllowlistedRestartService("finder")).toBe(false);

    const blocked = await bridge.runAction({
      action: "restart_core_service",
      serviceId: "postgres" as "teamhub",
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.errorCode).toBe("FORBIDDEN_SERVICE");
    expect(restarted).toEqual([]);

    const allowed = await bridge.runAction({
      action: "restart_core_service",
      serviceId: "node-services",
    });
    expect(allowed.ok).toBe(true);
    expect(restarted).toEqual(["node-services"]);
  });

  it("validates IPC arguments with strict zod schemas including real-machine nanosecond string startTimeNs", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const requestDaemon = vi.fn(async () => ({
      status: 200,
      body: { ok: true, affected_count: 1 },
    }));
    const bridge = new ResourceManagerBridge({
      requestDaemon,
      getAppMetrics: () => [],
      homeDir: "/Users/alice",
    });

    registerResourceManagerIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (v) => v,
      bridge,
    );

    const runAction = handlers.get(IPC.resourcesRunAction)!;
    // Real-machine nanosecond timestamp (> Number.MAX_SAFE_INTEGER) passes as decimal string.
    const realNs = "1797331200123456789";
    expect(
      parseResourceActionRequest({
        action: "terminate_tree",
        pid: 4242,
        startTimeNs: realNs,
      }),
    ).toEqual({
      action: "terminate_tree",
      pid: 4242,
      startTimeNs: realNs,
    });
    await runAction({
      action: "kill_tree",
      pid: 4242,
      startTimeNs: realNs,
    });
    expect(requestDaemon).toHaveBeenCalledWith(
      "POST",
      "/v1/resources/actions",
      {
        action: "kill_tree",
        pid: 4242,
        start_time_ns: realNs,
      },
    );

    // JS numbers, non-numeric strings, zero, and pid <= 1 are strictly rejected.
    expect(() =>
      runAction({ action: "kill_tree", pid: 1, startTimeNs: realNs }),
    ).toThrow();
    expect(() =>
      runAction({ action: "kill_tree", pid: 4242, startTimeNs: 12345 }),
    ).toThrow();
    expect(() =>
      runAction({ action: "terminate_tree", pid: 4242, startTimeNs: "abc" }),
    ).toThrow();
    expect(() =>
      runAction({ action: "terminate_tree", pid: 4242, startTimeNs: "0" }),
    ).toThrow();
    expect(() =>
      runAction({ action: "restart_core_service", serviceId: "postgres" }),
    ).toThrow();
    expect(() =>
      runAction({ action: "restart_core_service", serviceId: "web" }),
    ).toThrow();

    // Rounding conflict (4.01 vs 4.04 both round to 4.0) MUST be rejected before saving.
    expect(() =>
      parseResourcePolicy({
        childResourceGuard: "balanced",
        pressureStaggerEnabled: true,
        swapWarningGb: 4.01,
        swapCriticalGb: 4.04,
        ramWarningAvailPct: 15,
        ramCriticalAvailPct: 8,
        residentIdleTtlMinutes: 15,
        sharedResidentIdleCap: 6,
      }),
    ).toThrow();

    const setPolicy = handlers.get(IPC.resourcesSetPolicy)!;
    expect(() =>
      setPolicy({
        childResourceGuard: "balanced",
        pressureStaggerEnabled: true,
        swapWarningGb: 10,
        swapCriticalGb: 5,
        ramWarningAvailPct: 15,
        ramCriticalAvailPct: 8,
        residentIdleTtlMinutes: 15,
        sharedResidentIdleCap: 6,
      }),
    ).toThrow();
  });

  it("correlates real local core service memory via extra_pids and reports null when unavailable", async () => {
    const requestedPaths: string[] = [];
    const bridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        requestedPaths.push(reqPath);
        return {
          status: 200,
          body: {
            sampled_at_ms: 1_700_000_000_000,
            summary: {
              total_lingerx_memory_bytes: 100 * 1024 ** 2,
              core_engine_bytes: 100 * 1024 ** 2,
              total_process_count: 1,
            },
            groups: [
              {
                id: "core_engine",
                memory_bytes: 100 * 1024 ** 2,
                process_count: 1,
                orphan_count: 0,
              },
            ],
            processes: [
              {
                pid: 2000,
                ppid: 1,
                pgid: 2000,
                start_time_ns: "1797331200000000000",
                name: "linger-computer-daemon",
                role: "core",
                category: "core_engine",
                memory_bytes: 100 * 1024 ** 2,
                subtree_memory_bytes: 100 * 1024 ** 2,
                cpu_pct: 1.5,
              },
            ],
            extra_pid_metrics: {
              "3002": {
                pid: 3002,
                start_time_ns: "1797331200000000001",
                memory_bytes: 180 * 1024 ** 2,
                cpu_pct: 4.2,
                elapsed_ms: 60_000,
              },
              // PID 3003 intentionally omitted to verify unavailable -> null (not 0).
            },
          },
        };
      }),
      getAppMetrics: () => [],
      resolveLocalServerHome: () => "/Users/alice/.linger",
      inspectLocalServices: async () => [
        { id: "teamhub", pid: 3002, running: true },
        { id: "node-services", pid: 3003, running: true },
      ],
      homeDir: "/Users/alice",
    });

    const snap = await bridge.getSnapshot();
    expect(requestedPaths[0]).toBe(
      "/v1/resources/snapshot?extra_pids=3002,3003",
    );
    const teamhub = snap.coreServices.find((s) => s.id === "teamhub");
    const ns = snap.coreServices.find((s) => s.id === "node-services");
    expect(teamhub?.memoryBytes).toBe(180 * 1024 ** 2);
    expect(teamhub?.cpuPct).toBe(4.2);
    expect(ns?.memoryBytes).toBeNull();
    expect(ns?.cpuPct).toBeNull();
    expect(snap.summary.coreEngineBytes).toBe(280 * 1024 ** 2);
  });

  it("deduplicates concurrent in-flight actions from multiple triggers (tray + UI)", async () => {
    let resolveDaemon!: (v: { status: number; body: unknown }) => void;
    const requestDaemon = vi.fn(
      () =>
        new Promise<{ status: number; body: unknown }>((resolve) => {
          resolveDaemon = resolve;
        }),
    );
    const bridge = new ResourceManagerBridge({
      requestDaemon,
      getAppMetrics: () => [],
      homeDir: "/Users/alice",
    });

    const p1 = bridge.runAction({ action: "one_click_relief" });
    const p2 = bridge.runAction({ action: "one_click_relief" });
    expect(requestDaemon).toHaveBeenCalledTimes(1);

    resolveDaemon({
      status: 200,
      body: { ok: true, affected_count: 2, orphans_reaped: 2 },
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    expect(r1.orphansReaped).toBe(2);
  });

  it("restarts targeted local core service without switching a remote-connected user's server and enforces real /readyz and port checks", async () => {
    const env = await setupLocalRestartTestEnv(false);
    try {
      const { localServer, switchRelease, signIn } = env.createLocalServer();

      // 1. Missing instance/ports MUST NOT be treated as ready (no fake success)
      // even when the service PID itself has rotated.
      let missingPortInspects = 0;
      await expect(
        executeRestartCoreService("node-services", localServer, {
          targetRelease: "0.8.5",
          healthTimeoutMs: 180,
          pollIntervalMs: 30,
          fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
          inspectService: async () => {
            missingPortInspects += 1;
            return {
              running: true,
              pid: missingPortInspects === 1 ? 5001 : 5002,
            };
          },
        }),
      ).rejects.toThrow(/port is missing/i);

      // Write a real instance.json with valid TeamHub & node-services ports.
      await env.writeInstanceFile();

      // 2. TeamHub MUST probe /readyz (returning 200 on /healthz while /readyz=503 MUST fail!).
      const teamhubUrls: string[] = [];
      let th503Inspects = 0;
      await expect(
        executeRestartCoreService("teamhub", localServer, {
          healthTimeoutMs: 180,
          pollIntervalMs: 30,
          fetchImpl: vi.fn(async (input) => {
            const url = String(input);
            teamhubUrls.push(url);
            if (url.endsWith("/healthz")) {
              return new Response("ok", { status: 200 });
            }
            return new Response("db migrating", { status: 503 });
          }),
          inspectService: async () => {
            th503Inspects += 1;
            return { running: true, pid: th503Inspects === 1 ? 5010 : 5011 };
          },
        }),
      ).rejects.toThrow(/\/readyz returned HTTP 503/i);
      expect(teamhubUrls.length).toBeGreaterThan(0);
      expect(teamhubUrls.every((u) => u.endsWith(":14180/readyz"))).toBe(true);

      // 3. Restart waits until PID refreshes AND /readyz responds 200 OK.
      let inspectCount = 0;
      const readyUrls: string[] = [];
      await executeRestartCoreService("node-services", localServer, {
        targetRelease: "0.8.5",
        healthTimeoutMs: 2_000,
        pollIntervalMs: 25,
        fetchImpl: vi.fn(async (input) => {
          readyUrls.push(String(input));
          return new Response("ok", { status: 200 });
        }),
        inspectService: async () => {
          inspectCount += 1;
          // Pre-restart call #1 sees PID 6001; first post-restart poll #2 still sees 6001; poll #3 sees new PID 6002.
          return { running: true, pid: inspectCount <= 2 ? 6001 : 6002 };
        },
      });
      expect(inspectCount).toBe(3);
      expect(readyUrls).toEqual(["http://127.0.0.1:14181/readyz"]);
      expect(switchRelease).toHaveBeenCalledWith(
        "0.8.5",
        expect.objectContaining({ services: ["node-services"] }),
      );
      expect(signIn).not.toHaveBeenCalled();

      // 4. TeamHub succeeds once /readyz returns 200 with a fresh PID.
      let thInspect = 0;
      await executeRestartCoreService("teamhub", localServer, {
        healthTimeoutMs: 2_000,
        pollIntervalMs: 25,
        fetchImpl: vi.fn(async (input) => {
          expect(String(input)).toBe("http://127.0.0.1:14180/readyz");
          return new Response("ok", { status: 200 });
        }),
        inspectService: async () => {
          thInspect += 1;
          return { running: true, pid: thInspect === 1 ? 7001 : 7002 };
        },
      });
      expect(signIn).not.toHaveBeenCalled();

      // 5. Readiness wait rejects when service fails to come back up.
      await expect(
        executeRestartCoreService("node-services", localServer, {
          targetRelease: "0.8.5",
          healthTimeoutMs: 180,
          pollIntervalMs: 30,
          fetchImpl: vi.fn(async () => new Response("down", { status: 503 })),
          inspectService: async () => ({ running: false }),
        }),
      ).rejects.toThrow(/Timed out waiting for node-services/i);
    } finally {
      await env.cleanup();
    }
  });

  it("propagates computer-daemon startup failures and waits for refreshed daemon health on restart_core_service", async () => {
    // Part A: ComputerDaemonModule.rotateToExpectedBinaryNow() must throw when spawn fails
    // instead of swallowing the launch error behind background retry.
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "linger-daemon-fail-"));
    try {
      const configStore = new ConfigStore(path.join(tmpDir, "config.json"));
      configStore.update({
        computerId: "comp-test",
        tenantId: "tenant-test",
        displayName: "Test Mac",
      });
      const credentials = new CredentialStore(
        path.join(tmpDir, "credential.json"),
      );
      credentials.write({
        computerId: "comp-test",
        token: "sr1.test-credential-0123456789abcdefghij",
        gatewayUrl: "ws://127.0.0.1:14181/runner",
      });
      const ctx: ModuleContext = {
        bus: new EventBus(),
        config: configStore,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("unused");
        },
      };
      const daemon = new ComputerDaemonModule({
        spawn: () => {
          throw new Error("ENOENT linger-computer-daemon");
        },
        credentials,
        directory: path.join(tmpDir, "computer"),
        env: { HOME: tmpDir, PATH: "/usr/bin:/bin" },
      });
      await daemon.start(ctx);
      await expect(daemon.rotateToExpectedBinaryNow()).rejects.toThrow(
        /ENOENT linger-computer-daemon/,
      );
      await daemon.stop("quit");

      // Part A2: ComputerDaemonModule.rotateToExpectedBinaryNow() returns { launchedPid }
      // when spawning a replacement child with a valid positive OS PID.
      let spawnCount = 0;
      const okDaemon = new ComputerDaemonModule({
        spawn: () => {
          spawnCount += 1;
          const exitListeners: Array<
            (code: number | null, reason?: string) => void
          > = [];
          return {
            pid: spawnCount === 1 ? 5101 : 5102,
            onExit: (listener) => {
              exitListeners.push(listener);
            },
            onLine: () => {},
            write: () => {},
            stop: () => {
              for (const fn of exitListeners.splice(0)) fn(0);
            },
            kill: () => {
              for (const fn of exitListeners.splice(0)) fn(null);
            },
          };
        },
        credentials,
        directory: path.join(tmpDir, "computer-ok"),
        env: { HOME: tmpDir, PATH: "/usr/bin:/bin" },
      });
      await okDaemon.start(ctx);
      const rotateProof = await okDaemon.rotateToExpectedBinaryNow();
      expect(rotateProof).toEqual({ launchedPid: 5102 });
      await okDaemon.stop("quit");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    // Part B: ResourceManagerBridge returns ok=false when daemon restart throws.
    const { result: failed } = await runDaemonRestartCase(
      async () => ({
        status: 200,
        body: { daemon_pid: 4001, daemon_instance_id: "daemon-old" },
      }),
      {
        timeoutMs: 200,
        restartCoreService: async () => {
          throw new Error("spawn EACCES");
        },
      },
    );
    expect(failed.ok).toBe(false);
    expect(failed.errorCode).toBe("RESTART_FAILED");
    expect(failed.message).toContain("spawn EACCES");

    // Part C: ResourceManagerBridge waits until /v1/resources/health answers with refreshed daemon_instance_id.
    const { result: succeeded, getStep: getOkSteps } =
      await runDaemonRestartCase(
        async (step) => {
          if (step === 1) {
            return {
              status: 200,
              body: { daemon_pid: 4001, daemon_instance_id: "daemon-old" },
            };
          }
          if (step === 2) throw new Error("ECONNREFUSED");
          return {
            status: 200,
            body: { daemon_pid: 4002, daemon_instance_id: "daemon-new" },
          };
        },
        { timeoutMs: 1_000 },
      );
    expect(succeeded.ok).toBe(true);
    expect(getOkSteps()).toBeGreaterThanOrEqual(3);

    // Part D: ResourceManagerBridge times out with ok=false when daemon never refreshes.
    const { result: timedOut } = await runDaemonRestartCase(async () => ({
      status: 200,
      body: { daemon_pid: 4001, daemon_instance_id: "daemon-old" },
    }));
    expect(timedOut.ok).toBe(false);
    expect(timedOut.errorCode).toBe("RESTART_FAILED");
  });

  it("strictly rejects JS numeric start_time_ns and emits semantic labelKey/roleKey without synthesized English text", async () => {
    expect(asStartTimeNsString(123456789)).toBe("");
    expect(asStartTimeNsString(0)).toBe("");
    expect(asStartTimeNsString("0")).toBe("");
    expect(asStartTimeNsString("1797331200123456789")).toBe(
      "1797331200123456789",
    );

    const bridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({
        status: 200,
        body: {
          processes: [
            {
              pid: 2000,
              ppid: 1,
              pgid: 2000,
              start_time_ns: 123456789,
              name: "linger-computer-daemon",
              role: "core",
              category: "core_engine",
              memory_bytes: 100 * 1024 ** 2,
            },
          ],
        },
      })),
      getAppMetrics: () => SAMPLE_ELECTRON_METRICS,
      resolveLocalServerHome: () => "/Users/alice/.linger",
      inspectLocalServices: async () => [
        {
          id: "teamhub",
          pid: 3002,
          running: true,
          memoryBytes: 80 * 1024 ** 2,
        },
      ],
      homeDir: "/Users/alice",
    });

    const snap = await bridge.getSnapshot();
    const daemonNode = snap.processes.find((n) => n.pid === 2000);
    expect(daemonNode?.startTimeNs).toBe("");
    expect(daemonNode?.roleKey).toBe("process_role.core");

    const electronMain = snap.processes.find((n) => n.pid === 1001);
    expect(electronMain?.labelKey).toBe("core_service.electron_main");
    expect(electronMain?.roleKey).toBe("process_role.core");
    expect(electronMain?.commandSummary).toBe("");
    expect(electronMain?.name).not.toContain("Desktop Shell");

    const teamhubNode = snap.processes.find((n) => n.pid === 3002);
    expect(teamhubNode?.labelKey).toBe("core_service.teamhub");
    expect(teamhubNode?.roleKey).toBe("process_role.core");
    expect(teamhubNode?.commandSummary).toBe("");
  });

  it("resolves Windows daemon control pipe path asynchronously without sync I/O", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "linger-win-pipe-"));
    try {
      await mkdir(path.join(tmpDir, "daemon.lock"), { recursive: true });
      await writeFile(
        path.join(tmpDir, "daemon.lock", "owner.json"),
        JSON.stringify({ nonce: "test-nonce-async-123" }),
        "utf8",
      );
      const pipe = await resolveDaemonControlSocketPathAsync(tmpDir, "win32");
      expect(pipe).toMatch(/^\\\\\.\\pipe\\linger-computer-[0-9a-f]{64}$/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders Resource Manager submenu beside Privacy & Network inside Safety & Modes in tray menu", () => {
    const baseHealth: DesktopResourceHealth = {
      sampledAtMs: Date.now(),
      daemonReachable: true,
      hostMemoryPressure: "normal",
      hostRamTotalBytes: 24 * 1024 ** 3,
      hostRamAvailableBytes: 12.2 * 1024 ** 3,
      hostRamUsedBytes: 11.8 * 1024 ** 3,
      hostSwapUsedBytes: 512 * 1024 ** 2,
      hostSwapTotalBytes: 4 * 1024 ** 3,
      hostCompressedBytes: 1 * 1024 ** 3,
      loadAvg: [1.1, 1.2, 1.0],
      activeOperationsCount: 1,
      parkedResidentsCount: 1,
      loadedModelsCount: 0,
      knownOrphanCount: 0,
      knownOrphanBytes: 0,
      reclaimableEstimateBytes: 0,
      backpressureActive: false,
      electronMemoryBytes: 300 * 1024 ** 2,
      nativeServicesMemoryBytes: 200 * 1024 ** 2,
      totalLingerXMemoryBytes: 500 * 1024 ** 2,
    };

    const itemsNormal = trayMenu(
      {
        status: { tone: "online", label: "Online", running: 1 },
        preventSleep: false,
        enrolled: true,
        platform: "darwin",
        resourceHealth: baseHealth,
      },
      translator("en"),
    );

    const safetyNormal = itemsNormal.find(
      (i): i is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
        i.kind === "submenu" && i.label === "Safety & Modes",
    );
    expect(safetyNormal).toBeDefined();
    const privacyIdx = safetyNormal!.items.findIndex(
      (i: TrayMenuItem) =>
        i.kind === "action" && i.action === "open-network-activity",
    );
    expect(privacyIdx).toBeGreaterThan(-1);
    const nextItem = safetyNormal!.items[privacyIdx + 1];
    expect(nextItem?.kind).toBe("submenu");
    if (nextItem?.kind === "submenu") {
      expect(nextItem.label).toContain("11.8 / 24.0 GB");
      expect(nextItem.icon).toBe("resources");
      expect(
        nextItem.items.map((c) => (c.kind === "action" ? c.action : c.kind)),
      ).toEqual([
        "label",
        "separator",
        "run-resource-relief",
        "open-resource-manager",
      ]);
    }

    const itemsHigh = trayMenu(
      {
        status: { tone: "online", label: "Online", running: 1 },
        preventSleep: false,
        enrolled: true,
        platform: "darwin",
        resourceHealth: {
          ...baseHealth,
          hostMemoryPressure: "warning",
          hostRamUsedBytes: 18.4 * 1024 ** 3,
          knownOrphanCount: 2,
        },
      },
      translator("zh-CN"),
    );
    const safetyHigh = itemsHigh.find(
      (i): i is Extract<TrayMenuItem, { readonly kind: "submenu" }> =>
        i.kind === "submenu" && i.icon === "resources-alert",
    );
    expect(safetyHigh).toBeDefined();
    expect(safetyHigh?.badge).toEqual({ type: "alerts", count: 2 });
    const highItem = safetyHigh!.items[privacyIdx + 1];
    expect(highItem?.kind).toBe("submenu");
    if (highItem?.kind === "submenu") {
      expect(highItem.icon).toBe("resources-alert");
      expect(highItem.label).toContain("18.4 / 24.0 GB");
      expect(highItem.badge).toEqual({ type: "alerts", count: 2 });
    }
  });

  it("rejects empty 200 {} daemon health, missing service PIDs, and pre-restart probe failures on restart_core_service", async () => {
    const runDaemonRestart = async (
      onHealth: (step: number) => Promise<{ status: number; body: unknown }>,
      opts?: Parameters<typeof runDaemonRestartCase>[1],
    ) => (await runDaemonRestartCase(onHealth, opts)).result;

    // 1. Daemon /v1/resources/health returning HTTP 200 {} after restart MUST time out and fail.
    const resEmptyAfterKnown = await runDaemonRestart(async (step) =>
      step === 1
        ? {
            status: 200,
            body: { daemon_pid: 4100, daemon_instance_id: "daemon-4100" },
          }
        : { status: 200, body: {} },
    );
    expect(resEmptyAfterKnown.ok).toBe(false);
    expect(resEmptyAfterKnown.errorCode).toBe("RESTART_FAILED");
    expect(resEmptyAfterKnown.message).toMatch(/missing daemon_instance_id/i);

    const resEmptyAlways = await runDaemonRestart(async () => ({
      status: 200,
      body: {},
    }));
    expect(resEmptyAlways.ok).toBe(false);
    expect(resEmptyAlways.errorCode).toBe("RESTART_FAILED");

    // Pre-restart unreachable daemon MUST still require complete daemon_instance_id + daemon_pid.
    const resPartial = await runDaemonRestart(async (step) => {
      if (step === 1) throw new Error("ECONNREFUSED");
      return { status: 200, body: { daemon_instance_id: "daemon-partial" } };
    });
    expect(resPartial.ok).toBe(false);
    expect(resPartial.errorCode).toBe("RESTART_FAILED");

    // Pre-restart persistently unknown with NO credible new-process proof MUST reject.
    const resUnknownNoProof = await runDaemonRestart(
      async (step) => {
        if (step <= 3) throw new Error("ECONNREFUSED");
        return {
          status: 200,
          body: { daemon_pid: 4202, daemon_instance_id: "daemon-4202" },
        };
      },
      { timeoutMs: 140, preProbeAttempts: 3 },
    );
    expect(resUnknownNoProof.ok).toBe(false);
    expect(resUnknownNoProof.errorCode).toBe("RESTART_FAILED");
    expect(resUnknownNoProof.message).toMatch(/restart_baseline_unverified/i);

    // Pre-restart transient failure recovered on short baseline retry, then rotated -> succeeds!
    const resRetryBaseline = await runDaemonRestart(
      async (step) => {
        if (step === 1) throw new Error("transient ECONNRESET");
        if (step === 2) {
          return {
            status: 200,
            body: { daemon_pid: 4201, daemon_instance_id: "daemon-4201" },
          };
        }
        return {
          status: 200,
          body: { daemon_pid: 4202, daemon_instance_id: "daemon-4202" },
        };
      },
      { timeoutMs: 500, preProbeAttempts: 3 },
    );
    expect(resRetryBaseline.ok).toBe(true);

    // Pre-restart persistently unknown + explicit launchedPid proof -> succeeds!
    const resProofPid = await runDaemonRestart(
      async (step) => {
        if (step <= 3) throw new Error("ECONNREFUSED");
        return {
          status: 200,
          body: { daemon_pid: 4203, daemon_instance_id: "daemon-4203" },
        };
      },
      {
        timeoutMs: 500,
        preProbeAttempts: 3,
        restartCoreService: async () => ({ launchedPid: 4203 }),
      },
    );
    expect(resProofPid.ok).toBe(true);

    // Pre-restart persistently unknown + untrusted HTTP self-reported daemon_started_at_ms > restartStartedAtMs
    // while real OS birth time (500) <= restartStartedAtMs (1000) MUST REJECT!
    let fakeClockMs = 1_000;
    const resRejectHttpStartedAt = await runDaemonRestart(
      async (step) => {
        if (step <= 3) throw new Error("ECONNREFUSED");
        fakeClockMs += 40;
        return {
          status: 200,
          body: {
            daemon_pid: 901,
            daemon_instance_id: "daemon-old-901",
            daemon_started_at_ms: 1_001,
          },
        };
      },
      {
        timeoutMs: 120,
        preProbeAttempts: 3,
        now: () => fakeClockMs,
        readProcessStartTimeMs: async () => 500,
      },
    );
    expect(resRejectHttpStartedAt.ok).toBe(false);
    expect(resRejectHttpStartedAt.errorCode).toBe("RESTART_FAILED");
    expect(resRejectHttpStartedAt.message).toMatch(
      /restart_baseline_unverified/i,
    );

    // Pre-restart persistently unknown + matching bootToken WITHOUT launchedPid
    // while old PID 901 has OS birth time (500) <= restartStartedAtMs (1000) MUST REJECT!
    let bootClockMs = 1_000;
    const resRejectBootTokenOnly = await runDaemonRestart(
      async (step) => {
        if (step <= 3) throw new Error("ECONNREFUSED");
        bootClockMs += 40;
        return {
          status: 200,
          body: {
            daemon_pid: 901,
            daemon_instance_id: "daemon-old-901",
            daemon_boot_token: "boot-token-old",
          },
        };
      },
      {
        timeoutMs: 120,
        preProbeAttempts: 3,
        now: () => bootClockMs,
        restartCoreService: async () => ({ bootToken: "boot-token-old" }),
        readProcessStartTimeMs: async () => 500,
      },
    );
    expect(resRejectBootTokenOnly.ok).toBe(false);
    expect(resRejectBootTokenOnly.errorCode).toBe("RESTART_FAILED");
    expect(resRejectBootTokenOnly.message).toMatch(
      /restart_baseline_unverified/i,
    );

    // Pre-restart persistently unknown + Proof B: real OS process start time (1001) > restartStartedAtMs (1000) -> ACCEPT!
    const resProofOsStartTime = await runDaemonRestart(
      async (step) => {
        if (step <= 3) throw new Error("ECONNREFUSED");
        return {
          status: 200,
          body: {
            daemon_pid: 4204,
            daemon_instance_id: "daemon-4204",
          },
        };
      },
      {
        timeoutMs: 500,
        preProbeAttempts: 3,
        now: () => 1_000,
        readProcessStartTimeMs: async (pid) => (pid === 4204 ? 1_001 : 500),
      },
    );
    expect(resProofOsStartTime.ok).toBe(true);

    // Known pre-restart baseline followed by changed daemon_instance_id with invalid daemon_pid MUST reject!
    for (const badPid of [undefined, 0, -42]) {
      const resBadPid = await runDaemonRestart(async (step) =>
        step === 1
          ? {
              status: 200,
              body: { daemon_pid: 4300, daemon_instance_id: "daemon-4300" },
            }
          : {
              status: 200,
              body: {
                daemon_instance_id: "daemon-4301-changed",
                ...(badPid !== undefined ? { daemon_pid: badPid } : {}),
              },
            },
      );
      expect(resBadPid.ok).toBe(false);
      expect(resBadPid.errorCode).toBe("RESTART_FAILED");
      expect(resBadPid.message).toMatch(/missing valid positive daemon_pid/i);
    }

    // 2. executeRestartCoreService: verify missing PID / probe failure NEVER passes as rotated.
    const env = await setupLocalRestartTestEnv(true);
    try {
      const { home } = env;
      const { localServer } = env.createLocalServer();

      const okFetch = () =>
        vi.fn(async () => new Response("ok", { status: 200 }));
      const shortOpts = {
        healthTimeoutMs: 140,
        pollIntervalMs: 25,
        preProbeAttempts: 2,
        preProbeDelayMs: 10,
      };

      // Case A: Known pre-restart PID 8001, post-restart missing pid + /readyz 200 -> MUST reject!
      let postMissingCalls = 0;
      await expect(
        executeRestartCoreService("teamhub", localServer, {
          ...shortOpts,
          fetchImpl: okFetch(),
          inspectService: async () =>
            ++postMissingCalls === 1
              ? { running: true, pid: 8001 }
              : { running: true },
        }),
      ).rejects.toThrow(/without a valid positive PID/i);

      // Case B: Pre-restart probe throws (unknown), post-restart still missing PID -> MUST reject!
      let preThrowCalls = 0;
      await expect(
        executeRestartCoreService("node-services", localServer, {
          ...shortOpts,
          fetchImpl: okFetch(),
          inspectService: async () => {
            if (++preThrowCalls <= 2) throw new Error("EACCES pre-restart");
            return { running: true };
          },
        }),
      ).rejects.toThrow(/without a valid positive PID/i);

      // Case C: Pre-restart probe persistently throws (unknown) with NO proof -> MUST reject!
      let unknownPersistCalls = 0;
      await expect(
        executeRestartCoreService("teamhub", localServer, {
          ...shortOpts,
          preProbeAttempts: 3,
          fetchImpl: okFetch(),
          inspectService: async () => {
            if (++unknownPersistCalls <= 3) throw new Error("pre-restart fail");
            return { running: true, pid: 9002 };
          },
        }),
      ).rejects.toThrow(/restart_baseline_unverified/i);

      // Case D: Pre-restart transient failure recovers on retry, post-restart PID rotates -> succeeds!
      let retryBaselineCalls = 0;
      await executeRestartCoreService("teamhub", localServer, {
        ...shortOpts,
        healthTimeoutMs: 1_000,
        preProbeAttempts: 3,
        fetchImpl: okFetch(),
        inspectService: async () => {
          retryBaselineCalls += 1;
          if (retryBaselineCalls === 1) throw new Error("transient error");
          return { running: true, pid: retryBaselineCalls === 2 ? 9001 : 9002 };
        },
      });
      expect(retryBaselineCalls).toBe(3);

      // Case E: Unknown pre-restart + OS processStartedAtMs strictly after restart -> succeeds!
      let startedProofCalls = 0;
      const futureServiceStartedAtMs = Date.now() + 60_000;
      await executeRestartCoreService("teamhub", localServer, {
        ...shortOpts,
        healthTimeoutMs: 1_000,
        fetchImpl: okFetch(),
        inspectService: async () => {
          if (++startedProofCalls <= 2) throw new Error("pre-restart fail");
          return {
            running: true,
            pid: 9004,
            processStartedAtMs: futureServiceStartedAtMs,
          };
        },
      });

      // Case F: Unknown pre-restart + explicit launchedPid matching post-restart -> succeeds!
      let pidProofCalls = 0;
      const hostWithPidProof = {
        home,
        hasLocalInstance: () => localServer.hasLocalInstance(),
        suspendRecovery: (reason: string) =>
          localServer.suspendRecovery(reason),
        switchRelease: vi.fn(async () => ({ launchedPid: 9005 })),
      };
      await executeRestartCoreService("node-services", hostWithPidProof, {
        ...shortOpts,
        healthTimeoutMs: 1_000,
        fetchImpl: okFetch(),
        inspectService: async () => {
          if (++pidProofCalls <= 2) throw new Error("pre-restart fail");
          return { running: true, pid: 9005 };
        },
      });
    } finally {
      await env.cleanup();
    }
  });

  it("enforces tri-state port probes, blocks /readyz 3xx redirects, and rejects generic proof.pid aliases for teamhub, node-services, and computer-daemon", async () => {
    const errnoErr = (message: string, code: string): NodeJS.ErrnoException =>
      Object.assign(new Error(message), { code });
    const makeRecord = (svc: "teamhub" | "node-services", pid: number) =>
      JSON.stringify({
        schemaVersion: 1,
        name: svc,
        pid,
        birth: "darwin:Wed:Dec:16:08:00:00:2026:501:9001",
        lease: "a".repeat(64),
        configuration: "b".repeat(64),
      });

    // 1. Daemon restart MUST reject generic proof.pid (without explicit launchedPid).
    const { result: daemonGenericPidRes } = await runDaemonRestartCase(
      async (step) => {
        if (step <= 2) throw errnoErr("ECONNREFUSED", "ECONNREFUSED");
        return {
          status: 200,
          body: { daemon_pid: 4299, daemon_instance_id: "daemon-4299" },
        };
      },
      {
        preProbeAttempts: 2,
        restartCoreService: async () =>
          ({ pid: 4299 }) as unknown as { readonly launchedPid?: number },
      },
    );
    expect(daemonGenericPidRes.ok).toBe(false);
    expect(daemonGenericPidRes.errorCode).toBe("RESTART_FAILED");
    expect(daemonGenericPidRes.message).toMatch(/restart_baseline_unverified/i);

    const env = await setupLocalRestartTestEnv(true);
    try {
      const makeHost = (onSwitch?: () => Promise<unknown>) => {
        const { localServer } = env.createLocalServer();
        return {
          home: localServer.home,
          hasLocalInstance: () => localServer.hasLocalInstance(),
          suspendRecovery: (r: string) => localServer.suspendRecovery(r),
          switchRelease: vi.fn(async () =>
            onSwitch
              ? ((await onSwitch()) as void | { readonly launchedPid?: number })
              : undefined,
          ),
        };
      };
      const base = {
        healthTimeoutMs: 120,
        pollIntervalMs: 25,
        preProbeAttempts: 2,
        preProbeDelayMs: 10,
      };
      const oldOsStart = Date.now() - 120_000;
      const okFetch = () =>
        vi.fn(async () => new Response("ok", { status: 200 }));

      for (const serviceId of ["teamhub", "node-services"] as const) {
        // Case 1: ENOENT + port probe timeout + old process recovers 200 without proof -> REJECT!
        let timeoutSwitched = false;
        await expect(
          executeRestartCoreService(
            serviceId,
            makeHost(async () => {
              timeoutSwitched = true;
            }),
            {
              ...base,
              fetchImpl: vi.fn(async () => {
                if (!timeoutSwitched) throw errnoErr("timed out", "ETIMEDOUT");
                return new Response("ok", { status: 200 });
              }),
              readRecordFile: async () => {
                if (!timeoutSwitched) throw errnoErr("ENOENT", "ENOENT");
                return makeRecord(serviceId, 9701);
              },
              inspectNative: async () => ({ running: true, pid: 9701 }),
              readProcessStartTimeMs: async () => oldOsStart,
              isPidConfirmedGone: () => false,
            },
          ),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // Case 2: ENOENT + loadInstance throws + old process recovers 200 without proof -> REJECT!
        let instErrSwitched = false;
        await expect(
          executeRestartCoreService(
            serviceId,
            makeHost(async () => {
              instErrSwitched = true;
            }),
            {
              ...base,
              loadInstanceImpl: async (opts) => {
                if (!instErrSwitched) throw errnoErr("EACCES", "EACCES");
                return loadInstance(opts);
              },
              fetchImpl: okFetch(),
              readRecordFile: async () => {
                if (!instErrSwitched) throw errnoErr("ENOENT", "ENOENT");
                return makeRecord(serviceId, 9702);
              },
              inspectNative: async () => ({ running: true, pid: 9702 }),
              readProcessStartTimeMs: async () => oldOsStart,
              isPidConfirmedGone: () => false,
            },
          ),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // Case 3: Generic proof.pid (without explicit launchedPid) -> REJECT!
        let pidAliasSwitched = false;
        await expect(
          executeRestartCoreService(
            serviceId,
            makeHost(async () => {
              pidAliasSwitched = true;
              return { pid: 9703 };
            }),
            {
              ...base,
              fetchImpl: okFetch(),
              readRecordFile: async () => {
                if (!pidAliasSwitched) throw errnoErr("EACCES", "EACCES");
                return makeRecord(serviceId, 9703);
              },
              inspectNative: async () => ({ running: true, pid: 9703 }),
              readProcessStartTimeMs: async () => oldOsStart,
              isPidConfirmedGone: () => false,
            },
          ),
        ).rejects.toThrow(/restart_baseline_unverified/i);

        // Case 4: /readyz returns 302 -> /signin -> REJECT and enforce redirect: "manual"!
        let redirectCalls = 0;
        const redirects: Array<RequestRedirect | undefined> = [];
        await expect(
          executeRestartCoreService(serviceId, makeHost(), {
            ...base,
            fetchImpl: vi.fn(async (_input, init) => {
              redirects.push(init?.redirect);
              return new Response("", {
                status: 302,
                headers: { location: "/signin" },
              });
            }),
            inspectService: async () => ({
              running: true,
              pid: ++redirectCalls === 1 ? 9801 : 9802,
            }),
          }),
        ).rejects.toThrow(/\/readyz redirected with HTTP 302/i);
        expect(redirects.length).toBeGreaterThan(0);
        expect(redirects.every((r) => r === "manual")).toBe(true);
      }
    } finally {
      await env.cleanup();
    }
  });

  it("defaults pressureStaggerEnabled to false in DEFAULT_POLICY and wire mapping", () => {
    expect(DEFAULT_POLICY.pressureStaggerEnabled).toBe(false);
    expect(mapPolicyFromDaemon(undefined).pressureStaggerEnabled).toBe(false);
    expect(mapPolicyFromDaemon({}).pressureStaggerEnabled).toBe(false);
    expect(
      mapPolicyFromDaemon({ pressure_stagger_enabled: true })
        .pressureStaggerEnabled,
    ).toBe(true);
  });

  it("reports status='unknown' with inspectionError instead of synthesizing running=false when a native process record is corrupt (P1-4)", async () => {
    const home = await mkdtemp(
      path.join(os.tmpdir(), "linger-rm-corrupt-native-"),
    );
    try {
      const instRoot = instanceRoot({ name: "desktop", home });
      const processesDir = path.join(instRoot, "native", "processes");
      await mkdir(processesDir, { recursive: true, mode: 0o700 });
      await writeFile(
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
      await writeFile(path.join(instRoot, "native.env"), "", { mode: 0o600 });
      // Write a corrupt teamhub.json process record so inspectNativeProcesses throws.
      await writeFile(
        path.join(processesDir, "teamhub.json"),
        "{not valid json",
        { mode: 0o600 },
      );

      const bridge = new ResourceManagerBridge({
        requestDaemon: async () => ({ status: 200, body: {} }),
        getAppMetrics: () => SAMPLE_ELECTRON_METRICS,
        resolveLocalServerHome: () => home,
        homeDir: home,
      });

      const snapshot = await bridge.getSnapshot();
      const teamhub = snapshot.coreServices.find((s) => s.id === "teamhub");
      expect(teamhub).toBeDefined();
      expect(teamhub?.status).toBe("unknown");
      expect(teamhub?.running).toBe(false);
      expect(teamhub?.inspectionError).toBeTruthy();

      for (const healthyId of [
        "postgres",
        "node-services",
        "web",
        "livekit",
        "rustxng",
      ]) {
        const svc = snapshot.coreServices.find((s) => s.id === healthyId);
        expect(svc).toBeDefined();
        expect(svc?.status).toBe("stopped");
        expect(svc?.running).toBe(false);
      }

      // Also verify a 0-byte truncated process record (e.g. power-loss empty
      // teamhub.json) is reported as status="unknown", NEVER as "stopped"!
      await writeFile(path.join(processesDir, "teamhub.json"), "", {
        mode: 0o600,
      });
      const zeroByteSnap = await bridge.getSnapshot();
      const zeroByteTeamhub = zeroByteSnap.coreServices.find(
        (s) => s.id === "teamhub",
      );
      expect(zeroByteTeamhub?.status).toBe("unknown");
      expect(zeroByteTeamhub?.running).toBe(false);
      expect(zeroByteTeamhub?.inspectionError).toBeTruthy();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent getHealth calls, clears inFlight on rejection, and respects maxAgeMs TTL cache", async () => {
    let nowMs = 100_000;
    let resolveDaemon!: (value: { status: number; body: unknown }) => void;
    let rpcCalls = 0;

    const requestDaemon = vi.fn(() => {
      rpcCalls += 1;
      if (rpcCalls === 1) {
        return new Promise<{ status: number; body: unknown }>((resolve) => {
          resolveDaemon = resolve;
        });
      }
      if (rpcCalls === 2) {
        return Promise.reject(new Error("transient daemon failure"));
      }
      return Promise.resolve({
        status: 200,
        body: {
          sampled_at_ms: nowMs,
          host_memory_pressure: "normal",
          host_ram_total_bytes: 24 * 1024 ** 3,
          host_ram_available_bytes: 8 * 1024 ** 3,
          host_ram_used_bytes: 16 * 1024 ** 3,
        },
      });
    });

    const bridge = new ResourceManagerBridge({
      requestDaemon,
      getAppMetrics: () => SAMPLE_ELECTRON_METRICS,
      homeDir: os.tmpdir(),
      now: () => nowMs,
    });

    // Two concurrent getHealth() calls coalesce into 1 daemon RPC.
    const p1 = bridge.getHealth();
    const p2 = bridge.getHealth();
    expect(requestDaemon).toHaveBeenCalledTimes(1);
    resolveDaemon({
      status: 200,
      body: {
        sampled_at_ms: nowMs,
        host_memory_pressure: "normal",
        host_ram_total_bytes: 24 * 1024 ** 3,
        host_ram_available_bytes: 6.5 * 1024 ** 3,
        host_ram_used_bytes: 17.5 * 1024 ** 3,
      },
    });
    const [h1, h2] = await Promise.all([p1, p2]);
    expect(h1).toBe(h2);
    expect(h1.hostRamUsedBytes).toBe(17.5 * 1024 ** 3);

    // Within maxAgeMs (5s), cached health is returned without another RPC.
    nowMs += 3_000;
    const cached = await bridge.getHealth({ maxAgeMs: 5_000 });
    expect(cached).toBe(h1);
    expect(requestDaemon).toHaveBeenCalledTimes(1);

    // After maxAgeMs expires, a fresh RPC fires (2nd call fails -> fallback health, #healthInFlight cleared in finally).
    nowMs += 3_000;
    const afterFailure = await bridge.getHealth({ maxAgeMs: 5_000 });
    expect(requestDaemon).toHaveBeenCalledTimes(2);
    expect(afterFailure.daemonReachable).toBe(false);

    // Next call after maxAgeMs succeeds cleanly (proving #healthInFlight was cleared).
    nowMs += 6_000;
    const recovered = await bridge.getHealth({ maxAgeMs: 5_000 });
    expect(requestDaemon).toHaveBeenCalledTimes(3);
    expect(recovered.daemonReachable).toBe(true);
    expect(recovered.hostRamUsedBytes).toBe(16 * 1024 ** 3);
  });
});
