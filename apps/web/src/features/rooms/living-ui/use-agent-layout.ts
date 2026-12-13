import { useCallback, useMemo, useState } from "react";

import { useExperimentalFeature } from "@/features/labs/use-labs";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import {
  groupDirectRoomsByComputer,
  readCollapsedSidebarComputers,
  writeCollapsedSidebarComputers,
} from "../agent-computer-identity";
import type { SidebarSection } from "../sidebar-organization/sidebar-organization";
import {
  useAgentComputerDirectory,
  type UseAgentComputerDirectoryOptions,
} from "../use-agent-computer-directory";
import { duplicateActors, groupByHost, sidebarRoster } from "./layout";
import { layoutKey, useLayoutPreference, useRevealHeld } from "./preference";

function useComputerGroups(tenantId: string) {
  const [collapsedComputerState, setCollapsedComputerState] = useState<{
    readonly collapsed: ReadonlySet<string>;
    readonly tenantId: string;
  }>(() => ({
    collapsed: readCollapsedSidebarComputers(tenantId),
    tenantId,
  }));
  const collapsedComputers =
    collapsedComputerState.tenantId === tenantId
      ? collapsedComputerState.collapsed
      : readCollapsedSidebarComputers(tenantId);
  const toggleComputerGroup = useCallback(
    (groupId: string) => {
      setCollapsedComputerState((current) => {
        const base =
          current.tenantId === tenantId
            ? current.collapsed
            : readCollapsedSidebarComputers(tenantId);
        const next = new Set(base);
        if (next.has(groupId)) {
          next.delete(groupId);
        } else {
          next.add(groupId);
        }
        writeCollapsedSidebarComputers(tenantId, next);
        return { collapsed: next, tenantId };
      });
    },
    [tenantId],
  );
  return { collapsed: collapsedComputers, toggle: toggleComputerGroup };
}

export function useAgentLayout({
  accountId,
  rooms,
  ...options
}: Pick<
  UseAgentComputerDirectoryOptions,
  "client" | "currentActorId" | "enabled" | "tenantId"
> & {
  accountId?: string;
  rooms: readonly TeamHubRoomListItem[];
}) {
  const {
    agentComputerByActorId: identities,
    agents,
    directory,
    thisComputerId,
  } = useAgentComputerDirectory({
    ...options,
    includeSingleComputer: true,
    refetchComputersInterval: 60_000,
  });
  const key = layoutKey(
    options.tenantId,
    accountId ?? options.currentActorId,
    thisComputerId,
  );
  const livingUiEnabled = useExperimentalFeature("living-ui");
  const computerGroups = useComputerGroups(options.tenantId);
  const preference = useLayoutPreference(key, livingUiEnabled);
  const active =
    livingUiEnabled && !preference.expired ? preference.choice : null;
  const [original, setOriginal] = useState(false);
  const variant = original ? undefined : active?.variant;
  const reveal = useRevealHeld(Boolean(active?.reveal));
  const rows = useMemo(
    () => sidebarRoster(rooms, identities),
    [rooms, identities],
  );
  const duplicates = useMemo(() => duplicateActors(rows), [rows]);
  function identity(id: string) {
    const entry = identities.get(id);
    return variant ||
      directory.showMultiComputerUI ||
      entry?.computer.isRemoteTeammate
      ? entry
      : undefined;
  }
  function showHost(id: string) {
    return variant
      ? reveal || duplicates.has(id)
      : directory.showMultiComputerUI;
  }
  function groups(
    section: SidebarSection,
    latestActivityByRoomId: ReadonlyMap<string, number>,
  ) {
    if (variant === "B") {
      return groupByHost(section.rooms, (room) => {
        const id = room.direct_peer?.id;
        return id && duplicates.has(id)
          ? identities.get(id)?.computer
          : undefined;
      });
    }
    const specialist =
      section.kind === "agents" ||
      (section.kind === "all" &&
        section.rooms.every((item) => item.kind === "direct"));
    if (variant || !specialist) return null;
    return groupDirectRoomsByComputer({
      agentComputerByActorId: identities,
      directory,
      latestActivityByRoomId,
      rooms: section.rooms,
    });
  }
  return {
    ...computerGroups,
    agents,
    key,
    controls: { preference, rows, original, setOriginal },
    variant,
    showHost,
    identity,
    badge: (id?: string) =>
      id && (!variant || showHost(id)) ? identity(id) : undefined,
    groups,
  };
}
