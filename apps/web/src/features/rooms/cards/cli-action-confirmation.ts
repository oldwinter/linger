import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { cliActionCardsMessages as m } from "./cli-action-confirmation.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";

export const CLI_ACTION_CONFIRMATION_KIND = "cli_action_confirmation" as const;

export type CliActionRiskFlag = "security_downgrade" | "irreversible";

export interface CliActionDiffItem {
  readonly after?: string;
  readonly before?: string;
  readonly field: string;
}

/**
 * Frozen Sponsor-facing payload produced by TeamHub W0-1
 * (`apps/teamhub/internal/typedcard/decision_cli_action.go`), plus optional
 * W1-A fields (`command_preview`, `risk_flags`). `can_remember` is always false.
 */
export interface CliActionConfirmationView {
  readonly action_code: string;
  readonly action_digest: string;
  readonly agent_rationale?: string;
  readonly can_remember: false;
  readonly command_preview?: string;
  readonly domain: string;
  readonly frozen_diff?: readonly CliActionDiffItem[];
  readonly risk_flags?: readonly CliActionRiskFlag[];
  readonly risk_level: string;
  readonly target_summary?: string;
}

export type CliActionDecisionCard = Omit<DecisionMessageCard, "kind"> & {
  readonly cli_action_confirmation?: CliActionConfirmationView;
  readonly kind: typeof CLI_ACTION_CONFIRMATION_KIND;
};

export interface CliActionCatalogEntry {
  readonly approve: Message<string>;
  readonly approved: Message<string>;
  readonly defaultFlags: readonly CliActionRiskFlag[];
  readonly denied: Message<string>;
  readonly deny: Message<string>;
  readonly impact: Message<string>;
  readonly requireSecondConfirm: boolean;
  readonly running: Message<string>;
  readonly title: Message<string>;
  readonly tone: "primary" | "danger";
}

/**
 * Canonical 14-action Tier C client dictionary (1:1 aligned across W1-A,
 * W0-3-Web, and W0-3-Mobile).
 * Note: `privacy.intercept.allow` is permanently Hard DENY (never in Agent CLI)
 * and is intentionally absent here.
 */
export const CLI_ACTION_CATALOG: Readonly<
  Record<string, CliActionCatalogEntry>
