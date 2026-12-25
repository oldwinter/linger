import { cleanupMessages } from "./safe-cleanup-lingerx/safe-cleanup.messages";
import {
  type QueryClient,
  type QueryKey,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Add01Icon,
  AlarmClockIcon,
  Archive02Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  BellIcon,
  BellOffIcon,
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  Folder01Icon,
  Link01Icon,
  Moon02Icon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { tenantHelperOverviews } from "@/features/helpers/helper-overview";
import {
  buildAgentIdentityMenuSections,
  resolveAgentIdentityCapabilities,
} from "@/features/helpers/room-helper-host";
import { tenantLocalModelsQueryKey } from "@/features/local-models/local-models-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoomPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { RoomCopyStatus, useRoomClipboardCopy } from "./room-copy-feedback";
import { roomDialogMessages } from "./room-dialogs.messages";
import { roomListMessages } from "./room-list.messages";
import { roomSurfaceMessages } from "./room-surface.messages";
import {
  clearRoomMentionSnooze,
  muteRoomMention,
  roomMentionSnoozeUntil,
  setRoomMentionSnooze,
  unmuteRoomMention,
} from "./room-mention-snooze";
import {
  anotherMeQueryKey,
  requireRoomScope,
  roomMembersQueryOptions,
  roomQueriesKey,
  roomQueryKey,
  withRoomCapabilities,
  teamHubIdentityQueryOptions,
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryOptions,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "./room-queries";
import { roomChatPath } from "./room-routes";
import {
  markAllRoomsRead,
  markAllRoomsReadTargets,
  type MarkAllRoomsReadReport,
} from "./room-mark-all-read";
import { markRoomReadRequest, type RoomMarkReadTarget } from "./room-mark-read";
import {
  clearRoomSnooze,
  roomSnoozeUntil,
  setRoomSnooze,
  type RoomSnoozeChoice,
} from "./room-snooze";
import type { RoomSidebarCustomSection } from "./sidebar-organization/sidebar-organization-storage";

const SingleAgentExportDialog = lazy(async () => ({
  default: (
    await import("@/features/agents/package/agent-package-export-dialog")
  ).SingleAgentExportDialog,
}));

export interface RoomOrganizationMenuActions {
  canMoveDown: boolean;
  canMoveUp: boolean;
  currentCustomSectionId: string | null;
  customSections: readonly RoomSidebarCustomSection[];
  onCreateSectionForRoom: () => void;
  onMoveDown: () => void;
  onMoveToSection: (sectionId: string | null) => void;
  onMoveUp: () => void;
  showCustomSectionMoves?: boolean;
}

const AgentDeleteDialog = lazy(async () => ({
  default: (await import("./room-nav-agent-delete-dialog"))
    .RoomNavAgentDeleteDialog,
}));

export interface ContextMenuPoint {
  x: number;
  y: number;
}

/** Pinned Rooms lead their section, the most recently pinned first. */
export function pinnedFirst(rooms: TeamHubRoomListItem[]) {
  const pinned = rooms
    .filter((room) => room.pinned_at)
    .sort((left, right) =>
      (right.pinned_at ?? "").localeCompare(left.pinned_at ?? ""),
    );
  return [...pinned, ...rooms.filter((room) => !room.pinned_at)];
}

export function useRoomPin(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const queryKey = tenantRoomsQueryKey(tenantId);
  const applyPin = (roomId: string, pinnedAt: string | undefined) =>
    queryClient.setQueryData<TeamHubRoomPage>(queryKey, (current) =>
      current
        ? {
            ...current,
            items: current.items.map((room) =>
              room.id === roomId ? { ...room, pinned_at: pinnedAt } : room,
            ),
          }
        : current,
    );
  return useMutation({
    mutationFn: (intent: { pinned: boolean; roomId: string }) =>
      teamHubData(
        client.api.PUT("/v0/rooms/{roomId}/pin", {
          params: { path: { roomId: intent.roomId } },
          body: { pinned: intent.pinned },
        }),
      ),
    // The row moves at once; the server's pin time replaces the guess. An
    // in-flight list read is cancelled so it can't land on top of the guess.
    onMutate: async ({ pinned, roomId }) => {
      await queryClient.cancelQueries({ queryKey });
      applyPin(roomId, pinned ? new Date().toISOString() : undefined);
    },
    onSuccess: (state) => applyPin(state.room_id, state.pinned_at),
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });
}

/** Writes one Room's acknowledgement into the cached list. */
function applyRoomReadState(
  queryClient: QueryClient,
  queryKey: QueryKey,
  roomId: string,
  readThroughRoomSeq: number,
) {
  queryClient.setQueryData<TeamHubRoomPage>(queryKey, (current) =>
    current
      ? {
          ...current,
          items: current.items.map((room) =>
            room.id === roomId
              ? {
                  ...room,
                  read_through_room_seq: Math.max(
                    room.read_through_room_seq,
                    readThroughRoomSeq,
                  ),
                  unread_mention_count: 0,
                  unread_message_count: 0,
                }
              : room,
          ),
        }
      : current,
  );
}

/** Advances one Room's read cursor and clears its row without opening it. */
export function useRoomMarkRead(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const queryKey = tenantRoomsQueryKey(tenantId);
  return useMutation({
    mutationFn: (intent: RoomMarkReadTarget) =>
      markRoomReadRequest(client, intent),
    // A list read that started before the acknowledgement would otherwise land
    // stale counts on top of the new cursor.
    onMutate: () => queryClient.cancelQueries({ queryKey }),
    onSuccess: (state) =>
      applyRoomReadState(
        queryClient,
        queryKey,
        state.room_id,
        state.read_through_room_seq,
      ),
  });
}

export interface MarkAllRoomsReadResult extends MarkAllRoomsReadReport {
  readonly acknowledgedRoomIds: readonly string[];
  readonly failedRoomIds: readonly string[];
}

/**
 * Marks every unread Room read through the row's own request, a few at a time.
 * Each acknowledgement patches its row at once, and the report counts only what
 * TeamHub accepted, so a failed Room stays unread.
 */
export function useMarkAllRoomsRead(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const queryKey = tenantRoomsQueryKey(tenantId);
  const runningRef = useRef(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{
    completed: number;
    total: number;
  }>();
  const [report, setReport] = useState<MarkAllRoomsReadReport>();

  async function markAll(
    rooms: readonly TeamHubRoomListItem[],
  ): Promise<MarkAllRoomsReadResult | undefined> {
    const targets = markAllRoomsReadTargets(rooms);
    if (targets.length === 0 || runningRef.current) return undefined;
    runningRef.current = true;
    setRunning(true);
    setReport(undefined);
    setProgress({ completed: 0, total: targets.length });
    const acknowledgedRoomIds: string[] = [];
    try {
      await queryClient.cancelQueries({ queryKey });
      const nextReport = await markAllRoomsRead(
        targets,
        (target) => markRoomReadRequest(client, target),
        (settlement) => {
          if (settlement.acknowledgement) {
            acknowledgedRoomIds.push(settlement.acknowledgement.roomId);
            applyRoomReadState(
              queryClient,
              queryKey,
              settlement.acknowledgement.roomId,
              settlement.acknowledgement.readThroughRoomSeq,
            );
          }
          setProgress({
            completed: settlement.completed,
            total: settlement.total,
          });
        },
      );
      setReport(nextReport);
      const acknowledgedSet = new Set(acknowledgedRoomIds);
      const failedRoomIds = targets
        .map((target) => target.roomId)
        .filter((roomId) => !acknowledgedSet.has(roomId));
      return {
        ...nextReport,
        acknowledgedRoomIds,
        failedRoomIds,
      };
    } finally {
      runningRef.current = false;
      setRunning(false);
      setProgress(undefined);
    }
  }

  return { markAll, progress, report, running };
}

export function useRoomRename(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (intent: { name: string; roomId: string }) =>
      teamHubData(
        client.api.PATCH("/v0/rooms/{roomId}", {
          params: { path: { roomId: intent.roomId } },
          body: { name: intent.name },
        }),
      ).then((updated) => requireRoomScope(updated, tenantId, intent.roomId)),
    onSuccess: async (updated) => {
      // PATCH /v0/rooms/{roomId} omits `participation`, so update only when
      // the Room detail query is already cached and keep its participation.
      queryClient.setQueryData<TeamHubRoom>(
        roomQueryKey(tenantId, updated.id),
        (current) =>
          current
            ? {
                ...withRoomCapabilities(updated, current),
                participation: current.participation,
              }
            : current,
      );
      queryClient.setQueryData<TeamHubRoomPage>(
        tenantRoomsQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: current.items.map((room) =>
                  room.id === updated.id
                    ? { ...room, name: updated.name }
                    : room,
                ),
              }
            : current,
      );
      await queryClient.invalidateQueries({
        queryKey: tenantRoomsQueryKey(tenantId),
      });
    },
  });
}

