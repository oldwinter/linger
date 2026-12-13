import {
  AlarmClockIcon,
  ArrowUpRight01Icon,
  Clock01Icon,
  PauseIcon,
  PlayIcon,
} from "@hugeicons/core-free-icons";
import {
  QueryClientContext,
  useMutation,
  useQueries,
  useQueryClient,
} from "@tanstack/react-query";
import { useContext, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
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
  roomRoutinesQueryKey,
  roomRoutinesQueryOptions,
} from "../room-queries";
import { formatCompactFutureTime } from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import {
  isEditableRoutine,
  isScheduled,
  waitEventSourceLabel,
} from "../task-sidebar/routine-cadence";
import { RoutineDialog } from "../task-sidebar/routine-dialog";
import { routinesMessages as rm } from "../task-sidebar/routines.messages";
import { roomDisplayName } from "./action-center-room-avatar";
import { actionCenterMessages as m } from "./action-center.messages";
import {
  LIVE_CENTER_HOVER_ICON_BTN,
  sidebarMessages as tm,
} from "./live-center-ui";

const MAX_ROUTINES_ROOMS = 12;
const MAX_OVERVIEW_ROUTINES = 6;

interface AggregatedRoutineEntry {
  readonly room: TeamHubRoomListItem;
  readonly roomName: string;
  readonly routine: TeamHubScheduledRoutine;
}

/**
 * Cross-agent Automations & Waits section for the Live Center sidebar.
 * Aggregates scheduled Routines and one-shot Waits across active non-archived
 * Rooms without duplicating state, supporting inline pause/resume, run-now,
 * editing, and explicit room jump.
 */
