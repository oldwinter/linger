import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";

import { showToast } from "@/components/ui/toast-store";
import {
  roomRoutinesQueryOptions,
  tenantRoutinesQueryKey,
} from "@/features/rooms/room-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { helperOverviewQueryKey } from "./helper-overview";
import {
  buildHelperDirectory,
  readCollapsedPurposeGroups,
  readHelperSidebarGrouping,
  writeCollapsedPurposeGroups,
  writeHelperSidebarGrouping,
  type HelperSidebarGrouping,
} from "./profile";
import { helperUiMsg } from "./ui.messages";

export type SidebarHelperDialogIntent =
  | { mode: "create" }
  | {
      mode: "edit";
      agent: TeamHubTenantAgent;
      isWorking: boolean;
      roomId?: string;
    }
  | { mode: "reuse"; actorId: string; name: string };

export interface SidebarArchiveHelperTarget {
  readonly agent: TeamHubTenantAgent;
  readonly isWorking: boolean;
  readonly room: TeamHubRoomListItem;
}

export interface SidebarRestoreHelperTarget {
  readonly actorId?: string;
  readonly configurationRevision?: number;
  readonly isArchivedAgent?: boolean;
  readonly name: string;
  readonly room?: TeamHubRoomListItem;
}

/**
 * Encapsulates sidebar My Helpers state: purpose/computer grouping, collapsed
 * purpose sections, directory lookup maps, archive/restore preflight mutations,
 * and authoritative `enabledRoutines` hydration when editing a helper from the
 * sidebar.
 */
