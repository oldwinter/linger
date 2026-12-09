import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { Link, useLocation, useParams } from "react-router";

import {
  Activity01Icon,
  BookOpen01Icon,
  Building02Icon,
  CheckListIcon,
  HeadphonesIcon,
  LibrariesIcon,
  Message01Icon,
  Plug01Icon,
  Search01Icon,
  SidebarLeft01Icon,
  SidebarLeftIcon,
} from "@hugeicons/core-free-icons";
import { isDesktopShell, useDesktopListCollapsed } from "@/app/desktop-shell";
import { BrandMark } from "@/components/ui/brand-mark";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { NavigationDrawer } from "@/components/ui/navigation-drawer";
import { useRoomListWidth } from "@/components/ui/use-sidebar-width";
import { searchShortcutLabel } from "@/features/search/search-shortcut";
import { useT } from "@/i18n/use-translation";
import {
  documentQueryOptions,
  teamHubIdentityQueryOptions,
} from "./room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubTenant,
} from "@/features/teamhub/teamhub-types";
import { dashboardPath } from "@/features/work-items/work-item-routes";

import {
  OPEN_ACTION_CENTER_EVENT,
  parseActionCenterTab,
  type OpenActionCenterEventDetail,
} from "./action-center/action-center-events";
import {
  computeActionCenterSummary,
  type ActionCenterTab,
} from "./action-center/action-center-summary";
import {
  normalizeNeedsYouInbox,
  useNeedsYouInbox,
} from "./action-center/use-needs-you-inbox";
import { useRecentlyCompletedTasks } from "./action-center/use-recently-completed-tasks";
import {
  chatListToggleShortcutLabel,
  useChatListToggleFocusBridge,
  useChatListToggleShortcut,
} from "./chat-list-toggle-focus-bridge";
import { roomListMessages } from "./room-list.messages";
import { navigationMessages } from "./room-navigation.messages";
import { useRoomActivity } from "./use-room-activity";
import { ACTION_CENTER_COMPLETED_TTL_MS } from "./working-now";

const RoomSecondaryNavigation = lazy(async () => ({
  default: (await import("./room-secondary-navigation"))
    .RoomSecondaryNavigation,
}));

const ActionCenterDrawer = lazy(async () => ({
  default: (await import("./action-center/action-center-drawer"))
    .ActionCenterDrawer,
}));

/** Matches --app-emphasized-duration in globals.css. */
const RAIL_TOGGLE_MS = 200;
const SECONDARY_NAV_TRANSITION_MS = 200;

