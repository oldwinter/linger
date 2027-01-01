import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import { LANGUAGES } from "../i18n/language.js";
import { CORE_MODULE_IDS } from "../shared/airgap-core-modules.js";
import {
  DEFAULT_DEVELOPER_CDP_PORT,
  MAX_DEVELOPER_CDP_PORT,
  MIN_DEVELOPER_CDP_PORT,
} from "../shared/developer-mode-api.js";
import {
  DEFAULT_POWER_AWAKE_MODE,
  DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY,
  POWER_AWAKE_MODES,
  type PowerAwakeMode,
} from "../shared/power-awake-api.js";
import { HAPTICS_MODES, type HapticsMode } from "../shared/haptics-api.js";
import {
  DEFAULT_WATCH_PIP_PREFERENCES,
  WATCH_PIP_MAX_HEIGHT,
  WATCH_PIP_MAX_WIDTH,
  WATCH_PIP_MIN_HEIGHT,
  WATCH_PIP_MIN_WIDTH,
} from "../shared/watch-pip-api.js";
import {
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  DEFAULT_GLOBAL_DICTATION_MODE,
  GLOBAL_DICTATION_MODES,
} from "../shared/global-dictation-api.js";
import {
  MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS,
  MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS,
  MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS,
  normalizeExcludedApps,
} from "../shared/meeting-call-detector-api.js";
import {
  DEFAULT_POINT_CHAT_ACCELERATOR,
  DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  POINT_CHAT_AUTO_CLOSE_MODES,
  POINT_CHAT_MAX_ACTION_LABEL_CHARS,
  POINT_CHAT_MAX_ACTION_PROMPT_CHARS,
  POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS,
  POINT_CHAT_MAX_OPACITY,
  POINT_CHAT_MAX_PRIVACY_EXCLUSIONS,
  POINT_CHAT_MAX_QUICK_ACTIONS,
  POINT_CHAT_MIN_OPACITY,
  POINT_CHAT_PRIVACY_EXCLUSION_POLICIES,
  POINT_CHAT_QUICK_ACTION_ICONS,
  POINT_CHAT_QUICK_ACTION_KINDS,
  POINT_CHAT_QUICK_ACTION_SUBMIT_MODES,
  POINT_CHAT_REASONING_EFFORTS,
  normalizeAndValidatePointChatExclusionPattern,
} from "../shared/point-chat.js";
import { isUploadUrl } from "./diagnostics-upload.js";
import type { Logger } from "./log.js";
import {
  CONFIGURED_UPDATE_CHANNELS,
  isValidUpdateMirrorUrl,
  type ConfiguredUpdateChannel,
} from "./update-manifest.js";

export const UPDATE_CHECK_INTERVAL_MINUTES = [60, 360, 720, 1440] as const;
export type UpdateCheckIntervalMinutes =
  (typeof UPDATE_CHECK_INTERVAL_MINUTES)[number];

export const THEME_PREFERENCES = ["system", "light", "dark"] as const;
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

export const APP_MODES = ["full", "gateway"] as const;
export type AppMode = (typeof APP_MODES)[number];

export { POWER_AWAKE_MODES, type PowerAwakeMode };
export { HAPTICS_MODES, type HapticsMode };

export const GATEWAY_CONSOLE_THEMES = [
  "system",
  "light",
  "dark",
  "black",
] as const;
export type GatewayConsoleTheme = (typeof GATEWAY_CONSOLE_THEMES)[number];

const powerAwakeConfigStrictField = z
  .object({
    mode: z.enum(POWER_AWAKE_MODES).default(DEFAULT_POWER_AWAKE_MODE),
    pauseOnLowBattery: z
      .boolean()
      .default(DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY),
  })
  .default({
    mode: DEFAULT_POWER_AWAKE_MODE,
    pauseOnLowBattery: DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY,
  });

const powerAwakeConfigTolerantField = z
  .object({
    mode: z
      .enum(POWER_AWAKE_MODES)
      .default(DEFAULT_POWER_AWAKE_MODE)
      .catch(DEFAULT_POWER_AWAKE_MODE),
    pauseOnLowBattery: z
      .boolean()
      .default(DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY)
      .catch(DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY),
  })
  .default({
    mode: DEFAULT_POWER_AWAKE_MODE,
    pauseOnLowBattery: DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY,
  })
  .catch({
    mode: DEFAULT_POWER_AWAKE_MODE,
    pauseOnLowBattery: DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY,
  });
export type PowerAwakeConfig = z.infer<typeof powerAwakeConfigStrictField>;

const workspaceGrant = z.object({
  grantId: z.string().min(1),
  path: z.string().min(1),
  label: z.string(),
  access: z.enum(["read_write", "read_only"]),
  createdAt: z.string(),
  managedBy: z.literal("assistant_workspaces").optional(),
  userAccess: z.enum(["read_only"]).optional(),
});
export type WorkspaceGrant = z.infer<typeof workspaceGrant>;

export const ASSISTANT_WORKSPACES_MAX_PENDING_OPS = 256;
export const ASSISTANT_WORKSPACES_MAX_RETAINED_GRANTS = 256;

const assistantWorkspaceOverrideConfig = z.object({
  customPath: z.string().min(1).max(4096).optional(),
  folderName: z.string().min(1).max(255).optional(),
});
export type AssistantWorkspaceOverrideConfig = z.infer<
  typeof assistantWorkspaceOverrideConfig
>;

const assistantWorkspacePendingOp = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("set_default_root"),
    path: z.string().min(1).max(4096),
  }),
  z.object({
    kind: z.literal("reset_default_root"),
  }),
  z.object({
    kind: z.literal("set_custom_path"),
    agentId: z.string().min(1).max(128),
    displayName: z.string().max(160).optional(),
    allocatedFolderName: z.string().min(1).max(255).optional(),
    path: z.string().min(1).max(4096),
  }),
  z.object({
    kind: z.literal("clear_custom_path"),
    agentId: z.string().min(1).max(128),
    displayName: z.string().max(160).optional(),
    allocatedFolderName: z.string().min(1).max(255).optional(),
  }),
  z.object({
    kind: z.literal("ensure_agent"),
    agentId: z.string().min(1).max(128),
    displayName: z.string().max(160).optional(),
    allocatedFolderName: z.string().min(1).max(255).optional(),
  }),
]);
export type AssistantWorkspacePendingOp = z.infer<
  typeof assistantWorkspacePendingOp
>;

