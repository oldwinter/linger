import { SafeDeleteDialog } from "./clarity-lingerx/safe-delete-dialog";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Clock01Icon,
  CommandLineIcon,
  Copy01Icon,
  Delete02Icon,
  PencilEdit01Icon,
  PlayIcon,
  Plug01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { connectedAppDisplayName } from "@/features/rooms/cards/connected-app-names";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { RoomAvatar } from "@/features/rooms/members/room-avatar";
import { spokenRoomFace } from "@/features/rooms/members/room-spoken-face";
import { formatFireStatus } from "@/features/rooms/task-sidebar/reminders-panel";
import {
  cadenceLabel,
  describeCronExpression,
  formatEventRuleChip,
  formatWhen,
  isEditableRoutine,
  isScheduled,
  routineEventRules,
  sanitizeExternalTargetDisplay,
  waitEventSourceLabel,
} from "@/features/rooms/task-sidebar/routine-cadence";
import { routineP2Messages as pm } from "@/features/rooms/task-sidebar/routine-p2.messages";
import { describeRRuleExpression } from "@/features/rooms/task-sidebar/routine-rrule";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubRoutineWebhookProvisioningSummary,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { routineTargetName } from "./automation-targets";
import { automationTargetMessages } from "./automation-targets.messages";
import { formatQuietCheckTime } from "./clarity-lingerx/quiet-trace-model";
import { routinesClarityMessages as cm } from "./clarity-lingerx/routines-clarity.messages";
import {
  EventUpgradeAdvisorCard,
  EventUpgradeRollbackStrip,
} from "./event-upgrade-advisor-card";
import { quotaWaitMessages as qm } from "./quota-wait.messages";
import { routinesGuardrailsMessages as gm } from "./routines-guardrails.messages";
import {
  canRunRoutineNow,
  formatRelativeTimeDelta,
  formatTabularDateTime,
  isListenerRoutine,
  isPendingApprovalOverlapReceipt,
  isQuotaGuardReceipt,
  isRoutineDone,
  parseQuotaGuardDetail,
  quotaWaitTask,
  routineDisplayName,
  type RoutineRoomContext,
} from "./routines-model";
import { routinesHubMessages as m } from "./routines-page.messages";
import { RoutineSourceDiagnosticAlert } from "./routine-source-diagnostic-alert";
import {
  RoutineMonoChip,
  RoutineSwitchTrack,
  routinesMessages as rm,
} from "./routines-shared";
import {
  parseAutomationSourceDiagnostic,
  sanitizeSourceDiagnosticDetail,
} from "./source-diagnostic-model";

function fireStatusTone(
  status: NonNullable<TeamHubRoutine["last_fire_status"]>,
): "neutral" | "success" | "warning" | "danger" {
  switch (status) {
    case "fired":
    case "event_triggered":
    case "deadline_triggered":
    case "rrule_completed":
      return "success";
    case "failed_missing_source":
      return "danger";
    case "skipped_precheck":
    case "skipped_overlap":
    case "skipped_inactive":
    case "skipped_missed_grace":
    case "skipped_closed":
      return "warning";
    case "skipped_quiet":
    default:
      return "neutral";
  }
}

const KNOWN_FIRE_STATUSES = new Set<string>([
  "fired",
  "skipped_precheck",
  "skipped_overlap",
  "skipped_inactive",
  "skipped_missed_grace",
  "skipped_closed",
  "skipped_quiet",
  "failed_missing_source",
  "event_triggered",
  "deadline_triggered",
  "rrule_completed",
]);

function routineFireStatusLabel(
  status: NonNullable<TeamHubRoutine["last_fire_status"]>,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (KNOWN_FIRE_STATUSES.has(status)) {
    return formatFireStatus(status, t);
  }
  return t(m.fireStatusUnknown);
}

function reasoningEffortLabel(
  effort: NonNullable<TeamHubRoutine["reasoning_effort_override"]>,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (effort) {
    case "low":
      return t(rm.effortLow);
    case "medium":
      return t(rm.effortMedium);
    case "high":
      return t(rm.effortHigh);
    case "xhigh":
      return t(rm.effortXhigh);
    default:
      return String(effort);
  }
}

function runsInModeLabel(
  mode: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (mode) {
    case "room":
    case "":
      return t(rm.runsInRoom);
    case "new_thread":
      return t(rm.runsInNewThread);
    case "fresh_session":
      return t(rm.runsInFreshSession);
    default:
      return t(m.unknownModeValue, { value: mode });
  }
}

function resultsToModeLabel(
  mode: string,
  target: string | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (mode) {
    case "room":
    case "":
      return t(rm.resultsToRoom);
    case "thread":
      return t(rm.resultsToThread);
    case "none":
      return t(rm.resultsToNone);
    case "external_channel": {
      const cleaned = sanitizeExternalTargetDisplay(target, "external_channel");
      return cleaned
        ? t(rm.resultsToExternalChannelTarget, { target: cleaned })
        : t(rm.resultsToExternalChannel);
    }
    case "linear_issue": {
      const cleaned = sanitizeExternalTargetDisplay(target, "linear_issue");
      return cleaned
        ? t(rm.resultsToLinearIssueTarget, { target: cleaned })
        : t(rm.resultsToLinearIssue);
    }
    default:
      return t(m.unknownModeValue, { value: mode });
  }
}