export async function invalidateAgentProfileQueries(
  queryClient: QueryClient,
  tenantId: string,
) {
  await Promise.all([
    queryClient.invalidateQueries(tenantHelperOverviews(tenantId)),
    queryClient.invalidateQueries({
      queryKey: tenantActorsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentAvailabilityQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: anotherMeQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantLocalModelsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantRoomsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: roomQueriesKey(tenantId),
    }),
  ]);
}

export function useAgentRename(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const latestRevisionsRef = useRef(new Map<string, number>());

  const resolveExpectedRevision = (
    agentId: string,
    fallbackRevision: number,
  ): number => {
    let revision = fallbackRevision;
    const cachedAgents = queryClient.getQueryData<{
      items?: readonly TeamHubTenantAgent[];
    }>(tenantAgentsQueryKey(tenantId));
    const cachedRevision = Array.isArray(cachedAgents?.items)
      ? cachedAgents.items.find((agent) => agent?.actor?.id === agentId)
          ?.configuration_revision
      : undefined;
    if (typeof cachedRevision === "number" && cachedRevision > revision) {
      revision = cachedRevision;
    }
    const refreshedRevision = latestRevisionsRef.current.get(
      `${tenantId}:${agentId}`,
    );
    if (typeof refreshedRevision === "number" && refreshedRevision > revision) {
      revision = refreshedRevision;
    }
    return revision;
  };

  return useMutation({
    mutationFn: async (intent: {
      agentId: string;
      expectedConfigurationRevision: number;
      name: string;
    }) => {
      const expectedRevision = resolveExpectedRevision(
        intent.agentId,
        intent.expectedConfigurationRevision,
      );
      try {
        return await teamHubData(
          client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
            params: { path: { tenantId, agentId: intent.agentId } },
            body: {
              expected_configuration_revision: expectedRevision,
              name: intent.name,
            },
          }),
        );
      } catch (error) {
        if (error instanceof TeamHubError && error.status === 409) {
          try {
            const refreshed = await queryClient.fetchQuery({
              ...tenantAgentsQueryOptions(client, tenantId),
              staleTime: 0,
            });
            const freshRevision = Array.isArray(refreshed?.items)
              ? refreshed.items.find(
                  (agent) => agent?.actor?.id === intent.agentId,
                )?.configuration_revision
              : undefined;
            if (typeof freshRevision === "number") {
              latestRevisionsRef.current.set(
                `${tenantId}:${intent.agentId}`,
                freshRevision,
              );
            }
          } catch {
            // Best-effort refresh so retrying in place uses the latest revision.
          }
        }
        throw error;
      }
    },
    onSuccess: async (updated, intent) => {
      if (typeof updated?.configuration_revision === "number") {
        latestRevisionsRef.current.set(
          `${tenantId}:${intent.agentId}`,
          updated.configuration_revision,
        );
      }
      queryClient.setQueryData<TeamHubRoomPage>(
        tenantRoomsQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: current.items.map((room) =>
                  room.kind === "direct" &&
                  room.direct_peer?.id === intent.agentId
                    ? {
                        ...room,
                        name: intent.name,
                        direct_peer: {
                          ...room.direct_peer,
                          display_name: intent.name,
                        },
                      }
                    : room,
                ),
              }
            : current,
      );
      await invalidateAgentProfileQueries(queryClient, tenantId);
    },
  });
}