export const assistantWorkspacesScopedEntry = z.object({
  defaultRoot: z.string().min(1).max(4096).optional(),
  overrides: z
    .record(z.string().min(1).max(128), assistantWorkspaceOverrideConfig)
    .optional(),
  hasConfirmedBaseline: z.boolean().optional(),
  confirmedDefaultRoot: z.string().min(1).max(4096).optional(),
  confirmedOverrides: z
    .record(z.string().min(1).max(128), assistantWorkspaceOverrideConfig)
    .optional(),
  baseRevision: z.number().int().min(0).optional(),
  hasConfirmedConflict: z.boolean().optional(),
  pendingSync: z.boolean().optional(),
  pendingOps: z
    .array(assistantWorkspacePendingOp)
    .max(ASSISTANT_WORKSPACES_MAX_PENDING_OPS)
    .optional(),
  pendingRetainedGrantIds: z
    .array(z.string().min(1).max(128))
    .max(ASSISTANT_WORKSPACES_MAX_RETAINED_GRANTS)
    .optional(),
  autoGrantRefs: z
    .record(z.string().min(1).max(128), z.array(z.string().min(1).max(200)))
    .optional(),
});
export type AssistantWorkspacesScopedConfig = z.infer<
  typeof assistantWorkspacesScopedEntry
>;

const assistantWorkspacesConfig = z.object({
  instanceId: z.string().min(1).max(128).optional(),
  defaultRoot: z.string().min(1).max(4096).optional(),
  overrides: z
    .record(z.string().min(1).max(128), assistantWorkspaceOverrideConfig)
    .optional(),
  pendingSync: z.boolean().optional(),
  autoGrantRefs: z
    .record(z.string().min(1).max(128), z.array(z.string().min(1).max(200)))
    .optional(),
  scoped: z
    .record(z.string().min(1).max(128), assistantWorkspacesScopedEntry)
    .optional(),
});
export type AssistantWorkspacesConfig = z.infer<
  typeof assistantWorkspacesConfig
>;

const savedEnrollment = z.object({
  computerId: z.string().min(1),
  tenantId: z.string().min(1).optional(),
  ownerActorId: z.string().min(1).optional(),
});
export type SavedEnrollment = z.infer<typeof savedEnrollment>;

const mobileCompanionConfig = z.object({
  enabled: z.boolean().default(false),
  port: z.number().int().min(1024).max(65535).default(48210),
  advertiseMdns: z.boolean().default(true),
  tls: z.boolean().default(true),
  customHost: z.string().trim().min(1).max(255).optional(),
});
export type MobileCompanionConfig = z.infer<typeof mobileCompanionConfig>;

const tailscaleMeshConfig = z.object({
  enabled: z.boolean().default(false),
  port: z.number().int().min(1024).max(65535).default(48220),
  // Persisted pre-LAN configs default fail-closed to Tailscale-only; fresh
  // unconfigured installs default to LAN + Tailscale in TailscaleMeshModule.
  allowLan: z.boolean().default(false),
  customHost: z.string().trim().min(1).max(255).optional(),
});
export type TailscaleMeshConfig = z.infer<typeof tailscaleMeshConfig>;

const hudIslandConfig = z.object({
  enabled: z.boolean().default(false),
  anchor: z.enum(["top-center", "bottom-right"]).default("top-center"),
  position: z
    .object({
      x: z.number().int(),
      y: z.number().int(),
    })
    .optional(),
});
export type HudIslandConfig = z.infer<typeof hudIslandConfig>;

const watchPipBoundsConfig = z.object({
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().min(WATCH_PIP_MIN_WIDTH).max(WATCH_PIP_MAX_WIDTH),
  height: z.number().int().min(WATCH_PIP_MIN_HEIGHT).max(WATCH_PIP_MAX_HEIGHT),
});

const watchPipConfigStrict = z.object({
  autoShow: z.boolean().default(DEFAULT_WATCH_PIP_PREFERENCES.autoShow),
  alwaysOnTop: z.boolean().default(DEFAULT_WATCH_PIP_PREFERENCES.alwaysOnTop),
  hideInFullscreen: z
    .boolean()
    .default(DEFAULT_WATCH_PIP_PREFERENCES.hideInFullscreen),
  contentProtection: z
    .boolean()
    .default(DEFAULT_WATCH_PIP_PREFERENCES.contentProtection),
  bounds: watchPipBoundsConfig.optional(),
});

const watchPipConfigTolerant = z.object({
  autoShow: z
    .boolean()
    .default(DEFAULT_WATCH_PIP_PREFERENCES.autoShow)
    .catch(DEFAULT_WATCH_PIP_PREFERENCES.autoShow),
  alwaysOnTop: z
    .boolean()
    .default(DEFAULT_WATCH_PIP_PREFERENCES.alwaysOnTop)
    .catch(DEFAULT_WATCH_PIP_PREFERENCES.alwaysOnTop),
  hideInFullscreen: z
    .boolean()
    .default(DEFAULT_WATCH_PIP_PREFERENCES.hideInFullscreen)
    .catch(DEFAULT_WATCH_PIP_PREFERENCES.hideInFullscreen),
  contentProtection: z
    .boolean()
    .default(DEFAULT_WATCH_PIP_PREFERENCES.contentProtection)
    .catch(DEFAULT_WATCH_PIP_PREFERENCES.contentProtection),
  bounds: watchPipBoundsConfig.optional().catch(undefined),
});
export type WatchPipConfig = z.infer<typeof watchPipConfigStrict>;

const pointChatCardSizeConfig = z.object({
  width: z.number().int().min(320).max(1600),
  height: z.number().int().min(200).max(1600),
});

const pointChatQuickActionConfig = z.object({
  id: z.string().trim().min(1).max(64),
  kind: z.enum(POINT_CHAT_QUICK_ACTION_KINDS),
  label: z.string().trim().max(POINT_CHAT_MAX_ACTION_LABEL_CHARS),
  icon: z.enum(POINT_CHAT_QUICK_ACTION_ICONS).default("sparkles"),
  enabled: z.boolean().default(true),
  builtIn: z.boolean().optional(),
  prompt: z.string().trim().max(POINT_CHAT_MAX_ACTION_PROMPT_CHARS).optional(),
  submitMode: z.enum(POINT_CHAT_QUICK_ACTION_SUBMIT_MODES).optional(),
  targetAgentActorId: z.string().trim().min(1).max(128).optional(),
  reasoningEffort: z.enum(POINT_CHAT_REASONING_EFFORTS).optional(),
});

const pointChatPrivacyExclusionConfig = z
  .object({
    id: z.string().trim().min(1).max(64),
    pattern: z
      .string()
      .trim()
      .min(1)
      .max(POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS),
    policy: z.enum(POINT_CHAT_PRIVACY_EXCLUSION_POLICIES),
  })
  .superRefine((item, ctx) => {
    const validated = normalizeAndValidatePointChatExclusionPattern(
      item.pattern,
    );
    if (!validated.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["pattern"],
        message: "Invalid privacy exclusion pattern",
      });
    }
  });

type ParsedQuickAction = z.infer<typeof pointChatQuickActionConfig>;
type ParsedPrivacyExclusion = z.infer<typeof pointChatPrivacyExclusionConfig>;

