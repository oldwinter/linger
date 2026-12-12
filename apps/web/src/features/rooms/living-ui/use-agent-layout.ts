import { useMemo, useState } from "react";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { duplicateActors, groupByHost, sidebarRoster } from "./layout";
import { useLayoutPreference, useRevealHeld } from "./preference";

export function useAgentLayout(
  key: string,
  rooms: readonly TeamHubRoomListItem[],
  identities: ReadonlyMap<string, AgentComputerIdentity>,
) {
  const preference = useLayoutPreference(key);
  const active = preference.expired ? null : preference.choice;
  const [original, setOriginal] = useState(false);
  const variant = original ? undefined : active?.variant;
  const reveal = useRevealHeld(Boolean(active?.reveal));
  const rows = useMemo(
    () => sidebarRoster(rooms, identities),
    [rooms, identities],
  );
  const duplicates = useMemo(() => duplicateActors(rows), [rows]);
  return {
    controls: { preference, rows, original, setOriginal },
    variant,
    showHost: (id: string) => reveal || duplicates.has(id),
    groups: (items: readonly TeamHubRoomListItem[]) =>
      groupByHost(items, (room) => {
        const id = room.direct_peer?.id;
        return id && duplicates.has(id)
          ? identities.get(id)?.computer
          : undefined;
      }),
  };
}
