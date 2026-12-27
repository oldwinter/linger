import type { OptionalPackState } from "./optional-packs-api.js";

export type OpenKitchenSessionState =
  | "idle"
  | "browsing"
  | "needs_takeover"
  | "user_taking_over"
  | "resuming"
  | "stopped"
  | "airgap_blocked"
  | "pack_required"
  | "error";

export type OpenKitchenBlockerKind =
  | "login_form"
  | "qr_code"
  | "passkey_sso"
  | "two_factor"
  | "captcha";

export interface OpenKitchenBlocker {
  readonly kind: OpenKitchenBlockerKind;
  readonly domain: string;
  readonly displayUrl: string;
  readonly reasonCode: string;
  readonly detectedAt: string;
}

export interface OpenKitchenCursor {
  readonly x: number;
  readonly y: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly action: string;
  readonly label?: string;
  readonly seq: number;
}

export type OpenKitchenSessionSourceKind = "browser" | "cua";

export type OpenKitchenFeedStatus =
  | "live"
  | "input_yield"
  | "watchdog_timeout"
  | "paused";

export interface WatchPipScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeCuaPipState {
  readonly supported: boolean;
  readonly active: boolean;
  readonly visible: boolean;
  readonly taskCount: number;
  readonly corner?: number;
  readonly bounds?: WatchPipScreenRect;
}

export interface WatchPipDaemonPolicyPatch {
  readonly autoShow?: boolean;
  readonly alwaysOnTop?: boolean;
  readonly hideInFullscreen?: boolean;
  readonly contentProtection?: boolean;
  readonly locked?: boolean;
  readonly privacyVeil?: boolean;
  readonly privacyReason?: string;
  readonly airgapPaused?: boolean;
  readonly avoidRect?: WatchPipScreenRect;
  readonly clearAvoidRect?: boolean;
  readonly watchPipVisible?: boolean;
  readonly nativePipCapable?: boolean;
}

export interface OpenKitchenSessionView {
  readonly sessionId: string;
  readonly agentId?: string;
  readonly roomId?: string;
  readonly runRef?: string;
  readonly taskId?: string;
  readonly sourceKind?: OpenKitchenSessionSourceKind;
  readonly appName?: string;
  readonly bundleId?: string;
  readonly state: OpenKitchenSessionState;
  readonly pageTitle?: string;
  readonly displayUrl?: string;
  readonly domain?: string;
  readonly stepKind?: string;
  readonly stepSummary?: string;
  readonly cursor?: OpenKitchenCursor;
  readonly blocker?: OpenKitchenBlocker;
  readonly frameSeq: number;
  readonly frameDataUrl?: string;
  readonly frameWidth?: number;
  readonly frameHeight?: number;
  readonly canTakeOver: boolean;
  readonly interactive: boolean;
  readonly isolated: boolean;
  readonly browserEnvId?: string;
  readonly browserEnvName?: string;
  readonly browserEnvColor?: string;
  readonly updatedAt: string;
  readonly errorMessage?: string;
  readonly takeoverCount?: number;
  readonly envColor?: string;
  readonly envLabel?: string;
  readonly vaultFillActive?: boolean;
  readonly feedStatus?: OpenKitchenFeedStatus;
  readonly feedDegraded?: boolean;
  readonly inputYieldUntil?: string;
}

export type CuaHumanTakeoverResumeDelaySeconds = 0 | 2 | 3 | 5 | 10;

export type CuaHumanTakeoverInputKind = "pointer" | "keyboard" | "scroll";

export type CuaHumanTakeoverStatus =
  | "idle"
  | "monitoring"
  | "paused_countdown"
  | "paused_manual"
  | "resuming";

export type CuaHumanTakeoverListenerHealth =
  | "idle"
  | "active"
  | "degraded"
  | "unavailable";

export interface CuaHumanTakeoverPreferences {
  readonly enabled: boolean;
  readonly resumeDelaySeconds: CuaHumanTakeoverResumeDelaySeconds;
}

export interface CuaHumanTakeoverHintCapsule {
  readonly capsuleId?: string;
  readonly pauseId?: string;
  readonly roomId?: string;
  readonly agentId?: string;
  readonly appBundleId?: string;
  readonly appName?: string;
  readonly windowTitlePattern?: string;
  readonly summary?: string;
  readonly sensitiveSkipped: boolean;
  readonly createdAt?: string;
  readonly expiresAt?: string;
}

export interface CuaHumanTakeoverCapsuleOutcome {
  readonly pauseId?: string;
  readonly roomId?: string;
  readonly sensitiveSkipped: boolean;
  readonly hasCapsule: boolean;
  readonly updatedAt?: string;
}