function defaultPointChatQuickActionsCopy(): ParsedQuickAction[] {
  return DEFAULT_POINT_CHAT_QUICK_ACTIONS.map((item) => ({ ...item }));
}

function parseResilientQuickActions(raw: unknown): {
  readonly items: ParsedQuickAction[];
  readonly corrupted: boolean;
} {
  if (raw === undefined) {
    return { items: defaultPointChatQuickActionsCopy(), corrupted: false };
  }
  if (!Array.isArray(raw)) {
    return { items: defaultPointChatQuickActionsCopy(), corrupted: true };
  }
  const items: ParsedQuickAction[] = [];
  const seen = new Set<string>();
  let corrupted = raw.length > POINT_CHAT_MAX_QUICK_ACTIONS;
  for (const entry of raw) {
    if (items.length >= POINT_CHAT_MAX_QUICK_ACTIONS) break;
    const parsed = pointChatQuickActionConfig.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.id)) {
      corrupted = true;
      continue;
    }
    seen.add(parsed.data.id);
    items.push(parsed.data);
  }
  if (items.length === 0 && raw.length > 0) {
    return { items: defaultPointChatQuickActionsCopy(), corrupted: true };
  }
  return { items, corrupted };
}

function parseResilientPrivacyExclusions(raw: unknown): {
  readonly items: ParsedPrivacyExclusion[];
  readonly corrupted: boolean;
} {
  if (raw === undefined) {
    return { items: [], corrupted: false };
  }
  if (!Array.isArray(raw)) {
    return { items: [], corrupted: true };
  }
  const items: ParsedPrivacyExclusion[] = [];
  const seen = new Set<string>();
  let corrupted = raw.length > POINT_CHAT_MAX_PRIVACY_EXCLUSIONS;
  for (const entry of raw) {
    if (items.length >= POINT_CHAT_MAX_PRIVACY_EXCLUSIONS) break;
    const parsed = pointChatPrivacyExclusionConfig.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.id)) {
      corrupted = true;
      continue;
    }
    seen.add(parsed.data.id);
    items.push(parsed.data);
  }
  return { items, corrupted };
}

// Strict Point & Chat schema without `.catch` or resilient array swallowing
// for pre-ready fail-closed validation in `strictDesktopConfig`.
function rejectDuplicateIds(
  items: readonly { readonly id: string }[],
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const id = items[i]!.id;
    if (seen.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: [i, "id"],
        message: "Duplicate id",
      });
    }
    seen.add(id);
  }
}

const pointChatConfigStrict = z.object({
  enabled: z.boolean().default(true),
  shortcut: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .default(DEFAULT_POINT_CHAT_ACCELERATOR),
  includeScreenshot: z.boolean().default(true),
  includeSurroundingContext: z.boolean().default(true),
  defaultAgentActorId: z.string().trim().min(1).max(128).default("another-me"),
  compactMode: z.boolean().default(false),
  rememberWindowSize: z.boolean().default(true),
  cardSize: pointChatCardSizeConfig.optional(),
  autoPin: z.boolean().default(true),
  autoCloseOnBlur: z.enum(POINT_CHAT_AUTO_CLOSE_MODES).default("off"),
  opacity: z
    .number()
    .finite()
    .min(POINT_CHAT_MIN_OPACITY)
    .max(POINT_CHAT_MAX_OPACITY)
    .default(POINT_CHAT_MAX_OPACITY),
  opaqueOnHover: z.boolean().default(true),
  reasoningEffort: z.enum(POINT_CHAT_REASONING_EFFORTS).default("low"),
  quickActions: z
    .array(pointChatQuickActionConfig)
    .max(POINT_CHAT_MAX_QUICK_ACTIONS)
    .superRefine(rejectDuplicateIds)
    .optional(),
  smartActionOrdering: z.boolean().default(true),
  privacyExclusions: z
    .array(pointChatPrivacyExclusionConfig)
    .max(POINT_CHAT_MAX_PRIVACY_EXCLUSIONS)
    .superRefine(rejectDuplicateIds)
    .optional(),
});

const pointChatConfig = z.object({
  enabled: z.boolean().default(true).catch(true),
  shortcut: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .default(DEFAULT_POINT_CHAT_ACCELERATOR)
    .catch(DEFAULT_POINT_CHAT_ACCELERATOR),
  includeScreenshot: z.boolean().default(true).catch(true),
  includeSurroundingContext: z.boolean().default(true).catch(true),
  defaultAgentActorId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .default("another-me")
    .catch("another-me"),
  compactMode: z.boolean().default(false).catch(false),
  rememberWindowSize: z.boolean().default(true).catch(true),
  cardSize: pointChatCardSizeConfig.optional().catch(undefined),
  autoPin: z.boolean().default(true).catch(true),
  autoCloseOnBlur: z
    .enum(POINT_CHAT_AUTO_CLOSE_MODES)
    .default("off")
    .catch("off"),
  opacity: z
    .number()
    .finite()
    .min(POINT_CHAT_MIN_OPACITY)
    .max(POINT_CHAT_MAX_OPACITY)
    .default(POINT_CHAT_MAX_OPACITY)
    .catch(POINT_CHAT_MAX_OPACITY),
  opaqueOnHover: z.boolean().default(true).catch(true),
  reasoningEffort: z
    .enum(POINT_CHAT_REASONING_EFFORTS)
    .default("low")
    .catch("low"),
  quickActions: z.preprocess(
    (raw) => parseResilientQuickActions(raw).items,
    z.array(pointChatQuickActionConfig).max(POINT_CHAT_MAX_QUICK_ACTIONS),
  ),
  smartActionOrdering: z.boolean().default(true).catch(true),
  privacyExclusions: z.preprocess(
    (raw) => parseResilientPrivacyExclusions(raw).items,
    z
      .array(pointChatPrivacyExclusionConfig)
      .max(POINT_CHAT_MAX_PRIVACY_EXCLUSIONS),
  ),
});
export type PointChatConfig = z.infer<typeof pointChatConfig>;

export const IMESSAGE_HANDLES_MAX = 10;

