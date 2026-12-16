import type {
  TeamHubExternalConnection,
  TeamHubRoutineEventRule,
} from "@/features/teamhub/teamhub-types";
import { type Translate, translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { routineP2Messages as pm } from "./routine-p2.messages";

export type EventRuleSourceKey = TeamHubRoutineEventRule["source"];

export interface EventCatalogEventOption {
  readonly event: string;
  readonly label: Message<string>;
}

export interface EventCatalogSourceSpec {
  readonly source: EventRuleSourceKey;
  readonly label: Message<string>;
  readonly events: readonly EventCatalogEventOption[];
  readonly supportsIn: boolean;
  readonly supportsFromExcept: boolean;
  readonly supportsLabel: boolean;
  readonly supportsProject: boolean;
  readonly supportsWebhookId: boolean;
  readonly connectionProviders: readonly string[];
}

export const MAX_EVENT_LISTENER_RULES = 8;
export const MAX_EVENT_RULE_LIST_ITEMS = 16;

export const EVENT_LISTENER_SOURCE_CATALOG: readonly EventCatalogSourceSpec[] =
  [
    {
      source: "slack",
      label: pm.eventListenerSourceSlack,
      supportsIn: true,
      supportsFromExcept: true,
      supportsLabel: false,
      supportsProject: false,
      supportsWebhookId: false,
      connectionProviders: ["slack"],
      events: [
        { event: "message", label: pm.eventSlackMessage },
        { event: "mention", label: pm.eventSlackMention },
        { event: "reaction", label: pm.eventSlackReaction },
      ],
    },
    {
      source: "linear",
      label: pm.eventListenerSourceLinear,
      supportsIn: true,
      supportsFromExcept: true,
      supportsLabel: true,
      supportsProject: true,
      supportsWebhookId: false,
      connectionProviders: ["linear"],
      events: [
        { event: "assigned", label: pm.eventLinearAssigned },
        { event: "mentioned", label: pm.eventLinearMentioned },
        { event: "issue_created", label: pm.eventLinearIssueCreated },
        { event: "issue_moved", label: pm.eventLinearIssueMoved },
        { event: "issue_updated", label: pm.eventLinearIssueUpdated },
        { event: "comment_created", label: pm.eventLinearCommentCreated },
        { event: "issue_removed", label: pm.eventLinearIssueRemoved },
        { event: "comment_updated", label: pm.eventLinearCommentUpdated },
        { event: "comment_removed", label: pm.eventLinearCommentRemoved },
      ],
    },
    {
      source: "github",
      label: pm.eventListenerSourceGithub,
      supportsIn: true,
      supportsFromExcept: true,
      supportsLabel: true,
      supportsProject: false,
      supportsWebhookId: false,
      connectionProviders: ["github"],
      events: [
        { event: "workflow_finished", label: pm.eventGithubWorkflowFinished },
        { event: "ci_failed", label: pm.eventGithubCiFailed },
        { event: "ci_passed", label: pm.eventGithubCiPassed },
        { event: "ci_finished", label: pm.eventGithubCiFinished },
        { event: "pr_opened", label: pm.eventGithubPrOpened },
        { event: "pr_merged", label: pm.eventGithubPrMerged },
        { event: "pr_closed", label: pm.eventGithubPrClosed },
        { event: "pr_ready", label: pm.eventGithubPrReady },
        { event: "pr_pushed", label: pm.eventGithubPrPushed },
        { event: "pr_conflicted", label: pm.eventGithubPrConflicted },
        { event: "review", label: pm.eventGithubReview },
        { event: "review_comment", label: pm.eventGithubReviewComment },
        { event: "review_requested", label: pm.eventGithubReviewRequested },
        { event: "comment", label: pm.eventGithubComment },
        { event: "issue_opened", label: pm.eventGithubIssueOpened },
        { event: "issue_closed", label: pm.eventGithubIssueClosed },
        { event: "labeled", label: pm.eventGithubLabeled },
        { event: "mentioned", label: pm.eventGithubMentioned },
        { event: "assigned", label: pm.eventGithubAssigned },
        { event: "deploy_finished", label: pm.eventGithubDeployFinished },
        { event: "security_alert", label: pm.eventGithubSecurityAlert },
      ],
    },
    {
      source: "webhook",
      label: pm.eventListenerSourceWebhook,
      supportsIn: false,
      supportsFromExcept: false,
      supportsLabel: false,
      supportsProject: false,
      supportsWebhookId: true,
      connectionProviders: [],
      events: [{ event: "call", label: pm.eventWebhookCall }],
    },
    {
      source: "gmail",
      label: pm.eventListenerSourceGmail,
      supportsIn: false,
      supportsFromExcept: true,
      supportsLabel: false,
      supportsProject: false,
      supportsWebhookId: false,
      connectionProviders: ["gmail"],
      events: [{ event: "new_mail", label: pm.eventMailNewMail }],
    },
    {
      source: "outlook",
      label: pm.eventListenerSourceOutlook,
      supportsIn: false,
      supportsFromExcept: true,
      supportsLabel: false,
      supportsProject: false,
      supportsWebhookId: false,
      connectionProviders: ["outlook"],
      events: [{ event: "new_mail", label: pm.eventMailNewMail }],
    },
    {
      source: "feishu_mail",
      label: pm.eventListenerSourceFeishuMail,
      supportsIn: false,
      supportsFromExcept: true,
      supportsLabel: false,
      supportsProject: false,
      supportsWebhookId: false,
      connectionProviders: ["feishu_mail"],
      events: [{ event: "new_mail", label: pm.eventMailNewMail }],
    },
    {
      source: "calendar",
      label: pm.eventListenerSourceCalendar,
      supportsIn: false,
      supportsFromExcept: true,
      supportsLabel: false,
      supportsProject: false,
      supportsWebhookId: false,
      connectionProviders: ["google_calendar", "outlook_calendar"],
      events: [
        { event: "created", label: pm.eventCalendarCreated },
        { event: "updated", label: pm.eventCalendarUpdated },
        { event: "cancelled", label: pm.eventCalendarCancelled },
      ],
    },
  ];

const SOURCE_SPEC_MAP = new Map<string, EventCatalogSourceSpec>(
  EVENT_LISTENER_SOURCE_CATALOG.map((spec) => [spec.source, spec]),
);

export function getEventSourceSpec(
  source: string | null | undefined,
): EventCatalogSourceSpec | undefined {
  return typeof source === "string" ? SOURCE_SPEC_MAP.get(source) : undefined;
}

export function defaultEventRuleForSource(
  source: EventRuleSourceKey = "slack",
): TeamHubRoutineEventRule {
  const spec = getEventSourceSpec(source);
  const firstEvent = spec?.events[0]?.event ?? "message";
  return { source, event: firstEvent };
}

export function isSourceConnected(
  source: EventRuleSourceKey,
  connections: readonly TeamHubExternalConnection[],
  webhookCount: number,
): boolean {
  if (source === "webhook") return webhookCount > 0;
  const spec = getEventSourceSpec(source);
  if (!spec || spec.connectionProviders.length === 0) return false;
  return connections.some(
    (conn) =>
      conn.status === "active" &&
      spec.connectionProviders.includes(conn.provider),
  );
}

const REDACTED_SENTINEL_RE = /\[redacted\]/iu;

function containsRedactedSentinel(value: unknown): boolean {
  if (typeof value === "string") {
    return REDACTED_SENTINEL_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some(containsRedactedSentinel);
  }
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(
      containsRedactedSentinel,
    );
  }
  return false;
}

