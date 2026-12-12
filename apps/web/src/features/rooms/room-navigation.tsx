import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router";

import {
  ArrowDown01Icon,
  ArrowLeft02Icon,
  ArrowRight02Icon,
  ArrowUp01Icon,
  BookOpen01Icon,
  ChartRelationshipIcon,
  ComputerTerminal01Icon,
  CrosshairIcon,
  KanbanIcon,
  LibrariesIcon,
  ListViewIcon,
  MoreHorizontalIcon,
  PinIcon,
  Search01Icon,
  Settings01Icon,
  SidebarLeft01Icon,
  SidebarLeftIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { isDesktopShell, useDesktopListCollapsed } from "@/app/desktop-shell";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { BrandMark } from "@/components/ui/brand-mark";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { NavigationDrawer } from "@/components/ui/navigation-drawer";
import {
  useRoomListWidth,
  useSecondarySidebarCollapsed,
  writeSecondarySidebarCollapsed,
} from "@/components/ui/use-sidebar-width";
import { workspaceSection } from "@/features/library/library-section";
import { libraryMessages } from "@/features/library/library.messages";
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
import { workItemsViewMessages } from "@/features/work-items/work-items-view.messages";

import {
  OPEN_ACTION_CENTER_EVENT,
  parseActionCenterTab,
  type OpenActionCenterEventDetail,
} from "./action-center/action-center-events";
import {
  computeActionCenterSummary,
  countNeedsYouOutsideRoom,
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
import { PRIMARY_NAV_PRESENTATION } from "./primary-navigation/primary-nav-icons";
import {
  resolveContextualRailTools,
  type ContextualViewSwitchId,
} from "./primary-navigation/contextual-rail-tools";
import {
  getPrimaryNavDefinition,
  getPrimaryNavPlacement,
  isPrimaryNavItemId,
  movePrimaryNavItemByOffset,
  reorderPrimaryNavItem,
  resolvePrimaryNavZones,
  setPrimaryNavItemPlacement,
  type PrimaryNavItemId,
  type PrimaryNavPlacement,
} from "./primary-navigation/primary-nav-registry";
import { usePrimaryNavPreferences } from "./primary-navigation/primary-nav-storage";
import { dispatchRevealCurrent } from "./primary-navigation/shell-navigation-bridge";
import {
  historyBackShortcutLabel,
  historyForwardShortcutLabel,
  useHistoryNavigationShortcuts,
  useNavigationHistory,
} from "./primary-navigation/use-navigation-history";
import { roomListMessages } from "./room-list.messages";
import { navigationMessages } from "./room-navigation.messages";
import { useRoomActivity } from "./use-room-activity";
import { ACTION_CENTER_COMPLETED_TTL_MS } from "./working-now";

const RoomSecondaryNavigation = lazy(async () => ({
  default: (await import("./room-secondary-navigation"))
    .RoomSecondaryNavigation,
}));

const ProjectTerminalDialog = lazy(async () => ({
  default: (await import("@/features/herdr-core/herdr-core-room-panel"))
    .ProjectTerminalDialog,
}));
const ActionCenterDrawer = lazy(async () => ({
  default: (await import("./action-center/action-center-drawer"))
    .ActionCenterDrawer,
}));

const PrimaryNavCustomizerDialog = lazy(async () => ({
  default: (await import("./primary-navigation/primary-nav-customizer-dialog"))
    .PrimaryNavCustomizerDialog,
}));

/** Matches --app-emphasized-duration in globals.css. */
const RAIL_TOGGLE_MS = 200;
const SECONDARY_NAV_TRANSITION_MS = 200;
const RAIL_DRAG_MIME = "application/x-linger-primary-nav-id";

interface RailDropTarget {
  position: "before" | "after";
  targetId: PrimaryNavItemId;
  zone: Exclude<PrimaryNavPlacement, "hidden">;
}

export function RoomNavigation({
  accountId,
  accountMenu,
  actionCenterOpen: controlledActionCenterOpen,
  actionCenterTabRequest,
  autoListCollapsed = false,
  chatListToggleHost,
  inert = false,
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
  webTopBarHost,
}: {
  /** Scopes the away recap's dismissal and rail layout to this Account in this Tenant. */
  accountId?: string;
  accountMenu?: ReactNode | ((options: { expanded: boolean }) => ReactNode);
  actionCenterOpen?: boolean;
  actionCenterTabRequest?: { seq: number; tab?: ActionCenterTab };
  autoListCollapsed?: boolean;
  /**
   * Optional overlay container mounted inside `.app-shell` after
   * `.app-work-surface` so the persistent toggle stays later in DOM order than
   * every desktop draggable header bar.
   */
  chatListToggleHost?: HTMLElement | null;
  /** True while the shell sits inert underneath a blocking gate dialog. */
  inert?: boolean;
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
  /** Unified top bar container in browser mode for sidebar toggle + Back/Forward. */
  webTopBarHost?: HTMLElement | null;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const t = useT();
  const spaceName = t(navigationMessages.space, { name: username });
  const [expanded, setExpanded] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const openTerminals = useCallback(() => {
    onCloseMobile();
    setTerminalOpen(true);
  }, [onCloseMobile]);
  useEffect(() => {
    if (inert) return;
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.code !== "Backquote" ||
        !event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      )
        return;
      if (window.document.querySelector("dialog:modal") && !terminalOpen)
        return;
      event.preventDefault();
      event.stopPropagation();
      if (terminalOpen) setTerminalOpen(false);
      else openTerminals();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [inert, openTerminals, terminalOpen]);
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    itemId: PrimaryNavItemId;
    point: { x: number; y: number };
  } | null>(null);
  const [draggingId, setDraggingId] = useState<PrimaryNavItemId | null>(null);
  const [dropTarget, setDropTarget] = useState<RailDropTarget | null>(null);
  const [utilityZoneDragOver, setUtilityZoneDragOver] = useState(false);
  const draggingIdRef = useRef<PrimaryNavItemId | null>(null);

  const {
    preferences: navPreferences,
    resetPreferences: resetNavPreferences,
    updatePreferences: updateNavPreferences,
  } = usePrimaryNavPreferences(accountId);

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
  // Both Desktop and Web (when mounted in RoomShell) allow collapsing the
  // active module's secondary sidebar from one consistent top-bar toggle.
  const desktopShell = isDesktopShell();
  const navigationWidth = useRoomListWidth(tenant.id);
  const [listCollapsed, setListCollapsed] = useDesktopListCollapsed(tenant.id);
  const [librarySidebarCollapsed, setLibrarySidebarCollapsed] =
    useSecondarySidebarCollapsed(tenant.id, "library");
  const [wikiSidebarCollapsed, setWikiSidebarCollapsed] =
    useSecondarySidebarCollapsed(tenant.id, "wiki");
  const [dashboardSidebarCollapsed, setDashboardSidebarCollapsed] =
    useSecondarySidebarCollapsed(tenant.id, "dashboard");
  const [settingsSidebarCollapsed, setSettingsSidebarCollapsed] =
    useSecondarySidebarCollapsed(tenant.id, "settings");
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
  const canCollapseRoomList = desktopShell || Boolean(webTopBarHost);
  const effectiveListCollapsed =
    (canCollapseRoomList && listCollapsed) || autoListCollapsed;
  const secondaryNavigationVisible =
    roomNavigationVisible && !effectiveListCollapsed;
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
  const mobilePrimaryOnly = mobileOpen && !secondaryNavigationVisible;
  const railExpanded = expanded || mobilePrimaryOnly;
  const wikiVisible =
    (effectivePathname.startsWith(`${tenantPrefix}/library`) &&
      workspaceSection(effectivePathname) === "wiki") ||
    effectivePathname.startsWith(`${tenantPrefix}/wiki-preview`) ||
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
  const momentsVisible =
    effectivePathname === `${tenantPrefix}/moments` ||
    effectivePathname.startsWith(`${tenantPrefix}/moments/`);
  const ideasVisible =
    effectivePathname === `${tenantPrefix}/ideas` ||
    effectivePathname.startsWith(`${tenantPrefix}/ideas/`);
  const goalsVisible =
    effectivePathname === `${tenantPrefix}/goals` ||
    effectivePathname.startsWith(`${tenantPrefix}/goals/`);
  const pulseVisible = momentsVisible || ideasVisible || goalsVisible;
  const connectorsVisible = effectivePathname === `${tenantPrefix}/apps`;
  const settingsVisible =
    effectivePathname === `${tenantPrefix}/settings` ||
    effectivePathname.startsWith(`${tenantPrefix}/settings/`);
  const workspaceVisible =
    !wikiVisible &&
    (effectivePathname === `${tenantPrefix}/library` ||
      effectivePathname.startsWith(`${tenantPrefix}/library/`) ||
      effectivePathname.startsWith(`${tenantPrefix}/documents/`));

  const activeRouteItemId: PrimaryNavItemId | null = roomNavigationVisible
    ? "messages"
    : workspaceVisible
      ? "library"
      : pulseVisible
        ? "pulse"
        : wikiVisible
          ? "wiki"
          : dashboardVisible
            ? "dashboard"
            : briefingVisible
              ? "briefing"
              : studioVisible
                ? "studio"
                : connectorsVisible
                  ? "connectors"
                  : null;

  const activeSidebarModule:
    | "messages"
    | "library"
    | "wiki"
    | "dashboard"
    | "settings"
    | null =
    activeRouteItemId === "messages" ||
    activeRouteItemId === "library" ||
    activeRouteItemId === "wiki" ||
    activeRouteItemId === "dashboard"
      ? activeRouteItemId
      : settingsVisible
        ? "settings"
        : null;

  const activeSidebarOpen =
    activeSidebarModule === "messages"
      ? secondaryNavigationVisible
      : activeSidebarModule === "library"
        ? !librarySidebarCollapsed
        : activeSidebarModule === "wiki"
          ? !wikiSidebarCollapsed
          : activeSidebarModule === "dashboard"
            ? !dashboardSidebarCollapsed
            : activeSidebarModule === "settings"
              ? !settingsSidebarCollapsed
              : false;

  const showUnifiedSidebarToggle =
    activeSidebarModule !== null &&
    (desktopShell ||
      Boolean(webTopBarHost) ||
      (activeSidebarModule === "messages" && autoListCollapsed));

  const handleToggleActiveSidebar = useCallback(() => {
    switch (activeSidebarModule) {
      case "messages": {
        if (secondaryNavigationVisible) {
          if (canCollapseRoomList) setListCollapsed(true);
          return;
        }
        if (canCollapseRoomList && listCollapsed) setListCollapsed(false);
        onExpandAutoCollapsedList?.();
        return;
      }
      case "library":
        setLibrarySidebarCollapsed(!librarySidebarCollapsed);
        return;
      case "wiki":
        setWikiSidebarCollapsed(!wikiSidebarCollapsed);
        return;
      case "dashboard":
        setDashboardSidebarCollapsed(!dashboardSidebarCollapsed);
        return;
      case "settings":
        setSettingsSidebarCollapsed(!settingsSidebarCollapsed);
        return;
      case null:
        return;
    }
  }, [
    activeSidebarModule,
    canCollapseRoomList,
    dashboardSidebarCollapsed,
    librarySidebarCollapsed,
    listCollapsed,
    onExpandAutoCollapsedList,
    secondaryNavigationVisible,
    setDashboardSidebarCollapsed,
    setLibrarySidebarCollapsed,
    setListCollapsed,
    setSettingsSidebarCollapsed,
    setWikiSidebarCollapsed,
    settingsSidebarCollapsed,
    wikiSidebarCollapsed,
  ]);

  const navHistory = useNavigationHistory();
  useHistoryNavigationShortcuts({
    ...navHistory,
    enabled: desktopShell || Boolean(webTopBarHost),
  });

  const contextualTools = useMemo(
    () =>
      resolveContextualRailTools({
        activeRoomId: effectiveRoomId,
        activeRouteItemId,
        documentId,
        pathname: effectivePathname,
        search: location.search,
        tenantId: tenant.id,
      }),
    [
      activeRouteItemId,
      documentId,
      effectivePathname,
      effectiveRoomId,
      location.search,
      tenant.id,
    ],
  );

  const handleRevealCurrent = useCallback(() => {
    const reveal = contextualTools.reveal;
    if (!reveal) return;
    onCloseMobile();
    if (reveal.scope === "messages") {
      if (canCollapseRoomList && listCollapsed) setListCollapsed(false);
      onExpandAutoCollapsedList?.();
    } else if (reveal.scope === "library") {
      writeSecondarySidebarCollapsed(tenant.id, "library", false);
    } else if (reveal.scope === "wiki") {
      writeSecondarySidebarCollapsed(tenant.id, "wiki", false);
    }
    dispatchRevealCurrent(reveal.scope);
  }, [
    canCollapseRoomList,
    contextualTools.reveal,
    listCollapsed,
    onCloseMobile,
    onExpandAutoCollapsedList,
    setListCollapsed,
    tenant.id,
  ]);

  const navZones = useMemo(
    () => resolvePrimaryNavZones(navPreferences, activeRouteItemId),
    [activeRouteItemId, navPreferences],
  );

  // Stay subscribed across every signed-in route so the primary rail badge
  // never goes blind outside /rooms, throttling slightly while off /rooms.
  const {
    failedRoomIds,
    failedRoomsByRoomId,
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
        failedRoomsByRoomId,
        inbox: normalizeNeedsYouInbox(needsYouInbox.data),
        rooms,
        runningRoomIds,
        runningTasks,
      }),
    [
      failedRoomIds,
      failedRoomsByRoomId,
      needsYouInbox.data,
      rooms,
      runningRoomIds,
      runningTasks,
    ],
  );
  const sidebarNeedsYouCount = useMemo(
    () =>
      countNeedsYouOutsideRoom(
        actionCenterSummary,
        roomNavigationVisible ? effectiveRoomId : undefined,
      ),
    [actionCenterSummary, effectiveRoomId, roomNavigationVisible],
  );
  const recentlyCompleted = useRecentlyCompletedTasks({
    activityHealthy,
    runningTasks,
    tenantId: tenant.id,
    ttlMs: ACTION_CENTER_COMPLETED_TTL_MS,
  });
  const chatListToggleRef = useRef<HTMLButtonElement>(null);
  const historyBackRef = useRef<HTMLButtonElement>(null);
  const historyForwardRef = useRef<HTMLButtonElement>(null);
  const chatListToggleAnchorRef = useRef<HTMLSpanElement>(null);
  const renderInWebTopBar = !desktopShell && Boolean(webTopBarHost);
  const usesDesktopOverlayHost = desktopShell && Boolean(chatListToggleHost);
  const usesPortaledTopControls = usesDesktopOverlayHost || renderInWebTopBar;
  useChatListToggleFocusBridge({
    anchorRef: chatListToggleAnchorRef,
    controlRefs: [chatListToggleRef, historyBackRef, historyForwardRef],
    enabled: usesPortaledTopControls,
    toggleRef: chatListToggleRef,
  });
  useChatListToggleShortcut(handleToggleActiveSidebar, {
    enabled: showUnifiedSidebarToggle,
    toggleRef: chatListToggleRef,
  });
  useEffect(() => {
    if (!showUnifiedSidebarToggle || inert) return;
    const handleCommandToggle = () => handleToggleActiveSidebar();
    window.addEventListener("linger:toggle-sidebar", handleCommandToggle);
    return () =>
      window.removeEventListener("linger:toggle-sidebar", handleCommandToggle);
  }, [handleToggleActiveSidebar, inert, showUnifiedSidebarToggle]);
  const chatListShortcut = chatListToggleShortcutLabel();
  const backShortcut = historyBackShortcutLabel();
  const forwardShortcut = historyForwardShortcutLabel();

  const routeTargetFor = useCallback(
    (id: PrimaryNavItemId): string | null => {
      switch (id) {
        case "messages":
          return roomId
            ? `/t/${tenant.id}/rooms/${roomId}/chat`
            : `/t/${tenant.id}/rooms`;
        case "library":
          return `/t/${tenant.id}/library`;
        case "pulse":
          return `/t/${tenant.id}/moments`;
        case "wiki":
          return `/t/${tenant.id}/library/wiki`;
        case "dashboard":
          return dashboardPath(tenant.id);
        case "briefing":
          return `/t/${tenant.id}/briefing`;
        case "studio":
          return `/t/${tenant.id}/studio`;
        case "connectors":
          return `/t/${tenant.id}/apps`;
        case "action-center":
          return null;
      }
    },
    [roomId, tenant.id],
  );

  const toggleActionCenter = useCallback(() => {
    if (actionCenterOpen) {
      closeActionCenter();
    } else {
      openActionCenter();
    }
  }, [actionCenterOpen, closeActionCenter, openActionCenter]);

  const clearRailDrag = useCallback(() => {
    draggingIdRef.current = null;
    setDraggingId(null);
    setDropTarget(null);
    setUtilityZoneDragOver(false);
  }, []);

  const resolveDraggedItemId = useCallback(
    (event: DragEvent<HTMLElement>): PrimaryNavItemId | null => {
      if (draggingIdRef.current) return draggingIdRef.current;
      const raw =
        event.dataTransfer?.getData(RAIL_DRAG_MIME) ||
        event.dataTransfer?.getData("text/plain") ||
        "";
      return isPrimaryNavItemId(raw) ? raw : null;
    },
    [],
  );

  const handleItemDragStart = useCallback(
    (event: DragEvent<HTMLElement>, id: PrimaryNavItemId) => {
      draggingIdRef.current = id;
      setDraggingId(id);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        if (typeof event.dataTransfer.setData === "function") {
          event.dataTransfer.setData(RAIL_DRAG_MIME, id);
          event.dataTransfer.setData("text/plain", id);
        }
      }
    },
    [],
  );

  const handleItemDragOver = useCallback(
    (
      event: DragEvent<HTMLElement>,
      targetId: PrimaryNavItemId,
      zone: Exclude<PrimaryNavPlacement, "hidden">,
    ) => {
      const sourceId = resolveDraggedItemId(event);
      if (!sourceId || sourceId === targetId) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const position =
        event.clientY - rect.top < rect.height / 2 ? "before" : "after";
      setDropTarget((current) =>
        current?.targetId === targetId &&
        current.position === position &&
        current.zone === zone
          ? current
          : { targetId, position, zone },
      );
      setUtilityZoneDragOver(false);
    },
    [resolveDraggedItemId],
  );

  const handleItemDrop = useCallback(
    (
      event: DragEvent<HTMLElement>,
      targetId: PrimaryNavItemId,
      zone: Exclude<PrimaryNavPlacement, "hidden">,
    ) => {
      event.preventDefault();
      event.stopPropagation();
      const sourceId = resolveDraggedItemId(event);
      const position =
        dropTarget?.targetId === targetId ? dropTarget.position : "before";
      clearRailDrag();
      if (!sourceId || sourceId === targetId) return;
      updateNavPreferences((current) =>
        reorderPrimaryNavItem(current, {
          sourceId,
          targetId,
          position,
          targetPlacement: zone,
        }),
      );
    },
    [clearRailDrag, dropTarget, resolveDraggedItemId, updateNavPreferences],
  );

  const handleZoneContainerDrop = useCallback(
    (
      event: DragEvent<HTMLElement>,
      zone: Exclude<PrimaryNavPlacement, "hidden">,
    ) => {
      event.preventDefault();
      const sourceId = resolveDraggedItemId(event);
      clearRailDrag();
      if (!sourceId) return;
      updateNavPreferences((current) =>
        setPrimaryNavItemPlacement(current, sourceId, zone),
      );
    },
    [clearRailDrag, resolveDraggedItemId, updateNavPreferences],
  );

  const handleItemContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>, itemId: PrimaryNavItemId) => {
      event.preventDefault();
      event.stopPropagation();
      setContextMenu({
        itemId,
        point: { x: event.clientX, y: event.clientY },
      });
    },
    [],
  );

  const actionCenterInMore = navZones.hiddenItems.includes("action-center");
  const moreMenuItems = useMemo<ActionMenuItem[]>(() => {
    const items: ActionMenuItem[] = navZones.hiddenItems.map((id) => {
      const presentation = PRIMARY_NAV_PRESENTATION[id];
      const label = t(presentation.label);
      if (id === "action-center") {
        const badgeText =
          actionCenterSummary.needsYouCount > 99
            ? "99+"
            : String(actionCenterSummary.needsYouCount);
        const passiveDotTone =
          runningTasks.length > 0 ? "bg-app-success" : "bg-app-info";
        return {
          icon: <Icon icon={presentation.icon} size={16} />,
          label,
          onSelect: () => toggleActionCenter(),
          trailing:
            actionCenterSummary.needsYouCount > 0 ? (
              <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-semibold text-(--app-unread-foreground) tabular-nums">
                {badgeText}
              </span>
            ) : actionCenterSummary.runningCount > 0 ? (
              <span
                className={`inline-block size-2 rounded-full motion-safe:animate-pulse ${passiveDotTone}`}
              />
            ) : undefined,
        };
      }
      const target = routeTargetFor(id);
      const isCurrent = activeRouteItemId === id;
      return {
        icon: <Icon icon={presentation.icon} size={16} />,
        label,
        onSelect: () => {
          onCloseMobile();
          if (target) void navigate(target);
        },
        trailing: isCurrent ? (
          <span
            aria-hidden="true"
            className="inline-block size-1.5 rounded-full bg-foreground"
          />
        ) : undefined,
      };
    });

    items.push({
      icon: <Icon icon={Settings01Icon} size={16} />,
      label: t(navigationMessages.customizeNavigation),
      onSelect: () => setCustomizerOpen(true),
      separatorBefore: items.length > 0,
    });
    return items;
  }, [
    actionCenterSummary.needsYouCount,
    actionCenterSummary.runningCount,
    activeRouteItemId,
    navZones.hiddenItems,
    navigate,
    onCloseMobile,
    routeTargetFor,
    runningTasks.length,
    t,
    toggleActionCenter,
  ]);

  const contextMenuItems = useMemo<ActionMenuItem[]>(() => {
    if (!contextMenu) return [];
    const { itemId } = contextMenu;
    const def = getPrimaryNavDefinition(itemId);
    const placement = getPrimaryNavPlacement(navPreferences, itemId);
    const peers =
      placement === "primary"
        ? navZones.primaryItems
        : placement === "utility"
          ? navZones.utilityItems
          : navZones.hiddenItems;
    const index = peers.indexOf(itemId);

    const actions: ActionMenuItem[] = [];
    if (placement !== "hidden") {
      actions.push(
        {
          disabled: index <= 0,
          icon: <Icon icon={ArrowUp01Icon} size={15} />,
          label: t(navigationMessages.moveUp),
          onSelect: () =>
            updateNavPreferences((current) =>
              movePrimaryNavItemByOffset(current, itemId, -1),
            ),
        },
        {
          disabled: index < 0 || index >= peers.length - 1,
          icon: <Icon icon={ArrowDown01Icon} size={15} />,
          label: t(navigationMessages.moveDown),
          onSelect: () =>
            updateNavPreferences((current) =>
              movePrimaryNavItemByOffset(current, itemId, 1),
            ),
        },
      );
    }

    if (placement !== "primary") {
      actions.push({
        icon: <Icon icon={PinIcon} size={15} />,
        label: t(navigationMessages.moveToMain),
        onSelect: () =>
          updateNavPreferences((current) =>
            setPrimaryNavItemPlacement(current, itemId, "primary"),
          ),
        separatorBefore: actions.length > 0,
      });
    }
    if (placement !== "utility") {
      actions.push({
        icon: <Icon icon={ArrowDown01Icon} size={15} />,
        label: t(navigationMessages.moveToBottom),
        onSelect: () =>
          updateNavPreferences((current) =>
            setPrimaryNavItemPlacement(current, itemId, "utility"),
          ),
        separatorBefore: placement === "primary" && actions.length > 0,
      });
    }
    if (!def.lockedVisible && placement !== "hidden") {
      actions.push({
        icon: <Icon icon={ViewOffIcon} size={15} />,
        label: t(navigationMessages.hideInMore),
        onSelect: () =>
          updateNavPreferences((current) =>
            setPrimaryNavItemPlacement(current, itemId, "hidden"),
          ),
      });
    }
    actions.push({
      icon: <Icon icon={Settings01Icon} size={15} />,
      label: t(navigationMessages.customizeNavigation),
      onSelect: () => setCustomizerOpen(true),
      separatorBefore: true,
    });
    return actions;
  }, [
    contextMenu,
    navPreferences,
    navZones.hiddenItems,
    navZones.primaryItems,
    navZones.utilityItems,
    t,
    updateNavPreferences,
  ]);

  const renderRailItem = (
    id: PrimaryNavItemId,
    zone: Exclude<PrimaryNavPlacement, "hidden">,
    options: { temporary?: boolean } = {},
  ) => {
    const presentation = PRIMARY_NAV_PRESENTATION[id];
    const label = t(presentation.label);
    const dropPosition =
      !options.temporary &&
      dropTarget?.targetId === id &&
      dropTarget.zone === zone
        ? dropTarget.position
        : undefined;
    const isDragging = !options.temporary && draggingId === id;

    if (id === "action-center") {
      return (
        <RailActionCenterButton
          active={actionCenterOpen}
          dragging={isDragging}
          dropPosition={dropPosition}
          expanded={railExpanded}
          hasBackgroundTasks={runningTasks.length > 0}
          key={id}
          needsYouCount={actionCenterSummary.needsYouCount}
          onClick={toggleActionCenter}
          onContextMenu={(event) => handleItemContextMenu(event, id)}
          onDragEnd={clearRailDrag}
          onDragOver={(event) => handleItemDragOver(event, id, zone)}
          onDragStart={(event) => handleItemDragStart(event, id)}
          onDrop={(event) => handleItemDrop(event, id, zone)}
          ref={actionCenterButtonRef}
          runningCount={actionCenterSummary.runningCount}
        />
      );
    }

    const to = routeTargetFor(id) ?? `/t/${tenant.id}/rooms`;
    return (
      <RailLink
        active={activeRouteItemId === id}
        dragging={isDragging}
        dropPosition={dropPosition}
        draggable={!options.temporary}
        icon={<RoomRailGlyph icon={presentation.icon} />}
        itemId={id}
        key={options.temporary ? `temp:${id}` : id}
        label={label}
        onContextMenu={(event) => handleItemContextMenu(event, id)}
        onDragEnd={options.temporary ? undefined : clearRailDrag}
        onDragOver={
          options.temporary
            ? undefined
            : (event) => handleItemDragOver(event, id, zone)
        }
        onDragStart={
          options.temporary
            ? undefined
            : (event) => handleItemDragStart(event, id)
        }
        onDrop={
          options.temporary
            ? undefined
            : (event) => handleItemDrop(event, id, zone)
        }
        onNavigate={onCloseMobile}
        temporary={options.temporary}
        to={to}
      />
    );
  };

  const moreAriaLabel =
    actionCenterInMore &&
    actionCenterSummary.needsYouCount > 0 &&
    actionCenterSummary.runningCount > 0
      ? t(navigationMessages.moreNeedsYouAndRunning, {
          count: actionCenterSummary.needsYouCount,
          running: actionCenterSummary.runningCount,
        })
      : actionCenterInMore && actionCenterSummary.needsYouCount > 0
        ? t(navigationMessages.moreWithCount, {
            count: actionCenterSummary.needsYouCount,
          })
        : actionCenterInMore && actionCenterSummary.runningCount > 0
          ? t(navigationMessages.moreRunning, {
              count: actionCenterSummary.runningCount,
            })
          : t(navigationMessages.more);

  const moreBadgeText =
    actionCenterSummary.needsYouCount > 99
      ? "99+"
      : String(actionCenterSummary.needsYouCount);
  const morePassiveDotTone =
    runningTasks.length > 0 ? "bg-app-success" : "bg-app-info";

  const sidebarToggleCopy = useMemo(() => {
    switch (activeSidebarModule) {
      case "messages":
        return activeSidebarOpen
          ? {
              ariaLabel: t(roomListMessages.hideChatList),
              title: t(roomListMessages.hideChatListShortcut, {
                shortcut: chatListShortcut,
              }),
            }
          : {
              ariaLabel: t(navigationMessages.showChatList),
              title: t(navigationMessages.showChatListShortcut, {
                shortcut: chatListShortcut,
              }),
            };
      case "library":
        return activeSidebarOpen
          ? {
              ariaLabel: t(libraryMessages.hideLibrarySidebar),
              title: t(navigationMessages.hideSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            }
          : {
              ariaLabel: t(libraryMessages.showLibrarySidebar),
              title: t(navigationMessages.showSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            };
      case "wiki":
        return activeSidebarOpen
          ? {
              ariaLabel: t(libraryMessages.hideWikiSidebar),
              title: t(navigationMessages.hideSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            }
          : {
              ariaLabel: t(libraryMessages.showWikiSidebar),
              title: t(navigationMessages.showSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            };
      case "dashboard":
        return activeSidebarOpen
          ? {
              ariaLabel: t(workItemsViewMessages.hideDashboardSidebar),
              title: t(navigationMessages.hideSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            }
          : {
              ariaLabel: t(workItemsViewMessages.showDashboardSidebar),
              title: t(navigationMessages.showSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            };
      case "settings":
        return activeSidebarOpen
          ? {
              ariaLabel: t(navigationMessages.hideSettingsSidebar),
              title: t(navigationMessages.hideSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            }
          : {
              ariaLabel: t(navigationMessages.showSettingsSidebar),
              title: t(navigationMessages.showSidebarShortcut, {
                shortcut: chatListShortcut,
              }),
            };
      case null:
        return null;
    }
  }, [activeSidebarModule, activeSidebarOpen, chatListShortcut, t]);

  const unifiedSidebarToggle =
    showUnifiedSidebarToggle && sidebarToggleCopy ? (
      <button
        aria-expanded={activeSidebarOpen}
        aria-keyshortcuts="Control+\ Meta+\"
        aria-label={sidebarToggleCopy.ariaLabel}
        className={
          renderInWebTopBar
            ? `inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                activeSidebarOpen
                  ? "bg-muted/70 text-foreground hover:bg-app-hover"
                  : "text-app-muted hover:bg-app-hover hover:text-app-ink"
              }`
            : `chat-list-persistent-toggle hidden size-7 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex ${
                activeSidebarOpen
                  ? "bg-muted/70 text-foreground hover:bg-app-hover"
                  : "bg-transparent text-app-muted hover:bg-app-hover hover:text-app-ink"
              }`
        }
        data-sidebar-module={activeSidebarModule ?? undefined}
        data-testid={
          activeSidebarModule === "messages"
            ? "chat-list-toggle"
            : "secondary-sidebar-toggle"
        }
        data-unified-sidebar-toggle=""
        data-voice-close={activeSidebarOpen || undefined}
        onClick={handleToggleActiveSidebar}
        ref={chatListToggleRef}
        tabIndex={usesPortaledTopControls ? -1 : undefined}
        title={sidebarToggleCopy.title}
        type="button"
      >
        <SidebarLeftVisibilityIcon open={activeSidebarOpen} />
      </button>
    ) : null;

  const topBarSearchShortcut = searchShortcutLabel();
  const topBarSearchButton = renderInWebTopBar ? (
    <button
      aria-keyshortcuts="Control+k Meta+k"
      aria-label={t(navigationMessages.search)}
      className="ml-auto inline-flex h-7 shrink-0 items-center gap-2 rounded-md border border-border/75 bg-card/80 px-2.5 text-xs text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="topbar-search-button"
      onClick={() => {
        onOpenSearch?.();
        onCloseMobile();
      }}
      title={t(navigationMessages.searchShortcut, {
        shortcut: topBarSearchShortcut,
      })}
      type="button"
    >
      <Icon className="shrink-0 opacity-80" icon={Search01Icon} size={13} />
      <span>{t(navigationMessages.search)}</span>
      <kbd className="hidden rounded border border-border bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] leading-none text-app-muted sm:inline-flex">
        {topBarSearchShortcut}
      </kbd>
    </button>
  ) : (
    <>
      <span
        aria-hidden="true"
        className="mx-0.5 h-3.5 w-px shrink-0 bg-border/70"
      />
      <button
        aria-keyshortcuts="Control+k Meta+k"
        aria-label={t(navigationMessages.search)}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="topbar-search-button"
        onClick={() => {
          onOpenSearch?.();
          onCloseMobile();
        }}
        tabIndex={usesDesktopOverlayHost ? -1 : undefined}
        title={t(navigationMessages.searchShortcut, {
          shortcut: topBarSearchShortcut,
        })}
        type="button"
      >
        <Icon icon={Search01Icon} size={15} />
      </button>
    </>
  );

  const historyButtons = (
    <div
      className={
        renderInWebTopBar
          ? "inline-flex items-center gap-0.5"
          : "desktop-history-controls hidden items-center gap-0.5 md:flex"
      }
      data-has-sidebar-toggle={showUnifiedSidebarToggle ? "true" : undefined}
      data-testid="shell-history-controls"
    >
      <button
        aria-keyshortcuts="Meta+[ Control+["
        aria-label={t(navigationMessages.historyBack)}
        className={
          renderInWebTopBar
            ? "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
            : "inline-flex h-7 w-6 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
        }
        data-testid="nav-history-back"
        disabled={!navHistory.canGoBack}
        onClick={navHistory.goBack}
        ref={historyBackRef}
        tabIndex={usesPortaledTopControls ? -1 : undefined}
        title={t(navigationMessages.historyBackShortcut, {
          shortcut: backShortcut,
        })}
        type="button"
      >
        <Icon icon={ArrowLeft02Icon} size={15} />
      </button>
      <button
        aria-keyshortcuts="Meta+] Control+]"
        aria-label={t(navigationMessages.historyForward)}
        className={
          renderInWebTopBar
            ? "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
            : "inline-flex h-7 w-6 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
        }
        data-testid="nav-history-forward"
        disabled={!navHistory.canGoForward}
        onClick={navHistory.goForward}
        ref={historyForwardRef}
        tabIndex={usesPortaledTopControls ? -1 : undefined}
        title={t(navigationMessages.historyForwardShortcut, {
          shortcut: forwardShortcut,
        })}
        type="button"
      >
        <Icon icon={ArrowRight02Icon} size={15} />
      </button>
      {!renderInWebTopBar ? topBarSearchButton : null}
    </div>
  );

  const revealLabel =
    contextualTools.reveal?.scope === "messages"
      ? t(navigationMessages.revealCurrentMessages)
      : contextualTools.reveal?.scope === "library"
        ? t(navigationMessages.revealCurrentLibrary)
        : contextualTools.reveal?.scope === "wiki"
          ? t(navigationMessages.revealCurrentWiki)
          : t(navigationMessages.revealCurrent);

  const viewSwitchPresentation = contextualTools.viewSwitch
    ? contextualViewSwitchPresentation(contextualTools.viewSwitch.id, t)
    : null;
  const hasContextualTools = Boolean(
    contextualTools.reveal || viewSwitchPresentation,
  );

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
        // Library, Wiki, and Dashboard continue this rail with their own
        // secondary column, so the rail draws no seam of its own beside them.
        data-workspace-adjoined={
          workspaceVisible || wikiVisible || dashboardVisible || undefined
        }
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
          <div className="primary-navigation-items flex min-h-0 flex-1 flex-col">
            {mobilePrimaryOnly ? (
              <>
                <div className="primary-navigation-search-slot shrink-0 md:hidden">
                  <RailSearchButton
                    expanded={railExpanded}
                    onClick={() => {
                      onOpenSearch?.();
                      onCloseMobile();
                    }}
                  />
                </div>
                <div
                  aria-hidden="true"
                  className="primary-navigation-divider md:hidden"
                />
              </>
            ) : null}
            <div
              className="primary-navigation-main-zone flex min-h-0 flex-1 flex-col"
              data-rail-zone="primary"
              onDragOver={(event) => {
                if (!resolveDraggedItemId(event)) return;
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
              }}
              onDrop={(event) => {
                if (event.defaultPrevented) return;
                handleZoneContainerDrop(event, "primary");
              }}
            >
              <button
                aria-keyshortcuts="Control+`"
                aria-label={t(navigationMessages.terminal)}
                className="room-rail-link flex cursor-pointer select-none items-center text-app-muted"
                onClick={openTerminals}
                title={t(navigationMessages.terminalShortcut)}
                type="button"
              >
                <RoomRailGlyph icon={ComputerTerminal01Icon} />
                <span className="primary-navigation-label truncate">
                  {t(navigationMessages.terminal)}
                </span>
              </button>
              {navZones.primaryItems.map((id) => renderRailItem(id, "primary"))}
              {navZones.temporaryActiveItem
                ? renderRailItem(navZones.temporaryActiveItem, "primary", {
                    temporary: true,
                  })
                : null}
              <ActionMenu
                buttonClassName="room-rail-link relative flex cursor-pointer select-none items-center text-app-muted"
                items={moreMenuItems}
                label={moreAriaLabel}
                placement="right-start"
                trigger={
                  <>
                    <RoomRailGlyph icon={MoreHorizontalIcon} />
                    <span className="primary-navigation-label truncate">
                      {t(navigationMessages.more)}
                    </span>
                    {actionCenterInMore &&
                    actionCenterSummary.needsYouCount > 0 ? (
                      <span
                        aria-hidden="true"
                        className={
                          railExpanded
                            ? "ml-auto mr-2 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-medium text-(--app-unread-foreground) tabular-nums"
                            : "room-rail-badge pointer-events-none absolute top-0.5 right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-(--app-unread) px-1 text-2xs leading-none font-semibold text-(--app-unread-foreground) tabular-nums"
                        }
                        data-testid="more-urgent-badge"
                      >
                        {moreBadgeText}
                      </span>
                    ) : actionCenterInMore &&
                      actionCenterSummary.runningCount > 0 ? (
                      <span
                        aria-hidden="true"
                        className={
                          railExpanded
                            ? `ml-auto mr-2.5 size-2 shrink-0 rounded-full motion-safe:animate-pulse ${morePassiveDotTone}`
                            : `room-rail-badge pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full motion-safe:animate-pulse ${morePassiveDotTone}`
                        }
                        data-testid="more-running-dot"
                      />
                    ) : null}
                  </>
                }
              />
            </div>
            {hasContextualTools ? (
              <>
                <div
                  aria-hidden="true"
                  className="primary-navigation-divider"
                />
                <div
                  aria-label={t(navigationMessages.contextualTools)}
                  className="primary-navigation-contextual-zone shrink-0"
                  data-rail-zone="contextual"
                  data-testid="rail-contextual-tools"
                  role="group"
                >
                  {contextualTools.reveal ? (
                    <button
                      aria-label={revealLabel}
                      className="room-rail-link flex cursor-pointer select-none items-center text-app-muted"
                      data-testid="rail-reveal-current"
                      onClick={handleRevealCurrent}
                      title={revealLabel}
                      type="button"
                    >
                      <RoomRailGlyph icon={CrosshairIcon} />
                      <span className="primary-navigation-label truncate">
                        {revealLabel}
                      </span>
                    </button>
                  ) : null}
                  {contextualTools.viewSwitch && viewSwitchPresentation ? (
                    <button
                      aria-label={viewSwitchPresentation.label}
                      className="room-rail-link flex cursor-pointer select-none items-center text-app-muted"
                      data-testid="rail-contextual-view-switch"
                      onClick={() => {
                        onCloseMobile();
                        void navigate(contextualTools.viewSwitch!.to);
                      }}
                      title={viewSwitchPresentation.label}
                      type="button"
                    >
                      <RoomRailGlyph icon={viewSwitchPresentation.icon} />
                      <span className="primary-navigation-label truncate">
                        {viewSwitchPresentation.label}
                      </span>
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}
            {navZones.utilityItems.length > 0 || draggingId ? (
              <>
                <div
                  aria-hidden="true"
                  className="primary-navigation-divider"
                />
                <div
                  className="primary-navigation-utility-zone shrink-0"
                  data-drop-zone-active={utilityZoneDragOver || undefined}
                  data-rail-zone="utility"
                  onDragLeave={(event) => {
                    if (
                      !event.currentTarget.contains(
                        event.relatedTarget as Node | null,
                      )
                    ) {
                      setUtilityZoneDragOver(false);
                    }
                  }}
                  onDragOver={(event) => {
                    if (!resolveDraggedItemId(event)) return;
                    event.preventDefault();
                    if (event.dataTransfer)
                      event.dataTransfer.dropEffect = "move";
                    setUtilityZoneDragOver(true);
                  }}
                  onDrop={(event) => {
                    if (event.defaultPrevented) return;
                    handleZoneContainerDrop(event, "utility");
                  }}
                >
                  {navZones.utilityItems.map((id) =>
                    renderRailItem(id, "utility"),
                  )}
                </div>
              </>
            ) : null}
          </div>
          {contextMenu ? (
            <ActionMenu
              anchorPoint={contextMenu.point}
              buttonClassName="sr-only"
              items={contextMenuItems}
              label={t(navigationMessages.itemActions, {
                name: t(PRIMARY_NAV_PRESENTATION[contextMenu.itemId].label),
              })}
              onOpenChange={(open) => {
                if (!open) setContextMenu(null);
              }}
              open
              placement="right-start"
              trigger={null}
            />
          ) : null}
          {terminalOpen ? (
            <Suspense fallback={null}>
              <ProjectTerminalDialog
                accountId={accountId}
                key={JSON.stringify([accountId, tenant.id, roomId])}
                tenantId={tenant.id}
                roomId={roomId}
                onClose={() => setTerminalOpen(false)}
              />
            </Suspense>
          ) : null}
          {customizerOpen ? (
            <Suspense fallback={null}>
              <PrimaryNavCustomizerDialog
                onChange={updateNavPreferences}
                onClose={() => setCustomizerOpen(false)}
                onReset={resetNavPreferences}
                preferences={navPreferences}
              />
            </Suspense>
          ) : null}
          {actionCenterOpen ? (
            <Suspense fallback={null}>
              <ActionCenterDrawer
                accountId={accountId}
                currentActorId={actorId}
                failedRoomIds={failedRoomIds}
                failedRoomsByRoomId={failedRoomsByRoomId}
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
            {typeof accountMenu === "function"
              ? accountMenu({ expanded: railExpanded })
              : accountMenu}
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
                inert={inert}
                needsYouCount={sidebarNeedsYouCount}
                onCloseMobile={onCloseMobile}
                onCreateRoom={onCreateRoom}
                onOpenActionCenter={openActionCenter}
                onOpenJump={onOpenJump}
                onOpenSearch={onOpenSearch}
                rooms={rooms}
                failedRoomIds={failedRoomIds}
                failedRoomsByRoomId={failedRoomsByRoomId}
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
            trailing overlay / web topbar) so no subsequent drag region can
            swallow hits on Desktop and Web stays aligned to one topbar. */}
        {renderInWebTopBar && webTopBarHost ? (
          createPortal(
            <>
              {unifiedSidebarToggle}
              {unifiedSidebarToggle ? (
                <span
                  aria-hidden="true"
                  className="h-3.5 w-px shrink-0 bg-border/80"
                />
              ) : null}
              {historyButtons}
              {topBarSearchButton}
            </>,
            webTopBarHost,
          )
        ) : desktopShell && chatListToggleHost ? (
          createPortal(
            <>
              {unifiedSidebarToggle}
              {historyButtons}
            </>,
            chatListToggleHost,
          )
        ) : desktopShell ? (
          <>
            {unifiedSidebarToggle}
            {historyButtons}
          </>
        ) : unifiedSidebarToggle ? (
          chatListToggleHost ? (
            createPortal(unifiedSidebarToggle, chatListToggleHost)
          ) : (
            unifiedSidebarToggle
          )
        ) : null}
      </aside>
    </NavigationDrawer>
  );
}

function contextualViewSwitchPresentation(
  id: ContextualViewSwitchId,
  t: ReturnType<typeof useT>,
): { readonly icon: IconSvgElement; readonly label: string } {
  switch (id) {
    case "task-board":
      return { icon: KanbanIcon, label: t(navigationMessages.openTaskBoard) };
    case "dashboard-list":
      return {
        icon: ListViewIcon,
        label: t(navigationMessages.switchToListView),
      };
    case "dashboard-board":
      return {
        icon: KanbanIcon,
        label: t(navigationMessages.switchToBoardView),
      };
    case "wiki-graph":
      return {
        icon: ChartRelationshipIcon,
        label: t(navigationMessages.openKnowledgeGraph),
      };
    case "wiki-pages":
      return {
        icon: BookOpen01Icon,
        label: t(navigationMessages.openWikiPages),
      };
    case "library-overview":
      return {
        icon: LibrariesIcon,
        label: t(navigationMessages.openLibraryOverview),
      };
  }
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
  draggable = false,
  dragging = false,
  dropPosition,
  icon,
  itemId,
  label,
  onContextMenu,
  onDragEnd,
  onDragOver,
  onDragStart,
  onDrop,
  onNavigate,
  temporary = false,
  to,
}: {
  active: boolean;
  draggable?: boolean;
  dragging?: boolean;
  dropPosition?: "before" | "after";
  icon: ReactNode;
  itemId: PrimaryNavItemId;
  label: string;
  onContextMenu?: (event: MouseEvent<HTMLAnchorElement>) => void;
  onDragEnd?: () => void;
  onDragOver?: (event: DragEvent<HTMLAnchorElement>) => void;
  onDragStart?: (event: DragEvent<HTMLAnchorElement>) => void;
  onDrop?: (event: DragEvent<HTMLAnchorElement>) => void;
  onNavigate: () => void;
  temporary?: boolean;
  to: string;
}) {
  return (
    <Link
      aria-current={active ? "page" : undefined}
      aria-label={label}
      className={`room-rail-link flex select-none items-center ${
        active ? "text-app-ink" : "text-app-muted"
      } ${dragging ? "opacity-50" : ""}`}
      data-drop-position={dropPosition}
      data-rail-item={itemId}
      data-temporary-active={temporary || undefined}
      draggable={draggable}
      onClick={onNavigate}
      onContextMenu={onContextMenu}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragStart={onDragStart}
      onDrop={onDrop}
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
  dragging = false,
  dropPosition,
  expanded,
  hasBackgroundTasks,
  needsYouCount,
  onClick,
  onContextMenu,
  onDragEnd,
  onDragOver,
  onDragStart,
  onDrop,
  ref,
  runningCount,
}: {
  active: boolean;
  dragging?: boolean;
  dropPosition?: "before" | "after";
  expanded: boolean;
  hasBackgroundTasks: boolean;
  needsYouCount: number;
  onClick: () => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
  onDragEnd?: () => void;
  onDragOver?: (event: DragEvent<HTMLButtonElement>) => void;
  onDragStart?: (event: DragEvent<HTMLButtonElement>) => void;
  onDrop?: (event: DragEvent<HTMLButtonElement>) => void;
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
      } ${dragging ? "opacity-50" : ""}`}
      data-drop-position={dropPosition}
      data-rail-item="action-center"
      draggable
      onClick={onClick}
      onContextMenu={onContextMenu}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragStart={onDragStart}
      onDrop={onDrop}
      ref={ref}
      title={ariaLabel}
      type="button"
    >
      <RoomRailGlyph icon={PRIMARY_NAV_PRESENTATION["action-center"].icon} />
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
