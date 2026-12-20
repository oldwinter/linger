import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { formatLocale, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { actionHomeMessages as m } from "./action-home.messages";
import type {
  ActionHomeFeedResponse,
  ActionHomeItem,
  ActionHomeMuteRule,
  ActionHomeSource,
  ActionHomeVerbKind,
} from "./types";

export const EMPTY_ACTION_HOME_FEED: ActionHomeFeedResponse = {
  counts: {
    connector_alert: 0,
    due_followup: 0,
    look_around: 0,
    muted: 0,
    needs_you: 0,
    total: 0,
  },
  generated_at: "",
  items: [],
  muted_rules: [],
};

const SOURCE_LABELS: Record<ActionHomeSource, Message<string>> = {
  connector_alert: m.sourceConnectorAlert,
  due_followup: m.sourceDueFollowup,
  look_around: m.sourceLookAround,
  needs_you: m.sourceNeedsYou,
};

const VERB_LABELS: Record<ActionHomeVerbKind, Message<string>> = {
  approve: m.verbApprove,
  archive_done: m.verbArchiveDone,
  follow_up: m.verbFollowUp,
  new_automation: m.verbNewAutomation,
  organize: m.verbOrganize,
  reconnect: m.verbReconnect,
  resume: m.verbResume,
  review: m.verbReview,
  send_draft: m.verbSendDraft,
  update_schedule: m.verbUpdateSchedule,
};

export function actionHomeSourceLabel(
  source: ActionHomeSource,
  t: Translate,
): string {
  return t(SOURCE_LABELS[source] ?? m.sourceNeedsYou);
}

export function actionHomeVerbLabel(
  verb: ActionHomeVerbKind,
  t: Translate,
): string {
  return t(VERB_LABELS[verb] ?? m.verbReview);
}

/**
 * Formats a concise, plain-language one-sentence fact for any Action Home card.
 * Connector alerts are localized from structured provider/status fields so
 * neither language leaks raw status enums.
 */
export function formatActionHomeFact(
  item: ActionHomeItem,
  t: Translate,
  locale: string = formatLocale(),
): string {
  if (item.source === "connector_alert" && item.connector) {
    const appLabel = item.connector.account_label
      ? `${item.connector.display_name} (${item.connector.account_label})`
      : item.connector.display_name;
    if (item.connector.status === "expired") {
      return t(m.factConnectorExpired, { app: appLabel });
    }
    if (item.connector.status === "pending") {
      return t(m.factConnectorUnconfirmed, { app: appLabel });
    }
    return t(m.factConnectorFailed, { app: appLabel });
  }
  if (item.source === "needs_you" && item.category === "waiting_work_item") {
    // Action Home only sends a combined fact. Translate the two TeamHub
    // display templates at its end, leaving titles and custom reasons intact.
    const boundary = item.fact.lastIndexOf(" — ");
    if (boundary < 0) return item.fact;
    const title = item.fact.slice(0, boundary);
    const reason = item.fact.slice(boundary + 3);
    const quota =
      /^(.+) subscription quota resets at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))$/u.exec(
        reason,
      );
    if (quota) {
      const time = formatCompactDueTime(quota[2], locale);
      if (time)
        return t(m.factQuotaReset, { title, provider: quota[1]!, time });
    }
    if (
      /^Interrupted by LingerX update, restart, or Computer reconnect(?: \([a-z_]+\))?; waiting to resume automatically\.$/u.test(
        reason,
      )
    ) {
      return t(m.factInterrupted, { title });
    }
  }
  return item.fact;
}

/**
 * Resolves a human-friendly, zero-jargon localized label for a mute rule key so
 * Settings and mute receipts read naturally in both English and zh-CN.
 */
export function localizeActionHomeMuteLabel(
  rule: Pick<ActionHomeMuteRule, "category" | "label" | "rule_key" | "source">,
  t: Translate,
): string {
  const safeLabel = typeof rule.label === "string" ? rule.label.trim() : "";
  switch (rule.source) {
    case "needs_you":
      return t(m.muteCategoryWaiting);
    case "look_around":
      switch (rule.category) {
        case "code_health":
        case "stale_branch":
          return t(m.muteCategoryCleanup);
        case "channel_followup":
          return t(m.muteCategoryMissedReply);
        case "issue_triage":
        case "pr_review":
          return t(m.muteCategoryReview);
        case "ci_failure":
          return t(m.muteCategoryCheckup);
        default:
          return t(m.muteCategoryGeneral);
      }
    case "connector_alert":
      return safeLabel
        ? t(m.muteCategoryConnector, { app: safeLabel })
        : t(m.muteCategoryConnectorGeneric);
    case "due_followup":
      switch (rule.category) {
        case "tracking_meeting":
          return t(m.muteCategorySchedule);
        case "tracking_todo":
        case "tracking_question":
          return t(m.muteCategoryDueReminder);
        default:
          return t(m.muteCategoryWrapUp);
      }
    default:
      return safeLabel || t(m.muteCategoryGeneral);
  }
}

