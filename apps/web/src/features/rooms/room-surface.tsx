import {
  type InfiniteData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  Activity01Icon,
  AlarmClockIcon,
  Archive02Icon,
  ArchiveRestoreIcon,
  BellIcon,
  BellOffIcon,
  CheckListIcon,
  Clock01Icon,
  Delete02Icon,
  Folder01Icon,
  GitBranchIcon,
  Login01Icon,
  Logout01Icon,
  Moon02Icon,
  PinIcon,
  Search01Icon,
  Share08Icon,
  SidebarRightIcon,
  StopIcon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Await,
  Outlet,
  useLoaderData,
  useLocation,
  useMatch,
  useNavigate,
  useOutletContext,
  useParams,
  useSearchParams,
} from "react-router";

import type { ActionMenuItem } from "@/components/ui/action-menu";
import type { HelperPurpose } from "@/features/helpers/profile";
import {
  buildAgentIdentityMenuSections,
  RoomHelperSnippetDialogSlot,
  RoomHelperWorkspaceSlot,
  useRoomHelperSurface,
} from "@/features/helpers/room-helper-host";
import { resolveLayoutPolicyFromContext } from "./interface-mode/layout-policy";
import { useEverydayWorkingFolderMenuAction } from "./interface-mode/working-folder-entry";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import { useCloseDepartedProfile } from "./close-departed-profile";
import { RouteContentBoundary } from "@/features/rooms/route-content-boundary";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { cn } from "@/lib/cn";
import type {
  RoomShellOutletContext,
  SearchRoomScope,
} from "@/features/search/room-search-scope";
import {
  isMacLikePlatform,
  useRoomSearchShortcut,
} from "@/features/search/search-shortcut";
import { useRoomTeachTask } from "@/features/teach-task/entry";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";
import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type { RoomRealtimeStatus } from "@/features/teamhub/event-transport";
import type {
  TeamHubActor,
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubRoomPage,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import { ChannelRoomHeaderBreadcrumb } from "./side-chat/another-me-channels-lingerx/channel-room-header-breadcrumb";

import {
  RoomCollaborationScope,
  RoomPanelSidebarFallback,
} from "./room-surface-slots";
import { RoomRealtimeSync } from "./chat/room-realtime-sync";
import { PinnedMessagesControl } from "./chat/message-pins/pinned-messages-control";
import { handOffPath } from "./hand-off";
import { rememberLastRoom } from "./last-room";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { canDeleteTenantAgent } from "./members/agent-permissions";
import { RoomHeaderIdentityPill } from "./room-header-identity";
import { useAgentComputerDirectory } from "./use-agent-computer-directory";
import {
  RoomChromeProvider,
  type RoomOutletContext,
} from "./room-connectivity";
import { RoomHeaderMenu } from "./room-header-menu";
import { privacyMessages } from "./privacy-hold-lingerx/privacy-hold.messages";
import {
  clearRoomMentionSnooze,
  isRoomMentionMuted,
  muteRoomMention,
  roomMentionSnoozeUntil,
  setRoomMentionSnooze,
  unmuteRoomMention,
  useRoomMentionMute,
  useRoomMentionSnooze,
} from "./room-mention-snooze";
import { requireRoomRouteParam } from "./room-route-params";
import {
  documentQueryKey,
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomMessagesQueryKey,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryKey,
} from "./room-queries";
import {
  clearRoomSnooze,
  roomSnoozeUntil,
  setRoomSnooze,
  useRoomSnooze,
} from "./room-snooze";
import { selectAutoOpenMessageFile } from "./auto-open-message-file";
import { isArchivableRoom, useRoomArchive } from "./use-room-archive";
import { stepOutPath } from "./step-out";
import { readSourceJumpNonce } from "./source-jump";
import {
  useRoomPanelSidebar,
  useRequestedRoomTool,
  useDetailPanelFocusReturn,
} from "./use-room-panel-sidebar";
import { useRecordPanelDocumentOpen } from "./use-record-panel-document-open";

import { useRoomPresence } from "./use-room-presence";
import { readPanelTabState } from "./task-sidebar/panel-tab-store";
import { useSyncAgentInfoPanelTitle } from "./use-sync-agent-info-panel-title";
import {
  PANEL_COLLECTION_TAB_IDS,
  PANEL_COLLECTION_TAB_TITLES,
  panelTabKey,
} from "./task-sidebar/panel-tab-types";
import {
  readAgentTaskSidebarPinned,
  writeAgentTaskSidebarPinned,
} from "./task-sidebar/agent-task-sidebar/agent-task-sidebar-storage";
import { PANEL_SIDEBAR_OVERLAY_BREAKPOINT } from "./task-sidebar/panel-width";
import { AuthenticatedRouteLoading } from "./route-loading-surface";
import { RoomPresentationBoundary } from "./room-presentation-boundary";
import { MobileNavigationButton } from "./mobile-navigation";
import { composerArbiterMessages } from "./chat/composer-arbiter-lingerx/composer-arbiter-lingerx.messages";
import { roomSurfaceMessages } from "./room-surface.messages";
import { roomWorkPath } from "./room-work";
import { resolveSideChatDisplayTitle } from "./side-chat/clarity-lingerx/side-chat-title-model";
import { SideChatStrip } from "./side-chat/side-chat-strip";
import { sideChatMessages } from "./side-chat/side-chat.messages";
import {
  createRoomSideChat,
  invalidateRoomSideChats,
  roomSideChatsQueryOptions,
} from "./side-chat/side-chat-queries";
import { useRoomBtwCabin } from "./side-chat/use-room-btw-cabin";
import { useSideChatShortcut } from "./side-chat/side-chat-shortcut";
import { steerRunPath } from "./steer-run";
import { RoomResourceCapsule } from "@/features/resource-manager/shell-topbar-capsules";
import { useRoomActivity } from "./use-room-activity";

// Share the after-chat warmup and immediate-open import. A warmed module renders
// directly, avoiding React.lazy's first-render Suspense delay.
type RoomTaskSidebarModule = typeof import("./task-sidebar/room-task-sidebar");
let loadedRoomTaskSidebar: RoomTaskSidebarModule["RoomTaskSidebar"] | undefined;
let roomTaskSidebarModule: Promise<RoomTaskSidebarModule> | undefined;
function loadRoomTaskSidebar() {
  roomTaskSidebarModule ??= import("./task-sidebar/room-task-sidebar").then(
    (module) => {
      loadedRoomTaskSidebar = module.RoomTaskSidebar;
      return module;
    },
  );
  return roomTaskSidebarModule;
}
function prefetchRoomTaskSidebar() {
  // Opening still surfaces a failed import through the route error boundary.
  void loadRoomTaskSidebar().catch(() => {});
}
const LazyRoomTaskSidebar = lazy(async () => ({
  default: (await loadRoomTaskSidebar()).RoomTaskSidebar,
}));

const LazyCreateBranch = lazy(async () => ({
  default: (await import("./side-chat/chat-branch")).CreateBranchDialog,
}));
const LazyCompareBranch = lazy(async () => ({
  default: (await import("./side-chat/chat-branch")).CompareBranchDialog,
}));

const LazyRoomDeleteDialog = lazy(async () => ({
  default: (await import("./room-delete-dialog")).RoomDeleteDialog,
}));

const LazySingleAgentExportDialog = lazy(async () => ({
  default: (
    await import("@/features/agents/package/agent-package-export-dialog")
  ).SingleAgentExportDialog,
}));

const LazyAgentDeleteDialog = lazy(async () => ({
  default: (await import("./room-nav-agent-delete-dialog"))
    .RoomNavAgentDeleteDialog,
}));

const LazyBtwSideCabin = lazy(async () => ({
  default: (await import("./side-chat/btw-side-cabin")).BtwSideCabin,
}));

// Keep chat message catalogs and computer-readiness helpers out of the initial
// Room shell chunk; only Another Me direct Rooms can show this indicator.
const LazyAnotherMeBackgroundFailureBanner = lazy(async () => ({
  default: (await import("./chat/another-me-background-failure-banner"))
    .AnotherMeBackgroundFailureBanner,
}));
const LazyRoomEventUpgradeBanner = lazy(async () => ({
  default: (await import("./chat/room-event-upgrade-banner"))
    .RoomEventUpgradeBanner,
}));

function RoomPanelSidebar(
  props: Parameters<
    typeof import("./task-sidebar/room-task-sidebar").RoomTaskSidebar
  >[0],
) {
  // Keep the component identity for this open session. Switching from lazy to
  // the loaded export after commit would remount the panel and replay its reveal.
  const [Sidebar] = useState(
    () => loadedRoomTaskSidebar ?? LazyRoomTaskSidebar,
  );
  return <Sidebar {...props} />;
}

// The member list and profile open only on request, so they stay out of the
// first load.
const ActorProfilePanel = lazy(async () => ({
  default: (await import("./members/actor-profile")).ActorProfilePanel,
}));

export { LazyRoomChat, preloadRoomChat } from "./room-chat-loader";

const EMPTY_ACTORS: TeamHubActor[] = [];
const EMPTY_TENANT_AGENTS: TeamHubTenantAgent[] = [];
const EMPTY_AVAILABILITY: TeamHubTenantAgentAvailabilitySnapshot[] = [];

export function RoomSurface() {
  const queryClient = useQueryClient();
  const location = useLocation();
  const params = useParams();
  const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
  const roomId = requireRoomRouteParam(params.roomId, "Room");
  const { client } = useTeamHubRuntime();
  // Runs before the Room bootstrap resolves so preparation starts as early as possible.
  useRoomPresence(client, roomId);
  const loaderData = useLoaderData();

  if (loaderData?.bootstrap && loaderData.initialRoomSeq === undefined) {
    return (
      <RoomPresentationBoundary
        key={`${tenantId}:${roomId}`}
        presentation={loaderData.presentation ?? loaderData.bootstrap}
        fallback={
          <AuthenticatedRouteLoading
            pathname={location.pathname}
            rooms={
              queryClient.getQueryData<TeamHubRoomPage>(
                tenantRoomsQueryKey(tenantId),
              )?.items ?? []
            }
          />
        }
      >
        {(bootstrap) => (
          <RoomSurfaceContent
            bootstrap={bootstrap}
            pendingBootstrap={loaderData.bootstrap}
            key={`${tenantId}:${roomId}`}
            roomId={roomId}
            tenantId={tenantId}
          />
        )}
      </RoomPresentationBoundary>
    );
  }

  return (
    <RoomSurfaceContent
      bootstrap={loaderData}
      pendingBootstrap={loaderData?.bootstrap}
      key={`${tenantId}:${roomId}`}
      roomId={roomId}
      tenantId={tenantId}
    />
  );
}

interface RoomSurfaceContentProps {
  bootstrap?: { initialRoomSeq?: number };
  pendingBootstrap?: Promise<{ initialRoomSeq: number }>;
  roomId: string;
  tenantId: string;
}

function RoomSurfaceContent({
  bootstrap,
  pendingBootstrap,
  roomId,
  tenantId,
}: RoomSurfaceContentProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const shell = useOutletContext<RoomShellOutletContext | undefined>();
  const { runningRoomIds } = useRoomActivity(tenantId, true);
  const t = useT();
  const [searchParams, setSearchParams] = useSearchParams();
  const isChatView = Boolean(useMatch("/t/:tenantId/rooms/:roomId/chat"));
  const { data: room } = useSuspenseQuery(
    roomQueryOptions(client, tenantId, roomId),
  );
  const { data: members } = useSuspenseQuery(
    roomMembersQueryOptions(client, tenantId, roomId),
  );
  const closeDepartedProfile = useCallback(() => {
    setSearchParams((current) => roomProfileSearchParams(current));
  }, [setSearchParams]);
  const memberItems = Array.isArray(members?.items) ? members.items : [];
  useCloseDepartedProfile(
    searchParams.get("profile"),
    memberItems.map((member) => member.actor.id),
    closeDepartedProfile,
  );
  const { data: messageHistory } = useSuspenseInfiniteQuery(
    roomMessagesInfiniteQueryOptions(client, tenantId, roomId),
  );
  const { data: identity } = useSuspenseQuery(
    teamHubIdentityQueryOptions(client),
  );
  const { data: actors } = useQuery(tenantActorsQueryOptions(client, tenantId));
  const { data: tenantAgents } = useQuery(
    tenantAgentsQueryOptions(client, tenantId),
  );
  const { data: tenantAgentAvailability } = useQuery(
    tenantAgentAvailabilityQueryOptions(client, tenantId),
  );
  const actorItems = Array.isArray(actors?.items) ? actors.items : EMPTY_ACTORS;
  const tenantAgentItems = Array.isArray(tenantAgents?.items)
    ? tenantAgents.items
    : EMPTY_TENANT_AGENTS;
  const availabilityItems = Array.isArray(tenantAgentAvailability?.items)
    ? tenantAgentAvailability.items
    : EMPTY_AVAILABILITY;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [exportAgentOpen, setExportAgentOpen] = useState(false);
  const [deleteAgentOpen, setDeleteAgentOpen] = useState(false);
  const [panelLoadingRevealed, setPanelLoadingRevealed] = useState(false);
  const revealPanelLoading = useCallback(
    () => setPanelLoadingRevealed(true),
    [],
  );
  const markPanelReady = useCallback(() => setPanelLoadingRevealed(false), []);
  const [realtimeStatus, setRealtimeStatus] =
    useState<RoomRealtimeStatus>("catching-up");
  const [initialRoomSeq] = useState(
    () =>
      bootstrap?.initialRoomSeq ??
      messageHistory.pages[0]?.snapshot_room_seq ??
      0,
  );
  const [lastAppliedRoomSeq, setLastAppliedRoomSeq] = useState(initialRoomSeq);
  const { messagePresentations, recordMessagePresentation } =
    useRoomMessagePresentations();
  const roomLayoutRef = useRef<HTMLDivElement>(null);
  const roomSurfaceRef = useRef<HTMLElement>(null);
  const currentActorId = (
    Array.isArray(identity.actors) ? identity.actors : []
  ).find((actor) => actor.tenant_id === tenantId)?.id;
  const profileActor = actorItems.find(
    (actor) => actor.id === searchParams.get("profile"),
  );
  const legacyProfileActor =
    profileActor?.kind === "human" ? profileActor : undefined;
  const agentProfileActor =
    profileActor?.kind === "agent" ? profileActor : undefined;
  const isDirectRoom = room.kind === "direct";
  const isSideChat = Boolean(room.side_chat_of_room_id);
  const isMainDirectRoom = isDirectRoom && !isSideChat;
  const isGroupRoom =
    room.kind === "room" && !room.channel && !room.parent_room_id;
  const isMainGroupRoom = isGroupRoom && !isSideChat;
  const isGroupSideChat = isGroupRoom && isSideChat;
  const sideChatParentRoomId =
    room.side_chat_of_room_id ??
    (isMainDirectRoom || isMainGroupRoom ? room.id : undefined);
  const cachedParentGroupRoom = isGroupSideChat
    ? queryClient
        .getQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(tenantId))
        ?.items?.find((item) => item.id === room.side_chat_of_room_id)
    : undefined;
  const { data: parentGroupRoom } = useQuery({
    ...roomQueryOptions(client, tenantId, room.side_chat_of_room_id ?? room.id),
    enabled: isGroupSideChat && Boolean(room.side_chat_of_room_id),
    initialData: cachedParentGroupRoom,
  });
  const canCreateSideChat = Boolean(
    sideChatParentRoomId &&
    room.participation !== "left" &&
    (isGroupRoom
      ? !room.archived_at && !parentGroupRoom?.archived_at
      : room.direct_peer?.kind === "agent" &&
        room.direct_peer_active !== false),
  );
  const directAgent = isDirectRoom
    ? tenantAgentItems.find((agent) => agent.actor.id === room.direct_peer?.id)
    : undefined;
  const helperSurface = useRoomHelperSurface({
    currentActorId,
    directAgent,
    isMainDirectRoom,
    room,
    tenantAgentItems,
    tenantId,
  });
  const directAgentSnapshot = directAgent
    ? availabilityItems.find(
        (snapshot) => snapshot.actor_id === directAgent.actor.id,
      )
    : undefined;
  const directAgentAvailability = directAgentSnapshot?.availability;
  const { agentComputerByActorId } = useAgentComputerDirectory({
    agents: tenantAgentItems,
    availability: availabilityItems,
    client,
    currentActorId,
    enabled: isDirectRoom && room.direct_peer?.kind === "agent",
    tenantId,
  });
  const directAgentComputer =
    isDirectRoom &&
    room.direct_peer?.kind === "agent" &&
    room.direct_peer_active !== false
      ? agentComputerByActorId.get(room.direct_peer.id)
      : undefined;
  const livePeerName = actorItems.find(
    (actor) => actor.id === room.direct_peer?.id,
  )?.display_name;
  // Deleted Agents leave the active actors catalog; fall back to direct_peer so
  // the header, delete dialog, and sidebar always agree on the Direct Room name.
  const peerName =
    (typeof livePeerName === "string" && livePeerName) ||
    (typeof room.direct_peer?.display_name === "string" &&
      room.direct_peer.display_name) ||
    undefined;
  const roomTitle =
    isMainDirectRoom && peerName
      ? agentDisplayName(peerName, t)
      : typeof room.name === "string"
        ? room.name
        : "";
  const parentGroupRoomName = isMainGroupRoom
    ? roomTitle
    : isGroupSideChat
      ? (typeof parentGroupRoom?.name === "string" && parentGroupRoom.name) ||
        (typeof cachedParentGroupRoom?.name === "string" &&
          cachedParentGroupRoom.name) ||
        roomTitle
      : undefined;
  const presentationRoom =
    roomTitle === room.name ? room : { ...room, name: roomTitle };
  const [branchPoint, setBranchPoint] = useState<string>();
  const [comparing, setComparing] = useState(false);
  const createSideChatMutation = useMutation({
    mutationFn: () => {
      if (!sideChatParentRoomId) {
        return Promise.reject(new Error("Side Chat parent Room is missing"));
      }
      return createRoomSideChat(client, sideChatParentRoomId);
    },
    onSuccess: (created) => {
      if (sideChatParentRoomId) {
        invalidateRoomSideChats(queryClient, tenantId, sideChatParentRoomId);
      }
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(created.id)}/chat`,
        { state: { focusComposer: true } },
      );
    },
    onError: () => {
      showToast({
        message: t(sideChatMessages.createFailed),
        tone: "danger",
      });
    },
  });
  const handleCreateSideChat = useCallback(() => {
    if (!canCreateSideChat || createSideChatMutation.isPending) return;
    createSideChatMutation.mutate();
  }, [canCreateSideChat, createSideChatMutation]);
  const handleForkToSideChat = useCallback(
    (message: TeamHubMessage) => {
      if (!canCreateSideChat || createSideChatMutation.isPending) return;
      setBranchPoint(message.id);
    },
    [canCreateSideChat, createSideChatMutation],
  );
  useSideChatShortcut(handleCreateSideChat, {
    enabled: canCreateSideChat,
  });
  // Cmd/Ctrl+F finds inside the open Room, at the same scope the header's
  // Search control opens. Outside a Room this component is not mounted.
  useRoomSearchShortcut(
    () => shell?.openRoomSearch?.({ id: roomId, name: roomTitle }),
    Boolean(shell?.openRoomSearch),
  );
  const currentActorIsOwner = memberItems.some(
    (member) => member.actor.id === currentActorId && member.role === "owner",
  );

  useEffect(() => {
    rememberLastRoom(
      identity.account.id,
      tenantId,
      sideChatParentRoomId ?? roomId,
    );
  }, [identity.account.id, roomId, sideChatParentRoomId, tenantId]);

  const mode = useInterfaceMode();
  const layout = mode?.simple ? "simple" : "expert";
  const temporary = undefined;
  const scope = useMemo(
    () => ({
      temporary,
      accountId: identity.account.id,
      roomId,
      tenantId,
    }),
    [identity.account.id, roomId, tenantId, temporary],
  );
  const [reportedActiveTabId, setReportedActiveTabId] = useState<string | null>(
    null,
  );
  const resolveThreadTitle = useCallback(
    (messageId: string) =>
      messageHistory.pages
        .flatMap((page) => page.items)
        .find((message) => message.id === messageId)?.raw_message,
    [messageHistory.pages],
  );
  const routerLocation = useLocation();
  const sourceJumpNonce = readSourceJumpNonce(routerLocation.state);
  const {
    clearThreadSearchParams,
    closePanel,
    focusMessageId,
    hasExplicitPanelIntent,
    onActiveMessageChange,
    openPanelTab,
    panelOpen,
    panelTabRevision,
    panelVisible,
    sidebarMounted,
    onPanelExitAnimationEnd,
    initialActiveMessageId,
    togglePanel,
  } = useRoomPanelSidebar({
    layout,
    profileOpen: Boolean(legacyProfileActor),
    resolveThreadTitle,
    scope,
    searchParams,
    setSearchParams,
    sourceJumpNonce,
  });
  const activePanelTabId = useMemo(() => {
    void panelTabRevision;
    void reportedActiveTabId;
    return readPanelTabState(scope).activeTabId;
  }, [panelTabRevision, reportedActiveTabId, scope]);
  const routinesPanelVisible =
    panelVisible && activePanelTabId === PANEL_COLLECTION_TAB_IDS.routines;
  const detailOpen = Boolean(legacyProfileActor) || panelVisible;
  const closeProfile = useCallback(() => {
    setSearchParams((current) => roomProfileSearchParams(current));
  }, [setSearchParams]);
  const btwCabin = useRoomBtwCabin({
    closePanel,
    closeProfile,
    legacyProfileOpen: Boolean(legacyProfileActor),
    members: memberItems,
    panelOpen,
    peerName,
    room,
    roomLayoutRef,
    roomSurfaceRef,
  });
  // Narrow layouts hide the chat behind the panel; follow the requested state so
  // the chat is back under the panel while it slides away.
  const panelLayoutActive = panelVisible;
  const notifyRightPanelOpen = shell?.onRightPanelOpenChange;
  useEffect(() => {
    notifyRightPanelOpen?.(
      Boolean(legacyProfileActor) || panelLayoutActive || btwCabin.active,
    );
  }, [
    btwCabin.active,
    legacyProfileActor,
    notifyRightPanelOpen,
    panelLayoutActive,
  ]);
  useEffect(() => {
    return () => {
      notifyRightPanelOpen?.(false);
    };
  }, [notifyRightPanelOpen]);
  const { dismissIfTight: dismissBtwIfTight } = btwCabin;
  const openPanelTabCoordinated = useCallback<typeof openPanelTab>(
    (input) => {
      dismissBtwIfTight();
      openPanelTab(input);
    },
    [dismissBtwIfTight, openPanelTab],
  );
  const openPanelTabFromRoom = useDetailPanelFocusReturn({
    detailOpen,
    openPanelTab: openPanelTabCoordinated,
    preventScroll: searchParams.has("message"),
    roomSurfaceRef,
  });
  const handleTogglePanel = useCallback(() => {
    if (!panelOpen) dismissBtwIfTight();
    togglePanel();
  }, [dismissBtwIfTight, panelOpen, togglePanel]);

  const taskPanelAgentPeer =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : undefined;
  const taskPanelTabId = taskPanelAgentPeer
    ? panelTabKey("agentTasks", { actorId: taskPanelAgentPeer.id })
    : panelTabKey("agentTasks", {});
  const taskPanelOpen = panelOpen && activePanelTabId === taskPanelTabId;

  const handleClosePanel = useCallback(() => {
    if (taskPanelOpen && !temporary) {
      writeAgentTaskSidebarPinned(identity.account.id, false);
    }
    closePanel();
  }, [closePanel, identity.account.id, taskPanelOpen, temporary]);

  const toggleTaskPanel = useCallback(() => {
    if (taskPanelOpen) {
      if (!temporary) writeAgentTaskSidebarPinned(identity.account.id, false);
      closePanel();
      return;
    }
    if (!temporary) writeAgentTaskSidebarPinned(identity.account.id, true);
    openPanelTabFromRoom({
      kind: "agentTasks",
      actorId: taskPanelAgentPeer?.id,
      title:
        taskPanelAgentPeer?.display_name ??
        PANEL_COLLECTION_TAB_TITLES.agentTasks,
    });
  }, [
    closePanel,
    identity.account.id,
    openPanelTabFromRoom,
    taskPanelAgentPeer?.display_name,
    taskPanelAgentPeer?.id,
    taskPanelOpen,
    temporary,
  ]);

  useRequestedRoomTool(
    isChatView,
    isDirectRoom,
    searchParams.get("panel"),
    taskPanelAgentPeer?.id,
    openPanelTabFromRoom,
    sourceJumpNonce,
  );

  const autoRestoreTaskPanelRef = useRef<string | null>(null);
  useEffect(() => {
    if (temporary) return;
    const scopeKey = `${identity.account.id}:${tenantId}:${roomId}`;
    if (autoRestoreTaskPanelRef.current === scopeKey) return;
    autoRestoreTaskPanelRef.current = scopeKey;
    if (hasExplicitPanelIntent(scopeKey)) return;
    if (!readAgentTaskSidebarPinned(identity.account.id)) return;
    if (
      typeof window !== "undefined" &&
      window.innerWidth > 0 &&
      window.innerWidth < PANEL_SIDEBAR_OVERLAY_BREAKPOINT
    ) {
      return;
    }
    openPanelTab({
      kind: "agentTasks",
      actorId: taskPanelAgentPeer?.id,
      title:
        taskPanelAgentPeer?.display_name ??
        PANEL_COLLECTION_TAB_TITLES.agentTasks,
    });
  }, [
    hasExplicitPanelIntent,
    identity.account.id,
    openPanelTab,
    roomId,
    searchParams,
    taskPanelAgentPeer?.display_name,
    taskPanelAgentPeer?.id,
    temporary,
    tenantId,
  ]);

  // A canvas or Agent-delivered previewable file arriving while the Room is
  // open opens in the panel at once in both Everyday and Engineering modes.
  function openDeliveredMessageFile(message: TeamHubMessage) {
    const target = selectAutoOpenMessageFile(message);
    if (!target) return;
    if (target.kind === "file" && target.documentId) {
      queryClient.removeQueries({
        queryKey: documentQueryKey(tenantId, target.documentId),
        exact: true,
      });
    }
    openPanelTabFromRoom(target);
  }

  // A team.md published while the Room is open opens Collaboration at once.
  function openCollaboration() {
    openPanelTabFromRoom({
      kind: "collaboration",
      title: PANEL_COLLECTION_TAB_TITLES.collaboration,
    });
  }

  useSyncAgentInfoPanelTitle({
    agentProfileActor,
    directAgent,
    directPeer: room.direct_peer,
    openPanelTab: openPanelTabFromRoom,
    scope,
  });

  const composerDraftInserterRef = useRef<((text: string) => boolean) | null>(
    null,
  );
  const registerComposerDraftInserter = useCallback(
    (handler: ((text: string) => boolean) | null) => {
      composerDraftInserterRef.current = handler;
    },
    [],
  );
  const insertComposerDraft = useCallback((text: string) => {
    return composerDraftInserterRef.current?.(text) ?? false;
  }, []);

  const openProfile = useCallback(
    (actorId: string) => {
      const actor = actorItems.find((candidate) => candidate.id === actorId);
      if (actor?.kind === "agent") {
        openPanelTabFromRoom({
          kind: "agentInfo",
          actorId: actor.id,
          title: actor.display_name,
        });
        return;
      }
      dismissBtwIfTight();
      setSearchParams((current) => roomProfileSearchParams(current, actorId));
    },
    [actorItems, dismissBtwIfTight, openPanelTabFromRoom, setSearchParams],
  );

  const openRoomSearch = shell?.openRoomSearch;
  // A delivered preview can open on its own. Only record explicit user selections.
  const recordPanelOpen = useRecordPanelDocumentOpen(tenantId);
  const openRequestedTab = useCallback<typeof openPanelTabFromRoom>(
    (input) => {
      openPanelTabFromRoom(input);
      if (input.kind === "file" && input.documentId)
        recordPanelOpen(input.documentId);
    },
    [openPanelTabFromRoom, recordPanelOpen],
  );

  const roomOutletContext: RoomOutletContext = useMemo(
    () => ({
      prefetchPanel: prefetchRoomTaskSidebar,
      focusPanelMessageId: focusMessageId,
      lastAppliedRoomSeq,
      messagePresentations,
      openProfile,
      openPanelTab: openRequestedTab,
      openRoomSearch,
      ...(isMainDirectRoom && canCreateSideChat && !room.archived_at
        ? { onForkToSideChat: handleForkToSideChat }
        : {}),
      ...(helperSurface.isHelperArchived
        ? {
            onRequestRestoreHelper: () =>
              helperSurface.setHelperRestoreOpen(true),
          }
        : {}),
      ...(!room.archived_at && !room.direct_peer_archived
        ? { onSaveHelperSnippet: helperSurface.handleSaveHelperSnippet }
        : {}),
      ...(btwCabin.canOpen
        ? {
            openBtwCabin: btwCabin.open,
            reportMainRunSteerable: btwCabin.reportMainRunSteerable,
          }
        : {}),
      recordMessagePresentation,
      registerComposerDraftInserter,
      registerComposerFocuser: btwCabin.registerComposerFocuser,
      insertComposerDraft,
      ...(parentGroupRoomName ? { parentGroupRoomName } : {}),
      status: realtimeStatus,
    }),
    [
      btwCabin.canOpen,
      btwCabin.open,
      btwCabin.registerComposerFocuser,
      btwCabin.reportMainRunSteerable,
      canCreateSideChat,
      focusMessageId,
      handleForkToSideChat,
      helperSurface,
      insertComposerDraft,
      isMainDirectRoom,
      lastAppliedRoomSeq,
      messagePresentations,
      openRequestedTab,
      openProfile,
      openRoomSearch,
      parentGroupRoomName,
      realtimeStatus,
      recordMessagePresentation,
      registerComposerDraftInserter,
      room.archived_at,
      room.direct_peer_archived,
    ],
  );

  function openPinnedMessage(messageId: string) {
    const next = new URLSearchParams(searchParams);
    next.set("message", messageId);
    setSearchParams(next);
  }

  return (
    <RoomChromeProvider value={roomOutletContext}>
      <RoomCollaborationScope
        accountId={identity.account.id}
        room={room}
        tenantId={tenantId}
        voiceEnabled={isChatView}
      >
        {/* Clip, not hide: a hidden box still scrolls programmatically, so
            focusing a field inside the parked panel (Room settings' Name)
            scrolled this layout 430px and snapped the panel open before its
            slide could run. A clipped box cannot scroll at all. */}
        <div
          className="app-room-layout relative min-h-0 min-w-0 flex-1 overflow-clip"
          data-detail-open={Boolean(legacyProfileActor) || panelLayoutActive}
          ref={roomLayoutRef}
        >
          <div className="flex h-full min-h-0 w-full min-w-0">
            <main
              aria-label={t(roomSurfaceMessages.roomRegion, {
                name: roomTitle,
              })}
              className="app-room-surface relative flex min-h-0 min-w-0 flex-1 flex-col border-r border-border/60 bg-app-surface focus:outline-none"
              ref={roomSurfaceRef}
              tabIndex={-1}
            >
              <RoomHeader
                accountId={identity.account.id}
                anotherMeActor={
                  tenantAgentItems.find(
                    (agent) => agent.agent_type === "anotherme",
                  )?.actor ??
                  memberItems.find((member) => member.actor.kind === "agent")
                    ?.actor
                }
                currentActorId={currentActorId}
                currentActorIsOwner={currentActorIsOwner}
                directAgent={directAgent}
                directAgentAvailability={directAgentAvailability}
                directAgentComputer={directAgentComputer}
                helperCanArchive={Boolean(
                  helperSurface.directHelperProfile?.canArchive ||
                  helperSurface.isHelperArchived,
                )}
                helperCanEdit={Boolean(
                  helperSurface.directHelperProfile?.canEdit,
                )}
                helperPurpose={helperSurface.directHelperProfile?.purpose}
                initialRoomSeq={initialRoomSeq}
                pendingBootstrap={pendingBootstrap}
                isChatView={isChatView}
                members={members.items}
                onAppliedRoomSeq={setLastAppliedRoomSeq}
                onArchiveHelper={() => helperSurface.setHelperArchiveOpen(true)}
                onDeleteAgent={() => setDeleteAgentOpen(true)}
                onEditHelper={() => helperSurface.setHelperEditOpen(true)}
                onExportAgent={() => setExportAgentOpen(true)}
                onOpenSearch={shell?.openRoomSearch}
                onRestoreHelper={() => helperSurface.setHelperRestoreOpen(true)}
                onMessageCreated={openDeliveredMessageFile}
                onTeamMdPublished={() => {
                  if (!mode?.simple) openCollaboration();
                }}
                onJumpToPinnedMessage={openPinnedMessage}
                onOpenAgent={openProfile}
                onOpenDelete={() => setDeleteOpen(true)}
                onOpenSettings={() =>
                  openPanelTabFromRoom({
                    kind: "roomSettings",
                    title: PANEL_COLLECTION_TAB_TITLES.roomSettings,
                  })
                }
                onTogglePanel={handleTogglePanel}
                onToggleTaskPanel={toggleTaskPanel}
                onStatusChange={setRealtimeStatus}
                canCreateSideChat={canCreateSideChat}
                creatingSideChat={createSideChatMutation.isPending}
                onCreateSideChat={handleCreateSideChat}
                activePanelTabId={activePanelTabId}
                panelOpen={panelOpen}
                taskPanelOpen={taskPanelOpen}
                room={presentationRoom}
                roomId={roomId}
                tenantId={tenantId}
              />

              {sideChatParentRoomId && (!mode?.simple || isSideChat) ? (
                <SideChatStrip
                  canCreate={canCreateSideChat}
                  creating={createSideChatMutation.isPending}
                  currentRoom={presentationRoom}
                  directRoomId={sideChatParentRoomId}
                  mainChatLabel={
                    isGroupRoom
                      ? (parentGroupRoomName ?? roomTitle)
                      : (peerName ?? roomTitle)
                  }
                  onCompareBranch={
                    isDirectRoom &&
                    room.forked_from_message_id &&
                    room.side_chat_kind === "standard"
                      ? () => setComparing(true)
                      : undefined
                  }
                  onCreateSideChat={handleCreateSideChat}
                  parentMembers={memberItems}
                  parentRoomKind={isGroupRoom ? "group" : "direct"}
                  runningRoomIds={runningRoomIds}
                  tenantId={tenantId}
                />
              ) : null}

              <RoomHelperWorkspaceSlot
                accountId={identity.account.id}
                currentActorId={currentActorId}
                directAgent={directAgent}
                isRunning={runningRoomIds.includes(roomId)}
                onOpenRoutines={() =>
                  openPanelTabFromRoom({
                    kind: "routines",
                    title: PANEL_COLLECTION_TAB_TITLES.routines,
                  })
                }
                onOpenTaskPanel={toggleTaskPanel}
                room={presentationRoom}
                state={helperSurface}
                tenantAgentItems={tenantAgentItems}
                tenantId={tenantId}
              />

              {/* A layout-neutral wrapper; the desktop app draws it as a card. */}
              <div className="room-surface-card flex min-h-0 min-w-0 flex-1 flex-col">
                {room.participation !== "left" &&
                !room.archived_at &&
                !routinesPanelVisible ? (
                  <Suspense fallback={null}>
                    <LazyRoomEventUpgradeBanner
                      client={client}
                      roomId={roomId}
                      tenantId={tenantId}
                    />
                  </Suspense>
                ) : null}
                <RouteContentBoundary>
                  <Outlet context={roomOutletContext} />
                </RouteContentBoundary>
              </div>
            </main>
            {btwCabin.active ? (
              <Suspense fallback={null}>
                <LazyBtwSideCabin
                  accountId={identity.account.id}
                  agentMembers={btwCabin.agentMembers}
                  client={client}
                  directPeer={btwCabin.directPeer}
                  initialPrompt={btwCabin.initialPrompt}
                  initialTargetAgentActorId={btwCabin.targetAgentActorId}
                  insertComposerDraft={insertComposerDraft}
                  mainRunSteerable={btwCabin.mainRunSteerable}
                  onClose={btwCabin.close}
                  overlay={
                    panelLayoutActive ||
                    Boolean(legacyProfileActor) ||
                    btwCabin.overlay
                  }
                  parentRoomId={roomId}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {legacyProfileActor ? (
              <Suspense fallback={null}>
                <ActorProfilePanel
                  actor={legacyProfileActor}
                  onClose={closeProfile}
                  onSelectActor={openProfile}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {sidebarMounted ? (
              <Suspense
                fallback={
                  <RoomPanelSidebarFallback
                    accountId={identity.account.id}
                    onReveal={revealPanelLoading}
                    onClose={() => {
                      closePanel();
                      onPanelExitAnimationEnd();
                      markPanelReady();
                    }}
                  />
                }
              >
                <RoomPanelSidebar
                  temporary={temporary}
                  initiallyOpen={panelLoadingRevealed}
                  onReady={markPanelReady}
                  accountId={identity.account.id}
                  activeMessageId={initialActiveMessageId}
                  focusMessageId={focusMessageId}
                  messagePresentations={messagePresentations}
                  onActiveMessageChange={onActiveMessageChange}
                  onActiveTabChange={setReportedActiveTabId}
                  onCollapse={handleClosePanel}
                  onThreadTabClosed={clearThreadSearchParams}
                  onExitAnimationEnd={onPanelExitAnimationEnd}
                  onOpenProfile={openProfile}
                  onOpenRoomSettings={
                    room.kind === "room" &&
                    !room.channel &&
                    !isSideChat &&
                    currentActorIsOwner
                      ? () =>
                          openPanelTab({
                            kind: "roomSettings",
                            title: PANEL_COLLECTION_TAB_TITLES.roomSettings,
                          })
                      : undefined
                  }
                  panelTabRevision={panelTabRevision}
                  panelVisible={panelVisible}
                  roomArchived={
                    Boolean(room.archived_at) ||
                    Boolean(room.direct_peer_archived)
                  }
                  roomId={roomId}
                  roomName={roomTitle}
                  directPeer={
                    room.kind === "direct" && room.direct_peer?.kind === "agent"
                      ? room.direct_peer
                      : undefined
                  }
                  isDirectRoom={isDirectRoom}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {branchPoint && isMainDirectRoom && canCreateSideChat ? (
              <Suspense fallback={null}>
                <LazyCreateBranch
                  roomId={roomId}
                  tenantId={tenantId}
                  messageId={branchPoint}
                  onClose={() => setBranchPoint(undefined)}
                />
              </Suspense>
            ) : null}
            {comparing &&
            room.forked_from_message_id &&
            room.side_chat_of_room_id ? (
              <Suspense fallback={null}>
                <LazyCompareBranch
                  accountId={identity.account.id}
                  tenantId={tenantId}
                  branchId={roomId}
                  parentId={room.side_chat_of_room_id}
                  messageId={room.forked_from_message_id}
                  onClose={() => setComparing(false)}
                />
              </Suspense>
            ) : null}
            {deleteOpen ? (
              <Suspense fallback={null}>
                <LazyRoomDeleteDialog
                  onClose={() => setDeleteOpen(false)}
                  room={presentationRoom}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {exportAgentOpen && directAgent ? (
              <Suspense fallback={null}>
                <LazySingleAgentExportDialog
                  agentId={directAgent.actor.id}
                  agentName={roomTitle}
                  onClose={() => setExportAgentOpen(false)}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {deleteAgentOpen && directAgent ? (
              <Suspense fallback={null}>
                <LazyAgentDeleteDialog
                  agentId={directAgent.actor.id}
                  fallbackRoomId={mode?.anotherMeRoomId}
                  name={roomTitle}
                  onClose={() => setDeleteAgentOpen(false)}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            <RoomHelperSnippetDialogSlot
              directAgent={directAgent}
              state={helperSurface}
              tenantId={tenantId}
            />
          </div>
        </div>
      </RoomCollaborationScope>
    </RoomChromeProvider>
  );
}

function useRoomMessagePresentations() {
  const [messagePresentations, setMessagePresentations] = useState<
    Record<string, TeamHubMessagePresentation>
  >({});
  const recordMessagePresentation = useCallback(
    (messageId: string, presentation: TeamHubMessagePresentation) => {
      setMessagePresentations((current) => ({
        ...current,
        [messageId]: presentation,
      }));
    },
    [],
  );

  return { messagePresentations, recordMessagePresentation };
}

function roomProfileSearchParams(current: URLSearchParams, actorId?: string) {
  const next = new URLSearchParams(current);
  if (actorId) {
    next.set("profile", actorId);
  } else {
    next.delete("profile");
  }
  return next;
}

function RoomHeader({
  accountId,
  activePanelTabId,
  anotherMeActor,
  canCreateSideChat,
  creatingSideChat,
  currentActorId,
  currentActorIsOwner,
  directAgent,
  directAgentAvailability,
  directAgentComputer,
  helperCanArchive = false,
  helperCanEdit = false,
  helperPurpose,
  initialRoomSeq,
  pendingBootstrap,
  isChatView,
  members,
  onAppliedRoomSeq,
  onArchiveHelper,
  onCreateSideChat,
  onDeleteAgent,
  onEditHelper,
  onExportAgent,
  onMessageCreated,
  onRestoreHelper,
  onTeamMdPublished,
  onJumpToPinnedMessage,
  onOpenAgent,
  onOpenDelete,
  onOpenSearch,
  onOpenSettings,
  onTogglePanel,
  onToggleTaskPanel,
  onStatusChange,
  panelOpen,
  taskPanelOpen,
  room,
  roomId,
  tenantId,
}: {
  accountId: string;
  activePanelTabId: string | null;
  anotherMeActor?: TeamHubActorRef;
  canCreateSideChat: boolean;
  creatingSideChat: boolean;
  currentActorId?: string;
  currentActorIsOwner: boolean;
  directAgent?: TeamHubTenantAgent;
  directAgentAvailability?: TeamHubTenantAgentAvailabilitySnapshot["availability"];
  directAgentComputer?: AgentComputerIdentity;
  helperCanArchive?: boolean;
  helperCanEdit?: boolean;
  helperPurpose?: HelperPurpose;
  initialRoomSeq: number;
  pendingBootstrap?: Promise<{ initialRoomSeq: number }>;
  isChatView: boolean;
  members: TeamHubRoomMember[];
  onAppliedRoomSeq: (roomSeq: number) => void;
  onArchiveHelper?: () => void;
  onCreateSideChat: () => void;
  onDeleteAgent?: () => void;
  onEditHelper?: () => void;
  onExportAgent?: () => void;
  onMessageCreated: (message: TeamHubMessage) => void;
  onRestoreHelper?: () => void;
  onTeamMdPublished: () => void;
  onJumpToPinnedMessage: (messageId: string) => void;
  onOpenAgent: (actorId: string) => void;
  onOpenDelete: () => void;
  onOpenSearch?: (room: SearchRoomScope) => void;
  onOpenSettings: () => void;
  onTogglePanel: () => void;
  onToggleTaskPanel: () => void;
  onStatusChange: (status: RoomRealtimeStatus) => void;
  panelOpen: boolean;
  taskPanelOpen: boolean;
  room: TeamHubRoom;
  roomId: string;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const mode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(mode);
  const simple = isChatView && mode?.simple;
  const activity = useRoomActivity(tenantId, true);
  const { runningRoomIds } = activity;
  const [seenTaskPanelRoom, setSeenTaskPanelRoom] = useState<string>();
  if (taskPanelOpen && seenTaskPanelRoom !== roomId) {
    setSeenTaskPanelRoom(roomId);
  }
  const showTaskShortcut =
    taskPanelOpen ||
    runningRoomIds.includes(roomId) ||
    seenTaskPanelRoom === roomId;
  const archiveRoom = useRoomArchive(tenantId, { showErrorToast: true });
  const mentionMute = useRoomMentionMute(accountId);
  const mentionSnooze = useRoomMentionSnooze(accountId);
  const roomSnooze = useRoomSnooze(accountId);
  const t = useT();
  const isDirectRoom = room.kind === "direct";
  const isSideChat = Boolean(room.side_chat_of_room_id);
  const sideChatsQuery = useQuery({
    ...roomSideChatsQueryOptions(client, tenantId, room.id, true),
    enabled: isDirectRoom && canCreateSideChat && !isSideChat,
  });
  const standardSideChats = (
    Array.isArray(sideChatsQuery.data?.items) ? sideChatsQuery.data.items : []
  ).filter((item) => item.side_chat_kind !== "btw");
  const activeSideChats = standardSideChats.filter((item) => !item.archived_at);
  const archivedSideChats = standardSideChats.filter((item) =>
    Boolean(item.archived_at),
  );
  const defaultSideChatTitle = t(sideChatMessages.newSideChat);
  const archivedSideChatOptions = archivedSideChats.map((item) => {
    const cachedMessages = queryClient.getQueryData<
      InfiniteData<TeamHubMessagePage>
    >(roomMessagesQueryKey(tenantId, item.id));
    return {
      id: item.id,
      title: resolveSideChatDisplayTitle({
        cachedMessages,
        defaultTitle: defaultSideChatTitle,
        latestMessageText: item.latest_message?.raw_message,
        rawTitle: item.title,
      }).title,
    };
  });
  const offerSideChat =
    isDirectRoom &&
    canCreateSideChat &&
    !isSideChat &&
    !sideChatsQuery.isPending &&
    activeSideChats.length === 0;
  const isArchived = Boolean(room.archived_at || room.direct_peer_archived);
  const canManageArchive =
    currentActorIsOwner && isArchivableRoom(room) && !room.direct_peer_archived;
  const headerPeer =
    room.direct_peer?.kind === "agent" ? room.direct_peer : undefined;
  const isDeletedDirectAgent = Boolean(
    isDirectRoom &&
    room.direct_peer_active === false &&
    !room.direct_peer_archived,
  );
  const openDirectAgentTeachTask = useRoomTeachTask(roomId, headerPeer?.id);
  const canExportAgent = Boolean(
    directAgent &&
    currentActorId !== undefined &&
    directAgent.created_by?.id === currentActorId,
  );
  const canDeleteAgent = canDeleteTenantAgent(directAgent, currentActorId);
  const workingFolderMenu = useEverydayWorkingFolderMenuAction({
    agentManagementId: directAgent?.agent_management_id,
    displayName: room.name,
    enabled: Boolean(
      layoutPolicy.showWorkingFolderHeaderEntry &&
      isDirectRoom &&
      !isDeletedDirectAgent &&
      directAgent?.agent_management_id,
    ),
    tenantId,
  });
  const baseAgentMenuSections =
    headerPeer && !isDeletedDirectAgent
      ? buildAgentIdentityMenuSections({
          canDeleteAgent,
          canExportAgent,
          helperCanArchive,
          helperCanEdit,
          isArchived,
          onArchiveHelper,
          onDeleteAgent,
          onEditHelper,
          onExportAgent,
          onOpenAgentSettings: () => onOpenAgent(headerPeer.id),
          onRestoreHelper,
          onTeachTask: openDirectAgentTeachTask
            ? () => openDirectAgentTeachTask("composer_menu")
            : undefined,
          roomName: room.name,
          t,
        })
      : undefined;
  const agentMenuSections =
    baseAgentMenuSections && workingFolderMenu.available
      ? [
          ...baseAgentMenuSections,
          {
            items: [
              {
                children: workingFolderMenu.items,
                description: workingFolderMenu.friendlyPath,
                icon: <Icon icon={Folder01Icon} size={14} />,
                id: "agent-working-folder",
                label: t(composerArbiterMessages.headerWorkingFolder),
              },
            ],
            label: t(composerArbiterMessages.headerWorkingFolderSection),
          },
        ]
      : baseAgentMenuSections;

  const [pinnedCount, setPinnedCount] = useState(0);
  const [pinsOpenNonce, setPinsOpenNonce] = useState(0);
  const watchingWork = useMatch("/t/:tenantId/rooms/:roomId/working");
  const isRoomRunning = runningRoomIds.includes(roomId);

  const headerRef = useRef<HTMLElement>(null);
  const [compact, setCompact] = useState(false);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    function updateWidth(width: number) {
      // Collapse header controls only once the Room column becomes genuinely narrow,
      // keeping "Search in room" directly accessible on standard 1280px laptop windows.
      if (width > 0) setCompact(width < 640);
    }
    updateWidth(header.getBoundingClientRect().width);
    const observer = new ResizeObserver(() =>
      updateWidth(header.getBoundingClientRect().width),
    );
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const isMac = isMacLikePlatform();
  const roomSearchShortcut = isMac ? "⌘F" : "Ctrl F";
  const steerShortcut = isMac ? "⌘⇧↵" : "Ctrl Shift ↵";
  const steerPath = steerRunPath(tenantId, roomId);
  const handoffRoute = handOffPath(tenantId, roomId);
  const stepOutRoute = stepOutPath(tenantId, roomId);

  const conversationActions: ActionMenuItem[] = [
    ...(onOpenSearch && (simple || compact)
      ? [
          {
            icon: <Icon icon={Search01Icon} size={14} />,
            id: "room-search",
            label: t(roomSurfaceMessages.searchThisRoom),
            onSelect: () => onOpenSearch({ id: roomId, name: room.name }),
            shortcut: roomSearchShortcut,
          },
        ]
      : []),
    ...(!simple && pinnedCount > 0
      ? [
          {
            icon: <Icon icon={PinIcon} size={14} />,
            id: "room-pinned-messages",
            label: t(composerArbiterMessages.headerPinnedMessagesWithCount, {
              count: pinnedCount,
            }),
            onSelect: () => setPinsOpenNonce((current) => current + 1),
          },
        ]
      : []),
    ...(!simple && offerSideChat
      ? [
          {
            disabled: creatingSideChat,
            icon: <Icon icon={GitBranchIcon} size={14} />,
            id: "room-new-side-chat",
            label: t(composerArbiterMessages.headerNewSideChat),
            onSelect: onCreateSideChat,
          },
          ...(archivedSideChatOptions.length > 0
            ? [
                {
                  children: archivedSideChatOptions.map((item) => ({
                    icon: <Icon icon={Clock01Icon} size={14} />,
                    id: `room-archived-side-chat-${item.id}`,
                    label: item.title,
                    onSelect: () => {
                      void navigate(
                        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.id)}/chat`,
                      );
                    },
                  })),
                  icon: <Icon icon={Clock01Icon} size={14} />,
                  id: "room-archived-side-chats",
                  label: t(composerArbiterMessages.headerArchivedSideChats),
                },
              ]
            : []),
        ]
      : []),
    ...(!simple && isRoomRunning && !watchingWork
      ? [
          {
            icon: <Icon icon={Activity01Icon} size={14} />,
            id: "room-watch-work",
            label: t(roomSurfaceMessages.watchWork),
            onSelect: () => void navigate(roomWorkPath(tenantId, roomId)),
          },
        ]
      : []),
    ...(isRoomRunning && steerPath !== pathname
      ? [
          {
            icon: <Icon icon={StopIcon} size={14} />,
            id: "room-steer-run",
            label: t(roomSurfaceMessages.steerThisRun),
            onSelect: () => void navigate(steerPath),
            shortcut: steerShortcut,
          },
        ]
      : []),
    ...(!simple && room.kind !== "thread" && handoffRoute !== pathname
      ? [
          {
            icon: <Icon icon={Share08Icon} size={14} />,
            id: "room-hand-off",
            label: t(roomSurfaceMessages.handOff),
            onSelect: () => void navigate(handoffRoute),
          },
        ]
      : []),
    ...(room.supports_chat_sharing &&
    !room.archived_at &&
    !room.direct_peer_archived
      ? [
          {
            icon: <Icon icon={Share08Icon} size={14} />,
            id: "room-contact-share",
            label: t(privacyMessages.contact),
            onSelect: () => {
              window.dispatchEvent(
                new CustomEvent("linger:room-contact-share", {
                  detail: { roomId },
                }),
              );
            },
          },
        ]
      : []),
  ];

  const mentionsMuted = isRoomMentionMuted(mentionMute, roomId);
  const mentionsSnoozed = Boolean(mentionSnooze[roomId]);
  const roomHidden = Boolean(roomSnooze[roomId]);
  const dndChildren: ActionMenuItem[] = [
    ...(mentionsMuted
      ? [
          {
            icon: <Icon icon={BellIcon} size={14} />,
            id: "dnd-unmute-mentions",
            label: t(roomSurfaceMessages.dndUnmuteMentions),
            onSelect: () => unmuteRoomMention(accountId, roomId),
          },
        ]
      : [
          {
            description: t(roomSurfaceMessages.dndMentions1HourDescription),
            icon: <Icon icon={Clock01Icon} size={14} />,
            id: "dnd-mentions-1h",
            label: t(roomSurfaceMessages.dndMentions1Hour),
            onSelect: () => {
              const now = new Date();
              setRoomMentionSnooze(
                accountId,
                roomId,
                roomMentionSnoozeUntil("hour", now),
                now,
              );
            },
          },
          {
            icon: <Icon icon={AlarmClockIcon} size={14} />,
            id: "dnd-mentions-morning",
            label: t(roomSurfaceMessages.dndMentionsUntilMorning),
            onSelect: () => {
              const now = new Date();
              setRoomMentionSnooze(
                accountId,
                roomId,
                roomMentionSnoozeUntil("morning", now),
                now,
              );
            },
          },
          ...(mentionsSnoozed
            ? [
                {
                  icon: <Icon icon={BellIcon} size={14} />,
                  id: "dnd-resume-mentions",
                  label: t(roomSurfaceMessages.dndResumeMentions),
                  onSelect: () =>
                    clearRoomMentionSnooze(accountId, roomId, new Date()),
                },
              ]
            : []),
          {
            icon: <Icon icon={BellOffIcon} size={14} />,
            id: "dnd-mute-always",
            label: t(roomSurfaceMessages.dndMuteMentionsAlways),
            onSelect: () => muteRoomMention(accountId, roomId, new Date()),
          },
        ]),
    ...(!room.channel
      ? roomHidden
        ? [
            {
              icon: <Icon icon={BellIcon} size={14} />,
              id: "dnd-show-room",
              label: t(roomSurfaceMessages.dndShowRoomAgain),
              onSelect: () => clearRoomSnooze(accountId, roomId, new Date()),
              separatorBefore: true,
            },
          ]
        : [
            {
              description: t(roomSurfaceMessages.dndHideRoomDescription),
              icon: <Icon icon={Clock01Icon} size={14} />,
              id: "dnd-hide-room-1h",
              label: t(roomSurfaceMessages.dndHideRoom1Hour),
              onSelect: () => {
                const now = new Date();
                setRoomSnooze(
                  accountId,
                  roomId,
                  roomSnoozeUntil("hour", now),
                  now,
                );
              },
              separatorBefore: true,
            },
            {
              icon: <Icon icon={Moon02Icon} size={14} />,
              id: "dnd-hide-room-morning",
              label: t(roomSurfaceMessages.dndHideRoomUntilMorning),
              onSelect: () => {
                const now = new Date();
                setRoomSnooze(
                  accountId,
                  roomId,
                  roomSnoozeUntil("morning", now),
                  now,
                );
              },
            },
          ]
      : []),
  ];

  const notificationAndViewActions: ActionMenuItem[] = [
    {
      children: dndChildren,
      icon: (
        <Icon
          icon={mentionsMuted || mentionsSnoozed ? BellOffIcon : BellIcon}
          size={14}
        />
      ),
      id: "room-dnd",
      label: t(roomSurfaceMessages.doNotDisturbSettings),
    },
    ...(room.kind === "room" && !room.channel && !isSideChat
      ? [
          {
            icon: <Icon icon={UserGroupIcon} size={14} />,
            id: "room-who-can-manage",
            label: t(roomSurfaceMessages.whoCanManage),
            onSelect: onOpenSettings,
          },
          ...(stepOutRoute !== pathname
            ? [
                {
                  icon: (
                    <Icon
                      icon={
                        room.participation === "left"
                          ? Login01Icon
                          : Logout01Icon
                      }
                      size={14}
                    />
                  ),
                  id: "room-step-out",
                  label: t(
                    room.participation === "left"
                      ? roomSurfaceMessages.comeBack
                      : roomSurfaceMessages.stepOut,
                  ),
                  onSelect: () => void navigate(stepOutRoute),
                },
              ]
            : []),
        ]
      : []),
    ...(panelOpen
      ? [
          {
            icon: <Icon icon={SidebarRightIcon} size={14} />,
            id: "room-toggle-right-workspace",
            label: t(roomSurfaceMessages.collapseRightWorkspace),
            onSelect: onTogglePanel,
          },
        ]
      : []),
  ];

  const lifecycleActions: ActionMenuItem[] = canManageArchive
    ? [
        {
          description: isArchived
            ? undefined
            : t(roomSurfaceMessages.archiveThisRoomDescription),
          disabled: archiveRoom.isPending,
          icon: (
            <Icon
              icon={isArchived ? ArchiveRestoreIcon : Archive02Icon}
              size={14}
            />
          ),
          id: "room-archive",
          label: t(
            isArchived
              ? roomSurfaceMessages.restoreRoom
              : roomSurfaceMessages.archiveThisRoom,
          ),
          onSelect: () => archiveRoom.request(room),
          voiceRisk: "never",
        },
        {
          danger: true,
          icon: <Icon icon={Delete02Icon} size={14} />,
          id: "room-delete",
          label: t(roomSurfaceMessages.deleteThisRoom),
          onSelect: onOpenDelete,
          voiceRisk: "never",
        },
      ]
    : [];

  const detailsTabId = headerPeer
    ? panelTabKey("agentInfo", { actorId: headerPeer.id })
    : panelTabKey("roomSettings", {});
  const detailsOpen = panelOpen && activePanelTabId === detailsTabId;
  const cachedAnotherMeRoomId = room.channel
    ? (mode?.anotherMeRoomId ??
      queryClient
        .getQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(tenantId))
        ?.items?.find(
          (candidate) =>
            candidate.kind === "direct" &&
            !candidate.channel &&
            anotherMeActor &&
            candidate.direct_peer?.id === anotherMeActor.id,
        )?.id)
    : undefined;

  return (
    <header
      ref={headerRef}
      className={cn(
        `room-chat-header room-header ${isChatView ? "room-header--chat" : ""} grid h-(--app-header-height) shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center bg-app-surface`,
        compact ? "gap-1.5 px-2.5" : "gap-2 pl-3 pr-4",
      )}
    >
      {archiveRoom.dialog}
      <div className="flex min-w-0 items-center">
        <MobileNavigationButton />
        <span
          aria-hidden="true"
          className="room-header-list-toggle-slot hidden size-8 shrink-0"
          data-chat-list-toggle-slot=""
          data-desktop-no-drag=""
        />
      </div>
      <div
        className={cn(
          "flex min-w-0 items-center gap-2",
          room.channel && "overflow-hidden",
        )}
      >
        {room.channel ? (
          <ChannelRoomHeaderBreadcrumb
            anotherMeActor={anotherMeActor}
            anotherMeRoomId={cachedAnotherMeRoomId}
            channel={room.channel}
            compact={compact}
            roomName={room.name}
            tenantId={tenantId}
          />
        ) : (
          <>
            {/* Avatar + name chip; clicking the body opens the Agent or Room
                page in the side panel, and the integrated chevron opens the
                Agent entity menu for Direct Agent Rooms. */}
            <RoomHeaderIdentityPill
              agentMenuSections={agentMenuSections}
              detailsOpen={detailsOpen}
              directAgent={directAgent}
              directAgentAvailability={directAgentAvailability}
              directAgentComputer={directAgentComputer}
              headerPeer={headerPeer}
              helperPurpose={helperPurpose}
              members={members}
              onEditHelper={helperCanEdit ? onEditHelper : undefined}
              onOpenAgent={onOpenAgent}
              onOpenSettings={onOpenSettings}
              onTogglePanel={onTogglePanel}
              roomName={room.name}
            />
            {isDeletedDirectAgent ? (
              <span className="shrink-0 text-xs font-normal text-app-muted">
                · {t(roomSurfaceMessages.roomDeleted)}
              </span>
            ) : null}
            {isArchived ? (
              <span
                className="shrink-0 text-xs font-normal text-app-muted"
                data-testid="room-header-archived-badge"
              >
                · {t(roomSurfaceMessages.roomArchived)}
              </span>
            ) : null}
          </>
        )}
      </div>
      <div
        className="flex shrink-0 items-center justify-end gap-1"
        data-desktop-no-drag=""
        data-testid="room-header-right-controls"
      >
        {/* Idle-hidden abnormal resource alert & background sync (zero footprint at rest). */}
        <RoomResourceCapsule compact={compact} tenantId={tenantId} />
        <Suspense fallback={null}>
          <Await resolve={pendingBootstrap ?? { initialRoomSeq }}>
            {(ready: { initialRoomSeq: number }) =>
              room.participation !== "left" ? (
                <RoomRealtimeSync
                  key={roomId}
                  currentActorId={currentActorId}
                  initialRoomSeq={ready.initialRoomSeq}
                  onAppliedRoomSeq={onAppliedRoomSeq}
                  onMessageCreated={onMessageCreated}
                  onStatusChange={onStatusChange}
                  onTeamMdPublished={onTeamMdPublished}
                  roomId={roomId}
                  tenantId={tenantId}
                />
              ) : null
            }
          </Await>
        </Suspense>
        {isDirectRoom ? (
          <Suspense fallback={null}>
            <LazyAnotherMeBackgroundFailureBanner
              client={client}
              roomId={roomId}
              runtimeType={directAgent?.runtime?.placement?.runtime_type}
              tenantId={tenantId}
            />
          </Suspense>
        ) : null}
        {!simple ? (
          <PinnedMessagesControl
            externalOpenNonce={pinsOpenNonce}
            hideTrigger
            onJump={onJumpToPinnedMessage}
            onPinnedCountChange={setPinnedCount}
            roomId={roomId}
            roomName={room.name}
            tenantId={tenantId}
          />
        ) : null}
        {!simple && !compact ? (
          <span className="contents" data-history-rail-header-slot="" />
        ) : null}
        {/* 3+1 Control Budget: at most 4 icon buttons at rest (<= 160px total width). */}
        {!simple && !compact ? (
          <Button
            aria-label={t(roomSurfaceMessages.searchThisRoom)}
            className="!rounded-lg border-0 text-app-muted"
            onClick={() => onOpenSearch?.({ id: roomId, name: room.name })}
            size="compactIcon"
            title={t(roomSurfaceMessages.searchThisRoom)}
            tone="ghost"
          >
            <Icon icon={Search01Icon} size={16} />
          </Button>
        ) : null}
        {!simple && showTaskShortcut ? (
          <Button
            aria-label={t(
              taskPanelOpen
                ? roomSurfaceMessages.hideTaskPanel
                : roomSurfaceMessages.showTaskPanel,
            )}
            aria-pressed={taskPanelOpen}
            className={cn(
              "relative !rounded-lg border-0",
              taskPanelOpen ? "bg-accent text-foreground" : "text-app-muted",
            )}
            data-testid="room-header-task-sidebar-toggle"
            data-voice-close={taskPanelOpen ? "true" : undefined}
            onClick={onToggleTaskPanel}
            size="compactIcon"
            title={t(
              taskPanelOpen
                ? roomSurfaceMessages.hideTaskPanel
                : roomSurfaceMessages.showTaskPanel,
            )}
            tone="ghost"
          >
            <Icon className="shrink-0" icon={CheckListIcon} size={16} />
            {isRoomRunning && !taskPanelOpen ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-full bg-app-success ring-1 ring-app-surface"
                data-testid="room-header-task-active-dot"
              />
            ) : null}
          </Button>
        ) : null}
        <RoomHeaderMenu
          conversationActions={conversationActions}
          directAgentActorId={
            room.kind === "direct" ? headerPeer?.id : undefined
          }
          isChannelRoom={Boolean(room.channel)}
          lifecycleActions={lifecycleActions}
          name={room.name}
          notificationAndViewActions={notificationAndViewActions}
          roomId={roomId}
          tenantId={tenantId}
        />
        {panelOpen ? (
          <span
            aria-hidden="true"
            className="size-8 shrink-0"
            data-panel-trigger-slot
          />
        ) : (
          <Button
            aria-label={t(roomSurfaceMessages.showSidebar)}
            aria-pressed={false}
            className="!rounded-lg border-0 text-app-muted"
            onClick={onTogglePanel}
            size="compactIcon"
            title={t(roomSurfaceMessages.showSidebar)}
            tone="ghost"
          >
            <Icon className="shrink-0" icon={SidebarRightIcon} size={16} />
          </Button>
        )}
      </div>
    </header>
  );
}
