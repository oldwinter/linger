// Contract between the unified Quick Panel window (app://quick-note) and the
// main process. The window supports Ask Another Me (ephemeral Side Chat with
// configurable reasoning effort), Dispatch Task (Another Me primary config),
// and Quick Note (today's Pocket Note) without ever seeing the server session.

export type QuickPanelMode = "ask" | "dispatch" | "note";

export type QuickPanelPlacementChoice = "cursor" | "focused" | number;

export interface QuickPanelDisplayState {
  readonly choice: QuickPanelPlacementChoice;
  readonly displays: readonly {
    readonly id: number;
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly primary: boolean;
  }[];
  readonly unavailable?: { readonly label?: string; readonly index?: number };
}

export type QuickPanelRunStatus =
  | "queued"
  | "working"
  | "thinking"
  | "waiting_background"
  | "idle"
  | "failed";

export type QuickNoteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface QuickPanelRecentItem {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly runState: "running" | "idle";
  readonly preview?: string;
}

export interface QuickPanelContext {
  readonly connected: boolean;
  readonly signedIn: boolean;
  readonly anotherMeAvailable: boolean;
  readonly anotherMeName: string;
  readonly anotherMeRoomId?: string;
  readonly runtimeType?: string;
  readonly model?: string;
  readonly primaryReasoningEffort?: string;
  readonly allowedReasoningEfforts: readonly string[];
  readonly askReasoningEffort: string;
  readonly recentQuickAsks: readonly QuickPanelRecentItem[];
  readonly error?: string;
}

export interface QuickPanelAskMessage {
  readonly id: string;
  readonly authorKind: "human" | "agent";
  readonly authorName: string;
  readonly body: string;
  readonly createdAt: string;
  readonly cardTitle?: string;
}

export interface QuickPanelAskSnapshot {
  readonly sideChatId: string;
  readonly title: string;
  readonly reasoningEffortOverride?: string;
  readonly runStatus: QuickPanelRunStatus;
  readonly activityTitle?: string;
  readonly error?: string;
  readonly messages: readonly QuickPanelAskMessage[];
}

export type QuickPanelAskResult =
  | { readonly ok: true; readonly snapshot: QuickPanelAskSnapshot }
  | { readonly ok: false; readonly message: string };

export type QuickPanelDispatchResult =
  | {
      readonly ok: true;
      readonly sideChatId: string;
      readonly title: string;
    }
  | { readonly ok: false; readonly message: string };

export type QuickPanelPromoteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface QuickNoteLocalePayload {
  readonly language: string;
  readonly messages: Readonly<Record<string, readonly [string, unknown]>>;
}

export interface QuickPanelAskStartInput {
  readonly prompt: string;
  readonly reasoningEffort?: string;
}

export interface QuickPanelAskFollowUpInput {
  readonly sideChatId: string;
  readonly prompt: string;
}

export type QuickPanelSurface = "vibrant" | "translucent" | "solid";

export interface LingerQuickNoteApi {
  readonly placementLabels: typeof import("../i18n/locales/quick-panel-display.json");
  readonly platform: "darwin" | "win32" | "linux";
  readonly surface?: QuickPanelSurface;
  readonly shadowInset?: number;
  submit(text: string): Promise<QuickNoteResult>;
  cancel(): void;
  cancelAutoClose(): void;
  setAutoClosePaused(paused: boolean): void;
  onLanguageChanged(
    callback: (payload: QuickNoteLocalePayload) => void,
  ): () => void;
  // Unified Quick Panel extensions (optional on minimal test mocks).
  getContext?(): Promise<QuickPanelContext>;
  setAskEffort?(
    effort: string,
  ): Promise<{ readonly askReasoningEffort: string }>;
  askStart?(input: QuickPanelAskStartInput): Promise<QuickPanelAskResult>;
  askFollowUp?(input: QuickPanelAskFollowUpInput): Promise<QuickPanelAskResult>;
  askOpenRecent?(sideChatId: string): Promise<QuickPanelAskResult>;
  askPromote?(sideChatId: string): Promise<QuickPanelPromoteResult>;
  askStopPolling?(): void;
  dispatch?(prompt: string): Promise<QuickPanelDispatchResult>;
  openRoom?(roomId: string): void;
  startPointChat?(): void;
  getPlacement(): Promise<QuickPanelDisplayState>;
  setPlacement(choice: QuickPanelPlacementChoice): Promise<void>;
  onPlacementChanged(
    callback: (state: QuickPanelDisplayState) => void,
  ): () => void;
  resize?(height: number): void;
  onModeChanged?(callback: (mode: QuickPanelMode) => void): () => void;
  onAskSnapshot?(
    callback: (snapshot: QuickPanelAskSnapshot) => void,
  ): () => void;
}

export const QUICK_NOTE_IPC = {
  getPlacement: "quick-note.get-placement",
  setPlacement: "quick-note.set-placement",
  placementChanged: "quick-note.placement-changed",
  submit: "quick-note.submit",
  cancel: "quick-note.cancel",
  cancelAutoClose: "quick-note.cancel-auto-close",
  setAutoClosePaused: "quick-note.set-auto-close-paused",
  languageChanged: "quick-note.language-changed",
  modeChanged: "quick-note.mode-changed",
  getContext: "quick-note.get-context",
  setAskEffort: "quick-note.set-ask-effort",
  askStart: "quick-note.ask-start",
  askFollowUp: "quick-note.ask-follow-up",
  askOpenRecent: "quick-note.ask-open-recent",
  askPromote: "quick-note.ask-promote",
  askStopPolling: "quick-note.ask-stop-polling",
  askSnapshot: "quick-note.ask-snapshot",
  dispatch: "quick-note.dispatch",
  openRoom: "quick-note.open-room",
  startPointChat: "quick-note.start-point-chat",
  resize: "quick-note.resize",
} as const;
