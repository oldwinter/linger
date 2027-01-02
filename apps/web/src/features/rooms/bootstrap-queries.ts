import {
  type InfiniteData,
  infiniteQueryOptions,
  queryOptions,
  replaceEqualDeep,
} from "@tanstack/react-query";

import {
  startSilentAuthenticationRequest,
  teamHubData,
} from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { teamHubClientErrorMessages } from "@/features/teamhub/teamhub-client-errors.messages";
import { collectTeamHubCursorPages } from "@/features/teamhub/teamhub-cursor-pages";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubMessageSegment,
  TeamHubRoom,
  TeamHubRoomMemberPage,
  TeamHubTenantAgentPage,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { isPlainRecord, safeString } from "@/lib/payload-records";

import { runTeamHubCacheCleaners } from "./teamhub-cache-cleanup";

export const teamHubQueryRoot = ["teamhub"] as const;

export const teamHubSessionQueryKey = [...teamHubQueryRoot, "session"] as const;
export const teamHubIdentityQueryKey = [
  ...teamHubQueryRoot,
  "identity",
] as const;
export const teamHubTenantsQueryKey = [...teamHubQueryRoot, "tenants"] as const;

type RoomMessagesInfiniteData = InfiniteData<
  TeamHubMessagePage,
  string | undefined
>;
type RoomMessageCard = NonNullable<TeamHubMessagePage["items"][number]["card"]>;

export interface AuthProbeOptions {
  silentAuth?: boolean;
}

export function teamHubTenantQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "tenant"] as const;
}

export function tenantAgentsQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "agents"] as const;
}

export function anotherMeQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "another-me"] as const;
}

export function tenantRoomsQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "rooms"] as const;
}

export function roomQueriesKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "room"] as const;
}

export function roomQueryKey(tenantId: string, roomId: string) {
  return [...roomQueriesKey(tenantId), roomId] as const;
}

export function roomMembersQueryKey(tenantId: string, roomId: string) {
  return [...teamHubQueryRoot, tenantId, "room", roomId, "members"] as const;
}

export function roomMessagesQueryKey(tenantId: string, roomId: string) {
  return [...teamHubQueryRoot, tenantId, "room", roomId, "messages"] as const;
}

export function teamHubSessionQueryOptions(client: TeamHubClient) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(client.api.GET("/v0/session", { signal })),
    queryKey: teamHubSessionQueryKey,
    retry: false,
    staleTime: 30_000,
  });
}

function runAuthProbe<T>(
  options: AuthProbeOptions | undefined,
  run: () => T,
): T {
  return options?.silentAuth ? startSilentAuthenticationRequest(run) : run();
}

export function teamHubIdentityQueryOptions(
  client: TeamHubClient,
  options?: AuthProbeOptions,
) {
  return queryOptions({
    queryFn: () =>
      teamHubData(runAuthProbe(options, () => client.api.GET("/v0/me"))),
    queryKey: teamHubIdentityQueryKey,
    staleTime: 30_000,
  });
}

export function teamHubTenantsQueryOptions(
  client: TeamHubClient,
  options?: AuthProbeOptions,
) {
  return queryOptions({
    queryFn: async () => {
      const tenants = await teamHubData(
        runAuthProbe(options, () => client.api.GET("/v0/tenants")),
      );
      if (!tenants || typeof tenants !== "object") {
        return { items: [] };
      }
      const rawItems = Array.isArray(tenants.items) ? tenants.items : [];
      const items = rawItems.filter(
        (tenant): tenant is (typeof rawItems)[number] =>
          Boolean(tenant) && typeof tenant === "object",
      );
      return !Array.isArray(tenants.items) || items.length !== rawItems.length
        ? { ...tenants, items }
        : tenants;
    },
    queryKey: teamHubTenantsQueryKey,
    staleTime: 30_000,
  });
}

export function teamHubTenantQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  options?: AuthProbeOptions,
) {
  return queryOptions({
    queryFn: async () => {
      const tenant = await teamHubData(
        runAuthProbe(options, () =>
          client.api.GET("/v0/tenants/{tenantId}", {
            params: { path: { tenantId } },
          }),
        ),
      );
      return requireScope(tenant?.id === tenantId, tenant);
    },
    queryKey: teamHubTenantQueryKey(tenantId),
    staleTime: 30_000,
  });
}

export function tenantAgentsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: () =>
      collectTeamHubCursorPages(async (page) =>
        requireTenantAgentPageScope(
          await teamHubData(
            client.api.GET("/v0/tenants/{tenantId}/agents", {
              params: { path: { tenantId }, query: page },
            }),
          ),
          tenantId,
        ),
      ),
    queryKey: tenantAgentsQueryKey(tenantId),
    staleTime: 30_000,
  });
}

