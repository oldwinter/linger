import { markdownDirtyGuardRegistry } from "@/features/library/markdown-preview-editor-lingerx/dirty-guard-registry";

import {
  PANEL_CLOSED_STACK_CAP,
  PANEL_TAB_CAP,
  panelTabKey,
  type PanelAgentInfoSubTab,
  type PanelTab,
  type PanelTabKind,
  type PanelTabScope,
  type PanelTabState,
} from "./panel-tab-types";

const prefix = "linger.panel-tabs.v3:";
let nextAgentInfoTabRequestId = 0;
let nextFocusActivityNonce = 0;

function key(scope: PanelTabScope) {
  return `${prefix}${[scope.accountId, scope.tenantId, scope.roomId]
    .map(encodeURIComponent)
    .join(":")}`;
}

function emptyState(): PanelTabState {
  return {
    openTabIds: [],
    activeTabId: null,
    tabs: {},
    closedStack: [],
    lastEvicted: null,
  };
}

function write(scope: PanelTabScope, state: PanelTabState) {
  if (scope.temporary) {
    scope.temporary.state = structuredClone(state);
    return;
  }
  try {
    globalThis.localStorage?.setItem(key(scope), JSON.stringify(state));
  } catch {
    // session-only fallback: caller may keep React state
  }
}

export function readPanelTabState(scope: PanelTabScope): PanelTabState {
  if (scope.temporary?.state) return structuredClone(scope.temporary.state);
  try {
    const raw = globalThis.localStorage?.getItem(key(scope));
    if (raw) return { ...emptyState(), ...JSON.parse(raw) } as PanelTabState;
  } catch {
    return emptyState();
  }
  return emptyState();
}

export function openPanelTab(
  scope: PanelTabScope,
  input: {
    kind: PanelTabKind;
    agentInfoTab?: PanelAgentInfoSubTab;
    activityRunStatusId?: string;
    activityRunId?: string;
    activityRoomId?: string;
    focusActivityId?: string;
    taskId?: string;
    actorId?: string;
    anchorMessageId?: string;
    documentId?: string;
    preserveAgentInfoActivity?: boolean;
    previewUrl?: string;
    title: string;
    versionId?: string;
    previewCurrentVersion?: boolean;
  },
) {
  const state = readPanelTabState(scope);
  const now = Date.now();
  const ownedByAgent =
    input.kind === "agentInfo" ||
    input.kind === "agentActivity" ||
    (input.kind === "agentTasks" && Boolean(input.actorId));
  const id = panelTabKey(input.kind, {
    actorId: input.actorId,
    anchorMessageId: input.anchorMessageId,
    documentId: input.documentId,
    taskId: input.taskId,
  });
  const existing = state.tabs[id];
  const storesActivity =
    input.kind === "agentInfo" || input.kind === "agentActivity";
  const preserveActivity =
    storesActivity && Boolean(input.preserveAgentInfoActivity);
  if (existing) {
    const requestedSubTab =
      input.kind === "agentInfo" ? input.agentInfoTab : undefined;
    // Never rewrite the mount mode (`versionId` / `previewCurrentVersion`) of
    // an open file tab that holds an unsaved draft; focus the live editor
    // instance instead so reopening from chat cards or the file list cannot
    // unmount the draft.
    const preserveDirtyFileMode =
      input.kind === "file" &&
      (markdownDirtyGuardRegistry.isTabDirty(id) ||
        (input.documentId !== undefined &&
          markdownDirtyGuardRegistry.hasDirtyDocument(input.documentId)));
    state.tabs[id] = {
      ...existing,
      agentInfoTab:
        input.kind === "agentInfo"
          ? (requestedSubTab ?? existing.agentInfoTab)
          : undefined,
      agentInfoTabRequestId:
        input.kind === "agentInfo"
          ? requestedSubTab
            ? ++nextAgentInfoTabRequestId
            : existing.agentInfoTabRequestId
          : undefined,
      activityRoomId: storesActivity
        ? (input.activityRoomId ??
          (preserveActivity ? existing.activityRoomId : undefined))
        : undefined,
      activityRunId: storesActivity
        ? (input.activityRunId ??
          (preserveActivity ? existing.activityRunId : undefined))
        : undefined,
      activityRunStatusId: storesActivity
        ? (input.activityRunStatusId ??
          (preserveActivity ? existing.activityRunStatusId : undefined))
        : undefined,
      focusActivityId: storesActivity
        ? (input.focusActivityId ??
          (preserveActivity ? existing.focusActivityId : undefined))
        : undefined,
      focusActivityNonce:
        storesActivity && input.focusActivityId
          ? ++nextFocusActivityNonce
          : preserveActivity
            ? existing.focusActivityNonce
            : undefined,
      actorId: ownedByAgent ? input.actorId : undefined,
      taskId: input.kind === "taskActivity" ? input.taskId : undefined,
      anchorMessageId: storesActivity
        ? (input.anchorMessageId ??
          (preserveActivity ? existing.anchorMessageId : undefined))
        : input.kind === "file"
          ? undefined
          : input.anchorMessageId,
      previewUrl: input.previewUrl ?? existing.previewUrl,
      title: input.title || existing.title,
      versionId:
        input.kind === "file"
          ? preserveDirtyFileMode
            ? existing.versionId
            : input.versionId
          : (input.versionId ?? existing.versionId),
      previewCurrentVersion:
        input.kind === "file"
          ? preserveDirtyFileMode
            ? existing.previewCurrentVersion
            : input.previewCurrentVersion
          : undefined,
      lastActivatedAt: now,
    };
  } else {
    const tab: PanelTab = {
      id,
      kind: input.kind,
      agentInfoTab: input.kind === "agentInfo" ? input.agentInfoTab : undefined,
      agentInfoTabRequestId:
        input.kind === "agentInfo" && input.agentInfoTab
          ? ++nextAgentInfoTabRequestId
          : undefined,
      activityRunId: storesActivity ? input.activityRunId : undefined,
      activityRoomId: storesActivity ? input.activityRoomId : undefined,
      activityRunStatusId: storesActivity
        ? input.activityRunStatusId
        : undefined,
      focusActivityId: storesActivity ? input.focusActivityId : undefined,
      focusActivityNonce:
        storesActivity && input.focusActivityId
          ? ++nextFocusActivityNonce
          : undefined,
      actorId: ownedByAgent ? input.actorId : undefined,
      taskId: input.kind === "taskActivity" ? input.taskId : undefined,
      anchorMessageId:
        input.kind === "file" ? undefined : input.anchorMessageId,
      documentId: input.kind === "file" ? input.documentId : undefined,
      versionId: input.kind === "file" ? input.versionId : undefined,
      previewCurrentVersion:
        input.kind === "file" ? input.previewCurrentVersion : undefined,
      previewUrl: input.previewUrl,
      title: input.title,
      lastActivatedAt: now,
    };
    state.openTabIds.push(id);
    state.tabs[id] = tab;
  }
  state.activeTabId = id;
  state.lastEvicted = null;

  const dirtyTabIds = markdownDirtyGuardRegistry.getDirtyTabIds();
  while (state.openTabIds.length > PANEL_TAB_CAP) {
    const evictable = state.openTabIds
      .filter((id) => id !== state.activeTabId && !dirtyTabIds.has(id))
      .sort(
        (a, b) =>
          (state.tabs[a]?.lastActivatedAt ?? 0) -
          (state.tabs[b]?.lastActivatedAt ?? 0),
      );
    const lru = evictable[0];
    if (!lru) break;
    const tab = state.tabs[lru];
    state.openTabIds = state.openTabIds.filter((openId) => openId !== lru);
    delete state.tabs[lru];
    if (tab) state.lastEvicted = tab;
  }

  write(scope, state);
  return state;
}

