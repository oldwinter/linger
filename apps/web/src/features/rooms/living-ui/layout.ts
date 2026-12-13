import type {
  TeamHubActorRef,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import type {
  AgentComputerIdentity,
  ComputerBadgeIdentity,
} from "../agent-computer-identity";

export type Variant = "A" | "B";
export interface AgentRow {
  actor: TeamHubActorRef;
  identity?: AgentComputerIdentity;
  key: string;
}

export function agentRow(
  actor: TeamHubActorRef,
  identity?: AgentComputerIdentity,
): AgentRow {
  return {
    actor,
    identity,
    key: JSON.stringify([identity?.computer.computerId, actor.id]),
  };
}

export function sidebarRoster(
  rooms: readonly TeamHubRoomListItem[],
  identities: ReadonlyMap<string, AgentComputerIdentity>,
) {
  const byActor = new Map<string, AgentRow>();
  for (const room of rooms) {
    const peer = room.direct_peer;
    if (
      room.kind !== "direct" ||
      room.channel ||
      room.parent_room_id ||
      room.direct_peer_active === false ||
      peer?.kind !== "agent"
    )
      continue;
    byActor.set(peer.id, agentRow(peer, identities.get(peer.id)));
  }
  return [...byActor.values()];
}

// Compute collisions before filtering so searching for a host never hides its label.
export function duplicateActors(rows: readonly AgentRow[]) {
  const first = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const { actor } of rows) {
    const rawName =
      typeof actor?.display_name === "string" ? actor.display_name : "";
    const name = rawName.normalize("NFKC").trim().toLowerCase();
    if (!name) continue;
    const previous = first.get(name);
    if (previous && previous !== actor.id) {
      duplicates.add(previous);
      duplicates.add(actor.id);
    }
    first.set(name, actor.id);
  }
  return duplicates;
}

export function groupByHost<T>(
  rows: readonly T[],
  host: (row: T) => ComputerBadgeIdentity | undefined,
) {
  const groups = new Map<
    string | undefined,
    { id: string; computer?: ComputerBadgeIdentity; rooms: T[] }
  >();
  for (const row of rows) {
    const computer = host(row);
    const id = computer?.computerId;
    const group = groups.get(id);
    if (group) group.rooms.push(row);
    else groups.set(id, { id: id ?? "", computer, rooms: [row] });
  }
  return [...groups.values()];
}
