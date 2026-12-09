import {
  Activity01Icon,
  ClipboardCopyIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubRunVisibilityKind } from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { openPanelTab } from "../task-sidebar/panel-tab-store";
import type { TenantFailedRoomRun } from "../use-room-activity";
import {
  formatFailureTimestamp,
  formatRuntimeFailureDiagnostics,
  runtimeFailureDiagnostic,
  runtimeFailureMessage,
  runtimeRunTriggerLabel,
} from "./runtime-failure-message";
import type { RuntimeExecutionFailure } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

const COPY_FEEDBACK_MS = 2_000;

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
          ? "h-6 px-2 text-2xs font-medium"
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

  const reason = runtimeFailureMessage(t, failure);
  const diagnostic = runtimeFailureDiagnostic(failure);
  const detail = failure?.detail?.trim();
  const formattedFailedAt = formatFailureTimestamp(failedAt, locale);
  const formattedQuotaReset = formatFailureTimestamp(
    failure?.quota_resets_at,
    locale,
  );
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

  return (
    <div
      className={cn("space-y-1.5", compact ? "text-2xs" : "text-xs")}
      data-testid="runtime-failure-diagnostics"
    >
      {showHeadline ? (
        <p className="leading-4 font-medium text-foreground">{reason}</p>
      ) : null}

      {diagnostic ? (
        <p
          className="font-mono text-[11px] leading-4 text-app-subtle select-text"
          data-runtime-failure-diagnostic=""
        >
          {diagnostic}
        </p>
      ) : null}

      {detail ? (
        <p
          className="max-h-28 overflow-y-auto break-words rounded-md border border-app-border bg-app-surface-soft px-2 py-1.5 font-mono text-[11px] leading-4 text-app-muted select-text"
          data-runtime-failure-detail=""
        >
          {detail}
        </p>
      ) : null}

      <dl className="space-y-1 text-[11px] leading-4 text-app-muted">
        {agentDisplayName ? (
          <div className="flex items-baseline justify-between gap-2">
            <dt className="shrink-0 text-app-subtle">
              {t(m.failureAgentLabel)}
            </dt>
            <dd className="min-w-0 truncate text-right text-foreground">
              {agentDisplayName}
            </dd>
          </div>
        ) : null}
        {threadLabel ? (
          <div className="truncate text-app-muted">{threadLabel}</div>
        ) : null}
        {triggerLabel ? (
          <div className="flex items-baseline justify-between gap-2">
            <dt className="shrink-0 text-app-subtle">
              {t(m.failureTriggerLabel)}
            </dt>
            <dd className="min-w-0 truncate text-right">{triggerLabel}</dd>
          </div>
        ) : null}
        {formattedFailedAt ? (
          <div className="flex items-baseline justify-between gap-2">
            <dt className="shrink-0 text-app-subtle">{t(m.failureFailedAt)}</dt>
            <dd className="min-w-0 truncate text-right tabular-nums">
              {formattedFailedAt}
              {attemptCount !== undefined && attemptCount > 1
                ? ` · ${t(m.failureAttempts, { count: attemptCount })}`
                : null}
            </dd>
          </div>
        ) : attemptCount !== undefined && attemptCount > 1 ? (
          <div className="tabular-nums">
            {t(m.failureAttempts, { count: attemptCount })}
          </div>
        ) : null}
        {formattedQuotaReset ? (
          <div className="text-(--app-status-warning-text)">
            {t(m.failureQuotaResetsAt, { time: formattedQuotaReset })}
          </div>
        ) : null}
        {trimmedProfile ? (
          <div className="flex items-baseline justify-between gap-2">
            <dt className="shrink-0 text-app-subtle">
              {t(m.failureProfileId)}
            </dt>
            <dd className="min-w-0 truncate text-right font-mono select-text">
              {trimmedProfile}
            </dd>
          </div>
        ) : null}
        {trimmedActivity ? (
          <div className="flex items-baseline justify-between gap-2">
            <dt className="shrink-0 text-app-subtle">{t(m.failureLastStep)}</dt>
            <dd className="min-w-0 line-clamp-2 text-right">
              {trimmedActivity}
            </dd>
          </div>
        ) : null}
        {runId ? (
          <div className="flex items-baseline justify-between gap-2">
            <dt className="shrink-0 text-app-subtle">{t(m.failureRunId)}</dt>
            <dd className="min-w-0 truncate text-right font-mono text-[10px] text-app-subtle select-text">
              {runId}
            </dd>
          </div>
        ) : null}
      </dl>

      {onViewLogs || diagnosticsText ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {onViewLogs ? (
            <button
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-app-surface-soft text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                compact
                  ? "h-6 px-2 text-2xs font-medium"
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