export interface LiveCenterAutomationsSectionProps {
  agentActorId: string | null;
  compact?: boolean;
  nowMs: number;
  onJumpToRoom: (roomId: string) => void;
  query: string;
  rooms: readonly TeamHubRoomListItem[];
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

function parseRoomRecency(room: TeamHubRoomListItem): number {
  const raw = room.latest_message?.created_at ?? room.updated_at;
  if (typeof raw !== "string" || !raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function LiveCenterAutomationsSectionConnected({
  agentActorId,
  compact = false,
  nowMs,
  onJumpToRoom,
  query,
  rooms,
  tenantId,
}: LiveCenterAutomationsSectionProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const [editingEntry, setEditingEntry] =
    useState<AggregatedRoutineEntry | null>(null);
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

  const targetRooms = useMemo(() => {
    const safeRooms = Array.isArray(rooms)
      ? rooms.filter((room): room is TeamHubRoomListItem => Boolean(room?.id))
      : [];
    const eligible = safeRooms.filter((room) => {
      if (
        room.archived_at ||
        room.direct_peer_archived ||
        (room.kind === "direct" && room.direct_peer_active === false) ||
        room.kind === "thread"
      ) {
        return false;
      }
      if (agentActorId) {
        return room.kind === "direct" && room.direct_peer?.id === agentActorId;
      }
      return true;
    });
    return eligible
      .slice()
      .sort((left, right) => parseRoomRecency(right) - parseRoomRecency(left))
      .slice(0, MAX_ROUTINES_ROOMS);
  }, [agentActorId, rooms]);

  const routineQueries = useQueries({
    queries: targetRooms.map((room) => ({
      ...(canFetch && runtime
        ? roomRoutinesQueryOptions(runtime.client, tenantId, room.id)
        : {
            queryFn: async () => ({
              items: [] as TeamHubRoutine[],
              page: { has_more: false },
            }),
            queryKey: roomRoutinesQueryKey(tenantId, room.id),
          }),
      enabled: canFetch,
      retry: false,
      staleTime: 30_000,
    })),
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
      void invalidateRoutineQueries(queryClient, tenantId, entry.room.id);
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
      await invalidateRoutineQueries(queryClient, tenantId, entry.room.id);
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
      void invalidateRoutineQueries(queryClient, tenantId, entry.room.id);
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
      await invalidateRoutineQueries(queryClient, tenantId, entry.room.id);
    },
  });

  const handleToggleRoutine = (entry: AggregatedRoutineEntry) => {
    if (!runtime || !acquireBusyRoutine(entry.routine.id)) return;
    toggleRoutine.mutate(entry);
  };

  const handleRunRoutineNow = (entry: AggregatedRoutineEntry) => {
    if (!runtime || !acquireBusyRoutine(entry.routine.id)) return;
    runRoutineNow.mutate(entry);
  };

  const entries = useMemo(() => {
    const q = safeTrim(query).toLowerCase();
    const collected: AggregatedRoutineEntry[] = [];
    for (let index = 0; index < targetRooms.length; index += 1) {
      const room = targetRooms[index]!;
      const rawItems = routineQueries[index]?.data?.items;
      const items = Array.isArray(rawItems) ? rawItems : [];
      const rawRoomName = roomDisplayName(room);
      const roomName = typeof rawRoomName === "string" ? rawRoomName : "";
      for (const routine of items) {
        if (!routine || typeof routine !== "object" || !routine.id) continue;
        if (!isScheduled(routine)) continue;
        const cadenceKind = safeTrim(routine.cadence?.kind);
        if (
          !routine.enabled &&
          (cadenceKind === "once" || cadenceKind === "once_wait")
        ) {
          const at = Date.parse(
            typeof routine.cadence.run_at === "string"
              ? routine.cadence.run_at
              : "",
          );
          if (!Number.isNaN(at) && at <= nowMs) continue;
        }
        if (
          agentActorId &&
          routine.created_by_actor_id !== agentActorId &&
          routine.mention_actor_id !== agentActorId &&
          !(room.kind === "direct" && room.direct_peer?.id === agentActorId)
        ) {
          continue;
        }
        if (q) {
          const hay = [
            safeTrim(routine.name),
            safeTrim(routine.instruction),
            roomName,
            safeTrim(routine.cadence?.wait_event_source),
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) continue;
        }
        collected.push({ room, roomName, routine });
      }
    }
    return collected.sort((left, right) => {
      if (left.routine.enabled !== right.routine.enabled) {
        return left.routine.enabled ? -1 : 1;
      }
      const leftNext = parseTimestampOrInfinity(left.routine.next_run_at);
      const rightNext = parseTimestampOrInfinity(right.routine.next_run_at);
      return leftNext - rightNext;
    });
  }, [agentActorId, nowMs, query, routineQueries, targetRooms]);

  const isLoading = routineQueries.some(
    (result) => result.isLoading && !result.data,
  );
  const visibleEntries = compact
    ? entries.slice(0, MAX_OVERVIEW_ROUTINES)
    : entries;

  if (compact && visibleEntries.length === 0) {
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
          {t(m.automationsEmpty)}
        </p>
      ) : (
        <div className="flex flex-col gap-0.5" role="list">
          {visibleEntries.map((entry) => {
            const { room, roomName, routine } = entry;
            const cadenceKind = safeTrim(routine.cadence?.kind);
            const isWait = cadenceKind === "once_wait";
            const instructionLine =
              safeTrim(routine.instruction).split("\n")[0]?.trim() ?? "";
            const title =
              safeTrim(routine.name) ||
              instructionLine ||
              t(m.untitledAutomation);
            const nextLabel = !routine.enabled
              ? t(tm.routinePaused)
              : typeof routine.next_run_at === "string" && routine.next_run_at
                ? formatCompactFutureTime(routine.next_run_at, nowMs, locale)
                : isWait && routine.cadence?.wait_event_source
                  ? waitEventSourceLabel(routine.cadence.wait_event_source, t)
                  : "";
            const editable = isEditableRoutine(routine);
            const isBusy = busyRoutineIds.has(routine.id);

            return (
              <div
                className="group/routine relative flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-accent/70 has-[:focus-visible]:bg-accent/70"
                data-testid={`live-center-routine-${routine.id}`}
                key={routine.id}
                role="listitem"
              >
                <button
                  className={cn(
                    "flex min-w-0 flex-1 items-center gap-2 text-left",
                    "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  )}
                  disabled={!editable}
                  onClick={() => {
                    if (editable) setEditingEntry(entry);
                  }}
                  title={roomName ? `${title} · ${roomName}` : title}
                  type="button"
                >
                  <span className="flex size-4 shrink-0 items-center justify-center text-app-muted">
                    <Icon
                      icon={isWait ? AlarmClockIcon : Clock01Icon}
                      size={13}
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className={cn(
                        "truncate text-[13px] leading-5",
                        routine.enabled
                          ? "text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      {title}
                    </p>
                    <p className="truncate text-[11px] leading-4 text-muted-foreground">
                      {roomName}
                    </p>
                  </div>
                  {nextLabel ? (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground group-hover/routine:invisible group-focus-within/routine:invisible">
                      {nextLabel}
                    </span>
                  ) : null}
                </button>

                <span className="pointer-events-none absolute right-1.5 flex items-center gap-0.5 bg-[linear-gradient(to_right,transparent,var(--app-hover)_14px)] pl-4 opacity-0 transition-opacity group-hover/routine:pointer-events-auto group-hover/routine:opacity-100 group-focus-within/routine:pointer-events-auto group-focus-within/routine:opacity-100">
                  {routine.enabled && runtime ? (
                    <button
                      aria-label={t(tm.routineRunNow)}
                      className={LIVE_CENTER_HOVER_ICON_BTN}
                      disabled={isBusy}
                      onClick={() => handleRunRoutineNow(entry)}
                      title={t(tm.routineRunNow)}
                      type="button"
                    >
                      <Icon icon={PlayIcon} size={11} />
                    </button>
                  ) : null}
                  {runtime ? (
                    <button
                      aria-label={t(
                        routine.enabled ? tm.routinePause : tm.routineResume,
                      )}
                      className={LIVE_CENTER_HOVER_ICON_BTN}
                      disabled={isBusy}
                      onClick={() => handleToggleRoutine(entry)}
                      title={t(
                        routine.enabled ? tm.routinePause : tm.routineResume,
                      )}
                      type="button"
                    >
                      <Icon
                        icon={routine.enabled ? PauseIcon : PlayIcon}
                        size={11}
                      />
                    </button>
                  ) : null}
                  <button
                    aria-label={t(m.openRoomAria, { name: roomName })}
                    className={LIVE_CENTER_HOVER_ICON_BTN}
                    onClick={() => onJumpToRoom(room.id)}
                    title={t(m.openRoomAria, { name: roomName })}
                    type="button"
                  >
                    <Icon icon={ArrowUpRight01Icon} size={12} />
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}

      {editingEntry && runtime ? (
        <RoutineDialog
          agentScoped={editingEntry.room.kind === "direct"}
          client={runtime.client}
          mentionActorId={
            editingEntry.room.direct_peer?.kind === "agent"
              ? editingEntry.room.direct_peer.id
              : undefined
          }
          mentionOptions={[]}
          onClose={() => setEditingEntry(null)}
          onSaved={async () => {
            await invalidateRoutineQueries(
              queryClient,
              tenantId,
              editingEntry.room.id,
            );
            setEditingEntry(null);
          }}
          roomId={editingEntry.room.id}
          routine={editingEntry.routine}
        />
      ) : null}
    </section>
  );
}
