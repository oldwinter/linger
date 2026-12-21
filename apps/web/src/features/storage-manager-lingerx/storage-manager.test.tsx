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

import { LibraryDocumentsHeader } from "@/features/library/library-documents-header";
import { SystemMonitorPage } from "@/features/system-monitor/system-monitor-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantStorageSummary } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhStorageShard from "@/i18n/locales/lingerx/storage-manager.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type {
  DesktopStorageCleanupResult,
  DesktopStorageSummary,
  WebDesktopStorageManagerApi,
} from "./storage-manager-client";
import { StorageManagerTab } from "./storage-manager-tab";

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
    cached: false,
    disk: {
      available: true,
      totalBytes: 512 * GB,
      freeBytes: 180 * GB,
      availableBytes: 175 * GB,
      usedBytes: 332 * GB,
    },
    totalLingerBytes: 4 * GB + 500 * MB,
    totalReclaimableBytes: 320 * MB,
    daemonStatus: "online",
    activeOperationsCount: 1,
    buckets: {
      libraryBytes: 600 * MB,
      assistantsBytes: 900 * MB,
      modelsBytes: 2 * GB + 400 * MB,
      databaseBackupsBytes: 300 * MB,
      logsPreviewsBytes: 300 * MB,
      reclaimableBytes: 320 * MB,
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
      },
      {
        key: "preview_caches",
        bucket: "logs_previews",
        source: "desktop",
        bytes: 180 * MB,
        reclaimableBytes: 180 * MB,
        entryCount: 24,
        activeCount: 0,
        exists: true,
        truncated: false,
        path: "/Users/alice/Library/Application Support/LingerX/artifact-files",
        openFolderTarget: "previewCaches",
        cleanupCategory: "preview_caches",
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
        bytes: 400 * MB,
        reclaimableBytes: 20 * MB,
        entryCount: 80,
        activeCount: 1,
        exists: true,
        truncated: false,
        path: "/Users/alice/.lingerx/computer/state/worktrees",
        cleanupCategory: "stale_worktrees_and_caches",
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
});

