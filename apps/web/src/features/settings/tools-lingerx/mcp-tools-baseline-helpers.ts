import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { CliActionConfirmationView } from "@/features/rooms/cards/cli-action-confirmation";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { mcpToolsBaselineMessages as bm } from "./mcp-tools-baseline.messages";

export type LocalMcpToolsBaselinesView =
  components["schemas"]["LocalMcpToolsBaselinesView"];
export type McpToolBaselineDiff = components["schemas"]["McpToolBaselineDiff"];
export type McpToolBaselineDiffEntry =
  components["schemas"]["McpToolBaselineDiffEntry"];
export type McpToolBaselinePendingView =
  components["schemas"]["McpToolBaselinePendingView"];
export type McpToolsBaselineApprovalConfirmationView =
  components["schemas"]["McpToolsBaselineApprovalConfirmationView"];

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function reviewableServers(
  pending: readonly McpToolBaselinePendingView[] | undefined,
) {
  const servers: readonly McpToolBaselinePendingView[] = Array.isArray(pending)
    ? pending
    : [];
  return servers.filter(
    (item) =>
      isRecord(item) &&
      hasText(item.server_key) &&
      hasText(item.server_id) &&
      hasText(item.pending_digest),
  );
}

function diffEntries(entries: McpToolBaselineDiffEntry[] | undefined) {
  return Array.isArray(entries)
    ? entries.filter((tool) => isRecord(tool) && hasText(tool.name))
    : [];
}

export function normalizeDiff(
  diff: McpToolBaselineDiff | null | undefined,
): McpToolBaselineDiff {
  return {
    initial_unverified: diff?.initial_unverified === true,
    added: diffEntries(diff?.added),
    modified: diffEntries(diff?.modified),
    removed: diffEntries(diff?.removed),
    high_risk_count:
      typeof diff?.high_risk_count === "number" ? diff.high_risk_count : 0,
    exempt_claim_count:
      typeof diff?.exempt_claim_count === "number"
        ? diff.exempt_claim_count
        : 0,
    plain_summary:
      typeof diff?.plain_summary === "string" ? diff.plain_summary : "",
  };
}

export function normalizeBaselines(
  data: LocalMcpToolsBaselinesView,
): LocalMcpToolsBaselinesView {
  return {
    ...data,
    approved: Array.isArray(data?.approved)
      ? data.approved.filter(isRecord)
      : [],
    ...(isRecord(data) && "baselines" in data && Array.isArray(data.baselines)
      ? { baselines: data.baselines.filter(isRecord) }
      : {}),
    pending: reviewableServers(data?.pending).map((item) => ({
      ...item,
      display_name: hasText(item.display_name)
        ? item.display_name
        : "server_label" in item && hasText(item.server_label)
          ? item.server_label
          : item.server_id,
      diff: normalizeDiff(item.diff),
    })),
  };
}

export interface PendingConfirmationDialogState {
  readonly computerId: string;
  readonly computerName: string;
  readonly confirmation: McpToolsBaselineApprovalConfirmationView;
  readonly isInitial: boolean;
  readonly serverId: string;
  readonly serverKey: string;
}

export interface ServerNotice {
  readonly pendingDigest: string;
  readonly retryable?: boolean;
  readonly text: string;
  readonly tone: "warning" | "danger";
}

export const DECISION_POLL_INTERVAL_MS = 150;
export const DECISION_POLL_MAX_ATTEMPTS = 40;

const STORAGE_ERROR_CODES = new Set([
  "MCP_BASELINE_STORE_CORRUPTED",
  "BASELINE_PERSIST_FAILED",
  "MCP_BASELINE_UNAVAILABLE",
]);

const OFFLINE_ERROR_CODES = new Set([
  "LOCAL_COMPUTER_OFFLINE",
  "COMPUTER_OFFLINE",
]);

export function localMcpToolsBaselinesQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "mcp-tools-baselines", computerId] as const;
}

export function baselineNoticeKey(
  computerId: string,
  serverKey: string,
): string {
  return `${computerId}:${serverKey}`;
}

const RISK_REASON_MESSAGES: Readonly<Record<string, Message<string>>> = {
  browser_control: bm.riskBrowserControl,
  confirmation_exempt: bm.riskConfirmationExempt,
  credential_access: bm.riskCredentialAccess,
  destructive_hint: bm.riskDestructive,
  destructive_op: bm.riskDestructive,
  exec_shell: bm.riskExecShell,
  filesystem_write: bm.riskFilesystemWrite,
  network_outbound: bm.riskNetworkOutbound,
  not_read_only: bm.riskNotReadOnly,
  open_world_hint: bm.riskNetworkOutbound,
};

