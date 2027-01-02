import {
  desktopPlatform,
  type DesktopPointChatAutoCloseOnBlur,
  type DesktopPointChatCardSize,
  type DesktopPointChatPrivacyExclusion,
  type DesktopPointChatQuickAction,
  type DesktopPointChatQuickActionIcon,
  type DesktopPointChatReasoningEffort,
  type DesktopPointChatSettings,
} from "@/app/desktop-shell";

export const DEFAULT_POINT_CHAT_ACCELERATOR =
  "CommandOrControl+Alt+Shift+Space";
export const DEFAULT_POINT_CHAT_AGENT_VALUE = "another-me";

export const POINT_CHAT_MIN_OPACITY = 0.65;
export const POINT_CHAT_MAX_OPACITY = 1.0;
export const POINT_CHAT_MAX_QUICK_ACTIONS = 20;
export const POINT_CHAT_MAX_ACTION_LABEL_CHARS = 48;
export const POINT_CHAT_MAX_ACTION_PROMPT_CHARS = 2000;
export const POINT_CHAT_MAX_PRIVACY_EXCLUSIONS = 50;
export const POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS = 160;

export const POINT_CHAT_QUICK_ACTION_ICONS: readonly DesktopPointChatQuickActionIcon[] =
  [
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
  ];

export interface PointChatAgentOption {
  readonly actorId: string;
  readonly displayName: string;
  readonly isAnotherMe?: boolean;
  readonly modelId?: string;
  readonly modelLabel?: string;
  readonly isLocal?: boolean;
  readonly supportsVision?: boolean | "unknown";
  readonly blockedByAirgap?: boolean;
}

export interface NormalizedPointChatSettings {
  readonly enabled: boolean;
  readonly shortcut: string;
  readonly includeScreenshot: boolean;
  readonly includeSurroundingContext: boolean;
  readonly defaultAgentActorId: string;
  readonly compactMode: boolean;
  readonly rememberWindowSize: boolean;
  readonly cardSize?: DesktopPointChatCardSize;
  readonly autoPin: boolean;
  readonly autoCloseOnBlur: DesktopPointChatAutoCloseOnBlur;
  readonly opacity: number;
  readonly opaqueOnHover: boolean;
  readonly reasoningEffort: DesktopPointChatReasoningEffort;
  readonly quickActions: readonly DesktopPointChatQuickAction[];
  readonly smartActionOrdering: boolean;
  readonly privacyExclusions: readonly DesktopPointChatPrivacyExclusion[];
}

export const DEFAULT_POINT_CHAT_QUICK_ACTIONS: readonly DesktopPointChatQuickAction[] =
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

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizePointChatSettings(
  raw: Partial<DesktopPointChatSettings> | null | undefined,
): NormalizedPointChatSettings {
  const src: Partial<DesktopPointChatSettings> = isPlainObj(raw) ? raw : {};
  const rawActions = Array.isArray(src.quickActions)
    ? src.quickActions.filter((item): item is DesktopPointChatQuickAction =>
        isPlainObj(item),
      )
    : [];
  const quickActions =
    rawActions.length > 0 ? rawActions : DEFAULT_POINT_CHAT_QUICK_ACTIONS;
  const rawSize = src.cardSize;
  const cardSize =
    isPlainObj(rawSize) &&
    typeof rawSize.width === "number" &&
    Number.isFinite(rawSize.width) &&
    typeof rawSize.height === "number" &&
    Number.isFinite(rawSize.height)
      ? { width: rawSize.width, height: rawSize.height }
      : undefined;
  const blur = src.autoCloseOnBlur;
  const effort = src.reasoningEffort;
  return {
    enabled: src.enabled === true,
    shortcut:
      typeof src.shortcut === "string" && src.shortcut.trim()
        ? src.shortcut
        : DEFAULT_POINT_CHAT_ACCELERATOR,
    includeScreenshot: src.includeScreenshot !== false,
    includeSurroundingContext: src.includeSurroundingContext !== false,
    defaultAgentActorId:
      typeof src.defaultAgentActorId === "string" &&
      src.defaultAgentActorId.trim()
        ? src.defaultAgentActorId
        : DEFAULT_POINT_CHAT_AGENT_VALUE,
    compactMode: src.compactMode === true,
    rememberWindowSize: src.rememberWindowSize !== false,
    ...(cardSize ? { cardSize } : {}),
    autoPin: src.autoPin !== false,
    autoCloseOnBlur:
      blur === "off" || blur === "idle-stage1" || blur === "idle-all"
        ? blur
        : "off",
    opacity: clampPointChatOpacity(src.opacity),
    opaqueOnHover: src.opaqueOnHover !== false,
    reasoningEffort:
      effort === "default" ||
      effort === "low" ||
      effort === "medium" ||
      effort === "high"
        ? effort
        : "low",
    quickActions: quickActions.map((item) => ({ ...item })),
    smartActionOrdering: src.smartActionOrdering !== false,
    privacyExclusions: Array.isArray(src.privacyExclusions)
      ? src.privacyExclusions
          .filter((item): item is DesktopPointChatPrivacyExclusion =>
            isPlainObj(item),
          )
          .map((item) => ({ ...item }))
      : [],
  };
}