/**
 * Returns true if any rule contains the TeamHub `[redacted]` / `[REDACTED]`
 * sentinel (case-insensitive) in any known or extra field, indicating the
 * viewer does not have permission to re-submit those rules.
 */
export function hasRedactedEventRules(
  rules: readonly TeamHubRoutineEventRule[] | null | undefined,
): boolean {
  if (!Array.isArray(rules)) return false;
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    if (containsRedactedSentinel(rule)) {
      return true;
    }
  }
  return false;
}

const GITHUB_REPO_SEGMENT_RE = /^[a-z0-9](?:[a-z0-9._-]{0,99})$/iu;

/**
 * Reports whether `raw` matches TeamHub's strict GitHub `owner/repo` scope
 * accepted by `normalizeRuleScopeList` and `splitGitHubRepoScope`.
 */
export function isValidGitHubRepoScope(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase();
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx <= 0 || slashIdx === cleaned.length - 1) return false;
  const owner = cleaned.slice(0, slashIdx);
  const repo = cleaned.slice(slashIdx + 1);
  if (repo.includes("/")) return false;
  if (
    !GITHUB_REPO_SEGMENT_RE.test(owner) ||
    !GITHUB_REPO_SEGMENT_RE.test(repo)
  ) {
    return false;
  }
  return !SENSITIVE_RULE_VALUE_RE.test(cleaned);
}

