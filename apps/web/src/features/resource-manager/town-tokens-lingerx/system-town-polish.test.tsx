import { readFileSync } from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckupExpertView } from "@/features/local-models/health-checkup/checkup-expert-view";
import {
  makeFinding,
  makeOverview,
  makeReport,
} from "@/features/local-models/health-checkup/checkup-test-support";
import { ModelRow } from "@/features/local-models/local-model-row";
import type {
  LocalModel,
  LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { modelStatus } from "@/features/local-models/local-models-rules";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import {
  ModelChoiceRow,
  ModelDownloadProgress,
  ModelDownloadingDetail,
} from "@/features/voice-settings/voice-model-choice";
import { resetLanguageForTest } from "@/i18n/language";

import { ExpertProcessTree } from "../expert-process-tree";
import { MinimalResourceView } from "../minimal-resource-view";
import { ResourceHealthCapsule } from "../resource-health-capsule";
import {
  DEFAULT_RESOURCE_POLICY,
  type ResourceHealth,
  type ResourceSnapshot,
  type WebDesktopResourcesApi,
} from "../resource-manager-client";
import { ResourceManagerTab } from "../resource-manager-tab";
import {
  extractSafeAvatarInitial,
  RESOURCE_SEGMENT_CLASSES,
  resolveHostBarFillClass,
  resolvePressureCalmTone,
  resolveProcessRoleBadgeClass,
  sanitizeAssistantDisplayLabel,
} from "./resource-town-tokens";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const HARDCODED_PALETTE_RE =
  /\b(?:bg|text|border)-(?:sky|indigo|emerald|amber|zinc)-\d{2,3}\b|\bbg-red-500\b/u;
const PULSE_OR_PING_RE = /\banimate-(?:pulse|ping)\b/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeHealth(overrides: Partial<ResourceHealth> = {}): ResourceHealth {
  return {
    sampledAtMs: 1_765_000_000_000,
    daemonReachable: true,
    hostMemoryPressure: "critical",
    hostRamTotalBytes: 24 * GIB,
    hostRamAvailableBytes: 2.1 * GIB,
    hostRamUsedBytes: 21.9 * GIB,
    hostSwapUsedBytes: 5.2 * GIB,
    hostSwapTotalBytes: 8 * GIB,
    hostCompressedBytes: 2.4 * GIB,
    loadAvg: [3.2, 2.7, 2.1],
    activeOperationsCount: 1,
    parkedResidentsCount: 1,
    loadedModelsCount: 1,
    knownOrphanCount: 2,
    knownOrphanBytes: 480 * MIB,
    reclaimableEstimateBytes: 4.5 * GIB,
    backpressureActive: true,
    electronMemoryBytes: 340 * MIB,
    nativeServicesMemoryBytes: 260 * MIB,
    totalLingerXMemoryBytes: 6.4 * GIB,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<ResourceSnapshot> = {},
): ResourceSnapshot {
  return {
    sampledAtMs: 1_765_000_000_000,
    daemonReachable: true,
    host: {
      platform: "darwin",
      ramTotalBytes: 24 * GIB,
      ramUsedBytes: 16.4 * GIB,
      ramAvailableBytes: 7.6 * GIB,
      compressedBytes: 2.1 * GIB,
      swapUsedBytes: 3.8 * GIB,
      swapTotalBytes: 8 * GIB,
      memoryPressure: "warning",
      backpressureActive: false,
      loadAvg: [2.4, 2.1, 1.8],
      cpuCores: 10,
    },
    summary: {
      totalLingerXMemoryBytes: 6.4 * GIB,
      activeTasksBytes: 1.2 * GIB,
      localModelsBytes: 3.6 * GIB,
      parkedResidentsBytes: 380 * MIB,
      coreEngineBytes: 740 * MIB,
      orphanBytes: 480 * MIB,
      reclaimableEstimateBytes: 4.6 * GIB,
      activeOperationsCount: 1,
      orphanCount: 2,
      parkedResidentsCount: 1,
      loadedModelsCount: 1,
      totalProcessCount: 5,
    },
    groups: [
      {
        id: "orphans",
        memoryBytes: 480 * MIB,
        processCount: 1,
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
        memoryBytes: 3.6 * GIB,
        processCount: 1,
        orphanCount: 0,
      },
      {
        id: "parked_residents",
        memoryBytes: 380 * MIB,
        processCount: 1,
        orphanCount: 0,
      },
      {
        id: "core_engine",
        memoryBytes: 740 * MIB,
        processCount: 2,
        orphanCount: 0,
      },
    ],
    coreServices: [
      {
        id: "computer-daemon",
        label: "Local Computer Helper",
        labelKey: "core_service.computer_daemon",
        source: "daemon",
        pid: 510,
        memoryBytes: 120 * MIB,
        cpuPct: 0.5,
        running: true,
        canRestart: true,
        restartServiceId: "computer-daemon",
      },
      {
        id: "teamhub",
        label: "Local Workspace Server",
        labelKey: "core_service.teamhub",
        source: "local-server",
        pid: 515,
        memoryBytes: 0,
        cpuPct: 0,
        running: false,
        canRestart: true,
        restartServiceId: "teamhub",
      },
    ],
    tasks: [
      {
        operationId: "op-100",
        agentId: "\u{1F680} Research Analyst",
        workitemId: "wi_88",
        runtimeType: "codex",
        elapsedMs: 125_000,
        subtreeMemoryBytes: 1.2 * GIB,
        cpuPct: 18.4,
        processCount: 2,
        rootPids: [601],
        staggered: false,
      },
    ],
    models: [
      {
        modelId: "qwen3-8b",
        name: "Qwen3 8B",
        kind: "llm",
        engine: "omlx",
        memoryBytes: 3.6 * GIB,
        state: "loaded",
        canUnload: true,
      },
    ],
    processes: [
      {
        pid: 901,
        ppid: 1,
        pgid: 901,
        startTimeNs: "1797331200123456789",
        name: "chromium-leftover",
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
        ppid: 510,
        pgid: 601,
        startTimeNs: "1797331200123456790",
        name: "codex-agent",
        role: "agent",
        category: "active_tasks",
        attributionTier: 1,
        ownershipSource: "managed_env",
        commandSummary: "codex exec",
        source: "daemon",
        operationId: "op-100",
        agentId: "\u{1F680} Research Analyst",
        workitemId: "wi_88",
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
            startTimeNs: "1797331200123456791",
            name: "vite-build",
            role: "build",
            category: "active_tasks",
            attributionTier: 2,
            ownershipSource: "daemon_descendant",
            commandSummary: "node vite build",
            source: "daemon",
            operationId: "op-100",
            memoryBytes: 800 * MIB,
            subtreeMemoryBytes: 800 * MIB,
            cpuPct: 9.9,
            elapsedMs: 90_000,
            isOrphan: false,
            canKill: true,
            killScope: "operation",
          },
        ],
      },
      {
        pid: 701,
        ppid: 510,
        pgid: 701,
        startTimeNs: "1797331200123456792",
        name: "omlx-server",
        role: "model",
        category: "local_models",
        attributionTier: 1,
        ownershipSource: "managed_env",
        commandSummary: "omlx serve",
        source: "daemon",
        memoryBytes: 3.6 * GIB,
        subtreeMemoryBytes: 3.6 * GIB,
        cpuPct: 2.0,
        elapsedMs: 1_200_000,
        isOrphan: false,
        canKill: false,
        killScope: "model",
      },
      {
        pid: 740,
        ppid: 510,
        pgid: 740,
        startTimeNs: "1797331200123456793",
        name: "standby-resident",
        role: "resident",
        category: "parked_residents",
        attributionTier: 1,
        ownershipSource: "managed_env",
        commandSummary: "node resident",
        source: "daemon",
        memoryBytes: 380 * MIB,
        subtreeMemoryBytes: 380 * MIB,
        cpuPct: 0.1,
        elapsedMs: 900_000,
        isOrphan: false,
        canKill: true,
        killScope: "tree",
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
      affectedCount: 1,
      reclaimedBytesEstimate: 480 * MIB,
      confirmedCount: 1,
      failedCount: 0,
    })),
    getPolicy: vi.fn(async () => snapshot.policy),
    setPolicy: vi.fn(async (policy) => policy),
    exportSnapshot: vi.fn(async () => ({
      ok: true as const,
      path: "/tmp/snapshot.json",
      filename: "snapshot.json",
      sizeBytes: 2048,
    })),
  };
}