export interface NormalizedPointChatSettingsState {
  readonly settings: NormalizedPointChatSettings;
  readonly shortcutRegistered: boolean;
  readonly shortcutError?: string;
  readonly coreModuleSuspended?: boolean;
}

/**
 * Normalizes a Desktop `pointChat` settings state payload, tolerating partial
 * or empty objects (`{}`) without crashing and rejecting non-object payloads.
 */
export function normalizePointChatSettingsState(
  raw: unknown,
): NormalizedPointChatSettingsState | null {
  if (!isPlainObj(raw)) return null;
  try {
    const settings = normalizePointChatSettings(
      raw.settings as Partial<DesktopPointChatSettings> | null | undefined,
    );
    const shortcutError =
      typeof raw.shortcutError === "string" && raw.shortcutError
        ? raw.shortcutError
        : undefined;
    return {
      settings,
      shortcutRegistered: raw.shortcutRegistered === true,
      ...(shortcutError ? { shortcutError } : {}),
      coreModuleSuspended: raw.coreModuleSuspended === true,
    };
  } catch {
    return null;
  }
}

export interface PreviewCaptureContext {
  readonly mode: "element" | "window" | "region";
  readonly appName: string;
  readonly bundleId?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly text?: string;
  readonly screenshotAttached?: boolean;
}

const CODE_OR_TERMINAL_APP_PATTERNS = [
  /terminal/iu,
  /iterm/iu,
  /ghostty/iu,
  /warp/iu,
  /alacritty/iu,
  /wezterm/iu,
  /kitty/iu,
  /visual\s*studio\s*code/iu,
  /\bvscode\b/iu,
  /\bcursor\b/iu,
  /\bxcode\b/iu,
  /\bzed\b/iu,
  /intellij|pycharm|webstorm|goland/iu,
] as const;

