export const PANEL_TAB_CAP = 6;
export const PANEL_CLOSED_STACK_CAP = 5;

export interface PanelTabScope {
  temporary?: { state?: PanelTabState };
  accountId: string;
  tenantId: string;
  roomId: string;
}

export type PanelTabKind =
  | "agentInfo"
  | "agentTasks"
  | "agentActivity"
  | "thread"
  | "file"
  | "taskActivity"
  | "roomSettings"
  | "roomInfo"
  | "routines"
  | "livePanels"
  | "collaboration"
  | "terminals"
  | "url";

export type PanelAgentInfoSubTab =
  | "basic"
  | "tasks"
  | "routines"
  | "look-around"
  | "connectors"
  | "skills"
  | "memory";

export interface PanelTab {
  id: string;
  kind: PanelTabKind;
  agentInfoTab?: PanelAgentInfoSubTab;
  agentInfoTabRequestId?: number;
  activityRunStatusId?: string;
  activityRunId?: string;
  activityRoomId?: string;
  focusActivityId?: string;
  focusActivityNonce?: number;
  taskId?: string;
  anchorMessageId?: string;
  actorId?: string;
  documentId?: string;
  versionId?: string;
  previewCurrentVersion?: boolean;
  title: string;
  previewUrl?: string;
  lastActivatedAt: number;
}

export interface PanelTabState {
  defaultAgentInfoDismissed?: boolean;
  openTabIds: string[];
  activeTabId: string | null;
  tabs: Record<string, PanelTab>;
  closedStack: PanelTab[];
  lastEvicted: PanelTab | null;
}

export const PANEL_COLLECTION_TAB_IDS = {
  agentTasks: "agentTasks:current",
  file: "file:library",
  thread: "thread:draft",
  roomSettings: "roomSettings:current",
  roomInfo: "roomInfo:current",
  routines: "routines:current",
  livePanels: "livePanels:current",
  collaboration: "collaboration:current",
  terminals: "terminals:current",
  url: "url:preview",
} as const;

/**
 * The names collection tabs are saved with. They stay English because earlier
 * versions show the saved name; the tab strip words these tabs from their kind
 * (see panel-tab-label.ts).
 */
export const PANEL_COLLECTION_TAB_TITLES = {
  agentTasks: "Tasks",
  file: "Files",
  thread: "Another Me",
  roomSettings: "Room settings",
  roomInfo: "Room info",
  routines: "Automations",
  livePanels: "Live Panels",
  collaboration: "Collaboration",
  terminals: "Terminals",
  url: "Lovable vs Enter Pro | AI Website Builder",
} as const;

export function panelTabKey(
  kind: PanelTabKind,
  ref: {
    taskId?: string;
    actorId?: string;
    anchorMessageId?: string;
    documentId?: string;
  },
): string {
  if (kind === "taskActivity") {
    if (!ref.taskId)
      throw new Error("panelTabKey: taskActivity requires taskId");
    return `taskActivity:${ref.taskId}`;
  }
  if (kind === "agentInfo" || kind === "agentActivity") {
    if (!ref.actorId) throw new Error(`panelTabKey: ${kind} requires actorId`);
    return `${kind}:${ref.actorId}`;
  }
  if (kind === "agentTasks") {
    return ref.actorId
      ? `agentTasks:${ref.actorId}`
      : PANEL_COLLECTION_TAB_IDS.agentTasks;
  }
  if (kind === "file") {
    return ref.documentId
      ? `file:${ref.documentId}`
      : PANEL_COLLECTION_TAB_IDS.file;
  }
  if (!ref.anchorMessageId) {
    if (kind === "thread") return PANEL_COLLECTION_TAB_IDS.thread;
    if (kind === "roomSettings") return PANEL_COLLECTION_TAB_IDS.roomSettings;
    if (kind === "roomInfo") return PANEL_COLLECTION_TAB_IDS.roomInfo;
    if (kind === "routines") return PANEL_COLLECTION_TAB_IDS.routines;
    if (kind === "livePanels") return PANEL_COLLECTION_TAB_IDS.livePanels;
    if (kind === "collaboration") return PANEL_COLLECTION_TAB_IDS.collaboration;
    if (kind === "terminals") return PANEL_COLLECTION_TAB_IDS.terminals;
    if (kind === "url") return PANEL_COLLECTION_TAB_IDS.url;
    throw new Error(`panelTabKey: ${String(kind)} requires anchorMessageId`);
  }
  return `${kind}:${ref.anchorMessageId}`;
}

export function isPanelCollectionTab(tab: PanelTab): boolean {
  if (tab.kind === "file") return !tab.documentId;
  if (tab.kind === "agentTasks") return !tab.actorId;
  if (
    tab.kind === "thread" ||
    tab.kind === "roomSettings" ||
    tab.kind === "roomInfo" ||
    tab.kind === "routines" ||
    tab.kind === "livePanels" ||
    tab.kind === "collaboration" ||
    tab.kind === "terminals" ||
    tab.kind === "url"
  ) {
    return !tab.anchorMessageId;
  }
  return false;
}