export function useSidebarHelpers({
  accountId,
  actorId,
  agents,
  client,
  restoreRoomArchive,
  rooms,
  t,
  tenantId,
}: {
  readonly accountId?: string;
  readonly actorId?: string;
  readonly agents: readonly TeamHubTenantAgent[];
  readonly client: TeamHubClient;
  readonly restoreRoomArchive: (input: {
    archived: false;
    roomId: string;
    roomName: string;
  }) => Promise<unknown>;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly t: Translate;
  readonly tenantId: string;
}) {
  const queryClient = useQueryClient();
  const [helperDialogIntent, setHelperDialogIntent] =
    useState<SidebarHelperDialogIntent | null>(null);
  const [archivedHelpersOpen, setArchivedHelpersOpen] = useState(false);
  const [archiveHelperTarget, setArchiveHelperTarget] =
    useState<SidebarArchiveHelperTarget | null>(null);
  const [restoreHelperTarget, setRestoreHelperTarget] =
    useState<SidebarRestoreHelperTarget | null>(null);

  const editingAgentId =
    helperDialogIntent?.mode === "edit"
      ? helperDialogIntent.agent.actor.id
      : "";
  const editingRoomId =
    helperDialogIntent?.mode === "edit"
      ? (helperDialogIntent.roomId ??
        helperDialogIntent.agent.direct_room_id ??
        rooms.find(
          (room) =>
            room.kind === "direct" && room.direct_peer?.id === editingAgentId,
        )?.id)
      : undefined;

  // Hydrate real enabled routines when editing a Helper from the sidebar so
  // purpose conversion knows exact reminder counts and preserves pause defaults.
  const editOverviewQuery = useQuery({
    queryKey: helperOverviewQueryKey(tenantId, editingAgentId),
    queryFn: async () => {
      const { helperOverviewQueryOptions } = await import("./helper-contract");
      return helperOverviewQueryOptions(
        client,
        tenantId,
        editingAgentId,
      ).queryFn();
    },
    enabled: Boolean(editingAgentId) && typeof client.api?.GET === "function",
    retry: false,
    staleTime: 10_000,
  });

  const editRoomRoutinesQuery = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, editingRoomId ?? ""),
    enabled:
      Boolean(editingAgentId) &&
      Boolean(editingRoomId) &&
      !editOverviewQuery.data &&
      typeof client.api?.GET === "function",
    retry: false,
  });

  const cachedTenantRoutines = queryClient.getQueryData<{
    items?: readonly TeamHubRoutine[];
  }>(tenantRoutinesQueryKey(tenantId))?.items;

  const editEnabledRoutines = useMemo<
    readonly TeamHubRoutine[] | undefined
  >(() => {
    if (!editingAgentId) return undefined;
    if (Array.isArray(editOverviewQuery.data?.routines)) {
      return editOverviewQuery.data.routines.filter(
        (item): item is TeamHubRoutine =>
          Boolean(item) && typeof item === "object" && item.enabled,
      );
    }
    if (Array.isArray(editRoomRoutinesQuery.data?.items)) {
      return editRoomRoutinesQuery.data.items.filter(
        (item): item is TeamHubRoutine =>
          Boolean(item) && typeof item === "object" && item.enabled,
      );
    }
    if (editingRoomId && Array.isArray(cachedTenantRoutines)) {
      return cachedTenantRoutines.filter(
        (item): item is TeamHubRoutine =>
          Boolean(item) &&
          typeof item === "object" &&
          item.room_id === editingRoomId &&
          item.enabled,
      );
    }
    return undefined;
  }, [
    cachedTenantRoutines,
    editOverviewQuery.data?.routines,
    editRoomRoutinesQuery.data?.items,
    editingAgentId,
    editingRoomId,
  ]);

  const archivePreviewQuery = useQuery({
    queryKey: [
      "teamhub",
      tenantId,
      "agent",
      archiveHelperTarget?.agent.actor.id ?? "",
      "archive-preview",
    ] as const,
    queryFn: async () => {
      const { helperArchivePreviewQueryOptions } =
        await import("./helper-contract");
      return helperArchivePreviewQueryOptions(
        client,
        tenantId,
        archiveHelperTarget!.agent.actor.id,
      ).queryFn();
    },
    enabled:
      Boolean(archiveHelperTarget?.agent.actor.id) &&
      typeof client.api?.GET === "function",
    retry: false,
    staleTime: 0,
  });

  const archiveInFlightRef = useRef(false);
  const restoreInFlightRef = useRef(false);

  const archiveHelperMutation = useMutation({
    mutationFn: async (target: {
      agent: TeamHubTenantAgent;
      room: TeamHubRoomListItem;
    }) => {
      const { archiveHelper } = await import("./helper-contract");
      return archiveHelper(client, queryClient, {
        activeRunPolicy: "block",
        agentId: target.agent.actor.id,
        expectedConfigurationRevision:
          archivePreviewQuery.data?.configuration_revision ??
          target.agent.configuration_revision,
        openWorkPolicy: "keep_open",
        pendingDecisionPolicy: "keep_open",
        roomId: target.room.id,
        tenantId,
      });
    },
    onSettled: () => {
      archiveInFlightRef.current = false;
    },
    onSuccess: (_data, target) => {
      showToast({
        message: t(helperUiMsg.archiveSuccess, {
          name: target.agent.actor.display_name,
        }),
        tone: "neutral",
      });
      setArchiveHelperTarget(null);
    },
  });

  const restoreHelperMutation = useMutation({
    mutationFn: async (target: SidebarRestoreHelperTarget) => {
      if (target.isArchivedAgent && target.actorId) {
        const { helperOverviewQueryOptions, restoreHelper } =
          await import("./helper-contract");
        let revision = target.configurationRevision;
        if (!revision) {
          const overview = await queryClient.fetchQuery(
            helperOverviewQueryOptions(client, tenantId, target.actorId),
          );
          revision = overview.agent.configuration_revision;
        }
        await restoreHelper(client, queryClient, {
          agentId: target.actorId,
          expectedConfigurationRevision: revision,
          roomId: target.room?.id,
          tenantId,
        });
        return;
      }
      if (target.room) {
        await restoreRoomArchive({
          archived: false,
          roomId: target.room.id,
          roomName: target.name,
        });
      }
    },
    onSettled: () => {
      restoreInFlightRef.current = false;
    },
    onSuccess: (_data, target) => {
      if (target.isArchivedAgent) {
        showToast({
          message: t(helperUiMsg.restoreSuccess, { name: target.name }),
          tone: "success",
        });
      }
      setRestoreHelperTarget(null);
    },
  });

  function cancelArchiveHelper() {
    if (archiveInFlightRef.current || archiveHelperMutation.isPending) return;
    archiveHelperMutation.reset();
    setArchiveHelperTarget(null);
  }

  function confirmArchiveHelper(target: {
    agent: TeamHubTenantAgent;
    room: TeamHubRoomListItem;
  }) {
    if (archiveInFlightRef.current || archiveHelperMutation.isPending) return;
    archiveInFlightRef.current = true;
    archiveHelperMutation.mutate(target);
  }

  function cancelRestoreHelper() {
    if (restoreInFlightRef.current || restoreHelperMutation.isPending) return;
    restoreHelperMutation.reset();
    setRestoreHelperTarget(null);
  }

  function confirmRestoreHelper(target: SidebarRestoreHelperTarget) {
    if (restoreInFlightRef.current || restoreHelperMutation.isPending) return;
    restoreInFlightRef.current = true;
    restoreHelperMutation.mutate(target);
  }

  const groupingScopeKey = `${accountId ?? "anon"}:${tenantId}`;
  const [helperGroupingState, setHelperGroupingState] = useState<{
    grouping: HelperSidebarGrouping;
    key: string;
  }>(() => ({
    grouping: readHelperSidebarGrouping(accountId, tenantId),
    key: groupingScopeKey,
  }));
  const helperGrouping =
    helperGroupingState.key === groupingScopeKey
      ? helperGroupingState.grouping
      : readHelperSidebarGrouping(accountId, tenantId);

  const handleHelperGroupingChange = useCallback(
    (next: HelperSidebarGrouping) => {
      writeHelperSidebarGrouping(accountId, tenantId, next);
      setHelperGroupingState({ grouping: next, key: groupingScopeKey });
    },
    [accountId, groupingScopeKey, tenantId],
  );

  const [collapsedPurposeState, setCollapsedPurposeState] = useState<{
    readonly collapsed: ReadonlySet<string>;
    readonly tenantId: string;
  }>(() => ({
    collapsed: readCollapsedPurposeGroups(tenantId),
    tenantId,
  }));
  const collapsedPurposeGroups =
    collapsedPurposeState.tenantId === tenantId
      ? collapsedPurposeState.collapsed
      : readCollapsedPurposeGroups(tenantId);

  const togglePurposeGroup = useCallback(
    (groupId: string) => {
      setCollapsedPurposeState((current) => {
        const base =
          current.tenantId === tenantId
            ? current.collapsed
            : readCollapsedPurposeGroups(tenantId);
        const next = new Set(base);
        if (next.has(groupId)) next.delete(groupId);
        else next.add(groupId);
        writeCollapsedPurposeGroups(tenantId, next);
        return { collapsed: next, tenantId };
      });
    },
    [tenantId],
  );

  const helperDirectory = useMemo(
    () =>
      buildHelperDirectory({
        agents,
        currentActorId: actorId,
        rooms,
      }),
    [actorId, agents, rooms],
  );
  const helperByActorId = useMemo(
    () => new Map(helperDirectory.map((item) => [item.actorId, item])),
    [helperDirectory],
  );
  const purposeByActorId = useMemo(
    () => new Map(helperDirectory.map((item) => [item.actorId, item.purpose])),
    [helperDirectory],
  );

  return {
    archiveHelperMutation,
    archiveHelperTarget,
    archivePreviewQuery,
    archivedHelpersOpen,
    cancelArchiveHelper,
    cancelRestoreHelper,
    collapsedPurposeGroups,
    confirmArchiveHelper,
    confirmRestoreHelper,
    editEnabledRoutines,
    handleHelperGroupingChange,
    helperByActorId,
    helperDialogIntent,
    helperDirectory,
    helperGrouping,
    purposeByActorId,
    restoreHelperMutation,
    restoreHelperTarget,
    setArchiveHelperTarget,
    setArchivedHelpersOpen,
    setHelperDialogIntent,
    setRestoreHelperTarget,
    togglePurposeGroup,
  };
}

export type SidebarHelpersState = ReturnType<typeof useSidebarHelpers>;