const CODE_OR_TERMINAL_BUNDLE_PREFIXES = [
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "com.mitchellh.ghostty",
  "dev.warp.warp-stable",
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

export function orderPreviewQuickActions(
  actions: readonly DesktopPointChatQuickAction[],
  capture: PreviewCaptureContext,
  smartOrdering: boolean,
): readonly DesktopPointChatQuickAction[] {
  const enabled = actions.filter((action) => action.enabled);
  if (!smartOrdering) return enabled;

  const bundle = capture.bundleId?.trim().toLowerCase() ?? "";
  const isCode =
    (bundle !== "" &&
      CODE_OR_TERMINAL_BUNDLE_PREFIXES.some((prefix) =>
        bundle.startsWith(prefix),
      )) ||
    CODE_OR_TERMINAL_APP_PATTERNS.some((pattern) =>
      pattern.test(capture.appName),
    );
  const role = capture.role?.trim().toLowerCase() ?? "";
  const isVisual =
    capture.mode === "region" ||
    (VISUAL_ROLES.has(role) && Boolean(capture.screenshotAttached));
  const isWebOrLong =
    Boolean(capture.browserUrl?.trim()) ||
    (capture.text?.trim().length ?? 0) >= 240;

  let priorityIds: readonly string[] = [];
  if (isCode) {
    priorityIds = ["fix", "explain", "copy_capture"];
  } else if (isVisual) {
    priorityIds = ["explain", "copy_capture", "summarize"];
  } else if (isWebOrLong) {
    priorityIds = ["summarize", "translate", "explain"];
  }
  if (priorityIds.length === 0) return enabled;

  const rankOf = (action: DesktopPointChatQuickAction): number => {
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

export const BARE_MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Meta",
  "OS",
  "Shift",
]);

const NAMED_CODE_KEYS: Readonly<Record<string, string>> = {
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backquote: "`",
  Backslash: "\\",
  Backspace: "Backspace",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Delete: "Delete",
  End: "End",
  Enter: "Return",
  Equal: "=",
  Home: "Home",
  Insert: "Insert",
  Minus: "-",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
  Space: "Space",
};

export function formatPointChatAccelerator(accelerator: string): string {
  const isMac = desktopPlatform() === "darwin";
  const parts = accelerator
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const tokens: string[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "commandorcontrol" || lower === "cmdorctrl") {
      tokens.push(isMac ? "⌘" : "Ctrl");
    } else if (lower === "command" || lower === "cmd" || lower === "super") {
      tokens.push(isMac ? "⌘" : "Super");
    } else if (lower === "control" || lower === "ctrl") {
      tokens.push(isMac ? "⌃" : "Ctrl");
    } else if (lower === "alt" || lower === "option") {
      tokens.push(isMac ? "⌥" : "Alt");
    } else if (lower === "shift") {
      tokens.push(isMac ? "⇧" : "Shift");
    } else {
      tokens.push(part.length === 1 ? part.toUpperCase() : part);
    }
  }
  return isMac ? tokens.join("") : tokens.join(" ");
}

export function captureAcceleratorFromEvent(
  event: KeyboardEvent,
): string | null {
  if (BARE_MODIFIER_KEYS.has(event.key)) return null;
  if (event.key === "Escape" || event.key === "Tab") return null;

  let keyToken: string | null = null;
  if (event.code) {
    if (/^Key[A-Z]$/u.test(event.code)) keyToken = event.code.slice(3);
    else if (/^Digit[0-9]$/u.test(event.code)) keyToken = event.code.slice(5);
    else if (/^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(event.code))
      keyToken = event.code;
    else if (NAMED_CODE_KEYS[event.code])
      keyToken = NAMED_CODE_KEYS[event.code]!;
  }
  if (!keyToken) {
    if (event.key === " ") keyToken = "Space";
    else if (
      event.key.length === 1 &&
      /^[a-z0-9.,/\-=[\]`\\;']$/iu.test(event.key)
    ) {
      keyToken = event.key.toUpperCase();
    }
  }
  if (!keyToken) return null;

  const modifiers: string[] = [];
  if (event.metaKey) {
    modifiers.push("CommandOrControl");
    if (event.ctrlKey) modifiers.push("Control");
  } else if (event.ctrlKey) {
    modifiers.push(
      desktopPlatform() === "darwin" ? "Control" : "CommandOrControl",
    );
  }
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  const hasPrimary = modifiers.some(
    (mod) => mod === "CommandOrControl" || mod === "Control" || mod === "Alt",
  );
  if (!hasPrimary) return null;
  return [...modifiers, keyToken].join("+");
}

export function createSafeItemId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

export function normalizeAndValidateExclusionPattern(raw: string):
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
  const meaningful = normalized.replace(/[^\p{L}\p{N}]+/gu, "");
  if (Array.from(meaningful).length < 2) {
    return { ok: false, reason: "too_short" };
  }
  return { ok: true, rawNormalized, normalized };
}

export function resolveStrictPointChatAgent(
  agents: readonly PointChatAgentOption[],
  requestedActorId: string | undefined,
): PointChatAgentOption | undefined {
  const trimmed = requestedActorId?.trim() || "";
  if (!trimmed || trimmed === DEFAULT_POINT_CHAT_AGENT_VALUE) {
    return agents.find((agent) => agent.isAnotherMe);
  }
  return agents.find((agent) => agent.actorId === trimmed);
}
