import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { buildCoreProductPlaces } from "@/features/jump/jump-places";
import { SystemMonitorPage } from "@/features/system-monitor/system-monitor-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import {
  DEFAULT_RESOURCE_POLICY,
  type ResourceHealth,
  type ResourcePolicy,
  type ResourceSnapshot,
  type WebDesktopResourcesApi,
} from "./resource-manager-client";
import { formatActionFeedback } from "./resource-manager-format";
import { useResourceHealth } from "./use-resource-manager";
import { ResourceHealthCapsule } from "./resource-health-capsule";
import { ResourceManagerTab } from "./resource-manager-tab";
import { ResourcesSettingsPage } from "./resources-settings-route";

const REAL_NS_ORPHAN = "1797331200123456789";
const REAL_NS_ORPHAN_REUSED = "1797331205987654321";
const REAL_NS_CODEX = "1797331200123456790";
const REAL_NS_VITEST = "1797331200123456791";

afterEach(() => {
  window.localStorage.clear();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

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
        labelKey: "core_service.computer_daemon",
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
        labelKey: "core_service.node_services",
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
        labelKey: "core_service.postgres",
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
        startTimeNs: REAL_NS_ORPHAN,
        name: "playwright-orphan",
        role: "orphan",
        category: "orphans",
        attributionTier: 1,
        ownershipSource: "managed_env",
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
        startTimeNs: REAL_NS_CODEX,
        name: "codex",
        role: "harness",
        category: "active_tasks",
        attributionTier: 1,
        ownershipSource: "managed_env",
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
            startTimeNs: REAL_NS_VITEST,
            name: "vitest",
            role: "build",
            category: "active_tasks",
            attributionTier: 2,
            ownershipSource: "daemon_descendant",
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

    // Two-step SIGKILL confirmation passes exact real-machine nanosecond string.
    fireEvent.click(screen.getByTestId("force-kill-901"));
    expect(client.runAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("confirm-kill-901"));
    await waitFor(() => {
      expect(client.runAction).toHaveBeenCalledWith({
        action: "kill_tree",
        pid: 901,
        startTimeNs: REAL_NS_ORPHAN,
      });
    });

    // Core service restart button lives on Cleanup tab ONLY for allowlisted services (not postgres).
    fireEvent.click(screen.getByTestId("resource-tab-cleanup"));
    expect(
      screen.getByTestId("restart-service-node-services"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("restart-service-postgres")).toBeNull();

    // Diagnostic export calls redacted pipeline (available in Cleanup tab & overflow menu).
    fireEvent.click(screen.getByTestId("cleanup-export-snapshot"));
    await waitFor(() => {
      expect(client.exportSnapshot).toHaveBeenCalledTimes(1);
    });

    // Policy drawer opens and persists updated policy.
    fireEvent.click(screen.getByTestId("cleanup-open-policy"));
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

  it("cancels SIGKILL confirmation automatically when PID is reused with a new startTimeNs across 2s polls (P1-06)", async () => {
    const snap1 = makeSnapshot();
    const snap2 = makeSnapshot({
      sampledAtMs: snap1.sampledAtMs + 2_000,
      processes: snap1.processes.map((proc) =>
        proc.pid === 901
          ? { ...proc, startTimeNs: REAL_NS_ORPHAN_REUSED }
          : proc,
      ),
    });
    const getSnapshot = vi
      .fn<() => Promise<ResourceSnapshot>>()
      .mockResolvedValueOnce(snap1)
      .mockResolvedValue(snap2);
    const client: WebDesktopResourcesApi = {
      ...makeMockClient(makeHealth(), snap1),
      getSnapshot,
    };

    render(
      wrapWithInterfaceMode(
        false,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("process-row-901");
    fireEvent.click(screen.getByTestId("force-kill-901"));
    expect(screen.getByTestId("confirm-kill-901")).toBeInTheDocument();

    // Trigger refresh returning same PID 901 with a new startTimeNs generation.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByTestId("confirm-kill-reset-notice");
    expect(screen.queryByTestId("confirm-kill-901")).toBeNull();
    expect(client.runAction).not.toHaveBeenCalled();
  });

  it("preserves policy drawer draft and saved feedback across 2s polls and warns non-destructively on external update (P1-12, P2-14)", async () => {
    const snap1 = makeSnapshot({ sampledAtMs: 1_700_000_000_000 });
    const snap2 = makeSnapshot({
      sampledAtMs: 1_700_000_002_000,
      policy: { ...DEFAULT_RESOURCE_POLICY, updatedAtMs: 1_700_000_002_000 },
    });
    const snapExternal = makeSnapshot({
      sampledAtMs: 1_700_000_004_000,
      policy: {
        ...DEFAULT_RESOURCE_POLICY,
        swapWarningGb: 6,
        swapCriticalGb: 10,
        updatedAtMs: 1_700_000_004_000,
      },
    });
    const getSnapshot = vi
      .fn<() => Promise<ResourceSnapshot>>()
      .mockResolvedValueOnce(snap1)
      .mockResolvedValueOnce(snap2)
      .mockResolvedValue(snapExternal);
    const client: WebDesktopResourcesApi = {
      ...makeMockClient(makeHealth(), snap1),
      getSnapshot,
    };

    render(
      wrapWithInterfaceMode(
        false,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("resource-manager-expert-view");
    fireEvent.click(screen.getByTestId("expert-more-menu"));
    fireEvent.click(await screen.findByTestId("expert-open-policy"));
    await screen.findByTestId("expert-policy-drawer");

    // Edit Swap Warning to 5.5 GB; routine poll with identical logical policy
    // MUST NOT wipe the user's draft.
    const warnInput = screen.getByTestId<HTMLInputElement>(
      "policy-swap-warn-input",
    );
    const critInput = screen.getByTestId<HTMLInputElement>(
      "policy-swap-crit-input",
    );
    fireEvent.change(warnInput, { target: { value: "5.5" } });
    expect(warnInput.value).toBe("5.5");

    // Trigger refresh (snap2 has new object identity but identical policy values).
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(getSnapshot).toHaveBeenCalledTimes(2);
    });
    expect(warnInput.value).toBe("5.5");
    expect(screen.queryByTestId("policy-external-update-banner")).toBeNull();

    // Rounding collision check (P2-14): 4.01 and 4.04 both round to 4.0 -> rejected locally.
    fireEvent.change(warnInput, { target: { value: "4.01" } });
    fireEvent.change(critInput, { target: { value: "4.04" } });
    fireEvent.click(screen.getByTestId("policy-save-button"));
    expect(client.setPolicy).not.toHaveBeenCalled();

    // Trigger refresh returning genuinely different external policy while dirty:
    // draft stays intact and non-destructive reload banner appears.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByTestId("policy-external-update-banner");
    expect(warnInput.value).toBe("4.01");

    // Explicit click on "Reload Latest Policy" adopts external values.
    fireEvent.click(screen.getByTestId("policy-reload-latest"));
    expect(warnInput.value).toBe("6");
    expect(critInput.value).toBe("10");
  });

  it("shows explicit retry error UI on initial load failure and catches IPC action rejections cleanly (P2-16)", async () => {
    const snap = makeSnapshot();
    const getSnapshot = vi
      .fn<() => Promise<ResourceSnapshot>>()
      .mockRejectedValueOnce(new Error("IPC disconnected"))
      .mockResolvedValue(snap);
    const runAction = vi
      .fn<WebDesktopResourcesApi["runAction"]>()
      .mockRejectedValueOnce(new Error("IPC channel closed"));
    const client: WebDesktopResourcesApi = {
      ...makeMockClient(makeHealth(), snap),
      getSnapshot,
      runAction,
    };

    render(
      wrapWithInterfaceMode(
        true,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("resource-manager-error-state");
    fireEvent.click(screen.getByTestId("resource-manager-retry"));
    await screen.findByTestId("resource-manager-minimal-view");

    // Clicking relief when IPC rejects does not leave unhandled rejection or stuck spinner.
    fireEvent.click(screen.getByTestId("minimal-one-click-relief"));
    await screen.findByText(/Could not complete that action/i);
    expect(screen.getByTestId("minimal-one-click-relief")).not.toBeDisabled();
  });

  it("renders Unavailable instead of 0 MB when core service memory is null and localizes all zh-CN surfaces with zero hardcoded English (P2-17, P2-18)", async () => {
    await setLanguage("zh-CN");
    const snap = makeSnapshot({
      coreServices: [
        {
          id: "computer-daemon",
          label: "Local Computer Daemon",
          labelKey: "core_service.computer_daemon",
          source: "daemon",
          pid: 500,
          memoryBytes: null,
          cpuPct: null,
          running: true,
          canRestart: true,
          restartServiceId: "computer-daemon",
        },
        {
          id: "node-services",
          label: "Agent & Workflow Runtime",
          labelKey: "core_service.node_services",
          source: "local-server",
          pid: 501,
          memoryBytes: 210 * MIB,
          cpuPct: 1.2,
          running: true,
          canRestart: true,
          restartServiceId: "node-services",
        },
      ],
      tasks: [
        {
          operationId: "op-zh",
          agentId: "",
          runtimeType: "",
          elapsedMs: 10_000,
          subtreeMemoryBytes: 512 * MIB,
          cpuPct: 4.2,
          processCount: 1,
          rootPids: [701],
          staggered: false,
        },
      ],
    });
    const client = makeMockClient(
      makeHealth({ hostMemoryPressure: "warning", knownOrphanCount: 2 }),
      snap,
    );
    client.runAction = vi.fn(async (req) => ({
      ok: true,
      action: req.action,
      affectedCount: 1,
      reclaimedBytesEstimate: 0,
      messageKey: "restart_core_service_ok",
      serviceId: "node-services" as const,
      message: "Restarted node-services",
    }));

    const { container } = render(
      wrapWithInterfaceMode(
        true,
        <>
          <ResourceHealthCapsule
            client={client}
            defaultOpen
            modeOverride="simple"
            tenantId="tenant-1"
          />
          <ResourceManagerTab client={client} tenantId="tenant-1" />
        </>,
      ),
    );

    await screen.findByTestId("resource-manager-minimal-view");
    await screen.findByTestId("resource-health-popover");

    // Expand Core Engine card to check localized service labels + null metric rendering.
    fireEvent.click(screen.getByText(zhCN.resourceManager.coreEngineExpand));
    expect(
      screen.getByText(zhCN.resourceManager.coreServiceComputerDaemon),
    ).toBeInTheDocument();
    expect(
      screen.getByText(zhCN.resourceManager.metricUnavailable),
    ).toBeInTheDocument();

    const fullText = `${container.textContent ?? ""} ${document.body.textContent ?? ""}`;
    for (const leakedEnglish of [
      "Background Leftovers",
      "Assistant Task",
      "LingerX Core Engine",
      "Local Computer Daemon",
      "Agent & Workflow Runtime",
    ]) {
      expect(fullText).not.toContain(leakedEnglish);
    }
  });

  it("prioritizes partial failure feedback even when ok is false (P1-08)", () => {
    const feedback = formatActionFeedback(
      { action: "reap_orphans" },
      {
        ok: false,
        partial: true,
        action: "reap_orphans",
        affectedCount: 1,
        confirmedCount: 1,
        failedCount: 2,
        reclaimedBytesEstimate: 0,
        errorCode: "action_partial",
        messageKey: "action_partial",
      },
      translate,
    );
    expect(feedback.tone).toBe("warning");
    expect(feedback.text).toContain("1");
    expect(feedback.text).toContain("2");
  });

  it("does not silently overwrite a clean open policy drawer on external update and preserves edits made while saving (P2-12)", async () => {
    const snapInitial = makeSnapshot({ sampledAtMs: 1_700_000_000_000 });
    const snapExternal = makeSnapshot({
      sampledAtMs: 1_700_000_002_000,
      policy: {
        ...DEFAULT_RESOURCE_POLICY,
        swapWarningGb: 8,
        swapCriticalGb: 12,
        updatedAtMs: 1_700_000_002_000,
      },
    });
    const snapAfterSave = makeSnapshot({
      sampledAtMs: 1_700_000_004_000,
      policy: {
        ...DEFAULT_RESOURCE_POLICY,
        swapWarningGb: 5,
        swapCriticalGb: 12,
        updatedAtMs: 1_700_000_004_000,
      },
    });

    let resolveSave!: (saved: ResourcePolicy) => void;
    const setPolicy = vi.fn(
      () =>
        new Promise<ResourcePolicy>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const getSnapshot = vi
      .fn<() => Promise<ResourceSnapshot>>()
      .mockResolvedValueOnce(snapInitial)
      .mockResolvedValueOnce(snapExternal)
      .mockResolvedValue(snapAfterSave);
    const client: WebDesktopResourcesApi = {
      ...makeMockClient(makeHealth(), snapInitial),
      getSnapshot,
      setPolicy,
    };

    render(
      wrapWithInterfaceMode(
        false,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("resource-manager-expert-view");
    fireEvent.click(screen.getByTestId("expert-more-menu"));
    fireEvent.click(await screen.findByTestId("expert-open-policy"));
    await screen.findByTestId("expert-policy-drawer");

    const warnInput = screen.getByTestId<HTMLInputElement>(
      "policy-swap-warn-input",
    );
    const initialWarn = warnInput.value;

    // Drawer is clean (not edited yet): external poll update MUST NOT silently overwrite it.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByTestId("policy-external-update-banner");
    expect(warnInput.value).toBe(initialWarn);

    // Explicitly adopt latest policy.
    fireEvent.click(screen.getByTestId("policy-reload-latest"));
    expect(warnInput.value).toBe("8");

    // Edit to 5 and trigger save.
    fireEvent.change(warnInput, { target: { value: "5" } });
    fireEvent.click(screen.getByTestId("policy-save-button"));
    await waitFor(() => {
      expect(setPolicy).toHaveBeenCalledTimes(1);
    });

    // User continues editing to 6.5 while the first save is still in flight.
    fireEvent.change(warnInput, { target: { value: "6.5" } });
    expect(warnInput.value).toBe("6.5");

    // Resolving the stale save MUST NOT overwrite the newer 6.5 edit.
    await act(async () => {
      resolveSave({
        ...DEFAULT_RESOURCE_POLICY,
        swapWarningGb: 5,
        swapCriticalGb: 12,
        updatedAtMs: 1_700_000_004_000,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(getSnapshot).toHaveBeenCalledTimes(3);
    });
    expect(warnInput.value).toBe("6.5");
  });

  it("localizes Expert Process Tree node labels and role badges in zh-CN without raw English role names (P2-18)", async () => {
    await setLanguage("zh-CN");
    const base = makeSnapshot();
    const snap = makeSnapshot({
      processes: [
        {
          pid: 100,
          ppid: 1,
          pgid: 100,
          startTimeNs: "1797331200123456700",
          name: "electron-main",
          labelKey: "core_service.electron_main",
          role: "core",
          roleKey: "process_role.core",
          category: "core_engine",
          attributionTier: 1,
          commandSummary: "",
          source: "electron",
          memoryBytes: 120 * MIB,
          subtreeMemoryBytes: 120 * MIB,
          cpuPct: 1.0,
          elapsedMs: 60_000,
          isOrphan: false,
          canKill: false,
          killScope: "none",
        },
        {
          pid: 101,
          ppid: 100,
          pgid: 101,
          startTimeNs: "1797331200123456701",
          name: "teamhub",
          labelKey: "core_service.teamhub",
          role: "core",
          roleKey: "process_role.core",
          category: "core_engine",
          attributionTier: 1,
          commandSummary: "",
          source: "local-server",
          memoryBytes: 80 * MIB,
          subtreeMemoryBytes: 80 * MIB,
          cpuPct: 0.4,
          elapsedMs: 60_000,
          isOrphan: false,
          canKill: false,
          killScope: "none",
        },
        ...base.processes,
      ],
    });
    const client = makeMockClient(makeHealth(), snap);

    const { container } = render(
      wrapWithInterfaceMode(
        false,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("resource-manager-expert-view");
    expect(screen.getByTestId("process-row-100")).toHaveTextContent(
      zhCN.resourceManager.coreServiceElectronMain,
    );
    expect(screen.getByTestId("process-row-101")).toHaveTextContent(
      zhCN.resourceManager.coreServiceTeamhub,
    );

    // Clicking each row opens its localized detail strip with zero raw English role names.
    for (const [pid, expectedRole] of [
      [100, zhCN.resourceManager.processRoleCore],
      [601, zhCN.resourceManager.processRoleHarness],
      [602, zhCN.resourceManager.processRoleBuild],
      [901, zhCN.resourceManager.expertOrphanBadge],
    ] as const) {
      const row = screen.getByTestId(`process-row-${pid}`);
      fireEvent.click(row.querySelector("button[aria-expanded]")!);
      const detail = await screen.findByTestId(`process-detail-${pid}`);
      expect(detail).toHaveTextContent(expectedRole);
    }

    const panelText = container.textContent ?? "";
    for (const leaked of [
      "Desktop Shell (Main)",
      "Local Server (TeamHub)",
      "HARNESS",
      "BUILD",
      "CORE",
    ]) {
      expect(panelText).not.toContain(leaked);
    }
  });

  it("renders Orca-style tabs, memory summary & bar, process/runtime icons, <1% CPU, sorting, tree collapse, PTYs, and Cleanup flows", async () => {
    const richSnapshot = makeSnapshot({
      processes: [
        ...makeSnapshot().processes,
        {
          pid: 603,
          ppid: 601,
          pgid: 601,
          startTimeNs: "1797331200123456799",
          name: "zsh",
          binaryName: "zsh",
          role: "shell",
          category: "active_tasks",
          attributionTier: 2,
          ownershipSource: "daemon_descendant",
          commandSummary: "zsh -l",
          source: "daemon",
          operationId: "op-100",
          agentId: "agent-researcher",
          runtimeType: "codex",
          memoryBytes: 24 * MIB,
          subtreeMemoryBytes: 24 * MIB,
          cpuPct: 0.3,
          elapsedMs: 120_000,
          isOrphan: false,
          canKill: true,
          killScope: "operation",
        },
        {
          pid: 604,
          ppid: 601,
          pgid: 601,
          startTimeNs: "1797331200123456800",
          name: "python3",
          binaryName: "python3.12",
          role: "helper",
          category: "active_tasks",
          attributionTier: 2,
          ownershipSource: "daemon_descendant",
          commandSummary: "python3 scripts/eval.py",
          source: "daemon",
          operationId: "op-100",
          agentId: "agent-researcher",
          runtimeType: "codex",
          memoryBytes: 256 * MIB,
          subtreeMemoryBytes: 256 * MIB,
          cpuPct: 0.0,
          elapsedMs: 45_000,
          isOrphan: false,
          canKill: true,
          killScope: "operation",
        },
      ],
    });
    const client = makeMockClient(makeHealth(), richSnapshot);
    render(
      wrapWithInterfaceMode(
        false,
        <ResourceManagerTab client={client} tenantId="tenant-1" />,
      ),
    );

    await screen.findByTestId("resource-manager-expert-view");

    // Memory summary header & thin segmented bar render cleanly.
    expect(screen.getByTestId("resource-memory-header")).toBeInTheDocument();
    expect(screen.getByTestId("resource-memory-total")).toHaveTextContent(
      /6\.4 GB\s*\/\s*24\.0 GB/,
    );
    expect(screen.getByTestId("resource-memory-bar")).toBeInTheDocument();

    // Process & runtime SVG icons resolve accurately per process row.
    expect(
      screen
        .getByTestId("process-row-602")
        .querySelector('[data-process-icon="nodejs"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("process-row-604")
        .querySelector('[data-process-icon="python"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("process-row-601")
        .querySelector('[data-process-icon="openai"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("process-row-603")
        .querySelector('[data-process-icon="terminal"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByTestId("process-row-901")
        .querySelector('[data-process-icon="browser"]'),
    ).not.toBeNull();

    // Compact CPU formatting: <1% for 0.2% / 0.3%, 0% for 0.0%, 16% for 16.0%.
    expect(screen.getByTestId("process-row-901")).toHaveTextContent("<1%");
    expect(screen.getByTestId("process-row-604")).toHaveTextContent("0%");
    expect(screen.getByTestId("process-row-602")).toHaveTextContent("16%");

    // Clicking CPU sort reorders flat/grouped items by CPU descending -> ascending.
    fireEvent.click(screen.getByTestId("expert-group-menu"));
    fireEvent.click(await screen.findByTestId("group-mode-flat"));
    fireEvent.click(screen.getByTestId("sort-col-cpu"));
    const rowsAfterCpuDesc = screen
      .getAllByTestId(/^process-row-/)
      .map((el) => el.getAttribute("data-testid"));
    expect(rowsAfterCpuDesc[0]).toBe("process-row-602");

    // Toggle back to hierarchy and collapse/expand Agents group.
    fireEvent.click(screen.getByTestId("expert-group-menu"));
    fireEvent.click(await screen.findByTestId("group-mode-hierarchy"));
    const agentsGroup = screen.getByTestId("tree-group-group:active_tasks");
    fireEvent.click(agentsGroup);
    expect(screen.queryByTestId("process-row-602")).toBeNull();
    fireEvent.click(agentsGroup);
    expect(screen.getByTestId("process-row-602")).toBeInTheDocument();

    // Keyboard tab navigation switches Resources -> PTYs -> Cleanup.
    const resourcesTab = screen.getByTestId("resource-tab-resources");
    fireEvent.keyDown(resourcesTab, { key: "ArrowRight" });
    expect(screen.getByTestId("resource-panel-ptys")).toBeInTheDocument();
    expect(screen.getByTestId("process-row-603")).toBeInTheDocument();
    expect(screen.queryByTestId("process-row-602")).toBeNull();

    const ptysTab = screen.getByTestId("resource-tab-ptys");
    fireEvent.keyDown(ptysTab, { key: "ArrowRight" });
    expect(screen.getByTestId("resource-panel-cleanup")).toBeInTheDocument();

    // Cleanup tab runs safe reclaim actions.
    fireEvent.click(screen.getByTestId("cleanup-reap-orphans"));
    await waitFor(() => {
      expect(client.runAction).toHaveBeenCalledWith({ action: "reap_orphans" });
    });
  });
});

describe("Direct Resource Manager routing independence (P1-11)", () => {
  it("mounts /settings/resources and ?tab=resources immediately even when TeamHub computer inventory hangs or fails 500", async () => {
    const mockDesktopResources = makeMockClient(makeHealth(), makeSnapshot());
    (
      window as { lingerDesktop?: { resources: WebDesktopResourcesApi } }
    ).lingerDesktop = {
      resources: mockDesktopResources,
    };

    // Case 1: TeamHub /local-computers permanently pending (never resolves).
    const hangingFetch = vi.fn(() => new Promise<Response>(() => {}));
    const hangingRuntime = createTestTeamHubRuntime();
    hangingRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      () => hangingFetch(),
    );
    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <QueryClientProvider client={qc1}>
        <TeamHubRuntimeProvider runtime={hangingRuntime}>
          <MemoryRouter initialEntries={["/t/tenant-1/settings/resources"]}>
            <Suspense
              fallback={<div data-testid="outer-suspense">loading</div>}
            >
              <Routes>
                <Route
                  element={<ResourcesSettingsPage />}
                  path="/t/:tenantId/settings/resources"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("resource-manager-minimal-view");
    expect(screen.queryByTestId("outer-suspense")).toBeNull();
    expect(hangingFetch).not.toHaveBeenCalled();
    unmount();

    // Case 2: TeamHub returns HTTP 500 on /local-computers, yet ?tab=resources mounts cleanly.
    const failingFetch = vi.fn(() =>
      teamHubErrorResponse(500, "INTERNAL", "TeamHub down"),
    );
    const failingRuntime = createTestTeamHubRuntime();
    failingRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      () => failingFetch(),
    );
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc2}>
        <TeamHubRuntimeProvider runtime={failingRuntime}>
          <MemoryRouter
            initialEntries={["/t/tenant-1/settings/system?tab=resources"]}
          >
            <Suspense
              fallback={<div data-testid="outer-suspense">loading</div>}
            >
              <Routes>
                <Route
                  element={<SystemMonitorPage />}
                  path="/t/:tenantId/settings/system"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("resource-manager-minimal-view");
    expect(failingFetch).not.toHaveBeenCalled();
  });
});

describe("Shared single in-flight health polling (P2-19)", () => {
  it("does not rearm snooze when a pending sample arrives after the last unmount", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const client = makeMockClient();
      let resolve!: (sample: ResourceHealth) => void;
      vi.mocked(client.getHealth).mockReturnValueOnce(
        new Promise<ResourceHealth>((done) => {
          resolve = done;
        }),
      );
      const { result, unmount } = renderHook(() =>
        useResourceHealth({ client }),
      );
      act(() => result.current.snoozeCriticalAlert());
      const pending = result.current.refresh();
      unmount();
      const timers = vi.getTimerCount();
      resolve(makeHealth({ hostMemoryPressure: "critical" }));
      await pending;
      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates health polling to a single IPC call across simultaneous desktop and compact capsule mounts", async () => {
    const client = makeMockClient(
      makeHealth({
        hostMemoryPressure: "critical",
        hostRamTotalBytes: 24 * GIB,
        hostRamAvailableBytes: 0.9 * GIB,
        hostRamUsedBytes: 23.1 * GIB,
        knownOrphanCount: 2,
      }),
      makeSnapshot(),
    );

    render(
      wrapWithInterfaceMode(
        false,
        <>
          <ResourceHealthCapsule client={client} compact tenantId="tenant-1" />
          <ResourceHealthCapsule client={client} tenantId="tenant-1" />
        </>,
      ),
    );

    await waitFor(() => {
      expect(screen.getAllByTestId("resource-health-capsule")).toHaveLength(2);
    });
    expect(screen.queryByTestId("memory-pressure-banner")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.getHealth).toHaveBeenCalledTimes(1);
  });
});

describe("ResourceHealthCapsule adaptive visibility", () => {
  it("shows assistant names without exposing task IDs or runtime identifiers", async () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const task = makeSnapshot().tasks[0]!;
    const snapshot = makeSnapshot({
      models: [],
      tasks: [uuid, "codex", "Release Assistant"].map((agentId, index) => ({
        ...task,
        operationId: String(index),
        agentId,
        runtimeType: "codex",
      })),
    });
    render(
      wrapWithInterfaceMode(
        true,
        <ResourceHealthCapsule
          client={makeMockClient(makeHealth(), snapshot)}
          defaultOpen
          tenantId="tenant-1"
        />,
      ),
    );
    const popover = within(
      await screen.findByTestId("resource-health-popover"),
    );
    expect(await popover.findByText("Release Assistant")).toBeVisible();
    expect(popover.getAllByText("Assistant Task")).toHaveLength(2);
    expect(popover.queryByText(uuid)).toBeNull();
    expect(popover.queryByText("codex")).toBeNull();
  });

  it("stays completely hidden in BOTH Everyday and Engineering modes for normal, warning, and orphan-only states", async () => {
    for (const simple of [true, false]) {
      for (const sample of [
        makeHealth({
          sampledAtMs: 1000,
          hostMemoryPressure: "normal",
          hostRamUsedBytes: 17.5 * GIB,
          hostRamAvailableBytes: 6.5 * GIB,
          knownOrphanCount: 0,
        }),
        makeHealth({
          sampledAtMs: 2000,
          hostMemoryPressure: "normal",
          knownOrphanCount: 3,
        }),
        makeHealth({
          sampledAtMs: 3000,
          hostMemoryPressure: "warning",
          hostRamUsedBytes: 20.8 * GIB,
          hostRamAvailableBytes: 3.2 * GIB,
          knownOrphanCount: 2,
        }),
      ]) {
        const client = makeMockClient(sample);
        const { unmount } = render(
          wrapWithInterfaceMode(
            simple,
            <ResourceHealthCapsule client={client} tenantId="tenant-1" />,
          ),
        );
        await waitFor(() => {
          expect(client.getHealth).toHaveBeenCalled();
        });
        expect(screen.queryByTestId("resource-health-capsule")).toBeNull();
        unmount();
      }
    }
  });

  it("debounces non-extreme critical pressure to 2 consecutive samples and supports 15m snooze", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let sampleSeq = 0;
      const baseClient = makeMockClient(
        makeHealth(),
        makeSnapshot({
          host: {
            ...makeSnapshot().host,
            swapUsedBytes: 8.5 * GIB,
          },
        }),
      );
      const client: WebDesktopResourcesApi = {
        ...baseClient,
        getHealth: vi.fn(async () => {
          sampleSeq += 1;
          return makeHealth({
            sampledAtMs: 1_765_000_000_000 + sampleSeq * 10_000,
            hostMemoryPressure: "critical",
            hostRamTotalBytes: 24 * GIB,
            hostRamAvailableBytes: 1.8 * GIB, // 7.5% (>= 5%, non-extreme)
            hostRamUsedBytes: 22.2 * GIB,
            hostSwapUsedBytes: 8.5 * GIB, // < 12 GiB
          });
        }),
      };

      render(
        wrapWithInterfaceMode(
          true,
          <ResourceHealthCapsule client={client} tenantId="tenant-1" />,
        ),
      );

      // Sample 1: debounced, still hidden.
      await waitFor(() => {
        expect(client.getHealth).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByTestId("resource-health-capsule")).toBeNull();

      // Advance 10s for sample 2 -> capsule surfaces calmly without pulse animations.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      const capsule = await screen.findByTestId("resource-health-capsule");
      expect(capsule).toHaveTextContent("Memory Critical · 22.2 GB");
      expect(capsule).toHaveClass("h-7", "rounded-full", "border");
      expect(capsule).not.toHaveAttribute("data-voice-risk");
      expect(capsule.outerHTML).not.toMatch(
        /animate-pulse|animate-ping|animate-bounce/,
      );

      // Open popover, check Swap & LingerX footprint + snooze button without data-voice-risk.
      fireEvent.click(capsule);
      const popover = await screen.findByTestId("resource-health-popover");
      expect(popover).toBeInTheDocument();
      expect(screen.getByTestId("popover-memory-breakdown")).toHaveTextContent(
        /Swap 8\.5 GB/,
      );
      const snoozeBtn = screen.getByTestId("popover-snooze-alert");
      expect(snoozeBtn).toHaveTextContent("Hide for 15m");
      expect(snoozeBtn).not.toHaveAttribute("data-voice-risk");
      expect(snoozeBtn).toHaveAttribute("data-voice-close");

      fireEvent.click(snoozeBtn);
      expect(screen.queryByTestId("resource-health-popover")).toBeNull();
      expect(screen.queryByTestId("resource-health-capsule")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fast-paths extreme critical pressure in Everyday and Engineering modes, runs One-Click Relief with confirmation feedback, and hides after dismissal", async () => {
    let relieved = false;
    let pollSeq = 0;
    const baseClient = makeMockClient(makeHealth(), makeSnapshot());
    const client: WebDesktopResourcesApi = {
      ...baseClient,
      getHealth: vi.fn(async () => {
        pollSeq += 1;
        return relieved
          ? makeHealth({
              sampledAtMs: 1_765_000_000_000 + pollSeq * 10_000,
              hostMemoryPressure: "normal",
              hostRamAvailableBytes: 6.5 * GIB,
              hostRamUsedBytes: 17.5 * GIB,
              knownOrphanCount: 0,
              knownOrphanBytes: 0,
              reclaimableEstimateBytes: 0,
            })
          : makeHealth({
              sampledAtMs: 1_765_000_000_000 + pollSeq * 10_000,
              hostMemoryPressure: "critical",
              hostRamTotalBytes: 24 * GIB,
              hostRamAvailableBytes: 0.9 * GIB, // < 5% extreme fast-path
              hostRamUsedBytes: 23.1 * GIB,
              knownOrphanCount: 2,
              reclaimableEstimateBytes: 4.5 * GIB,
            });
      }),
      getSnapshot: vi.fn(async () =>
        makeSnapshot(
          relieved
            ? {
                summary: {
                  ...makeSnapshot().summary,
                  orphanCount: 0,
                  orphanBytes: 0,
                  reclaimableEstimateBytes: 0,
                },
              }
            : {},
        ),
      ),
      runAction: vi.fn(async (req) => {
        relieved = true;
        return {
          ok: true,
          action: req.action,
          affectedCount: 2,
          reclaimedBytesEstimate: 480 * MIB,
          confirmedCount: 2,
          failedCount: 0,
        };
      }),
    };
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
    expect(screen.getByTestId("popover-pressure-badge")).toHaveTextContent(
      "Memory High",
    );
    expect(screen.getByTestId("popover-relief-hint")).toHaveTextContent(
      /Active chats stay untouched/,
    );
    const reliefButton = screen.getByTestId("popover-one-click-relief");
    expect(reliefButton).toHaveAttribute("data-voice-risk", "never");
    expect(screen.getByTestId("popover-view-all")).not.toHaveAttribute(
      "data-voice-risk",
    );

    // Clicking One-Click Relief keeps the popover open so the user can read confirmation.
    fireEvent.click(reliefButton);
    await waitFor(() => {
      expect(client.runAction).toHaveBeenCalledWith({
        action: "one_click_relief",
      });
    });
    const feedback = await screen.findByTestId("popover-relief-feedback");
    expect(feedback).toHaveAttribute("role", "status");
    expect(feedback).toHaveTextContent(
      /Freed about 480 MB without interrupting active chats/,
    );

    // Dismissing the popover after memory recovers hides the capsule cleanly.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("resource-health-capsule")).toBeNull();
    });
  });

  it("navigates to Resource Manager when clicking View All inside the status bar popover", async () => {
    const client = makeMockClient(
      makeHealth({
        hostMemoryPressure: "critical",
        hostRamTotalBytes: 24 * GIB,
        hostRamAvailableBytes: 0.9 * GIB,
        hostRamUsedBytes: 23.1 * GIB,
        knownOrphanCount: 1,
      }),
      makeSnapshot(),
    );
    render(
      <MemoryRouter initialEntries={["/t/tenant-1/library"]}>
        <InterfaceContext value={{ simple: false } as never}>
          <Routes>
            <Route
              element={
                <ResourceHealthCapsule client={client} tenantId="tenant-1" />
              }
              path="/t/:tenantId/library"
            />
            <Route
              element={
                <div data-testid="resources-route-target">Resources</div>
              }
              path="/t/:tenantId/settings/system"
            />
          </Routes>
        </InterfaceContext>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId("resource-health-capsule"));
    fireEvent.click(await screen.findByTestId("popover-view-all"));
    await screen.findByTestId("resources-route-target");
    expect(screen.queryByTestId("resource-health-popover")).toBeNull();
  });

  it("keeps compact critical alerts named, icon-only, Escape-dismissible with stacked-modal yield and focus restoration", async () => {
    const client = makeMockClient(
      makeHealth({
        hostMemoryPressure: "critical",
        hostRamTotalBytes: 24 * GIB,
        hostRamAvailableBytes: 0.8 * GIB,
        hostRamUsedBytes: 23.2 * GIB,
        knownOrphanCount: 2,
      }),
      makeSnapshot(),
    );
    render(
      wrapWithInterfaceMode(
        true,
        <ResourceHealthCapsule compact client={client} tenantId="tenant-1" />,
      ),
    );
    const capsule = await screen.findByRole("button", {
      name: /Memory critical.*23\.2 GB/,
    });
    expect(capsule).toHaveAttribute(
      "title",
      capsule.getAttribute("aria-label"),
    );
    expect(capsule).toHaveClass(
      "w-7",
      "h-7",
      "p-0",
      "rounded-full",
      "border",
      "focus-visible:ring-2",
    );
    expect(capsule.textContent).toBe("");
    expect(capsule.querySelector("svg")).toBeInTheDocument();
    expect(capsule).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(capsule);
    expect(capsule).toHaveAttribute("aria-expanded", "true");

    // Yield Escape when a top-most stacked modal dialog is present.
    const stackedModal = document.createElement("div");
    stackedModal.setAttribute("role", "dialog");
    stackedModal.setAttribute("aria-modal", "true");
    document.body.appendChild(stackedModal);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(capsule).toHaveAttribute("aria-expanded", "true");
    } finally {
      stackedModal.remove();
    }

    // Without a stacked modal, Escape closes and restores focus to opener via queueMicrotask.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(capsule).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => {
      expect(capsule).toHaveFocus();
    });
  });

  it("registers Cmd+K jump entry pointing to /settings/system?tab=resources", () => {
    const places = buildCoreProductPlaces("tenant-1");
    const entry = places.find((p) => p.id === "resources");
    expect(entry?.path).toBe("/t/tenant-1/settings/system?tab=resources");
  });
});