describe("StorageManagerTab", () => {
  it("renders 6-bucket overview bar, Models shortcut, executes cleanup with before/after receipt and partial skip note", async () => {
    let summaryData = makeTenantSummary();
    const afterDesktop = makeDesktopSummary({
      totalLingerBytes: 4 * GB + 320 * MB,
      totalReclaimableBytes: 140 * MB,
      buckets: {
        libraryBytes: 600 * MB,
        assistantsBytes: 900 * MB,
        modelsBytes: 2 * GB + 400 * MB,
        databaseBackupsBytes: 300 * MB,
        logsPreviewsBytes: 120 * MB,
        reclaimableBytes: 140 * MB,
        userWorkspaceBytes: 150 * MB,
      },
      entries: makeDesktopSummary().entries.map((entry) =>
        entry.key === "preview_caches"
          ? { ...entry, bytes: 0, reclaimableBytes: 0, entryCount: 0 }
          : entry,
      ),
    });

    const cleanupSpy = vi.fn(
      async (): Promise<DesktopStorageCleanupResult> => ({
        beforeBytes: 4 * GB + 500 * MB,
        afterBytes: 4 * GB + 320 * MB,
        freedBytes: 180 * MB,
        cleanedItems: 24,
        skippedItems: 1,
        skippedActiveItems: 1,
        errors: [],
        items: [],
        daemonOfflineSkippedCategories: [],
        summary: afterDesktop,
      }),
    );
    const openFolderSpy = vi.fn(async () => ({ ok: true, path: "/tmp" }));
    const desktopApi: WebDesktopStorageManagerApi = {
      getSummary: vi.fn(async () => makeDesktopSummary()),
      cleanup: cleanupSpy,
      openFolder: openFolderSpy,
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
    expect(
      screen.getByTestId("storage-manage-models-link").getAttribute("href"),
    ).toBe(`/t/${TENANT_ID}/settings/models`);

    // Select preview caches and empty Library Trash, then run cleanup.
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-preview_caches"),
    );
    fireEvent.click(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    );
    fireEvent.click(screen.getByTestId("storage-run-cleanup-button"));

    // Confirm modal opens and proceeds.
    const proceed = await screen.findByTestId(
      "storage-confirm-cleanup-proceed",
    );
    fireEvent.click(proceed);

    await waitFor(() => {
      expect(cleanupSpy).toHaveBeenCalledWith({
        categories: ["preview_caches"],
      });
      expect(purgeSpy).toHaveBeenCalledTimes(1);
    });

    const receipt = await screen.findByTestId("storage-cleanup-receipt");
    expect(
      within(receipt).getByTestId("storage-cleanup-receipt-delta").textContent,
    ).toMatch(/Before .* → After .* · Freed/);
    expect(
      within(receipt).getByTestId("storage-cleanup-receipt-skipped")
        .textContent,
    ).toContain("1 active");
  });

  it("handles 409 LIBRARY_TRASH_CHANGED conflict honestly and refreshes summary", async () => {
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
          return makeTenantSummary({
            trash_snapshot_token: calls === 1 ? "trash_old" : "trash_new",
          });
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
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("supports batch trashing large files with non-owner can_restore confirmation guardrail", async () => {
    const batchTrashSpy = vi.fn(({ body }: { body: unknown }) => {
      const ids =
        body &&
        typeof body === "object" &&
        "document_ids" in body &&
        Array.isArray(body.document_ids)
          ? (body.document_ids as string[])
          : [];
      return {
        succeeded: ids,
        failed: [],
      };
    });

    renderStorageTab({
      desktopClient: null,
      configureServer: (server) => {
        server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () =>
          makeTenantSummary(),
        );
        server.on("POST", "/v0/documents/batch-trash", batchTrashSpy);
      },
    });

    await screen.findByTestId("storage-overview-header");
    fireEvent.click(screen.getByTestId("storage-subtab-large-files"));
    await screen.findByTestId("storage-large-files-panel");

    // Read-only document checkbox must be disabled.
    const readonlyCheckbox = screen.getByTestId(
      "storage-large-file-checkbox-doc-readonly",
    );
    expect(readonlyCheckbox).toBeDisabled();

    // Select a non-owner document (can_restore=false) -> confirmation dialog required.
    fireEvent.click(
      screen.getByTestId("storage-large-file-checkbox-doc-bob-shared"),
    );
    fireEvent.click(screen.getByTestId("storage-batch-trash-button"));
    expect(batchTrashSpy).not.toHaveBeenCalled();

    const confirmNonOwner = await screen.findByTestId(
      "storage-non-owner-trash-confirm",
    );
    fireEvent.click(confirmNonOwner);

    await waitFor(() => {
      expect(batchTrashSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("storage-by-owner-section")).toBeTruthy();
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
    expect(
      screen.getByTestId("storage-cleanup-checkbox-preview_caches"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("storage-cleanup-checkbox-empty_library_trash"),
    ).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("storage-subtab-local"));
    expect(screen.getByTestId("storage-local-details-web-empty")).toBeTruthy();
  });

  it("degrades gracefully when Local Daemon is offline while keeping desktop cache and Trash cleanup enabled", async () => {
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
      screen.getByTestId("storage-cleanup-checkbox-preview_caches"),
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

    // Check Local Folders tab in Simple mode: still zero jargon and zero raw paths.
    fireEvent.click(screen.getByTestId("storage-subtab-local"));
    await screen.findByTestId("storage-local-details-panel");
    expect(container.textContent).not.toMatch(FORBIDDEN_JARGON);
    expect(screen.queryByTestId("storage-local-path-local_models")).toBeNull();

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

  it("mounts as the 5th tab in SystemMonitorPage and links cleanly from LibraryDocumentsHeader", async () => {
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
                trashCount={2}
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
    fireEvent.click(storageButton);
    expect(await screen.findByTestId("reached-storage-route")).toBeTruthy();
  });
});
