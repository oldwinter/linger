import {
  desktopTerminalTarget,
  openTerminal,
} from "@/features/herdr-core/terminal-navigation";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Outlet,
  useLocation,
  useMatch,
  useNavigate,
  useNavigation,
  useParams,
} from "react-router";

import { DesktopBarSlot } from "@/app/desktop-frame";
import {
  desktopInterfaceMode,
  isDesktopShell,
  subscribeDesktopPocketNoteUpdated,
  subscribeDesktopWindowNavigate,
} from "@/app/desktop-shell";
import { AccountMenu } from "@/features/auth/account-menu";
import {
  DesktopUpdateEntry,
  hasDesktopUpdateBridge,
} from "@/features/desktop-update/desktop-update-entry";
import { authMessages } from "@/features/auth/auth.messages";
import { useLogout } from "@/features/auth/use-logout";

import { Button } from "@/components/ui/button";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import {
  CoreModulesProvider,
  useCoreModuleEnabled,
} from "@/features/core-modules/core-modules-context";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { OnboardingLxProvider } from "@/features/onboarding-lx/context";

const LazyAirgapCapsule = lazy(
  () => import("@/features/airgap/airgap-capsule"),
);
import { TearOffHost } from "@/features/pinned-widgets/tear-off-host";
import { BotFmMiniBar } from "@/features/bot-fm/bot-fm-mini-bar";
import { useCarriedMeeting } from "@/features/memory/meeting-carry";
import { useOpenMeetingAtStart } from "@/features/memory/use-open-meeting-at-start";
import { useJumpShortcut } from "@/features/jump/jump-shortcut";
import type {
  RoomShellOutletContext,
  SearchRoomScope,
} from "@/features/search/room-search-scope";
import { useGlobalSearchShortcut } from "@/features/search/search-shortcut";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import type {
  TeamHubCurrentIdentity,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { ActorAvatarImageProvider } from "./members/actor-avatar-image";
import {
  MobileNavigationButton,
  OpenMobileNavigationContext,
} from "./mobile-navigation";
import { routeLayoutKey } from "./route-layout-key";
import { pickLandingRoom, readLastRoom } from "./last-room";
import { InterfaceContext } from "./interface-mode/workspace-context";
import { useInterfacePreferences } from "./interface-mode/use-interface-preferences";
import {
  PreviewBar,
  ComposerTools,
  Invitation,
} from "./interface-mode/mode-controls";
import { useActionCenterShortcut } from "./action-center-shortcut";
import {
  OPEN_ACTION_CENTER_EVENT,
  parseActionCenterTab,
  parseDesktopActionCenterPath,
  type OpenActionCenterEventDetail,
} from "./action-center/action-center-events";
import type { ActionCenterTab } from "./action-center/action-center-summary";
import {
  needsYouInboxCount,
  useNeedsYouInbox,
} from "./action-center/use-needs-you-inbox";
import { pocketNotesQueryKey } from "./pocket-notes/pocket-note-queries";
import { tenantSideChatsQueryKey } from "./side-chat/side-chat-queries";
import { teamHubQueryRoot } from "./room-queries";
import { requestPocketNoteClose } from "./pocket-notes/pocket-note-hold";
import { shouldAutoCollapseRoomList } from "./task-sidebar/panel-width";
import { VoiceControlProvider } from "./voice-control/voice-backend-provider";
import { useOptionalVoiceControl } from "./voice-control/voice-control-context";
import { useRecordingWindow } from "./voice-control/recording-window-store";
import {
  useOptionalVoiceModeSession,
  VoiceModeSessionProvider,
} from "./chat/voice-mode/voice-mode-session";
import { registerVoiceShell } from "./chat/voice-mode/voice-shell-registry";
import { RoomNavigation } from "./room-navigation";
import { navigationMessages } from "./room-navigation.messages";
import { UnifiedSidebarToggleContext } from "./primary-navigation/shell-navigation-bridge";
import { roomSurfaceMessages } from "./room-surface.messages";

const DeepLinkShellBridge = lazy(async () => ({
  default: (await import("@/features/local-vaults/deep-link-bridge"))
    .DeepLinkShellBridge,
}));
import {
  AuthenticatedRouteLoading,
  RoomNavigationLoading,
} from "./route-loading-surface";
import { TeamHubEventSync } from "./event-sync";
import { useAnotherMeArrival } from "./another-me-arrived";
import { useAnotherMeNotifications } from "./another-me-notifications";
import { useRoomMentionNotifications } from "./room-mention-notifications";
import { resolveShellPageTitle, useRoomWindowTitle } from "./room-unread-title";
import { useReturnToArrivedRoom } from "./use-return-to-arrived-room";
import { clearDismissedBackgroundFailure } from "./chat/chat-notice-dismissal";
import { requireRoomRouteParam } from "./room-route-params";
import { useScrollPaneActivity } from "./use-scroll-pane-activity";
import {
  anotherMeQueryOptions,
  teamHubTenantQueryOptions,
  teamHubIdentityQueryOptions,
  tenantRoomsQueryOptions,
} from "./room-queries";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { showToast } from "@/components/ui/toast-store";
import { isArchivableRoom, useRoomArchive } from "./use-room-archive";

// Opened on demand, so these stay off the initial JavaScript graph.
const VoiceModeMiniWindow = lazy(
  () => import("./chat/voice-mode/voice-mode-mini-window"),
);
const RecordingWindow = lazy(() => import("./voice-control/recording-window"));
const PocketNoteHost = lazy(() =>
  import("./pocket-notes/pocket-note-host").then((module) => ({
    default: module.PocketNoteHost,
  })),
);
const RoomCreator = lazy(async () => ({
  default: (await import("./room-creator")).RoomCreator,
}));
const GlobalSearchDialog = lazy(async () => ({
  default: (await import("@/features/search/global-search-dialog"))
    .GlobalSearchDialog,
}));
const LocalComputerGate = lazy(async () => ({
  default: (await import("@/features/local-computer/local-computer-gate"))
    .LocalComputerGate,
}));
const RoomAddMembersDialog = lazy(async () => ({
  default: (await import("./members/room-add-members-dialog"))
    .RoomAddMembersDialog,
}));
const MeetingCarryBar = lazy(async () => ({
  default: (await import("@/features/memory/meeting-carry-bar"))
    .MeetingCarryBar,
}));
const AnotherMeArrivedBanner = lazy(async () => ({
  default: (await import("./another-me-arrived-banner")).AnotherMeArrivedBanner,
}));
const LazyHelperCreateEditDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-create-edit-dialog"))
    .HelperCreateEditDialog,
}));
const LazyHelperArchivedDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-archived-dialog"))
    .HelperArchivedDialog,
}));
const LazyHelperRestoreDialog = lazy(async () => ({
  default: (await import("@/features/helpers/helper-lifecycle-dialogs"))
    .HelperRestoreDialog,
}));

