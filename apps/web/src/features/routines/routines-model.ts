import {
  channelDisplayName,
  normalizeChannelProvider,
} from "@/features/rooms/side-chat/another-me-channels-lingerx/channel-registry";
import {
  isCompletedOneShotRoutine,
  isScheduled,
  routineEventRules,
  sanitizeExternalTargetDisplay,
} from "@/features/rooms/task-sidebar/routine-cadence";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { sourceTranslation, type Translate } from "@/i18n/language";

export type RoutineFilterStatus =
  | "all"
  | "active"
  | "paused"
  | "event_wait"
  | "listener"
  | "done";

export type RoutineViewMode = "grouped" | "upcoming";

export interface RoutineStats {
  readonly total: number;
  readonly active: number;
  readonly paused: number;
  readonly eventWait: number;
  readonly listeners: number;
  readonly watching: number;
  readonly done: number;
}

export interface RoutineRoomContext {
  readonly room?: TeamHubRoomListItem;
  readonly roomId: string;
  readonly roomName: string;
  readonly isDirect: boolean;
  readonly isArchived: boolean;
  readonly wakeTargetName?: string;
}

export interface RoutineGroup {
  readonly roomId: string;
  readonly room?: TeamHubRoomListItem;
  readonly roomName: string;
  readonly isDirect: boolean;
  readonly isArchived: boolean;
  readonly activeCount: number;
  readonly routines: readonly TeamHubRoutine[];
}

function safeTrim(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export function routineDisplayName(
  routine: TeamHubRoutine,
  fallback: string,
): string {
  const name = safeTrim(routine.name);
  if (name) return name;
  const firstLine = safeTrim(routine.instruction).split("\n")[0]?.trim() ?? "";
  return firstLine || fallback;
}

export function isRoutineDone(routine: TeamHubRoutine, nowMs: number): boolean {
  return isCompletedOneShotRoutine(routine, nowMs);
}

export function isEventWaitRoutine(routine: TeamHubRoutine): boolean {
  return isScheduled(routine) && routine.cadence.kind === "once_wait";
}

export function quotaWaitTask(routine: TeamHubRoutine) {
  if (
    routine.cadence?.kind !== "once_wait" ||
    routine.cadence.wait_event_source !== "quota_reset" ||
    routine.watch_pr
  )
    return null;

  const key = safeTrim(routine.cadence.wait_event_key);
  const name = safeTrim(routine.name);
  // Decode only formatQuotaResumeName's wrapper on a system-owned wait.
  // Older records may carry a plain title, or just the task ID.
  const title = name.replace(/^Resume after quota reset:(?: |$)/u, "").trim();
  return {
    key,
    originalName: name,
    shortId: /^(?:workitem|task)_([a-f0-9]+)$/iu.exec(key)?.[1]?.slice(-6),
    title:
      title === key || /^(?:workitem|task)_[a-f0-9]{32}$/iu.test(title)
        ? ""
        : title,
  };
}

// Assign collisions before filtering so switching tabs cannot rename a task.
export function quotaWaitTasks(routines: readonly TeamHubRoutine[]) {
  const tasks = new Map<
    string,
    NonNullable<ReturnType<typeof quotaWaitTask>>
  >();
  const references = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const routine of routines) {
    const task = quotaWaitTask(routine);
    if (!task) continue;
    if (task.shortId && !references.has(task.key)) {
      const count = (counts.get(task.shortId) ?? 0) + 1;
      counts.set(task.shortId, count);
      references.set(
        task.key,
        count === 1 ? task.shortId : `${task.shortId}-${count}`,
      );
    }
    tasks.set(routine.id, { ...task, shortId: references.get(task.key) });
  }
  return tasks;
}

export function isEventListenerRoutine(routine: TeamHubRoutine): boolean {
  return isScheduled(routine) && routine.cadence.kind === "event_listener";
}

export function isListenerRoutine(routine: TeamHubRoutine): boolean {
  return (
    !isScheduled(routine) &&
    routine.listener != null &&
    typeof routine.listener === "object"
  );
}

export function isPausedRoutine(
  routine: TeamHubRoutine,
  nowMs: number,
): boolean {
  return !routine.enabled && !isRoutineDone(routine, nowMs);
}

