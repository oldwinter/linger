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
  Download01Icon,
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

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { tenantHelperOverviews } from "@/features/helpers/helper-overview";
import { helperUiMsg } from "@/features/helpers/ui.messages";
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

import { canDeleteTenantAgent } from "./members/agent-permissions";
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
            ? { ...updated, participation: current.participation }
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

/** Accessible keyboard/menu fallbacks for drag-and-drop ordering and sections. */
function roomOrganizationItems(
  organization: RoomOrganizationMenuActions | undefined,
  t: Translate,
  separatorBefore: boolean,
): ActionMenuItem[] {
  if (!organization) return [];
  const sectionChildren: ActionMenuItem[] = [
    ...organization.customSections.map((section) => {
      const assigned = organization.currentCustomSectionId === section.id;
      return {
        disabled: assigned,
        icon: <Icon icon={assigned ? Tick02Icon : Folder01Icon} size={14} />,
        label: section.name,
        onSelect: () => organization.onMoveToSection(section.id),
      };
    }),
    ...(organization.currentCustomSectionId !== null
      ? [
          {
            icon: <Icon icon={Cancel01Icon} size={14} />,
            label: t(roomListMessages.removeFromSection),
            onSelect: () => organization.onMoveToSection(null),
            separatorBefore: organization.customSections.length > 0,
            voiceRisk: "never" as const,
          },
        ]
      : []),
    {
      icon: <Icon icon={Add01Icon} size={14} />,
      label: t(roomListMessages.newSectionEllipsis),
      onSelect: organization.onCreateSectionForRoom,
      separatorBefore:
        organization.customSections.length > 0 ||
        organization.currentCustomSectionId !== null,
    },
  ];
  return [
    {
      disabled: !organization.canMoveUp,
      icon: <Icon icon={ArrowUp01Icon} size={14} />,
      label: t(roomListMessages.moveUp),
      onSelect: organization.onMoveUp,
      separatorBefore,
    },
    {
      disabled: !organization.canMoveDown,
      icon: <Icon icon={ArrowDown01Icon} size={14} />,
      label: t(roomListMessages.moveDown),
      onSelect: organization.onMoveDown,
    },
    {
      children: sectionChildren,
      icon: <Icon icon={Folder01Icon} size={14} />,
      label: t(roomListMessages.moveToSection),
    },
  ];
}

/** Browser-local mention/Room quieting menu items shared by Room row menus. */
function roomQuietItems({
  accountId,
  muted,
  roomId,
  roomSnoozed,
  separatorBefore,
  snoozed,
  t,
}: {
  accountId?: string;
  muted: boolean;
  roomId: string;
  roomSnoozed: boolean;
  separatorBefore: boolean;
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
          label: t(roomListMessages.unmuteMentions),
          onSelect: () => unmuteRoomMention(accountId, roomId),
          separatorBefore: true,
        },
      ]
    : [
        {
          icon: <Icon icon={Clock01Icon} size={14} />,
          label: t(roomListMessages.snoozeMentionsFor1Hour),
          onSelect: () => snooze("hour"),
          separatorBefore,
        },
        {
          icon: <Icon icon={AlarmClockIcon} size={14} />,
          label: t(roomListMessages.snoozeMentionsUntilTomorrowMorning),
          onSelect: () => snooze("morning"),
        },
        ...(snoozed
          ? [
              {
                icon: <Icon icon={BellOffIcon} size={14} />,
                label: t(roomListMessages.turnOffSnoozing),
                onSelect: () =>
                  clearRoomMentionSnooze(accountId, roomId, new Date()),
                separatorBefore: true,
              },
            ]
          : []),
      ];
  const roomItems: ActionMenuItem[] = roomSnoozed
    ? [
        {
          icon: <Icon icon={BellIcon} size={14} />,
          label: t(roomListMessages.bringRoomBack),
          onSelect: () => clearRoomSnooze(accountId, roomId, new Date()),
          separatorBefore: true,
        },
      ]
    : [
        {
          icon: <Icon icon={Clock01Icon} size={14} />,
          label: t(roomListMessages.snoozeRoomFor1Hour),
          onSelect: () => snoozeRoom("hour"),
          separatorBefore: true,
        },
        {
          icon: <Icon icon={Moon02Icon} size={14} />,
          label: t(roomListMessages.snoozeRoomUntilTomorrowMorning),
          onSelect: () => snoozeRoom("morning"),
        },
      ];
  return [
    ...mentionItems,
    ...roomItems,
    ...(muted
      ? []
      : [
          {
            icon: <Icon icon={BellOffIcon} size={14} />,
            label: t(roomListMessages.muteMentions),
            onSelect: () => muteRoomMention(accountId, roomId, new Date()),
            separatorBefore: true,
          },
        ]),
  ];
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
const frostedMenuItemClass = "room-nav-action-item";
const frostedMenuSepClass = "room-nav-action-sep";

