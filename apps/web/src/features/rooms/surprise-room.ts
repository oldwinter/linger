import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { dayKey } from "@/lib/date-format";

import { isRoomArchivedOrInactiveDirectPeer } from "./action-center/action-center-summary";
import {
  REVISIT_MIN_SEQ,
  REVISIT_QUIET_DAYS,
  roomActivityAgeDays,
} from "./room-deck/room-deck-reasons";

export type SurpriseMode = "all" | "active" | "revisit" | "agents" | "pinned";

export interface SurpriseFilterOptions {
  readonly anotherMeRoomId?: string;
  readonly excludeAnotherMe?: boolean;
  readonly excludeChannels?: boolean;
  readonly failedRoomIds?: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly onlineAgentIds?: ReadonlySet<string>;
  readonly runningRoomIds?: ReadonlySet<string>;
  readonly skippedIds?: ReadonlySet<string>;
  readonly snoozedIds?: ReadonlySet<string>;
}

export function surprisePath(tenantId: string) {
  return `/t/${encodeURIComponent(tenantId)}/surprise`;
}

export function surpriseRoomTitle(room: TeamHubRoomListItem) {
  return room.direct_peer?.display_name ?? room.name;
}

/** Threads, archived/inactive direct-peer rooms, and left rooms are not places the spin should land. */
export function roomsToSpin(rooms: readonly TeamHubRoomListItem[]) {
  return rooms
    .filter(
      (room) =>
        room.kind !== "thread" &&
        !isRoomArchivedOrInactiveDirectPeer(room) &&
        room.participation !== "left",
    )
    .slice()
    .sort((left, right) =>
      surpriseRoomTitle(left).localeCompare(surpriseRoomTitle(right)),
    );
}

export function chooseSurprise(
  rooms: readonly TeamHubRoomListItem[],
  random: () => number,
) {
  const list = roomsToSpin(rooms);
  if (list.length === 0) return;
  const index = Math.min(
    list.length - 1,
    Math.max(0, Math.floor(random() * list.length)),
  );
  return list[index];
}

/** Applies user-level exclusions (snoozed, skipped today, optional channels / Another Me). */
export function baseSurprisePool(
  rooms: readonly TeamHubRoomListItem[],
  options: SurpriseFilterOptions = {},
): TeamHubRoomListItem[] {
  const {
    anotherMeRoomId,
    excludeAnotherMe = false,
    excludeChannels = false,
    skippedIds,
    snoozedIds,
  } = options;
  return roomsToSpin(rooms).filter((room) => {
    if (snoozedIds?.has(room.id)) return false;
    if (skippedIds?.has(room.id)) return false;
    if (excludeChannels && room.channel) return false;
    if (excludeAnotherMe && anotherMeRoomId && room.id === anotherMeRoomId) {
      return false;
    }
    return true;
  });
}

export function filterSurpriseRoomsByMode(
  pool: readonly TeamHubRoomListItem[],
  mode: SurpriseMode,
  options: SurpriseFilterOptions = {},
): TeamHubRoomListItem[] {
  const nowMs = options.nowMs ?? Date.now();
  const runningRoomIds = options.runningRoomIds;
  const failedRoomIds = options.failedRoomIds;

  switch (mode) {
    case "all":
      return [...pool];
    case "active":
      return pool.filter((room) => {
        if (room.unread_message_count > 0 || room.unread_mention_count > 0) {
          return true;
        }
        if (runningRoomIds?.has(room.id) || failedRoomIds?.has(room.id)) {
          return true;
        }
        return (
          Boolean(room.latest_message) && roomActivityAgeDays(room, nowMs) < 1
        );
      });
    case "revisit":
      return pool.filter(
        (room) =>
          room.latest_room_seq >= REVISIT_MIN_SEQ &&
          roomActivityAgeDays(room, nowMs) >= REVISIT_QUIET_DAYS,
      );
    case "agents":
      return pool.filter(
        (room) => room.kind === "direct" && room.direct_peer?.kind === "agent",
      );
    case "pinned":
      return pool.filter((room) => Boolean(room.pinned_at));
  }
}

export function countSurpriseModes(
  pool: readonly TeamHubRoomListItem[],
  options: SurpriseFilterOptions = {},
): Record<SurpriseMode, number> {
  return {
    active: filterSurpriseRoomsByMode(pool, "active", options).length,
    agents: filterSurpriseRoomsByMode(pool, "agents", options).length,
    all: pool.length,
    pinned: filterSurpriseRoomsByMode(pool, "pinned", options).length,
    revisit: filterSurpriseRoomsByMode(pool, "revisit", options).length,
  };
}

