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

export interface OpenKitchenSessionView {
  readonly sessionId: string;
  readonly agentId?: string;
  readonly roomId?: string;
  readonly runRef?: string;
  readonly taskId?: string;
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
  readonly updatedAt: string;
  readonly errorMessage?: string;
  readonly takeoverCount?: number;
}

export interface OpenKitchenSnapshot {
  readonly available: boolean;
  readonly packInstalled: boolean;
  readonly packState?: OptionalPackState;
  readonly airgapEnabled: boolean;
  readonly activeSessionId?: string;
  readonly sessions: readonly OpenKitchenSessionView[];
  readonly updatedAt: string;
}

export interface OpenKitchenTakeoverInput {
  readonly type: "click" | "double_click" | "move" | "scroll" | "type" | "key";
  readonly x?: number;
  readonly y?: number;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly button?: "left" | "right" | "middle";
  readonly text?: string;
  readonly key?: string;
}

export interface OpenKitchenProfileSite {
  readonly domain: string;
  readonly origin: string;
  readonly lastVisitedAt?: string;
  readonly cookieCount: number;
  readonly activeSession: boolean;
}

export interface OpenKitchenProfileSitesSnapshot {
  readonly profileIsolated: boolean;
  readonly sites: readonly OpenKitchenProfileSite[];
}

export interface OpenKitchenActionResult {
  readonly ok: boolean;
  readonly snapshot?: OpenKitchenSnapshot;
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
  listProfileSites(): Promise<OpenKitchenProfileSitesSnapshot>;
  clearSiteSession(domain: string): Promise<OpenKitchenProfileActionResult>;
  clearAllSessions(): Promise<OpenKitchenProfileActionResult>;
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
} as const;