export function ensureDefaultAgentInfoTab(
  scope: PanelTabScope,
  agent?: { id: string; display_name: string },
) {
  const state = readPanelTabState(scope);
  if (!agent || state.openTabIds.length || state.defaultAgentInfoDismissed) {
    return state;
  }
  return openPanelTab(scope, {
    kind: "agentInfo",
    actorId: agent.id,
    title: agent.display_name,
  });
}

export function retargetAgentInfoTab(
  scope: PanelTabScope,
  fromActorId: string,
  toPeer: { display_name: string; id: string },
) {
  const fromInfoId = panelTabKey("agentInfo", { actorId: fromActorId });
  const fromActivityId = panelTabKey("agentActivity", { actorId: fromActorId });
  const current = readPanelTabState(scope);
  if (current.tabs[fromInfoId]) closePanelTab(scope, fromInfoId);
  if (current.tabs[fromActivityId]) closePanelTab(scope, fromActivityId);
  return openPanelTab(scope, {
    actorId: toPeer.id,
    kind: "agentInfo",
    title: toPeer.display_name,
  });
}

export function closePanelTab(scope: PanelTabScope, tabId: string) {
  const state = readPanelTabState(scope);
  const closedIndex = state.openTabIds.indexOf(tabId);
  const tab = state.tabs[tabId];
  if (tab?.kind === "agentInfo") state.defaultAgentInfoDismissed = true;
  state.openTabIds = state.openTabIds.filter((id) => id !== tabId);
  delete state.tabs[tabId];
  if (tab) {
    state.closedStack = [tab, ...state.closedStack].slice(
      0,
      PANEL_CLOSED_STACK_CAP,
    );
  }
  if (state.activeTabId === tabId) {
    state.activeTabId =
      (closedIndex >= 0
        ? (state.openTabIds[closedIndex] ?? state.openTabIds[closedIndex - 1])
        : state.openTabIds[0]) ?? null;
  }
  write(scope, state);
  return state;
}

export function setActivePanelTab(scope: PanelTabScope, tabId: string) {
  const state = readPanelTabState(scope);
  if (!state.openTabIds.includes(tabId)) return state;
  state.activeTabId = tabId;
  state.tabs[tabId] = {
    ...state.tabs[tabId]!,
    lastActivatedAt: Date.now(),
  };
  write(scope, state);
  return state;
}

