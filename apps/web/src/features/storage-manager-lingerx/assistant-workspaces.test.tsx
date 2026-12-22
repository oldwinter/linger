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
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { EditAgentRuntimeDialog } from "@/features/rooms/members/edit-agent-runtime-dialog";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhStorageShard from "@/i18n/locales/lingerx/storage-manager.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AssistantFileLocationRow } from "./assistant-file-location-row";
import {
  assistantWorkspacesQueryKey,
  type DesktopAssistantWorkspacesSummary,
  type DesktopStorageSummary,
  type WebDesktopAssistantWorkspacesApi,
  type WebDesktopStorageManagerApi,
} from "./storage-manager-client";
import { StorageManagerTab } from "./storage-manager-tab";

const TENANT_ID = "tenant-northstar";
const MB = 1024 * 1024;
const GB = 1024 * MB;

function makeDesktopStorageSummary(): DesktopStorageSummary {
  return {
    scannedAtMs: Date.now(),
    instanceId: "inst-aw-test",
    scanGeneration: 1,
    cached: false,
    truncated: false,
    disk: {
      available: true,
      totalBytes: 512 * GB,
      freeBytes: 200 * GB,
      availableBytes: 195 * GB,
      usedBytes: 312 * GB,
    },
    totalLingerBytes: 2 * GB,
    totalReclaimableBytes: 50 * MB,
    daemonStatus: "online",
    activeOperationsCount: 0,
    buckets: {
      libraryBytes: 500 * MB,
      assistantsBytes: 400 * MB,
      modelsBytes: 1 * GB,
      databaseBackupsBytes: 100 * MB,
      logsPreviewsBytes: 50 * MB,
      reclaimableBytes: 50 * MB,
      userWorkspaceBytes: 100 * MB,
    },
    entries: [],
    daemonContexts: [],
  };
}

function makeAssistantWorkspacesSummary(
  overrides: Partial<DesktopAssistantWorkspacesSummary> = {},
): DesktopAssistantWorkspacesSummary {
  return {
    scannedAtMs: Date.now(),
    instanceId: "inst-aw-test",
    configRevision: 4,
    hasPendingSync: false,
    daemonStatus: "online",
    defaultRoot: "/Users/alice/LingerX/Assistants",
    effectiveDefaultRoot: "/Users/alice/LingerX/Assistants",
    isCustomDefaultRoot: false,
    incomplete: false,
    assistants: [
      {
        agentId: "actor-codex",
        displayName: "Codex",
        folderName: "Codex",
        effectivePath: "/Users/alice/LingerX/Assistants/Codex",
        isCustomOverride: false,
        exists: true,
        bytes: 42 * MB,
        entryCount: 12,
        incomplete: false,
        activeTask: false,
        legacy: {
          hasLegacyOutputs: true,
          bytes: 18 * MB,
          fileCount: 5,
          incomplete: false,
          legacyPath:
            "/Users/alice/Library/Application Support/LingerX/computer/state/context-views/abc123/workspace/playground",
        },
      },
      {
        agentId: "actor-delegate",
        displayName: "Jenny's Delegate",
        folderName: "Delegate",
        effectivePath: "/Users/alice/Documents/DelegateCustom",
        isCustomOverride: true,
        customPath: "/Users/alice/Documents/DelegateCustom",
        exists: true,
        bytes: 12 * MB,
        entryCount: 4,
        incomplete: false,
        activeTask: true,
        legacy: {
          hasLegacyOutputs: true,
          bytes: 6 * MB,
          fileCount: 2,
          incomplete: false,
          legacyPath:
            "/Users/alice/Library/Application Support/LingerX/computer/state/context-views/def456/workspace/playground",
        },
      },
    ],
    ...overrides,
  };
}

function makeStorageClient(): WebDesktopStorageManagerApi {
  const ds = makeDesktopStorageSummary();
  return {
    getSummary: vi.fn(async () => ds),
    cleanup: vi.fn(async () => ({
      beforeBytes: ds.totalLingerBytes,
      afterBytes: ds.totalLingerBytes,
      freedBytes: 0,
      cleanedItems: 0,
      skippedItems: 0,
      skippedActiveItems: 0,
      errors: [],
      items: [],
      daemonOfflineSkippedCategories: [],
      summary: ds,
    })),
    openFolder: vi.fn(async () => ({ ok: true })),
  };
}

function makeAssistantWorkspacesClient(
  initialSummary = makeAssistantWorkspacesSummary(),
): WebDesktopAssistantWorkspacesApi {
  let current = initialSummary;
  return {
    getSummary: vi.fn(async () => current),
    pickAndSetDefaultRoot: vi.fn(async () => {
      current = {
        ...current,
        effectiveDefaultRoot: "/Users/alice/Documents/CustomAssistants",
        isCustomDefaultRoot: true,
      };
      return { ok: true, summary: current };
    }),
    resetDefaultRoot: vi.fn(async () => {
      current = {
        ...current,
        effectiveDefaultRoot: current.defaultRoot,
        isCustomDefaultRoot: false,
      };
      return { ok: true, summary: current };
    }),
    pickAndSetAssistantOverride: vi.fn(async ({ agentId }) => {
      current = {
        ...current,
        assistants: current.assistants.map((item) =>
          item.agentId === agentId
            ? {
                ...item,
                isCustomOverride: true,
                customPath: "/Users/alice/Documents/CustomOne",
                effectivePath: "/Users/alice/Documents/CustomOne",
              }
            : item,
        ),
      };
      return { ok: true, summary: current };
    }),
    clearAssistantOverride: vi.fn(async ({ agentId }) => {
      current = {
        ...current,
        assistants: current.assistants.map((item) =>
          item.agentId === agentId
            ? {
                ...item,
                isCustomOverride: false,
                customPath: undefined,
                effectivePath: `${current.effectiveDefaultRoot}/${item.folderName}`,
              }
            : item,
        ),
      };
      return { ok: true, summary: current };
    }),
    openFolder: vi.fn(async () => ({ ok: true })),
    migrateLegacyOutputs: vi.fn(async ({ agentId }) => {
      current = {
        ...current,
        assistants: current.assistants.map((item) =>
          item.agentId === agentId
            ? {
                ...item,
                legacy: {
                  ...item.legacy,
                  lastMigratedAtMs: Date.now(),
                  lastMigratedTo:
                    "/Users/alice/LingerX/Assistants/Codex/Migrated-20261222-030000",
                },
              }
            : item,
        ),
      };
      return {
        ok: true,
        destinationPath:
          "/Users/alice/LingerX/Assistants/Codex/Migrated-20261222-030000",
        copiedFiles: 5,
        copiedBytes: 18 * MB,
        skippedItems: 2,
        errors: [],
        summary: current,
      };
    }),
  };
}

function renderStorageTab(options: {
  readonly assistantClient?: WebDesktopAssistantWorkspacesApi | null;
  readonly desktopClient?: WebDesktopStorageManagerApi | null;
  readonly initialView?: "simple" | "expert";
  readonly queryClient?: QueryClient;
}) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () => ({
    active_documents_count: 1,
    active_logical_bytes: 10 * MB,
    active_unique_bytes: 10 * MB,
    owned: {
      documents_count: 1,
      logical_bytes: 10 * MB,
      unique_bytes: 10 * MB,
    },
    shared: { documents_count: 0, logical_bytes: 0, unique_bytes: 0 },
    trash_documents_count: 0,
    trash_reclaimable_bytes: 0,
    trash_logical_bytes: 0,
    trash_snapshot_token: "snap-1",
    top_large_documents: [],
    by_owner: [],
    database_size_bytes: 20 * MB,
  }));
  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <StorageManagerTab
            assistantWorkspacesClient={options.assistantClient}
            desktopClient={options.desktopClient}
            initialView={options.initialView ?? "simple"}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  clearToasts();
  resetLanguageForTest();
});