> = {
  "privacy.mode.downgrade": {
    approve: m.privacyModeDowngradeApprove,
    approved: m.privacyModeDowngradeApproved,
    defaultFlags: ["security_downgrade"],
    denied: m.privacyModeDowngradeDenied,
    deny: m.privacyModeDowngradeDeny,
    impact: m.privacyModeDowngradeImpact,
    requireSecondConfirm: true,
    running: m.privacyModeDowngradeRunning,
    title: m.privacyModeDowngradeTitle,
    tone: "danger",
  },
  "privacy.glossary.remove_or_clear": {
    approve: m.privacyGlossaryRemoveApprove,
    approved: m.privacyGlossaryRemoveApproved,
    defaultFlags: ["security_downgrade", "irreversible"],
    denied: m.privacyGlossaryRemoveDenied,
    deny: m.privacyGlossaryRemoveDeny,
    impact: m.privacyGlossaryRemoveImpact,
    requireSecondConfirm: true,
    running: m.privacyGlossaryRemoveRunning,
    title: m.privacyGlossaryRemoveTitle,
    tone: "danger",
  },
  "privacy.vault.purge": {
    approve: m.privacyVaultPurgeApprove,
    approved: m.privacyVaultPurgeApproved,
    defaultFlags: ["irreversible"],
    denied: m.privacyVaultPurgeDenied,
    deny: m.privacyVaultPurgeDeny,
    impact: m.privacyVaultPurgeImpact,
    requireSecondConfirm: true,
    running: m.privacyVaultPurgeRunning,
    title: m.privacyVaultPurgeTitle,
    tone: "danger",
  },
  "models.download": {
    approve: m.modelsDownloadApprove,
    approved: m.modelsDownloadApproved,
    defaultFlags: [],
    denied: m.modelsDownloadDenied,
    deny: m.modelsDownloadDeny,
    impact: m.modelsDownloadImpact,
    requireSecondConfirm: false,
    running: m.modelsDownloadRunning,
    title: m.modelsDownloadTitle,
    tone: "primary",
  },
  "models.remove": {
    approve: m.modelsRemoveApprove,
    approved: m.modelsRemoveApproved,
    defaultFlags: ["irreversible"],
    denied: m.modelsRemoveDenied,
    deny: m.modelsRemoveDeny,
    impact: m.modelsRemoveImpact,
    requireSecondConfirm: true,
    running: m.modelsRemoveRunning,
    title: m.modelsRemoveTitle,
    tone: "danger",
  },
  "models.load.force_memory": {
    approve: m.modelsForceMemoryApprove,
    approved: m.modelsForceMemoryApproved,
    defaultFlags: [],
    denied: m.modelsForceMemoryDenied,
    deny: m.modelsForceMemoryDeny,
    impact: m.modelsForceMemoryImpact,
    requireSecondConfirm: true,
    running: m.modelsForceMemoryRunning,
    title: m.modelsForceMemoryTitle,
    tone: "danger",
  },
  "models.magpie.takeover": {
    approve: m.modelsMagpieTakeoverApprove,
    approved: m.modelsMagpieTakeoverApproved,
    defaultFlags: [],
    denied: m.modelsMagpieTakeoverDenied,
    deny: m.modelsMagpieTakeoverDeny,
    impact: m.modelsMagpieTakeoverImpact,
    requireSecondConfirm: true,
    running: m.modelsMagpieTakeoverRunning,
    title: m.modelsMagpieTakeoverTitle,
    tone: "danger",
  },
  "models.magpie.restore": {
    approve: m.modelsMagpieRestoreApprove,
    approved: m.modelsMagpieRestoreApproved,
    defaultFlags: [],
    denied: m.modelsMagpieRestoreDenied,
    deny: m.modelsMagpieRestoreDeny,
    impact: m.modelsMagpieRestoreImpact,
    requireSecondConfirm: false,
    running: m.modelsMagpieRestoreRunning,
    title: m.modelsMagpieRestoreTitle,
    tone: "primary",
  },
  "widgets.desktop_pin": {
    approve: m.widgetsDesktopPinApprove,
    approved: m.widgetsDesktopPinApproved,
    defaultFlags: ["security_downgrade"],
    denied: m.widgetsDesktopPinDenied,
    deny: m.widgetsDesktopPinDeny,
    impact: m.widgetsDesktopPinImpact,
    requireSecondConfirm: true,
    running: m.widgetsDesktopPinRunning,
    title: m.widgetsDesktopPinTitle,
    tone: "danger",
  },
  "room.archive": {
    approve: m.roomArchiveApprove,
    approved: m.roomArchiveApproved,
    defaultFlags: [],
    denied: m.roomArchiveDenied,
    deny: m.roomArchiveDeny,
    impact: m.roomArchiveImpact,
    requireSecondConfirm: false,
    running: m.roomArchiveRunning,
    title: m.roomArchiveTitle,
    tone: "primary",
  },
  "prefs.security.change": {
    approve: m.prefsSecurityChangeApprove,
    approved: m.prefsSecurityChangeApproved,
    defaultFlags: ["security_downgrade"],
    denied: m.prefsSecurityChangeDenied,
    deny: m.prefsSecurityChangeDeny,
    impact: m.prefsSecurityChangeImpact,
    requireSecondConfirm: true,
    running: m.prefsSecurityChangeRunning,
    title: m.prefsSecurityChangeTitle,
    tone: "danger",
  },
  "models.kit.apply": {
    approve: m.modelsKitApplyApprove,
    approved: m.modelsKitApplyApproved,
    defaultFlags: [],
    denied: m.modelsKitApplyDenied,
    deny: m.modelsKitApplyDeny,
    impact: m.modelsKitApplyImpact,
    requireSecondConfirm: false,
    running: m.modelsKitApplyRunning,
    title: m.modelsKitApplyTitle,
    tone: "primary",
  },
  "models.source.switch": {
    approve: m.modelsSourceSwitchApprove,
    approved: m.modelsSourceSwitchApproved,
    defaultFlags: ["security_downgrade"],
    denied: m.modelsSourceSwitchDenied,
    deny: m.modelsSourceSwitchDeny,
    impact: m.modelsSourceSwitchImpact,
    requireSecondConfirm: true,
    running: m.modelsSourceSwitchRunning,
    title: m.modelsSourceSwitchTitle,
    tone: "danger",
  },
  "mcp.tools_baseline.approve": {
    approve: m.mcpToolsBaselineApproveApprove,
    approved: m.mcpToolsBaselineApproveApproved,
    defaultFlags: ["security_downgrade"],
    denied: m.mcpToolsBaselineApproveDenied,
    deny: m.mcpToolsBaselineApproveDeny,
    impact: m.mcpToolsBaselineApproveImpact,
    requireSecondConfirm: true,
    running: m.mcpToolsBaselineApproveRunning,
    title: m.mcpToolsBaselineApproveTitle,
    tone: "danger",
  },
};

