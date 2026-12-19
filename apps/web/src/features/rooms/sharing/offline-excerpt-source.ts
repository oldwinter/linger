import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { loadRoomMembers } from "../bootstrap-queries";
import { excerptLine } from "./offline-excerpt";

export interface ExcerptScope {
  accountId: string;
  tenantId: string;
  roomId: string;
  actorId: string;
  joinedAt: string;
}

// A cached Room remains readable after leaving. Validate the live owner,
// participation and membership lifetime both on entry and immediately before saving.
export async function authorizeExcerpt(
  client: TeamHubClient,
  scope: ExcerptScope,
  signal: AbortSignal,
) {
  const { roomId, tenantId, accountId, actorId, joinedAt } = scope;
  const options = { cache: "no-store", signal } as const;
  const path = { roomId };
  const [identity, room, members] = await Promise.all([
    teamHubData(client.api.GET("/v0/me", options)),
    teamHubData(
      client.api.GET("/v0/rooms/{roomId}", { ...options, params: { path } }),
    ),
    loadRoomMembers(client, tenantId, roomId, options),
  ]);
  signal.throwIfAborted();
  if (
    !accountId ||
    identity.account.id !== accountId ||
    !identity.actors.some(
      (actor) => actor?.tenant_id === tenantId && actor.id === actorId,
    ) ||
    room.id !== roomId ||
    room.tenant_id !== tenantId ||
    room.kind !== "room" ||
    room.channel ||
    room.participation !== "joined" ||
    !joinedAt ||
    !members.items.some(
      (member) =>
        member?.actor?.id === actorId &&
        member.role === "owner" &&
        member.joined_at === joinedAt,
    )
  )
    throw new Error("Excerpt access changed");
  return new Map(
    members.items.map((member) => [member.actor.id, member.actor.display_name]),
  );
}

export async function loadExcerptPage(
  client: TeamHubClient,
  scope: ExcerptScope,
  signal: AbortSignal,
  cursor?: string,
) {
  const members = await authorizeExcerpt(client, scope, signal);
  const { roomId, tenantId } = scope;
  const result = await teamHubData(
    client.api.GET("/v0/rooms/{roomId}/messages", {
      params: { path: { roomId }, query: { cursor, limit: 50 } },
      cache: "no-store",
      signal,
    }),
  );
  const next = result.page.has_more ? result.page.next_cursor : undefined;
  if (result.page.has_more && (!next?.trim() || next === cursor))
    throw new Error("Invalid excerpt cursor");
  const lines = result.items.flatMap((message) => {
    if (
      message?.room_id !== roomId ||
      message.tenant_id !== tenantId ||
      message.author?.tenant_id !== tenantId
    )
      throw new Error("Invalid excerpt scope");
    return excerptLine(message, members) ?? [];
  });
  return { lines, next, names: [...members.values()] };
}

export function downloadExcerpt(text: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/plain;charset=utf-8" }),
  );
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = "conversation.txt";
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}
