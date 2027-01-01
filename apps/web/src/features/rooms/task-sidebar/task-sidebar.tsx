import { useInfiniteQuery } from "@tanstack/react-query";
import { Message01Icon } from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { usePrefersReducedMotion } from "../use-prefers-reduced-motion";

import { desktopPlatform } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import {
  markdownDirtyGuardRegistry,
  PanelTabGuardProvider,
  useDirtySidebarTabIds,
} from "@/features/library/markdown-preview-editor-lingerx/dirty-guard-registry";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { roomMessagesInfiniteQueryOptions } from "../room-queries";
import { Icon } from "@/components/ui/icon";
import type {
  TeamHubActor,
  TeamHubActorRef,
  TeamHubDocument,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";

import {
  AgentActivityLog,
  AgentInfoPanelTab,
} from "./adapters/agent-info-panel-tab";
import { AgentLiveActivityPanelTab } from "./adapters/agent-live-activity-panel-tab";
import { FileLibraryPanelTab } from "./adapters/file-library-panel-tab";
import { MessageActivitiesPanelTab } from "./adapters/message-activities-panel-tab";
import { ThreadPanelTab } from "./adapters/thread-panel-tab";
import { PanelEmptyState } from "./panel-empty-state";
import { PanelResizeHandle } from "./panel-resize-handle";
import { RoomSettingsPanel } from "../room-settings-panel";
import { RoomInfoPanel } from "./room-info-panel";
import type { PanelTask } from "./panel-task";
import { panelTabText } from "./panel-tab-label";
import { PanelTabStrip, type PanelCreateChoice } from "./panel-tab-strip";
import type { PanelAgentInfoSubTab } from "./panel-tab-types";
import { isPanelCollectionTab, type PanelTab } from "./panel-tab-types";
import { clampPanelSidebarWidth, readPanelSidebarWidth } from "./panel-width";
import { selectMountedTaskTabs } from "./task-keep-alive";
import type { TaskAnchorResolution } from "./task-tab-types";
import { UrlPreviewPanel } from "./url-preview-panel";
import { PanelLoading } from "./panel-loading";
import { routinesMessages } from "./routines.messages";
import { sidePanelMessages as m } from "./side-panel.messages";

// Opening Agent info or tasks should not load the document editor.
const TaskActivitiesPanelTab = lazy(() =>
  import("./adapters/task-activities-panel-tab").then((module) => ({
    default: module.TaskActivitiesPanelTab,
  })),
);

const ConnectedFilePanelTab = lazy(async () => ({
  default: (await import("./adapters/file-panel-tab")).ConnectedFilePanelTab,
}));

const KEEP_ALIVE_WINDOW = 3;
const CollaborationPanel = lazy(() =>
  import("./collaboration-panel").then((module) => ({
    default: module.CollaborationPanel,
  })),
);
const RemindersPanel = lazy(() =>
  import("./reminders-panel").then((module) => ({
    default: module.RemindersPanel,
  })),
);
const HerdrCoreRoomPanel = lazy(() =>
  import("@/features/herdr-core/herdr-core-room-panel").then((module) => ({
    default: module.HerdrCoreRoomPanel,
  })),
);
const AgentTaskSidebarPanel = lazy(() =>
  import("./agent-task-sidebar/agent-task-sidebar-panel").then((module) => ({
    default: module.AgentTaskSidebarPanel,
  })),
);
const LivePanelsSidebarTab = lazy(() =>
  import("@/features/pinned-widgets/live-panels-sidebar-tab").then(
    (module) => ({
      default: module.LivePanelsSidebarTab,
    }),
  ),
);
/** Matches the panel reveal/collapse duration declared in globals.css. */
const PANEL_COLLAPSE_MS = 200;
const EMPTY_TASK_RESOLUTIONS: Readonly<Record<string, TaskAnchorResolution>> =
  {};
const EMPTY_ROOM_MESSAGES: readonly TeamHubMessage[] = [];

function resolvePanelAgentActor(
  actors: readonly TeamHubActor[],
  actorId?: string,
  directPeer?: TeamHubActorRef,
) {
  return (
    actors.find(
      (candidate) => candidate.id === actorId && candidate.kind === "agent",
    ) ??
    (directPeer?.kind === "agent"
      ? actors.find(
          (candidate) =>
            candidate.id === directPeer.id && candidate.kind === "agent",
        )
      : undefined)
  );
}

function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.isContentEditable ||
    Boolean(target.closest("[contenteditable=''], [contenteditable='true']"))
  ) {
    return true;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function shouldDeferEscape(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return true;
  }
  if (
    isEditableTarget(event.target) ||
    isEditableTarget(document.activeElement)
  ) {
    return true;
  }
  if (
    document.querySelector(
      "dialog[open], [role='dialog']:not(dialog), [role='alertdialog']:not(dialog)",
    )
  ) {
    return true;
  }
  return (
    event.target instanceof Element &&
    Boolean(
      event.target.closest(
        "dialog[open], [role='dialog'], [role='alertdialog']",
      ),
    )
  );
}