/**
 * Defensive normalizer for Action Home mute rule lists guarding against Go
 * null slices, null items, or null string fields.
 */
export function normalizeActionHomeMuteRules(
  raw: readonly (ActionHomeMuteRule | null | undefined)[] | null | undefined,
): ActionHomeMuteRule[] {
  if (!Array.isArray(raw)) return [];
  const normalized: ActionHomeMuteRule[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rule = entry as Partial<ActionHomeMuteRule>;
    if (typeof rule.rule_key !== "string" || !rule.rule_key) continue;
    normalized.push({
      category: typeof rule.category === "string" ? rule.category : "",
      label: typeof rule.label === "string" ? rule.label : "",
      muted_at: typeof rule.muted_at === "string" ? rule.muted_at : "",
      rule_key: rule.rule_key,
      source: typeof rule.source === "string" ? rule.source : "needs_you",
    });
  }
  return normalized;
}

/**
 * Defensive normalizer guarding against Go-null JSON slices or partial responses.
 */
export function normalizeActionHomeFeed(
  raw: ActionHomeFeedResponse | null | undefined,
): ActionHomeFeedResponse {
  if (!raw || typeof raw !== "object") {
    return EMPTY_ACTION_HOME_FEED;
  }
  const items = Array.isArray(raw.items)
    ? raw.items.filter(
        (entry): entry is ActionHomeItem =>
          Boolean(entry) &&
          typeof entry.id === "string" &&
          typeof entry.fact === "string",
      )
    : [];
  const mutedRules = normalizeActionHomeMuteRules(raw.muted_rules);
  return {
    counts: {
      connector_alert: raw.counts?.connector_alert ?? 0,
      due_followup: raw.counts?.due_followup ?? 0,
      look_around: raw.counts?.look_around ?? 0,
      muted: raw.counts?.muted ?? mutedRules.length,
      needs_you: raw.counts?.needs_you ?? 0,
      total: raw.counts?.total ?? items.length,
    },
    generated_at: typeof raw.generated_at === "string" ? raw.generated_at : "",
    items,
    muted_rules: mutedRules,
  };
}

/** Merges server-persisted and optimistic local mute rules without duplicates. */
export function mergeActionHomeMuteRules(
  serverRules: readonly ActionHomeMuteRule[],
  localRules: readonly ActionHomeMuteRule[],
): readonly ActionHomeMuteRule[] {
  const byKey = new Map<string, ActionHomeMuteRule>();
  for (const rule of normalizeActionHomeMuteRules(localRules)) {
    byKey.set(rule.rule_key, rule);
  }
  for (const rule of normalizeActionHomeMuteRules(serverRules)) {
    byKey.set(rule.rule_key, rule);
  }
  return [...byKey.values()].sort((a, b) => {
    const bMuted = typeof b.muted_at === "string" ? b.muted_at : "";
    const aMuted = typeof a.muted_at === "string" ? a.muted_at : "";
    return bMuted.localeCompare(aMuted);
  });
}

/**
 * Applies active mute rules and per-session "ignore once" dismissals to the
 * feed items so optimistic UI feedback is immediate and consistent across views.
 */
export function filterVisibleActionHomeItems({
  ignoredIds,
  items,
  mutedRules,
}: {
  readonly ignoredIds: readonly string[];
  readonly items: readonly ActionHomeItem[];
  readonly mutedRules: readonly ActionHomeMuteRule[];
}): readonly ActionHomeItem[] {
  if (items.length === 0) return items;
  const mutedKeys = new Set(mutedRules.map((rule) => rule.rule_key));
  const ignoredSet = new Set(ignoredIds);
  return items.filter((item) => {
    if (ignoredSet.has(item.id)) return false;
    if (item.can_mute && item.mute_key && mutedKeys.has(item.mute_key)) {
      return false;
    }
    return true;
  });
}