describe("StorageAssistantFoldersPanel (Phase 3)", () => {
  it("renders assistant folders tab in Simple mode with zero developer jargon and supports default root update/reset", async () => {
    const awClient = makeAssistantWorkspacesClient();
    renderStorageTab({
      assistantClient: awClient,
      desktopClient: makeStorageClient(),
      initialView: "simple",
    });

    const tab = await screen.findByTestId("storage-subtab-assistant-folders");
    fireEvent.click(tab);

    const panel = await screen.findByTestId("assistant-folders-panel");
    expect(screen.getByTestId("assistant-default-root-path")).toHaveTextContent(
      "~/LingerX/Assistants",
    );

    // Zero developer jargon in Simple mode copy.
    const visibleText = panel.textContent ?? "";
    expect(visibleText).not.toMatch(
      /\b(?:git|worktree|project|grant|daemon|context-views|cwd|symlink)\b/i,
    );

    // Change default root -> updates path & reveals Reset to default button.
    fireEvent.click(
      screen.getByRole("button", { name: "Change default location" }),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("assistant-default-root-path"),
      ).toHaveTextContent("~/Documents/CustomAssistants"),
    );

    // Reset default root restores ~/LingerX/Assistants.
    const resetBtn = within(
      screen.getByTestId("assistant-default-root-card"),
    ).getByRole("button", { name: "Reset to default" });
    expect(resetBtn).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(resetBtn);
    await waitFor(() =>
      expect(
        screen.getByTestId("assistant-default-root-path"),
      ).toHaveTextContent("~/LingerX/Assistants"),
    );
  });

  it("blocks migration while active, confirms and migrates idle assistant with receipt and open-folder action", async () => {
    const awClient = makeAssistantWorkspacesClient();
    renderStorageTab({
      assistantClient: awClient,
      desktopClient: makeStorageClient(),
      initialView: "simple",
    });

    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    await screen.findByTestId("assistant-folders-list");

    // Active assistant (actor-delegate) has migration disabled with clear busy hint.
    const activeMigrateBtn = screen.getByTestId(
      "assistant-migrate-btn-actor-delegate",
    );
    expect(activeMigrateBtn).toBeDisabled();
    expect(
      screen.getByText(/Wait for this assistant to finish its active task/i),
    ).toBeVisible();

    // Idle assistant (actor-codex) shows legacy badge and opens confirmation ModalDialog.
    expect(
      screen.getByTestId("assistant-legacy-badge-actor-codex"),
    ).toHaveTextContent("18 MB");
    const idleMigrateBtn = screen.getByTestId(
      "assistant-migrate-btn-actor-codex",
    );
    expect(idleMigrateBtn).toBeEnabled();
    fireEvent.click(idleMigrateBtn);

    const dialogBody = await screen.findByTestId(
      "assistant-migrate-confirm-dialog",
    );
    expect(dialogBody.className).toContain("px-5");
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    expect(cancelBtn).toHaveAttribute("data-voice-close", "true");

    fireEvent.click(screen.getByTestId("assistant-migrate-confirm-btn"));
    const receipt = await screen.findByTestId("assistant-migration-receipt");
    expect(receipt).toHaveTextContent("5 file(s)");
    expect(receipt).toHaveTextContent("18 MB");
    expect(awClient.migrateLegacyOutputs).toHaveBeenCalledWith({
      agentId: "actor-codex",
      displayName: "Codex",
      expectedConfigRevision: 4,
      expectedTargetPath: "/Users/alice/LingerX/Assistants/Codex",
    });

    fireEvent.click(
      within(receipt).getByRole("button", { name: "Open destination folder" }),
    );
    await waitFor(() =>
      expect(awClient.openFolder).toHaveBeenCalledWith({
        target: "assistant_migrated",
        agentId: "actor-codex",
        displayName: "Codex",
      }),
    );

    const dismissBtn = within(receipt).getByRole("button", { name: "Dismiss" });
    expect(dismissBtn).toHaveAttribute("data-voice-close", "true");
    fireEvent.click(dismissBtn);
    expect(screen.queryByTestId("assistant-migration-receipt")).toBeNull();
  });

  it("degrades gracefully in pure Web mode and when Daemon is offline", async () => {
    const { unmount } = renderStorageTab({
      assistantClient: null,
      desktopClient: null,
    });
    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    expect(
      await screen.findByTestId("assistant-folders-web-only"),
    ).toBeVisible();
    unmount();

    const offlineClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        daemonStatus: "offline",
        daemonError: "Local helper service is offline",
      }),
    );
    renderStorageTab({
      assistantClient: offlineClient,
      desktopClient: makeStorageClient(),
    });
    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    expect(
      await screen.findByTestId("assistant-folders-offline-banner"),
    ).toBeVisible();
  });

  it("renders Chinese copy cleanly without developer jargon", async () => {
    await setLanguage("zh-CN");
    const awClient = makeAssistantWorkspacesClient();
    renderStorageTab({
      assistantClient: awClient,
      desktopClient: makeStorageClient(),
      initialView: "simple",
    });

    const tab = await screen.findByTestId("storage-subtab-assistant-folders");
    expect(tab).toHaveTextContent(
      zhStorageShard.storageManager.sectionAssistantFolders,
    );
    fireEvent.click(tab);

    const panel = await screen.findByTestId("assistant-folders-panel");
    expect(panel).toHaveTextContent(
      zhStorageShard.storageManager.assistantDefaultLocationTitle,
    );
    expect(panel).toHaveTextContent(
      zhStorageShard.storageManager.assistantFoldersListTitle,
    );
    expect(panel).toHaveTextContent(
      zhStorageShard.storageManager.assistantLegacyFoundBadge.split("{")[0]!,
    );
    expect(panel.textContent ?? "").not.toMatch(
      /\b(?:git|worktree|project|grant|daemon|context-views|cwd|symlink)\b/i,
    );
  });

  it("uses agent_management_id (never actor.id) across folder list actions and omits actions when agent_management_id is missing (P1-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () => ({
      active_documents_count: 0,
      active_logical_bytes: 0,
      active_unique_bytes: 0,
      owned: { documents_count: 0, logical_bytes: 0, unique_bytes: 0 },
      shared: { documents_count: 0, logical_bytes: 0, unique_bytes: 0 },
      trash_documents_count: 0,
      trash_reclaimable_bytes: 0,
      trash_logical_bytes: 0,
      trash_snapshot_token: "snap-1",
      top_large_documents: [],
      by_owner: [],
      database_size_bytes: 0,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      tenant_id: TENANT_ID,
      items: [
        {
          actor: {
            id: "actor-chat-only-999",
            tenant_id: TENANT_ID,
            actor_type: "agent",
            display_name: "Researcher",
          },
          agent_management_id: "mgmt-runtime-42",
          agent_type: "custom",
          description: "",
          configuration_revision: 1,
          instructions: "",
          runtime: {
            kind: "local_computer",
            computer_id: "comp-1",
            local_runtime_type: "pi",
            model: "m1",
          },
          skill_bindings: [],
          created_by: {
            id: "u1",
            tenant_id: TENANT_ID,
            actor_type: "human",
            display_name: "Alice",
          },
          created_at: "2026-12-20T00:00:00Z",
          updated_at: "2026-12-20T00:00:00Z",
          visibility_scope: "private",
        },
        {
          actor: {
            id: "actor-no-mgmt-id",
            tenant_id: TENANT_ID,
            actor_type: "agent",
            display_name: "Legacy Unmanaged",
          },
          agent_management_id: "",
          agent_type: "custom",
          description: "",
          configuration_revision: 1,
          instructions: "",
          runtime: {
            kind: "local_computer",
            computer_id: "comp-1",
            local_runtime_type: "pi",
            model: "m1",
          },
          skill_bindings: [],
          created_by: {
            id: "u1",
            tenant_id: TENANT_ID,
            actor_type: "human",
            display_name: "Alice",
          },
          created_at: "2026-12-20T00:00:00Z",
          updated_at: "2026-12-20T00:00:00Z",
          visibility_scope: "private",
        },
      ],
      page: { has_more: false },
    }));

    const awClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        configRevision: 7,
        assistants: [
          {
            agentId: "mgmt-runtime-42",
            displayName: "Researcher",
            folderName: "Researcher",
            effectivePath: "/Users/alice/LingerX/Assistants/Researcher",
            isCustomOverride: false,
            exists: true,
            bytes: 4 * MB,
            entryCount: 3,
            incomplete: false,
            activeTask: false,
            legacy: {
              hasLegacyOutputs: true,
              bytes: 2 * MB,
              fileCount: 2,
              incomplete: false,
              legacyPath: "/state/context-views/c1/workspace/playground",
            },
          },
        ],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <StorageManagerTab
              assistantWorkspacesClient={awClient}
              desktopClient={makeStorageClient()}
              initialView="simple"
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );

    // Managed row must be keyed by agent_management_id, NOT actor.id!
    const managedRow = await screen.findByTestId(
      "assistant-folder-row-mgmt-runtime-42",
    );
    expect(
      screen.queryByTestId("assistant-folder-row-actor-chat-only-999"),
    ).toBeNull();
    fireEvent.click(
      within(managedRow).getByRole("button", { name: "Custom location" }),
    );
    await waitFor(() =>
      expect(awClient.pickAndSetAssistantOverride).toHaveBeenCalledWith({
        agentId: "mgmt-runtime-42",
        displayName: "Researcher",
      }),
    );

    // Unmanaged row lacking agent_management_id must NOT expose mutation buttons or pass actor.id.
    const unmanagedRow = await screen.findByTestId(
      "assistant-folder-row-unmanaged:actor-no-mgmt-id",
    );
    expect(
      within(unmanagedRow).queryByRole("button", { name: "Custom location" }),
    ).toBeNull();
    expect(
      within(unmanagedRow).queryByRole("button", { name: "Open folder" }),
    ).toBeNull();
  });

  it("handles frozen migration CONFIG_CONFLICT, drops cross-tenant stale migration receipts, catches IPC rejections, and localizes error codes without raw English text (P1-10, P1-12, P2-4)", async () => {
    // 1. Partial receipt with errorCodes renders localized copy (EN & ZH), never raw English message.
    await setLanguage("zh-CN");
    const awClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        configRevision: 9,
      }),
    );
    (
      awClient.migrateLegacyOutputs as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      ok: true,
      status: "partial",
      destinationPath:
        "/Users/alice/LingerX/Assistants/Codex/Migrated-20261222-040000",
      copiedFiles: 2,
      copiedBytes: 512,
      skippedItems: 1,
      errorCodes: ["PERMISSION_DENIED"],
      errors: ["RAW_ENGLISH_SHOULD_NEVER_RENDER"],
      summary: makeAssistantWorkspacesSummary({ configRevision: 10 }),
    });

    const { rerender } = renderStorageTab({
      assistantClient: awClient,
      desktopClient: makeStorageClient(),
      initialView: "simple",
    });

    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    fireEvent.click(
      await screen.findByTestId("assistant-migrate-btn-actor-codex"),
    );
    expect(
      await screen.findByTestId("assistant-migrate-frozen-target"),
    ).toHaveTextContent("~/LingerX/Assistants/Codex");
    fireEvent.click(screen.getByTestId("assistant-migrate-confirm-btn"));

    const receipt = await screen.findByTestId("assistant-migration-receipt");
    expect(receipt.textContent ?? "").not.toContain(
      "RAW_ENGLISH_SHOULD_NEVER_RENDER",
    );
    expect(
      within(receipt).getByTestId("assistant-migration-receipt-errors"),
    ).toHaveTextContent(
      zhStorageShard.storageManager.assistantErrPermissionDenied,
    );

    // 2. IPC rejection is caught cleanly (no unhandled rejection) and shows danger toast.
    clearToasts();
    (
      awClient.pickAndSetDefaultRoot as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce(new Error("RAW_IPC_CRASH_DO_NOT_LEAK"));
    fireEvent.click(
      screen.getByRole("button", {
        name: zhStorageShard.storageManager.assistantChangeDefaultAction,
      }),
    );
    await waitFor(() => expect(getToastsSnapshot().length).toBeGreaterThan(0));
    expect(getToastsSnapshot()[0]?.message).not.toContain(
      "RAW_IPC_CRASH_DO_NOT_LEAK",
    );
    expect(getToastsSnapshot()[0]?.tone).toBe("danger");

    // 3. Offline pending_sync save shows pending toast and badge (never falsely reports active/synced).
    clearToasts();
    (
      awClient.pickAndSetDefaultRoot as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      ok: true,
      syncState: "pending_sync",
      summary: makeAssistantWorkspacesSummary({
        daemonStatus: "offline",
        hasPendingSync: true,
        isCustomDefaultRoot: true,
        effectiveDefaultRoot: "/Users/alice/Documents/PendingRoot",
      }),
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: zhStorageShard.storageManager.assistantChangeDefaultAction,
      }),
    );
    await waitFor(() =>
      expect(getToastsSnapshot()[0]?.message).toBe(
        zhStorageShard.storageManager.assistantDefaultSavedPendingToast,
      ),
    );
    expect(
      await screen.findByTestId("assistant-folders-pending-sync-badge"),
    ).toHaveTextContent(
      zhStorageShard.storageManager.assistantPendingSyncBadge,
    );

    // 4. Cross-tenant switch while migration is in flight drops the stale tenant receipt.
    resetLanguageForTest();
    let resolveInFlightMigrate!: (val: unknown) => void;
    const tenantSwitchClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({ configRevision: 11 }),
    );
    vi.mocked(tenantSwitchClient.migrateLegacyOutputs).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlightMigrate = resolve as (val: unknown) => void;
        }),
    );
    const runtime2 = createTestTeamHubRuntime();
    runtime2.server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () => ({
      active_documents_count: 0,
      active_logical_bytes: 0,
      active_unique_bytes: 0,
      owned: { documents_count: 0, logical_bytes: 0, unique_bytes: 0 },
      shared: { documents_count: 0, logical_bytes: 0, unique_bytes: 0 },
      trash_documents_count: 0,
      trash_reclaimable_bytes: 0,
      trash_logical_bytes: 0,
      trash_snapshot_token: "snap-1",
      top_large_documents: [],
      by_owner: [],
      database_size_bytes: 0,
    }));
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rerender(
      <MemoryRouter>
        <QueryClientProvider client={qc2}>
          <TeamHubRuntimeProvider runtime={runtime2}>
            <StorageManagerTab
              assistantWorkspacesClient={tenantSwitchClient}
              desktopClient={makeStorageClient()}
              initialView="simple"
              tenantId="tenant-A"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    fireEvent.click(
      await screen.findByTestId("assistant-migrate-btn-actor-codex"),
    );
    fireEvent.click(screen.getByTestId("assistant-migrate-confirm-btn"));

    // Switch tenant BEFORE migration resolves!
    rerender(
      <MemoryRouter>
        <QueryClientProvider client={qc2}>
          <TeamHubRuntimeProvider runtime={runtime2}>
            <StorageManagerTab
              assistantWorkspacesClient={tenantSwitchClient}
              desktopClient={makeStorageClient()}
              initialView="simple"
              tenantId="tenant-B"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    resolveInFlightMigrate({
      ok: true,
      status: "completed",
      destinationPath: "/Users/alice/LingerX/Assistants/Codex/Migrated-1",
      copiedFiles: 3,
      copiedBytes: 1024,
      skippedItems: 0,
      errorCodes: [],
      errors: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("assistant-migration-receipt")).toBeNull();
  });
});

