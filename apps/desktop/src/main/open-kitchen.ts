import http from "node:http";

import type {
  BrowserEnvActionResult,
  BrowserEnvCookieImportPreview,
  BrowserEnvCookieImportResult,
  BrowserEnvironment,
  BrowserEnvironmentColor,
  BrowserEnvironmentsSnapshot,
  CuaHumanTakeoverCapsuleOutcome,
  CuaHumanTakeoverHintCapsule,
  CuaHumanTakeoverInputKind,
  CuaHumanTakeoverListenerHealth,
  CuaHumanTakeoverPreferences,
  CuaHumanTakeoverResumeDelaySeconds,
  CuaHumanTakeoverRoomState,
  CuaHumanTakeoverState,
  CuaHumanTakeoverStatus,
  CuaTakeoverHintEntry,
  NativeCuaPipState,
  OpenKitchenActionResult,
  OpenKitchenBlocker,
  OpenKitchenBlockerKind,
  OpenKitchenCursor,
  OpenKitchenFeedStatus,
  OpenKitchenProfileActionResult,
  OpenKitchenProfileSite,
  OpenKitchenProfileSitesSnapshot,
  OpenKitchenSessionSourceKind,
  OpenKitchenSessionState,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  OpenKitchenTakeoverInput,
  WatchPipDaemonPolicyPatch,
  WatchPipScreenRect,
} from "../shared/open-kitchen-api.js";
import type { OptionalPackState } from "../shared/optional-packs-api.js";
import type { PointChatPrivacyExclusion } from "../shared/point-chat.js";
import { isDesktopAirgapEnabled } from "./airgap-guard.js";
import {
  DEFAULT_BROWSER_ENV_ID,
  isValidBrowserEnvColor,
  normalizeBrowserEnvId,
} from "./browser-environments-lingerx.js";
import {
  type DaemonControlHttpResult,
  type DaemonControlRequester,
  resolveDaemonControlSocketPath,
} from "./local-vaults.js";
import {
  clearPreviewPartitionForEnv,
  clearPreviewSiteInEnv,
  closePreviewViewsForEnv,
  importManualCookiesToPreviewPartition,
} from "./preview-views.js";

// The daemon sends a named browser swatch. Watch PiP expects a CSS hex color.
const browserEnvSwatches: Readonly<Record<BrowserEnvironmentColor, string>> = {
  blue: "#3b82f6",
  green: "#10b981",
  orange: "#f97316",
  red: "#f43f5e",
  purple: "#a855f7",
  pink: "#ec4899",
  teal: "#14b8a6",
  yellow: "#eab308",
};

const VALID_STATES = new Set<OpenKitchenSessionState>([
  "idle",
  "browsing",
  "needs_takeover",
  "user_taking_over",
  "resuming",
  "stopped",
  "airgap_blocked",
  "pack_required",
  "error",
]);

const VALID_BLOCKERS = new Set<OpenKitchenBlockerKind>([
  "login_form",
  "qr_code",
  "passkey_sso",
  "two_factor",
  "captcha",
]);

const VALID_SOURCE_KINDS = new Set<OpenKitchenSessionSourceKind>([
  "browser",
  "cua",
]);

const VALID_FEED_STATUSES = new Set<OpenKitchenFeedStatus>([
  "live",
  "input_yield",
  "watchdog_timeout",
  "paused",
]);

const VALID_HUMAN_TAKEOVER_STATUSES = new Set<CuaHumanTakeoverStatus>([
  "idle",
  "monitoring",
  "paused_countdown",
  "paused_manual",
  "resuming",
]);

const VALID_HUMAN_TAKEOVER_INPUT_KINDS = new Set<CuaHumanTakeoverInputKind>([
  "pointer",
  "keyboard",
  "scroll",
]);

const VALID_HUMAN_TAKEOVER_HEALTH = new Set<CuaHumanTakeoverListenerHealth>([
  "idle",
  "active",
  "degraded",
  "unavailable",
]);

const VALID_HUMAN_TAKEOVER_DELAYS = new Set<CuaHumanTakeoverResumeDelaySeconds>(
  [0, 2, 3, 5, 10],
);

const SSE_RECONNECT_BASE_MS = 1_500;
const SSE_RECONNECT_MAX_MS = 15_000;
const SSE_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface OpenKitchenBridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
  readonly resolveStateDirectory?: () => string;
  readonly platform?: NodeJS.Platform;
  readonly resolveComputerUsePackState?: () => Promise<
    OptionalPackState | undefined
  >;
  readonly isAirgapEnabled?: () => boolean;
  readonly getPrivacyExclusions?: () => readonly PointChatPrivacyExclusion[];
  readonly isPrivacyExclusionsCorrupted?: () => boolean;
}

interface RawEnvelope {
  readonly ok?: boolean;
  readonly data?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeCursor(raw: unknown): OpenKitchenCursor | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const x = asNumber(obj.x);
  const y = asNumber(obj.y);
  const viewportWidth = asNumber(obj.viewport_width) ?? 1280;
  const viewportHeight = asNumber(obj.viewport_height) ?? 800;
  const action = asString(obj.action) ?? "click";
  const seq = asNumber(obj.seq) ?? 0;
  if (x === undefined || y === undefined) return undefined;
  const label = asString(obj.label);
  return {
    x,
    y,
    viewportWidth,
    viewportHeight,
    action,
    ...(label ? { label } : {}),
    seq,
  };
}

function normalizeBlocker(raw: unknown): OpenKitchenBlocker | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const kind = asString(obj.kind) as OpenKitchenBlockerKind | undefined;
  if (!kind || !VALID_BLOCKERS.has(kind)) return undefined;
  return {
    kind,
    domain: asString(obj.domain) ?? "",
    displayUrl: asString(obj.display_url) ?? "",
    reasonCode: asString(obj.reason_code) ?? kind,
    detectedAt: asString(obj.detected_at) ?? new Date().toISOString(),
  };
}

