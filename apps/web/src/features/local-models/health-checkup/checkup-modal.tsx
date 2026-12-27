import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { showToast } from "@/components/ui/toast-store";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import { useCheckupInterfaceMode } from "./checkup-command-copy";

import {
  type ApplyProgressStage,
  CheckupExpertView,
} from "./checkup-expert-view";
import {
  applyLocalHealthTuning,
  createLocalHealthIdempotencyKey,
  dismissLocalHealthFinding,
  invalidateLocalHealthQueries,
  type LocalHealthFinding,
  type LocalHealthOverviewResponse,
  localHealthCheckupQueryKey,
  localHealthOverviewQueryOptions,
  rollbackLocalHealthTuning,
  runLocalHealthCheckup,
} from "./checkup-queries";
import {
  actionableWritableFindings,
  type CheckupConflictInfo,
  extractConflictInfo,
  isOverviewExternalReadOnly,
  type SimpleCheckupActionCard,
} from "./checkup-rules";
import { CheckupSimpleView } from "./checkup-simple-view";
import type { RollbackRequestOptions } from "./checkup-verification-ledger";
import { checkupMessages as m } from "./local-model-checkup.messages";

export interface LocalModelCheckupModalProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly computerId: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly offline?: boolean;
  readonly readOnlyExternal?: boolean;
  readonly initialOverview?: LocalHealthOverviewResponse | null;
}