export class IMessageHandlesError extends Error {
  constructor(
    readonly code: "invalid_handle" | "too_many_handles",
    message: string,
  ) {
    super(message);
    this.name = "IMessageHandlesError";
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PUNCTUATION = /[\s\-().]/g;
const E164 = /^\+\d{6,15}$/;

// One iMessage handle in the form senders are compared in: an email
// lowercased, a phone number as `+` and digits. Undefined when it is neither.
export function normalizeIMessageHandle(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.includes("@"))
    return EMAIL.test(trimmed) ? trimmed.toLowerCase() : undefined;
  const phone = trimmed.replace(PHONE_PUNCTUATION, "");
  return E164.test(phone) ? phone : undefined;
}

// Normalized and deduplicated in order; throws on the first invalid handle
// or when more than IMESSAGE_HANDLES_MAX remain.
export function normalizeIMessageHandles(values: readonly string[]): string[] {
  const handles: string[] = [];
  for (const value of values) {
    const handle = normalizeIMessageHandle(value);
    if (!handle)
      throw new IMessageHandlesError(
        "invalid_handle",
        `"${value.trim()}" is not a phone number with country code (+...) or an email address.`,
      );
    if (!handles.includes(handle)) handles.push(handle);
  }
  if (handles.length > IMESSAGE_HANDLES_MAX)
    throw new IMessageHandlesError(
      "too_many_handles",
      `Add at most ${IMESSAGE_HANDLES_MAX} phone numbers or emails.`,
    );
  return handles;
}

// A damaged iMessage block resets only itself in normal desktopConfig reads;
// strictDesktopConfig uses imessageSettingsStrict directly without `.catch`.
const imessageSettingsStrict = z.object({
  enabled: z.boolean().default(false),
  // The person's own phone numbers and Apple ID emails, normalized.
  handles: z.array(z.string()).max(IMESSAGE_HANDLES_MAX).default([]),
  // Whether the person pressed Allow once, so checking Messages may prompt.
  automationAsked: z.boolean().default(false),
});

const imessageSettings = imessageSettingsStrict.catch({
  enabled: false,
  handles: [],
  automationAsked: false,
});

export function isValidCompanionEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "[::1]"
      );
    }
    return false;
  } catch {
    return false;
  }
}

export const developerModeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    cdpEnabled: z.boolean().default(false),
    cdpPort: z
      .number()
      .int()
      .min(MIN_DEVELOPER_CDP_PORT)
      .max(MAX_DEVELOPER_CDP_PORT)
      .default(DEFAULT_DEVELOPER_CDP_PORT),
  })
  .strict();

const desktopLanguageField = z.enum(LANGUAGES).optional();
const desktopThemeField = z.enum(THEME_PREFERENCES).optional();
const desktopAppModeField = z.enum(APP_MODES).default("full");
const desktopStandaloneGatewaySetupField = z.boolean().default(false);
const desktopGatewayConsoleStrictField = z
  .object({
    autoStartGateway: z.boolean().default(true),
    theme: z.enum(GATEWAY_CONSOLE_THEMES).optional(),
  })
  .default({ autoStartGateway: true });
const desktopGatewayConsoleTolerantField = z
  .object({
    autoStartGateway: z.boolean().default(true),
    theme: z.enum(GATEWAY_CONSOLE_THEMES).optional().catch(undefined),
  })
  .default({ autoStartGateway: true })
  .catch({ autoStartGateway: true });
const desktopPreferredRuntimeField = z
  .enum(["codex", "claude", "pi", "antigravity"])
  .optional();
const desktopUpdateFeedUrlField = z.string().url().optional();
const desktopUpdateMirrorUrlField = z
  .string()
  .url()
  .refine(isValidUpdateMirrorUrl)
  .optional();
const desktopUpdateChannelField = z
  .enum(CONFIGURED_UPDATE_CHANNELS)
  .default("stable");
const desktopAutoCheckUpdatesField = z.boolean().default(true);
const desktopUpdateCheckIntervalMinutesField = z
  .union([z.literal(60), z.literal(360), z.literal(720), z.literal(1440)])
  .default(60);
const desktopAutoDownloadUpdatesField = z.boolean().default(true);
const desktopAutoInstallUpdatesWhenIdleField = z.boolean().default(true);
const desktopInstallIdField = z.string().min(1).max(128).optional();
const desktopLastSeenChangelogVersionField = z
  .string()
  .min(1)
  .max(64)
  .optional();
const desktopLastUpdateInstallField = z
  .object({
    version: z.string().min(1).max(64),
    previousVersion: z.string().min(1).max(64).optional(),
    installedAt: z.string().min(1),
    forced: z.boolean().optional(),
    interruptedRuns: z.number().int().nonnegative().optional(),
    recoveredAt: z.string().min(1).optional(),
    mode: z.enum(["shell", "backend", "web"]).optional(),
  })
  .optional();
const desktopDiagnosticsUploadUrlField = z
  .string()
  .refine(isUploadUrl)
  .optional();
const desktopSetupTelemetryBaselineVersionField = z
  .string()
  .min(1)
  .max(64)
  .optional();
const desktopSetupTelemetryPromptedField = z.boolean().optional();
const desktopPendingDriverUpdateField = z
  .object({
    targetVersion: z.string().min(1),
    resumeModelId: z.string().optional(),
    updatedAt: z.string().min(1),
  })
  .optional();
const desktopAirgapField = z
  .object({
    enabled: z.boolean().default(false),
    updatedAt: z.string().optional(),
    source: z.string().optional(),
  })
  .default({ enabled: false });
const desktopCoreModulesField = z
  .object({
    disabledIds: z.array(z.enum(CORE_MODULE_IDS)).default([]),
    updatedAt: z.string().optional(),
  })
  .default({ disabledIds: [] });
const desktopWindowField = z
  .object({
    x: z.number().int(),
    y: z.number().int(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .optional();
const quickPanelPlacement = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("cursor") }),
  z.object({ mode: z.literal("focused") }),
  z.object({
    mode: z.literal("fixed"),
    fixedDisplayId: z
      .number()
      .int()
      .refine((id) => id !== -1),
    fixedDisplayLabel: z.string().trim().min(1).max(128).optional(),
    fixedDisplayIndex: z.number().int().positive().optional(),
  }),
]);
export type QuickPanelPlacement = z.infer<typeof quickPanelPlacement>;

const desktopShortcutsStrictBase = {
  quickNoteEnabled: z.boolean().default(true),
  quickNoteAccelerator: z.string().trim().min(1).max(64).optional(),
  quickPanelEnabled: z.boolean().default(true),
  quickPanelAccelerator: z.string().trim().min(1).max(64).optional(),
  quickAskReasoningEffort: z.string().trim().min(1).max(20).optional(),
};
const desktopShortcutsStrictField = z
  .object({
    ...desktopShortcutsStrictBase,
    worldRadioNextEnabled: z.boolean().optional(),
    worldRadioNextAccelerator: z.string().trim().min(1).max(64).optional(),
    worldRadioToggleEnabled: z.boolean().optional(),
    worldRadioToggleAccelerator: z.string().trim().min(1).max(64).optional(),
  })
  .optional();
const desktopShortcutsTolerantField = z
  .object({
    ...desktopShortcutsStrictBase,
    worldRadioNextEnabled: z.boolean().optional().catch(undefined),
    worldRadioNextAccelerator: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .catch(undefined),
    worldRadioToggleEnabled: z.boolean().optional().catch(undefined),
    worldRadioToggleAccelerator: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .catch(undefined),
  })
  .optional()
  .catch(undefined);
const desktopCompanionEndpointField = z
  .string()
  .trim()
  .url()
  .refine(isValidCompanionEndpointUrl)
  .optional();
