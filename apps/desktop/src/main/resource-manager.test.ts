import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  composeProject,
  instanceRoot,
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

  it("strips commandSummary and redacts local model keys, provider keys, URL creds, and non-home paths during exportSnapshot", async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), "linger-rm-redact-"));
    try {
      const instDir = path.join(tmpHome, "instances", "desktop");
      const deploymentDir = path.join(
        tmpHome,
        "runtime",
        "localmodels",
        "models",
        "deployments",
        "qwen3",
      );
      const localmodelsStateDir = path.join(
        tmpHome,
        "runtime",
        "localmodels",
        "state",
      );
      await mkdir(instDir, { recursive: true });
      await mkdir(deploymentDir, { recursive: true });
      await mkdir(localmodelsStateDir, { recursive: true });
      await writeFile(
        path.join(instDir, "user.env"),
        "COMPOSIO_API_KEY=comp_live_provider_secret_987654\n",
        "utf8",
      );
      await writeFile(
        path.join(deploymentDir, "api-key"),
        "lm_local_model_secret_654321\n",
        "utf8",
      );
      await writeFile(
        path.join(localmodelsStateDir, "byok.json"),
        JSON.stringify({ api_key: "byok_secret_key_777888" }),
        "utf8",
      );

      let exportedText = "";
      const bridge = new ResourceManagerBridge({
        requestDaemon: vi.fn(async () => ({
          status: 200,
          body: {
            processes: [
              {
                pid: 2222,
                ppid: 1,
                pgid: 2222,
                start_time_ns: "1797331200123456789",
                name: "worker",
                role: "agent",
                category: "active_tasks",
                command_summary:
                  "node /Users/secretuser/work/app.js --token secret_abc -H Authorization: Bearer tok_super_secret_1234567890",
                operation_id:
                  "op-https://alice:pass_xyz@host.internal/api-comp_live_provider_secret_987654-lm_local_model_secret_654321-byok_secret_key_777888",
                workitem_id: "/opt/corp-private/secrets/vault.json",
                memory_bytes: 1024,
                subtree_memory_bytes: 1024,
                cpu_pct: 1,
                elapsed_ms: 1000,
                is_orphan: false,
                can_kill: true,
                kill_scope: "tree",
              },
            ],
          },
        })),
        getAppMetrics: () => [],
        resolveLocalServerHome: () => tmpHome,
        homeDir: "/Users/secretuser",
        saveExportFile: async (filename, content) => {
          exportedText = content;
          return {
            ok: true,
            path: `/tmp/${filename}`,
            filename,
            sizeBytes: Buffer.byteLength(content, "utf8"),
          };
        },
      });

      const result = await bridge.exportSnapshot();
      expect(result.ok).toBe(true);
      expect(exportedText).toContain("lingerx.resource-diagnostics/v1");
      // Free-form commandSummary is stripped by default from exported diagnostics.
      expect(exportedText).not.toContain('"commandSummary"');
      // Zero plaintext secrets or sensitive paths may remain.
      for (const secret of [
        "/Users/secretuser",
        "secret_abc",
        "tok_super_secret_1234567890",
        "comp_live_provider_secret_987654",
        "lm_local_model_secret_654321",
        "byok_secret_key_777888",
        "pass_xyz",
        "/opt/corp-private/secrets",
      ]) {
        expect(exportedText).not.toContain(secret);
      }
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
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
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "linger-rm-restart-"));
    try {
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

      const switchRelease = vi.fn(async () => undefined);
      const signIn = vi.fn(async () => undefined);
      const localServer = new LocalServerModule({
        home,
        version: "0.8.5",
        installerDirectory: tmpRoot,
        signIn,
        fetch: vi.fn(async () => new Response("ok", { status: 200 })),
      });
      localServer.switchRelease = switchRelease;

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
      const instRoot = instanceRoot({ name: "desktop", home });
      await mkdir(instRoot, { recursive: true });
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
      await rm(tmpRoot, { recursive: true, force: true });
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
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    // Part B: ResourceManagerBridge returns ok=false when daemon restart throws.
    const failingBridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({
        status: 200,
        body: { daemon_pid: 4001, daemon_instance_id: "daemon-old" },
      })),
      getAppMetrics: () => [],
      restartCoreService: async () => {
        throw new Error("spawn EACCES");
      },
      daemonRestartReadyTimeoutMs: 200,
      daemonRestartPollMs: 25,
      homeDir: "/Users/alice",
    });
    const failed = await failingBridge.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(failed.ok).toBe(false);
    expect(failed.errorCode).toBe("RESTART_FAILED");
    expect(failed.message).toContain("spawn EACCES");

    // Part C: ResourceManagerBridge waits until /v1/resources/health answers with refreshed daemon_instance_id.
    let probeStep = 0;
    const okBridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath !== "/v1/resources/health")
          return { status: 404, body: {} };
        probeStep += 1;
        if (probeStep === 1) {
          return {
            status: 200,
            body: { daemon_pid: 4001, daemon_instance_id: "daemon-old" },
          };
        }
        if (probeStep === 2) {
          throw new Error("ECONNREFUSED");
        }
        return {
          status: 200,
          body: { daemon_pid: 4002, daemon_instance_id: "daemon-new" },
        };
      }),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 1_000,
      daemonRestartPollMs: 25,
      homeDir: "/Users/alice",
    });
    const succeeded = await okBridge.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(succeeded.ok).toBe(true);
    expect(probeStep).toBeGreaterThanOrEqual(3);

    // Part D: ResourceManagerBridge times out with ok=false when daemon never refreshes.
    const staleBridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({
        status: 200,
        body: { daemon_pid: 4001, daemon_instance_id: "daemon-old" },
      })),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 120,
      daemonRestartPollMs: 25,
      homeDir: "/Users/alice",
    });
    const timedOut = await staleBridge.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.errorCode).toBe("RESTART_FAILED");
  });

  it("redacts JSON-escaped secrets, Windows paths, and non-home paths BEFORE JSON serialization", async () => {
    const trickySecret = 'sk-"quoted"\\backslash\nnewline_secret_999';
    let exportedText = "";
    const bridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({
        status: 200,
        body: {
          processes: [
            {
              pid: 3333,
              ppid: 1,
              pgid: 3333,
              start_time_ns: "1797331200123456789",
              name: "worker",
              role: "agent",
              category: "active_tasks",
              operation_id: `op-${trickySecret}`,
              workitem_id:
                "C:\\Users\\alice\\repo /data/customer/db /workspace/secret-proj \\\\fileserver\\corp\\vault.db",
              memory_bytes: 1024,
              subtree_memory_bytes: 1024,
              cpu_pct: 1,
              elapsed_ms: 1000,
              is_orphan: false,
              can_kill: false,
              kill_scope: "none",
            },
          ],
        },
      })),
      getAppMetrics: () => [],
      extraRedactionSecrets: () => [trickySecret],
      homeDir: "/Users/alice",
      saveExportFile: async (filename, content) => {
        exportedText = content;
        return {
          ok: true,
          path: `/tmp/${filename}`,
          filename,
          sizeBytes: Buffer.byteLength(content, "utf8"),
        };
      },
    });

    const result = await bridge.exportSnapshot();
    expect(result.ok).toBe(true);
    // Output must remain valid parseable JSON with zero plaintext residue.
    const parsed = JSON.parse(exportedText) as { schema?: string };
    expect(parsed.schema).toBe("lingerx.resource-diagnostics/v1");
    for (const leaked of [
      "quoted",
      "backslash",
      "newline_secret_999",
      "C:\\Users\\alice\\repo",
      "C:\\\\Users\\\\alice\\\\repo",
      "/data/customer/db",
      "/workspace/secret-proj",
      "fileserver",
    ]) {
      expect(exportedText).not.toContain(leaked);
    }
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

  it("renders Resource Manager submenu beside Privacy & Network in tray menu", () => {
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

    const privacyIdx = itemsNormal.findIndex(
      (i: TrayMenuItem) =>
        i.kind === "action" && i.action === "open-network-activity",
    );
    expect(privacyIdx).toBeGreaterThan(-1);
    const nextItem = itemsNormal[privacyIdx + 1];
    expect(nextItem?.kind).toBe("submenu");
    if (nextItem?.kind === "submenu") {
      expect(nextItem.label).toContain("11.8 GB");
      expect(nextItem.icon).toBe("resources");
      expect(
        nextItem.items.map((c) => c.kind === "action" && c.action),
      ).toEqual(["open-resource-manager", "run-resource-relief"]);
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
    const highItem = itemsHigh[privacyIdx + 1];
    expect(highItem?.kind).toBe("submenu");
    if (highItem?.kind === "submenu") {
      expect(highItem.icon).toBe("resources-alert");
      expect(highItem.label).toContain("18.4 GB");
      expect(highItem.badge).toEqual({ type: "alerts", count: 2 });
    }
  });

  it("rejects empty 200 {} daemon health, missing service PIDs, and pre-restart probe failures on restart_core_service", async () => {
    // 1. Daemon /v1/resources/health returning HTTP 200 {} after restart MUST time out and fail
    // (both when pre-restart identity was known and when pre-restart was unreachable).
    let stepKnown = 0;
    const emptyBodyAfterKnown = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath !== "/v1/resources/health")
          return { status: 404, body: {} };
        stepKnown += 1;
        if (stepKnown === 1) {
          return {
            status: 200,
            body: { daemon_pid: 4100, daemon_instance_id: "daemon-4100" },
          };
        }
        return { status: 200, body: {} };
      }),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 120,
      daemonRestartPollMs: 25,
      homeDir: "/Users/alice",
    });
    const resEmptyAfterKnown = await emptyBodyAfterKnown.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(resEmptyAfterKnown.ok).toBe(false);
    expect(resEmptyAfterKnown.errorCode).toBe("RESTART_FAILED");
    expect(resEmptyAfterKnown.message).toMatch(/missing daemon_instance_id/i);

    const emptyBodyAlways = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({ status: 200, body: {} })),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 120,
      daemonRestartPollMs: 25,
      homeDir: "/Users/alice",
    });
    const resEmptyAlways = await emptyBodyAlways.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(resEmptyAlways.ok).toBe(false);
    expect(resEmptyAlways.errorCode).toBe("RESTART_FAILED");

    // Pre-restart unreachable daemon MUST still require complete daemon_instance_id + daemon_pid.
    let stepUnknown = 0;
    const unknownPreThenPartial = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath !== "/v1/resources/health")
          return { status: 404, body: {} };
        stepUnknown += 1;
        if (stepUnknown === 1) {
          throw new Error("ECONNREFUSED");
        }
        return {
          status: 200,
          body: { daemon_instance_id: "daemon-partial-only" },
        };
      }),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 120,
      daemonRestartPollMs: 25,
      homeDir: "/Users/alice",
    });
    const resPartial = await unknownPreThenPartial.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(resPartial.ok).toBe(false);
    expect(resPartial.errorCode).toBe("RESTART_FAILED");

    // Pre-restart persistently unknown (all baseline retries fail) with NO credible
    // new-process proof MUST reject with restart_baseline_unverified even when post-restart
    // health returns a complete daemon_pid + daemon_instance_id.
    let stepUnknownNoProof = 0;
    const unknownNoProofBridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath !== "/v1/resources/health")
          return { status: 404, body: {} };
        stepUnknownNoProof += 1;
        if (stepUnknownNoProof <= 3) {
          throw new Error("ECONNREFUSED");
        }
        return {
          status: 200,
          body: { daemon_pid: 4202, daemon_instance_id: "daemon-4202" },
        };
      }),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 140,
      daemonRestartPollMs: 25,
      daemonPreProbeAttempts: 3,
      homeDir: "/Users/alice",
    });
    const resUnknownNoProof = await unknownNoProofBridge.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(resUnknownNoProof.ok).toBe(false);
    expect(resUnknownNoProof.errorCode).toBe("RESTART_FAILED");
    expect(resUnknownNoProof.message).toMatch(/restart_baseline_unverified/i);

    // Pre-restart transient failure recovered on short baseline retry, then rotated -> succeeds!
    let stepRetryBaseline = 0;
    const retryBaselineBridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath !== "/v1/resources/health")
          return { status: 404, body: {} };
        stepRetryBaseline += 1;
        if (stepRetryBaseline === 1) {
          throw new Error("transient ECONNRESET");
        }
        if (stepRetryBaseline === 2) {
          return {
            status: 200,
            body: { daemon_pid: 4201, daemon_instance_id: "daemon-4201" },
          };
        }
        return {
          status: 200,
          body: { daemon_pid: 4202, daemon_instance_id: "daemon-4202" },
        };
      }),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 500,
      daemonRestartPollMs: 25,
      daemonPreProbeAttempts: 3,
      homeDir: "/Users/alice",
    });
    const resRetryBaseline = await retryBaselineBridge.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(resRetryBaseline.ok).toBe(true);

    // Pre-restart persistently unknown + credible new-process proof (matching launched PID
    // OR daemon_started_at_ms strictly after restartStartedAtMs) + valid positive PID -> succeeds!
    let stepProofPid = 0;
    const proofPidBridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath !== "/v1/resources/health")
          return { status: 404, body: {} };
        stepProofPid += 1;
        if (stepProofPid <= 3) {
          throw new Error("ECONNREFUSED");
        }
        return {
          status: 200,
          body: { daemon_pid: 4203, daemon_instance_id: "daemon-4203" },
        };
      }),
      getAppMetrics: () => [],
      restartCoreService: async () => ({ pid: 4203 }),
      daemonRestartReadyTimeoutMs: 500,
      daemonRestartPollMs: 25,
      daemonPreProbeAttempts: 3,
      homeDir: "/Users/alice",
    });
    const resProofPid = await proofPidBridge.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(resProofPid.ok).toBe(true);

    let stepProofStarted = 0;
    const futureStartedAtMs = Date.now() + 60_000;
    const proofStartedAtBridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath !== "/v1/resources/health")
          return { status: 404, body: {} };
        stepProofStarted += 1;
        if (stepProofStarted <= 3) {
          throw new Error("ECONNREFUSED");
        }
        return {
          status: 200,
          body: {
            daemon_pid: 4204,
            daemon_instance_id: "daemon-4204",
            daemon_started_at_ms: futureStartedAtMs,
          },
        };
      }),
      getAppMetrics: () => [],
      restartCoreService: async () => undefined,
      daemonRestartReadyTimeoutMs: 500,
      daemonRestartPollMs: 25,
      daemonPreProbeAttempts: 3,
      homeDir: "/Users/alice",
    });
    const resProofStartedAt = await proofStartedAtBridge.runAction({
      action: "restart_core_service",
      serviceId: "computer-daemon",
    });
    expect(resProofStartedAt.ok).toBe(true);

    // Known pre-restart baseline followed by changed daemon_instance_id with missing or <= 0 daemon_pid MUST reject!
    for (const badPid of [undefined, 0, -42]) {
      let stepBadPid = 0;
      const badPidBridge = new ResourceManagerBridge({
        requestDaemon: vi.fn(async (_method: string, reqPath: string) => {
          if (reqPath !== "/v1/resources/health")
            return { status: 404, body: {} };
          stepBadPid += 1;
          if (stepBadPid === 1) {
            return {
              status: 200,
              body: { daemon_pid: 4300, daemon_instance_id: "daemon-4300" },
            };
          }
          return {
            status: 200,
            body: {
              daemon_instance_id: "daemon-4301-changed",
              ...(badPid !== undefined ? { daemon_pid: badPid } : {}),
            },
          };
        }),
        getAppMetrics: () => [],
        restartCoreService: async () => undefined,
        daemonRestartReadyTimeoutMs: 120,
        daemonRestartPollMs: 25,
        homeDir: "/Users/alice",
      });
      const resBadPid = await badPidBridge.runAction({
        action: "restart_core_service",
        serviceId: "computer-daemon",
      });
      expect(resBadPid.ok).toBe(false);
      expect(resBadPid.errorCode).toBe("RESTART_FAILED");
      expect(resBadPid.message).toMatch(/missing valid positive daemon_pid/i);
    }

    // 2. executeRestartCoreService: verify missing PID / probe failure NEVER passes as rotated.
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "linger-rm-pid-"));
    try {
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
      const instRoot = instanceRoot({ name: "desktop", home });
      await mkdir(instRoot, { recursive: true });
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

      const localServer = new LocalServerModule({
        home,
        version: "0.8.5",
        installerDirectory: tmpRoot,
        signIn: vi.fn(async () => undefined),
        fetch: vi.fn(async () => new Response("ok", { status: 200 })),
      });
      localServer.switchRelease = vi.fn(async () => undefined);

      // Case A: Known pre-restart PID 8001, post-restart returns running:true with MISSING pid + /readyz 200 -> MUST reject!
      let postMissingCalls = 0;
      await expect(
        executeRestartCoreService("teamhub", localServer, {
          healthTimeoutMs: 140,
          pollIntervalMs: 25,
          fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
          inspectService: async () => {
            postMissingCalls += 1;
            return postMissingCalls === 1
              ? { running: true, pid: 8001 }
              : { running: true };
          },
        }),
      ).rejects.toThrow(/without a valid positive PID/i);

      // Case B: Pre-restart probe throws across retries (unknown), post-restart still missing PID + /readyz 200 -> MUST reject!
      let preThrowCalls = 0;
      await expect(
        executeRestartCoreService("node-services", localServer, {
          healthTimeoutMs: 140,
          pollIntervalMs: 25,
          preProbeAttempts: 2,
          preProbeDelayMs: 10,
          fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
          inspectService: async () => {
            preThrowCalls += 1;
            if (preThrowCalls <= 2) {
              throw new Error("EACCES pre-restart inspect");
            }
            return { running: true };
          },
        }),
      ).rejects.toThrow(/without a valid positive PID/i);

      // Case C: Pre-restart probe persistently throws (unknown) with NO credible new-process proof -> MUST reject!
      let unknownPersistCalls = 0;
      await expect(
        executeRestartCoreService("teamhub", localServer, {
          healthTimeoutMs: 140,
          pollIntervalMs: 25,
          preProbeAttempts: 3,
          preProbeDelayMs: 10,
          fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
          inspectService: async () => {
            unknownPersistCalls += 1;
            if (unknownPersistCalls <= 3) {
              throw new Error("pre-restart inspect failed");
            }
            return { running: true, pid: 9002 };
          },
        }),
      ).rejects.toThrow(/restart_baseline_unverified/i);

      // Case D: Pre-restart probe fails transiently then recovers baseline on short retry, post-restart PID rotates -> succeeds!
      let retryBaselineCalls = 0;
      await executeRestartCoreService("teamhub", localServer, {
        healthTimeoutMs: 1_000,
        pollIntervalMs: 25,
        preProbeAttempts: 3,
        preProbeDelayMs: 10,
        fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
        inspectService: async () => {
          retryBaselineCalls += 1;
          if (retryBaselineCalls === 1) {
            throw new Error("transient pre-restart inspect error");
          }
          if (retryBaselineCalls === 2) {
            return { running: true, pid: 9001 };
          }
          return { running: true, pid: 9002 };
        },
      });
      expect(retryBaselineCalls).toBe(3);

      // Case E: Pre-restart persistently unknown, but post-restart carries real OS processStartedAtMs strictly after restartStartedAtMs -> succeeds!
      let startedProofCalls = 0;
      const futureServiceStartedAtMs = Date.now() + 60_000;
      await executeRestartCoreService("teamhub", localServer, {
        healthTimeoutMs: 1_000,
        pollIntervalMs: 25,
        preProbeAttempts: 2,
        preProbeDelayMs: 10,
        fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
        inspectService: async () => {
          startedProofCalls += 1;
          if (startedProofCalls <= 2) {
            throw new Error("pre-restart inspect failed");
          }
          return {
            running: true,
            pid: 9004,
            processStartedAtMs: futureServiceStartedAtMs,
          };
        },
      });

      // Case F: Pre-restart persistently unknown, switchRelease returns credible launched PID matching post-restart -> succeeds!
      let pidProofCalls = 0;
      const hostWithPidProof = {
        home,
        hasLocalInstance: () => localServer.hasLocalInstance(),
        suspendRecovery: (reason: string) =>
          localServer.suspendRecovery(reason),
        switchRelease: vi.fn(async () => ({ launchedPid: 9005 })),
      };
      await executeRestartCoreService("node-services", hostWithPidProof, {
        healthTimeoutMs: 1_000,
        pollIntervalMs: 25,
        preProbeAttempts: 2,
        preProbeDelayMs: 10,
        fetchImpl: vi.fn(async () => new Response("ok", { status: 200 })),
        inspectService: async () => {
          pidProofCalls += 1;
          if (pidProofCalls <= 2) {
            throw new Error("pre-restart inspect failed");
          }
          return { running: true, pid: 9005 };
        },
      });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