// Row actions sit flat until the pointer is on the icon itself (or its menu is
// open); the row's own hover tint is enough to announce them.
const roomNavActionClass =
  "flex size-8 shrink-0 items-center justify-center rounded-[7px] text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.075] hover:text-foreground aria-expanded:bg-foreground/[0.075] aria-expanded:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-10";

/** The row action, present only when the Room has a cursor to acknowledge. */
function roomMarkReadItems(
  markRead: ReturnType<typeof useRoomMarkRead>,
  roomId: string,
  throughRoomSeq: number | undefined,
  t: Translate,
): ActionMenuItem[] {
  if (throughRoomSeq === undefined) return [];
  return [
    {
      disabled: markRead.isPending,
      icon: <Icon icon={Tick02Icon} size={14} />,
      label: t(roomListMessages.markAsRead),
      onSelect: () => {
        if (markRead.isPending) return;
        markRead.reset();
        markRead.mutate({ roomId, throughRoomSeq });
      },
    },
  ];
}

/** Builds folded Rename / Move to section / Reorder items for row submenus. */
function buildOrganizationSubmenuChildren({
  organization,
  renameItem,
  t,
}: {
  organization: RoomOrganizationMenuActions;
  renameItem?: ActionMenuItem;
  t: Translate;
}): ActionMenuItem[] {
  const items: ActionMenuItem[] = [];
  if (renameItem) {
    items.push(renameItem);
  }
  const sectionItems: ActionMenuItem[] =
    organization.showCustomSectionMoves === false
      ? []
      : [
          ...organization.customSections.map((section, idx) => {
            const assigned = organization.currentCustomSectionId === section.id;
            return {
              disabled: assigned,
              icon: (
                <Icon icon={assigned ? Tick02Icon : Folder01Icon} size={14} />
              ),
              id: `section-${section.id}`,
              label: section.name,
              onSelect: () => organization.onMoveToSection(section.id),
              ...(idx === 0
                ? {
                    sectionLabelBefore: t(roomListMessages.moveToSection),
                    separatorBefore: items.length > 0,
                  }
                : {}),
            };
          }),
          ...(organization.currentCustomSectionId !== null
            ? [
                {
                  icon: <Icon icon={Cancel01Icon} size={14} />,
                  id: "section-remove",
                  label: t(roomListMessages.removeFromSection),
                  onSelect: () => organization.onMoveToSection(null),
                  ...(organization.customSections.length === 0
                    ? {
                        sectionLabelBefore: t(roomListMessages.moveToSection),
                        separatorBefore: items.length > 0,
                      }
                    : {}),
                  voiceRisk: "never" as const,
                },
              ]
            : []),
          {
            icon: <Icon icon={Add01Icon} size={14} />,
            id: "section-create",
            label: t(roomListMessages.newSectionEllipsis),
            onSelect: organization.onCreateSectionForRoom,
            ...(organization.customSections.length === 0 &&
            organization.currentCustomSectionId === null
              ? {
                  sectionLabelBefore: t(roomListMessages.moveToSection),
                  separatorBefore: items.length > 0,
                }
              : {}),
          },
        ];
  items.push(...sectionItems);
  items.push(
    {
      disabled: !organization.canMoveUp,
      icon: <Icon icon={ArrowUp01Icon} size={14} />,
      id: "order-move-up",
      label: t(roomListMessages.moveUp),
      onSelect: organization.onMoveUp,
      sectionLabelBefore: t(roomListMessages.reorderSubSection),
      separatorBefore: true,
    },
    {
      disabled: !organization.canMoveDown,
      icon: <Icon icon={ArrowDown01Icon} size={14} />,
      id: "order-move-down",
      label: t(roomListMessages.moveDown),
      onSelect: organization.onMoveDown,
    },
  );
  return items;
}