const CHANGE_KIND_MESSAGES: Readonly<Record<string, Message<string>>> = {
  annotations_changed: bm.changeAnnotations,
  confirmation_exempt_claimed: bm.changeExemptClaim,
  description_changed: bm.changeDescription,
  input_schema_changed: bm.changeInputSchema,
  meta_changed: bm.changeMeta,
  output_schema_changed: bm.changeOutputSchema,
  readonly_hint_flipped: bm.changeReadOnlyFlip,
  title_changed: bm.changeTitle,
};

export function isDigestMismatchError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    error.code === "MCP_BASELINE_DIGEST_MISMATCH"
  );
}

/**
 * Strictly classifies ONLY explicit local baseline storage corruption /
 * persistence failures — never catch-all 503 responses such as offline
 * computers or transient lookup failures.
 */
export function isStorageError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    Boolean(error.code && STORAGE_ERROR_CODES.has(error.code))
  );
}

export function isOfflineError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    Boolean(error.code && OFFLINE_ERROR_CODES.has(error.code))
  );
}

export function isUnsupportedError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    error.code === "LOCAL_AI_CONTROL_UNSUPPORTED"
  );
}

export function isConfirmationRoomUnavailableError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    error.code === "CONFIRMATION_ROOM_UNAVAILABLE"
  );
}

export function isTerminalDecisionStatus(status: string | undefined): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "denied" ||
    status === "expired" ||
    status === "unknown"
  );
}

export function formatRiskTags(
  t: Translate,
  entry: McpToolBaselineDiffEntry,
): readonly { readonly label: string; readonly high: boolean }[] {
  if (entry.risk_level === "low" && !entry.claims_confirmation_exempt) {
    return [{ label: t(bm.riskReadOnly), high: false }];
  }
  const seen = new Set<string>();
  const tags: { label: string; high: boolean }[] = [];
  if (entry.claims_confirmation_exempt) {
    const label = t(bm.riskConfirmationExempt);
    seen.add(label);
    tags.push({ label, high: true });
  }
  for (const reason of Array.isArray(entry.risk_reasons)
    ? entry.risk_reasons
    : []) {
    if (
      typeof reason !== "string" ||
      !Object.hasOwn(RISK_REASON_MESSAGES, reason)
    )
      continue;
    const msg = RISK_REASON_MESSAGES[reason];
    if (!msg) continue;
    const label = t(msg);
    if (seen.has(label)) continue;
    seen.add(label);
    tags.push({ label, high: true });
  }
  if (tags.length === 0) {
    tags.push({ label: t(bm.riskNotReadOnly), high: true });
  }
  return tags;
}

