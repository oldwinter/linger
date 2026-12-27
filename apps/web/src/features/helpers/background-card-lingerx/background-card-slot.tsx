import { lazy, Suspense } from "react";

import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type {
  TeamHubRoom,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

const BackgroundCard = lazy(() => import("./background-card"));

export function BackgroundCardSlot({
  accountId,
  currentActorId,
  directAgent,
  room,
  tenantId,
}: {
  readonly accountId: string;
  readonly currentActorId?: string;
  readonly directAgent?: TeamHubTenantAgent;
  readonly room: TeamHubRoom;
  readonly tenantId: string;
}) {
  const interfaceMode = useInterfaceMode();
  if (interfaceMode?.simple) {
    return null;
  }
  return directAgent &&
    room.kind === "direct" &&
    !room.side_chat_of_room_id &&
    room.participation !== "left" ? (
    <Suspense fallback={null}>
      <BackgroundCard
        key={JSON.stringify([accountId, tenantId, directAgent.actor.id])}
        accountId={accountId}
        agentId={directAgent.actor.id}
        tenantId={tenantId}
        sponsor={Boolean(
          currentActorId &&
          currentActorId === directAgent.created_by.id &&
          directAgent.status === "active" &&
          !room.archived_at &&
          !room.direct_peer_archived,
        )}
      />
    </Suspense>
  ) : null;
}
