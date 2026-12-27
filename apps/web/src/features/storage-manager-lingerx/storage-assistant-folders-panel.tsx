import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Folder01Icon,
  FolderOpenIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgentAvatarRecord } from "@/features/rooms/members/actor-avatar-image";
import { resolveAgentAvatarKey } from "@/features/rooms/members/agent-avatar";
import { AgentAvatarPortrait } from "@/features/rooms/members/agent-avatar-portrait";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatFriendlyHomePath,
  formatStorageBytes,
  resolveAssistantFolderAvailability,
  resolveAssistantWorkspaceErrorMessage,
  type AllowedAssistantWorkspaceOpenTarget,
  type AssistantWorkspaceMigrationStatus,
  type DesktopAssistantDropInboxStatus,
  type DesktopAssistantDropInboxUpdateRequest,
  type DesktopAssistantWorkspaceItem,
  type DesktopAssistantWorkspacesSummary,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

const LazyDropInboxRulesDialog = lazy(
  () => import("./drop-inbox-rules-dialog"),
);

export interface AssistantMigrationReceipt {
  readonly agentId: string;
  readonly agentName: string;
  readonly migrationId?: string;
  readonly status?: AssistantWorkspaceMigrationStatus;
  readonly destinationPath?: string;
  readonly copiedFiles: number;
  readonly copiedBytes: number;
  readonly skippedItems: number;
  readonly errorCodes: readonly string[];
  readonly errors: readonly string[];
}

export interface AssistantMigrationConfirmPayload {
  readonly agentId: string;
  readonly displayName: string;
  readonly expectedConfigRevision?: number;
  readonly expectedTargetPath: string;
}

interface MergedAssistantRow {
  readonly rowKey: string;
  /** Runtime `agent_management_id` used for all Daemon/Desktop folder calls; empty if unavailable. */
  readonly agentId: string;
  /** Actor ID used exclusively for avatar display lookup (NEVER sent as runtime agentId). */
  readonly avatarActorId: string;
  readonly canManageFolder: boolean;
  readonly allocationUnavailable: boolean;
  readonly unavailableCode?: string;
  readonly displayName: string;
  readonly folderName: string;
  readonly effectivePath: string;
  readonly isCustomOverride: boolean;
  readonly exists: boolean;
  readonly bytes: number;
  readonly entryCount: number;
  readonly incomplete: boolean;
  readonly activeTask: boolean;
  readonly legacy: {
    readonly hasLegacyOutputs: boolean;
    readonly bytes: number;
    readonly fileCount: number;
    readonly incomplete: boolean;
    readonly legacyPath?: string;
    readonly lastMigratedAtMs?: number;
  };
}

interface FrozenMigrationTarget {
  readonly row: MergedAssistantRow;
  readonly expectedConfigRevision?: number;
  readonly expectedTargetPath: string;
  readonly tenantId: string;
}

export interface StorageAssistantFoldersPanelProps {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly busyActionKey: string | null;
  readonly isDesktopAvailable: boolean;
  readonly loading: boolean;
  readonly loadError: boolean;
  readonly migrationReceipt: AssistantMigrationReceipt | null;
  readonly mode: "simple" | "expert";
  readonly onClearOverride: (agentId: string, displayName: string) => void;
  readonly onConfigureDropInbox?: (
    request: DesktopAssistantDropInboxUpdateRequest,
  ) => Promise<DesktopAssistantDropInboxStatus>;
  readonly onDismissMigrationReceipt: () => void;
  readonly onGetDropInbox?: (request: {
    readonly agentId: string;
  }) => Promise<DesktopAssistantDropInboxStatus>;
  readonly onMigrateLegacy: (
    payload: AssistantMigrationConfirmPayload,
  ) => Promise<void>;
  readonly onOpenFolder: (
    target: AllowedAssistantWorkspaceOpenTarget,
    agentId?: string,
    displayName?: string,
    migrationId?: string,
  ) => void;
  readonly onPickDefaultRoot: () => void;
  readonly onPickOverride: (agentId: string, displayName: string) => void;
  readonly onResetDefaultRoot: () => void;
  readonly onRetry: () => void;
  readonly summary: DesktopAssistantWorkspacesSummary | undefined;
  readonly tenantId: string;
}

