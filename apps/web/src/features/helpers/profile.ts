import type {
  TeamHubRoomListItem,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export {
  extractMessageCitations,
  type ReferenceCitation,
} from "./helper-citations";

/**
 * The three novice-facing helper purposes plus an archived lifecycle state.
 * Legacy Agents created without an explicit purpose stay unclassified until
 * the user chooses one.
 */
export type HelperPurpose = "goal" | "ongoing" | "reference";

export const HELPER_PURPOSES: readonly HelperPurpose[] = [
  "goal",
  "ongoing",
  "reference",
] as const;

export const UNCLASSIFIED_HELPER_GROUP_ID = "__unclassified__";

export type HelperSidebarGrouping = "default" | "purpose" | "computer";

export interface HelperProfileSummary {
  readonly actorId: string;
  readonly roomId?: string;
  readonly name: string;
  readonly description: string;
  readonly purpose?: HelperPurpose;
  readonly expectation?: string;
  readonly archived: boolean;
  readonly archivedAt?: string;
  readonly isAnotherMe: boolean;
  readonly canEdit: boolean;
  readonly canArchive: boolean;
  readonly canWriteMaterials: boolean;
  readonly configurationRevision: number;
}

export interface SidebarPurposeGroup {
  readonly id: HelperPurpose | typeof UNCLASSIFIED_HELPER_GROUP_ID;
  readonly purpose?: HelperPurpose;
  readonly rooms: readonly TeamHubRoomListItem[];
}

export function isHelperPurpose(value: unknown): value is HelperPurpose {
  return value === "goal" || value === "ongoing" || value === "reference";
}

/** Maps canonical TeamHub OpenAPI `HelperPurpose` values to UI purpose tokens. */
export function fromWireHelperPurpose(
  value: unknown,
): HelperPurpose | undefined {
  if (value === "one_time_goal") return "goal";
  if (value === "ongoing_help") return "ongoing";
  if (value === "on_demand_qa") return "reference";
  if (isHelperPurpose(value)) return value;
  return undefined;
}

/**
 * Reads structured helper fields from a TeamHub TenantAgent + optional Direct Room.
 * Distinguishes helper archival (`agent.status === "archived"`, `agent.archived_at`,
 * or `directRoom.direct_peer_archived`) from private direct-chat archival alone.
 */
export function resolveHelperProfile({
  agent,
  currentActorId,
  directRoom,
}: {
  readonly agent: TeamHubTenantAgent;
  readonly currentActorId?: string;
  readonly directRoom?: TeamHubRoomListItem;
}): HelperProfileSummary {
  const purpose = fromWireHelperPurpose(agent.helper_purpose);
  const archived =
    agent.status === "archived" ||
    Boolean(agent.archived_at) ||
    Boolean(directRoom?.direct_peer_archived);
  const archivedAt =
    agent.archived_at ??
    (directRoom?.direct_peer_archived ? directRoom.archived_at : undefined);
  const isAnotherMe = agent.agent_type === "anotherme";
  const sponsorOwned =
    currentActorId !== undefined && agent.created_by.id === currentActorId;

  return {
    actorId: agent.actor.id,
    roomId: directRoom?.id ?? agent.direct_room_id,
    name: agent.actor.display_name,
    description: agent.description ?? "",
    purpose,
    expectation: agent.helper_rule?.trim() || undefined,
    archived,
    archivedAt,
    isAnotherMe,
    canEdit: sponsorOwned && !isAnotherMe && !archived,
    canArchive: sponsorOwned && !isAnotherMe,
    canWriteMaterials: sponsorOwned && !isAnotherMe && !archived,
    configurationRevision: agent.configuration_revision,
  };
}

export const resolveHelperProfileFromAgent = resolveHelperProfile;

/** Builds a normalized list of HelperProfileSummary values from real TeamHub queries. */
export function buildHelperDirectory({
  agents,
  currentActorId,
  rooms,
}: {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly currentActorId?: string;
  readonly rooms: readonly TeamHubRoomListItem[];
}): HelperProfileSummary[] {
  const directRoomByActorId = new Map<string, TeamHubRoomListItem>();
  for (const room of rooms) {
    if (room.kind === "direct" && room.direct_peer?.id) {
      directRoomByActorId.set(room.direct_peer.id, room);
    }
  }
  return agents
    .filter((agent) => Boolean(agent?.actor?.id))
    .map((agent) =>
      resolveHelperProfile({
        agent,
        currentActorId,
        directRoom: directRoomByActorId.get(agent.actor.id),
      }),
    );
}

/**
 * Groups active helper Direct Rooms by purpose (`goal`, `ongoing`, `reference`,
 * followed by legacy helpers without an assigned purpose). Preserves each
 * Room's incoming sort order and never drops multi-computer badges.
 */
export function groupDirectRoomsByPurpose({
  purposeByActorId,
  rooms,
}: {
  readonly purposeByActorId: ReadonlyMap<string, HelperPurpose | undefined>;
  readonly rooms: readonly TeamHubRoomListItem[];
}): SidebarPurposeGroup[] | null {
  if (rooms.length === 0) return null;

  const buckets: Record<
    HelperPurpose | typeof UNCLASSIFIED_HELPER_GROUP_ID,
    TeamHubRoomListItem[]
  > = {
    goal: [],
    ongoing: [],
    reference: [],
    [UNCLASSIFIED_HELPER_GROUP_ID]: [],
  };

  for (const room of rooms) {
    const actorId = room.direct_peer?.id;
    const purpose = actorId ? purposeByActorId.get(actorId) : undefined;
    if (purpose) {
      buckets[purpose].push(room);
    } else {
      buckets[UNCLASSIFIED_HELPER_GROUP_ID].push(room);
    }
  }

  const groups: SidebarPurposeGroup[] = [];
  for (const purpose of HELPER_PURPOSES) {
    if (buckets[purpose].length > 0) {
      groups.push({ id: purpose, purpose, rooms: buckets[purpose] });
    }
  }
  if (buckets[UNCLASSIFIED_HELPER_GROUP_ID].length > 0) {
    groups.push({
      id: UNCLASSIFIED_HELPER_GROUP_ID,
      rooms: buckets[UNCLASSIFIED_HELPER_GROUP_ID],
    });
  }

  return groups.length > 0 ? groups : null;
}

const SIDEBAR_GROUPING_STORAGE_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.helperSidebarGrouping;
const COLLAPSED_PURPOSE_STORAGE_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.helperCollapsedPurposes;
const HELPER_SIDEBAR_PREF_PREFIXES = [
  SIDEBAR_GROUPING_STORAGE_PREFIX,
  COLLAPSED_PURPOSE_STORAGE_PREFIX,
] as const;
const HELPER_SIDEBAR_PREF_EVENT = "linger:helper-sidebar-pref-changed";

export function hasHelperSidebarPreferences(): boolean {
  return storedPreferenceKeys(HELPER_SIDEBAR_PREF_PREFIXES).length > 0;
}

export function clearHelperSidebarPreferences(): void {
  removePreferenceKeys(HELPER_SIDEBAR_PREF_PREFIXES);
  notifyPreferenceChange(HELPER_SIDEBAR_PREF_EVENT);
}

export function subscribeHelperSidebarPreferences(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(HELPER_SIDEBAR_PREF_EVENT, listener);
}

function groupingStorageKey(accountId: string | undefined, tenantId: string) {
  return `${SIDEBAR_GROUPING_STORAGE_PREFIX}${accountId ?? "anon"}:${tenantId}`;
}

export function readHelperSidebarGrouping(
  accountId: string | undefined,
  tenantId: string,
): HelperSidebarGrouping {
  if (typeof window === "undefined") return "default";
  try {
    const value = window.localStorage.getItem(
      groupingStorageKey(accountId, tenantId),
    );
    if (value === "purpose" || value === "computer" || value === "default") {
      return value;
    }
    return "default";
  } catch {
    return "default";
  }
}

export function writeHelperSidebarGrouping(
  accountId: string | undefined,
  tenantId: string,
  grouping: HelperSidebarGrouping,
): void {
  if (typeof window === "undefined") return;
  try {
    const key = groupingStorageKey(accountId, tenantId);
    if (grouping === "default") {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, grouping);
    }
    notifyPreferenceChange(HELPER_SIDEBAR_PREF_EVENT);
  } catch {
    // Grouping remains active in memory when storage is unavailable.
  }
}

export function readCollapsedPurposeGroups(
  tenantId: string,
): ReadonlySet<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(
      `${COLLAPSED_PURPOSE_STORAGE_PREFIX}${tenantId}`,
    );
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === "string"),
    );
  } catch {
    return new Set();
  }
}

export function writeCollapsedPurposeGroups(
  tenantId: string,
  collapsed: ReadonlySet<string>,
): void {
  if (typeof window === "undefined") return;
  try {
    const key = `${COLLAPSED_PURPOSE_STORAGE_PREFIX}${tenantId}`;
    if (collapsed.size === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify([...collapsed]));
    }
    notifyPreferenceChange(HELPER_SIDEBAR_PREF_EVENT);
  } catch {
    // Collapsed state remains active in memory when storage is unavailable.
  }
}
