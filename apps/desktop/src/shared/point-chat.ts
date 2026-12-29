export const POINT_CHAT_DEFAULT_SHORTCUT = "CommandOrControl+Alt+Shift+Space";
export const DEFAULT_POINT_CHAT_ACCELERATOR = POINT_CHAT_DEFAULT_SHORTCUT;
export const POINT_CHAT_CONTEXT_PREFIX = "<!-- lingerx:point-chat:v1 ";
export const POINT_CHAT_CONTEXT_SUFFIX = " -->";

export const POINT_CHAT_MIN_OPACITY = 0.65;
export const POINT_CHAT_MAX_OPACITY = 1.0;
export const POINT_CHAT_MAX_QUICK_ACTIONS = 20;
export const POINT_CHAT_MAX_ACTION_LABEL_CHARS = 48;
export const POINT_CHAT_MAX_ACTION_PROMPT_CHARS = 2000;
export const POINT_CHAT_MAX_PRIVACY_EXCLUSIONS = 50;
export const POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS = 160;

export const POINT_CHAT_AUTO_CLOSE_MODES = [
  "off",
  "idle-stage1",
  "idle-all",
] as const;
export type PointChatAutoCloseOnBlur =
  (typeof POINT_CHAT_AUTO_CLOSE_MODES)[number];

export const POINT_CHAT_REASONING_EFFORTS = [
  "default",
  "low",
  "medium",
  "high",
] as const;
export type PointChatReasoningEffort =
  (typeof POINT_CHAT_REASONING_EFFORTS)[number];

export const POINT_CHAT_QUICK_ACTION_ICONS = [
  "sparkles",
  "list",
  "translate",
  "wrench",
  "copy",
  "note",
  "code",
  "search",
  "shield",
  "bolt",
] as const;
export type PointChatQuickActionIcon =
  (typeof POINT_CHAT_QUICK_ACTION_ICONS)[number];

export const POINT_CHAT_QUICK_ACTION_KINDS = [
  "prompt",
  "local_copy",
  "local_note",
] as const;
export type PointChatQuickActionKind =
  (typeof POINT_CHAT_QUICK_ACTION_KINDS)[number];

export const POINT_CHAT_QUICK_ACTION_SUBMIT_MODES = ["send", "fill"] as const;
export type PointChatQuickActionSubmitMode =
  (typeof POINT_CHAT_QUICK_ACTION_SUBMIT_MODES)[number];

export const POINT_CHAT_PRIVACY_EXCLUSION_POLICIES = [
  "no_screenshot",
  "block_all",
] as const;
export type PointChatPrivacyExclusionPolicy =
  (typeof POINT_CHAT_PRIVACY_EXCLUSION_POLICIES)[number];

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

export interface PointChatCardSize {
  readonly width: number;
  readonly height: number;
}

export interface PointChatQuickAction {
  readonly id: string;
  readonly kind: PointChatQuickActionKind;
  readonly label: string;
  readonly icon: PointChatQuickActionIcon;
  readonly enabled: boolean;
  readonly builtIn?: boolean;
  readonly prompt?: string;
  readonly submitMode?: PointChatQuickActionSubmitMode;
  readonly targetAgentActorId?: string;
  readonly reasoningEffort?: PointChatReasoningEffort;
}

export interface PointChatPrivacyExclusion {
  readonly id: string;
  readonly pattern: string;
  readonly policy: PointChatPrivacyExclusionPolicy;
}

export const DEFAULT_POINT_CHAT_QUICK_ACTIONS: readonly PointChatQuickAction[] =
  [
    {
      id: "explain",
      kind: "prompt",
      label: "",
      icon: "sparkles",
      enabled: true,
      builtIn: true,
      prompt: "",
      submitMode: "send",
    },
    {
      id: "summarize",
      kind: "prompt",
      label: "",
      icon: "list",
      enabled: true,
      builtIn: true,
      prompt: "",
      submitMode: "send",
    },
    {
      id: "translate",
      kind: "prompt",
      label: "",
      icon: "translate",
      enabled: true,
      builtIn: true,
      prompt: "",
      submitMode: "send",
    },
    {
      id: "fix",
      kind: "prompt",
      label: "",
      icon: "wrench",
      enabled: true,
      builtIn: true,
      prompt: "",
      submitMode: "send",
    },
    {
      id: "copy_capture",
      kind: "local_copy",
      label: "",
      icon: "copy",
      enabled: true,
      builtIn: true,
    },
    {
      id: "save_note",
      kind: "local_note",
      label: "",
      icon: "note",
      enabled: false,
      builtIn: true,
    },
  ];