/**
 * Reports whether a GitHub event_listener rule carries a concrete `owner/repo`
 * scope (`in` or `subject=owner/repo#...`) eligible for automatic OAuth webhook
 * provisioning in TeamHub (`oauth_provision.go:extractProvisionTargetsFromCadence`).
 */
export function hasGitHubAutoProvisionScope(
  rule: TeamHubRoutineEventRule,
): boolean {
  if (rule.source !== "github") return false;
  if (Array.isArray(rule.in) && rule.in.some(isValidGitHubRepoScope)) {
    return true;
  }
  if (typeof rule.subject === "string" && rule.subject.includes("#")) {
    const repoPart = rule.subject.slice(0, rule.subject.indexOf("#"));
    return isValidGitHubRepoScope(repoPart);
  }
  return false;
}

/**
 * Splits a comma/newline-separated filter input into clean distinct entries,
 * stripping leading `#` for Slack channels and lowercasing scopes/handles.
 */
export function parseEventRuleFilterList(
  raw: string,
  options?: { stripHash?: boolean; lowercase?: boolean },
): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[,\n]+/u)) {
    let token = part.trim();
    if (options?.stripHash) {
      token = token.replace(/^#+/u, "").trim();
    }
    if (options?.lowercase !== false) {
      token = token.toLowerCase();
    }
    if (token && !out.includes(token)) {
      out.push(token);
    }
  }
  return out;
}

/**
 * Switches a rule's source or event while pruning filters that TeamHub rejects
 * for the new source/event and preserving all compatible & unknown fields.
 * Cross-source transitions clear source-specific scopes (`in`, `subject`,
 * `label`, `project`, `webhook_id`, `on`) so Slack channels never leak into
 * GitHub `owner/repo` scopes or vice versa.
 */
export function transitionEventRule(
  current: TeamHubRoutineEventRule,
  nextSource: EventRuleSourceKey,
  nextEvent?: string,
): TeamHubRoutineEventRule {
  const spec = getEventSourceSpec(nextSource);
  const sourceChanged = current.source !== nextSource;
  const resolvedEvent =
    nextEvent ??
    (!sourceChanged && current.event
      ? current.event
      : (spec?.events[0]?.event ?? "message"));

  const next: Record<string, unknown> = {
    ...(current as Record<string, unknown>),
    source: nextSource,
    event: resolvedEvent,
  };

  if (sourceChanged || !spec?.supportsIn) {
    delete next.in;
  }
  if (sourceChanged) {
    delete next.subject;
    delete next.label;
    delete next.project;
    delete next.webhook_id;
    delete next.on;
  }
  if (!spec?.supportsFromExcept) {
    delete next.from;
    delete next.except;
  } else if (
    Array.isArray(next.from) &&
    !(nextSource === "github" && resolvedEvent === "pr_opened")
  ) {
    const filtered = (next.from as string[]).filter(
      (entry) => entry.toLowerCase() !== "me",
    );
    if (filtered.length > 0) next.from = filtered;
    else delete next.from;
  }
  if (
    !(
      (nextSource === "github" && resolvedEvent === "labeled") ||
      nextSource === "linear"
    )
  ) {
    delete next.label;
  }
  if (nextSource !== "linear") delete next.project;
  if (nextSource !== "webhook") delete next.webhook_id;
  if (!(nextSource === "slack" && resolvedEvent === "reaction")) {
    delete next.on;
  }

  return next as unknown as TeamHubRoutineEventRule;
}