export function RoomNavigation({
  accountId,
  accountMenu,
  actionCenterOpen: controlledActionCenterOpen,
  actionCenterTabRequest,
  autoListCollapsed = false,
  chatListToggleHost,
  username,
  anotherMeRoomId,
  navigationStatus,
  mobileOpen,
  onActionCenterOpenChange,
  onCloseMobile,
  onCreateRoom,
  onExpandAutoCollapsedList,
  onOpenActionCenter,
  onOpenJump,
  onOpenSearch,
  pendingPathname,
  rooms,
  tenant,
}: {
  /** Scopes the away recap's dismissal to this Account in this Tenant. */
  accountId?: string;
  accountMenu?: ReactNode;
  actionCenterOpen?: boolean;
  actionCenterTabRequest?: { seq: number; tab?: ActionCenterTab };
  autoListCollapsed?: boolean;
  /**
   * Optional overlay container mounted inside `.app-shell` after
   * `.app-work-surface` so the persistent toggle stays later in DOM order than
   * every desktop draggable header bar.
   */
  chatListToggleHost?: HTMLElement | null;
  username: string;
  anotherMeRoomId?: string;
  navigationStatus?: ReactNode;
  mobileOpen: boolean;
  onActionCenterOpenChange?: (open: boolean) => void;
  onCloseMobile: () => void;
  onCreateRoom: () => void;
  onExpandAutoCollapsedList?: () => void;
  onOpenActionCenter?: (tab?: ActionCenterTab) => void;
  onOpenJump?: () => void;
  onOpenSearch?: () => void;
  pendingPathname?: string;
  rooms: TeamHubRoomListItem[];
  tenant: TeamHubTenant;
}) {
  const location = useLocation();
  const t = useT();
  const spaceName = t(navigationMessages.space, { name: username });
  const [expanded, setExpanded] = useState(false);
  const [uncontrolledActionCenter, setUncontrolledActionCenter] = useState<{
    open: boolean;
    seq: number;
    tab?: ActionCenterTab;
  }>({ open: false, seq: 0, tab: undefined });
  const actionCenterOpen =
    controlledActionCenterOpen ?? uncontrolledActionCenter.open;
  const effectiveActionCenterTabRequest =
    controlledActionCenterOpen !== undefined
      ? actionCenterTabRequest
      : {
          seq: uncontrolledActionCenter.seq,
          tab: uncontrolledActionCenter.tab,
        };
  const openActionCenter = useCallback(
    (tab?: ActionCenterTab) => {
      onCloseMobile();
      if (onOpenActionCenter) {
        onOpenActionCenter(tab);
        return;
      }
      setUncontrolledActionCenter((current) => ({
        open: true,
        seq: current.seq + 1,
        tab,
      }));
      onActionCenterOpenChange?.(true);
    },
    [onActionCenterOpenChange, onCloseMobile, onOpenActionCenter],
  );
  const closeActionCenter = useCallback(() => {
    if (onActionCenterOpenChange) {
      onActionCenterOpenChange(false);
    } else {
      setUncontrolledActionCenter((current) => ({
        ...current,
        open: false,
        tab: undefined,
      }));
    }
  }, [onActionCenterOpenChange]);
  useEffect(() => {
    if (onOpenActionCenter) return;
    const handleOpenEvent = (event: Event) => {
      const detail = (event as CustomEvent<OpenActionCenterEventDetail>).detail;
      openActionCenter(parseActionCenterTab(detail?.tab));
    };
    window.addEventListener(OPEN_ACTION_CENTER_EVENT, handleOpenEvent);
    return () =>
      window.removeEventListener(OPEN_ACTION_CENTER_EVENT, handleOpenEvent);
  }, [onOpenActionCenter, openActionCenter]);
  const actionCenterButtonRef = useRef<HTMLButtonElement>(null);
  // Width also changes when the Room list is dragged wider; animating only while
  // the rail is toggling keeps the drag following the pointer with no lag.
  const [railToggling, setRailToggling] = useState(false);
  useEffect(() => {
    if (!railToggling) return;
    const timer = setTimeout(() => setRailToggling(false), RAIL_TOGGLE_MS + 80);
    return () => clearTimeout(timer);
  }, [railToggling, expanded]);
  // The desktop app lets the Chat list beside the rail collapse.
  const desktopShell = isDesktopShell();
  const navigationWidth = useRoomListWidth(tenant.id);
  const [listCollapsed, setListCollapsed] = useDesktopListCollapsed(tenant.id);
  const { roomId, documentId } = useParams();
  const { client } = useTeamHubRuntime();
  const identity = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: typeof client.api?.GET === "function",
  });
  const actorId = (
    Array.isArray(identity.data?.actors) ? identity.data.actors : []
  ).find((actor) => actor?.tenant_id === tenant.id)?.id;
  const document = useQuery({
    ...documentQueryOptions(client, tenant.id, documentId ?? ""),
    enabled: Boolean(documentId),
  });
  const effectivePathname = pendingPathname ?? location.pathname;
  const effectiveRoomId =
    roomIdFromPath(effectivePathname, tenant.id) ?? roomId;
  const tenantPrefix = `/t/${tenant.id}`;
  const roomNavigationVisible = effectivePathname.startsWith(
    `${tenantPrefix}/rooms`,
  );
  const effectiveListCollapsed =
    (desktopShell && listCollapsed) || autoListCollapsed;
  const secondaryNavigationVisible =
    roomNavigationVisible && !effectiveListCollapsed;
  const showChatListToggle =
    roomNavigationVisible && (desktopShell || autoListCollapsed);
  const [secondaryMounted, setSecondaryMounted] = useState(
    secondaryNavigationVisible,
  );
  const [secondaryExpanded, setSecondaryExpanded] = useState(
    secondaryNavigationVisible,
  );
  const prevRouteHasRoomsRef = useRef(roomNavigationVisible);
  useEffect(() => {
    const stayedInRooms = prevRouteHasRoomsRef.current && roomNavigationVisible;
    prevRouteHasRoomsRef.current = roomNavigationVisible;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (!roomNavigationVisible) {
      setSecondaryExpanded(false);
      setSecondaryMounted(false);
      return;
    }

    if (secondaryNavigationVisible) {
      if (!secondaryMounted) {
        setSecondaryMounted(true);
        if (!stayedInRooms || reduceMotion) {
          setSecondaryExpanded(true);
        } else {
          setSecondaryExpanded(false);
        }
        return;
      }
      if (secondaryExpanded) return;
      if (!stayedInRooms || reduceMotion) {
        setSecondaryExpanded(true);
        return;
      }
      const frame = window.requestAnimationFrame(() => {
        setSecondaryExpanded(true);
      });
      return () => window.cancelAnimationFrame(frame);
    }

    setSecondaryExpanded(false);
    if (!secondaryMounted) return;
    if (reduceMotion) {
      setSecondaryMounted(false);
      return;
    }
    const timer = window.setTimeout(
      () => setSecondaryMounted(false),
      SECONDARY_NAV_TRANSITION_MS + 80,
    );
    return () => window.clearTimeout(timer);
  }, [
    roomNavigationVisible,
    secondaryExpanded,
    secondaryMounted,
    secondaryNavigationVisible,
  ]);
  const handleToggleChatList = useCallback(() => {
    if (secondaryNavigationVisible) {
      if (desktopShell) setListCollapsed(true);
      return;
    }
    if (desktopShell && listCollapsed) setListCollapsed(false);
    onExpandAutoCollapsedList?.();
  }, [
    desktopShell,
    listCollapsed,
    onExpandAutoCollapsedList,
    secondaryNavigationVisible,
    setListCollapsed,
  ]);
  const mobilePrimaryOnly = mobileOpen && !secondaryNavigationVisible;
  const railExpanded = expanded || mobilePrimaryOnly;
  const wikiVisible =
    effectivePathname.startsWith(`${tenantPrefix}/library/wiki`) ||
    effectivePathname.startsWith(`${tenantPrefix}/wiki-preview`) ||
    effectivePathname.startsWith(`${tenantPrefix}/library/remembered`) ||
    effectivePathname.startsWith(`${tenantPrefix}/library/introduction`) ||
    effectivePathname.startsWith(`${tenantPrefix}/library/life`) ||
    (Boolean(documentId) &&
      Array.isArray(document.data?.from) &&
      document.data.from.some((source) => source.binding_kind === "wiki_page"));
  const dashboardVisible =
    effectivePathname === `${tenantPrefix}/dashboard` ||
    effectivePathname.startsWith(`${tenantPrefix}/dashboard/`) ||
    effectivePathname.startsWith(`${tenantPrefix}/work-items`);
  const briefingVisible =
    effectivePathname === `${tenantPrefix}/briefing` ||
    effectivePathname.startsWith(`${tenantPrefix}/briefing/`);
  const studioVisible =
    effectivePathname === `${tenantPrefix}/studio` ||
    effectivePathname.startsWith(`${tenantPrefix}/studio/`);
  const workspaceVisible =
    !wikiVisible &&
    (effectivePathname.startsWith(`${tenantPrefix}/library`) ||
      effectivePathname.startsWith(`${tenantPrefix}/documents/`));
  // Stay subscribed across every signed-in route so the primary rail badge
  // never goes blind outside /rooms, throttling slightly while off /rooms.
  const {
    failedRoomIds,
    isHealthy: activityHealthy,
    runningRoomIds,
    runningTasks,
    runningTasksByRoom,
  } = useRoomActivity(tenant.id, Boolean(tenant.id) && rooms.length > 0, {
    intervalMs: roomNavigationVisible || actionCenterOpen ? 5_000 : 15_000,
  });
  const needsYouInbox = useNeedsYouInbox(tenant.id, Boolean(tenant.id));
  const actionCenterSummary = useMemo(
    () =>
      computeActionCenterSummary({
        failedRoomIds,
        inbox: normalizeNeedsYouInbox(needsYouInbox.data),
        rooms,
        runningRoomIds,
        runningTasks,
      }),
    [failedRoomIds, needsYouInbox.data, rooms, runningRoomIds, runningTasks],
  );
  const recentlyCompleted = useRecentlyCompletedTasks({
    activityHealthy,
    runningTasks,
    tenantId: tenant.id,
    ttlMs: ACTION_CENTER_COMPLETED_TTL_MS,
  });
  const chatListToggleRef = useRef<HTMLButtonElement>(null);
  const chatListToggleAnchorRef = useRef<HTMLSpanElement>(null);
  useChatListToggleFocusBridge({
    anchorRef: chatListToggleAnchorRef,
    enabled: Boolean(showChatListToggle && chatListToggleHost),
    toggleRef: chatListToggleRef,
  });
  useChatListToggleShortcut(handleToggleChatList, {
    enabled: showChatListToggle,
    toggleRef: chatListToggleRef,
  });
  const chatListShortcut = chatListToggleShortcutLabel();
  const chatListToggle = showChatListToggle ? (
    <button
      aria-expanded={secondaryNavigationVisible}
      aria-keyshortcuts="Control+\ Meta+\"
      aria-label={t(
        secondaryNavigationVisible
          ? roomListMessages.hideChatList
          : navigationMessages.showChatList,
      )}
      className={`chat-list-persistent-toggle hidden size-8 shrink-0 items-center justify-center rounded-lg md:flex ${
        secondaryNavigationVisible
          ? "bg-card text-foreground shadow-outline hover:bg-muted"
          : "bg-transparent text-app-muted hover:bg-app-hover hover:text-app-ink"
      }`}
      data-testid="chat-list-toggle"
      data-voice-close={secondaryNavigationVisible || undefined}
      onClick={handleToggleChatList}
      ref={chatListToggleRef}
      tabIndex={chatListToggleHost ? -1 : undefined}
      title={t(
        secondaryNavigationVisible
          ? roomListMessages.hideChatListShortcut
          : navigationMessages.showChatListShortcut,
        { shortcut: chatListShortcut },
      )}
      type="button"
    >
      <SidebarLeftVisibilityIcon open={secondaryNavigationVisible} />
    </button>
  ) : null;
  return (
    <NavigationDrawer
      ariaLabel={t(navigationMessages.roomNavigation)}
      closeLabel={t(navigationMessages.closeNavigation)}
      onClose={onCloseMobile}
      open={mobileOpen}
    >
      <aside
        aria-label={t(navigationMessages.sidebar)}
        data-voice-area="sidebar"
        data-animating={railToggling || undefined}
        data-expanded={railExpanded}
        data-secondary-navigation={secondaryNavigationVisible || undefined}
        // The Library sidebar continues this rail as its secondary column,
        // so the rail draws no boundary of its own there, as beside Message.
        data-workspace-adjoined={workspaceVisible || wikiVisible || undefined}
        className={`app-navigation fixed inset-y-0 left-0 z-40 flex shrink-0 max-w-[calc(100vw-60px)] bg-card transition-[transform,visibility] md:relative md:visible md:w-auto md:max-w-none md:translate-x-0 ${
          railExpanded
            ? secondaryNavigationVisible
              ? "w-[calc(220px+20px+var(--sidebar-width))]"
              : "w-[220px]"
            : secondaryNavigationVisible
              ? "w-[320px]"
              : "w-(--app-rail-width)"
        } ${mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full"}`}
        ref={navigationWidth.styleRef}
        style={navigationWidth.style}
      >
        <nav
          aria-label={t(navigationMessages.primary)}
          data-voice-area="navigation"
          className="app-primary-navigation relative flex min-h-0 shrink-0 flex-col bg-card"
        >
          <div aria-hidden="true" className="app-primary-navigation-drag-cap" />
          <div className="primary-navigation-topbar">
            {railExpanded ? (
              <>
                <BrandMark className="room-brand-mark size-6 shrink-0" />
                <span
                  className={`min-w-0 flex-1 truncate text-sm font-medium ${
                    mobilePrimaryOnly ? "text-left" : "text-center"
                  }`}
                  title={spaceName}
                >
                  {spaceName}
                </span>
              </>
            ) : null}
            {mobilePrimaryOnly ? null : (
              <button
                aria-label={t(
                  expanded
                    ? navigationMessages.collapseSidebar
                    : navigationMessages.expandSidebar,
                )}
                aria-expanded={expanded}
                className="primary-navigation-toggle flex size-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-sidebar-muted"
                onClick={() => {
                  setRailToggling(true);
                  setExpanded((value) => !value);
                }}
                type="button"
              >
                {expanded ? (
                  // The arrow says which way the open sidebar folds away.
                  <RoomRailGlyph icon={SidebarLeft01Icon} />
                ) : (
                  // Collapsed, the corner shows the brand and turns into the
                  // expand control only under the pointer or keyboard focus.
                  <>
                    <BrandMark className="room-brand-mark primary-navigation-toggle-logo size-6 shrink-0" />
                    <span className="primary-navigation-toggle-glyph">
                      <RoomRailGlyph icon={SidebarLeftIcon} />
                    </span>
                  </>
                )}
              </button>
            )}
          </div>
          <div className="primary-navigation-items min-h-0 flex-1">
            <RailLink
              active={roomNavigationVisible}
              icon={<RoomRailGlyph icon={Message01Icon} />}
              label={t(navigationMessages.messages)}
              onNavigate={onCloseMobile}
              to={
                roomId
                  ? `/t/${tenant.id}/rooms/${roomId}/chat`
                  : `/t/${tenant.id}/rooms`
              }
            />
            <RailLink
              active={workspaceVisible}
              icon={<RoomRailGlyph icon={LibrariesIcon} />}
              label={t(navigationMessages.library)}
              onNavigate={onCloseMobile}
              to={`/t/${tenant.id}/library`}
            />
            <RailLink
              active={wikiVisible}
              icon={<RoomRailGlyph icon={BookOpen01Icon} />}
              label={t(navigationMessages.wiki)}
              onNavigate={onCloseMobile}
              to={`/t/${tenant.id}/library/wiki`}
            />
            <RailLink
              active={dashboardVisible}
              icon={<RoomRailGlyph icon={CheckListIcon} />}
              label={t(navigationMessages.dashboard)}
              onNavigate={onCloseMobile}
              to={dashboardPath(tenant.id)}
            />
            <RailLink
              active={briefingVisible}
              icon={<RoomRailGlyph icon={HeadphonesIcon} />}
              label={t(navigationMessages.briefing)}
              onNavigate={onCloseMobile}
              to={`/t/${tenant.id}/briefing`}
            />
            <RailLink
              active={studioVisible}
              icon={<RoomRailGlyph icon={Building02Icon} />}
              label={t(navigationMessages.studio)}
              onNavigate={onCloseMobile}
              to={`/t/${tenant.id}/studio`}
            />
            <RailLink
              active={effectivePathname === `/t/${tenant.id}/apps`}
              icon={<RoomRailGlyph icon={Plug01Icon} />}
              label={t(navigationMessages.connectors)}
              onNavigate={onCloseMobile}
              to={`/t/${tenant.id}/apps`}
            />
            <RailActionCenterButton
              active={actionCenterOpen}
              expanded={railExpanded}
              hasBackgroundTasks={runningTasks.length > 0}
              needsYouCount={actionCenterSummary.needsYouCount}
              onClick={() => {
                if (actionCenterOpen) {
                  closeActionCenter();
                } else {
                  openActionCenter();
                }
              }}
              ref={actionCenterButtonRef}
              runningCount={actionCenterSummary.runningCount}
            />
            <RailSearchButton
              expanded={railExpanded}
              onClick={() => {
                onOpenSearch?.();
                onCloseMobile();
              }}
            />
          </div>
          {actionCenterOpen ? (
            <Suspense fallback={null}>
              <ActionCenterDrawer
                accountId={accountId}
                currentActorId={actorId}
                failedRoomIds={failedRoomIds}
                onClose={closeActionCenter}
                onNavigate={onCloseMobile}
                onTaskCanceled={recentlyCompleted.markIgnoredTask}
                onTaskCancelFailed={recentlyCompleted.unignoreTask}
                recentlyCompletedTasks={recentlyCompleted.items}
                returnFocusTo={actionCenterButtonRef}
                rooms={rooms}
                runningRoomIds={runningRoomIds}
                runningTasks={runningTasks}
                tabRequest={effectiveActionCenterTabRequest}
                tenantId={tenant.id}
              />
            </Suspense>
          ) : null}
          <div className="primary-navigation-footer flex shrink-0 flex-col gap-2.5">
            {accountMenu}
          </div>
        </nav>
        {/* Marks the visual Tab position of the portaled chat-list toggle
            immediately after the primary rail without disrupting trailing
            DOM order for Electron inset drag regions (#622). */}
        <span
          aria-hidden="true"
          className="hidden"
          data-chat-list-toggle-focus-anchor=""
          ref={chatListToggleAnchorRef}
        />

        {secondaryMounted ? (
          <div
            className="secondary-navigation-viewport"
            data-open={secondaryExpanded ? "true" : "false"}
            inert={!secondaryNavigationVisible || undefined}
            onTransitionEnd={(event) => {
              if (
                event.propertyName === "margin-left" &&
                !secondaryNavigationVisible
              ) {
                setSecondaryMounted(false);
              }
            }}
          >
            <Suspense fallback={null}>
              <RoomSecondaryNavigation
                accountId={accountId}
                activeRoomId={effectiveRoomId}
                activityHealthy={activityHealthy}
                actorId={actorId}
                needsYouCount={actionCenterSummary.needsYouCount}
                onCloseMobile={onCloseMobile}
                onCreateRoom={onCreateRoom}
                onOpenActionCenter={openActionCenter}
                onOpenJump={onOpenJump}
                onOpenSearch={onOpenSearch}
                rooms={rooms}
                failedRoomIds={failedRoomIds}
                runningCount={actionCenterSummary.runningCount}
                runningRoomIds={runningRoomIds}
                runningTasks={runningTasks}
                runningTasksByRoom={runningTasksByRoom}
                anotherMeRoomId={anotherMeRoomId}
                navigationStatus={navigationStatus}
                onCollapse={
                  desktopShell ? () => setListCollapsed(true) : undefined
                }
                tenant={tenant}
              />
            </Suspense>
          </div>
        ) : null}
        {secondaryNavigationVisible ? (
          <div
            {...navigationWidth.handleProps}
            aria-label={t(navigationMessages.resizeChatList)}
          />
        ) : null}
        {/* Keep the toggle last in DOM order (or portaled into the shell's
            trailing overlay) so no subsequent drag region can swallow hits. */}
        {chatListToggle
          ? chatListToggleHost
            ? createPortal(chatListToggle, chatListToggleHost)
            : chatListToggle
          : null}
      </aside>
    </NavigationDrawer>
  );
}