const desktopCompanionAutoSyncField = z.boolean().optional();
const companionConfigStrict = z.object({
  manualVirtualNetHosts: z
    .array(z.string().trim().min(1).max(253))
    .max(8)
    .optional(),
  manualVirtualNetHostsPendingSync: z.boolean().optional(),
});
const companionConfigTolerant = z
  .object({
    manualVirtualNetHosts: z
      .array(z.string().trim().min(1).max(253))
      .max(8)
      .optional()
      .catch(undefined),
    manualVirtualNetHostsPendingSync: z.boolean().optional().catch(undefined),
  })
  .optional()
  .catch(undefined);
export type CompanionConfig = z.infer<typeof companionConfigStrict>;
const desktopHideDockOnCloseField = z.boolean().default(false);
const desktopHapticsModeField = z.enum(HAPTICS_MODES).optional();

const globalDictationConfigStrict = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(GLOBAL_DICTATION_MODES).default(DEFAULT_GLOBAL_DICTATION_MODE),
  shortcut: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .default(DEFAULT_GLOBAL_DICTATION_ACCELERATOR),
  livePreviewEnabled: z.boolean().default(true),
  autoInject: z.boolean().default(true),
});

const globalDictationConfigTolerant = z.object({
  enabled: z.boolean().default(false).catch(false),
  mode: z
    .enum(GLOBAL_DICTATION_MODES)
    .default(DEFAULT_GLOBAL_DICTATION_MODE)
    .catch(DEFAULT_GLOBAL_DICTATION_MODE),
  shortcut: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .default(DEFAULT_GLOBAL_DICTATION_ACCELERATOR)
    .catch(DEFAULT_GLOBAL_DICTATION_ACCELERATOR),
  livePreviewEnabled: z.boolean().default(true).catch(true),
  autoInject: z.boolean().default(true).catch(true),
});
export type GlobalDictationConfig = z.infer<typeof globalDictationConfigStrict>;

const meetingCallDetectorConfigStrict = z.object({
  enabled: z.boolean().default(false),
  detectDelaySeconds: z
    .number()
    .int()
    .min(MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS)
    .max(MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS)
    .default(MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS),
  excludedApps: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS),
    )
    .max(MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS)
    .default([]),
  autoStopOnCallEnd: z.boolean().default(false),
  autoStopGraceSeconds: z
    .number()
    .int()
    .min(MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS)
    .max(MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS)
    .default(MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS),
  respectDoNotDisturb: z.boolean().default(true),
});

const meetingCallDetectorConfigTolerant = z.object({
  enabled: z.boolean().default(false).catch(false),
  detectDelaySeconds: z
    .number()
    .int()
    .min(MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS)
    .max(MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS)
    .default(MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS)
    .catch(MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS),
  excludedApps: z
    .preprocess(
      (raw) =>
        Array.isArray(raw)
          ? normalizeExcludedApps(
              raw.filter((item): item is string => typeof item === "string"),
            )
          : [],
      z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .max(MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS),
        )
        .max(MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS),
    )
    .default([])
    .catch([]),
  autoStopOnCallEnd: z.boolean().default(false).catch(false),
  autoStopGraceSeconds: z
    .number()
    .int()
    .min(MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS)
    .max(MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS)
    .default(MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS)
    .catch(MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS),
  respectDoNotDisturb: z.boolean().default(true).catch(true),
});
export type MeetingCallDetectorConfig = z.infer<
  typeof meetingCallDetectorConfigStrict
>;

const desktopConfigSharedStrictFields = {
  serverUrl: z.string().url().optional(),
  // Whether serverUrl points to a local server installed by this app, used to
  // detect an orphaned local config when the installation home is missing.
  localServer: z.boolean().optional(),
  displayName: z.string().optional(),
  computerId: z.string().optional(),
  tenantId: z.string().optional(),
  ownerActorId: z.string().optional(),
  // The Daemon ID the active enrollment named; an enrollment that named none
  // or another one is renewed once at start.
  daemonId: z.string().optional(),
  // Previous enrollments by server origin so re-enrolling after a local reset
  // or server switch renews the same Computer ID for the same account.
  savedEnrollments: z.record(z.string(), savedEnrollment).optional(),
  workspaceGrants: z.array(workspaceGrant).default([]),
  // Always-on mode: keep the system awake even when idle.
  preventSleep: z.boolean().default(false),
  // macOS permissions whose system prompt was shown once.
  permissionsAsked: z.array(z.enum(["folders", "automation"])).default([]),
  // The AI runtime the local server's installer set up: its executables
  // (LINGER_<RUNTIME>_PATH) and profiles (CODEX_HOME, CLAUDE_CONFIG_DIR,
  // PI_CODING_AGENT_DIR). The Computer daemon runs with them.
  runtimeEnvironment: z.record(z.string(), z.string()).optional(),
  // The backup of the earlier Simplex app's data that the local server
  // already told about and enrolled this computer again for.
  legacyBackup: z.string().optional(),
  window: desktopWindowField,
};

/**
 * Strict pre-ready Desktop config schema sharing every field definition with
 * `desktopConfig` WITHOUT any `.catch(...)` fallbacks. Used before `app.whenReady()`
 * so any corrupt or wrong-typed known field fails closed instead of activating CDP.
 */
export const strictDesktopConfig = z.object({
  ...desktopConfigSharedStrictFields,
  language: desktopLanguageField,
  appMode: desktopAppModeField,
  standaloneGatewaySetup: desktopStandaloneGatewaySetupField,
  gatewayConsole: desktopGatewayConsoleStrictField,
  theme: desktopThemeField,
  imessage: imessageSettingsStrict.default({
    enabled: false,
    handles: [],
    automationAsked: false,
  }),
  pendingKitRepairHome: z.string().min(1).optional(),
  preferredRuntime: desktopPreferredRuntimeField,
  updateFeedUrl: desktopUpdateFeedUrlField,
  updateMirrorUrl: desktopUpdateMirrorUrlField,
  updateChannel: desktopUpdateChannelField,
  autoCheckUpdates: desktopAutoCheckUpdatesField,
  updateCheckIntervalMinutes: desktopUpdateCheckIntervalMinutesField,
  autoDownloadUpdates: desktopAutoDownloadUpdatesField,
  autoInstallUpdatesWhenIdle: desktopAutoInstallUpdatesWhenIdleField,
  installId: desktopInstallIdField,
  lastSeenChangelogVersion: desktopLastSeenChangelogVersionField,
  lastUpdateInstall: desktopLastUpdateInstallField,
  diagnosticsUploadUrl: desktopDiagnosticsUploadUrlField,
  setupTelemetryUrl: desktopDiagnosticsUploadUrlField,
  setupTelemetryBaselineVersion: desktopSetupTelemetryBaselineVersionField,
  setupTelemetryPrompted: desktopSetupTelemetryPromptedField,
  pendingDriverUpdate: desktopPendingDriverUpdateField,
  airgap: desktopAirgapField,
  coreModules: desktopCoreModulesField,
  mobileCompanion: mobileCompanionConfig.optional(),
  tailscaleMesh: tailscaleMeshConfig.optional(),
  hudIsland: hudIslandConfig.optional(),
  watchPip: watchPipConfigStrict.optional(),
  pointChat: pointChatConfigStrict.optional(),
  globalDictation: globalDictationConfigStrict.optional(),
  meetingCallDetector: meetingCallDetectorConfigStrict.optional(),
  shortcuts: desktopShortcutsStrictField,
  quickPanelPlacement: quickPanelPlacement.optional(),
  companionEndpoint: desktopCompanionEndpointField,
  companionAutoSync: desktopCompanionAutoSyncField,
  companion: companionConfigStrict.optional(),
  developerMode: developerModeConfigSchema.optional(),
  assistantWorkspaces: assistantWorkspacesConfig.optional(),
  hideDockOnClose: desktopHideDockOnCloseField,
  hapticsMode: desktopHapticsModeField,
  powerAwake: powerAwakeConfigStrictField,
});

