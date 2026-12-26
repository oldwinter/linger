import {
  AlarmClockIcon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Clock01Icon,
  PauseIcon,
  PlayIcon,
  Plug01Icon,
} from "@hugeicons/core-free-icons";
import {
  QueryClientContext,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useContext, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { isListenerRoutine } from "@/features/routines/routines-model";

import { tenantRoutinesQueryOptions } from "../../routines/routines-queries";
import { connectedAppDisplayName } from "../cards/connected-app-names";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  invalidateRoutineQueries,
  tenantRoutinesQueryKey,
} from "../room-queries";
import { formatCompactFutureTime } from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import {
  cadenceLabel,
  formatEventRuleChip,
  isCompletedOneShotRoutine,
  isEditableRoutine,
  isScheduled,
  routineEventRules,
  sanitizeExternalTargetDisplay,
  waitEventSourceLabel,
} from "../task-sidebar/routine-cadence";
import { RoutineDialog } from "../task-sidebar/routine-dialog";
import { routinesMessages as rm } from "../task-sidebar/routines.messages";
import { roomDisplayName } from "./action-center-room-avatar";
import { isRoomArchivedOrInactiveDirectPeer } from "./action-center-summary";
import { actionCenterMessages as m } from "./action-center.messages";
import { liveCenterLayoutMessages as lm } from "./live-center-layout.messages";
import {
  LIVE_CENTER_HOVER_ACTION_FADE,
  LIVE_CENTER_HOVER_ACTION_TRAY,
  LIVE_CENTER_HOVER_ICON_BTN,
  LIVE_CENTER_TOUCH_ACTION_CLUSTER,
  sidebarMessages as tm,
} from "./live-center-ui";
import { isExplicitJumpClick } from "./popover-lingerx/activity-popover-types";
import { activityPopoverMessages as pm } from "./popover-lingerx/activity-popover.messages";

const MAX_OVERVIEW_ROUTINES = 6;

export interface AggregatedRoutineEntry {
  readonly room?: TeamHubRoomListItem;
  readonly roomId: string;
  readonly roomName: string;
  readonly routine: TeamHubRoutine;
}

/**
 * Projects tenant-level routines into the exact sorted Automations & Waits list
 * shared by the Live Center Schedule tab count badge and the section feed.
 */