type AgentActivityChange = (
  actorId: string,
  next?: {
    activityRoomId?: string;
    messageId?: string;
    preserveAnchor?: boolean;
    runId?: string;
    runStatusId?: string;
  },
) => void;

interface TaskSidebarProps {
  initiallyOpen?: boolean;
  accountId: string;
  activeTabId: string | null;
  actors: TeamHubActor[];
  /** Hidden engineering tabs (e.g. live Herdr terminal) kept alive across hot-switches. */
  backgroundTabs?: PanelTab[];
  directPeer?: TeamHubActorRef;
  isDirectRoom?: boolean;
  documents: TeamHubDocument[];
  currentActorId?: string;
  lastActivatedAt: Record<string, number>;
  mentionOptions: TeamHubActorRef[];
  onActiveChange: (tabId: string, reason?: "close") => void;
  onAgentInfoActivityChange?: AgentActivityChange;
  onAgentActivityChange?: AgentActivityChange;
  onCloseTab: (tabId: string) => void;
  onUpdateTabTitle?: (tabId: string, title: string) => void;
  onReorderTab?: (tabId: string, targetId: string) => void;
  onCollapse: () => void;
  onCreate: (choice: PanelCreateChoice) => void;
  onExitAnimationEnd?: () => void;
  onOpenDocument?: (document: TeamHubDocument) => void;
  onOpenAgentSettings?: (actorId: string, tab?: PanelAgentInfoSubTab) => void;
  onOpenProfile?: (actorId: string) => void;
  onOpenRoomSettings?: () => void;
  onReady?: () => void;
  onRestoreClosed?: () => void;
  onRetryResolution?: () => void;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  open?: boolean;
  roomArchived?: boolean;
  roomId: string;
  roomMembers: TeamHubActorRef[];
  roomMessages?: readonly TeamHubMessage[];
  roomName: string;
  tabs: PanelTab[];
  taskResolutions?: Record<string, TaskAnchorResolution>;
  tasksByMessageId: Record<string, PanelTask>;
  tenantId: string;
}