// Non-secret desktop settings. The Gateway credential is kept apart
// (computer-credential.ts). Keys of older versions, such as sandboxMode,
// are dropped on read.
export const desktopConfig = z.object({
  ...desktopConfigSharedStrictFields,
  // The language the Web client last chose, which the shell's own text
  // follows; unset until the person chooses one (language.ts). A value
  // this version does not offer is dropped, not the whole file.
  language: desktopLanguageField.catch(undefined),
  // Machine-level operating mode orthogonal to account-level Web interfaceMode.
  // "gateway" runs LingerX as a lightweight local model manager + unified API
  // gateway without starting PostgreSQL, TeamHub, Node Services, or Web SPA.
  appMode: desktopAppModeField.catch("full"),
  // Explicitly marks a cold-installed zero-database Standalone Gateway setup
  // (no Postgres/TeamHub/account initialized yet). Always false for managed
  // full installations so missing/corrupt local-server.json fail-closed guards
  // can never be bypassed.
  standaloneGatewaySetup: desktopStandaloneGatewaySetupField.catch(false),
  // Standalone Gateway Console preferences (theme variant including pure black
  // and whether entering Gateway Mode auto-starts Unified Gateway).
  gatewayConsole: desktopGatewayConsoleTolerantField,
  // The appearance preference synced from the Web client, driving Electron's
  // nativeTheme.themeSource across titlebars and auxiliary shell windows.
  theme: desktopThemeField.catch(undefined),
  imessage: imessageSettings.default({
    enabled: false,
    handles: [],
    automationAsked: false,
  }),
  // Retiring a Kit can remove both installation pointers before a replacement is available.
  pendingKitRepairHome: z.string().min(1).optional().catch(undefined),
  // The runtime the person chose in that installation; the daemon marks it
  // so TeamHub places Another Me on it. A value this version does not offer
  // is dropped, not the whole file.
  preferredRuntime: desktopPreferredRuntimeField.catch(undefined),
  // Releases URL of the update feed, for a deployment that publishes its own
  // releases (update-manifest.ts); GitHub's oldwinter/linger when unset.
  // A value that is not a URL is dropped rather than resetting the file.
  updateFeedUrl: desktopUpdateFeedUrlField.catch(undefined),
  // Optional HTTPS mirror prefix for GitHub release downloads (signature and
  // SHA-256 verification remain mandatory).
  updateMirrorUrl: desktopUpdateMirrorUrlField.catch(undefined),
  // Release channel: Desktop shell (`stable` / `daily` / `latest`) plus legacy
  // V2 bundle channel names (`beta` / `canary`) for backward compatibility.
  updateChannel: desktopUpdateChannelField.catch("stable"),
  // Periodically check for updates in the background. When false, only manual
  // "Check for Updates" triggers network checks.
  autoCheckUpdates: desktopAutoCheckUpdatesField.catch(true),
  // Periodic background update check interval in minutes (1h / 6h / 12h / 24h).
  updateCheckIntervalMinutes: desktopUpdateCheckIntervalMinutesField.catch(60),
  // Automatically download newer verified packages in the background. When
  // false, newer versions appear as available with their size until downloaded
  // explicitly (useful on metered networks or traffic-billed proxies).
  autoDownloadUpdates: desktopAutoDownloadUpdatesField.catch(true),
  // Automatically apply verified updates once running tasks and voice sessions
  // stay idle past the quiet debounce window.
  autoInstallUpdatesWhenIdle:
    desktopAutoInstallUpdatesWhenIdleField.catch(true),
  // Stable anonymous identifier used for deterministic rollout bucketing (0..99).
  installId: desktopInstallIdField.catch(undefined),
  // Last app version whose What's New release notes were acknowledged by the user.
  lastSeenChangelogVersion:
    desktopLastSeenChangelogVersionField.catch(undefined),
  // Last completed desktop or V2 backend update install, used to enforce a
  // post-install cooldown/coalescing window and log post-restart recovery.
  lastUpdateInstall: desktopLastUpdateInstallField.catch(undefined),
  // Where Send Diagnostics uploads to (docs/diagnostics-upload.md); set by
  // hand for a self-hosted receiver. An invalid value is dropped, not the
  // whole file.
  diagnosticsUploadUrl: desktopDiagnosticsUploadUrlField.catch(undefined),
  // Optional self-hosted/dev override for one-time anonymous setup telemetry
  // (docs/setup-telemetry.md). Invalid values are dropped safely.
  setupTelemetryUrl: desktopDiagnosticsUploadUrlField.catch(undefined),
  // App version recorded on first launch so the one-time anonymous setup
  // telemetry prompt never triggers on first install and only becomes eligible
  // after a subsequent update.
  setupTelemetryBaselineVersion:
    desktopSetupTelemetryBaselineVersionField.catch(undefined),
  // Permanently set to true as soon as the user interacts with the one-time
  // setup telemetry prompt (Share, No thanks, Close, Esc, or backdrop).
  setupTelemetryPrompted: desktopSetupTelemetryPromptedField.catch(undefined),
  // Persisted when a Windows NVIDIA driver update requires a reboot, so the
  // next launch after reboot can auto-recheck local models and surface a ready
  // notice for the model the person tried to unlock.
  pendingDriverUpdate: desktopPendingDriverUpdateField.catch(undefined),
  // Pure Local Air-Gapped Mode state mirrored alongside <LINGER_HOME>/airgap-state.json.
  airgap: desktopAirgapField.catch({ enabled: false }),
  // Disabled built-in Core Modules (all enabled by default; disabling never deletes data).
  coreModules: desktopCoreModulesField.catch({ disabledIds: [] }),
  mobileCompanion: mobileCompanionConfig.optional().catch(undefined),
  tailscaleMesh: tailscaleMeshConfig.optional().catch(undefined),
  hudIsland: hudIslandConfig.optional().catch(undefined),
  watchPip: watchPipConfigTolerant.optional().catch(undefined),
  pointChat: pointChatConfig.optional().catch(undefined),
  // System-wide offline global dictation preferences (default disabled; never
  // stores dictated text or custom vocabulary on disk).
  globalDictation: globalDictationConfigTolerant.optional().catch(undefined),
  // OS meeting call auto-detector preferences (opt-in default disabled; probes
  // microphone-occupancy metadata only and never captures audio).
  meetingCallDetector: meetingCallDetectorConfigTolerant
    .optional()
    .catch(undefined),
  // Global keyboard shortcut preferences; omitted on older configs so the
  // non-conflicting default applies cleanly.
  shortcuts: desktopShortcutsTolerantField,
  quickPanelPlacement: quickPanelPlacement.optional().catch({ mode: "cursor" }),
  // LingerX Companion endpoint and local sync preference. Air-gapped mode
  // itself is owned separately so Companion stays conflict-free.
  companionEndpoint: desktopCompanionEndpointField.catch(undefined),
  companionAutoSync: desktopCompanionAutoSyncField.catch(undefined),
  // Host-managed manual virtual LAN hosts (EasyTier/ZeroTier/WireGuard/etc.)
  // synced to TeamHub mobilegateway for direct phone pairing.
  companion: companionConfigTolerant,
  // LingerX Developer Mode preferences and opt-in loopback CDP port.
  developerMode: developerModeConfigSchema.optional().catch(undefined),
  // LingerX Assistant visible working folder root and per-assistant overrides.
  assistantWorkspaces: assistantWorkspacesConfig.optional().catch(undefined),
  // macOS-only preference: hide the Dock icon after closing the main window so
  // LingerX stays in the menu bar only (never hides when the tray is unavailable).
  hideDockOnClose: desktopHideDockOnCloseField.catch(false),
  hapticsMode: desktopHapticsModeField.catch(undefined),
  // Smart Power Awake Guard preferences (on-demand sleep prevention while
  // assistants or local models are active, with low-battery auto-pause).
  powerAwake: powerAwakeConfigTolerantField,
});
export type DesktopConfig = z.infer<typeof desktopConfig>;

