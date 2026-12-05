import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { useQuery } from "@tanstack/react-query";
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

import { useNeedsYouInbox } from "./action-center/use-needs-you-inbox";
import { navigationMessages } from "./room-navigation.messages";
import { useRoomActivity } from "./use-room-activity";

const RoomSecondaryNavigation = lazy(async () => ({
  default: (await import("./room-secondary-navigation"))
    .RoomSecondaryNavigation,
}));

const ActionCenterDrawer = lazy(async () => ({
  default: (await import("./action-center/action-center-drawer"))
    .ActionCenterDrawer,
}));

/** Matches --app-emphasized-duration in globals.css. */
const RAIL_TOGGLE_MS = 450;

export function RoomNavigation({
  accountId,
  accountMenu,
  actionCenterOpen: controlledActionCenterOpen,
  autoListCollapsed = false,
  username,
  anotherMeRoomId,
  navigationStatus,
  mobileOpen,
  onActionCenterOpenChange,
  onCloseMobile,
  onCreateRoom,
  onExpandAutoCollapsedList,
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
  autoListCollapsed?: boolean;
  username: string;
  anotherMeRoomId?: string;
  navigationStatus?: ReactNode;
  mobileOpen: boolean;
  onActionCenterOpenChange?: (open: boolean) => void;
  onCloseMobile: () => void;
  onCreateRoom: () => void;
  onExpandAutoCollapsedList?: () => void;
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
  const [uncontrolledActionCenterOpen, setUncontrolledActionCenterOpen] =
    useState(false);
  const actionCenterOpen =
    controlledActionCenterOpen ?? uncontrolledActionCenterOpen;
  function setActionCenterOpen(next: boolean | ((open: boolean) => boolean)) {
    const value = typeof next === "function" ? next(actionCenterOpen) : next;
    if (onActionCenterOpenChange) onActionCenterOpenChange(value);
    else setUncontrolledActionCenterOpen(value);
  }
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
  const actorId = identity.data?.actors.find(
    (actor) => actor.tenant_id === tenant.id,
  )?.id;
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
  const mobilePrimaryOnly = mobileOpen && !secondaryNavigationVisible;
  const railExpanded = expanded || mobilePrimaryOnly;
  const wikiVisible =
    effectivePathname.startsWith(`${tenantPrefix}/library/wiki`) ||
    effectivePathname.startsWith(`${tenantPrefix}/wiki-preview`) ||
    effectivePathname.startsWith(`${tenantPrefix}/library/remembered`) ||
    effectivePathname.startsWith(`${tenantPrefix}/library/introduction`) ||
    effectivePathname.startsWith(`${tenantPrefix}/library/life`) ||
    (Boolean(documentId) &&
      document.data?.from.some(
        (source) => source.binding_kind === "wiki_page",
      ) === true);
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
  const inboxRoomIds = new Set<string>();
  const decisionTaskIds = new Set<string>();
  for (const decision of needsYouInbox.data.decisions) {
    if (!decision.snoozed && decision.room_id) {
      inboxRoomIds.add(decision.room_id);
    }
    if (!decision.snoozed && decision.alter_ego_task_id) {
      decisionTaskIds.add(decision.alter_ego_task_id);
    }
  }
  for (const terminal of needsYouInbox.data.herdr_terminals) {
    if (!terminal.snoozed && terminal.room_id) {
      inboxRoomIds.add(terminal.room_id);
    }
  }
  const activeBackgroundTaskCount = runningTasks.filter(
    (task) => !decisionTaskIds.has(task.task_id),
  ).length;
  const waitingApprovalTaskCount = runningTasks.filter(
    (task) =>
      task.status === "waiting_for_approval" &&
      !decisionTaskIds.has(task.task_id),
  ).length;
  const pendingConfirmCount =
    needsYouInbox.data.counts.needs_you + waitingApprovalTaskCount;
  const liveOpsCount =
    countLiveOpsRooms(rooms, runningRoomIds, failedRoomIds, inboxRoomIds) +
    needsYouInbox.data.counts.needs_you +
    activeBackgroundTaskCount;
  const hasUrgentAttention =
    pendingConfirmCount > 0 ||
    failedRoomIds.length > 0 ||
    rooms.some((room) => room.unread_mention_count > 0);
  const actionCenterBadgeTone: ActionCenterBadgeTone = hasUrgentAttention
    ? "urgent"
    : runningTasks.length > 0 && runningRoomIds.length === 0
      ? "background-task"
      : runningRoomIds.length > 0
        ? "running"
        : "urgent";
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
        className={`app-navigation fixed inset-y-0 left-0 z-40 flex shrink-0 max-w-[calc(100vw-60px)] bg-card transition-[transform,visibility] md:relative md:visible md:max-w-none md:translate-x-0 ${
          railExpanded
            ? secondaryNavigationVisible
              ? "w-[calc(220px+20px+var(--sidebar-width))]"
              : "w-[220px]"
            : secondaryNavigationVisible
              ? "w-[320px] md:w-[calc(var(--app-rail-width)+20px+var(--sidebar-width))]"
              : "w-(--app-rail-width)"
        } ${mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full"}`}
        ref={navigationWidth.styleRef}
        style={navigationWidth.style}
      >
        <nav
          aria-label={t(navigationMessages.primary)}
          data-voice-area="navigation"
          className="app-primary-navigation flex min-h-0 shrink-0 flex-col bg-card"
        >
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
          {roomNavigationVisible && effectiveListCollapsed ? (
            // Brings the Chat list back when collapsed manually on desktop or
            // automatically to protect chat width on compact laptop screens.
            <div className="primary-navigation-list-toggle">
              <button
                aria-label={t(navigationMessages.showChatList)}
                className="primary-navigation-toggle flex shrink-0 items-center justify-center text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
                onClick={() => {
                  if (desktopShell && listCollapsed) setListCollapsed(false);
                  onExpandAutoCollapsedList?.();
                }}
                title={t(navigationMessages.showChatList)}
                type="button"
              >
                <RoomRailGlyph icon={SidebarLeftIcon} />
              </button>
            </div>
          ) : null}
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
              badgeTone={actionCenterBadgeTone}
              count={liveOpsCount}
              expanded={railExpanded}
              onClick={() => {
                if (!actionCenterOpen) onCloseMobile();
                setActionCenterOpen((open) => !open);
              }}
              ref={actionCenterButtonRef}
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
                onClose={() => setActionCenterOpen(false)}
                onNavigate={onCloseMobile}
                returnFocusTo={actionCenterButtonRef}
                rooms={rooms}
                runningRoomIds={runningRoomIds}
                runningTasks={runningTasks}
                tenantId={tenant.id}
              />
            </Suspense>
          ) : null}
          <div className="primary-navigation-footer flex shrink-0 flex-col gap-1">
            {accountMenu}
          </div>
        </nav>

        {secondaryNavigationVisible ? (
          <Suspense fallback={null}>
            <RoomSecondaryNavigation
              accountId={accountId}
              activeRoomId={effectiveRoomId}
              activityHealthy={activityHealthy}
              actorId={actorId}
              onCloseMobile={onCloseMobile}
              onCreateRoom={onCreateRoom}
              onOpenJump={onOpenJump}
              onOpenSearch={onOpenSearch}
              pendingConfirmCount={pendingConfirmCount}
              rooms={rooms}
              failedRoomIds={failedRoomIds}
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
        ) : null}
        {secondaryNavigationVisible ? (
          <div
            {...navigationWidth.handleProps}
            aria-label={t(navigationMessages.resizeChatList)}
          />
        ) : null}
      </aside>
    </NavigationDrawer>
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
      to={to}
    >
      {icon}
      <span className="primary-navigation-label truncate">{label}</span>
    </Link>
  );
}