/** Computes tomorrow at 09:00 local time (as UTC ISO string) for 1-click reschedule. */
export function computeTomorrowMorningIso(now: Date = new Date()): string {
  const target = new Date(now.getTime());
  target.setDate(target.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setTime(now.getTime() + 24 * 60 * 60 * 1000);
  }
  return target.toISOString();
}

/** Formats a compact human-readable due timestamp without exposing raw ISO text. */
export function formatCompactDueTime(
  iso: string | undefined,
  locale: string,
): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleString(locale, {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
  });
}

/** Builds a safe in-app target path when opening full context for an item. */
export function resolveActionHomeDetailPath(
  tenantId: string,
  item: ActionHomeItem,
): string | null {
  const encodedTenant = encodeURIComponent(tenantId);
  if (item.decision) {
    return `/t/${encodedTenant}/rooms/${encodeURIComponent(item.decision.room_id)}/chat?message=${encodeURIComponent(item.decision.message_id)}`;
  }
  if (item.work_item) {
    return `/t/${encodedTenant}/dashboard/${encodeURIComponent(item.work_item.work_item_id)}`;
  }
  if (item.connector) {
    return `/t/${encodedTenant}/apps`;
  }
  if (item.look_around) {
    if (item.verb_kind === "new_automation") {
      return `/t/${encodedTenant}/automations`;
    }
    return `/t/${encodedTenant}/dashboard`;
  }
  return null;
}

const CONNECTOR_SETUP_ERROR_CODES = new Set([
  "FEISHU_SCOPES_NOT_ENABLED",
  "FEISHU_COMPUTER_OFFLINE",
  "LARK_CLI_NOT_INSTALLED",
]);

export interface ActionHomeFailureFeedback {
  readonly detailLink?: { readonly label: string; readonly to: string };
  readonly message: string;
  readonly shouldRefresh: boolean;
}

/** Extracts an underlying TeamHubError even when wrapped in a domain Error cause. */
export function unwrapTeamHubError(error: unknown): TeamHubError | null {
  if (error instanceof TeamHubError) return error;
  if (error instanceof Error && error.cause instanceof TeamHubError) {
    return error.cause;
  }
  return null;
}

/**
 * Translates structured TeamHub error codes and HTTP statuses into plain,
 * actionable feedback and indicates when the Action Home feed should refresh
 * to clear stale state.
 */
export function resolveActionHomeError(
  error: unknown,
  {
    item,
    t,
    tenantId,
  }: {
    readonly item: ActionHomeItem;
    readonly t: Translate;
    readonly tenantId: string;
  },
): ActionHomeFailureFeedback {
  const apiError = unwrapTeamHubError(error);
  if (!apiError) {
    return {
      message: t(m.receiptActionFailed),
      shouldRefresh: false,
    };
  }

  const detailPath = resolveActionHomeDetailPath(tenantId, item);
  const detailLink = detailPath
    ? { label: t(m.openResultLink), to: detailPath }
    : undefined;

  if (apiError.code === "WORK_ITEM_ACCEPTANCE_REQUIRED") {
    return {
      detailLink,
      message: t(m.receiptAcceptanceRequired),
      shouldRefresh: true,
    };
  }
  if (apiError.code === "WORK_ITEM_HAS_OPEN_WORK") {
    return {
      detailLink,
      message: t(m.receiptBlockedByOpenWork),
      shouldRefresh: true,
    };
  }
  if (apiError.code === "PAYLOAD_DIGEST_MISMATCH") {
    return {
      detailLink,
      message: t(m.receiptApprovalChanged),
      shouldRefresh: true,
    };
  }
  if (item.connector && CONNECTOR_SETUP_ERROR_CODES.has(apiError.code)) {
    return {
      detailLink: {
        label: t(m.openResultLink),
        to: `/t/${encodeURIComponent(tenantId)}/apps`,
      },
      message: t(m.receiptConnectorNeedsSetup, {
        app: item.connector.display_name,
      }),
      shouldRefresh: true,
    };
  }
  if (apiError.status === 404) {
    return {
      message: t(m.receiptItemUnavailable),
      shouldRefresh: true,
    };
  }
  if (apiError.status === 409) {
    return {
      detailLink,
      message: t(m.receiptItemChanged),
      shouldRefresh: true,
    };
  }
  if (apiError.status === 403) {
    return {
      detailLink,
      message: t(m.receiptActionForbidden),
      shouldRefresh: true,
    };
  }
  if (apiError.status === 401) {
    return {
      message: t(m.receiptSessionExpired),
      shouldRefresh: false,
    };
  }
  return {
    message: t(m.receiptActionFailed),
    shouldRefresh: false,
  };
}
