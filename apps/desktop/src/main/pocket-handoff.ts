import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  HudActiveAgentItem,
  HudDecisionRiskTier,
  HudDropTarget,
  HudNeedsYouItem,
  HudRiskTier,
} from "../shared/hud-island.js";
import { DEFAULT_POWER_AWAKE_MODE } from "../shared/power-awake-api.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import type { HerdrCoreBridgeModule } from "./herdr-core/module.js";
import type {
  HerdrCoreActivitySummary,
  HerdrCoreActivityTerminal,
} from "./herdr-core/types.js";
import type { Module, ModuleContext } from "./modules.js";
import type { StatusModule } from "./status.js";
import {
  applyRoomsPageToDropTargets,
  buildLiveTrayActivity,
  DEFAULT_AGENT_LABEL,
  EMPTY_NETWORK_PRIVACY,
  fetchLocalModelCheckupSummary,
  findUncoveredRunningRoomIds,
  isLoopbackServerUrl,
  mergeLiveTerminals,
  parseDueTrackingItems,
  parseInboxBlockedTerminals,
  parseRoomActivitySnapshot,
  sanitizeAvatarKey,
  sanitizeLiveActivityLabel,
  sanitizeTextLine,
  sanitizeTrayText,
  summarizeLocalModelCheckup,
  summarizeNetworkPrivacy,
  type LiveLocalModelCheckupSeverity,
  type LiveLocalModelCheckupSummary,
  type LiveNeedsYouDecisionPreview,
  type LiveNeedsYouFailedRoomPreview,
  type LiveNeedsYouPreviewItem,
  type LiveNeedsYouTerminalPreview,
  type LiveNeedsYouTrackingPreview,
  type LiveNetworkPrivacySummary,
  type LiveRunningPreviewItem,
  type LiveRunningRoomPreview,
  type LiveRunningTaskPreview,
  type LiveRunningTerminalPreview,
  type LiveTerminalPreviewItem,
  type LiveTrayActivitySnapshot,
} from "./live-tray-activity.js";

export {
  sanitizeAvatarKey,
  sanitizeLiveActivityLabel,
  sanitizeTrayText,
  summarizeLocalModelCheckup,
};

export type {
  LiveLocalModelCheckupSeverity,
  LiveLocalModelCheckupSummary,
  LiveNeedsYouDecisionPreview,
  LiveNeedsYouFailedRoomPreview,
  LiveNeedsYouPreviewItem,
  LiveNeedsYouTerminalPreview,
  LiveNeedsYouTrackingPreview,
  LiveNetworkPrivacySummary,
  LiveRunningPreviewItem,
  LiveRunningRoomPreview,
  LiveRunningTaskPreview,
  LiveRunningTerminalPreview,
  LiveTerminalPreviewItem,
  LiveTrayActivitySnapshot,
};

type Schemas = components["schemas"];
type DecisionRequestedMessageCard = Schemas["DecisionRequestedMessageCard"];
type DesktopHandoffStateRequest = Schemas["DesktopHandoffStateRequest"];
type DesktopHandoffStateResponse = Schemas["DesktopHandoffStateResponse"];
type LiveActivityRiskTier = Schemas["LiveActivityRiskTier"];
type NeedsYouInboxDecisionItem = Schemas["NeedsYouInboxDecisionItem"];
type NeedsYouInboxResponse = Schemas["NeedsYouInboxResponse"];
type NetworkActivitySnapshot = Schemas["NetworkActivitySnapshot"];
type TenantRoomActivity = Schemas["TenantRoomActivity"];

export type ScreenLockEvent = "lock-screen" | "unlock-screen";

// Electron's powerMonitor lock-screen / unlock-screen bridge, injected for tests.
export interface ScreenLockApi {
  onLockChange(listener: (event: ScreenLockEvent) => void): () => void;
}

export interface LiveActivitySummary {
  readonly active_count: number;
  readonly needs_you_count: number;
  readonly primary_agent_label: string;
  readonly primary_avatar_key?: string;
  readonly progress_current?: number;
  readonly progress_total?: number;
  readonly risk_tier: LiveActivityRiskTier;
}

export interface PocketHandoffSnapshot {
  readonly locked: boolean;
  readonly lockedHandoffActive: boolean;
  readonly online: boolean;
  readonly authenticated: boolean;
  readonly summary: LiveActivitySummary;
  readonly needsYouItems: readonly HudNeedsYouItem[];
  readonly dropTargets: readonly HudDropTarget[];
  readonly activeAgents?: readonly HudActiveAgentItem[];
  readonly waitingWorkItemsCount?: number;
  readonly blockedTerminalsCount?: number;
  readonly herdrWorkingCount: number;
  readonly herdrBlockedCount: number;
  readonly lastInboxSyncAt?: number;
  readonly trayActivity: LiveTrayActivitySnapshot;
}

export interface PocketHandoffOptions {
  readonly screenLock: ScreenLockApi;
  // Session cookie header of the signed-in web session. Never logged.
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  // Optional override for querying local herdr-core terminal activity.
  readonly readHerdrActivity?: () => Promise<HerdrCoreActivitySummary>;
  readonly fetcher?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly minRefreshGapMs?: number;
  readonly lockRefreshTimeoutMs?: number;
  readonly handoffTimeoutMs?: number;
  readonly inboxTimeoutMs?: number;
  readonly powerAwakeTaskTtlMs?: number;
  readonly now?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 18_000;
const DEFAULT_MIN_REFRESH_GAP_MS = 2_500;
const DEFAULT_LOCK_REFRESH_TIMEOUT_MS = 1_200;
const DEFAULT_HANDOFF_TIMEOUT_MS = 1_800;
const DEFAULT_INBOX_TIMEOUT_MS = 8_000;
const DEFAULT_POWER_AWAKE_TASK_TTL_MS = 120_000;
const BACKGROUND_TASK_VERIFY_CONCURRENCY = 4;
const DROP_TARGETS_TTL_MS = 60_000;
const MAX_SUMMARY_LINE_LENGTH = 140;
const ACTIVE_BACKGROUND_TASK_LIVE_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "loading_local_model",
]);

const RISK_ORDER: Readonly<Record<HudRiskTier, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

// Kinds that support direct approve/deny submission via POST /v0/decisions/{id}.
const INLINE_DECISION_KINDS = new Set<string>([
  "runtime_permission",
  "connector_write",
  "agent_change",
  "room_creation",
  "external_access_request",
]);

const DESTRUCTIVE_COMMAND_RE =
  /(?:\brm\b|\brmdir\b|\bsudo\b|\bdoas\b|\bchmod\b|\bchown\b|\bmkfs\b|\bdd\s+if=|\bdiskutil\s+erase\b|\bgit\s+push\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*f|\bdrop\s+(?:table|database)\b|\bdelete\s+from\b|\btruncate\s+table\b|\b(?:curl|wget|nc|netcat|ncat|socat|ssh|scp|sftp)\b|\b(?:bash|sh|zsh|dash|fish)\s+-[a-z]*c\b|\bpython3?\s+-[a-z]*c\b|\bnode\s+-[a-z]*e\b|\b(?:perl|ruby)\s+-[a-z]*e\b|\beval\b|\bkill\s+-9\b|\bpkill\b|\bkillall\b|\bshutdown\b|\breboot\b)/iu;

const SENSITIVE_TARGET_RE =
  /(?:\.lingerx\b|\.orca\b|\.ssh\b|\.aws\b|\.gnupg\b|\.kube\b|\.docker\b|\.netrc\b|\.npmrc\b|\.pypirc\b|\.git-credentials\b|\.env(?:\b|\.)|credentials?\.json\b|keychain|id_rsa\b|id_ed25519\b|id_ecdsa\b|id_dsa\b|\/etc\/shadow\b|\/etc\/passwd\b|\/etc\/master\.passwd\b|\.(?:pem|key|p8|p12|pfx|kdbx)\b)/iu;

