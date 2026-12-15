import { Pulse01Icon, Undo02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";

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

import { routineDisplayName } from "./routines-model";
import { routinesHubMessages as m } from "./routines-page.messages";

const ROLLBACK_TOAST_MS = 8_000;

export function formatEventUpgradeReason(
  suggestion: TeamHubRoutineEventUpgradeSuggestion,
  t: Translate,
): string {
  const source = suggestion.matched_target
    ? `${suggestion.source_label} · ${suggestion.matched_target}`
    : suggestion.source_label || suggestion.wait_event_key;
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

  const rollbackMutation = useMutation({
    mutationFn: (routine: TeamHubRoutine) =>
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
    onSuccess: async (saved) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      onMutated?.(saved);
      showToast({
        message: t(m.eventUpgradeRolledBackToast, {
          name: routineDisplayName(saved, t(m.untitledAutomation)),
        }),
        tone: "neutral",
      });
    },
  });

  const applyMutation = useMutation({
    mutationFn: (routine: TeamHubRoutine) =>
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
    onSuccess: async (saved) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      onMutated?.(saved);
      showToast({
        action: saved.event_upgrade_rollback_available
          ? {
              label: t(m.eventUpgradeRollbackAction),
              onClick: () => rollbackMutation.mutate(saved),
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
    mutationFn: (routine: TeamHubRoutine) =>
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
    onSuccess: async (saved) => {
      await invalidateRoutineQueries(queryClient, tenantId, saved.room_id);
      onMutated?.(saved);
      showToast({
        message: t(m.eventUpgradeDismissedToast, {
          name: routineDisplayName(saved, t(m.untitledAutomation)),
        }),
        tone: "neutral",
      });
    },
  });

  return {
    apply: applyMutation.mutate,
    applying: applyMutation.isPending,
    dismiss: dismissMutation.mutate,
    dismissing: dismissMutation.isPending,
    rollback: rollbackMutation.mutate,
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
          data-testid={`event-upgrade-apply-${routine.id}`}
          disabled={busy}
          loading={actions.applying}
          onClick={() => actions.apply(routine)}
          size="compact"
          tone="primary"
          type="button"
        >
          {actions.applying
            ? t(m.eventUpgradeApplying)
            : t(m.eventUpgradeApplyAction)}
        </Button>
        <Button
          data-testid={`event-upgrade-dismiss-${routine.id}`}
          disabled={busy}
          loading={actions.dismissing}
          onClick={() => actions.dismiss(routine)}
          size="compact"
          tone="ghost"
          type="button"
        >
          {actions.dismissing
            ? t(m.eventUpgradeDismissing)
            : t(m.eventUpgradeDismissAction)}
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
        data-testid={`event-upgrade-rollback-${routine.id}`}
        disabled={actions.rollingBack}
        loading={actions.rollingBack}
        onClick={() => actions.rollback(routine)}
        size="compact"
        tone="secondary"
        type="button"
      >
        <Icon icon={Undo02Icon} size={12} />
        <span>
          {actions.rollingBack
            ? t(m.eventUpgradeRollingBack)
            : t(m.eventUpgradeRollbackAction)}
        </span>
      </Button>
    </div>
  );
}
