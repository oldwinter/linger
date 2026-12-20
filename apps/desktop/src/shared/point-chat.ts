export const POINT_CHAT_DEFAULT_SHORTCUT = "CommandOrControl+Alt+Shift+Space";
export const DEFAULT_POINT_CHAT_ACCELERATOR = POINT_CHAT_DEFAULT_SHORTCUT;
export const POINT_CHAT_CONTEXT_PREFIX = "<!-- lingerx:point-chat:v1 ";
export const POINT_CHAT_CONTEXT_SUFFIX = " -->";

export type PointChatPlatform = "darwin" | "win32" | "linux";
export type PointChatSurface = "vibrant" | "translucent" | "solid";
export type PointChatCaptureMode = "element" | "window" | "region";
export type PointChatStage = "idle" | "picking" | "composer" | "chat";
export type PointChatMatchQuality =
  | "exact"
  | "geometry"
  | "window_fallback"
  | "ambiguous";

export interface PointChatBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PointChatHoverPayload {
  readonly found: boolean;
  readonly mode: "element" | "window";
  readonly token?: string;
  readonly windowId?: number;
  readonly bounds: PointChatBounds;
  readonly windowBounds?: PointChatBounds;
  readonly matchQuality?: PointChatMatchQuality;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appIconDataUrl?: string;
  readonly windowTitle?: string;
  readonly role?: string;
  readonly label: string;
  readonly isSecure: boolean;
  readonly scopeDepth: number;
  readonly maxScopeDepth: number;
}

export interface PointChatTargetCapture {
  readonly captureId: string;
  readonly capturedAt: string;
  readonly mode: PointChatCaptureMode;
  readonly bounds: PointChatBounds;
  readonly displayId: string;
  readonly displayBounds: PointChatBounds;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appIconDataUrl?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly label: string;
  readonly text?: string;
  readonly selectedText?: string;
  readonly surrounding?: string;
  readonly scopeDepth: number;
  readonly maxScopeDepth: number;
  readonly isSecure: boolean;
  readonly redactedFieldCount: number;
  readonly secretPatternsRedacted: number;
  readonly screenshotDataUrl?: string;
  readonly screenshotByteLength?: number;
  readonly screenshotUnavailableReason?:
    | "permission_denied"
    | "secure_field"
    | "capture_failed"
    | "disabled_by_user"
    | "text_only_model";
}

export interface PointChatAgentOption {
  readonly actorId: string;
  readonly displayName: string;
  readonly avatarKey?: string;
  readonly isAnotherMe: boolean;
  readonly modelId?: string;
  readonly modelLabel: string;
  readonly isLocal: boolean;
  readonly supportsVision: boolean | "unknown";
  readonly blockedByAirgap: boolean;
}

export interface PointChatSettings {
  readonly enabled: boolean;
  readonly shortcut: string;
  readonly includeScreenshot: boolean;
  readonly includeSurroundingContext: boolean;
  readonly defaultAgentActorId: string;
}

export const DEFAULT_POINT_CHAT_SETTINGS: PointChatSettings = {
  enabled: true,
  shortcut: POINT_CHAT_DEFAULT_SHORTCUT,
  includeScreenshot: true,
  includeSurroundingContext: true,
  defaultAgentActorId: "another-me",
};

export interface PointChatSettingsPatch {
  readonly enabled?: boolean;
  readonly shortcut?: string;
  readonly includeScreenshot?: boolean;
  readonly includeSurroundingContext?: boolean;
  readonly defaultAgentActorId?: string;
}

export interface PointChatSettingsState {
  readonly settings: PointChatSettings;
  readonly shortcutRegistered: boolean;
  readonly shortcutError?: string;
  readonly coreModuleSuspended: boolean;
}

export type PointChatActivityKind =
  | "thinking"
  | "read"
  | "search"
  | "browse"
  | "command"
  | "file_change"
  | "image"
  | "delegation"
  | "response";

export interface PointChatCaptureSummary {
  readonly mode: PointChatCaptureMode;
  readonly appName: string;
  readonly appIconDataUrl?: string;
  readonly label?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly text?: string;
  readonly surrounding?: string;
  readonly isSecure?: boolean;
  readonly screenshotAttached?: boolean;
  readonly screenshotDataUrl?: string;
}

export interface PointChatTurnMessage {
  readonly id: string;
  readonly role: "human" | "agent";
  readonly body: string;
  readonly createdAt: string;
  readonly captureSummary?: PointChatCaptureSummary;
}

export interface PointChatOverlayState {
  readonly active: boolean;
  readonly stage: "picking" | "locked";
  readonly theme: "light" | "dark";
  readonly platform: PointChatPlatform;
  readonly displayId: string;
  readonly displayBounds: PointChatBounds;
  readonly scaleFactor: number;
  readonly accessibilityGranted: boolean;
  readonly screenRecordingGranted: boolean;
  readonly lockedBounds: PointChatBounds | null;
  readonly lockedMode: PointChatCaptureMode | null;
  readonly hover: PointChatHoverPayload | null;
}