/** Browser-local mention/Room quieting submenu items folded under Do not disturb. */
function buildRoomQuietSubmenuItems({
  accountId,
  muted,
  roomId,
  roomSnoozed,
  snoozed,
  t,
}: {
  accountId?: string;
  muted: boolean;
  roomId: string;
  roomSnoozed: boolean;
  snoozed: boolean;
  t: Translate;
}): ActionMenuItem[] {
  function snooze(choice: "hour" | "morning") {
    const now = new Date();
    setRoomMentionSnooze(
      accountId,
      roomId,
      roomMentionSnoozeUntil(choice, now),
      now,
    );
  }
  function snoozeRoom(choice: RoomSnoozeChoice) {
    const now = new Date();
    setRoomSnooze(accountId, roomId, roomSnoozeUntil(choice, now), now);
  }
  const mentionItems: ActionMenuItem[] = muted
    ? [
        {
          icon: <Icon icon={BellIcon} size={14} />,
          id: "dnd-unmute-mentions",
          label: t(roomSurfaceMessages.dndUnmuteMentions),
          onSelect: () => unmuteRoomMention(accountId, roomId),
          sectionLabelBefore: t(roomListMessages.mentionRemindersSubSection),
        },
      ]
    : [
        {
          description: t(roomSurfaceMessages.dndMentions1HourDescription),
          icon: <Icon icon={Clock01Icon} size={14} />,
          id: "dnd-mentions-1h",
          label: t(roomSurfaceMessages.dndMentions1Hour),
          onSelect: () => snooze("hour"),
          sectionLabelBefore: t(roomListMessages.mentionRemindersSubSection),
        },
        {
          icon: <Icon icon={AlarmClockIcon} size={14} />,
          id: "dnd-mentions-morning",
          label: t(roomSurfaceMessages.dndMentionsUntilMorning),
          onSelect: () => snooze("morning"),
        },
        ...(snoozed
          ? [
              {
                icon: <Icon icon={BellIcon} size={14} />,
                id: "dnd-mentions-resume",
                label: t(roomSurfaceMessages.dndResumeMentions),
                onSelect: () =>
                  clearRoomMentionSnooze(accountId, roomId, new Date()),
              },
            ]
          : []),
        {
          icon: <Icon icon={BellOffIcon} size={14} />,
          id: "dnd-mentions-mute",
          label: t(roomSurfaceMessages.dndMuteMentionsAlways),
          onSelect: () => muteRoomMention(accountId, roomId, new Date()),
        },
      ];
  const roomItems: ActionMenuItem[] = roomSnoozed
    ? [
        {
          icon: <Icon icon={BellIcon} size={14} />,
          id: "dnd-room-show",
          label: t(roomSurfaceMessages.dndShowRoomAgain),
          onSelect: () => clearRoomSnooze(accountId, roomId, new Date()),
          sectionLabelBefore: t(roomListMessages.hideRoomSubSection),
          separatorBefore: true,
        },
      ]
    : [
        {
          description: t(roomSurfaceMessages.dndHideRoomDescription),
          icon: <Icon icon={Clock01Icon} size={14} />,
          id: "dnd-room-1h",
          label: t(roomSurfaceMessages.dndHideRoom1Hour),
          onSelect: () => snoozeRoom("hour"),
          sectionLabelBefore: t(roomListMessages.hideRoomSubSection),
          separatorBefore: true,
        },
        {
          icon: <Icon icon={Moon02Icon} size={14} />,
          id: "dnd-room-morning",
          label: t(roomSurfaceMessages.dndHideRoomUntilMorning),
          onSelect: () => snoozeRoom("morning"),
        },
      ];
  return [...mentionItems, ...roomItems];
}

