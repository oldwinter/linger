// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhHistoryShard from "@/i18n/locales/lingerx/storage-history-reclaim.zh-CN.json";

import type {
  HistoryReclaimBridgeApi,
  HistoryReclaimExecuteResult,
  HistoryReclaimIdleDays,
  HistoryReclaimPreview,
} from "./storage-history-reclaim-client";
import { StorageHistoryReclaimPanel } from "./storage-history-reclaim-panel";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function makePreview(
  idleDays: HistoryReclaimIdleDays = 14,
  overrides: Partial<HistoryReclaimPreview> = {},
): HistoryReclaimPreview {
  return {
    scannedAtMs: 1_798_286_400_000,
    idleDays,
    incomplete: false,
    policy: {
      enabled: false,
      idleDays,
    },
    staleCaches: {
      reclaimableBytes: 4.2 * GB,
      emptyDirCount: 18,
      cleanWorktreeCount: 4,
      cacheDirCount: 9,
      skippedDirtyWorktreeCount: 2,
      skippedActiveCount: 1,
      items: [],
    },
    archivedTasks: {
      totalBytes: 18.5 * GB,
      reclaimableBytes: 12.0 * GB,
      eligibleCount: 2,
      protectedCount: 2,
      items: [
        {
          id: "tenants/t1/agents/a1/rooms/r1/tasks/workitem_alpha",
          taskId: "workitem_alpha",
          label: "Task alpha",
          bytes: 8.5 * GB,
          idleDays: 28,
          updatedAtMs: 1_795_867_200_000,
          lockedOrActive: false,
          hasDirtyWorktree: false,
          dirtyWorktreeCount: 0,
          hasBoundLink: true,
          eligible: true,
        },
        {
          id: "tenants/t1/agents/a1/rooms/r1/tasks/workitem_beta",
          taskId: "workitem_beta",
          label: "Task beta",
          bytes: 3.5 * GB,
          idleDays: 19,
          updatedAtMs: 1_796_644_800_000,
          lockedOrActive: false,
          hasDirtyWorktree: false,
          dirtyWorktreeCount: 0,
          hasBoundLink: false,
          eligible: true,
        },
        {
          id: "tenants/t1/agents/a2/rooms/r1/tasks/workitem_dirty",
          taskId: "workitem_dirty",
          label: "Task dirty",
          bytes: 4.5 * GB,
          idleDays: 21,
          updatedAtMs: 1_796_472_000_000,
          lockedOrActive: false,
          hasDirtyWorktree: true,
          dirtyWorktreeCount: 1,
          hasBoundLink: false,
          eligible: false,
          protectedReason: "dirty_worktree",
        },
        {
          id: "tenants/t1/agents/a3/rooms/r1/tasks/workitem_running",
          taskId: "workitem_running",
          label: "Task running",
          bytes: 2.0 * GB,
          idleDays: 15,
          updatedAtMs: 1_796_990_400_000,
          lockedOrActive: true,
          hasDirtyWorktree: false,
          dirtyWorktreeCount: 0,
          hasBoundLink: false,
          eligible: false,
          protectedReason: "active_or_locked",
        },
      ],
    },
    contextViews: {
      totalBytes: 6.4 * GB,
      reclaimableBytes: 5.9 * GB,
      projectionCacheBytes: 3.1 * GB,
      migratedLegacyBytes: 1.8 * GB,
      unmigratedLegacyBytes: 1.0 * GB,
      eligibleCount: 3,
      protectedCount: 0,
      items: [
        {
          id: "cv_cache:hash01",
          kind: "projection_caches",
          viewHash: "hash01",
          label: "Researcher · hash01",
          bytes: 3.1 * GB,
          idleDays: 24,
          updatedAtMs: 1_796_212_800_000,
          lockedOrActive: false,
          migrated: true,
          defaultSuggested: true,
          requiresExplicitSelection: false,
          eligible: true,
        },
        {
          id: "cv_legacy:hash02",
          kind: "migrated_legacy_playground",
          viewHash: "hash02",
          label: "Writer · hash02",
          bytes: 1.8 * GB,
          idleDays: 22,
          updatedAtMs: 1_796_385_600_000,
          lockedOrActive: false,
          migrated: true,
          defaultSuggested: true,
          requiresExplicitSelection: false,
          eligible: true,
        },
        {
          id: "cv_legacy:hash03",
          kind: "unmigrated_legacy_playground",
          viewHash: "hash03",
          label: "Legacy · hash03",
          bytes: 1.0 * GB,
          idleDays: 35,
          updatedAtMs: 1_795_262_400_000,
          lockedOrActive: false,
          migrated: false,
          defaultSuggested: false,
          requiresExplicitSelection: true,
          eligible: true,
        },
        {
          id: "cv_explicit:hash02/playground/.previous-context",
          kind: "protected_legacy_artifact",
          viewHash: "hash02",
          label: "Writer · hash02 (previous backup)",
          bytes: 512 * MB,
          idleDays: 22,
          updatedAtMs: 1_796_385_600_000,
          lockedOrActive: false,
          migrated: false,
          defaultSuggested: false,
          requiresExplicitSelection: true,
          eligible: true,
        },
      ],
    },
    ...overrides,
  };
}

