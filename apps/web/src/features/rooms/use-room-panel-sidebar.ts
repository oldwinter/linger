import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SetURLSearchParams } from "react-router";

import type { OpenPanelTabInput } from "./room-connectivity";
import { openPanelTab as persistOpenPanelTab } from "./task-sidebar/panel-tab-store";
import { panelTabTitle } from "./task-sidebar/panel-tab-title";
import type { PanelTabScope } from "./task-sidebar/panel-tab-types";

export function useRoomPanelSidebar({
  profileOpen,
  resolveThreadTitle,
  scope,
  searchParams,
  setSearchParams,
}: {
  profileOpen: boolean;
  resolveThreadTitle?: (messageId: string) => string | undefined;
  scope: PanelTabScope;
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
}) {
  const [panelOpen, setPanelOpen] = useState(false);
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
    [scope, searchParams, setSearchParams],
  );

  const threadParam = searchParams.get("thread") || null;
  const threadQueryKey = threadParam
    ? `${threadParam}\u0000${searchParams.get("message") ?? ""}\u0000${searchParams.get("highlight") ?? ""}`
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
  }, [clearThreadSearchParams]);

  const onActiveMessageChange = useCallback((messageId: string | null) => {
    setFocusMessageId(messageId);
  }, []);

  const togglePanel = useCallback(() => {
    setPanelOpen((open) => !open);
  }, []);

  return {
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
  };
}
