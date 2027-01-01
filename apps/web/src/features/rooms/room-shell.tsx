import "@/app/room-chat-surface.css";

import {
  desktopTerminalTarget,
  openTerminal,
} from "@/features/herdr-core/terminal-navigation";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ContextType,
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
import { SetupTelemetryEntry } from "@/features/setup-telemetry/setup-telemetry-entry";
import { isTowerHash } from "@/features/live-studio/studio-hash";
import { authMessages } from "@/features/auth/auth.messages";
import { setCleanupScope } from "./safe-cleanup-lingerx/cleanup-session";
import { useLogout } from "@/features/auth/use-logout";

import { Button } from "@/components/ui/button";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import {
  CoreModulesProvider,
  useCoreModuleEnabled,
} from "@/features/core-modules/core-modules-context";
import { DeveloperModeProvider } from "@/features/developer-mode/developer-mode-context";
import { DeveloperDebugPanelHost } from "@/features/developer-mode/developer-mode-host";
import { readExperimentalFeatures } from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { OnboardingLxProvider } from "@/features/onboarding-lx/context";
import { TeachTaskProvider } from "@/features/teach-task/entry";
import { isBriefingSourceRoomEligible } from "@/features/pinned-widgets/tear-off";

import { ShellTopbarCapsules } from "@/features/resource-manager/shell-topbar-capsules";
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
import { getOpenModalDialogs, hasOpenModalDialog } from "@/lib/modal-presence";
import { safeDecodeURIComponent } from "@/lib/safe-decode-uri-component";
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
import { RoomPanelHistory } from "./room-panel-history";
import { pickLandingRoom, readLastRoom } from "./last-room";
import { InterfaceContext } from "./interface-mode/workspace-context";
import { useInterfacePreferences } from "./interface-mode/use-interface-preferences";
import { useInterfaceReturnToChat } from "./interface-mode/use-return-to-chat";
import { EngineeringRouteBanner } from "./interface-mode/engineering-route-banner";
import { isEngineeringOnlyRoute } from "./interface-mode/layout-policy";
import { ComposerTools } from "./interface-mode/mode-controls";
import { useActionCenterShortcut } from "./action-center-shortcut";
import {
  OPEN_ACTION_CENTER_EVENT,
  parseActionCenterTab,
  parseDesktopActionCenterPath,
  type ActionCenterShellState,
  type ActionCenterShellTabRequest,
  type OpenActionCenterEventDetail,
  type OpenActionCenterFn,
} from "./action-center/action-center-events";
import {
  needsYouInboxCount,
  useNeedsYouInbox,
} from "./action-center/use-needs-you-inbox";
import { pocketNotesQueryKey } from "./pocket-notes/pocket-note-queries";
import {
  tenantSideChatsQueryKey,
  tenantSideChatsQueryOptions,
} from "./side-chat/side-chat-queries";
import { teamHubQueryRoot } from "./room-queries";
import { requestPocketNoteClose } from "./pocket-notes/pocket-note-hold";
import { shouldAutoCollapseRoomList } from "./task-sidebar/panel-width";
import { RoomShellBridges } from "./room-shell-bridges";
import { VoiceControlProvider } from "./voice-control/voice-backend-provider";

