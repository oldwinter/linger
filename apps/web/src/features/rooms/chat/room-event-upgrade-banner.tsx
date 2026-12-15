import { useQuery } from "@tanstack/react-query";

import { EventUpgradeAdvisorCard } from "@/features/routines/event-upgrade-advisor-card";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { roomRoutinesQueryOptions } from "../room-queries";

/**
 * Lightweight inline card at the top of a Room conversation whenever an
 * enabled Automation in this Room is polling a connected external source and
 * can be switched to real-time event triggers in one click.
 */
export function RoomEventUpgradeBanner({
  client,
  roomArchived = false,
  roomId,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly roomArchived?: boolean;
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const query = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, roomId),
    enabled: !roomArchived,
  });

  if (roomArchived) return null;

  const candidate = (query.data?.items ?? []).find(
    (routine) =>
      routine != null &&
      routine.enabled &&
      routine.event_upgrade_suggestion != null,
  );

  if (!candidate) return null;

  return (
    <div
      className="mx-auto w-full max-w-3xl px-4 pt-3"
      data-testid="room-event-upgrade-banner"
    >
      <EventUpgradeAdvisorCard
        client={client}
        compact
        routine={candidate}
        showTargetName
        tenantId={tenantId}
      />
    </div>
  );
}