describe("AssistantFileLocationRow (EditAgentRuntimeDialog integration)", () => {
  it("hides completely in pure Web mode and expands with actions in Desktop mode", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <AssistantFileLocationRow
          agentId="actor-codex"
          desktopClient={null}
          displayName="Codex"
          tenantId={TENANT_ID}
        />
      </QueryClientProvider>,
    );
    expect(
      screen.queryByTestId("assistant-dialog-file-location-row"),
    ).toBeNull();
    unmount();

    const awClient = makeAssistantWorkspacesClient();
    render(
      <QueryClientProvider client={queryClient}>
        <AssistantFileLocationRow
          agentId="actor-codex"
          desktopClient={awClient}
          displayName="Codex"
          tenantId={TENANT_ID}
        />
      </QueryClientProvider>,
    );

    const toggle = await screen.findByTestId(
      "assistant-dialog-file-location-toggle",
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    const expanded = await screen.findByTestId(
      "assistant-dialog-file-location-panel",
    );
    expect(expanded).toHaveTextContent("~/LingerX/Assistants/Codex");

    fireEvent.click(
      within(expanded).getByRole("button", { name: "Open folder" }),
    );
    await waitFor(() =>
      expect(awClient.openFolder).toHaveBeenCalledWith({
        target: "assistant_current",
        agentId: "actor-codex",
        displayName: "Codex",
      }),
    );

    fireEvent.click(
      within(expanded).getByRole("button", { name: "Change location" }),
    );
    await waitFor(() =>
      expect(awClient.pickAndSetAssistantOverride).toHaveBeenCalledWith({
        agentId: "actor-codex",
        displayName: "Codex",
      }),
    );
    await waitFor(() =>
      expect(
        within(expanded).getByRole("button", { name: "Reset to default" }),
      ).toHaveAttribute("data-voice-risk", "confirm"),
    );
  });

  it("wires registration.agent_management_id (not actor.id) from EditAgentRuntimeDialog and handles IPC rejections + pending_sync (P1-1, P1-12)", async () => {
    const awClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        assistants: [
          {
            agentId: "mgmt-dialog-77",
            displayName: "Coder",
            folderName: "Coder",
            effectivePath: "/Users/alice/LingerX/Assistants/Coder",
            isCustomOverride: false,
            exists: true,
            bytes: 0,
            entryCount: 0,
            incomplete: false,
            activeTask: false,
            legacy: {
              hasLegacyOutputs: false,
              bytes: 0,
              fileCount: 0,
              incomplete: false,
            },
          },
        ],
      }),
    );
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      assistantWorkspaces: awClient,
    };
    try {
      const registration = {
        actor: {
          id: "actor-ui-mismatch-999",
          actor_type: "agent",
          display_name: "Coder",
        },
        agent_management_id: "mgmt-dialog-77",
        agent_type: "custom",
        description: "",
        configuration_revision: 1,
        instructions: "",
        runtime: {
          kind: "local_computer",
          computer_id: "comp-1",
          local_runtime_type: "pi",
          model: "m1",
        },
        skill_bindings: [],
        created_by: {
          id: "u1",
          actor_type: "human",
          display_name: "Alice",
        },
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z",
        visibility_scope: "private",
      } as unknown as TeamHubTenantAgent;

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <EditAgentRuntimeDialog
              client={{
                listTenantLocalComputers: vi.fn(async () => ({ items: [] })),
              }}
              isPending={false}
              onClose={vi.fn()}
              onSave={vi.fn()}
              registration={registration}
              tenantId={TENANT_ID}
            />
          </QueryClientProvider>
        </MemoryRouter>,
      );

      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const panel = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      fireEvent.click(
        within(panel).getByRole("button", { name: "Open folder" }),
      );
      await waitFor(() =>
        expect(awClient.openFolder).toHaveBeenCalledWith({
          target: "assistant_current",
          agentId: "mgmt-dialog-77",
          displayName: "Coder",
        }),
      );

      // IPC rejection is caught cleanly and shows danger toast without leaking raw error text.
      clearToasts();
      (
        awClient.pickAndSetAssistantOverride as ReturnType<typeof vi.fn>
      ).mockRejectedValueOnce(new Error("RAW_DIALOG_IPC_ERR"));
      fireEvent.click(
        within(panel).getByRole("button", { name: "Change location" }),
      );
      await waitFor(() =>
        expect(getToastsSnapshot().length).toBeGreaterThan(0),
      );
      expect(getToastsSnapshot()[0]?.tone).toBe("danger");
      expect(getToastsSnapshot()[0]?.message).not.toContain(
        "RAW_DIALOG_IPC_ERR",
      );

      // Offline pending_sync response displays pending_sync badge and honest pending toast.
      clearToasts();
      (
        awClient.pickAndSetAssistantOverride as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        ok: true,
        syncState: "pending_sync",
        summary: makeAssistantWorkspacesSummary({
          daemonStatus: "offline",
          hasPendingSync: true,
          assistants: [
            {
              agentId: "mgmt-dialog-77",
              displayName: "Coder",
              folderName: "Coder",
              effectivePath: "/Users/alice/Documents/CoderPending",
              isCustomOverride: true,
              customPath: "/Users/alice/Documents/CoderPending",
              exists: false,
              bytes: 0,
              entryCount: 0,
              incomplete: true,
              activeTask: false,
              legacy: {
                hasLegacyOutputs: false,
                bytes: 0,
                fileCount: 0,
                incomplete: true,
              },
            },
          ],
        }),
      });
      fireEvent.click(
        within(panel).getByRole("button", { name: "Change location" }),
      );
      await waitFor(() =>
        expect(getToastsSnapshot()[0]?.message).toMatch(/reconnects/i),
      );
      expect(
        await screen.findByTestId("assistant-dialog-pending-sync-badge"),
      ).toBeVisible();

      // Once a fresh confirmed synced summary arrives, localPendingSync clears automatically (P2-1).
      queryClient.setQueryData(
        assistantWorkspacesQueryKey(TENANT_ID),
        makeAssistantWorkspacesSummary({
          daemonStatus: "online",
          hasPendingSync: false,
          configRevision: 3,
          assistants: [
            {
              agentId: "mgmt-dialog-77",
              displayName: "Coder",
              folderName: "Coder",
              effectivePath: "/Users/alice/Documents/CoderPending",
              isCustomOverride: true,
              customPath: "/Users/alice/Documents/CoderPending",
              exists: true,
              bytes: 0,
              entryCount: 0,
              incomplete: false,
              activeTask: false,
              legacy: {
                hasLegacyOutputs: false,
                bytes: 0,
                fileCount: 0,
                incomplete: false,
              },
            },
          ],
        }),
      );
      await waitFor(() =>
        expect(
          screen.queryByTestId("assistant-dialog-pending-sync-badge"),
        ).not.toBeInTheDocument(),
      );
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
    }
  });

  it("freezes authoritative preview target for unregistered assistants (P1-11) and passes exact migrationId when opening receipt folder (P2-2)", async () => {
    const awClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        configRevision: 4,
        assistants: [
          {
            agentId: "mgmt-unreg-11",
            folderName: "mgmt-unreg-11",
            effectivePath: "/Users/alice/LingerX/Assistants/mgmt-unreg-11",
            isCustomOverride: false,
            exists: false,
            bytes: 0,
            entryCount: 0,
            incomplete: false,
            activeTask: false,
            legacy: {
              hasLegacyOutputs: true,
              bytes: 2048,
              fileCount: 2,
              incomplete: false,
              legacyPath:
                "/Users/alice/state/context-views/ctx-u/workspace/playground",
            },
          },
        ],
      }),
    );
    (
      awClient.migrateLegacyOutputs as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      ok: true,
      status: "completed",
      migrationId: "mig_exact_receipt_01",
      destinationPath:
        "/Users/alice/LingerX/Assistants/mgmt-unreg-11/Migrated-20261221-100000",
      copiedFiles: 2,
      copiedBytes: 2048,
      skippedItems: 0,
      errorCodes: [],
      errors: [],
    });

    const unregAgent: TeamHubTenantAgent = {
      actor: {
        id: "actor-unreg-ui-11",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "Research Lab",
        created_at: "2026-12-20T00:00:00Z",
      },
      agent_management_id: "mgmt-unreg-11",
      agent_type: "general",
      description: "",
      configuration_revision: 1,
      instructions: "",
      runtime: {
        model: "m1",
        placement: {
          type: "local",
          computer_id: "comp-1",
          runtime_type: "pi",
        },
      },
      skill_bindings: [],
      created_by: {
        id: "u1",
        tenant_id: TENANT_ID,
        kind: "human",
        display_name: "Alice",
      },
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-20T00:00:00Z",
      visibility_scope: "workspace",
    };

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/storage/summary", () => ({
      active_documents_count: 1,
      active_logical_bytes: 10 * MB,
      active_unique_bytes: 10 * MB,
      owned: {
        documents_count: 1,
        logical_bytes: 10 * MB,
        unique_bytes: 10 * MB,
      },
      shared: { documents_count: 0, logical_bytes: 0, unique_bytes: 0 },
      trash_documents_count: 0,
      trash_reclaimable_bytes: 0,
      trash_logical_bytes: 0,
      trash_snapshot_token: "snap-1",
      top_large_documents: [],
      by_owner: [],
      database_size_bytes: 20 * MB,
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      tenant_id: TENANT_ID,
      items: [unregAgent],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <StorageManagerTab
              assistantWorkspacesClient={awClient}
              desktopClient={makeStorageClient()}
              initialView="simple"
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    const row = await screen.findByTestId("assistant-folder-row-mgmt-unreg-11");
    await waitFor(() => expect(row).toHaveTextContent("Research Lab"));
    fireEvent.click(
      within(row).getByRole("button", { name: "Migrate previous files" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("~/LingerX/Assistants/mgmt-unreg-11");

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Start safe migration" }),
    );
    await waitFor(() =>
      expect(awClient.migrateLegacyOutputs).toHaveBeenCalledWith({
        agentId: "mgmt-unreg-11",
        displayName: "Research Lab",
        expectedConfigRevision: 4,
        expectedTargetPath: "/Users/alice/LingerX/Assistants/mgmt-unreg-11",
      }),
    );

    // Receipt open button passes exact migrationId (P2-2).
    const openDest = await screen.findByTestId(
      "assistant-migration-receipt-open-dest",
    );
    fireEvent.click(openDest);
    await waitFor(() =>
      expect(awClient.openFolder).toHaveBeenCalledWith({
        target: "assistant_migrated",
        agentId: "mgmt-unreg-11",
        displayName: "Research Lab",
        migrationId: "mig_exact_receipt_01",
      }),
    );
  });

  it("applies returned pending_sync summary and displays pending state when OUTCOME_UNKNOWN returns ok:false (Round 3 P2-4)", async () => {
    const unknownSummary = makeAssistantWorkspacesSummary({
      daemonStatus: "online",
      hasPendingSync: true,
      effectiveDefaultRoot: "/Users/alice/Documents/UnknownPendingRoot",
      isCustomDefaultRoot: true,
      assistants: [
        {
          agentId: "mgmt-unknown-1",
          displayName: "Uncertain Bot",
          folderName: "Uncertain Bot",
          effectivePath: "/Users/alice/Documents/UncertainOverride",
          isCustomOverride: true,
          customPath: "/Users/alice/Documents/UncertainOverride",
          exists: false,
          bytes: 0,
          entryCount: 0,
          incomplete: true,
          activeTask: false,
          legacy: {
            hasLegacyOutputs: false,
            bytes: 0,
            fileCount: 0,
            incomplete: true,
          },
        },
      ],
    });
    const awClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        assistants: [
          {
            agentId: "mgmt-unknown-1",
            displayName: "Uncertain Bot",
            folderName: "Uncertain Bot",
            effectivePath: "/Users/alice/LingerX/Assistants/Uncertain Bot",
            isCustomOverride: false,
            exists: true,
            bytes: 0,
            entryCount: 0,
            incomplete: false,
            activeTask: false,
            legacy: {
              hasLegacyOutputs: false,
              bytes: 0,
              fileCount: 0,
              incomplete: false,
            },
          },
        ],
      }),
    );
    (
      awClient.pickAndSetDefaultRoot as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      ok: false,
      code: "OUTCOME_UNKNOWN",
      syncState: "pending_sync",
      message: "Timed out verifying helper service update",
      summary: unknownSummary,
    });
    (
      awClient.pickAndSetAssistantOverride as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      ok: false,
      code: "OUTCOME_UNKNOWN",
      syncState: "pending_sync",
      message: "Timed out verifying helper service update",
      summary: unknownSummary,
    });

    // 1. StorageManagerTab: OUTCOME_UNKNOWN shows danger toast AND applies pending_sync summary!
    const { unmount } = renderStorageTab({
      assistantClient: awClient,
      desktopClient: makeStorageClient(),
      initialView: "simple",
    });
    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    await screen.findByTestId("assistant-folders-panel");

    fireEvent.click(
      screen.getByRole("button", { name: "Change default location" }),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("assistant-default-root-path"),
      ).toHaveTextContent("~/Documents/UnknownPendingRoot"),
    );
    expect(
      screen.getByTestId("assistant-folders-pending-sync-badge"),
    ).toBeVisible();
    expect(getToastsSnapshot()[0]?.tone).toBe("danger");

    unmount();
    clearToasts();

    // 2. AssistantFileLocationRow: OUTCOME_UNKNOWN shows danger toast AND lights up pending badge!
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      assistantWorkspaces: awClient,
    };
    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <AssistantFileLocationRow
            agentId="mgmt-unknown-1"
            displayName="Uncertain Bot"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      const toggle = await screen.findByTestId(
        "assistant-dialog-file-location-toggle",
      );
      fireEvent.click(toggle);
      const changeBtn = await screen.findByRole("button", {
        name: "Change location",
      });
      fireEvent.click(changeBtn);

      await waitFor(() =>
        expect(
          screen.getByTestId("assistant-dialog-pending-sync-badge"),
        ).toBeVisible(),
      );
      expect(getToastsSnapshot()[0]?.tone).toBe("danger");
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
    }
  });

  it("localizes FOLDER_ALLOCATION_EXHAUSTED and INSTANCE_MISMATCH without jargon and disables Open folder when allocationUnavailable (Round 6 P2-06)", async () => {
    const awClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        syncErrorCode: "FOLDER_ALLOCATION_EXHAUSTED",
        assistants: [
          {
            agentId: "actor-codex",
            displayName: "Codex",
            folderName: "",
            allocationUnavailable: true,
            effectivePath: "",
            isCustomOverride: false,
            exists: false,
            bytes: 0,
            entryCount: 0,
            incomplete: true,
            activeTask: false,
            legacy: {
              hasLegacyOutputs: false,
              bytes: 0,
              fileCount: 0,
              incomplete: true,
            },
          },
        ],
      }),
    );
    (
      awClient.pickAndSetDefaultRoot as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      ok: false,
      code: "FOLDER_ALLOCATION_EXHAUSTED",
      message: "raw daemon error should never render",
    });

    await setLanguage("en");
    const { unmount } = renderStorageTab({
      assistantClient: awClient,
      desktopClient: makeStorageClient(),
      initialView: "simple",
    });

    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );

    const row = await screen.findByTestId("assistant-folder-row-actor-codex");
    expect(
      within(row).getByText(/Could not create a unique folder name/i),
    ).toBeVisible();
    expect(
      within(row).getByRole("button", { name: "Open folder" }),
    ).toBeDisabled();

    // Triggering FOLDER_ALLOCATION_EXHAUSTED shows localized zero-jargon toast.
    fireEvent.click(
      screen.getByRole("button", { name: "Change default location" }),
    );
    await waitFor(() => expect(getToastsSnapshot().length).toBeGreaterThan(0));
    const enToast = getToastsSnapshot()[0]?.message ?? "";
    expect(enToast).toContain("Could not create a unique folder name");
    expect(enToast).not.toMatch(/daemon|worktree|symlink|raw daemon/i);

    unmount();
    clearToasts();

    // Chinese localization must also stay jargon-free.
    await setLanguage("zh-CN");
    const zhClient = makeAssistantWorkspacesClient(
      makeAssistantWorkspacesSummary({
        assistants: [
          {
            agentId: "actor-codex",
            displayName: "Codex",
            folderName: "",
            allocationUnavailable: true,
            effectivePath: "",
            isCustomOverride: false,
            exists: false,
            bytes: 0,
            entryCount: 0,
            incomplete: true,
            activeTask: false,
            legacy: {
              hasLegacyOutputs: false,
              bytes: 0,
              fileCount: 0,
              incomplete: true,
            },
          },
        ],
      }),
    );
    (
      zhClient.pickAndSetDefaultRoot as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      ok: false,
      code: "INSTANCE_MISMATCH",
      message: "raw instance mismatch",
    });
    renderStorageTab({
      assistantClient: zhClient,
      desktopClient: makeStorageClient(),
      initialView: "simple",
    });
    fireEvent.click(
      await screen.findByTestId("storage-subtab-assistant-folders"),
    );
    const zhRow = await screen.findByTestId("assistant-folder-row-actor-codex");
    expect(
      within(zhRow).getByText(
        zhStorageShard.storageManager.assistantErrFolderAllocationExhausted,
      ),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: zhStorageShard.storageManager.assistantChangeDefaultAction,
      }),
    );
    await waitFor(() => expect(getToastsSnapshot().length).toBeGreaterThan(0));
    const zhToast = getToastsSnapshot()[0]?.message ?? "";
    expect(zhToast).toContain(
      zhStorageShard.storageManager.assistantErrInstanceMismatch,
    );
    expect(zhToast).not.toMatch(/daemon|worktree|symlink|raw instance/i);
  });

  it("disables Open folder and avoids fabricating paths on row-level allocationUnavailable in AssistantFileLocationRow and on summary-level syncErrorCode with empty assistants in both views (Round 7 P2-06)", async () => {
    await setLanguage("en");
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    try {
      // 1. AssistantFileLocationRow with row-level allocationUnavailable=true:
      // Open folder disabled (0 openFolder calls), localized warning + Retry,
      // Change location stays enabled, and no fallback path fabricated.
      const rowUnavailClient = makeAssistantWorkspacesClient(
        makeAssistantWorkspacesSummary({
          assistants: [
            {
              agentId: "actor-codex",
              displayName: "Codex",
              folderName: "",
              allocationUnavailable: true,
              effectivePath: "",
              isCustomOverride: false,
              exists: false,
              bytes: 0,
              entryCount: 0,
              incomplete: true,
              activeTask: false,
              legacy: {
                hasLegacyOutputs: false,
                bytes: 0,
                fileCount: 0,
                incomplete: true,
              },
            },
          ],
        }),
      );
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: rowUnavailClient,
      };
      const qc1 = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const rendered1 = render(
        <QueryClientProvider client={qc1}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const panel1 = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      const hint1 = await within(panel1).findByTestId(
        "assistant-dialog-location-unavailable-hint",
      );
      expect(hint1).toHaveTextContent(/Could not create a unique folder name/i);
      expect(panel1).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      const openBtn1 = within(panel1).getByRole("button", {
        name: "Open folder",
      });
      expect(openBtn1).toBeDisabled();
      fireEvent.click(openBtn1);
      expect(rowUnavailClient.openFolder).not.toHaveBeenCalled();
      expect(
        within(panel1).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();
      fireEvent.click(within(hint1).getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(rowUnavailClient.getSummary).toHaveBeenCalledTimes(2),
      );
      rendered1.unmount();

      // 2. Summary-level GET error (syncErrorCode: FOLDER_ALLOCATION_EXHAUSTED
      // with assistants: []) on BOTH StorageAssistantFoldersPanel and
      // AssistantFileLocationRow: neither fabricates ~/LingerX/Assistants/Codex,
      // both show retryable localized hint, both disable Open folder, and both
      // keep Custom/Change location enabled!
      const summaryOnlyClient = makeAssistantWorkspacesClient(
        makeAssistantWorkspacesSummary({
          syncErrorCode: "FOLDER_ALLOCATION_EXHAUSTED",
          assistants: [],
        }),
      );
      const storageRuntime = createTestTeamHubRuntime();
      storageRuntime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/storage/summary",
        () => ({
          active_documents_count: 1,
          active_logical_bytes: 10 * MB,
          active_unique_bytes: 10 * MB,
          owned: {
            documents_count: 1,
            logical_bytes: 10 * MB,
            unique_bytes: 10 * MB,
          },
          shared: { documents_count: 0, logical_bytes: 0, unique_bytes: 0 },
          trash_documents_count: 0,
          trash_reclaimable_bytes: 0,
          trash_logical_bytes: 0,
          trash_snapshot_token: "snap-1",
          top_large_documents: [],
          by_owner: [],
          database_size_bytes: 20 * MB,
        }),
      );
      storageRuntime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        tenant_id: TENANT_ID,
        items: [
          {
            actor: {
              id: "actor-codex-chat",
              tenant_id: TENANT_ID,
              actor_type: "agent",
              display_name: "Codex",
            },
            agent_management_id: "mgmt-codex",
            agent_type: "custom",
            description: "",
            configuration_revision: 1,
            instructions: "",
            runtime: {
              kind: "local_computer",
              computer_id: "comp-1",
              local_runtime_type: "codex",
              model: "m1",
            },
            skill_bindings: [],
            created_by: {
              id: "u1",
              tenant_id: TENANT_ID,
              actor_type: "human",
              display_name: "Alice",
            },
            created_at: "2026-12-20T00:00:00Z",
            updated_at: "2026-12-20T00:00:00Z",
            visibility_scope: "private",
          },
        ],
      }));
      const storageQc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedStorage = render(
        <MemoryRouter>
          <QueryClientProvider client={storageQc}>
            <TeamHubRuntimeProvider runtime={storageRuntime}>
              <StorageManagerTab
                assistantWorkspacesClient={summaryOnlyClient}
                desktopClient={makeStorageClient()}
                initialView="expert"
                tenantId={TENANT_ID}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );
      fireEvent.click(
        await screen.findByTestId("storage-subtab-assistant-folders"),
      );
      const banner = await screen.findByTestId(
        "assistant-folders-sync-error-banner",
      );
      expect(banner).toHaveTextContent(
        /Could not create a unique folder name/i,
      );
      const codexRow = await screen.findByTestId(
        "assistant-folder-row-mgmt-codex",
      );
      expect(codexRow).not.toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      expect(codexRow).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      expect(
        within(codexRow).getByText(/Could not create a unique folder name/i),
      ).toBeVisible();
      const storageOpenBtn = within(codexRow).getByRole("button", {
        name: "Open folder",
      });
      expect(storageOpenBtn).toBeDisabled();
      fireEvent.click(storageOpenBtn);
      expect(summaryOnlyClient.openFolder).not.toHaveBeenCalled();
      expect(
        within(codexRow).getByRole("button", { name: "Custom location" }),
      ).not.toBeDisabled();
      fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(summaryOnlyClient.getSummary).toHaveBeenCalledTimes(2),
      );
      renderedStorage.unmount();

      // Same summary-level GET error in AssistantFileLocationRow:
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: summaryOnlyClient,
      };
      const qc2 = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const rendered2 = render(
        <QueryClientProvider client={qc2}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const panel2 = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      const hint2 = await within(panel2).findByTestId(
        "assistant-dialog-location-unavailable-hint",
      );
      expect(hint2).toHaveTextContent(/Could not create a unique folder name/i);
      expect(panel2).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      const openBtn2 = within(panel2).getByRole("button", {
        name: "Open folder",
      });
      expect(openBtn2).toBeDisabled();
      fireEvent.click(openBtn2);
      expect(summaryOnlyClient.openFolder).not.toHaveBeenCalled();
      expect(
        within(panel2).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();
      rendered2.unmount();
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
    }
  });

  it("gives blocking syncErrorCode precedence over cached non-empty effectivePath in both views, provides row-level Retry when only row is unavailable, and keeps plain offline openable (Round 8 R8-3)", async () => {
    await setLanguage("en");
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    try {
      // 1. Summary carries blocking syncErrorCode (FOLDER_ALLOCATION_EXHAUSTED
      // and CONFIG_CONFLICT) WITH a non-empty cached local effectivePath on the
      // row: BOTH StorageAssistantFoldersPanel and AssistantFileLocationRow MUST
      // hide the cached path, disable Open folder (0 openFolder calls), show
      // localized hint + working Retry, and keep Custom/Change location enabled!
      for (const blockingCode of [
        "FOLDER_ALLOCATION_EXHAUSTED",
        "CONFIG_CONFLICT",
      ] as const) {
        const expectedHintRegex =
          blockingCode === "FOLDER_ALLOCATION_EXHAUSTED"
            ? /Could not create a unique folder name/i
            : /changed elsewhere/i;
        const cachedErrorClient = makeAssistantWorkspacesClient(
          makeAssistantWorkspacesSummary({
            daemonStatus: "online",
            syncErrorCode: blockingCode,
            assistants: [
              {
                agentId: "actor-codex",
                displayName: "Codex",
                folderName: "Codex",
                effectivePath: "/Users/alice/LingerX/Assistants/Codex",
                isCustomOverride: false,
                exists: false,
                bytes: 0,
                entryCount: 0,
                incomplete: true,
                activeTask: false,
                legacy: {
                  hasLegacyOutputs: false,
                  bytes: 0,
                  fileCount: 0,
                  incomplete: true,
                },
              },
            ],
          }),
        );

        const renderedStorage = renderStorageTab({
          assistantClient: cachedErrorClient,
          desktopClient: makeStorageClient(),
          initialView: "expert",
        });
        fireEvent.click(
          await screen.findByTestId("storage-subtab-assistant-folders"),
        );
        const banner = await screen.findByTestId(
          "assistant-folders-sync-error-banner",
        );
        expect(banner).toHaveTextContent(expectedHintRegex);
        const row = await screen.findByTestId(
          "assistant-folder-row-actor-codex",
        );
        expect(row).not.toHaveTextContent(
          "/Users/alice/LingerX/Assistants/Codex",
        );
        expect(row).not.toHaveTextContent("~/LingerX/Assistants/Codex");
        expect(within(row).getByText(expectedHintRegex)).toBeVisible();
        const openBtn = within(row).getByRole("button", {
          name: "Open folder",
        });
        expect(openBtn).toBeDisabled();
        fireEvent.click(openBtn);
        expect(cachedErrorClient.openFolder).not.toHaveBeenCalled();
        expect(
          within(row).getByRole("button", { name: "Custom location" }),
        ).not.toBeDisabled();
        fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));
        await waitFor(() =>
          expect(cachedErrorClient.getSummary).toHaveBeenCalledTimes(2),
        );
        renderedStorage.unmount();

        // Same blocking summary with cached effectivePath in Edit Assistant row:
        (window as { lingerDesktop?: unknown }).lingerDesktop = {
          assistantWorkspaces: cachedErrorClient,
        };
        const qc = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const renderedDialogRow = render(
          <QueryClientProvider client={qc}>
            <AssistantFileLocationRow
              agentId="actor-codex"
              displayName="Codex"
              tenantId={TENANT_ID}
            />
          </QueryClientProvider>,
        );
        fireEvent.click(
          await screen.findByTestId("assistant-dialog-file-location-toggle"),
        );
        const panel = await screen.findByTestId(
          "assistant-dialog-file-location-panel",
        );
        const hint = await within(panel).findByTestId(
          "assistant-dialog-location-unavailable-hint",
        );
        expect(hint).toHaveTextContent(expectedHintRegex);
        expect(panel).not.toHaveTextContent(
          "/Users/alice/LingerX/Assistants/Codex",
        );
        expect(panel).not.toHaveTextContent("~/LingerX/Assistants/Codex");
        const dialogOpenBtn = within(panel).getByRole("button", {
          name: "Open folder",
        });
        expect(dialogOpenBtn).toBeDisabled();
        fireEvent.click(dialogOpenBtn);
        expect(cachedErrorClient.openFolder).not.toHaveBeenCalled();
        expect(
          within(panel).getByRole("button", { name: "Change location" }),
        ).not.toBeDisabled();
        const callsBeforeDialogRetry = (
          cachedErrorClient.getSummary as ReturnType<typeof vi.fn>
        ).mock.calls.length;
        fireEvent.click(within(hint).getByRole("button", { name: "Retry" }));
        await waitFor(() =>
          expect(cachedErrorClient.getSummary).toHaveBeenCalledTimes(
            callsBeforeDialogRetry + 1,
          ),
        );
        renderedDialogRow.unmount();
      }

      // 2. Storage settings: online summary with NO summary syncErrorCode, ONLY
      // single row allocationUnavailable=true -> row warning includes clickable Retry!
      const rowOnlyClient = makeAssistantWorkspacesClient(
        makeAssistantWorkspacesSummary({
          daemonStatus: "online",
          assistants: [
            {
              agentId: "actor-codex",
              displayName: "Codex",
              folderName: "",
              allocationUnavailable: true,
              effectivePath: "",
              isCustomOverride: false,
              exists: false,
              bytes: 0,
              entryCount: 0,
              incomplete: true,
              activeTask: false,
              legacy: {
                hasLegacyOutputs: false,
                bytes: 0,
                fileCount: 0,
                incomplete: true,
              },
            },
          ],
        }),
      );
      const renderedRowOnly = renderStorageTab({
        assistantClient: rowOnlyClient,
        desktopClient: makeStorageClient(),
        initialView: "simple",
      });
      fireEvent.click(
        await screen.findByTestId("storage-subtab-assistant-folders"),
      );
      const rowHint = await screen.findByTestId(
        "assistant-row-unavailable-hint-actor-codex",
      );
      expect(rowHint).toHaveTextContent(
        /Could not create a unique folder name/i,
      );
      fireEvent.click(within(rowHint).getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(rowOnlyClient.getSummary).toHaveBeenCalledTimes(2),
      );
      renderedRowOnly.unmount();

      // 3. Plain offline (daemonStatus: "offline", syncErrorCode: "DAEMON_OFFLINE",
      // no blocking error): BOTH Storage panel and AssistantFileLocationRow keep
      // path visible and Open folder enabled + functional!
      const plainOfflineClient = makeAssistantWorkspacesClient(
        makeAssistantWorkspacesSummary({
          daemonStatus: "offline",
          syncErrorCode: "DAEMON_OFFLINE",
        }),
      );
      const renderedOfflineStorage = renderStorageTab({
        assistantClient: plainOfflineClient,
        desktopClient: makeStorageClient(),
        initialView: "expert",
      });
      fireEvent.click(
        await screen.findByTestId("storage-subtab-assistant-folders"),
      );
      const offlineRow = await screen.findByTestId(
        "assistant-folder-row-actor-codex",
      );
      expect(offlineRow).toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      const offlineOpenBtn = within(offlineRow).getByRole("button", {
        name: "Open folder",
      });
      expect(offlineOpenBtn).not.toBeDisabled();
      fireEvent.click(offlineOpenBtn);
      await waitFor(() =>
        expect(plainOfflineClient.openFolder).toHaveBeenCalledWith({
          target: "assistant_current",
          agentId: "actor-codex",
          displayName: "Codex",
        }),
      );
      renderedOfflineStorage.unmount();

      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: plainOfflineClient,
      };
      const qcOffline = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedOfflineDialog = render(
        <QueryClientProvider client={qcOffline}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const offlinePanel = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      expect(offlinePanel).toHaveTextContent("~/LingerX/Assistants/Codex");
      const offlineDialogOpenBtn = within(offlinePanel).getByRole("button", {
        name: "Open folder",
      });
      expect(offlineDialogOpenBtn).not.toBeDisabled();
      fireEvent.click(offlineDialogOpenBtn);
      await waitFor(() =>
        expect(plainOfflineClient.openFolder).toHaveBeenCalledTimes(2),
      );
      renderedOfflineDialog.unmount();
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
    }
  });

  it("updates shared query cache immediately when openFolder returns CONFIG_CONFLICT from plain offline state and recovers after clicking Retry in both views (Round 9 R9-3)", async () => {
    await setLanguage("en");
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    try {
      const initialOfflineSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "offline",
        syncErrorCode: "DAEMON_OFFLINE",
      });
      const recoveredOnlineSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "online",
      });

      // 1. StorageManagerTab: starts plain offline (path shown, Open enabled) ->
      // clicking Open returns CONFIG_CONFLICT -> WITHOUT manual refresh,
      // immediately hides cached path, disables Open, renders conflict banner +
      // Retry, keeps Custom location enabled -> clicking Retry refetches & recovers!
      const storageClient = makeAssistantWorkspacesClient(
        initialOfflineSummary,
      );
      (storageClient.getSummary as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(initialOfflineSummary)
        .mockResolvedValue(recoveredOnlineSummary);
      (
        storageClient.openFolder as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        ok: false,
        code: "CONFIG_CONFLICT",
        message: "Folder settings changed elsewhere",
      });

      const renderedStorage = renderStorageTab({
        assistantClient: storageClient,
        desktopClient: makeStorageClient(),
        initialView: "expert",
      });
      fireEvent.click(
        await screen.findByTestId("storage-subtab-assistant-folders"),
      );
      const storageRow = await screen.findByTestId(
        "assistant-folder-row-actor-codex",
      );
      expect(storageRow).toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      const storageOpenBtn = within(storageRow).getByRole("button", {
        name: "Open folder",
      });
      expect(storageOpenBtn).not.toBeDisabled();

      fireEvent.click(storageOpenBtn);

      // Immediately transitions without manual refresh!
      const conflictBanner = await screen.findByTestId(
        "assistant-folders-sync-error-banner",
      );
      expect(conflictBanner).toHaveTextContent(/changed elsewhere/i);
      await waitFor(() =>
        expect(
          within(storageRow).getByRole("button", { name: "Open folder" }),
        ).toBeDisabled(),
      );
      expect(storageRow).not.toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      expect(
        within(storageRow).getByRole("button", { name: "Custom location" }),
      ).not.toBeDisabled();

      // Clicking Retry refetches authoritative online summary and recovers UI!
      fireEvent.click(
        within(conflictBanner).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() =>
        expect(
          within(storageRow).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(storageRow).toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      renderedStorage.unmount();

      // 2. AssistantFileLocationRow: same flow — starts plain offline (path shown,
      // Open enabled) -> click Open -> returns CONFIG_CONFLICT -> immediately
      // hides path, disables Open, shows conflict warning + Retry, keeps Change
      // location enabled -> click Retry -> recovers!
      const dialogClient = makeAssistantWorkspacesClient(initialOfflineSummary);
      (dialogClient.getSummary as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(initialOfflineSummary)
        .mockResolvedValue(recoveredOnlineSummary);
      (
        dialogClient.openFolder as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        ok: false,
        code: "CONFIG_CONFLICT",
        message: "Folder settings changed elsewhere",
      });
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: dialogClient,
      };
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedDialog = render(
        <QueryClientProvider client={qc}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const panel = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      await waitFor(() =>
        expect(panel).toHaveTextContent("~/LingerX/Assistants/Codex"),
      );
      const dialogOpenBtn = within(panel).getByRole("button", {
        name: "Open folder",
      });
      expect(dialogOpenBtn).not.toBeDisabled();

      fireEvent.click(dialogOpenBtn);

      const hint = await within(panel).findByTestId(
        "assistant-dialog-location-unavailable-hint",
      );
      expect(hint).toHaveTextContent(/changed elsewhere/i);
      await waitFor(() =>
        expect(
          within(panel).getByRole("button", { name: "Open folder" }),
        ).toBeDisabled(),
      );
      expect(panel).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      expect(
        within(panel).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();

      fireEvent.click(within(hint).getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(
          within(panel).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(panel).toHaveTextContent("~/LingerX/Assistants/Codex");
      renderedDialog.unmount();
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
    }
  });

  it("pauses Open folder during cold load / initial error in AssistantFileLocationRow and prevents stale in-flight getSummary from overwriting openFolder CONFIG_CONFLICT in both views (Round 10 R10-2)", async () => {
    await setLanguage("en");
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    try {
      const onlineSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "online",
      });
      const offlineSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "offline",
        syncErrorCode: "DAEMON_OFFLINE",
      });

      // Case A1: Cold cache pending in AssistantFileLocationRow -> Open disabled,
      // no fabricated path rendered, loading skeleton visible -> once loaded,
      // path renders and Open becomes enabled!
      let resolveCold!: (s: DesktopAssistantWorkspacesSummary) => void;
      const coldPendingPromise = new Promise<DesktopAssistantWorkspacesSummary>(
        (resolve) => {
          resolveCold = resolve;
        },
      );
      const coldClient = makeAssistantWorkspacesClient(onlineSummary);
      (coldClient.getSummary as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        coldPendingPromise,
      );
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: coldClient,
      };
      const qcCold = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedCold = render(
        <QueryClientProvider client={qcCold}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const coldPanel = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      expect(
        within(coldPanel).getByTestId("assistant-dialog-file-location-loading"),
      ).toBeVisible();
      expect(coldPanel).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      const coldOpenBtn = within(coldPanel).getByRole("button", {
        name: "Open folder",
      });
      expect(coldOpenBtn).toBeDisabled();
      fireEvent.click(coldOpenBtn);
      expect(coldClient.openFolder).not.toHaveBeenCalled();

      resolveCold(onlineSummary);
      await waitFor(() =>
        expect(
          within(coldPanel).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(coldPanel).toHaveTextContent("~/LingerX/Assistants/Codex");
      renderedCold.unmount();

      // Case A2: Cold cache initial load error in AssistantFileLocationRow ->
      // Open disabled, no fabricated path, localized error hint + clickable
      // Retry, Change location enabled -> Retry succeeds and recovers!
      const errClient = makeAssistantWorkspacesClient(onlineSummary);
      (errClient.getSummary as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("ipc timeout"))
        .mockResolvedValue(onlineSummary);
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: errClient,
      };
      const qcErr = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedErr = render(
        <QueryClientProvider client={qcErr}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const errPanel = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      const errHint = await within(errPanel).findByTestId(
        "assistant-dialog-location-unavailable-hint",
      );
      expect(errPanel).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      expect(
        within(errPanel).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(errPanel).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();
      fireEvent.click(within(errHint).getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(
          within(errPanel).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(errPanel).toHaveTextContent("~/LingerX/Assistants/Codex");
      renderedErr.unmount();

      // Case B1: StorageManagerTab — an earlier in-flight getSummary() is
      // pending when openFolder returns CONFIG_CONFLICT, then the stale
      // earlier getSummary() resolves late with a non-blocking snapshot.
      // Blocking state MUST stay active until user clicks Retry!
      let resolveStaleStorage!: (s: DesktopAssistantWorkspacesSummary) => void;
      const staleStoragePromise =
        new Promise<DesktopAssistantWorkspacesSummary>((resolve) => {
          resolveStaleStorage = resolve;
        });
      const raceStorageClient = makeAssistantWorkspacesClient(offlineSummary);
      (raceStorageClient.getSummary as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(offlineSummary)
        .mockReturnValueOnce(staleStoragePromise)
        .mockResolvedValue(onlineSummary);
      (
        raceStorageClient.openFolder as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        ok: false,
        code: "CONFIG_CONFLICT",
        message: "Folder settings changed elsewhere",
      });
      const renderedRaceStorage = renderStorageTab({
        assistantClient: raceStorageClient,
        desktopClient: makeStorageClient(),
        initialView: "expert",
      });
      fireEvent.click(
        await screen.findByTestId("storage-subtab-assistant-folders"),
      );
      const raceStorageRow = await screen.findByTestId(
        "assistant-folder-row-actor-codex",
      );
      expect(raceStorageRow).toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );

      // Start an earlier in-flight refresh via header Refresh button.
      fireEvent.click(screen.getByTestId("storage-refresh-button"));
      await waitFor(() =>
        expect(raceStorageClient.getSummary).toHaveBeenCalledTimes(2),
      );

      // While that refresh is still in-flight, click Open folder -> CONFIG_CONFLICT!
      fireEvent.click(
        within(raceStorageRow).getByRole("button", { name: "Open folder" }),
      );
      const raceBanner = await screen.findByTestId(
        "assistant-folders-sync-error-banner",
      );
      expect(raceBanner).toHaveTextContent(/changed elsewhere/i);

      // Now let the STALE earlier getSummary() resolve with a clean snapshot!
      resolveStaleStorage(onlineSummary);
      await new Promise((r) => setTimeout(r, 25));

      // Blocking state MUST persist: path still hidden, Open still disabled,
      // Custom location enabled, Retry clickable!
      expect(
        screen.getByTestId("assistant-folders-sync-error-banner"),
      ).toBeVisible();
      expect(raceStorageRow).not.toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      expect(
        within(raceStorageRow).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(raceStorageRow).getByRole("button", { name: "Custom location" }),
      ).not.toBeDisabled();

      // Clicking Retry triggers a brand-new getSummary() (#3) and recovers!
      fireEvent.click(
        within(raceBanner).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() =>
        expect(
          within(raceStorageRow).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(raceStorageRow).toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      renderedRaceStorage.unmount();

      // Case B2: AssistantFileLocationRow — same late stale in-flight
      // getSummary() race: blocking state MUST survive stale resolution and
      // recover cleanly only when user clicks Retry!
      let resolveStaleDialog!: (s: DesktopAssistantWorkspacesSummary) => void;
      const staleDialogPromise = new Promise<DesktopAssistantWorkspacesSummary>(
        (resolve) => {
          resolveStaleDialog = resolve;
        },
      );
      const raceDialogClient = makeAssistantWorkspacesClient(offlineSummary);
      (raceDialogClient.getSummary as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(offlineSummary)
        .mockReturnValueOnce(staleDialogPromise)
        .mockResolvedValue(onlineSummary);
      (
        raceDialogClient.openFolder as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        ok: false,
        code: "CONFIG_CONFLICT",
        message: "Folder settings changed elsewhere",
      });
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: raceDialogClient,
      };
      const qcRace = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedRaceDialog = render(
        <QueryClientProvider client={qcRace}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const racePanel = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      await waitFor(() =>
        expect(racePanel).toHaveTextContent("~/LingerX/Assistants/Codex"),
      );

      // Kick off an earlier in-flight refetch on the shared query key.
      void qcRace.refetchQueries({
        queryKey: assistantWorkspacesQueryKey(TENANT_ID),
      });
      await waitFor(() =>
        expect(raceDialogClient.getSummary).toHaveBeenCalledTimes(2),
      );

      // Click Open folder while refetch #2 is still in-flight -> CONFIG_CONFLICT!
      fireEvent.click(
        within(racePanel).getByRole("button", { name: "Open folder" }),
      );
      const raceHint = await within(racePanel).findByTestId(
        "assistant-dialog-location-unavailable-hint",
      );
      expect(raceHint).toHaveTextContent(/changed elsewhere/i);

      // Let stale refetch #2 resolve late with non-blocking onlineSummary!
      resolveStaleDialog(onlineSummary);
      await new Promise((r) => setTimeout(r, 25));

      // Blocking state MUST survive stale resolution!
      expect(
        within(racePanel).getByTestId(
          "assistant-dialog-location-unavailable-hint",
        ),
      ).toBeVisible();
      expect(racePanel).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      expect(
        within(racePanel).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(racePanel).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();

      // Clicking Retry fetches #3 and recovers!
      fireEvent.click(within(raceHint).getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(
          within(racePanel).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(racePanel).toHaveTextContent("~/LingerX/Assistants/Codex");
      renderedRaceDialog.unmount();
    } finally {
      (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
    }
  });

  it("keeps blocking state intact across automatic window-focus background refetch and failed pending-sync mutations until explicit Retry or successful mutation in both views (Round 11 R11-2)", async () => {
    await setLanguage("en");
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    const origVisibilityDesc = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    const setVisibilityState = (state: "hidden" | "visible") => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
    };
    const triggerWindowVisibilityRefocus = () => {
      setVisibilityState("hidden");
      window.dispatchEvent(new Event("visibilitychange"));
      setVisibilityState("visible");
      window.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    };

    try {
      const onlineSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "online",
      });
      const baseCodex = onlineSummary.assistants[0]!;
      const stagedPendingSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "online",
        hasPendingSync: true,
        assistants: [
          {
            ...baseCodex,
            folderName: "StagedPending",
            isCustomOverride: true,
            customPath: "/Users/alice/StagedPending",
            effectivePath: "/Users/alice/StagedPending",
          },
        ],
      });
      const retryStillPendingUnknownSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "online",
        hasPendingSync: true,
        syncErrorCode: "OUTCOME_UNKNOWN",
        assistants: [
          {
            ...baseCodex,
            folderName: "StagedPending",
            isCustomOverride: true,
            customPath: "/Users/alice/StagedPending",
            effectivePath: "/Users/alice/StagedPending",
          },
        ],
      });
      const confirmedCustomSummary = makeAssistantWorkspacesSummary({
        daemonStatus: "online",
        hasPendingSync: false,
        assistants: [
          {
            ...baseCodex,
            folderName: "ConfirmedCustom",
            isCustomOverride: true,
            customPath: "/Users/alice/ConfirmedCustom",
            effectivePath: "/Users/alice/ConfirmedCustom",
          },
        ],
      });

      // --- View 1: StorageManagerTab ---
      // Path 1A: CONFIG_CONFLICT -> stale + automatic focus/visibilitychange
      // background refetch returning clean summary MUST NOT clear block ->
      // explicit Retry clears and unlocks.
      // Path 1B: INSTANCE_MISMATCH -> Change location fails with ok:false +
      // OUTCOME_UNKNOWN + pending_sync + staged effectivePath -> keeps pending
      // badge AND keeps path hidden + Open disabled + Retry/Change enabled ->
      // explicit Retry recovers.
      const storageClient = makeAssistantWorkspacesClient(onlineSummary);
      (storageClient.getSummary as ReturnType<typeof vi.fn>).mockResolvedValue(
        onlineSummary,
      );
      (storageClient.openFolder as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          ok: false,
          code: "CONFIG_CONFLICT",
          message: "Folder settings changed elsewhere",
        })
        .mockResolvedValueOnce({
          ok: false,
          code: "INSTANCE_MISMATCH",
          message: "Local helper service instance mismatch",
        });
      (
        storageClient.pickAndSetAssistantOverride as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        ok: false,
        code: "OUTCOME_UNKNOWN",
        syncState: "pending_sync",
        message: "Outcome unknown",
        summary: stagedPendingSummary,
      });

      const qcStorage = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedStorage = renderStorageTab({
        assistantClient: storageClient,
        desktopClient: makeStorageClient(),
        initialView: "expert",
        queryClient: qcStorage,
      });

      fireEvent.click(
        await screen.findByTestId("storage-subtab-assistant-folders"),
      );
      const storageRow = await screen.findByTestId(
        "assistant-folder-row-actor-codex",
      );
      await waitFor(() =>
        expect(storageRow).toHaveTextContent(
          "/Users/alice/LingerX/Assistants/Codex",
        ),
      );

      // Trigger CONFIG_CONFLICT via Open folder.
      fireEvent.click(
        within(storageRow).getByRole("button", { name: "Open folder" }),
      );
      await waitFor(() =>
        expect(
          within(storageRow).getByRole("button", { name: "Open folder" }),
        ).toBeDisabled(),
      );
      expect(storageRow).not.toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      const storageBanner = await screen.findByTestId(
        "assistant-folders-sync-error-banner",
      );

      // Mark query stale without triggering refetch, then simulate window refocus.
      const callsBeforeFocus1 = (
        storageClient.getSummary as ReturnType<typeof vi.fn>
      ).mock.calls.length;
      await qcStorage.invalidateQueries({
        queryKey: assistantWorkspacesQueryKey(TENANT_ID),
        refetchType: "none",
      });
      triggerWindowVisibilityRefocus();
      await waitFor(() =>
        expect(
          (storageClient.getSummary as ReturnType<typeof vi.fn>).mock.calls
            .length,
        ).toBeGreaterThan(callsBeforeFocus1),
      );
      await new Promise((r) => setTimeout(r, 25));

      // Background refetch MUST NOT lift CONFIG_CONFLICT!
      expect(storageRow).not.toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      expect(
        within(storageRow).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(storageRow).getByRole("button", { name: "Custom location" }),
      ).not.toBeDisabled();
      expect(
        within(storageBanner).getByRole("button", { name: "Retry" }),
      ).not.toBeDisabled();

      // Explicit user Retry lifts CONFIG_CONFLICT and unlocks Open folder!
      fireEvent.click(
        within(storageBanner).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() =>
        expect(
          within(storageRow).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(storageRow).toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );

      // Path 1B: Trigger INSTANCE_MISMATCH via Open folder, then fail Custom location
      // with OUTCOME_UNKNOWN + pending_sync + non-empty staged effectivePath.
      fireEvent.click(
        within(storageRow).getByRole("button", { name: "Open folder" }),
      );
      await waitFor(() =>
        expect(
          within(storageRow).getByRole("button", { name: "Open folder" }),
        ).toBeDisabled(),
      );
      fireEvent.click(
        within(storageRow).getByRole("button", { name: "Custom location" }),
      );
      await screen.findByTestId("assistant-folders-pending-sync-badge");
      expect(storageRow).not.toHaveTextContent("StagedPending");
      expect(
        within(storageRow).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(storageRow).getByRole("button", { name: "Custom location" }),
      ).not.toBeDisabled();
      const storageMismatchBanner = screen.getByTestId(
        "assistant-folders-sync-error-banner",
      );

      // Intermediate explicit Retry still returning pending_sync + OUTCOME_UNKNOWN
      // with staged effectivePath MUST NOT lift INSTANCE_MISMATCH (Round 12 R12-2)!
      (
        storageClient.getSummary as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce(retryStillPendingUnknownSummary);
      const storageRetryCallsBefore = (
        storageClient.getSummary as ReturnType<typeof vi.fn>
      ).mock.calls.length;
      fireEvent.click(
        within(storageMismatchBanner).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() =>
        expect(
          (storageClient.getSummary as ReturnType<typeof vi.fn>).mock.calls
            .length,
        ).toBeGreaterThan(storageRetryCallsBefore),
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(
        screen.getByTestId("assistant-folders-pending-sync-badge"),
      ).toBeVisible();
      expect(storageRow).not.toHaveTextContent("StagedPending");
      expect(
        within(storageRow).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(storageRow).getByRole("button", { name: "Custom location" }),
      ).not.toBeDisabled();
      const storageBannerStillBlocked = screen.getByTestId(
        "assistant-folders-sync-error-banner",
      );

      // Subsequent healthy explicit Retry recovers and restores normal path + Open button.
      fireEvent.click(
        within(storageBannerStillBlocked).getByRole("button", {
          name: "Retry",
        }),
      );
      await waitFor(() =>
        expect(
          within(storageRow).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(storageRow).toHaveTextContent(
        "/Users/alice/LingerX/Assistants/Codex",
      );
      renderedStorage.unmount();

      // --- View 2: AssistantFileLocationRow ---
      // Path 2A: CONFIG_CONFLICT -> stale + automatic focus/visibilitychange
      // background refetch returning clean summary MUST NOT clear block ->
      // explicit Retry clears and unlocks.
      // Path 2B: INSTANCE_MISMATCH -> Change location fails with ok:false +
      // OUTCOME_UNKNOWN + pending_sync + staged effectivePath -> keeps pending
      // badge AND keeps path hidden + Open disabled + Retry/Change enabled ->
      // subsequent successful Change location recovers and unlocks.
      const dialogClient = makeAssistantWorkspacesClient(onlineSummary);
      (dialogClient.getSummary as ReturnType<typeof vi.fn>).mockResolvedValue(
        onlineSummary,
      );
      (dialogClient.openFolder as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          ok: false,
          code: "CONFIG_CONFLICT",
          message: "Folder settings changed elsewhere",
        })
        .mockResolvedValueOnce({
          ok: false,
          code: "INSTANCE_MISMATCH",
          message: "Local helper service instance mismatch",
        });
      (dialogClient.pickAndSetAssistantOverride as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          ok: false,
          code: "OUTCOME_UNKNOWN",
          syncState: "pending_sync",
          message: "Outcome unknown",
          summary: stagedPendingSummary,
        })
        .mockResolvedValueOnce({
          ok: true,
          summary: confirmedCustomSummary,
        });
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        assistantWorkspaces: dialogClient,
      };
      const qcDialog = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const renderedDialog = render(
        <QueryClientProvider client={qcDialog}>
          <AssistantFileLocationRow
            agentId="actor-codex"
            displayName="Codex"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>,
      );

      fireEvent.click(
        await screen.findByTestId("assistant-dialog-file-location-toggle"),
      );
      const dialogPanel = await screen.findByTestId(
        "assistant-dialog-file-location-panel",
      );
      await waitFor(() =>
        expect(dialogPanel).toHaveTextContent("~/LingerX/Assistants/Codex"),
      );

      // Path 2A: Trigger CONFIG_CONFLICT via Open folder.
      fireEvent.click(
        within(dialogPanel).getByRole("button", { name: "Open folder" }),
      );
      const dialogHint = await within(dialogPanel).findByTestId(
        "assistant-dialog-location-unavailable-hint",
      );
      expect(dialogPanel).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      expect(
        within(dialogPanel).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();

      // Mark stale and dispatch automatic window refocus.
      const callsBeforeFocus2 = (
        dialogClient.getSummary as ReturnType<typeof vi.fn>
      ).mock.calls.length;
      await qcDialog.invalidateQueries({
        queryKey: assistantWorkspacesQueryKey(TENANT_ID),
        refetchType: "none",
      });
      triggerWindowVisibilityRefocus();
      await waitFor(() =>
        expect(
          (dialogClient.getSummary as ReturnType<typeof vi.fn>).mock.calls
            .length,
        ).toBeGreaterThan(callsBeforeFocus2),
      );
      await new Promise((r) => setTimeout(r, 25));

      // Background refetch MUST NOT lift CONFIG_CONFLICT!
      expect(dialogPanel).not.toHaveTextContent("~/LingerX/Assistants/Codex");
      expect(
        within(dialogPanel).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(dialogPanel).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();
      expect(
        within(dialogHint).getByRole("button", { name: "Retry" }),
      ).not.toBeDisabled();

      // Explicit Retry recovers!
      fireEvent.click(
        within(dialogHint).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() =>
        expect(
          within(dialogPanel).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(dialogPanel).toHaveTextContent("~/LingerX/Assistants/Codex");

      // Path 2B: Trigger INSTANCE_MISMATCH via Open folder, then fail Change location
      // with OUTCOME_UNKNOWN + pending_sync + staged effectivePath.
      fireEvent.click(
        within(dialogPanel).getByRole("button", { name: "Open folder" }),
      );
      await waitFor(() =>
        expect(
          within(dialogPanel).getByRole("button", { name: "Open folder" }),
        ).toBeDisabled(),
      );
      fireEvent.click(
        within(dialogPanel).getByRole("button", { name: "Change location" }),
      );
      await screen.findByTestId("assistant-dialog-pending-sync-badge");
      expect(dialogPanel).not.toHaveTextContent("StagedPending");
      expect(
        within(dialogPanel).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(dialogPanel).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();
      expect(
        within(
          within(dialogPanel).getByTestId(
            "assistant-dialog-location-unavailable-hint",
          ),
        ).getByRole("button", { name: "Retry" }),
      ).not.toBeDisabled();

      // Intermediate explicit Retry still returning pending_sync + OUTCOME_UNKNOWN
      // with staged effectivePath MUST NOT lift INSTANCE_MISMATCH (Round 12 R12-2)!
      (
        dialogClient.getSummary as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce(retryStillPendingUnknownSummary);
      const dialogRetryCallsBefore = (
        dialogClient.getSummary as ReturnType<typeof vi.fn>
      ).mock.calls.length;
      fireEvent.click(
        within(
          within(dialogPanel).getByTestId(
            "assistant-dialog-location-unavailable-hint",
          ),
        ).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() =>
        expect(
          (dialogClient.getSummary as ReturnType<typeof vi.fn>).mock.calls
            .length,
        ).toBeGreaterThan(dialogRetryCallsBefore),
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(
        screen.getByTestId("assistant-dialog-pending-sync-badge"),
      ).toBeVisible();
      expect(dialogPanel).not.toHaveTextContent("StagedPending");
      expect(
        within(dialogPanel).getByRole("button", { name: "Open folder" }),
      ).toBeDisabled();
      expect(
        within(dialogPanel).getByRole("button", { name: "Change location" }),
      ).not.toBeDisabled();
      expect(
        within(
          within(dialogPanel).getByTestId(
            "assistant-dialog-location-unavailable-hint",
          ),
        ).getByRole("button", { name: "Retry" }),
      ).not.toBeDisabled();

      // Subsequent successful Change location recovers and displays ConfirmedCustom!
      fireEvent.click(
        within(dialogPanel).getByRole("button", { name: "Change location" }),
      );
      await waitFor(() =>
        expect(
          within(dialogPanel).getByRole("button", { name: "Open folder" }),
        ).not.toBeDisabled(),
      );
      expect(dialogPanel).toHaveTextContent("~/ConfirmedCustom");
      renderedDialog.unmount();
    } finally {
      if (origVisibilityDesc) {
        Object.defineProperty(document, "visibilityState", origVisibilityDesc);
      } else {
        delete (document as { visibilityState?: unknown }).visibilityState;
      }
      (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
    }
  });
});