import {
  useOptionalVoiceModeSession,
  VoiceModeSessionProvider,
} from "./chat/voice-mode/voice-mode-session";
import { arbitrateShellBanners } from "./chat/composer-arbiter-lingerx/shell-banner-arbiter";
import { composerArbiterMessages } from "./chat/composer-arbiter-lingerx/composer-arbiter-lingerx.messages";
import { registerVoiceShell } from "./chat/voice-mode/voice-shell-registry";
import { RoomNavigation } from "./room-navigation";
import { navigationMessages } from "./room-navigation.messages";
import { UnifiedSidebarToggleContext } from "./primary-navigation/shell-navigation-bridge";
import { roomSurfaceMessages } from "./room-surface.messages";
import { WrappedBanner } from "../wrapped-lingerx/wrapped-banner-slot";
import {
  AuthenticatedRouteLoading,
  RoomNavigationLoading,
} from "./route-loading-surface";
import { TeamHubEventSync } from "./event-sync";
import { useAnotherMeArrival } from "./another-me-arrived";
import { useArrivalNotificationPosition } from "./arrival-notification-position";
import { useAccountNotificationPreferences } from "@/features/settings/notification-preferences";
import { useAnotherMeNotifications } from "./another-me-notifications";
import { useRoomMentionNotifications } from "./room-mention-notifications";
import { deriveSubsessionOriginsByRoomId } from "./subsession-notification-policy";
import { useRoomActivity } from "./use-room-activity";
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
import {
  RoomShellHelpersHost,
  useRoomShellHelpers,
} from "@/features/helpers/room-shell-helpers-host";
import {
  VoiceModeWindowHost,
  RecordingWindowHost,
} from "./voice-control/room-voice-windows";
import { VoiceCallCapsuleHost } from "./chat/voice-mode/voice-call-capsule-host";

