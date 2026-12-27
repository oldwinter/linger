import { RotateLeft01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CountdownRing } from "../viz/countdown-ring";
import {
  CHECKUP_DANGER_SURFACE_CLASS,
  CopyCommandButton,
  useCheckupInterfaceMode,
} from "./checkup-command-copy";
import {
  createLocalHealthIdempotencyKey,
  dismissLocalHealthFinding,
  invalidateLocalHealthQueries,
  type LocalHealthEngineKind,
  localHealthCheckupQueryKey,
  localHealthOverviewQueryOptions,
  rollbackLocalHealthTuning,
  runLocalHealthCheckup,
} from "./checkup-queries";
import {
  activeReportFindings,
  buildExternalEngineCommands,
  type CheckupConflictInfo,
  extractConflictInfo,
  findRollbackableSnapshot,
  formatCompactDecodeRate,
  formatCompactTtft,
  isHiddenCheckupOverview,
  isOverviewExternalReadOnly,
  resolveEngineLabel,
  resolveSimpleHeadline,
} from "./checkup-rules";
import {
  CheckupRollbackDialogs,
  type RollbackRequestOptions,
} from "./checkup-verification-ledger";
import { checkupMessages as m } from "./local-model-checkup.messages";
import { ResetDefaultsActionButton } from "../locmodel-ux-lingerx/reset-defaults-action";

const LazyLocalModelCheckupModal = lazy(async () => ({
  default: (await import("./checkup-modal")).LocalModelCheckupModal,
}));

export interface LocalModelCheckupStripProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly computerId: string;
  readonly offline?: boolean;
  readonly readOnlyExternal?: boolean;
  readonly externalEngineHint?: LocalHealthEngineKind;
  readonly controlledOpen?: boolean;
  readonly onControlledOpenChange?: (open: boolean) => void;
  readonly className?: string;
}

