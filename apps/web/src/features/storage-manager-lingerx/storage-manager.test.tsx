// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { LibraryDocumentsHeader } from "@/features/library/library-documents-header";
import { SystemMonitorPage } from "@/features/system-monitor/system-monitor-page";
import { TeamHubTransportError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhStorageShard from "@/i18n/locales/lingerx/storage-manager.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  computeStorageOverviewMetrics,
  type DesktopStorageCleanupResult,
  type DesktopStorageSummary,
  type WebDesktopStorageManagerApi,
} from "./storage-manager-client";
import {
  desktopStorageSummaryQueryKey,
  StorageManagerTab,
  tenantStorageSummaryQueryKey,
} from "./storage-manager-tab";

const TENANT_ID = "tenant-northstar";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function makeTenantSummary(
  overrides: Partial<TeamHubTenantStorageSummary> = {},
): TeamHubTenantStorageSummary {
  return {
    active_documents_count: 3,
    active_logical_bytes: 95 * MB,
    active_unique_bytes: 85 * MB,
    owned: {
      documents_count: 1,
      logical_bytes: 50 * MB,
      unique_bytes: 50 * MB,
    },
    shared: {
      documents_count: 2,
      logical_bytes: 45 * MB,
      unique_bytes: 35 * MB,
    },
    trash_documents_count: 2,
    trash_reclaimable_bytes: 30 * MB,
    trash_logical_bytes: 35 * MB,
    trash_snapshot_token: "trash_snap_v1",
    top_large_documents: [
      {
        id: "doc-big-owned",
        title: "Product Roadmap Video.mp4",
        format: "mp4",
        representation_format: "mp4",
        size_bytes: 50 * MB,
        updated_at: "2026-12-20T10:00:00Z",
        owner: {
          id: "actor-alice",
          tenant_id: TENANT_ID,
          kind: "human",
          display_name: "Alice",
        },
        scope: "owned",
        capabilities: { delete: true, can_restore: true },
      },
      {
        id: "doc-helper-report",
        title: "Research Helper Digest.pdf",
        format: "pdf",
        representation_format: "pdf",
        size_bytes: 25 * MB,
        updated_at: "2026-12-20T09:00:00Z",
        owner: {
          id: "actor-helper",
          tenant_id: TENANT_ID,
          kind: "agent",
          display_name: "Research Helper",
        },
        scope: "shared",
        capabilities: { delete: true, can_restore: true },
      },
      {
        id: "doc-bob-shared",
        title: "Partner Deck.pdf",
        format: "pdf",
        representation_format: "pdf",
        size_bytes: 20 * MB,
        updated_at: "2026-12-19T08:00:00Z",
        owner: {
          id: "actor-bob",
          tenant_id: TENANT_ID,
          kind: "human",
          display_name: "Bob",
        },
        scope: "shared",
        capabilities: { delete: true, can_restore: false },
      },
      {
        id: "doc-readonly",
        title: "ReadOnly Archive.pdf",
        format: "pdf",
        representation_format: "pdf",
        size_bytes: 10 * MB,
        updated_at: "2026-12-18T08:00:00Z",
        owner: {
          id: "actor-bob",
          tenant_id: TENANT_ID,
          kind: "human",
          display_name: "Bob",
        },
        scope: "shared",
        capabilities: { delete: false, can_restore: false },
      },
    ],
    by_owner: [
      {
        owner: {
          id: "actor-alice",
          tenant_id: TENANT_ID,
          kind: "human",
          display_name: "Alice",
        },
        scope: "owned",
        documents_count: 1,
        logical_bytes: 50 * MB,
        unique_bytes: 50 * MB,
      },
      {
        owner: {
          id: "actor-helper",
          tenant_id: TENANT_ID,
          kind: "agent",
          display_name: "Research Helper",
        },
        scope: "shared",
        documents_count: 1,
        logical_bytes: 35 * MB,
        unique_bytes: 25 * MB,
      },
    ],
    database_size_bytes: 120 * MB,
    ...overrides,
  };
}

function makeDesktopSummary(
  overrides: Partial<DesktopStorageSummary> = {},
): DesktopStorageSummary {
  return {
    scannedAtMs: Date.UTC(2026, 11, 21, 14, 0, 0),
    instanceId: "inst-default1",
    scanGeneration: 1,
    cached: false,
    truncated: false,
    disk: {
      available: true,
      totalBytes: 512 * GB,
      freeBytes: 180 * GB,
      availableBytes: 175 * GB,
      usedBytes: 332 * GB,
    },
    totalLingerBytes: 4 * GB + 500 * MB,
    totalReclaimableBytes: 140 * MB,
    daemonStatus: "online",
    activeOperationsCount: 1,
    buckets: {
      libraryBytes: 600 * MB,
      assistantsBytes: 900 * MB,
      modelsBytes: 2 * GB + 400 * MB,
      databaseBackupsBytes: 300 * MB,
      logsPreviewsBytes: 300 * MB,
      reclaimableBytes: 140 * MB,
      userWorkspaceBytes: 150 * MB,
    },
    entries: [
      {
        key: "local_models",
        bucket: "models",
        source: "desktop",
        bytes: 2 * GB + 400 * MB,
        reclaimableBytes: 0,
        entryCount: 12,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/alice/.lingerx/runtime/localmodels",
        openFolderTarget: "localModels",
        protectedReason: "system_protected",
      },
      {
        key: "library_artifacts",
        bucket: "library",
        source: "desktop",
        bytes: 600 * MB,
        reclaimableBytes: 0,
        entryCount: 48,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/alice/.lingerx/instances/desktop/data/artifacts",
        protectedReason: "system_protected",
      },
      {
        key: "database_data",
        bucket: "database_backups",
        source: "desktop",
        bytes: 300 * MB,
        reclaimableBytes: 0,
        entryCount: 120,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/alice/.lingerx/instances/desktop/native/postgres-data",
        protectedReason: "system_protected",
      },
      {
        key: "preview_caches",
        bucket: "logs_previews",
        source: "desktop",
        bytes: 180 * MB,
        reclaimableBytes: 0,
        entryCount: 24,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/alice/Library/Application Support/LingerX/artifact-files",
        openFolderTarget: "previewCaches",
        protectedReason: "editable_local_copies",
      },
      {
        key: "logs_and_updates",
        bucket: "logs_previews",
        source: "desktop",
        bytes: 120 * MB,
        reclaimableBytes: 80 * MB,
        entryCount: 16,
        activeCount: 2,
        exists: true,
        truncated: false,
        path: "/Users/alice/Library/Application Support/LingerX/logs",
        openFolderTarget: "logs",
        cleanupCategory: "old_logs_and_updates",
      },
      {
        key: "runtime_homes",
        bucket: "assistants",
        source: "daemon",
        bytes: 500 * MB,
        reclaimableBytes: 40 * MB,
        entryCount: 210,
        activeCount: 1,
        exists: true,
        truncated: false,
        path: "/Users/alice/.lingerx/computer/state/runtime-homes",
        cleanupCategory: "runtime_homes_idle",
      },
      {
        key: "worktrees",
        bucket: "assistants",
        source: "daemon",
        bytes: 350 * MB,
        reclaimableBytes: 0,
        entryCount: 80,
        activeCount: 1,
        exists: true,
        truncated: false,
        path: "/Users/alice/.lingerx/computer/state/worktrees",
        protectedReason: "worktrees_excluded",
      },
      {
        key: "computer_tools",
        bucket: "assistants",
        source: "daemon",
        bytes: 50 * MB,
        reclaimableBytes: 20 * MB,
        entryCount: 14,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/alice/.lingerx/computer/state/computer-tools",
        cleanupCategory: "stale_tool_caches_v2",
      },
    ],
    daemonContexts: [
      {
        id: "codex/abcdef01",
        category: "runtime_homes",
        label: "codex · abcdef01",
        provider: "codex",
        bytes: 500 * MB,
        reclaimableBytes: 40 * MB,
        active: true,
        updatedAtMs: Date.UTC(2026, 11, 21, 13, 55, 0),
      },
    ],
    ...overrides,
  };
}