export interface CuaTakeoverHintEntry {
  readonly id: string;
  readonly appBundleId: string;
  readonly appName?: string;
  readonly windowTitlePattern: string;
  readonly conciseHint: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly useCount: number;
}

export interface CuaHumanTakeoverRoomState {
  readonly status: CuaHumanTakeoverStatus;
  readonly paused: boolean;
  readonly manualHold: boolean;
  readonly pauseId?: string;
  readonly faultStopToken?: string;
  readonly remainingMs: number;
  readonly lastInputKind?: CuaHumanTakeoverInputKind;
  readonly activeOperations: number;
  readonly pendingCapsule?: CuaHumanTakeoverHintCapsule;
  readonly lastCapsuleOutcome?: CuaHumanTakeoverCapsuleOutcome;
}

export interface CuaHumanTakeoverState {
  readonly daemonInstanceId?: string;
  readonly stateSeq?: number;
  readonly pauseId?: string;
  readonly faultStopToken?: string;
  readonly status: CuaHumanTakeoverStatus;
  readonly paused: boolean;
  readonly manualHold: boolean;
  readonly remainingMs: number;
  readonly resumeDelayMs: number;
  readonly lastInputKind?: CuaHumanTakeoverInputKind;
  readonly activeOperations: number;
  readonly activeRoomIds?: readonly string[];
  readonly pausedRoomIds?: readonly string[];
  readonly roomPauseIds?: Readonly<Record<string, string>>;
  readonly roomStates?: Readonly<Record<string, CuaHumanTakeoverRoomState>>;
  readonly activeOperationIds?: readonly string[];
  readonly monitorGeneration?: number;
  readonly listenerHealth?: CuaHumanTakeoverListenerHealth;
  readonly listenerDegraded?: boolean;
  readonly listenerDegradedReason?: string;
  readonly pendingCapsule?: CuaHumanTakeoverHintCapsule;
  readonly lastCapsuleOutcome?: CuaHumanTakeoverCapsuleOutcome;
  readonly pausedAt?: string;
  readonly updatedAt: string;
}

export interface OpenKitchenSnapshot {
  readonly daemonInstanceId?: string;
  readonly stateSeq?: number;
  readonly available: boolean;
  readonly packInstalled: boolean;
  readonly packState?: OptionalPackState;
  readonly airgapEnabled: boolean;
  readonly activeSessionId?: string;
  readonly sessions: readonly OpenKitchenSessionView[];
  readonly nativeCuaPip?: NativeCuaPipState;
  readonly humanTakeover?: CuaHumanTakeoverState;
  readonly humanTakeoverPrefs?: CuaHumanTakeoverPreferences;
  readonly updatedAt: string;
}

export type OpenKitchenTakeoverInput =
  | {
      readonly type:
        | "click"
        | "double_click"
        | "move"
        | "scroll"
        | "type"
        | "key";
      readonly x?: number;
      readonly y?: number;
      readonly deltaX?: number;
      readonly deltaY?: number;
      readonly button?: "left" | "right" | "middle";
      readonly text?: string;
      readonly key?: string;
    }
  | {
      readonly type: "human_takeover_prefs";
      readonly enabled?: boolean;
      readonly resumeDelaySeconds?: CuaHumanTakeoverResumeDelaySeconds;
    }
  | {
      readonly type: "human_takeover_control";
      readonly action: "resume_now" | "keep_control" | "stop_control";
      readonly pauseId?: string;
      readonly roomId?: string;
      readonly scope?: "room" | "device";
      readonly reason?: "listener_unavailable";
      readonly faultStopToken?: string;
      readonly monitorGeneration?: number;
    }
  | {
      readonly type: "human_takeover_hint_action";
      readonly action: "remember" | "dismiss" | "list" | "delete" | "clear_all";
      readonly capsuleId?: string;
      readonly hintId?: string;
      readonly roomId?: string;
      readonly agentId?: string;
    };

export interface OpenKitchenProfileSite {
  readonly domain: string;
  readonly origin: string;
  readonly lastVisitedAt?: string;
  readonly cookieCount: number;
  readonly activeSession: boolean;
}

export type BrowserEnvironmentColor =
  | "blue"
  | "green"
  | "orange"
  | "red"
  | "purple"
  | "pink"
  | "teal"
  | "yellow";

