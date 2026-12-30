import {
  useQuery,
  useQueryClient,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import {
  type TeamHubMessagePresentation,
  useTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubDocument,
} from "@/features/teamhub/teamhub-types";

import {
  isRightPanelTabAllowed,
  resolveLayoutPolicyFromContext,
  resolveVisibleRightPanelTabs,
} from "../interface-mode/layout-policy";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { useRecordPanelDocumentOpen } from "../use-record-panel-document-open";
import { useRoomMentionOptions } from "../chat/use-room-mention-options";
import {
  roomDocumentsQueryKey,
  roomDocumentsQueryOptions,
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
} from "../room-queries";
import { useOpenRoomMessage } from "../use-open-room-message";
import {
  isPanelCreateChoiceEnabled,
  type PanelCreateChoice,
} from "./panel-create-items";
import {
  closePanelTab,
  ensureDefaultAgentInfoTab,
  movePanelTab,
  openPanelTab,
  readPanelTabState,
  restoreClosedPanelTab,
  retargetAgentInfoTab,
  setActivePanelTab,
  updatePanelTabTitle,
} from "./panel-tab-store";
import {
  PANEL_COLLECTION_TAB_TITLES,
  panelTabKey,
  type PanelTabScope,
  type PanelTabState,
} from "./panel-tab-types";
import { panelTabTitle } from "./panel-tab-title";
import { TaskSidebar } from "./task-sidebar";
import { usePanelTaskBindings } from "./use-panel-task-bindings";

const EMPTY_MESSAGE_PRESENTATIONS: Readonly<
  Record<string, TeamHubMessagePresentation>
> = {};
const EMPTY_ROOM_DOCUMENTS_PAGE: {
  items: TeamHubDocument[];
  page: { has_more: boolean; next_cursor?: string };
} = {
  items: [],
  page: { has_more: false },
};

interface RoomTaskSidebarImplProps {
  temporary?: PanelTabScope["temporary"];
  accountId: string;
  activeMessageId?: string | null;
  directPeer?: TeamHubActorRef;
  isDirectRoom?: boolean;
  focusMessageId?: string | null;
  messagePresentations?: Record<string, TeamHubMessagePresentation>;
  onActiveMessageChange?: (messageId: string | null) => void;
  onActiveTabChange?: (tabId: string | null) => void;
  onCollapse: () => void;
  onThreadTabClosed?: (anchorMessageId: string) => void;
  onReady?: () => void;
  onExitAnimationEnd?: () => void;
  onOpenProfile: (actorId: string) => void;
  onOpenRoomSettings?: () => void;
  panelTabRevision?: number;
  panelVisible?: boolean;
  initiallyOpen?: boolean;
  roomArchived?: boolean;
  roomId: string;
  roomName: string;
  tenantId: string;
}

export function RoomTaskSidebarImpl({
  temporary,
  accountId,
  activeMessageId,
  directPeer,
  isDirectRoom = Boolean(directPeer),
  focusMessageId = null,
  messagePresentations = EMPTY_MESSAGE_PRESENTATIONS,
  onActiveMessageChange,
  onActiveTabChange,
  onCollapse,
  onThreadTabClosed,
  onReady,
  onExitAnimationEnd,
  onOpenProfile,
  onOpenRoomSettings,
  panelTabRevision = 0,
  panelVisible = true,
  initiallyOpen,
  roomArchived = false,
  roomId,
  roomName,
  tenantId,
}: RoomTaskSidebarImplProps) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const layoutPolicy = resolveLayoutPolicyFromContext(useInterfaceMode());
  const recordPanelOpen = useRecordPanelDocumentOpen(tenantId);
  const openMessage = useOpenRoomMessage(tenantId);
  const scope: PanelTabScope = useMemo(
    () => ({ accountId, roomId, tenantId, temporary }),
    [accountId, roomId, tenantId, temporary],
  );
  const [tabState, setTabState] = useState<PanelTabState>(() =>
    ensureDefaultAgentInfoTab(
      scope,
      directPeer?.kind === "agent" ? directPeer : undefined,
    ),
  );
  const dismissedTabIdsRef = useRef(new Set<string>());
  const messages = useSuspenseInfiniteQuery(
    roomMessagesInfiniteQueryOptions(client, tenantId, roomId),
  );
  const { data: members } = useSuspenseQuery(
    roomMembersQueryOptions(client, tenantId, roomId),
  );
  const { data: identity } = useSuspenseQuery(
    teamHubIdentityQueryOptions(client),
  );
  const { data: actors } = useSuspenseQuery(
    tenantActorsQueryOptions(client, tenantId),
  );
  const { data: room } = useQuery({
    ...roomQueryOptions(client, tenantId, roomId),
    enabled: false,
  });
  const roomLeft = room?.participation === "left";
  useEffect(() => {
    if (roomLeft) {
      queryClient.removeQueries({
        exact: true,
        queryKey: roomDocumentsQueryKey(tenantId, roomId),
      });
    }
  }, [queryClient, roomId, roomLeft, tenantId]);
  const documentsOptions = roomDocumentsQueryOptions(client, tenantId, roomId);
  const documentsKey: readonly string[] = roomLeft
    ? [...roomDocumentsQueryKey(tenantId, roomId), "departed"]
    : roomDocumentsQueryKey(tenantId, roomId);
  const { data: documents } = useSuspenseQuery({
    queryFn: ({ client: queryClientCtx, meta, signal }) => {
      if (roomLeft || typeof documentsOptions.queryFn !== "function") {
        return Promise.resolve(EMPTY_ROOM_DOCUMENTS_PAGE);
      }
      return documentsOptions.queryFn({
        client: queryClientCtx,
        meta,
        queryKey: documentsOptions.queryKey,
        signal,
      });
    },
    queryKey: documentsKey,
    staleTime: roomLeft
      ? Number.POSITIVE_INFINITY
      : typeof documentsOptions.staleTime === "number"
        ? documentsOptions.staleTime
        : undefined,
  });
  const currentActorId = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const { mentionOptions } = useRoomMentionOptions({
    client,
    currentActorId,
    members,
    tenantId,
  });
  useEffect(() => {
    onActiveTabChange?.(tabState.activeTabId);
  }, [onActiveTabChange, tabState.activeTabId]);
  const rememberedEngineeringTabIdRef = useRef<string | null>(null);
  const prevPanelTabRevisionRef = useRef(panelTabRevision);
  useEffect(() => {
    if (panelTabRevision !== prevPanelTabRevisionRef.current) {
      prevPanelTabRevisionRef.current = panelTabRevision;
      if (layoutPolicy.layoutKind === "everyday") {
        rememberedEngineeringTabIdRef.current = null;
      }
    }
    const current = ensureDefaultAgentInfoTab(
      scope,
      directPeer?.kind === "agent" ? directPeer : undefined,
    );
    for (const id of current.openTabIds) {
      dismissedTabIdsRef.current.delete(id);
    }
    setTabState(current);
  }, [directPeer, layoutPolicy.layoutKind, panelTabRevision, scope]);
  const resolveActiveMessageTitle = useEffectEvent((messageId: string) => {
    return (
      messages.data.pages
        .flatMap((page) => page.items)
        .find((message) => message.id === messageId)?.raw_message ?? messageId
    );
  });
  useEffect(() => {
    if (!activeMessageId) return;
    const requestedTabId = panelTabKey("thread", {
      anchorMessageId: activeMessageId,
    });
    const current = readPanelTabState(scope);
    // URL/header seeding persists the tab first. Do not resurrect it after close.
    if (
      dismissedTabIdsRef.current.has(requestedTabId) ||
      !current.openTabIds.includes(requestedTabId)
    ) {
      setTabState(current);
      return;
    }
    const active = current.activeTabId
      ? current.tabs[current.activeTabId]
      : undefined;
    // A + created collection/draft, or another anchored view, must keep focus.
    if (active && active.id !== requestedTabId) {
      setTabState(current);
      return;
    }
    if (dismissedTabIdsRef.current.has(requestedTabId)) {
      setTabState(readPanelTabState(scope));
      return;
    }
    const title = resolveActiveMessageTitle(activeMessageId);
    setTabState(
      openPanelTab(scope, {
        kind: "thread",
        anchorMessageId: activeMessageId,
        title: panelTabTitle(title),
      }),
    );
  }, [activeMessageId, scope]);
  const {
    flatMessages,
    taskResolutions,
    tasksByMessageId,
    unresolvedResolution,
  } = usePanelTaskBindings({
    activeMessageId,
    fetchNextPage: messages.fetchNextPage,
    focusMessageId,
    hasNextPage: Boolean(messages.hasNextPage),
    isFetchNextPageError: messages.isFetchNextPageError,
    isFetchingNextPage: messages.isFetchingNextPage,
    pages: messages.data.pages,
    presentations: messagePresentations,
    tabs: tabState.tabs,
  });
  const lastActivatedAt = useMemo(
    () =>
      Object.fromEntries(
        Object.values(tabState.tabs).map((tab) => [
          tab.id,
          tab.lastActivatedAt,
        ]),
      ),
    [tabState.tabs],
  );
  const tabs = tabState.openTabIds
    .map((id) => tabState.tabs[id])
    .filter((tab): tab is NonNullable<typeof tab> => Boolean(tab));
  const { effectiveActiveTabId, fellBackFromTabId, visibleTabs } = useMemo(
    () =>
      resolveVisibleRightPanelTabs(layoutPolicy, tabs, tabState.activeTabId),
    [layoutPolicy, tabState.activeTabId, tabs],
  );
  const backgroundTabs = useMemo(
    () =>
      tabs.filter(
        (tab) =>
          tab.kind === "terminals" &&
          !visibleTabs.some((candidate) => candidate.id === tab.id),
      ),
    [tabs, visibleTabs],
  );
  const prevLayoutKindRef = useRef(layoutPolicy.layoutKind);
  useEffect(() => {
    if (layoutPolicy.layoutKind === "engineering") {
      if (prevLayoutKindRef.current === "everyday") {
        const restoredId = rememberedEngineeringTabIdRef.current;
        rememberedEngineeringTabIdRef.current = null;
        prevLayoutKindRef.current = "engineering";
        if (
          restoredId &&
          tabState.tabs[restoredId] &&
          tabState.activeTabId !== restoredId
        ) {
          setTabState(setActivePanelTab(scope, restoredId));
        }
        return;
      }
      prevLayoutKindRef.current = "engineering";
      return;
    }

    // Switching from Engineering -> Everyday: only remember the active tab when
    // it is an engineering-only tab forced to fall back, never shared tabs.
    if (prevLayoutKindRef.current === "engineering") {
      const activeTab = tabState.activeTabId
        ? tabState.tabs[tabState.activeTabId]
        : undefined;
      rememberedEngineeringTabIdRef.current =
        activeTab && !isRightPanelTabAllowed(layoutPolicy, activeTab.kind)
          ? activeTab.id
          : null;
    }
    prevLayoutKindRef.current = "everyday";

    if (panelVisible && fellBackFromTabId && !effectiveActiveTabId) {
      const next =
        directPeer?.kind === "agent"
          ? openPanelTab(scope, {
              kind: "agentInfo",
              actorId: directPeer.id,
              title: directPeer.display_name,
            })
          : openPanelTab(scope, {
              kind: "file",
              title: PANEL_COLLECTION_TAB_TITLES.file,
            });
      setTabState(next);
    }
  }, [
    directPeer,
    effectiveActiveTabId,
    fellBackFromTabId,
    layoutPolicy,
    panelVisible,
    scope,
    tabState.activeTabId,
    tabState.tabs,
  ]);
  useEffect(() => {
    let next = readPanelTabState(scope);
    let changed = false;
    if (directPeer?.kind === "agent") {
      const peerActor = actors.items.find(
        (actor) => actor.id === directPeer.id && actor.kind === "agent",
      );
      if (peerActor) {
        const stale = Object.values(next.tabs).filter(
          (tab) =>
            tab.kind === "agentInfo" &&
            tab.actorId !== directPeer.id &&
            !actors.items.some(
              (actor) => actor.id === tab.actorId && actor.kind === "agent",
            ),
        );
        for (const tab of stale) {
          next = tab.actorId
            ? retargetAgentInfoTab(scope, tab.actorId, directPeer)
            : closePanelTab(scope, tab.id);
          changed = true;
        }
      }
    }
    if (changed) setTabState(next);
  }, [actors.items, directPeer, panelTabRevision, scope]);
  function createChoice(choice: PanelCreateChoice) {
    if (!isRightPanelTabAllowed(layoutPolicy, choice)) return;
    if (layoutPolicy.layoutKind === "everyday") {
      rememberedEngineeringTabIdRef.current = null;
    }
    const next = openPanelCreationChoice(
      scope,
      choice,
      directPeer,
      isDirectRoom,
    );
    if (!next) return;
    setTabState(next);
    onActiveMessageChange?.(null);
  }
  return (
    <TaskSidebar
      initiallyOpen={initiallyOpen}
      accountId={accountId}
      activeTabId={effectiveActiveTabId}
      actors={actors.items}
      backgroundTabs={backgroundTabs}
      directPeer={directPeer}
      isDirectRoom={isDirectRoom}
      documents={documents.items}
      currentActorId={currentActorId}
      lastActivatedAt={lastActivatedAt}
      mentionOptions={mentionOptions}
      onSelectMessage={(messageId, messageRoomId) => {
        onCollapse();
        openMessage(messageId, messageRoomId ?? roomId);
      }}
      onAgentInfoActivityChange={(actorId, next) => {
        if (layoutPolicy.layoutKind === "everyday") {
          rememberedEngineeringTabIdRef.current = null;
        }
        const actor = actors.items.find(
          (candidate) => candidate.id === actorId,
        );
        setTabState(
          openPanelTab(scope, {
            kind: "agentInfo",
            actorId,
            activityRoomId: next?.activityRoomId,
            activityRunId: next?.runId,
            activityRunStatusId: next?.runStatusId,
            anchorMessageId: next?.messageId,
            preserveAgentInfoActivity: next?.preserveAnchor,
            title: actor?.display_name ?? "",
          }),
        );
        if (next?.messageId) onActiveMessageChange?.(next.messageId);
      }}
      onAgentActivityChange={(actorId, next) => {
        if (layoutPolicy.layoutKind === "everyday") {
          rememberedEngineeringTabIdRef.current = null;
        }
        const actor = actors.items.find(
          (candidate) => candidate.id === actorId,
        );
        setTabState(
          openPanelTab(scope, {
            kind: "agentActivity",
            actorId,
            activityRunId: next?.runId,
            activityRunStatusId: next?.runStatusId,
            activityRoomId: next?.activityRoomId,
            anchorMessageId: next?.messageId,
            preserveAgentInfoActivity: next?.preserveAnchor,
            title: actor?.display_name ?? "",
          }),
        );
        if (
          next?.messageId &&
          (!next.activityRoomId || next.activityRoomId === roomId)
        )
          onActiveMessageChange?.(next.messageId);
      }}
      onActiveChange={(tabId, reason) => {
        if (layoutPolicy.layoutKind === "everyday") {
          rememberedEngineeringTabIdRef.current = null;
        }
        const next = setActivePanelTab(scope, tabId);
        setTabState(next);
        const tab = next.tabs[tabId];
        if (reason !== "close" && tab?.kind === "file" && tab.documentId)
          recordPanelOpen(tab.documentId);
        onActiveMessageChange?.(tab?.anchorMessageId ?? null);
      }}
      onReorderTab={(tabId, targetId) =>
        setTabState(movePanelTab(scope, tabId, targetId))
      }
      onUpdateTabTitle={(tabId, title) =>
        setTabState((previous) =>
          previous.tabs[tabId]?.title === title
            ? previous
            : updatePanelTabTitle(scope, tabId, title),
        )
      }
      onCloseTab={(tabId) => {
        const closedTab = tabState.tabs[tabId];
        dismissedTabIdsRef.current.add(tabId);
        closePanelTab(scope, tabId);
        if (closedTab?.kind === "thread" && closedTab.anchorMessageId) {
          onThreadTabClosed?.(closedTab.anchorMessageId);
        }
        const next = ensureDefaultAgentInfoTab(
          scope,
          directPeer?.kind === "agent" ? directPeer : undefined,
        );
        setTabState(next);
        if (next.activeTabId) {
          onActiveMessageChange?.(
            next.tabs[next.activeTabId]?.anchorMessageId ?? null,
          );
        } else {
          onActiveMessageChange?.(null);
        }
      }}
      onCollapse={onCollapse}
      onReady={onReady}
      onCreate={createChoice}
      onExitAnimationEnd={onExitAnimationEnd}
      onOpenDocument={(document) => {
        if (layoutPolicy.layoutKind === "everyday") {
          rememberedEngineeringTabIdRef.current = null;
        }
        recordPanelOpen(document.id);
        setTabState(
          openPanelTab(scope, {
            kind: "file",
            documentId: document.id,
            title: document.title,
          }),
        );
        onActiveMessageChange?.(null);
      }}
      onOpenAgentSettings={(actorId, initialSubTab) => {
        if (layoutPolicy.layoutKind === "everyday") {
          rememberedEngineeringTabIdRef.current = null;
        }
        const actor = actors.items.find(
          (candidate) => candidate.id === actorId,
        );
        setTabState(
          openPanelTab(scope, {
            actorId,
            agentInfoTab: initialSubTab ?? "basic",
            kind: "agentInfo",
            title: actor?.display_name ?? "",
          }),
        );
        onActiveMessageChange?.(null);
      }}
      onOpenProfile={onOpenProfile}
      onOpenRoomSettings={onOpenRoomSettings}
      onRestoreClosed={() => {
        if (layoutPolicy.layoutKind === "everyday") {
          rememberedEngineeringTabIdRef.current = null;
        }
        const { state: next, restored } = restoreClosedPanelTab(scope);
        if (restored?.kind === "file" && restored.documentId)
          recordPanelOpen(restored.documentId);
        setTabState(next);
        if (next.activeTabId) {
          onActiveMessageChange?.(
            next.tabs[next.activeTabId]?.anchorMessageId ?? null,
          );
        }
      }}
      onRetryResolution={
        unresolvedResolution === "error"
          ? () => void messages.fetchNextPage()
          : undefined
      }
      open={panelVisible}
      roomArchived={roomArchived}
      roomId={roomId}
      roomMembers={members.items.map((member) => member.actor)}
      roomName={roomName}
      roomMessages={flatMessages}
      tabs={visibleTabs}
      taskResolutions={taskResolutions}
      tasksByMessageId={tasksByMessageId}
      tenantId={tenantId}
    />
  );
}

function openPanelCreationChoice(
  scope: PanelTabScope,
  choice: PanelCreateChoice,
  directPeer?: TeamHubActorRef,
  isDirectRoom = Boolean(directPeer),
): PanelTabState | null {
  if (
    !isPanelCreateChoiceEnabled(
      choice,
      directPeer?.kind === "agent",
      isDirectRoom,
    )
  )
    return null;
  if (choice === "agentInfo") {
    if (directPeer?.kind !== "agent") return null;
    return openPanelTab(scope, {
      kind: "agentInfo",
      actorId: directPeer.id,
      title: directPeer.display_name,
    });
  }
  if (choice === "agentTasks") {
    return openPanelTab(scope, {
      kind: "agentTasks",
      actorId: directPeer?.kind === "agent" ? directPeer.id : undefined,
      title:
        directPeer?.kind === "agent"
          ? directPeer.display_name
          : PANEL_COLLECTION_TAB_TITLES.agentTasks,
    });
  }
  return openPanelTab(scope, {
    kind: choice,
    title: PANEL_COLLECTION_TAB_TITLES[choice],
  });
}
