import {
  Add01Icon,
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  Clock01Icon,
  Copy01Icon,
  Download01Icon,
  Folder01Icon,
  FolderOpenIcon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useContext, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import {
  desktopPlatform,
  desktopVaultMirror,
  type DesktopVaultMirrorBridge,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import {
  createVaultMirrorClient,
  type RecoverySnapshotSummary,
  type RecoverySnapshotTrigger,
  type VaultMirrorClient,
  type VaultMirrorRedactionFinding,
  type VaultMirrorSettingsPatchRequest,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { parseValidRecoveryTriggerParam } from "@/features/wiki/clarity-lingerx/dream-curation-model";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { RecoveryTimelinePanel } from "./recovery-timeline-panel";
import { VaultMirrorBrowser } from "./vault-mirror-browser";
import { vaultMirrorHeaderMessages as header } from "./vault-mirror-header.messages";
import { vaultRecoveryMessages as m } from "./vault-recovery.messages";
import {
  useCreateRecoverySnapshotMutation,
  useDeleteRecoverySnapshotMutation,
  useRecoverySnapshots,
  useRestoreRecoverySnapshotMutation,
  useUpdateRecoverySnapshotMutation,
  useVaultMirrorApplyMutation,
  useVaultMirrorDiscardMutation,
  useVaultMirrorSettingsMutation,
  useVaultMirrorSyncMutation,
  useVaultMirrorTree,
} from "./vault-recovery-queries";

export interface VaultRecoveryPageProps {
  readonly tenantId?: string;
  readonly client?: VaultMirrorClient;
  readonly desktopBridge?: DesktopVaultMirrorBridge;
  readonly isExpertOverride?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function joinLocalPath(root: string, rel: string): string {
  const sep = root.includes("\\") ? "\\" : "/";
  const cleanRoot = root.replace(/[\\/]+$/u, "");
  const cleanRel = rel.replace(/^[\\/]+/u, "").replaceAll("/", sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}

/**
 * Lazy-loaded Settings page for LingerX Local Readable Mirror (Agent Vault
 * Mirror) and Local Recovery Time Machine snapshots (`/t/:tenantId/settings/recovery`).
 */
export function VaultRecoveryPage({
  client: clientOverride,
  desktopBridge: desktopBridgeOverride,
  isExpertOverride,
  tenantId: tenantIdProp,
}: VaultRecoveryPageProps = {}) {
  const t = useT();
  const params = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const interfaceMode = useContext(InterfaceContext);
  const isExpert = isExpertOverride ?? !(interfaceMode?.simple ?? false);

  const tenantId = tenantIdProp ?? params.tenantId ?? "";
  const agentFilter = searchParams.get("agent")?.trim() || undefined;
  const activeTab =
    searchParams.get("tab") === "snapshots" ? "snapshots" : "mirror";
  const selectedSnapshotParam =
    searchParams.get("snapshot")?.trim() || undefined;
  const urlTriggerFilter = parseValidRecoveryTriggerParam(
    searchParams.get("trigger"),
  );

  const client = useMemo(
    () => clientOverride ?? createVaultMirrorClient(),
    [clientOverride],
  );
  const desktopBridge = desktopBridgeOverride ?? desktopVaultMirror();
  const platform = desktopPlatform();

  const [prevTenantId, setPrevTenantId] = useState(tenantId);
  const [prevUrlTrigger, setPrevUrlTrigger] = useState<
    RecoverySnapshotTrigger | ""
  >(urlTriggerFilter);
  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>(
    undefined,
  );
  const [triggerFilter, setTriggerFilter] = useState<
    RecoverySnapshotTrigger | ""
  >(urlTriggerFilter);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [blockedSecrets, setBlockedSecrets] = useState<
    readonly VaultMirrorRedactionFinding[]
  >([]);
  const [undoRollbackSafetyId, setUndoRollbackSafetyId] = useState<
    string | null
  >(null);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [backupNote, setBackupNote] = useState("");
  const [downloadingZip, setDownloadingZip] = useState(false);

  if (prevTenantId !== tenantId) {
    setPrevTenantId(tenantId);
    setPrevUrlTrigger(urlTriggerFilter);
    setSelectedFilePath(undefined);
    setTriggerFilter(urlTriggerFilter);
    setNotice(null);
    setErrorText(null);
    setBlockedSecrets([]);
    setUndoRollbackSafetyId(null);
    setCreateDialogOpen(false);
    setBackupNote("");
  } else if (prevUrlTrigger !== urlTriggerFilter) {
    setPrevUrlTrigger(urlTriggerFilter);
    setTriggerFilter(urlTriggerFilter);
  }

  const syncPendingRef = useRef(false);
  const createSnapshotPendingRef = useRef(false);
  const pinningSnapshotIdsRef = useRef<Set<string>>(new Set());
  const deletePendingRef = useRef(false);
  const restorePendingRef = useRef(false);

  const treeQuery = useVaultMirrorTree(client, tenantId, agentFilter);
  const snapshotsQuery = useRecoverySnapshots(client, tenantId, {
    agentId: agentFilter,
    trigger: triggerFilter || undefined,
  });

  const syncMutation = useVaultMirrorSyncMutation(client, tenantId);
  const settingsMutation = useVaultMirrorSettingsMutation(client, tenantId);
  const applyMutation = useVaultMirrorApplyMutation(client, tenantId);
  const discardMutation = useVaultMirrorDiscardMutation(client, tenantId);
  const createSnapshotMutation = useCreateRecoverySnapshotMutation(
    client,
    tenantId,
  );
  const updateSnapshotMutation = useUpdateRecoverySnapshotMutation(
    client,
    tenantId,
  );
  const deleteSnapshotMutation = useDeleteRecoverySnapshotMutation(
    client,
    tenantId,
  );
  const restoreMutation = useRestoreRecoverySnapshotMutation(client, tenantId);

  const status = treeQuery.data?.status;
  const localMirrorPath = treeQuery.isError
    ? undefined
    : status?.local_mirror_path;
  const mirrorUnavailable = activeTab === "mirror" && treeQuery.isLoadingError;
  const entries = useMemo(
    () =>
      Array.isArray(treeQuery.data?.entries)
        ? treeQuery.data.entries.filter(
            (entry): entry is NonNullable<typeof entry> =>
              Boolean(entry && typeof entry.relative_path === "string"),
          )
        : [],
    [treeQuery.data?.entries],
  );
  const snapshots = useMemo(
    () =>
      (snapshotsQuery.data?.pages ?? []).flatMap((page) =>
        Array.isArray(page?.items)
          ? page.items.filter((snap): snap is RecoverySnapshotSummary =>
              Boolean(snap && typeof snap.id === "string"),
            )
          : [],
      ),
    [snapshotsQuery.data],
  );

  function setTab(nextTab: "mirror" | "snapshots", snapshotId?: string) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("tab", nextTab);
        if (snapshotId) {
          next.set("snapshot", snapshotId);
        }
        return next;
      },
      { replace: true },
    );
  }

  function clearAgentFilter() {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("agent");
        return next;
      },
      { replace: true },
    );
  }

  async function handleSyncNow() {
    if (syncPendingRef.current) return;
    syncPendingRef.current = true;
    setErrorText(null);
    setNotice(null);
    try {
      const res = await syncMutation.mutateAsync();
      const writtenCount = Array.isArray(res?.written_files)
        ? res.written_files.length
        : 0;
      const unchangedCount =
        typeof res?.unchanged_files === "number" ? res.unchanged_files : 0;
      setNotice(
        t(m.syncSuccess, {
          unchanged: unchangedCount,
          written: writtenCount,
        }),
      );
    } catch (error) {
      setErrorText(errorMessage(error));
    } finally {
      syncPendingRef.current = false;
    }
  }

  async function handleOpenFolder() {
    if (!desktopBridge || !localMirrorPath) return;
    setErrorText(null);
    const res = await desktopBridge.openFolder(localMirrorPath);
    if (!res.ok) {
      setErrorText(
        t(m.desktopActionFailed, { detail: res.message ?? res.code }),
      );
    }
  }

  async function handleOpenInObsidian() {
    if (!desktopBridge || !localMirrorPath) return;
    setErrorText(null);
    const res = await desktopBridge.openInObsidian(localMirrorPath);
    if (!res.ok) {
      setErrorText(
        t(m.desktopActionFailed, { detail: res.message ?? res.code }),
      );
    }
  }

  async function handleRevealFile(relativePath: string) {
    if (!desktopBridge || !localMirrorPath) return;
    setErrorText(null);
    const res = await desktopBridge.revealPath(
      joinLocalPath(localMirrorPath, relativePath),
    );
    if (!res.ok) {
      setErrorText(
        t(m.desktopActionFailed, { detail: res.message ?? res.code }),
      );
    }
  }

  async function handleCopyPath() {
    if (!localMirrorPath || typeof navigator === "undefined") return;
    try {
      await navigator.clipboard.writeText(localMirrorPath);
      setNotice(t(m.pathCopied));
    } catch (error) {
      setErrorText(errorMessage(error));
    }
  }

  async function handleDownloadZip() {
    setErrorText(null);
    setDownloadingZip(true);
    try {
      const { blob, filename } = await client.downloadArchive(tenantId);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setErrorText(errorMessage(error));
    } finally {
      setDownloadingZip(false);
    }
  }

  async function handleApplyEdit(relativePath: string, force: boolean) {
    setErrorText(null);
    setNotice(null);
    setBlockedSecrets([]);
    try {
      const outcome = await applyMutation.mutateAsync({
        force,
        paths: [relativePath],
      });
      if (outcome.kind === "secret_blocked") {
        setBlockedSecrets(
          Array.isArray(outcome.response?.blocked_secrets)
            ? outcome.response.blocked_secrets
            : [],
        );
        return;
      }
      if (outcome.kind === "conflict") {
        setErrorText(t(m.conflictBannerBody));
        return;
      }
      setNotice(t(m.applySuccess));
    } catch (error) {
      setErrorText(errorMessage(error));
    }
  }

  async function handleDiscardEdit(relativePath: string) {
    setErrorText(null);
    setNotice(null);
    setBlockedSecrets([]);
    try {
      await discardMutation.mutateAsync({ paths: [relativePath] });
      setNotice(t(m.discardSuccess));
    } catch (error) {
      setErrorText(errorMessage(error));
    }
  }

  async function handleSavePolicy(patch: VaultMirrorSettingsPatchRequest) {
    setErrorText(null);
    setNotice(null);
    try {
      await settingsMutation.mutateAsync(patch);
      setNotice(t(m.expertPolicySaved));
    } catch (error) {
      setErrorText(errorMessage(error));
    }
  }

  async function handleCreateManualSnapshot(event: React.FormEvent) {
    event.preventDefault();
    if (createSnapshotPendingRef.current) return;
    createSnapshotPendingRef.current = true;
    setErrorText(null);
    setNotice(null);
    try {
      const created = await createSnapshotMutation.mutateAsync({
        ...(agentFilter ? { agent_id: agentFilter } : {}),
        ...(backupNote.trim() ? { note: backupNote.trim() } : {}),
      });
      setCreateDialogOpen(false);
      setBackupNote("");
      setNotice(t(m.snapshotCreated));
      setTab("snapshots", created?.summary?.id);
    } catch (error) {
      setErrorText(errorMessage(error));
    } finally {
      createSnapshotPendingRef.current = false;
    }
  }

  async function handleTogglePin(snapshot: RecoverySnapshotSummary) {
    if (pinningSnapshotIdsRef.current.has(snapshot.id)) return;
    pinningSnapshotIdsRef.current.add(snapshot.id);
    setErrorText(null);
    try {
      await updateSnapshotMutation.mutateAsync({
        patch: { pinned: !snapshot.pinned },
        snapshotId: snapshot.id,
      });
    } catch (error) {
      setErrorText(errorMessage(error));
    } finally {
      pinningSnapshotIdsRef.current.delete(snapshot.id);
    }
  }

  async function handleDeleteSnapshot(snapshotId: string) {
    if (deletePendingRef.current) return;
    deletePendingRef.current = true;
    setErrorText(null);
    setNotice(null);
    try {
      await deleteSnapshotMutation.mutateAsync(snapshotId);
      setNotice(t(m.snapshotDeleted));
    } catch (error) {
      setErrorText(errorMessage(error));
    } finally {
      deletePendingRef.current = false;
    }
  }

  async function handleRestoreSnapshot(snapshotId: string, isUndo = false) {
    if (restorePendingRef.current) return;
    restorePendingRef.current = true;
    setErrorText(null);
    setNotice(null);
    try {
      const res = await restoreMutation.mutateAsync({
        ...(agentFilter ? { request: { agent_id: agentFilter } } : {}),
        snapshotId,
      });
      if (isUndo) {
        setUndoRollbackSafetyId(null);
        setNotice(t(m.undoRollbackSuccess));
      } else {
        setUndoRollbackSafetyId(res?.safety_snapshot_id ?? null);
        const appliedCount = Array.isArray(res?.applied_paths)
          ? res.applied_paths.length
          : 0;
        setNotice(t(m.snapshotRestoreSuccess, { count: appliedCount }));
      }
    } catch (error) {
      setErrorText(errorMessage(error));
    } finally {
      restorePendingRef.current = false;
    }
  }

  const openFolderLabel =
    platform === "darwin"
      ? t(m.openInFinder)
      : platform === "win32"
        ? t(m.openInExplorer)
        : t(m.openFolder);

  const canOpenDesktopFolder = Boolean(desktopBridge && localMirrorPath);

  return (
    <main className="mx-auto w-full max-w-5xl space-y-5 pb-12">
      {/* Header & Top Quick Actions */}
      <header className="rounded-2xl border border-app-border bg-app-surface p-5">
        <div
          className="flex flex-col gap-3"
          data-testid="vault-recovery-header"
        >
          <div
            className="w-full space-y-1"
            data-testid="vault-recovery-header-title"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold text-app-ink">
                {t(m.pageTitle)}
              </h1>
              <StatusPill tone="info">
                <span className="inline-flex items-center gap-1">
                  <Icon icon={Shield01Icon} size={12} />
                  {t(m.securityBadge)}
                </span>
              </StatusPill>
            </div>
            <p className="text-xs text-app-muted">{t(m.pageSubtitle)}</p>
          </div>

          <div
            className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-2"
            data-testid="vault-recovery-header-actions"
          >
            {/* The bridge determines the layout. The path only enables actions. */}
            {desktopBridge ? (
              <>
                <Button
                  disabled={!canOpenDesktopFolder}
                  onClick={() => void handleOpenFolder()}
                  size="compact"
                  tone="primary"
                >
                  <Icon icon={FolderOpenIcon} size={14} />
                  {openFolderLabel}
                </Button>
                <Button
                  disabled={!canOpenDesktopFolder}
                  onClick={() => void handleOpenInObsidian()}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={ArrowUpRight01Icon} size={14} />
                  {t(m.openInObsidian)}
                </Button>
              </>
            ) : null}
            <Button
              loading={downloadingZip}
              onClick={() => void handleDownloadZip()}
              size="compact"
              tone={desktopBridge ? "secondary" : "primary"}
            >
              {!downloadingZip ? (
                <Icon icon={Download01Icon} size={14} />
              ) : null}
              {t(m.downloadZip)}
            </Button>
            <Button
              data-voice-risk="never"
              loading={syncMutation.isPending}
              onClick={() => void handleSyncNow()}
              size="compact"
              title={syncMutation.isPending ? t(m.syncing) : undefined}
              tone="secondary"
            >
              {!syncMutation.isPending ? (
                <Icon icon={RefreshIcon} size={14} />
              ) : null}
              {t(m.syncNow)}
            </Button>
            <Button
              onClick={() => setCreateDialogOpen(true)}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Add01Icon} size={14} />
              {t(m.saveBackup)}
            </Button>
          </div>
        </div>

        {/* Local Path Strip or Web-Only Notice */}
        <div className="mt-3 flex items-center gap-2 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2 text-xs text-app-muted">
          {localMirrorPath ? (
            <>
              <span className="flex-1 truncate font-mono text-[11.5px] text-app-ink">
                {localMirrorPath}
              </span>
              <Button
                onClick={() => void handleCopyPath()}
                size="compact"
                tone="ghost"
              >
                <Icon icon={Copy01Icon} size={13} />
                {t(m.copyPath)}
              </Button>
            </>
          ) : treeQuery.isError ? (
            <>
              <Button
                loading={treeQuery.isFetching}
                onClick={() => void treeQuery.refetch()}
                size="compact"
              >
                {t(commonMessages.retry)}
              </Button>
              <span role="alert">{t(header.loadFailed)}</span>
            </>
          ) : (
            <span
              className="flex min-h-7 items-center max-md:min-h-11 pointer-coarse:min-h-11"
              role="status"
            >
              {treeQuery.isPending
                ? t(header.loading)
                : status && !status.is_local_installation
                  ? t(m.webReadOnlyNotice)
                  : t(header.pathUnavailable)}
            </span>
          )}
        </div>

        {/* Live Status Strip */}
        {status ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs tabular-nums">
            <StatusPill tone="neutral">
              {t(m.statFiles, { count: status.file_count })} ·{" "}
              {formatBytes(status.total_mirror_bytes)}
            </StatusPill>
            <StatusPill tone="neutral">
              {t(m.statSnapshots, { count: status.snapshot_count })} ·{" "}
              {formatBytes(status.recovery_total_bytes)}
            </StatusPill>
            {status.pending_external_edits > 0 ? (
              <button
                className="cursor-pointer tabular-nums"
                onClick={() => setTab("mirror")}
                type="button"
              >
                <StatusPill tone="warning">
                  {t(m.statPendingEdits, {
                    count: status.pending_external_edits,
                  })}
                </StatusPill>
              </button>
            ) : (
              <StatusPill tone="success">{t(m.statNoPendingEdits)}</StatusPill>
            )}
          </div>
        ) : (
          <div
            className={cn(
              "mt-3 flex flex-wrap gap-2",
              !treeQuery.isPending && "invisible",
            )}
          >
            <Skeleton className="h-[22px] w-40" />
            <Skeleton className="h-[22px] w-36" />
            <Skeleton className="h-[22px] w-28" />
          </div>
        )}
      </header>

      {/* Reversible 1-Click Undo Rollback Banner */}
      {undoRollbackSafetyId ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-app-border-strong bg-app-surface px-4 py-3 text-xs"
          role="status"
        >
          <p className="font-medium text-app-ink">{t(m.undoRollbackBanner)}</p>
          <Button
            data-voice-risk="never"
            loading={restoreMutation.isPending}
            onClick={() =>
              void handleRestoreSnapshot(undoRollbackSafetyId, true)
            }
            size="compact"
            tone="primary"
          >
            <Icon icon={ArrowTurnBackwardIcon} size={14} />
            {t(m.undoRollbackAction)}
          </Button>
        </div>
      ) : null}

      {/* Agent Scope Filter Banner */}
      {agentFilter ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-app-border bg-app-surface-soft px-4 py-2.5 text-xs">
          <span className="text-app-ink">{t(m.agentFilterBanner)}</span>
          <Button onClick={clearAgentFilter} size="compact" tone="ghost">
            {t(m.clearAgentFilter)}
          </Button>
        </div>
      ) : null}

      {notice ? <FormFeedback tone="success">{notice}</FormFeedback> : null}
      {errorText ? (
        <FormFeedback tone="danger">{errorText}</FormFeedback>
      ) : null}

      {/* Segmented Tabs */}
      <div
        aria-label={t(m.pageTitle)}
        className="inline-flex rounded-xl border border-app-border bg-app-surface-soft p-1"
        role="tablist"
      >
        <button
          aria-selected={activeTab === "mirror"}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors",
            activeTab === "mirror"
              ? "bg-app-surface text-app-ink shadow-xs"
              : "text-app-muted hover:text-app-ink",
          )}
          onClick={() => setTab("mirror")}
          role="tab"
          type="button"
        >
          <Icon icon={Folder01Icon} size={14} />
          {t(m.tabMirror)}
        </button>
        <button
          aria-selected={activeTab === "snapshots"}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors",
            activeTab === "snapshots"
              ? "bg-app-surface text-app-ink shadow-xs"
              : "text-app-muted hover:text-app-ink",
          )}
          onClick={() => setTab("snapshots")}
          role="tab"
          type="button"
        >
          <Icon icon={Clock01Icon} size={14} />
          {t(m.tabSnapshots)}
        </button>
      </div>

      {/* Main Content */}
      {treeQuery.isPending ? (
        <div className="space-y-3">
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      ) : mirrorUnavailable ? null : activeTab === "mirror" ? (
        <VaultMirrorBrowser
          applyPending={applyMutation.isPending}
          blockedSecrets={blockedSecrets}
          canRevealOnDesktop={canOpenDesktopFolder}
          client={client}
          discardPending={discardMutation.isPending}
          entries={entries}
          isExpert={isExpert}
          localMirrorPath={localMirrorPath}
          onApply={handleApplyEdit}
          onDiscard={handleDiscardEdit}
          onRevealFile={(rel) => void handleRevealFile(rel)}
          onSavePolicy={handleSavePolicy}
          onSelectPath={(rel) => {
            setBlockedSecrets([]);
            setSelectedFilePath(rel);
          }}
          policy={
            status?.policy ?? {
              auto_sync: true,
              debounce_ms: 1500,
              max_snapshots: 200,
              max_total_bytes: 100 * 1024 * 1024,
              retention_days: 30,
            }
          }
          policySaving={settingsMutation.isPending}
          selectedPath={selectedFilePath}
          tenantId={tenantId}
        />
      ) : (
        <RecoveryTimelinePanel
          client={client}
          deletePending={deleteSnapshotMutation.isPending}
          hasMore={Boolean(snapshotsQuery.hasNextPage)}
          isExpert={isExpert}
          isLoading={snapshotsQuery.isPending}
          loadingMore={snapshotsQuery.isFetchingNextPage}
          onDeleteSnapshot={handleDeleteSnapshot}
          onLoadMore={() => void snapshotsQuery.fetchNextPage()}
          onRestoreSnapshot={(id) => handleRestoreSnapshot(id, false)}
          onSelectSnapshot={(id) => setTab("snapshots", id)}
          onTogglePin={handleTogglePin}
          onTriggerFilterChange={setTriggerFilter}
          pinPending={updateSnapshotMutation.isPending}
          restorePending={restoreMutation.isPending}
          selectedSnapshotId={selectedSnapshotParam}
          snapshots={snapshots}
          tenantId={tenantId}
          triggerFilter={triggerFilter}
        />
      )}

      {/* Create Manual Backup Dialog */}
      {createDialogOpen ? (
        <ModalDialog
          description={t(m.snapshotCreateDescription)}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button
                onClick={() => setCreateDialogOpen(false)}
                tone="secondary"
              >
                {t(m.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                form="vault-recovery-create-backup-form"
                loading={createSnapshotMutation.isPending}
                tone="primary"
                type="submit"
              >
                {createSnapshotMutation.isPending
                  ? t(m.savingBackup)
                  : t(m.snapshotCreateConfirm)}
              </Button>
            </div>
          }
          onClose={() => setCreateDialogOpen(false)}
          size="sm"
          title={t(m.snapshotCreateTitle)}
        >
          <form
            className="space-y-2 px-5"
            id="vault-recovery-create-backup-form"
            onSubmit={(e) => void handleCreateManualSnapshot(e)}
          >
            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-app-ink">
                {t(m.snapshotNoteLabel)}
              </span>
              <input
                className="h-9 w-full rounded-lg border border-border bg-app-surface-soft px-3 text-xs text-app-ink placeholder:text-app-placeholder focus:border-app-field-focus focus:outline-none"
                maxLength={280}
                onChange={(e) => setBackupNote(e.target.value)}
                placeholder={t(m.snapshotNotePlaceholder)}
                type="text"
                value={backupNote}
              />
            </label>
          </form>
        </ModalDialog>
      ) : null}
    </main>
  );
}