/**
 * True only when this machine was intentionally cold-installed as a zero-DB
 * Standalone Local Model Gateway and has never been enrolled or configured
 * with a managed local server. Managed full installs (`computerId` or
 * `localServer === true`) always return false so Phase 2 fail-closed guards
 * on missing/corrupt `local-server.json` or `teamhub.json` can never be
 * bypassed.
 */
export function isStandaloneGatewayInstall(
  config: Pick<
    DesktopConfig,
    "standaloneGatewaySetup" | "computerId" | "localServer"
  >,
): boolean {
  return (
    config.standaloneGatewaySetup === true &&
    !config.computerId &&
    config.localServer !== true
  );
}

/**
 * Effective custom V2 update feed URL from environment override or config.
 * Kept inside the config boundary so callers do not read raw `process.env`.
 */
export function configuredUpdateFeedUrl(
  config: Pick<DesktopConfig, "updateFeedUrl">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (
    env.LINGER_UPDATE_FEED_URL?.trim() || config.updateFeedUrl || undefined
  );
}

/**
 * Effective V2 update channel override from `LINGER_UPDATE_CHANNEL`, if valid.
 * Kept inside the config boundary so callers do not read raw `process.env`.
 */
export function configuredUpdateChannelEnv(
  env: NodeJS.ProcessEnv = process.env,
): DesktopConfig["updateChannel"] | undefined {
  const raw = env.LINGER_UPDATE_CHANNEL?.trim();
  if (!raw) return undefined;
  return desktopUpdateChannelField.safeParse(raw).data;
}

/**
 * Whether local loopback HTTP update/changelog feeds are permitted for
 * verification runs. Kept inside `config.ts` so updaters do not read raw
 * `process.env`.
 */
export function allowLoopbackUpdateFeed(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.LINGER_ALLOW_LOOPBACK_TEST_FEED === "1";
}

/**
 * Effective update channel from `LINGER_UPDATE_CHANNEL` env override or config.
 * Kept inside the config boundary so updaters do not read raw `process.env`.
 */
export function configuredUpdateChannel(
  config: Partial<Pick<DesktopConfig, "updateChannel">>,
  env: NodeJS.ProcessEnv = process.env,
): ConfiguredUpdateChannel {
  return configuredUpdateChannelEnv(env) ?? config.updateChannel ?? "stable";
}

/**
 * Whether `LINGER_UPDATE_FEED_URL` is overriding the persisted config value.
 */
export function isUpdateFeedOverriddenByEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(env.LINGER_UPDATE_FEED_URL?.trim());
}

/**
 * Optional HTTPS mirror prefix for GitHub release downloads.
 */
export function configuredUpdateMirrorUrl(
  config: Partial<Pick<DesktopConfig, "updateMirrorUrl">>,
): string | undefined {
  const candidate = config.updateMirrorUrl?.trim();
  return candidate && isValidUpdateMirrorUrl(candidate) ? candidate : undefined;
}

/**
 * Whether periodic background update checks are enabled. Defaults to true when
 * omitted on legacy or partial config snapshots.
 */
export function isAutoCheckUpdatesEnabled(
  config: Partial<Pick<DesktopConfig, "autoCheckUpdates">>,
): boolean {
  return config.autoCheckUpdates !== false;
}

/**
 * Periodic update check interval in milliseconds (defaults to 60 minutes).
 */
export function configuredUpdateCheckIntervalMs(
  config: Partial<Pick<DesktopConfig, "updateCheckIntervalMinutes">>,
): number {
  const minutes = config.updateCheckIntervalMinutes ?? 60;
  return minutes * 60_000;
}

/**
 * Whether newer updates download automatically in the background. Defaults to
 * true when omitted on legacy or partial config snapshots.
 */
export function isAutoDownloadUpdatesEnabled(
  config: Partial<Pick<DesktopConfig, "autoDownloadUpdates">>,
): boolean {
  return config.autoDownloadUpdates !== false;
}

/**
 * Whether downloaded updates should automatically install once running tasks
 * and voice sessions remain idle past the quiet debounce window. Defaults to
 * true when omitted on legacy or partial test config snapshots.
 */
export function isAutoInstallUpdatesWhenIdle(
  config: Partial<Pick<DesktopConfig, "autoInstallUpdatesWhenIdle">>,
): boolean {
  return config.autoInstallUpdatesWhenIdle !== false;
}

export function hasSessionBusAddress(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.DBUS_SESSION_BUS_ADDRESS?.trim()) return true;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir || !path.isAbsolute(runtimeDir)) return false;
  try {
    return statSync(path.join(runtimeDir, "bus")).isSocket();
  } catch {
    return false;
  }
}