export function TaskSidebar({
  initiallyOpen = false,
  accountId,
  activeTabId,
  actors,
  backgroundTabs = [],
  directPeer,
  isDirectRoom = Boolean(directPeer),
  documents,
  currentActorId,
  lastActivatedAt,
  mentionOptions,
  onActiveChange,
  onAgentInfoActivityChange = () => undefined,
  onAgentActivityChange = () => undefined,
  onCloseTab,
  onUpdateTabTitle,
  onReorderTab,
  onCollapse,
  onCreate,
  onExitAnimationEnd,
  onOpenDocument,
  onOpenAgentSettings,
  onOpenProfile,
  onOpenRoomSettings,
  onReady,
  onRestoreClosed,
  onRetryResolution,
  onSelectMessage,
  open = true,
  roomArchived = false,
  roomId,
  roomMembers,
  roomMessages = EMPTY_ROOM_MESSAGES,
  roomName,
  tabs,
  taskResolutions = EMPTY_TASK_RESOLUTIONS,
  tasksByMessageId,
  tenantId,
}: TaskSidebarProps) {
  const [preferredWidth, setPreferredWidth] = useState(() =>
    readPanelSidebarWidth(accountId),
  );
  const [dragging, setDragging] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const focusActiveTabRef = useRef(false);
  const activeTabIdRef = useRef(activeTabId);
  const sidebarWidth = clampPanelSidebarWidth(preferredWidth);
  const t = useT();
  const reduceMotion = usePrefersReducedMotion();
  const openTabIds = tabs.map((tab) => tab.id);
  const tabsById = Object.fromEntries(tabs.map((tab) => [tab.id, tab]));
  const activeTab = activeTabId ? tabsById[activeTabId] : undefined;
  const launcherOpen = tabs.length === 0;
  // macOS Electron exposes a writable selection value on inactive tabs.
  // Keep the button roles stable as views open and close.
  const asButtons = desktopPlatform() === "darwin";
  const [parkedTerminal, setParkedTerminal] = useState<PanelTab>();
  if (activeTab?.kind === "terminals" && open && !parkedTerminal) {
    setParkedTerminal(activeTab);
  }
  const hiddenBackgroundTerminals = backgroundTabs.filter(
    (tab) => tab.kind === "terminals" && !tabsById[tab.id],
  );
  const renderedTabs = [
    ...tabs,
    ...hiddenBackgroundTerminals,
    ...(parkedTerminal &&
    !tabsById[parkedTerminal.id] &&
    !hiddenBackgroundTerminals.some((tab) => tab.id === parkedTerminal.id)
      ? [parkedTerminal]
      : []),
  ];
  const dirtyTabIds = useDirtySidebarTabIds();
  const hasDirtySidebarTab = openTabIds.some((id) => dirtyTabIds.has(id));
  // Collapse around a mounted terminal or dirty editor without losing state.
  const exitAnimationEndRef = useRef(onExitAnimationEnd);
  useLayoutEffect(() => {
    exitAnimationEndRef.current =
      parkedTerminal || hasDirtySidebarTab ? undefined : onExitAnimationEnd;
  }, [hasDirtySidebarTab, onExitAnimationEnd, parkedTerminal]);
  const mountedIds = selectMountedTaskTabs({
    activeTabId,
    lastActivatedAt,
    openTabIds,
    pinnedTabIds: dirtyTabIds,
    windowSize: KEEP_ALIVE_WINDOW,
  });
  const mountedIdSet = new Set(mountedIds);
  const activateTabEvent = useEffectEvent((tabId: string) => {
    if (tabsById[tabId] && tabId !== activeTabIdRef.current) {
      onActiveChange(tabId);
    }
  });

  useEffect(() => {
    return markdownDirtyGuardRegistry.registerTabActivator((tabId) => {
      activateTabEvent(tabId);
    });
  }, []);

  useLayoutEffect(() => {
    activeTabIdRef.current = activeTabId;
    if (!launcherOpen && activeTabId && focusActiveTabRef.current) {
      focusActiveTabRef.current = false;
      document.getElementById(`panel-tab-${activeTabId}`)?.focus();
    }
  }, [activeTabId, launcherOpen]);

  useLayoutEffect(() => {
    if (open) onReady?.();
  }, [onReady, open]);

  function performCloseTab(tabId: string) {
    const closing = tabsById[tabId];
    if (closing?.kind === "terminals") setParkedTerminal(undefined);
    const sourceActivities =
      closing?.kind === "thread" && closing.anchorMessageId
        ? tabs.filter(
            (tab) =>
              tab.anchorMessageId === closing.anchorMessageId &&
              Boolean(tab.activityRunId || tab.activityRunStatusId),
          )
        : [];
    for (const activity of sourceActivities) {
      // A live Thread Activity observes its source conversation's Run Statuses.
      // Exit Activity together with that source instead of leaving a frozen view.
      if (activity.kind === "agentInfo" && activity.actorId) {
        onAgentInfoActivityChange(activity.actorId);
      } else {
        onCloseTab(activity.id);
      }
    }
    if (openTabIds.length > 1 && tabId === activeTabId) {
      const index = openTabIds.indexOf(tabId);
      const neighbor = openTabIds[index + 1] ?? openTabIds[index - 1];
      if (neighbor) {
        focusActiveTabRef.current = true;
        onActiveChange(neighbor, "close");
      }
    }
    onCloseTab(tabId);
    // Closing the last tab closes the panel instead of leaving the empty
    // Conversation details behind.
    if (
      openTabIds.length ===
      1 + sourceActivities.filter((tab) => tab.kind !== "agentInfo").length
    )
      collapseSidebar();
  }

  function closeTab(tabId: string) {
    markdownDirtyGuardRegistry.requestLeaveForTabs([tabId], () => {
      performCloseTab(tabId);
    });
  }

  function performCloseOtherTabs(keepTabId: string) {
    const keepTab = tabsById[keepTabId];
    const others = tabs.filter((tab) => tab.id !== keepTabId);
    if (!keepTab || others.length === 0) return;
    if (
      keepTab.kind === "agentInfo" &&
      keepTab.actorId &&
      keepTab.anchorMessageId &&
      (keepTab.activityRunId || keepTab.activityRunStatusId) &&
      others.some(
        (other) =>
          other.kind === "thread" &&
          other.anchorMessageId === keepTab.anchorMessageId,
      )
    ) {
      onAgentInfoActivityChange(keepTab.actorId);
    }
    if (keepTabId !== activeTabId) {
      focusActiveTabRef.current = true;
      onActiveChange(keepTabId);
    }
    for (const other of others) {
      if (other.kind === "terminals") setParkedTerminal(undefined);
      onCloseTab(other.id);
    }
  }

  function closeOtherTabs(keepTabId: string) {
    const others = tabs.filter((tab) => tab.id !== keepTabId);
    if (!tabsById[keepTabId] || others.length === 0) return;
    markdownDirtyGuardRegistry.requestLeaveForTabs(
      others.map((other) => other.id),
      () => {
        performCloseOtherTabs(keepTabId);
      },
    );
  }

  function collapseSidebar() {
    onCollapse();
  }

  usePanelKeyboardShortcuts({
    activeTabId,
    closeActiveTab: closeTab,
    onActiveChange,
    onCollapse: () => {
      if (maximized) setMaximized(false);
      else collapseSidebar();
    },
    onRestoreClosed,
    open,
    openTabIds,
  });

  const activeAnchorId = activeTab?.anchorMessageId;
  const activeResolution =
    activeAnchorId != null ? taskResolutions[activeAnchorId] : undefined;

  // Paint one parked frame before revealing. A freshly inserted element does not
  // transition on its first style resolution, so without that frame the panel
  // would appear already open and only animate once something re-rendered it.
  const [expanded, setExpanded] = useState(open && initiallyOpen);
  useLayoutEffect(() => {
    if (!open) {
      setExpanded(false);
      return;
    }
    if (reduceMotion) {
      setExpanded(true);
      return;
    }
    const frame = requestAnimationFrame(() => setExpanded(true));
    return () => cancelAnimationFrame(frame);
  }, [open, reduceMotion]);

  useEffect(() => {
    if (open) return;
    // transitionend carries the collapse; the timer covers hidden or
    // transition-free environments where it never fires.
    const timer = setTimeout(
      () => exitAnimationEndRef.current?.(),
      reduceMotion ? 0 : PANEL_COLLAPSE_MS + 80,
    );
    return () => clearTimeout(timer);
  }, [open, reduceMotion]);

  // Agent and Room panels read as one profile surface, not a framed card.
  const profileTab =
    activeTab?.kind === "agentInfo" ||
    activeTab?.kind === "agentTasks" ||
    activeTab?.kind === "roomSettings";
  return (
    <aside
      aria-busy={activeResolution === "loading" || undefined}
      aria-label={t(m.panelSidebar)}
      className={`panel-sidebar relative h-full min-h-0 shrink-0 ${profileTab ? "bg-card" : "bg-sidebar"}`}
      data-dragging={dragging || undefined}
      data-open={expanded ? "true" : "false"}
      data-voice-area="sidebar"
      data-voice-closable={expanded || undefined}
      data-maximized={open && maximized ? true : undefined}
      inert={!open || undefined}
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.propertyName !== "margin-right" || open) return;
        exitAnimationEndRef.current?.();
      }}
      ref={sidebarRef}
      style={
        {
          "--panel-sidebar-width": `${sidebarWidth}px`,
        } as CSSProperties
      }
    >
      {!maximized ? (
        <PanelResizeHandle
          accountId={accountId}
          onDraggingChange={setDragging}
          onWidthChange={setPreferredWidth}
          width={preferredWidth}
        />
      ) : null}
      <div
        className={`panel-sidebar-body flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden pb-1 ${profileTab ? "pr-1" : "px-1"}`}
      >
        <PanelTabStrip
          asButtons={asButtons}
          includeAgentInfo={directPeer?.kind === "agent"}
          isDirectRoom={isDirectRoom}
          activeTabId={activeTabId}
          launcherOpen={launcherOpen}
          maximized={maximized}
          onActivate={(tabId) => {
            onActiveChange(tabId);
          }}
          onClose={closeTab}
          onCloseOthers={closeOtherTabs}
          onReorder={onReorderTab}
          onCollapse={collapseSidebar}
          onCreate={(choice) => {
            const requestedActiveTabId = activeTabId;
            focusActiveTabRef.current = true;
            onCreate(choice);
            requestAnimationFrame(() => {
              if (
                requestedActiveTabId &&
                activeTabIdRef.current === requestedActiveTabId
              ) {
                focusActiveTabRef.current = false;
                document
                  .getElementById(`panel-tab-${requestedActiveTabId}`)
                  ?.focus();
              }
            });
          }}
          onToggleMaximize={() => setMaximized((value) => !value)}
          tabs={tabs}
        />

        <div
          className={`panel-content-surface relative flex min-h-0 flex-1 flex-col overflow-hidden bg-card ${profileTab ? "" : "rounded-lg rounded-br-2xl shadow-outline"}`}
          data-testid="panel-content-surface"
        >
          {launcherOpen ? (
            <PanelEmptyState
              agent={
                directPeer?.kind === "agent"
                  ? (resolvePanelAgentActor(
                      actors,
                      directPeer.id,
                      directPeer,
                    ) ?? directPeer)
                  : undefined
              }
              documentCount={documents.length}
              isDirectRoom={isDirectRoom}
              onOpenAgentInfo={() => {
                if (directPeer?.kind !== "agent") return;
                focusActiveTabRef.current = true;
                onAgentInfoActivityChange(directPeer.id);
              }}
              onCreate={(choice) => {
                focusActiveTabRef.current = true;
                onCreate(choice);
              }}
            />
          ) : null}
          {renderedTabs.map((tab) => {
            const tabId = tab.id;
            const hidden = tabId !== activeTabId;
            return (
              <div
                // Voice commands read the referenced button's text, which can be a single icon mark.
                aria-label={asButtons ? panelTabText(tab, t).label : undefined}
                aria-labelledby={`panel-tab-${tabId}`}
                className={hidden ? "hidden" : "flex h-full min-h-0 flex-col"}
                hidden={hidden || undefined}
                id={`panel-view-${tabId}`}
                inert={hidden || undefined}
                key={tabId}
                role={asButtons ? "region" : "tabpanel"}
              >
                {(
                  tab.kind === "terminals"
                    ? Boolean(parkedTerminal)
                    : mountedIdSet.has(tabId)
                ) ? (
                  <PanelTabGuardProvider value={tabId}>
                    <MountedPanelTab
                      accountId={accountId}
                      sidebarOpen={open || tab.kind === "terminals"}
                      terminalVisible={open && !hidden && !launcherOpen}
                      activeTabId={
                        tab.kind === "terminals" ? tabId : activeTabId
                      }
                      activityRoomId={
                        open &&
                        (activeTab?.activityRunId ||
                          activeTab?.activityRunStatusId)
                          ? activeTab.activityRoomId
                          : undefined
                      }
                      actors={actors}
                      directPeer={directPeer}
                      documents={documents}
                      currentActorId={currentActorId}
                      mentionOptions={mentionOptions}
                      onAgentInfoActivityChange={onAgentInfoActivityChange}
                      onAgentActivityChange={onAgentActivityChange}
                      roomMembers={roomMembers}
                      roomMessages={roomMessages}
                      onOpenDocument={onOpenDocument}
                      onOpenAgentSettings={onOpenAgentSettings}
                      onOpenProfile={onOpenProfile}
                      onOpenRoomSettings={onOpenRoomSettings}
                      onOpenRoutines={() => {
                        focusActiveTabRef.current = true;
                        onCreate("routines");
                      }}
                      onRetryResolution={onRetryResolution}
                      onSelectMessage={onSelectMessage}
                      onUpdateTabTitle={onUpdateTabTitle}
                      roomArchived={roomArchived}
                      roomId={roomId}
                      roomName={roomName}
                      tab={tab}
                      tabId={tabId}
                      taskResolutions={taskResolutions}
                      tasksByMessageId={tasksByMessageId}
                      tenantId={tenantId}
                    />
                  </PanelTabGuardProvider>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}

function usePanelKeyboardShortcuts({
  activeTabId,
  closeActiveTab,
  onActiveChange,
  onCollapse,
  onRestoreClosed,
  open,
  openTabIds,
}: {
  activeTabId: string | null;
  closeActiveTab: (tabId: string) => void;
  onActiveChange: (tabId: string) => void;
  onCollapse: () => void;
  onRestoreClosed?: () => void;
  open: boolean;
  openTabIds: string[];
}) {
  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key.toLowerCase() === "k") return;

    if (event.key === "Escape") {
      if (!open || shouldDeferEscape(event)) return;
      event.preventDefault();
      if (activeTabId) closeActiveTab(activeTabId);
      else onCollapse();
      return;
    }

    if (meta && event.shiftKey && event.key.toLowerCase() === "t") {
      event.preventDefault();
      onRestoreClosed?.();
      return;
    }

    if (
      !meta ||
      !event.altKey ||
      (event.key !== "ArrowLeft" && event.key !== "ArrowRight") ||
      isEditableTarget(event.target) ||
      !activeTabId
    ) {
      return;
    }
    const index = openTabIds.indexOf(activeTabId);
    if (index < 0) return;
    const nextIndex =
      event.key === "ArrowRight"
        ? (index + 1) % openTabIds.length
        : (index - 1 + openTabIds.length) % openTabIds.length;
    const nextId = openTabIds[nextIndex];
    if (nextId && nextId !== activeTabId) {
      event.preventDefault();
      onActiveChange(nextId);
    }
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
}

interface MountedPanelTabProps {
  sidebarOpen: boolean;
  terminalVisible: boolean;
  activityRoomId?: string;
  accountId: string;
  activeTabId: string | null;
  actors: TeamHubActor[];
  /** Hidden engineering tabs (e.g. live Herdr terminal) kept alive across hot-switches. */
  backgroundTabs?: PanelTab[];
  directPeer?: TeamHubActorRef;
  documents: TeamHubDocument[];
  currentActorId?: string;
  mentionOptions: TeamHubActorRef[];
  onAgentInfoActivityChange: AgentActivityChange;
  onAgentActivityChange: AgentActivityChange;
  onOpenDocument?: (document: TeamHubDocument) => void;
  onOpenAgentSettings?: (actorId: string, tab?: PanelAgentInfoSubTab) => void;
  onOpenProfile?: (actorId: string) => void;
  onOpenRoomSettings?: () => void;
  onOpenRoutines?: () => void;
  onRetryResolution?: () => void;
  onSelectMessage?: TaskSidebarProps["onSelectMessage"];
  onUpdateTabTitle?: (tabId: string, title: string) => void;
  roomArchived?: boolean;
  roomId: string;
  roomMembers: TeamHubActorRef[];
  roomMessages: readonly TeamHubMessage[];
  roomName: string;
  tab: PanelTab | undefined;
  tabId: string;
  taskResolutions: Record<string, TaskAnchorResolution>;
  tasksByMessageId: Record<string, PanelTask>;
  tenantId: string;
}

function MountedPanelTab({
  sidebarOpen,
  terminalVisible,
  activityRoomId,
  accountId,
  activeTabId,
  actors,
  directPeer,
  documents,
  currentActorId,
  mentionOptions,
  onAgentInfoActivityChange,
  onAgentActivityChange,
  onOpenDocument,
  onOpenAgentSettings,
  onOpenProfile,
  onOpenRoomSettings,
  onOpenRoutines,
  onRetryResolution,
  onSelectMessage,
  onUpdateTabTitle,
  roomArchived = false,
  roomId,
  roomMembers,
  roomMessages,
  roomName,
  tab,
  tabId,
  taskResolutions,
  tasksByMessageId,
  tenantId,
}: MountedPanelTabProps) {
  const t = useT();
  if (!tab) return null;
  const hidden = tabId !== activeTabId;

  if (tab.kind === "taskActivity" && tab.taskId) {
    return (
      <Suspense fallback={<PanelLoading label={t(m.loadingTask)} />}>
        <TaskActivitiesPanelTab
          hidden={hidden || !sidebarOpen}
          onSelectMessage={onSelectMessage}
          taskId={tab.taskId}
          tenantId={tenantId}
        />
      </Suspense>
    );
  }

  if (tab.kind === "agentActivity") {
    const actor = resolvePanelAgentActor(actors, tab.actorId, directPeer);
    return (
      <AgentActivityTab
        actorId={tab.actorId ?? actor?.id ?? ""}
        actorName={actor ? actorDisplayName(actor, t) : t(m.agentFallbackName)}
        currentActorId={currentActorId}
        hidden={hidden || !sidebarOpen}
        onChange={onAgentActivityChange}
        onSelectMessage={onSelectMessage}
        roomId={roomId}
        roomMessages={roomMessages}
        tab={tab}
        tenantId={tenantId}
      />
    );
  }

  if (tab.kind === "agentTasks") {
    const actor = resolvePanelAgentActor(actors, tab.actorId, directPeer);
    return (
      <Suspense fallback={<PanelLoading label={t(m.loadingAgentTasks)} />}>
        <AgentTaskSidebarPanel
          agentActor={actor}
          currentActorId={currentActorId}
          hidden={hidden || !sidebarOpen}
          isDirectRoom={Boolean(directPeer)}
          mentionOptions={mentionOptions}
          onOpenAgentSettings={
            actor && onOpenAgentSettings
              ? (destination) => onOpenAgentSettings(actor.id, destination)
              : undefined
          }
          onOpenRoomSettings={onOpenRoomSettings}
          roomArchived={roomArchived}
          roomId={roomId}
          roomMembers={roomMembers}
          roomName={roomName}
          tenantId={tenantId}
        />
      </Suspense>
    );
  }

  if (tab.kind === "agentInfo") {
    const actor = resolvePanelAgentActor(actors, tab.actorId, directPeer);
    const activityActorId = tab.actorId ?? actor?.id ?? "";
    const actorName = actor
      ? actorDisplayName(actor, t)
      : t(m.agentFallbackName);
    const nestedActivityMessage = tab.anchorMessageId
      ? roomMessages.find((message) => message.id === tab.anchorMessageId)
      : undefined;
    const activityOpen = Boolean(
      tab.activityRunId || tab.activityRunStatusId || nestedActivityMessage,
    );
    return (
      <>
        <AgentInfoPanelTab
          actor={actor}
          hidden={hidden || activityOpen}
          initialTab={tab.agentInfoTab}
          initialTabRequestId={tab.agentInfoTabRequestId}
          roomId={roomId}
          tenantId={tenantId}
        />
        {activityOpen && (tab.activityRunId || tab.activityRunStatusId) ? (
          <AgentLiveActivityPanelTab
            activationKey={tab.lastActivatedAt}
            actorId={activityActorId}
            actorName={actorName}
            currentActorId={currentActorId}
            runStatusId={tab.activityRunStatusId}
            runId={tab.activityRunId}
            hidden={hidden || !sidebarOpen}
            messages={roomMessages}
            messagesRoomId={roomId}
            onBack={() => onAgentInfoActivityChange(activityActorId)}
            onFollowLiveRun={(run) =>
              onAgentInfoActivityChange(activityActorId, {
                ...run,
                preserveAnchor: true,
              })
            }
            onSelectMessage={onSelectMessage}
            roomId={tab.activityRoomId ?? roomId}
            tenantId={tenantId}
          />
        ) : activityOpen && nestedActivityMessage ? (
          <MessageActivitiesPanelTab
            activationKey={tab.lastActivatedAt}
            hidden={hidden}
            message={nestedActivityMessage}
            onBack={() => onAgentInfoActivityChange(activityActorId)}
            onSelectMessage={onSelectMessage}
            roomId={roomId}
            tenantId={tenantId}
          />
        ) : null}
      </>
    );
  }

  if (isPanelCollectionTab(tab)) {
    if (tab.kind === "collaboration") {
      return (
        <Suspense fallback={<PanelLoading label={t(m.loadingCollaboration)} />}>
          <CollaborationPanel
            actors={roomMembers}
            hidden={hidden || !sidebarOpen}
            onOpenProfile={onOpenProfile}
            onOpenRoomSettings={onOpenRoomSettings}
            roomId={roomId}
            tenantId={tenantId}
          />
        </Suspense>
      );
    }
    if (tab.kind === "terminals") {
      return (
        <Suspense fallback={<PanelLoading label={t(m.loadingTerminals)} />}>
          <HerdrCoreRoomPanel
            accountId={accountId}
            dialogOpen={terminalVisible}
            hidden={hidden || !sidebarOpen}
            roomId={roomId}
            tenantId={tenantId}
          />
        </Suspense>
      );
    }
    if (tab.kind === "routines") {
      return (
        <Suspense
          fallback={<PanelLoading label={t(routinesMessages.loading)} />}
        >
          <div className="flex h-full min-h-0 flex-col bg-sidebar/50">
            <RemindersPanel
              hidden={hidden || !sidebarOpen}
              mentionOptions={mentionOptions}
              roomArchived={roomArchived}
              roomId={roomId}
              tenantId={tenantId}
            />
          </div>
        </Suspense>
      );
    }
    if (tab.kind === "livePanels") {
      return (
        <Suspense fallback={<PanelLoading label={t(m.loadingLivePanels)} />}>
          <LivePanelsSidebarTab
            hidden={hidden || !sidebarOpen}
            tenantId={tenantId}
          />
        </Suspense>
      );
    }
    if (tab.kind === "roomSettings")
      return (
        <RoomSettingsPanel
          onOpenProfile={onOpenProfile}
          onOpenRoutines={onOpenRoutines}
          roomId={roomId}
          tenantId={tenantId}
        />
      );
    if (tab.kind === "roomInfo") {
      return (
        <RoomInfoPanel
          documents={documents}
          hidden={hidden}
          members={roomMembers}
          onOpenDocument={onOpenDocument}
          onOpenRoomSettings={onOpenRoomSettings}
          roomId={roomId}
          roomName={roomName}
          tenantId={tenantId}
        />
      );
    }
    if (tab.kind === "url") {
      return (
        <UrlPreviewPanel
          hidden={hidden}
          onNavigateUrl={
            onUpdateTabTitle
              ? (nextUrl) => {
                  try {
                    const host = new URL(nextUrl).hostname;
                    if (host && host !== tab.title) {
                      onUpdateTabTitle(tab.id, host);
                    }
                  } catch {
                    // Ignore unparseable URLs.
                  }
                }
              : undefined
          }
          url={tab.previewUrl}
        />
      );
    }
    if (tab.kind === "file") {
      return (
        <FileLibraryPanelTab
          documents={documents}
          hidden={hidden}
          onOpenDocument={onOpenDocument ?? (() => undefined)}
        />
      );
    }
    if (tab.kind === "thread") {
      return <EmptyThreadPanel hidden={hidden} />;
    }
    return null;
  }

  if (tab.kind === "file") {
    return (
      <Suspense fallback={<PanelLoading label={t(m.loadingFile)} />}>
        <ConnectedFilePanelTab
          currentActorId={currentActorId}
          documentId={tab.documentId!}
          tenantId={tenantId}
          hidden={hidden || !sidebarOpen}
          versionId={tab.versionId}
          previewCurrentVersion={tab.previewCurrentVersion}
        />
      </Suspense>
    );
  }

  const anchorId = tab.anchorMessageId;
  if (!anchorId) return null;
  const task = tasksByMessageId[anchorId];
  if (!task) {
    return (
      <TaskResolutionBody
        hidden={hidden}
        onRetry={
          taskResolutions[anchorId] === "error" ? onRetryResolution : undefined
        }
        resolution={taskResolutions[anchorId] ?? "unavailable"}
        tabId={tabId}
      />
    );
  }

  if (tab.kind === "thread") {
    return (
      <ThreadPanelTab
        accountId={accountId}
        activityRoomId={activityRoomId}
        anchorMessage={task.anchorMessage}
        hidden={hidden}
        mentionOptions={mentionOptions}
        onOpenProfile={onOpenProfile}
        rootMentions={task.rootMentions}
        tenantId={tenantId}
      />
    );
  }
  return null;
}

function EmptyThreadPanel({ hidden }: { hidden: boolean }) {
  const t = useT();
  return (
    <div
      className={
        hidden
          ? "hidden"
          : "flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden bg-card px-6 text-center"
      }
      data-testid="panel-tab-thread-draft"
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <div className="flex max-w-64 flex-col items-center gap-2">
        <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon icon={Message01Icon} size={16} />
        </span>
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.noThreadSelected)}
        </h3>
        <p className="text-xs leading-5 text-app-muted">
          {t(m.noThreadSelectedBody)}
        </p>
      </div>
    </div>
  );
}

function TaskResolutionBody({
  hidden,
  onRetry,
  resolution,
  tabId,
  title,
}: {
  hidden: boolean;
  onRetry?: () => void;
  resolution: TaskAnchorResolution;
  tabId: string;
  title?: string;
}) {
  const t = useT();
  const content = {
    error: {
      description: t(m.taskLoadFailedBody),
      title: title ?? t(m.taskLoadFailedTitle),
    },
    loading: {
      description: t(m.taskLoadingBody),
      title: title ?? t(m.taskLoadingTitle),
    },
    unavailable: {
      description: t(m.messageGoneBody),
      title: title ?? t(m.messageGoneTitle),
    },
  }[resolution];

  return (
    <div
      className={
        hidden
          ? "hidden"
          : "flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden bg-app-sidebar px-6 text-center"
      }
      data-testid={`panel-resolution-${tabId}`}
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <div>
        <h3 className="text-sm font-semibold">{content.title}</h3>
        <p className="mt-1.5 max-w-64 text-xs leading-5 text-app-muted">
          {content.description}
        </p>
        {onRetry ? (
          <Button className="mt-3" onClick={onRetry} size="compact">
            {t(commonMessages.retry)}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function AgentActivityTab({
  actorId,
  actorName,
  currentActorId,
  hidden,
  onChange,
  onSelectMessage,
  roomId,
  roomMessages,
  tab,
  tenantId,
}: {
  actorId: string;
  actorName: string;
  currentActorId?: string;
  hidden: boolean;
  onChange: AgentActivityChange;
  onSelectMessage?: TaskSidebarProps["onSelectMessage"];
  roomId: string;
  roomMessages: readonly TeamHubMessage[];
  tab: PanelTab;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const targetRoomId = tab.activityRoomId ?? roomId;
  const query = useInfiniteQuery({
    ...roomMessagesInfiniteQueryOptions(client, tenantId, targetRoomId),
    enabled: !hidden && targetRoomId !== roomId,
  });
  const messages =
    targetRoomId === roomId
      ? roomMessages
      : (query.data?.pages.flatMap((page) => page.items) ??
        EMPTY_ROOM_MESSAGES);
  const message = tab.anchorMessageId
    ? messages.find((item) => item.id === tab.anchorMessageId)
    : undefined;
  const back = () => onChange(actorId, { activityRoomId: targetRoomId });
  if (tab.activityRunStatusId || tab.activityRunId)
    return (
      <AgentLiveActivityPanelTab
        activationKey={tab.lastActivatedAt}
        actorId={actorId}
        actorName={actorName}
        currentActorId={currentActorId}
        focusActivityId={tab.focusActivityId}
        focusActivityNonce={tab.focusActivityNonce}
        runStatusId={tab.activityRunStatusId}
        runId={tab.activityRunId}
        hidden={hidden}
        messages={roomMessages}
        messagesRoomId={roomId}
        onBack={back}
        onFollowLiveRun={(run) =>
          onChange(actorId, { ...run, preserveAnchor: true })
        }
        onSelectMessage={onSelectMessage}
        backLabel={t(m.backToActivity)}
        roomId={targetRoomId}
        tenantId={tenantId}
      />
    );
  if (targetRoomId !== roomId && query.isPending && !hidden)
    return <PanelLoading label={t(m.loadingActivity)} />;
  if (targetRoomId !== roomId && query.isError && !query.data && !hidden)
    return (
      <div role="alert" className="p-4 text-sm">
        <p>{t(m.activityLoadFailed)}</p>
        <Button tone="secondary" onClick={() => void query.refetch()}>
          {t(commonMessages.retry)}
        </Button>
      </div>
    );
  if (message)
    return (
      <MessageActivitiesPanelTab
        activationKey={tab.lastActivatedAt}
        hidden={hidden}
        message={message}
        onBack={back}
        onSelectMessage={onSelectMessage}
        backLabel={t(m.backToActivity)}
        roomId={targetRoomId}
        tenantId={tenantId}
      />
    );
  return (
    <div
      aria-label={t(m.agentActivityRegion, { name: actorName })}
      className={
        hidden ? "hidden" : "workspace-scrollbar h-full min-h-0 overflow-y-auto"
      }
      data-testid="panel-tab-agent-activity"
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <AgentActivityLog
        actorId={actorId}
        agentName={actorName}
        onView={(entry) =>
          onChange(
            actorId,
            entry.runStatusId
              ? { runStatusId: entry.runStatusId, activityRoomId: targetRoomId }
              : { messageId: entry.id, activityRoomId: targetRoomId },
          )
        }
        roomId={targetRoomId}
        roomMessages={messages}
        tenantId={tenantId}
      />
      {targetRoomId !== roomId && query.hasNextPage ? (
        <div className="px-4 pb-4">
          <Button
            tone="secondary"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage
              ? t(commonMessages.loading)
              : query.isFetchNextPageError
                ? t(m.retryEarlierActivity)
                : t(m.loadEarlierActivity)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
