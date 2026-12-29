import {
  Alert02Icon,
  Delete02Icon,
  File01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import type {
  TeamHubStorageLargeDocument,
  TeamHubTenantStorageSummary,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatUpdatedAt } from "@/lib/date-format";

import { toSafeStorageCount } from "./storage-count-format";
import { formatStorageBytes } from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

export interface StorageLargeFilesPanelProps {
  readonly busy: boolean;
  readonly onBatchTrash: (documentIds: readonly string[]) => Promise<boolean>;
  readonly onRetryTenant?: () => void;
  readonly tenantError?: boolean;
  readonly tenantId: string;
  readonly tenantLoading?: boolean;
  readonly tenantSummary?: TeamHubTenantStorageSummary;
}

export function StorageLargeFilesPanel({
  busy,
  onBatchTrash,
  onRetryTenant,
  tenantError = false,
  tenantId,
  tenantLoading = false,
  tenantSummary,
}: StorageLargeFilesPanelProps) {
  const translation = useTranslation();
  const { t } = translation;

  const [selectedDocIds, setSelectedDocIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // P1-7: Sticky confirmation snapshot — once any locked item disappears,
  // loses capabilities, changes metadata, or diverges from current selection,
  // `invalidated` latches permanently to true so a doc re-entering Top 20 can
  // NEVER revive a stale modal.
  const [nonOwnerConfirm, setNonOwnerConfirm] = useState<{
    readonly docs: readonly TeamHubStorageLargeDocument[];
    readonly invalidated: boolean;
  } | null>(null);
  const [trackedTenantId, setTrackedTenantId] = useState(tenantId);
  const [trackedDocsRef, setTrackedDocsRef] = useState(
    tenantSummary?.top_large_documents,
  );

  const docs = useMemo(
    () => tenantSummary?.top_large_documents ?? [],
    [tenantSummary?.top_large_documents],
  );
  const owners = useMemo(
    () => tenantSummary?.by_owner ?? [],
    [tenantSummary?.by_owner],
  );

  // Reset on tenant switch.
  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setSelectedDocIds(new Set());
    setNonOwnerConfirm(null);
  }

  // P1-6 & P1-7: Prune any selected document ID that dropped out of
  // `top_large_documents` or lost delete capability so previously checked items
  // NEVER resurrect if they later re-enter Top 20, and permanently invalidate
  // any open confirmation modal on first drift.
  if (trackedDocsRef !== tenantSummary?.top_large_documents) {
    setTrackedDocsRef(tenantSummary?.top_large_documents);
    const liveMap = new Map<string, TeamHubStorageLargeDocument>();
    for (const doc of docs) {
      liveMap.set(doc.id, doc);
    }

    let nextSelectedIds = selectedDocIds;
    if (selectedDocIds.size > 0) {
      let needsPrune = false;
      for (const id of selectedDocIds) {
        const live = liveMap.get(id);
        if (!live || !live.capabilities.delete) {
          needsPrune = true;
          break;
        }
      }
      if (needsPrune) {
        const pruned = new Set<string>();
        for (const id of selectedDocIds) {
          const live = liveMap.get(id);
          if (live && live.capabilities.delete) pruned.add(id);
        }
        nextSelectedIds = pruned;
        setSelectedDocIds(pruned);
      }
    }

    if (nonOwnerConfirm && !nonOwnerConfirm.invalidated) {
      const drifted = nonOwnerConfirm.docs.some((frozen) => {
        if (!nextSelectedIds.has(frozen.id)) return true;
        const live = liveMap.get(frozen.id);
        return (
          !live ||
          !live.capabilities.delete ||
          live.capabilities.can_restore !== frozen.capabilities.can_restore ||
          live.updated_at !== frozen.updated_at ||
          live.size_bytes !== frozen.size_bytes
        );
      });
      if (drifted) {
        setNonOwnerConfirm({ ...nonOwnerConfirm, invalidated: true });
      }
    }
  }

  const docsById = useMemo(() => {
    const map = new Map<string, TeamHubStorageLargeDocument>();
    for (const doc of docs) {
      map.set(doc.id, doc);
    }
    return map;
  }, [docs]);

  const selectedDocs = useMemo(() => {
    const list: TeamHubStorageLargeDocument[] = [];
    for (const id of selectedDocIds) {
      const found = docsById.get(id);
      if (found && found.capabilities.delete) list.push(found);
    }
    return list;
  }, [docsById, selectedDocIds]);

  const selectedBytes = selectedDocs.reduce(
    (sum, doc) => sum + doc.size_bytes,
    0,
  );
  const maxOwnerBytes = Math.max(
    1,
    ...owners.map((row) => Math.max(row.unique_bytes, row.logical_bytes)),
  );

  // Also detect live selection divergence immediately if a user toggles a row
  // while the modal is open, latching `invalidated` permanently.
  const confirmDrifted = Boolean(
    nonOwnerConfirm &&
    (nonOwnerConfirm.invalidated ||
      nonOwnerConfirm.docs.some((frozen) => {
        if (!selectedDocIds.has(frozen.id)) return true;
        const live = docsById.get(frozen.id);
        return (
          !live ||
          !live.capabilities.delete ||
          live.capabilities.can_restore !== frozen.capabilities.can_restore ||
          live.updated_at !== frozen.updated_at ||
          live.size_bytes !== frozen.size_bytes
        );
      })),
  );

  function toggleDoc(id: string) {
    setSelectedDocIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  async function executeBatchTrash(
    targetDocs: readonly TeamHubStorageLargeDocument[],
  ) {
    setNonOwnerConfirm(null);
    // Final live-selection check right before submitting (P1-7).
    const verifiedIds = targetDocs
      .filter((doc) => {
        const live = docsById.get(doc.id);
        return Boolean(
          selectedDocIds.has(doc.id) && live && live.capabilities.delete,
        );
      })
      .map((doc) => doc.id);
    if (verifiedIds.length === 0) return;
    const ok = await onBatchTrash(verifiedIds);
    if (ok) {
      setSelectedDocIds(new Set());
    }
  }

  function requestBatchTrash() {
    if (selectedDocs.length === 0) return;
    // Always evaluate against the latest live `docs` capabilities (P1-6).
    const nonRestorable = selectedDocs.filter(
      (doc) => !doc.capabilities.can_restore,
    );
    if (nonRestorable.length > 0) {
      setNonOwnerConfirm({ docs: selectedDocs, invalidated: false });
      return;
    }
    void executeBatchTrash(selectedDocs);
  }

  // P2-3: Independent loading & error states — never pretend empty when TeamHub failed/is loading.
  if (tenantLoading && !tenantSummary) {
    return (
      <div
        aria-busy="true"
        className="space-y-2.5 p-4"
        data-testid="storage-large-files-loading"
      >
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
      </div>
    );
  }

  if (tenantError && !tenantSummary) {
    return (
      <div
        className="flex flex-col items-center gap-2.5 px-4 py-8 text-center"
        data-testid="storage-large-files-error"
        role="alert"
      >
        <Icon
          className="text-[var(--app-status-warning-text)]"
          icon={Alert02Icon}
          size={18}
        />
        <p className="text-[13px] font-medium text-foreground">
          {t(m.largeFilesLoadErrorTitle)}
        </p>
        <p className="max-w-sm text-xs text-muted-foreground">
          {t(m.largeFilesLoadErrorBody)}
        </p>
        {onRetryTenant ? (
          <Button onClick={onRetryTenant} size="compact" tone="secondary">
            <Icon icon={RefreshIcon} size={13} />
            {t(m.sourceRetry)}
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="flex flex-col divide-y divide-border/60"
      data-testid="storage-large-files-panel"
    >
      {/* Top 20 Large Files section */}
      <section>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-[14px] font-semibold text-foreground">
              {t(m.largeFilesTitle)}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.largeFilesSubtitle, { count: docs.length || 20 })}
            </p>
          </div>

          {selectedDocs.length > 0 ? (
            <div
              className="flex flex-wrap items-center gap-2"
              data-testid="storage-large-files-selection-bar"
            >
              <span className="text-xs font-medium text-foreground tabular-nums">
                {t(m.largeFilesSelectedBar, {
                  count: selectedDocs.length,
                  size: formatStorageBytes(selectedBytes),
                })}
              </span>
              <Button
                data-testid="storage-batch-trash-button"
                data-voice-risk="never"
                disabled={busy}
                loading={busy}
                onClick={requestBatchTrash}
                size="compact"
                tone="danger"
              >
                {busy ? null : <Icon icon={Delete02Icon} size={13} />}
                {busy ? t(m.largeFilesMoving) : t(m.largeFilesMoveToTrash)}
              </Button>
            </div>
          ) : null}
        </div>

        {docs.length === 0 ? (
          <div className="px-4 py-8 text-center">
            <p className="text-[13px] font-medium text-foreground">
              {t(m.largeFilesEmptyTitle)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(m.largeFilesEmptyBody)}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border/50">
            {docs.map((doc) => {
              const canDelete = doc.capabilities.delete;
              const checked = canDelete && selectedDocIds.has(doc.id);
              const docHref = `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(doc.id)}`;
              return (
                <div
                  className="flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-muted/30"
                  data-testid={`storage-large-file-row-${doc.id}`}
                  key={doc.id}
                >
                  <input
                    aria-label={t(m.largeFilesSelectAria, { title: doc.title })}
                    checked={checked}
                    className="size-4 shrink-0 rounded border-border accent-foreground disabled:opacity-40"
                    data-testid={`storage-large-file-checkbox-${doc.id}`}
                    disabled={!canDelete || busy}
                    onChange={() => toggleDoc(doc.id)}
                    title={canDelete ? undefined : t(m.largeFilesReadOnlyHint)}
                    type="checkbox"
                  />
                  <Icon
                    className="shrink-0 text-muted-foreground"
                    icon={File01Icon}
                    size={15}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link
                        className="truncate text-[13px] font-medium text-foreground underline-offset-2 hover:text-app-link hover:underline"
                        to={docHref}
                      >
                        {doc.title}
                      </Link>
                      <span
                        className={cn(
                          "shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                          doc.scope === "owned"
                            ? "border-border/80 bg-muted/50 text-muted-foreground"
                            : "border-[var(--telemetry-pinned)]/35 bg-[var(--telemetry-pinned)]/12 text-foreground",
                        )}
                      >
                        {doc.scope === "owned"
                          ? t(m.largeFilesScopeOwned)
                          : t(m.largeFilesScopeShared)}
                      </span>
                      {!canDelete ? (
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {t(m.largeFilesReadOnlyHint)}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span className="truncate">{doc.owner.display_name}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {formatUpdatedAt(
                          doc.updated_at,
                          undefined,
                          translation,
                        )}
                      </span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right text-[13px] font-medium text-foreground tabular-nums">
                    {formatStorageBytes(doc.size_bytes)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* By Owner / Helper Attribution Breakdown */}
      <section data-testid="storage-by-owner-section">
        <div className="px-4 py-3">
          <h3 className="text-[14px] font-semibold text-foreground">
            {t(m.byOwnerTitle)}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.byOwnerSubtitle)}
          </p>
        </div>

        {owners.length === 0 ? (
          <p className="px-4 pb-4 text-xs text-muted-foreground">
            {t(m.byOwnerEmpty)}
          </p>
        ) : (
          <div className="divide-y divide-border/50">
            {owners.map((row) => {
              const barPct = Math.min(
                100,
                Math.max(2, (row.unique_bytes / maxOwnerBytes) * 100),
              );
              const showLogicalDiff = row.logical_bytes > row.unique_bytes;
              const scopeLabel =
                row.scope === "owned"
                  ? t(m.byOwnerScopeYou)
                  : row.owner.kind === "agent"
                    ? t(m.byOwnerScopeHelper)
                    : t(m.byOwnerScopeShared);
              return (
                <div
                  className="flex flex-col gap-1.5 px-4 py-2.5"
                  data-testid={`storage-owner-row-${row.owner.id}`}
                  key={row.owner.id}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <ActorAvatar
                        actorId={row.owner.id}
                        kind={row.owner.kind === "agent" ? "agent" : "human"}
                        name={row.owner.display_name}
                        size="xs"
                      />
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {row.owner.display_name}
                      </span>
                      <span className="shrink-0 rounded-full border border-border/80 bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {scopeLabel}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        {t(m.byOwnerDocsCount, {
                          count: toSafeStorageCount(row.documents_count),
                        })}
                      </span>
                    </div>
                    <div className="shrink-0 text-right tabular-nums">
                      <span className="text-[13px] font-medium text-foreground">
                        {formatStorageBytes(row.unique_bytes)}
                      </span>
                      {showLogicalDiff ? (
                        <span className="ml-1.5 text-[11px] text-muted-foreground">
                          {t(m.byOwnerDedupNote, {
                            logical: formatStorageBytes(row.logical_bytes),
                          })}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="h-[4px] w-full overflow-hidden rounded-full bg-muted/60">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        row.scope === "owned"
                          ? "bg-telemetry-kv"
                          : "bg-telemetry-pinned",
                      )}
                      style={{ width: `${barPct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Non-owner Trash Confirmation Guardrail (matches Phase 1 + P1-7 sticky drift guard) */}
      {nonOwnerConfirm ? (
        <ModalDialog
          description={t(m.largeFilesNonOwnerBody, {
            count: nonOwnerConfirm.docs.filter(
              (doc) => !doc.capabilities.can_restore,
            ).length,
          })}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button
                onClick={() => setNonOwnerConfirm(null)}
                size="compact"
                tone="secondary"
              >
                {t(m.confirmCleanupCancel)}
              </Button>
              <Button
                data-testid="storage-non-owner-trash-confirm"
                data-voice-risk="never"
                disabled={busy || confirmDrifted}
                onClick={() => {
                  if (confirmDrifted) return;
                  void executeBatchTrash(nonOwnerConfirm.docs);
                }}
                size="compact"
                tone="danger"
              >
                {t(m.largeFilesNonOwnerConfirm)}
              </Button>
            </div>
          }
          onClose={() => setNonOwnerConfirm(null)}
          size="sm"
          title={t(m.largeFilesNonOwnerTitle)}
        >
          <div className="space-y-2.5 px-5 py-4 text-xs">
            <ul className="divide-y divide-border/50 rounded-lg border border-border/70">
              {nonOwnerConfirm.docs
                .filter((doc) => !doc.capabilities.can_restore)
                .map((doc) => (
                  <li
                    className="flex items-center justify-between gap-2 px-3 py-2"
                    key={doc.id}
                  >
                    <span className="truncate font-medium text-foreground">
                      {doc.title}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {doc.owner.display_name}
                    </span>
                  </li>
                ))}
            </ul>
            {confirmDrifted ? (
              <p
                className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 font-medium text-[var(--app-status-warning-text)]"
                data-testid="storage-large-files-confirm-drift"
                role="alert"
              >
                {t(m.largeFilesNonOwnerDriftWarning)}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}
