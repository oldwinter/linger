import {
  Activity01Icon,
  ClipboardCopyIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { Suspense, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { getAirgapCloudBlockedCard } from "./airgap-blocked-slot";
import type { TeamHubRunVisibilityKind } from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { liveCenterDismissMessages as dm } from "../action-center/live-center-dismiss.messages";
import { openPanelTab } from "../task-sidebar/panel-tab-store";
import type { TenantFailedRoomRun } from "../use-room-activity";
import {
  formatFailedLatestActivityStage,
  formatFailureTimestamp,
  formatQuotaResetRemaining,
  formatRuntimeFailureDiagnostics,
  isQuotaResetInPast,
  runtimeExecutableOverrideHint,
  runtimeFailureDiagnostic,
  runtimeFailureMessage,
  runtimeRunTriggerLabel,
} from "./runtime-failure-message";
import type { RuntimeExecutionFailure } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

const COPY_FEEDBACK_MS = 2_000;
const QUOTA_RESET_TICK_MS = 60_000;

/**
 * Returns a live-updating localized remaining-wait string until `iso` and
 * automatically clears once the reset deadline passes. Schedules no timer when
 * there is no valid future timestamp, and aligns each tick to the minute /
 * exact deadline boundary.
 */
export function useQuotaResetRemaining(
  iso: string | undefined,
  t: Translate,
): string | undefined {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const targetMs = iso ? Date.parse(iso) : Number.NaN;
  const currentNowMs = Date.now();
  const remaining = formatQuotaResetRemaining(iso, t, currentNowMs);

  useEffect(() => {
    if (!Number.isFinite(targetMs)) return;
    const baselineMs = Date.now();
    const diffMs = targetMs - (baselineMs > nowMs ? baselineMs : nowMs);
    if (diffMs <= 0) return;
    const delayMs =
      diffMs <= QUOTA_RESET_TICK_MS
        ? diffMs
        : diffMs % QUOTA_RESET_TICK_MS || QUOTA_RESET_TICK_MS;
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [nowMs, targetMs]);

  return remaining;
}

export function CopyDiagnosticsButton({
  className,
  compact = false,
  diagnosticsText,
}: {
  className?: string;
  compact?: boolean;
  diagnosticsText: string;
}) {
  const t = useT();
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try {
      await writeClipboardText(diagnosticsText);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setStatus("idle");
    }, COPY_FEEDBACK_MS);
  };

  const label =
    status === "copied"
      ? t(m.diagnosticsCopied)
      : status === "failed"
        ? t(m.diagnosticsCopyFailed)
        : t(m.copyDiagnostics);

  return (
    <button
      aria-label={label}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        compact
          ? "h-6.5 px-2.5 text-2xs font-medium"
          : "h-7 px-2.5 text-xs font-medium",
        status === "failed" && "text-app-danger",
        className,
      )}
      data-testid="copy-failure-diagnostics"
      onClick={(event) => {
        event.stopPropagation();
        void handleCopy();
      }}
      title={label}
      type="button"
    >
      <Icon
        className={cn(
          "shrink-0",
          status === "copied" ? "text-app-success" : "text-app-muted",
        )}
        icon={status === "copied" ? Tick02Icon : ClipboardCopyIcon}
        size={compact ? 11 : 12}
      />
      <span>{label}</span>
    </button>
  );
}

export interface RuntimeFailureDiagnosticsDetailsProps {
  agentDisplayName?: string;
  attemptCount?: number;
  compact?: boolean;
  failedAt?: string;
  failure?: RuntimeExecutionFailure;
  latestActivity?: string;
  onViewLogs?: () => void;
  roomId?: string;
  roomName?: string;
  runId?: string;
  showHeadline?: boolean;
  statusRoomId?: string;
  statusRoomName?: string;
  stopReason?: string;
  viewLogsLabel?: string;
  visibilityKind?: TeamHubRunVisibilityKind;
  visibilityTitle?: string;
}