function renderPanel(
  api: HistoryReclaimBridgeApi,
  initialPreview?: HistoryReclaimPreview,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <StorageHistoryReclaimPanel
        api={api}
        desktopSummary={
          initialPreview
            ? ({
                scannedAtMs: initialPreview.scannedAtMs,
                cached: false,
                disk: {
                  available: true,
                  totalBytes: 500 * GB,
                  freeBytes: 120 * GB,
                  availableBytes: 120 * GB,
                  usedBytes: 380 * GB,
                },
                totalLingerBytes: 40 * GB,
                totalReclaimableBytes: 4.2 * GB,
                daemonStatus: "online",
                activeOperationsCount: 0,
                buckets: {
                  libraryBytes: 5 * GB,
                  assistantsBytes: 30 * GB,
                  modelsBytes: 3 * GB,
                  databaseBackupsBytes: 1 * GB,
                  logsPreviewsBytes: 1 * GB,
                  reclaimableBytes: 4.2 * GB,
                  userWorkspaceBytes: 2 * GB,
                },
                entries: [],
                daemonContexts: [],
                historyReclaim: initialPreview,
              } as never)
            : undefined
        }
        isDesktopAvailable
        tenantId="tenant-test"
      />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("StorageHistoryReclaimPanel", () => {
  it("keeps the last preview threshold when a replacement preview is unavailable", async () => {
    const executeReclaim = vi.fn(async () => ({}));
    renderPanel(
      {
        fetchPreview: vi.fn(async () => undefined),
        updatePolicy: vi.fn(async () => ({})),
        executeReclaim,
      },
      makePreview(14),
    );
    fireEvent.click(screen.getByTestId("history-reclaim-threshold-7"));
    await screen.findByTestId("history-reclaim-error");
    fireEvent.click(
      screen.getByTestId("history-archived-checkbox-workitem_alpha"),
    );
    fireEvent.click(screen.getByTestId("history-archived-move-trash-button"));
    await waitFor(() =>
      expect(executeReclaim).toHaveBeenCalledWith(
        expect.objectContaining({ idleDays: 14 }),
      ),
    );
  });

  it("does not repeatedly poll a legacy bridge when there is no history route", async () => {
    const original = Object.getOwnPropertyDescriptor(window, "lingerDesktop");
    const getSummary = vi.fn(async () => ({}));
    Object.defineProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        storageManager: { getSummary, cleanup: vi.fn() },
      },
    });
    try {
      const queryClient = new QueryClient();
      const panel = (busy: boolean) => (
        <QueryClientProvider client={queryClient}>
          <StorageHistoryReclaimPanel
            tenantId="tenant-old"
            isDesktopAvailable
            busy={busy}
          />
        </QueryClientProvider>
      );
      const view = render(panel(false));
      await waitFor(() => expect(getSummary).toHaveBeenCalled());
      view.rerender(panel(true));
      expect(getSummary).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(window, "lingerDesktop", original);
      else Reflect.deleteProperty(window, "lingerDesktop");
    }
  });

  it("renders default-OFF auto-hygiene toggle, switches idle thresholds, and disables protected items", async () => {
    const fetchPreview = vi.fn(async (days: HistoryReclaimIdleDays) =>
      makePreview(days),
    );
    const updatePolicy = vi.fn(async (req) => ({
      policy: {
        enabled: req.enabled ?? false,
        idleDays: req.idleDays ?? 14,
      },
    }));
    const executeReclaim = vi.fn(async () => ({}));

    renderPanel(
      { fetchPreview, updatePolicy, executeReclaim },
      makePreview(14),
    );

    const toggle = screen.getByTestId("history-reclaim-auto-hygiene-toggle");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    // Protected dirty worktree and running items have disabled checkboxes and warning badges.
    const dirtyCheckbox = screen.getByTestId<HTMLInputElement>(
      "history-archived-checkbox-workitem_dirty",
    );
    const runningCheckbox = screen.getByTestId<HTMLInputElement>(
      "history-archived-checkbox-workitem_running",
    );
    const eligibleCheckbox = screen.getByTestId<HTMLInputElement>(
      "history-archived-checkbox-workitem_alpha",
    );

    expect(dirtyCheckbox.disabled).toBe(true);
    expect(runningCheckbox.disabled).toBe(true);
    expect(eligibleCheckbox.disabled).toBe(false);
    expect(
      screen.getByTestId("history-archived-badge-workitem_dirty").textContent,
    ).toContain("Unsaved changes");
    expect(
      screen.getByTestId("history-archived-badge-workitem_running").textContent,
    ).toContain("Running");

    // Switch idle threshold to 30 days.
    fireEvent.click(screen.getByTestId("history-reclaim-threshold-30"));
    await waitFor(() => {
      expect(fetchPreview).toHaveBeenCalledWith(30);
    });

    // Opt-in auto-hygiene toggle sends enabled: true with current idleDays.
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(updatePolicy).toHaveBeenCalledWith({
        enabled: true,
        idleDays: 30,
      });
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("moves selected archived tasks to OS Trash by default and displays receipt", async () => {
    const postPreview = makePreview(14, {
      archivedTasks: {
        totalBytes: 10.0 * GB,
        reclaimableBytes: 3.5 * GB,
        eligibleCount: 1,
        protectedCount: 2,
        items: makePreview(14).archivedTasks.items.filter(
          (i) => i.taskId !== "workitem_alpha",
        ),
      },
    });
    const result: HistoryReclaimExecuteResult = {
      mode: "trash",
      idleDays: 14,
      freedBytes: 0,
      trashedBytes: 8.5 * GB,
      quarantinedBytes: 0,
      cleanedItems: 0,
      trashedItems: 1,
      quarantinedItems: 0,
      skippedItems: 1,
      skippedActiveItems: 0,
      skippedDirtyWorktrees: 1,
      unlinkedSymlinks: 1,
      prunedLinkRows: 1,
      incomplete: false,
      errors: [],
      results: [],
      preview: postPreview,
    };
    const executeReclaim = vi.fn(async () => ({ result }));

    renderPanel(
      {
        fetchPreview: vi.fn(async () => makePreview(14)),
        updatePolicy: vi.fn(async () => ({})),
        executeReclaim,
      },
      makePreview(14),
    );

    fireEvent.click(
      screen.getByTestId("history-archived-checkbox-workitem_alpha"),
    );
    fireEvent.click(screen.getByTestId("history-archived-move-trash-button"));

    await waitFor(() => {
      expect(executeReclaim).toHaveBeenCalledWith({
        categories: ["task_workspaces_archived"],
        idleDays: 14,
        mode: "trash",
        selectedItemIds: ["tenants/t1/agents/a1/rooms/r1/tasks/workitem_alpha"],
      });
    });

    const receipt = await screen.findByTestId("history-reclaim-receipt");
    expect(receipt.textContent).toContain("Trash");
    expect(
      screen.getByTestId("history-reclaim-receipt-skipped").textContent,
    ).toContain("1");
  });

  it("reports skipped items outside the active and dirty subsets", async () => {
    renderPanel(
      {
        fetchPreview: vi.fn(async () => makePreview(14)),
        updatePolicy: vi.fn(async () => ({})),
        executeReclaim: vi.fn(async () => ({
          result: {
            mode: "trash" as const,
            idleDays: 14 as const,
            freedBytes: 0,
            trashedBytes: 0,
            quarantinedBytes: 0,
            cleanedItems: 0,
            trashedItems: 0,
            quarantinedItems: 0,
            skippedItems: 1,
            skippedActiveItems: 0,
            skippedDirtyWorktrees: 0,
            unlinkedSymlinks: 0,
            prunedLinkRows: 0,
            incomplete: false,
            errors: [],
            results: [],
          },
        })),
      },
      makePreview(14),
    );
    fireEvent.click(
      screen.getByTestId("history-archived-checkbox-workitem_alpha"),
    );
    fireEvent.click(screen.getByTestId("history-archived-move-trash-button"));
    const receipt = await screen.findByTestId("history-reclaim-receipt");
    expect(receipt.textContent).not.toContain("Historical cleanup complete");
    expect(
      screen.getByTestId("history-reclaim-receipt-skipped").textContent,
    ).toContain("1");
  });

  it("requires explicit confirmation modal before permanent delete and separates explicit context items", async () => {
    const executeReclaim = vi.fn(async () => ({
      result: {
        mode: "permanent" as const,
        idleDays: 14 as const,
        freedBytes: 4.9 * GB,
        trashedBytes: 0,
        quarantinedBytes: 0,
        cleanedItems: 2,
        trashedItems: 0,
        quarantinedItems: 0,
        skippedItems: 0,
        skippedActiveItems: 0,
        skippedDirtyWorktrees: 0,
        unlinkedSymlinks: 0,
        prunedLinkRows: 0,
        incomplete: false,
        errors: [],
        results: [],
      },
    }));

    renderPanel(
      {
        fetchPreview: vi.fn(async () => makePreview(14)),
        updatePolicy: vi.fn(async () => ({})),
        executeReclaim,
      },
      makePreview(14),
    );

    // Select suggested context views -> MUST select only defaultSuggested items (not unmigrated or previous-context).
    fireEvent.click(screen.getByTestId("history-context-select-suggested"));
    expect(
      screen.getByTestId<HTMLInputElement>(
        "history-context-checkbox-cv_cache:hash01",
      ).checked,
    ).toBe(true);
    expect(
      screen.getByTestId<HTMLInputElement>(
        "history-context-checkbox-cv_legacy:hash02",
      ).checked,
    ).toBe(true);
    expect(
      screen.getByTestId<HTMLInputElement>(
        "history-context-checkbox-cv_legacy:hash03",
      ).checked,
    ).toBe(false);
    expect(
      screen.getByTestId<HTMLInputElement>(
        "history-context-checkbox-cv_explicit:hash02/playground/.previous-context",
      ).checked,
    ).toBe(false);

    // Explicitly check unmigrated item too.
    fireEvent.click(
      screen.getByTestId("history-context-checkbox-cv_legacy:hash03"),
    );

    // Clicking Delete permanently opens confirmation modal without executing immediately.
    fireEvent.click(
      screen.getByTestId("history-context-delete-permanent-button"),
    );
    expect(executeReclaim).not.toHaveBeenCalled();

    // Cancel closes modal without executing.
    fireEvent.click(screen.getByTestId("history-confirm-permanent-cancel"));
    expect(executeReclaim).not.toHaveBeenCalled();

    // Open again and confirm -> sends mode="permanent", confirmPermanent=true, and routes unmigrated to explicitItemIds.
    fireEvent.click(
      screen.getByTestId("history-context-delete-permanent-button"),
    );
    fireEvent.click(screen.getByTestId("history-confirm-permanent-proceed"));

    await waitFor(() => {
      expect(executeReclaim).toHaveBeenCalledWith({
        categories: ["context_views_reclaimable"],
        idleDays: 14,
        mode: "permanent",
        confirmPermanent: true,
        selectedItemIds: ["cv_cache:hash01", "cv_legacy:hash02"],
        explicitItemIds: ["cv_legacy:hash03"],
      });
    });
  });

  it("renders plain everyday zh-CN copy without developer jargon", async () => {
    await setLanguage("zh-CN");
    const root = renderPanel(
      {
        fetchPreview: vi.fn(async () => makePreview(14)),
        updatePolicy: vi.fn(async () => ({})),
        executeReclaim: vi.fn(async () => ({})),
      },
      makePreview(14),
    );
    await waitFor(() => {
      expect(zhHistoryShard.storageHistoryReclaim.sectionTitle).toBeTruthy();
    });
    const text = root.container.textContent ?? "";
    expect(text).not.toMatch(
      /\b(git|worktree|sqlite|symlink|context-views|task-workspaces)\b/i,
    );
  });

  it("ignores stale out-of-order fetchPreview responses during rapid threshold switching (P2-2)", async () => {
    let resolve7!: (value: HistoryReclaimPreview) => void;
    let resolve30!: (value: HistoryReclaimPreview) => void;
    const p7 = new Promise<HistoryReclaimPreview>((resolve) => {
      resolve7 = resolve;
    });
    const p30 = new Promise<HistoryReclaimPreview>((resolve) => {
      resolve30 = resolve;
    });

    const fetchPreview = vi.fn((days: HistoryReclaimIdleDays) => {
      if (days === 7) return p7;
      if (days === 30) return p30;
      return Promise.resolve(makePreview(days));
    });

    renderPanel(
      {
        fetchPreview,
        updatePolicy: vi.fn(async () => ({})),
        executeReclaim: vi.fn(async () => ({})),
      },
      makePreview(14),
    );

    // Rapidly click 7 days, then 30 days before 7 days resolves.
    fireEvent.click(screen.getByTestId("history-reclaim-threshold-7"));
    fireEvent.click(screen.getByTestId("history-reclaim-threshold-30"));

    expect(fetchPreview).toHaveBeenCalledWith(7);
    expect(fetchPreview).toHaveBeenCalledWith(30);

    // Resolve the newer 30-day request FIRST with a distinct task label.
    resolve30(
      makePreview(30, {
        archivedTasks: {
          totalBytes: 5 * GB,
          reclaimableBytes: 5 * GB,
          eligibleCount: 1,
          protectedCount: 0,
          items: [
            {
              id: "tenants/t1/agents/a1/rooms/r1/tasks/workitem_only_30d",
              taskId: "workitem_only_30d",
              label: "Task 30d Winner",
              bytes: 5 * GB,
              idleDays: 45,
              updatedAtMs: 1_794_000_000_000,
              lockedOrActive: false,
              hasDirtyWorktree: false,
              dirtyWorktreeCount: 0,
              hasBoundLink: false,
              eligible: true,
            },
          ],
        },
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("history-archived-row-workitem_only_30d"),
      ).toBeTruthy();
    });

    // Now resolve the older 7-day request LATE — it MUST be ignored and never overwrite 30d!
    resolve7(
      makePreview(7, {
        archivedTasks: {
          totalBytes: 9 * GB,
          reclaimableBytes: 9 * GB,
          eligibleCount: 1,
          protectedCount: 0,
          items: [
            {
              id: "tenants/t1/agents/a1/rooms/r1/tasks/workitem_stale_7d",
              taskId: "workitem_stale_7d",
              label: "Task 7d Stale",
              bytes: 9 * GB,
              idleDays: 9,
              updatedAtMs: 1_797_000_000_000,
              lockedOrActive: false,
              hasDirtyWorktree: false,
              dirtyWorktreeCount: 0,
              hasBoundLink: false,
              eligible: true,
            },
          ],
        },
      }),
    );

    // Flush microtasks and verify 30d preview remains authoritative.
    await new Promise((r) => setTimeout(r, 20));
    expect(
      screen.getByTestId("history-archived-row-workitem_only_30d"),
    ).toBeTruthy();
    expect(
      screen.queryByTestId("history-archived-row-workitem_stale_7d"),
    ).toBeNull();
  });
});