function makeLocalModel(overrides: Partial<LocalModel> = {}): LocalModel {
  return {
    availability: { downloadable: true },
    context_tokens: 32768,
    description: "Test local model.",
    download_bytes: 1000 * MIB,
    fit: "gpu",
    id: "qwen3-8b:Q4_K_M",
    memory_bytes: 4 * GIB,
    name: "Qwen3 8B",
    pool: "gpu:0",
    quant: "Q4_K_M",
    recommended: true,
    state: "downloading",
    vision: false,
    ...overrides,
  };
}

function makeLocalModelsView(model: LocalModel): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Studio Mac",
      status: "online",
    },
    models: [{ model, used_by: [] }],
    observed_at: "2026-12-20T10:00:00Z",
    pools: [],
    viewer_is_owner: true,
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("System Town Polish: Town Tokens & Zero Hardcoded Palette", () => {
  it("maps all 5 memory segments, role badges, host bars, and calm tones to Town tokens", () => {
    expect(RESOURCE_SEGMENT_CLASSES).toEqual({
      active: "bg-telemetry-kv",
      models: "bg-telemetry-compute",
      cache: "bg-telemetry-pinned",
      core: "bg-telemetry-wired",
      leftovers: "bg-telemetry-warn",
    });
    expect(resolveProcessRoleBadgeClass("agent", false)).toContain(
      "var(--telemetry-kv)",
    );
    expect(resolveProcessRoleBadgeClass("agent", false)).toContain(
      "var(--town-bluebell-700)",
    );
    expect(resolveProcessRoleBadgeClass("model", false)).toContain(
      "var(--town-lavender-700)",
    );
    expect(resolveProcessRoleBadgeClass("resident", false)).toContain(
      "var(--town-lake-700)",
    );
    expect(resolveProcessRoleBadgeClass("build", false)).toContain(
      "var(--town-acorn-700)",
    );
    expect(resolveHostBarFillClass("critical")).toBe("bg-telemetry-bad");
    expect(resolveHostBarFillClass("warning")).toBe("bg-telemetry-warn");
    expect(resolveHostBarFillClass("normal")).toBe("bg-telemetry-kv");
    expect(resolvePressureCalmTone("critical", false)).toBe("error");
    expect(resolvePressureCalmTone("warning", false)).toBe("attention");
    expect(resolvePressureCalmTone("normal", true)).toBe("attention");
    expect(resolvePressureCalmTone("normal", false)).toBe("online");
  });

  it("renders MinimalResourceView and ExpertProcessTree with Town tokens and zero hardcoded palette classes", () => {
    const snapshot = makeSnapshot();
    const { container: minContainer } = render(
      <MemoryRouter>
        <MinimalResourceView
          busyKey={null}
          feedback={null}
          onExpandTechnical={vi.fn()}
          onRunAction={vi.fn(async () => {})}
          snapshot={snapshot}
          tenantId="ten-a"
        />
      </MemoryRouter>,
    );

    expect(minContainer.innerHTML).not.toMatch(HARDCODED_PALETTE_RE);
    expect(minContainer.innerHTML).not.toMatch(PULSE_OR_PING_RE);
    expect(minContainer.innerHTML).toContain("bg-telemetry-kv");
    expect(minContainer.innerHTML).toContain("bg-telemetry-compute");
    expect(minContainer.innerHTML).toContain("bg-telemetry-pinned");
    expect(minContainer.innerHTML).toContain("bg-telemetry-wired");
    expect(minContainer.innerHTML).toContain("bg-telemetry-warn");
    expect(
      minContainer.querySelector('[data-calm-status="attention"]'),
    ).not.toBeNull();
    expect(
      within(minContainer).getByRole("img", {
        name: "LingerX memory breakdown",
      }),
    ).toBeInTheDocument();

    const { container: expContainer } = render(
      <MemoryRouter>
        <ExpertProcessTree
          busyKey={null}
          feedback={null}
          onExportSnapshot={vi.fn(async () => {})}
          onOpenPolicy={vi.fn()}
          onRefresh={vi.fn(async () => {})}
          onReturnSimple={vi.fn()}
          onRunAction={vi.fn(async () => {})}
          onTogglePaused={vi.fn()}
          paused={false}
          snapshot={snapshot}
        />
      </MemoryRouter>,
    );

    expect(expContainer.innerHTML).not.toMatch(HARDCODED_PALETTE_RE);
    expect(expContainer.innerHTML).not.toMatch(PULSE_OR_PING_RE);
    expect(expContainer.innerHTML).toContain("bg-telemetry-kv");
    expect(expContainer.innerHTML).toContain("bg-telemetry-compute");
    expect(expContainer.innerHTML).toContain("bg-telemetry-pinned");
    expect(expContainer.innerHTML).toContain("bg-telemetry-wired");
    expect(expContainer.innerHTML).toContain("bg-telemetry-warn");

    // Switch to Cleanup tab to verify swap bar & core service CalmStatusDot tokens too.
    fireEvent.click(within(expContainer).getByTestId("resource-tab-cleanup"));
    expect(expContainer.innerHTML).not.toMatch(HARDCODED_PALETTE_RE);
    expect(expContainer.innerHTML).not.toMatch(PULSE_OR_PING_RE);
    expect(expContainer.innerHTML).toContain("bg-telemetry-compressed");
    expect(
      expContainer.querySelector('[data-calm-status="online"]'),
    ).not.toBeNull();
    expect(
      expContainer.querySelector('[data-calm-status="error"]'),
    ).not.toBeNull();
  });

  it("enforces static source absence of hardcoded palette colors in resource-manager views", () => {
    const resourceDir = path.resolve(import.meta.dirname, "..");
    for (const filename of [
      "minimal-resource-view.tsx",
      "expert-process-tree.tsx",
      "resource-memory-header.tsx",
      "resource-cleanup-view.tsx",
      "process-icon.tsx",
    ]) {
      const source = readFileSync(path.join(resourceDir, filename), "utf8");
      expect(source, filename).not.toMatch(HARDCODED_PALETTE_RE);
      expect(source, filename).not.toMatch(PULSE_OR_PING_RE);
    }
  });
});