function candidateWeight(
  room: TeamHubRoomListItem,
  mode: SurpriseMode,
  options: SurpriseFilterOptions,
): number {
  const nowMs = options.nowMs ?? Date.now();
  if (mode === "agents") {
    const peerId = room.direct_peer?.id;
    return peerId && options.onlineAgentIds?.has(peerId) ? 1.8 : 1;
  }
  if (mode === "revisit") {
    const days = roomActivityAgeDays(room, nowMs);
    return Math.min(2.2, 1 + Math.max(0, days - REVISIT_QUIET_DAYS) / 30);
  }
  if (mode === "all") {
    const activeBoost =
      room.unread_message_count > 0 ||
      room.unread_mention_count > 0 ||
      options.runningRoomIds?.has(room.id)
        ? 1.35
        : 1;
    const revisitBoost =
      room.latest_room_seq >= REVISIT_MIN_SEQ &&
      roomActivityAgeDays(room, nowMs) >= REVISIT_QUIET_DAYS
        ? 1.2
        : 1;
    return Math.max(activeBoost, revisitBoost);
  }
  return 1;
}

/**
 * Picks a Room without repeating within the current round. When every candidate
 * has been seen, starts a fresh round while avoiding an immediate back-to-back
 * repeat of the Room just shown (mirroring `wiki-surprise.ts`).
 */
export function nextSurprisePick(
  candidates: readonly TeamHubRoomListItem[],
  seenIds: readonly string[],
  mode: SurpriseMode,
  options: SurpriseFilterOptions,
  random: () => number,
): { room: TeamHubRoomListItem; seenIds: string[] } | undefined {
  if (candidates.length === 0) return undefined;
  const listed = new Set(candidates.map((room) => room.id));
  const remembered = seenIds.filter((id) => listed.has(id));
  let pool = candidates.filter((room) => !remembered.includes(room.id));
  let round = remembered;

  if (pool.length === 0) {
    const last = remembered.at(-1);
    pool =
      candidates.length > 1 && last !== undefined
        ? candidates.filter((room) => room.id !== last)
        : [...candidates];
    round = [];
  }

  const weights = pool.map((room) => candidateWeight(room, mode, options));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const clampedRoll = Math.min(0.999999, Math.max(0, random()));
  let threshold = clampedRoll * totalWeight;
  let picked = pool[pool.length - 1]!;
  for (let index = 0; index < pool.length; index += 1) {
    threshold -= weights[index]!;
    if (threshold <= 0) {
      picked = pool[index]!;
      break;
    }
  }

  return {
    room: picked,
    seenIds: [...round, picked.id],
  };
}

/**
 * Builds a spoiler-free sequence of intermediate preview Rooms for the spin
 * riffle. Never reveals `target` on frame 0 when alternative candidates exist.
 */
export function buildRiffleFrames(
  candidates: readonly TeamHubRoomListItem[],
  target: TeamHubRoomListItem,
  frameCount: number,
  random: () => number,
): TeamHubRoomListItem[] {
  if (candidates.length <= 1 || frameCount <= 0) return [];
  const others = candidates.filter((room) => room.id !== target.id);
  if (others.length === 0) return [];
  const frames: TeamHubRoomListItem[] = [];
  let offset = Math.floor(Math.max(0, random()) * others.length);
  for (let index = 0; index < frameCount; index += 1) {
    frames.push(others[offset % others.length]!);
    offset += 1;
  }
  return frames;
}

function seenStorageKey(tenantId: string, mode: SurpriseMode): string {
  return `linger.surprise-seen.v1.${encodeURIComponent(tenantId)}.${mode}`;
}

export function readSurpriseSeenIds(
  tenantId: string,
  mode: SurpriseMode,
): string[] {
  try {
    const raw = globalThis.sessionStorage?.getItem(
      seenStorageKey(tenantId, mode),
    );
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function writeSurpriseSeenIds(
  tenantId: string,
  mode: SurpriseMode,
  seenIds: readonly string[],
): void {
  try {
    globalThis.sessionStorage?.setItem(
      seenStorageKey(tenantId, mode),
      JSON.stringify(seenIds),
    );
  } catch {
    // Blocked sessionStorage still allows spinning in memory.
  }
}

function skippedTodayKey(tenantId: string, now: Date = new Date()): string {
  return `linger.surprise-skipped.v1.${encodeURIComponent(tenantId)}.${dayKey(now)}`;
}

export function readSurpriseSkippedToday(
  tenantId: string,
  now: Date = new Date(),
): string[] {
  try {
    const raw = globalThis.sessionStorage?.getItem(
      skippedTodayKey(tenantId, now),
    );
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function writeSurpriseSkippedToday(
  tenantId: string,
  skippedIds: readonly string[],
  now: Date = new Date(),
): void {
  try {
    if (skippedIds.length === 0) {
      globalThis.sessionStorage?.removeItem(skippedTodayKey(tenantId, now));
    } else {
      globalThis.sessionStorage?.setItem(
        skippedTodayKey(tenantId, now),
        JSON.stringify([...new Set(skippedIds)]),
      );
    }
  } catch {
    // Blocked sessionStorage degrades gracefully.
  }
}