/**
 * Strips empty strings / empty arrays from rules before sending to TeamHub
 * while preserving every populated & unknown field verbatim.
 */
export function sanitizeEventRulesForSubmit(
  rules: readonly TeamHubRoutineEventRule[],
): TeamHubRoutineEventRule[] {
  return rules.map((rule) => {
    const copy: Record<string, unknown> = {
      ...(rule as Record<string, unknown>),
      source: rule.source,
      event: rule.event.trim(),
    };
    for (const key of ["in", "from", "except"] as const) {
      const val = copy[key];
      if (Array.isArray(val)) {
        const cleaned = [
          ...new Set(
            val
              .map((item) => (typeof item === "string" ? item.trim() : ""))
              .filter(Boolean),
          ),
        ];
        if (cleaned.length > 0) copy[key] = cleaned;
        else delete copy[key];
      } else {
        delete copy[key];
      }
    }
    for (const key of [
      "subject",
      "contains",
      "label",
      "project",
      "on",
      "webhook_id",
    ] as const) {
      const val = copy[key];
      if (typeof val === "string" && val.trim()) {
        copy[key] = val.trim();
      } else {
        delete copy[key];
      }
    }
    return copy as unknown as TeamHubRoutineEventRule;
  });
}

export function validateEventRulesClient(
  rules: readonly TeamHubRoutineEventRule[],
  t: Translate = translate,
): string | null {
  if (!Array.isArray(rules) || rules.length === 0) {
    return t(pm.eventListenerValidationRequired);
  }
  if (rules.length > MAX_EVENT_LISTENER_RULES) {
    return t(pm.eventListenerValidationMax);
  }
  if (hasRedactedEventRules(rules)) {
    return t(pm.eventListenerValidationRedacted);
  }
  for (const rule of rules) {
    if (!rule || !rule.source || !rule.event?.trim()) {
      return t(pm.eventListenerValidationInvalid);
    }
    for (const list of [rule.in, rule.from, rule.except]) {
      if (Array.isArray(list) && list.length > MAX_EVENT_RULE_LIST_ITEMS) {
        return t(pm.eventListenerValidationInvalid);
      }
    }
    if (
      rule.source === "github" &&
      Array.isArray(rule.in) &&
      rule.in.some(
        (entry: unknown) =>
          typeof entry !== "string" || !isValidGitHubRepoScope(entry),
      )
    ) {
      return t(pm.eventListenerValidationInvalid);
    }
  }
  return null;
}

export const SENSITIVE_RULE_VALUE_RE =
  /\/(?:hooks\/v1|webhooks|ingest)\/[^\s"'`]+|hooks\.slack\.com\/[^\s"'`]+|\bwh_[A-Za-z0-9_-]{8,}\b|\bwhsec_[A-Za-z0-9+/=_-]{6,}|\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|\b(?:github_pat_[A-Za-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,})|\bxox[baprs]-[A-Za-z0-9-]{8,}|\blin_api_[A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9_-]{8,}|\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b|\b(?:bearer|basic)[ \t]+\S{8,}|-----begin [a-z0-9 -]*private key/iu;

const EXTERNAL_TARGET_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const LINEAR_ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,15}-[1-9]\d*$/u;
const EXTERNAL_SECRET_PREFIXES = [
  "xox[baprs]-",
  "sk_[a-z0-9]+_",
  "gh[pousr]_",
  "lin_api_",
  "whsec_",
  "hooks\\.slack\\.com",
  "bearer_",
] as const;
const EXTERNAL_SECRET_PREFIX_RE = new RegExp(
  `^(?:${EXTERNAL_SECRET_PREFIXES.join("|")})`,
  "iu",
);