export function computeRoutineStats(
  routines: readonly TeamHubRoutine[],
  nowMs: number,
): RoutineStats {
  let active = 0;
  let paused = 0;
  let eventWait = 0;
  let listeners = 0;
  let watching = 0;
  let done = 0;

  for (const routine of routines) {
    if (routine.enabled) {
      active += 1;
    } else if (isRoutineDone(routine, nowMs)) {
      done += 1;
    } else {
      paused += 1;
    }
    const isWait = isEventWaitRoutine(routine);
    const isListener =
      isListenerRoutine(routine) || isEventListenerRoutine(routine);
    if (isWait) {
      eventWait += 1;
    }
    if (isListener) {
      listeners += 1;
    }
    if (routine.enabled && (isWait || isListener)) {
      watching += 1;
    }
  }

  return {
    total: routines.length,
    active,
    paused,
    eventWait,
    listeners,
    watching,
    done,
  };
}

export function roomLabelFor(
  room: TeamHubRoomListItem | undefined,
  fallbackId: string,
  t?: Translate,
): string {
  const safeFallback = safeTrim(fallbackId);
  if (!room) return safeFallback;
  if (room.kind === "direct") {
    const peer = room.direct_peer;
    const peerName = safeTrim(
      t ? actorDisplayName(peer, t) : peer?.display_name,
    );
    if (peerName) return peerName;
  }
  const name = safeTrim(room.name);
  if (t && room.channel) {
    const provider = normalizeChannelProvider(room.channel);
    // Only translate default Room names. TeamHub creates Feishu Rooms with both brands.
    if (
      provider &&
      (!name ||
        name === channelDisplayName(provider, sourceTranslation.t) ||
        (provider === "feishu" && name === "Feishu / Lark"))
    ) {
      return channelDisplayName(provider, t);
    }
  }
  return name || safeFallback;
}

export function isRoutineTargetArchived(
  room: TeamHubRoomListItem | undefined,
): boolean {
  return Boolean(
    room?.archived_at ||
    room?.direct_peer_archived ||
    (room?.kind === "direct" && room.direct_peer_active === false),
  );
}

export function resolveRoutineRoomContext(
  routine: TeamHubRoutine,
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>,
  agentsByActorId: ReadonlyMap<string, TeamHubTenantAgent>,
): RoutineRoomContext {
  const roomId = typeof routine.room_id === "string" ? routine.room_id : "";
  const room = roomsById.get(roomId);
  const roomName = roomLabelFor(room, roomId);
  const isDirect = room?.kind === "direct";
  const isArchived = isRoutineTargetArchived(room);

  let wakeTargetName: string | undefined;
  if (routine.mention_actor_id) {
    const agentRecord = agentsByActorId.get(routine.mention_actor_id);
    const agentDisplayName = safeTrim(agentRecord?.actor?.display_name);
    if (agentDisplayName) {
      wakeTargetName = agentDisplayName;
    } else if (room?.direct_peer?.id === routine.mention_actor_id) {
      wakeTargetName = safeTrim(room.direct_peer.display_name) || undefined;
    } else {
      const preview = Array.isArray(room?.member_preview)
        ? room.member_preview.find(
            (member) => member?.id === routine.mention_actor_id,
          )
        : undefined;
      wakeTargetName = safeTrim(preview?.display_name) || undefined;
    }
  }

  return {
    room,
    roomId,
    roomName,
    isDirect,
    isArchived,
    wakeTargetName,
  };
}

export function matchesStatusFilter(
  routine: TeamHubRoutine,
  status: RoutineFilterStatus,
  nowMs: number,
): boolean {
  switch (status) {
    case "all":
      return true;
    case "active":
      return routine.enabled;
    case "paused":
      return isPausedRoutine(routine, nowMs);
    case "event_wait":
      return isEventWaitRoutine(routine);
    case "listener":
      return isListenerRoutine(routine) || isEventListenerRoutine(routine);
    case "done":
      return isRoutineDone(routine, nowMs);
  }
}