function SidebarLeftVisibilityIcon({ open }: { open: boolean }) {
  return (
    <span aria-hidden="true" className="relative size-4 shrink-0">
      <Icon className="absolute inset-0" icon={SidebarLeftIcon} size={16} />
      <span
        className={`absolute bottom-[2px] left-[2px] top-[2px] w-1 origin-left rounded-l-[1px] bg-current transition-[opacity,transform] duration-150 ease-out ${
          open ? "scale-x-100 opacity-100" : "scale-x-0 opacity-0"
        }`}
        data-testid="sidebar-left-visibility-fill"
      />
    </span>
  );
}

function RoomRailGlyph({ icon }: { icon: IconSvgElement }) {
  return (
    <Icon
      className="room-rail-glyph pointer-events-none size-5 shrink-0"
      icon={icon}
      size={20}
    />
  );
}

function RailLink({
  active,
  icon,
  label,
  onNavigate,
  to,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  onNavigate: () => void;
  to: string;
}) {
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={label}
      className={`room-rail-link flex select-none items-center ${
        active ? "text-app-ink" : "text-app-muted"
      }`}
      onClick={onNavigate}
      title={label}
      to={to}
    >
      {icon}
      <span className="primary-navigation-label truncate">{label}</span>
    </Link>
  );
}