export interface BrowserEnvironment {
  readonly id: string;
  readonly name: string;
  readonly color: BrowserEnvironmentColor | "neutral";
  readonly isDefault: boolean;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface BrowserEnvironmentsSnapshot {
  readonly defaultEnvId: string;
  readonly environments: readonly BrowserEnvironment[];
}

export interface BrowserEnvActionResult {
  readonly ok: boolean;
  readonly environment?: BrowserEnvironment;
  readonly snapshot?: BrowserEnvironmentsSnapshot;
  readonly error?: string;
  readonly code?: string;
}

export interface BrowserEnvCookieImportPreview {
  readonly envId: string;
  readonly domain: string;
  readonly format: string;
  readonly validCount: number;
  readonly rejectedCount: number;
  readonly rejectedDomains?: readonly string[];
  readonly cookieNames?: readonly string[];
  readonly canImport: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface BrowserEnvCookieImportResult {
  readonly ok: boolean;
  readonly envId?: string;
  readonly domain?: string;
  readonly format?: string;
  readonly importedCount?: number;
  readonly appliedLive?: boolean;
  readonly profileSites?: OpenKitchenProfileSitesSnapshot;
  readonly error?: string;
  readonly code?: string;
}

export interface OpenKitchenProfileSitesSnapshot {
  readonly envId?: string;
  readonly profileIsolated: boolean;
  readonly sites: readonly OpenKitchenProfileSite[];
}

export interface OpenKitchenActionResult {
  readonly ok: boolean;
  readonly snapshot?: OpenKitchenSnapshot;
  readonly hint?: CuaTakeoverHintEntry;
  readonly hints?: readonly CuaTakeoverHintEntry[];
  readonly error?: string;
  readonly code?: string;
}

export interface OpenKitchenProfileActionResult {
  readonly ok: boolean;
  readonly profileSites?: OpenKitchenProfileSitesSnapshot;
  readonly error?: string;
  readonly code?: string;
}

export interface DesktopOpenKitchenApi {
  getState(options?: {
    readonly includeFrame?: boolean;
    readonly minSeq?: number;
  }): Promise<OpenKitchenSnapshot | null>;
  subscribe(callback: (snapshot: OpenKitchenSnapshot) => void): () => void;
  setWatching(
    sessionId: string,
    watching: boolean,
  ): Promise<OpenKitchenActionResult>;
  startTakeover(sessionId: string): Promise<OpenKitchenActionResult>;
  resumeTakeover(sessionId: string): Promise<OpenKitchenActionResult>;
  sendTakeoverInput(
    sessionId: string,
    input: OpenKitchenTakeoverInput,
  ): Promise<OpenKitchenActionResult>;
  stopSession(sessionId: string): Promise<OpenKitchenActionResult>;
  listProfileSites(envId?: string): Promise<OpenKitchenProfileSitesSnapshot>;
  clearSiteSession(
    domain: string,
    envId?: string,
  ): Promise<OpenKitchenProfileActionResult>;
  clearAllSessions(envId?: string): Promise<OpenKitchenProfileActionResult>;
  listEnvironments(): Promise<BrowserEnvironmentsSnapshot>;
  createEnvironment(input: {
    readonly name: string;
    readonly color: BrowserEnvironmentColor;
  }): Promise<BrowserEnvActionResult>;
  updateEnvironment(input: {
    readonly id: string;
    readonly name: string;
    readonly color: BrowserEnvironmentColor;
  }): Promise<BrowserEnvActionResult>;
  deleteEnvironment(id: string): Promise<BrowserEnvActionResult>;
  previewCookieImport(input: {
    readonly envId: string;
    readonly domain: string;
    readonly rawText: string;
  }): Promise<BrowserEnvCookieImportPreview>;
  importCookies(input: {
    readonly envId: string;
    readonly domain: string;
    readonly rawText: string;
  }): Promise<BrowserEnvCookieImportResult>;
}

export const OPEN_KITCHEN_IPC = {
  openKitchenGetState: "open-kitchen.get-state",
  openKitchenSubscribe: "open-kitchen.subscribe",
  openKitchenUnsubscribe: "open-kitchen.unsubscribe",
  openKitchenEvent: "open-kitchen.event",
  openKitchenSetWatching: "open-kitchen.set-watching",
  openKitchenStartTakeover: "open-kitchen.start-takeover",
  openKitchenResumeTakeover: "open-kitchen.resume-takeover",
  openKitchenSendInput: "open-kitchen.send-input",
  openKitchenStopSession: "open-kitchen.stop-session",
  openKitchenListProfileSites: "open-kitchen.list-profile-sites",
  openKitchenClearSiteSession: "open-kitchen.clear-site-session",
  openKitchenClearAllSessions: "open-kitchen.clear-all-sessions",
  openKitchenListEnvironments: "open-kitchen.list-environments",
  openKitchenCreateEnvironment: "open-kitchen.create-environment",
  openKitchenUpdateEnvironment: "open-kitchen.update-environment",
  openKitchenDeleteEnvironment: "open-kitchen.delete-environment",
  openKitchenPreviewCookieImport: "open-kitchen.preview-cookie-import",
  openKitchenImportCookies: "open-kitchen.import-cookies",
} as const;