function normalizeSession(raw: unknown): OpenKitchenSessionView | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const sessionId = asString(obj.session_id);
  if (!sessionId) return null;
  const rawState = asString(obj.state) as OpenKitchenSessionState | undefined;
  const state: OpenKitchenSessionState =
    rawState && VALID_STATES.has(rawState) ? rawState : "idle";
  const cursor = normalizeCursor(obj.cursor);
  const blocker = normalizeBlocker(obj.blocker);
  const agentId = asString(obj.agent_id);
  const roomId = asString(obj.room_id);
  const runRef = asString(obj.run_ref);
  const taskId = asString(obj.task_id);
  const pageTitle = asString(obj.page_title);
  const displayUrl = asString(obj.display_url);
  const domain = asString(obj.domain);
  const stepKind = asString(obj.step_kind);
  const stepSummary = asString(obj.step_summary);
  const frameDataUrl = asString(obj.frame_data_url);
  const frameWidth = asNumber(obj.frame_width);
  const frameHeight = asNumber(obj.frame_height);
  const errorMessage = asString(obj.error_message);
  const takeoverCount = asNumber(obj.takeover_count);
  const browserEnvId = asString(obj.browser_env_id);
  const browserEnvName = asString(obj.browser_env_name);
  const browserEnvColor = asString(obj.browser_env_color);
  const swatch = browserEnvColor?.trim().toLowerCase();
  const envColor =
    asString(obj.env_color) ||
    (isValidBrowserEnvColor(swatch) ? browserEnvSwatches[swatch] : undefined);
  const envLabel = asString(obj.env_label) || browserEnvName;
  const vaultFillActive =
    typeof obj.vault_fill_active === "boolean"
      ? obj.vault_fill_active
      : undefined;
  const rawSourceKind = asString(obj.source_kind) as
    | OpenKitchenSessionSourceKind
    | undefined;
  const sourceKind =
    rawSourceKind && VALID_SOURCE_KINDS.has(rawSourceKind)
      ? rawSourceKind
      : undefined;
  const appName = asString(obj.app_name);
  const bundleId = asString(obj.bundle_id);
  const rawFeedStatus = asString(obj.feed_status) as
    | OpenKitchenFeedStatus
    | undefined;
  const feedStatus =
    rawFeedStatus && VALID_FEED_STATUSES.has(rawFeedStatus)
      ? rawFeedStatus
      : undefined;
  const feedDegraded =
    typeof obj.feed_degraded === "boolean" ? obj.feed_degraded : undefined;
  const inputYieldUntil = asString(obj.input_yield_until);

  return {
    sessionId,
    ...(agentId ? { agentId } : {}),
    ...(roomId ? { roomId } : {}),
    ...(runRef ? { runRef } : {}),
    ...(taskId ? { taskId } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(appName ? { appName } : {}),
    ...(bundleId ? { bundleId } : {}),
    state,
    ...(pageTitle ? { pageTitle } : {}),
    ...(displayUrl ? { displayUrl } : {}),
    ...(domain ? { domain } : {}),
    ...(stepKind ? { stepKind } : {}),
    ...(stepSummary ? { stepSummary } : {}),
    ...(cursor ? { cursor } : {}),
    ...(blocker ? { blocker } : {}),
    frameSeq: asNumber(obj.frame_seq) ?? 0,
    ...(frameDataUrl ? { frameDataUrl } : {}),
    ...(frameWidth !== undefined ? { frameWidth } : {}),
    ...(frameHeight !== undefined ? { frameHeight } : {}),
    canTakeOver: Boolean(obj.can_take_over),
    interactive: Boolean(obj.interactive),
    isolated: obj.isolated !== false,
    ...(browserEnvId ? { browserEnvId } : {}),
    ...(browserEnvName ? { browserEnvName } : {}),
    ...(browserEnvColor ? { browserEnvColor } : {}),
    updatedAt: asString(obj.updated_at) ?? new Date().toISOString(),
    ...(errorMessage ? { errorMessage } : {}),
    ...(takeoverCount !== undefined ? { takeoverCount } : {}),
    ...(envColor ? { envColor } : {}),
    ...(envLabel ? { envLabel } : {}),
    ...(vaultFillActive !== undefined ? { vaultFillActive } : {}),
    ...(feedStatus ? { feedStatus } : {}),
    ...(feedDegraded !== undefined ? { feedDegraded } : {}),
    ...(inputYieldUntil ? { inputYieldUntil } : {}),
  };
}

function normalizeScreenRect(raw: unknown): WatchPipScreenRect | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const x = asNumber(obj.x);
  const y = asNumber(obj.y);
  const width = asNumber(obj.width);
  const height = asNumber(obj.height);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function normalizeNativeCuaPip(raw: unknown): NativeCuaPipState | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const corner = asNumber(obj.corner);
  const bounds = normalizeScreenRect(obj.bounds);
  return {
    supported: Boolean(obj.supported),
    active: Boolean(obj.active),
    visible: Boolean(obj.visible),
    taskCount: Math.max(0, Math.floor(asNumber(obj.task_count) ?? 0)),
    ...(corner !== undefined ? { corner: Math.floor(corner) } : {}),
    ...(bounds ? { bounds } : {}),
  };
}