export function clampPointChatOpacity(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return POINT_CHAT_MAX_OPACITY;
  }
  const rounded = Math.round(value * 100) / 100;
  return Math.min(
    POINT_CHAT_MAX_OPACITY,
    Math.max(POINT_CHAT_MIN_OPACITY, rounded),
  );
}

export function strictestPointChatPrivacyPolicy(
  a: PointChatPrivacyExclusionPolicy | null | undefined,
  b: PointChatPrivacyExclusionPolicy | null | undefined,
): PointChatPrivacyExclusionPolicy | null {
  if (a === "block_all" || b === "block_all") return "block_all";
  if (a === "no_screenshot" || b === "no_screenshot") return "no_screenshot";
  return null;
}

export function normalizeAndValidatePointChatExclusionPattern(raw: string):
  | {
      readonly ok: true;
      readonly rawNormalized: string;
      readonly normalized: string;
    }
  | {
      readonly ok: false;
      readonly reason: "empty" | "too_short" | "too_long";
    } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.length > POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS) {
    return { ok: false, reason: "too_long" };
  }
  const rawNormalized = trimmed.toLowerCase();
  const normalized = rawNormalized.replace(/\.(?:app|exe)$/u, "").trim();
  if (!normalized) return { ok: false, reason: "empty" };
  // Reject bare punctuation, symbol-only patterns (`**`, `!!`), or
  // single-character tokens that would over-match apps.
  const meaningful = normalized.replace(/[^\p{L}\p{N}]+/gu, "");
  if (Array.from(meaningful).length < 2) {
    return { ok: false, reason: "too_short" };
  }
  return { ok: true, rawNormalized, normalized };
}

const CODE_OR_TERMINAL_APP_PATTERNS = [
  /terminal/iu,
  /iterm/iu,
  /ghostty/iu,
  /warp/iu,
  /alacritty/iu,
  /wezterm/iu,
  /kitty/iu,
  /hyper/iu,
  /powershell/iu,
  /\bcmd\b/iu,
  /visual\s*studio\s*code/iu,
  /\bvscode\b/iu,
  /\bcursor\b/iu,
  /\bxcode\b/iu,
  /\bzed\b/iu,
  /intellij|pycharm|webstorm|goland|clion|rider|phpstorm|datagrip|android\s*studio/iu,
  /windsurf/iu,
  /sublime\s*text/iu,
  /neovim|nvim|vim/iu,
] as const;

const CODE_OR_TERMINAL_BUNDLE_PREFIXES = [
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "com.mitchellh.ghostty",
  "dev.warp.warp-stable",
  "org.alacritty",
  "com.github.wez.wezterm",
  "net.kovidgoyal.kitty",
  "com.microsoft.vscode",
  "com.todesktop.230313mzl4w4u92",
  "com.apple.dt.xcode",
  "dev.zed.zed",
  "com.jetbrains.",
] as const;

const VISUAL_ROLES = new Set([
  "aximage",
  "image",
  "img",
  "canvas",
  "graphic",
  "figure",
  "diagram",
]);

function isCodeOrTerminalTarget(capture: {
  readonly appName?: string;
  readonly bundleId?: string;
}): boolean {
  const bundle = capture.bundleId?.trim().toLowerCase() ?? "";
  if (
    bundle &&
    CODE_OR_TERMINAL_BUNDLE_PREFIXES.some((prefix) => bundle.startsWith(prefix))
  ) {
    return true;
  }
  const appName = capture.appName?.trim() ?? "";
  if (
    appName &&
    CODE_OR_TERMINAL_APP_PATTERNS.some((pattern) => pattern.test(appName))
  ) {
    return true;
  }
  return false;
}

function isVisualTarget(capture: {
  readonly mode?: PointChatCaptureMode;
  readonly role?: string;
  readonly screenshotDataUrl?: string;
}): boolean {
  const role = capture.role?.trim().toLowerCase() ?? "";
  const isVisualRole = role ? VISUAL_ROLES.has(role) : false;
  if (capture.mode === "region") return true;
  return isVisualRole && Boolean(capture.screenshotDataUrl);
}