const EMPTY_ROOMS: TeamHubRoomListItem[] = [];

export function RoomShell() {
  const logout = useLogout();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <RoomShellReady logout={logout} tenantId={tenantId} />;
}

function RoomShellReady({
  logout,
  tenantId,
}: {
  logout: ReturnType<typeof useLogout>;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const location = useLocation();
  const t = useT();
  const roomsQuery = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const { data: identity } = useSuspenseQuery(
    teamHubIdentityQueryOptions(client),
  );
  const spaceOwnerName = spaceOwnerNameFor(identity, tenantId);
  const anotherMeQuery = useQuery(anotherMeQueryOptions(client, tenantId));
  const anotherMe = anotherMeQuery.data;
  // The Another Me card leads the Room list. Holding the list until both have
  // settled lets them land together, instead of the card arriving later and
  // pushing every row down.
  const navigationPending = roomsQuery.isPending || anotherMeQuery.isPending;
  // Settings stays open under the gate: a Computer whose only app is Pi gets
  // its first model from Settings › Models.
  const onSettings = useMatch("/t/:tenantId/settings/*") !== null;
  const needsComputer = anotherMeQuery.isSuccess && !anotherMe?.agent_actor_id;
  const gated = needsComputer && !onSettings;
  const [bypassAccountId, setBypassAccountId] = useState<string | null>(null);
  if (
    bypassAccountId !== null &&
    (!needsComputer || bypassAccountId !== identity.account.id)
  ) {
    setBypassAccountId(null);
  }
  const readOnlyBypass = gated && bypassAccountId === identity.account.id;
  const gateBlocking = gated && !readOnlyBypass;
  const navigate = useNavigate();
  const wasGated = useRef(false);
  const anotherMeRoomId = anotherMe?.room_id;
  const hasBackgroundFailure = Boolean(anotherMe?.background_failure);
  // Clear a session dismissal as soon as TeamHub drops the failure streak,
  // even while the Human is viewing another Room and the banner is unmounted.
  useEffect(() => {
    if (anotherMeRoomId && !hasBackgroundFailure) {
      clearDismissedBackgroundFailure(tenantId, anotherMeRoomId);
    }
  }, [anotherMeRoomId, hasBackgroundFailure, tenantId]);
  // The gate lands the Human in the Another Me Chat it waited for, once they
  // are back from Settings.
  useEffect(() => {
    if (gated) {
      wasGated.current = true;
    } else if (wasGated.current && anotherMeRoomId && !onSettings) {
      wasGated.current = false;
      void navigate(`/t/${tenantId}/rooms/${anotherMeRoomId}/chat`);
    }
  }, [anotherMeRoomId, gated, navigate, onSettings, tenantId]);

  const openRoom = useCallback(
    (roomId: string, messageId?: string) => {
      const path = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`;
      // The chat reads the `message` parameter the pinned-message jump sets, so
      // a notice lands on its Message without a second focusing path. Opening
      // the Room already on screen still navigates, which makes the jump work
      // there too.
      void navigate(
        messageId
          ? `${path}?${new URLSearchParams({ message: messageId })}`
          : path,
      );
    },
    [navigate, tenantId],
  );
  useAnotherMeNotifications({
    accountId: identity.account.id,
    rooms: roomsQuery.data?.items,
    roomId: anotherMeRoomId,
    agentActorId: anotherMe?.agent_actor_id,
    open: openRoom,
  });
  // The shell is above the Room route, so it reads the open Room from the URL.
  const activeRoomId = useMatch("/t/:tenantId/rooms/:roomId/*")?.params.roomId;
  const onRoomRoute = useMatch("/t/:tenantId/rooms/*") !== null;
  const lastRoomRef = useRef<{ roomId: string; tenantId: string } | null>(null);
  useEffect(() => {
    if (activeRoomId) {
      lastRoomRef.current = { roomId: activeRoomId, tenantId };
    }
  }, [activeRoomId, tenantId]);
  const arrived = useAnotherMeArrival({
    accountId: identity.account.id,
    activeRoomId,
    agentActorId: anotherMe?.agent_actor_id,
    anotherMeRoomId,
    rooms: roomsQuery.data?.items,
  });
  const [actionCenterState, setActionCenterState] = useState<{
    open: boolean;
    seq: number;
    tab?: ActionCenterTab;
  }>(() => {
    if (!onRoomRoute) return { open: false, seq: 0, tab: undefined };
    const params = new URLSearchParams(location.search);
    if (params.get("sidebar") === "activity") {
      return {
        open: true,
        seq: 1,
        tab: parseActionCenterTab(params.get("tab") ?? undefined),
      };
    }
    return { open: false, seq: 0, tab: undefined };
  });
  const resolveRoomReturnPath = useCallback(() => {
    const items = roomsQuery.data?.items ?? EMPTY_ROOMS;
    const nonArchivedRoomIds = items
      .filter(
        (room) =>
          !room.archived_at &&
          !room.direct_peer_archived &&
          room.kind !== "thread",
      )
      .map((room) => room.id);
    const inMemoryRoomId =
      lastRoomRef.current?.tenantId === tenantId
        ? lastRoomRef.current.roomId
        : undefined;
    const preferredRoomId =
      inMemoryRoomId &&
      (nonArchivedRoomIds.length === 0 ||
        nonArchivedRoomIds.includes(inMemoryRoomId))
        ? inMemoryRoomId
        : pickLandingRoom(
            nonArchivedRoomIds,
            anotherMeRoomId,
            readLastRoom(identity.account.id, tenantId),
          );
    if (preferredRoomId) {
      return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(preferredRoomId)}/chat`;
    }
    return `/t/${encodeURIComponent(tenantId)}/rooms`;
  }, [anotherMeRoomId, identity.account.id, roomsQuery.data?.items, tenantId]);
  const openActionCenter = useCallback(
    (tab?: ActionCenterTab) => {
      setActionCenterState((current) => ({
        open: true,
        seq: current.seq + 1,
        tab,
      }));
      if (!onRoomRoute) {
        void navigate(resolveRoomReturnPath());
      }
    },
    [navigate, onRoomRoute, resolveRoomReturnPath],
  );
  const setActionCenterOpen = useCallback(
    (open: boolean) => {
      setActionCenterState((current) =>
        open
          ? { open: true, seq: current.seq + 1, tab: undefined }
          : { ...current, open: false, tab: undefined },
      );
      if (open && !onRoomRoute) {
        void navigate(resolveRoomReturnPath());
      }
    },
    [navigate, onRoomRoute, resolveRoomReturnPath],
  );
  // Clear Live Center when navigating away from the Rooms workbench to a full
  // page route (Library, Dashboard, Settings, etc.), while preserving it when
  // arriving on /rooms/* from openActionCenter().
  const prevOnRoomRouteRef = useRef(onRoomRoute);
  useEffect(() => {
    const wasOnRoomRoute = prevOnRoomRouteRef.current;
    prevOnRoomRouteRef.current = onRoomRoute;
    if (wasOnRoomRoute && !onRoomRoute) {
      setActionCenterState((current) =>
        current.open ? { ...current, open: false, tab: undefined } : current,
      );
    }
  }, [onRoomRoute]);
  // Support explicit ?sidebar=activity deep links when arriving on a room route.
  const lastDeepLinkKeyRef = useRef(`${location.pathname}${location.search}`);
  useEffect(() => {
    const key = `${location.pathname}${location.search}`;
    if (key === lastDeepLinkKeyRef.current) return;
    lastDeepLinkKeyRef.current = key;
    if (!onRoomRoute) return;
    const params = new URLSearchParams(location.search);
    if (params.get("sidebar") === "activity") {
      setActionCenterState((current) => ({
        open: true,
        seq: current.seq + 1,
        tab: parseActionCenterTab(params.get("tab") ?? undefined),
      }));
    }
  }, [location.pathname, location.search, onRoomRoute]);
  const openActionCenterForNotification = useCallback(
    () => openActionCenter("needs-you"),
    [openActionCenter],
  );
  const actionCenterTabRequest = useMemo(
    () => ({ seq: actionCenterState.seq, tab: actionCenterState.tab }),
    [actionCenterState.seq, actionCenterState.tab],
  );
  const needsYouInbox = useNeedsYouInbox(tenantId, Boolean(tenantId));
  useRoomMentionNotifications({
    accountId: identity.account.id,
    needsYouInbox: needsYouInbox.data,
    open: openRoom,
    openActionCenter: openActionCenterForNotification,
    roomId: activeRoomId,
    rooms: roomsQuery.data?.items,
  });
  useEffect(
    () =>
      subscribeDesktopPocketNoteUpdated((event) => {
        if (event.tenantId !== tenantId) return;
        void queryClient.invalidateQueries({
          queryKey: pocketNotesQueryKey(tenantId),
        });
      }),
    [queryClient, tenantId],
  );
  const spaceTitle = t(navigationMessages.space, { name: spaceOwnerName });
  const pageTitle = resolveShellPageTitle({
    activeRoomId,
    pathname: location.pathname,
    rooms: roomsQuery.data?.items,
    t,
  });
  useRoomWindowTitle({
    baseTitle: spaceTitle,
    pageTitle,
    rooms: roomsQuery.data?.items,
  });
  useReturnToArrivedRoom({
    accountId: identity.account.id,
    activeRoomId,
    client,
    gated: gateBlocking,
    navigate,
    onRoomRoute,
    queryClient,
    rooms: roomsQuery.data?.items,
    tenantId,
  });
  useOpenMeetingAtStart(tenantId);

  useEffect(() => {
    performance.mark("room.shell_visible");
  }, []);

  const rooms = roomsQuery.data;
  return (
    <AirgapProvider>
      <CoreModulesProvider accountId={identity.account.id}>
        <VoiceControlProvider
          key={`${identity.account.id}:${tenantId}`}
          tenantId={tenantId}
        >
          <TeamHubEventSync />
          {/* Voice Mode lives above the Room routes so it survives navigation. */}
          <VoiceModeSessionProvider key={`${identity.account.id}:${tenantId}`}>
            {gateBlocking ? (
              <Suspense fallback={null}>
                <LocalComputerGate
                  accountId={identity.account.id}
                  onBrowseReadOnly={() =>
                    setBypassAccountId(identity.account.id)
                  }
                  onSignOut={logout.mutate}
                  signingOut={logout.isPending}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            <RoomShellContent
              key={identity.account.id}
              actionCenterOpen={actionCenterState.open}
              actionCenterTabRequest={actionCenterTabRequest}
              inert={gateBlocking}
              logout={logout}
              needsYouCount={needsYouInboxCount(needsYouInbox.data)}
              onActionCenterOpenChange={setActionCenterOpen}
              onOpenActionCenter={openActionCenter}
              onConnectComputer={
                readOnlyBypass ? () => setBypassAccountId(null) : undefined
              }
              rooms={
                navigationPending ? EMPTY_ROOMS : (rooms?.items ?? EMPTY_ROOMS)
              }
              navigationStatus={
                navigationPending ? (
                  <>
                    <span className="sr-only" role="status">
                      {t(navigationMessages.loadingRooms)}
                    </span>
                    <RoomNavigationLoading />
                  </>
                ) : roomsQuery.isError ? (
                  <div role="alert">
                    {t(navigationMessages.roomsUnavailable)}{" "}
                    <Button onClick={() => void roomsQuery.refetch()}>
                      {t(navigationMessages.retryRooms)}
                    </Button>
                  </div>
                ) : undefined
              }
              anotherMeActorId={anotherMe?.agent_actor_id}
              anotherMeRoomId={anotherMe?.room_id}
              tenantId={tenantId}
            />
            {arrived.arrival && anotherMeRoomId ? (
              <Suspense fallback={null}>
                <AnotherMeArrivedBanner
                  arrival={arrived.arrival}
                  onDismiss={arrived.dismiss}
                  onOpen={() =>
                    openRoom(anotherMeRoomId, arrived.arrival?.messageId)
                  }
                />
              </Suspense>
            ) : null}
          </VoiceModeSessionProvider>
        </VoiceControlProvider>
      </CoreModulesProvider>
    </AirgapProvider>
  );
}

/** Loads the floating voice window only while a Voice Mode session runs. */
function VoiceModeWindowHost(props: {
  anotherMeActorId?: string;
  currentActorId?: string;
}) {
  const voiceEnabled = useCoreModuleEnabled("voice-transcription");
  const session = useOptionalVoiceModeSession()?.session;
  if (!voiceEnabled || !session) return null;
  return (
    <Suspense fallback={null}>
      <VoiceModeMiniWindow {...props} />
    </Suspense>
  );
}

/**
 * Loads the Recording window while it is open or a recording is running,
 * whichever page is showing, so leaving a page never ends a recording. A
 * stopped recording saves in the background without reopening the window.
 */
function RecordingWindowHost({ tenantId }: { tenantId: string }) {
  const livekit = useOptionalVoiceControl();
  const { open } = useRecordingWindow();
  const status = livekit?.captureState?.status;
  const running = Boolean(status && !notRunningStatuses.has(status));
  if (!open && !running) return null;
  return (
    <Suspense fallback={null}>
      <RecordingWindow tenantId={tenantId} />
    </Suspense>
  );
}

const notRunningStatuses = new Set<string>([
  "idle",
  "completed",
  "failed",
  "finalizing",
  "recovering",
  "permission_blocked",
  "processing",
  "processing_failed",
  "stop_pending",
]);

/** The Profile names the space after the Account's Actor; the rail matches it. */
function spaceOwnerNameFor(identity: TeamHubCurrentIdentity, tenantId: string) {
  const actors = Array.isArray(identity?.actors) ? identity.actors : [];
  return (
    actors.find((actor) => actor?.tenant_id === tenantId)?.display_name ||
    identity?.account?.email ||
    ""
  );
}

function RoomShellContent({
  actionCenterOpen,
  actionCenterTabRequest,
  inert,
  logout,
  needsYouCount,
  onActionCenterOpenChange,
  onConnectComputer,
  onOpenActionCenter,
  anotherMeActorId,
  anotherMeRoomId,
  navigationStatus,
  rooms,
  tenantId,
}: {
  actionCenterOpen: boolean;
  actionCenterTabRequest: { seq: number; tab?: ActionCenterTab };
  inert: boolean;
  logout: ReturnType<typeof useLogout>;
  needsYouCount: number;
  onActionCenterOpenChange: (open: boolean) => void;
  onConnectComputer?: () => void;
  onOpenActionCenter: (tab?: ActionCenterTab) => void;
  anotherMeActorId?: string;
  anotherMeRoomId?: string;
  rooms: TeamHubRoomListItem[];
  navigationStatus?: ReactNode;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const carriedMeeting = useCarriedMeeting();
  const location = useLocation();
  const navigate = useNavigate();
  const t = useT();
  useScrollPaneActivity();
  const newRoomId =
    typeof location.state?.newRoomId === "string" &&
    location.pathname ===
      `/t/${tenantId}/rooms/${location.state.newRoomId}/chat`
      ? (location.state.newRoomId as string)
      : undefined;

  const navigation = useNavigation();
  const { data: tenant } = useSuspenseQuery(
    teamHubTenantQueryOptions(client, tenantId),
  );
  const { data: identity } = useSuspenseQuery(
    teamHubIdentityQueryOptions(client),
  );
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const activeRoom = useParams().roomId;
  const roomOpen = Boolean(activeRoom);
  const inChat = !!useMatch("/t/:tenantId/rooms/:roomId/chat");
  const preferences = useInterfacePreferences(identity.account.id);
  const simpleChat = preferences.simple && inChat;
  const desktopMode = preferences.simple ? "simple" : "expert";
  const chooseInterfaceMode = preferences.choose;
  useEffect(() => {
    const api = desktopInterfaceMode();
    if (!api) return;
    void Promise.resolve(api.report(desktopMode)).catch(() => undefined);
  }, [desktopMode]);
  useEffect(() => {
    const api = desktopInterfaceMode();
    if (!api) return;
    const unsubscribe = api.onSet((mode) => {
      chooseInterfaceMode(mode);
    });
    return () => {
      unsubscribe();
      void Promise.resolve(api.report(null)).catch(() => undefined);
    };
  }, [chooseInterfaceMode]);
  const openMobileNavigation = useCallback(
    () => setMobileNavigationOpen(true),
    [],
  );
  const desktopShell = isDesktopShell();
  const [frameTitleSlot, setFrameTitleSlot] = useState<HTMLElement | null>(
    null,
  );
  const [chatListToggleHost, setChatListToggleHost] =
    useState<HTMLElement | null>(null);
  const [webTopBarHost, setWebTopBarHost] = useState<HTMLElement | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [helperDialogMode, setHelperDialogMode] = useState<
    { mode: "create" } | { actorId: string; mode: "reuse"; name: string } | null
  >(null);
  const [archivedHelpersOpen, setArchivedHelpersOpen] = useState(false);
  const [restoreHelperTarget, setRestoreHelperTarget] = useState<{
    actorId?: string;
    configurationRevision?: number;
    isArchivedAgent?: boolean;
    name: string;
    roomId: string;
  } | null>(null);
  const roomArchive = useRoomArchive(tenantId, { showErrorToast: true });
  const restoreHelperMutation = useMutation({
    mutationFn: async (target: {
      actorId?: string;
      configurationRevision?: number;
      isArchivedAgent?: boolean;
      name: string;
      roomId: string;
    }) => {
      if (target.isArchivedAgent && target.actorId) {
        const { helperOverviewQueryOptions, restoreHelper } =
          await import("@/features/helpers/helper-contract");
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
          roomId: target.roomId || undefined,
          tenantId,
        });
        return;
      }
      await roomArchive.mutateAsync({
        archived: false,
        roomId: target.roomId,
        roomName: target.name,
      });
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchMode, setSearchMode] = useState<"search" | "jump">("search");
  // What a spoken search asked for; the shortcut opens an empty search.
  const [searchQuery, setSearchQuery] = useState("");
  // The Room header opens the same dialog narrowed to its Room. The shortcut
  // and voice stay Tenant-wide.
  const [searchRoom, setSearchRoom] = useState<SearchRoomScope>();
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const queryClient = useQueryClient();
  const [autoListCollapsed, setAutoListCollapsed] = useState(false);
  const onRightPanelOpenChange = useCallback((open: boolean) => {
    setRightPanelOpen(open);
    if (!open) {
      setAutoListCollapsed(false);
      return;
    }
    if (
      typeof window !== "undefined" &&
      shouldAutoCollapseRoomList(window.innerWidth)
    ) {
      setAutoListCollapsed(true);
    }
  }, []);
  useEffect(() => {
    if (!rightPanelOpen && !autoListCollapsed) return;
    function onResize() {
      const compactLaptop = shouldAutoCollapseRoomList(window.innerWidth);
      if (!compactLaptop) {
        setAutoListCollapsed(false);
      } else if (rightPanelOpen) {
        setAutoListCollapsed(true);
      }
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [autoListCollapsed, rightPanelOpen]);
  const closeGlobalSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchMode("search");
    setSearchQuery("");
    setSearchRoom(undefined);
  }, []);
  const openSearchDialog = useCallback(
    (initialQuery = "", mode: "search" | "jump" = "search") => {
      requestPocketNoteClose();
      setSearchMode(mode);
      setSearchQuery(initialQuery);
      setSearchRoom(undefined);
      setSearchOpen(true);
    },
    [],
  );
  const openGlobalSearch = useCallback(
    () => openSearchDialog("", "search"),
    [openSearchDialog],
  );
  const openJumpDialog = useCallback(
    () => openSearchDialog("", "jump"),
    [openSearchDialog],
  );
  const openRoomSearch = useCallback((room: SearchRoomScope) => {
    requestPocketNoteClose();
    setSearchMode("search");
    setSearchQuery("");
    setSearchRoom(room);
    setSearchOpen(true);
  }, []);
  const shellOutletContext: RoomShellOutletContext = useMemo(
    () => ({ onRightPanelOpenChange, openRoomSearch }),
    [onRightPanelOpenChange, openRoomSearch],
  );
  const onShortcutsSettings =
    location.pathname === `/t/${tenantId}/settings/shortcuts`;
  useGlobalSearchShortcut(
    () => {
      if (searchOpen) closeGlobalSearch();
      else openGlobalSearch();
    },
    {
      canTrigger: (event) => {
        if (onShortcutsSettings && !isEditableEventTarget(event.target)) {
          return false;
        }
        if (searchOpen) return !hasOtherOpenModal(".global-search");
        return !hasOpenModal();
      },
      enabled: !inert,
    },
  );
  useJumpShortcut(
    () => {
      if (searchOpen && searchMode === "jump") closeGlobalSearch();
      else openJumpDialog();
    },
    {
      canTrigger: (event) => {
        if (onShortcutsSettings) return false;
        if (searchOpen) {
          return searchMode === "jump" && !hasOtherOpenModal(".global-search");
        }
        return (
          !isEditableEventTarget(event.target) &&
          !isEditableEventTarget(document.activeElement) &&
          !hasOpenModal()
        );
      },
      enabled: !inert,
    },
  );
  useActionCenterShortcut(
    () => {
      if (actionCenterOpen) {
        onActionCenterOpenChange(false);
      } else {
        requestPocketNoteClose();
        closeGlobalSearch();
        onOpenActionCenter();
      }
    },
    {
      canTrigger: (event) => {
        if (onShortcutsSettings) return false;
        if (actionCenterOpen) {
          return !hasOtherOpenModal('[data-testid="action-center-drawer"]');
        }
        return (
          !isEditableEventTarget(event.target) &&
          !isEditableEventTarget(document.activeElement) &&
          !hasOpenModal()
        );
      },
      enabled: !inert,
    },
  );
  useEffect(
    () =>
      subscribeDesktopWindowNavigate((path) => {
        if (path === "/settings") {
          void navigate(`/t/${encodeURIComponent(tenantId)}/settings/general`);
          return;
        }
        if (path === "/settings/about") {
          void navigate(`/t/${encodeURIComponent(tenantId)}/settings/about`);
          return;
        }
        if (path === "/helpers/new") {
          if (inert) return;
          requestPocketNoteClose();
          closeGlobalSearch();
          setAccountMenuOpen(false);
          setMobileNavigationOpen(false);
          setHelperDialogMode({ mode: "create" });
          return;
        }
        if (path === "/evolution") {
          void navigate(`/t/${encodeURIComponent(tenantId)}/evolution`);
          return;
        }
        if (path === "/settings/network") {
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`,
          );
          return;
        }
        if (
          path === "/settings/models/checkup" ||
          path.startsWith("/settings/models/checkup?")
        ) {
          const query = new URLSearchParams(path.split("?")[1] ?? "");
          query.set("checkup", "open");
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/settings/models?${query.toString()}`,
          );
          return;
        }
        if (path === "/library/pinned-cards") {
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/library/pinned-cards`,
          );
          return;
        }
        if (path === "/__terminals") {
          if (inert) return;
          requestPocketNoteClose();
          closeGlobalSearch();
          setMobileNavigationOpen(false);
          openTerminal();
          return;
        }
        const terminal = desktopTerminalTarget(path, tenantId);
        if (terminal) {
          if (inert) return;
          requestPocketNoteClose();
          closeGlobalSearch();
          setMobileNavigationOpen(false);
          openTerminal(terminal);
          return;
        }
        const actionCenterTarget = parseDesktopActionCenterPath(path);
        if (actionCenterTarget.matched) {
          if (inert) return;
          requestPocketNoteClose();
          closeGlobalSearch();
          setMobileNavigationOpen(false);
          onOpenActionCenter(actionCenterTarget.tab);
          return;
        }
        const roomPrefix = `/t/${encodeURIComponent(tenantId)}/rooms/`;
        if (path.startsWith(roomPrefix)) {
          requestPocketNoteClose();
          closeGlobalSearch();
          setMobileNavigationOpen(false);
          void queryClient.invalidateQueries({
            queryKey: tenantSideChatsQueryKey(tenantId),
          });
          void queryClient.invalidateQueries({
            predicate: (query) =>
              Array.isArray(query.queryKey) &&
              query.queryKey[0] === teamHubQueryRoot[0] &&
              query.queryKey[1] === tenantId &&
              query.queryKey[2] === "room" &&
              query.queryKey[4] === "side-chats",
          });
          void navigate(path);
        }
      }),
    [
      closeGlobalSearch,
      inert,
      navigate,
      onOpenActionCenter,
      queryClient,
      tenantId,
    ],
  );
  useEffect(() => {
    const handleOpenActionCenter = (event: Event) => {
      if (inert) return;
      const detail = (event as CustomEvent<OpenActionCenterEventDetail>).detail;
      requestPocketNoteClose();
      closeGlobalSearch();
      setMobileNavigationOpen(false);
      onOpenActionCenter(parseActionCenterTab(detail?.tab));
    };
    window.addEventListener(OPEN_ACTION_CENTER_EVENT, handleOpenActionCenter);
    return () =>
      window.removeEventListener(
        OPEN_ACTION_CENTER_EVENT,
        handleOpenActionCenter,
      );
  }, [closeGlobalSearch, inert, onOpenActionCenter]);
  useEffect(() => {
    const handleNewRoomCommand = () => {
      if (inert) return;
      requestPocketNoteClose();
      closeGlobalSearch();
      setAccountMenuOpen(false);
      setMobileNavigationOpen(false);
      setCreateRoomOpen(true);
    };
    const handleNewHelperCommand = () => {
      if (inert) return;
      requestPocketNoteClose();
      closeGlobalSearch();
      setAccountMenuOpen(false);
      setMobileNavigationOpen(false);
      setHelperDialogMode({ mode: "create" });
    };
    window.addEventListener("linger:new-room", handleNewRoomCommand);
    window.addEventListener("linger:new-helper", handleNewHelperCommand);
    return () => {
      window.removeEventListener("linger:new-room", handleNewRoomCommand);
      window.removeEventListener("linger:new-helper", handleNewHelperCommand);
    };
  }, [closeGlobalSearch, inert]);
  useEffect(() => {
    if (inert) return;
    function onAltRoomSwitch(event: KeyboardEvent) {
      if (
        !event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        (event.key !== "ArrowUp" && event.key !== "ArrowDown")
      ) {
        return;
      }
      if (
        onShortcutsSettings ||
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement) ||
        hasOpenModal()
      ) {
        return;
      }
      const switchableRooms = rooms
        .filter((room) => room.kind !== "thread" && !room.archived_at)
        .sort((left, right) => {
          const leftAnotherMe = left.id === anotherMeRoomId ? 0 : 1;
          const rightAnotherMe = right.id === anotherMeRoomId ? 0 : 1;
          return leftAnotherMe - rightAnotherMe;
        });
      if (switchableRooms.length === 0) return;
      const roomMatch = location.pathname.match(/^\/t\/[^/]+\/rooms\/([^/]+)/);
      const currentRoomId = roomMatch?.[1]
        ? decodeURIComponent(roomMatch[1])
        : undefined;
      const currentIndex = currentRoomId
        ? switchableRooms.findIndex((room) => room.id === currentRoomId)
        : -1;
      const step = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        currentIndex === -1
          ? step > 0
            ? 0
            : switchableRooms.length - 1
          : (currentIndex + step + switchableRooms.length) %
            switchableRooms.length;
      const targetRoom = switchableRooms[nextIndex];
      if (!targetRoom || targetRoom.id === currentRoomId) return;
      event.preventDefault();
      event.stopPropagation();
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(targetRoom.id)}/chat`,
      );
    }
    window.addEventListener("keydown", onAltRoomSwitch, true);
    return () => window.removeEventListener("keydown", onAltRoomSwitch, true);
  }, [
    anotherMeRoomId,
    inert,
    location.pathname,
    navigate,
    onShortcutsSettings,
    rooms,
    tenantId,
  ]);
  useEffect(() => {
    if (inert) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.key !== ","
      ) {
        return;
      }
      if (
        onShortcutsSettings ||
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement) ||
        hasOpenModal()
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setAccountMenuOpen(false);
      closeGlobalSearch();
      setCreateRoomOpen(false);
      setMobileNavigationOpen(false);
      void navigate(`/t/${tenantId}/settings/general`);
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closeGlobalSearch, inert, navigate, onShortcutsSettings, tenantId]);
  // Voice page actions wait while a route is loading: lazy routes commit
  // their URL only once their code has arrived.
  const navigating = useRef(false);
  useEffect(() => {
    navigating.current = navigation.state !== "idle";
  }, [navigation.state]);
  // Live voice opens rooms, goes back and searches through this shell.
  useEffect(
    () =>
      registerVoiceShell({
        back: () => void navigate(-1),
        navigate: (path) => void navigate(path),
        navigating: () => navigating.current,
        openSearch: openSearchDialog,
      }),
    [navigate, openSearchDialog],
  );
  const settingsOpen = location.pathname.startsWith(`/t/${tenantId}/settings/`);
  const pendingPathname = navigation.location?.pathname;
  const changingPage =
    navigation.state !== "idle" &&
    Boolean(pendingPathname) &&
    routeLayoutKey(pendingPathname!) !== routeLayoutKey(location.pathname);
  const loadingPathname = changingPage ? pendingPathname! : location.pathname;

  const safeIdentity = useMemo(
    () =>
      Array.isArray(identity?.actors) ? identity : { ...identity, actors: [] },
    [identity],
  );
  const archivedDirectRooms = useMemo(
    () =>
      rooms.filter(
        (room) =>
          room.kind === "direct" &&
          Boolean(room.archived_at || room.direct_peer_archived),
      ),
    [rooms],
  );
  const currentActorId = safeIdentity.actors.find(
    (actor) => actor?.tenant_id === tenantId,
  )?.id;

  const shell = (
    <ActorAvatarImageProvider identity={safeIdentity} tenantId={tenantId}>
      <UnifiedSidebarToggleContext value={true}>
        <OpenMobileNavigationContext value={openMobileNavigation}>
          {/* Inside the avatar provider so the window can show Another Me. */}
          <RecordingWindowHost tenantId={tenantId} />
          <Suspense fallback={null}>
            <PocketNoteHost accountId={safeIdentity.account.id} />
          </Suspense>
          <VoiceModeWindowHost
            anotherMeActorId={anotherMeActorId}
            currentActorId={currentActorId}
          />
          <div
            data-interface={
              simpleChat ? "simple" : preferences.preview ? "preview" : "expert"
            }
            className="app-shell relative flex h-dvh min-h-0 flex-col overflow-hidden bg-app-canvas text-app-ink"
            inert={inert}
          >
            <div className="app-shell-body relative flex min-h-0 flex-1 overflow-hidden">
              <RoomNavigation
                accountId={safeIdentity.account.id}
                actionCenterOpen={actionCenterOpen}
                actionCenterTabRequest={actionCenterTabRequest}
                autoListCollapsed={autoListCollapsed}
                chatListToggleHost={chatListToggleHost}
                inert={inert}
                username={spaceOwnerNameFor(safeIdentity, tenantId)}
                accountMenu={({ expanded }) => (
                  <>
                    <DesktopUpdateEntry />
                    <AccountMenu
                      expanded={expanded}
                      hideUpdateDot={hasDesktopUpdateBridge()}
                      identity={safeIdentity}
                      tenantId={tenantId}
                      isPending={logout.isPending}
                      onLogout={logout.mutate}
                      onNavigate={() => setMobileNavigationOpen(false)}
                      onOpenChange={setAccountMenuOpen}
                      onOpenEvolutionAtlas={() =>
                        void navigate(`/t/${tenantId}/evolution`)
                      }
                      onOpenSettings={() =>
                        void navigate(`/t/${tenantId}/settings/general`)
                      }
                      open={accountMenuOpen}
                      settingsOpen={settingsOpen}
                    />
                  </>
                )}
                mobileOpen={mobileNavigationOpen}
                onActionCenterOpenChange={onActionCenterOpenChange}
                onCloseMobile={() => setMobileNavigationOpen(false)}
                onCreateRoom={() => setCreateRoomOpen(true)}
                onExpandAutoCollapsedList={() => setAutoListCollapsed(false)}
                onOpenActionCenter={onOpenActionCenter}
                onOpenJump={openJumpDialog}
                onOpenSearch={openGlobalSearch}
                pendingPathname={navigation.location?.pathname}
                rooms={rooms}
                simpleChat={simpleChat}
                anotherMeRoomId={anotherMeRoomId}
                navigationStatus={navigationStatus}
                tenant={tenant}
                webTopBarHost={desktopShell ? null : webTopBarHost}
              />
              {!desktopShell ? (
                <div
                  className="app-web-topbar hidden items-center gap-1.5 border-b border-border/70 bg-app-surface/95 px-2.5 md:flex"
                  data-testid="shell-topbar"
                  ref={setWebTopBarHost}
                />
              ) : null}
              <div className="app-work-surface flex min-w-0 flex-1 flex-col">
                {/* A Room puts this menu button in its own header, so narrow
                  screens keep one top bar there. */}
                {roomOpen ? null : (
                  <div className="flex h-(--app-header-height) shrink-0 items-center gap-3 bg-app-sidebar px-3 md:hidden">
                    <MobileNavigationButton />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {t(navigationMessages.space, {
                        name: spaceOwnerNameFor(identity, tenantId),
                      })}
                    </span>
                    <Suspense fallback={null}>
                      <LazyAirgapCapsule compact tenantId={tenantId} />
                    </Suspense>
                  </div>
                )}
                {/* Pages without their own header row put their title in this bar
                  on the desktop window frame; Room and Library hide it. Keep it
                  pinned above shell banners so top window dragging never shifts down. */}
                {desktopShell ? (
                  <div className="desktop-frame-bar flex items-center justify-between gap-2">
                    <div
                      className="flex min-w-0 flex-1"
                      ref={setFrameTitleSlot}
                    />
                    <div className="mr-2" data-desktop-no-drag>
                      <Suspense fallback={null}>
                        <LazyAirgapCapsule tenantId={tenantId} />
                      </Suspense>
                    </div>
                  </div>
                ) : null}
                <div className="app-page-card flex min-h-0 min-w-0 flex-1 flex-col">
                  {onConnectComputer ? (
                    <div
                      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2 text-xs text-foreground"
                      role="status"
                    >
                      <span>{t(roomSurfaceMessages.readOnlyModeBanner)}</span>
                      <Button
                        onClick={onConnectComputer}
                        size="compact"
                        tone="secondary"
                      >
                        {t(roomSurfaceMessages.connectComputer)}
                      </Button>
                    </div>
                  ) : null}
                  {logout.error ? (
                    <div
                      className="flex shrink-0 items-center gap-3 px-4 py-3 text-sm text-app-danger"
                      role="alert"
                    >
                      <span>{t(authMessages.logoutUnconfirmed)}</span>
                      <Button
                        data-voice-risk="never"
                        loading={logout.isPending}
                        onClick={logout.mutate}
                        tone="ghost"
                      >
                        {logout.isPending
                          ? t(roomSurfaceMessages.loggingOut)
                          : t(roomSurfaceMessages.retryLogout)}
                      </Button>
                    </div>
                  ) : null}
                  <DesktopBarSlot value={frameTitleSlot}>
                    {changingPage ? (
                      <AuthenticatedRouteLoading
                        pathname={loadingPathname}
                        rooms={rooms}
                      />
                    ) : (
                      <Suspense
                        fallback={
                          <AuthenticatedRouteLoading
                            pathname={loadingPathname}
                            rooms={rooms}
                          />
                        }
                        key={routeLayoutKey(location.pathname)}
                      >
                        <Outlet context={shellOutletContext} />
                      </Suspense>
                    )}
                  </DesktopBarSlot>
                </div>
                {carriedMeeting ? (
                  <Suspense fallback={null}>
                    <MeetingCarryBar key={carriedMeeting.meetingId} />
                  </Suspense>
                ) : null}
                <PreviewBar />
                <TearOffHost tenantId={tenantId} rooms={rooms} />
                <BotFmMiniBar
                  needsYouCount={needsYouCount}
                  rooms={rooms}
                  tenantId={tenantId}
                />
              </div>
            </div>
            {/* Mount persistent inset top-bar controls after the work surface so
                Electron/Chromium draggable regions (evaluated strictly in DOM
                order, ignoring z-index) never cover them with a later drag bar,
                while staying inside .app-shell to inherit inert and maximized
                panel visibility rules. */}
            <div
              className="app-shell-top-controls pointer-events-none absolute inset-0 z-40"
              ref={setChatListToggleHost}
            />
            {newRoomId ? (
              <Suspense fallback={null}>
                <RoomAddMembersDialog
                  key={newRoomId}
                  tenantId={tenantId}
                  roomId={newRoomId}
                  onClose={() => {
                    const state = { ...location.state };
                    delete state.newRoomId;
                    void navigate(location.pathname + location.search, {
                      replace: true,
                      state,
                    });
                  }}
                />
              </Suspense>
            ) : null}
            {createRoomOpen ? (
              <Suspense fallback={null}>
                <RoomCreator
                  onClose={() => setCreateRoomOpen(false)}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {helperDialogMode ? (
              <Suspense fallback={null}>
                <LazyHelperCreateEditDialog
                  accountId={safeIdentity.account.id}
                  mode={helperDialogMode.mode}
                  onClose={() => setHelperDialogMode(null)}
                  reuseSource={
                    helperDialogMode.mode === "reuse"
                      ? {
                          actorId: helperDialogMode.actorId,
                          experienceCandidates: [],
                          name: helperDialogMode.name,
                        }
                      : undefined
                  }
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {archivedHelpersOpen ? (
              <Suspense fallback={null}>
                <LazyHelperArchivedDialog
                  items={archivedDirectRooms.map((room) => ({
                    actorId: room.direct_peer?.id,
                    archivedAt: room.archived_at,
                    canRestore:
                      Boolean(room.direct_peer_archived) ||
                      isArchivableRoom(room),
                    description: room.description,
                    name: room.direct_peer?.display_name || room.name,
                    roomId: room.id,
                  }))}
                  onClose={() => setArchivedHelpersOpen(false)}
                  onRequestRestore={(entry) => {
                    const matchedRoom = archivedDirectRooms.find(
                      (candidate) => candidate.id === entry.roomId,
                    );
                    setRestoreHelperTarget({
                      actorId: entry.actorId,
                      configurationRevision: entry.configurationRevision,
                      isArchivedAgent: Boolean(
                        entry.actorId &&
                        (entry.configurationRevision !== undefined ||
                          matchedRoom?.direct_peer_archived),
                      ),
                      name: entry.name,
                      roomId: entry.roomId,
                    });
                  }}
                  onRequestReuse={(entry) =>
                    setHelperDialogMode({
                      actorId: entry.actorId ?? entry.roomId,
                      mode: "reuse",
                      name: entry.name,
                    })
                  }
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {restoreHelperTarget ? (
              <Suspense fallback={null}>
                <LazyHelperRestoreDialog
                  error={
                    restoreHelperMutation.error instanceof Error
                      ? restoreHelperMutation.error.message
                      : undefined
                  }
                  helperName={restoreHelperTarget.name}
                  isPending={restoreHelperMutation.isPending}
                  onClose={() => {
                    restoreHelperMutation.reset();
                    setRestoreHelperTarget(null);
                  }}
                  onConfirmRestore={() => {
                    restoreHelperMutation.mutate(restoreHelperTarget);
                  }}
                />
              </Suspense>
            ) : null}
            {searchOpen ? (
              <Suspense fallback={null}>
                <GlobalSearchDialog
                  key={`${searchRoom?.id ?? "global"}:${searchMode}`}
                  initialMode={searchMode}
                  initialQuery={searchQuery}
                  onClose={closeGlobalSearch}
                  room={searchRoom}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
          </div>
        </OpenMobileNavigationContext>
      </UnifiedSidebarToggleContext>
    </ActorAvatarImageProvider>
  );
  return (
    <InterfaceContext
      value={{
        ...preferences,
        ComposerTools,
        Invitation,
        inChat,
        direct: rooms.find((room) => room.id === activeRoom)?.kind === "direct",
        openSearch: openGlobalSearch,
        openActions: () =>
          onOpenActionCenter(needsYouCount ? "needs-you" : undefined),
        openSettings: () => void navigate(`/t/${tenantId}/settings/general`),
        createRoom: () => setCreateRoomOpen(true),
        createHelper: () => setHelperDialogMode({ mode: "create" }),
        openArchivedHelpers: () => setArchivedHelpersOpen(true),
        archivedHelpersCount: archivedDirectRooms.length,
        busy:
          inert ||
          actionCenterOpen ||
          needsYouCount > 0 ||
          createRoomOpen ||
          helperDialogMode !== null ||
          archivedHelpersOpen ||
          restoreHelperTarget !== null ||
          searchOpen ||
          accountMenuOpen ||
          rightPanelOpen,
        rooms,
        pending: needsYouCount,
      }}
    >
      <ExperimentalFeaturesProvider accountId={safeIdentity.account.id}>
        <OnboardingLxProvider
          accountId={safeIdentity.account.id}
          activeRoomId={activeRoom}
          anotherMeRoomId={anotherMeRoomId}
          inChat={inChat}
          inert={inert}
          roomCount={
            rooms.filter((r) => !r.archived_at && r.kind !== "thread").length
          }
          tenantId={tenantId}
        >
          {shell}
          <Suspense fallback={null}>
            <DeepLinkShellBridge tenantId={tenantId} />
          </Suspense>
        </OnboardingLxProvider>
      </ExperimentalFeaturesProvider>
    </InterfaceContext>
  );
}

const OPEN_MODAL_SELECTOR = 'dialog[open], [role="dialog"][aria-modal="true"]';

function hasOpenModal() {
  return document.querySelector(OPEN_MODAL_SELECTOR) !== null;
}

function hasOtherOpenModal(exemptSelector: string) {
  return Array.from(document.querySelectorAll(OPEN_MODAL_SELECTOR)).some(
    (modal) => !modal.matches(exemptSelector),
  );
}

function isEditableEventTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false'])",
    ) !== null
  );
}