function normalizeHumanTakeoverPrefs(
  raw: unknown,
): CuaHumanTakeoverPreferences | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  // Require both explicit boolean `enabled` and a supported numeric preset so
  // empty or malformed daemon payloads never synthesize fake default readbacks.
  if (typeof obj.enabled !== "boolean") return undefined;
  const rawDelay = asNumber(obj.resume_delay_seconds);
  if (
    rawDelay === undefined ||
    !VALID_HUMAN_TAKEOVER_DELAYS.has(
      rawDelay as CuaHumanTakeoverResumeDelaySeconds,
    )
  ) {
    return undefined;
  }
  return {
    enabled: obj.enabled,
    resumeDelaySeconds: rawDelay as CuaHumanTakeoverResumeDelaySeconds,
  };
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) {
      out.push(item);
    }
  }
  return out;
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (k.length > 0 && typeof v === "string" && v.length > 0) {
      out[k] = v;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function normalizeHumanTakeoverHintCapsule(
  value: unknown,
): CuaHumanTakeoverHintCapsule | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const sensitiveSkipped = Boolean(obj.sensitive_skipped);
  if (sensitiveSkipped) {
    // Fail-closed: never forward any metadata when sensitive_skipped is true.
    return undefined;
  }
  const capsuleId = asString(obj.capsule_id);
  const summary = asString(obj.summary);
  if (!capsuleId || !summary) return undefined;
  const pauseId = asString(obj.pause_id);
  const roomId = asString(obj.room_id);
  const agentId = asString(obj.agent_id);
  const appBundleId = asString(obj.app_bundle_id);
  const appName = asString(obj.app_name);
  const windowTitlePattern = asString(obj.window_title_pattern);
  const createdAt = asString(obj.created_at);
  const expiresAt = asString(obj.expires_at);
  return {
    capsuleId,
    ...(pauseId ? { pauseId } : {}),
    ...(roomId ? { roomId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(appBundleId ? { appBundleId } : {}),
    ...(appName ? { appName } : {}),
    ...(windowTitlePattern ? { windowTitlePattern } : {}),
    summary,
    sensitiveSkipped: false,
    ...(createdAt ? { createdAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function normalizeHumanTakeoverCapsuleOutcome(
  value: unknown,
): CuaHumanTakeoverCapsuleOutcome | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const pauseId = asString(obj.pause_id);
  const roomId = asString(obj.room_id);
  const updatedAt = asString(obj.updated_at);
  return {
    ...(pauseId ? { pauseId } : {}),
    ...(roomId ? { roomId } : {}),
    sensitiveSkipped: Boolean(obj.sensitive_skipped),
    hasCapsule: Boolean(obj.has_capsule),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function normalizeTakeoverHintEntry(
  value: unknown,
): CuaTakeoverHintEntry | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const id = asString(obj.id);
  const appBundleId = asString(obj.app_bundle_id);
  const conciseHint = asString(obj.concise_hint);
  if (!id || !appBundleId || !conciseHint) return undefined;
  const appName = asString(obj.app_name);
  return {
    id,
    appBundleId,
    ...(appName ? { appName } : {}),
    windowTitlePattern: asString(obj.window_title_pattern) ?? "",
    conciseHint,
    createdAt: asString(obj.created_at) ?? "",
    lastUsedAt: asString(obj.last_used_at) ?? "",
    useCount: Math.max(0, Math.floor(asNumber(obj.use_count) ?? 0)),
  };
}

function normalizeHumanTakeoverRoomStates(
  value: unknown,
): Record<string, CuaHumanTakeoverRoomState> | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const out: Record<string, CuaHumanTakeoverRoomState> = {};
  let count = 0;
  for (const [roomId, rawEntry] of Object.entries(obj)) {
    if (!roomId) continue;
    const entry = asRecord(rawEntry);
    if (!entry) continue;
    const rawStatus = asString(entry.status) as
      | CuaHumanTakeoverStatus
      | undefined;
    const status: CuaHumanTakeoverStatus =
      rawStatus && VALID_HUMAN_TAKEOVER_STATUSES.has(rawStatus)
        ? rawStatus
        : "idle";
    const rawKind = asString(entry.last_input_kind) as
      | CuaHumanTakeoverInputKind
      | undefined;
    const lastInputKind =
      rawKind && VALID_HUMAN_TAKEOVER_INPUT_KINDS.has(rawKind)
        ? rawKind
        : undefined;
    const pauseId = asString(entry.pause_id);
    const faultStopToken = asString(entry.fault_stop_token);
    const pendingCapsule = normalizeHumanTakeoverHintCapsule(
      entry.pending_capsule,
    );
    const lastCapsuleOutcome = normalizeHumanTakeoverCapsuleOutcome(
      entry.last_capsule_outcome,
    );
    out[roomId] = {
      status,
      paused: Boolean(entry.paused),
      manualHold: Boolean(entry.manual_hold),
      ...(pauseId ? { pauseId } : {}),
      ...(faultStopToken ? { faultStopToken } : {}),
      remainingMs: Math.max(0, Math.round(asNumber(entry.remaining_ms) ?? 0)),
      ...(lastInputKind ? { lastInputKind } : {}),
      activeOperations: Math.max(
        0,
        Math.floor(asNumber(entry.active_operations) ?? 0),
      ),
      ...(pendingCapsule ? { pendingCapsule } : {}),
      ...(lastCapsuleOutcome ? { lastCapsuleOutcome } : {}),
    };
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function normalizeHumanTakeoverState(
  raw: unknown,
): CuaHumanTakeoverState | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const rawStatus = asString(obj.status) as CuaHumanTakeoverStatus | undefined;
  const status: CuaHumanTakeoverStatus =
    rawStatus && VALID_HUMAN_TAKEOVER_STATUSES.has(rawStatus)
      ? rawStatus
      : "idle";
  const rawKind = asString(obj.last_input_kind) as
    | CuaHumanTakeoverInputKind
    | undefined;
  const lastInputKind =
    rawKind && VALID_HUMAN_TAKEOVER_INPUT_KINDS.has(rawKind)
      ? rawKind
      : undefined;
  const rawHealth = asString(obj.listener_health) as
    | CuaHumanTakeoverListenerHealth
    | undefined;
  const listenerHealth =
    rawHealth && VALID_HUMAN_TAKEOVER_HEALTH.has(rawHealth)
      ? rawHealth
      : undefined;
  const daemonInstanceId = asString(obj.daemon_instance_id);
  const stateSeq = asNumber(obj.state_seq);
  const pauseId = asString(obj.pause_id);
  const faultStopToken = asString(obj.fault_stop_token);
  const activeRoomIds = asStringArray(obj.active_room_ids);
  const pausedRoomIds = asStringArray(obj.paused_room_ids);
  const roomPauseIds = asStringRecord(obj.room_pause_ids);
  const roomStates = normalizeHumanTakeoverRoomStates(obj.room_states);
  const activeOperationIds = asStringArray(obj.active_operation_ids);
  const monitorGeneration = asNumber(obj.monitor_generation);
  const listenerDegradedReason = asString(obj.listener_degraded_reason);
  const pendingCapsule = normalizeHumanTakeoverHintCapsule(obj.pending_capsule);
  const lastCapsuleOutcome = normalizeHumanTakeoverCapsuleOutcome(
    obj.last_capsule_outcome,
  );
  const pausedAt = asString(obj.paused_at);
  return {
    ...(daemonInstanceId ? { daemonInstanceId } : {}),
    ...(stateSeq !== undefined
      ? { stateSeq: Math.max(0, Math.floor(stateSeq)) }
      : {}),
    ...(pauseId ? { pauseId } : {}),
    ...(faultStopToken ? { faultStopToken } : {}),
    status,
    paused: Boolean(obj.paused),
    manualHold: Boolean(obj.manual_hold),
    remainingMs: Math.max(0, Math.round(asNumber(obj.remaining_ms) ?? 0)),
    resumeDelayMs: Math.max(0, Math.round(asNumber(obj.resume_delay_ms) ?? 0)),
    ...(lastInputKind ? { lastInputKind } : {}),
    activeOperations: Math.max(
      0,
      Math.floor(asNumber(obj.active_operations) ?? 0),
    ),
    ...(activeRoomIds ? { activeRoomIds } : {}),
    ...(pausedRoomIds ? { pausedRoomIds } : {}),
    ...(roomPauseIds ? { roomPauseIds } : {}),
    ...(roomStates ? { roomStates } : {}),
    ...(activeOperationIds ? { activeOperationIds } : {}),
    ...(monitorGeneration !== undefined
      ? { monitorGeneration: Math.max(0, Math.floor(monitorGeneration)) }
      : {}),
    ...(listenerHealth ? { listenerHealth } : {}),
    ...(obj.listener_degraded ? { listenerDegraded: true } : {}),
    ...(listenerDegradedReason ? { listenerDegradedReason } : {}),
    ...(pendingCapsule ? { pendingCapsule } : {}),
    ...(lastCapsuleOutcome ? { lastCapsuleOutcome } : {}),
    ...(pausedAt ? { pausedAt } : {}),
    updatedAt: asString(obj.updated_at) ?? new Date().toISOString(),
  };
}

export function normalizeOpenKitchenSnapshot(
  raw: unknown,
  enrichment?: {
    readonly packState?: OptionalPackState;
    readonly airgapEnabled?: boolean;
  },
): OpenKitchenSnapshot {
  const obj = asRecord(raw);
  const rawSessions = Array.isArray(obj?.sessions) ? obj.sessions : [];
  const sessions: OpenKitchenSessionView[] = [];
  for (const item of rawSessions) {
    const normalized = normalizeSession(item);
    if (normalized) sessions.push(normalized);
  }
  const daemonInstanceId = asString(obj?.daemon_instance_id);
  const stateSeq = asNumber(obj?.state_seq);
  const activeSessionId = asString(obj?.active_session_id);
  const daemonPackInstalled = Boolean(obj?.pack_installed);
  const packState = enrichment?.packState;
  const packInstalled =
    daemonPackInstalled || packState === "installed" || packState === "bundled";
  const airgapEnabled = Boolean(
    obj?.airgap_enabled || enrichment?.airgapEnabled,
  );
  const nativeCuaPip = normalizeNativeCuaPip(obj?.native_cua_pip);
  const humanTakeover = normalizeHumanTakeoverState(obj?.human_takeover);
  const humanTakeoverPrefs = normalizeHumanTakeoverPrefs(
    obj?.human_takeover_prefs,
  );

  return {
    ...(daemonInstanceId ? { daemonInstanceId } : {}),
    ...(stateSeq !== undefined
      ? { stateSeq: Math.max(0, Math.floor(stateSeq)) }
      : {}),
    available: obj ? obj.available !== false : false,
    packInstalled,
    ...(packState ? { packState } : {}),
    airgapEnabled,
    ...(activeSessionId ? { activeSessionId } : {}),
    sessions,
    ...(nativeCuaPip ? { nativeCuaPip } : {}),
    ...(humanTakeover ? { humanTakeover } : {}),
    ...(humanTakeoverPrefs ? { humanTakeoverPrefs } : {}),
    updatedAt: asString(obj?.updated_at) ?? new Date().toISOString(),
  };
}

export function normalizeProfileSitesSnapshot(
  raw: unknown,
): OpenKitchenProfileSitesSnapshot {
  const obj = asRecord(raw);
  const rawSites = Array.isArray(obj?.sites) ? obj.sites : [];
  const sites: OpenKitchenProfileSite[] = [];
  for (const item of rawSites) {
    const rec = asRecord(item);
    if (!rec) continue;
    const domain = asString(rec.domain);
    if (!domain) continue;
    const lastVisitedAt = asString(rec.last_visited_at);
    sites.push({
      domain,
      origin: asString(rec.origin) ?? `https://${domain}`,
      ...(lastVisitedAt ? { lastVisitedAt } : {}),
      cookieCount: asNumber(rec.cookie_count) ?? 0,
      activeSession: Boolean(rec.active_session),
    });
  }
  const envId = asString(obj?.env_id);
  return {
    ...(envId ? { envId } : {}),
    profileIsolated: obj?.profile_isolated !== false,
    sites,
  };
}

function normalizeBrowserEnvironment(raw: unknown): BrowserEnvironment | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asString(obj.id);
  const name = asString(obj.name);
  const rawColor = asString(obj.color);
  if (!id || !name || !rawColor) return null;
  const isDefault = id === DEFAULT_BROWSER_ENV_ID || Boolean(obj.is_default);
  const color = isDefault
    ? "neutral"
    : isValidBrowserEnvColor(rawColor)
      ? rawColor
      : null;
  if (!color) return null;
  const createdAt = asString(obj.created_at);
  const updatedAt = asString(obj.updated_at);
  return {
    id,
    name,
    color,
    isDefault,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function normalizeBrowserEnvironmentsSnapshot(
  raw: unknown,
): BrowserEnvironmentsSnapshot {
  const obj = asRecord(raw);
  const rawList = Array.isArray(obj?.environments) ? obj.environments : [];
  const environments: BrowserEnvironment[] = [];
  for (const item of rawList) {
    const normalized = normalizeBrowserEnvironment(item);
    if (normalized) environments.push(normalized);
  }
  if (!environments.some((env) => env.id === DEFAULT_BROWSER_ENV_ID)) {
    environments.unshift({
      id: DEFAULT_BROWSER_ENV_ID,
      name: "Default",
      color: "neutral",
      isDefault: true,
    });
  }
  return {
    defaultEnvId: asString(obj?.default_env_id) ?? DEFAULT_BROWSER_ENV_ID,
    environments,
  };
}

function normalizeCookieImportPreview(
  raw: unknown,
  fallbackEnvId: string,
  fallbackDomain: string,
): BrowserEnvCookieImportPreview {
  const obj = asRecord(raw);
  const rejectedDomains = asStringArray(obj?.rejected_domains);
  const cookieNames = asStringArray(obj?.cookie_names);
  const errorCode = asString(obj?.error_code);
  const errorMessage = asString(obj?.error_message);
  return {
    envId: asString(obj?.env_id) ?? fallbackEnvId,
    domain: asString(obj?.domain) ?? fallbackDomain,
    format: asString(obj?.format) ?? "",
    validCount: Math.max(0, Math.floor(asNumber(obj?.valid_count) ?? 0)),
    rejectedCount: Math.max(0, Math.floor(asNumber(obj?.rejected_count) ?? 0)),
    ...(rejectedDomains ? { rejectedDomains } : {}),
    ...(cookieNames ? { cookieNames } : {}),
    canImport: Boolean(obj?.can_import),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function extractError(res: DaemonControlHttpResult): {
  readonly code: string;
  readonly message: string;
} {
  const env = asRecord(res.body) as RawEnvelope | null;
  const errObj = asRecord(env?.error);
  return {
    code: asString(errObj?.code) ?? "OPEN_KITCHEN_ERROR",
    message:
      asString(errObj?.message) ??
      `Local Daemon returned HTTP ${String(res.status)}`,
  };
}

/**
 * Desktop main-process bridge forwarding Open Kitchen live viewport state,
 * SSE frame updates, one-click Take Over actions, emergency Stop, and isolated
 * browser session controls over the owner-only Local Daemon control socket.
 */
export class OpenKitchenBridge {
  readonly #options: OpenKitchenBridgeOptions;
  #sseRequest: http.ClientRequest | undefined;
  #sseReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #sseDeliver: ((snapshot: OpenKitchenSnapshot) => boolean) | undefined;
  readonly #snapshotListeners = new Set<
    (snapshot: OpenKitchenSnapshot) => void
  >();
  #sseActive = false;
  #sseAttempt = 0;
  #sseBlockSeq = 0;
  #sseDeliveredSeq = 0;
  #cachedPackState: OptionalPackState | undefined;
  readonly #watchers = { renderer: new Set<string>(), pip: new Set<string>() };
  readonly #watchRequests = new Map<string, Promise<OpenKitchenActionResult>>();
  #lastDaemonInstanceId: string | undefined;
  #lastStateSeq = 0;
  #retiredDaemonInstanceIds = new Set<string>();
  #lastSnapshot: OpenKitchenSnapshot | undefined;
  #connectionEpoch = 0;
  #appliedVersion = 0;
  #syncedPrivacyExclusionsSig: string | undefined;
  #privacySyncChain: Promise<boolean> = Promise.resolve(true);
  #privacySyncSeq = 0;

  constructor(options: OpenKitchenBridgeOptions) {
    this.#options = options;
  }

  /**
   * Pushes the user's #1952 Point & Chat Privacy Shield exclusion rules to the
   * Local Daemon's human-takeover privacy fuse. Deduplicates identical rule
   * sets and re-syncs automatically across daemon restarts or live changes.
   */
  async syncPrivacyExclusions(
    exclusions?: readonly PointChatPrivacyExclusion[],
    options?: { readonly failClosed?: boolean },
  ): Promise<boolean> {
    const rawList = exclusions ?? this.#options.getPrivacyExclusions?.() ?? [];
    const failClosed =
      options?.failClosed ??
      (exclusions === undefined
        ? Boolean(this.#options.isPrivacyExclusionsCorrupted?.())
        : false);
    const wire = rawList
      .filter(
        (item) =>
          typeof item.pattern === "string" && item.pattern.trim().length > 0,
      )
      .map((item) => ({
        id: item.id,
        pattern: item.pattern.trim(),
        policy: item.policy,
      }));
    const sig = JSON.stringify({ exclusions: wire, failClosed });
    if (this.#syncedPrivacyExclusionsSig === sig && this.#privacySyncSeq > 0) {
      return this.#privacySyncChain;
    }
    // Once another write is queued the last acknowledged value may no longer
    // be current, even if the next edit restores that exact value.
    this.#syncedPrivacyExclusionsSig = undefined;
    const seq = ++this.#privacySyncSeq;

    const run = this.#privacySyncChain
      .catch(() => false)
      .then(async (): Promise<boolean> => {
        // Coalesce superseded updates so older rule sets never overwrite newer
        // ones on the daemon.
        if (seq !== this.#privacySyncSeq) {
          return true;
        }
        if (this.#syncedPrivacyExclusionsSig === sig) {
          return true;
        }
        try {
          const payload = failClosed
            ? { exclusions: wire, fail_closed: true }
            : { exclusions: wire };
          const res = await this.#options.requestDaemon(
            "PUT",
            "/open-kitchen/human-takeover/privacy-exclusions",
            payload,
          );
          const env = asRecord(res.body) as RawEnvelope | null;
          if (res.status >= 200 && res.status < 300 && env?.ok) {
            if (seq === this.#privacySyncSeq) {
              this.#syncedPrivacyExclusionsSig = sig;
            }
            return true;
          }
          return false;
        } catch {
          return false;
        }
      });

    this.#privacySyncChain = run;
    return run;
  }

  #syncEnrichment(): {
    readonly packState?: OptionalPackState;
    readonly airgapEnabled: boolean;
  } {
    const airgapEnabled =
      this.#options.isAirgapEnabled?.() ?? isDesktopAirgapEnabled();
    return {
      ...(this.#cachedPackState ? { packState: this.#cachedPackState } : {}),
      airgapEnabled,
    };
  }

  async #enrichment(): Promise<{
    readonly packState?: OptionalPackState;
    readonly airgapEnabled: boolean;
  }> {
    const airgapEnabled =
      this.#options.isAirgapEnabled?.() ?? isDesktopAirgapEnabled();
    let packState = this.#cachedPackState;
    try {
      const resolved = await this.#options.resolveComputerUsePackState?.();
      if (resolved !== undefined) {
        packState = resolved;
      }
    } catch {
      // Keep last cached state when pack check fails.
    }
    return { ...(packState ? { packState } : {}), airgapEnabled };
  }

  #acceptSnapshotOrder(
    snapshot: OpenKitchenSnapshot,
    options?: {
      readonly reqEpoch?: number;
      readonly reqAppliedVersion?: number;
      readonly source?: "get" | "mutation" | "sse";
      readonly strictGreater?: boolean;
    },
  ): boolean {
    if (
      options?.reqEpoch !== undefined &&
      options.reqEpoch !== this.#connectionEpoch
    ) {
      return false;
    }
    // Reject late GET responses BEFORE mutating cache or retiring the live
    // daemon instance: if ANY newer SSE/mutation/disconnect snapshot applied
    // while this GET was in flight, this GET is stale regardless of its
    // daemonInstanceId or stateSeq.
    if (
      options?.source === "get" &&
      options.reqAppliedVersion !== undefined &&
      this.#appliedVersion > options.reqAppliedVersion
    ) {
      return false;
    }
    if (!snapshot.available) {
      this.#connectionEpoch += 1;
      this.#appliedVersion += 1;
      this.#lastSnapshot = snapshot;
      return true;
    }
    if (snapshot.daemonInstanceId && snapshot.stateSeq !== undefined) {
      if (this.#retiredDaemonInstanceIds.has(snapshot.daemonInstanceId)) {
        return false;
      }
      if (
        this.#lastDaemonInstanceId &&
        this.#lastDaemonInstanceId !== snapshot.daemonInstanceId
      ) {
        // Only an up-to-date request (not a late response from before a newer
        // snapshot applied) may switch and retire the active daemon instance.
        if (
          options?.reqAppliedVersion !== undefined &&
          this.#appliedVersion > options.reqAppliedVersion
        ) {
          return false;
        }
        this.#retiredDaemonInstanceIds.add(this.#lastDaemonInstanceId);
        this.#lastDaemonInstanceId = snapshot.daemonInstanceId;
        this.#lastStateSeq = snapshot.stateSeq;
        this.#syncedPrivacyExclusionsSig = undefined;
      } else if (this.#lastDaemonInstanceId === snapshot.daemonInstanceId) {
        const isStale = options?.strictGreater
          ? snapshot.stateSeq <= this.#lastStateSeq
          : snapshot.stateSeq < this.#lastStateSeq;
        if (isStale) {
          return false;
        }
        this.#lastStateSeq = snapshot.stateSeq;
      } else {
        this.#lastDaemonInstanceId = snapshot.daemonInstanceId;
        this.#lastStateSeq = snapshot.stateSeq;
      }
    }
    this.#appliedVersion += 1;
    this.#lastSnapshot = snapshot;
    if (
      this.#options.getPrivacyExclusions ||
      this.#options.isPrivacyExclusionsCorrupted
    ) {
      void this.syncPrivacyExclusions().catch(() => undefined);
    }
    return true;
  }

  #notifySnapshotListeners(snapshot: OpenKitchenSnapshot): void {
    for (const listener of this.#snapshotListeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures so other subscribers keep receiving updates.
      }
    }
  }

  #emitDisconnectedSnapshot(): void {
    this.#connectionEpoch += 1;
    this.#syncedPrivacyExclusionsSig = undefined;
    this.#privacySyncSeq += 1;
    this.#appliedVersion += 1;
    if (!this.#sseActive) return;
    const enrichment = this.#syncEnrichment();
    const disconnectedSnapshot: OpenKitchenSnapshot = {
      available: false,
      packInstalled:
        enrichment.packState === "installed" ||
        enrichment.packState === "bundled",
      ...(enrichment.packState ? { packState: enrichment.packState } : {}),
      airgapEnabled: enrichment.airgapEnabled,
      sessions: [],
      updatedAt: new Date().toISOString(),
    };
    this.#lastSnapshot = disconnectedSnapshot;
    this.#sseDeliver?.(disconnectedSnapshot);
    this.#notifySnapshotListeners(disconnectedSnapshot);
  }

  async getState(options?: {
    readonly includeFrame?: boolean;
    readonly minSeq?: number;
  }): Promise<OpenKitchenSnapshot> {
    const reqEpoch = this.#connectionEpoch;
    const reqAppliedVersion = this.#appliedVersion;
    const params = new URLSearchParams();
    if (options?.includeFrame === false) params.set("include_frame", "0");
    if (options?.minSeq !== undefined && options.minSeq > 0) {
      params.set("min_seq", String(Math.floor(options.minSeq)));
    }
    const qs = params.toString();
    const path = qs ? `/open-kitchen/state?${qs}` : "/open-kitchen/state";
    try {
      const res = await this.#options.requestDaemon("GET", path);
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        // Use synchronous cached pack enrichment on live daemon GET so initial
        // mounts never trigger outbound optional-pack manifest fetches.
        const snapshot = normalizeOpenKitchenSnapshot(
          env.data,
          this.#syncEnrichment(),
        );
        if (
          !this.#acceptSnapshotOrder(snapshot, {
            reqEpoch,
            reqAppliedVersion,
            source: "get",
          })
        ) {
          return this.#lastSnapshot ?? snapshot;
        }
        return snapshot;
      }
    } catch {
      // Daemon temporarily offline; return graceful unavailable snapshot using
      // synchronous cached metadata ONLY (zero optional-pack lookups / zero
      // outbound manifest fetches on cold offline mounts).
    }
    const enrichment = this.#syncEnrichment();
    return {
      available: false,
      packInstalled:
        enrichment.packState === "installed" ||
        enrichment.packState === "bundled",
      packState: enrichment.packState ?? "not-installed",
      airgapEnabled: enrichment.airgapEnabled,
      sessions: [],
      updatedAt: new Date().toISOString(),
    };
  }

  async #postSessionAction(
    sessionId: string,
    actionPath: string,
    payload?: unknown,
  ): Promise<OpenKitchenActionResult> {
    const reqEpoch = this.#connectionEpoch;
    const reqAppliedVersion = this.#appliedVersion;
    const enrichment = this.#syncEnrichment();
    const encodedId = encodeURIComponent(sessionId);
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        `/open-kitchen/sessions/${encodedId}/${actionPath}`,
        payload ?? {},
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        const snapshot = normalizeOpenKitchenSnapshot(env.data, enrichment);
        const accepted = this.#acceptSnapshotOrder(snapshot, {
          reqEpoch,
          reqAppliedVersion,
          source: "mutation",
        });
        return {
          ok: true,
          ...(accepted ? { snapshot } : {}),
        };
      }
      const err = extractError(res);
      return { ok: false, code: err.code, error: err.message };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  setWatching(
    sessionId: string,
    watching: boolean,
    viewer: "renderer" | "pip" = "renderer",
  ): Promise<OpenKitchenActionResult> {
    // The daemon has one expiring watch per session. Renewals are idempotent
    // per viewer, and only the last viewer may turn the watch off.
    if (watching) {
      this.#watchers[viewer].add(sessionId);
    } else {
      this.#watchers[viewer].delete(sessionId);
      if (
        this.#watchers.renderer.has(sessionId) ||
        this.#watchers.pip.has(sessionId)
      ) {
        return Promise.resolve({ ok: true });
      }
    }

    // A delayed release must not overtake a rapid reopen of the same session.
    const send = () =>
      this.#postSessionAction(sessionId, "watch", { watching });
    const previous = this.#watchRequests.get(sessionId);
    const request = previous ? previous.then(send, send) : send();
    this.#watchRequests.set(sessionId, request);
    return request.finally(() => {
      if (this.#watchRequests.get(sessionId) === request) {
        this.#watchRequests.delete(sessionId);
      }
    });
  }

  startTakeover(sessionId: string): Promise<OpenKitchenActionResult> {
    return this.#postSessionAction(sessionId, "takeover/start", {});
  }

  resumeTakeover(sessionId: string): Promise<OpenKitchenActionResult> {
    return this.#postSessionAction(sessionId, "takeover/resume", {});
  }

  async #requestHumanTakeover(
    method: "PUT" | "POST",
    subpath: string,
    payload: Record<string, unknown>,
  ): Promise<OpenKitchenActionResult> {
    // Dispatch immediately over the local daemon socket with zero await on
    // optional-pack lookups (prevents outbound manifest fetches or timeouts
    // from racing past the 3s auto-resume countdown).
    const reqEpoch = this.#connectionEpoch;
    const reqAppliedVersion = this.#appliedVersion;
    const enrichment = this.#syncEnrichment();
    try {
      const res = await this.#options.requestDaemon(
        method,
        `/open-kitchen/human-takeover/${subpath}`,
        payload,
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        const snapshot = normalizeOpenKitchenSnapshot(env.data, enrichment);
        if (method === "PUT" && subpath === "prefs") {
          const readback = snapshot.humanTakeoverPrefs;
          const matchesEnabled =
            payload.enabled === undefined ||
            readback?.enabled === payload.enabled;
          const matchesDelay =
            payload.resume_delay_seconds === undefined ||
            readback?.resumeDelaySeconds === payload.resume_delay_seconds;
          if (!readback || !matchesEnabled || !matchesDelay) {
            return {
              ok: false,
              code: "INVALID_PREFS_READBACK",
              error:
                "Local daemon response did not confirm the requested preference update",
            };
          }
        }
        const accepted = this.#acceptSnapshotOrder(snapshot, {
          reqEpoch,
          reqAppliedVersion,
          source: "mutation",
        });
        return {
          ok: true,
          ...(accepted ? { snapshot } : {}),
        };
      }
      const err = extractError(res);
      const latestSnapshot = env?.data
        ? normalizeOpenKitchenSnapshot(env.data, enrichment)
        : undefined;
      const acceptedLatest =
        latestSnapshot !== undefined &&
        this.#acceptSnapshotOrder(latestSnapshot, {
          reqEpoch,
          reqAppliedVersion,
          source: "mutation",
        });
      return {
        ok: false,
        code: err.code,
        error: err.message,
        ...(acceptedLatest ? { snapshot: latestSnapshot } : {}),
      };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  async #requestHumanTakeoverHints(
    method: "GET" | "POST",
    subpath: string,
    payload?: Record<string, unknown>,
  ): Promise<OpenKitchenActionResult> {
    const reqEpoch = this.#connectionEpoch;
    const daemon = this.#lastDaemonInstanceId;
    const reqAppliedVersion = this.#appliedVersion;
    const enrichment = this.#syncEnrichment();
    try {
      const res = await this.#options.requestDaemon(
        method,
        `/open-kitchen/human-takeover/${subpath}`,
        payload,
      );
      if (
        reqEpoch !== this.#connectionEpoch ||
        (daemon && daemon !== this.#lastDaemonInstanceId)
      ) {
        return { ok: false, code: "DAEMON_REPLACED" };
      }
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        const dataObj = asRecord(env.data);
        const rawSnapshot = dataObj?.snapshot;
        const snapshot = rawSnapshot
          ? normalizeOpenKitchenSnapshot(rawSnapshot, enrichment)
          : undefined;
        const accepted =
          snapshot !== undefined &&
          this.#acceptSnapshotOrder(snapshot, {
            reqEpoch,
            reqAppliedVersion,
            source: "mutation",
          });
        const hint = normalizeTakeoverHintEntry(dataObj?.hint);
        const rawHints = Array.isArray(dataObj?.hints)
          ? dataObj.hints
          : undefined;
        const hints = rawHints
          ? rawHints
              .map(normalizeTakeoverHintEntry)
              .filter((v): v is CuaTakeoverHintEntry => v !== undefined)
          : undefined;
        return {
          ok: true,
          ...(accepted ? { snapshot } : {}),
          ...(hint ? { hint } : {}),
          ...(hints ? { hints } : {}),
        };
      }
      const err = extractError(res);
      return {
        ok: false,
        code: err.code,
        error: err.message,
      };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  sendTakeoverInput(
    sessionId: string,
    input: OpenKitchenTakeoverInput,
  ): Promise<OpenKitchenActionResult> {
    if (input.type === "human_takeover_hint_action") {
      if (input.action === "list") {
        const params = new URLSearchParams();
        if (input.agentId) params.set("agent_id", input.agentId);
        if (input.roomId) params.set("room_id", input.roomId);
        const qs = params.toString();
        return this.#requestHumanTakeoverHints(
          "GET",
          qs ? `hints?${qs}` : "hints",
        );
      }
      if (input.action === "remember") {
        return this.#requestHumanTakeoverHints("POST", "hints/remember", {
          ...(input.capsuleId ? { capsule_id: input.capsuleId } : {}),
          ...(input.roomId ? { room_id: input.roomId } : {}),
        });
      }
      if (input.action === "dismiss") {
        return this.#requestHumanTakeoverHints("POST", "hints/dismiss", {
          ...(input.capsuleId ? { capsule_id: input.capsuleId } : {}),
          ...(input.roomId ? { room_id: input.roomId } : {}),
        });
      }
      return this.#requestHumanTakeoverHints("POST", "hints/delete", {
        ...(input.hintId ? { hint_id: input.hintId } : {}),
        ...(input.action === "clear_all" ? { clear_all: true } : {}),
        ...(input.agentId ? { agent_id: input.agentId } : {}),
        ...(input.roomId ? { room_id: input.roomId } : {}),
      });
    }
    if (input.type === "human_takeover_prefs") {
      const wire: Record<string, unknown> = {};
      if (input.enabled !== undefined) wire.enabled = input.enabled;
      if (input.resumeDelaySeconds !== undefined) {
        wire.resume_delay_seconds = input.resumeDelaySeconds;
      }
      return this.#requestHumanTakeover("PUT", "prefs", wire);
    }
    if (input.type === "human_takeover_control") {
      const wire: Record<string, unknown> = {
        action: input.action,
      };
      if (input.pauseId) wire.pause_id = input.pauseId;
      if (input.roomId) wire.room_id = input.roomId;
      if (input.scope) wire.scope = input.scope;
      if (input.reason) wire.reason = input.reason;
      if (input.faultStopToken) wire.fault_stop_token = input.faultStopToken;
      if (input.monitorGeneration !== undefined) {
        wire.monitor_generation = input.monitorGeneration;
      }
      if (sessionId && sessionId !== "cua:human-takeover") {
        wire.session_id = sessionId;
      }
      return this.#requestHumanTakeover("POST", "control", wire);
    }
    const wire: Record<string, unknown> = { type: input.type };
    if (input.x !== undefined) wire.x = input.x;
    if (input.y !== undefined) wire.y = input.y;
    if (input.deltaX !== undefined) wire.delta_x = input.deltaX;
    if (input.deltaY !== undefined) wire.delta_y = input.deltaY;
    if (input.button !== undefined) wire.button = input.button;
    if (input.text !== undefined) wire.text = input.text;
    if (input.key !== undefined) wire.key = input.key;
    return this.#postSessionAction(sessionId, "takeover/input", wire);
  }

  stopSession(sessionId: string): Promise<OpenKitchenActionResult> {
    return this.#postSessionAction(sessionId, "stop", {});
  }

  /**
   * Synchronizes unified Watch PiP preferences, lock-screen state, privacy
   * veil status, Flight Mode pause, and anti-overlap bounds to the Local
   * Computer Daemon so macOS native FloatingPIP.swift and cross-platform CUA
   * feeds follow the exact same source of truth.
   */
  async syncWatchPipPolicy(patch: WatchPipDaemonPolicyPatch): Promise<boolean> {
    const wire: Record<string, unknown> = {};
    if (patch.autoShow !== undefined) wire.auto_show = patch.autoShow;
    if (patch.alwaysOnTop !== undefined) wire.always_on_top = patch.alwaysOnTop;
    if (patch.hideInFullscreen !== undefined) {
      wire.hide_in_fullscreen = patch.hideInFullscreen;
    }
    if (patch.contentProtection !== undefined) {
      wire.content_protection = patch.contentProtection;
    }
    if (patch.locked !== undefined) wire.locked = patch.locked;
    if (patch.privacyVeil !== undefined) wire.privacy_veil = patch.privacyVeil;
    if (patch.privacyReason !== undefined) {
      wire.privacy_reason = patch.privacyReason;
    }
    if (patch.airgapPaused !== undefined) {
      wire.airgap_paused = patch.airgapPaused;
    }
    if (patch.watchPipVisible !== undefined) {
      wire.watch_pip_visible = patch.watchPipVisible;
    }
    if (patch.clearAvoidRect) {
      wire.clear_avoid_rect = true;
    } else if (patch.avoidRect) {
      wire.avoid_rect = {
        x: Math.round(patch.avoidRect.x),
        y: Math.round(patch.avoidRect.y),
        width: Math.round(patch.avoidRect.width),
        height: Math.round(patch.avoidRect.height),
      };
    }
    if (patch.nativePipCapable !== undefined) {
      wire.native_pip_capable = patch.nativePipCapable;
    }
    try {
      const res = await this.#options.requestDaemon(
        "PUT",
        "/open-kitchen/watch-pip/policy",
        wire,
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      return res.status >= 200 && res.status < 300 && Boolean(env?.ok);
    } catch {
      return false;
    }
  }

  async listProfileSites(
    envId?: string,
  ): Promise<OpenKitchenProfileSitesSnapshot> {
    const normalizedEnv = normalizeBrowserEnvId(envId, true);
    const query =
      normalizedEnv && normalizedEnv !== DEFAULT_BROWSER_ENV_ID
        ? `?env_id=${encodeURIComponent(normalizedEnv)}`
        : "";
    try {
      const res = await this.#options.requestDaemon(
        "GET",
        `/open-kitchen/profiles/sites${query}`,
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        return normalizeProfileSitesSnapshot(env.data);
      }
    } catch {
      // Daemon offline -> empty list.
    }
    return {
      envId: normalizedEnv ?? DEFAULT_BROWSER_ENV_ID,
      profileIsolated: true,
      sites: [],
    };
  }

  async clearSiteSession(
    domain: string,
    envId?: string,
  ): Promise<OpenKitchenProfileActionResult> {
    const normalizedEnv = normalizeBrowserEnvId(envId, true);
    const payload: Record<string, unknown> = { domain };
    if (normalizedEnv) payload.env_id = normalizedEnv;
    const result = await this.#postProfileClear(payload);
    if (result.ok) {
      try {
        await clearPreviewSiteInEnv(normalizedEnv, domain);
      } catch (cause) {
        return {
          ok: false,
          code: "PREVIEW_PARTITION_CLEAR_FAILED",
          error: cause instanceof Error ? cause.message : String(cause),
          ...(result.profileSites ? { profileSites: result.profileSites } : {}),
        };
      }
    }
    return result;
  }

  async clearAllSessions(
    envId?: string,
  ): Promise<OpenKitchenProfileActionResult> {
    const normalizedEnv = normalizeBrowserEnvId(envId, true);
    const payload: Record<string, unknown> = { clear_all: true };
    if (normalizedEnv) payload.env_id = normalizedEnv;
    const result = await this.#postProfileClear(payload);
    if (result.ok) {
      const targetEnv = normalizedEnv ?? DEFAULT_BROWSER_ENV_ID;
      closePreviewViewsForEnv(targetEnv);
      try {
        await clearPreviewPartitionForEnv(targetEnv, {
          allowDefault: true,
        });
      } catch (cause) {
        return {
          ok: false,
          code: "PREVIEW_PARTITION_CLEAR_FAILED",
          error: cause instanceof Error ? cause.message : String(cause),
          ...(result.profileSites ? { profileSites: result.profileSites } : {}),
        };
      }
    }
    return result;
  }

  async listEnvironments(): Promise<BrowserEnvironmentsSnapshot> {
    try {
      const res = await this.#options.requestDaemon(
        "GET",
        "/open-kitchen/environments",
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        return normalizeBrowserEnvironmentsSnapshot(env.data);
      }
    } catch {
      // Daemon offline -> built-in default environment only.
    }
    return normalizeBrowserEnvironmentsSnapshot(null);
  }

  async createEnvironment(input: {
    readonly name: string;
    readonly color: BrowserEnvironmentColor;
  }): Promise<BrowserEnvActionResult> {
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        "/open-kitchen/environments",
        { name: input.name, color: input.color },
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        const data = asRecord(env.data);
        const created = normalizeBrowserEnvironment(data?.environment);
        const snapshot = normalizeBrowserEnvironmentsSnapshot(data);
        return {
          ok: true,
          ...(created ? { environment: created } : {}),
          snapshot,
        };
      }
      const err = extractError(res);
      return { ok: false, code: err.code, error: err.message };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  async updateEnvironment(input: {
    readonly id: string;
    readonly name: string;
    readonly color: BrowserEnvironmentColor;
  }): Promise<BrowserEnvActionResult> {
    const envId = normalizeBrowserEnvId(input.id, false);
    if (!envId) {
      return {
        ok: false,
        code: "INVALID_ENV_ID",
        error: "Cannot modify the default or an invalid browser environment",
      };
    }
    try {
      const res = await this.#options.requestDaemon(
        "PUT",
        `/open-kitchen/environments/${encodeURIComponent(envId)}`,
        { name: input.name, color: input.color },
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        const data = asRecord(env.data);
        const updated = normalizeBrowserEnvironment(data?.environment);
        const snapshot = normalizeBrowserEnvironmentsSnapshot(data);
        return {
          ok: true,
          ...(updated ? { environment: updated } : {}),
          snapshot,
        };
      }
      const err = extractError(res);
      return { ok: false, code: err.code, error: err.message };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  async deleteEnvironment(id: string): Promise<BrowserEnvActionResult> {
    const envId = normalizeBrowserEnvId(id, false);
    if (!envId) {
      return {
        ok: false,
        code: "DEFAULT_ENV_PROTECTED",
        error: "The default browser environment cannot be deleted",
      };
    }
    // Verify the environment exists in the daemon before touching Electron
    // preview views or partitions, then wipe the Electron partition BEFORE
    // deleting the daemon registry entry. If Electron partition cleanup fails,
    // the daemon entry stays registered so the user can retry from the list;
    // if daemon deletion fails afterward, partition cleanup is idempotent.
    try {
      const listRes = await this.#options.requestDaemon(
        "GET",
        "/open-kitchen/environments",
      );
      const listEnv = asRecord(listRes.body) as RawEnvelope | null;
      if (listRes.status < 200 || listRes.status >= 300 || !listEnv?.ok) {
        const err = extractError(listRes);
        return { ok: false, code: err.code, error: err.message };
      }
      const currentSnapshot = normalizeBrowserEnvironmentsSnapshot(
        listEnv.data,
      );
      if (!currentSnapshot.environments.some((item) => item.id === envId)) {
        return {
          ok: false,
          code: "BROWSER_ENV_NOT_FOUND",
          error: `Browser environment "${envId}" not found`,
          snapshot: currentSnapshot,
        };
      }
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }

    closePreviewViewsForEnv(envId);
    try {
      await clearPreviewPartitionForEnv(envId, { allowDefault: false });
    } catch (cause) {
      return {
        ok: false,
        code: "PREVIEW_PARTITION_CLEAR_FAILED",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }

    try {
      const res = await this.#options.requestDaemon(
        "POST",
        `/open-kitchen/environments/${encodeURIComponent(envId)}/delete`,
        {},
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        const snapshot = normalizeBrowserEnvironmentsSnapshot(env.data);
        return {
          ok: true,
          snapshot,
        };
      }
      const err = extractError(res);
      return { ok: false, code: err.code, error: err.message };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  async previewCookieImport(input: {
    readonly envId: string;
    readonly domain: string;
    readonly rawText: string;
  }): Promise<BrowserEnvCookieImportPreview> {
    const envId = normalizeBrowserEnvId(input.envId, true);
    if (!envId) {
      return {
        envId: input.envId,
        domain: input.domain,
        format: "",
        validCount: 0,
        rejectedCount: 0,
        canImport: false,
        errorCode: "INVALID_ENV_ID",
        errorMessage: "Invalid browser environment ID",
      };
    }
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        `/open-kitchen/environments/${encodeURIComponent(envId)}/cookies/preview`,
        { domain: input.domain, raw_text: input.rawText },
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        return normalizeCookieImportPreview(env.data, envId, input.domain);
      }
      const err = extractError(res);
      return {
        envId,
        domain: input.domain,
        format: "",
        validCount: 0,
        rejectedCount: 0,
        canImport: false,
        errorCode: err.code,
        errorMessage: err.message,
      };
    } catch (cause) {
      return {
        envId,
        domain: input.domain,
        format: "",
        validCount: 0,
        rejectedCount: 0,
        canImport: false,
        errorCode: "DAEMON_UNREACHABLE",
        errorMessage: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  async importCookies(input: {
    readonly envId: string;
    readonly domain: string;
    readonly rawText: string;
  }): Promise<BrowserEnvCookieImportResult> {
    const envId = normalizeBrowserEnvId(input.envId, true);
    if (!envId) {
      return {
        ok: false,
        code: "INVALID_ENV_ID",
        error: "Invalid browser environment ID",
      };
    }
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        `/open-kitchen/environments/${encodeURIComponent(envId)}/cookies/import`,
        { domain: input.domain, raw_text: input.rawText },
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        const data = asRecord(env.data);
        const resolvedEnvId = asString(data?.env_id) ?? envId;
        const resolvedDomain = asString(data?.domain) ?? input.domain;
        const resolvedFormat = asString(data?.format) ?? "";
        const importedCount = Math.max(
          0,
          Math.floor(asNumber(data?.imported_count) ?? 0),
        );
        const appliedLive = Boolean(data?.applied_live);
        const profileSites = normalizeProfileSitesSnapshot(data?.profile_sites);
        try {
          await importManualCookiesToPreviewPartition(
            resolvedEnvId,
            resolvedDomain,
            input.rawText,
          );
        } catch (cause) {
          return {
            ok: false,
            code: "PREVIEW_COOKIE_WRITE_FAILED",
            error: cause instanceof Error ? cause.message : String(cause),
            envId: resolvedEnvId,
            domain: resolvedDomain,
            format: resolvedFormat,
            importedCount,
            appliedLive,
            profileSites,
          };
        }
        return {
          ok: true,
          envId: resolvedEnvId,
          domain: resolvedDomain,
          format: resolvedFormat,
          importedCount,
          appliedLive,
          profileSites,
        };
      }
      const err = extractError(res);
      return { ok: false, code: err.code, error: err.message };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  async #postProfileClear(
    payload: Record<string, unknown>,
  ): Promise<OpenKitchenProfileActionResult> {
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        "/open-kitchen/profiles/sites/clear",
        payload,
      );
      const env = asRecord(res.body) as RawEnvelope | null;
      if (res.status >= 200 && res.status < 300 && env?.ok) {
        return {
          ok: true,
          profileSites: normalizeProfileSitesSnapshot(env.data),
        };
      }
      const err = extractError(res);
      return { ok: false, code: err.code, error: err.message };
    } catch (cause) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  /**
   * Registers an in-process listener (such as WatchPipModule) alongside any
   * renderer SSE subscriber. Keeps the daemon SSE stream ref-counted so
   * closing one viewer never tears down another active viewer's updates.
   */
  addSnapshotListener(
    listener: (snapshot: OpenKitchenSnapshot) => void,
  ): () => void {
    this.#snapshotListeners.add(listener);
    if (this.#lastSnapshot) {
      try {
        listener(this.#lastSnapshot);
      } catch {
        // Best-effort initial replay.
      }
    }
    this.#ensureEventStreamRunning();
    return () => {
      this.#snapshotListeners.delete(listener);
      this.#teardownEventStreamIfIdle();
    };
  }

  /**
   * Starts streaming SSE events from the Local Daemon control socket into the
   * renderer while at least one viewer is subscribed.
   */
  startEventStream(deliver: (snapshot: OpenKitchenSnapshot) => boolean): void {
    this.#sseDeliver = deliver;
    this.#ensureEventStreamRunning();
  }

  stopEventStream(): void {
    this.#sseDeliver = undefined;
    for (const id of this.#watchers.renderer) {
      void this.setWatching(id, false);
    }
    this.#teardownEventStreamIfIdle();
  }

  #ensureEventStreamRunning(): void {
    if (this.#sseActive) return;
    if (!this.#sseDeliver && this.#snapshotListeners.size === 0) return;
    this.#sseActive = true;
    this.#sseAttempt = 0;
    this.#connectSSE();
  }

  #teardownEventStreamIfIdle(): void {
    if (this.#sseDeliver || this.#snapshotListeners.size > 0) return;
    this.#sseActive = false;
    this.#sseBlockSeq += 1;
    this.#sseDeliveredSeq = this.#sseBlockSeq;
    if (this.#sseReconnectTimer) {
      clearTimeout(this.#sseReconnectTimer);
      this.#sseReconnectTimer = undefined;
    }
    if (this.#sseRequest) {
      const request = this.#sseRequest;
      this.#sseRequest = undefined;
      request.destroy();
    }
  }

  #connectSSE(): void {
    if (!this.#sseActive || !this.#options.resolveStateDirectory) return;
    let socketPath: string;
    try {
      socketPath = resolveDaemonControlSocketPath(
        this.#options.resolveStateDirectory(),
        this.#options.platform ?? process.platform,
      );
    } catch {
      this.#scheduleReconnect();
      return;
    }

    // A closed request and its response may both report errors after a
    // replacement is live. Only the current stream can retire itself, once.
    const retire = (notify: boolean): void => {
      if (this.#sseRequest !== req) return;
      this.#sseRequest = undefined;
      this.#sseBlockSeq += 1;
      this.#sseDeliveredSeq = this.#sseBlockSeq;
      if (notify) this.#emitDisconnectedSnapshot();
      this.#scheduleReconnect();
    };
    const disconnect = (): void => retire(true);
    const req = http.request(
      {
        socketPath,
        path: "/open-kitchen/events",
        method: "GET",
        headers: { Accept: "text/event-stream" },
      },
      (res) => {
        res.on("error", disconnect);
        if (this.#sseRequest !== req || (res.statusCode ?? 500) !== 200) {
          retire(false);
          res.resume();
          return;
        }
        this.#sseAttempt = 0;
        if (
          this.#options.getPrivacyExclusions ||
          this.#options.isPrivacyExclusionsCorrupted
        ) {
          this.#syncedPrivacyExclusionsSig = undefined;
          void this.syncPrivacyExclusions().catch(() => undefined);
        }
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (this.#sseRequest !== req) return;
          buffer += chunk;
          if (buffer.length > SSE_MAX_BUFFER_BYTES) {
            buffer = "";
            retire(false);
            req.destroy();
            return;
          }
          let sepIdx = buffer.indexOf("\n\n");
          while (sepIdx >= 0 && this.#sseRequest === req) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            this.#handleSSEBlock(rawBlock);
            sepIdx = buffer.indexOf("\n\n");
          }
        });
        res.on("end", disconnect);
      },
    );
    this.#sseRequest = req;
    req.on("error", disconnect);
    req.end();
  }

  #handleSSEBlock(block: string): void {
    const dataLines: string[] = [];
    for (const rawLine of block.split("\n")) {
      const line = rawLine.replace(/\r$/u, "");
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    if (
      !this.#sseActive ||
      (!this.#sseDeliver && this.#snapshotListeners.size === 0)
    )
      return;
    const seq = ++this.#sseBlockSeq;
    const parsedObj = asRecord(parsed);
    // Any snapshot carrying human_takeover (all live daemon snapshots) is
    // delivered synchronously from cached metadata so optional-pack lookups
    // or outbound manifest fetches never delay pause/resume/stop notifications.
    if (parsedObj && parsedObj.human_takeover !== undefined) {
      this.#sseDeliveredSeq = seq;
      const snapshot = normalizeOpenKitchenSnapshot(
        parsed,
        this.#syncEnrichment(),
      );
      if (
        !this.#acceptSnapshotOrder(snapshot, {
          source: "sse",
          strictGreater: true,
        })
      ) {
        return;
      }
      this.#sseDeliver?.(snapshot);
      this.#notifySnapshotListeners(snapshot);
      return;
    }
    void this.#enrichment().then((enrichment) => {
      if (
        !this.#sseActive ||
        (!this.#sseDeliver && this.#snapshotListeners.size === 0)
      )
        return;
      if (seq < this.#sseDeliveredSeq) return;
      this.#sseDeliveredSeq = seq;
      const snapshot = normalizeOpenKitchenSnapshot(parsed, enrichment);
      if (
        !this.#acceptSnapshotOrder(snapshot, {
          source: "sse",
          strictGreater: true,
        })
      ) {
        return;
      }
      if (enrichment.packState !== undefined) {
        this.#cachedPackState = enrichment.packState;
      }
      this.#sseDeliver?.(snapshot);
      this.#notifySnapshotListeners(snapshot);
    });
  }

  #scheduleReconnect(): void {
    if (!this.#sseActive || this.#sseRequest || this.#sseReconnectTimer) return;
    const delay = Math.min(
      SSE_RECONNECT_MAX_MS,
      SSE_RECONNECT_BASE_MS * 2 ** Math.min(this.#sseAttempt, 4),
    );
    this.#sseAttempt += 1;
    this.#sseReconnectTimer = setTimeout(() => {
      this.#sseReconnectTimer = undefined;
      this.#connectSSE();
    }, delay);
    this.#sseReconnectTimer.unref?.();
  }
}