/**
 * Collaboration Room row menu: Pin/Unpin, Rename, mark-as-read, sidebar
 * organization, mention/Room quieting, Archive, and Delete Room.
 */
export function RoomRowMenu({
  accountId,
  anchorPoint,
  creatingSideChat = false,
  markReadThrough,
  muted = false,
  onArchive,
  onCreateSideChat,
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

  return (
    <>
      <RoomMarkReadStatus failed={markRead.isError} />
      <ActionMenu
        anchorPoint={anchorPoint}
        buttonClassName={roomNavActionClass}
        itemClassName={frostedMenuItemClass}
        items={[
          ...(onCreateSideChat
            ? [
                {
                  disabled: creatingSideChat,
                  icon: <Icon icon={Add01Icon} size={14} />,
                  label: t(roomListMessages.newSideChat),
                  onSelect: onCreateSideChat,
                },
              ]
            : []),
          {
            icon: pinned ? (
              <Icon icon={PinOffIcon} size={14} />
            ) : (
              <Icon icon={PinIcon} size={14} />
            ),
            label: t(pinned ? roomListMessages.unpin : roomListMessages.pin),
            onSelect: onTogglePin,
            separatorBefore: Boolean(onCreateSideChat),
          },
          {
            disabled: !isOwner,
            icon: <Icon icon={PencilEdit02Icon} size={14} />,
            label: t(roomListMessages.rename),
            onSelect: onStartRename,
          },
          ...roomMarkReadItems(markRead, room.id, markReadThrough, t),
          ...roomOrganizationItems(organization, t, true),
          ...roomQuietItems({
            accountId,
            muted,
            roomId: room.id,
            roomSnoozed,
            separatorBefore: true,
            snoozed,
            t,
          }),
          ...(onArchive
            ? [
                {
                  icon: <Icon icon={Archive02Icon} size={14} />,
                  label: t(roomListMessages.archiveRoomAction),
                  onSelect: onArchive,
                  separatorBefore: true,
                  voiceRisk: "never" as const,
                },
              ]
            : []),
          {
            danger: true,
            disabled: !isOwner,
            icon: <Icon icon={Delete02Icon} size={14} />,
            label: t(roomListMessages.deleteRoom),
            onSelect: onRequestDelete,
            separatorBefore: !onArchive,
            voiceRisk: "never",
          },
        ]}
        label={t(roomListMessages.moreActions, { name: room.name })}
        menuClassName={frostedMenuClass}
        onOpenChange={onOpenChange}
        open={open}
        placement="right-start"
        separatorClassName={frostedMenuSepClass}
      />
    </>
  );
}

/**
 * A Room's quieting choices. Both are this browser's display decisions for the
 * Account, so the menu writes nothing to the server. Mention snoozing quietens
 * notifications; Room snoozing hides the row until it ends. A muted Room offers
 * only Unmute, and Off appears only while the Room's mentions are snoozed.
 */
export function RoomMentionMenu({
  accountId,
  markReadThrough,
  muted,
  name,
  onArchive,
  organization,
  roomId,
  roomSnoozed,
  snoozed,
  tenantId,
}: {
  accountId?: string;
  markReadThrough?: number;
  muted: boolean;
  name: string;
  onArchive?: () => void;
  organization?: RoomOrganizationMenuActions;
  roomId: string;
  roomSnoozed: boolean;
  snoozed: boolean;
  tenantId: string;
}) {
  const markRead = useRoomMarkRead(tenantId);
  const t = useT();
  const items: ActionMenuItem[] = [
    ...roomMarkReadItems(markRead, roomId, markReadThrough, t),
    ...roomOrganizationItems(organization, t, markReadThrough !== undefined),
    ...roomQuietItems({
      accountId,
      muted,
      roomId,
      roomSnoozed,
      separatorBefore: Boolean(organization),
      snoozed,
      t,
    }),
    ...(onArchive
      ? [
          {
            icon: <Icon icon={Archive02Icon} size={14} />,
            label: t(roomListMessages.archiveRoomAction),
            onSelect: onArchive,
            separatorBefore: true,
            voiceRisk: "never" as const,
          },
        ]
      : []),
  ];
  return (
    <>
      <RoomMarkReadStatus failed={markRead.isError} />
      <ActionMenu
        buttonClassName={roomNavActionClass}
        items={items}
        label={t(roomListMessages.moreActions, { name })}
        placement="right-start"
      />
    </>
  );
}

/**
 * Agent chat row menu: Pin/Unpin, Rename, Copy Room link, mark-as-read,
 * sidebar organization, Archive, and Delete Agent.
 */
export function AgentRowMenu({
  agentId,
  anchorPoint,
  anotherMeRoomId,
  creatingSideChat = false,
  markReadThrough,
  name,
  onAdjustHelper,
  onArchive,
  onArchiveHelper,
  onCreateSideChat,
  onOpenChange,
  onStartRename,
  onTogglePin,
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
  onArchiveHelper?: (registration: TeamHubTenantAgent) => void;
  onCreateSideChat?: () => void;
  onOpenChange?: (open: boolean) => void;
  onStartRename?: (registration: TeamHubTenantAgent) => void;
  onTogglePin: () => void;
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
  const canDelete = canDeleteTenantAgent(registration, currentActorId);
  const canExport =
    currentActorId !== undefined &&
    registration?.created_by?.id === currentActorId;
  const canRename =
    Boolean(onStartRename) &&
    currentActorId !== undefined &&
    registration?.created_by?.id === currentActorId &&
    !working;
  const canAdjustHelper =
    Boolean(onAdjustHelper) &&
    currentActorId !== undefined &&
    registration?.created_by?.id === currentActorId &&
    registration?.agent_type !== "anotherme" &&
    !working;
  const canArchiveHelper =
    Boolean(onArchiveHelper) &&
    !onArchive &&
    currentActorId !== undefined &&
    registration?.created_by?.id === currentActorId &&
    registration?.agent_type !== "anotherme";
  const link = useRoomClipboardCopy(() => roomChatPath(tenantId, roomId));
  const markRead = useRoomMarkRead(tenantId);
  return (
    <>
      <RoomMarkReadStatus failed={markRead.isError} />
      <RoomCopyStatus state={link.state} />
      <ActionMenu
        anchorPoint={anchorPoint}
        buttonClassName={roomNavActionClass}
        itemClassName={frostedMenuItemClass}
        items={[
          ...(onCreateSideChat
            ? [
                {
                  disabled: creatingSideChat,
                  icon: <Icon icon={Add01Icon} size={14} />,
                  label: t(roomListMessages.newSideChat),
                  onSelect: onCreateSideChat,
                },
              ]
            : []),
          {
            icon: pinned ? (
              <Icon icon={PinOffIcon} size={14} />
            ) : (
              <Icon icon={PinIcon} size={14} />
            ),
            label: t(pinned ? roomListMessages.unpin : roomListMessages.pin),
            onSelect: onTogglePin,
            separatorBefore: Boolean(onCreateSideChat),
          },
          {
            disabled: !canRename,
            icon: <Icon icon={PencilEdit02Icon} size={14} />,
            label: t(roomListMessages.rename),
            onSelect: () => {
              if (registration) onStartRename?.(registration);
            },
          },
          ...(canAdjustHelper && registration && onAdjustHelper
            ? [
                {
                  icon: <Icon icon={SparklesIcon} size={14} />,
                  label: t(helperUiMsg.adjustHelperAction),
                  onSelect: () => onAdjustHelper(registration),
                },
              ]
            : []),
          {
            icon: <Icon icon={Link01Icon} size={14} />,
            label: t(roomSurfaceMessages.copyRoomLink),
            onSelect: link.copy,
          },
          ...(canExport
            ? [
                {
                  icon: <Icon icon={Download01Icon} size={14} />,
                  label: t(roomListMessages.exportAgent),
                  onSelect: () => setExporting(true),
                  voiceRisk: "never" as const,
                },
              ]
            : []),
          ...roomMarkReadItems(markRead, roomId, markReadThrough, t),
          ...roomOrganizationItems(organization, t, true),
          ...(onArchive
            ? [
                {
                  icon: <Icon icon={Archive02Icon} size={14} />,
                  label: t(roomListMessages.archiveRoomAction),
                  onSelect: onArchive,
                  separatorBefore: true,
                  voiceRisk: "never" as const,
                },
              ]
            : canArchiveHelper && registration && onArchiveHelper
              ? [
                  {
                    icon: <Icon icon={Archive02Icon} size={14} />,
                    label: t(helperUiMsg.archiveHelperAction),
                    onSelect: () => onArchiveHelper(registration),
                    separatorBefore: true,
                    voiceRisk: "never" as const,
                  },
                ]
              : []),
          {
            danger: true,
            disabled: !canDelete,
            icon: <Icon icon={Delete02Icon} size={14} />,
            voiceRisk: "never",
            label: t(roomListMessages.deleteAgent),
            onSelect: () => setDeleting(true),
            separatorBefore: !onArchive && !canArchiveHelper,
          },
        ]}
        label={t(roomListMessages.moreActions, { name })}
        menuClassName={frostedMenuClass}
        onOpenChange={onOpenChange}
        open={open}
        placement="right-start"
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