export function RuntimeFailureDiagnosticsDetails({
  agentDisplayName,
  attemptCount,
  compact = false,
  failedAt,
  failure,
  latestActivity,
  onViewLogs,
  roomId,
  roomName,
  runId,
  showHeadline = true,
  statusRoomId,
  statusRoomName,
  stopReason,
  viewLogsLabel,
  visibilityKind,
  visibilityTitle,
}: RuntimeFailureDiagnosticsDetailsProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const airgapCloudBlocked =
    failure?.code?.trim().toUpperCase() === "AIRGAP_CLOUD_MODEL_BLOCKED" ||
    Boolean(stopReason?.toUpperCase().includes("AIRGAP_CLOUD_MODEL_BLOCKED"));

  const reason = runtimeFailureMessage(t, failure);
  const diagnostic = runtimeFailureDiagnostic(failure);
  const detail = failure?.detail?.trim();
  const formattedFailedAt = formatFailureTimestamp(failedAt, locale);
  const formattedQuotaReset = formatFailureTimestamp(
    failure?.quota_resets_at,
    locale,
  );
  const quotaResetRemaining = useQuotaResetRemaining(
    failure?.quota_resets_at,
    t,
  );
  const quotaAlreadyReset = Boolean(
    formattedQuotaReset &&
    !quotaResetRemaining &&
    isQuotaResetInPast(failure?.quota_resets_at),
  );
  const quotaResetLine = formattedQuotaReset
    ? quotaResetRemaining
      ? t(m.failureQuotaResetsAtWithRemaining, {
          remaining: quotaResetRemaining,
          time: formattedQuotaReset,
        })
      : quotaAlreadyReset
        ? t(dm.failureQuotaAlreadyResetAt, { time: formattedQuotaReset })
        : t(m.failureQuotaResetsAt, { time: formattedQuotaReset })
    : undefined;
  const triggerLabel = runtimeRunTriggerLabel(
    t,
    visibilityKind,
    visibilityTitle,
  );
  const inThread = Boolean(statusRoomId && roomId && statusRoomId !== roomId);
  const threadLabel = inThread
    ? statusRoomName?.trim()
      ? t(m.failureInThread, { name: statusRoomName.trim() })
      : t(m.failureInThreadUnnamed)
    : undefined;
  const trimmedActivity = latestActivity?.trim();
  const displayActivity = formatFailedLatestActivityStage(trimmedActivity, t);
  const trimmedAccountEmail = failure?.account_email?.trim();
  const trimmedExecutableOverride = failure?.executable_override?.trim();
  const executableOverrideHint = runtimeExecutableOverrideHint(t, failure);
  const trimmedProfile = failure?.profile_id?.trim();

  const diagnosticsText = formatRuntimeFailureDiagnostics({
    agentDisplayName,
    attemptCount,
    failedAt,
    failure,
    latestActivity: trimmedActivity,
    reason,
    roomId,
    roomName,
    runId,
    statusRoomId,
    statusRoomName,
    stopReason,
    visibilityKind,
    visibilityTitle,
  });

  const showAgentRow = Boolean(
    agentDisplayName &&
    (!roomName ||
      agentDisplayName.trim().toLowerCase() !== roomName.trim().toLowerCase()),
  );
  const hasMetadataRows = Boolean(
    showAgentRow ||
    threadLabel ||
    triggerLabel ||
    formattedFailedAt ||
    (attemptCount !== undefined && attemptCount > 1) ||
    trimmedAccountEmail ||
    quotaResetLine ||
    trimmedExecutableOverride ||
    trimmedProfile ||
    trimmedActivity ||
    runId,
  );

  const AirgapBlockedCard = airgapCloudBlocked
    ? getAirgapCloudBlockedCard()
    : null;

  return (
    <div
      className={cn("space-y-2", compact ? "text-2xs" : "text-xs")}
      data-testid="runtime-failure-diagnostics"
    >
      {AirgapBlockedCard ? (
        <Suspense fallback={null}>
          <AirgapBlockedCard />
        </Suspense>
      ) : null}
      {showHeadline || diagnostic ? (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          {showHeadline ? (
            <p className="leading-5 font-medium text-foreground">{reason}</p>
          ) : null}
          {diagnostic ? (
            <span
              className="inline-flex max-w-full items-center truncate rounded bg-app-surface-soft px-1.5 py-0.5 font-mono text-[10px] leading-4 text-app-subtle select-text"
              data-runtime-failure-diagnostic=""
              title={diagnostic}
            >
              {diagnostic}
            </span>
          ) : null}
        </div>
      ) : null}

      {detail ? (
        <p
          className="max-h-28 overflow-y-auto break-words rounded-lg border border-app-border bg-app-surface-soft px-2.5 py-2 font-mono text-[11px] leading-4 text-app-muted select-text"
          data-runtime-failure-detail=""
        >
          {detail}
        </p>
      ) : null}

      {hasMetadataRows ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 rounded-lg border border-border/60 bg-app-surface-soft/55 px-3 py-2 text-[11px] leading-4 text-app-muted">
          {showAgentRow ? (
            <>
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureAgentLabel)}
              </dt>
              <dd className="min-w-0 truncate text-foreground">
                {agentDisplayName}
              </dd>
            </>
          ) : null}
          {threadLabel ? (
            <div className="col-span-2 truncate text-app-muted">
              {threadLabel}
            </div>
          ) : null}
          {triggerLabel ? (
            <>
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureTriggerLabel)}
              </dt>
              <dd
                className="min-w-0 truncate text-foreground"
                title={triggerLabel}
              >
                {triggerLabel}
              </dd>
            </>
          ) : null}
          {formattedFailedAt ? (
            <>
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureFailedAt)}
              </dt>
              <dd className="min-w-0 truncate tabular-nums text-foreground">
                {formattedFailedAt}
                {attemptCount !== undefined && attemptCount > 1
                  ? ` · ${t(m.failureAttempts, { count: attemptCount })}`
                  : null}
              </dd>
            </>
          ) : attemptCount !== undefined && attemptCount > 1 ? (
            <div className="col-span-2 tabular-nums text-foreground">
              {t(m.failureAttempts, { count: attemptCount })}
            </div>
          ) : null}
          {trimmedAccountEmail ? (
            <>
              <dt className="shrink-0 text-app-subtle">
                {t(
                  failure?.code === "rate_limited"
                    ? m.failureRateLimitAccountLabel
                    : m.failureAccountLabel,
                )}
              </dt>
              <dd
                className="min-w-0 truncate font-mono font-medium text-foreground select-text"
                data-runtime-failure-account=""
                title={trimmedAccountEmail}
              >
                {trimmedAccountEmail}
              </dd>
            </>
          ) : null}
          {quotaResetLine ? (
            <div
              className={cn(
                "col-span-2",
                quotaAlreadyReset
                  ? "text-app-muted"
                  : "text-(--app-status-warning-text)",
              )}
              data-runtime-failure-quota-reset=""
              data-runtime-failure-quota-reset-state={
                quotaAlreadyReset ? "elapsed" : "pending"
              }
            >
              {quotaResetLine}
            </div>
          ) : null}
          {trimmedExecutableOverride ? (
            <>
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureExecutableOverrideLabel)}
              </dt>
              <dd
                className="min-w-0 space-y-0.5"
                data-runtime-failure-executable-override=""
              >
                <div
                  className="truncate font-mono text-foreground select-text"
                  title={trimmedExecutableOverride}
                >
                  {trimmedExecutableOverride}
                </div>
                {executableOverrideHint ? (
                  <p className="text-[10.5px] leading-4 text-app-subtle">
                    {executableOverrideHint}
                  </p>
                ) : null}
              </dd>
            </>
          ) : null}
          {trimmedProfile ? (
            <>
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureProfileId)}
              </dt>
              <dd
                className="min-w-0 truncate font-mono text-foreground select-text"
                title={trimmedProfile}
              >
                {trimmedProfile}
              </dd>
            </>
          ) : null}
          {displayActivity ? (
            <>
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureLastStep)}
              </dt>
              <dd className="min-w-0 line-clamp-2 text-foreground">
                {displayActivity}
              </dd>
            </>
          ) : null}
          {runId ? (
            <>
              <dt className="shrink-0 text-app-subtle">{t(m.failureRunId)}</dt>
              <dd
                className="min-w-0 truncate font-mono text-[10px] text-app-subtle select-text"
                title={runId}
              >
                {runId}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}

      {onViewLogs || diagnosticsText ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {onViewLogs ? (
            <button
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-app-surface-soft text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                compact
                  ? "h-6.5 px-2.5 text-2xs font-medium"
                  : "h-7 px-2.5 text-xs font-medium",
              )}
              data-testid="view-failure-logs"
              onClick={(event) => {
                event.stopPropagation();
                onViewLogs();
              }}
              type="button"
            >
              <Icon
                className="shrink-0 text-app-muted"
                icon={Activity01Icon}
                size={compact ? 11 : 12}
              />
              <span>{viewLogsLabel ?? t(m.viewLogs)}</span>
            </button>
          ) : null}
          {diagnosticsText ? (
            <CopyDiagnosticsButton
              compact={compact}
              diagnosticsText={diagnosticsText}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Pre-opens the target Room's right-hand Activity tab directly on a failed
 * Run before navigating to that Room.
 */
export function openFailedRunActivityTab({
  accountId,
  failedRun,
  tenantId,
}: {
  accountId: string;
  failedRun: TenantFailedRoomRun;
  tenantId: string;
}) {
  openPanelTab(
    { accountId, roomId: failedRun.room_id, tenantId },
    {
      kind: "agentActivity",
      actorId: failedRun.agent_actor_id,
      activityRunId: failedRun.run_id,
      activityRoomId: failedRun.status_room_id ?? failedRun.room_id,
      title: failedRun.agent_display_name,
    },
  );
}
