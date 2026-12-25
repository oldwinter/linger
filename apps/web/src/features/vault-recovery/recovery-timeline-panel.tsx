import {
  Alert02Icon,
  ArrowTurnBackwardIcon,
  Clock01Icon,
  Delete02Icon,
  PinIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type {
  RecoverySnapshotSummary,
  RecoverySnapshotTrigger,
  VaultMirrorClient,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { commonMessages } from "@/i18n/common.messages";
import { useTranslation, type useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { DiffViewer } from "./diff-viewer";
import { RecoveryEmptyPane, RecoverySplitPane } from "./split-pane";
import { vaultRecoveryMessages as m } from "./vault-recovery.messages";
import { useRecoverySnapshotDiff } from "./vault-recovery-queries";

export interface RecoveryTimelinePanelProps {
  readonly client: VaultMirrorClient;
  readonly tenantId: string;
  readonly snapshots: readonly RecoverySnapshotSummary[];
  readonly isLoading: boolean;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  readonly onLoadMore?: () => void;
  readonly isExpert: boolean;
  readonly triggerFilter: RecoverySnapshotTrigger | "";
  readonly onTriggerFilterChange: (next: RecoverySnapshotTrigger | "") => void;
  readonly selectedSnapshotId: string | undefined;
  readonly onSelectSnapshot: (snapshotId: string) => void;
  readonly onTogglePin: (snapshot: RecoverySnapshotSummary) => Promise<void>;
  readonly onDeleteSnapshot: (snapshotId: string) => Promise<void>;
  readonly onRestoreSnapshot: (snapshotId: string) => Promise<void>;
  readonly pinPending?: boolean;
  readonly restorePending: boolean;
  readonly deletePending: boolean;
}

const TRIGGER_OPTIONS: readonly RecoverySnapshotTrigger[] = [
  "manual",
  "pre_soul_edit",
  "pre_memory_edit",
  "pre_profile_edit",
  "pre_style_edit",
  "pre_rules_edit",
  "pre_routines_edit",
  "pre_mcp_edit",
  "pre_look_around_edit",
  "pre_skill_change",
  "pre_agent_import",
  "pre_agent_archive",
  "pre_agent_delete",
  "pre_mirror_apply",
  "pre_rollback",
  "nightly_dreaming",
];

function triggerLabel(
  trigger: string | null | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (trigger) {
    case "manual":
      return t(m.triggerManual);
    case "pre_soul_edit":
      return t(m.triggerPreSoulEdit);
    case "pre_memory_edit":
      return t(m.triggerPreMemoryEdit);
    case "pre_profile_edit":
      return t(m.triggerPreProfileEdit);
    case "pre_style_edit":
      return t(m.triggerPreStyleEdit);
    case "pre_rules_edit":
      return t(m.triggerPreRulesEdit);
    case "pre_routines_edit":
      return t(m.triggerPreRoutinesEdit);
    case "pre_mcp_edit":
      return t(m.triggerPreMcpEdit);
    case "pre_look_around_edit":
      return t(m.triggerPreLookAroundEdit);
    case "pre_skill_change":
      return t(m.triggerPreSkillChange);
    case "pre_agent_import":
      return t(m.triggerPreAgentImport);
    case "pre_agent_archive":
      return t(m.triggerPreAgentArchive);
    case "pre_agent_delete":
      return t(m.triggerPreAgentDelete);
    case "pre_mirror_apply":
      return t(m.triggerPreMirrorApply);
    case "pre_rollback":
      return t(m.triggerPreRollback);
    case "nightly_dreaming":
      return t(m.triggerNightlyDreaming);
    default: {
      const raw = typeof trigger === "string" ? trigger.trim() : "";
      return raw ? raw.replaceAll("_", " ") : "—";
    }
  }
}

function triggerTone(
  trigger: RecoverySnapshotTrigger,
): "info" | "neutral" | "success" | "warning" {
  switch (trigger) {
    case "manual":
      return "info";
    case "pre_rollback":
      return "warning";
    case "pre_mirror_apply":
      return "success";
    default:
      return "neutral";
  }
}

function formatSnapshotTime(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function shortSnapshotId(id: string): string {
  if (id.length <= 16) return id;
  if (id.startsWith("snap_")) {
    return id.slice(5, 17);
  }
  return id.slice(0, 12);
}

function snapshotCardSubtitle(
  snap: RecoverySnapshotSummary,
  t: ReturnType<typeof useT>,
): string | null {
  const customNote = snap.note?.trim();
  if (customNote) return customNote;
  if (
    snap.trigger === "pre_rollback" &&
    typeof snap.restored_from_snapshot_id === "string" &&
    snap.restored_from_snapshot_id.length > 0
  ) {
    return t(m.snapshotAutoTitlePreRollback, {
      id: snap.restored_from_snapshot_id.slice(0, 14),
    });
  }
  const agentName = snap.target_agent_name?.trim();
  if (agentName) return agentName;
  return null;
}

function snapshotDisplayTitle(
  snap: RecoverySnapshotSummary,
  t: ReturnType<typeof useT>,
): string {
  const customNote = snap.note?.trim();
  if (customNote) return customNote;
  if (
    snap.trigger === "pre_rollback" &&
    typeof snap.restored_from_snapshot_id === "string" &&
    snap.restored_from_snapshot_id.length > 0
  ) {
    return t(m.snapshotAutoTitlePreRollback, {
      id: snap.restored_from_snapshot_id.slice(0, 14),
    });
  }
  const triggerText = triggerLabel(snap.trigger, t);
  if (snap.target_agent_name) {
    return t(m.snapshotAutoTitleWithAgent, {
      agent: snap.target_agent_name,
      trigger: triggerText,
    });
  }
  return triggerText;
}

function SnapshotSummaryCard({
  isExpert,
  locale,
  snapshot,
  t,
}: {
  readonly isExpert: boolean;
  readonly locale: string;
  readonly snapshot: RecoverySnapshotSummary | undefined;
  readonly t: ReturnType<typeof useT>;
}) {
  if (!snapshot) return null;
  return (
    <div className="px-5">
      <div className="rounded-lg border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <StatusPill tone={triggerTone(snapshot.trigger)}>
            {triggerLabel(snapshot.trigger, t)}
          </StatusPill>
          <span className="shrink-0 text-[11px] text-app-muted tabular-nums">
            {formatSnapshotTime(snapshot.created_at, locale)}
          </span>
        </div>
        <p className="mt-1.5 font-medium text-app-ink">
          {snapshotDisplayTitle(snapshot, t)}
        </p>
        <p className="mt-0.5 text-[11px] text-app-muted tabular-nums">
          {t(m.snapshotAssetsCount, { count: snapshot.asset_count })}
          {isExpert ? ` · ${snapshot.id}` : ""}
        </p>
      </div>
    </div>
  );
}

export function RecoveryTimelinePanel(props: RecoveryTimelinePanelProps) {
  return <RecoveryTimelinePanelContent key={props.tenantId} {...props} />;
}

function RecoveryTimelinePanelContent({
  client,
  deletePending,
  hasMore = false,
  isExpert,
  isLoading,
  loadingMore = false,
  onDeleteSnapshot,
  onLoadMore,
  onRestoreSnapshot,
  onSelectSnapshot,
  onTogglePin,
  onTriggerFilterChange,
  pinPending = false,
  restorePending,
  selectedSnapshotId,
  snapshots,
  tenantId,
  triggerFilter,
}: RecoveryTimelinePanelProps) {
  const { language, t } = useTranslation();

  const safeSnapshots = Array.isArray(snapshots)
    ? snapshots.filter((s): s is RecoverySnapshotSummary =>
        Boolean(s && typeof s.id === "string"),
      )
    : [];

  const effectiveId =
    selectedSnapshotId && safeSnapshots.some((s) => s.id === selectedSnapshotId)
      ? selectedSnapshotId
      : safeSnapshots[0]?.id;

  const selectionScope = `${tenantId}\0${effectiveId ?? ""}\0${triggerFilter}`;
  const activeScopeRef = useRef(selectionScope);
  const seqRef = useRef(0);
  const actionPendingRef = useRef(false);
  useEffect(() => {
    activeScopeRef.current = selectionScope;
    seqRef.current += 1;
    actionPendingRef.current = false;
    return () => {
      activeScopeRef.current = "";
      seqRef.current += 1;
      actionPendingRef.current = false;
    };
  }, [selectionScope]);

  const [restoreConfirm, setRestoreConfirm] = useState<{
    id: string;
    scope: string;
  } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    id: string;
    scope: string;
  } | null>(null);
  const restoreConfirmId =
    restoreConfirm?.scope === selectionScope &&
    safeSnapshots.some((s) => s.id === restoreConfirm.id)
      ? restoreConfirm.id
      : null;
  const deleteConfirmId =
    deleteConfirm?.scope === selectionScope &&
    safeSnapshots.some((s) => s.id === deleteConfirm.id)
      ? deleteConfirm.id
      : null;

  async function runScopedAction(action: () => Promise<void>) {
    if (actionPendingRef.current) return;
    const reqScope = selectionScope;
    const reqSeq = ++seqRef.current;
    actionPendingRef.current = true;
    try {
      await action();
    } finally {
      if (activeScopeRef.current === reqScope && seqRef.current === reqSeq) {
        actionPendingRef.current = false;
      }
    }
  }

  const selectedSnapshot = safeSnapshots.find((s) => s.id === effectiveId);
  const diffQuery = useRecoverySnapshotDiff(client, tenantId, effectiveId);
  const diffFiles = Array.isArray(diffQuery.data?.files)
    ? diffQuery.data.files
    : [];

  return (
    <>
      <RecoverySplitPane
        left={
          <>
            {isExpert ? (
              <div className="border-b border-app-border p-3">
                <Select
                  aria-label={t(m.triggerAll)}
                  className="w-full"
                  onValueChange={(next) =>
                    onTriggerFilterChange(
                      next === "__all__"
                        ? ""
                        : (next as RecoverySnapshotTrigger),
                    )
                  }
                  value={triggerFilter || "__all__"}
                  variant="field"
                >
                  <SelectItem value="__all__">{t(m.triggerAll)}</SelectItem>
                  {TRIGGER_OPTIONS.map((opt) => (
                    <SelectItem key={opt} value={opt}>
                      {triggerLabel(opt, t)}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            ) : null}

            <div className="max-h-[32rem] flex-1 overflow-y-auto p-2">
              {isLoading ? (
                <div className="space-y-2 p-2">
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                </div>
              ) : safeSnapshots.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-xs text-app-muted">
                  <p>
                    {t(triggerFilter ? m.timelineFilterEmpty : m.timelineEmpty)}
                  </p>
                  {triggerFilter ? (
                    <Button
                      onClick={() => onTriggerFilterChange("")}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      {t(m.timelineClearFilters)}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-1">
                  {safeSnapshots.map((snap) => {
                    const selected = snap.id === effectiveId;
                    const cardSubtitle = snapshotCardSubtitle(snap, t);
                    return (
                      <button
                        className={cn(
                          "flex w-full flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left transition-colors",
                          selected
                            ? "border-app-border-strong bg-app-selected"
                            : "border-transparent hover:bg-app-hover",
                        )}
                        data-snapshot-card={snap.id}
                        key={snap.id}
                        onClick={() => onSelectSnapshot(snap.id)}
                        type="button"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <StatusPill tone={triggerTone(snap.trigger)}>
                            {triggerLabel(snap.trigger, t)}
                          </StatusPill>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {snap.pinned ? (
                              <Icon
                                className="shrink-0 text-app-info"
                                icon={PinIcon}
                                size={13}
                              />
                            ) : null}
                            <span className="text-[11px] text-app-muted tabular-nums">
                              {formatSnapshotTime(snap.created_at, language)}
                            </span>
                          </div>
                        </div>
                        {cardSubtitle ? (
                          <div className="truncate text-xs font-medium text-app-ink">
                            {cardSubtitle}
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-app-muted tabular-nums">
                          <span className="shrink-0 whitespace-nowrap">
                            {t(m.snapshotAssetsCount, {
                              count: snap.asset_count,
                            })}
                          </span>
                          {isExpert ? (
                            <span
                              className="truncate font-mono"
                              data-snapshot-short-id=""
                              title={snap.id}
                            >
                              {t(m.snapshotId, {
                                id: shortSnapshotId(snap.id),
                              })}
                            </span>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                  {hasMore && onLoadMore ? (
                    <div className="pt-2">
                      <Button
                        className="w-full"
                        loading={loadingMore}
                        onClick={onLoadMore}
                        size="compact"
                        tone="secondary"
                      >
                        {loadingMore
                          ? t(m.loadingMoreSnapshots)
                          : t(m.loadMoreSnapshots)}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </>
        }
        right={
          !selectedSnapshot ? (
            <RecoveryEmptyPane message={t(m.timelineSelectPrompt)} />
          ) : (
            <div className="flex min-w-0 flex-col">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-app-border px-4 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Icon
                      className="text-app-muted"
                      icon={Clock01Icon}
                      size={15}
                    />
                    <span className="text-sm font-medium text-app-ink">
                      {snapshotDisplayTitle(selectedSnapshot, t)}
                    </span>
                    {selectedSnapshot.pinned ? (
                      <StatusPill tone="info">{t(m.snapshotPinned)}</StatusPill>
                    ) : null}
                  </div>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-app-muted tabular-nums">
                    <span>
                      {formatSnapshotTime(
                        selectedSnapshot.created_at,
                        language,
                      )}{" "}
                      ·{" "}
                      {t(m.snapshotAssetsCount, {
                        count: selectedSnapshot.asset_count,
                      })}
                    </span>
                    {isExpert ? (
                      <span
                        className="whitespace-nowrap font-mono"
                        title={selectedSnapshot.id}
                      >
                        {t(m.snapshotId, {
                          id: shortSnapshotId(selectedSnapshot.id),
                        })}
                      </span>
                    ) : null}
                    {isExpert &&
                    typeof selectedSnapshot.composite_sha256 === "string" &&
                    selectedSnapshot.composite_sha256.length > 0 ? (
                      <span
                        className="whitespace-nowrap font-mono"
                        title={selectedSnapshot.composite_sha256}
                      >
                        {t(m.snapshotSha256, {
                          digest: selectedSnapshot.composite_sha256.slice(
                            0,
                            12,
                          ),
                        })}
                      </span>
                    ) : null}
                  </p>
                </div>

                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                  <Button
                    aria-label={
                      selectedSnapshot.pinned
                        ? t(m.snapshotUnpinAction)
                        : t(m.snapshotPinAction)
                    }
                    loading={pinPending}
                    onClick={() =>
                      void runScopedAction(() => onTogglePin(selectedSnapshot))
                    }
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={PinIcon} size={14} />
                    {selectedSnapshot.pinned
                      ? t(m.snapshotUnpinAction)
                      : t(m.snapshotPinAction)}
                  </Button>
                  <Button
                    aria-label={t(m.snapshotDeleteAction)}
                    data-voice-risk="never"
                    onClick={() =>
                      setDeleteConfirm({
                        id: selectedSnapshot.id,
                        scope: selectionScope,
                      })
                    }
                    size="compact"
                    tone="ghost"
                  >
                    <Icon icon={Delete02Icon} size={14} />
                  </Button>
                  <Button
                    data-voice-risk="never"
                    loading={restorePending}
                    onClick={() =>
                      setRestoreConfirm({
                        id: selectedSnapshot.id,
                        scope: selectionScope,
                      })
                    }
                    size="compact"
                    tone="primary"
                  >
                    <Icon icon={ArrowTurnBackwardIcon} size={14} />
                    {t(m.snapshotRestoreAction)}
                  </Button>
                </div>
              </div>

              <div className="min-w-0 space-y-3 p-4">
                {diffQuery.isPending ? (
                  <div className="space-y-2">
                    <p className="text-xs text-app-muted">
                      {t(m.snapshotDiffLoading)}
                    </p>
                    <Skeleton className="h-32 w-full" />
                  </div>
                ) : diffQuery.isError ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-app-danger-border bg-app-status-danger-surface px-4 py-3 text-xs text-app-danger"
                    data-testid="recovery-diff-error"
                    role="alert"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <Icon
                        className="mt-0.5 shrink-0"
                        icon={Alert02Icon}
                        size={15}
                      />
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-medium">
                          {t(m.snapshotDiffLoadFailed)}
                        </p>
                        {diffQuery.error instanceof Error &&
                        diffQuery.error.message ? (
                          <p className="break-words opacity-90">
                            {diffQuery.error.message}
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <Button
                      loading={diffQuery.isFetching}
                      onClick={() => void diffQuery.refetch()}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={RefreshIcon} size={13} />
                      <span>{t(commonMessages.retry)}</span>
                    </Button>
                  </div>
                ) : diffQuery.data ? (
                  diffFiles.length === 0 ? (
                    <div className="rounded-lg border border-app-border bg-app-surface-soft px-4 py-6 text-center text-xs text-app-muted">
                      {t(m.snapshotIdenticalToCurrent)}
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <p className="text-xs text-app-muted tabular-nums">
                        {t(m.snapshotDiffFilesChanged, {
                          count: diffFiles.length,
                        })}
                      </p>
                      {diffFiles.map((fileDiff) => (
                        <DiffViewer
                          addedLines={fileDiff.added_lines}
                          afterLabel={t(m.diffLabelSnapshot)}
                          beforeLabel={t(m.diffLabelAuthority)}
                          hunks={fileDiff.hunks}
                          key={fileDiff.relative_path}
                          removedLines={fileDiff.removed_lines}
                          title={fileDiff.relative_path}
                          truncated={fileDiff.truncated}
                        />
                      ))}
                    </div>
                  )
                ) : null}
              </div>
            </div>
          )
        }
      />

      {/* Reversible Restore Confirmation Dialog */}
      {restoreConfirmId ? (
        <ModalDialog
          description={t(m.snapshotRestoreDescription)}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button onClick={() => setRestoreConfirm(null)} tone="secondary">
                {t(m.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={restorePending}
                onClick={() => {
                  const target = restoreConfirmId;
                  setRestoreConfirm(null);
                  void runScopedAction(() => onRestoreSnapshot(target));
                }}
                tone="primary"
              >
                <Icon icon={ArrowTurnBackwardIcon} size={14} />
                {t(m.snapshotRestoreConfirm)}
              </Button>
            </div>
          }
          onClose={() => setRestoreConfirm(null)}
          size="sm"
          title={t(m.snapshotRestoreTitle)}
        >
          <SnapshotSummaryCard
            isExpert={isExpert}
            locale={language}
            snapshot={safeSnapshots.find((s) => s.id === restoreConfirmId)}
            t={t}
          />
        </ModalDialog>
      ) : null}

      {/* Delete Snapshot Confirmation Dialog */}
      {deleteConfirmId ? (
        <ModalDialog
          description={t(m.snapshotDeleteDescription)}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button onClick={() => setDeleteConfirm(null)} tone="secondary">
                {t(m.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={deletePending}
                onClick={() => {
                  const target = deleteConfirmId;
                  setDeleteConfirm(null);
                  void runScopedAction(() => onDeleteSnapshot(target));
                }}
                tone="danger"
              >
                {t(m.snapshotDeleteConfirm)}
              </Button>
            </div>
          }
          onClose={() => setDeleteConfirm(null)}
          size="sm"
          title={t(m.snapshotDeleteTitle)}
        >
          <SnapshotSummaryCard
            isExpert={isExpert}
            locale={language}
            snapshot={safeSnapshots.find((s) => s.id === deleteConfirmId)}
            t={t}
          />
        </ModalDialog>
      ) : null}
    </>
  );
}