/**
 * Guards user-supplied webhook endpoint display names before caching or
 * rendering them in pickers. Secret-shaped or ingest-path-shaped names return
 * `null` so callers render a safe localized fallback instead of echoing raw
 * credentials or webhook paths.
 */
export function sanitizeWebhookDisplayName(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0\p{Cc}]/u.test(trimmed)) return null;
  if (
    SENSITIVE_RULE_VALUE_RE.test(trimmed) ||
    EXTERNAL_SECRET_PREFIX_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function isSafeExternalToken(token: string): boolean {
  return (
    EXTERNAL_TARGET_TOKEN_RE.test(token) &&
    !EXTERNAL_SECRET_PREFIX_RE.test(token) &&
    !SENSITIVE_RULE_VALUE_RE.test(token)
  );
}

/**
 * Validates and sanitizes an external delivery target (`results_to_target`)
 * before rendering it in chips, badges, selects, or search projections.
 * Secret-shaped or malformed targets return `""` so callers fall back to a
 * generic localized label without leaking raw strings.
 */
export function sanitizeExternalTargetDisplay(
  raw: string | null | undefined,
  mode?: string | null,
): string {
  if (typeof raw !== "string") return "";
  let cleaned = raw.trim();
  if (!cleaned || cleaned.length > 256 || /[\s\r\n\0/\\]/u.test(cleaned)) {
    return "";
  }
  if (SENSITIVE_RULE_VALUE_RE.test(cleaned)) {
    return "";
  }
  if (mode === "linear_issue") {
    cleaned = cleaned.replace(/^linear:/iu, "").trim();
    const colonIdx = cleaned.indexOf(":");
    if (colonIdx === -1) {
      return LINEAR_ISSUE_KEY_RE.test(cleaned) ? cleaned.toUpperCase() : "";
    }
    const scope = cleaned.slice(0, colonIdx).trim();
    const issueKey = cleaned.slice(colonIdx + 1).trim();
    if (
      issueKey.includes(":") ||
      !isSafeExternalToken(scope) ||
      !LINEAR_ISSUE_KEY_RE.test(issueKey)
    ) {
      return "";
    }
    return `${scope}:${issueKey.toUpperCase()}`;
  }
  cleaned = cleaned
    .replace(/^channel:/iu, "")
    .replace(/^#/u, "")
    .trim();
  const colonIdx = cleaned.indexOf(":");
  if (colonIdx === -1) {
    return isSafeExternalToken(cleaned) ? cleaned : "";
  }
  const scope = cleaned.slice(0, colonIdx).trim();
  const channel = cleaned.slice(colonIdx + 1).trim();
  if (
    channel.includes(":") ||
    !isSafeExternalToken(scope) ||
    !isSafeExternalToken(channel)
  ) {
    return "";
  }
  return `${scope}:${channel}`;
}

const LINEAR_URL_RE =
  /^https?:\/\/(?:www\.)?linear\.app\/[^/\s]+\/issue\/([A-Za-z][A-Za-z0-9]{0,15}-[1-9]\d*)(?:\/.*)?(?:\?.*)?(?:#.*)?$/iu;

/**
 * Normalizes and validates an external delivery target (`results_to_target`)
 * for `external_channel` or `linear_issue`. Returns `{ canonical, display }`
 * when valid, or `null` when invalid or secret-shaped.
 */
export function normalizeExternalResultsTarget(
  mode: string,
  raw: string,
): { canonical: string; display: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (mode === "linear_issue") {
    const urlMatch = LINEAR_URL_RE.exec(trimmed);
    const candidate = urlMatch ? urlMatch[1]! : trimmed;
    const safe = sanitizeExternalTargetDisplay(candidate, "linear_issue");
    if (!safe) return null;
    return { canonical: `linear:${safe}`, display: safe };
  }
  if (mode === "external_channel") {
    const safe = sanitizeExternalTargetDisplay(trimmed, "external_channel");
    if (!safe) return null;
    return { canonical: `channel:${safe}`, display: safe };
  }
  return null;
}
