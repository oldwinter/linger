import {
  AlarmClockIcon,
  Clock01Icon,
  Moon02Icon,
  PauseIcon,
  PlayIcon,
  Plug01Icon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { connectedAppDisplayName } from "../../cards/connected-app-names";
import { isListenerRoutine } from "@/features/routines/routines-model";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { agentMemoryQueryOptions } from "../../members/agent-memory-panel";
import {
  invalidateRoutineQueries,
  roomRoutinesQueryOptions,
} from "../../room-queries";
import {
  cadenceLabel,
  formatEventRuleChip,
  isCompletedOneShotRoutine,
  isEditableRoutine,
  isScheduled,
  routineEventRules,
  sanitizeExternalTargetDisplay,
  waitEventSourceLabel,
} from "../routine-cadence";
import { RoutineDialog } from "../routine-dialog";
import { routinesMessages as rm } from "../routines.messages";
import {
  formatCompactFutureTime,
  formatCompactRelativeTime,
} from "./agent-task-sidebar-model";
import { agentTaskSidebarArchivedMessages as am } from "./agent-task-sidebar-archived.messages";
import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";

interface AgentTaskAutomationsSectionProps {
  agentActorId?: string;
  agentName: string;
  assistantArchived?: boolean;
  isDirectRoom: boolean;
  mentionOptions: readonly TeamHubActorRef[];
  nowMs: number;
  onOpenMemory?: () => void;
  roomArchived?: boolean;
  roomId: string;
  tenantId: string;
}

const MAX_INLINE_ROUTINES = 8;

function safeTrim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Bottom Automations section in the Room/Agent task sidebar:
 * - Read-only `Tidy memory` row linked to Agent working memory settings
 * - Active scheduled Automations, event waits, PR watches, and App Listeners
 *   with type icons, compact badges, and inline pause/resume/edit
 */
export function AgentTaskAutomationsSection({
  agentActorId,
  agentName,
  assistantArchived = false,
  isDirectRoom,
  mentionOptions,
  nowMs,
  onOpenMemory,
  roomArchived = false,
  roomId,
  tenantId,
}: AgentTaskAutomationsSectionProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [dialogTarget, setDialogTarget] = useState<
    null | "new" | TeamHubScheduledRoutine
  >(null);
  const [createSessionKey, setCreateSessionKey] = useState(0);

  // Clear open routine dialog / editing target when the room becomes archived
  // or switches rooms so restoring later never ghost-reopens a stale dialog.
  const [prevDialogScope, setPrevDialogScope] = useState({
    roomArchived,
    roomId,
  });
  if (
    prevDialogScope.roomArchived !== roomArchived ||
    prevDialogScope.roomId !== roomId
  ) {
    setPrevDialogScope({ roomArchived, roomId });
    if (roomArchived || prevDialogScope.roomId !== roomId) {
      setDialogTarget(null);
    }
  }

  const memoryQuery = useQuery({
    ...agentMemoryQueryOptions(client, tenantId, agentActorId ?? ""),
    enabled: Boolean(agentActorId),
  });

  const routinesQuery = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, roomId),
    enabled: Boolean(roomId),
  });

  const togglingIdsRef = useRef<Set<string>>(new Set());
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleRoutine = useMutation({
    mutationFn: (routine: TeamHubRoutine) =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          body: {
            enabled: !routine.enabled,
            expected_revision: routine.revision,
          },
          params: { path: { routineId: routine.id } },
        }),
      ),
    onError: (cause) => {
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(rm.updateFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, routine) => {
      togglingIdsRef.current.delete(routine.id);
      setTogglingIds(new Set(togglingIdsRef.current));
    },
    onSuccess: async () => {
      await invalidateRoutineQueries(queryClient, tenantId, roomId);
    },
  });

  function handleToggleRoutine(routine: TeamHubRoutine) {
    if (togglingIdsRef.current.has(routine.id)) return;
    togglingIdsRef.current.add(routine.id);
    setTogglingIds(new Set(togglingIdsRef.current));
    toggleRoutine.mutate(routine);
  }

  const allRoutines = Array.isArray(routinesQuery.data?.items)
    ? routinesQuery.data.items.filter(
        (item): item is TeamHubRoutine => item != null,
      )
    : [];

  const relevantRoutines = allRoutines.filter((routine) => {
    const scheduled = isScheduled(routine);
    const listener = isListenerRoutine(routine);
    if (!scheduled && !listener) return false;
    if (!agentActorId) return true;
    if (listener) {
      return (
        routine.created_by_actor_id === agentActorId ||
        routine.mention_actor_id === agentActorId ||
        isDirectRoom
      );
    }
    return (
      routine.created_by_actor_id === agentActorId ||
      routine.mention_actor_id === agentActorId ||
      (isDirectRoom && !routine.mention_actor_id)
    );
  });

  // Filter out completed one-shot / early-matched once_wait / finished watch-pr routines.
  const activeRoutines = relevantRoutines.filter(
    (routine) => !isCompletedOneShotRoutine(routine, nowMs),
  );

  const visibleRoutines = activeRoutines.slice(0, MAX_INLINE_ROUTINES);
  const memoryUpdatedAt = memoryQuery.data?.updated_at;
  const memoryStatusText = memoryUpdatedAt
    ? t(m.tidyMemoryUpdated, {
        when: formatCompactRelativeTime(memoryUpdatedAt, nowMs, locale),
      })
    : assistantArchived
      ? t(m.routinePaused)
      : t(m.tidyMemoryAutoBadge);

  return (
    <section
      aria-label={t(m.automationsHeading)}
      className="flex flex-col gap-0.5"
      data-testid="agent-task-automations-section"
    >
      <div className="group/section flex h-7 min-w-0 items-center justify-between gap-1 px-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t(m.automationsHeading)}
        </h3>
        {!roomArchived ? (
          <button
            aria-label={t(m.newRoutine)}
            className={cn(
              "flex size-5 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring group-hover/section:opacity-100",
              visibleRoutines.length > 0 && "opacity-0",
            )}
            onClick={() => {
              setCreateSessionKey((n) => n + 1);
              setDialogTarget("new");
            }}
            title={t(m.newRoutine)}
            type="button"
          >
            <Icon icon={PlusSignIcon} size={13} />
          </button>
        ) : null}
      </div>

      <div className="flex flex-col">
        {/* Read-only Tidy memory row (automatic background / Agent-triggered consolidation) */}
        {agentActorId ? (
          <button
            aria-label={t(m.tidyMemoryOpenLabel)}
            className="group/row flex min-h-7 w-full items-center gap-2 rounded-sm px-2 py-1 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-testid="agent-tidy-memory-row"
            onClick={onOpenMemory}
            title={t(
              assistantArchived
                ? am.tidyMemoryArchivedHint
                : m.tidyMemoryNightly,
            )}
            type="button"
          >
            <span className="flex h-5 w-4 shrink-0 items-center justify-center text-muted-foreground">
              <Icon icon={Moon02Icon} size={14} />
            </span>
            <span className="min-w-0 flex-1 truncate text-[13px] leading-5 text-foreground">
              {t(m.tidyMemoryTitle)}
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {memoryStatusText}
            </span>
          </button>
        ) : null}

        {/* Active Routines, Event Waits, PR Watches & App Listeners */}
        {visibleRoutines.map((routine) => {
          const scheduled = isScheduled(routine);
          const listener = isListenerRoutine(routine);
          const isEventListener =
            scheduled && routine.cadence?.kind === "event_listener";
          const firstEventRule = isEventListener
            ? routineEventRules(routine.cadence)[0]
            : undefined;
          const isWait = scheduled && routine.cadence?.kind === "once_wait";
          const isPrWatch = !isEventListener && Boolean(routine.watch_pr);
          const listenerApp = listener
            ? connectedAppDisplayName(routine.listener?.app)
            : "";
          const title =
            safeTrim(routine.name) ||
            (listener ? listenerApp : safeTrim(routine.instruction)) ||
            (scheduled ? safeTrim(routine.cadence?.kind) : "");
          const nextLabel =
            roomArchived || !routine.enabled
              ? t(m.routinePaused)
              : listener || isEventListener
                ? t(m.routineListenerWatching)
                : isPrWatch
                  ? t(m.routinePrWatchBadge)
                  : routine.next_run_at
                    ? formatCompactFutureTime(
                        routine.next_run_at,
                        nowMs,
                        locale,
                      )
                    : isWait && routine.cadence?.wait_event_source
                      ? waitEventSourceLabel(
                          routine.cadence.wait_event_source,
                          t,
                        )
                      : "";
          const editable =
            !roomArchived && scheduled && isEditableRoutine(routine);
          const isRrule = scheduled && routine.cadence?.kind === "rrule";
          const externalTarget =
            routine.results_to_mode === "external_channel" ||
            routine.results_to_mode === "linear_issue"
              ? sanitizeExternalTargetDisplay(
                  routine.results_to_target,
                  routine.results_to_mode,
                )
              : null;
          const tooltipParts = [
            title,
            listener && listenerApp
              ? listenerApp
              : firstEventRule
                ? formatEventRuleChip(firstEventRule)
                : isRrule && scheduled
                  ? cadenceLabel(routine.cadence, t)
                  : "",
            externalTarget ?? "",
          ].filter(Boolean);
          const tooltip = tooltipParts.join(" · ");

          return (
            <div
              className="group/routine relative flex min-w-0 items-center gap-2 rounded-sm px-2 py-1 transition-colors hover:bg-accent focus-within:bg-accent"
              data-testid={`agent-routine-row-${routine.id}`}
              key={routine.id}
            >
              <button
                className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                disabled={!editable}
                onClick={() => {
                  if (editable && scheduled) setDialogTarget(routine);
                }}
                title={tooltip}
                type="button"
              >
                <span className="flex h-5 w-4 shrink-0 items-center justify-center text-muted-foreground">
                  <Icon
                    icon={
                      listener || isEventListener
                        ? Plug01Icon
                        : isWait
                          ? AlarmClockIcon
                          : Clock01Icon
                    }
                    size={13}
                  />
                </span>
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-[13px] leading-5",
                    routine.enabled && !roomArchived
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {title}
                </span>
                {nextLabel ? (
                  <span
                    className={cn(
                      "shrink-0 text-xs tabular-nums text-muted-foreground",
                      !roomArchived &&
                        "group-hover/routine:invisible group-focus-within/routine:invisible",
                    )}
                  >
                    {nextLabel}
                  </span>
                ) : null}
              </button>

              {!roomArchived ? (
                <span className="pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center rounded-r-sm bg-[linear-gradient(to_right,transparent,hsl(var(--town-accent))_18px)] pr-1 pl-6 opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover/routine:pointer-events-auto group-hover/routine:opacity-100 group-focus-within/routine:pointer-events-auto group-focus-within/routine:opacity-100">
                  <span className="inline-flex items-center gap-0.5 rounded-md bg-popover p-px shadow-sm ring-1 ring-border">
                    <button
                      aria-label={
                        compactAriaTarget(title)
                          ? t(
                              routine.enabled
                                ? uxa.pauseRoutineTarget
                                : uxa.resumeRoutineTarget,
                              { name: compactAriaTarget(title) },
                            )
                          : t(
                              routine.enabled
                                ? m.routinePause
                                : m.routineResume,
                            )
                      }
                      className="flex size-6 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:bg-secondary focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
                      disabled={togglingIds.has(routine.id)}
                      onClick={() => handleToggleRoutine(routine)}
                      title={t(
                        routine.enabled ? m.routinePause : m.routineResume,
                      )}
                      type="button"
                    >
                      <Icon
                        icon={routine.enabled ? PauseIcon : PlayIcon}
                        size={12}
                      />
                    </button>
                  </span>
                </span>
              ) : null}
            </div>
          );
        })}

        {/* Empty-state helper text */}
        {visibleRoutines.length === 0 ? (
          <p
            className={cn(
              "py-1 text-xs leading-4 text-muted-foreground",
              agentActorId ? "pr-2 pl-8" : "px-2",
            )}
            data-testid="agent-automations-empty-prompt"
          >
            {roomArchived
              ? assistantArchived
                ? t(am.automationsArchivedAssistantEmptyPrompt, {
                    name: agentName,
                  })
                : isDirectRoom
                  ? t(am.automationsArchivedConversationEmptyPrompt)
                  : t(am.automationsArchivedRoomEmptyPrompt)
              : isDirectRoom
                ? t(m.automationsEmptyPrompt, { name: agentName })
                : t(rm.emptyTitle)}
          </p>
        ) : null}
      </div>

      {dialogTarget && !roomArchived ? (
        <RoutineDialog
          agentScoped={Boolean(agentActorId)}
          client={client}
          createSessionKey={
            dialogTarget === "new" ? createSessionKey : undefined
          }
          key={`${roomId}:${dialogTarget === "new" ? `new:${createSessionKey}` : dialogTarget.id}`}
          mentionActorId={agentActorId}
          mentionOptions={mentionOptions.filter(
            (actor) => actor.kind === "agent",
          )}
          onClose={() => setDialogTarget(null)}
          onSaved={async () => {
            await invalidateRoutineQueries(queryClient, tenantId, roomId);
            setDialogTarget(null);
          }}
          roomId={roomId}
          routine={dialogTarget === "new" ? undefined : dialogTarget}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}
