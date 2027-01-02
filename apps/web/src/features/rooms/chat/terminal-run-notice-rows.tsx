import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";
import { formatLocale, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import type {
  TeamHubRoomRunRedeliverResult,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import type { RuntimeExecutionFailure } from "@/features/rooms/runtime-status/runtime-presentation-events";
import { runtimeQueueLabel } from "../runtime-status/runtime-live-status";
import { runtimeStatusMessages as noticeMessages } from "../runtime-status/runtime-status.messages";
import {
  interruptedRunNoticeCopy,
  renderRestartResumeAction,
  type ResumeRoomRunFn,
} from "../runtime-status/restart-resume-button";
import { ChatTimelineNotice } from "./chat-notice-bar";
import { AgentRunResendButton } from "./room-run-controls";
import type { AgentStatusLineContent } from "./agent-status-line";
import {
  formatHistoricalTerminalRunTime,
  type AnchoredTerminalRunNotice,
} from "./terminal-run-anchoring";

// Failure diagnostics only render after the reader expands a failed-run notice.
const RuntimeFailureDiagnosticsDetails = lazy(async () => ({
  default: (
    await import("@/features/rooms/runtime-status/failure-diagnostics-card")
  ).RuntimeFailureDiagnosticsDetails,
}));

export interface TerminalRunNoticeRow {
  failure?: RuntimeExecutionFailure;
  line: AgentStatusLineContent;
  runStatus: TeamHubRunStatus;
  state: string;
  unconfirmedFollowUps?: true;
}

function terminalNoticeLineText(
  content: AgentStatusLineContent,
  t: Translate,
): string {
  return content.tone === "wait"
    ? runtimeQueueLabel(t, content.queueAhead)
    : content.text;
}

export function TerminalRunNoticeRows({
  anchoredRows,
  expandedRunIds: controlledExpandedRunIds,
  onOpenAgentActivity,
  onToggleExpanded,
  redeliverRoomRun,
  resumeRoomRun,
  rows,
  scopeKey,
  t,
}: {
  anchoredRows?: readonly AnchoredTerminalRunNotice<TerminalRunNoticeRow>[];
  expandedRunIds?: ReadonlySet<string>;
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  onToggleExpanded?: (runId: string) => void;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  resumeRoomRun?: ResumeRoomRunFn;
  rows?: readonly TerminalRunNoticeRow[];
  scopeKey: readonly string[];
  t: Translate;
}) {
  const { language } = useTranslation();
  const locale = formatLocale(language);
  const [uncontrolledExpandedRunIds, setUncontrolledExpandedRunIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const expandedRunIds = controlledExpandedRunIds ?? uncontrolledExpandedRunIds;
  const items: readonly AnchoredTerminalRunNotice<TerminalRunNoticeRow>[] =
    anchoredRows ??
    (rows ?? []).map((row) => ({
      isHistorical: false,
      row,
    }));
  if (items.length === 0) return null;
  const toggleExpanded = (runId: string) => {
    if (onToggleExpanded) {
      onToggleExpanded(runId);
      return;
    }
    setUncontrolledExpandedRunIds((current) => {
      const next = new Set(current);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  };
  return (
    <>
      {items.map((item) => {
        const { anchorIso, followingMessageMs, isHistorical, row } = item;
        const line = row.line;
        const isResumable = Boolean(row.runStatus.resume_available);
        const isDanger = !isResumable && line.tone === "danger";
        const text = isResumable
          ? interruptedRunNoticeCopy(t, row.runStatus).text
          : terminalNoticeLineText(line, t);
        const runId = row.runStatus.run_id;
        const failure = row.failure ?? row.runStatus.failure;
        const canExpandDiagnostics = row.state === "Failed" && !isResumable;
        const expanded = canExpandDiagnostics && expandedRunIds.has(runId);
        const historicalTimeLabel = isHistorical
          ? formatHistoricalTerminalRunTime(
              anchorIso,
              followingMessageMs,
              locale,
            )
          : undefined;
        const openActivity = onOpenAgentActivity
          ? () =>
              onOpenAgentActivity(
                row.runStatus.agent.id,
                row.runStatus.id,
                row.runStatus.run_id,
              )
          : undefined;
        const resumeButton = renderRestartResumeAction(
          row.runStatus,
          resumeRoomRun,
          scopeKey,
        );
        const resendButton =
          row.unconfirmedFollowUps && runId && redeliverRoomRun ? (
            <AgentRunResendButton
              controlKey={row.runStatus.agent.id}
              name={row.runStatus.agent.display_name}
              redeliver={() => redeliverRoomRun(runId)}
              runId={runId}
              scopeKey={scopeKey}
            />
          ) : null;
        const expandButton = canExpandDiagnostics ? (
          <button
            aria-expanded={expanded}
            aria-label={t(
              expanded
                ? noticeMessages.failureDetailsToggleCollapse
                : noticeMessages.failureDetailsToggleExpand,
            )}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-card text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="failed-run-details-toggle"
            onClick={() => toggleExpanded(runId)}
            title={t(
              expanded
                ? noticeMessages.failureDetailsToggleCollapse
                : noticeMessages.failureDetailsToggleExpand,
            )}
            type="button"
          >
            <Icon
              className={cn(
                "shrink-0 transition-transform duration-150",
                expanded && "rotate-180",
              )}
              icon={ArrowDown01Icon}
              size={13}
            />
          </button>
        ) : null;
        const action =
          resumeButton || resendButton || expandButton ? (
            <span className="inline-flex shrink-0 flex-wrap items-center gap-1">
              {resumeButton}
              {resendButton}
              {expandButton}
            </span>
          ) : undefined;
        return (
          <div
            className="min-w-0 max-w-full"
            data-run-status-id={row.runStatus.id}
            data-terminal-run-anchored={isHistorical ? "history" : "latest"}
            key={row.runStatus.id}
          >
            <ChatTimelineNotice
              action={action}
              onClick={openActivity}
              role={isDanger ? "alert" : "status"}
              title={t(noticeMessages.labeled, {
                label: row.runStatus.agent.display_name,
                value: text,
              })}
              tone={isDanger ? "danger" : "warning"}
            >
              {t(noticeMessages.labeled, {
                label: row.runStatus.agent.display_name,
                value: text,
              })}
              {historicalTimeLabel && anchorIso ? (
                <time
                  className="ml-1.5 text-[11px] tabular-nums text-app-subtle"
                  data-testid="terminal-run-timestamp"
                  dateTime={anchorIso}
                >
                  · {historicalTimeLabel}
                </time>
              ) : null}
              {isDanger ? (
                <span className="ml-1.5 underline decoration-app-border-strong underline-offset-2">
                  {t(noticeMessages.details)}
                </span>
              ) : null}
            </ChatTimelineNotice>
            {expanded ? (
              <div
                className="mx-auto mt-1 mb-1.5 w-full max-w-md rounded-xl border border-border bg-app-surface-soft/70 px-3 py-2.5 text-left"
                data-testid="failed-run-details-panel"
              >
                <Suspense fallback={null}>
                  <RuntimeFailureDiagnosticsDetails
                    agentDisplayName={row.runStatus.agent.display_name}
                    attemptCount={row.runStatus.attempt_count}
                    compact
                    failedAt={
                      row.runStatus.finished_at ?? row.runStatus.updated_at
                    }
                    failure={failure}
                    onViewLogs={openActivity}
                    roomId={row.runStatus.room_id}
                    runId={row.runStatus.run_id}
                    showHeadline={false}
                    stopReason={row.runStatus.stop_reason}
                    viewLogsLabel={t(noticeMessages.viewFullLogs)}
                    visibilityKind={row.runStatus.visibility_kind}
                    visibilityTitle={row.runStatus.visibility_title}
                  />
                </Suspense>
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}