export function anotherMeQueryOptions(client: TeamHubClient, tenantId: string) {
  return queryOptions({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/another-me", {
          params: { path: { tenantId } },
        }),
      ),
    queryKey: anotherMeQueryKey(tenantId),
    staleTime: 30_000,
  });
}

export function tenantRoomsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  options?: AuthProbeOptions,
) {
  return queryOptions({
    queryFn: () =>
      collectTeamHubCursorPages(async (page) => {
        const rooms = await teamHubData(
          runAuthProbe(options, () =>
            client.api.GET("/v0/tenants/{tenantId}/rooms", {
              params: { path: { tenantId }, query: page },
            }),
          ),
        );
        if (!rooms || typeof rooms !== "object") {
          throw new TeamHubError({
            code: "INVALID_PAGINATION",
            message: translate(teamHubClientErrorMessages.invalidCursor),
            status: 502,
          });
        }
        const rawItems = Array.isArray(rooms.items) ? rooms.items : [];
        const items = rawItems.filter(
          (room): room is (typeof rawItems)[number] =>
            Boolean(room) && typeof room === "object" && !Array.isArray(room),
        );
        let labelsNormalized = false;
        for (let i = 0; i < items.length; i += 1) {
          const normalized = normalizeRoomLabels(items[i]!);
          if (normalized !== items[i]) {
            items[i] = normalized;
            labelsNormalized = true;
          }
        }
        return requireScope(
          items.every((room) => room.tenant_id === tenantId),
          !Array.isArray(rooms.items) ||
            items.length !== rawItems.length ||
            labelsNormalized
            ? { ...rooms, items }
            : rooms,
        );
      }),
    queryKey: tenantRoomsQueryKey(tenantId),
    staleTime: 10_000,
  });
}

export function roomQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryFn: async () =>
      requireRoomScope(
        await teamHubData(
          client.api.GET("/v0/rooms/{roomId}", {
            params: { path: { roomId } },
          }),
        ),
        tenantId,
        roomId,
      ),
    queryKey: roomQueryKey(tenantId, roomId),
    staleTime: 10_000,
  });
}

export async function loadRoomMembers(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  roomId: string,
  request?: Pick<RequestInit, "cache" | "signal">,
) {
  let snapshotRoomSeq: number | undefined;
  let firstPage = true;
  const result = await collectTeamHubCursorPages(async (page) => {
    const current = requireMemberPageScope(
      await teamHubData(
        client.api.GET("/v0/rooms/{roomId}/members", {
          ...request,
          params: { path: { roomId }, query: page },
        }),
      ),
      tenantId,
      roomId,
    );
    // A later page cannot move the watermark past changes to earlier pages.
    snapshotRoomSeq = firstPage
      ? current.snapshot_room_seq
      : snapshotRoomSeq !== undefined && current.snapshot_room_seq !== undefined
        ? Math.min(snapshotRoomSeq, current.snapshot_room_seq)
        : undefined;
    firstPage = false;
    return current;
  });
  return { ...result, snapshot_room_seq: snapshotRoomSeq };
}

export function roomMembersQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryFn: () => loadRoomMembers(client, tenantId, roomId),
    queryKey: roomMembersQueryKey(tenantId, roomId),
    staleTime: 10_000,
  });
}

export function roomMessagesInfiniteQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
) {
  return infiniteQueryOptions<
    TeamHubMessagePage,
    Error,
    RoomMessagesInfiniteData,
    ReturnType<typeof roomMessagesQueryKey>,
    string | undefined
  >({
    getNextPageParam: resolveNextMessagePageParam,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      requireMessagePageScope(
        await teamHubData(
          client.api.GET("/v0/rooms/{roomId}/messages", {
            params: {
              path: { roomId },
              query: { cursor: pageParam, limit: 50 },
            },
          }),
        ),
        tenantId,
        roomId,
      ),
    queryKey: roomMessagesQueryKey(tenantId, roomId),
    // Bootstrap + event catch-up own navigation recovery. Avoid a second
    // snapshot request when the same history mounts again moments later.
    staleTime: 10_000,
    structuralSharing: (cached, incoming) =>
      replaceEqualDeep(
        cached,
        reconcileRoomMessages(
          cached as RoomMessagesInfiniteData | undefined,
          incoming as RoomMessagesInfiniteData,
        ),
      ),
  });
}

export function clearTeamHubQueries(queryClient: {
  removeQueries: (filters: { queryKey: readonly unknown[] }) => void;
}) {
  runTeamHubCacheCleaners();
  queryClient.removeQueries({ queryKey: teamHubQueryRoot });
}