type ActionCenterBadgeTone = "background-task" | "running" | "urgent";

function RailActionCenterButton({
  active,
  badgeTone,
  count,
  expanded,
  onClick,
  ref,
}: {
  active: boolean;
  badgeTone: ActionCenterBadgeTone;
  count: number;
  expanded: boolean;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const t = useT();
  const label = t(navigationMessages.actionCenter);
  const ariaLabel =
    count > 0 ? t(navigationMessages.actionCenterWithCount, { count }) : label;
  const badgeText = count > 99 ? "99+" : String(count);
  const expandedToneClass =
    badgeTone === "background-task"
      ? "bg-app-success text-primary-foreground"
      : badgeTone === "running"
        ? "bg-app-info text-primary-foreground"
        : "bg-(--app-unread) text-(--app-unread-foreground)";
  const collapsedToneClass =
    badgeTone === "background-task"
      ? "bg-app-success text-primary-foreground motion-safe:animate-pulse"
      : badgeTone === "running"
        ? "bg-app-info text-primary-foreground motion-safe:animate-pulse"
        : "bg-(--app-unread) text-(--app-unread-foreground)";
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
      {count > 0 ? (
        <span
          aria-hidden="true"
          className={
            expanded
              ? `ml-auto mr-2 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-2xs leading-none font-medium tabular-nums ${expandedToneClass}`
              : `room-rail-badge pointer-events-none absolute top-0.5 right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-2xs leading-none font-semibold tabular-nums ${collapsedToneClass}`
          }
        >
          {badgeText}
        </span>
      ) : null}
    </button>
  );
}

function countLiveOpsRooms(
  rooms: readonly TeamHubRoomListItem[],
  runningRoomIds: readonly string[],
  failedRoomIds: readonly string[],
  excludedRoomIds: ReadonlySet<string> = new Set(),
) {
  const runningSet = new Set(runningRoomIds);
  const failedSet = new Set(failedRoomIds);
  const flagged = new Set<string>();
  for (const room of rooms) {
    if (excludedRoomIds.has(room.id)) continue;
    if (
      runningSet.has(room.id) ||
      failedSet.has(room.id) ||
      room.unread_mention_count > 0
    ) {
      flagged.add(room.id);
    }
  }
  return flagged.size;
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
