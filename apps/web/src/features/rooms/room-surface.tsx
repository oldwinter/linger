import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  Archive02Icon,
  ArchiveRestoreIcon,
  CheckListIcon,
  Clock01Icon,
  Delete02Icon,
  FileAddIcon,
  Login01Icon,
  Logout01Icon,
  Search01Icon,
  Share08Icon,
  SidebarRightIcon,
  StopIcon,
  UserGroupIcon,
  WorkflowSquare01Icon,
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

import type { HelperPurpose } from "@/features/helpers/profile";
import {
  buildRoomHeaderHelperActions,
  RoomHelperSnippetDialogSlot,
  RoomHelperWorkspaceSlot,
  useRoomHelperSurface,
} from "@/features/helpers/room-helper-host";
import { OnboardingLxChecklistPill } from "@/features/onboarding-lx/checklist-pill";
import { RecentChats } from "./interface-mode/mode-controls";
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
import { useRoomSearchShortcut } from "@/features/search/search-shortcut";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";
import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type { RoomRealtimeStatus } from "@/features/teamhub/event-transport";
import type {
  TeamHubActor,
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubRoomPage,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import {
  RoomCollaborationScope,
  RoomPanelSidebarFallback,
} from "./room-surface-slots";
import { RoomRealtimeSync } from "./chat/room-realtime-sync";
import { PinnedMessagesControl } from "./chat/message-pins/pinned-messages-control";
import { handOffPath } from "./hand-off";
import { rememberLastRoom } from "./last-room";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { RoomHeaderIdentityPill } from "./room-header-identity";
import { useAgentComputerDirectory } from "./use-agent-computer-directory";
import {
  RoomChromeProvider,
  type RoomOutletContext,
} from "./room-connectivity";
import { RoomHeaderMenu } from "./room-header-menu";
import { requireRoomRouteParam } from "./room-route-params";
import {
  documentQueryKey,
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryKey,
} from "./room-queries";
import { selectAutoOpenMessageFile } from "./auto-open-message-file";
import { isArchivableRoom, useRoomArchive } from "./use-room-archive";
import { stepOutPath } from "./step-out";
import { readSourceJumpNonce } from "./source-jump";
import {
  useRoomPanelSidebar,
  useRequestedRoomTool,
  useDetailPanelFocusReturn,
} from "./use-room-panel-sidebar";
import { useRoomPresence } from "./use-room-presence";
import { readPanelTabState } from "./task-sidebar/panel-tab-store";
import { useSyncAgentInfoPanelTitle } from "./use-sync-agent-info-panel-title";
import {
  PANEL_COLLECTION_TAB_IDS,
  PANEL_COLLECTION_TAB_TITLES,
  panelTabKey,
  type PanelTabScope,
} from "./task-sidebar/panel-tab-types";
import {
  readAgentTaskSidebarPinned,
  writeAgentTaskSidebarPinned,
} from "./task-sidebar/agent-task-sidebar/agent-task-sidebar-storage";
import { PANEL_SIDEBAR_OVERLAY_BREAKPOINT } from "./task-sidebar/panel-width";
import { AuthenticatedRouteLoading } from "./route-loading-surface";
import { RoomPresentationBoundary } from "./room-presentation-boundary";
import { MobileNavigationButton } from "./mobile-navigation";
import { roomSurfaceMessages } from "./room-surface.messages";
import { RoomWatchLink } from "./room-watch-link";
import { SideChatHeaderButton } from "./side-chat/side-chat-header-button";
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
  const canDeleteDeletedAgentRoom =
    isMainDirectRoom &&
    room.direct_peer_active === false &&
    !room.direct_peer_archived &&
    currentActorIsOwner;

  useEffect(() => {
    rememberLastRoom(
      identity.account.id,
      tenantId,
      sideChatParentRoomId ?? roomId,
    );
  }, [identity.account.id, roomId, sideChatParentRoomId, tenantId]);

  const mode = useInterfaceMode();
  const layout = mode?.preview ? "preview" : mode?.simple ? "simple" : "expert";
  const [session] = useState<NonNullable<PanelTabScope["temporary"]>>({});
  const temporary = layout === "expert" ? undefined : session;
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
  // open opens in the panel at once.
  function openDeliveredMessageFile(message: TeamHubMessage) {
    if (mode?.simple) return;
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
  const roomOutletContext: RoomOutletContext = useMemo(
    () => ({
      prefetchPanel: prefetchRoomTaskSidebar,
      focusPanelMessageId: focusMessageId,
      lastAppliedRoomSeq,
      messagePresentations,
      openProfile,
      openPanelTab: openPanelTabFromRoom,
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
      openPanelTabFromRoom,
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
                onEditHelper={() => helperSurface.setHelperEditOpen(true)}
                onOpenSearch={shell?.openRoomSearch}
                onRestoreHelper={() => helperSurface.setHelperRestoreOpen(true)}
                onMessageCreated={openDeliveredMessageFile}
                onTeamMdPublished={() => {
                  if (!mode?.simple) openCollaboration();
                }}
                onJumpToPinnedMessage={openPinnedMessage}
                onOpenAgent={openProfile}
                onOpenCollaboration={openCollaboration}
                onOpenDelete={() => setDeleteOpen(true)}
                onOpenFiles={() =>
                  openPanelTabFromRoom({
                    kind: "file",
                    title: PANEL_COLLECTION_TAB_TITLES.file,
                  })
                }
                onOpenRoutines={() =>
                  openPanelTabFromRoom({
                    kind: "routines",
                    title: PANEL_COLLECTION_TAB_TITLES.routines,
                  })
                }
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
                canDeleteDeletedAgentRoom={canDeleteDeletedAgentRoom}
                activePanelTabId={activePanelTabId}
                panelOpen={panelOpen}
                taskPanelOpen={taskPanelOpen}
                room={presentationRoom}
                roomId={roomId}
                tenantId={tenantId}
              />

              {sideChatParentRoomId ? (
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
  activePanelTabId,
  canCreateSideChat,
  canDeleteDeletedAgentRoom,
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
  onEditHelper,
  onMessageCreated,
  onRestoreHelper,
  onTeamMdPublished,
  onJumpToPinnedMessage,
  onOpenAgent,
  onOpenCollaboration,
  onOpenDelete,
  onOpenFiles,
  onOpenRoutines,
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
  activePanelTabId: string | null;
  canCreateSideChat: boolean;
  canDeleteDeletedAgentRoom: boolean;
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
  onEditHelper?: () => void;
  onMessageCreated: (message: TeamHubMessage) => void;
  onRestoreHelper?: () => void;
  onTeamMdPublished: () => void;
  onJumpToPinnedMessage: (messageId: string) => void;
  onOpenAgent: (actorId: string) => void;
  onOpenCollaboration: () => void;
  onOpenDelete: () => void;
  onOpenFiles: () => void;
  onOpenRoutines: () => void;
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
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const mode = useInterfaceMode();
  const simple = isChatView && mode?.simple;
  const activity = useRoomActivity(tenantId, true);
  const { runningRoomIds } = activity;
  const [taskShortcutRoom, setTaskShortcutRoom] = useState<string>();
  const showTaskShortcut =
    taskPanelOpen ||
    runningRoomIds.includes(roomId) ||
    taskShortcutRoom === roomId;
  const archiveRoom = useRoomArchive(tenantId, { showErrorToast: true });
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
  const offerSideChat =
    isDirectRoom &&
    canCreateSideChat &&
    !isSideChat &&
    !sideChatsQuery.isPending &&
    activeSideChats.length === 0;
  const archivedSideChatsMenuAction =
    isDirectRoom &&
    !isSideChat &&
    activeSideChats.length === 0 &&
    archivedSideChats.length > 0
      ? [
          {
            children: archivedSideChats.map((item) => ({
              label:
                (typeof item.title === "string" ? item.title : "").trim() ||
                t(sideChatMessages.newSideChat),
              onSelect: () => {
                void navigate(
                  `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.id)}/chat`,
                );
              },
            })),
            icon: <Icon icon={Archive02Icon} size={14} />,
            label: t(sideChatMessages.archivedToggle, {
              count: archivedSideChats.length,
            }),
            separatorBefore: true,
            voiceRisk: "never" as const,
          },
        ]
      : [];
  const isArchived = Boolean(room.archived_at || room.direct_peer_archived);
  const canManageArchive =
    currentActorIsOwner && isArchivableRoom(room) && !room.direct_peer_archived;
  const helperMenuActions = buildRoomHeaderHelperActions({
    canManageArchive,
    helperCanArchive,
    helperCanEdit,
    isArchived,
    onArchiveHelper,
    onEditHelper,
    onRestoreHelper,
    t,
  });
  const headerPeer =
    room.direct_peer?.kind === "agent" ? room.direct_peer : undefined;
  const headerRef = useRef<HTMLElement>(null);
  const [compact, setCompact] = useState(false);
  const showHeaderSideChatButton = !compact && offerSideChat;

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

  const roomActions = [
    {
      icon: FileAddIcon,
      label: t(roomSurfaceMessages.addDocumentAction),
      onSelect: onOpenFiles,
    },
    ...(room.kind === "room" && !isSideChat
      ? [
          {
            icon: WorkflowSquare01Icon,
            label: t(roomSurfaceMessages.howWorkMoves),
            onSelect: onOpenCollaboration,
          },
          {
            icon: UserGroupIcon,
            label: t(roomSurfaceMessages.whoCanManage),
            onSelect: onOpenSettings,
          },
        ]
      : []),
    ...(runningRoomIds.includes(roomId)
      ? [
          {
            icon: StopIcon,
            label: t(roomSurfaceMessages.steerThisRun),
            path: steerRunPath(tenantId, roomId),
          },
        ]
      : []),
    ...(room.kind !== "thread"
      ? [
          {
            icon: Share08Icon,
            label: t(roomSurfaceMessages.handOff),
            path: handOffPath(tenantId, roomId),
          },
        ]
      : []),
    ...(room.kind === "room" && !isSideChat
      ? [
          {
            icon: Clock01Icon,
            label: t(roomSurfaceMessages.routinesAction),
            onSelect: onOpenRoutines,
          },
          {
            icon: room.participation === "left" ? Login01Icon : Logout01Icon,
            label: t(
              room.participation === "left"
                ? roomSurfaceMessages.comeBack
                : roomSurfaceMessages.stepOut,
            ),
            path: stepOutPath(tenantId, roomId),
          },
        ]
      : []),
  ]
    .filter((action) => !("path" in action) || action.path !== pathname)
    .map((action) => ({
      icon: <Icon icon={action.icon} size={14} />,
      label: action.label,
      onSelect:
        "onSelect" in action
          ? action.onSelect
          : () => void navigate(action.path),
    }));

  const detailsTabId = headerPeer
    ? panelTabKey("agentInfo", { actorId: headerPeer.id })
    : panelTabKey("roomSettings", {});
  const detailsOpen = panelOpen && activePanelTabId === detailsTabId;

  return (
    <header
      ref={headerRef}
      className={`room-chat-header room-header ${isChatView ? "room-header--chat" : ""} grid h-(--app-header-height) shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 bg-app-surface pl-3 pr-4`}
    >
      <div className="flex min-w-0 items-center">
        {simple ? (
          <RecentChats
            activity={activity}
            rooms={mode.rooms}
            tenantId={tenantId}
            pending={mode.pending}
            onActions={mode.openActions}
            onSearch={mode.openSearch}
          />
        ) : (
          <MobileNavigationButton />
        )}
        <span
          aria-hidden="true"
          className="room-header-list-toggle-slot hidden size-8 shrink-0"
          data-chat-list-toggle-slot=""
          data-desktop-no-drag=""
        />
      </div>
      <div className="flex min-w-0 items-center gap-2">
        {room.channel ? null : (
          <>
            {/* Avatar + name chip; the avatar button covers the whole chip and
                opens the Agent or Room page in the side panel, collapsing only
                when that page is already active. */}
            <RoomHeaderIdentityPill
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
            {isDirectRoom &&
            room.direct_peer_active === false &&
            !room.direct_peer_archived ? (
              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
                {t(roomSurfaceMessages.roomDeleted)}
              </span>
            ) : null}
            {isArchived ? (
              <span
                className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground"
                data-testid="room-header-archived-badge"
              >
                {t(roomSurfaceMessages.roomArchived)}
              </span>
            ) : null}
          </>
        )}
      </div>
      <div
        className={cn(
          "flex shrink-0 items-center justify-end",
          compact ? "gap-1" : "gap-3",
        )}
      >
        <RoomResourceCapsule compact={compact} tenantId={tenantId} />
        {!simple && showHeaderSideChatButton ? (
          <SideChatHeaderButton
            compact={compact}
            creating={creatingSideChat}
            onCreate={onCreateSideChat}
          />
        ) : null}
        {!simple && <RoomWatchLink roomId={roomId} tenantId={tenantId} />}
        {/* Bootstrap sync is background work; the header shows nothing for it. */}
        <Suspense fallback={null}>
          <Await resolve={pendingBootstrap ?? { initialRoomSeq }}>
            {(ready: { initialRoomSeq: number }) =>
              room.participation !== "left" ? (
                <RoomRealtimeSync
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
        {!simple && (
          <>
            <PinnedMessagesControl
              onJump={onJumpToPinnedMessage}
              roomId={roomId}
              roomName={room.name}
              tenantId={tenantId}
            />
            {showTaskShortcut && (
              <Button
                aria-label={t(
                  taskPanelOpen
                    ? roomSurfaceMessages.hideTaskPanel
                    : roomSurfaceMessages.showTaskPanel,
                )}
                aria-pressed={taskPanelOpen}
                className={cn(
                  "!rounded-lg border-0",
                  taskPanelOpen
                    ? "bg-accent text-foreground"
                    : "text-app-muted",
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
              </Button>
            )}
          </>
        )}
        {!simple && !compact && canDeleteDeletedAgentRoom ? (
          <Button
            data-voice-risk="never"
            aria-label={t(
              isArchived
                ? roomSurfaceMessages.restoreRoom
                : roomSurfaceMessages.archiveRoom,
            )}
            className="!rounded-lg border-0 text-app-muted"
            disabled={archiveRoom.isPending}
            onClick={() =>
              archiveRoom.mutate({
                archived: !isArchived,
                roomId,
                roomName: room.name,
              })
            }
            size="compactIcon"
            title={t(
              isArchived
                ? roomSurfaceMessages.restoreRoom
                : roomSurfaceMessages.archiveRoom,
            )}
            tone="ghost"
          >
            <Icon
              icon={isArchived ? ArchiveRestoreIcon : Archive02Icon}
              size={16}
            />
          </Button>
        ) : null}
        {simple ? <OnboardingLxChecklistPill /> : null}
        <RoomHeaderMenu
          directAgentActorId={
            room.kind === "direct" ? headerPeer?.id : undefined
          }
          actions={[
            ...(compact && !simple && offerSideChat
              ? [
                  {
                    disabled: creatingSideChat,
                    label: t(sideChatMessages.newSideChatAria),
                    onSelect: onCreateSideChat,
                  },
                ]
              : []),
            ...(simple || compact
              ? [
                  {
                    icon: <Icon icon={Search01Icon} size={14} />,
                    label: t(roomSurfaceMessages.searchThisRoom),
                    onSelect: () =>
                      onOpenSearch?.({ id: roomId, name: room.name }),
                  },
                ]
              : []),
            ...roomActions,
            ...(!simple && !showTaskShortcut
              ? [
                  {
                    label: t(roomSurfaceMessages.showTaskPanel),
                    onSelect: () => {
                      setTaskShortcutRoom(roomId);
                      onToggleTaskPanel();
                    },
                  },
                ]
              : []),
            ...helperMenuActions.editActions,
            ...archivedSideChatsMenuAction,
            ...helperMenuActions.lifecycleActions,
            ...(canManageArchive
              ? [
                  {
                    disabled: archiveRoom.isPending,
                    icon: (
                      <Icon
                        icon={isArchived ? ArchiveRestoreIcon : Archive02Icon}
                        size={14}
                      />
                    ),
                    label: t(
                      isArchived
                        ? roomSurfaceMessages.restoreRoom
                        : roomSurfaceMessages.archiveRoom,
                    ),
                    onSelect: () =>
                      archiveRoom.mutate({
                        archived: !isArchived,
                        roomId,
                        roomName: room.name,
                      }),
                    separatorBefore: true,
                    voiceRisk: "never" as const,
                  },
                  {
                    danger: true,
                    icon: <Icon icon={Delete02Icon} size={14} />,
                    label: t(roomSurfaceMessages.deleteRoom),
                    onSelect: onOpenDelete,
                    voiceRisk: "never" as const,
                  },
                ]
              : []),
          ]}
          name={room.name}
          roomId={roomId}
          tenantId={tenantId}
        />
        {simple && !panelOpen ? null : panelOpen ? (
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
