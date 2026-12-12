import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  HudActiveAgentItem,
  HudDecisionRiskTier,
  HudDropTarget,
  HudNeedsYouItem,
  HudRiskTier,
} from "../shared/hud-island.js";
import type { HerdrCoreBridgeModule } from "./herdr-core/module.js";
import type {
  HerdrCoreActivitySummary,
  HerdrCoreActivityTerminal,
} from "./herdr-core/types.js";
import type { Module, ModuleContext } from "./modules.js";
import type { StatusModule } from "./status.js";

type Schemas = components["schemas"];
type AnotherMe = Schemas["AnotherMe"];
type DecisionRequestedMessageCard = Schemas["DecisionRequestedMessageCard"];
type DesktopHandoffStateRequest = Schemas["DesktopHandoffStateRequest"];
type DesktopHandoffStateResponse = Schemas["DesktopHandoffStateResponse"];
type LiveActivityRiskTier = Schemas["LiveActivityRiskTier"];
type NeedsYouInboxDecisionItem = Schemas["NeedsYouInboxDecisionItem"];
type NeedsYouInboxResponse = Schemas["NeedsYouInboxResponse"];
type RoomPage = Schemas["RoomPage"];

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
  readonly now?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 20_000;
const DEFAULT_MIN_REFRESH_GAP_MS = 2_500;
const DEFAULT_LOCK_REFRESH_TIMEOUT_MS = 1_200;
const DEFAULT_HANDOFF_TIMEOUT_MS = 1_800;
const DEFAULT_INBOX_TIMEOUT_MS = 8_000;
const DROP_TARGETS_TTL_MS = 60_000;
const MAX_AGENT_LABEL_LENGTH = 32;
const MAX_AVATAR_KEY_LENGTH = 128;
const MAX_SUMMARY_LINE_LENGTH = 140;
const DEFAULT_AGENT_LABEL = "Another Me";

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

const CONTROL_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu,
  /\bsk-[A-Za-z0-9_-]{8,}\b/gu,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b/gu,
  /\b(?:api[_-]?key|token|secret|password|passwd|cookie)\s*[:=]\s*\S+/giu,
];

