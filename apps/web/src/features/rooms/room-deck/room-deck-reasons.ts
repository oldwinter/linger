import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubRoomListItem,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { isRoomArchivedOrInactiveDirectPeer } from "../action-center/action-center-summary";
import { agentAvatarAppearance } from "../members/agent-avatar";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { roomDeckMessages as dm } from "./room-deck.messages";

const TOWN_NATURE_SWATCHES = [
  "#D95B31", // Sun
  "#4E9BA2", // Rain
  "#509578", // Lake
  "#698CC7", // Bluebell
  "#A17CB9", // Lavender
  "#B88022", // Acorn
  "#5E9662", // Grass
  "#DF5583", // Bubblegum
  "#839127", // Lichen
  "#A08E00", // Butter
  "#B07F77", // Fawn
] as const;

export const DAY_MS = 86_400_000;
export const REVISIT_QUIET_DAYS = 7;
export const REVISIT_MIN_SEQ = 5;

/** Threads, archived/inactive direct-peer rooms, and left rooms stay out of Room Deck queues. */
export function isRoomDeckEligibleRoom(
  room: TeamHubRoomListItem | null | undefined,
): room is TeamHubRoomListItem {
  return Boolean(
    room?.id &&
    room.kind !== "thread" &&
    !isRoomArchivedOrInactiveDirectPeer(room) &&
    room.participation !== "left",
  );
}

export type TimeOfDayBand = "morning" | "afternoon" | "evening" | "lateNight";

export function timeOfDayBand(now: Date = new Date()): TimeOfDayBand {
  const hour = now.getHours();
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 23) return "evening";
  return "lateNight";
}

export function timeOfDayGreeting(
  t: Translate,
  now: Date = new Date(),
): string {
  const band = timeOfDayBand(now);
  switch (band) {
    case "morning":
      return t(dm.greetingMorning);
    case "afternoon":
      return t(dm.greetingAfternoon);
    case "evening":
      return t(dm.greetingEvening);
    case "lateNight":
      return t(dm.greetingLateNight);
  }
}

export function deterministicSwatchForSeed(seed: string): string {
  const safeSeed = typeof seed === "string" ? seed : "";
  let hash = 0;
  for (const ch of safeSeed) {
    hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  }
  return TOWN_NATURE_SWATCHES[hash % TOWN_NATURE_SWATCHES.length]!;
}

/** Deterministic Town Nature tint hex used strictly as a soft ambient wash. */
export function roomNatureTint(
  room: Pick<TeamHubRoomListItem, "id" | "direct_peer">,
  agent?: TeamHubTenantAgent,
): string {
  if (agent?.avatar_key && agent.actor?.id) {
    return agentAvatarAppearance(agent.avatar_key, agent.actor.id).color;
  }
  return deterministicSwatchForSeed(room.direct_peer?.id ?? room.id);
}

