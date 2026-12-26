import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type {
  RecoverySnapshotDiffResponse,
  RecoverySnapshotSummary,
  VaultMirrorClient,
  VaultMirrorFileDetail,
  VaultMirrorPolicy,
  VaultMirrorTreeEntry,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { translate } from "@/i18n/language";

import { RecoveryTimelinePanel } from "./recovery-timeline-panel";
import { VaultMirrorBrowser } from "./vault-mirror-browser";
import { vaultRecoveryMessages as m } from "./vault-recovery.messages";

function createClient() {
  return new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
}

function makeFakeVaultClient(): VaultMirrorClient {
  const diff: RecoverySnapshotDiffResponse = {
    added_total: 0,
    compare_to: "current",
    files: [],
    removed_total: 0,
    snapshot_id: "snap_a",
  };
  const fileDetail: VaultMirrorFileDetail = {
    added_lines: 0,
    authority_content: "# Authority",
    diff_hunks: [],
    disk_content: "# Authority",
    entry: {
      apply_back_blocked: false,
      asset_kind: "rules",
      authority_sha256: "aaaa",
      base_revision: "1",
      disk_sha256: "aaaa",
      editable: true,
      redaction_count: 0,
      relative_path: "profile/RULES.md",
      size_bytes: 128,
      sync_status: "synced",
      updated_at: "2026-12-20T10:00:00Z",
    },
    redactions: [],
    removed_lines: 0,
  };
  return {
    applyEdits: vi.fn(),
    createSnapshot: vi.fn(),
    deleteSnapshot: vi.fn(),
    diffSnapshot: vi.fn().mockResolvedValue(diff),
    discardEdits: vi.fn(),
    getFile: vi.fn().mockResolvedValue(fileDetail),
    getStatus: vi.fn(),
    getTree: vi.fn(),
    listSnapshots: vi.fn(),
    restoreSnapshot: vi.fn(),
    syncNow: vi.fn(),
    updateSettings: vi.fn(),
    updateSnapshot: vi.fn(),
  } as unknown as VaultMirrorClient;
}

const snapA: RecoverySnapshotSummary = {
  asset_count: 3,
  assets_summary: [],
  composite_sha256: "aaaaaaaaaaaaaaaa",
  created_at: "2026-12-20T09:00:00Z",
  id: "snap_tenant_a_001",
  note: "Tenant A checkpoint",
  pinned: false,
  redaction_count: 0,
  scope: "workspace",
  total_bytes: 1024,
  trigger: "manual",
};

const snapB: RecoverySnapshotSummary = {
  asset_count: 5,
  assets_summary: [],
  composite_sha256: "bbbbbbbbbbbbbbbb",
  created_at: "2026-12-21T09:00:00Z",
  id: "snap_tenant_b_001",
  note: "Tenant B checkpoint",
  pinned: false,
  redaction_count: 0,
  scope: "workspace",
  total_bytes: 2048,
  trigger: "manual",
};

const policyA: VaultMirrorPolicy = {
  auto_sync: true,
  debounce_ms: 1500,
  max_snapshots: 200,
  max_total_bytes: 100 * 1024 * 1024,
  retention_days: 30,
};

const policyB: VaultMirrorPolicy = {
  auto_sync: false,
  debounce_ms: 3000,
  max_snapshots: 50,
  max_total_bytes: 50 * 1024 * 1024,
  retention_days: 14,
};

const entriesA: VaultMirrorTreeEntry[] = [
  {
    apply_back_blocked: false,
    asset_kind: "rules",
    authority_sha256: "aaaa",
    base_revision: "1",
    disk_sha256: "aaaa",
    editable: true,
    redaction_count: 0,
    relative_path: "profile/RULES.md",
    size_bytes: 128,
    sync_status: "synced",
    updated_at: "2026-12-20T10:00:00Z",
  },
];

describe("Vault Recovery panels cross-tenant and cross-vault state isolation", () => {
  it.each([m.snapshotRestoreAction, m.snapshotDeleteAction])(
    "does not reopen a confirmation when the selected snapshot returns (%s)",
    (action) => {
      const client = makeFakeVaultClient();
      const queryClient = createClient();
      const onAction = vi.fn();
      const onOtherAction = vi.fn();
      const restoring = action === m.snapshotRestoreAction;
      const view = (snapshot: RecoverySnapshotSummary) => (
        <QueryClientProvider client={queryClient}>
          <RecoveryTimelinePanel
            client={client}
            deletePending={false}
            isExpert={false}
            isLoading={false}
            onDeleteSnapshot={restoring ? onOtherAction : onAction}
            onRestoreSnapshot={restoring ? onAction : onOtherAction}
            onSelectSnapshot={vi.fn()}
            onTogglePin={vi.fn()}
            onTriggerFilterChange={vi.fn()}
            restorePending={false}
            selectedSnapshotId={snapA.id}
            snapshots={[snapshot]}
            tenantId="tenant-a"
            triggerFilter=""
          />
        </QueryClientProvider>
      );
      const { rerender } = render(view(snapA));
      const trigger = () =>
        screen.getByRole("button", { name: translate(action) });
      const dialogButton = (name: string) =>
        within(screen.getByRole("dialog")).getByRole("button", { name });
      const confirm = translate(
        restoring ? m.snapshotRestoreConfirm : m.snapshotDeleteConfirm,
      );
      expect(trigger()).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(trigger());
      expect(screen.getByRole("dialog")).toBeVisible();
      expect(dialogButton(confirm)).toHaveAttribute("data-voice-risk", "never");
      rerender(view(snapB));
      expect(screen.queryByRole("dialog")).toBeNull();
      rerender(view(snapA));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(onAction).not.toHaveBeenCalled();
      expect(onOtherAction).not.toHaveBeenCalled();

      // A fresh confirmation must use the visible fallback, not the missing selection.
      rerender(view(snapB));
      fireEvent.click(trigger());
      fireEvent.click(dialogButton(translate(m.cancel)));
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(trigger());
      expect(onAction).not.toHaveBeenCalled();
      fireEvent.click(dialogButton(confirm));
      expect(onAction).toHaveBeenCalledExactlyOnceWith(snapB.id);
      expect(onOtherAction).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("RecoveryTimelinePanel closes open restore confirmation dialog on tenant or snapshot switch", async () => {
    const client = makeFakeVaultClient();
    const queryClient = createClient();
    const onRestore = vi.fn().mockResolvedValue(undefined);
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onTogglePin = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <RecoveryTimelinePanel
          client={client}
          deletePending={false}
          isExpert={false}
          isLoading={false}
          onDeleteSnapshot={onDelete}
          onRestoreSnapshot={onRestore}
          onSelectSnapshot={vi.fn()}
          onTogglePin={onTogglePin}
          onTriggerFilterChange={vi.fn()}
          restorePending={false}
          selectedSnapshotId={snapA.id}
          snapshots={[snapA]}
          tenantId="tenant-a"
          triggerFilter=""
        />
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: translate(m.snapshotRestoreAction) }),
    );
    expect(
      screen.getByRole("dialog", { name: translate(m.snapshotRestoreTitle) }),
    ).toBeInTheDocument();

    // Switching tenant immediately dismisses Tenant A's rollback confirmation modal.
    rerender(
      <QueryClientProvider client={queryClient}>
        <RecoveryTimelinePanel
          client={client}
          deletePending={false}
          isExpert={false}
          isLoading={false}
          onDeleteSnapshot={onDelete}
          onRestoreSnapshot={onRestore}
          onSelectSnapshot={vi.fn()}
          onTogglePin={onTogglePin}
          onTriggerFilterChange={vi.fn()}
          restorePending={false}
          selectedSnapshotId={snapB.id}
          snapshots={[snapB]}
          tenantId="tenant-b"
          triggerFilter=""
        />
      </QueryClientProvider>,
    );

    expect(
      screen.queryByRole("dialog", { name: translate(m.snapshotRestoreTitle) }),
    ).not.toBeInTheDocument();
  });

  it("VaultMirrorBrowser resets search filter and policy drafts on tenant/vault switch", async () => {
    const client = makeFakeVaultClient();
    const queryClient = createClient();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <VaultMirrorBrowser
          applyPending={false}
          blockedSecrets={[]}
          canRevealOnDesktop={false}
          client={client}
          discardPending={false}
          entries={entriesA}
          isExpert
          localMirrorPath="/vaults/tenant-a"
          onApply={vi.fn().mockResolvedValue(undefined)}
          onDiscard={vi.fn().mockResolvedValue(undefined)}
          onSavePolicy={vi.fn().mockResolvedValue(undefined)}
          onSelectPath={vi.fn()}
          policy={policyA}
          policySaving={false}
          selectedPath="profile/RULES.md"
          tenantId="tenant-a"
        />
      </QueryClientProvider>,
    );

    const searchInput = screen.getByLabelText(
      translate(m.mirrorSearchPlaceholder),
    );
    fireEvent.change(searchInput, { target: { value: "SOUL.md" } });
    expect(searchInput).toHaveValue("SOUL.md");

    const debounceInput = screen.getByLabelText(
      translate(m.expertDebounceLabel),
    );
    fireEvent.change(debounceInput, { target: { value: "9999" } });
    expect(debounceInput).toHaveValue(9999);

    // Switch tenant/vault: search query and policy form drafts must cleanly reset.
    rerender(
      <QueryClientProvider client={queryClient}>
        <VaultMirrorBrowser
          applyPending={false}
          blockedSecrets={[]}
          canRevealOnDesktop={false}
          client={client}
          discardPending={false}
          entries={entriesA}
          isExpert
          localMirrorPath="/vaults/tenant-b"
          onApply={vi.fn().mockResolvedValue(undefined)}
          onDiscard={vi.fn().mockResolvedValue(undefined)}
          onSavePolicy={vi.fn().mockResolvedValue(undefined)}
          onSelectPath={vi.fn()}
          policy={policyB}
          policySaving={false}
          selectedPath="profile/RULES.md"
          tenantId="tenant-b"
        />
      </QueryClientProvider>,
    );

    expect(
      screen.getByLabelText(translate(m.mirrorSearchPlaceholder)),
    ).toHaveValue("");
    expect(screen.getByLabelText(translate(m.expertDebounceLabel))).toHaveValue(
      3000,
    );
  });
});
