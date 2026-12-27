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
import {
  actorDisplayName,
  agentDisplayName,
} from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { sourceTranslation, type Translate } from "@/i18n/language";

import { automationsA11yLabelsMessages as a11y } from "./automations-a11y-labels.messages";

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

type RoomDisambiguationKind = "channel" | "direct" | "room";

function roomDisambiguationKind(
  room: TeamHubRoomListItem | undefined,
): RoomDisambiguationKind {
  if (safeTrim(room?.channel)) return "channel";
  if (room?.kind === "direct") return "direct";
  return "room";
}

function roomDisambiguationKindLabel(
  kind: RoomDisambiguationKind,
  t: Translate,
): string {
  switch (kind) {
    case "channel":
      return t(a11y.targetKindChannel);
    case "direct":
      return t(a11y.targetKindDirect);
    case "room":
      return t(a11y.targetKindRoom);
  }
}

function normalizeDisplayLabel(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function compareStableId(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Resolve names before filtering, across both the list and all selectable
 * creation targets. A Room can be picked before it has its first routine.
 */
export function buildRoutineRoomLabels(
  routines: readonly TeamHubRoutine[],
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>,
  t: Translate = sourceTranslation.t,
  creationRooms: readonly TeamHubRoomListItem[] = [],
): ReadonlyMap<string, string> {
  const uniqueRoomIds = new Set(creationRooms.map((room) => room.id));
  for (const routine of routines) {
    uniqueRoomIds.add(
      typeof routine.room_id === "string" ? routine.room_id : "",
    );
  }

  const byBaseKey = new Map<
    string,
    Array<{
      readonly roomId: string;
      readonly kind: RoomDisambiguationKind;
      readonly baseLabel: string;
    }>
  >();

  for (const roomId of uniqueRoomIds) {
    const room = roomsById.get(roomId);
    const baseLabel = normalizeDisplayLabel(roomLabelFor(room, roomId, t));
    const key = baseLabel.toLowerCase();
    const bucket = byBaseKey.get(key) ?? [];
    bucket.push({
      roomId,
      kind: roomDisambiguationKind(room),
      baseLabel,
    });
    byBaseKey.set(key, bucket);
  }

  // Pass 1: distinguish colliding targets of different kinds (for example,
  // a WeChat channel vs a plain Room named WeChat / localized equivalent).
  const byCandidateKey = new Map<
    string,
    Array<{ readonly roomId: string; readonly candidate: string }>
  >();

  for (const [baseKey, items] of byBaseKey) {
    if (!baseKey) {
      const group = byCandidateKey.get("") ?? [];
      for (const item of items) {
        group.push({ roomId: item.roomId, candidate: "" });
      }
      byCandidateKey.set("", group);
      continue;
    }

    const distinctKinds = new Set(items.map((item) => item.kind));
    const useKind = items.length > 1 && distinctKinds.size > 1;
    for (const item of items) {
      const candidate = useKind
        ? t(a11y.targetWithKind, {
            name: item.baseLabel,
            kind: roomDisambiguationKindLabel(item.kind, t),
          })
        : item.baseLabel;
      const candidateKey = candidate.toLowerCase();
      const group = byCandidateKey.get(candidateKey) ?? [];
      group.push({ roomId: item.roomId, candidate });
      byCandidateKey.set(candidateKey, group);
    }
  }

  // Pass 2: assign deterministic numbered suffixes to remaining ties (such as
  // two default "New Agent" direct chats or two same-named plain Rooms),
  // skipping any label already taken by another target.
  const labels = new Map<string, string>();
  const takenLower = new Set<string>();
  for (const [candidateKey, group] of byCandidateKey) {
    if (candidateKey && group.length === 1) {
      labels.set(group[0]!.roomId, group[0]!.candidate);
      takenLower.add(candidateKey);
    }
  }

  for (const [candidateKey, group] of byCandidateKey) {
    if (!candidateKey) {
      for (const item of group) {
        labels.set(item.roomId, "");
      }
      continue;
    }
    if (group.length === 1) continue;
    let index = 0;
    const sorted = [...group].sort((a, b) =>
      compareStableId(a.roomId, b.roomId),
    );
    for (const item of sorted) {
      let label: string;
      let lower: string;
      do {
        index += 1;
        label = t(a11y.targetNumbered, {
          name: item.candidate,
          number: index,
        });
        lower = label.toLowerCase();
      } while (takenLower.has(lower) || byCandidateKey.has(lower));
      takenLower.add(lower);
      labels.set(item.roomId, label);
    }
  }

  return labels;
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
  extraDisplayTerms?: readonly (string | null | undefined)[],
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
    ...(extraDisplayTerms ?? []),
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
  roomDisplayNamesById,
  roomFilter,
  roomsById,
  routines,
  searchQuery,
  statusFilter,
  t,
}: {
  agentsByActorId: ReadonlyMap<string, TeamHubTenantAgent>;
  nowMs: number;
  quotaTasks?: ReturnType<typeof quotaWaitTasks>;
  roomDisplayNamesById?: ReadonlyMap<string, string>;
  roomFilter: string;
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  routines: readonly TeamHubRoutine[];
  searchQuery: string;
  statusFilter: RoutineFilterStatus;
  t?: Translate;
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
    const localizedRoomName = t
      ? roomLabelFor(context.room, context.roomId, t)
      : undefined;
    const disambiguatedRoomName = roomDisplayNamesById?.get(context.roomId);
    const localizedWakeTargetName =
      t && context.wakeTargetName
        ? agentDisplayName(context.wakeTargetName, t)
        : undefined;
    return matchesSearchQuery(
      routine,
      context,
      normalizedQuery,
      quotaTasks?.get(routine.id)?.shortId,
      [localizedRoomName, disambiguatedRoomName, localizedWakeTargetName],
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
  roomDisplayNamesById?: ReadonlyMap<string, string>,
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
      roomName: roomDisplayNamesById?.get(roomId) ?? roomLabelFor(room, roomId),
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

export type RoutineTargetIneligibleReason =
  | "room_archived"
  | "agent_archived"
  | "agent_inactive"
  | "left_room"
  | "thread_room";

export interface ClassifiedCreationTargetRoom {
  readonly room: TeamHubRoomListItem;
  readonly eligible: boolean;
  readonly reason?: RoutineTargetIneligibleReason;
}

export interface IneligibleCreationTargetRoom {
  readonly room: TeamHubRoomListItem;
  readonly reason: RoutineTargetIneligibleReason;
}

/**
 * Classifies a Room for Automation creation strictly 1:1 with backend rules.
 * Active group rooms remain eligible; only thread rooms, departed rooms,
 * archived rooms, archived assistants, and disabled assistants are ineligible.
 */
export function classifyCreationTargetRoom(
  room: TeamHubRoomListItem,
): ClassifiedCreationTargetRoom {
  if (room.kind === "thread") {
    return { room, eligible: false, reason: "thread_room" };
  }
  if (room.participation === "left") {
    return { room, eligible: false, reason: "left_room" };
  }
  if (room.archived_at) {
    return { room, eligible: false, reason: "room_archived" };
  }
  if (room.direct_peer_archived) {
    return { room, eligible: false, reason: "agent_archived" };
  }
  if (room.kind === "direct" && room.direct_peer_active === false) {
    return { room, eligible: false, reason: "agent_inactive" };
  }
  return { room, eligible: true };
}

function compareCreationTargetRooms(
  left: TeamHubRoomListItem,
  right: TeamHubRoomListItem,
): number {
  const leftDirect = left.kind === "direct" ? 0 : 1;
  const rightDirect = right.kind === "direct" ? 0 : 1;
  if (leftDirect !== rightDirect) return leftDirect - rightDirect;
  return roomLabelFor(left, left.id ?? "").localeCompare(
    roomLabelFor(right, right.id ?? ""),
  );
}

export function selectableCreationRooms(
  rooms: readonly TeamHubRoomListItem[],
): TeamHubRoomListItem[] {
  return rooms
    .filter((room) => room != null && classifyCreationTargetRoom(room).eligible)
    .sort(compareCreationTargetRooms);
}

export function ineligibleCreationRooms(
  rooms: readonly TeamHubRoomListItem[],
): IneligibleCreationTargetRoom[] {
  const result: IneligibleCreationTargetRoom[] = [];
  for (const room of rooms) {
    if (room == null) continue;
    const classified = classifyCreationTargetRoom(room);
    if (!classified.eligible && classified.reason) {
      result.push({ room, reason: classified.reason });
    }
  }
  return result.sort((left, right) =>
    compareCreationTargetRooms(left.room, right.room),
  );
}

export const QUOTA_GUARD_DETAIL_PREFIX = "Quota guard:";
export const PENDING_APPROVAL_OVERLAP_PREFIX = "Pending approval:";

export interface ParsedQuotaGuardDetail {
  readonly usedPercent?: number;
  readonly thresholdPercent?: number;
  readonly resetsAt?: string;
  readonly isRetry?: boolean;
  readonly unrescheduled?: boolean;
}

export function isQuotaGuardReceipt(
  detail: string | null | undefined,
): boolean {
  return (
    typeof detail === "string" &&
    detail.trimStart().startsWith(QUOTA_GUARD_DETAIL_PREFIX)
  );
}

export function parseQuotaGuardDetail(
  detail: string | null | undefined,
): ParsedQuotaGuardDetail | null {
  if (!isQuotaGuardReceipt(detail) || typeof detail !== "string") {
    return null;
  }
  const usedMatch = /\b(\d{1,3})%/u.exec(detail);
  const thresholdMatch = />=\s*(\d{1,3})%/u.exec(detail);
  const resetMatch =
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))\b/u.exec(
      detail,
    );
  const unrescheduled = detail.includes("skipped without auto-rescheduling");
  const isRetry = !unrescheduled && detail.includes("retry at ");
  const usedPercent = usedMatch
    ? Number.parseInt(usedMatch[1]!, 10)
    : undefined;
  const thresholdPercent = thresholdMatch
    ? Number.parseInt(thresholdMatch[1]!, 10)
    : undefined;
  return {
    ...(usedPercent !== undefined && Number.isFinite(usedPercent)
      ? { usedPercent }
      : {}),
    ...(thresholdPercent !== undefined && Number.isFinite(thresholdPercent)
      ? { thresholdPercent }
      : {}),
    ...(resetMatch?.[1] ? { resetsAt: resetMatch[1] } : {}),
    ...(isRetry ? { isRetry: true } : {}),
    ...(unrescheduled ? { unrescheduled: true } : {}),
  };
}

export function isPendingApprovalOverlapReceipt(
  detail: string | null | undefined,
): boolean {
  return (
    typeof detail === "string" &&
    detail.trimStart().startsWith(PENDING_APPROVAL_OVERLAP_PREFIX)
  );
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