// Why config.json, which exists, could not be used: unreadable, not JSON,
// or not the shape above.
export interface UnreadableConfig {
  readonly file: string;
  readonly reason: string;
}

export class ConfigStore {
  readonly #file: string;
  readonly #unreadable: UnreadableConfig | undefined;
  #pointChatPrivacyExclusionsCorrupted = false;
  #pointChatQuickActionsCorrupted = false;
  #rawCorruptedPrivacyExclusions: unknown = undefined;
  #rawCorruptedQuickActions: unknown = undefined;
  #value: DesktopConfig;

  constructor(file: string, defaults: Partial<DesktopConfig> = {}) {
    this.#file = file;
    // Only a missing file is a fresh install. One that exists but cannot be
    // used is kept as it is: the store starts from defaults, never writes
    // over it, and reports it (unreadable) so the app stops before setup.
    let stored: Record<string, unknown> = {};
    let reason: string | undefined;
    try {
      stored = readJson(file);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    const rawPointChat =
      stored.pointChat &&
      typeof stored.pointChat === "object" &&
      !Array.isArray(stored.pointChat)
        ? (stored.pointChat as Record<string, unknown>)
        : undefined;
    if (rawPointChat) {
      const exclRes = parseResilientPrivacyExclusions(
        rawPointChat.privacyExclusions,
      );
      this.#pointChatPrivacyExclusionsCorrupted = exclRes.corrupted;
      if (exclRes.corrupted) {
        this.#rawCorruptedPrivacyExclusions = rawPointChat.privacyExclusions;
      }
      const actionsRes = parseResilientQuickActions(rawPointChat.quickActions);
      this.#pointChatQuickActionsCorrupted = actionsRes.corrupted;
      if (actionsRes.corrupted) {
        this.#rawCorruptedQuickActions = rawPointChat.quickActions;
      }
    }
    const parsed = desktopConfig.safeParse({ ...defaults, ...stored });
    if (!reason && !parsed.success)
      reason = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
    this.#unreadable = reason ? { file, reason } : undefined;
    this.#value =
      parsed.success && !reason
        ? parsed.data
        : desktopConfig.parse({ ...defaults });
  }

  // Set when config.json exists but could not be used.
  unreadable(): UnreadableConfig | undefined {
    return this.#unreadable;
  }

  /**
   * True when `pointChat.privacyExclusions` in config.json contained damaged
   * or non-array entries on load so Point & Chat can log and fail closed on
   * unverified screenshots until the user saves a clean exclusion list.
   */
  pointChatPrivacyExclusionsCorrupted(): boolean {
    return this.#pointChatPrivacyExclusionsCorrupted;
  }

  pointChatQuickActionsCorrupted(): boolean {
    return this.#pointChatQuickActionsCorrupted;
  }

  get(): DesktopConfig {
    return this.#value;
  }

  ensureInstallId(): string {
    if (this.#value.installId) return this.#value.installId;
    const installId = randomUUID();
    this.update({ installId });
    return installId;
  }

  update(
    patch: Partial<DesktopConfig>,
    options?: {
      readonly clearPointChatPrivacyExclusionsCorrupted?: boolean;
      readonly clearPointChatQuickActionsCorrupted?: boolean;
    },
  ): DesktopConfig {
    const next = desktopConfig.parse({ ...this.#value, ...patch });
    const nextPrivacyCorrupted =
      options?.clearPointChatPrivacyExclusionsCorrupted
        ? false
        : this.#pointChatPrivacyExclusionsCorrupted;
    const nextQuickActionsCorrupted =
      options?.clearPointChatQuickActionsCorrupted
        ? false
        : this.#pointChatQuickActionsCorrupted;
    // Defaults must never replace settings that could not be read.
    if (this.#unreadable) {
      this.#value = next;
      if (options?.clearPointChatPrivacyExclusionsCorrupted) {
        this.#pointChatPrivacyExclusionsCorrupted = false;
        this.#rawCorruptedPrivacyExclusions = undefined;
      }
      if (options?.clearPointChatQuickActionsCorrupted) {
        this.#pointChatQuickActionsCorrupted = false;
        this.#rawCorruptedQuickActions = undefined;
      }
      return this.#value;
    }
    // Preserve damaged raw exclusion/action arrays on disk across unrelated
    // writes (e.g. opacity or cardSize) so fail-closed protection survives
    // restarts until the user explicitly saves a clean list.
    let toPersist: Record<string, unknown> = next;
    if ((nextPrivacyCorrupted || nextQuickActionsCorrupted) && next.pointChat) {
      toPersist = {
        ...next,
        pointChat: {
          ...next.pointChat,
          ...(nextPrivacyCorrupted
            ? { privacyExclusions: this.#rawCorruptedPrivacyExclusions }
            : {}),
          ...(nextQuickActionsCorrupted
            ? { quickActions: this.#rawCorruptedQuickActions }
            : {}),
        },
      };
    }
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const staged = `${this.#file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(staged, `${JSON.stringify(toPersist, null, 2)}\n`, {
        mode: 0o600,
      });
      renameSync(staged, this.#file);
    } catch (error) {
      try {
        unlinkSync(staged);
      } catch {
        // Best-effort cleanup of temp file on failed atomic write.
      }
      throw error;
    }
    this.#value = next;
    if (options?.clearPointChatPrivacyExclusionsCorrupted) {
      this.#pointChatPrivacyExclusionsCorrupted = false;
      this.#rawCorruptedPrivacyExclusions = undefined;
    }
    if (options?.clearPointChatQuickActionsCorrupted) {
      this.#pointChatQuickActionsCorrupted = false;
      this.#rawCorruptedQuickActions = undefined;
    }
    return this.#value;
  }
}

// The app's settings. While config.json exists but cannot be used, logs why
// and asks the person (`ask`) to fix or remove it, reading it again each time
// they try again; undefined when they quit instead. Going on with defaults
// would show setup as if this computer were new and write over the file.
export const openConfig = async (
  file: string,
  defaults: Partial<DesktopConfig>,
  log: Logger,
  ask: (problem: UnreadableConfig) => Promise<boolean>,
): Promise<ConfigStore | undefined> => {
  for (;;) {
    const config = new ConfigStore(file, defaults);
    const problem = config.unreadable();
    if (!problem) return config;
    log.error("desktop.config_unreadable", {
      file: problem.file,
      error: problem.reason,
    });
    if (!(await ask(problem))) return undefined;
  }
};

// An absent file reads as empty. Editors such as Windows PowerShell save
// UTF-8 with a byte order mark, which JSON.parse refuses, so it is skipped.
const readJson = (file: string): Record<string, unknown> => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/u, ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("The file does not hold a JSON object");
  return parsed as Record<string, unknown>;
};