export interface PointChatCardState {
  readonly stage: PointChatStage;
  readonly theme: "light" | "dark";
  readonly platform: PointChatPlatform;
  readonly surface: PointChatSurface;
  readonly shadowInset: number;
  readonly connected: boolean;
  readonly signedIn: boolean;
  readonly airgapEnabled: boolean;
  readonly accessibilityGranted: boolean;
  readonly screenRecordingGranted: boolean;
  readonly screenRecordingRelaunchRequired: boolean;
  readonly voiceAvailable: boolean;
  readonly capture: PointChatTargetCapture | null;
  readonly includeScreenshot: boolean;
  readonly includeSurrounding: boolean;
  readonly agents: readonly PointChatAgentOption[];
  readonly selectedAgentActorId: string;
  readonly sideChatId: string | null;
  readonly messages: readonly PointChatTurnMessage[];
  readonly activeRun: {
    readonly runId: string;
    readonly status: "queued" | "running";
    readonly activityKind: PointChatActivityKind;
    readonly activityLabel: string;
  } | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface PointChatLocalePayload {
  readonly language: string;
  readonly messages: Readonly<Record<string, readonly [string, unknown]>>;
}

export interface PointChatEnvelopeV1 {
  readonly v: 1;
  readonly untrustedScreenContext: true;
  readonly mode: PointChatCaptureMode;
  readonly app: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly label?: string;
  readonly text?: string;
  readonly surrounding?: string;
  readonly bounds?: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  readonly isSecure?: boolean;
  readonly screenshotAttached?: boolean;
}

export interface DesktopPointChatApi {
  getSettings(): Promise<PointChatSettingsState>;
  updateSettings(
    patch: PointChatSettingsPatch,
  ): Promise<PointChatSettingsState>;
  startSession(): Promise<{ readonly ok: boolean; readonly error?: string }>;
}

export interface LingerPointChatOverlayApi {
  readonly platform: PointChatPlatform;
  getState(): Promise<PointChatOverlayState>;
  onState(cb: (state: PointChatOverlayState) => void): () => void;
  onLanguageChanged(cb: (payload: PointChatLocalePayload) => void): () => void;
  hoverAt(input: {
    x: number;
    y: number;
  }): Promise<PointChatHoverPayload | null>;
  adjustScope(input: {
    token?: string;
    delta: -1 | 1;
  }): Promise<PointChatHoverPayload | null>;
  commitElement(input: {
    token?: string;
    x: number;
    y: number;
    bounds: PointChatBounds;
    mode: "element" | "window";
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  commitRegion(input: {
    bounds: PointChatBounds;
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  openPermission(kind: "accessibility" | "screen_recording"): Promise<void>;
  cancel(): void;
}

export interface LingerPointChatCardApi {
  readonly platform: PointChatPlatform;
  readonly surface: PointChatSurface;
  readonly shadowInset: number;
  getState(): Promise<PointChatCardState>;
  onState(cb: (state: PointChatCardState) => void): () => void;
  onLanguageChanged(cb: (payload: PointChatLocalePayload) => void): () => void;
  selectAgent(actorId: string): Promise<void>;
  toggleOption(patch: {
    includeScreenshot?: boolean;
    includeSurrounding?: boolean;
  }): Promise<void>;
  submit(input: {
    prompt: string;
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  cancelRun(): Promise<void>;
  repoint(): Promise<void>;
  openInMain(): Promise<{ readonly ok: boolean; readonly error?: string }>;
  signIn(): void;
  openPermission(
    kind: "accessibility" | "screen_recording" | "microphone",
  ): Promise<void>;
  armDictation(): Promise<boolean>;
  openExternalUrl(url: string): Promise<boolean>;
  transcribeWav(input: {
    audioWavBase64: string;
    language?: string;
  }): Promise<
    | { readonly ok: true; readonly transcript: string }
    | { readonly ok: false; readonly error: string }
  >;
  resize(size: { width?: number; height: number }): void;
  close(): void;
}

export const POINT_CHAT_IPC = {
  getSettings: "point-chat.settings.get",
  updateSettings: "point-chat.settings.update",
  startSession: "point-chat.session.start",
  overlayGetState: "point-chat.overlay.get-state",
  overlayState: "point-chat.overlay.state",
  overlayLanguageChanged: "point-chat.overlay.language-changed",
  overlayHover: "point-chat.overlay.hover",
  overlayScopeDelta: "point-chat.overlay.scope-delta",
  overlayCommitElement: "point-chat.overlay.commit-element",
  overlayCommitRegion: "point-chat.overlay.commit-region",
  overlayOpenPermission: "point-chat.overlay.open-permission",
  overlayCancel: "point-chat.overlay.cancel",
  cardGetState: "point-chat.card.get-state",
  cardState: "point-chat.card.state",
  cardLanguageChanged: "point-chat.card.language-changed",
  cardSelectAgent: "point-chat.card.select-agent",
  cardToggleOption: "point-chat.card.toggle-option",
  cardSubmit: "point-chat.card.submit",
  cardCancelRun: "point-chat.card.cancel-run",
  cardRepoint: "point-chat.card.repoint",
  cardOpenInMain: "point-chat.card.open-in-main",
  cardSignIn: "point-chat.card.sign-in",
  cardOpenPermission: "point-chat.card.open-permission",
  cardArmDictation: "point-chat.card.arm-dictation",
  cardOpenExternalUrl: "point-chat.card.open-external-url",
  cardTranscribeWav: "point-chat.card.transcribe-wav",
  cardResize: "point-chat.card.resize",
  cardClose: "point-chat.card.close",
} as const;
