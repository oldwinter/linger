import {
  Archive02Icon,
  ArchiveRestoreIcon,
  Delete02Icon,
  InformationCircleIcon,
  PlayIcon,
  SparklesIcon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";

import type { ActionMenuItem, MenuSection } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { canDeleteTenantAgent } from "@/features/rooms/members/agent-permissions";
import { tenantRoomsQueryKey } from "@/features/rooms/room-queries";
import { roomSurfaceMessages } from "@/features/rooms/room-surface.messages";
import { teachTaskEntryMessages } from "@/features/teach-task/entry";
import type {
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoomPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { ActiveGuardrailsPill } from "./guardrails-lingerx/active-guardrails-pill";
import type { HelperSnippetDraft } from "./helper-selection-control";
import { buildHelperDirectory, resolveHelperProfile } from "./profile";

const LazyHelperRoomWorkspace = lazy(async () => ({
  default: (await import("./helper-room-workspace")).HelperRoomWorkspace,
}));
const LazyHelperSaveSnippetDialog = lazy(async () => ({
  default: (await import("./helper-snippet-saver")).HelperSaveSnippetDialog,
}));

const EMPTY_ROOMS: readonly TeamHubRoomListItem[] = [];

/**
 * Room-level state coordinator for Direct Helper workspaces, archive/restore
 * triggers, and conversation snippet saving (kept outside `room-surface.tsx`).
 */
export function useRoomHelperSurface({
  currentActorId,
  directAgent,
  isMainDirectRoom,
  room,
  tenantAgentItems,
  tenantId,
}: {
  readonly currentActorId?: string;
  readonly directAgent?: TeamHubTenantAgent;
  readonly isMainDirectRoom: boolean;
  readonly room: TeamHubRoom;
  readonly tenantAgentItems: readonly TeamHubTenantAgent[];
  readonly tenantId: string;
}) {
  const queryClient = useQueryClient();
  const [helperEditOpen, setHelperEditOpen] = useState(false);
  const [helperArchiveOpen, setHelperArchiveOpen] = useState(false);
  const [helperRestoreOpen, setHelperRestoreOpen] = useState(false);
  const [snippetDraft, setSnippetDraft] = useState<HelperSnippetDraft | null>(
    null,
  );

  const cachedRooms =
    queryClient.getQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(tenantId))
      ?.items ?? EMPTY_ROOMS;

  const directHelperProfile = useMemo(
    () =>
      isMainDirectRoom && directAgent && directAgent.agent_type !== "anotherme"
        ? resolveHelperProfile({
            agent: directAgent,
            currentActorId,
            directRoom: {
              ...room,
              latest_room_seq: 0,
              read_through_room_seq: 0,
              unread_mention_count: 0,
              unread_message_count: 0,
            },
          })
        : undefined,
    [currentActorId, directAgent, isMainDirectRoom, room],
  );

  const helperDirectory = useMemo(
    () =>
      snippetDraft
        ? buildHelperDirectory({
            agents: tenantAgentItems,
            currentActorId,
            rooms: cachedRooms,
          })
        : [],
    [cachedRooms, currentActorId, snippetDraft, tenantAgentItems],
  );

  const isHelperArchived = Boolean(
    isMainDirectRoom &&
    room.direct_peer_archived &&
    room.direct_peer?.kind === "agent",
  );
  const directHelperActorId =
    directAgent?.agent_type !== "anotherme"
      ? (directAgent?.actor.id ??
        (isHelperArchived ? room.direct_peer?.id : undefined))
      : undefined;
  const mountHelperWorkspace = Boolean(
    isMainDirectRoom &&
    directHelperActorId &&
    (isHelperArchived ||
      directHelperProfile?.purpose ||
      directHelperProfile?.archived ||
      helperEditOpen ||
      helperArchiveOpen ||
      helperRestoreOpen),
  );
  const handleSaveHelperSnippet = useCallback((draft: HelperSnippetDraft) => {
    setSnippetDraft(draft);
  }, []);

  return {
    cachedRooms,
    directHelperActorId,
    directHelperProfile,
    handleSaveHelperSnippet,
    helperArchiveOpen,
    helperDirectory,
    helperEditOpen,
    helperRestoreOpen,
    isHelperArchived,
    mountHelperWorkspace,
    setHelperArchiveOpen,
    setHelperEditOpen,
    setHelperRestoreOpen,
    setSnippetDraft,
    snippetDraft,
  };
}

export type RoomHelperSurfaceState = ReturnType<typeof useRoomHelperSurface>;

/** Lazy-loaded helper workspace strip & lifecycle dialogs for a Direct Helper Room. */
export function RoomHelperWorkspaceSlot({
  accountId,
  currentActorId,
  directAgent,
  isRunning,
  onOpenRoutines,
  onOpenTaskPanel,
  room,
  state,
  tenantAgentItems,
  tenantId,
}: {
  readonly accountId: string;
  readonly currentActorId?: string;
  readonly directAgent?: TeamHubTenantAgent;
  readonly isRunning: boolean;
  readonly onOpenRoutines: () => void;
  readonly onOpenTaskPanel: () => void;
  readonly room: TeamHubRoom;
  readonly state: RoomHelperSurfaceState;
  readonly tenantAgentItems: readonly TeamHubTenantAgent[];
  readonly tenantId: string;
}) {
  if (!state.mountHelperWorkspace || !state.directHelperActorId) {
    if (
      !directAgent ||
      directAgent.agent_type === "anotherme" ||
      state.isHelperArchived ||
      room.archived_at ||
      room.kind !== "direct" ||
      room.side_chat_of_room_id
    ) {
      return null;
    }
    const canEdit =
      currentActorId !== undefined &&
      directAgent.created_by.id === currentActorId &&
      directAgent.status !== "archived" &&
      !directAgent.archived_at;
    return (
      <ActiveGuardrailsPill
        agent={directAgent}
        canEdit={canEdit}
        embeddedInWorkspaceBar={false}
        roomId={room.id}
        tenantId={tenantId}
      />
    );
  }
  return (
    <Suspense fallback={null}>
      <LazyHelperRoomWorkspace
        accountId={accountId}
        agentActorId={state.directHelperActorId}
        archiveOpen={state.helperArchiveOpen}
        currentActorId={currentActorId}
        directAgent={directAgent}
        editOpen={state.helperEditOpen}
        isRunning={isRunning}
        onCloseArchive={() => state.setHelperArchiveOpen(false)}
        onCloseEdit={() => state.setHelperEditOpen(false)}
        onCloseRestore={() => state.setHelperRestoreOpen(false)}
        onOpenRestore={() => state.setHelperRestoreOpen(true)}
        onOpenRoutines={onOpenRoutines}
        onOpenTaskPanel={onOpenTaskPanel}
        restoreOpen={state.helperRestoreOpen}
        room={room}
        rooms={state.cachedRooms}
        tenantAgents={tenantAgentItems}
        tenantId={tenantId}
      />
    </Suspense>
  );
}

/** Lazy-loaded snippet save/create dialog triggered from message selection or overflow. */
export function RoomHelperSnippetDialogSlot({
  directAgent,
  state,
  tenantId,
}: {
  readonly directAgent?: TeamHubTenantAgent;
  readonly state: RoomHelperSurfaceState;
  readonly tenantId: string;
}) {
  if (!state.snippetDraft) return null;
  return (
    <Suspense fallback={null}>
      <LazyHelperSaveSnippetDialog
        defaultTargetActorId={
          directAgent?.agent_type !== "anotherme"
            ? directAgent?.actor.id
            : undefined
        }
        draft={state.snippetDraft}
        helpers={state.helperDirectory}
        onClose={() => state.setSnippetDraft(null)}
        tenantId={tenantId}
      />
    </Suspense>
  );
}

/**
 * Canonical capability boundary shared by both the topbar Agent identity capsule
 * and the sidebar `AgentRowMenu`, ensuring Another Me, non-creators, archived,
 * and busy Agents never expose misleading edit/archive/delete affordances.
 */
export function resolveAgentIdentityCapabilities({
  agent,
  currentActorId,
  isArchived = false,
  working = false,
}: {
  readonly agent?: TeamHubTenantAgent;
  readonly currentActorId?: string;
  readonly isArchived?: boolean;
  readonly working?: boolean;
}) {
  const isAnotherMe = agent?.agent_type === "anotherme";
  const isSponsorOwned =
    currentActorId !== undefined && agent?.created_by?.id === currentActorId;
  const archived =
    isArchived || agent?.status === "archived" || Boolean(agent?.archived_at);
  return {
    canArchiveHelper: isSponsorOwned && !isAnotherMe,
    canDeleteAgent: canDeleteTenantAgent(agent, currentActorId),
    canEditHelper: isSponsorOwned && !isAnotherMe && !archived && !working,
    canExportAgent: isSponsorOwned,
    canRenameAgent: isSponsorOwned && !archived && !working,
    isAnotherMe,
    isArchived: archived,
    isSponsorOwned,
  };
}

/**
 * Builds sectioned actions for the topbar Agent identity capsule menu:
 * assistant configuration/profile/teaching/export on top, and lifecycle
 * (archive/delete) anchored at the bottom with `voiceRisk: "never"`.
 */
export function buildAgentIdentityMenuSections({
  canDeleteAgent = false,
  canExportAgent = false,
  helperCanArchive = false,
  helperCanEdit = false,
  isArchived = false,
  onArchiveHelper,
  onDeleteAgent,
  onEditHelper,
  onExportAgent,
  onOpenAgentSettings,
  onRestoreHelper,
  onTeachTask,
  roomName,
  t,
}: {
  readonly canDeleteAgent?: boolean;
  readonly canExportAgent?: boolean;
  readonly helperCanArchive?: boolean;
  readonly helperCanEdit?: boolean;
  readonly isArchived?: boolean;
  readonly onArchiveHelper?: () => void;
  readonly onDeleteAgent?: () => void;
  readonly onEditHelper?: () => void;
  readonly onExportAgent?: () => void;
  readonly onOpenAgentSettings?: () => void;
  readonly onRestoreHelper?: () => void;
  readonly onTeachTask?: () => void;
  readonly roomName: string;
  readonly t: Translate;
}): MenuSection[] {
  const assistantItems: ActionMenuItem[] = [];
  if (helperCanEdit && onEditHelper) {
    assistantItems.push({
      description: t(roomSurfaceMessages.adjustAssistantSettingsDescription),
      icon: <Icon icon={SparklesIcon} size={14} />,
      id: "agent-adjust-settings",
      label: t(roomSurfaceMessages.adjustAssistantSettings),
      onSelect: onEditHelper,
    });
  } else if (onOpenAgentSettings) {
    assistantItems.push({
      description: t(roomSurfaceMessages.viewAssistantProfileDescription),
      icon: <Icon icon={InformationCircleIcon} size={14} />,
      id: "agent-view-profile",
      label: t(roomSurfaceMessages.viewAssistantProfile),
      onSelect: onOpenAgentSettings,
    });
  }
  if (!isArchived && onTeachTask) {
    assistantItems.push({
      icon: <Icon icon={PlayIcon} size={14} />,
      id: "agent-teach-task",
      label: t(teachTaskEntryMessages.actionLabel),
      onSelect: onTeachTask,
      shortcut: t(teachTaskEntryMessages.slashCommand),
    });
  }
  if (canExportAgent && onExportAgent) {
    assistantItems.push({
      icon: <Icon icon={Upload04Icon} size={14} />,
      id: "agent-export-config",
      label: t(roomSurfaceMessages.exportAssistantConfig),
      onSelect: onExportAgent,
      voiceRisk: "never",
    });
  }

  const lifecycleItems: ActionMenuItem[] = [];
  if (helperCanArchive) {
    if (isArchived && onRestoreHelper) {
      lifecycleItems.push({
        icon: <Icon icon={ArchiveRestoreIcon} size={14} />,
        id: "agent-restore",
        label: t(roomSurfaceMessages.restoreThisAssistant),
        onSelect: onRestoreHelper,
        voiceRisk: "never",
      });
    } else if (!isArchived && onArchiveHelper) {
      lifecycleItems.push({
        description: t(roomSurfaceMessages.archiveThisAssistantDescription),
        icon: <Icon icon={Archive02Icon} size={14} />,
        id: "agent-archive",
        label: t(roomSurfaceMessages.archiveThisAssistant),
        onSelect: onArchiveHelper,
        voiceRisk: "never",
      });
    }
  }
  if (canDeleteAgent && onDeleteAgent) {
    lifecycleItems.push({
      danger: true,
      icon: <Icon icon={Delete02Icon} size={14} />,
      id: "agent-delete",
      label: t(roomSurfaceMessages.deleteThisAssistant),
      onSelect: onDeleteAgent,
      voiceRisk: "never",
    });
  }

  const sections: MenuSection[] = [];
  if (assistantItems.length > 0) {
    sections.push({
      items: assistantItems,
      label: t(roomSurfaceMessages.agentMenuSection, { name: roomName }),
    });
  }
  if (lifecycleItems.length > 0) {
    sections.push({
      danger: true,
      items: lifecycleItems,
      label: t(roomSurfaceMessages.lifecycleSection),
    });
  }
  return sections;
}