export function selectLiveCenterAutomations({
  agentActorId,
  nowMs,
  query,
  rooms,
  routines,
}: {
  agentActorId: string | null;
  nowMs: number;
  query: string;
  rooms: readonly TeamHubRoomListItem[];
  routines: readonly TeamHubRoutine[] | undefined;
}): AggregatedRoutineEntry[] {
  const roomsById = new Map<string, TeamHubRoomListItem>();
  for (const room of Array.isArray(rooms) ? rooms : []) {
    if (room?.id) roomsById.set(room.id, room);
  }
  const q = safeTrim(query).toLowerCase();
  const items = Array.isArray(routines) ? routines : [];
  const collected: AggregatedRoutineEntry[] = [];

  for (const routine of items) {
    if (!routine || typeof routine !== "object" || !routine.id) continue;
    const scheduled = isScheduled(routine);
    const listener = isListenerRoutine(routine);
    if (!scheduled && !listener) continue;

    const roomId = safeTrim(routine.room_id);
    if (!roomId) continue;
    const room = roomsById.get(roomId);
    if (isRoomArchivedOrInactive(room)) continue;

    if (isCompletedOneShotRoutine(routine, nowMs)) {
      continue;
    }

    if (
      agentActorId &&
      routine.created_by_actor_id !== agentActorId &&
      routine.mention_actor_id !== agentActorId &&
      !(room?.kind === "direct" && room.direct_peer?.id === agentActorId)
    ) {
      continue;
    }

    const rawRoomName = room ? roomDisplayName(room) : "";
    const roomName = typeof rawRoomName === "string" ? rawRoomName : "";
    const listenerApp = listener
      ? connectedAppDisplayName(routine.listener?.app)
      : "";

    if (q) {
      const eventRuleTokens = routineEventRules(routine.cadence).flatMap(
        (rule) => [
          rule.source,
          rule.event,
          `${rule.source}.${rule.event}`,
          ...(Array.isArray(rule.in) ? rule.in : []),
          ...(rule.label ? [rule.label] : []),
          ...(rule.project ? [rule.project] : []),
        ],
      );
      const hay = [
        safeTrim(routine.name),
        safeTrim(routine.instruction),
        roomName,
        listenerApp,
        safeTrim(routine.cadence?.wait_event_source),
        safeTrim(routine.cadence?.rrule),
        safeTrim(routine.watch_pr?.pr_subject),
        sanitizeExternalTargetDisplay(
          routine.results_to_target,
          routine.results_to_mode,
        ) ?? "",
        ...eventRuleTokens,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }
    collected.push({ room, roomId, roomName, routine });
  }

  return collected.sort((left, right) => {
    if (left.routine.enabled !== right.routine.enabled) {
      return left.routine.enabled ? -1 : 1;
    }
    const leftNext = parseTimestampOrInfinity(left.routine.next_run_at);
    const rightNext = parseTimestampOrInfinity(right.routine.next_run_at);
    return leftNext - rightNext;
  });
}

/**
 * Cross-agent Automations & Waits section for the Live Center sidebar.
 * Queries tenant-level `/v0/tenants/{tenantId}/routines` (no 12-room cap) and
 * aggregates timed schedules, one-shot waits, PR watches, and App Listeners
 * across all active non-archived Rooms.
 */
export interface LiveCenterAutomationsSectionProps {
  agentActorId: string | null;
  compact?: boolean;
  hasDraft?: (key: string) => boolean;
  hideWhenEmpty?: boolean;
  nowMs: number;
  onJumpToRoom: (roomId: string) => void;
  onSelectRoutine?: (entry: AggregatedRoutineEntry) => void;
  onViewAll?: () => void;
  query: string;
  rooms: readonly TeamHubRoomListItem[];
  selectedTargetKey?: string | null;
  tenantId: string;
}

export function LiveCenterAutomationsSection(
  props: LiveCenterAutomationsSectionProps,
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  if (
    !runtime ||
    !queryClient ||
    typeof runtime.client.api?.GET !== "function" ||
    !props.tenantId
  ) {
    return null;
  }
  return <LiveCenterAutomationsSectionConnected {...props} />;
}

function safeTrim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseTimestampOrInfinity(value: unknown): number {
  if (typeof value !== "string" || !value) return Infinity;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Infinity : parsed;
}

// Never borrow the rendered title or subtitle here. They can contain the
// instruction preview or an external delivery target.
function automationActionTargets(
  entries: readonly AggregatedRoutineEntry[],
  untitled: string,
  nowMs: number,
  locale: string,
) {
  const rows = entries.map((entry) => {
    const { routine, room, roomId, roomName } = entry;
    const routineName = safeTrim(routine.name);
    const name =
      (routineName !== routine.id && routineName) ||
      (isListenerRoutine(routine) &&
        connectedAppDisplayName(routine.listener?.app)) ||
      untitled;
    const context = safeTrim(roomName);
    const target =
      context &&
      context !== name &&
      context !== roomId &&
      context !== room?.direct_peer?.id
        ? `${name} · ${context}`
        : name;
    return {
      entry,
      target: target.replace(/\s+/g, " "),
      needsLabel: name !== routineName,
    };
  });

  const collisions = () => {
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const group = groups.get(row.target);
      if (group) group.push(row);
      else groups.set(row.target, [row]);
    }
    return [...groups.values()].filter((group) => group.length > 1);
  };
  for (const group of collisions()) {
    for (const row of group) {
      const { enabled, next_run_at: next } = row.entry.routine;
      if (enabled && next && Number.isFinite(parseTimestampOrInfinity(next))) {
        row.target += ` · ${formatCompactFutureTime(next, nowMs, locale)}`;
      }
    }
  }
  // An identical schedule (or two paused rows) has no further public detail.
  // Keep the tie-break stable across list reorders without reading out IDs.
  const taken = new Set(rows.map((row) => row.target));
  for (const group of collisions()) {
    group.sort((a, b) => a.entry.routine.id.localeCompare(b.entry.routine.id));
    group.forEach((row, index) => {
      const position = `(${index + 1}/${group.length})`;
      let target = `${row.target} ${position}`;
      // A literal Room name like "Launch (1/2)" owns its suffix.
      let prefix = "";
      while (taken.has(target)) {
        prefix += `${position} `;
        target = prefix + row.target;
      }
      taken.add(target);
      row.target = target;
      row.needsLabel = true;
    });
  }
  return rows;
}