export function restoreClosedPanelTab(scope: PanelTabScope) {
  const state = readPanelTabState(scope);
  const tab = state.closedStack.shift();
  if (!tab) return { state, restored: undefined };
  write(scope, state);
  const next = openPanelTab(scope, {
    kind: tab.kind,
    activityRunStatusId: tab.activityRunStatusId,
    activityRunId: tab.activityRunId,
    activityRoomId: tab.activityRoomId,
    actorId: tab.actorId,
    anchorMessageId: tab.anchorMessageId,
    documentId: tab.documentId,
    title: tab.title,
    versionId: tab.versionId,
  });
  return { state: next, restored: tab };
}

export function clearActivePanelTab(scope: PanelTabScope) {
  const state = readPanelTabState(scope);
  state.activeTabId = null;
  write(scope, state);
  return state;
}

export function openFilePanelTab(
  scope: PanelTabScope,
  document: { current_version?: { id?: string }; id: string; title: string },
) {
  return openPanelTab(scope, {
    kind: "file",
    documentId: document.id,
    title: document.title,
    versionId: document.current_version?.id,
  });
}

export function movePanelTab(
  scope: PanelTabScope,
  tabId: string,
  targetId: string,
) {
  const state = readPanelTabState(scope);
  const from = state.openTabIds.indexOf(tabId);
  const to = state.openTabIds.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return state;
  state.openTabIds.splice(from, 1);
  state.openTabIds.splice(to, 0, tabId);
  write(scope, state);
  return state;
}

export interface PendingExternalPanelOpen {
  readonly nonce: number;
  readonly state: PanelTabState;
}

type ExternalPanelOpenListener = (pending: PendingExternalPanelOpen) => void;

let nextExternalPanelOpenNonce = 0;
const pendingExternalPanelOpens = new Map<string, PendingExternalPanelOpen>();
const externalPanelOpenListeners = new Map<
  string,
  Set<ExternalPanelOpenListener>
>();

/**
 * Coordinates external panel-tab opens (such as Live Center "View logs" or
 * terminal jumps) with the target Room's `useRoomPanelSidebar`, whether the
 * target Room is already mounted or mounts after navigation.
 */
export function requestExternalPanelOpen(
  scope: Pick<PanelTabScope, "accountId" | "roomId" | "tenantId">,
  state: PanelTabState = readPanelTabState(scope),
): number {
  const scopeKey = key(scope);
  nextExternalPanelOpenNonce += 1;
  const pending: PendingExternalPanelOpen = {
    nonce: nextExternalPanelOpenNonce,
    state: structuredClone(state),
  };
  pendingExternalPanelOpens.set(scopeKey, pending);
  const listeners = externalPanelOpenListeners.get(scopeKey);
  if (listeners && listeners.size > 0) {
    for (const listener of listeners) {
      listener(pending);
    }
  }
  return pending.nonce;
}

export function openPanelTabAndReveal(
  scope: PanelTabScope,
  input: Parameters<typeof openPanelTab>[1],
) {
  const state = openPanelTab(scope, input);
  requestExternalPanelOpen(scope, state);
  return state;
}

export function requestRoomPanelOpen(
  accountId: string,
  tenantId: string,
  roomId: string,
): number {
  return requestExternalPanelOpen({ accountId, roomId, tenantId });
}

export function peekPendingExternalPanelOpen(
  scope: Pick<PanelTabScope, "accountId" | "roomId" | "tenantId">,
): PendingExternalPanelOpen | undefined {
  return pendingExternalPanelOpens.get(key(scope));
}

export function consumePendingExternalPanelOpen(
  scope: Pick<PanelTabScope, "accountId" | "roomId" | "tenantId">,
  nonce?: number,
): void {
  const scopeKey = key(scope);
  const current = pendingExternalPanelOpens.get(scopeKey);
  if (!current) return;
  if (nonce !== undefined && current.nonce !== nonce) return;
  pendingExternalPanelOpens.delete(scopeKey);
}

export function subscribeExternalPanelOpen(
  scope: Pick<PanelTabScope, "accountId" | "roomId" | "tenantId">,
  listener: ExternalPanelOpenListener,
): () => void {
  const scopeKey = key(scope);
  let listeners = externalPanelOpenListeners.get(scopeKey);
  if (!listeners) {
    listeners = new Set();
    externalPanelOpenListeners.set(scopeKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = externalPanelOpenListeners.get(scopeKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) externalPanelOpenListeners.delete(scopeKey);
  };
}

export function updatePanelTabTitle(
  scope: PanelTabScope,
  tabId: string,
  title: string,
) {
  const state = readPanelTabState(scope);
  const existing = state.tabs[tabId];
  if (!existing || !title || existing.title === title) return state;
  state.tabs[tabId] = { ...existing, title };
  write(scope, state);
  return state;
}