export function LocalModelCheckupStrip({
  client,
  tenantId,
  computerId,
  offline = false,
  readOnlyExternal = false,
  externalEngineHint,
  controlledOpen,
  onControlledOpenChange,
  className,
}: LocalModelCheckupStripProps) {
  const { language, t } = useTranslation();
  const desktop = useDesktopComputer();
  const isLocalDesktop = Boolean(
    desktop?.status?.computerId && desktop.status.computerId === computerId,
  );
  const mode = useCheckupInterfaceMode();
  const queryClient = useQueryClient();
  const isSimpleMode = mode?.simple === true;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [rollbackSnapshotId, setRollbackSnapshotId] = useState<string | null>(
    null,
  );
  const [rollbackConflict, setRollbackConflict] =
    useState<CheckupConflictInfo | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const runInFlightRef = useRef(false);
  const snoozeInFlightRef = useRef(false);
  const rollbackInFlightRef = useRef(false);

  const modalOpen = controlledOpen ?? uncontrolledOpen;
  function setModalOpen(next: boolean) {
    if (onControlledOpenChange) onControlledOpenChange(next);
    else setUncontrolledOpen(next);
  }

  const overviewQuery = useQuery({
    ...localHealthOverviewQueryOptions(client, tenantId, computerId),
    enabled: Boolean(tenantId && computerId),
  });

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
      void invalidateLocalHealthQueries(queryClient, tenantId, computerId);
      setModalOpen(true);
    },
  });

  const snoozeMutation = useMutation({
    mutationFn: (reportId: string) =>
      dismissLocalHealthFinding(client, tenantId, computerId, {
        action: "snooze",
        report_id: reportId,
        snooze_days: 7,
      }),
    onSettled: () => {
      snoozeInFlightRef.current = false;
    },
    onSuccess: () => {
      showToast({ message: t(m.snoozeSuccessToast), tone: "neutral" });
      void invalidateLocalHealthQueries(queryClient, tenantId, computerId);
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (options: RollbackRequestOptions) =>
      rollbackLocalHealthTuning(client, tenantId, computerId, {
        ...(options.force ? { force: true } : {}),
        idempotency_key: createLocalHealthIdempotencyKey("lh-strip-rollback"),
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
      setRollbackSnapshotId(null);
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

  const overview = overviewQuery.data;
  if (isHiddenCheckupOverview(overview)) {
    return null;
  }
  const data = overview!;
  const effectiveOffline = offline || !data.online;
  const isOwner = data.viewer_is_owner;
  const externalMode = isOverviewExternalReadOnly(data, readOnlyExternal);
  const findings = activeReportFindings(data.latest_report).filter(
    (item) => !item.applied,
  );
  const firstExternalCommand = externalMode
    ? findings
        .flatMap((finding) => buildExternalEngineCommands(finding))
        .find((item) => item.kind === "shell_command")?.command
    : undefined;
  const isRegressed =
    data.status === "regressed" ||
    Boolean(data.active_verification?.rollback_recommended);
  const snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
  const samplingProgress = data.sampling_progress;
  const rollbackSnapshot = isRegressed
    ? findRollbackableSnapshot(snapshots, data.active_verification?.snapshot_id)
    : null;

  function triggerRunCheckup() {
    if (effectiveOffline || runInFlightRef.current || runMutation.isPending) {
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

  function triggerSnooze(reportId: string | undefined) {
    if (
      effectiveOffline ||
      !reportId ||
      snoozeInFlightRef.current ||
      snoozeMutation.isPending
    ) {
      return;
    }
    snoozeInFlightRef.current = true;
    try {
      snoozeMutation.mutate(reportId);
    } catch (error) {
      snoozeInFlightRef.current = false;
      throw error;
    }
  }

  async function submitStripRollback(options: RollbackRequestOptions) {
    if (
      effectiveOffline ||
      rollbackInFlightRef.current ||
      rollbackMutation.isPending
    ) {
      return;
    }
    rollbackInFlightRef.current = true;
    try {
      await rollbackMutation.mutateAsync(options);
    } catch {
      // Error state is handled by mutation callbacks.
    } finally {
      rollbackInFlightRef.current = false;
    }
  }

  function renderStripContent() {
    // 1. External BYOK read-only engine presentation
    if (externalMode) {
      const engineName = resolveEngineLabel(
        externalEngineHint ?? data.engine_kind,
        t,
      );
      const hasCommands = Boolean(firstExternalCommand);
      return (
        <div
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-border bg-card px-4 py-3"
          data-checkup-state="external_readonly"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs">
            <StatusPill tone="info">
              {t(m.externalEngineReadOnlyBadge)}
            </StatusPill>
            <span className="font-medium text-foreground">
              {hasCommands
                ? t(m.stripExternalAdvisory, {
                    count: findings.length,
                    engine: engineName,
                  })
                : t(m.stripExternalHealthy, { engine: engineName })}
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {firstExternalCommand ? (
              <CopyCommandButton command={firstExternalCommand} />
            ) : null}
            {isOwner ? (
              <Button
                onClick={() => setModalOpen(true)}
                size="compact"
                tone="subtle"
              >
                {t(m.openReportButton)}
              </Button>
            ) : null}
          </div>
        </div>
      );
    }

    // 2. Sample collecting baseline state
    if (data.status === "collecting") {
      const current =
        typeof samplingProgress?.valid_turns === "number" &&
        Number.isFinite(samplingProgress.valid_turns)
          ? Math.max(0, samplingProgress.valid_turns)
          : 0;
      const target =
        typeof samplingProgress?.min_sample_turns === "number" &&
        Number.isFinite(samplingProgress.min_sample_turns)
          ? Math.max(1, samplingProgress.min_sample_turns)
          : 1;
      const pct = Math.min(100, Math.round((current / target) * 100));
      return (
        <div
          className="space-y-2 rounded-2xl border border-border bg-card px-4 py-3"
          data-checkup-state="collecting"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2.5 text-xs">
              <CountdownRing
                ariaLabel={t(m.stripCollectingProgress, { current, target })}
                remainingSeconds={current}
                size={20}
                tone="progress"
                totalSeconds={target}
              />
              <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="font-medium tabular-nums text-foreground">
                  {isSimpleMode
                    ? t(m.stripCollectingSimple, { current, target })
                    : t(m.stripCollectingTitle)}
                </span>
                {!isSimpleMode ? (
                  <span className="tabular-nums text-muted-foreground">
                    {t(m.stripCollectingProgress, { current, target })}
                  </span>
                ) : null}
              </div>
            </div>
            {isOwner ? (
              <Button
                data-testid="strip-try-checkup-button"
                disabled={effectiveOffline || runMutation.isPending}
                loading={runMutation.isPending}
                onClick={triggerRunCheckup}
                size="compact"
                title={effectiveOffline ? t(m.offlineReadOnlyHint) : undefined}
                tone="subtle"
              >
                {t(m.tryCheckupButton)}
              </Button>
            ) : null}
          </div>
          <div className="h-[3px] w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-telemetry-weights transition-[width] duration-200 motion-reduce:transition-none"
              style={{ width: `${Math.max(4, pct)}%` }}
            />
          </div>
        </div>
      );
    }

    // 3. Healthy quiet single-line capsule (~44px)
    if (data.status === "healthy" && !isRegressed) {
      const decodeRate = formatCompactDecodeRate(
        data.current_metrics?.decode_tok_s_avg,
        language,
      );
      const ttft = formatCompactTtft(
        data.current_metrics?.ttft_ms_p50,
        language,
      );
      const windowDays =
        typeof samplingProgress?.window_days === "number" &&
        Number.isFinite(samplingProgress.window_days) &&
        samplingProgress.window_days > 0
          ? samplingProgress.window_days
          : 7;
      const summaryLine = isSimpleMode
        ? t(m.stripHealthySimple)
        : decodeRate && ttft
          ? t(m.stripHealthyExpert, {
              decodeRate,
              ttft,
              windowDays,
            })
          : t(m.stripHealthyNoMetrics);

      return (
        <div
          className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-card px-4 py-2.5"
          data-checkup-state="healthy"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-telemetry-ok"
            />
            <span className="truncate tabular-nums text-foreground">
              {summaryLine}
            </span>
          </div>
          {isOwner ? (
            <div className="flex shrink-0 items-center gap-2 text-xs">
              {snapshots.length > 0 ? (
                <button
                  className="font-medium text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => setModalOpen(true)}
                  type="button"
                >
                  {t(m.tuningHistoryButton)}
                </button>
              ) : null}
              <button
                className="font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
                disabled={effectiveOffline || runMutation.isPending}
                onClick={triggerRunCheckup}
                title={effectiveOffline ? t(m.offlineReadOnlyHint) : undefined}
                type="button"
              >
                {runMutation.isPending
                  ? t(m.runningCheckupButton)
                  : t(m.manualCheckupButton)}
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    // 4. Regressed or Critical alert state
    if (isRegressed || data.status === "critical") {
      const headline = isSimpleMode
        ? resolveSimpleHeadline(data, t)
        : isRegressed
          ? t(m.stripRegressedTitle)
          : t(m.stripCriticalTitle);
      return (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3",
            CHECKUP_DANGER_SURFACE_CLASS,
          )}
          data-checkup-state={isRegressed ? "regressed" : "critical"}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs">
            <StatusPill tone="danger">
              {isRegressed ? t(m.statusRegressed) : t(m.statusCritical)}
            </StatusPill>
            <span className="min-w-0 font-medium text-foreground">
              {headline}
            </span>
            {effectiveOffline ? (
              <span className="text-[11px] text-muted-foreground">
                · {t(m.offlineReadOnlyHint)}
              </span>
            ) : null}
          </div>

          {isOwner ? (
            <div className="flex max-w-full flex-wrap items-center gap-2">
              {isRegressed && rollbackSnapshot ? (
                <Button
                  data-testid="strip-rollback-button"
                  data-voice-risk="never"
                  disabled={effectiveOffline || rollbackMutation.isPending}
                  onClick={() => {
                    setRollbackConflict(null);
                    setRollbackError(null);
                    setRollbackSnapshotId(rollbackSnapshot.snapshot_id);
                  }}
                  size="compact"
                  title={
                    effectiveOffline ? t(m.offlineReadOnlyHint) : undefined
                  }
                  tone="danger"
                >
                  <Icon icon={RotateLeft01Icon} size={13} />
                  {t(m.rollbackPrimaryButton)}
                </Button>
              ) : null}
              <ResetDefaultsActionButton
                client={client}
                computerId={computerId}
                disabled={effectiveOffline}
                isLocalDesktop={isLocalDesktop}
                tenantId={tenantId}
                tone="subtle"
              />
              <Button
                data-testid="strip-open-checkup-button"
                onClick={() => setModalOpen(true)}
                size="compact"
                tone={isRegressed && rollbackSnapshot ? "secondary" : "primary"}
              >
                {isRegressed
                  ? t(m.viewComparisonButton)
                  : findings.length > 0
                    ? t(m.openCheckupWithCount, { count: findings.length })
                    : t(m.openCheckupButton)}
              </Button>
            </div>
          ) : null}
        </div>
      );
    }

    // 5. Advisory suggestion state
    const advisoryHeadline = isSimpleMode
      ? resolveSimpleHeadline(data, t)
      : t(m.stripAdvisoryTitle, { count: Math.max(1, findings.length) });
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3"
        data-checkup-state="advisory"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs">
          <StatusPill tone="warning">{t(m.statusAdvisory)}</StatusPill>
          <span className="min-w-0 font-medium text-foreground">
            {advisoryHeadline}
          </span>
        </div>

        {isOwner ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {data.latest_report?.report_id ? (
              <Button
                data-testid="strip-snooze-button"
                data-voice-risk="never"
                disabled={effectiveOffline || snoozeMutation.isPending}
                loading={snoozeMutation.isPending}
                onClick={() => triggerSnooze(data.latest_report?.report_id)}
                size="compact"
                tone="ghost"
              >
                {t(m.snoozeSevenDays)}
              </Button>
            ) : null}
            <Button
              data-testid="strip-open-checkup-button"
              onClick={() => setModalOpen(true)}
              size="compact"
              tone="primary"
            >
              {findings.length > 0
                ? t(m.openCheckupWithCount, { count: findings.length })
                : t(m.openCheckupButton)}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <section
      aria-label={t(m.stripRegionAria)}
      className={cn("mt-3", className)}
      data-testid="local-model-checkup-strip"
    >
      {renderStripContent()}

      {modalOpen ? (
        <Suspense fallback={null}>
          <LazyLocalModelCheckupModal
            client={client}
            computerId={computerId}
            initialOverview={data}
            offline={effectiveOffline}
            onClose={() => setModalOpen(false)}
            open={modalOpen}
            readOnlyExternal={externalMode}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}

      <CheckupRollbackDialogs
        confirmSnapshotId={rollbackSnapshotId}
        onCancel={() => {
          setRollbackConflict(null);
          setRollbackError(null);
          setRollbackSnapshotId(null);
        }}
        onSubmit={submitStripRollback}
        rollbackConflict={rollbackConflict}
        rollbackError={rollbackError}
        rollbackPending={rollbackMutation.isPending}
        showDriftedKeys
      />
    </section>
  );
}