const SHELL_METACHAR_RE =
  /(?:&&|\|\||[;`|<>]|[\r\n]|\$\(|\$\{|(?:^|\s)-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)\b|(?:^|\s)--delete\b)/iu;

const HIGH_RISK_JSON_KEYS = new Set<string>([
  "cmd",
  "command",
  "commandline",
  "command_line",
  "shell",
  "script",
  "code",
  "exec",
  "eval",
  "delete",
  "remove",
  "overwrite",
  "write",
  "patch",
  "diff",
  "body",
  "url",
  "endpoint",
]);

const MAX_JSON_INSPECT_BYTES = 65_536;
const MAX_JSON_INSPECT_DEPTH = 16;
const MAX_JSON_INSPECT_NODES = 256;

const HIGH_RISK_AGENT_CHANGE_FIELDS = new Set<string>([
  "prompt",
  "system_prompt",
  "instructions",
  "skills",
  "tools",
  "permissions",
  "mcp_servers",
]);

const READ_ONLY_TOOL_RE =
  /^(?:read|list|get|view|search|find|grep|status|inspect|describe|ls|cat|head|tail)(?:[_-]|$)/iu;

function hasUnsafeCommandOrTargetText(text: string): boolean {
  return (
    DESTRUCTIVE_COMMAND_RE.test(text) ||
    SENSITIVE_TARGET_RE.test(text) ||
    SHELL_METACHAR_RE.test(text)
  );
}

/**
 * Inspects runtime permission input (both plain shell text and JSON payloads)
 * for destructive commands, sensitive paths, shell metacharacters, and
 * execution-oriented JSON keys. Fails closed (`true`) on malformed or overly
 * deep/large JSON payloads so read-only tool prefixes cannot downgrade risk.
 */
function hasUnsafeRuntimePermissionInput(raw: string): boolean {
  if (raw.length > MAX_JSON_INSPECT_BYTES) return true;
  if (DESTRUCTIVE_COMMAND_RE.test(raw) || SENSITIVE_TARGET_RE.test(raw)) {
    return true;
  }

  const trimmed = raw.trim();
  const looksLikeJson =
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith('"');
  if (!looksLikeJson) {
    return SHELL_METACHAR_RE.test(raw);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Malformed JSON-like payload: fail closed instead of bypassing checks.
    return true;
  }

  let visited = 0;
  const walk = (node: unknown, depth: number): boolean => {
    visited += 1;
    if (depth > MAX_JSON_INSPECT_DEPTH || visited > MAX_JSON_INSPECT_NODES) {
      return true;
    }
    if (typeof node === "string") {
      if (hasUnsafeCommandOrTargetText(node)) return true;
      const nested = node.trim();
      if (
        depth < MAX_JSON_INSPECT_DEPTH &&
        (nested.startsWith("{") || nested.startsWith("["))
      ) {
        try {
          const inner: unknown = JSON.parse(nested);
          if (typeof inner === "object" && inner !== null) {
            return walk(inner, depth + 1);
          }
        } catch {
          // Plain string that happens to start with '{' or '['; already regex-checked.
        }
      }
      return false;
    }
    if (Array.isArray(node)) {
      const stringItems: string[] = [];
      for (const item of node) {
        if (typeof item === "string") {
          stringItems.push(item);
        }
        if (walk(item, depth + 1)) return true;
      }
      if (
        stringItems.length >= 2 &&
        hasUnsafeCommandOrTargetText(stringItems.join(" "))
      ) {
        return true;
      }
      return false;
    }
    if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(
        node as Record<string, unknown>,
      )) {
        if (
          HIGH_RISK_JSON_KEYS.has(key.trim().toLowerCase()) ||
          hasUnsafeCommandOrTargetText(key)
        ) {
          return true;
        }
        if (walk(value, depth + 1)) return true;
      }
    }
    return false;
  };

  return walk(parsed, 0);
}

/**
 * Classifies a pending decision card into Green (`low`), Yellow (`medium`), or
 * Red (`high`) risk so the Desktop HUD and Pocket Handoff apply consistent
 * confirmation discipline.
 */
export function classifyDecisionRiskTier(
  card: DecisionRequestedMessageCard,
): HudDecisionRiskTier {
  if (!card || typeof card !== "object") return "high";
  switch (card.kind) {
    case "runtime_permission": {
      const view = card.runtime_permission;
      if (!view || typeof view !== "object") return "high";
      if (
        (typeof view.patch === "string" && view.patch.trim()) ||
        (typeof view.script?.body === "string" && view.script.body.trim())
      ) {
        return "high";
      }
      if (view.kind === "gui") return "high";
      if (typeof view.tool !== "string" || typeof view.input !== "string") {
        return "high";
      }
      const title = typeof view.title === "string" ? view.title : "";
      const rationale =
        typeof view.rationale === "string" ? view.rationale : "";
      if (
        DESTRUCTIVE_COMMAND_RE.test(title) ||
        DESTRUCTIVE_COMMAND_RE.test(rationale) ||
        SENSITIVE_TARGET_RE.test(title) ||
        SENSITIVE_TARGET_RE.test(rationale) ||
        hasUnsafeRuntimePermissionInput(view.input)
      ) {
        return "high";
      }
      if (READ_ONLY_TOOL_RE.test(view.tool)) return "low";
      // Any non-read-only runtime permission hides its full input payload in
      // the compact HUD pill and must be reviewed in LingerX before approving.
      return "high";
    }
    case "connector_write":
      // Connector writes hide full outbound recipients, fields, and body in the
      // compact HUD pill; never allow blind inline approval even when repeatable.
      return "high";
    case "agent_change": {
      const view = card.agent_change;
      if (!view || typeof view !== "object") return "high";
      if (!Array.isArray(view.changes)) return "high";
      if (
        view.changes.some(
          (change) =>
            !change ||
            typeof change.field !== "string" ||
            HIGH_RISK_AGENT_CHANGE_FIELDS.has(change.field.toLowerCase()),
        )
      ) {
        return "high";
      }
      return "medium";
    }
    case "external_access_request":
    case "computer_permission":
      return "high";
    case "room_creation":
    case "connection_auth":
    case "browser_connection":
    case "provider_key":
    case "search_key":
      return "medium";
    case "question":
    case "profile_setup_apps":
    case "profile_setup_sources":
      return "low";
    default:
      return "high";
  }
}

export function summarizeDecisionAction(
  card: DecisionRequestedMessageCard,
): string | undefined {
  if (!card || typeof card !== "object") return undefined;
  if (card.runtime_permission) {
    const view = card.runtime_permission;
    const rationale =
      typeof view.rationale === "string" ? view.rationale.trim() : "";
    const tool = typeof view.tool === "string" ? view.tool : "";
    const title = typeof view.title === "string" ? view.title : "";
    const base = rationale || `${tool}: ${title}`;
    return sanitizeTextLine(base, MAX_SUMMARY_LINE_LENGTH) || undefined;
  }
  if (card.connector_write) {
    const view = card.connector_write;
    const firstTo = Array.isArray(view.message?.to)
      ? view.message?.to[0]
      : undefined;
    const firstFieldVal = Array.isArray(view.fields)
      ? view.fields[0]?.value
      : undefined;
    const target =
      view.message?.destination || firstTo || firstFieldVal || view.account;
    const combined = target
      ? `${view.app ?? ""} · ${view.title ?? ""} (${target})`
      : `${view.app ?? ""} · ${view.title ?? ""}`;
    return sanitizeTextLine(combined, MAX_SUMMARY_LINE_LENGTH) || undefined;
  }
  if (card.agent_change) {
    const view = card.agent_change;
    const changes = Array.isArray(view.changes) ? view.changes : [];
    const fields = changes
      .map((c) => (typeof c?.field === "string" ? c.field.trim() : ""))
      .filter((f) => f.length > 0)
      .join(", ");
    const base = `${view.action ?? "update"} ${view.agent_name ?? ""}`.trim();
    const combined = fields ? `${base} (${fields})` : base;
    return sanitizeTextLine(combined, MAX_SUMMARY_LINE_LENGTH) || undefined;
  }
  if (card.room_creation) {
    return (
      sanitizeTextLine(card.room_creation.name, MAX_SUMMARY_LINE_LENGTH) ||
      undefined
    );
  }
  if (card.external_access_request) {
    const view = card.external_access_request;
    return (
      sanitizeTextLine(
        `${view.provider ?? ""}: ${view.external_display_name ?? ""}`,
        MAX_SUMMARY_LINE_LENGTH,
      ) || undefined
    );
  }
  return undefined;
}

export function toHudNeedsYouItem(
  item: NeedsYouInboxDecisionItem,
): HudNeedsYouItem {
  const card = item.card;
  const riskTier = classifyDecisionRiskTier(card);
  const kind = card?.kind ?? "question";
  const canInlineApprove = INLINE_DECISION_KINDS.has(kind);
  const actionSummary = summarizeDecisionAction(card);
  const requesterName = sanitizeLiveActivityLabel(
    card?.requester?.display_name,
    DEFAULT_AGENT_LABEL,
  );
  const title =
    sanitizeTextLine(card?.title, MAX_SUMMARY_LINE_LENGTH) || requesterName;
  const rawRoomName = typeof item.room_name === "string" ? item.room_name : "";
  return {
    decisionId: item.decision_id,
    expectedVersion: card?.version ?? 0,
    roomId: item.room_id,
    roomName: sanitizeTextLine(rawRoomName, 64) || rawRoomName,
    requesterName,
    kind,
    title,
    ...(actionSummary ? { actionSummary } : {}),
    riskTier,
    canInlineApprove,
    requiresSecondStepConfirm: riskTier === "high",
    ...(kind === "room_creation" ? { requiresDenyComment: true } : {}),
  };
}

function higherRiskTier(a: HudRiskTier, b: HudRiskTier): HudRiskTier {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

async function cancelResponseBody(res: Response): Promise<void> {
  try {
    if (res.body && !res.bodyUsed) {
      await res.body.cancel();
    }
  } catch {
    // Ignore cancellation errors on already-closed or synthetic streams.
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onLateResolve?: (value: T) => void,
): Promise<
  | { readonly aborted: true }
  | { readonly aborted: false; readonly ok: true; readonly value: T }
  | { readonly aborted: false; readonly ok: false; readonly error: unknown }
> {
  if (signal.aborted) {
    promise.then(
      (value) => {
        onLateResolve?.(value);
      },
      () => undefined,
    );
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true as const });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        resolve({ aborted: false as const, ok: true as const, value });
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        resolve({ aborted: false as const, ok: false as const, error });
      },
    );
  });
}

/**
 * Monitors OS screen lock/unlock events, aggregates live Desktop task,
 * herdr-core terminal, and TeamHub Needs You state, and dispatches content-free
 * Pocket Handoff transitions to `POST /v0/me/desktop/handoff-state`.
 */
export interface PocketPowerAwakeRemoteEntry {
  readonly id: string;
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
}

export interface PocketPowerAwakeSnapshot {
  readonly remoteActiveRunIds: readonly string[];
  readonly remoteActiveEntries?: readonly PocketPowerAwakeRemoteEntry[];
  readonly remoteObservedAtMs: number | undefined;
  readonly localTerminalRunIds: readonly string[];
  readonly localObservedAtMs: number | undefined;
  readonly authenticated: boolean;
  readonly online: boolean;
}

interface VerifiedRoomTasksEntry {
  readonly taskIds: readonly string[];
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
}

export class PocketHandoffModule implements Module {
  readonly name = "PocketHandoff";
  readonly dependsOn = ["Config", "Status", "Language"];
  readonly startAfter = ["ComputerDaemon", "HerdrCoreBridge"];

  readonly #options: PocketHandoffOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #pollIntervalMs: number;
  readonly #minRefreshGapMs: number;
  readonly #lockRefreshTimeoutMs: number;
  readonly #handoffTimeoutMs: number;
  readonly #inboxTimeoutMs: number;
  readonly #powerAwakeTaskTtlMs: number;

  #ctx: ModuleContext | undefined;
  #stopped = false;
  #screenLocked = false;
  #lockedHandoffActive = false;
  #authenticated = false;
  #authBackoff = false;
  #lastInboxSyncAt: number | undefined;
  #lastRoomActivitySyncAt: number | undefined;
  #lastHerdrSyncAt: number | undefined;
  #lastTargetsSyncAt: number | undefined;
  #lastEmittedSignature: string | undefined;
  #pollTimer: NodeJS.Timeout | undefined;
  #refreshInFlight: Promise<void> | undefined;
  #refreshInFlightEpoch = -1;
  #refreshInFlightVerifyEpoch = -1;
  #refreshInFlightSkipTargets = false;
  #remoteSyncEpoch = 0;
  #roomActivityRefreshSeq = 0;
  #herdrSampleSeq = 0;
  #dropTargetsSeq = 0;
  #dropTargetsInFlight:
    | { readonly seq: number; readonly promise: Promise<void> }
    | undefined;
  #refreshAbortController: AbortController | undefined;
  #powerAwakeVerifyEpoch = 0;
  #verifyAbortController: AbortController | undefined;
  #handoffQueue: Promise<void> = Promise.resolve();

  #herdrAvailable = false;
  #herdrWorkingCount = 0;
  #herdrBlockedCount = 0;
  #herdrPrimaryLabel: string | undefined;
  #herdrTerminals: readonly HerdrCoreActivityTerminal[] = [];
  #needsYouItems: HudNeedsYouItem[] = [];
  #dueTrackingItems: LiveNeedsYouTrackingPreview[] = [];
  #inboxBlockedTerminals: HudActiveAgentItem[] = [];
  #waitingWorkItemsCount = 0;
  #inboxBlockedTerminalsCount = 0;
  #runningTasks: readonly LiveRunningTaskPreview[] = [];
  #verifiedTasksByRoom = new Map<string, VerifiedRoomTasksEntry>();
  #runningTaskRoomCoverage: ReadonlySet<string> = new Set<string>();
  #runningRoomIds: readonly string[] = [];
  #failedRooms: readonly LiveNeedsYouFailedRoomPreview[] = [];
  #roomDisplayNames = new Map<string, string>();
  #anotherMeRoomId: string | undefined;
  #anotherMeName: string | undefined;
  #networkPrivacy: LiveNetworkPrivacySummary = EMPTY_NETWORK_PRIVACY;
  #localModelCheckup: LiveLocalModelCheckupSummary | undefined;
  #dropTargets: HudDropTarget[] = [];

  // Session burst progress tracking for active runs.
  #burstCompleted = 0;
  #burstTotal = 0;
  #previousActiveCount = 0;

  readonly #unsubscribe: (() => void)[] = [];
  readonly #powerAwakeListeners = new Set<() => void>();

  constructor(options: PocketHandoffOptions) {
    this.#options = options;
    this.#fetch = options.fetcher ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => Date.now());
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#minRefreshGapMs =
      options.minRefreshGapMs ?? DEFAULT_MIN_REFRESH_GAP_MS;
    this.#lockRefreshTimeoutMs =
      options.lockRefreshTimeoutMs ?? DEFAULT_LOCK_REFRESH_TIMEOUT_MS;
    this.#handoffTimeoutMs =
      options.handoffTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS;
    this.#inboxTimeoutMs = options.inboxTimeoutMs ?? DEFAULT_INBOX_TIMEOUT_MS;
    this.#powerAwakeTaskTtlMs =
      options.powerAwakeTaskTtlMs ?? DEFAULT_POWER_AWAKE_TASK_TTL_MS;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopped = false;
    this.#screenLocked = false;
    this.#lockedHandoffActive = false;
    this.#authBackoff = false;
    this.#lastEmittedSignature = undefined;

    const onActivitySignal = (): void => {
      this.#authBackoff = false;
      this.#updateBurstProgress();
      this.#emitUpdated();
      this.#schedulePoll();
      if (this.#canQueryServer()) {
        void this.#refreshIfNeeded(false);
      }
    };

    const onStatusChanged = (): void => {
      const status = ctx.get<StatusModule>("Status").current();
      const online = status.tone === "online" || status.tone === "busy";
      if (online) {
        this.#authBackoff = false;
      } else {
        this.#invalidateRemoteCache();
      }
      this.#updateBurstProgress();
      this.#emitUpdated();
      this.#schedulePoll();
      if (online && this.#canQueryServer()) {
        void this.#refreshIfNeeded(false);
      }
    };

    this.#unsubscribe.push(
      ctx.bus.on("status.changed", onStatusChanged),
      ctx.bus.on("runtime.activity", onActivitySignal),
      ctx.bus.on("computer.connection", onStatusChanged),
      ctx.bus.on("hud-island.changed", () => {
        if (this.#isHudEnabled()) {
          this.#authBackoff = false;
          this.#schedulePoll();
          if (this.#canQueryServer()) {
            void this.#refreshIfNeeded(true);
          }
        }
      }),
      ctx.bus.on("server.changed", () => {
        this.#authBackoff = false;
        this.#invalidateRemoteCache();
        this.#lastTargetsSyncAt = undefined;
        this.#dropTargets = [];
        this.#needsYouItems = [];
        this.#dueTrackingItems = [];
        this.#inboxBlockedTerminals = [];
        this.#inboxBlockedTerminalsCount = 0;
        this.#waitingWorkItemsCount = 0;
        this.#roomDisplayNames.clear();
        this.#anotherMeRoomId = undefined;
        this.#anotherMeName = undefined;
        this.#networkPrivacy = EMPTY_NETWORK_PRIVACY;
        this.#localModelCheckup = undefined;
        this.#emitUpdated();
        this.#schedulePoll();
        if (this.#canQueryServer()) {
          void this.#refreshIfNeeded(true);
        }
      }),
      this.#options.screenLock.onLockChange((event) => {
        if (event === "lock-screen") {
          void this.#handleScreenLock();
        } else if (event === "unlock-screen") {
          void this.#handleScreenUnlock();
        }
      }),
    );

    this.#updateBurstProgress();
    this.#schedulePoll();
    if (this.#canQueryServer()) {
      void this.#refreshIfNeeded(true);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#remoteSyncEpoch += 1;
    this.#roomActivityRefreshSeq += 1;
    this.#herdrSampleSeq += 1;
    this.#dropTargetsSeq += 1;
    this.#powerAwakeVerifyEpoch += 1;
    this.#abortInFlightRefresh();
    this.#abortInFlightVerification();
    this.#lastEmittedSignature = undefined;
    this.#clearPollTimer();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#powerAwakeListeners.clear();
    await this.#handoffQueue.catch(() => undefined);
    this.#ctx = undefined;
  }

  isScreenLocked(): boolean {
    return this.#screenLocked;
  }

  snapshot(): PocketHandoffSnapshot {
    const trayActivity = this.#buildTrayActivity();
    const blockedTerminalsCount = this.#deduplicatedBlockedTerminalsCount();
    return {
      locked: this.#screenLocked,
      lockedHandoffActive: this.#lockedHandoffActive,
      online: this.#isOnline(),
      authenticated: this.#authenticated,
      summary: this.buildSummary(),
      needsYouItems: [...this.#needsYouItems],
      dropTargets: [...this.#dropTargets],
      activeAgents: this.#buildActiveAgents(),
      waitingWorkItemsCount: this.#waitingWorkItemsCount,
      blockedTerminalsCount,
      herdrWorkingCount: this.#herdrWorkingCount,
      herdrBlockedCount: this.#herdrBlockedCount,
      ...(this.#lastInboxSyncAt !== undefined
        ? { lastInboxSyncAt: this.#lastInboxSyncAt }
        : {}),
      trayActivity,
    };
  }

  #buildMergedTerminals(): readonly LiveTerminalPreviewItem[] {
    return mergeLiveTerminals({
      computerId: this.#ctx?.config.get().computerId,
      herdrTerminals: this.#herdrTerminals,
      inboxBlockedTerminals: this.#inboxBlockedTerminals,
    });
  }

  #deduplicatedBlockedTerminalsCount(): number {
    const mergedBlocked = this.#buildMergedTerminals().filter(
      (item) => item.status === "blocked",
    ).length;
    return Math.max(
      mergedBlocked,
      this.#inboxBlockedTerminalsCount,
      this.#herdrBlockedCount,
    );
  }

  #computeRunningCount(): number {
    const uncoveredRooms = findUncoveredRunningRoomIds(
      this.#runningRoomIds,
      this.#runningTaskRoomCoverage,
    ).length;
    const teamhubRunning = this.#runningTasks.length + uncoveredRooms;
    return (
      Math.max(teamhubRunning, this.#runningTaskCount()) +
      this.#herdrWorkingCount
    );
  }

  #buildTrayActivity(): LiveTrayActivitySnapshot {
    return buildLiveTrayActivity({
      needsYouItems: this.#needsYouItems,
      dueTrackingItems: this.#dueTrackingItems,
      failedRooms: this.#failedRooms,
      runningTasks: this.#runningTasks,
      runningRoomIds: this.#runningRoomIds,
      runningTaskRoomCoverage: this.#runningTaskRoomCoverage,
      roomDisplayNames: this.#roomDisplayNames,
      mergedTerminals: this.#buildMergedTerminals(),
      inboxBlockedTerminalsCount: this.#inboxBlockedTerminalsCount,
      herdrBlockedCount: this.#herdrBlockedCount,
      herdrWorkingCount: this.#herdrWorkingCount,
      herdrAvailable: this.#herdrAvailable,
      localDaemonRunning: this.#runningTaskCount(),
      waitingWorkItemsCount: this.#waitingWorkItemsCount,
      anotherMeName: this.#anotherMeName,
      networkPrivacy: this.#networkPrivacy,
      localModelCheckup: this.#localModelCheckup,
    });
  }

  #buildActiveAgents(): readonly HudActiveAgentItem[] {
    const merged: HudActiveAgentItem[] = [];
    const seenKeys = new Set<string>();
    const inboxByAddress = new Map<string, HudActiveAgentItem>();
    const computerId = this.#ctx?.config.get().computerId;
    for (const item of this.#inboxBlockedTerminals) {
      if (item.terminal && item.terminal.computerId === computerId) {
        inboxByAddress.set(item.terminal.address, item);
      }
    }

    for (const term of this.#herdrTerminals) {
      const enriched = inboxByAddress.get(term.address);
      const label = sanitizeLiveActivityLabel(
        term.label || enriched?.label,
        DEFAULT_AGENT_LABEL,
      );
      const detail =
        sanitizeTextLine(term.detail || enriched?.detail, 96) || undefined;
      const machine = term.machine
        ? sanitizeLiveActivityLabel(term.machine, "")
        : enriched?.machine;
      const key = enriched?.id ?? term.address;
      seenKeys.add(key);

      merged.push({
        id: key,
        label,
        status: term.status,
        ...(computerId
          ? { terminal: { computerId, address: term.address } }
          : {}),
        ...(detail ? { detail } : {}),
        ...(machine ? { machine } : {}),
        isRemote: term.isRemote || Boolean(enriched?.isRemote),
        ...(term.progress !== undefined
          ? { progressPercent: term.progress }
          : {}),
        ...(enriched?.roomId ? { roomId: enriched.roomId } : {}),
      });
    }

    for (const item of this.#inboxBlockedTerminals) {
      if (seenKeys.has(item.id)) continue;
      seenKeys.add(item.id);
      merged.push(item);
    }

    merged.sort((a, b) => {
      if (a.status === b.status) return 0;
      return a.status === "blocked" ? -1 : 1;
    });
    return merged.slice(0, 6);
  }

  onPowerAwakeActivityUpdated(listener: () => void): () => void {
    this.#powerAwakeListeners.add(listener);
    return () => {
      this.#powerAwakeListeners.delete(listener);
    };
  }

  /**
   * Invalidates any in-flight verification batch and clears cached verified
   * tasks whenever Power Awake Guard switches to "off" (even if the cache map
   * is currently empty). Issues zero network requests.
   */
  clearPowerAwakeVerifiedTasks(): void {
    this.#powerAwakeVerifyEpoch += 1;
    this.#abortInFlightVerification();
    if (this.#verifiedTasksByRoom.size === 0) return;
    this.#verifiedTasksByRoom.clear();
    this.#emitPowerAwakeUpdated();
    this.#emitUpdated();
  }

  /**
   * Triggers a local refresh when Power Awake Guard transitions from "off"
   * to an active mode while connected to a local loopback TeamHub server.
   * Captures epoch, serverUrl, and tenantId before awaiting any in-flight
   * refresh and re-verifies all four afterwards so switching to a remote
   * server or toggling mode mid-flight never triggers extra remote requests.
   */
  async refreshPowerAwakeIfLocal(): Promise<void> {
    if (!this.#canQueryServer()) return;
    const initialConfig = this.#ctx?.config.get();
    const initialServerUrl = initialConfig?.serverUrl;
    const initialTenantId = initialConfig?.tenantId;
    if (
      !initialServerUrl ||
      !initialTenantId ||
      !isLoopbackServerUrl(initialServerUrl)
    ) {
      return;
    }
    if (!this.#isPowerAwakeVerificationEnabled(true)) return;

    const capturedRemoteSyncEpoch = this.#remoteSyncEpoch;
    const capturedVerifyEpoch = this.#powerAwakeVerifyEpoch;
    const capturedRefreshSeq = this.#roomActivityRefreshSeq;

    if (
      this.#refreshInFlight &&
      this.#refreshInFlightEpoch === capturedRemoteSyncEpoch &&
      this.#refreshInFlightVerifyEpoch === capturedVerifyEpoch
    ) {
      await this.#refreshInFlight.catch(() => undefined);
    }

    if (this.#stopped || !this.#canQueryServer()) return;
    if (
      this.#remoteSyncEpoch !== capturedRemoteSyncEpoch ||
      this.#powerAwakeVerifyEpoch !== capturedVerifyEpoch ||
      this.#roomActivityRefreshSeq !== capturedRefreshSeq
    ) {
      return;
    }
    const currentConfig = this.#ctx?.config.get();
    const currentServerUrl = currentConfig?.serverUrl;
    const currentTenantId = currentConfig?.tenantId;
    if (
      !currentServerUrl ||
      !currentTenantId ||
      currentServerUrl !== initialServerUrl ||
      currentTenantId !== initialTenantId ||
      !isLoopbackServerUrl(currentServerUrl) ||
      !this.#isPowerAwakeVerificationEnabled(true)
    ) {
      return;
    }
    await this.#refreshIfNeeded(true, { skipTargets: true });
  }

  /**
   * Untruncated snapshot of actively executing runs for PowerAwakeGuard.
   * Includes only tasks with explicit `rawStatus === "running"` whose live
   * execution stage was verified against a local loopback TeamHub via
   * `/v0/rooms/{roomId}/background-tasks` (`running` or `loading_local_model`,
   * excluding `pending`, `queued`, `yielded`, `waiting_background`,
   * `waiting_for_approval`, 404/501 responses, and malformed statusless
   * payloads), never infers execution from coarse `running_room_ids`, avoids
   * the Top-8 tray preview cap, preserves per-room `expiresAtMs` without
   * renewing on transient 5xx/network errors, and returns empty remote runs
   * whenever authentication is lost or the server is offline.
   */
  powerAwakeActivity(): PocketPowerAwakeSnapshot {
    const online = this.#isOnline();
    const authenticated = this.#authenticated && !this.#authBackoff;
    const nowMs = this.#now();
    const remoteActiveRunIds: string[] = [];
    const remoteActiveEntries: PocketPowerAwakeRemoteEntry[] = [];
    let latestObservedAtMs: number | undefined;
    if (online && authenticated) {
      const seen = new Set<string>();
      for (const [roomId, entry] of this.#verifiedTasksByRoom) {
        if (entry.expiresAtMs <= nowMs) {
          this.#verifiedTasksByRoom.delete(roomId);
          continue;
        }
        if (
          latestObservedAtMs === undefined ||
          entry.observedAtMs > latestObservedAtMs
        ) {
          latestObservedAtMs = entry.observedAtMs;
        }
        for (const id of entry.taskIds) {
          if (!seen.has(id)) {
            seen.add(id);
            remoteActiveRunIds.push(id);
            remoteActiveEntries.push({
              id,
              observedAtMs: entry.observedAtMs,
              expiresAtMs: entry.expiresAtMs,
            });
          }
        }
      }
    }
    const localTerminalRunIds: string[] = [];
    const seenLocal = new Set<string>();
    for (const term of this.#herdrTerminals) {
      if (term.status !== "working") continue;
      const id = `pocket:terminal:${term.address}`;
      if (!seenLocal.has(id)) {
        seenLocal.add(id);
        localTerminalRunIds.push(id);
      }
    }
    return {
      remoteActiveRunIds,
      remoteActiveEntries,
      remoteObservedAtMs:
        online && authenticated
          ? (latestObservedAtMs ?? this.#lastRoomActivitySyncAt)
          : undefined,
      localTerminalRunIds,
      localObservedAtMs: this.#herdrAvailable
        ? this.#lastHerdrSyncAt
        : undefined,
      authenticated,
      online,
    };
  }

  #invalidateRemoteCache(): void {
    this.#remoteSyncEpoch += 1;
    this.#roomActivityRefreshSeq += 1;
    this.#dropTargetsSeq += 1;
    this.#powerAwakeVerifyEpoch += 1;
    this.#abortInFlightRefresh();
    this.#abortInFlightVerification();
    this.#lastInboxSyncAt = undefined;
    this.#clearRemoteActivityCache();
  }

  #abortInFlightRefresh(): void {
    const controller = this.#refreshAbortController;
    if (!controller) return;
    this.#refreshAbortController = undefined;
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on already-aborted controllers.
    }
  }

  #abortInFlightVerification(): void {
    const controller = this.#verifyAbortController;
    if (!controller) return;
    this.#verifyAbortController = undefined;
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on already-aborted controllers.
    }
  }

  #clearRemoteActivityCache(): void {
    const hadVerified = this.#verifiedTasksByRoom.size > 0;
    this.#runningRoomIds = [];
    this.#runningTasks = [];
    this.#verifiedTasksByRoom.clear();
    this.#runningTaskRoomCoverage = new Set<string>();
    this.#failedRooms = [];
    this.#lastRoomActivitySyncAt = undefined;
    if (hadVerified) {
      this.#emitPowerAwakeUpdated();
    }
  }

  #isPowerAwakeVerificationEnabled(isLocalServer: boolean): boolean {
    if (!isLocalServer) return false;
    const mode =
      this.#ctx?.config.get().powerAwake?.mode ?? DEFAULT_POWER_AWAKE_MODE;
    return mode !== "off";
  }

  #pruneExpiredVerifiedTasks(nowMs: number): void {
    for (const [roomId, entry] of this.#verifiedTasksByRoom) {
      if (entry.expiresAtMs <= nowMs) {
        this.#verifiedTasksByRoom.delete(roomId);
      }
    }
  }

  #verifiedTasksSignature(): string {
    if (this.#verifiedTasksByRoom.size === 0) return "";
    const parts: string[] = [];
    for (const [roomId, entry] of [...this.#verifiedTasksByRoom.entries()].sort(
      ([a], [b]) => a.localeCompare(b),
    )) {
      parts.push(
        `${roomId}:${String(entry.observedAtMs)}:${String(entry.expiresAtMs)}:${entry.taskIds.join(",")}`,
      );
    }
    return parts.join("|");
  }

  #verifiedTaskIdsSorted(): readonly string[] {
    if (this.#verifiedTasksByRoom.size === 0) return [];
    const ids = new Set<string>();
    for (const entry of this.#verifiedTasksByRoom.values()) {
      for (const id of entry.taskIds) ids.add(id);
    }
    return [...ids].sort();
  }

  #emitPowerAwakeUpdated(): void {
    for (const listener of [...this.#powerAwakeListeners]) {
      try {
        listener();
      } catch {
        // Isolate listener failures from pocket sync loop.
      }
    }
  }

  buildSummary(): LiveActivitySummary {
    const activeCount = this.#computeRunningCount();
    const blockedTerminals = this.#deduplicatedBlockedTerminalsCount();
    const needsYouCount =
      this.#needsYouItems.length +
      this.#waitingWorkItemsCount +
      blockedTerminals +
      this.#dueTrackingItems.length +
      this.#failedRooms.length;

    let riskTier: LiveActivityRiskTier = "none";
    for (const item of this.#needsYouItems) {
      riskTier = higherRiskTier(riskTier, item.riskTier);
    }
    if (riskTier === "none" && blockedTerminals > 0) {
      riskTier = "medium";
    } else if (
      riskTier === "none" &&
      (this.#waitingWorkItemsCount > 0 ||
        this.#dueTrackingItems.length > 0 ||
        this.#failedRooms.length > 0)
    ) {
      riskTier = "low";
    }

    const firstDecision = this.#needsYouItems[0];
    const primaryAgentLabel = sanitizeLiveActivityLabel(
      firstDecision?.requesterName ??
        this.#herdrPrimaryLabel ??
        DEFAULT_AGENT_LABEL,
      DEFAULT_AGENT_LABEL,
    );
    const primaryAvatarKey = sanitizeAvatarKey(
      firstDecision?.requesterAvatarKey,
    );

    const progressTotal =
      activeCount > 0
        ? Math.max(this.#burstTotal, activeCount)
        : this.#burstTotal > 0 && this.#burstCompleted > 0
          ? this.#burstTotal
          : undefined;
    const progressCurrent =
      progressTotal !== undefined
        ? Math.min(progressTotal, this.#burstCompleted)
        : undefined;

    return {
      active_count: activeCount,
      needs_you_count: needsYouCount,
      primary_agent_label: primaryAgentLabel,
      ...(primaryAvatarKey ? { primary_avatar_key: primaryAvatarKey } : {}),
      ...(progressCurrent !== undefined
        ? { progress_current: progressCurrent }
        : {}),
      ...(progressTotal !== undefined ? { progress_total: progressTotal } : {}),
      risk_tier: riskTier,
    };
  }

  async refreshNow(): Promise<void> {
    this.#authBackoff = false;
    await this.#refreshIfNeeded(true);
  }

  async refreshIfStale(maxAgeMs = 3_000): Promise<void> {
    if (!this.#canQueryServer()) return;
    if (
      this.#lastInboxSyncAt !== undefined &&
      this.#now() - this.#lastInboxSyncAt < maxAgeMs
    ) {
      return;
    }
    await this.#refreshIfNeeded(false);
  }

  async ensureDropTargets(): Promise<readonly HudDropTarget[]> {
    const stale =
      this.#lastTargetsSyncAt === undefined ||
      this.#now() - this.#lastTargetsSyncAt > DROP_TARGETS_TTL_MS;
    if (this.#dropTargets.length === 0 || stale) {
      const syncEpoch = this.#remoteSyncEpoch;
      await this.#fetchDropTargets({
        isCurrent: () =>
          !this.#stopped &&
          syncEpoch === this.#remoteSyncEpoch &&
          this.#isOnline(),
      });
      // If a newer concurrent #fetchDropTargets superseded ours while we were
      // in flight and no targets are committed yet, wait for it to finish.
      if (this.#dropTargets.length === 0 && this.#dropTargetsInFlight) {
        await this.#dropTargetsInFlight.promise.catch(() => undefined);
      }
    }
    return [...this.#dropTargets];
  }

  removeDecisionOptimistically(decisionId: string): void {
    const next = this.#needsYouItems.filter(
      (item) => item.decisionId !== decisionId,
    );
    if (next.length === this.#needsYouItems.length) return;
    this.#needsYouItems = next;
    this.#emitUpdated();
  }

  #runningTaskCount(): number {
    if (!this.#ctx) return 0;
    try {
      const status = this.#ctx.get<StatusModule>("Status").current();
      return Math.max(0, status.running);
    } catch {
      return 0;
    }
  }

  #isOnline(): boolean {
    if (!this.#ctx) return false;
    try {
      const tone = this.#ctx.get<StatusModule>("Status").current().tone;
      return tone === "online" || tone === "busy";
    } catch {
      return false;
    }
  }

  #isHudEnabled(): boolean {
    return Boolean(this.#ctx?.config.get().hudIsland?.enabled);
  }

  #canQueryServer(): boolean {
    if (this.#stopped || !this.#ctx || this.#authBackoff) return false;
    if (!this.#isOnline()) return false;
    const { serverUrl, tenantId } = this.#ctx.config.get();
    return Boolean(serverUrl && tenantId);
  }

  #shouldPoll(): boolean {
    return !this.#stopped && !this.#screenLocked && this.#canQueryServer();
  }

  #updateBurstProgress(): void {
    const activeCount = this.#computeRunningCount();
    if (activeCount > 0) {
      if (this.#previousActiveCount === 0) {
        this.#burstCompleted = 0;
        this.#burstTotal = activeCount;
      } else if (activeCount < this.#previousActiveCount) {
        this.#burstCompleted += this.#previousActiveCount - activeCount;
        this.#burstTotal = Math.max(
          this.#burstTotal,
          this.#burstCompleted + activeCount,
        );
      } else if (activeCount > this.#previousActiveCount) {
        this.#burstTotal = Math.max(
          this.#burstTotal,
          this.#burstCompleted + activeCount,
        );
      }
    } else if (this.#previousActiveCount > 0) {
      this.#burstCompleted += this.#previousActiveCount;
      this.#burstTotal = Math.max(this.#burstTotal, this.#burstCompleted);
    }
    this.#previousActiveCount = activeCount;
  }

  #schedulePoll(): void {
    this.#clearPollTimer();
    if (!this.#shouldPoll()) return;
    if (this.#pollIntervalMs <= 0) return;
    this.#pollTimer = setInterval(() => {
      if (!this.#shouldPoll()) {
        this.#clearPollTimer();
        return;
      }
      void this.#refreshIfNeeded(false);
    }, this.#pollIntervalMs);
    this.#pollTimer.unref?.();
  }

  #clearPollTimer(): void {
    if (!this.#pollTimer) return;
    clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
  }

  async #readHerdrActivity(): Promise<HerdrCoreActivitySummary> {
    if (this.#options.readHerdrActivity) {
      try {
        return await this.#options.readHerdrActivity();
      } catch {
        return { available: false, workingCount: 0, blockedCount: 0 };
      }
    }
    if (!this.#ctx) {
      return { available: false, workingCount: 0, blockedCount: 0 };
    }
    try {
      const herdr = this.#ctx.get<HerdrCoreBridgeModule>("HerdrCoreBridge");
      return await herdr.getActivitySummary();
    } catch {
      return { available: false, workingCount: 0, blockedCount: 0 };
    }
  }

  #refreshIfNeeded(
    force: boolean,
    options: {
      readonly timeoutMs?: number;
      readonly skipTargets?: boolean;
    } = {},
  ): Promise<void> {
    if (this.#stopped || !this.#ctx) return Promise.resolve();
    const syncEpoch = this.#remoteSyncEpoch;
    const verifyEpoch = this.#powerAwakeVerifyEpoch;
    const skipTargets = options.skipTargets ?? false;
    if (
      this.#refreshInFlight &&
      this.#refreshInFlightEpoch === syncEpoch &&
      this.#refreshInFlightVerifyEpoch === verifyEpoch &&
      (!this.#refreshInFlightSkipTargets || skipTargets)
    ) {
      return this.#refreshInFlight;
    }
    if (
      !force &&
      this.#lastInboxSyncAt !== undefined &&
      this.#now() - this.#lastInboxSyncAt < this.#minRefreshGapMs
    ) {
      return Promise.resolve();
    }
    this.#roomActivityRefreshSeq += 1;
    const refreshSeq = this.#roomActivityRefreshSeq;
    this.#abortInFlightRefresh();
    const refreshAbort = new AbortController();
    this.#refreshAbortController = refreshAbort;
    this.#refreshInFlightEpoch = syncEpoch;
    this.#refreshInFlightVerifyEpoch = verifyEpoch;
    this.#refreshInFlightSkipTargets = skipTargets;
    const task = this.#refreshState(
      options.timeoutMs ?? this.#inboxTimeoutMs,
      skipTargets,
      syncEpoch,
      verifyEpoch,
      refreshSeq,
      refreshAbort,
    ).finally(() => {
      if (this.#refreshAbortController === refreshAbort) {
        this.#refreshAbortController = undefined;
      }
      if (this.#refreshInFlight === task) {
        this.#refreshInFlight = undefined;
        this.#refreshInFlightEpoch = -1;
        this.#refreshInFlightVerifyEpoch = -1;
        this.#refreshInFlightSkipTargets = false;
      }
    });
    this.#refreshInFlight = task;
    return task;
  }

  async #refreshState(
    timeoutMs = this.#inboxTimeoutMs,
    skipTargets = false,
    syncEpoch = this.#remoteSyncEpoch,
    verifyEpoch = this.#powerAwakeVerifyEpoch,
    refreshSeq = this.#roomActivityRefreshSeq,
    refreshAbort = new AbortController(),
  ): Promise<void> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopped) return;

    const isCurrentLocalRefresh = (): boolean =>
      !this.#stopped &&
      !refreshAbort.signal.aborted &&
      refreshSeq === this.#roomActivityRefreshSeq &&
      syncEpoch === this.#remoteSyncEpoch;

    const isCurrentRefresh = (): boolean =>
      isCurrentLocalRefresh() && this.#isOnline();

    this.#herdrSampleSeq += 1;
    const herdrSeq = this.#herdrSampleSeq;
    const herdr = await this.#readHerdrActivity();
    const isCurrentHerdr =
      !this.#stopped &&
      !refreshAbort.signal.aborted &&
      herdrSeq === this.#herdrSampleSeq;
    if (isCurrentHerdr) {
      this.#herdrAvailable = Boolean(herdr.available);
      this.#herdrWorkingCount = Math.max(0, herdr.workingCount);
      this.#herdrBlockedCount = Math.max(0, herdr.blockedCount);
      this.#herdrPrimaryLabel = herdr.primaryLabel;
      this.#herdrTerminals = herdr.terminals ?? [];
      if (this.#herdrAvailable) {
        this.#lastHerdrSyncAt = this.#now();
      }
      this.#updateBurstProgress();
    }

    if (!isCurrentLocalRefresh()) {
      return;
    }

    if (!this.#canQueryServer()) {
      if (!this.#isOnline()) {
        this.#invalidateRemoteCache();
      }
      if (isCurrentHerdr) {
        this.#emitUpdated();
      }
      return;
    }

    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId) {
      this.#invalidateRemoteCache();
      this.#emitUpdated();
      return;
    }

    let cookie: string | undefined;
    try {
      cookie = await this.#options.sessionCookie(serverUrl);
    } catch {
      cookie = undefined;
    }
    if (!isCurrentRefresh()) return;
    if (!cookie) {
      this.#authenticated = false;
      this.#authBackoff = true;
      this.#invalidateRemoteCache();
      this.#clearPollTimer();
      this.#emitUpdated();
      return;
    }

    const encodedTenant = encodeURIComponent(tenantId);
    const headers = { accept: "application/json", cookie };
    const fetchJson = async (pathname: string): Promise<Response> => {
      const perRequestTimeout = AbortSignal.timeout(timeoutMs);
      const signal =
        typeof AbortSignal.any === "function"
          ? AbortSignal.any([perRequestTimeout, refreshAbort.signal])
          : refreshAbort.signal;
      return this.#fetch(new URL(pathname, serverUrl), {
        method: "GET",
        headers,
        redirect: "error",
        signal,
      });
    };

    const isLocalServer = isLoopbackServerUrl(serverUrl);
    const [
      inboxSettled,
      activitySettled,
      networkSettled,
      daemonNetwork,
      localCheckup,
    ] = await Promise.all([
      fetchJson(`/v0/tenants/${encodedTenant}/inbox/needs-you`).then(
        (res) => ({ ok: true as const, res }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      fetchJson(`/v0/tenants/${encodedTenant}/room-activity`).then(
        (res) => ({ ok: true as const, res }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      isLocalServer
        ? fetchJson("/v0/local/network-activity").then(
            (res) => ({ ok: true as const, res }),
            (error: unknown) => ({ ok: false as const, error }),
          )
        : Promise.resolve(undefined),
      isLocalServer ? this.#readDaemonNetworkSnapshot() : Promise.resolve(null),
      fetchLocalModelCheckupSummary(fetchJson, encodedTenant, this.#now()),
    ]);
    if (!isCurrentRefresh()) {
      if (inboxSettled.ok) void cancelResponseBody(inboxSettled.res);
      if (activitySettled.ok) void cancelResponseBody(activitySettled.res);
      if (networkSettled?.ok) void cancelResponseBody(networkSettled.res);
      return;
    }

    if (
      (inboxSettled.ok &&
        (inboxSettled.res.status === 401 || inboxSettled.res.status === 403)) ||
      (activitySettled.ok &&
        (activitySettled.res.status === 401 ||
          activitySettled.res.status === 403))
    ) {
      if (inboxSettled.ok) void cancelResponseBody(inboxSettled.res);
      if (activitySettled.ok) void cancelResponseBody(activitySettled.res);
      if (networkSettled?.ok) void cancelResponseBody(networkSettled.res);
      this.#authenticated = false;
      this.#authBackoff = true;
      this.#invalidateRemoteCache();
      this.#clearPollTimer();
      this.#emitUpdated();
      return;
    }

    const localComputerId = ctx.config.get().computerId;
    let syncedAny = false;

    if (inboxSettled.ok) {
      if (inboxSettled.res.ok) {
        try {
          const body =
            (await inboxSettled.res.json()) as Partial<NeedsYouInboxResponse>;
          if (!isCurrentRefresh()) return;
          syncedAny = true;
          this.#authenticated = true;

          const decisions = Array.isArray(body.decisions)
            ? body.decisions
                .filter(
                  (item) =>
                    item != null &&
                    typeof item === "object" &&
                    !item.snoozed &&
                    item.card?.status === "pending",
                )
                .map(toHudNeedsYouItem)
            : [];
          const waitingItems = Array.isArray(body.waiting_work_items)
            ? body.waiting_work_items.filter((item) => !item.snoozed).length
            : (body.counts?.waiting ?? 0);
          const parsedBlocked = parseInboxBlockedTerminals(
            body.herdr_terminals,
            localComputerId,
          );
          this.#inboxBlockedTerminals = parsedBlocked.items;
          const blockedHerdr = parsedBlocked.count;

          this.#dueTrackingItems = parseDueTrackingItems(
            body.due_tracking_items,
          );

          this.#needsYouItems = decisions;
          this.#waitingWorkItemsCount = Math.max(0, waitingItems);
          this.#inboxBlockedTerminalsCount = Math.max(0, blockedHerdr);
        } catch (error) {
          if (!isCurrentRefresh()) return;
          ctx.log.warn("pocket_handoff.inbox_refresh_failed", {
            error: String(error),
          });
        }
      } else {
        void cancelResponseBody(inboxSettled.res);
      }
    } else {
      ctx.log.warn("pocket_handoff.inbox_refresh_failed", {
        error: String(inboxSettled.error),
      });
    }

    if (!isCurrentRefresh()) return;
    const prevVerifiedSig = this.#verifiedTasksSignature();
    if (activitySettled.ok && activitySettled.res.ok) {
      try {
        const body =
          (await activitySettled.res.json()) as Partial<TenantRoomActivity>;
        if (!isCurrentRefresh()) return;
        const parsed = parseRoomActivitySnapshot(body, this.#roomDisplayNames);
        syncedAny = true;
        this.#authenticated = true;
        this.#runningRoomIds = parsed.runningRoomIds;
        this.#runningTasks = parsed.runningTasks;
        this.#runningTaskRoomCoverage = parsed.runningTaskRoomCoverage;
        this.#failedRooms = parsed.failedRooms;
        this.#lastRoomActivitySyncAt = this.#now();

        if (
          this.#isPowerAwakeVerificationEnabled(isLocalServer) &&
          verifyEpoch === this.#powerAwakeVerifyEpoch
        ) {
          const fetchRoomJson = (
            pathname: string,
            batchSignal: AbortSignal,
          ): Promise<Response> => {
            const perRequestTimeout = AbortSignal.timeout(timeoutMs);
            const signal =
              typeof AbortSignal.any === "function"
                ? AbortSignal.any([
                    perRequestTimeout,
                    batchSignal,
                    refreshAbort.signal,
                  ])
                : batchSignal;
            return this.#fetch(new URL(pathname, serverUrl), {
              method: "GET",
              headers,
              redirect: "error",
              signal,
            });
          };
          const outcome = await this.#verifyExecutingBackgroundTasks(
            parsed.runningTasks,
            fetchRoomJson,
            syncEpoch,
            verifyEpoch,
            refreshSeq,
            refreshAbort.signal,
          );
          if (outcome === "unauthenticated") {
            // Auth loss was already cleared and emitted immediately inside the
            // worker before awaiting slow siblings.
            return;
          }
          if (!isCurrentRefresh()) {
            return;
          }
        } else if (
          !this.#isPowerAwakeVerificationEnabled(isLocalServer) &&
          verifyEpoch === this.#powerAwakeVerifyEpoch
        ) {
          // Remote TeamHub or Power Awake mode === "off": issue zero
          // /background-tasks GETs and hold no verified remote entries.
          this.#verifiedTasksByRoom.clear();
          if (this.#verifiedTasksSignature() !== prevVerifiedSig) {
            this.#emitPowerAwakeUpdated();
          }
        }
      } catch (error) {
        if (!isCurrentRefresh()) return;
        // Truncated/transport parse failure on /room-activity: retain any
        // unexpired verified entries at their original expiresAtMs (no renewal).
        if (verifyEpoch === this.#powerAwakeVerifyEpoch) {
          this.#pruneExpiredVerifiedTasks(this.#now());
          if (this.#verifiedTasksSignature() !== prevVerifiedSig) {
            this.#emitPowerAwakeUpdated();
          }
        }
        ctx.log.warn("pocket_handoff.room_activity_refresh_failed", {
          error: String(error),
        });
      }
    } else if (
      activitySettled.ok &&
      (activitySettled.res.status === 501 ||
        (activitySettled.res.status >= 400 &&
          activitySettled.res.status < 500 &&
          activitySettled.res.status !== 429))
    ) {
      // Confirmed non-transient rejection (404/501/410/etc.): clear verified cache immediately.
      await cancelResponseBody(activitySettled.res);
      if (!isCurrentRefresh() || verifyEpoch !== this.#powerAwakeVerifyEpoch) {
        return;
      }
      this.#verifiedTasksByRoom.clear();
      if (this.#verifiedTasksSignature() !== prevVerifiedSig) {
        this.#emitPowerAwakeUpdated();
      }
    } else {
      // Transient /room-activity failure (5xx excluding 501, 429, or transport
      // error): prune expired entries without extending original expiresAtMs.
      if (activitySettled.ok) {
        await cancelResponseBody(activitySettled.res);
      }
      if (!isCurrentRefresh() || verifyEpoch !== this.#powerAwakeVerifyEpoch) {
        return;
      }
      this.#pruneExpiredVerifiedTasks(this.#now());
      if (this.#verifiedTasksSignature() !== prevVerifiedSig) {
        this.#emitPowerAwakeUpdated();
      }
    }

    if (isLocalServer) {
      await this.#updateNetworkPrivacy(
        networkSettled,
        daemonNetwork,
        isCurrentRefresh,
        refreshAbort.signal,
      );
      if (!isCurrentRefresh()) return;
    } else {
      this.#networkPrivacy = EMPTY_NETWORK_PRIVACY;
    }
    this.#localModelCheckup = localCheckup;

    if (syncedAny) {
      this.#lastInboxSyncAt = this.#now();
      this.#updateBurstProgress();
    }

    if (
      !skipTargets &&
      isCurrentRefresh() &&
      syncedAny &&
      (this.#lastTargetsSyncAt === undefined ||
        this.#now() - this.#lastTargetsSyncAt > DROP_TARGETS_TTL_MS)
    ) {
      await this.#fetchDropTargets({
        isCurrent: isCurrentRefresh,
        signal: refreshAbort.signal,
      });
    }

    if (!isCurrentRefresh()) return;
    this.#emitUpdated();
  }

  async #verifyExecutingBackgroundTasks(
    runningTasks: readonly LiveRunningTaskPreview[],
    fetchRoomJson: (
      pathname: string,
      batchSignal: AbortSignal,
    ) => Promise<Response>,
    syncEpoch: number,
    verifyEpoch: number,
    refreshSeq: number,
    refreshSignal: AbortSignal,
  ): Promise<"done" | "stale" | "unauthenticated"> {
    const batchAbort = new AbortController();
    let sawAuthLoss = false;
    const isCurrentBatch = (): boolean =>
      !sawAuthLoss &&
      !batchAbort.signal.aborted &&
      !refreshSignal.aborted &&
      !this.#stopped &&
      refreshSeq === this.#roomActivityRefreshSeq &&
      syncEpoch === this.#remoteSyncEpoch &&
      verifyEpoch === this.#powerAwakeVerifyEpoch &&
      this.#isOnline() &&
      this.#isPowerAwakeVerificationEnabled(true);

    if (!isCurrentBatch()) {
      return "stale";
    }

    const candidatesByRoom = new Map<string, LiveRunningTaskPreview[]>();
    for (const task of runningTasks) {
      if (task.rawStatus !== "running") continue;
      const roomId = task.originRoomId || task.roomId;
      if (!roomId) continue;
      let list = candidatesByRoom.get(roomId);
      if (!list) {
        list = [];
        candidatesByRoom.set(roomId, list);
      }
      list.push(task);
    }

    if (candidatesByRoom.size === 0) {
      // Confirmed empty across the whole tenant (zero candidates in flight):
      // clear verified entries immediately.
      if (this.#verifiedTasksByRoom.size > 0) {
        this.#verifiedTasksByRoom.clear();
        this.#emitPowerAwakeUpdated();
        this.#emitUpdated();
      }
      return "done";
    }

    // Snapshot pre-batch verified rooms without pre-pruning live entries while
    // candidate rooms are in flight so room handoffs (room A queued -> room B
    // running) and same-room task replacements (T1 -> T2) never create a
    // transient empty set that resets paused_manual.
    const prevVerifiedByRoom = new Map<string, VerifiedRoomTasksEntry>(
      this.#verifiedTasksByRoom,
    );
    const finalRooms = new Map<string, VerifiedRoomTasksEntry>();

    // Abort any older orphaned verification batch and register this batch's controller.
    this.#abortInFlightVerification();
    this.#verifyAbortController = batchAbort;

    const recordTransientRetention = (
      roomId: string,
      candidates: readonly LiveRunningTaskPreview[],
    ): void => {
      const nowMs = this.#now();
      const prev = prevVerifiedByRoom.get(roomId);
      if (!prev || prev.expiresAtMs <= nowMs) {
        return;
      }
      const candidateIds = new Set(candidates.map((t) => t.id));
      const retainedIds = prev.taskIds.filter((id) => candidateIds.has(id));
      if (retainedIds.length === 0) {
        return;
      }
      // Preserve exact original observedAtMs and expiresAtMs (never renew!).
      finalRooms.set(roomId, {
        taskIds: retainedIds,
        observedAtMs: prev.observedAtMs,
        expiresAtMs: prev.expiresAtMs,
      });
    };

    const handleAuthLoss = (): void => {
      if (sawAuthLoss) return;
      sawAuthLoss = true;
      batchAbort.abort();
      if (this.#verifyAbortController === batchAbort) {
        this.#verifyAbortController = undefined;
      }
      this.#authenticated = false;
      this.#authBackoff = true;
      this.#invalidateRemoteCache();
      this.#clearPollTimer();
      this.#emitUpdated();
    };

    const entries = [...candidatesByRoom.entries()];
    let nextIndex = 0;
    const workerCount = Math.min(
      BACKGROUND_TASK_VERIFY_CONCURRENCY,
      entries.length,
    );

    try {
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          if (!isCurrentBatch()) return;
          const idx = nextIndex;
          nextIndex += 1;
          if (idx >= entries.length) return;
          const [roomId, candidates] = entries[idx]!;

          const fetchResult = await raceWithAbort(
            fetchRoomJson(
              `/v0/rooms/${encodeURIComponent(roomId)}/background-tasks`,
              batchAbort.signal,
            ),
            batchAbort.signal,
            (lateRes) => {
              void cancelResponseBody(lateRes);
            },
          );
          if (fetchResult.aborted) return;
          if (!isCurrentBatch()) {
            if (fetchResult.ok) {
              await cancelResponseBody(fetchResult.value);
            }
            return;
          }
          if (!fetchResult.ok) {
            // Network error or per-request timeout: retain unexpired prior
            // verified entry for this room without renewing expiresAtMs.
            recordTransientRetention(roomId, candidates);
            continue;
          }

          const res = fetchResult.value;
          if (res.status === 401 || res.status === 403) {
            await cancelResponseBody(res);
            if (!isCurrentBatch()) return;
            handleAuthLoss();
            return;
          }

          // Check 404 / 501 / non-429 4xx BEFORE >= 500 so 501 clears
          // immediately on batch commit instead of being retained as 5xx.
          if (
            res.status === 404 ||
            res.status === 501 ||
            (res.status >= 400 && res.status < 500 && res.status !== 429)
          ) {
            await cancelResponseBody(res);
            if (!isCurrentBatch()) return;
            continue;
          }

          if (res.status === 429 || res.status >= 500) {
            await cancelResponseBody(res);
            if (!isCurrentBatch()) return;
            recordTransientRetention(roomId, candidates);
            continue;
          }

          if (!res.ok) {
            await cancelResponseBody(res);
            if (!isCurrentBatch()) return;
            continue;
          }

          // Read and parse the full response body BEFORE releasing this worker
          // slot so concurrency stays strictly bounded and fast rooms publish
          // immediately without waiting for slow siblings.
          const jsonResult = await raceWithAbort(
            res.json() as Promise<{
              readonly items?: ReadonlyArray<{
                readonly id?: unknown;
                readonly status?: unknown;
              }>;
            }>,
            batchAbort.signal,
          );
          if (jsonResult.aborted) {
            await cancelResponseBody(res);
            return;
          }
          if (!isCurrentBatch()) {
            await cancelResponseBody(res);
            return;
          }
          if (!jsonResult.ok) {
            // Truncated/aborted JSON stream: treat as transient without renewing.
            await cancelResponseBody(res);
            recordTransientRetention(roomId, candidates);
            continue;
          }

          const body = jsonResult.value;
          if (!Array.isArray(body?.items)) {
            // Malformed payload: omit from finalRooms (fail closed on commit).
            continue;
          }

          const liveStatusByTaskId = new Map<string, string>();
          for (const item of body.items) {
            if (
              item &&
              typeof item === "object" &&
              typeof item.id === "string" &&
              item.id.trim() &&
              typeof item.status === "string"
            ) {
              liveStatusByTaskId.set(item.id.trim(), item.status);
            }
          }
          const confirmedIds: string[] = [];
          const seen = new Set<string>();
          for (const task of candidates) {
            const rawTaskId = task.id.startsWith("task:")
              ? task.id.slice("task:".length)
              : task.id;
            const liveStatus = liveStatusByTaskId.get(rawTaskId);
            if (
              liveStatus !== undefined &&
              ACTIVE_BACKGROUND_TASK_LIVE_STATUSES.has(liveStatus) &&
              !seen.has(task.id)
            ) {
              seen.add(task.id);
              confirmedIds.push(task.id);
            }
          }

          if (!isCurrentBatch()) return;
          if (confirmedIds.length > 0) {
            const observedAtMs = this.#now();
            const entry: VerifiedRoomTasksEntry = {
              taskIds: confirmedIds,
              observedAtMs,
              expiresAtMs: observedAtMs + this.#powerAwakeTaskTtlMs,
            };
            finalRooms.set(roomId, entry);
            // Publish confirmed active rooms immediately so fast running rooms
            // lock without waiting for slow siblings; negative deletions wait
            // for atomic batch commit below.
            const prevSig = this.#verifiedTasksSignature();
            this.#verifiedTasksByRoom.set(roomId, entry);
            if (this.#verifiedTasksSignature() !== prevSig) {
              this.#emitPowerAwakeUpdated();
              this.#emitUpdated();
            }
          }
        }
      });
      await Promise.all(workers);
    } finally {
      if (this.#verifyAbortController === batchAbort) {
        this.#verifyAbortController = undefined;
      }
    }

    if (sawAuthLoss) {
      return "unauthenticated";
    }
    if (!isCurrentBatch()) {
      return "stale";
    }

    // Atomically commit the full batch result (applying any cleared rooms,
    // task replacements, 404/501 rejections, and expired-503 evictions at once
    // now that no candidate rooms remain in flight).
    const prevCommitSig = this.#verifiedTasksSignature();
    this.#verifiedTasksByRoom = finalRooms;
    if (this.#verifiedTasksSignature() !== prevCommitSig) {
      this.#emitPowerAwakeUpdated();
      this.#emitUpdated();
    }
    return "done";
  }

  async #readDaemonNetworkSnapshot(): Promise<unknown[] | null> {
    if (!this.#ctx) return null;
    try {
      const daemon = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
      if (typeof daemon.networkActivity?.snapshot !== "function") return null;
      return await daemon.networkActivity.snapshot(false);
    } catch {
      return null;
    }
  }

  async #updateNetworkPrivacy(
    serverSettled:
      | { readonly ok: true; readonly res: Response }
      | { readonly ok: false; readonly error: unknown }
      | undefined,
    daemonEvents: unknown[] | null,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (!isCurrent()) {
      if (serverSettled?.ok) void cancelResponseBody(serverSettled.res);
      return;
    }
    let serverBody: Partial<NetworkActivitySnapshot> | undefined;
    if (serverSettled?.ok) {
      if (serverSettled.res.ok) {
        const jsonResult = await raceWithAbort(
          serverSettled.res.json() as Promise<Partial<NetworkActivitySnapshot>>,
          signal,
        );
        if (jsonResult.aborted || !isCurrent()) {
          await cancelResponseBody(serverSettled.res);
          return;
        }
        serverBody = jsonResult.ok ? jsonResult.value : undefined;
      } else {
        await cancelResponseBody(serverSettled.res);
      }
    }
    if (!isCurrent()) return;
    this.#networkPrivacy = summarizeNetworkPrivacy(
      serverBody,
      daemonEvents,
      this.#now(),
    );
  }

  async #fetchDropTargets(options?: {
    readonly isCurrent?: () => boolean;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopped || !this.#canQueryServer()) return;
    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId) return;

    const syncEpoch = this.#remoteSyncEpoch;
    this.#dropTargetsSeq += 1;
    const targetsSeq = this.#dropTargetsSeq;
    const baseCurrent = options?.isCurrent ?? (() => !this.#stopped);
    const parentSignal = options?.signal;
    const isCurrent = (): boolean =>
      !this.#stopped &&
      !(parentSignal?.aborted ?? false) &&
      targetsSeq === this.#dropTargetsSeq &&
      syncEpoch === this.#remoteSyncEpoch &&
      baseCurrent() &&
      this.#ctx?.config.get().serverUrl === serverUrl &&
      this.#ctx?.config.get().tenantId === tenantId;

    if (!isCurrent()) return;

    const run = (async (): Promise<void> => {
      let cookie: string | undefined;
      try {
        cookie = await this.#options.sessionCookie(serverUrl);
      } catch {
        return;
      }
      if (!cookie || !isCurrent()) return;

      const headers = { accept: "application/json", cookie };
      const fetchWithSignal = (pathname: string): Promise<Response> => {
        const perRequestTimeout = AbortSignal.timeout(DEFAULT_INBOX_TIMEOUT_MS);
        const signal =
          parentSignal && typeof AbortSignal.any === "function"
            ? AbortSignal.any([perRequestTimeout, parentSignal])
            : (parentSignal ?? perRequestTimeout);
        return this.#fetch(new URL(pathname, serverUrl), {
          method: "GET",
          headers,
          redirect: "error",
          signal,
        });
      };

      // Collect all results into local temporaries; commit instance fields ONLY
      // after all awaits finish and isCurrent() still holds.
      const targets: HudDropTarget[] = [];
      const seen = new Set<string>();
      const discoveredRoomNames = new Map<string, string>();
      let nextAnotherMeRoomId: string | undefined;
      let nextAnotherMeName: string | undefined;
      const fallbackAnotherMeName = this.#anotherMeName;
      const fallbackAnotherMeRoomId = this.#anotherMeRoomId;

      const anotherMeFetch = parentSignal
        ? await raceWithAbort(
            fetchWithSignal(
              `/v0/tenants/${encodeURIComponent(tenantId)}/another-me`,
            ),
            parentSignal,
            (lateRes) => {
              void cancelResponseBody(lateRes);
            },
          )
        : await fetchWithSignal(
            `/v0/tenants/${encodeURIComponent(tenantId)}/another-me`,
          ).then(
            (value) => ({ aborted: false as const, ok: true as const, value }),
            (error: unknown) => ({
              aborted: false as const,
              ok: false as const,
              error,
            }),
          );
      if (anotherMeFetch.aborted || !isCurrent()) {
        if (!anotherMeFetch.aborted && anotherMeFetch.ok) {
          await cancelResponseBody(anotherMeFetch.value);
        }
        return;
      }
      if (anotherMeFetch.ok) {
        if (anotherMeFetch.value.ok) {
          const jsonResult = parentSignal
            ? await raceWithAbort(
                anotherMeFetch.value.json() as Promise<unknown>,
                parentSignal,
              )
            : await (anotherMeFetch.value.json() as Promise<unknown>).then(
                (value) => ({
                  aborted: false as const,
                  ok: true as const,
                  value,
                }),
                (error: unknown) => ({
                  aborted: false as const,
                  ok: false as const,
                  error,
                }),
              );
          if (jsonResult.aborted || !isCurrent()) {
            await cancelResponseBody(anotherMeFetch.value);
            return;
          }
          const rawAnotherMe = jsonResult.ok ? jsonResult.value : null;
          if (
            rawAnotherMe !== null &&
            typeof rawAnotherMe === "object" &&
            !Array.isArray(rawAnotherMe) &&
            typeof (rawAnotherMe as { readonly room_id?: unknown }).room_id ===
              "string" &&
            (rawAnotherMe as { readonly room_id: string }).room_id.trim() !== ""
          ) {
            const roomId = (rawAnotherMe as { readonly room_id: string })
              .room_id;
            nextAnotherMeRoomId = roomId;
            seen.add(roomId);
            targets.push({
              roomId,
              label: fallbackAnotherMeName || DEFAULT_AGENT_LABEL,
              isDefault: true,
            });
          }
        } else {
          await cancelResponseBody(anotherMeFetch.value);
        }
      }

      if (!isCurrent()) return;

      const roomsFetch = parentSignal
        ? await raceWithAbort(
            fetchWithSignal(
              `/v0/tenants/${encodeURIComponent(tenantId)}/rooms?limit=50`,
            ),
            parentSignal,
            (lateRes) => {
              void cancelResponseBody(lateRes);
            },
          )
        : await fetchWithSignal(
            `/v0/tenants/${encodeURIComponent(tenantId)}/rooms?limit=50`,
          ).then(
            (value) => ({ aborted: false as const, ok: true as const, value }),
            (error: unknown) => ({
              aborted: false as const,
              ok: false as const,
              error,
            }),
          );
      if (roomsFetch.aborted || !isCurrent()) {
        if (!roomsFetch.aborted && roomsFetch.ok) {
          await cancelResponseBody(roomsFetch.value);
        }
        return;
      }
      if (roomsFetch.ok) {
        if (roomsFetch.value.ok) {
          const jsonResult = parentSignal
            ? await raceWithAbort(
                roomsFetch.value.json() as Promise<unknown>,
                parentSignal,
              )
            : await (roomsFetch.value.json() as Promise<unknown>).then(
                (value) => ({
                  aborted: false as const,
                  ok: true as const,
                  value,
                }),
                (error: unknown) => ({
                  aborted: false as const,
                  ok: false as const,
                  error,
                }),
              );
          if (jsonResult.aborted || !isCurrent()) {
            await cancelResponseBody(roomsFetch.value);
            return;
          }
          const rawPage = jsonResult.ok ? jsonResult.value : null;
          if (
            rawPage !== null &&
            typeof rawPage === "object" &&
            !Array.isArray(rawPage) &&
            Array.isArray((rawPage as { readonly items?: unknown }).items)
          ) {
            const resolved = applyRoomsPageToDropTargets({
              page: rawPage,
              targets,
              seen,
              roomDisplayNames: discoveredRoomNames,
              anotherMeRoomId: nextAnotherMeRoomId ?? fallbackAnotherMeRoomId,
            });
            if (resolved) nextAnotherMeName = resolved;
          }
        } else {
          await cancelResponseBody(roomsFetch.value);
        }
      }

      if (!isCurrent()) return;

      if (nextAnotherMeRoomId) {
        this.#anotherMeRoomId = nextAnotherMeRoomId;
      }
      if (nextAnotherMeName) {
        this.#anotherMeName = nextAnotherMeName;
      }
      for (const [roomId, displayName] of discoveredRoomNames) {
        this.#roomDisplayNames.set(roomId, displayName);
      }
      if (targets.length > 0) {
        this.#dropTargets = targets;
        this.#lastTargetsSyncAt = this.#now();
      }
    })().finally(() => {
      if (this.#dropTargetsInFlight?.seq === targetsSeq) {
        this.#dropTargetsInFlight = undefined;
      }
    });

    this.#dropTargetsInFlight = { seq: targetsSeq, promise: run };
    await run;
  }

  #handleScreenLock(): Promise<void> {
    if (this.#stopped || !this.#ctx) return Promise.resolve();
    this.#screenLocked = true;
    this.#clearPollTimer();
    this.#ctx.bus.emit("pocket-handoff.lock-changed", { locked: true });
    this.#emitUpdated();

    const run = this.#handoffQueue.then(async () => {
      if (this.#stopped || !this.#ctx || !this.#screenLocked) return;

      // Refresh local herdr-core activity and stale inbox quickly before deciding
      // whether the lock event should wake the phone's Live Activity.
      const inboxStale =
        this.#lastInboxSyncAt === undefined ||
        this.#now() - this.#lastInboxSyncAt > this.#minRefreshGapMs;
      if (inboxStale) {
        await this.#refreshIfNeeded(true, {
          timeoutMs: this.#lockRefreshTimeoutMs,
          skipTargets: true,
        });
      } else {
        this.#herdrSampleSeq += 1;
        const herdrSeq = this.#herdrSampleSeq;
        const herdr = await this.#readHerdrActivity();
        if (
          this.#stopped ||
          !this.#screenLocked ||
          herdrSeq !== this.#herdrSampleSeq
        ) {
          return;
        }
        this.#herdrAvailable = Boolean(herdr.available);
        this.#herdrWorkingCount = Math.max(0, herdr.workingCount);
        this.#herdrBlockedCount = Math.max(0, herdr.blockedCount);
        this.#herdrPrimaryLabel = herdr.primaryLabel;
        this.#herdrTerminals = herdr.terminals ?? [];
        if (this.#herdrAvailable) {
          this.#lastHerdrSyncAt = this.#now();
        }
        this.#updateBurstProgress();
        this.#emitUpdated();
      }

      if (this.#stopped || !this.#screenLocked) return;

      const summary = this.buildSummary();
      if (summary.active_count === 0 && summary.needs_you_count === 0) {
        this.#lockedHandoffActive = false;
        this.#ctx.log.info("pocket_handoff.lock_idle_skipped", {});
        return;
      }

      const { computerId } = this.#ctx.config.get();
      const payload: DesktopHandoffStateRequest = {
        state: "locked",
        ...(computerId ? { computer_id: computerId } : {}),
        active_count: summary.active_count,
        needs_you_count: summary.needs_you_count,
        primary_agent_label: summary.primary_agent_label,
        ...(summary.primary_avatar_key
          ? { primary_avatar_key: summary.primary_avatar_key }
          : {}),
        ...(summary.progress_current !== undefined
          ? { progress_current: summary.progress_current }
          : {}),
        ...(summary.progress_total !== undefined
          ? { progress_total: summary.progress_total }
          : {}),
        risk_tier: summary.risk_tier,
      };
      const triggered = await this.#postHandoffState(payload);
      if (!this.#stopped) {
        this.#lockedHandoffActive = triggered;
      }
      this.#emitUpdated();
    });
    this.#handoffQueue = run.catch(() => undefined);
    return run;
  }

  #handleScreenUnlock(): Promise<void> {
    if (this.#stopped || !this.#ctx) return Promise.resolve();
    this.#screenLocked = false;
    this.#ctx.bus.emit("pocket-handoff.lock-changed", { locked: false });

    const run = this.#handoffQueue.then(async () => {
      if (this.#stopped || !this.#ctx || this.#screenLocked) return;

      if (this.#lockedHandoffActive) {
        this.#lockedHandoffActive = false;
        const { computerId } = this.#ctx.config.get();
        const payload: DesktopHandoffStateRequest = {
          state: "unlocked",
          ...(computerId ? { computer_id: computerId } : {}),
        };
        await this.#postHandoffState(payload);
      }

      this.#authBackoff = false;
      this.#emitUpdated();
      this.#schedulePoll();
      if (this.#canQueryServer()) {
        void this.#refreshIfNeeded(true);
      }
    });
    this.#handoffQueue = run.catch(() => undefined);
    return run;
  }

  async #postHandoffState(
    payload: DesktopHandoffStateRequest,
  ): Promise<boolean> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopped) return false;
    const { serverUrl } = ctx.config.get();
    if (!serverUrl) return false;
    let cookie: string | undefined;
    try {
      cookie = await this.#options.sessionCookie(serverUrl);
    } catch {
      return false;
    }
    if (!cookie || this.#stopped) return false;
    try {
      const response = await this.#fetch(
        new URL("/v0/me/desktop/handoff-state", serverUrl),
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            cookie,
          },
          body: JSON.stringify(payload),
          redirect: "error",
          signal: AbortSignal.timeout(this.#handoffTimeoutMs),
        },
      );
      if (response.status === 501) {
        ctx.log.info("pocket_handoff.endpoint_not_implemented", {
          state: payload.state,
        });
        return false;
      }
      if (!response.ok) {
        ctx.log.warn("pocket_handoff.dispatch_rejected", {
          state: payload.state,
          status: response.status,
        });
        return false;
      }
      let triggered = false;
      try {
        const body =
          (await response.json()) as Partial<DesktopHandoffStateResponse>;
        triggered = body.handoff_triggered === true;
      } catch {
        triggered = false;
      }
      ctx.log.info("pocket_handoff.dispatched", {
        state: payload.state,
        active_count: payload.active_count ?? 0,
        needs_you_count: payload.needs_you_count ?? 0,
        handoff_triggered: triggered,
      });
      return triggered;
    } catch (error) {
      ctx.log.warn("pocket_handoff.dispatch_failed", {
        state: payload.state,
        error: String(error),
      });
      return false;
    }
  }

  #snapshotSignature(): string {
    return JSON.stringify({
      locked: this.#screenLocked,
      lockedHandoffActive: this.#lockedHandoffActive,
      online: this.#isOnline(),
      authenticated: this.#authenticated,
      summary: this.buildSummary(),
      needsYouItems: this.#needsYouItems,
      dropTargets: this.#dropTargets,
      activeAgents: this.#buildActiveAgents(),
      waitingWorkItemsCount: this.#waitingWorkItemsCount,
      herdrWorkingCount: this.#herdrWorkingCount,
      herdrBlockedCount: this.#herdrBlockedCount,
      inboxBlockedTerminalsCount: this.#inboxBlockedTerminalsCount,
      trayActivity: this.#buildTrayActivity(),
      verifiedTaskIds: this.#verifiedTaskIdsSorted(),
    });
  }

  #emitUpdated(): void {
    const signature = this.#snapshotSignature();
    if (signature === this.#lastEmittedSignature) return;
    this.#lastEmittedSignature = signature;
    this.#ctx?.bus.emit("pocket-handoff.updated");
  }
}