// Opened on demand, so these stay off the initial JavaScript graph.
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
const LazyCrewHost = lazy(() => import("@/features/crew/crew-shell-host"));
const LazyDesktopPowerAwakeSync = lazy(
  () => import("@/features/local-computer/desktop-power-awake-sync"),
);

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
  useLayoutEffect(
    () => setCleanupScope(queryClient, tenantId, identity.account.id),
    [queryClient, tenantId, identity.account.id],
  );
  const spaceOwnerName = spaceOwnerNameFor(identity, tenantId);
  const anotherMeQuery = useQuery(anotherMeQueryOptions(client, tenantId));
  const anotherMe = anotherMeQuery.data;
  // The Another Me card leads the Room list. Holding the list until both have
  // settled lets them land together, instead of the card arriving later and
  // pushing every row down.
  const navigationPending = roomsQuery.isPending || anotherMeQuery.isPending;
  // Settings and Wrapped stay open under the gate.
  const onSettings = useMatch("/t/:tenantId/settings/*") !== null;
  const onWrapped = useMatch("/t/:tenantId/wrapped") !== null;
  const gateExempt = onSettings || onWrapped;
  const needsComputer = anotherMeQuery.isSuccess && !anotherMe?.agent_actor_id;
  const gated = needsComputer && !gateExempt;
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
  // are back from Settings or Wrapped.
  useEffect(() => {
    if (gated) {
      wasGated.current = true;
    } else if (wasGated.current && anotherMeRoomId && !gateExempt) {
      wasGated.current = false;
      void navigate(`/t/${tenantId}/rooms/${anotherMeRoomId}/chat`);
    }
  }, [anotherMeRoomId, gateExempt, gated, navigate, tenantId]);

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
  // The shell is above the Room route, so it reads the open Room from the URL.
  const activeRoomId = useMatch("/t/:tenantId/rooms/:roomId/*")?.params.roomId;
  const onRoomRoute = useMatch("/t/:tenantId/rooms/*") !== null;
  const needsYouInbox = useNeedsYouInbox(tenantId, Boolean(tenantId));
  const { subsessionCompletionNotifications } =
    useAccountNotificationPreferences(identity.account.id);
  const tenantSideChatsQuery = useQuery({
    ...tenantSideChatsQueryOptions(client, tenantId),
    enabled: Boolean(tenantId) && typeof client.api?.GET === "function",
  });
  const roomActivity = useRoomActivity(
    tenantId,
    Boolean(tenantId) && (roomsQuery.data?.items?.length ?? 0) > 0,
  );
  const subsessionOriginsByRoomId = useMemo(
    () =>
      deriveSubsessionOriginsByRoomId({
        anotherMeRoomId,
        rooms: roomsQuery.data?.items,
        sideChats: tenantSideChatsQuery.data?.items,
      }),
    [anotherMeRoomId, roomsQuery.data?.items, tenantSideChatsQuery.data?.items],
  );
  useAnotherMeNotifications({
    accountId: identity.account.id,
    activeRoomId,
    failedRoomIds: roomActivity.failedRoomIds,
    needsYouInbox: needsYouInbox.data,
    rooms: roomsQuery.data?.items,
    roomId: anotherMeRoomId,
    runningTasks: roomActivity.runningTasks,
    sideChats: tenantSideChatsQuery.data?.items,
    subsessionCompletionNotifications,
    subsessionOriginsByRoomId,
    agentActorId: anotherMe?.agent_actor_id,
    open: openRoom,
  });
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
    client,
    queryClient,
    rooms: roomsQuery.data?.items,
    tenantId,
  });
  const arrivalNotificationPosition = useArrivalNotificationPosition(
    identity.account.id,
  );
  const [actionCenterState, setActionCenterState] =
    useState<ActionCenterShellState>(() => {
      if (!onRoomRoute) return { open: false, seq: 0 };
      const params = new URLSearchParams(location.search);
      return params.get("sidebar") === "activity"
        ? {
            open: true,
            seq: 1,
            tab: parseActionCenterTab(params.get("tab") ?? undefined),
          }
        : { open: false, seq: 0 };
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
  const openActionCenter = useCallback<OpenActionCenterFn>(
    (tab, options) => {
      const overlay = Boolean(options?.overlay && !onRoomRoute);
      setActionCenterState((c) => ({
        open: true,
        overlay,
        seq: c.seq + 1,
        tab,
      }));
      if (!onRoomRoute && !overlay) void navigate(resolveRoomReturnPath());
    },
    [navigate, onRoomRoute, resolveRoomReturnPath],
  );
  const setActionCenterOpen = useCallback(
    (open: boolean) => {
      setActionCenterState((c) =>
        open
          ? { open: true, overlay: false, seq: c.seq + 1 }
          : { ...c, open: false, overlay: false, tab: undefined },
      );
      if (open && !onRoomRoute) void navigate(resolveRoomReturnPath());
    },
    [navigate, onRoomRoute, resolveRoomReturnPath],
  );
  // Clear Live Center synchronously when navigating away from the Rooms
  // workbench (or between non-Room routes) so leaving /rooms never paints a
  // stale Live Center frame or flashes the Room list before the next route
  // commits, while preserving open state when arriving on /rooms/* from
  // openActionCenter().
  const [actionCenterRouteSync, setActionCenterRouteSync] = useState(() => ({
    onRoomRoute,
    pathname: location.pathname,
  }));
  if (
    actionCenterRouteSync.onRoomRoute !== onRoomRoute ||
    actionCenterRouteSync.pathname !== location.pathname
  ) {
    const leftRooms = actionCenterRouteSync.onRoomRoute && !onRoomRoute;
    const movedBetweenNonRoomRoutes =
      !actionCenterRouteSync.onRoomRoute &&
      !onRoomRoute &&
      actionCenterRouteSync.pathname !== location.pathname;
    setActionCenterRouteSync({ onRoomRoute, pathname: location.pathname });
    if ((leftRooms || movedBetweenNonRoomRoutes) && actionCenterState.open) {
      setActionCenterState((c) =>
        c.open ? { ...c, open: false, overlay: false, tab: undefined } : c,
      );
    }
  }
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
  const actionCenterTabRequest = useMemo<ActionCenterShellTabRequest>(
    () => ({
      overlay: actionCenterState.overlay,
      seq: actionCenterState.seq,
      tab: actionCenterState.tab,
    }),
    [actionCenterState.overlay, actionCenterState.seq, actionCenterState.tab],
  );
  useRoomMentionNotifications({
    accountId: identity.account.id,
    failedRoomIds: roomActivity.failedRoomIds,
    needsYouInbox: needsYouInbox.data,
    open: openRoom,
    openActionCenter: openActionCenterForNotification,
    roomId: activeRoomId,
    rooms: roomsQuery.data?.items,
    runningTasks: roomActivity.runningTasks,
    subsessionCompletionNotifications,
    subsessionOriginsByRoomId,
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
    <AirgapProvider key={tenantId} tenantId={tenantId}>
      <CoreModulesProvider accountId={identity.account.id}>
        <VoiceControlProvider
          key={`${identity.account.id}:${tenantId}`}
          tenantId={tenantId}
        >
          <TeamHubEventSync />
          {isDesktopShell() ? (
            <Suspense fallback={null}>
              <LazyDesktopPowerAwakeSync tenantId={tenantId} />
            </Suspense>
          ) : null}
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
              roomsLoaded={!navigationPending}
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
              arrivalBanner={
                <>
                  {arrived.arrivals.length > 0 && anotherMeRoomId ? (
                    <Suspense fallback={null}>
                      <AnotherMeArrivedBanner
                        announceLive={false}
                        arrivals={arrived.arrivals}
                        onDismiss={arrived.dismiss}
                        onDismissAll={arrived.dismissAll}
                        onOpen={(item) =>
                          openRoom(anotherMeRoomId, item.messageId)
                        }
                        position={arrivalNotificationPosition}
                      />
                    </Suspense>
                  ) : null}
                  <div
                    aria-atomic="true"
                    aria-live="polite"
                    className="sr-only"
                    data-testid="another-me-arrived-live-region"
                  >
                    {arrived.announcement}
                  </div>
                </>
              }
              tenantId={tenantId}
            />
          </VoiceModeSessionProvider>
        </VoiceControlProvider>
      </CoreModulesProvider>
    </AirgapProvider>
  );
}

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
  arrivalBanner,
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
  roomsLoaded,
  tenantId,
}: {
  actionCenterOpen: boolean;
  actionCenterTabRequest: ActionCenterShellTabRequest;
  arrivalBanner: ReactNode;
  inert: boolean;
  logout: ReturnType<typeof useLogout>;
  needsYouCount: number;
  onActionCenterOpenChange: (open: boolean) => void;
  onConnectComputer?: () => void;
  onOpenActionCenter: OpenActionCenterFn;
  anotherMeActorId?: string;
  anotherMeRoomId?: string;
  rooms: TeamHubRoomListItem[];
  roomsLoaded: boolean;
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
  const simpleMode = preferences.simple;
  const { exploreWorkspace, returnToChat } = useInterfaceReturnToChat({
    accountId: identity.account.id,
    anotherMeRoomId,
    inChat,
    preferences,
    rooms,
    tenantId,
  });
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
    let cancelled = false;
    const unsubscribe = api.onSet((mode) => {
      chooseInterfaceMode(mode);
      if (typeof api.ackPending === "function") {
        void Promise.resolve(api.ackPending(mode)).catch(() => undefined);
      }
    });
    if (
      typeof api.peekPending === "function" &&
      typeof api.ackPending === "function"
    ) {
      const ackPending = api.ackPending;
      void Promise.resolve(api.peekPending())
        .then((pending) => {
          if (!cancelled && (pending === "simple" || pending === "expert")) {
            chooseInterfaceMode(pending);
            void Promise.resolve(ackPending(pending)).catch(() => undefined);
          }
        })
        .catch(() => undefined);
    } else if (typeof api.consumePending === "function") {
      void Promise.resolve(api.consumePending())
        .then((pending) => {
          if (!cancelled && (pending === "simple" || pending === "expert")) {
            chooseInterfaceMode(pending);
          }
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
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
  const [crewState, setCrewState] = useState<{
    readonly entry: "manual" | "proactive";
    readonly initialStep?: "preview" | "review";
    readonly revisionId?: string;
    readonly scopeKey: string;
    readonly suggestionId?: string;
  } | null>(null);
  const crewScope = `${identity.account.id}:${tenantId}`;
  const activeCrew = crewState?.scopeKey === crewScope ? crewState : null;
  const openCrewOrganizer = useCallback(
    (intent?: {
      readonly entry: "manual" | "proactive";
      readonly initialStep?: "preview" | "review";
      readonly revisionId?: string;
      readonly suggestionId?: string;
    }) => {
      setCrewState({
        ...(intent ?? { entry: "manual" }),
        scopeKey: crewScope,
      });
    },
    [crewScope],
  );
  const shellHelpers = useRoomShellHelpers({ rooms, tenantId });
  const { openCreateHelper } = shellHelpers;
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
        return !hasOpenModalDialog();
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
          !hasOpenModalDialog()
        );
      },
      enabled: !inert,
    },
  );
  const syncMobileDrawerForActionCenter = useCallback(() => {
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(width < 48rem)").matches
    ) {
      setMobileNavigationOpen(true);
    }
  }, []);
  useActionCenterShortcut(
    () => {
      if (actionCenterOpen) {
        onActionCenterOpenChange(false);
      } else {
        requestPocketNoteClose();
        closeGlobalSearch();
        syncMobileDrawerForActionCenter();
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
          !hasOpenModalDialog()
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
        if (
          path === "/settings#power-awake" ||
          path === "/settings/general#power-awake"
        ) {
          requestPocketNoteClose();
          closeGlobalSearch();
          setAccountMenuOpen(false);
          setMobileNavigationOpen(false);
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/settings/general#power-awake`,
          );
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
          openCreateHelper();
          return;
        }
        if (path === "/evolution") {
          void navigate(`/t/${encodeURIComponent(tenantId)}/evolution`);
          return;
        }
        if (path === "/settings/network" || path === "/settings/resources") {
          const tab = path === "/settings/resources" ? "resources" : "network";
          void navigate(
            `/t/${encodeURIComponent(tenantId)}/settings/system?tab=${tab}`,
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
        if (path === "/__world-radio") {
          requestPocketNoteClose();
          closeGlobalSearch();
          setMobileNavigationOpen(false);
          void navigate(`/t/${encodeURIComponent(tenantId)}/radio`);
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
          syncMobileDrawerForActionCenter();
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
      openCreateHelper,
      queryClient,
      syncMobileDrawerForActionCenter,
      tenantId,
    ],
  );
  useEffect(() => {
    const handleOpenActionCenter = (event: Event) => {
      if (inert) return;
      const detail = (event as CustomEvent<OpenActionCenterEventDetail>).detail;
      const overlay = detail?.presentation === "overlay";
      requestPocketNoteClose();
      closeGlobalSearch();
      if (!overlay) syncMobileDrawerForActionCenter();
      onOpenActionCenter(parseActionCenterTab(detail?.tab), { overlay });
    };
    window.addEventListener(OPEN_ACTION_CENTER_EVENT, handleOpenActionCenter);
    return () =>
      window.removeEventListener(
        OPEN_ACTION_CENTER_EVENT,
        handleOpenActionCenter,
      );
  }, [
    closeGlobalSearch,
    inert,
    onOpenActionCenter,
    syncMobileDrawerForActionCenter,
  ]);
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
      openCreateHelper();
    };
    window.addEventListener("linger:new-room", handleNewRoomCommand);
    window.addEventListener("linger:new-helper", handleNewHelperCommand);
    return () => {
      window.removeEventListener("linger:new-room", handleNewRoomCommand);
      window.removeEventListener("linger:new-helper", handleNewHelperCommand);
    };
  }, [closeGlobalSearch, inert, openCreateHelper]);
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
        hasOpenModalDialog()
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
        ? safeDecodeURIComponent(roomMatch[1])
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
  const handleGlobalShortcutKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const tower =
      event.shiftKey && event.key.toLowerCase() === "o" && !event.repeat;
    if (
      event.defaultPrevented ||
      !(event.metaKey || event.ctrlKey) ||
      event.altKey ||
      event.isComposing ||
      event.keyCode === 229 ||
      (!tower && (event.shiftKey || event.key !== ","))
    ) {
      return;
    }
    if (
      onShortcutsSettings ||
      isEditableEventTarget(event.target) ||
      isEditableEventTarget(document.activeElement) ||
      hasOpenModalDialog() ||
      (tower &&
        (simpleMode ||
          document.querySelector('[data-activity-popover-open="true"]') ||
          !readExperimentalFeatures(identity.account.id)["live-studio"]))
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setAccountMenuOpen(false);
    closeGlobalSearch();
    setCreateRoomOpen(false);
    setMobileNavigationOpen(false);
    const studio = "/t/" + encodeURIComponent(tenantId) + "/studio";
    const onStudio = location.pathname === studio;
    const studioSearch = onStudio ? location.search : "";
    void navigate(
      tower
        ? onStudio && isTowerHash(location.hash)
          ? studio + studioSearch
          : studio + studioSearch + "#tower"
        : `/t/${tenantId}/settings/general`,
    );
  });
  useEffect(() => {
    if (inert) return;
    window.addEventListener("keydown", handleGlobalShortcutKeyDown, true);
    return () =>
      window.removeEventListener("keydown", handleGlobalShortcutKeyDown, true);
  }, [inert]);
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
  const settingsOpen =
    location.pathname === `/t/${tenantId}/settings` ||
    location.pathname.startsWith(`/t/${tenantId}/settings/`);
  const voiceTranscriptionEnabled = useCoreModuleEnabled("voice-transcription");
  const activeVoiceSession = useOptionalVoiceModeSession()?.session;
  const hasActiveVoiceCall = Boolean(
    voiceTranscriptionEnabled &&
    activeVoiceSession &&
    !activeVoiceSession.closing,
  );
  const hasEngineeringRouteNotice = Boolean(
    !settingsOpen &&
    simpleMode &&
    isEngineeringOnlyRoute(location.pathname, tenantId, location.search),
  );
  const shellBannerArbitration = arbitrateShellBanners([
    { kind: "disconnect_read_only", active: Boolean(onConnectComputer) },
    { kind: "logout_failure", active: Boolean(logout.error) },
    { kind: "active_call", active: hasActiveVoiceCall },
    { kind: "meeting_handoff", active: Boolean(carriedMeeting) },
    { kind: "engineering_mode", active: hasEngineeringRouteNotice },
    { kind: "wrapped_promo", active: false },
  ]);
  const activeShellBanner = shellBannerArbitration.activeBanner;
  const demotedEngineeringNotice =
    shellBannerArbitration.demotedBanners.includes("engineering_mode");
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
  const currentActorId = safeIdentity.actors.find(
    (actor) => actor?.tenant_id === tenantId,
  )?.id;
  const tearOffRooms = useMemo(
    () => rooms.filter(isBriefingSourceRoomEligible),
    [rooms],
  );

  const openSpace = (p: string) => () => void navigate(`/t/${tenantId}/${p}`);
  const shell = (
    <ActorAvatarImageProvider identity={safeIdentity} tenantId={tenantId}>
      <UnifiedSidebarToggleContext value={true}>
        <OpenMobileNavigationContext value={openMobileNavigation}>
          {/* Inside the avatar provider so the window can show Another Me. */}
          <RecordingWindowHost tenantId={tenantId} />
          <Suspense fallback={null}>
            <PocketNoteHost accountId={safeIdentity.account.id} />
          </Suspense>
          {inert ? null : <SetupTelemetryEntry />}
          <VoiceModeWindowHost
            anotherMeActorId={anotherMeActorId}
            currentActorId={currentActorId}
          />
          <div
            data-interface={simpleMode ? "simple" : "expert"}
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
                      onOpenEvolutionAtlas={openSpace("evolution")}
                      onOpenWrapped={openSpace("wrapped")}
                      onOpenSettings={openSpace("settings/general")}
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
                simpleChat={simpleMode}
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
              <div className="app-work-surface relative flex min-w-0 flex-1 flex-col">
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
                    <ShellTopbarCapsules compact tenantId={tenantId} />
                  </div>
                )}
                {/* Non-Room pages share this bar on the desktop window frame;
                  only Room hides it for column-aligned headers. Keeping it
                  pinned above shell banners prevents top-bar controls and
                  window dragging from overlapping banners on Library and other
                  pages. */}
                {desktopShell ? (
                  <div className="desktop-frame-bar flex items-center justify-between gap-2">
                    <div
                      className="flex min-w-0 flex-1"
                      ref={setFrameTitleSlot}
                    />
                    <div className="mr-2 hidden md:block" data-desktop-no-drag>
                      {!roomOpen && <ShellTopbarCapsules tenantId={tenantId} />}
                    </div>
                  </div>
                ) : null}
                <div className="contents" data-arrival-top-slot="" />
                <div className="app-page-card flex min-h-0 min-w-0 flex-1 flex-col">
                  {activeShellBanner &&
                  activeShellBanner !== "meeting_handoff" ? (
                    <div
                      className="contents"
                      data-active-shell-banner={activeShellBanner}
                      data-testid="shell-top-banner-slot"
                    >
                      {activeShellBanner === "disconnect_read_only" &&
                      onConnectComputer ? (
                        <div
                          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2 text-xs text-foreground"
                          role="status"
                        >
                          <span>
                            {t(roomSurfaceMessages.readOnlyModeBanner)}
                          </span>
                          <Button
                            onClick={onConnectComputer}
                            size="compact"
                            tone="secondary"
                          >
                            {t(roomSurfaceMessages.connectComputer)}
                          </Button>
                        </div>
                      ) : null}
                      {activeShellBanner === "logout_failure" &&
                      logout.error ? (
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
                      {activeShellBanner === "active_call" ? (
                        <VoiceCallCapsuleHost
                          anotherMeActorId={anotherMeActorId}
                        />
                      ) : null}
                      {activeShellBanner === "engineering_mode" ? (
                        <EngineeringRouteBanner tenantId={tenantId} />
                      ) : null}
                      {activeShellBanner === "wrapped_promo" ? (
                        <WrappedBanner />
                      ) : null}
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
                {arrivalBanner}
                {carriedMeeting ? (
                  <Suspense fallback={null}>
                    <MeetingCarryBar key={carriedMeeting.meetingId} />
                  </Suspense>
                ) : null}
                {demotedEngineeringNotice ? (
                  <div
                    className="pointer-events-auto fixed bottom-3 left-3 z-30 inline-flex items-center gap-2 rounded-full border border-app-border bg-app-surface px-3 py-1.5 text-xs text-app-muted shadow-sm"
                    data-testid="shell-demoted-banner-chip"
                    role="status"
                  >
                    <span>
                      {t(composerArbiterMessages.shellDemotedEngineeringLabel)}
                    </span>
                    <button
                      className="font-medium text-app-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                      onClick={() => chooseInterfaceMode("expert")}
                      type="button"
                    >
                      {t(composerArbiterMessages.shellDemotedEngineeringAction)}
                    </button>
                  </div>
                ) : null}
                <TearOffHost tenantId={tenantId} rooms={tearOffRooms} />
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
            <RoomShellHelpersHost
              accountId={safeIdentity.account.id}
              controller={shellHelpers}
              tenantId={tenantId}
            />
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
            {safeIdentity.account.id && tenantId ? (
              <Suspense fallback={null}>
                <LazyCrewHost
                  accountId={safeIdentity.account.id}
                  anotherMeActorId={anotherMeActorId}
                  anotherMeRoomId={anotherMeRoomId}
                  intent={activeCrew}
                  mode="workspace"
                  onClose={() => setCrewState(null)}
                  onOpenOrganizer={openCrewOrganizer}
                  rooms={rooms}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
          </div>
        </OpenMobileNavigationContext>
      </UnifiedSidebarToggleContext>
    </ActorAvatarImageProvider>
  );
  const activeRoomItem = rooms.find((room) => room.id === activeRoom);
  const busy =
    inert ||
    changingPage ||
    Boolean(onConnectComputer || logout.error) ||
    actionCenterOpen ||
    needsYouCount > 0 ||
    createRoomOpen ||
    Boolean(activeCrew) ||
    shellHelpers.busy ||
    searchOpen ||
    accountMenuOpen ||
    rightPanelOpen;
  const interfaceValue = useMemo<ContextType<typeof InterfaceContext>>(
    () => ({
      ...preferences,
      explore: exploreWorkspace,
      returnToChat,
      ComposerTools,
      anotherMeRoomId,
      openCrewOrganizer,
      renderCrewProactiveCard:
        anotherMeRoomId &&
        activeRoom === anotherMeRoomId &&
        activeRoomItem?.kind === "direct" &&
        !activeRoomItem.channel &&
        !activeRoomItem.archived_at &&
        !activeRoomItem.direct_peer_archived
          ? (cardBusy) => (
              <Suspense fallback={null}>
                <LazyCrewHost
                  accountId={safeIdentity.account.id}
                  activeRoom={activeRoomItem}
                  anotherMeRoomId={anotherMeRoomId}
                  busy={cardBusy}
                  mode="proactive"
                  onOpenOrganizer={openCrewOrganizer}
                  tenantId={tenantId}
                />
              </Suspense>
            )
          : undefined,
      inChat,
      direct: activeRoomItem?.kind === "direct",
      openSearch: openGlobalSearch,
      openActions: () =>
        onOpenActionCenter(needsYouCount ? "needs-you" : undefined),
      openSettings: () => void navigate(`/t/${tenantId}/settings/general`),
      createRoom: () => setCreateRoomOpen(true),
      createHelper: openCreateHelper,
      openArchivedHelpers: shellHelpers.openArchivedHelpers,
      archivedHelpersCount: shellHelpers.archivedHelpersCount,
      busy,
      rooms,
      pending: needsYouCount,
    }),
    [
      activeRoom,
      activeRoomItem,
      anotherMeRoomId,
      busy,
      exploreWorkspace,
      inChat,
      navigate,
      needsYouCount,
      onOpenActionCenter,
      openCreateHelper,
      openCrewOrganizer,
      openGlobalSearch,
      preferences,
      returnToChat,
      rooms,
      safeIdentity.account.id,
      shellHelpers.archivedHelpersCount,
      shellHelpers.openArchivedHelpers,
      tenantId,
    ],
  );
  return (
    <InterfaceContext value={interfaceValue}>
      <ExperimentalFeaturesProvider accountId={safeIdentity.account.id}>
        <OnboardingLxProvider
          accountId={safeIdentity.account.id}
          activeRoomId={activeRoom}
          anotherMeRoomId={anotherMeRoomId}
          hasChatHistory={rooms.some(
            (r) =>
              !r.archived_at &&
              (r.latest_room_seq >= 2 ||
                r.latest_message?.author?.kind === "human"),
          )}
          inChat={inChat}
          inert={inert}
          roomCount={
            rooms.filter((r) => !r.archived_at && r.kind !== "thread").length
          }
          roomsLoaded={roomsLoaded}
          tenantId={tenantId}
        >
          <DeveloperModeProvider>
            <TeachTaskProvider>
              <RoomPanelHistory>{shell}</RoomPanelHistory>
            </TeachTaskProvider>
            <DeveloperDebugPanelHost />
          </DeveloperModeProvider>
          <RoomShellBridges
            accountId={safeIdentity.account.id}
            tenantId={tenantId}
          />
        </OnboardingLxProvider>
      </ExperimentalFeaturesProvider>
    </InterfaceContext>
  );
}

function hasOtherOpenModal(exemptSelector: string) {
  return getOpenModalDialogs().some((modal) => !modal.matches(exemptSelector));
}

function isEditableEventTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false'])",
    ) !== null
  );
}