export function roomLastActivityMs(room: TeamHubRoomListItem): number {
  const raw =
    room.latest_message?.created_at ?? room.updated_at ?? room.created_at;
  if (typeof raw !== "string" || raw.length === 0) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function roomActivityAgeDays(
  room: TeamHubRoomListItem,
  nowMs = Date.now(),
): number {
  const last = roomLastActivityMs(room);
  if (!last || nowMs <= last) return 0;
  return Math.floor((nowMs - last) / DAY_MS);
}

export interface RoomDeckContextData {
  readonly runningRoomIds: ReadonlySet<string>;
  readonly failedRoomsByRoomId: ReadonlyMap<string, TenantFailedRoomRun>;
  readonly runningTasksByRoom: ReadonlyMap<
    string,
    readonly TenantRunningTask[]
  >;
  readonly agentByActorId: ReadonlyMap<string, TeamHubTenantAgent>;
  readonly availabilityByActorId: ReadonlyMap<
    string,
    TeamHubTenantAgentAvailabilitySnapshot
  >;
}

export type RoomPulseTone =
  | "warning"
  | "success"
  | "danger"
  | "info"
  | "neutral";

export interface RoomPulseBadge {
  readonly kind:
    | "waiting_approval"
    | "working"
    | "failed"
    | "online"
    | "unread"
    | "quiet";
  readonly label: string;
  readonly tone: RoomPulseTone;
}

export function resolveRoomPulse(
  room: TeamHubRoomListItem,
  context: RoomDeckContextData,
  t: Translate,
): RoomPulseBadge {
  const tasks = context.runningTasksByRoom.get(room.id) ?? [];
  if (tasks.some((task) => task.status === "waiting_for_approval")) {
    return {
      kind: "waiting_approval",
      label: t(dm.badgeWaitingApproval),
      tone: "warning",
    };
  }
  if (context.runningRoomIds.has(room.id) || tasks.length > 0) {
    return { kind: "working", label: t(dm.badgeWorking), tone: "success" };
  }
  if (context.failedRoomsByRoomId.has(room.id)) {
    return { kind: "failed", label: t(dm.badgeFailed), tone: "danger" };
  }
  if (room.unread_mention_count > 0) {
    return {
      kind: "unread",
      label: t(dm.badgeMentions, { count: room.unread_mention_count }),
      tone: "info",
    };
  }
  if (room.unread_message_count > 0) {
    return {
      kind: "unread",
      label: t(dm.badgeUnread, { count: room.unread_message_count }),
      tone: "info",
    };
  }
  if (room.kind === "direct" && room.direct_peer?.kind === "agent") {
    const snapshot = context.availabilityByActorId.get(room.direct_peer.id);
    if (snapshot?.availability?.status === "online") {
      return { kind: "online", label: t(dm.badgeOnline), tone: "success" };
    }
  }
  return { kind: "quiet", label: t(dm.badgeQuiet), tone: "neutral" };
}

export function resolveSurpriseReason(
  room: TeamHubRoomListItem,
  context: RoomDeckContextData,
  t: Translate,
  nowMs = Date.now(),
): string {
  const tasks = context.runningTasksByRoom.get(room.id) ?? [];
  if (tasks.some((task) => task.status === "waiting_for_approval")) {
    return t(dm.reasonWaitingApproval);
  }
  if (room.unread_mention_count > 0) {
    return t(dm.reasonMentions, { count: room.unread_mention_count });
  }
  if (context.runningRoomIds.has(room.id) || tasks.length > 0) {
    return t(dm.reasonWorking);
  }
  if (context.failedRoomsByRoomId.has(room.id)) {
    return t(dm.reasonFailed);
  }
  if (room.unread_message_count > 0) {
    return t(dm.reasonUnread, { count: room.unread_message_count });
  }
  const ageDays = roomActivityAgeDays(room, nowMs);
  if (
    ageDays >= REVISIT_QUIET_DAYS &&
    room.latest_room_seq >= REVISIT_MIN_SEQ
  ) {
    return t(dm.reasonRevisit, {
      count: ageDays,
      messages: room.latest_room_seq,
    });
  }
  if (room.kind === "direct" && room.direct_peer?.kind === "agent") {
    const snapshot = context.availabilityByActorId.get(room.direct_peer.id);
    if (snapshot?.availability?.status === "online") {
      return t(dm.reasonAwakeAgent);
    }
  }
  if (room.pinned_at) {
    return t(dm.reasonPinned);
  }
  if (ageDays === 0 && room.latest_message) {
    return t(dm.reasonActiveToday);
  }
  if (room.latest_room_seq <= 1) {
    return t(dm.reasonFreshRoom);
  }
  return t(dm.reasonSerendipity, { count: room.latest_room_seq });
}

export function cleanRoomMessagePreview(
  raw: string | null | undefined,
  maxChars = 300,
): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const cleaned = markdownPlainText(raw).replace(/\s+/gu, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastBreak = Math.max(
    sliced.lastIndexOf(" "),
    sliced.lastIndexOf("\u3002"),
    sliced.lastIndexOf("\uff0c"),
    sliced.lastIndexOf("."),
  );
  const cut = lastBreak > maxChars * 0.65 ? sliced.slice(0, lastBreak) : sliced;
  return `${cut.trimEnd()}…`;
}

export function isLocalRuntimeAgent(
  agent: TeamHubTenantAgent | undefined,
  availability: TeamHubTenantAgentAvailabilitySnapshot | undefined,
): boolean {
  return (
    agent?.runtime?.placement?.type === "local" ||
    Boolean(availability?.local_runtime_status)
  );
}