export function LocalModelCheckupModal({
  client,
  tenantId,
  computerId,
  open,
  onClose,
  offline = false,
  readOnlyExternal = false,
  initialOverview,
}: LocalModelCheckupModalProps) {
  const t = useT();
  const mode = useCheckupInterfaceMode();
  const queryClient = useQueryClient();
  const isSimpleMode = mode?.simple === true;
  const [expandExpert, setExpandExpert] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [applyStage, setApplyStage] = useState<ApplyProgressStage>("idle");
  const [applyPendingSingleId, setApplyPendingSingleId] = useState<
    string | null
  >(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyConflict, setApplyConflict] =
    useState<CheckupConflictInfo | null>(null);
  const [deferredAgentCount, setDeferredAgentCount] = useState(0);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [rollbackConflict, setRollbackConflict] =
    useState<CheckupConflictInfo | null>(null);
  const [dismissPendingId, setDismissPendingId] = useState<string | null>(null);
  const lastComputerIdRef = useRef(computerId);
  const lastReportIdRef = useRef<string | null>(null);
  const viewedReportIdRef = useRef<string | null>(null);
  const stageTimersRef = useRef<number[]>([]);
  const runInFlightRef = useRef(false);
  const applyInFlightRef = useRef(false);
  const dismissInFlightRef = useRef(false);
  const rollbackInFlightRef = useRef(false);

  const overviewQuery = useQuery({
    ...localHealthOverviewQueryOptions(client, tenantId, computerId),
    enabled: open && Boolean(tenantId && computerId),
    initialData: initialOverview ?? undefined,
  });

  const overview = overviewQuery.data ?? initialOverview ?? null;
  const effectiveOffline = offline || overview?.online === false;
  const effectiveExternal = isOverviewExternalReadOnly(
    overview,
    readOnlyExternal,
  );
  const reportId = overview?.latest_report?.report_id ?? null;

  function clearStageTimers() {
    for (const id of stageTimersRef.current) {
      window.clearTimeout(id);
    }
    stageTimersRef.current = [];
  }

  useEffect(() => () => clearStageTimers(), []);

  // Reset local modal state when switching target computerId.
  useEffect(() => {
    if (lastComputerIdRef.current === computerId) return;
    lastComputerIdRef.current = computerId;
    lastReportIdRef.current = null;
    viewedReportIdRef.current = null;
    setExpandExpert(false);
    setDeferredAgentCount(0);
    setSelectedIds(new Set());
    setApplyConflict(null);
    setApplyError(null);
    setRollbackConflict(null);
    setRollbackError(null);
  }, [computerId]);

  // Pre-select writable actionable findings when a new report loads, and prune
  // already-applied or dismissed finding IDs whenever the current report refreshes.
  useEffect(() => {
    if (!open || !overview?.latest_report) return;
    const writable = actionableWritableFindings(overview.latest_report);
    const writableIdSet = new Set(writable.map((item) => item.finding_id));
    if (lastReportIdRef.current !== overview.latest_report.report_id) {
      lastReportIdRef.current = overview.latest_report.report_id;
      setSelectedIds(writableIdSet);
      setApplyConflict(null);
      setApplyError(null);
      return;
    }
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (writableIdSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, overview?.latest_report]);

  // Mark report as viewed once per report_id (resource identity only).
  useEffect(() => {
    if (
      !open ||
      !reportId ||
      !overview ||
      overview.latest_report?.status !== "ready" ||
      !overview.viewer_is_owner ||
      effectiveOffline
    ) {
      return;
    }
    if (viewedReportIdRef.current === reportId) return;
    viewedReportIdRef.current = reportId;
    void dismissLocalHealthFinding(client, tenantId, computerId, {
      action: "mark_viewed",
      report_id: reportId,
    }).catch(() => undefined);
  }, [
    client,
    computerId,
    effectiveOffline,
    open,
    overview,
    reportId,
    tenantId,
  ]);

  const runMutation = useMutation({
    mutationFn: () =>
      runLocalHealthCheckup(client, tenantId, computerId, { force: true }),
    onSettled: () => {
      runInFlightRef.current = false;
    },
    onSuccess: (response) => {
      queryClient.setQueryData(
        localHealthCheckupQueryKey(tenantId, computerId),
        response.overview,
      );
      setApplyConflict(null);
      setApplyError(null);
      void invalidateLocalHealthQueries(queryClient, tenantId, computerId);
    },
    onError: (error) => {
      setApplyError(extractConflictInfo(error, t).message);
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (findingIds: readonly string[]) => {
      if (!overview?.latest_report) {
        throw new Error("Missing report");
      }
      return applyLocalHealthTuning(client, tenantId, computerId, {
        expected_daemon_config_gen: overview.daemon_config_gen,
        finding_ids: [...findingIds],
        idempotency_key: createLocalHealthIdempotencyKey("lh-apply"),
        report_id: overview.latest_report.report_id,
      });
    },
    onMutate: (findingIds) => {
      setApplyConflict(null);
      setApplyError(null);
      setDeferredAgentCount(0);
      setApplyPendingSingleId(findingIds.length === 1 ? findingIds[0]! : null);
      setApplyStage("snapshot");
      clearStageTimers();
      if (typeof window !== "undefined") {
        stageTimersRef.current = [
          window.setTimeout(() => setApplyStage("write"), 280),
          window.setTimeout(() => setApplyStage("verify"), 760),
        ];
      }
    },
    onSettled: () => {
      applyInFlightRef.current = false;
    },
    onSuccess: (response, appliedIds) => {
      clearStageTimers();
      setApplyStage("idle");
      setApplyPendingSingleId(null);
      const pendingSwitches = Array.isArray(response?.pending_agent_switches)
        ? response.pending_agent_switches
        : [];
      setDeferredAgentCount(pendingSwitches.length);
      setSelectedIds((prev) => {
        const appliedSet = new Set(appliedIds);
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (appliedSet.has(id)) {
            changed = true;
          } else {
            next.add(id);
          }
        }
        return changed ? next : prev;
      });
      showToast({
        message: response.reload_required
          ? t(m.applySuccessReloadToast, {
              seconds: Math.max(1, response.estimated_reload_sec || 6),
            })
          : t(m.applySuccessToast),
        tone: "success",
      });
      void invalidateLocalHealthQueries(queryClient, tenantId, computerId, {
        includeLocalModels: true,
      });
    },
    onError: (error) => {
      clearStageTimers();
      setApplyStage("idle");
      setApplyPendingSingleId(null);
      const info = extractConflictInfo(error, t);
      if (info.kind === "config_drifted" || info.kind === "apply_in_progress") {
        setApplyConflict(info);
      }
      setApplyError(info.message);
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (options: RollbackRequestOptions) =>
      rollbackLocalHealthTuning(client, tenantId, computerId, {
        ...(options.force ? { force: true } : {}),
        idempotency_key: createLocalHealthIdempotencyKey("lh-rollback"),
        ...(options.skipDriftedKeys ? { skip_drifted_keys: true } : {}),
        snapshot_id: options.snapshotId,
      }),
    onMutate: () => {
      setRollbackError(null);
    },
    onSettled: () => {
      rollbackInFlightRef.current = false;
    },
    onSuccess: (response) => {
      setRollbackConflict(null);
      setRollbackError(null);
      const skippedKeys = Array.isArray(response?.skipped_keys)
        ? response.skipped_keys
        : [];
      const restoredKeys = Array.isArray(response?.restored_keys)
        ? response.restored_keys
        : [];
      showToast({
        message:
          skippedKeys.length > 0
            ? t(m.rollbackPartialToast, {
                restored: restoredKeys.length,
                skipped: skippedKeys.length,
              })
            : t(m.rollbackSuccessToast),
        tone: "success",
      });
      void invalidateLocalHealthQueries(queryClient, tenantId, computerId, {
        includeLocalModels: true,
      });
    },
    onError: (error) => {
      const info = extractConflictInfo(error, t);
      if (info.kind === "manual_drift") {
        setRollbackConflict(info);
        setRollbackError(null);
        return;
      }
      setRollbackError(info.message);
    },
  });

  const dismissMutation = useMutation({
    mutationFn: (input: {
      findingId: string;
      ruleId: LocalHealthFinding["rule_id"];
      dedupFingerprint: string;
    }) => {
      if (!overview?.latest_report) {
        throw new Error("Missing report");
      }
      return dismissLocalHealthFinding(client, tenantId, computerId, {
        action: "dismiss",
        dedup_fingerprint: input.dedupFingerprint,
        finding_id: input.findingId,
        report_id: overview.latest_report.report_id,
        rule_id: input.ruleId,
      });
    },
    onMutate: (input) => {
      setDismissPendingId(input.findingId);
    },
    onSettled: () => {
      dismissInFlightRef.current = false;
    },
    onSuccess: (_res, input) => {
      setDismissPendingId(null);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(input.findingId);
        return next;
      });
      showToast({ message: t(m.dismissSuccessToast), tone: "neutral" });
      void invalidateLocalHealthQueries(queryClient, tenantId, computerId);
    },
    onError: (error) => {
      setDismissPendingId(null);
      setApplyError(extractConflictInfo(error, t).message);
    },
  });

  if (!open) return null;

  const showSimple = isSimpleMode && !expandExpert;

  function toggleFinding(findingId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(findingId)) next.delete(findingId);
      else next.add(findingId);
      return next;
    });
  }

  async function handleRollback(
    options: RollbackRequestOptions,
  ): Promise<boolean> {
    if (
      effectiveOffline ||
      rollbackInFlightRef.current ||
      rollbackMutation.isPending
    ) {
      return false;
    }
    rollbackInFlightRef.current = true;
    try {
      await rollbackMutation.mutateAsync(options);
      return true;
    } catch {
      return false;
    } finally {
      rollbackInFlightRef.current = false;
    }
  }

  function clearRollbackState() {
    setRollbackConflict(null);
    setRollbackError(null);
  }

  function triggerRunCheckup() {
    if (
      effectiveOffline ||
      runInFlightRef.current ||
      runMutation.isPending ||
      applyInFlightRef.current ||
      applyMutation.isPending
    ) {
      return;
    }
    runInFlightRef.current = true;
    try {
      runMutation.mutate();
    } catch (error) {
      runInFlightRef.current = false;
      throw error;
    }
  }

  function triggerApply(findingIds: readonly string[]) {
    if (
      effectiveOffline ||
      findingIds.length === 0 ||
      applyInFlightRef.current ||
      applyMutation.isPending
    ) {
      return;
    }
    applyInFlightRef.current = true;
    try {
      applyMutation.mutate(findingIds);
    } catch (error) {
      applyInFlightRef.current = false;
      throw error;
    }
  }

  function triggerDismiss(input: {
    findingId: string;
    ruleId: LocalHealthFinding["rule_id"];
    dedupFingerprint: string;
  }) {
    if (
      effectiveOffline ||
      dismissInFlightRef.current ||
      dismissMutation.isPending ||
      applyInFlightRef.current ||
      applyMutation.isPending
    ) {
      return;
    }
    dismissInFlightRef.current = true;
    try {
      dismissMutation.mutate(input);
    } catch (error) {
      dismissInFlightRef.current = false;
      throw error;
    }
  }

  function handleApplySimpleCard(card: SimpleCheckupActionCard) {
    triggerApply([card.findingId]);
  }

  function handleDismissSimpleCard(card: SimpleCheckupActionCard) {
    triggerDismiss({
      dedupFingerprint: card.dedupFingerprint,
      findingId: card.findingId,
      ruleId: card.ruleId,
    });
  }

  const mutationPending = applyMutation.isPending || rollbackMutation.isPending;

  function handleDialogClose() {
    if (mutationPending) return;
    onClose();
  }

  function handleApplySelected() {
    const actionableIds = new Set(
      actionableWritableFindings(overview?.latest_report).map(
        (item) => item.finding_id,
      ),
    );
    const ids = [...selectedIds].filter((id) => actionableIds.has(id));
    if (ids.length === 0) return;
    triggerApply(ids);
  }

  return (
    <ModalDialog
      closeOnBackdrop={!mutationPending}
      description={
        showSimple ? t(m.modalDescriptionSimple) : t(m.modalDescription)
      }
      onCancel={handleDialogClose}
      onClose={handleDialogClose}
      size="xl"
      title={t(m.modalTitle)}
    >
      <div
        className="workspace-scrollbar max-h-[72dvh] overflow-y-auto px-5 pt-4 pb-0"
        data-testid="local-model-checkup-modal-body"
      >
        {!overview ? (
          <div className="space-y-3 pb-4" aria-busy="true">
            <Skeleton className="h-14 w-full rounded-xl" />
            <Skeleton className="h-32 w-full rounded-xl" />
            <Skeleton className="h-24 w-full rounded-xl" />
          </div>
        ) : showSimple ? (
          <CheckupSimpleView
            applyConflict={applyConflict}
            applyError={applyError}
            applyPendingFindingId={applyPendingSingleId}
            dismissPendingId={dismissPendingId}
            offline={effectiveOffline}
            onApplyCard={handleApplySimpleCard}
            onClearRollbackState={clearRollbackState}
            onDismissCard={handleDismissSimpleCard}
            onRefreshCheckup={triggerRunCheckup}
            onRollback={handleRollback}
            onShowTechnicalDetails={() => setExpandExpert(true)}
            overview={overview}
            readOnlyExternal={effectiveExternal}
            rollbackConflict={rollbackConflict}
            rollbackError={rollbackError}
            rollbackPending={rollbackMutation.isPending}
          />
        ) : (
          <CheckupExpertView
            applyConflict={applyConflict}
            applyError={applyError}
            applyPending={applyMutation.isPending}
            applyStage={applyStage}
            deferredAgentCount={deferredAgentCount}
            dismissPendingId={dismissPendingId}
            offline={effectiveOffline}
            onApplySelected={handleApplySelected}
            onBackToSimple={() => setExpandExpert(false)}
            onClearRollbackState={clearRollbackState}
            onDismissFinding={(finding) =>
              triggerDismiss({
                dedupFingerprint: finding.dedup_fingerprint,
                findingId: finding.finding_id,
                ruleId: finding.rule_id,
              })
            }
            onRollback={handleRollback}
            onRunCheckup={triggerRunCheckup}
            onToggleFinding={toggleFinding}
            overview={overview}
            readOnlyExternal={effectiveExternal}
            rollbackConflict={rollbackConflict}
            rollbackError={rollbackError}
            rollbackPending={rollbackMutation.isPending}
            runPending={runMutation.isPending}
            selectedFindingIds={selectedIds}
            showBackToSimple={isSimpleMode}
          />
        )}
      </div>
    </ModalDialog>
  );
}