export function requireRoomScope(
  room: TeamHubRoom,
  tenantId: string,
  roomId: string,
) {
  const safeRoom = isPlainRecord(room) ? normalizeRoomLabels(room) : room;
  return requireScope(
    safeRoom?.id === roomId && safeRoom?.tenant_id === tenantId,
    safeRoom,
  );
}

function normalizeRoomLabels<
  T extends {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly direct_peer?: unknown;
  },
>(room: T): T {
  const hasValidName = typeof room.name === "string";
  const peer = room.direct_peer;
  const peerNeedsFix =
    isPlainRecord(peer) && typeof peer.display_name !== "string";
  if (hasValidName && !peerNeedsFix) return room;
  return {
    ...room,
    ...(hasValidName ? {} : { name: safeString(room.id) }),
    ...(peerNeedsFix
      ? {
          direct_peer: {
            ...peer,
            display_name: safeString(peer.id),
          },
        }
      : {}),
  };
}

export function requireScope<T>(matches: boolean, value: T): T {
  if (!matches) {
    throw new TeamHubError({
      code: "RESOURCE_NOT_FOUND",
      message: translate(teamHubClientErrorMessages.resourceUnavailable),
      status: 404,
    });
  }

  return value;
}

function requireMemberPageScope(
  page: TeamHubRoomMemberPage,
  tenantId: string,
  roomId: string,
) {
  if (!page || typeof page !== "object") {
    throw new TeamHubError({
      code: "INVALID_PAGINATION",
      message: translate(teamHubClientErrorMessages.invalidCursor),
      status: 502,
    });
  }
  const rawItems = Array.isArray(page.items) ? page.items : [];
  const items = rawItems.filter(
    (member): member is (typeof rawItems)[number] =>
      Boolean(member) && typeof member === "object",
  );
  return requireScope(
    items.every(
      (member) =>
        member.room_id === roomId && member.actor?.tenant_id === tenantId,
    ),
    !Array.isArray(page.items) || items.length !== rawItems.length
      ? { ...page, items }
      : page,
  );
}

function requireTenantAgentPageScope(
  page: TeamHubTenantAgentPage,
  tenantId: string,
) {
  if (!page || typeof page !== "object") {
    throw new TeamHubError({
      code: "INVALID_PAGINATION",
      message: translate(teamHubClientErrorMessages.invalidCursor),
      status: 502,
    });
  }
  const rawItems = Array.isArray(page.items) ? page.items : [];
  const items = rawItems.filter(
    (agent): agent is (typeof rawItems)[number] =>
      Boolean(agent) && typeof agent === "object" && !Array.isArray(agent),
  );
  let runtimeNormalized = false;
  for (let i = 0; i < items.length; i += 1) {
    const agent = items[i]!;
    if (!isPlainRecord(agent.runtime)) {
      items[i] = { ...agent, runtime: { model: "" } };
      runtimeNormalized = true;
    }
  }
  return requireScope(
    items.every(
      (agent) =>
        agent.actor?.tenant_id === tenantId &&
        agent.created_by?.tenant_id === tenantId,
    ),
    !Array.isArray(page.items) ||
      items.length !== rawItems.length ||
      runtimeNormalized
      ? { ...page, items }
      : page,
  );
}

export function normalizeTeamHubMessage(
  message: TeamHubMessage,
): TeamHubMessage {
  const rawSegments = message.segments;
  const segmentsClean =
    Array.isArray(rawSegments) &&
    rawSegments.every(
      (segment) => Boolean(segment) && typeof segment === "object",
    );
  const rawAttachments = message.attachments;
  const attachmentsClean =
    rawAttachments === undefined ||
    (Array.isArray(rawAttachments) &&
      rawAttachments.every(
        (item) => Boolean(item) && typeof item === "object",
      ));
  if (segmentsClean && attachmentsClean) {
    return message;
  }
  return {
    ...message,
    ...(attachmentsClean
      ? {}
      : {
          attachments: Array.isArray(rawAttachments)
            ? rawAttachments.filter(
                (item): item is NonNullable<typeof item> =>
                  Boolean(item) && typeof item === "object",
              )
            : [],
        }),
    segments: Array.isArray(rawSegments)
      ? rawSegments.filter(
          (segment): segment is TeamHubMessageSegment =>
            Boolean(segment) && typeof segment === "object",
        )
      : [],
  };
}