function RoomMarkReadStatus({ failed }: { failed: boolean }) {
  const t = useT();
  if (!failed) return null;
  return (
    <span className="text-xs leading-4 text-app-danger" role="alert">
      {t(roomListMessages.markAsReadFailed)}
    </span>
  );
}

const frostedMenuClass = "room-nav-action-menu fixed z-[100]";
const frostedMenuItemClass = "room-nav-action-item min-h-9";
const frostedMenuSepClass = "room-nav-action-sep";

function cleanupAction(label: string, onSelect?: () => void): ActionMenuItem[] {
  return onSelect
    ? [
        {
          icon: <Icon icon={Archive02Icon} size={14} />,
          id: "cleanup-idle",
          label,
          onSelect,
          voiceRisk: "never",
        },
      ]
    : [];
}

/**
 * Collaboration Room row menu (Wave 3A): 3 clean sections (up to 8 top-level items)
 * with Mark as read / Pin / Copy link, Notifications & Do not disturb submenu,
 * Rename & organize submenu, and bottom Lifecycle danger section.
 */
export function RoomRowMenu({
  accountId,
  anchorPoint,
  markReadThrough,
  muted = false,
  onArchive,
  onCleanupSideChats,
  onOpenChange,
  onRequestDelete,
  onStartRename,
  onTogglePin,
  open,
  organization,
  room,
  roomSnoozed = false,
  snoozed = false,
  tenantId,
}: {
  accountId?: string;
  anchorPoint?: ContextMenuPoint | null;
  creatingSideChat?: boolean;
  markReadThrough?: number;
  muted?: boolean;
  onArchive?: () => void;
  onCleanupSideChats?: () => void;
  onCreateSideChat?: () => void;
  onOpenChange?: (open: boolean) => void;
  onRequestDelete: () => void;
  onStartRename: () => void;
  onTogglePin: () => void;
  open?: boolean;
  organization?: RoomOrganizationMenuActions;
  room: TeamHubRoomListItem;
  roomSnoozed?: boolean;
  snoozed?: boolean;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const markRead = useRoomMarkRead(tenantId);
  const link = useRoomClipboardCopy(() => roomChatPath(tenantId, room.id));
  const { data: identity } = useQuery(teamHubIdentityQueryOptions(client));
  const { data: members } = useQuery({
    ...roomMembersQueryOptions(client, tenantId, room.id),
    enabled: open !== false,
  });
  const currentActorId = (
    Array.isArray(identity?.actors) ? identity.actors : []
  ).find((actor) => actor.tenant_id === tenantId)?.id;
  const memberItems = Array.isArray(members?.items) ? members.items : undefined;
  const isOwner = memberItems
    ? memberItems.some(
        (member) =>
          member.actor?.id === currentActorId && member.role === "owner",
      )
    : currentActorId !== undefined && room.created_by?.id === currentActorId;
  const pinned = Boolean(room.pinned_at);

  const renameItem: ActionMenuItem = {
    disabled: !isOwner,
    icon: <Icon icon={PencilEdit02Icon} size={14} />,
    id: "room-rename",
    label: t(roomListMessages.rename),
    onSelect: onStartRename,
  };

  const quickItems: ActionMenuItem[] = [
    ...roomMarkReadItems(markRead, room.id, markReadThrough, t),
    {
      icon: pinned ? (
        <Icon icon={PinOffIcon} size={14} />
      ) : (
        <Icon icon={PinIcon} size={14} />
      ),
      id: "room-pin",
      label: t(pinned ? roomListMessages.unpin : roomListMessages.pin),
      onSelect: onTogglePin,
    },
    {
      icon: <Icon icon={Link01Icon} size={14} />,
      id: "room-copy-link",
      label: t(roomSurfaceMessages.copyRoomLink),
      onSelect: link.copy,
    },
  ];

  const organizeAndNotifyItems: ActionMenuItem[] = [
    ...cleanupAction(t(cleanupMessages.cleanup), onCleanupSideChats),
    {
      children: buildRoomQuietSubmenuItems({
        accountId,
        muted,
        roomId: room.id,
        roomSnoozed,
        snoozed,
        t,
      }),
      icon: <Icon icon={BellOffIcon} size={14} />,
      id: "room-notifications-dnd",
      label: t(roomListMessages.notificationsAndDnd),
    },
    organization
      ? {
          children: buildOrganizationSubmenuChildren({
            organization,
            renameItem,
            t,
          }),
          icon: <Icon icon={Folder01Icon} size={14} />,
          id: "room-rename-and-organize",
          label: t(roomListMessages.renameAndOrganize),
        }
      : renameItem,
  ];

  const lifecycleItems: ActionMenuItem[] = [
    ...(onArchive
      ? [
          {
            description: t(roomSurfaceMessages.archiveThisRoomDescription),
            icon: <Icon icon={Archive02Icon} size={14} />,
            id: "room-archive",
            label: t(roomSurfaceMessages.archiveThisRoom),
            onSelect: onArchive,
            voiceRisk: "never" as const,
          },
        ]
      : []),
    {
      danger: true,
      disabled: !isOwner,
      icon: <Icon icon={Delete02Icon} size={14} />,
      id: "room-delete",
      label: t(roomSurfaceMessages.deleteThisRoom),
      onSelect: onRequestDelete,
      voiceRisk: "never" as const,
    },
  ];

  const sections: MenuSection[] = [
    { items: quickItems, label: t(roomListMessages.quickActionsSection) },
    {
      items: organizeAndNotifyItems,
      label: t(roomListMessages.organizeAndNotificationsSection),
    },
    {
      danger: true,
      items: lifecycleItems,
      label: t(roomSurfaceMessages.lifecycleSection),
    },
  ];

  return (
    <>
      <RoomMarkReadStatus failed={markRead.isError} />
      <RoomCopyStatus state={link.state} />
      <ActionMenu
        anchorPoint={anchorPoint}
        buttonClassName={roomNavActionClass}
        itemClassName={frostedMenuItemClass}
        label={t(roomListMessages.moreActions, { name: room.name })}
        menuClassName={frostedMenuClass}
        onOpenChange={onOpenChange}
        open={open}
        placement="right-start"
        sections={sections}
        separatorClassName={frostedMenuSepClass}
      />
    </>
  );
}

/**
 * Agent chat row menu (Wave 3A): separates Conversation actions (Mark as read,
 * Pin, Copy link, Organize position submenu) from Assistant entity & Lifecycle
 * actions shared with the topbar identity capsule (`buildAgentIdentityMenuSections`).
 * Hides unavailable delete/archive controls instead of rendering disabled placeholders.
 */
export function AgentRowMenu({
  agentId,
  anchorPoint,
  anotherMeRoomId,
  markReadThrough,
  name,
  onAdjustHelper,
  onArchive,
  onCleanupSideChats,
  onArchiveHelper,
  onOpenChange,
  onStartRename,
  onTogglePin,
  onViewProfile,
  open,
  organization,
  pinned,
  roomId,
  tenantId,
  working = false,
}: {
  agentId: string | undefined;
  anchorPoint?: ContextMenuPoint | null;
  anotherMeRoomId?: string;
  creatingSideChat?: boolean;
  markReadThrough?: number;
  name: string;
  onAdjustHelper?: (registration: TeamHubTenantAgent) => void;
  onArchive?: () => void;
  onCleanupSideChats?: () => void;
  onArchiveHelper?: (registration: TeamHubTenantAgent) => void;
  onCreateSideChat?: () => void;
  onOpenChange?: (open: boolean) => void;
  onStartRename?: (registration: TeamHubTenantAgent) => void;
  onTogglePin: () => void;
  onViewProfile?: () => void;
  open?: boolean;
  organization?: RoomOrganizationMenuActions;
  pinned: boolean;
  roomId: string;
  tenantId: string;
  working?: boolean;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const { data: identity } = useQuery(teamHubIdentityQueryOptions(client));
  const { data: agents } = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: agentId !== undefined,
  });
  const currentActorId = (
    Array.isArray(identity?.actors) ? identity.actors : []
  ).find((actor) => actor.tenant_id === tenantId)?.id;
  const agentItems = Array.isArray(agents?.items) ? agents.items : [];
  const registration = agentItems.find((agent) => agent.actor?.id === agentId);
  const capabilities = resolveAgentIdentityCapabilities({
    agent: registration,
    currentActorId,
    working,
  });
  const link = useRoomClipboardCopy(() => roomChatPath(tenantId, roomId));
  const markRead = useRoomMarkRead(tenantId);

  const renameItem: ActionMenuItem | undefined =
    capabilities.isSponsorOwned && onStartRename && registration
      ? {
          disabled: !capabilities.canRenameAgent,
          icon: <Icon icon={PencilEdit02Icon} size={14} />,
          id: "agent-rename",
          label: t(roomListMessages.rename),
          onSelect: () => onStartRename(registration),
        }
      : undefined;

  const conversationItems: ActionMenuItem[] = [
    ...roomMarkReadItems(markRead, roomId, markReadThrough, t),
    {
      icon: pinned ? (
        <Icon icon={PinOffIcon} size={14} />
      ) : (
        <Icon icon={PinIcon} size={14} />
      ),
      id: "agent-pin",
      label: t(pinned ? roomListMessages.unpin : roomListMessages.pin),
      onSelect: onTogglePin,
    },
    {
      icon: <Icon icon={Link01Icon} size={14} />,
      id: "agent-copy-link",
      label: t(roomSurfaceMessages.copyRoomLink),
      onSelect: link.copy,
    },
    ...(organization
      ? [
          {
            children: buildOrganizationSubmenuChildren({
              organization,
              renameItem,
              t,
            }),
            icon: <Icon icon={Folder01Icon} size={14} />,
            id: "agent-organize-position",
            label: t(roomListMessages.organizePosition),
          },
        ]
      : []),
  ];

  const identitySections = buildAgentIdentityMenuSections({
    canDeleteAgent: capabilities.canDeleteAgent,
    canExportAgent: capabilities.canExportAgent,
    helperCanArchive: Boolean(
      !onArchive &&
      capabilities.canArchiveHelper &&
      registration &&
      onArchiveHelper,
    ),
    helperCanEdit: Boolean(
      capabilities.canEditHelper && registration && onAdjustHelper,
    ),
    isArchived: capabilities.isArchived,
    onArchiveHelper:
      registration && onArchiveHelper
        ? () => onArchiveHelper(registration)
        : undefined,
    onDeleteAgent: capabilities.canDeleteAgent
      ? () => setDeleting(true)
      : undefined,
    onEditHelper:
      registration && onAdjustHelper
        ? () => onAdjustHelper(registration)
        : undefined,
    onExportAgent: capabilities.canExportAgent
      ? () => setExporting(true)
      : undefined,
    onOpenAgentSettings: onViewProfile,
    roomName: name,
    t,
  });

  // Keep top-level items strictly <= 6 in every permission combination:
  // Conversation (<= 4: Mark as read, Pin, Copy link, Organize position ▸)
  // + Assistant (<= 1: single direct item or folded Manage assistant ▸ submenu)
  // + Lifecycle (<= 1: red Delete this assistant…, or Archive/Restore when Delete is absent).
  const assistantSection = identitySections.find((section) => !section.danger);
  const lifecycleSection = identitySections.find((section) => section.danger);
  const rawLifecycleItems: ActionMenuItem[] = [
    ...(onArchive
      ? [
          {
            description: t(roomSurfaceMessages.archiveThisRoomDescription),
            icon: <Icon icon={Archive02Icon} size={14} />,
            id: "room-archive",
            label: t(roomSurfaceMessages.archiveThisRoom),
            onSelect: onArchive,
            voiceRisk: "never" as const,
          },
        ]
      : []),
    ...(lifecycleSection?.items ?? []),
  ];
  const deleteLifecycleItem = rawLifecycleItems.find(
    (item) => item.id === "agent-delete",
  );
  const nonDeleteLifecycleItems = rawLifecycleItems.filter(
    (item) => item.id !== "agent-delete",
  );

  const assistantSubItems: ActionMenuItem[] = [
    ...cleanupAction(t(cleanupMessages.cleanup), onCleanupSideChats),
    ...(!organization && renameItem ? [renameItem] : []),
    ...(assistantSection?.items ?? []),
  ];
  const topLifecycleItems: ActionMenuItem[] = [];
  if (deleteLifecycleItem) {
    // Anchor red Delete at bottom while folding Archive/Restore into Manage assistant
    // so top-level stays strictly <= 6 and voiceRisk="never" is preserved.
    if (nonDeleteLifecycleItems.length > 0) {
      assistantSubItems.push(
        ...nonDeleteLifecycleItems.map((item, idx) =>
          idx === 0
            ? {
                ...item,
                sectionLabelBefore: t(roomSurfaceMessages.lifecycleSection),
                separatorBefore: assistantSubItems.length > 0,
              }
            : item,
        ),
      );
    }
    topLifecycleItems.push(deleteLifecycleItem);
  } else if (nonDeleteLifecycleItems.length > 1) {
    assistantSubItems.push(
      ...nonDeleteLifecycleItems.map((item, idx) =>
        idx === 0
          ? {
              ...item,
              sectionLabelBefore: t(roomSurfaceMessages.lifecycleSection),
              separatorBefore: assistantSubItems.length > 0,
            }
          : item,
      ),
    );
  } else {
    topLifecycleItems.push(...nonDeleteLifecycleItems);
  }

  const topAssistantItems: ActionMenuItem[] =
    assistantSubItems.length > 1
      ? [
          {
            children: assistantSubItems,
            icon: <Icon icon={SparklesIcon} size={14} />,
            id: "agent-manage",
            label: t(roomListMessages.manageAssistant),
          },
        ]
      : assistantSubItems;

  const sections: MenuSection[] = [
    {
      items: conversationItems,
      label: t(roomListMessages.conversationSection),
    },
    ...(topAssistantItems.length > 0
      ? [
          {
            items: topAssistantItems,
            label: t(roomSurfaceMessages.agentMenuSection, { name }),
          },
        ]
      : []),
    ...(topLifecycleItems.length > 0
      ? [
          {
            danger: true,
            items: topLifecycleItems,
            label: t(roomSurfaceMessages.lifecycleSection),
          },
        ]
      : []),
  ];

  return (
    <>
      <RoomMarkReadStatus failed={markRead.isError} />
      <RoomCopyStatus state={link.state} />
      <ActionMenu
        anchorPoint={anchorPoint}
        buttonClassName={roomNavActionClass}
        itemClassName={frostedMenuItemClass}
        label={t(roomListMessages.moreActions, { name })}
        menuClassName={frostedMenuClass}
        onOpenChange={onOpenChange}
        open={open}
        placement="right-start"
        sections={sections}
        separatorClassName={frostedMenuSepClass}
      />
      {deleting && agentId && registration
        ? // The row's action strip is pointer-events: none whenever the
          // pointer leaves the row, and that is inherited through the DOM
          // even by a top-layer dialog, so the dialog lives outside the row.
          createPortal(
            <Suspense fallback={null}>
              <AgentDeleteDialog
                agentId={agentId}
                fallbackRoomId={anotherMeRoomId}
                name={name}
                onClose={() => setDeleting(false)}
                tenantId={tenantId}
              />
            </Suspense>,
            document.body,
          )
        : null}
      {exporting && agentId && registration
        ? createPortal(
            <Suspense fallback={null}>
              <SingleAgentExportDialog
                agentId={agentId}
                agentName={name}
                onClose={() => setExporting(false)}
                tenantId={tenantId}
              />
            </Suspense>,
            document.body,
          )
        : null}
    </>
  );
}