function renderStorageTab(options: {
  readonly desktopClient?: WebDesktopStorageManagerApi | null;
  readonly initialView?: "simple" | "expert";
  readonly configureServer?: (
    server: ReturnType<typeof createTestTeamHubRuntime>["server"],
  ) => void;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const testRuntime = createTestTeamHubRuntime();
  options.configureServer?.(testRuntime.server);

  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={testRuntime}>
        <MemoryRouter
          initialEntries={[`/t/${TENANT_ID}/settings/system?tab=storage`]}
        >
          <Routes>
            <Route
              element={
                <StorageManagerTab
                  desktopClient={options.desktopClient}
                  initialView={options.initialView}
                  tenantId={TENANT_ID}
                />
              }
              path="/t/:tenantId/settings/system"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { ...view, queryClient, server: testRuntime.server };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  clearToasts();
});

describe("StorageManagerTab", () => {
  it("computes mutually exclusive physical buckets without double-counting logical Trash (P1-5)", () => {
    const desktop = makeDesktopSummary();
    const tenant = makeTenantSummary({ trash_reclaimable_bytes: 30 * MB });
    const metrics = computeStorageOverviewMetrics(desktop, tenant);

    expect(metrics.isPhysical).toBe(true);
    // Exact sum of the 5 physical buckets (4.5 GB), NEVER + 30 MB Trash!
    const expectedPhysical =
      desktop.buckets.libraryBytes +
      desktop.buckets.assistantsBytes +
      desktop.buckets.modelsBytes +
      desktop.buckets.databaseBackupsBytes +
      desktop.buckets.logsPreviewsBytes;
    expect(metrics.totalFootprintBytes).toBe(expectedPhysical);
    expect(metrics.barSegments.reduce((s, seg) => s + seg.bytes, 0)).toBe(
      expectedPhysical,
    );
    expect(metrics.barSegments.every((seg) => seg.id !== "reclaimable")).toBe(
      true,
    );
    // Reclaimable callout combines local reclaimable + Trash separately.
    expect(metrics.reclaimableBytes).toBe(140 * MB + 30 * MB);
    expect(metrics.standaloneDatabaseBytes).toBeNull();
  });

  it("does NOT add database_size_bytes into Pure Web logical total or bar (P1-6)", () => {
    const tenant = makeTenantSummary({
      active_unique_bytes: 85 * MB,
      trash_reclaimable_bytes: 30 * MB,
      database_size_bytes: 120 * MB,
    });
    const metrics = computeStorageOverviewMetrics(undefined, tenant);
    expect(metrics.isPhysical).toBe(false);
    // Strictly 85 MB + 30 MB = 115 MB, NEVER + 120 MB database_size_bytes!
    expect(metrics.totalFootprintBytes).toBe(115 * MB);
    expect(metrics.barSegments.reduce((sum, seg) => sum + seg.bytes, 0)).toBe(
      115 * MB,
    );
    expect(metrics.barSegments.some((seg) => seg.id === "database")).toBe(
      false,
    );
    expect(metrics.standaloneDatabaseBytes).toBe(120 * MB);
  });

  it("excludes editable artifact-files/folders from cleanup (P0-1), executes safe cleanup with itemized receipt, and refreshes Desktop after Trash purge", async () => {
    let summaryData = makeTenantSummary();
    const afterDesktop = makeDesktopSummary({
      totalLingerBytes: 4 * GB + 390 * MB,
      totalReclaimableBytes: 60 * MB,
      buckets: {
        libraryBytes: 570 * MB,
        assistantsBytes: 900 * MB,
        modelsBytes: 2 * GB + 400 * MB,
        databaseBackupsBytes: 300 * MB,
        logsPreviewsBytes: 220 * MB,
        reclaimableBytes: 60 * MB,
        userWorkspaceBytes: 150 * MB,
      },
    });

    const getSummarySpy = vi
      .fn<WebDesktopStorageManagerApi["getSummary"]>()
      .mockResolvedValueOnce(makeDesktopSummary())
      .mockResolvedValue(afterDesktop);

    const cleanupSpy = vi.fn(
      async (): Promise<DesktopStorageCleanupResult> => ({
        beforeBytes: 4 * GB + 500 * MB,
        afterBytes: 4 * GB + 420 * MB,
        freedBytes: 80 * MB,
        incomplete: false,
        cleanedItems: 5,
        skippedItems: 3,
        skippedActiveItems: 2,
        errors: [],
        items: [
          {
            category: "old_logs_and_updates",
            status: "partial",
            beforeBytes: 120 * MB,
            afterBytes: 40 * MB,
            freedBytes: 80 * MB,
            cleanedItems: 5,
            skippedItems: 3,
            skippedActiveItems: 2,
            errors: [],
          },
        ],
        daemonOfflineSkippedCategories: [],
        daemonOutcomeUnknownCategories: [],
        summary: afterDesktop,
      }),
    );
    const desktopApi: WebDesktopStorageManagerApi = {
      getSummary: getSummarySpy,
      cleanup: cleanupSpy,
      openFolder: vi.fn(async () => ({ ok: true, path: "/tmp" })),
    };

    const purgeSpy = vi.fn(({ body }: { body: unknown }) => {
      expect(body).toEqual({
        purge_all: true,
        expected_snapshot_token: "trash_snap_v1",
      });
      summaryData = makeTenantSummary({
        trash_documents_count: 0,
        trash_reclaimable_bytes: 0,
        trash_logical_bytes: 0,
        trash_snapshot_token: "trash_empty_v2",
      });
      return {
        purged_documents: 2,
        freed_bytes: 30 * MB,
        skipped_documents: 0,
      };
    });

    renderStorageTab({
      desktopClient: desktopApi,
      initialView: "simple",
      configureServer: (server) => {
        server.on(
          "GET",
          "/v0/tenants/{tenantId}/storage/summary",
          () => summaryData,
        );
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/library/trash/purge",
          purgeSpy,
        );
      },
    });

    await screen.findByTestId("storage-overview-header");
    expect(screen.getByTestId("storage-segmented-bar")).toBeTruthy();
    expect(screen.getByTestId("storage-logical-summary-strip")).toBeTruthy();
    expect(
      screen.getByTestId("storage-manage-models-link").getAttribute("href"),
    ).toBe(`/t/${TENANT_ID}/settings/models`);

    // P0-1: preview_caches MUST NOT be offered in One-Click Safe Cleanup!
    expect(
      screen.queryByTestId("storage-cleanup-checkbox-preview_caches"),
    ).toBeNull();

    // Select archived logs & empty Library Trash, then run cleanup.
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-old_logs_and_updates"),
    );
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));

    const proceed = await screen.findByTestId(
      "storage-confirm-cleanup-proceed",
    );
    fireEvent.click(proceed);

    await waitFor(() => {
      expect(cleanupSpy).toHaveBeenCalledWith({
        categories: ["old_logs_and_updates"],
      });
      expect(purgeSpy).toHaveBeenCalledTimes(1);
      // P1-5: Desktop physical scan is refreshed after Trash purge too!
      expect(getSummarySpy).toHaveBeenCalledWith({ forceRefresh: true });
    });

    const receipt = await screen.findByTestId("storage-cleanup-receipt");
    // Confirmed freed = 80 MB (local) + 30 MB (trash) = 110 MB!
    expect(
      within(receipt).getByTestId("storage-cleanup-receipt-delta").textContent,
    ).toContain("110 MB");
    expect(
      within(receipt).getByTestId("storage-cleanup-receipt-skipped")
        .textContent,
    ).toContain("2 active");
    // P1-4: Ordinary skipped item (3 - 2 = 1) and per-category breakdown rows are shown.
    expect(
      within(receipt).getByTestId("storage-cleanup-receipt-skipped-ordinary")
        .textContent,
    ).toContain("1");
    expect(
      within(receipt).getByTestId(
        "storage-cleanup-receipt-item-old_logs_and_updates",
      ),
    ).toBeTruthy();
    expect(
      within(receipt).getByTestId(
        "storage-cleanup-receipt-item-empty_library_trash",
      ),
    ).toBeTruthy();
  });

  it("freezes confirmation trash snapshot token and blocks silent deletion when Trash swaps A -> B while modal is open (P0-2)", async () => {
    let token = "trash_snap_A";
    const purgeSpy = vi.fn();

    const { queryClient } = renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary({
            // Same count (1) and same size (30 MB) — ONLY snapshot token swaps!
            trash_documents_count: 1,
            trash_reclaimable_bytes: 30 * MB,
            trash_snapshot_token: token,
          }),
        );
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/library/trash/purge",
          purgeSpy,
        );
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));

    const proceedBtn = await screen.findByTestId(
      "storage-confirm-cleanup-proceed",
    );
    expect(proceedBtn).not.toBeDisabled();

    // While confirmation modal is open, background refresh swaps Trash A -> B!
    token = "trash_snap_B";
    await queryClient.invalidateQueries({
      queryKey: tenantStorageSummaryQueryKey(TENANT_ID),
    });

    // Drift warning appears and confirm button is disabled — B can NEVER be silently purged!
    expect(
      await screen.findByTestId("storage-confirm-drift-warning"),
    ).toBeTruthy();
    expect(
      screen.getByTestId("storage-confirm-cleanup-proceed"),
    ).toBeDisabled();
    expect(purgeSpy).not.toHaveBeenCalled();
  });

  it("reports confirmed freed 0 B on 409 LIBRARY_TRASH_CHANGED even when another client emptied Trash concurrently (P1-3)", async () => {
    let calls = 0;
    const desktopApi: WebDesktopStorageManagerApi = {
      getSummary: vi.fn(async () => makeDesktopSummary()),
      cleanup: vi.fn(),
      openFolder: vi.fn(async () => ({ ok: true })),
    };

    renderStorageTab({
      desktopClient: desktopApi,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () => {
          calls += 1;
          // On post-cleanup refetch, another client already emptied Trash!
          return makeTenantSummary(
            calls === 1
              ? {
                  trash_documents_count: 1,
                  trash_reclaimable_bytes: 30 * MB,
                  trash_snapshot_token: "trash_snap_A",
                }
              : {
                  trash_documents_count: 0,
                  trash_reclaimable_bytes: 0,
                  trash_snapshot_token: "trash_empty",
                },
          );
        });
        server.on("POST", "/v0/tenants/{tenantId}/library/trash/purge", () =>
          teamHubErrorResponse(409, "LIBRARY_TRASH_CHANGED", "Trash changed"),
        );
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    const conflict = await screen.findByTestId(
      "storage-cleanup-receipt-conflict",
    );
    expect(conflict.textContent).toContain("Library Trash changed");
    // P1-3: Must report 0 B confirmed freed, NEVER 30 MB from the other client's delete!
    expect(
      screen.getByTestId("storage-cleanup-receipt-delta").textContent,
    ).toContain("Confirmed freed 0 B");
  });

  it("surfaces Daemon timeout (outcome_unknown), Trash HTTP 500 error details, and post-cleanup refresh failure (P1-4)", async () => {
    let tenantCalls = 0;
    const desktopApi: WebDesktopStorageManagerApi = {
      getSummary: vi.fn(async () => makeDesktopSummary()),
      cleanup: vi.fn(
        async (): Promise<DesktopStorageCleanupResult> => ({
          beforeBytes: 4 * GB + 500 * MB,
          afterBytes: 4 * GB + 500 * MB,
          freedBytes: 0,
          incomplete: false,
          cleanedItems: 0,
          skippedItems: 0,
          skippedActiveItems: 0,
          errors: ["Timed out talking to Local Computer Daemon"],
          items: [
            {
              category: "runtime_homes_idle",
              status: "outcome_unknown",
              beforeBytes: 0,
              afterBytes: 0,
              freedBytes: 0,
              cleanedItems: 0,
              skippedItems: 0,
              skippedActiveItems: 0,
              errors: ["Timed out talking to Local Computer Daemon"],
            },
          ],
          daemonOfflineSkippedCategories: [],
          daemonOutcomeUnknownCategories: ["runtime_homes_idle"],
          summary: makeDesktopSummary(),
        }),
      ),
      openFolder: vi.fn(async () => ({ ok: true })),
    };

    renderStorageTab({
      desktopClient: desktopApi,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () => {
          tenantCalls += 1;
          if (tenantCalls >= 2) {
            return teamHubErrorResponse(503, "UNAVAILABLE", "DB busy");
          }
          return makeTenantSummary();
        });
        server.on("POST", "/v0/tenants/{tenantId}/library/trash/purge", () =>
          teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "Object store backend write failed",
          ),
        );
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-runtime_homes_idle"),
    );
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    expect(
      await screen.findByTestId("storage-cleanup-receipt-unknown"),
    ).toBeTruthy();
    expect(
      screen
        .getByTestId("storage-cleanup-receipt-item-empty_library_trash")
        .getAttribute("data-status"),
    ).toBe("failed");
    expect(
      screen.getByTestId("storage-cleanup-receipt-error-empty_library_trash")
        .textContent,
    ).toContain("HTTP 500");
    expect(
      screen.getByTestId("storage-cleanup-receipt-error-empty_library_trash")
        .textContent,
    ).toContain("test-internal_error");
    expect(
      screen.getByTestId("storage-cleanup-receipt-refresh-failed"),
    ).toBeTruthy();
  });

  it("sends stale_tool_caches_v2 (never stale_worktrees_and_caches) and surfaces outdated Daemon notice (P0-1)", async () => {
    const cleanupSpy = vi.fn(
      async (): Promise<DesktopStorageCleanupResult> => ({
        beforeBytes: 4 * GB + 500 * MB,
        afterBytes: 4 * GB + 500 * MB,
        freedBytes: 0,
        incomplete: false,
        cleanedItems: 0,
        skippedItems: 1,
        skippedActiveItems: 0,
        errors: [],
        items: [
          {
            category: "stale_tool_caches_v2",
            status: "skipped",
            beforeBytes: 0,
            afterBytes: 0,
            freedBytes: 0,
            cleanedItems: 0,
            skippedItems: 1,
            skippedActiveItems: 0,
            errors: [],
          },
        ],
        daemonOfflineSkippedCategories: [],
        daemonOutcomeUnknownCategories: [],
        daemonOutdatedCategories: ["stale_tool_caches_v2"],
        summary: makeDesktopSummary(),
      }),
    );

    renderStorageTab({
      desktopClient: {
        getSummary: vi.fn(async () => makeDesktopSummary()),
        cleanup: cleanupSpy,
        openFolder: vi.fn(async () => ({ ok: true })),
      },
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-stale_tool_caches_v2"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    await waitFor(() => {
      expect(cleanupSpy).toHaveBeenCalledWith({
        categories: ["stale_tool_caches_v2"],
      });
    });
    expect(
      await screen.findByTestId("storage-cleanup-receipt-daemon-outdated"),
    ).toBeTruthy();
  });

  it("classifies IPC disconnect and Trash network drop as outcome_unknown (P1-4)", async () => {
    const desktopApi: WebDesktopStorageManagerApi = {
      getSummary: vi.fn(async () => makeDesktopSummary()),
      cleanup: vi.fn(async () => {
        throw new Error("IPC channel disconnected");
      }),
      openFolder: vi.fn(async () => ({ ok: true })),
    };

    renderStorageTab({
      desktopClient: desktopApi,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
        server.on("POST", "/v0/tenants/{tenantId}/library/trash/purge", () => {
          throw new TeamHubTransportError("Connection dropped mid-purge");
        });
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-old_logs_and_updates"),
    );
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    expect(
      await screen.findByTestId("storage-cleanup-receipt-local-unknown"),
    ).toBeTruthy();
    expect(
      screen.getByTestId("storage-cleanup-receipt-trash-unknown"),
    ).toBeTruthy();
    expect(
      screen
        .getByTestId("storage-cleanup-receipt-item-old_logs_and_updates")
        .getAttribute("data-status"),
    ).toBe("outcome_unknown");
    expect(
      screen
        .getByTestId("storage-cleanup-receipt-item-empty_library_trash")
        .getAttribute("data-status"),
    ).toBe("outcome_unknown");
  });

  it("classifies HTTP 200 truncated JSON or incomplete Trash purge receipt as outcome_unknown (P1-4)", async () => {
    // Case A: HTTP 200 with malformed/truncated JSON body.
    renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
        server.on(
          "POST",
          "/v0/tenants/{tenantId}/library/trash/purge",
          () =>
            new Response('{"purged_documents": 1', {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    expect(
      await screen.findByTestId("storage-cleanup-receipt-trash-unknown"),
    ).toBeTruthy();
    expect(
      screen
        .getByTestId("storage-cleanup-receipt-item-empty_library_trash")
        .getAttribute("data-status"),
    ).toBe("outcome_unknown");
    cleanup();

    // Case B: HTTP 200 JSON missing required freed_bytes / skipped_documents fields.
    renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
        server.on("POST", "/v0/tenants/{tenantId}/library/trash/purge", () => ({
          purged_documents: 1,
        }));
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    expect(
      await screen.findByTestId("storage-cleanup-receipt-trash-unknown"),
    ).toBeTruthy();
    expect(
      screen
        .getByTestId("storage-cleanup-receipt-item-empty_library_trash")
        .getAttribute("data-status"),
    ).toBe("outcome_unknown");
    cleanup();

    // Case C (P1-2): HTTP 200 whose ReadableStream / response.json() throws a
    // plain Error("stream interrupted") MUST still classify as outcome_unknown!
    renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
        server.on("POST", "/v0/tenants/{tenantId}/library/trash/purge", () => {
          const brokenStream = new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new Error("stream interrupted"));
            },
          });
          return new Response(brokenStream, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        });
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    expect(
      await screen.findByTestId("storage-cleanup-receipt-trash-unknown"),
    ).toBeTruthy();
    expect(
      screen
        .getByTestId("storage-cleanup-receipt-item-empty_library_trash")
        .getAttribute("data-status"),
    ).toBe("outcome_unknown");
  });

  it("permanently invalidates non-owner large-file confirm modal on first drift even if dropped doc re-enters Top 20 (P1-7)", async () => {
    let phase = 1;
    const batchTrashSpy = vi.fn();
    const fullSummary = makeTenantSummary();
    const droppedSummary = makeTenantSummary({
      top_large_documents: fullSummary.top_large_documents.filter(
        (doc) => doc.id !== "doc-helper-report",
      ),
    });

    const { queryClient } = renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          phase === 2 ? droppedSummary : fullSummary,
        );
        server.on("POST", "/v0/documents/batch-trash", batchTrashSpy);
      },
    });

    await screen.findByTestId("storage-overview-header");
    fireEvent.click(screen.getByTestId("storage-subtab-large-files"));
    await screen.findByTestId("storage-large-files-panel");

    // Mix-select doc-helper-report + non-owner doc-bob-shared, then open confirmation modal.
    fireEvent.click(
      screen.getByTestId("storage-large-file-checkbox-doc-helper-report"),
    );
    fireEvent.click(
      screen.getByTestId("storage-large-file-checkbox-doc-bob-shared"),
    );
    fireEvent.click(screen.getByTestId("storage-batch-trash-button"));

    const confirmBtn = await screen.findByTestId(
      "storage-non-owner-trash-confirm",
    );
    expect(confirmBtn).not.toBeDisabled();

    // Refresh #1: doc-helper-report drops out of Top 20 -> modal latches invalidated!
    phase = 2;
    await queryClient.invalidateQueries({
      queryKey: tenantStorageSummaryQueryKey(TENANT_ID),
    });
    expect(
      await screen.findByTestId("storage-large-files-confirm-drift"),
    ).toBeTruthy();
    expect(
      screen.getByTestId("storage-non-owner-trash-confirm"),
    ).toBeDisabled();

    // Refresh #2: doc-helper-report returns to Top 20 -> modal MUST STAY permanently invalidated!
    phase = 3;
    await queryClient.invalidateQueries({
      queryKey: tenantStorageSummaryQueryKey(TENANT_ID),
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("storage-large-file-checkbox-doc-helper-report"),
      ).not.toBeChecked();
    });
    expect(
      screen.getByTestId("storage-large-files-confirm-drift"),
    ).toBeTruthy();
    expect(
      screen.getByTestId("storage-non-owner-trash-confirm"),
    ).toBeDisabled();
    expect(batchTrashSpy).not.toHaveBeenCalled();
  });

  it("shows stale refresh error banner when cached summary exists and shows loading subtitle while Desktop summary is pending (P2-2)", async () => {
    let failRefresh = false;
    let resolvePendingDesktop!: (val: DesktopStorageSummary) => void;
    const pendingDesktopPromise = new Promise<DesktopStorageSummary>(
      (resolve) => {
        resolvePendingDesktop = resolve;
      },
    );

    const { queryClient } = renderStorageTab({
      desktopClient: {
        getSummary: vi.fn(() => pendingDesktopPromise),
        cleanup: vi.fn(),
        openFolder: vi.fn(async () => ({ ok: true })),
      },
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () => {
          if (failRefresh) {
            return teamHubErrorResponse(503, "UNAVAILABLE", "Refresh failed");
          }
          return makeTenantSummary({
            trash_documents_count: 0,
            trash_reclaimable_bytes: 0,
          });
        });
      },
    });

    // Tenant loaded (0 trash) while Desktop scan is still pending -> MUST show loading subtitle, NOT "Everything looks tidy"!
    expect(
      await screen.findByTestId("storage-cleanup-loading-subtitle"),
    ).toBeTruthy();

    resolvePendingDesktop(makeDesktopSummary());
    await waitFor(() => {
      expect(
        screen.queryByTestId("storage-cleanup-loading-subtitle"),
      ).toBeNull();
    });

    // Now fail a subsequent tenant refresh while cached tenantSummary exists -> error banner MUST appear!
    failRefresh = true;
    await queryClient.refetchQueries({
      queryKey: tenantStorageSummaryQueryKey(TENANT_ID),
    });
    expect(
      await screen.findByTestId("storage-tenant-error-banner"),
    ).toBeTruthy();
  });

  it("ignores late pre-cleanup getSummary responses and does not cache truncated scans for 30s (P2-1, P2-3)", async () => {
    let releaseLateRefresh!: (val: DesktopStorageSummary) => void;
    let summaryCall = 0;
    const preCleanupSummary = makeDesktopSummary({
      scanGeneration: 1,
      totalLingerBytes: 4 * GB + 500 * MB,
      truncated: true,
    });
    const postCleanupSummary = makeDesktopSummary({
      scanGeneration: 2,
      totalLingerBytes: 3 * GB,
      truncated: false,
      buckets: {
        libraryBytes: 512 * MB,
        assistantsBytes: 512 * MB,
        modelsBytes: 1 * GB + 512 * MB,
        databaseBackupsBytes: 256 * MB,
        logsPreviewsBytes: 256 * MB,
        reclaimableBytes: 0,
        userWorkspaceBytes: 150 * MB,
      },
    });

    const getSummarySpy = vi.fn(async () => {
      summaryCall += 1;
      if (summaryCall === 1) {
        return preCleanupSummary;
      }
      return await new Promise<DesktopStorageSummary>((resolve) => {
        releaseLateRefresh = resolve;
      });
    });

    const cleanupSpy = vi.fn(
      async (): Promise<DesktopStorageCleanupResult> => ({
        beforeBytes: 4 * GB + 500 * MB,
        afterBytes: 3 * GB,
        freedBytes: 80 * MB,
        incomplete: false,
        cleanedItems: 1,
        skippedItems: 0,
        skippedActiveItems: 0,
        errors: [],
        items: [
          {
            category: "old_logs_and_updates",
            status: "succeeded",
            beforeBytes: 80 * MB,
            afterBytes: 0,
            freedBytes: 80 * MB,
            cleanedItems: 1,
            skippedItems: 0,
            skippedActiveItems: 0,
            errors: [],
          },
        ],
        daemonOfflineSkippedCategories: [],
        daemonOutcomeUnknownCategories: [],
        daemonOutdatedCategories: [],
        summary: postCleanupSummary,
      }),
    );

    const { queryClient } = renderStorageTab({
      desktopClient: {
        getSummary: getSummarySpy,
        cleanup: cleanupSpy,
        openFolder: vi.fn(async () => ({ ok: true })),
      },
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
      },
    });

    // Initial scan is truncated -> partial scan notice shown AND query is immediately stale (staleTime: 0, NOT cached 30s!).
    expect(
      await screen.findByTestId("storage-partial-scan-notice"),
    ).toBeTruthy();
    await waitFor(() => {
      const desktopQueryEntry = queryClient
        .getQueryCache()
        .find({ queryKey: desktopStorageSummaryQueryKey(TENANT_ID) });
      expect(desktopQueryEntry?.isStale()).toBe(true);
    });

    // Start a manual refresh that hangs in flight (epoch 1)...
    fireEvent.click(screen.getByTestId("storage-refresh-button"));
    await waitFor(() => {
      expect(getSummarySpy).toHaveBeenCalledTimes(2);
    });

    // While that refresh is still in flight, run cleanup (epoch 2 -> sets postCleanupSummary = 3.00 GB).
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-old_logs_and_updates"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );
    await screen.findByTestId("storage-cleanup-receipt");
    expect(screen.getByTestId("storage-total-footprint").textContent).toBe(
      "3.00 GB",
    );

    // Now the late pre-cleanup response resolves with stale 4.5 GB -> MUST NOT overwrite 3.00 GB!
    releaseLateRefresh(preCleanupSummary);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.getByTestId("storage-total-footprint").textContent).toBe(
      "3.00 GB",
    );
  });

  it("refetches truncated Desktop summaries immediately across unmount/remount (P2-4) and rejects older scanGeneration from a higher-epoch manual refresh during cleanup (P2-5)", async () => {
    // 1. P2-4: Truncated summary in shared QueryClient cache stays stale across unmount/remount.
    const sharedQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const testRuntime = createTestTeamHubRuntime();
    testRuntime.server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
      makeTenantSummary(),
    );
    const getSummaryTrunc = vi
      .fn<WebDesktopStorageManagerApi["getSummary"]>()
      .mockResolvedValueOnce(
        makeDesktopSummary({ scanGeneration: 1, truncated: true }),
      )
      .mockResolvedValueOnce(
        makeDesktopSummary({ scanGeneration: 2, truncated: false }),
      );
    const desktopTruncApi: WebDesktopStorageManagerApi = {
      getSummary: getSummaryTrunc,
      cleanup: vi.fn(),
      openFolder: vi.fn(async () => ({ ok: true })),
    };

    const mountTree = () => (
      <QueryClientProvider client={sharedQueryClient}>
        <TeamHubRuntimeProvider runtime={testRuntime}>
          <MemoryRouter
            initialEntries={[`/t/${TENANT_ID}/settings/system?tab=storage`]}
          >
            <Routes>
              <Route
                element={
                  <StorageManagerTab
                    desktopClient={desktopTruncApi}
                    tenantId={TENANT_ID}
                  />
                }
                path="/t/:tenantId/settings/system"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const firstMount = render(mountTree());
    expect(
      await screen.findByTestId("storage-partial-scan-notice"),
    ).toBeTruthy();
    expect(getSummaryTrunc).toHaveBeenCalledTimes(1);
    firstMount.unmount();

    // Remount with the same QueryClient: truncated cached entry MUST trigger an immediate refetch!
    render(mountTree());
    await waitFor(() => {
      expect(getSummaryTrunc).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("storage-partial-scan-notice")).toBeNull();
    });
    cleanup();

    // 2. P2-5: Manual Refresh clicked DURING cleanup (bumping epoch higher than cleanup's epoch)
    //    resolves later with an older scanGeneration (1) for the same instanceId -> MUST NOT
    //    overwrite the post-cleanup scanGeneration (2) view!
    let resolveCleanup!: (res: DesktopStorageCleanupResult) => void;
    let resolveMidCleanupRefresh!: (res: DesktopStorageSummary) => void;
    let summaryCalls = 0;

    const gen1Summary = makeDesktopSummary({
      instanceId: "inst-same",
      scanGeneration: 1,
      totalLingerBytes: 4 * GB + 500 * MB,
    });
    const gen2Summary = makeDesktopSummary({
      instanceId: "inst-same",
      scanGeneration: 2,
      totalLingerBytes: 3 * GB,
      buckets: {
        libraryBytes: 512 * MB,
        assistantsBytes: 512 * MB,
        modelsBytes: 1 * GB + 512 * MB,
        databaseBackupsBytes: 256 * MB,
        logsPreviewsBytes: 256 * MB,
        reclaimableBytes: 0,
        userWorkspaceBytes: 150 * MB,
      },
    });

    const getSummaryP25 = vi.fn(async () => {
      summaryCalls += 1;
      if (summaryCalls === 1) return gen1Summary;
      return await new Promise<DesktopStorageSummary>((resolve) => {
        resolveMidCleanupRefresh = resolve;
      });
    });
    const cleanupP25 = vi.fn(
      () =>
        new Promise<DesktopStorageCleanupResult>((resolve) => {
          resolveCleanup = resolve;
        }),
    );

    renderStorageTab({
      desktopClient: {
        getSummary: getSummaryP25,
        cleanup: cleanupP25,
        openFolder: vi.fn(async () => ({ ok: true })),
      },
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
      },
    });

    await screen.findByTestId("storage-cleanup-panel");
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-old_logs_and_updates"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));
    fireEvent.click(
      await screen.findByTestId("storage-confirm-cleanup-proceed"),
    );

    await waitFor(() => {
      expect(cleanupP25).toHaveBeenCalledTimes(1);
    });

    // While cleanup is still in flight, click manual Refresh (bumps epoch HIGHER than cleanupEpoch!).
    fireEvent.click(screen.getByTestId("storage-refresh-button"));
    await waitFor(() => {
      expect(getSummaryP25).toHaveBeenCalledTimes(2);
    });

    // Cleanup completes first with scanGeneration: 2 (3.00 GB).
    resolveCleanup({
      beforeBytes: 4 * GB + 500 * MB,
      afterBytes: 3 * GB,
      freedBytes: 80 * MB,
      incomplete: false,
      cleanedItems: 1,
      skippedItems: 0,
      skippedActiveItems: 0,
      errors: [],
      items: [
        {
          category: "old_logs_and_updates",
          status: "succeeded",
          beforeBytes: 80 * MB,
          afterBytes: 0,
          freedBytes: 80 * MB,
          cleanedItems: 1,
          skippedItems: 0,
          skippedActiveItems: 0,
          errors: [],
        },
      ],
      daemonOfflineSkippedCategories: [],
      daemonOutcomeUnknownCategories: [],
      daemonOutdatedCategories: [],
      summary: gen2Summary,
    });

    await screen.findByTestId("storage-cleanup-receipt");
    expect(screen.getByTestId("storage-total-footprint").textContent).toBe(
      "3.00 GB",
    );

    // Now the higher-epoch manual refresh resolves with stale pre-cleanup scanGeneration: 1 ->
    // MUST be rejected so 3.00 GB stays intact!
    resolveMidCleanupRefresh(gen1Summary);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.getByTestId("storage-total-footprint").textContent).toBe(
      "3.00 GB",
    );
    cleanup();

    // 3. P2-4: Even across unmount/remount on the SAME QueryClient, an in-flight
    //    older G3 scan cannot overwrite a newer G4 already stored in shared cache!
    const sharedClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const rt = createTestTeamHubRuntime();
    rt.server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
      makeTenantSummary(),
    );
    let resolveLateG3!: (val: DesktopStorageSummary) => void;
    const g3Summary = makeDesktopSummary({
      instanceId: "inst-remount",
      scanGeneration: 3,
      totalLingerBytes: 4 * GB + 500 * MB,
    });
    const g4Summary = makeDesktopSummary({
      instanceId: "inst-remount",
      scanGeneration: 4,
      totalLingerBytes: 3 * GB,
      buckets: {
        libraryBytes: 512 * MB,
        assistantsBytes: 512 * MB,
        modelsBytes: 1 * GB + 512 * MB,
        databaseBackupsBytes: 256 * MB,
        logsPreviewsBytes: 256 * MB,
        reclaimableBytes: 0,
        userWorkspaceBytes: 150 * MB,
      },
    });
    let remountCalls = 0;
    const remountApi: WebDesktopStorageManagerApi = {
      getSummary: vi.fn(async () => {
        remountCalls += 1;
        if (remountCalls === 1) {
          return await new Promise<DesktopStorageSummary>((resolve) => {
            resolveLateG3 = resolve;
          });
        }
        return g4Summary;
      }),
      cleanup: vi.fn(),
      openFolder: vi.fn(async () => ({ ok: true })),
    };

    const renderRemount = () =>
      render(
        <QueryClientProvider client={sharedClient}>
          <TeamHubRuntimeProvider runtime={rt}>
            <MemoryRouter
              initialEntries={[`/t/${TENANT_ID}/settings/system?tab=storage`]}
            >
              <Routes>
                <Route
                  element={
                    <StorageManagerTab
                      desktopClient={remountApi}
                      tenantId={TENANT_ID}
                    />
                  }
                  path="/t/:tenantId/settings/system"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

    // First mount kicks off slow G3 scan, then unmounts (tab switch).
    const m1 = renderRemount();
    await waitFor(() => {
      expect(remountCalls).toBe(1);
    });
    m1.unmount();

    // Seed G4 into shared cache (simulating newer completion) and remount.
    sharedClient.setQueryData(
      desktopStorageSummaryQueryKey(TENANT_ID),
      g4Summary,
    );
    renderRemount();
    expect(
      (await screen.findByTestId("storage-total-footprint")).textContent,
    ).toBe("3.00 GB");

    // Late G3 resolves after remount -> shared cache MUST stay at G4 (3.00 GB)!
    resolveLateG3(g3Summary);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(screen.getByTestId("storage-total-footprint").textContent).toBe(
      "3.00 GB",
    );
    expect(
      sharedClient.getQueryData<DesktopStorageSummary>(
        desktopStorageSummaryQueryKey(TENANT_ID),
      )?.scanGeneration,
    ).toBe(4);
  });

  it("prunes stale large-file selections so re-appearing docs do not resurrect, and shows toast on batch-trash HTTP 500 (P1-6)", async () => {
    let phase = 1;
    let shouldFailTrash = false;
    const batchTrashSpy = vi.fn(({ body }: { body: unknown }) => {
      if (shouldFailTrash) {
        return teamHubErrorResponse(
          500,
          "INTERNAL_ERROR",
          "Batch trash server failure",
        );
      }
      const ids =
        body &&
        typeof body === "object" &&
        "document_ids" in body &&
        Array.isArray(body.document_ids)
          ? (body.document_ids as string[])
          : [];
      return { succeeded: ids, failed: [] };
    });

    const fullSummary = makeTenantSummary();
    const withoutHelperSummary = makeTenantSummary({
      top_large_documents: fullSummary.top_large_documents.filter(
        (doc) => doc.id !== "doc-helper-report",
      ),
    });

    const { queryClient } = renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          phase === 2 ? withoutHelperSummary : fullSummary,
        );
        server.on("POST", "/v0/documents/batch-trash", batchTrashSpy);
      },
    });

    await screen.findByTestId("storage-overview-header");
    fireEvent.click(screen.getByTestId("storage-subtab-large-files"));
    await screen.findByTestId("storage-large-files-panel");

    // Read-only document checkbox must be disabled.
    expect(
      screen.getByTestId("storage-large-file-checkbox-doc-readonly"),
    ).toBeDisabled();

    // Select doc-helper-report, then drop it from Top 20 on refresh #2, then bring it back on refresh #3.
    const helperCheckbox = screen.getByTestId(
      "storage-large-file-checkbox-doc-helper-report",
    );
    fireEvent.click(helperCheckbox);
    expect(helperCheckbox).toBeChecked();

    phase = 2;
    await queryClient.invalidateQueries({
      queryKey: tenantStorageSummaryQueryKey(TENANT_ID),
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("storage-large-file-checkbox-doc-helper-report"),
      ).toBeNull();
    });

    phase = 3;
    await queryClient.invalidateQueries({
      queryKey: tenantStorageSummaryQueryKey(TENANT_ID),
    });
    const reappearedCheckbox = await screen.findByTestId(
      "storage-large-file-checkbox-doc-helper-report",
    );
    // P1-6: Old selection MUST NOT resurrect!
    expect(reappearedCheckbox).not.toBeChecked();

    // Non-owner document (can_restore=false) requires confirmation modal; server 500 surfaces danger toast!
    shouldFailTrash = true;
    fireEvent.click(
      screen.getByTestId("storage-large-file-checkbox-doc-bob-shared"),
    );
    fireEvent.click(screen.getByTestId("storage-batch-trash-button"));
    expect(batchTrashSpy).not.toHaveBeenCalled();

    fireEvent.click(
      await screen.findByTestId("storage-non-owner-trash-confirm"),
    );

    await waitFor(() => {
      expect(batchTrashSpy).toHaveBeenCalledTimes(1);
      const toasts = getToastsSnapshot();
      expect(
        toasts.some(
          (item) =>
            item.tone === "danger" &&
            item.message.includes("Could not move files to Trash"),
        ),
      ).toBe(true);
    });
  });

  it("keeps stable desktop query key on Refresh (P2-1) and surfaces independent per-source errors without faking empty/online (P2-3)", async () => {
    // Case A: TeamHub fails while Desktop succeeds -> Desktop data stays visible,
    // tenant error banner appears, and Large Files shows error state (NOT "No active files yet").
    const getSummarySpy = vi.fn(async () => makeDesktopSummary());
    const { queryClient } = renderStorageTab({
      desktopClient: {
        getSummary: getSummarySpy,
        cleanup: vi.fn(),
        openFolder: vi.fn(async () => ({ ok: true })),
      },
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          teamHubErrorResponse(500, "INTERNAL_ERROR", "TeamHub unreachable"),
        );
      },
    });

    expect(
      await screen.findByTestId("storage-tenant-error-banner"),
    ).toBeTruthy();

    // Trigger Refresh -> stable query key (still 1 desktop cache entry) + forceRefresh: true!
    fireEvent.click(screen.getByTestId("storage-refresh-button"));
    await waitFor(() => {
      expect(getSummarySpy).toHaveBeenCalledWith({ forceRefresh: true });
    });
    expect(
      queryClient
        .getQueryCache()
        .findAll({ queryKey: desktopStorageSummaryQueryKey(TENANT_ID) }),
    ).toHaveLength(1);

    fireEvent.click(screen.getByTestId("storage-subtab-large-files"));
    expect(await screen.findByTestId("storage-large-files-error")).toBeTruthy();
    expect(screen.queryByText("No active files yet")).toBeNull();
    cleanup();

    // Case B: Desktop fails while TeamHub succeeds -> status is "error" (NOT "online"),
    // desktop error banner appears, and Local Folders shows error state.
    renderStorageTab({
      desktopClient: {
        getSummary: vi.fn(async () => {
          throw new Error("IPC failed");
        }),
        cleanup: vi.fn(),
        openFolder: vi.fn(async () => ({ ok: true })),
      },
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
      },
    });

    expect(
      await screen.findByTestId("storage-desktop-error-banner"),
    ).toBeTruthy();
    expect(
      screen.getByTestId("storage-daemon-status").getAttribute("data-status"),
    ).toBe("error");
    fireEvent.click(screen.getByTestId("storage-subtab-local"));
    expect(
      await screen.findByTestId("storage-local-details-error"),
    ).toBeTruthy();
  });

  it("degrades cleanly in pure Web mode without Desktop IPC", async () => {
    renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
      },
    });

    await screen.findByTestId("storage-web-mode-badge");
    expect(screen.getByTestId("storage-web-mode-notice")).toBeTruthy();
    // P1-6: Pure Web shows standalone database reference note without adding 120 MB to 115 MB total!
    expect(screen.getByTestId("storage-total-footprint").textContent).toBe(
      "115 MB",
    );
    expect(
      screen.getByTestId("storage-web-standalone-database").textContent,
    ).toContain("120 MB");
    expect(
      screen.getByTestId("storage-cleanup-checkbox-old_logs_and_updates"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    ).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("storage-subtab-local"));
    expect(screen.getByTestId("storage-local-details-web-empty")).toBeTruthy();
  });

  it("degrades gracefully when Local Daemon is offline while keeping desktop log and Trash cleanup enabled", async () => {
    const desktopApi: WebDesktopStorageManagerApi = {
      getSummary: vi.fn(async () =>
        makeDesktopSummary({
          daemonStatus: "offline",
          daemonError: "daemon.sock unavailable",
        }),
      ),
      cleanup: vi.fn(),
      openFolder: vi.fn(async () => ({ ok: true })),
    };

    renderStorageTab({
      desktopClient: desktopApi,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
      },
    });

    await screen.findByTestId("storage-daemon-offline-notice");
    expect(
      screen.getByTestId("storage-cleanup-checkbox-runtime_homes_idle"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("storage-cleanup-checkbox-old_logs_and_updates"),
    ).not.toBeDisabled();
    expect(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    ).not.toBeDisabled();
  });

  it("exposes zero developer jargon in Simple mode (EN + zh-CN) and unlocks paths + openFolder in Expert mode", async () => {
    const openFolderSpy = vi.fn(async () => ({
      ok: true,
      path: "/Users/alice/.lingerx/runtime/localmodels",
    }));
    const desktopApi: WebDesktopStorageManagerApi = {
      getSummary: vi.fn(async () => makeDesktopSummary()),
      cleanup: vi.fn(),
      openFolder: openFolderSpy,
    };

    const FORBIDDEN_JARGON =
      /\b(git|worktree|worktrees|postgres|postgresql|sqlite|daemon|placement|runtime-homes|operation-tmp)\b/i;

    const { container } = renderStorageTab({
      desktopClient: desktopApi,
      initialView: "simple",
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
      },
    });

    await screen.findByTestId("storage-overview-header");
    expect(container.textContent).not.toMatch(FORBIDDEN_JARGON);

    // Check Local Folders tab in Simple mode: still zero jargon, zero raw paths, editable copies protected.
    fireEvent.click(screen.getByTestId("storage-subtab-local"));
    await screen.findByTestId("storage-local-details-panel");
    expect(container.textContent).not.toMatch(FORBIDDEN_JARGON);
    expect(screen.queryByTestId("storage-local-path-local_models")).toBeNull();
    expect(
      screen.getByTestId("storage-local-entry-preview_caches").textContent,
    ).toContain("Protected");

    // Switch to zh-CN and re-verify zero jargon in Simple mode.
    await setLanguage("zh-CN");
    await waitFor(() => {
      expect(
        screen.getByTestId("storage-overview-header").textContent,
      ).toContain(zhStorageShard.storageManager.heading);
    });
    expect(container.textContent).not.toMatch(FORBIDDEN_JARGON);

    // Switch to Expert mode: raw path and allowlisted Open Folder button appear.
    fireEvent.click(screen.getByTestId("storage-mode-expert"));
    expect(
      await screen.findByTestId("storage-local-path-local_models"),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("storage-open-folder-localModels"));
    await waitFor(() => {
      expect(openFolderSpy).toHaveBeenCalledWith({ target: "localModels" });
    });
  });

  it("mounts as the 5th tab in SystemMonitorPage and links cleanly from wrapping LibraryDocumentsHeader (P2-4)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const testRuntime = createTestTeamHubRuntime();
    testRuntime.server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
      makeTenantSummary(),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={testRuntime}>
          <MemoryRouter
            initialEntries={[`/t/${TENANT_ID}/settings/system?tab=storage`]}
          >
            <Routes>
              <Route
                element={<SystemMonitorPage />}
                path="/t/:tenantId/settings/system"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("storage-manager-root");
    cleanup();

    render(
      <MemoryRouter initialEntries={[`/t/${TENANT_ID}/library`]}>
        <Routes>
          <Route
            element={
              <LibraryDocumentsHeader
                createBusy={false}
                importRef={{ current: null }}
                onCreateDocument={() => {}}
                onImport={() => {}}
                onImportPick={() => {}}
                onNewFolder={() => {}}
                onOpenTrash={() => {}}
                onUploadFolder={() => {}}
                trashCount={99}
              />
            }
            path="/t/:tenantId/library"
          />
          <Route
            element={<div data-testid="reached-storage-route">ok</div>}
            path="/t/:tenantId/settings/system"
          />
        </Routes>
      </MemoryRouter>,
    );

    const storageButton = screen.getByTestId("library-storage-button");
    // P2-4: Action wrapper allows narrow-screen wrapping.
    expect(storageButton.parentElement?.className).toContain("flex-wrap");
    fireEvent.click(storageButton);
    expect(await screen.findByTestId("reached-storage-route")).toBeTruthy();
  });
});