function prPausedReasonLabel(
  reason: NonNullable<NonNullable<TeamHubRoutine["watch_pr"]>["paused_reason"]>,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (reason) {
    case "merged":
      return t(m.prWatchPausedMerged);
    case "closed":
      return t(m.prWatchPausedClosed);
    case "ready_to_merge":
      return t(m.prWatchPausedReadyToMerge);
    case "needs_owner":
      return t(m.prWatchPausedNeedsOwner);
    case "stopped":
      return t(m.prWatchPausedStopped);
    case "deadline_reached":
      return t(m.prWatchPausedDeadline);
    default:
      return t(m.prWatchPausedOther);
  }
}

function webhookProvisioningPresentation(
  entry: TeamHubRoutineWebhookProvisioningSummary,
  t: ReturnType<typeof useTranslation>["t"],
): {
  label: string;
  tone: "neutral" | "success" | "warning";
} {
  const provider =
    entry.provider === "github"
      ? t(pm.eventListenerSourceGithub)
      : t(pm.eventListenerSourceLinear);
  const status =
    entry.status === "active"
      ? t(pm.webhookProvisionStatusActive)
      : entry.status === "reused"
        ? t(pm.webhookProvisionStatusReused)
        : entry.status === "air_gapped_blocked"
          ? t(pm.webhookProvisionStatusAirgapBlocked)
          : t(pm.webhookProvisionStatusManualRequired);
  const tone =
    entry.status === "active" || entry.status === "reused"
      ? "success"
      : entry.status === "manual_required"
        ? "warning"
        : "neutral";
  return { label: `${provider}: ${status}`, tone };
}

function CompactRoomAvatar({
  room,
  roomName,
}: {
  room?: TeamHubRoomListItem;
  roomName?: string;
}) {
  if (!room) return null;
  if (room.kind === "direct" && room.direct_peer) {
    return (
      <ActorAvatar
        actorId={room.direct_peer.id}
        kind={room.direct_peer.kind}
        name={roomName || room.direct_peer.display_name || ""}
        showTitle={false}
        size="micro"
      />
    );
  }
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-[20%] [&_.room-avatar]:size-4!">
      <RoomAvatar
        members={spokenRoomFace(
          Array.isArray(room.member_preview) ? room.member_preview : [],
          room.latest_message?.author,
        )}
        size="nav"
      />
    </span>
  );
}