/**
 * macOS Finder-style inline rename row that stays strictly inside the 2-line
 * sidebar row height (`min-h-14`): lifted white porcelain surface, borderless
 * auto-selected input on line 1, inline confirm/cancel icons, and whisper-quiet
 * keyboard micro-hint (or error) on line 2.
 */
export function NavRowInlineRename({
  avatar,
  initialName,
  storedName,
  onCancel,
  onCommit,
}: {
  avatar: ReactNode;
  initialName: string;
  /** Canonical stored name; typing it back counts as unchanged too. */
  storedName?: string;
  onCancel: () => void;
  onCommit: (nextName: string) => Promise<unknown>;
}) {
  const t = useT();
  const [draft, setDraft] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const cancelledRef = useRef(false);
  const savingRef = useRef(false);
  const lastFailedDraftRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
    const frame = requestAnimationFrame(() => {
      if (document.activeElement !== input && !cancelledRef.current) {
        input.focus();
        input.select();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  function cancel() {
    if (savingRef.current) return;
    cancelledRef.current = true;
    onCancel();
  }

  async function commit(source: "blur" | "explicit") {
    if (cancelledRef.current || savingRef.current) return;
    const trimmed = draft.trim();
    if (
      !trimmed ||
      trimmed === initialName ||
      (storedName !== undefined && trimmed === storedName)
    ) {
      cancelledRef.current = true;
      onCancel();
      return;
    }
    if (source === "blur" && trimmed === lastFailedDraftRef.current) {
      cancelledRef.current = true;
      onCancel();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(undefined);
    try {
      await onCommit(trimmed);
      cancelledRef.current = true;
      onCancel();
    } catch (cause) {
      lastFailedDraftRef.current = trimmed;
      const message =
        cause instanceof TeamHubError
          ? cause.code === "ROOM_NAME_TAKEN"
            ? t(roomDialogMessages.nameTaken)
            : cause.message
          : t(roomListMessages.renameFailed);
      setError(message);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div
      className="workspace-nav-row room-nav-row-renaming flex min-h-14 items-center gap-2 rounded-lg px-2 py-2"
      data-renaming="true"
      onBlur={(event) => {
        if (composingRef.current) return;
        if (!event.currentTarget.contains(event.relatedTarget)) {
          void commit("blur");
        }
      }}
    >
      {avatar}
      <span className="min-w-0 flex-1 px-1">
        <span className="flex items-center gap-1">
          <input
            aria-label={t(roomListMessages.renameChat, { name: initialName })}
            className="room-nav-rename-input min-w-0 flex-1"
            disabled={saving}
            maxLength={120}
            onChange={(event) => {
              setDraft(event.target.value);
              if (error) setError(undefined);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onKeyDown={(event) => {
              if (composingRef.current || isImeComposition(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void commit("explicit");
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancel();
              }
            }}
            ref={inputRef}
            type="text"
            value={draft}
          />
          <span className="flex shrink-0 items-center gap-0.5">
            <button
              aria-label={t(roomListMessages.saveRename)}
              className="room-nav-rename-btn room-nav-rename-btn-confirm"
              disabled={saving}
              onClick={() => void commit("explicit")}
              onMouseDown={(event) => event.preventDefault()}
              title={t(roomListMessages.saveRename)}
              type="button"
            >
              <Icon icon={Tick02Icon} size={12} />
            </button>
            <button
              aria-label={t(roomListMessages.cancelRename)}
              className="room-nav-rename-btn"
              disabled={saving}
              onClick={cancel}
              onMouseDown={(event) => event.preventDefault()}
              title={t(roomListMessages.cancelRename)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </span>
        </span>
        {error ? (
          <span
            className="mt-0.5 block truncate text-[11.5px] leading-4 text-destructive"
            role="alert"
            title={error}
          >
            {error}
          </span>
        ) : (
          <span className="mt-0.5 block truncate text-[11.5px] leading-4 text-muted-foreground/75">
            {t(roomListMessages.renameHint)}
          </span>
        )}
      </span>
    </div>
  );
}
