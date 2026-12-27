import {
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type SetURLSearchParams,
  useLocation,
  useNavigationType,
} from "react-router";

import type { OpenPanelTabInput } from "./room-connectivity";
import { RoomPanelHistoryContext } from "./room-panel-history";
import {
  consumePendingExternalPanelOpen,
  openPanelTab as persistOpenPanelTab,
  peekPendingExternalPanelOpen,
  type PendingExternalPanelOpen,
  readPanelTabState,
  subscribeExternalPanelOpen,
} from "./task-sidebar/panel-tab-store";
import { panelTabTitle } from "./task-sidebar/panel-tab-title";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import {
  PANEL_COLLECTION_TAB_TITLES,
  type PanelTabScope,
} from "./task-sidebar/panel-tab-types";

function hasActiveDocument(scope: PanelTabScope) {
  const { activeTabId, tabs } = readPanelTabState(scope);
  const tab = activeTabId ? tabs[activeTabId] : undefined;
  return tab?.kind === "file" && Boolean(tab.documentId);
}

export function useRoomPanelSidebar({
  profileOpen,
  layout = "expert",
  resolveThreadTitle,
  scope,
  searchParams,
  setSearchParams,
  sourceJumpNonce = null,
}: {
  profileOpen: boolean;
  layout?: "simple" | "preview" | "expert";
  resolveThreadTitle?: (messageId: string) => string | undefined;
  scope: PanelTabScope;
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
  sourceJumpNonce?: number | null;
}) {
  const history = useContext(RoomPanelHistoryContext);
  const navigation = useNavigationType();
  const { key } = useLocation();
  const roomScope = JSON.stringify([scope.accountId, scope.tenantId]);
  const entry = JSON.stringify([
    scope.accountId,
    scope.tenantId,
    scope.roomId,
    key,
  ]);
  const temporary = layout === "preview";
  function readDocumentReturn() {
    if (temporary || profileOpen || !hasActiveDocument(scope)) return;
    let open: boolean | undefined;
    if (navigation === "POP") {
      open = history?.entries.get(entry);
    } else if (history?.hasPendingWorkspaceReturn(scope.tenantId)) {
      const last = history.lastRoom.get(roomScope);
      if (last?.roomId === scope.roomId) {
        open = last.open;
      }
    }
    if (open === undefined) return;
    // Match the inclusive overlay rule in globals.css, including font scaling.
    return open && !window.matchMedia("(max-width: 70rem)").matches;
  }
  const [visit, setVisit] = useState(() => ({
    entry,
    restored: readDocumentReturn(),
  }));
  const [expertOpen, setExpertOpen] = useState(visit.restored ?? false);
  const [temporaryOpen, setTemporaryOpen] = useState(false);
  // A profile and its Room share a mounted surface across history entries.
  if (entry !== visit.entry) {
    const restored = readDocumentReturn();
    setVisit({ entry, restored });
    if (restored !== undefined) setExpertOpen(restored);
  }
  useLayoutEffect(() => {
    // Workspace-return restoration is one-shot; clear once a Room commits so
    // later unrelated visits never replay it.
    history?.consumeWorkspaceReturn(scope.tenantId);
  }, [entry, history, scope.tenantId]);
  useLayoutEffect(() => {
    if (!history || temporary || profileOpen) return;
    return () => {
      // Check the departing tab too. A later visit can change the shared store.
      history.entries.delete(entry);
      if (!hasActiveDocument(scope)) {
        history.lastRoom.delete(roomScope);
        return;
      }
      history.entries.set(entry, expertOpen);
      if (history.entries.size > 100) {
        history.entries.delete(history.entries.keys().next().value!);
      }
      history.lastRoom.delete(roomScope);
      history.lastRoom.set(roomScope, {
        roomId: scope.roomId,
        open: expertOpen,
      });
      if (history.lastRoom.size > 100) {
        history.lastRoom.delete(history.lastRoom.keys().next().value!);
      }
    };
  }, [entry, expertOpen, history, profileOpen, roomScope, scope, temporary]);
  const panelOpen = temporary ? temporaryOpen : expertOpen;
  const setPanelOpen = temporary ? setTemporaryOpen : setExpertOpen;
  const lastLayout = useRef(layout);
  useLayoutEffect(() => {
    if (
      lastLayout.current === "preview" &&
      layout === "expert" &&
      temporaryOpen
    ) {
      setExpertOpen(true);
    }
    if (lastLayout.current !== layout) setTemporaryOpen(false);
    lastLayout.current = layout;
  }, [layout, temporaryOpen]);
  const [panelTabRevision, setPanelTabRevision] = useState(0);
  const panelVisible = panelOpen && !profileOpen;
  const [sidebarMounted, setSidebarMounted] = useState(panelVisible);
  useLayoutEffect(() => {
    if (panelVisible) setSidebarMounted(true);
  }, [panelVisible]);
  const onPanelExitAnimationEnd = useCallback(
    () => setSidebarMounted(false),
    [],
  );
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [initialActiveMessageId, setInitialActiveMessageId] = useState<
    string | null
  >(null);
  const externalOpenScopeRef = useRef<string | null>(null);
  const handledExternalNonceRef = useRef<number | null>(null);
  const searchParamsRef = useRef(searchParams);
  const setSearchParamsRef = useRef(setSearchParams);
  useLayoutEffect(() => {
    searchParamsRef.current = searchParams;
    setSearchParamsRef.current = setSearchParams;
  }, [searchParams, setSearchParams]);
  const scopeKey = `${scope.accountId}:${scope.tenantId}:${scope.roomId}`;

  const applyExternalOpen = useCallback(
    (pending: PendingExternalPanelOpen) => {
      if (handledExternalNonceRef.current === pending.nonce) return;
      handledExternalNonceRef.current = pending.nonce;
      externalOpenScopeRef.current = scopeKey;
      if (scope.temporary) {
        scope.temporary.state = structuredClone(pending.state);
      }
      setPanelTabRevision((value) => value + 1);
      setPanelOpen(true);
      if (searchParamsRef.current.has("profile")) {
        const next = new URLSearchParams(searchParamsRef.current);
        next.delete("profile");
        setSearchParamsRef.current(next);
      }
    },
    [scope, scopeKey, setPanelOpen],
  );

  useLayoutEffect(() => {
    const pending = peekPendingExternalPanelOpen(scope);
    if (pending) {
      applyExternalOpen(pending);
    }
    return subscribeExternalPanelOpen(scope, (next) => {
      applyExternalOpen(next);
      consumePendingExternalPanelOpen(scope, next.nonce);
    });
  }, [applyExternalOpen, scope]);

  const hasExplicitPanelIntent = useCallback(
    (targetScopeKey: string) =>
      searchParamsRef.current.has("profile") ||
      searchParamsRef.current.has("thread") ||
      searchParamsRef.current.has("panel") ||
      visit.restored !== undefined ||
      externalOpenScopeRef.current === targetScopeKey,
    [visit.restored],
  );

  useEffect(() => {
    if (handledExternalNonceRef.current !== null) {
      consumePendingExternalPanelOpen(scope, handledExternalNonceRef.current);
    }
  }, [scope, panelTabRevision]);

  const openPanelTab = useCallback(
    (input: OpenPanelTabInput) => {
      const title =
        input.title ??
        (input.kind === "file"
          ? (input.documentId ?? "")
          : panelTabTitle(input.anchorMessageId ?? ""));
      persistOpenPanelTab(scope, {
        kind: input.kind,
        agentInfoTab: input.agentInfoTab,
        activityRunStatusId: input.activityRunStatusId,
        activityRunId: input.activityRunId,
        activityRoomId: input.activityRoomId,
        ...(input.focusActivityId
          ? { focusActivityId: input.focusActivityId }
          : {}),
        taskId: input.taskId,
        actorId: input.actorId,
        anchorMessageId: input.anchorMessageId,
        documentId: input.documentId,
        preserveAgentInfoActivity: input.preserveAgentInfoActivity,
        previewUrl: input.previewUrl,
        title,
        versionId: input.versionId,
        previewCurrentVersion: input.previewCurrentVersion,
      });
      setPanelTabRevision((value) => value + 1);
      if (input.anchorMessageId) {
        setFocusMessageId(input.anchorMessageId);
        if (input.kind === "thread") {
          setInitialActiveMessageId(input.anchorMessageId);
        }
      }
      setPanelOpen(true);
      if (searchParams.has("profile")) {
        const next = new URLSearchParams(searchParams);
        next.delete("profile");
        setSearchParams(next);
      }
    },
    [scope, searchParams, setSearchParams, setPanelOpen],
  );

  const threadParam = searchParams.get("thread") || null;
  const threadQueryKey = threadParam
    ? `${threadParam}\u0000${searchParams.get("message") ?? ""}\u0000${searchParams.get("highlight") ?? ""}\u0000${sourceJumpNonce ?? ""}`
    : null;
  const lastHandledThreadKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!threadParam || !threadQueryKey) {
      lastHandledThreadKeyRef.current = null;
      return;
    }
    if (lastHandledThreadKeyRef.current === threadQueryKey) return;
    lastHandledThreadKeyRef.current = threadQueryKey;
    const title = resolveThreadTitle?.(threadParam) ?? threadParam;
    openPanelTab({
      kind: "thread",
      anchorMessageId: threadParam,
      title: panelTabTitle(title),
    });
  }, [openPanelTab, resolveThreadTitle, threadParam, threadQueryKey]);

  const clearThreadSearchParams = useCallback(
    (anchorMessageId?: string) => {
      const currentThread = searchParams.get("thread");
      if (!currentThread) return;
      if (anchorMessageId && currentThread !== anchorMessageId) return;
      const next = new URLSearchParams(searchParams);
      next.delete("thread");
      next.delete("message");
      next.delete("highlight");
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const closePanel = useCallback(() => {
    setPanelOpen(false);
    setInitialActiveMessageId(null);
    clearThreadSearchParams();
  }, [clearThreadSearchParams, setPanelOpen]);

  const onActiveMessageChange = useCallback((messageId: string | null) => {
    setFocusMessageId(messageId);
  }, []);

  const togglePanel = useCallback(() => {
    setPanelOpen((open) => !open);
  }, [setPanelOpen]);

  return {
    clearThreadSearchParams,
    closePanel,
    externalOpenScopeRef,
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
  };
}

export function useDetailPanelFocusReturn({
  detailOpen,
  openPanelTab,
  preventScroll,
  roomSurfaceRef,
}: {
  detailOpen: boolean;
  openPanelTab: (input: OpenPanelTabInput) => void;
  preventScroll: boolean;
  roomSurfaceRef: RefObject<HTMLElement | null>;
}) {
  const detailTriggerRef = useRef<HTMLElement | null>(null);
  // A panel already present at mount has no opener in this Room.
  const detailWasOpenRef = useRef(detailOpen);
  const openPanelTabFromRoom = useCallback(
    (input: OpenPanelTabInput) => {
      const activeElement = document.activeElement;
      detailTriggerRef.current =
        activeElement instanceof HTMLElement && activeElement !== document.body
          ? activeElement
          : null;
      openPanelTab(input);
    },
    [openPanelTab],
  );

  useLayoutEffect(() => {
    if (detailOpen && !detailWasOpenRef.current) {
      const activeElement = document.activeElement;
      detailTriggerRef.current =
        activeElement instanceof HTMLElement && activeElement !== document.body
          ? activeElement
          : null;
    } else if (!detailOpen && detailWasOpenRef.current) {
      const trigger = detailTriggerRef.current;
      if (
        trigger?.isConnected &&
        roomSurfaceRef.current?.contains(trigger) &&
        !trigger.matches(":disabled")
      ) {
        trigger.focus({ preventScroll });
      } else {
        roomSurfaceRef.current?.focus({ preventScroll });
      }
      detailTriggerRef.current = null;
    }
    detailWasOpenRef.current = detailOpen;
  }, [detailOpen, preventScroll, roomSurfaceRef]);

  return openPanelTabFromRoom;
}

export function useRequestedRoomTool(
  isChatView: boolean,
  isDirectRoom: boolean,
  deepLink: string | null,
  agentId: string | undefined,
  openPanelTabFromRoom: (input: OpenPanelTabInput) => void,
  sourceJumpNonce: number | null = null,
) {
  const mode = useInterfaceMode();
  const requestedTool = mode?.request;
  const setRequest = mode?.setRequest;
  const handledLink = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!isChatView) return;
    const linked =
      deepLink === "routines" ||
      deepLink === "terminals" ||
      deepLink === "agentTasks" ||
      deepLink === "collaboration"
        ? deepLink
        : null;
    const linkedToken = linked
      ? `${linked}\u0000${sourceJumpNonce ?? ""}`
      : null;
    const requested =
      requestedTool?.tool ??
      (handledLink.current !== linkedToken ? linked : null);
    handledLink.current = linkedToken;
    if (!requested) return;
    const tool =
      requested === "collaboration" && isDirectRoom && mode?.preview
        ? "agentTasks"
        : requested;
    if (requestedTool) setRequest?.(undefined);
    if (tool === "collaboration" && isDirectRoom) {
      mode?.createRoom();
      return;
    }
    openPanelTabFromRoom({
      kind: tool,
      title: PANEL_COLLECTION_TAB_TITLES[tool],
      actorId: tool === "agentTasks" ? agentId : undefined,
    });
  }, [
    deepLink,
    isChatView,
    isDirectRoom,
    mode,
    openPanelTabFromRoom,
    requestedTool,
    setRequest,
    sourceJumpNonce,
    agentId,
  ]);
}