function isRoomArchivedOrInactive(
  room: TeamHubRoomListItem | undefined,
): boolean {
  if (!room) return false;
  return isRoomArchivedOrInactiveDirectPeer(room) || room.kind === "thread";
}

function LiveCenterAutomationsSectionConnected({
  agentActorId,
  compact = false,
  hasDraft,
  hideWhenEmpty = false,
  nowMs,
  onJumpToRoom,
  onSelectRoutine,
  onViewAll,
  query,
  rooms,
  selectedTargetKey,
  tenantId,
}: LiveCenterAutomationsSectionProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const [editingEntry, setEditingEntry] = useState<{
    room?: TeamHubRoomListItem;
    roomId: string;
    routine: TeamHubScheduledRoutine;
  } | null>(null);
  const [busyRoutineIds, setBusyRoutineIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const busyRoutineIdsRef = useRef<Set<string>>(new Set());

  const acquireBusyRoutine = (routineId: string): boolean => {
    if (!routineId || busyRoutineIdsRef.current.has(routineId)) return false;
    busyRoutineIdsRef.current.add(routineId);
    setBusyRoutineIds((current) => {
      const next = new Set(current);
      next.add(routineId);
      return next;
    });
    return true;
  };

  const releaseBusyRoutine = (routineId: string): void => {
    if (!routineId || !busyRoutineIdsRef.current.delete(routineId)) return;
    setBusyRoutineIds((current) => {
      if (!current.has(routineId)) return current;
      const next = new Set(current);
      next.delete(routineId);
      return next;
    });
  };

  const canFetch = Boolean(
    runtime && typeof runtime.client.api?.GET === "function" && tenantId,
  );

  const routinesQuery = useQuery({
    ...(canFetch && runtime
      ? tenantRoutinesQueryOptions(runtime.client, tenantId)
      : {
          queryFn: async () => ({
            items: [] as TeamHubRoutine[],
            page: { has_more: false },
          }),
          queryKey: tenantRoutinesQueryKey(tenantId),
        }),
    enabled: canFetch,
    retry: false,
    staleTime: 30_000,
  });

  const toggleRoutine = useMutation({
    mutationFn: async (entry: AggregatedRoutineEntry) => {
      if (!runtime) return;
      return teamHubData(
        runtime.client.api.PATCH("/v0/routines/{routineId}", {
          body: {
            enabled: !entry.routine.enabled,
            expected_revision: entry.routine.revision,
          },
          params: { path: { routineId: entry.routine.id } },
        }),
      );
    },
    onError: (cause, entry) => {
      void invalidateRoutineQueries(queryClient, tenantId, entry.roomId);
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(rm.updateFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, entry) => {
      releaseBusyRoutine(entry.routine.id);
    },
    onSuccess: async (_data, entry) => {
      await invalidateRoutineQueries(queryClient, tenantId, entry.roomId);
    },
  });

  const runRoutineNow = useMutation({
    mutationFn: async (entry: AggregatedRoutineEntry) => {
      if (!runtime) return;
      return teamHubData(
        runtime.client.api.POST("/v0/routines/{routineId}/run", {
          params: { path: { routineId: entry.routine.id } },
        }),
      );
    },
    onError: (cause, entry) => {
      void invalidateRoutineQueries(queryClient, tenantId, entry.roomId);
      showToast({
        message:
          cause instanceof Error && cause.message
            ? cause.message
            : t(rm.runFailed),
        tone: "danger",
      });
    },
    onSettled: (_data, _error, entry) => {
      releaseBusyRoutine(entry.routine.id);
    },
    onSuccess: async (_data, entry) => {
      showToast({ message: t(tm.routineRunQueued), tone: "neutral" });
      await invalidateRoutineQueries(queryClient, tenantId, entry.roomId);
    },
  });

  const handleToggleRoutine = (entry: AggregatedRoutineEntry) => {
    if (!runtime || !acquireBusyRoutine(entry.routine.id)) return;
    toggleRoutine.mutate(entry);
  };

  const handleRunRoutineNow = (entry: AggregatedRoutineEntry) => {
    if (!runtime || !isScheduled(entry.routine)) return;
    if (!acquireBusyRoutine(entry.routine.id)) return;
    runRoutineNow.mutate(entry);
  };

  const entries = useMemo(
    () =>
      selectLiveCenterAutomations({
        agentActorId,
        nowMs,
        query,
        rooms,
        routines: routinesQuery.data?.items,
      }),
    [agentActorId, nowMs, query, rooms, routinesQuery.data?.items],
  );

  const isLoading = routinesQuery.isLoading && !routinesQuery.data;
  const isFiltered = Boolean(agentActorId || safeTrim(query));
  const visibleEntries = compact
    ? entries.slice(0, MAX_OVERVIEW_ROUTINES)
    : entries;
  const remainingCount = Math.max(0, entries.length - visibleEntries.length);

  if (compact && visibleEntries.length === 0) {
    return null;
  }
  if (hideWhenEmpty && !isLoading && visibleEntries.length === 0) {
    return null;
  }

  return (
    <section
      aria-label={t(m.automationsSectionTitle)}
      className="flex flex-col gap-1"
      data-testid="live-center-automations-section"
    >
      <div className="flex h-7 items-center justify-between gap-2 px-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-xs font-medium text-muted-foreground">
            {t(m.automationsSectionTitle)}
          </h3>
          {entries.length > 0 ? (
            <span className="text-[11px] tabular-nums text-muted-foreground/80">
              {entries.length}
            </span>
          ) : null}
        </div>
      </div>

      {isLoading && visibleEntries.length === 0 ? (
        <div className="space-y-1.5 px-1.5" role="status">
          <div className="h-7 rounded-md bg-muted/60 motion-safe:animate-pulse" />
          <div className="h-7 w-5/6 rounded-md bg-muted/50 motion-safe:animate-pulse" />
        </div>
      ) : visibleEntries.length === 0 ? (
        <p className="px-2 py-2 text-xs leading-5 text-muted-foreground">
          {t(isFiltered ? m.emptyFilteredTitle : m.automationsEmpty)}
        </p>
      ) : (
        <div className="flex flex-col gap-0.5" role="list">
          {automationActionTargets(
            visibleEntries,
            t(m.untitledAutomation),
            nowMs,
            locale,
          ).map(({ entry, target, needsLabel }) => {
            const { room, roomId, roomName, routine } = entry;
            const scheduled = isScheduled(routine);
            const listener = isListenerRoutine(routine);
            const cadenceKind = scheduled
              ? safeTrim(routine.cadence?.kind)
              : "";
            const isEventListener = cadenceKind === "event_listener";
            const eventRuleChip = isEventListener
              ? (() => {
                  const firstRule = routineEventRules(routine.cadence)[0];
                  return firstRule ? formatEventRuleChip(firstRule) : "";
                })()
              : "";
            const isWait = cadenceKind === "once_wait";
            const isPrWatch = !isEventListener && Boolean(routine.watch_pr);
            const listenerApp = listener
              ? connectedAppDisplayName(routine.listener?.app)
              : "";
            const instructionLine =
              safeTrim(routine.instruction).split("\n")[0]?.trim() ?? "";
            const title =
              safeTrim(routine.name) ||
              (listener ? listenerApp : instructionLine) ||
              t(m.untitledAutomation);
            const toggleLabel = t(
              routine.enabled ? tm.routinePause : tm.routineResume,
            );
            const nextLabel = !routine.enabled
              ? t(tm.routinePaused)
              : listener || isEventListener
                ? t(tm.routineListenerWatching)
                : isPrWatch
                  ? t(tm.routinePrWatchBadge)
                  : typeof routine.next_run_at === "string" &&
                      routine.next_run_at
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
            const editable = scheduled && isEditableRoutine(routine);
            const isBusy = busyRoutineIds.has(routine.id);
            const isRrule = cadenceKind === "rrule";
            const rruleSummary =
              isRrule && scheduled ? cadenceLabel(routine.cadence, t) : "";
            const externalTarget =
              routine.results_to_mode === "external_channel" ||
              routine.results_to_mode === "linear_issue"
                ? sanitizeExternalTargetDisplay(
                    routine.results_to_target,
                    routine.results_to_mode,
                  )
                : null;
            const subtitleParts = [
              listener && listenerApp
                ? listenerApp
                : eventRuleChip || rruleSummary || "",
              externalTarget ?? "",
              roomName,
            ].filter(Boolean);
            const subtitle = subtitleParts.join(" · ");

            const routineKey = `routine:${routine.id}`;
            const selected = selectedTargetKey === routineKey;
            const routineHasDraft = Boolean(hasDraft?.(routineKey));

            return (
              <div
                className={cn(
                  "group/routine relative flex min-w-0 items-center gap-x-2 gap-y-1.5 rounded-lg px-2 py-1.5 transition-colors [@media(hover:none),(pointer:coarse)]:flex-wrap",
                  selected
                    ? "bg-accent ring-1 ring-inset ring-border-hover"
                    : "hover:bg-accent focus-within:bg-accent",
                )}
                data-popover-selected={selected ? "true" : undefined}
                data-testid={`live-center-routine-${routine.id}`}
                key={routine.id}
                role="listitem"
              >
                <button
                  aria-label={needsLabel ? target : undefined}
                  className={cn(
                    "flex min-w-0 flex-1 items-center gap-2 text-left [@media(hover:none),(pointer:coarse)]:basis-full",
                    "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  )}
                  disabled={!editable && !onSelectRoutine}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      onJumpToRoom(roomId);
                    }
                  }}
                  onClick={(event) => {
                    if (isExplicitJumpClick(event)) {
                      event.preventDefault();
                      onJumpToRoom(roomId);
                      return;
                    }
                    if (onSelectRoutine) {
                      onSelectRoutine(entry);
                      return;
                    }
                    if (editable && scheduled) {
                      setEditingEntry({ room, roomId, routine });
                    }
                  }}
                  title={
                    needsLabel
                      ? target
                      : roomName
                        ? `${title} · ${roomName}`
                        : title
                  }
                  type="button"
                >
                  <span className="flex size-4 shrink-0 items-center justify-center text-app-muted">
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
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <p
                        className={cn(
                          "min-w-0 flex-1 truncate text-[13px] leading-5",
                          routine.enabled
                            ? "text-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {title}
                      </p>
                      {routineHasDraft ? (
                        <span
                          className="inline-flex shrink-0 items-center rounded-full border border-border/80 bg-app-surface-soft px-1.5 py-px text-[10px] leading-3.5 font-medium text-foreground/80"
                          data-testid="live-center-row-draft"
                        >
                          {t(pm.draftBadge)}
                        </span>
                      ) : null}
                    </div>
                    <p className="truncate text-[11px] leading-4 text-muted-foreground">
                      {subtitle}
                    </p>
                  </div>
                  {nextLabel ? (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground group-hover/routine:invisible group-focus-within/routine:invisible [@media(hover:none),(pointer:coarse)]:visible!">
                      {nextLabel}
                    </span>
                  ) : null}
                </button>

                <span
                  className={cn(
                    "pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center rounded-r-lg pr-1.5 opacity-0 transition-opacity duration-150 motion-reduce:transition-none",
                    LIVE_CENTER_HOVER_ACTION_FADE,
                    "group-hover/routine:pointer-events-auto group-hover/routine:opacity-100",
                    "group-focus-within/routine:pointer-events-auto group-focus-within/routine:opacity-100",
                    LIVE_CENTER_TOUCH_ACTION_CLUSTER,
                  )}
                  data-testid={`live-center-routine-actions-${routine.id}`}
                >
                  <span className={LIVE_CENTER_HOVER_ACTION_TRAY}>
                    {scheduled && routine.enabled && runtime ? (
                      <button
                        aria-label={t(lm.rowAction, {
                          action: t(tm.routineRunNow),
                          target,
                        })}
                        className={LIVE_CENTER_HOVER_ICON_BTN}
                        disabled={isBusy}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleRunRoutineNow(entry);
                        }}
                        title={t(tm.routineRunNow)}
                        type="button"
                      >
                        <Icon icon={PlayIcon} size={11} />
                      </button>
                    ) : null}
                    {runtime ? (
                      <button
                        aria-label={t(lm.rowAction, {
                          action: toggleLabel,
                          target,
                        })}
                        className={LIVE_CENTER_HOVER_ICON_BTN}
                        disabled={isBusy}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleToggleRoutine(entry);
                        }}
                        title={toggleLabel}
                        type="button"
                      >
                        <Icon
                          icon={routine.enabled ? PauseIcon : PlayIcon}
                          size={11}
                        />
                      </button>
                    ) : null}
                    <button
                      aria-label={t(lm.rowAction, {
                        action: t(m.openInRoom),
                        target,
                      })}
                      className={LIVE_CENTER_HOVER_ICON_BTN}
                      onClick={(event) => {
                        event.stopPropagation();
                        onJumpToRoom(roomId);
                      }}
                      title={t(m.openRoomAria, { name: roomName })}
                      type="button"
                    >
                      <Icon icon={ArrowUpRight01Icon} size={12} />
                    </button>
                  </span>
                </span>
              </div>
            );
          })}
          {remainingCount > 0 && onViewAll ? (
            <button
              className="flex h-7 w-full items-center justify-between gap-2 rounded-md pr-2 pl-7 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-testid="live-center-automations-view-all"
              onClick={onViewAll}
              type="button"
            >
              <span className="truncate">
                {t(m.viewMoreItems, { count: remainingCount })}
              </span>
              <Icon className="shrink-0" icon={ArrowRight01Icon} size={12} />
            </button>
          ) : null}
        </div>
      )}

      {editingEntry && runtime ? (
        <RoutineDialog
          agentScoped={editingEntry.room?.kind === "direct"}
          client={runtime.client}
          key={`${editingEntry.roomId}:${editingEntry.routine.id}`}
          mentionActorId={
            editingEntry.room?.direct_peer?.kind === "agent"
              ? editingEntry.room.direct_peer.id
              : undefined
          }
          mentionOptions={[]}
          onClose={() => setEditingEntry(null)}
          onSaved={async () => {
            await invalidateRoutineQueries(
              queryClient,
              tenantId,
              editingEntry.roomId,
            );
            setEditingEntry(null);
          }}
          roomId={editingEntry.roomId}
          routine={editingEntry.routine}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}