const ACTION_CODE_ALIASES: Readonly<Record<string, string>> = {
  "privacy.policy.downgrade": "privacy.mode.downgrade",
  "privacy.vault.clear": "privacy.vault.purge",
};

const DIFF_FIELD_MESSAGES: Readonly<Record<string, Message<string>>> = {
  added_tools: m.diffFieldAddedTools,
  airlock_mode: m.diffFieldMode,
  capture_enabled: m.diffFieldScreenRecall,
  changed_tools: m.diffFieldChangedTools,
  computer: m.diffFieldComputer,
  computer_name: m.diffFieldComputer,
  desktop_pinned: m.diffFieldDesktopPin,
  disk_size: m.diffFieldSize,
  entry_count: m.diffFieldVaultEntries,
  exempt_claim_tools: m.diffFieldExemptClaimTools,
  gateway_port: m.diffFieldGatewayPort,
  gateway_target: m.diffFieldGatewayTarget,
  glossary_count: m.diffFieldGlossaryCount,
  glossary_terms: m.diffFieldGlossaryTerms,
  high_risk_tools: m.diffFieldHighRiskTools,
  host: m.diffFieldComputer,
  inference_source: m.diffFieldInferenceSource,
  kit_version: m.diffFieldVersion,
  mcp_server: m.diffFieldMcpServer,
  memory_guard: m.diffFieldMemoryGuard,
  mode: m.diffFieldMode,
  model: m.diffFieldModel,
  model_id: m.diffFieldModel,
  model_source: m.diffFieldInferenceSource,
  policy_mode: m.diffFieldMode,
  port: m.diffFieldPort,
  preference: m.diffFieldSetting,
  privacy_mode: m.diffFieldMode,
  provider: m.diffFieldRuntime,
  removed_tools: m.diffFieldRemovedTools,
  require_airlock: m.diffFieldRequireAirlock,
  review_type: m.diffFieldReviewType,
  risk_summary: m.diffFieldRiskSummary,
  room: m.diffFieldRoom,
  room_name: m.diffFieldRoom,
  room_state: m.diffFieldRoomState,
  route_tier: m.diffFieldRouteTier,
  routing_tier: m.diffFieldRouteTier,
  runtime: m.diffFieldRuntime,
  screen_recall: m.diffFieldScreenRecall,
  setting: m.diffFieldSetting,
  setting_key: m.diffFieldSetting,
  size: m.diffFieldSize,
  size_bytes: m.diffFieldSize,
  source: m.diffFieldInferenceSource,
  status: m.diffFieldStatus,
  target: m.diffFieldRuntime,
  target_port: m.diffFieldPort,
  task_kind: m.diffFieldTaskKind,
  term_count: m.diffFieldGlossaryTerms,
  terms: m.diffFieldGlossaryTerms,
  tier: m.diffFieldRouteTier,
  time_window: m.diffFieldWindow,
  vault_entries: m.diffFieldVaultEntries,
  version: m.diffFieldVersion,
  widget: m.diffFieldWidget,
  widget_title: m.diffFieldWidget,
  window: m.diffFieldWindow,
};

const MAX_AGENT_RATIONALE_RUNES = 240;

export function isCliActionConfirmationCard(
  card: DecisionMessageCard,
): boolean {
  return (card as { kind?: unknown }).kind === CLI_ACTION_CONFIRMATION_KIND;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseFrozenDiff(
  raw: unknown,
): readonly CliActionDiffItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: CliActionDiffItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const field = asNonEmptyString(record.field);
    if (!field) continue;
    const before =
      typeof record.before === "string" ? record.before : undefined;
    const after = typeof record.after === "string" ? record.after : undefined;
    items.push({
      field,
      ...(before !== undefined && before !== "" ? { before } : {}),
      ...(after !== undefined && after !== "" ? { after } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

function parseRiskFlags(
  raw: unknown,
): readonly CliActionRiskFlag[] | undefined {
  const seen = new Set<CliActionRiskFlag>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === "security_downgrade" || item === "irreversible") {
        seen.add(item);
      }
    }
    return seen.size > 0 ? [...seen] : undefined;
  }
  // Defensive compatibility for boolean-object encoding while string arrays
  // (`("security_downgrade" | "irreversible")[]`) remain the canonical wire contract.
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.security_downgrade === true) seen.add("security_downgrade");
    if (obj.irreversible === true) seen.add("irreversible");
    return seen.size > 0 ? [...seen] : undefined;
  }
  return undefined;
}