describe("System Town Polish: Zero Pulse & CalmStatusDot Parity", () => {
  it("renders ModelRow verify step without animate-pulse while keeping data-download-step and CalmStatusDot", () => {
    const model = makeLocalModel({
      download: {
        bytes_per_second: 0,
        done_bytes: 1000 * MIB,
        source: "huggingface",
        step: "verify",
        total_bytes: 1000 * MIB,
      },
    });
    const { container } = render(
      <ModelRow
        disabled={false}
        entry={{ model, status: modelStatus(model), used_by: [] }}
        expanded={false}
        onCancel={vi.fn()}
        onDownload={vi.fn()}
        onLoad={vi.fn()}
        onRemove={vi.fn()}
        onToggle={vi.fn()}
        onUnload={vi.fn()}
        view={makeLocalModelsView(model)}
      />,
    );

    expect(container.innerHTML).not.toMatch(PULSE_OR_PING_RE);
    const verifyBar = container.querySelector('[data-download-step="verify"]');
    expect(verifyBar).not.toBeNull();
    expect(verifyBar?.className).toContain("bg-telemetry-kv");
    expect(
      container.querySelectorAll('[data-calm-status="queued"]').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("renders CheckupExpertView active apply stage with CalmStatusDot and zero animate-pulse", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const overview = makeOverview({
      latest_report: makeReport({ findings: [makeFinding()] }),
    });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <CheckupExpertView
          applyConflict={null}
          applyError={null}
          applyPending={true}
          applyStage="write"
          deferredAgentCount={0}
          dismissPendingId={null}
          offline={false}
          onApplySelected={vi.fn()}
          onClearRollbackState={vi.fn()}
          onDismissFinding={vi.fn()}
          onRollback={vi.fn(async () => true)}
          onRunCheckup={vi.fn()}
          onToggleFinding={vi.fn()}
          overview={overview}
          readOnlyExternal={false}
          rollbackConflict={null}
          rollbackError={null}
          rollbackPending={false}
          runPending={false}
          selectedFindingIds={new Set(["finding-r01"])}
        />
      </QueryClientProvider>,
    );

    const progress = within(container).getByTestId("apply-step-progress");
    expect(progress.innerHTML).not.toMatch(PULSE_OR_PING_RE);
    expect(
      progress.querySelector('[data-calm-status="success"]'),
    ).not.toBeNull();
    expect(
      progress.querySelector('[data-calm-status="queued"]'),
    ).not.toBeNull();
    expect(progress.querySelector('[data-calm-status="idle"]')).not.toBeNull();
  });

  it("renders Voice ModelDownloadProgress verifying and checked row without pulse while preserving data-download-step", () => {
    const { container } = render(
      <div>
        <ModelChoiceRow
          attributes={{ "data-voice-model": "fast" }}
          checked={true}
          detail="English · 240 MB"
          label="Fast Local Speech"
          onSelect={vi.fn()}
          selectable={true}
        />
        <ModelChoiceRow
          attributes={{ "data-voice-model": "accurate" }}
          checked={false}
          detail={<ModelDownloadingDetail percent={84} />}
          detailDot="bg-app-info"
          detailTone="busy"
          label="Accurate Speech"
          onSelect={vi.fn()}
          progress={
            <ModelDownloadProgress
              label="Accurate Speech download progress"
              percent={84}
              verifying={true}
            />
          }
          selectable={false}
        />
      </div>,
    );

    expect(container.innerHTML).not.toMatch(PULSE_OR_PING_RE);
    const verifyBar = container.querySelector('[data-download-step="verify"]');
    expect(verifyBar).not.toBeNull();
    expect(verifyBar?.className).toContain("bg-telemetry-kv");
    expect(
      container.querySelector('[data-calm-status="online"]'),
    ).not.toBeNull();
  });
});

describe("System Town Polish: data-voice-risk Boundary Enforcement", () => {
  it("marks all mutating buttons with data-voice-risk='never' and omits it on read-only controls", async () => {
    const snapshot = makeSnapshot();

    // 1. MinimalResourceView
    const { container: minContainer } = render(
      <MemoryRouter>
        <MinimalResourceView
          busyKey={null}
          feedback={null}
          onExpandTechnical={vi.fn()}
          onRunAction={vi.fn(async () => {})}
          snapshot={snapshot}
          tenantId="ten-a"
        />
      </MemoryRouter>,
    );

    expect(
      within(minContainer).getByTestId("minimal-one-click-relief"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(minContainer).getByTestId("minimal-clean-orphans"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(minContainer).getByRole("button", { name: "Stop Task" }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(minContainer).getByRole("button", {
        name: "Unload to Free Memory",
      }),
    ).toHaveAttribute("data-voice-risk", "never");

    // Read-only controls must omit data-voice-risk
    expect(
      within(minContainer).getByTestId("toggle-technical-details"),
    ).not.toHaveAttribute("data-voice-risk");
    expect(
      within(minContainer).getByRole("link", { name: "Open Tasks" }),
    ).not.toHaveAttribute("data-voice-risk");

    // 2. ExpertProcessTree
    const { container: expContainer } = render(
      <MemoryRouter>
        <ExpertProcessTree
          busyKey={null}
          feedback={null}
          onExportSnapshot={vi.fn(async () => {})}
          onOpenPolicy={vi.fn()}
          onRefresh={vi.fn(async () => {})}
          onReturnSimple={vi.fn()}
          onRunAction={vi.fn(async () => {})}
          onTogglePaused={vi.fn()}
          paused={false}
          snapshot={snapshot}
        />
      </MemoryRouter>,
    );

    // Resources tab row mutating controls carry data-voice-risk="never".
    expect(within(expContainer).getByTestId("terminate-901")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );

    const forceKillBtn = within(expContainer).getByTestId("force-kill-901");
    expect(forceKillBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(forceKillBtn);
    expect(
      within(expContainer).getByTestId("confirm-kill-901"),
    ).toHaveAttribute("data-voice-risk", "never");
    const cancelKillBtn = within(expContainer).getByRole("button", {
      name: "Cancel",
    });
    expect(cancelKillBtn).not.toHaveAttribute("data-voice-risk");
    expect(cancelKillBtn).toHaveAttribute("data-voice-close");

    // Read-only topbar controls omit data-voice-risk.
    expect(
      within(expContainer).getByTestId("resource-tab-resources"),
    ).not.toHaveAttribute("data-voice-risk");
    expect(
      within(expContainer).getByTestId("expert-refresh"),
    ).not.toHaveAttribute("data-voice-risk");

    // Overflow menu mutating items carry data-voice-risk="never", read-only omit it.
    fireEvent.click(within(expContainer).getByTestId("expert-more-menu"));
    expect(screen.getByTestId("expert-one-click-relief")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByTestId("expert-export-snapshot")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByTestId("expert-pause-toggle")).not.toHaveAttribute(
      "data-voice-risk",
    );
    expect(
      screen.getByRole("menuitem", { name: "Simple View" }),
    ).not.toHaveAttribute("data-voice-risk");
    fireEvent.keyDown(window, { key: "Escape" });

    // Cleanup tab mutating buttons carry data-voice-risk="never".
    fireEvent.click(within(expContainer).getByTestId("resource-tab-cleanup"));
    expect(
      within(expContainer).getByTestId("cleanup-one-click-relief"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(expContainer).getByTestId("cleanup-export-snapshot"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(expContainer).getByTestId("cleanup-reap-orphans"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(expContainer).getByTestId("cleanup-evict-residents"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(expContainer).getByTestId("cleanup-unload-models"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(expContainer).getByTestId("restart-service-computer-daemon"),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(expContainer).getByTestId("cleanup-open-policy"),
    ).not.toHaveAttribute("data-voice-risk");

    // 3. ResourceHealthCapsule popover (sole status-bar relief surface)
    const client = makeMockClient(
      makeHealth({ hostRamAvailableBytes: 0.9 * GIB }),
      snapshot,
    );
    render(
      <MemoryRouter initialEntries={["/t/ten-a/rooms"]}>
        <ResourceHealthCapsule
          client={client}
          defaultOpen
          modeOverride="expert"
          tenantId="ten-a"
        />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("resource-health-popover")).toBeInTheDocument();
    });
    expect(screen.getByTestId("resource-health-capsule")).not.toHaveAttribute(
      "data-voice-risk",
    );
    expect(screen.getByTestId("popover-one-click-relief")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByTestId("popover-view-all")).not.toHaveAttribute(
      "data-voice-risk",
    );
    expect(screen.getByTestId("popover-snooze-alert")).not.toHaveAttribute(
      "data-voice-risk",
    );

    // 4. Local ModelRow (useModel + unload/download)
    const loadedModel = makeLocalModel({
      state: "loaded",
      download: undefined,
    });
    const { container: modelContainer } = render(
      <ModelRow
        disabled={false}
        entry={{ model: loadedModel, status: "loaded", used_by: [] }}
        expanded={false}
        onCancel={vi.fn()}
        onDownload={vi.fn()}
        onLoad={vi.fn()}
        onRemove={vi.fn()}
        onToggle={vi.fn()}
        onUnload={vi.fn()}
        onUseForAgents={vi.fn()}
        view={makeLocalModelsView(loadedModel)}
      />,
    );
    expect(
      within(modelContainer).getByRole("button", { name: "Use Qwen3 8B" }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(modelContainer).getByRole("button", { name: "Stop Qwen3 8B" }),
    ).toHaveAttribute("data-voice-risk", "never");
  });
});

describe("System Town Polish: Cross-Tenant & Mode Switch State Isolation", () => {
  it("resets feedback, policy drawer, search, and confirm-kill state when switching tenantId in ResourceManagerTab", async () => {
    const client = makeMockClient();
    const { rerender } = render(
      <MemoryRouter>
        <ResourceManagerTab
          client={client}
          initialView="expert"
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("resource-manager-expert-view"),
      ).toBeInTheDocument();
    });

    // Mutate local state inside tenant-a: search query, confirmKillTarget, feedback, policyOpen
    fireEvent.click(screen.getByTestId("expert-search-toggle"));
    const searchInput = screen.getByTestId("expert-process-search");
    fireEvent.change(searchInput, { target: { value: "chromium" } });
    expect(searchInput).toHaveValue("chromium");

    fireEvent.click(screen.getByTestId("force-kill-901"));
    expect(screen.getByTestId("confirm-kill-901")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("expert-more-menu"));
    fireEvent.click(await screen.findByTestId("expert-one-click-relief"));
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("expert-more-menu"));
    fireEvent.click(await screen.findByTestId("expert-open-policy"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Switch tenantId -> tenant-b
    rerender(
      <MemoryRouter>
        <ResourceManagerTab
          client={client}
          initialView="expert"
          tenantId="tenant-b"
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("expert-process-search"),
      ).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("confirm-kill-901")).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("syncs ResourceManagerTab view when global interfaceMode.simple toggles without initialView", async () => {
    const client = makeMockClient();
    const renderWithMode = (simple: boolean) => (
      <MemoryRouter>
        <InterfaceContext value={{ simple } as never}>
          <ResourceManagerTab client={client} tenantId="tenant-a" />
        </InterfaceContext>
      </MemoryRouter>
    );

    const { rerender } = render(renderWithMode(true));
    await waitFor(() => {
      expect(
        screen.getByTestId("resource-manager-minimal-view"),
      ).toBeInTheDocument();
    });

    rerender(renderWithMode(false));
    await waitFor(() => {
      expect(
        screen.getByTestId("resource-manager-expert-view"),
      ).toBeInTheDocument();
    });

    rerender(renderWithMode(true));
    await waitFor(() => {
      expect(
        screen.getByTestId("resource-manager-minimal-view"),
      ).toBeInTheDocument();
    });
  });
});

interface AdversarialAssistantLabelCase {
  readonly expectedA: string;
  readonly expectedB: string;
  readonly inputA: string;
  readonly inputB: string;
}

interface AdversarialAssistantLabelResult {
  readonly outA: string;
  readonly outB: string;
}

function buildAdversarialAssistantLabelCase(
  letter: string,
  role: string,
  expectedB: string,
  repeatCount: number,
): AdversarialAssistantLabelCase {
  const inputA = `agent_${`${letter}_`.repeat(repeatCount)}`;
  const inputB = `${"\u200b ".repeat(repeatCount)}${role}`;
  expect(inputA.length).toBeGreaterThan(10_000);
  expect(inputB.length).toBeGreaterThan(10_000);
  const upper = letter.toUpperCase();
  return {
    expectedA: `${`${upper} `.repeat(23)}${upper}\u2026`,
    expectedB,
    inputA,
    inputB,
  };
}

function assertAdversarialAssistantLabelResult(
  result: AdversarialAssistantLabelResult,
  testCase: AdversarialAssistantLabelCase,
): void {
  expect(result.outA.endsWith("\u2026")).toBe(true);
  expect([...result.outA].length).toBeLessThanOrEqual(49);
  expect(result.outA).toBe(testCase.expectedA);
  expect(result.outB).toBe(testCase.expectedB);
  expect(() => encodeURIComponent(result.outA)).not.toThrow();
  expect(() => encodeURIComponent(result.outB)).not.toThrow();
}

function measureWarmedMedianMs<TInput, TResult>(
  inputs: readonly TInput[],
  run: (input: TInput) => TResult,
  assertResult: (result: TResult, input: TInput) => void,
): number {
  const durations: number[] = [];
  for (const input of inputs) {
    const start = performance.now();
    const result = run(input);
    const elapsedMs = performance.now() - start;
    assertResult(result, input);
    durations.push(elapsedMs);
  }
  durations.sort((a, b) => a - b);
  return (
    durations[Math.floor(durations.length / 2)] ?? Number.POSITIVE_INFINITY
  );
}

describe("System Town Polish: O(n) Zero-Regex Sanitizer & Non-BMP Emoji Safety", () => {
  it("completes 10,000-char adversarial inputs in linear time and truncates cleanly", () => {
    const runCase = (
      testCase: AdversarialAssistantLabelCase,
    ): AdversarialAssistantLabelResult => ({
      outA: sanitizeAssistantDisplayLabel(
        testCase.inputA,
        "Assistant Task",
        48,
      ),
      outB: sanitizeAssistantDisplayLabel(
        testCase.inputB,
        "Assistant Task",
        48,
      ),
    });

    // Warm up V8 JIT with a distinct pair of inputs so cold compilation does
    // not flake on 4-vCPU runners while per-input caching cannot hide slowness.
    const warmup = buildAdversarialAssistantLabelCase(
      "w",
      "analyst",
      "Analyst",
      5000,
    );
    assertAdversarialAssistantLabelResult(runCase(warmup), warmup);

    const measuredCases = [
      buildAdversarialAssistantLabelCase("a", "researcher", "Researcher", 5001),
      buildAdversarialAssistantLabelCase("b", "planner", "Planner", 5002),
      buildAdversarialAssistantLabelCase("c", "reviewer", "Reviewer", 5003),
    ];
    const medianMs = measureWarmedMedianMs(
      measuredCases,
      runCase,
      assertAdversarialAssistantLabelResult,
    );

    // Median of 3 distinct validated runs filters a single GC/scheduler spike
    // while keeping a strict 50 ms ceiling against O(n^2) or ReDoS regressions.
    expect(medianMs).toBeLessThan(50);
  });

  it("preserves non-BMP emoji and strips lone UTF-16 surrogates without producing replacement chars", () => {
    const multiEmoji = "\u{1F680}\u{1F4CC}\u2705\u{1F6E1}\uFE0F Assistant";
    const emojiNoSpace = "\u{1F680}Research";
    const loneSurrogate = "\uD83Dtest";

    expect(extractSafeAvatarInitial(multiEmoji)).toBe("\u{1F680}");
    expect(extractSafeAvatarInitial(emojiNoSpace)).toBe("\u{1F680}");
    expect(extractSafeAvatarInitial(loneSurrogate)).toBe("T");
    expect(extractSafeAvatarInitial("   \u200b\u0007\uD83D  ")).toBe("A");

    const sanitizedMulti = sanitizeAssistantDisplayLabel(
      multiEmoji,
      "Fallback",
    );
    const sanitizedNoSpace = sanitizeAssistantDisplayLabel(
      emojiNoSpace,
      "Fallback",
    );
    const sanitizedLone = sanitizeAssistantDisplayLabel(
      loneSurrogate,
      "Fallback",
    );

    expect(sanitizedMulti).toBe(multiEmoji);
    expect(sanitizedNoSpace).toBe(emojiNoSpace);
    expect(sanitizedLone).toBe("Test");

    for (const value of [
      extractSafeAvatarInitial(multiEmoji),
      extractSafeAvatarInitial(emojiNoSpace),
      extractSafeAvatarInitial(loneSurrogate),
      sanitizedMulti,
      sanitizedNoSpace,
      sanitizedLone,
    ]) {
      expect(hasLoneSurrogate(value)).toBe(false);
      expect(value).not.toContain("\uFFFD");
    }
  });
});