export function matchesSearchQuery(
  routine: TeamHubRoutine,
  context: RoutineRoomContext,
  normalizedQuery: string,
  quotaShortId?: string,
): boolean {
  if (!normalizedQuery) return true;
  if (quotaShortId) {
    const id = quotaShortId.toLowerCase();
    if (normalizedQuery === `#${id}` || normalizedQuery === id) return true;
  }
  const fields: Array<string | null | undefined> = [
    routine.name,
    routine.instruction,
    context.roomName,
    context.wakeTargetName,
    routine.model_override,
    routine.precheck_command,
    routine.listener?.app,
    routine.cadence?.cron_expression,
    routine.cadence?.rrule,
    routine.cadence?.wait_event_key,
    routine.cadence?.wait_event_source,
    sanitizeExternalTargetDisplay(
      routine.results_to_target,
      routine.results_to_mode,
    ),
    routine.watch_pr?.pr_subject,
  ];
  for (const rule of routineEventRules(routine.cadence)) {
    fields.push(
      rule.source,
      rule.event,
      `${rule.source}.${rule.event}`,
      rule.label,
      rule.project,
    );
    if (Array.isArray(rule.in)) fields.push(...rule.in);
    if (Array.isArray(rule.from)) fields.push(...rule.from);
    if (Array.isArray(rule.except)) fields.push(...rule.except);
  }
  return fields.some(
    (value) =>
      typeof value === "string" &&
      value.toLowerCase().includes(normalizedQuery),
  );
}

export function filterRoutines({
  agentsByActorId,
  nowMs,
  quotaTasks,
  roomFilter,
  roomsById,
  routines,
  searchQuery,
  statusFilter,
}: {
  agentsByActorId: ReadonlyMap<string, TeamHubTenantAgent>;
  nowMs: number;
  quotaTasks?: ReturnType<typeof quotaWaitTasks>;
  roomFilter: string;
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  routines: readonly TeamHubRoutine[];
  searchQuery: string;
  statusFilter: RoutineFilterStatus;
}): TeamHubRoutine[] {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  return routines.filter((routine) => {
    if (roomFilter !== "all" && routine.room_id !== roomFilter) {
      return false;
    }
    if (!matchesStatusFilter(routine, statusFilter, nowMs)) {
      return false;
    }
    const context = resolveRoutineRoomContext(
      routine,
      roomsById,
      agentsByActorId,
    );
    return matchesSearchQuery(
      routine,
      context,
      normalizedQuery,
      quotaTasks?.get(routine.id)?.shortId,
    );
  });
}