/**
 * Safely narrows the server-frozen `cli_action_confirmation` payload off a
 * DecisionMessageCard regardless of whether OpenAPI codegen has merged W1-A's
 * additive fields yet. Always forces `can_remember: false`.
 */
export function getCliActionConfirmationView(
  card: DecisionMessageCard,
): CliActionConfirmationView | undefined {
  if (!isCliActionConfirmationCard(card)) return undefined;
  const raw = (card as { cli_action_confirmation?: unknown })
    .cli_action_confirmation;
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const actionCode = asNonEmptyString(record.action_code);
  const domain = asNonEmptyString(record.domain);
  const actionDigest = asNonEmptyString(record.action_digest);
  const riskLevel = asNonEmptyString(record.risk_level) ?? "high";
  if (!actionCode || !domain || !actionDigest) return undefined;

  const frozenDiff = parseFrozenDiff(record.frozen_diff);
  const riskFlags = parseRiskFlags(record.risk_flags);
  const agentRationale = asNonEmptyString(record.agent_rationale);
  const targetSummary = asNonEmptyString(record.target_summary);
  const commandPreview = asNonEmptyString(record.command_preview);

  return {
    action_code: actionCode,
    action_digest: actionDigest,
    ...(agentRationale !== undefined
      ? { agent_rationale: agentRationale }
      : {}),
    // Tier C CLI confirmations must never allow "always allow" memory.
    can_remember: false,
    ...(commandPreview !== undefined
      ? { command_preview: commandPreview }
      : {}),
    domain,
    ...(frozenDiff ? { frozen_diff: frozenDiff } : {}),
    ...(riskFlags ? { risk_flags: riskFlags } : {}),
    risk_level: riskLevel,
    ...(targetSummary !== undefined ? { target_summary: targetSummary } : {}),
  };
}

export function lookupCliActionCatalog(
  actionCode: string,
): CliActionCatalogEntry | undefined {
  const key = Object.hasOwn(ACTION_CODE_ALIASES, actionCode)
    ? ACTION_CODE_ALIASES[actionCode]!
    : actionCode;
  return Object.hasOwn(CLI_ACTION_CATALOG, key)
    ? CLI_ACTION_CATALOG[key]
    : undefined;
}

export interface CliActionPresentation {
  readonly approve: Message<string>;
  readonly approved: Message<string>;
  readonly approveTone: "primary" | "danger";
  readonly badges: readonly {
    readonly id: "security_downgrade" | "irreversible" | "system_change";
    readonly label: Message<string>;
    readonly tone: "danger" | "warning";
  }[];
  readonly denied: Message<string>;
  readonly deny: Message<string>;
  readonly impact: Message<string>;
  readonly requireSecondConfirm: boolean;
  readonly running: Message<string>;
  readonly title: Message<string>;
}

const PLAIN_VALUE_DIFF_FIELDS = new Set([
  "review_type",
  "mcp_server",
  "added_tools",
  "changed_tools",
  "high_risk_tools",
  "exempt_claim_tools",
]);

export function isPlainValueCliDiffField(field: string): boolean {
  return PLAIN_VALUE_DIFF_FIELDS.has(field.trim().toLowerCase());
}

export function localizeCliDiffValue(
  field: string,
  value: string,
  t: Translate,
): string {
  const cleaned = stripUnsafeDisplayChars(value);
  if (field.trim().toLowerCase() === "review_type") {
    if (cleaned === "initial_unverified") {
      return t(m.diffValueInitialUnverified);
    }
    if (cleaned === "baseline_drift") {
      return t(m.diffValueBaselineDrift);
    }
  }
  return cleaned;
}

export function isMcpToolsBaselineInitialView(
  view: CliActionConfirmationView,
): boolean {
  if (view.action_code !== "mcp.tools_baseline.approve") return false;
  return Boolean(
    view.frozen_diff?.some(
      (item) =>
        item.field.trim().toLowerCase() === "review_type" &&
        item.after?.trim() === "initial_unverified",
    ),
  );
}