export function formatChangeLabels(
  t: Translate,
  entry: McpToolBaselineDiffEntry,
): readonly string[] {
  const labels: string[] = [];
  for (const kind of Array.isArray(entry.change_kinds)
    ? entry.change_kinds
    : []) {
    if (typeof kind !== "string" || !Object.hasOwn(CHANGE_KIND_MESSAGES, kind))
      continue;
    const msg = CHANGE_KIND_MESSAGES[kind];
    if (!msg) continue;
    const label = t(msg);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/**
 * Formats a localized human-friendly change summary strictly from structured
 * counts and initial/drifted state — never displaying raw English backend
 * prose `plain_summary` in non-English locales.
 */
export function formatLocalizedDiffSummary(
  t: Translate,
  input: McpToolBaselineDiff | null | undefined,
): string {
  const diff = input ?? normalizeDiff(null);
  const addedCount = diff.added?.length ?? 0;
  const modifiedCount = diff.modified?.length ?? 0;
  const removedCount = diff.removed?.length ?? 0;
  const partSep = t(bm.summaryPartSeparator);
  const riskSep = t(bm.summaryRiskSeparator);

  const countParts: string[] = [];
  if (addedCount > 0) {
    countParts.push(t(bm.summaryAdded, { count: addedCount }));
  }
  if (modifiedCount > 0) {
    countParts.push(t(bm.summaryChanged, { count: modifiedCount }));
  }
  if (removedCount > 0) {
    countParts.push(t(bm.summaryRemoved, { count: removedCount }));
  }
  const countsText =
    countParts.length > 0 ? countParts.join(partSep) : t(bm.summaryNoToolDiff);

  const riskParts: string[] = [];
  if (diff.high_risk_count > 0) {
    riskParts.push(t(bm.summaryHighRisk, { count: diff.high_risk_count }));
  }
  if (diff.exempt_claim_count > 0) {
    riskParts.push(
      t(bm.summaryExemptClaim, { count: diff.exempt_claim_count }),
    );
  }
  const details =
    riskParts.length > 0
      ? `${countsText}${riskSep}${riskParts.join(partSep)}`
      : countsText;

  return t(
    diff.initial_unverified ? bm.summaryInitialPrefix : bm.summaryDriftedPrefix,
    { details },
  );
}

export function toCliActionView(
  raw: McpToolsBaselineApprovalConfirmationView["cli_action_confirmation"],
  isInitial: boolean,
): CliActionConfirmationView {
  const rawDiff = Array.isArray(raw.frozen_diff)
    ? raw.frozen_diff.filter(
        (item) =>
          isRecord(item) &&
          hasText(item.field) &&
          (item.before == null || typeof item.before === "string") &&
          (item.after == null || typeof item.after === "string"),
      )
    : [];
  const hasReviewType = rawDiff.some(
    (item) => item.field.trim().toLowerCase() === "review_type",
  );
  const frozenDiff = hasReviewType
    ? rawDiff
    : [
        {
          after: isInitial ? "initial_unverified" : "baseline_drift",
          field: "review_type",
        },
        ...rawDiff,
      ];
  return {
    action_code: raw.action_code,
    action_digest: raw.action_digest,
    ...(hasText(raw.agent_rationale)
      ? { agent_rationale: raw.agent_rationale }
      : {}),
    can_remember: false,
    ...(hasText(raw.command_preview)
      ? { command_preview: raw.command_preview }
      : {}),
    domain: raw.domain,
    ...(frozenDiff.length > 0 ? { frozen_diff: frozenDiff } : {}),
    ...(Array.isArray(raw.risk_flags) ? { risk_flags: raw.risk_flags } : {}),
    risk_level: raw.risk_level === "high" ? "high" : "critical",
    ...(hasText(raw.target_summary)
      ? { target_summary: raw.target_summary }
      : {}),
  };
}

export function hasAttention(
  data: LocalMcpToolsBaselinesView | undefined,
): boolean {
  if (!data || data.online === false || data.unsupported) return false;
  return Boolean(data.fail_closed || (data.pending?.length ?? 0) > 0);
}

export function pruneNoticesForComputer(
  prev: Readonly<Record<string, ServerNotice>>,
  computerId: string,
  latest: LocalMcpToolsBaselinesView | undefined,
  clearTarget?: {
    readonly pendingDigest: string;
    readonly serverKey: string;
  },
): Readonly<Record<string, ServerNotice>> {
  const prefix = `${computerId}:`;
  const activePendingDigestByKey = new Map(
    reviewableServers(latest?.pending).map((item) => [
      item.server_key,
      item.pending_digest,
    ]),
  );
  let changed = false;
  const next: Record<string, ServerNotice> = {};
  for (const [key, value] of Object.entries(prev)) {
    if (!key.startsWith(prefix)) {
      next[key] = value;
      continue;
    }
    const serverKey = key.slice(prefix.length);
    const liveDigest = activePendingDigestByKey.get(serverKey);
    const matchesExplicitRetryTarget = Boolean(
      clearTarget &&
      value.retryable &&
      clearTarget.serverKey === serverKey &&
      clearTarget.pendingDigest === value.pendingDigest,
    );
    // Prune notices whose server disappeared or moved to a different
    // pending_digest, or whose exact row Retry button was clicked.
    // Never wipe an unchanged sibling server's valid notice on auto-refresh.
    if (
      matchesExplicitRetryTarget ||
      !liveDigest ||
      liveDigest !== value.pendingDigest
    ) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : prev;
}

export function buildActionErrorNotice(
  t: Translate,
  error: unknown,
  computerName: string,
  expectedDigest: string,
): ServerNotice {
  if (isStorageError(error)) {
    return {
      pendingDigest: expectedDigest,
      retryable: true,
      text: t(bm.storageErrorNotice, { computer: computerName }),
      tone: "danger",
    };
  }
  if (isOfflineError(error)) {
    return {
      pendingDigest: expectedDigest,
      retryable: true,
      text: t(bm.computerOfflineNotice, { computer: computerName }),
      tone: "warning",
    };
  }
  if (isUnsupportedError(error)) {
    return {
      pendingDigest: expectedDigest,
      text: t(bm.unsupportedErrorNotice),
      tone: "warning",
    };
  }
  if (isConfirmationRoomUnavailableError(error)) {
    return {
      pendingDigest: expectedDigest,
      text: t(bm.confirmRoomUnavailableNotice),
      tone: "warning",
    };
  }
  return {
    pendingDigest: expectedDigest,
    retryable: true,
    text: t(bm.actionErrorNotice),
    tone: "danger",
  };
}
