import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { buildCoreProductPlaces } from "@/features/jump/jump-places";
import {
  DEFAULT_RESOURCE_POLICY,
  type ResourceHealth,
  type ResourcePolicy,
  type ResourceSnapshot,
  type WebDesktopResourcesApi,
} from "./resource-manager-client";
import { ResourceHealthCapsule } from "./resource-health-capsule";
import { ResourceManagerTab } from "./resource-manager-tab";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function makeHealth(overrides: Partial<ResourceHealth> = {}): ResourceHealth {
  return {
    sampledAtMs: 1_700_000_000_000,
    daemonReachable: true,
    hostMemoryPressure: "normal",
    hostRamTotalBytes: 24 * GIB,
    hostRamAvailableBytes: 12.6 * GIB,
    hostRamUsedBytes: 11.4 * GIB,
    hostSwapUsedBytes: 512 * MIB,
    hostSwapTotalBytes: 8 * GIB,
    hostCompressedBytes: 1.5 * GIB,
    loadAvg: [1.42, 1.35, 1.2],
    activeOperationsCount: 1,
    parkedResidentsCount: 1,
    loadedModelsCount: 1,
    knownOrphanCount: 0,
    knownOrphanBytes: 0,
    reclaimableEstimateBytes: 4.2 * GIB,
    backpressureActive: false,
    electronMemoryBytes: 380 * MIB,
    nativeServicesMemoryBytes: 240 * MIB,
    totalLingerXMemoryBytes: 5.5 * GIB,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<ResourceSnapshot> = {},
): ResourceSnapshot {
  return {
    sampledAtMs: 1_700_000_000_000,
    daemonReachable: true,
    host: {
      platform: "darwin",
      ramTotalBytes: 24 * GIB,
      ramUsedBytes: 16.4 * GIB,
      ramAvailableBytes: 7.6 * GIB,
      compressedBytes: 2.3 * GIB,
      swapUsedBytes: 4.5 * GIB,
      swapTotalBytes: 8 * GIB,
      memoryPressure: "warning",
      backpressureActive: true,
      loadAvg: [3.2, 2.8, 2.1],
      cpuCores: 10,
    },
    summary: {
      totalLingerXMemoryBytes: 6.4 * GIB,
      activeTasksBytes: 1.2 * GIB,
      localModelsBytes: 3.8 * GIB,
      parkedResidentsBytes: 350 * MIB,
      coreEngineBytes: 620 * MIB,
      orphanBytes: 480 * MIB,
      reclaimableEstimateBytes: 4.6 * GIB,
      activeOperationsCount: 1,
      orphanCount: 2,
      parkedResidentsCount: 1,
      loadedModelsCount: 1,
      totalProcessCount: 6,
    },
    groups: [
      {
        id: "orphans",
        memoryBytes: 480 * MIB,
        processCount: 2,
        orphanCount: 2,
      },
      {
        id: "active_tasks",
        memoryBytes: 1.2 * GIB,
        processCount: 2,
        orphanCount: 0,
      },
      {
        id: "local_models",
        memoryBytes: 3.8 * GIB,
        processCount: 1,
        orphanCount: 0,
      },
      {
        id: "parked_residents",
        memoryBytes: 350 * MIB,
        processCount: 1,
        orphanCount: 0,
      },
      {
        id: "core_engine",
        memoryBytes: 620 * MIB,
        processCount: 2,
        orphanCount: 0,
      },
    ],
    coreServices: [
      {
        id: "computer-daemon",
        label: "Local Computer Daemon",
        source: "daemon",
        pid: 500,
        memoryBytes: 110 * MIB,
        cpuPct: 0.6,
        running: true,
        canRestart: true,
        restartServiceId: "computer-daemon",
      },
      {
        id: "node-services",
        label: "Agent & Workflow Runtime",
        source: "local-server",
        pid: 501,
        memoryBytes: 210 * MIB,
        cpuPct: 1.2,
        running: true,
        canRestart: true,
        restartServiceId: "node-services",
      },
      {
        id: "postgres",
        label: "Local Database (PostgreSQL)",
        source: "local-server",
        pid: 502,
        memoryBytes: 150 * MIB,
        cpuPct: 0.3,
        running: true,
        canRestart: false,
      },
    ],
    tasks: [
      {
        operationId: "op-100",
        agentId: "agent-researcher",
        workitemId: "workitem_88",
        runtimeType: "codex",
        elapsedMs: 125_000,
        subtreeMemoryBytes: 1.2 * GIB,
        cpuPct: 24.5,
        processCount: 3,
        rootPids: [601],
        staggered: true,
      },
    ],
    models: [
      {
        modelId: "qwen3-8b",
        name: "Qwen3 8B",
        kind: "llm",
        engine: "omlx",
        memoryBytes: 3.8 * GIB,
        state: "loaded",
        canUnload: true,
      },
    ],
    processes: [
      {
        pid: 901,
        ppid: 1,
        pgid: 901,
        startTimeNs: 88_000_001,
        name: "playwright-orphan",
        role: "orphan",
        category: "orphans",
        attributionTier: 1,
        commandSummary: "chromium --headless",
        source: "daemon",
        memoryBytes: 480 * MIB,
        subtreeMemoryBytes: 480 * MIB,
        cpuPct: 0.2,
        elapsedMs: 600_000,
        isOrphan: true,
        canKill: true,
        killScope: "tree",
      },
      {
        pid: 601,
        ppid: 500,
        pgid: 601,
        startTimeNs: 88_000_002,
        name: "codex",
        role: "harness",
        category: "active_tasks",
        attributionTier: 1,
        commandSummary: "codex exec",
        source: "daemon",
        operationId: "op-100",
        agentId: "agent-researcher",
        workitemId: "workitem_88",
        runtimeType: "codex",
        memoryBytes: 400 * MIB,
        subtreeMemoryBytes: 1.2 * GIB,
        cpuPct: 8.5,
        elapsedMs: 125_000,
        isOrphan: false,
        canKill: true,
        killScope: "operation",
        children: [
          {
            pid: 602,
            ppid: 601,
            pgid: 601,
            startTimeNs: 88_000_003,
            name: "vitest",
            role: "build",
            category: "active_tasks",
            attributionTier: 2,
            commandSummary: "node vitest run",
            source: "daemon",
            operationId: "op-100",
            agentId: "agent-researcher",
            memoryBytes: 800 * MIB,
            subtreeMemoryBytes: 800 * MIB,
            cpuPct: 16.0,
            elapsedMs: 90_000,
            isOrphan: false,
            canKill: true,
            killScope: "operation",
          },
        ],
      },
    ],
    policy: DEFAULT_RESOURCE_POLICY,
    ...overrides,
  };
}

function makeMockClient(
  health: ResourceHealth = makeHealth(),
  snapshot: ResourceSnapshot = makeSnapshot(),
): WebDesktopResourcesApi {
  return {
    getHealth: vi.fn(async () => health),
    getSnapshot: vi.fn(async () => snapshot),
    runAction: vi.fn(async (req) => ({
      ok: true,
      action: req.action,
      affectedCount: 2,
      reclaimedBytesEstimate: 1.2 * GIB,
      orphansReaped: 2,
    })),
    getPolicy: vi.fn(async () => snapshot.policy),
    setPolicy: vi.fn(async (p: ResourcePolicy) => ({
      ...p,
      updatedAtMs: Date.now(),
    })),
    exportSnapshot: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/lingerx-resource-snapshot.json",
      filename: "lingerx-resource-snapshot.json",
      sizeBytes: 4096,
    })),
  };
}