const PATH_OR_URL_PATTERNS: readonly RegExp[] = [
  /https?:\/\/\S+/giu,
  /(?:^|(?<=\s))~\/[^\s"'`]+/gu,
  /(?:^|(?<=\s))\/(?:Users|home|var|tmp|etc|opt|private|Applications|Library|Volumes)\/[^\s"'`]+/gu,
  /(?:^|(?<=\s))\/[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+/gu,
  /(?:^|(?<=\s))[A-Za-z]:\\[^\s"'`]+/gu,
];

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
 * Strips secrets, URLs, raw filesystem paths, and control characters from an
 * Agent label and trims it strictly to `<= 32` characters for lock-screen
 * Live Activity payloads.
 */
export function sanitizeLiveActivityLabel(
  raw: string | undefined | null,
  fallback = DEFAULT_AGENT_LABEL,
): string {
  const cleaned = sanitizeTextLine(raw, MAX_AGENT_LABEL_LENGTH);
  return cleaned || fallback;
}

export function sanitizeAvatarKey(
  raw: string | undefined | null,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_KEY_LENGTH) return undefined;
  if (/[/\\]|\s/u.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeTextLine(
  raw: string | undefined | null,
  maxLength: number,
): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(CONTROL_CHARS_RE, " ");
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "");
  }
  for (const pattern of PATH_OR_URL_PATTERNS) {
    text = text.replace(pattern, "");
  }
  text = text.replace(/\s+/gu, " ").trim();
  if (!text) return "";
  const chars = [...text];
  if (chars.length <= maxLength) return text;
  if (maxLength <= 1) return chars.slice(0, maxLength).join("");
  return `${chars
    .slice(0, maxLength - 1)
    .join("")
    .trimEnd()}…`;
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

/**
 * Monitors OS screen lock/unlock events, aggregates live Desktop task,
 * herdr-core terminal, and TeamHub Needs You state, and dispatches content-free
 * Pocket Handoff transitions to `POST /v0/me/desktop/handoff-state`.
 */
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

  #ctx: ModuleContext | undefined;
  #stopped = false;
  #screenLocked = false;
  #lockedHandoffActive = false;
  #authenticated = false;
  #authBackoff = false;
  #lastInboxSyncAt: number | undefined;
  #lastTargetsSyncAt: number | undefined;
  #lastEmittedSignature: string | undefined;
  #pollTimer: NodeJS.Timeout | undefined;
  #refreshInFlight: Promise<void> | undefined;
  #handoffQueue: Promise<void> = Promise.resolve();

  #herdrWorkingCount = 0;
  #herdrBlockedCount = 0;
  #herdrPrimaryLabel: string | undefined;
  #herdrTerminals: readonly HerdrCoreActivityTerminal[] = [];
  #needsYouItems: HudNeedsYouItem[] = [];
  #inboxBlockedTerminals: HudActiveAgentItem[] = [];
  #waitingWorkItemsCount = 0;
  #inboxBlockedTerminalsCount = 0;
  #dropTargets: HudDropTarget[] = [];

  // Session burst progress tracking for active runs.
  #burstCompleted = 0;
  #burstTotal = 0;
  #previousActiveCount = 0;

  readonly #unsubscribe: (() => void)[] = [];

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
      if (this.#isHudEnabled()) {
        void this.#refreshIfNeeded(false);
      }
    };

    const onStatusChanged = (): void => {
      const status = ctx.get<StatusModule>("Status").current();
      if (status.tone === "online" || status.tone === "busy") {
        this.#authBackoff = false;
      }
      this.#updateBurstProgress();
      this.#emitUpdated();
      this.#schedulePoll();
      if (
        this.#isHudEnabled() &&
        (status.tone === "online" || status.tone === "busy")
      ) {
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
        } else {
          this.#clearPollTimer();
        }
      }),
      ctx.bus.on("server.changed", () => {
        this.#authBackoff = false;
        this.#lastInboxSyncAt = undefined;
        this.#lastTargetsSyncAt = undefined;
        this.#dropTargets = [];
        this.#emitUpdated();
        this.#schedulePoll();
        if (this.#isHudEnabled() && this.#canQueryServer()) {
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
    if (this.#isHudEnabled() && this.#canQueryServer()) {
      void this.#refreshIfNeeded(true);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#lastEmittedSignature = undefined;
    this.#clearPollTimer();
    for (const off of this.#unsubscribe.splice(0)) off();
    await this.#handoffQueue.catch(() => undefined);
    this.#ctx = undefined;
  }

  isScreenLocked(): boolean {
    return this.#screenLocked;
  }

  snapshot(): PocketHandoffSnapshot {
    const blockedTerminalsCount = Math.max(
      this.#inboxBlockedTerminalsCount,
      this.#herdrBlockedCount,
    );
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
    };
  }

  #buildActiveAgents(): readonly HudActiveAgentItem[] {
    const merged: HudActiveAgentItem[] = [];
    const seenKeys = new Set<string>();
    const inboxByAddress = new Map<string, HudActiveAgentItem>();
    for (const item of this.#inboxBlockedTerminals) {
      inboxByAddress.set(item.id, item);
      const slashIdx = item.id.indexOf("/");
      if (slashIdx !== -1) {
        inboxByAddress.set(item.id.slice(slashIdx + 1), item);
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
      seenKeys.add(term.address);
      merged.push({
        id: key,
        label,
        status: term.status,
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
      const slashIdx = item.id.indexOf("/");
      const addrPart = slashIdx !== -1 ? item.id.slice(slashIdx + 1) : item.id;
      if (seenKeys.has(addrPart)) continue;
      seenKeys.add(item.id);
      merged.push(item);
    }

    merged.sort((a, b) => {
      if (a.status === b.status) return 0;
      return a.status === "blocked" ? -1 : 1;
    });
    return merged.slice(0, 6);
  }

  buildSummary(): LiveActivitySummary {
    const runningTasks = this.#runningTaskCount();
    const activeCount = runningTasks + this.#herdrWorkingCount;
    const blockedTerminals = Math.max(
      this.#inboxBlockedTerminalsCount,
      this.#herdrBlockedCount,
    );
    const needsYouCount =
      this.#needsYouItems.length +
      this.#waitingWorkItemsCount +
      blockedTerminals;

    let riskTier: LiveActivityRiskTier = "none";
    for (const item of this.#needsYouItems) {
      riskTier = higherRiskTier(riskTier, item.riskTier);
    }
    if (riskTier === "none" && blockedTerminals > 0) {
      riskTier = "medium";
    } else if (riskTier === "none" && this.#waitingWorkItemsCount > 0) {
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

  async ensureDropTargets(): Promise<readonly HudDropTarget[]> {
    const stale =
      this.#lastTargetsSyncAt === undefined ||
      this.#now() - this.#lastTargetsSyncAt > DROP_TARGETS_TTL_MS;
    if (this.#dropTargets.length === 0 || stale) {
      await this.#fetchDropTargets();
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
    return (
      !this.#stopped &&
      !this.#screenLocked &&
      this.#isHudEnabled() &&
      this.#canQueryServer()
    );
  }

  #updateBurstProgress(): void {
    const activeCount = this.#runningTaskCount() + this.#herdrWorkingCount;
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
    if (this.#refreshInFlight) return this.#refreshInFlight;
    if (
      !force &&
      this.#lastInboxSyncAt !== undefined &&
      this.#now() - this.#lastInboxSyncAt < this.#minRefreshGapMs
    ) {
      return Promise.resolve();
    }
    const task = this.#refreshState(
      options.timeoutMs,
      options.skipTargets ?? false,
    ).finally(() => {
      if (this.#refreshInFlight === task) {
        this.#refreshInFlight = undefined;
      }
    });
    this.#refreshInFlight = task;
    return task;
  }

  async #refreshState(
    timeoutMs = DEFAULT_INBOX_TIMEOUT_MS,
    skipTargets = false,
  ): Promise<void> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopped) return;

    const herdr = await this.#readHerdrActivity();
    if (this.#stopped) return;
    this.#herdrWorkingCount = Math.max(0, herdr.workingCount);
    this.#herdrBlockedCount = Math.max(0, herdr.blockedCount);
    this.#herdrPrimaryLabel = herdr.primaryLabel;
    this.#herdrTerminals = herdr.terminals ?? [];
    this.#updateBurstProgress();

    if (!this.#canQueryServer()) {
      this.#emitUpdated();
      return;
    }

    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId) {
      this.#emitUpdated();
      return;
    }

    let cookie: string | undefined;
    try {
      cookie = await this.#options.sessionCookie(serverUrl);
    } catch {
      cookie = undefined;
    }
    if (!cookie || this.#stopped) {
      this.#authenticated = false;
      this.#authBackoff = true;
      this.#clearPollTimer();
      this.#emitUpdated();
      return;
    }

    try {
      const url = new URL(
        `/v0/tenants/${encodeURIComponent(tenantId)}/inbox/needs-you`,
        serverUrl,
      );
      const response = await this.#fetch(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          cookie,
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (this.#stopped) return;
      if (response.status === 401 || response.status === 403) {
        this.#authenticated = false;
        this.#authBackoff = true;
        this.#clearPollTimer();
        this.#emitUpdated();
        return;
      }
      if (!response.ok) {
        this.#emitUpdated();
        return;
      }
      const body = (await response.json()) as Partial<NeedsYouInboxResponse>;
      this.#authenticated = true;
      this.#lastInboxSyncAt = this.#now();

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
      const localComputerId = ctx.config.get().computerId;
      const unsnoozedTerminals = Array.isArray(body.herdr_terminals)
        ? body.herdr_terminals.filter((item) => !item.snoozed)
        : [];
      const blockedHerdr = unsnoozedTerminals.length;
      this.#inboxBlockedTerminals = unsnoozedTerminals
        .slice(0, 6)
        .map((item): HudActiveAgentItem => {
          const label = sanitizeLiveActivityLabel(
            item.app || item.name || item.title,
            DEFAULT_AGENT_LABEL,
          );
          const detail =
            sanitizeTextLine(
              item.block_reason || item.tail || item.title,
              96,
            ) || undefined;
          const machine =
            sanitizeLiveActivityLabel(item.machine || item.computer_name, "") ||
            undefined;
          const isRemote = Boolean(
            (item.computer_id &&
              localComputerId &&
              item.computer_id !== localComputerId) ||
            (item.machine && item.machine !== "local"),
          );
          return {
            id: item.id,
            label,
            status: "blocked",
            ...(detail ? { detail } : {}),
            ...(machine ? { machine } : {}),
            isRemote,
            ...(item.room_id ? { roomId: item.room_id } : {}),
          };
        });

      this.#needsYouItems = decisions;
      this.#waitingWorkItemsCount = Math.max(0, waitingItems);
      this.#inboxBlockedTerminalsCount = Math.max(0, blockedHerdr);
    } catch (error) {
      ctx.log.warn("pocket_handoff.inbox_refresh_failed", {
        error: String(error),
      });
    }

    if (
      !skipTargets &&
      !this.#stopped &&
      (this.#lastTargetsSyncAt === undefined ||
        this.#now() - this.#lastTargetsSyncAt > DROP_TARGETS_TTL_MS)
    ) {
      await this.#fetchDropTargets();
    }

    this.#emitUpdated();
  }

  async #fetchDropTargets(): Promise<void> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopped || !this.#canQueryServer()) return;
    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId) return;
    let cookie: string | undefined;
    try {
      cookie = await this.#options.sessionCookie(serverUrl);
    } catch {
      return;
    }
    if (!cookie || this.#stopped) return;

    const headers = { accept: "application/json", cookie };
    const targets: HudDropTarget[] = [];
    const seen = new Set<string>();

    try {
      const anotherMeResponse = await this.#fetch(
        new URL(
          `/v0/tenants/${encodeURIComponent(tenantId)}/another-me`,
          serverUrl,
        ),
        {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_INBOX_TIMEOUT_MS),
        },
      );
      if (anotherMeResponse.ok) {
        const anotherMe = (await anotherMeResponse.json()) as AnotherMe;
        if (anotherMe.room_id) {
          seen.add(anotherMe.room_id);
          targets.push({
            roomId: anotherMe.room_id,
            label: DEFAULT_AGENT_LABEL,
            isDefault: true,
          });
        }
      }
    } catch {
      // Fall through to rooms list if another-me is temporarily unavailable.
    }

    try {
      const roomsResponse = await this.#fetch(
        new URL(
          `/v0/tenants/${encodeURIComponent(tenantId)}/rooms?limit=20`,
          serverUrl,
        ),
        {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_INBOX_TIMEOUT_MS),
        },
      );
      if (roomsResponse.ok) {
        const page = (await roomsResponse.json()) as Partial<RoomPage>;
        for (const room of page.items ?? []) {
          if (!room?.id || seen.has(room.id)) continue;
          if (room.kind === "thread") continue;
          seen.add(room.id);
          const label =
            room.direct_peer?.kind === "agent" && room.direct_peer.display_name
              ? room.direct_peer.display_name
              : room.name;
          targets.push({
            roomId: room.id,
            label: sanitizeLiveActivityLabel(label, room.name || "Room"),
            ...(targets.length === 0 ? { isDefault: true } : {}),
          });
          if (targets.length >= 12) break;
        }
      }
    } catch {
      // Keep any targets collected so far.
    }

    if (!this.#stopped && targets.length > 0) {
      this.#dropTargets = targets;
      this.#lastTargetsSyncAt = this.#now();
    }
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
        const herdr = await this.#readHerdrActivity();
        this.#herdrWorkingCount = Math.max(0, herdr.workingCount);
        this.#herdrBlockedCount = Math.max(0, herdr.blockedCount);
        this.#herdrPrimaryLabel = herdr.primaryLabel;
        this.#herdrTerminals = herdr.terminals ?? [];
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
      if (this.#isHudEnabled() && this.#canQueryServer()) {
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
    });
  }

  #emitUpdated(): void {
    const signature = this.#snapshotSignature();
    if (signature === this.#lastEmittedSignature) return;
    this.#lastEmittedSignature = signature;
    this.#ctx?.bus.emit("pocket-handoff.updated");
  }
}