function requireMessagePageScope(
  page: TeamHubMessagePage,
  tenantId: string,
  roomId: string,
) {
  if (!page || typeof page !== "object") {
    throw new TeamHubError({
      code: "INVALID_PAGINATION",
      message: translate(teamHubClientErrorMessages.invalidRoomMessageCursor),
      status: 502,
    });
  }
  const rawItems = Array.isArray(page.items) ? page.items : [];
  const hasValidPageMeta = Boolean(page.page) && typeof page.page === "object";
  let changed = !Array.isArray(page.items) || !hasValidPageMeta;
  const items = rawItems
    .filter(
      (message): message is TeamHubMessage =>
        Boolean(message) && typeof message === "object",
    )
    .map((message) => {
      const normalized = normalizeTeamHubMessage(message);
      if (normalized !== message) {
        changed = true;
      }
      return normalized;
    });
  if (items.length !== rawItems.length) {
    changed = true;
  }
  const normalizedPage = hasValidPageMeta ? page.page : { has_more: false };
  return requireScope(
    items.every(
      (message) =>
        message.room_id === roomId &&
        message.tenant_id === tenantId &&
        message.author?.tenant_id === tenantId,
    ),
    changed ? { ...page, items, page: normalizedPage } : page,
  );
}

function reconcileRoomMessages(
  cached: RoomMessagesInfiniteData | undefined,
  incoming: RoomMessagesInfiniteData,
) {
  if (!cached) return incoming;

  const cachedCards = new Map<string, RoomMessageCard>();
  const incomingMessageIds = new Set(
    incoming.pages.flatMap((page) =>
      (Array.isArray(page?.items) ? page.items : []).map(
        (message) => message.id,
      ),
    ),
  );
  const newestIncomingItems = Array.isArray(incoming.pages[0]?.items)
    ? incoming.pages[0].items
    : [];
  const newestIncomingMessage = newestIncomingItems.at(-1);
  const concurrentMessages = new Map<string, TeamHubMessage>();
  for (const page of cached.pages) {
    const pageItems = Array.isArray(page?.items) ? page.items : [];
    for (const message of pageItems) {
      if (
        !incomingMessageIds.has(message.id) &&
        (!newestIncomingMessage ||
          compareMessages(message, newestIncomingMessage) > 0)
      ) {
        concurrentMessages.set(message.id, message);
      }
      if (!message.card) continue;
      const current = cachedCards.get(message.id);
      if (!current || message.card.version > current.version) {
        cachedCards.set(message.id, message.card);
      }
    }
  }

  const pages = incoming.pages.map((page) => ({
    ...page,
    items: (Array.isArray(page?.items) ? page.items : []).map((message) => {
      const cachedCard = cachedCards.get(message.id);
      if (
        !cachedCard ||
        (message.card && message.card.version >= cachedCard.version)
      ) {
        return message;
      }
      return { ...message, card: cachedCard };
    }),
  }));
  const newestPage = pages[0];
  if (newestPage && concurrentMessages.size > 0) {
    pages[0] = {
      ...newestPage,
      items: [
        ...newestPage.items,
        ...Array.from(concurrentMessages.values()).sort(compareMessages),
      ],
    };
  }

  return {
    ...incoming,
    pages,
  };
}

function compareMessages(left: TeamHubMessage, right: TeamHubMessage) {
  if (left.created_at !== right.created_at) {
    return left.created_at < right.created_at ? -1 : 1;
  }
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

const maximumMessagePageCount = 100;
const maximumMessageCount = 20_000;

function resolveNextMessagePageParam(
  lastPage: TeamHubMessagePage,
  allPages: TeamHubMessagePage[],
  lastPageParam: string | undefined,
  allPageParams: Array<string | undefined>,
) {
  const pageMeta =
    lastPage?.page && typeof lastPage.page === "object"
      ? lastPage.page
      : undefined;
  const hasMore = pageMeta?.has_more === true;
  const messageCount = allPages.reduce(
    (total, page) =>
      total + (Array.isArray(page?.items) ? page.items.length : 0),
    0,
  );
  if (
    allPages.length > maximumMessagePageCount ||
    messageCount > maximumMessageCount ||
    (hasMore &&
      (allPages.length === maximumMessagePageCount ||
        messageCount === maximumMessageCount))
  ) {
    throw new TeamHubError({
      code: "PAGINATION_LIMIT_EXCEEDED",
      message: translate(teamHubClientErrorMessages.roomHistoryTooLong),
      status: 502,
    });
  }

  if (!hasMore) {
    return undefined;
  }

  const nextCursor =
    typeof pageMeta?.next_cursor === "string"
      ? pageMeta.next_cursor
      : undefined;
  if (
    !nextCursor?.trim() ||
    nextCursor === lastPageParam ||
    allPageParams.includes(nextCursor)
  ) {
    throw new TeamHubError({
      code: "INVALID_PAGINATION",
      message: translate(teamHubClientErrorMessages.invalidRoomMessageCursor),
      status: 502,
    });
  }

  return nextCursor;
}