function wrapWithInterfaceMode(simple: boolean, node: React.ReactNode) {
  return (
    <MemoryRouter>
      <InterfaceContext
        value={{
          ComposerTools: () => null,
          Invitation: () => null,
          busy: false,
          choose: vi.fn(),
          completed: vi.fn(),
          createRoom: vi.fn(),
          direct: false,
          explore: vi.fn(),
          inChat: false,
          invitation: undefined,
          invite: vi.fn(),
          markExplored: vi.fn(),
          openActions: vi.fn(),
          openSearch: vi.fn(),
          openSettings: vi.fn(),
          pending: 0,
          preview: false,
          reason: undefined,
          request: undefined,
          returnToChat: vi.fn(),
          rooms: [],
          setRequest: vi.fn(),
          showExplore: false,
          simple,
        }}
      >
        {node}
      </InterfaceContext>
    </MemoryRouter>
  );
}

describe("ResourceManagerTab", () => {
  it("renders Simple Mode default view with strictly zero developer jargon", async () => {
    const client = makeMockClient(makeHealth(), makeSnapshot());
    const { container } = render(
      wrapWithInterfaceMode(
        true,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("resource-manager-minimal-view");
    expect(screen.getByTestId("minimal-orphans-card")).toBeInTheDocument();
    expect(screen.getByTestId("minimal-active-tasks-card")).toBeInTheDocument();
    expect(screen.getByTestId("minimal-models-card")).toBeInTheDocument();
    expect(screen.getByTestId("minimal-core-engine-card")).toBeInTheDocument();

    const text = container.textContent ?? "";
    const forbiddenJargon = [
      /\bgit\b/i,
      /\bworktree\b/i,
      /\bPGID\b/,
      /\bPPID\b/,
      /\bRSS\b/,
      /\bSwap\b/,
      /\bSIGKILL\b/,
      /\bSIGTERM\b/,
      /\bPID\b/,
    ];
    for (const pattern of forbiddenJargon) {
      expect(text).not.toMatch(pattern);
    }

    fireEvent.click(screen.getByTestId("minimal-one-click-relief"));
    await waitFor(() => {
      expect(client.runAction).toHaveBeenCalledWith({
        action: "one_click_relief",
      });
    });
  });

  it("expands to Expert Mode process tree, supports two-step SIGKILL confirmation, core restart, export, and policy drawer", async () => {
    const client = makeMockClient(makeHealth(), makeSnapshot());
    render(
      wrapWithInterfaceMode(
        false,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("resource-manager-expert-view");
    expect(screen.getByTestId("process-row-901")).toBeInTheDocument();
    expect(screen.getByTestId("process-row-601")).toBeInTheDocument();
    expect(screen.getByTestId("process-row-602")).toBeInTheDocument();

    // Two-step SIGKILL confirmation prevents accidental single-click kills.
    fireEvent.click(screen.getByTestId("force-kill-901"));
    expect(client.runAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("confirm-kill-901"));
    await waitFor(() => {
      expect(client.runAction).toHaveBeenCalledWith({
        action: "kill_tree",
        pid: 901,
        startTimeNs: 88_000_001,
      });
    });

    // Core service restart button exists ONLY for allowlisted services (not postgres).
    expect(
      screen.getByTestId("restart-service-node-services"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("restart-service-postgres")).toBeNull();

    // Diagnostic export calls redacted pipeline.
    fireEvent.click(screen.getByTestId("expert-export-snapshot"));
    await waitFor(() => {
      expect(client.exportSnapshot).toHaveBeenCalledTimes(1);
    });

    // Policy drawer opens and persists updated policy.
    fireEvent.click(screen.getByTestId("expert-open-policy"));
    await screen.findByTestId("expert-policy-drawer");
    fireEvent.click(screen.getByTestId("policy-save-button"));
    await waitFor(() => {
      expect(client.setPolicy).toHaveBeenCalledTimes(1);
    });
  });

  it("degrades cleanly in pure Web browser without window.lingerDesktop", () => {
    render(
      wrapWithInterfaceMode(true, <ResourceManagerTab tenantId="tenant-1" />),
    );
    expect(
      screen.getByTestId("resource-manager-web-fallback"),
    ).toBeInTheDocument();
  });
});

describe("ResourceHealthCapsule adaptive visibility", () => {
  it("stays completely hidden in Simple Mode when host is healthy and has 0 orphans", async () => {
    const client = makeMockClient(
      makeHealth({ hostMemoryPressure: "normal", knownOrphanCount: 0 }),
    );
    render(
      wrapWithInterfaceMode(
        true,
        <ResourceHealthCapsule client={client} tenantId="tenant-1" />,
      ),
    );

    await waitFor(() => {
      expect(client.getHealth).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("resource-health-capsule")).toBeNull();
  });

  it("surfaces gently in Simple Mode when pressure is elevated or orphans exist, and opens popover with Top 3", async () => {
    const client = makeMockClient(
      makeHealth({ hostMemoryPressure: "warning", knownOrphanCount: 2 }),
      makeSnapshot(),
    );
    render(
      wrapWithInterfaceMode(
        true,
        <ResourceHealthCapsule client={client} tenantId="tenant-1" />,
      ),
    );

    const capsule = await screen.findByTestId("resource-health-capsule");
    expect(capsule).toBeInTheDocument();

    fireEvent.click(capsule);
    const popover = await screen.findByTestId("resource-health-popover");
    expect(popover).toBeInTheDocument();
    expect(screen.getByTestId("popover-one-click-relief")).toBeInTheDocument();
    expect(screen.getByTestId("popover-view-all")).toBeInTheDocument();
  });

  it("stays visible as monospace GB pill in Expert Mode even when host is healthy", async () => {
    const client = makeMockClient(
      makeHealth({
        hostMemoryPressure: "normal",
        knownOrphanCount: 0,
        hostRamUsedBytes: 11.4 * GIB,
      }),
    );
    render(
      wrapWithInterfaceMode(
        false,
        <ResourceHealthCapsule client={client} tenantId="tenant-1" />,
      ),
    );

    const capsule = await screen.findByTestId("resource-health-capsule");
    expect(capsule).toHaveTextContent("11.4 GB");
  });

  it("registers Cmd+K jump entry pointing to /settings/system?tab=resources", () => {
    const places = buildCoreProductPlaces("tenant-1");
    const entry = places.find((p) => p.id === "resources");
    expect(entry?.path).toBe("/t/tenant-1/settings/system?tab=resources");
  });
});