/**
 * Computes authoritative client-side presentation, risk badges, button tone,
 * and 2-step arming strictly from `action_code`, `risk_level`, and `risk_flags`.
 */
export function resolveCliActionPresentation(
  view: CliActionConfirmationView,
): CliActionPresentation {
  const entry = lookupCliActionCatalog(view.action_code);
  const initialMcpTools = isMcpToolsBaselineInitialView(view);
  const flags = new Set<CliActionRiskFlag>(entry?.defaultFlags ?? []);
  for (const flag of view.risk_flags ?? []) {
    flags.add(flag);
  }
  const normalizedLevel = view.risk_level.toLowerCase();
  const isCritical = normalizedLevel === "critical";
  const serverHighRisk = normalizedLevel === "high" || isCritical;
  const hasDangerFlag =
    flags.has("security_downgrade") || flags.has("irreversible");
  const isDanger =
    hasDangerFlag ||
    isCritical ||
    entry?.tone === "danger" ||
    (!entry && serverHighRisk);
  const requireSecondConfirm =
    hasDangerFlag ||
    isCritical ||
    Boolean(entry?.requireSecondConfirm) ||
    (!entry && serverHighRisk);

  const badges: {
    readonly id: "security_downgrade" | "irreversible" | "system_change";
    readonly label: Message<string>;
    readonly tone: "danger" | "warning";
  }[] = [];
  if (flags.has("security_downgrade")) {
    badges.push({
      id: "security_downgrade",
      label: m.badgeLowersProtection,
      tone: "danger",
    });
  }
  if (flags.has("irreversible")) {
    badges.push({
      id: "irreversible",
      label: m.badgeCannotBeUndone,
      tone: "danger",
    });
  }
  if (badges.length === 0) {
    badges.push({
      id: "system_change",
      label: m.badgeSystemChange,
      tone: isDanger ? "danger" : "warning",
    });
  }

  return {
    approve: initialMcpTools
      ? m.mcpToolsBaselineInitialApprove
      : (entry?.approve ?? m.unknownActionApprove),
    approved: initialMcpTools
      ? m.mcpToolsBaselineInitialApproved
      : (entry?.approved ?? m.executed),
    approveTone: isDanger ? "danger" : "primary",
    badges: badges.slice(0, 2),
    denied: entry?.denied ?? m.unknownActionDenied,
    deny: entry?.deny ?? m.unknownActionDeny,
    impact: initialMcpTools
      ? m.mcpToolsBaselineInitialImpact
      : (entry?.impact ?? m.unknownActionImpact),
    requireSecondConfirm,
    running: entry?.running ?? m.unknownActionRunning,
    title: initialMcpTools
      ? m.mcpToolsBaselineInitialTitle
      : (entry?.title ?? m.unknownActionTitle),
  };
}

export function cliActionAuthoritativeHeading(
  view: CliActionConfirmationView,
  t: Translate,
): string {
  if (isMcpToolsBaselineInitialView(view)) {
    return t(m.mcpToolsBaselineInitialTitle);
  }
  const entry = lookupCliActionCatalog(view.action_code);
  return entry ? t(entry.title) : t(m.unknownActionTitle);
}

export function localizeCliDiffField(field: string, t: Translate): string {
  const normalized = field.trim().toLowerCase();
  const message = Object.hasOwn(DIFF_FIELD_MESSAGES, normalized)
    ? DIFF_FIELD_MESSAGES[normalized]
    : undefined;
  return message ? t(message) : field;
}

const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

export function stripUnsafeDisplayChars(raw: string): string {
  return raw
    .replace(/\r\n?/gu, "\n")
    .replace(/\p{Cc}/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""))
    .replace(BIDI_CONTROL_RE, "");
}

/**
 * Plain-text truncation capped at 240 Unicode code points (matching server
 * `maxCliActionRationaleRunes`), stripping ASCII control and Unicode Bidi
 * characters so untrusted text cannot visually spoof surrounding UI.
 */
export function sanitizeAgentRationaleText(raw: string): string {
  const cleaned = stripUnsafeDisplayChars(raw)
    .replace(/\n[ \t\n]*\n/gu, "\n")
    .trim();
  const chars = [...cleaned];
  if (chars.length <= MAX_AGENT_RATIONALE_RUNES) return cleaned;
  return `${chars.slice(0, MAX_AGENT_RATIONALE_RUNES).join("")}\u2026`;
}