function instructionPreview(instruction: string): string {
  const [line = ""] = instruction.trim().split("\n", 1);
  // Keep emphasis and links spanning code intact while preserving code literally.
  const spans: string[] = [];
  const masked = line.replace(
    /(`+)(.+?)\1/gu,
    (_, _ticks, code: string) => `\uE002${spans.push(code) - 1}\uE003`,
  );
  return markdownPlainText(masked).replace(
    /\uE002(\d+)\uE003/gu,
    (marker, index) => spans[Number(index)] ?? marker,
  );
}

export interface RoutineListRowProps {
  readonly actionTarget?: string;
  readonly client?: TeamHubClient;
  readonly context: RoutineRoomContext;
  readonly deleting: boolean;
  readonly nowMs: number;
  readonly onDelete: (routine: TeamHubScheduledRoutine) => void;
  readonly onEdit: (routine: TeamHubScheduledRoutine) => void;
  readonly onOpenHistory: (routine: TeamHubRoutine) => void;
  readonly onRunNow: (routine: TeamHubScheduledRoutine) => void;
  readonly onToggle: (routine: TeamHubRoutine) => void;
  readonly quotaWait?: ReturnType<typeof quotaWaitTask>;
  readonly routine: TeamHubRoutine;
  readonly running: boolean;
  readonly showRoomBadge: boolean;
  readonly tenantId: string;
  readonly toggling: boolean;
}

export function RoutineListRow({
  actionTarget,
  client,
  context,
  deleting,
  nowMs,
  onDelete,
  onEdit,
  onOpenHistory,
  onRunNow,
  onToggle,
  routine,
  quotaWait = quotaWaitTask(routine),
  running,
  showRoomBadge,
  tenantId,
  toggling,
}: RoutineListRowProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const isSimple = useInterfaceMode()?.simple === true;
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 2_000);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const scheduled = isScheduled(routine);
  const done = isRoutineDone(routine, nowMs);
  const archived = context.isArchived;
  const editable =
    scheduled && !archived && !done && isEditableRoutine(routine);
  const runnable = canRunRoutineNow(routine, archived);
  const deletable = scheduled && !archived;
  const toggleDisabled = archived || done || toggling || deleting;
  const isCron = scheduled && routine.cadence.kind === "cron";
  const isRrule = scheduled && routine.cadence.kind === "rrule";
  const isEventWait = scheduled && routine.cadence.kind === "once_wait";
  const isEventListener =
    scheduled && routine.cadence.kind === "event_listener";
  const eventRules = isEventListener ? routineEventRules(routine.cadence) : [];
  const isOnce = scheduled && routine.cadence.kind === "once";
  const isListener = isListenerRoutine(routine);
  const watchPr = isEventListener ? undefined : routine.watch_pr;
  const shortId = quotaWait?.shortId;
  const deadline = routine.cadence?.run_at;

  const scheduleSummary = quotaWait
    ? deadline && Number.isFinite(Date.parse(deadline))
      ? t(qm.resumeBy, { when: formatWhen(deadline) })
      : t(qm.resume)
    : scheduled
      ? cadenceLabel(routine.cadence, t)
      : isListener
        ? t(routine.enabled ? rm.watchingApp : rm.notWatchingApp, {
            app: connectedAppDisplayName(routine.listener?.app),
          })
        : t(m.nextRunNone);

  const wakeSummary = !scheduled
    ? null
    : !routine.mention_actor_id
      ? t(rm.wakeModeMessageOnly)
      : context.wakeTargetName
        ? t(rm.wakeModeAgent, { name: context.wakeTargetName })
        : t(rm.wakeModeAnyAgent);

  const rawInstruction =
    typeof routine.instruction === "string" ? routine.instruction : "";
  const instructionFirstLine = quotaWait
    ? ""
    : instructionPreview(rawInstruction);
  const displayName = quotaWait
    ? quotaWait.title || t(qm.untitledTask)
    : routineDisplayName(routine, t(m.untitledAutomation));
  const target = actionTarget ?? routineTargetName(routine, quotaWait, t);
  const actionLabel = (action: string) =>
    t(automationTargetMessages.action, { action, target });
  const showInstructionPreview =
    scheduled &&
    instructionFirstLine.length > 0 &&
    instructionFirstLine.toLowerCase() !== displayName.toLowerCase();

  const nextRunIso = routine.enabled
    ? (routine.next_run_at ??
      (isEventWait ? routine.cadence.run_at : undefined))
    : undefined;
  const nextRunFormatted = nextRunIso
    ? formatTabularDateTime(nextRunIso, locale)
    : null;
  const nextRunRelative = nextRunIso
    ? formatRelativeTimeDelta(nextRunIso, nowMs, locale)
    : null;

  const lastFireAtFormatted = routine.last_fire_at
    ? formatTabularDateTime(routine.last_fire_at, locale)
    : null;
  const lastQuietAtFormatted = routine.last_quiet_run_at
    ? formatTabularDateTime(routine.last_quiet_run_at, locale)
    : null;
  const lastQuietCompact = routine.last_quiet_run_at
    ? formatQuietCheckTime(routine.last_quiet_run_at, locale, nowMs)
    : "";
  const isMissingSource = routine.last_fire_status === "failed_missing_source";
  const missingSourceDiagnostic = useMemo(
    () =>
      isMissingSource
        ? parseAutomationSourceDiagnostic(routine.last_fire_detail, {
            cadence: routine.cadence,
            listener: routine.listener,
            watch_pr: routine.watch_pr,
          })
        : null,
    [
      isMissingSource,
      routine.cadence,
      routine.last_fire_detail,
      routine.listener,
      routine.watch_pr,
    ],
  );
  const isQuotaGuardDeferred =
    routine.last_fire_status === "skipped_precheck" &&
    isQuotaGuardReceipt(routine.last_fire_detail);
  const parsedQuotaGuard = isQuotaGuardDeferred
    ? parseQuotaGuardDetail(routine.last_fire_detail)
    : null;
  const quotaGuardBadgeLabel = parsedQuotaGuard?.unrescheduled
    ? t(gm.quotaGuardSkippedBadge)
    : t(gm.quotaGuardBadge);
  const isPendingApprovalOverlap =
    routine.last_fire_status === "skipped_overlap" &&
    isPendingApprovalOverlapReceipt(routine.last_fire_detail);
  const sanitizedExpandedLastFireDetail = useMemo(() => {
    if (!expanded) return "";
    if (missingSourceDiagnostic) {
      return missingSourceDiagnostic.sanitizedDetail ?? "";
    }
    if (isQuotaGuardDeferred) {
      if (parsedQuotaGuard?.usedPercent !== undefined) {
        const threshold = parsedQuotaGuard.thresholdPercent ?? 90;
        if (parsedQuotaGuard.unrescheduled) {
          return t(gm.quotaGuardDetailUnrescheduled, {
            used: parsedQuotaGuard.usedPercent,
            threshold,
          });
        }
        if (parsedQuotaGuard.resetsAt) {
          return t(
            parsedQuotaGuard.isRetry
              ? gm.quotaGuardDetailRetry
              : gm.quotaGuardDetailWithReset,
            {
              used: parsedQuotaGuard.usedPercent,
              threshold,
              reset: formatTabularDateTime(parsedQuotaGuard.resetsAt, locale),
            },
          );
        }
        return t(gm.quotaGuardDetailNoReset, {
          used: parsedQuotaGuard.usedPercent,
          threshold,
        });
      }
      return t(
        parsedQuotaGuard?.unrescheduled
          ? gm.quotaGuardDetailUnrescheduledFallback
          : gm.quotaGuardDetailFallback,
      );
    }
    if (isPendingApprovalOverlap) {
      return t(gm.skippedPendingApprovalSummary);
    }
    return sanitizeSourceDiagnosticDetail(routine.last_fire_detail);
  }, [
    expanded,
    isPendingApprovalOverlap,
    isQuotaGuardDeferred,
    locale,
    missingSourceDiagnostic,
    parsedQuotaGuard,
    routine.last_fire_detail,
    t,
  ]);
  const appsSettingsHref = `/t/${encodeURIComponent(tenantId)}/settings/apps`;
  const lastFireLabel = isQuotaGuardDeferred
    ? quotaGuardBadgeLabel
    : isPendingApprovalOverlap
      ? t(gm.skippedPendingApprovalBadge)
      : typeof routine.last_fire_status === "string" && routine.last_fire_status
        ? routineFireStatusLabel(routine.last_fire_status, t)
        : null;

  const roomChatHref = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(routine.room_id ?? "")}/chat`;

  const statusDotClass = archived
    ? "bg-(--app-status-warning-text)"
    : !routine.enabled || done
      ? "bg-muted-foreground/50"
      : isEventWait || isEventListener
        ? "bg-(--app-info) ring-2 ring-(--app-info)/25"
        : "bg-(--app-status-success-text) ring-2 ring-(--app-status-success-border)";

  const switchTitle = archived
    ? t(m.archivedSwitchHint)
    : done
      ? t(m.doneSwitchHint)
      : t(routine.enabled ? rm.pauseRoutine : rm.enableRoutine);

  const readableCron = isCron
    ? describeCronExpression(routine.cadence.cron_expression, t)
    : null;
  const readableRrule = isRrule
    ? describeRRuleExpression(routine.cadence.rrule, t)
    : null;
  const webhookProvisioning = Array.isArray(routine.webhook_provisioning)
    ? routine.webhook_provisioning
    : [];

  const handleCopyExpression = async (expr: string | undefined) => {
    if (!expr) return;
    try {
      await navigator.clipboard.writeText(expr);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  return (
    <li
      className={cn(
        "group/row transition-colors duration-150 motion-reduce:transition-none",
        expanded ? "bg-app-surface-soft/50" : "hover:bg-muted/40",
      )}
      data-routine-id={routine.id}
      data-testid={`global-routine-row-${routine.id}`}
    >
      <div className="flex min-w-0 flex-col gap-2.5 px-4 py-3 lg:flex-row lg:items-center lg:gap-4">
        {/* Left: Status indicator + title + badges + schedule/instruction */}
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span
            aria-hidden="true"
            className={cn(
              "mt-1.5 size-2 shrink-0 rounded-full",
              statusDotClass,
            )}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <button
                aria-controls={detailsId}
                aria-expanded={expanded}
                aria-label={quotaWait ? undefined : target}
                className={cn(
                  "min-w-0 max-w-full truncate rounded-sm text-left text-sm font-medium leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                  shortId && "inline-flex items-baseline gap-1.5",
                  routine.enabled && !archived
                    ? "text-foreground hover:text-foreground/80"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-voice-readonly=""
                onClick={() => setExpanded((current) => !current)}
                title={
                  isSimple && !expanded
                    ? t(cm.rowTechnicalDetailsHint)
                    : quotaWait
                      ? displayName
                      : undefined
                }
                type="button"
              >
                {shortId ? (
                  <>
                    <span className="truncate">{displayName}</span>{" "}
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      #{shortId}
                    </span>
                  </>
                ) : (
                  displayName
                )}
              </button>

              {watchPr ? (
                <StatusPill tone={watchPr.paused_reason ? "neutral" : "info"}>
                  {t(m.badgePrWatch)}
                </StatusPill>
              ) : !isSimple ? (
                isEventListener ? (
                  <StatusPill tone="info">
                    {t(rm.badgeEventListener)}
                  </StatusPill>
                ) : isEventWait ? (
                  <StatusPill tone="info">{t(rm.badgeEventWait)}</StatusPill>
                ) : isCron ? (
                  <StatusPill tone="neutral">{t(rm.badgeCron)}</StatusPill>
                ) : isRrule ? (
                  <StatusPill tone="neutral">{t(rm.badgeRrule)}</StatusPill>
                ) : isListener ? (
                  <StatusPill tone="neutral">{t(m.badgeListener)}</StatusPill>
                ) : isOnce ? (
                  <StatusPill tone="neutral">{t(m.badgeOnce)}</StatusPill>
                ) : null
              ) : null}

              {done ? (
                <StatusPill tone="neutral">{t(m.badgeDone)}</StatusPill>
              ) : !routine.enabled ? (
                <StatusPill tone="neutral">{t(m.badgePaused)}</StatusPill>
              ) : null}

              {archived ? (
                <StatusPill tone="warning">
                  {t(m.groupArchivedReadOnly)}
                </StatusPill>
              ) : null}

              {isQuotaGuardDeferred ? (
                <StatusPill tone="warning">{quotaGuardBadgeLabel}</StatusPill>
              ) : null}

              {!isSimple &&
              (routine.results_to_mode === "external_channel" ||
                routine.results_to_mode === "linear_issue") ? (
                <StatusPill tone="info">
                  {resultsToModeLabel(
                    routine.results_to_mode,
                    routine.results_to_target,
                    t,
                  )}
                </StatusPill>
              ) : null}

              {!isSimple
                ? webhookProvisioning.map((entry) => {
                    const presentation = webhookProvisioningPresentation(
                      entry,
                      t,
                    );
                    return (
                      <StatusPill
                        key={`${entry.provider}:${entry.target}:${entry.status}`}
                        tone={presentation.tone}
                      >
                        {presentation.label}
                      </StatusPill>
                    );
                  })
                : null}

              {!isSimple && routine.model_override ? (
                <span
                  className="inline-flex max-w-48 items-center truncate rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 font-mono text-[11px] leading-4 text-muted-foreground"
                  title={routine.model_override}
                >
                  {routine.model_override}
                </span>
              ) : null}

              {!isSimple && routine.reasoning_effort_override ? (
                <span className="inline-flex items-center rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
                  {reasoningEffortLabel(routine.reasoning_effort_override, t)}
                </span>
              ) : null}

              {!isSimple && routine.precheck_command ? (
                <span
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground"
                  title={routine.precheck_command}
                >
                  <Icon icon={CommandLineIcon} size={11} />
                  <span>{t(m.badgePrecheck)}</span>
                </span>
              ) : null}

              {!isSimple &&
              scheduled &&
              routine.quiet_when_unchanged !== false ? (
                <span className="inline-flex items-center rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
                  {t(m.badgeQuiet)}
                </span>
              ) : null}
            </div>

            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground">
              <span
                className={cn(
                  "min-w-0 max-w-full font-medium text-foreground/80",
                  !quotaWait && "truncate",
                )}
              >
                {scheduleSummary}
              </span>
              {wakeSummary ? (
                <span className="inline-flex min-w-0 max-w-full items-center rounded bg-app-surface-soft px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground">
                  <span className="min-w-0 truncate">{wakeSummary}</span>
                </span>
              ) : null}
              {watchPr ? (
                <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded bg-app-surface-soft px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground">
                  <span className="min-w-0 max-w-full truncate font-mono text-[11px] tabular-nums">
                    {t(m.prWatchAttempts, {
                      pr: watchPr.pr_subject ?? "",
                      attempt: watchPr.attempt ?? 0,
                      max: watchPr.max_attempts ?? 0,
                    })}
                  </span>
                  {watchPr.paused_reason ? (
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      ({prPausedReasonLabel(watchPr.paused_reason, t)})
                    </span>
                  ) : watchPr.awaiting_push ? (
                    <span className="shrink-0 text-[11px] text-(--app-status-warning-text)">
                      ({t(m.prWatchAwaitingPush)})
                    </span>
                  ) : null}
                </span>
              ) : null}
            </div>

            {!isSimple && isEventListener && eventRules.length > 0 ? (
              <div
                className="mt-1 flex min-w-0 flex-wrap items-center gap-1"
                data-testid={`global-routine-event-rules-${routine.id}`}
              >
                {eventRules.slice(0, 2).map((rule, index) => (
                  <RoutineMonoChip
                    as="span"
                    key={`${rule.source}.${rule.event}-${index}`}
                  >
                    {formatEventRuleChip(rule)}
                  </RoutineMonoChip>
                ))}
                {eventRules.length > 2 ? (
                  <span className="rounded-md border border-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                    +{eventRules.length - 2}
                  </span>
                ) : null}
              </div>
            ) : null}

            {showInstructionPreview ? (
              <p className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">
                {instructionFirstLine}
              </p>
            ) : null}

            {showRoomBadge ? (
              <div className="mt-1.5 flex min-w-0 items-center gap-2">
                <Link
                  aria-label={t(m.openSourceRoom, { name: context.roomName })}
                  className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border bg-app-surface-soft px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:max-w-56"
                  data-voice-readonly=""
                  to={roomChatHref}
                >
                  <CompactRoomAvatar
                    room={context.room}
                    roomName={context.roomName}
                  />
                  <span className="min-w-0 truncate">{context.roomName}</span>
                  <Icon
                    className="shrink-0 text-muted-foreground"
                    icon={ArrowUpRight01Icon}
                    size={11}
                  />
                </Link>
              </div>
            ) : null}
          </div>
        </div>

        {/* Middle: Tabular-nums timing strip (Next run & Last run) */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 pl-5 text-xs tabular-nums lg:shrink-0 lg:flex-col lg:items-end lg:gap-0.5 lg:pl-0">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-foreground">
            <span className="shrink-0 text-[11px] text-muted-foreground">
              {t(m.nextRunLabel)}
            </span>
            {(isListener || isEventListener) && routine.enabled && !archived ? (
              <span className="text-xs text-muted-foreground">
                {t(m.nextRunListening)}
              </span>
            ) : nextRunFormatted && !archived ? (
              <span className="inline-flex flex-wrap items-baseline gap-1.5 font-medium">
                <span>{nextRunFormatted}</span>
                {nextRunRelative ? (
                  <span className="text-[11px] font-normal text-muted-foreground">
                    {nextRunRelative}
                  </span>
                ) : null}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">
                {t(m.nextRunNone)}
              </span>
            )}
          </div>

          {(lastFireLabel || lastFireAtFormatted) &&
          !(
            isSimple &&
            lastQuietAtFormatted &&
            !isMissingSource &&
            routine.last_fire_status === "skipped_quiet"
          ) ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="shrink-0">{t(m.lastRunLabel)}</span>
              {lastFireLabel ? (
                <span
                  className={cn(
                    "font-medium",
                    routine.last_fire_status &&
                      fireStatusTone(routine.last_fire_status) === "success"
                      ? "text-(--app-status-success-text)"
                      : routine.last_fire_status &&
                          fireStatusTone(routine.last_fire_status) === "danger"
                        ? "text-destructive"
                        : routine.last_fire_status &&
                            fireStatusTone(routine.last_fire_status) ===
                              "warning"
                          ? "text-(--app-status-warning-text)"
                          : "text-muted-foreground",
                  )}
                >
                  {lastFireLabel}
                </span>
              ) : null}
              {lastFireAtFormatted ? (
                <span>
                  {lastFireLabel ? "· " : ""}
                  {lastFireAtFormatted}
                </span>
              ) : null}
            </div>
          ) : null}
          {lastQuietAtFormatted ? (
            <div
              className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"
              data-testid={`global-routine-last-quiet-${routine.id}`}
            >
              {isSimple && !isMissingSource && lastQuietCompact ? (
                <>
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-app-success ring-2 ring-(--app-status-success-border)"
                  />
                  <span>
                    {t(cm.rowQuietAllClear, { time: lastQuietCompact })}
                  </span>
                </>
              ) : (
                <>
                  <span className="shrink-0">{t(m.lastQuietRunLabel)}</span>
                  <span>{lastQuietAtFormatted}</span>
                </>
              )}
            </div>
          ) : null}
        </div>

        {/* Right: Actions & Switch */}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 pl-5 lg:pl-0">
          {confirmingDelete && deletable ? (
            <SafeDeleteDialog
              name={target}
              confirmLabel={actionLabel(t(rm.confirmDeleteRoutine))}
              busy={deleting || toggling || running}
              canPause={routine.enabled && !done}
              onClose={() => setConfirmingDelete(false)}
              onDelete={() => onDelete(routine)}
              onPause={() => onToggle(routine)}
            />
          ) : (
            <>
              <button
                aria-controls={detailsId}
                aria-expanded={expanded}
                aria-label={actionLabel(
                  t(expanded ? m.collapseAction : m.inspectAction),
                )}
                className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                data-voice-close={expanded || undefined}
                data-voice-readonly=""
                onClick={() => setExpanded((current) => !current)}
                title={t(expanded ? m.collapseAction : m.inspectAction)}
                type="button"
              >
                <Icon
                  icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
                  size={14}
                />
              </button>

              <button
                aria-label={actionLabel(t(rm.historyAction))}
                className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                data-testid={`global-routine-history-${routine.id}`}
                data-voice-readonly=""
                onClick={() => onOpenHistory(routine)}
                title={t(rm.historyAction)}
                type="button"
              >
                <Icon icon={Clock01Icon} size={14} />
              </button>

              {runnable ? (
                <button
                  aria-label={actionLabel(t(m.runNowAction))}
                  className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:transition-none"
                  data-voice-risk="never"
                  disabled={running || deleting}
                  onClick={() => onRunNow(routine)}
                  title={t(m.runNowAction)}
                  type="button"
                >
                  {running ? (
                    <Spinner size={13} />
                  ) : (
                    <Icon icon={PlayIcon} size={14} />
                  )}
                </button>
              ) : isListener ? (
                <span
                  aria-hidden="true"
                  className="flex size-8 items-center justify-center text-muted-foreground/40"
                  title={t(m.listenerRunHint)}
                >
                  <Icon icon={Plug01Icon} size={13} />
                </span>
              ) : null}

              {editable ? (
                <button
                  aria-label={actionLabel(t(m.editAction))}
                  className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 motion-reduce:transition-none"
                  data-voice-readonly=""
                  disabled={deleting}
                  onClick={() => onEdit(routine)}
                  title={t(m.editAction)}
                  type="button"
                >
                  <Icon icon={PencilEdit01Icon} size={14} />
                </button>
              ) : null}

              {deletable ? (
                <button
                  aria-label={actionLabel(t(rm.deleteRoutine))}
                  className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 motion-reduce:transition-none"
                  data-voice-risk="never"
                  disabled={deleting || running || toggling}
                  onClick={() => setConfirmingDelete(true)}
                  title={t(rm.deleteRoutine)}
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={14} />
                </button>
              ) : null}

              <button
                aria-checked={routine.enabled}
                aria-label={actionLabel(
                  t(routine.enabled ? rm.pauseRoutine : rm.enableRoutine),
                )}
                className="group relative inline-flex h-8 min-w-10 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                data-voice-risk="never"
                disabled={toggleDisabled}
                onClick={() => onToggle(routine)}
                role="switch"
                title={switchTitle}
                type="button"
              >
                <RoutineSwitchTrack enabled={routine.enabled} />
              </button>
            </>
          )}
        </div>
      </div>

      {missingSourceDiagnostic ? (
        <RoutineSourceDiagnosticAlert
          appsSettingsHref={appsSettingsHref}
          diagnostic={missingSourceDiagnostic}
          routineId={routine.id}
          routineName={target}
        />
      ) : null}

      {client &&
      !archived &&
      routine.enabled &&
      routine.event_upgrade_suggestion ? (
        <div className="px-4 pb-3">
          <EventUpgradeAdvisorCard
            actionTarget={target}
            client={client}
            compact
            routine={routine}
            tenantId={tenantId}
          />
        </div>
      ) : null}

      {client && !archived && routine.event_upgrade_rollback_available ? (
        <div className="px-4 pb-3">
          <EventUpgradeRollbackStrip
            actionTarget={target}
            client={client}
            routine={routine}
            tenantId={tenantId}
          />
        </div>
      ) : null}

      {/* Expandable detail inspector */}
      {expanded ? (
        <div
          className="border-t border-border/60 bg-app-surface-soft/50 px-5 py-3.5 text-xs"
          id={detailsId}
        >
          <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)]">
            {isCron ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailCronExpression)}
                </dt>
                <dd className="flex flex-wrap items-center gap-2">
                  <RoutineMonoChip>
                    {routine.cadence.cron_expression}
                  </RoutineMonoChip>
                  <Button
                    aria-label={t(rm.copyCronExpression)}
                    onClick={() =>
                      void handleCopyExpression(routine.cadence.cron_expression)
                    }
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon
                      icon={copyState === "copied" ? Tick02Icon : Copy01Icon}
                      size={12}
                    />
                    <span>
                      {copyState === "copied"
                        ? t(commonMessages.copied)
                        : copyState === "failed"
                          ? t(commonMessages.copyFailed)
                          : t(commonMessages.copy)}
                    </span>
                  </Button>
                </dd>
                {readableCron ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(rm.detailSchedule)}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {readableCron}
                    </dd>
                  </>
                ) : null}
              </>
            ) : null}

            {isRrule && routine.cadence.rrule ? (
              <>
                <dt className="text-muted-foreground">{t(rm.detailRrule)}</dt>
                <dd className="flex min-w-0 flex-wrap items-center gap-2 [overflow-wrap:anywhere]">
                  <RoutineMonoChip>{routine.cadence.rrule}</RoutineMonoChip>
                  <Button
                    aria-label={t(commonMessages.copy)}
                    onClick={() =>
                      void handleCopyExpression(routine.cadence.rrule)
                    }
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon
                      icon={copyState === "copied" ? Tick02Icon : Copy01Icon}
                      size={12}
                    />
                    <span>
                      {copyState === "copied"
                        ? t(commonMessages.copied)
                        : copyState === "failed"
                          ? t(commonMessages.copyFailed)
                          : t(commonMessages.copy)}
                    </span>
                  </Button>
                </dd>
                {readableRrule ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(rm.detailSchedule)}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {readableRrule}
                    </dd>
                  </>
                ) : null}
              </>
            ) : null}

            {webhookProvisioning.length > 0 ? (
              <>
                <dt className="text-muted-foreground">
                  {t(pm.webhookProvisionTitle)}
                </dt>
                <dd className="flex min-w-0 flex-wrap gap-1.5">
                  {webhookProvisioning.map((entry) => {
                    const presentation = webhookProvisioningPresentation(
                      entry,
                      t,
                    );
                    return (
                      <StatusPill
                        key={`${entry.provider}:${entry.target}:${entry.status}`}
                        tone={presentation.tone}
                      >
                        {presentation.label}
                        {entry.target ? ` (${entry.target})` : ""}
                      </StatusPill>
                    );
                  })}
                </dd>
              </>
            ) : null}

            {isEventListener && eventRules.length > 0 ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailEventRules)}
                </dt>
                <dd className="flex min-w-0 flex-wrap gap-1">
                  {eventRules.map((rule, index) => (
                    <RoutineMonoChip
                      as="span"
                      key={`${rule.source}.${rule.event}-${index}`}
                    >
                      {formatEventRuleChip(rule)}
                    </RoutineMonoChip>
                  ))}
                </dd>
              </>
            ) : null}

            {isEventWait ? (
              <>
                {quotaWait?.originalName &&
                quotaWait.originalName !== displayName ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(qm.originalName)}
                    </dt>
                    <dd className="min-w-0 [overflow-wrap:anywhere]">
                      {quotaWait.originalName}
                    </dd>
                  </>
                ) : null}
                <dt className="text-muted-foreground">
                  {t(rm.detailEventSource)}
                </dt>
                <dd className="font-medium text-foreground">
                  {waitEventSourceLabel(routine.cadence.wait_event_source, t)}
                </dd>
                {routine.cadence.wait_event_key ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(rm.detailEventKey)}
                    </dt>
                    <dd className="min-w-0 [overflow-wrap:anywhere]">
                      <RoutineMonoChip>
                        {routine.cadence.wait_event_key}
                      </RoutineMonoChip>
                    </dd>
                  </>
                ) : null}
                {Array.isArray(routine.cadence.wait_event_kinds) &&
                routine.cadence.wait_event_kinds.length > 0 ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(rm.detailEventFilter)}
                    </dt>
                    <dd className="flex min-w-0 flex-wrap gap-1">
                      {routine.cadence.wait_event_kinds.map((kind) => (
                        <RoutineMonoChip as="span" key={kind}>
                          {kind}
                        </RoutineMonoChip>
                      ))}
                    </dd>
                  </>
                ) : null}
                {routine.cadence.run_at ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(rm.detailFallbackTime)}
                    </dt>
                    <dd className="font-medium tabular-nums text-foreground">
                      {formatWhen(routine.cadence.run_at)}
                    </dd>
                  </>
                ) : null}
              </>
            ) : null}

            {scheduled &&
            typeof routine.cadence.timezone === "string" &&
            routine.cadence.timezone.trim() ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailTimezone)}
                </dt>
                <dd className="min-w-0 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]">
                  {routine.cadence.timezone}
                </dd>
              </>
            ) : null}

            {routine.precheck_command ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.wakeModePrecheck)}
                </dt>
                <dd className="min-w-0">
                  <code className="block break-all rounded bg-card px-2 py-1 font-mono text-[11px] text-foreground ring-1 ring-border">
                    {routine.precheck_command}
                  </code>
                </dd>
              </>
            ) : null}

            {routine.model_override ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailModelOverride)}
                </dt>
                <dd className="min-w-0 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]">
                  {routine.model_override}
                </dd>
              </>
            ) : null}

            {routine.reasoning_effort_override ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailReasoningEffort)}
                </dt>
                <dd className="font-medium text-foreground">
                  {reasoningEffortLabel(routine.reasoning_effort_override, t)}
                </dd>
              </>
            ) : null}

            {typeof routine.missed_run_grace_minutes === "number" ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailMissedRunGrace)}
                </dt>
                <dd className="tabular-nums text-foreground">
                  {t(rm.detailGraceMinutes, {
                    count: routine.missed_run_grace_minutes,
                  })}
                </dd>
              </>
            ) : null}

            {routine.runs_in_mode && routine.runs_in_mode !== "room" ? (
              <>
                <dt className="text-muted-foreground">{t(rm.detailRunsIn)}</dt>
                <dd className="text-foreground">
                  {runsInModeLabel(routine.runs_in_mode, t)}
                </dd>
              </>
            ) : null}

            {routine.results_to_mode && routine.results_to_mode !== "room" ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailResultsTo)}
                </dt>
                <dd className="text-foreground">
                  {resultsToModeLabel(
                    routine.results_to_mode,
                    routine.results_to_target,
                    t,
                  )}
                </dd>
              </>
            ) : null}

            {routine.work_item_id ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailWorkItem)}
                </dt>
                <dd className="min-w-0">
                  <Link
                    className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-foreground underline-offset-2 hover:underline"
                    to={`/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(routine.work_item_id)}`}
                  >
                    <span>{routine.work_item_id}</span>
                    <Icon icon={ArrowUpRight01Icon} size={11} />
                  </Link>
                </dd>
              </>
            ) : null}

            {routine.last_fire_status || routine.last_fire_at ? (
              <>
                <dt className="text-muted-foreground">{t(rm.detailLastRun)}</dt>
                <dd className="min-w-0 tabular-nums text-foreground [overflow-wrap:anywhere]">
                  {lastFireLabel}
                  {lastFireAtFormatted
                    ? `${lastFireLabel ? " · " : ""}${lastFireAtFormatted}`
                    : null}
                  {sanitizedExpandedLastFireDetail
                    ? ` — ${sanitizedExpandedLastFireDetail}`
                    : null}
                </dd>
              </>
            ) : null}

            {lastQuietAtFormatted ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailLastQuietRun)}
                </dt>
                <dd className="min-w-0 tabular-nums text-foreground">
                  {lastQuietAtFormatted}
                </dd>
              </>
            ) : null}

            {scheduled ? (
              <>
                <dt className="text-muted-foreground">
                  {t(rm.detailQuietMode)}
                </dt>
                <dd className="text-foreground">
                  {t(
                    routine.quiet_when_unchanged !== false
                      ? rm.contractEnabledValue
                      : rm.contractDisabledValue,
                  )}
                </dd>
                <dt className="text-muted-foreground">
                  {t(rm.detailFailLoud)}
                </dt>
                <dd className="text-foreground">
                  {t(
                    routine.fail_loud_on_missing_source !== false
                      ? rm.contractEnabledValue
                      : rm.contractDisabledValue,
                  )}
                </dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t(rm.instruction)}</dt>
            <dd className="min-w-0 whitespace-pre-wrap leading-5 text-foreground [overflow-wrap:anywhere]">
              {isListener ? t(m.listenerDescription) : rawInstruction}
            </dd>
          </dl>

          <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5">
            {scheduled && !isEditableRoutine(routine) ? (
              <p className="min-w-0 text-[11px] text-muted-foreground">
                {t(rm.agentManagedHint)}
              </p>
            ) : (
              <span />
            )}
            <Link
              className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-readonly=""
              title={t(m.openSourceRoom, { name: context.roomName })}
              to={roomChatHref}
            >
              <span className="min-w-0 truncate">
                {t(m.openSourceRoom, { name: context.roomName })}
              </span>
              <Icon className="shrink-0" icon={ArrowUpRight01Icon} size={12} />
            </Link>
          </div>
        </div>
      ) : null}
    </li>
  );
}