function RailActionCenterButton({
  active,
  expanded,
  hasBackgroundTasks,
  needsYouCount,
  onClick,
  ref,
  runningCount,
}: {
  active: boolean;
  expanded: boolean;
  hasBackgroundTasks: boolean;
  needsYouCount: number;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
  runningCount: number;
}) {
  const t = useT();
  const label = t(navigationMessages.actionCenter);
  const ariaLabel =
    needsYouCount > 0 && runningCount > 0
      ? t(navigationMessages.actionCenterNeedsYouAndRunning, {
          count: needsYouCount,
          running: runningCount,
        })
      : needsYouCount > 0
        ? t(navigationMessages.actionCenterWithCount, { count: needsYouCount })
        : runningCount > 0
          ? t(navigationMessages.actionCenterRunning, { count: runningCount })
          : label;
  const badgeText = needsYouCount > 99 ? "99+" : String(needsYouCount);
  const passiveDotTone = hasBackgroundTasks ? "bg-app-success" : "bg-app-info";
  return (
    <button
      aria-expanded={active}
      aria-keyshortcuts="Control+. Meta+."
      aria-label={ariaLabel}
      className={`room-rail-link relative flex cursor-pointer select-none items-center ${
        active ? "text-app-ink" : "text-app-muted"
      }`}
      onClick={onClick}
      ref={ref}
      title={ariaLabel}
      type="button"
    >
      <RoomRailGlyph icon={Activity01Icon} />
      <span className="primary-navigation-label truncate">{label}</span>
      {needsYouCount > 0 ? (
        <span
          aria-hidden="true"
          className={
            expanded
              ? "ml-auto mr-2 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-medium text-(--app-unread-foreground) tabular-nums"
              : "room-rail-badge pointer-events-none absolute top-0.5 right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-semibold text-(--app-unread-foreground) tabular-nums"
          }
          data-testid="action-center-urgent-badge"
        >
          {badgeText}
        </span>
      ) : runningCount > 0 ? (
        <span
          aria-hidden="true"
          className={
            expanded
              ? `ml-auto mr-2.5 size-2 shrink-0 rounded-full motion-safe:animate-pulse ${passiveDotTone}`
              : `room-rail-badge pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full motion-safe:animate-pulse ${passiveDotTone}`
          }
          data-testid="action-center-running-dot"
        />
      ) : null}
    </button>
  );
}

function RailSearchButton({
  expanded,
  onClick,
}: {
  expanded: boolean;
  onClick: () => void;
}) {
  const t = useT();
  const shortcut = searchShortcutLabel();
  return (
    <button
      aria-keyshortcuts="Control+k Meta+k"
      aria-label={t(navigationMessages.search)}
      className="room-rail-link flex cursor-pointer select-none items-center text-app-muted"
      onClick={onClick}
      title={t(navigationMessages.searchShortcut, { shortcut })}
      type="button"
    >
      <RoomRailGlyph icon={Search01Icon} />
      <span className="primary-navigation-label truncate">
        {t(navigationMessages.search)}
      </span>
      {expanded ? (
        <kbd className="ml-auto mr-2 hidden shrink-0 font-sans text-2xs text-app-subtle md:inline">
          {shortcut}
        </kbd>
      ) : null}
    </button>
  );
}

function roomIdFromPath(pathname: string, tenantId: string) {
  const prefix = `/t/${tenantId}/rooms/`;
  if (!pathname.startsWith(prefix)) return undefined;
  const roomId = pathname.slice(prefix.length).split("/")[0];
  return roomId ? decodeURIComponent(roomId) : undefined;
}