function AssistantRowAvatar({
  actorId,
  displayName,
}: {
  readonly actorId: string;
  readonly displayName: string;
}) {
  const record = useAgentAvatarRecord(actorId);
  const avatarKey = resolveAgentAvatarKey({
    actorId,
    name: displayName,
    storedKey: record?.avatarKey,
  });
  return (
    <span className="inline-flex size-8 shrink-0 overflow-hidden rounded-lg">
      <AgentAvatarPortrait
        avatarKey={avatarKey}
        className="size-full"
        fallbackSeed={actorId}
        image={record?.image}
      />
    </span>
  );
}

function sanitizeFallbackFolderSegment(raw: string): string {
  const cleaned = raw
    .replace(/[/\\:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "Assistant";
}

function joinFriendlyChildPath(rootPath: string, childName: string): string {
  const cleanRoot = rootPath.replace(/[\\/]+$/u, "");
  const sep = cleanRoot.includes("\\") ? "\\" : "/";
  return `${cleanRoot}${sep}${childName}`;
}

export function StorageAssistantFoldersPanel({
  agents,
  busyActionKey,
  isDesktopAvailable,
  loading,
  loadError,
  migrationReceipt,
  mode,
  onClearOverride,
  onConfigureDropInbox,
  onDismissMigrationReceipt,
  onGetDropInbox,
  onMigrateLegacy,
  onOpenFolder,
  onPickDefaultRoot,
  onPickOverride,
  onResetDefaultRoot,
  onRetry,
  summary,
  tenantId,
}: StorageAssistantFoldersPanelProps) {
  const t = useT();
  const [expandedRowKeys, setExpandedRowKeys] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [frozenMigrate, setFrozenMigrate] =
    useState<FrozenMigrationTarget | null>(null);
  const [migratingInDialog, setMigratingInDialog] = useState(false);
  const [dropRulesTarget, setDropRulesTarget] = useState<{
    readonly row: MergedAssistantRow;
    readonly tenantId: string;
  } | null>(null);

  // Clear assistant dialogs when switching tenants.
  useEffect(() => {
    setFrozenMigrate(null);
    setMigratingInDialog(false);
    setDropRulesTarget(null);
  }, [tenantId]);

  const activeDropRulesTarget =
    dropRulesTarget?.tenantId === tenantId ? dropRulesTarget.row : null;

  const mergedRows = useMemo<readonly MergedAssistantRow[]>(() => {
    const byManagementId = new Map<string, DesktopAssistantWorkspaceItem>();
    for (const item of summary?.assistants ?? []) {
      byManagementId.set(item.agentId, item);
    }
    const defaultRoot = summary?.effectiveDefaultRoot ?? "~/LingerX/Assistants";
    const rows: MergedAssistantRow[] = [];
    const seenManagementIds = new Set<string>();

    for (const agent of agents) {
      const managementId =
        typeof agent.agent_management_id === "string"
          ? agent.agent_management_id.trim()
          : "";
      const displayName = actorDisplayName(agent.actor, t);
      if (!managementId) {
        // Never fall back to actor.id for runtime/folder operations.
        const fallbackFolder = displayName.trim() || agent.actor.id;
        rows.push({
          rowKey: `unmanaged:${agent.actor.id}`,
          agentId: "",
          avatarActorId: agent.actor.id,
          canManageFolder: false,
          allocationUnavailable: false,
          displayName,
          folderName: fallbackFolder,
          effectivePath: joinFriendlyChildPath(defaultRoot, fallbackFolder),
          isCustomOverride: false,
          exists: false,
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
        });
        continue;
      }

      seenManagementIds.add(managementId);
      const local = byManagementId.get(managementId);
      const availability = resolveAssistantFolderAvailability({
        ...(local ? { item: local } : {}),
        ...(summary?.daemonStatus
          ? { summaryDaemonStatus: summary.daemonStatus }
          : {}),
        ...(summary?.syncErrorCode
          ? { summarySyncErrorCode: summary.syncErrorCode }
          : {}),
      });
      const fallbackFolder = sanitizeFallbackFolderSegment(
        displayName.trim() || managementId,
      );
      rows.push({
        rowKey: managementId,
        agentId: managementId,
        avatarActorId: agent.actor.id,
        canManageFolder: true,
        allocationUnavailable: availability.openUnavailable,
        ...(availability.unavailableCode
          ? { unavailableCode: availability.unavailableCode }
          : {}),
        displayName,
        folderName: availability.openUnavailable
          ? ""
          : local?.folderName || fallbackFolder,
        effectivePath: availability.openUnavailable
          ? ""
          : local?.effectivePath ||
            joinFriendlyChildPath(defaultRoot, fallbackFolder),
        isCustomOverride: local?.isCustomOverride === true,
        exists: local?.exists === true,
        bytes: local?.bytes ?? 0,
        entryCount: local?.entryCount ?? 0,
        incomplete: local?.incomplete === true,
        activeTask: local?.activeTask === true,
        legacy: {
          hasLegacyOutputs: local?.legacy.hasLegacyOutputs === true,
          bytes: local?.legacy.bytes ?? 0,
          fileCount: local?.legacy.fileCount ?? 0,
          incomplete: local?.legacy.incomplete === true,
          ...(local?.legacy.legacyPath
            ? { legacyPath: local.legacy.legacyPath }
            : {}),
          ...(local?.legacy.lastMigratedAtMs
            ? { lastMigratedAtMs: local.legacy.lastMigratedAtMs }
            : {}),
        },
      });
    }

    for (const local of summary?.assistants ?? []) {
      if (seenManagementIds.has(local.agentId)) continue;
      const availability = resolveAssistantFolderAvailability({
        item: local,
        ...(summary?.daemonStatus
          ? { summaryDaemonStatus: summary.daemonStatus }
          : {}),
        ...(summary?.syncErrorCode
          ? { summarySyncErrorCode: summary.syncErrorCode }
          : {}),
      });
      rows.push({
        rowKey: local.agentId,
        agentId: local.agentId,
        avatarActorId: local.agentId,
        canManageFolder: true,
        allocationUnavailable: availability.openUnavailable,
        ...(availability.unavailableCode
          ? { unavailableCode: availability.unavailableCode }
          : {}),
        displayName: local.displayName || local.folderName || local.agentId,
        folderName: availability.openUnavailable ? "" : local.folderName,
        effectivePath: availability.openUnavailable ? "" : local.effectivePath,
        isCustomOverride: local.isCustomOverride,
        exists: local.exists,
        bytes: local.bytes,
        entryCount: local.entryCount,
        incomplete: local.incomplete,
        activeTask: local.activeTask,
        legacy: {
          hasLegacyOutputs: local.legacy.hasLegacyOutputs,
          bytes: local.legacy.bytes,
          fileCount: local.legacy.fileCount,
          incomplete: local.legacy.incomplete,
          ...(local.legacy.legacyPath
            ? { legacyPath: local.legacy.legacyPath }
            : {}),
          ...(local.legacy.lastMigratedAtMs
            ? { lastMigratedAtMs: local.legacy.lastMigratedAtMs }
            : {}),
        },
      });
    }
    return rows;
  }, [agents, summary, t]);

  if (!isDesktopAvailable) {
    return (
      <section
        className="flex flex-col items-center gap-2.5 px-5 py-10 text-center"
        data-testid="assistant-folders-web-only"
      >
        <div className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon icon={Folder01Icon} size={20} />
        </div>
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.assistantFoldersWebOnlyTitle)}
        </h3>
        <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
          {t(m.assistantFoldersWebOnlyBody)}
        </p>
      </section>
    );
  }

  if (loading && !summary) {
    return (
      <div
        aria-busy="true"
        className="space-y-3 p-4"
        data-testid="assistant-folders-loading"
      >
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
      </div>
    );
  }

  if (loadError && !summary) {
    return (
      <section
        className="flex flex-col items-center gap-3 px-5 py-10 text-center"
        data-testid="assistant-folders-error"
        role="alert"
      >
        <div className="flex size-10 items-center justify-center rounded-full bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]">
          <Icon icon={Alert02Icon} size={20} />
        </div>
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.assistantFoldersLoadErrorTitle)}
        </h3>
        <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
          {t(m.assistantFoldersLoadErrorBody)}
        </p>
        <Button onClick={onRetry} size="compact" tone="primary" type="button">
          <Icon icon={RefreshIcon} size={13} />
          {t(m.sourceRetry)}
        </Button>
      </section>
    );
  }

  const daemonOffline = summary?.daemonStatus === "offline";
  const summarySyncErrorCode =
    summary?.syncErrorCode && summary.syncErrorCode !== "DAEMON_OFFLINE"
      ? summary.syncErrorCode
      : undefined;
  const hasPendingSync = summary?.hasPendingSync === true;
  const effectiveDefaultPath =
    summary?.effectiveDefaultRoot ?? "~/LingerX/Assistants";
  const displayDefaultPath =
    mode === "expert"
      ? effectiveDefaultPath
      : formatFriendlyHomePath(effectiveDefaultPath);

  const toggleExpanded = (rowKey: string) => {
    setExpandedRowKeys((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
  };

  const openMigrateDialog = (row: MergedAssistantRow) => {
    if (!row.canManageFolder || !row.agentId) return;
    setFrozenMigrate({
      row,
      ...(summary?.configRevision !== undefined
        ? { expectedConfigRevision: summary.configRevision }
        : {}),
      expectedTargetPath: row.effectivePath,
      tenantId,
    });
  };

  const handleConfirmMigrate = async () => {
    if (!frozenMigrate || migratingInDialog) return;
    setMigratingInDialog(true);
    try {
      await onMigrateLegacy({
        agentId: frozenMigrate.row.agentId,
        displayName: frozenMigrate.row.displayName,
        ...(frozenMigrate.expectedConfigRevision !== undefined
          ? { expectedConfigRevision: frozenMigrate.expectedConfigRevision }
          : {}),
        expectedTargetPath: frozenMigrate.expectedTargetPath,
      });
      setFrozenMigrate(null);
    } finally {
      setMigratingInDialog(false);
    }
  };

  const localizedReceiptErrors = migrationReceipt
    ? Array.from(
        new Set(
          (migrationReceipt.errorCodes.length > 0
            ? migrationReceipt.errorCodes
            : migrationReceipt.errors
          ).map((code) => resolveAssistantWorkspaceErrorMessage(code, t)),
        ),
      )
    : [];
  const receiptHasWarnings = localizedReceiptErrors.length > 0;

  return (
    <div className="space-y-4 p-4" data-testid="assistant-folders-panel">
      {/* Default File Save Location Card */}
      <section
        className="rounded-xl border border-border/70 bg-muted/25 p-3.5 sm:p-4"
        data-testid="assistant-default-root-card"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground">
                <Icon icon={FolderOpenIcon} size={14} />
              </span>
              <h3 className="text-sm font-semibold text-foreground">
                {t(m.assistantDefaultLocationTitle)}
              </h3>
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[11px] font-medium",
                  summary?.isCustomDefaultRoot
                    ? "bg-[var(--app-status-info-surface)] text-[var(--app-status-info-text)]"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {t(
                  summary?.isCustomDefaultRoot
                    ? m.assistantCustomBadge
                    : m.assistantDefaultBadge,
                )}
              </span>
              {hasPendingSync ? (
                <span
                  className="rounded-full bg-[var(--app-status-warning-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-warning-text)]"
                  data-testid="assistant-folders-pending-sync-badge"
                >
                  {t(m.assistantPendingSyncBadge)}
                </span>
              ) : null}
            </div>
            <p
              className="break-all font-mono text-xs text-foreground/90"
              data-testid="assistant-default-root-path"
            >
              {displayDefaultPath}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(m.assistantDefaultLocationNote)}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
            <Button
              disabled={busyActionKey !== null}
              loading={busyActionKey === "default:pick"}
              onClick={onPickDefaultRoot}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.assistantChangeDefaultAction)}
            </Button>
            <Button
              disabled={busyActionKey !== null}
              loading={busyActionKey === "open:default_root"}
              onClick={() => onOpenFolder("default_root")}
              size="compact"
              type="button"
            >
              {t(m.assistantOpenFolderAction)}
            </Button>
            {summary?.isCustomDefaultRoot ? (
              <Button
                data-voice-risk="confirm"
                disabled={busyActionKey !== null}
                loading={busyActionKey === "default:reset"}
                onClick={onResetDefaultRoot}
                size="compact"
                type="button"
              >
                {t(m.assistantResetDefaultAction)}
              </Button>
            ) : null}
          </div>
        </div>
      </section>

      {/* Daemon Offline Degraded Notice */}
      {daemonOffline ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-2.5 text-xs text-[var(--app-status-warning-text)]"
          data-testid="assistant-folders-offline-banner"
          role="status"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
            <span className="leading-relaxed">
              {t(m.assistantFoldersDaemonOfflineBanner)}
            </span>
          </div>
          <Button onClick={onRetry} size="compact" type="button">
            {t(m.sourceRetry)}
          </Button>
        </div>
      ) : null}

      {/* Summary-level Sync Error Banner (non-offline, e.g. FOLDER_ALLOCATION_EXHAUSTED) */}
      {summarySyncErrorCode ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-2.5 text-xs text-[var(--app-status-warning-text)]"
          data-testid="assistant-folders-sync-error-banner"
          role="status"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
            <span className="leading-relaxed">
              {resolveAssistantWorkspaceErrorMessage(summarySyncErrorCode, t)}
            </span>
          </div>
          <Button onClick={onRetry} size="compact" type="button">
            {t(m.sourceRetry)}
          </Button>
        </div>
      ) : null}

      {/* Migration Receipt Banner */}
      {migrationReceipt ? (
        <section
          className={cn(
            "rounded-xl border px-3.5 py-3 text-xs",
            receiptHasWarnings
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
              : "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]",
          )}
          data-testid="assistant-migration-receipt"
          role="status"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Icon
                className="mt-0.5 shrink-0"
                icon={receiptHasWarnings ? Alert02Icon : CheckmarkCircle02Icon}
                size={15}
              />
              <div className="min-w-0 space-y-1">
                <p className="font-semibold">
                  {t(
                    receiptHasWarnings
                      ? m.assistantMigrateReceiptPartialTitle
                      : m.assistantMigrateReceiptTitle,
                  )}
                </p>
                <p className="leading-relaxed">
                  {migrationReceipt.copiedFiles > 0
                    ? t(m.assistantMigrateReceiptSummary, {
                        count: migrationReceipt.copiedFiles,
                        name: migrationReceipt.agentName,
                        size: formatStorageBytes(migrationReceipt.copiedBytes),
                      })
                    : t(m.assistantMigrateReceiptZero, {
                        name: migrationReceipt.agentName,
                      })}
                </p>
                {migrationReceipt.destinationPath ? (
                  <p className="break-all font-mono text-[11px] opacity-90">
                    {mode === "expert"
                      ? migrationReceipt.destinationPath
                      : formatFriendlyHomePath(
                          migrationReceipt.destinationPath,
                        )}
                  </p>
                ) : null}
                {migrationReceipt.skippedItems > 0 ? (
                  <p className="opacity-90">
                    {t(m.assistantMigrateReceiptSkipped, {
                      count: migrationReceipt.skippedItems,
                    })}
                  </p>
                ) : null}
                {localizedReceiptErrors.length > 0 ? (
                  <ul
                    className="list-disc space-y-0.5 pl-4"
                    data-testid="assistant-migration-receipt-errors"
                  >
                    {localizedReceiptErrors.slice(0, 3).map((msg, idx) => (
                      <li className="break-words" key={idx}>
                        {msg}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {migrationReceipt.copiedFiles > 0 ? (
                <Button
                  data-testid="assistant-migration-receipt-open-dest"
                  disabled={busyActionKey !== null}
                  onClick={() =>
                    onOpenFolder(
                      migrationReceipt.destinationPath
                        ? "assistant_migrated"
                        : "assistant_current",
                      migrationReceipt.agentId,
                      migrationReceipt.agentName,
                      migrationReceipt.migrationId,
                    )
                  }
                  size="compact"
                  type="button"
                >
                  {t(m.assistantMigrateReceiptOpenDest)}
                </Button>
              ) : null}
              <Button
                data-voice-close="true"
                onClick={onDismissMigrationReceipt}
                size="compact"
                type="button"
              >
                {t(m.assistantMigrateReceiptDismiss)}
              </Button>
            </div>
          </div>
        </section>
      ) : null}

      {/* Assistant List Header */}
      <div className="space-y-0.5">
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.assistantFoldersListTitle)}
        </h3>
        <p className="text-xs text-muted-foreground">
          {t(
            mode === "expert"
              ? m.assistantFoldersListSubtitleExpert
              : m.assistantFoldersListSubtitleSimple,
          )}
        </p>
      </div>

      {/* Assistant Rows */}
      {mergedRows.length === 0 ? (
        <div
          className="rounded-xl border border-dashed border-border/70 px-4 py-8 text-center"
          data-testid="assistant-folders-empty"
        >
          <p className="text-sm font-medium text-foreground">
            {t(m.assistantFoldersEmptyTitle)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(m.assistantFoldersEmptyBody)}
          </p>
        </div>
      ) : (
        <ul
          className="divide-y divide-border/60 rounded-xl border border-border/70 bg-app-surface"
          data-testid="assistant-folders-list"
        >
          {mergedRows.map((row) => {
            const expanded =
              mode === "expert" || Boolean(expandedRowKeys[row.rowKey]);
            const displayPath =
              mode === "expert"
                ? row.effectivePath
                : formatFriendlyHomePath(row.effectivePath);
            const migrateDisabled =
              !row.canManageFolder ||
              busyActionKey !== null ||
              row.activeTask ||
              daemonOffline;

            return (
              <li
                className="flex flex-col gap-2.5 p-3.5"
                data-testid={`assistant-folder-row-${row.rowKey}`}
                key={row.rowKey}
              >
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <AssistantRowAvatar
                      actorId={row.avatarActorId}
                      displayName={row.displayName}
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {row.displayName}
                        </span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium",
                            row.isCustomOverride
                              ? "bg-[var(--app-status-info-surface)] text-[var(--app-status-info-text)]"
                              : "bg-muted text-muted-foreground",
                          )}
                        >
                          {t(
                            row.isCustomOverride
                              ? m.assistantCustomBadge
                              : m.assistantDefaultBadge,
                          )}
                        </span>
                        {row.activeTask ? (
                          <span className="rounded-full bg-[var(--app-status-warning-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-warning-text)]">
                            {t(m.assistantActiveBadge)}
                          </span>
                        ) : null}
                        {row.legacy.hasLegacyOutputs ? (
                          <span
                            className="rounded-full bg-[var(--app-status-warning-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-status-warning-text)]"
                            data-testid={`assistant-legacy-badge-${row.agentId}`}
                          >
                            {t(m.assistantLegacyFoundBadge, {
                              size: formatStorageBytes(row.legacy.bytes),
                            })}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
                        {row.canManageFolder ? (
                          <>
                            <span className="tabular-nums">
                              {row.exists
                                ? formatStorageBytes(row.bytes)
                                : t(m.assistantFolderNotCreatedYet)}
                            </span>
                            {row.exists && row.entryCount > 0 ? (
                              <span className="tabular-nums">
                                {t(m.assistantFolderItemCount, {
                                  count: row.entryCount,
                                })}
                              </span>
                            ) : null}
                            {row.incomplete ? (
                              <span>{t(m.assistantPartialSizeHint)}</span>
                            ) : null}
                            {mode === "simple" && displayPath ? (
                              <button
                                aria-expanded={expanded}
                                className="inline-flex items-center gap-0.5 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                                onClick={() => toggleExpanded(row.rowKey)}
                                type="button"
                              >
                                <Icon
                                  icon={
                                    expanded
                                      ? ArrowDown01Icon
                                      : ArrowRight01Icon
                                  }
                                  size={12}
                                />
                                {t(m.assistantPathDetailsAction)}
                              </button>
                            ) : null}
                          </>
                        ) : (
                          <span>{t(m.assistantFolderUnmanagedHint)}</span>
                        )}
                      </div>

                      {row.canManageFolder && row.allocationUnavailable ? (
                        <div
                          className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--app-status-warning-text)]"
                          data-testid={`assistant-row-unavailable-hint-${row.agentId}`}
                        >
                          <span>
                            {resolveAssistantWorkspaceErrorMessage(
                              row.unavailableCode ??
                                "FOLDER_ALLOCATION_EXHAUSTED",
                              t,
                            )}
                          </span>
                          {!summarySyncErrorCode && !daemonOffline ? (
                            <Button
                              disabled={busyActionKey !== null}
                              onClick={onRetry}
                              size="compact"
                              type="button"
                            >
                              {t(m.sourceRetry)}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}

                      {row.canManageFolder && expanded && displayPath ? (
                        <p className="break-all rounded-md bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                          {displayPath}
                        </p>
                      ) : null}

                      {row.legacy.hasLegacyOutputs && row.activeTask ? (
                        <p className="text-[11px] text-[var(--app-status-warning-text)]">
                          {t(m.assistantMigrateBusyHint)}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  {/* Action Controls (only shown when authoritative agent_management_id exists) */}
                  {row.canManageFolder ? (
                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
                      <Button
                        disabled={
                          busyActionKey !== null || row.allocationUnavailable
                        }
                        loading={
                          busyActionKey ===
                          `open:assistant_current:${row.agentId}`
                        }
                        onClick={() => {
                          if (row.allocationUnavailable) return;
                          onOpenFolder(
                            "assistant_current",
                            row.agentId,
                            row.displayName,
                          );
                        }}
                        size="compact"
                        type="button"
                      >
                        {t(m.assistantOpenFolderAction)}
                      </Button>
                      <Button
                        data-testid={`assistant-inbox-rules-btn-${row.agentId}`}
                        disabled={
                          busyActionKey !== null ||
                          row.allocationUnavailable ||
                          daemonOffline
                        }
                        onClick={() => setDropRulesTarget({ row, tenantId })}
                        size="compact"
                        type="button"
                      >
                        {t(m.dropInboxRulesAction)}
                      </Button>
                      <Button
                        disabled={busyActionKey !== null}
                        loading={
                          busyActionKey === `override:pick:${row.agentId}`
                        }
                        onClick={() =>
                          onPickOverride(row.agentId, row.displayName)
                        }
                        size="compact"
                        type="button"
                      >
                        {t(m.assistantCustomizeLocationAction)}
                      </Button>
                      {row.isCustomOverride ? (
                        <Button
                          data-voice-risk="confirm"
                          disabled={busyActionKey !== null}
                          loading={
                            busyActionKey === `override:clear:${row.agentId}`
                          }
                          onClick={() =>
                            onClearOverride(row.agentId, row.displayName)
                          }
                          size="compact"
                          type="button"
                        >
                          {t(m.assistantResetDefaultAction)}
                        </Button>
                      ) : null}
                      {row.legacy.hasLegacyOutputs ? (
                        <>
                          {expanded ? (
                            <Button
                              disabled={busyActionKey !== null || daemonOffline}
                              loading={
                                busyActionKey ===
                                `open:assistant_legacy:${row.agentId}`
                              }
                              onClick={() =>
                                onOpenFolder(
                                  "assistant_legacy",
                                  row.agentId,
                                  row.displayName,
                                )
                              }
                              size="compact"
                              type="button"
                            >
                              {t(m.assistantLegacyOpenAction)}
                            </Button>
                          ) : null}
                          <Button
                            data-testid={`assistant-migrate-btn-${row.agentId}`}
                            disabled={migrateDisabled}
                            onClick={() => openMigrateDialog(row)}
                            size="compact"
                            tone="primary"
                            title={
                              row.activeTask
                                ? t(m.assistantMigrateBusyHint)
                                : undefined
                            }
                            type="button"
                          >
                            {t(m.assistantMigrateAction)}
                          </Button>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* Safe Migration Confirmation Dialog (root has px-5, cancel has data-voice-close="true") */}
      {frozenMigrate ? (
        <ModalDialog
          onClose={() => {
            if (!migratingInDialog) setFrozenMigrate(null);
          }}
          size="md"
          title={t(m.assistantMigrateDialogTitle)}
          footer={
            <>
              <Button
                data-voice-close="true"
                disabled={migratingInDialog}
                onClick={() => setFrozenMigrate(null)}
                type="button"
              >
                {t(m.assistantMigrateDialogCancel)}
              </Button>
              <Button
                data-testid="assistant-migrate-confirm-btn"
                disabled={migratingInDialog}
                loading={migratingInDialog}
                onClick={() => void handleConfirmMigrate()}
                tone="primary"
                type="button"
              >
                {t(
                  migratingInDialog
                    ? m.assistantMigrateRunning
                    : m.assistantMigrateDialogConfirm,
                )}
              </Button>
            </>
          }
        >
          <div
            className="space-y-3 px-5 py-3 text-xs leading-relaxed text-foreground"
            data-testid="assistant-migrate-confirm-dialog"
          >
            <p>
              {t(m.assistantMigrateDialogBody, {
                count: frozenMigrate.row.legacy.fileCount,
                name: frozenMigrate.row.displayName,
                size: formatStorageBytes(frozenMigrate.row.legacy.bytes),
              })}
            </p>
            <div className="space-y-1 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
              <p className="text-[11px] font-medium text-muted-foreground">
                {t(m.assistantMigrateDialogTargetLabel)}
              </p>
              <p
                className="break-all font-mono text-[11px] text-foreground"
                data-testid="assistant-migrate-frozen-target"
              >
                {mode === "expert"
                  ? frozenMigrate.expectedTargetPath
                  : formatFriendlyHomePath(frozenMigrate.expectedTargetPath)}
              </p>
            </div>
            <div className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-muted-foreground">
              {t(m.assistantMigrateDialogSafety)}
            </div>
          </div>
        </ModalDialog>
      ) : null}

      {/* Living Drop-Folder _RULES.md Editor Modal (reuses #2000 MarkdownPreviewEditor) */}
      {activeDropRulesTarget ? (
        <Suspense fallback={null}>
          <LazyDropInboxRulesDialog
            agentId={activeDropRulesTarget.agentId}
            displayName={activeDropRulesTarget.displayName}
            effectivePath={activeDropRulesTarget.effectivePath}
            key={activeDropRulesTarget.agentId}
            mode={mode}
            onClose={() => setDropRulesTarget(null)}
            onConfigureDropInbox={onConfigureDropInbox}
            onGetDropInbox={onGetDropInbox}
            onOpenFolder={() =>
              onOpenFolder(
                "assistant_current",
                activeDropRulesTarget.agentId,
                activeDropRulesTarget.displayName,
              )
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}
