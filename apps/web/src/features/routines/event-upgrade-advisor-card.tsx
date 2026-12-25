import { Pulse01Icon, Undo02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { invalidateRoutineQueries } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoutine,
  TeamHubRoutineEventUpgradeSuggestion,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { routineTargetName } from "./automation-targets";
import { automationTargetMessages } from "./automation-targets.messages";
import { quotaWaitTask, routineDisplayName } from "./routines-model";
import { routinesHubMessages as m } from "./routines-page.messages";

const ROLLBACK_TOAST_MS = 8_000;

export function formatEventUpgradeReason(
  suggestion: TeamHubRoutineEventUpgradeSuggestion,
  t: Translate,
): string {
  const sourceLabel =
    typeof suggestion.source_label === "string"
      ? suggestion.source_label.trim()
      : "";
  const matchedTarget =
    typeof suggestion.matched_target === "string"
      ? suggestion.matched_target.trim()
      : "";
  const waitEventKey =
    typeof suggestion.wait_event_key === "string"
      ? suggestion.wait_event_key.trim()
      : "";
  const sourceParts = [sourceLabel, matchedTarget].filter(Boolean);
  const source =
    sourceParts.length > 0
      ? sourceParts.join(" · ")
      : waitEventKey || t(m.eventUpgradeUnknownSource);
  const runs = Math.max(1, suggestion.estimated_daily_runs_saved ?? 1);
  const code: string = suggestion.reason_code;
  switch (code) {
    case "github_pr_polling":
    case "github_ci_polling":
      return t(m.eventUpgradeReasonGithubPr, { source, runs });
    case "github_repo_polling":
      return t(m.eventUpgradeReasonGithubRepo, { source, runs });
    case "linear_issue_polling":
      return t(m.eventUpgradeReasonLinear, { source, runs });
    case "webhook_source_polling":
      return t(m.eventUpgradeReasonWebhook, { source, runs });
    case "connected_channel_polling":
      return t(m.eventUpgradeReasonChannel, { source, runs });
    default:
      return t(m.eventUpgradeReasonGeneric, { source, runs });
  }
}

export function useEventUpgradeActions({
  client,
  onMutated,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly onMutated?: (saved: TeamHubRoutine) => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  // Synchronous per-routine mutex shared across apply, dismiss, inline rollback,
  // and post-apply global toast rollback so same-tick double-clicks never fire
  // competing requests against the same expected_revision.
  const inFlightRoutineTokensRef = useRef<Map<string, symbol>>(new Map());

  const releaseRoutineLock = (routineId: string, token: symbol) => {
    if (inFlightRoutineTokensRef.current.get(routineId) === token) {
      inFlightRoutineTokensRef.current.delete(routineId);
    }
  };

  const rollbackMutation = useMutation({
    mutationFn: ({ routine }: { routine: TeamHubRoutine; token: symbol }) =>
      teamHubData(
        client.api.POST("/v0/routines/{routineId}/event-upgrade/rollback", {
          params: { path: { routineId: routine.id } },
          body: { expected_revision: routine.revision },
        }),
      ),
    onError: (cause) => {
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(m.eventUpgradeRollbackFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, { routine, token }) => {
      releaseRoutineLock(routine.id, token);
    },
    onSuccess: async (saved, { token }) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      onMutated?.(saved);
      releaseRoutineLock(saved.id, token);
      showToast({
        message: t(m.eventUpgradeRolledBackToast, {
          name: routineDisplayName(saved, t(m.untitledAutomation)),
        }),
        tone: "neutral",
      });
    },
  });

  const rollback = useCallback(
    (routine: TeamHubRoutine) => {
      if (inFlightRoutineTokensRef.current.has(routine.id)) return;
      const token = Symbol("rollback");
      inFlightRoutineTokensRef.current.set(routine.id, token);
      rollbackMutation.mutate({ routine, token });
    },
    [rollbackMutation],
  );

  const applyMutation = useMutation({
    mutationFn: ({ routine }: { routine: TeamHubRoutine; token: symbol }) =>
      teamHubData(
        client.api.POST("/v0/routines/{routineId}/event-upgrade/apply", {
          params: { path: { routineId: routine.id } },
          body: { expected_revision: routine.revision },
        }),
      ),
    onError: (cause) => {
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(m.eventUpgradeApplyFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, { routine, token }) => {
      releaseRoutineLock(routine.id, token);
    },
    onSuccess: async (saved, { token }) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      onMutated?.(saved);
      releaseRoutineLock(saved.id, token);
      showToast({
        action: saved.event_upgrade_rollback_available
          ? {
              label: t(m.eventUpgradeRollbackAction),
              onClick: () => rollback(saved),
            }
          : undefined,
        durationMs: ROLLBACK_TOAST_MS,
        message: t(m.eventUpgradeAppliedToast, {
          name: routineDisplayName(saved, t(m.untitledAutomation)),
        }),
        tone: "success",
      });
    },
  });

  const dismissMutation = useMutation({
    mutationFn: ({ routine }: { routine: TeamHubRoutine; token: symbol }) =>
      teamHubData(
        client.api.POST("/v0/routines/{routineId}/event-upgrade/dismiss", {
          params: { path: { routineId: routine.id } },
          body: { expected_revision: routine.revision },
        }),
      ),
    onError: (cause) => {
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(m.eventUpgradeDismissFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, { routine, token }) => {
      releaseRoutineLock(routine.id, token);
    },
    onSuccess: async (saved, { token }) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      onMutated?.(saved);
      releaseRoutineLock(saved.id, token);
      showToast({
        message: t(m.eventUpgradeDismissedToast, {
          name: routineDisplayName(saved, t(m.untitledAutomation)),
        }),
        tone: "neutral",
      });
    },
  });

  const apply = useCallback(
    (routine: TeamHubRoutine) => {
      if (inFlightRoutineTokensRef.current.has(routine.id)) return;
      const token = Symbol("apply");
      inFlightRoutineTokensRef.current.set(routine.id, token);
      applyMutation.mutate({ routine, token });
    },
    [applyMutation],
  );

  const dismiss = useCallback(
    (routine: TeamHubRoutine) => {
      if (inFlightRoutineTokensRef.current.has(routine.id)) return;
      const token = Symbol("dismiss");
      inFlightRoutineTokensRef.current.set(routine.id, token);
      dismissMutation.mutate({ routine, token });
    },
    [dismissMutation],
  );

  return {
    apply,
    applying: applyMutation.isPending,
    dismiss,
    dismissing: dismissMutation.isPending,
    rollback,
    rollingBack: rollbackMutation.isPending,
  };
}

export interface EventUpgradeAdvisorCardProps {
  readonly className?: string;
  readonly client: TeamHubClient;
  readonly compact?: boolean;
  readonly onMutated?: (saved: TeamHubRoutine) => void;
  readonly routine: TeamHubRoutine;
  readonly showTargetName?: boolean;
  readonly tenantId: string;
}

/**
 * Lightweight Schedule -> Event Upgrade suggestion card. Preserves prompt,
 * timezone, and quiet settings while offering one-click switch or permanent
 * dismissal.
 */
export function EventUpgradeAdvisorCard({
  className,
  client,
  compact = false,
  onMutated,
  routine,
  showTargetName = false,
  tenantId,
}: EventUpgradeAdvisorCardProps) {
  const t = useT();
  const suggestion = routine.event_upgrade_suggestion;
  const actions = useEventUpgradeActions({ client, onMutated, tenantId });

  if (!suggestion) return null;

  const busy = actions.applying || actions.dismissing;
  const displayName = routineDisplayName(routine, t(m.untitledAutomation));
  const target = routineTargetName(routine, quotaWaitTask(routine), t);
  const applyLabel = t(
    actions.applying ? m.eventUpgradeApplying : m.eventUpgradeApplyAction,
  );
  const dismissLabel = t(
    actions.dismissing ? m.eventUpgradeDismissing : m.eventUpgradeDismissAction,
  );

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg border border-border bg-app-surface-soft/80 text-xs",
        compact ? "px-3 py-2.5" : "px-3.5 py-3",
        className,
      )}
      data-testid={`event-upgrade-advisor-card-${routine.id}`}
      role="status"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border border-border bg-card text-(--app-info)">
          <Icon icon={Pulse01Icon} size={12} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium leading-4 text-foreground">
              {t(m.eventUpgradeTitle)}
            </span>
            {showTargetName ? (
              <span className="truncate text-[11px] text-muted-foreground">
                · {t(m.roomUpgradeBannerTarget, { name: displayName })}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 leading-4 text-muted-foreground">
            {formatEventUpgradeReason(suggestion, t)}
          </p>
          <p className="mt-1 text-[11px] leading-4 text-muted-foreground/90">
            {t(m.eventUpgradeReassurance)}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pl-7">
        <Button
          aria-label={t(automationTargetMessages.action, {
            action: applyLabel,
            target,
          })}
          data-testid={`event-upgrade-apply-${routine.id}`}
          data-voice-risk="never"
          disabled={busy}
          loading={actions.applying}
          onClick={() => actions.apply(routine)}
          size="compact"
          tone="primary"
          type="button"
        >
          {applyLabel}
        </Button>
        <Button
          aria-label={t(automationTargetMessages.action, {
            action: dismissLabel,
            target,
          })}
          data-testid={`event-upgrade-dismiss-${routine.id}`}
          data-voice-risk="never"
          disabled={busy}
          loading={actions.dismissing}
          onClick={() => actions.dismiss(routine)}
          size="compact"
          tone="ghost"
          type="button"
        >
          {dismissLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * Compact one-click rollback strip shown for Automations upgraded from a
 * schedule so users can revert without losing their original cadence.
 */
export function EventUpgradeRollbackStrip({
  className,
  client,
  onMutated,
  routine,
  tenantId,
}: {
  readonly className?: string;
  readonly client: TeamHubClient;
  readonly onMutated?: (saved: TeamHubRoutine) => void;
  readonly routine: TeamHubRoutine;
  readonly tenantId: string;
}) {
  const t = useT();
  const actions = useEventUpgradeActions({ client, onMutated, tenantId });

  if (!routine.event_upgrade_rollback_available) return null;

  const target = routineTargetName(routine, quotaWaitTask(routine), t);
  const rollbackLabel = t(
    actions.rollingBack
      ? m.eventUpgradeRollingBack
      : m.eventUpgradeRollbackAction,
  );

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-3 py-2 text-xs",
        className,
      )}
      data-testid={`event-upgrade-rollback-strip-${routine.id}`}
    >
      <div className="flex items-center gap-1.5">
        <StatusPill tone="info">{t(m.eventUpgradeRollbackBadge)}</StatusPill>
      </div>
      <Button
        aria-label={t(automationTargetMessages.action, {
          action: rollbackLabel,
          target,
        })}
        data-testid={`event-upgrade-rollback-${routine.id}`}
        data-voice-risk="never"
        disabled={actions.rollingBack}
        loading={actions.rollingBack}
        onClick={() => actions.rollback(routine)}
        size="compact"
        tone="secondary"
        type="button"
      >
        <Icon icon={Undo02Icon} size={12} />
        <span>{rollbackLabel}</span>
      </Button>
    </div>
  );
}