function isArticleOrWebTarget(capture: {
  readonly browserUrl?: string;
  readonly text?: string;
  readonly selectedText?: string;
}): boolean {
  if (capture.browserUrl?.trim()) return true;
  const textLen = (capture.selectedText || capture.text || "").trim().length;
  return textLen >= 240;
}

/**
 * Pure deterministic context-aware quick-action ordering using structured
 * capture metadata only (mode, role, appName/bundleId, browserUrl, screenshot,
 * and text length). Preserves relative manual order for equal-priority actions.
 */
export function orderPointChatQuickActions(
  actions: readonly PointChatQuickAction[],
  capture: Pick<
    PointChatTargetCapture,
    | "mode"
    | "role"
    | "appName"
    | "bundleId"
    | "browserUrl"
    | "text"
    | "selectedText"
    | "screenshotDataUrl"
  > | null,
  smartOrdering: boolean,
): readonly PointChatQuickAction[] {
  const enabled = actions.filter((action) => action.enabled);
  if (!smartOrdering || !capture) {
    return enabled;
  }

  let priorityIds: readonly string[] = [];
  if (isCodeOrTerminalTarget(capture)) {
    priorityIds = ["fix", "explain", "copy_capture"];
  } else if (isVisualTarget(capture)) {
    priorityIds = ["explain", "copy_capture", "summarize"];
  } else if (isArticleOrWebTarget(capture)) {
    priorityIds = ["summarize", "translate", "explain"];
  }

  if (priorityIds.length === 0) {
    return enabled;
  }

  const rankOf = (action: PointChatQuickAction): number => {
    const idx = priorityIds.indexOf(action.id);
    if (idx >= 0) return idx;
    if (
      priorityIds[0] === "explain" &&
      action.kind === "local_copy" &&
      priorityIds.includes("copy_capture")
    ) {
      return priorityIds.indexOf("copy_capture");
    }
    return priorityIds.length + 1;
  };

  return enabled
    .map((action, index) => ({ action, index, rank: rankOf(action) }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
    .map((entry) => entry.action);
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
  readonly privacyExclusionPolicy?: PointChatPrivacyExclusionPolicy;
  readonly redactedFieldCount: number;
  readonly secretPatternsRedacted: number;
  readonly screenshotDataUrl?: string;
  readonly screenshotByteLength?: number;
  readonly screenshotUnavailableReason?:
    | "permission_denied"
    | "secure_field"
    | "privacy_exclusion"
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
  readonly compactMode: boolean;
  readonly rememberWindowSize: boolean;
  readonly cardSize?: PointChatCardSize;
  readonly autoPin: boolean;
  readonly autoCloseOnBlur: PointChatAutoCloseOnBlur;
  readonly opacity: number;
  readonly opaqueOnHover: boolean;
  readonly reasoningEffort: PointChatReasoningEffort;
  readonly quickActions: readonly PointChatQuickAction[];
  readonly smartActionOrdering: boolean;
  readonly privacyExclusions: readonly PointChatPrivacyExclusion[];
}

export const DEFAULT_POINT_CHAT_SETTINGS: PointChatSettings = {
  enabled: true,
  shortcut: POINT_CHAT_DEFAULT_SHORTCUT,
  includeScreenshot: true,
  includeSurroundingContext: true,
  defaultAgentActorId: "another-me",
  compactMode: false,
  rememberWindowSize: true,
  autoPin: true,
  autoCloseOnBlur: "off",
  opacity: 1.0,
  opaqueOnHover: true,
  reasoningEffort: "low",
  quickActions: DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  smartActionOrdering: true,
  privacyExclusions: [],
};

export interface PointChatSettingsPatch {
  readonly enabled?: boolean;
  readonly shortcut?: string;
  readonly includeScreenshot?: boolean;
  readonly includeSurroundingContext?: boolean;
  readonly defaultAgentActorId?: string;
  readonly compactMode?: boolean;
  readonly rememberWindowSize?: boolean;
  readonly cardSize?: PointChatCardSize | null;
  readonly autoPin?: boolean;
  readonly autoCloseOnBlur?: PointChatAutoCloseOnBlur;
  readonly opacity?: number;
  readonly opaqueOnHover?: boolean;
  readonly reasoningEffort?: PointChatReasoningEffort;
  readonly quickActions?: readonly PointChatQuickAction[];
  readonly smartActionOrdering?: boolean;
  readonly privacyExclusions?: readonly PointChatPrivacyExclusion[];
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
  readonly privacyExclusionPolicy?: PointChatPrivacyExclusionPolicy;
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

export interface PointChatCardInteractionState {
  readonly hasDraft?: boolean;
  readonly popoverOpen?: boolean;
  readonly recording?: boolean;
  readonly hovered?: boolean;
  readonly focused?: boolean;
}

export interface PointChatLocalActionResult {
  readonly ok: boolean;
  readonly copiedKind?: "text" | "image";
  readonly errorCode?:
    | "NO_CAPTURE"
    | "PRIVACY_BLOCKED"
    | "NO_COPYABLE_CONTENT"
    | "COPY_FAILED"
    | "NOTE_IN_FLIGHT"
    | "NOTE_UNAVAILABLE"
    | "NOTE_SAVE_FAILED";
  readonly error?: string;
}

export type RegionCaptureError =
  | "displayChanged"
  | "permissionDenied"
  | "privacyBlocked"
  | "captureFailed";

export interface PointChatCardState {
  readonly regionPreview?: {
    readonly beforeDataUrl?: string;
    readonly busy: boolean;
    readonly error?: RegionCaptureError;
  } | null;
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
  readonly compactMode: boolean;
  readonly pinned: boolean;
  readonly opacity: number;
  readonly opaqueOnHover: boolean;
  readonly opacitySupported: boolean;
  readonly reasoningEffort: PointChatReasoningEffort;
  readonly quickActions: readonly PointChatQuickAction[];
  readonly smartActionOrdering: boolean;
  readonly privacyRulesVersion?: number;
  readonly capture: PointChatTargetCapture | null;
  readonly includeScreenshot: boolean;
  readonly includeSurrounding: boolean;
  readonly agents: readonly PointChatAgentOption[];
  readonly agentsLoaded?: boolean;
  readonly selectedAgentActorId: string;
  readonly sideChatId: string | null;
  readonly sideChatAgentActorId?: string | null;
  readonly sideChatReasoningEffort?: PointChatReasoningEffort | null;
  readonly pendingTurnCapture?: boolean;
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
  onSettingsChanged?(
    callback: (state: PointChatSettingsState) => void,
  ): () => void;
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
  readonly regionLabels: typeof import("../i18n/locales/point-chat-card.json");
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
  setPinned(pinned: boolean): Promise<void>;
  setInteractionState(state: PointChatCardInteractionState): void;
  onQueryInteractionState?(cb: () => PointChatCardInteractionState): () => void;
  submit(input: {
    prompt: string;
    targetAgentActorId?: string;
    reasoningEffort?: PointChatReasoningEffort;
  }): Promise<{
    readonly ok: boolean;
    readonly code?: string;
    readonly error?: string;
  }>;
  runLocalAction(input: {
    kind: "local_copy" | "local_note";
  }): Promise<PointChatLocalActionResult>;
  cancelRun(): Promise<void>;
  recaptureRegion(): Promise<void>;
  discardRecapture(): Promise<void>;
  repoint(): Promise<void>;
  openInMain(): Promise<{ readonly ok: boolean; readonly error?: string }>;
  openSettings(): void;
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
  settingsChanged: "point-chat.settings.changed",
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
  cardSetPinned: "point-chat.card.set-pinned",
  cardSetInteractionState: "point-chat.card.set-interaction-state",
  cardQueryInteractionState: "point-chat.card.query-interaction-state",
  cardInteractionStateReply: "point-chat.card.interaction-state-reply",
  cardSubmit: "point-chat.card.submit",
  cardRunLocalAction: "point-chat.card.run-local-action",
  cardCancelRun: "point-chat.card.cancel-run",
  cardRecaptureRegion: "point-chat.card.recapture-region",
  cardDiscardRecapture: "point-chat.card.discard-recapture",
  cardRepoint: "point-chat.card.repoint",
  cardOpenInMain: "point-chat.card.open-in-main",
  cardOpenSettings: "point-chat.card.open-settings",
  cardSignIn: "point-chat.card.sign-in",
  cardOpenPermission: "point-chat.card.open-permission",
  cardArmDictation: "point-chat.card.arm-dictation",
  cardOpenExternalUrl: "point-chat.card.open-external-url",
  cardTranscribeWav: "point-chat.card.transcribe-wav",
  cardResize: "point-chat.card.resize",
  cardClose: "point-chat.card.close",
} as const;
