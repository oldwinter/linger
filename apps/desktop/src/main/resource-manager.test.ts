import { describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import type { DesktopResourceHealth } from "../shared/resource-manager-api.js";
import { translator } from "../i18n/language.js";
import { registerResourceManagerIpcHandlers } from "./desktop-ipc-resource-manager.js";
import {
  ResourceManagerBridge,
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
                start_time_ns: 999_001,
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

  it("redacts secrets and user home paths during exportSnapshot", async () => {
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
              start_time_ns: 123456,
              name: "worker",
              role: "agent",
              category: "active_tasks",
              command_summary:
                "node /Users/secretuser/work/app.js --header Authorization: Bearer tok_super_secret_1234567890",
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
    expect(exportedText).not.toContain("/Users/secretuser");
    expect(exportedText).not.toContain("tok_super_secret_1234567890");
    expect(exportedText).toContain("lingerx.resource-diagnostics/v1");
  });

  it("validates IPC arguments with strict zod schemas", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const bridge = new ResourceManagerBridge({
      requestDaemon: vi.fn(async () => ({ status: 200, body: { ok: true } })),
      getAppMetrics: () => [],
      homeDir: "/Users/alice",
    });

    registerResourceManagerIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (v) => v,
      bridge,
    );

    const runAction = handlers.get(IPC.resourcesRunAction)!;
    expect(() =>
      runAction({ action: "kill_tree", pid: 1, startTimeNs: 100 }),
    ).toThrow();
    expect(() =>
      runAction({ action: "restart_core_service", serviceId: "postgres" }),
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
});
