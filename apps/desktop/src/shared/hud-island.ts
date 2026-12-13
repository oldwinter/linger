// Contract between the Dynamic Island HUD window (app://hud-island/) and the
// main process. The HUD window lives in an isolated session partition and never
// receives server cookies directly.

export type HudIslandVisualState =
  | "ambient"
  | "drop_hungry"
  | "live_pulse"
  | "needs_you"
  | "handoff_ghost";

export type HudRiskTier = "none" | "low" | "medium" | "high";

export type HudDecisionRiskTier = "low" | "medium" | "high";

export type HudThemeMode = "light" | "dark";

export type HudAnchorPreset = "top-center" | "bottom-right";

export interface HudNeedsYouItem {
  readonly decisionId: string;
  readonly expectedVersion: number;
  readonly roomId: string;
  readonly roomName: string;
  readonly requesterName: string;
  readonly requesterAvatarKey?: string;
  readonly kind: string;
  readonly title: string;
  readonly actionSummary?: string;
  readonly riskTier: HudDecisionRiskTier;
  readonly canInlineApprove: boolean;
  readonly requiresSecondStepConfirm: boolean;
  readonly requiresDenyComment?: boolean;
}

export interface HudDropTarget {
  readonly roomId: string;
  readonly label: string;
  readonly isDefault?: boolean;
}

export interface HudLivePulse {
  readonly activeCount: number;
  readonly primaryAgentLabel: string;
  readonly primaryAvatarKey?: string;
  readonly actionLabel: string;
  readonly progressCurrent?: number;
  readonly progressTotal?: number;
  readonly extraCount: number;
  readonly completedRecently: boolean;
}

export type HudActiveAgentStatus = "working" | "blocked" | "computer_use";

export interface HudActiveAgentItem {
  readonly id: string;
  readonly label: string;
  readonly status: HudActiveAgentStatus;
  readonly detail?: string;
  readonly machine?: string;
  readonly isRemote?: boolean;
  readonly progressPercent?: number;
  readonly roomId?: string;
  readonly terminal?: { readonly computerId: string; readonly address: string };
}

export type HudQuickPanelMode = "ask" | "dispatch" | "note";

export type HudOpenView = "main" | "action-center" | "running";

export interface HudDecisionFeedback {
  readonly decisionId: string;
  readonly decision: "approve" | "deny";
  readonly title: string;
  readonly requesterName: string;
}

export type HudWorldRadioAction =
  | "toggle"
  | "next"
  | "mute"
  | "open_stage"
  | "break_recall"
  | "dismiss_recall";

export interface HudWorldRadioBreakMode {
  readonly active: boolean;
  readonly watchingCount: number;
  readonly recalled: boolean;
  readonly recallReason?: string;
}

export interface HudWorldRadioState {
  readonly enabled: boolean;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly muted: boolean;
  readonly sourceMode: "world-radio" | "local-ambient";
  readonly airGapped: boolean;
  readonly stationId: string;
  readonly stationName: string;
  readonly city: string;
  readonly countryCode: string;
  readonly localTime: string;
  readonly bitrateKbps?: number;
  readonly icyTitle?: string;
  readonly weatherLabel?: string;
  readonly breakMode?: HudWorldRadioBreakMode;
}

export interface HudSnapshot {
  readonly state: HudIslandVisualState;
  readonly theme: HudThemeMode;
  readonly inset: number;
  readonly anchor: HudAnchorPreset;
  readonly hasCustomPosition: boolean;
  readonly online: boolean;
  readonly statusTone: string;
  readonly statusLabel: string;
  readonly livePulse?: HudLivePulse;
  readonly activeAgents?: readonly HudActiveAgentItem[];
  readonly waitingWorkItemsCount?: number;
  readonly blockedTerminalsCount?: number;
  readonly quickPanelShortcut?: string;
  readonly needsYouItems: readonly HudNeedsYouItem[];
  readonly decisionFeedback?: HudDecisionFeedback;
  readonly dropTargets: readonly HudDropTarget[];
  readonly selectedDropTargetId?: string;
  readonly worldRadio?: HudWorldRadioState;
}

export interface HudSetExpandedOptions {
  readonly collapsedNeedsYouSignature?: string | null;
}

export function needsYouSignature(
  items: readonly Pick<HudNeedsYouItem, "decisionId">[],
): string {
  if (items.length === 0) return "";
  return [...new Set(items.map((item) => item.decisionId))].sort().join(",");
}

export interface HudDecisionRequest {
  readonly decisionId: string;
  readonly expectedVersion: number;
  readonly decision: "approve" | "deny";
  readonly confirmedHighRisk?: boolean;
}

export type HudDecisionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface HudDropHandoffRequest {
  readonly targetRoomId: string;
  readonly filePaths: readonly string[];
  readonly prompt?: string;
}

export type HudDropHandoffResult =
  | { readonly ok: true; readonly targetName: string; readonly count: number }
  | { readonly ok: false; readonly message: string };

export interface HudLocalePayload {
  readonly language: string;
  readonly messages: Readonly<Record<string, readonly [string, unknown]>>;
}

export interface HudOpenTarget {
  readonly roomId?: string;
  readonly terminal?: { readonly computerId: string; readonly address: string };
  readonly decisionId?: string;
  readonly view?: HudOpenView;
}

export interface LingerHudIslandApi {
  readonly platform: "darwin" | "win32" | "linux";
  getSnapshot(): Promise<HudSnapshot>;
  onStateChanged(callback: (snapshot: HudSnapshot) => void): () => void;
  onLanguageChanged(callback: (payload: HudLocalePayload) => void): () => void;
  setExpanded(
    expanded: boolean,
    height?: number,
    options?: HudSetExpandedOptions,
  ): void;
  setDropActive(active: boolean): void;
  focusSelf(): void;
  hide(): void;
  resetPosition(): void;
  openInLinger(target?: HudOpenTarget): void;
  openQuickPanel(mode?: HudQuickPanelMode): void;
  decide(request: HudDecisionRequest): Promise<HudDecisionResult>;
  handoffFiles(request: HudDropHandoffRequest): Promise<HudDropHandoffResult>;
  resolveFilePaths(files: readonly File[]): readonly string[];
  worldRadioAction(action: HudWorldRadioAction): void;
}

export const HUD_ISLAND_IPC = {
  getSnapshot: "hud-island.get-snapshot",
  stateChanged: "hud-island.state-changed",
  languageChanged: "hud-island.language-changed",
  setExpanded: "hud-island.set-expanded",
  setDropActive: "hud-island.set-drop-active",
  focusSelf: "hud-island.focus-self",
  hide: "hud-island.hide",
  resetPosition: "hud-island.reset-position",
  openInLinger: "hud-island.open-in-linger",
  openQuickPanel: "hud-island.open-quick-panel",
  decide: "hud-island.decide",
  handoffFiles: "hud-island.handoff-files",
  worldRadioAction: "hud-island.world-radio-action",
} as const;