function nextRunTimestamp(routine: TeamHubRoutine): number {
  if (!routine.enabled) return Number.POSITIVE_INFINITY;
  const raw = routine.next_run_at ?? routine.cadence?.run_at;
  if (typeof raw !== "string" || !raw) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

function rankRoutineBucket(
  routine: TeamHubRoutine,
  nowMs: number,
  isArchived: boolean,
): number {
  if (isArchived) return 4;
  if (routine.enabled && nextRunTimestamp(routine) < Number.POSITIVE_INFINITY) {
    return 0;
  }
  if (routine.enabled) return 1;
  if (!isRoutineDone(routine, nowMs)) return 2;
  return 3;
}

export function compareUpcomingRoutines(
  left: TeamHubRoutine,
  right: TeamHubRoutine,
  nowMs: number,
  roomsById?: ReadonlyMap<string, TeamHubRoomListItem>,
): number {
  const leftArchived = isRoutineTargetArchived(roomsById?.get(left.room_id));
  const rightArchived = isRoutineTargetArchived(roomsById?.get(right.room_id));
  const leftRank = rankRoutineBucket(left, nowMs, leftArchived);
  const rightRank = rankRoutineBucket(right, nowMs, rightArchived);
  if (leftRank !== rightRank) return leftRank - rightRank;

  if (leftRank === 0) {
    const leftNext = nextRunTimestamp(left);
    const rightNext = nextRunTimestamp(right);
    if (leftNext !== rightNext) return leftNext - rightNext;
  }

  const leftCreated =
    (typeof left.created_at === "string" ? Date.parse(left.created_at) : 0) ||
    0;
  const rightCreated =
    (typeof right.created_at === "string" ? Date.parse(right.created_at) : 0) ||
    0;
  if (leftCreated !== rightCreated) return rightCreated - leftCreated;

  return (left.id ?? "").localeCompare(right.id ?? "");
}

export function groupRoutinesByRoom(
  routines: readonly TeamHubRoutine[],
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>,
  nowMs: number,
): RoutineGroup[] {
  const byRoom = new Map<string, TeamHubRoutine[]>();
  for (const routine of routines) {
    const roomId = typeof routine.room_id === "string" ? routine.room_id : "";
    const bucket = byRoom.get(roomId);
    if (bucket) {
      bucket.push(routine);
    } else {
      byRoom.set(roomId, [routine]);
    }
  }

  const groups: RoutineGroup[] = [];
  for (const [roomId, items] of byRoom) {
    const room = roomsById.get(roomId);
    const sortedItems = [...items].sort((a, b) =>
      compareUpcomingRoutines(a, b, nowMs, roomsById),
    );
    const activeCount = sortedItems.filter((item) => item.enabled).length;
    groups.push({
      roomId,
      room,
      roomName: roomLabelFor(room, roomId),
      isDirect: room?.kind === "direct",
      isArchived: isRoutineTargetArchived(room),
      activeCount,
      routines: sortedItems,
    });
  }

  return groups.sort((left, right) => {
    if (left.isArchived !== right.isArchived) {
      return left.isArchived ? 1 : -1;
    }
    const leftHasActive = left.activeCount > 0;
    const rightHasActive = right.activeCount > 0;
    if (leftHasActive !== rightHasActive) {
      return leftHasActive ? -1 : 1;
    }
    const leftSoonest = Math.min(
      ...left.routines.map((item) => nextRunTimestamp(item)),
    );
    const rightSoonest = Math.min(
      ...right.routines.map((item) => nextRunTimestamp(item)),
    );
    if (leftSoonest !== rightSoonest) {
      return leftSoonest - rightSoonest;
    }
    const byName = left.roomName.localeCompare(right.roomName);
    if (byName !== 0) return byName;
    return left.roomId.localeCompare(right.roomId);
  });
}

export function selectableCreationRooms(
  rooms: readonly TeamHubRoomListItem[],
): TeamHubRoomListItem[] {
  return rooms
    .filter(
      (room) =>
        room != null &&
        !isRoutineTargetArchived(room) &&
        room.kind !== "thread" &&
        room.participation !== "left",
    )
    .sort((left, right) => {
      const leftDirect = left.kind === "direct" ? 0 : 1;
      const rightDirect = right.kind === "direct" ? 0 : 1;
      if (leftDirect !== rightDirect) return leftDirect - rightDirect;
      return roomLabelFor(left, left.id ?? "").localeCompare(
        roomLabelFor(right, right.id ?? ""),
      );
    });
}

export function formatRelativeTimeDelta(
  isoTimestamp: string,
  nowMs: number,
  locale: string,
): string | null {
  if (typeof isoTimestamp !== "string" || !isoTimestamp) return null;
  const targetMs = Date.parse(isoTimestamp);
  if (Number.isNaN(targetMs)) return null;
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  const absSec = Math.abs(diffSec);
  const rtf = new Intl.RelativeTimeFormat(locale, {
    numeric: "auto",
    style: "short",
  });
  if (absSec < 60) {
    return rtf.format(Math.sign(diffSec) * Math.max(1, absSec), "second");
  }
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) {
    return rtf.format(diffMin, "minute");
  }
  const diffHours = Math.round(diffMin / 60);
  if (Math.abs(diffHours) < 24) {
    return rtf.format(diffHours, "hour");
  }
  const diffDays = Math.round(diffHours / 24);
  if (Math.abs(diffDays) < 30) {
    return rtf.format(diffDays, "day");
  }
  return null;
}

export function formatTabularDateTime(
  isoTimestamp: string,
  locale: string,
): string {
  if (typeof isoTimestamp !== "string" || !isoTimestamp) return "";
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function canRunRoutineNow(
  routine: TeamHubRoutine,
  roomArchived: boolean,
): routine is TeamHubScheduledRoutine {
  return !roomArchived && isScheduled(routine);
}
