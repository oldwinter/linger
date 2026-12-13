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
  SparklesIcon,
  StopIcon,
  UserGroupIcon,
  WorkflowSquare01Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  type CSSProperties,
  type ReactNode,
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

import {
  buildHelperDirectory,
  resolveHelperProfileFromAgent,
  type HelperPurpose,
} from "@/features/helpers/helper-surface-lite";
import { helperChatMessages } from "@/features/helpers/helper-chat.messages";
import { helperSurfaceMessages as helpersMessages } from "@/features/helpers/helper-surface.messages";
import type { HelperSnippetDraft } from "@/features/helpers/helper-snippet-saver";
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
  TeamHubRoomListItem,
  TeamHubRoomMember,
  TeamHubRoomPage,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import {
  roomOffersVoiceMaterials,
  VoiceMaterialsProvider,
} from "./chat/voice-mode/voice-materials-context";
import { useOptionalVoiceModeSession } from "./chat/voice-mode/voice-mode-session";
import { RoomRealtimeSync } from "./chat/room-realtime-sync";
import { PinnedMessagesControl } from "./chat/message-pins/pinned-messages-control";
import { handOffPath } from "./hand-off";
import { rememberLastRoom } from "./last-room";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { RoomHeaderIdentityPill } from "./room-header-identity";
import { useAgentComputerDirectory } from "./use-agent-computer-directory";
import {
  RoomChromeProvider,
  type MainRunSteerableInfo,
  type OpenBtwCabinInput,
  type OpenPanelTabInput,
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
import {
  useRoomPanelSidebar,
  useRequestedRoomTool,
  useDetailPanelFocusReturn,
} from "./use-room-panel-sidebar";
import { useRoomPresence } from "./use-room-presence";
import { readPanelTabState } from "./task-sidebar/panel-tab-store";
import {
  PANEL_COLLECTION_TAB_TITLES,
  panelTabKey,
  type PanelTabScope,
} from "./task-sidebar/panel-tab-types";
import {
  readAgentTaskSidebarPinned,
  writeAgentTaskSidebarPinned,
} from "./task-sidebar/agent-task-sidebar/agent-task-sidebar-storage";
import {
  PANEL_SIDEBAR_OVERLAY_BREAKPOINT,
  readPanelSidebarWidth,
} from "./task-sidebar/panel-width";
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
import { useBtwCabinShortcut } from "./side-chat/btw-side-cabin-shortcut";
import { useSideChatShortcut } from "./side-chat/side-chat-shortcut";
import { steerRunPath } from "./steer-run";
import { useRoomActivity } from "./use-room-activity";

// Share the after-chat warmup and immediate-open import. A warmed module renders
// directly, avoiding React.lazy's first-render Suspense delay.
let loadedRoomTaskSidebar:
  | typeof import("./task-sidebar/room-task-sidebar").RoomTaskSidebar
  | undefined;
let roomTaskSidebarModule:
  | Promise<typeof import("./task-sidebar/room-task-sidebar")>
  | undefined;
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
const LazyHelperRoomWorkspace = lazy(async () => ({
  default: (await import("@/features/helpers/helper-room-workspace"))
    .HelperRoomWorkspace,
}));
const LazyHelperSaveSnippetDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-snippet-saver"))
    .HelperSaveSnippetDialog,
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
const EMPTY_ROOMS: readonly TeamHubRoomListItem[] = [];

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

function useSyncAgentInfoPanelTitle({
  agentProfileActor,
  directAgent,
  directPeer,
  openPanelTab,
  scope,
}: {
  agentProfileActor: TeamHubActor | undefined;
  directAgent: TeamHubTenantAgent | undefined;
  directPeer: TeamHubRoom["direct_peer"];
  openPanelTab: (input: OpenPanelTabInput) => void;
  scope: PanelTabScope;
}) {
  useLayoutEffect(() => {
    if (!agentProfileActor) return;
    openPanelTab({
      kind: "agentInfo",
      actorId: agentProfileActor.id,
      title: agentProfileActor.display_name,
    });
  }, [agentProfileActor, openPanelTab]);
  const agentInfoActorId = useRef<string | undefined>(undefined);
  const agentInfoTitle = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const agent =
      directAgent?.actor ??
      (directPeer?.kind === "agent" ? directPeer : undefined);
    if (!agent) return;
    const title = agent.display_name;
    if (
      agentInfoActorId.current === agent.id &&
      agentInfoTitle.current === title
    ) {
      return;
    }
    if (!agentInfoActorId.current) {
      agentInfoActorId.current = agent.id;
      agentInfoTitle.current = title;
      return;
    }
    if (agentInfoActorId.current === agent.id) {
      agentInfoActorId.current = agent.id;
      agentInfoTitle.current = title;
      const tabId = panelTabKey("agentInfo", { actorId: agent.id });
      if (readPanelTabState(scope).tabs[tabId]) {
        openPanelTab({
          kind: "agentInfo",
          actorId: agent.id,
          preserveAgentInfoActivity: true,
          title,
        });
      }
      return;
    }
    agentInfoActorId.current = agent.id;
    agentInfoTitle.current = title;
    openPanelTab({
      kind: "agentInfo",
      actorId: agent.id,
      preserveAgentInfoActivity: true,
      title,
    });
  }, [directAgent, directPeer, openPanelTab, scope]);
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
  useCloseDepartedProfile(
    searchParams.get("profile"),
    members.items.map((member) => member.actor.id),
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
  const actorItems = actors?.items ?? EMPTY_ACTORS;
  const tenantAgentItems = tenantAgents?.items ?? EMPTY_TENANT_AGENTS;
  const availabilityItems =
    tenantAgentAvailability?.items ?? EMPTY_AVAILABILITY;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [helperEditOpen, setHelperEditOpen] = useState(false);
  const [helperArchiveOpen, setHelperArchiveOpen] = useState(false);
  const [helperRestoreOpen, setHelperRestoreOpen] = useState(false);
  const [snippetDraft, setSnippetDraft] = useState<HelperSnippetDraft | null>(
    null,
  );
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
  const roomSurfaceRef = useRef<HTMLElement>(null);
  const currentActorId = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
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
  const sideChatParentRoomId =
    room.side_chat_of_room_id ?? (isMainDirectRoom ? room.id : undefined);
  const canCreateSideChat = Boolean(
    sideChatParentRoomId &&
    room.direct_peer?.kind === "agent" &&
    room.direct_peer_active !== false &&
    room.participation !== "left",
  );
  const directAgent = isDirectRoom
    ? tenantAgentItems.find((agent) => agent.actor.id === room.direct_peer?.id)
    : undefined;
  const cachedRooms =
    queryClient.getQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(tenantId))
      ?.items ?? EMPTY_ROOMS;
  const directHelperProfile = useMemo(
    () =>
      isMainDirectRoom && directAgent && directAgent.agent_type !== "anotherme"
        ? resolveHelperProfileFromAgent({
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
  const peerName = livePeerName || room.direct_peer?.display_name;
  const roomTitle =
    isMainDirectRoom && peerName ? agentDisplayName(peerName, t) : room.name;
  const presentationRoom =
    roomTitle === room.name ? room : { ...room, name: roomTitle };
  const createSideChatMutation = useMutation({
    mutationFn: (forkedFromMessageId?: string) => {
      if (!sideChatParentRoomId) {
        return Promise.reject(new Error("Side Chat parent Room is missing"));
      }
      return createRoomSideChat(
        client,
        sideChatParentRoomId,
        forkedFromMessageId
          ? { forked_from_message_id: forkedFromMessageId }
          : {},
      );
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
    createSideChatMutation.mutate(undefined);
  }, [canCreateSideChat, createSideChatMutation]);
  const handleForkToSideChat = useCallback(
    (message: TeamHubMessage) => {
      if (!canCreateSideChat || createSideChatMutation.isPending) return;
      createSideChatMutation.mutate(message.id);
    },
    [canCreateSideChat, createSideChatMutation],
  );
  useSideChatShortcut(handleCreateSideChat, {
    enabled: canCreateSideChat,
  });
  const canOpenBtwCabin =
    room.participation !== "left" &&
    !room.archived_at &&
    !room.channel &&
    room.kind !== "thread" &&
    !room.side_chat_of_room_id;
  const [btwCabinState, setBtwCabinState] = useState<{
    readonly initialPrompt?: string;
    readonly open: boolean;
    readonly targetAgentActorId?: string;
  }>({ open: false });
  const [mainRunSteerable, setMainRunSteerable] =
    useState<MainRunSteerableInfo | null>(null);
  const openBtwCabin = useCallback(
    (input?: OpenBtwCabinInput) => {
      if (!canOpenBtwCabin) return;
      setBtwCabinState((current) => ({
        open: true,
        initialPrompt: input?.initialPrompt,
        targetAgentActorId:
          input?.targetAgentActorId ?? current.targetAgentActorId,
      }));
    },
    [canOpenBtwCabin],
  );
  const toggleBtwCabin = useCallback(() => {
    if (!canOpenBtwCabin) return;
    setBtwCabinState((current) => ({
      open: !current.open,
    }));
  }, [canOpenBtwCabin]);
  const closeBtwCabin = useCallback(() => {
    setBtwCabinState({ open: false });
  }, []);
  const reportMainRunSteerable = useCallback(
    (info: MainRunSteerableInfo | null) => {
      setMainRunSteerable((current) => {
        if (current === null && info === null) return current;
        if (
          current &&
          info &&
          current.agentId === info.agentId &&
          current.agentName === info.agentName
        ) {
          return current;
        }
        return info;
      });
    },
    [],
  );
  useBtwCabinShortcut(toggleBtwCabin, {
    enabled: canOpenBtwCabin,
  });
  const btwAgentMembers = useMemo(
    () =>
      members.items
        .filter((member) => member.actor.kind === "agent")
        .map((member) => ({
          displayName: member.actor.display_name,
          id: member.actor.id,
        })),
    [members.items],
  );
  const btwDirectPeer = useMemo(
    () =>
      room.kind === "direct" && room.direct_peer?.kind === "agent"
        ? {
            displayName: peerName ?? room.direct_peer.display_name,
            id: room.direct_peer.id,
          }
        : undefined,
    [peerName, room.direct_peer, room.kind],
  );
  // Cmd/Ctrl+F finds inside the open Room, at the same scope the header's
  // Search control opens. Outside a Room this component is not mounted.
  useRoomSearchShortcut(
    () => shell?.openRoomSearch?.({ id: roomId, name: roomTitle }),
    Boolean(shell?.openRoomSearch),
  );
  const currentActorIsOwner = members.items.some(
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
  const {
    clearThreadSearchParams,
    closePanel,
    focusMessageId,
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
  });
  const activePanelTabId = useMemo(() => {
    void panelTabRevision;
    void reportedActiveTabId;
    return readPanelTabState(scope).activeTabId;
  }, [panelTabRevision, reportedActiveTabId, scope]);
  const detailOpen = Boolean(legacyProfileActor) || panelVisible;
  // Narrow layouts hide the chat behind the panel; follow the requested state so
  // the chat is back under the panel while it slides away.
  const panelLayoutActive = panelVisible;
  const notifyRightPanelOpen = shell?.onRightPanelOpenChange;
  useEffect(() => {
    notifyRightPanelOpen?.(Boolean(legacyProfileActor) || panelLayoutActive);
  }, [legacyProfileActor, notifyRightPanelOpen, panelLayoutActive]);
  useEffect(() => {
    return () => {
      notifyRightPanelOpen?.(false);
    };
  }, [notifyRightPanelOpen]);
  const openPanelTabFromRoom = useDetailPanelFocusReturn({
    detailOpen,
    openPanelTab,
    preventScroll: searchParams.has("message"),
    roomSurfaceRef,
  });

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
  );

  const autoRestoreTaskPanelRef = useRef<string | null>(null);
  useEffect(() => {
    if (temporary) return;
    const scopeKey = `${identity.account.id}:${tenantId}:${roomId}`;
    if (autoRestoreTaskPanelRef.current === scopeKey) return;
    autoRestoreTaskPanelRef.current = scopeKey;
    if (searchParams.has("profile") || searchParams.has("thread")) return;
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
      setSearchParams((current) => roomProfileSearchParams(current, actorId));
    },
    [actorItems, openPanelTabFromRoom, setSearchParams],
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
      ...(isMainDirectRoom && canCreateSideChat
        ? { onForkToSideChat: handleForkToSideChat }
        : {}),
      ...(isHelperArchived
        ? { onRequestRestoreHelper: () => setHelperRestoreOpen(true) }
        : {}),
      ...(!room.archived_at && !room.direct_peer_archived
        ? { onSaveHelperSnippet: handleSaveHelperSnippet }
        : {}),
      ...(canOpenBtwCabin
        ? {
            openBtwCabin,
            reportMainRunSteerable,
          }
        : {}),
      recordMessagePresentation,
      registerComposerDraftInserter,
      insertComposerDraft,
      status: realtimeStatus,
    }),
    [
      canCreateSideChat,
      canOpenBtwCabin,
      focusMessageId,
      handleForkToSideChat,
      handleSaveHelperSnippet,
      insertComposerDraft,
      isHelperArchived,
      isMainDirectRoom,
      lastAppliedRoomSeq,
      messagePresentations,
      openBtwCabin,
      openPanelTabFromRoom,
      openProfile,
      openRoomSearch,
      realtimeStatus,
      recordMessagePresentation,
      registerComposerDraftInserter,
      reportMainRunSteerable,
      room.archived_at,
      room.direct_peer_archived,
    ],
  );

  function closeProfile() {
    setSearchParams(roomProfileSearchParams(searchParams));
  }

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
          className="app-room-layout min-h-0 min-w-0 flex-1 overflow-clip"
          data-detail-open={Boolean(legacyProfileActor) || panelLayoutActive}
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
                  directHelperProfile?.canArchive || isHelperArchived,
                )}
                helperCanEdit={Boolean(directHelperProfile?.canEdit)}
                helperPurpose={directHelperProfile?.purpose}
                initialRoomSeq={initialRoomSeq}
                pendingBootstrap={pendingBootstrap}
                isChatView={isChatView}
                members={members.items}
                onAppliedRoomSeq={setLastAppliedRoomSeq}
                onArchiveHelper={() => setHelperArchiveOpen(true)}
                onEditHelper={() => setHelperEditOpen(true)}
                onOpenSearch={shell?.openRoomSearch}
                onRestoreHelper={() => setHelperRestoreOpen(true)}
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
                onTogglePanel={togglePanel}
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
                  mainChatLabel={peerName ?? roomTitle}
                  onCreateSideChat={handleCreateSideChat}
                  runningRoomIds={runningRoomIds}
                  tenantId={tenantId}
                />
              ) : null}

              {mountHelperWorkspace && directHelperActorId ? (
                <Suspense fallback={null}>
                  <LazyHelperRoomWorkspace
                    accountId={identity.account.id}
                    agentActorId={directHelperActorId}
                    archiveOpen={helperArchiveOpen}
                    currentActorId={currentActorId}
                    directAgent={directAgent}
                    editOpen={helperEditOpen}
                    isRunning={runningRoomIds.includes(roomId)}
                    onCloseArchive={() => setHelperArchiveOpen(false)}
                    onCloseEdit={() => setHelperEditOpen(false)}
                    onCloseRestore={() => setHelperRestoreOpen(false)}
                    onOpenRestore={() => setHelperRestoreOpen(true)}
                    onOpenRoutines={() =>
                      openPanelTabFromRoom({
                        kind: "routines",
                        title: PANEL_COLLECTION_TAB_TITLES.routines,
                      })
                    }
                    onOpenTaskPanel={toggleTaskPanel}
                    restoreOpen={helperRestoreOpen}
                    room={presentationRoom}
                    rooms={cachedRooms}
                    tenantAgents={tenantAgentItems}
                    tenantId={tenantId}
                  />
                </Suspense>
              ) : null}

              {/* A layout-neutral wrapper; the desktop app draws it as a card. */}
              <div className="room-surface-card flex min-h-0 min-w-0 flex-1 flex-col">
                <RouteContentBoundary>
                  <Outlet context={roomOutletContext} />
                </RouteContentBoundary>
              </div>
            </main>
            {canOpenBtwCabin && btwCabinState.open ? (
              <Suspense fallback={null}>
                <LazyBtwSideCabin
                  accountId={identity.account.id}
                  agentMembers={btwAgentMembers}
                  client={client}
                  directPeer={btwDirectPeer}
                  initialPrompt={btwCabinState.initialPrompt}
                  initialTargetAgentActorId={btwCabinState.targetAgentActorId}
                  insertComposerDraft={insertComposerDraft}
                  mainRunSteerable={mainRunSteerable}
                  onClose={closeBtwCabin}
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
                    room.kind === "room" && !room.channel && currentActorIsOwner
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
            {deleteOpen ? (
              <Suspense fallback={null}>
                <LazyRoomDeleteDialog
                  onClose={() => setDeleteOpen(false)}
                  room={presentationRoom}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {snippetDraft ? (
              <Suspense fallback={null}>
                <LazyHelperSaveSnippetDialog
                  defaultTargetActorId={
                    directAgent?.agent_type !== "anotherme"
                      ? directAgent?.actor.id
                      : undefined
                  }
                  draft={snippetDraft}
                  helpers={helperDirectory}
                  onClose={() => setSnippetDraft(null)}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
          </div>
        </div>
      </RoomCollaborationScope>
    </RoomChromeProvider>
  );
}

/** Chat and its kept-alive panels share one account/Room-scoped collaboration state. */
function RoomCollaborationScope({
  accountId,
  room,
  tenantId,
  voiceEnabled,
  children,
}: {
  accountId: string;
  room: TeamHubRoom;
  tenantId: string;
  voiceEnabled: boolean;
  children: ReactNode;
}) {
  const voice = useOptionalVoiceModeSession();
  const voiceRoomId = voice?.session?.target.roomId;
  // While Voice Mode runs for another Room, Message text selected here is
  // collected for that Room's next turn.
  const remote =
    voiceRoomId !== undefined &&
    voiceRoomId !== room.id &&
    voice?.session?.target.tenantId === tenantId;
  const targetRoomId = remote ? voiceRoomId : room.id;
  const scope = useMemo(
    () => ({ accountId, roomId: targetRoomId, tenantId }),
    [accountId, targetRoomId, tenantId],
  );
  return (
    <VoiceMaterialsProvider
      scope={scope}
      enabled={voiceEnabled && (remote || roomOffersVoiceMaterials(room))}
      remote={remote}
    >
      {children}
    </VoiceMaterialsProvider>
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

function RoomPanelSidebarFallback({
  accountId,
  onClose,
  onReveal,
}: {
  accountId: string;
  onClose: () => void;
  onReveal: () => void;
}) {
  const t = useT();
  useLayoutEffect(onReveal, [onReveal]);
  return (
    <aside
      aria-busy="true"
      aria-label={t(roomSurfaceMessages.loadingPanelSidebar)}
      className="panel-sidebar relative h-full min-h-0 shrink-0 bg-app-sidebar"
      data-open="true"
      data-voice-area="sidebar"
      style={
        {
          "--panel-sidebar-width": `${readPanelSidebarWidth(accountId)}px`,
        } as CSSProperties
      }
    >
      <div className="panel-sidebar-body flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden px-1 pb-1">
        <div className="flex h-11 shrink-0 items-center gap-2 px-1">
          <span className="text-xs text-app-muted">
            {t(roomSurfaceMessages.sidebar)}
          </span>
          <Button
            data-voice-close
            aria-label={t(roomSurfaceMessages.hideSidebar)}
            className="ml-auto !rounded-lg border-0 text-app-muted"
            onClick={onClose}
            size="compactIcon"
            tone="ghost"
          >
            <Icon icon={SidebarRightIcon} size={16} />
          </Button>
        </div>
        <div
          className="flex min-h-0 flex-1 items-center justify-center rounded-xl bg-card/60 text-sm text-app-muted"
          role="status"
        >
          {t(roomSurfaceMessages.loadingSidebar)}
        </div>
      </div>
    </aside>
  );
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
  const archiveRoom = useRoomArchive(tenantId, { showErrorToast: true });
  const t = useT();
  const isDirectRoom = room.kind === "direct";
  const isSideChat = Boolean(room.side_chat_of_room_id);
  const sideChatsQuery = useQuery({
    ...roomSideChatsQueryOptions(client, tenantId, room.id, true),
    enabled: canCreateSideChat && !isSideChat,
  });
  const standardSideChats = (
    Array.isArray(sideChatsQuery.data?.items) ? sideChatsQuery.data.items : []
  ).filter((item) => item.side_chat_kind !== "btw");
  const activeSideChats = standardSideChats.filter((item) => !item.archived_at);
  const archivedSideChats = standardSideChats.filter((item) =>
    Boolean(item.archived_at),
  );
  const showHeaderSideChatButton =
    canCreateSideChat &&
    !isSideChat &&
    !sideChatsQuery.isPending &&
    activeSideChats.length === 0;
  const archivedSideChatsMenuAction =
    !isSideChat && activeSideChats.length === 0 && archivedSideChats.length > 0
      ? [
          {
            children: archivedSideChats.map((item) => ({
              label: item.title,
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
  const headerPeer =
    room.direct_peer?.kind === "agent" ? room.direct_peer : undefined;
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

  const roomActions = [
    {
      icon: FileAddIcon,
      label: t(roomSurfaceMessages.addDocumentAction),
      onSelect: onOpenFiles,
    },
    ...(room.kind === "room"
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
    ...(room.kind === "room"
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
            <Button
              aria-label={t(
                taskPanelOpen
                  ? roomSurfaceMessages.hideTaskPanel
                  : roomSurfaceMessages.showTaskPanel,
              )}
              aria-pressed={taskPanelOpen}
              className={cn(
                "!rounded-lg border-0",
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
            </Button>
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
        <RoomHeaderMenu
          actions={[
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
            ...(helperCanEdit && onEditHelper
              ? [
                  {
                    icon: <Icon icon={SparklesIcon} size={14} />,
                    label: t(helpersMessages.adjustHelperAction),
                    onSelect: onEditHelper,
                  },
                ]
              : []),
            ...archivedSideChatsMenuAction,
            ...(!canManageArchive && helperCanArchive
              ? [
                  {
                    icon: (
                      <Icon
                        icon={isArchived ? ArchiveRestoreIcon : Archive02Icon}
                        size={14}
                      />
                    ),
                    label: t(
                      isArchived
                        ? helperChatMessages.restoreHelperAction
                        : helpersMessages.archiveHelperAction,
                    ),
                    onSelect: () => {
                      if (isArchived) onRestoreHelper?.();
                      else onArchiveHelper?.();
                    },
                    separatorBefore: true,
                    voiceRisk: "never" as const,
                  },
                ]
              : []),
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
