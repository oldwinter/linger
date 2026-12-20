import {
  createContext,
  createElement,
  useContext,
  type ReactNode,
} from "react";
import { useOutletContext } from "react-router";

import type { RoomRealtimeStatus } from "@/features/teamhub/event-transport";
import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { SearchRoomScope } from "@/features/search/room-search-scope";

import type {
  PanelAgentInfoSubTab,
  PanelTabKind,
} from "./task-sidebar/panel-tab-types";

export interface OpenPanelTabInput {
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
  title?: string;
  versionId?: string;
  previewCurrentVersion?: boolean;
}

export interface MainRunSteerableInfo {
  readonly agentId: string;
  readonly agentName: string;
}

export interface OpenBtwCabinInput {
  readonly initialPrompt?: string;
  readonly targetAgentActorId?: string;
}

export interface HelperSnippetOutletDraft {
  readonly content: string;
  readonly initialTopic?: string;
  readonly sourceLabel: string;
  readonly sourceMessageId?: string;
  readonly sourceRoomId?: string;
}

export interface RoomOutletContext {
  prefetchPanel?: () => void;
  focusPanelMessageId: string | null;
  lastAppliedRoomSeq: number;
  messagePresentations: Readonly<Record<string, TeamHubMessagePresentation>>;
  openProfile: (actorId: string) => void;
  openPanelTab: (input: OpenPanelTabInput) => void;
  /** Opens global search narrowed to a Room; a Thread passes its Thread Room. */
  openRoomSearch?: (room: SearchRoomScope) => void;
  /** Forks a Main Direct Room Message into a new parallel Side Chat. */
  onForkToSideChat?: (message: TeamHubMessage) => void;
  /** Opens the helper restore confirmation dialog for an archived Direct Helper. */
  onRequestRestoreHelper?: () => void;
  /** Saves a selected chat excerpt or Message into an authorized Helper's materials. */
  onSaveHelperSnippet?: (draft: HelperSnippetOutletDraft) => void;
  /** Opens or focuses the in-place stealth /btw Side Cabin for this Room. */
  openBtwCabin?: (input?: OpenBtwCabinInput) => void;
  /** Reports whether the main Room currently has an active steerable run. */
  reportMainRunSteerable?: (info: MainRunSteerableInfo | null) => void;
  recordMessagePresentation: (
    messageId: string,
    presentation: TeamHubMessagePresentation,
  ) => void;
  /** Registers the active Room chat composer draft inserter for side panels. */
  registerComposerDraftInserter?: (
    handler: ((text: string) => boolean) | null,
  ) => void;
  /** Registers a focus handler for the active Room chat composer. */
  registerComposerFocuser?: (handler: (() => boolean) | null) => void;
  /** Appends a text snippet (such as a Diff review annotation) into the Room composer. */
  insertComposerDraft?: (text: string) => boolean;
  /** Parent Group Room name when viewing a Group Room or one of its Group Threads. */
  parentGroupRoomName?: string;
  status: RoomRealtimeStatus;
}

export const noopOpenPanelTab: RoomOutletContext["openPanelTab"] = () =>
  undefined;

const standaloneRoomOutletContext: RoomOutletContext = {
  focusPanelMessageId: null,
  lastAppliedRoomSeq: 0,
  messagePresentations: {},
  openProfile: () => undefined,
  openPanelTab: noopOpenPanelTab,
  recordMessagePresentation: () => undefined,
  status: "connected",
};

const RoomChromeContext = createContext<RoomOutletContext | undefined>(
  undefined,
);

export function RoomChromeProvider({
  children,
  value,
}: {
  children: ReactNode;
  value: RoomOutletContext;
}) {
  return createElement(RoomChromeContext, { value }, children);
}

export function useRoomOutletContext() {
  const chrome = useContext(RoomChromeContext);
  const outlet = useOutletContext<RoomOutletContext | undefined>();
  return chrome ?? outlet ?? standaloneRoomOutletContext;
}
