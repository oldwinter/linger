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

const REDACTED_SENTINEL_RE = /\[redacted(?:-path)?\]/iu;

export function containsRedactedSentinel(value: unknown): boolean {
  if (typeof value === "string") {
    return REDACTED_SENTINEL_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some(containsRedactedSentinel);
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => REDACTED_SENTINEL_RE.test(k) || containsRedactedSentinel(v),
    );
  }
  return false;
}

/**
 * Returns true if any rule contains a TeamHub redaction placeholder
 * (`[REDACTED]` or `[redacted-path]`, case-insensitive, standalone or embedded)
 * in any known or extra field, indicating the viewer must not overwrite those
 * rules.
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

const MAX_EVENT_RULE_SCOPE_RUNES = 200;
const GITHUB_REPO_SEGMENT_RE = /^[a-z0-9](?:[a-z0-9._-]{0,99})$/iu;

/**
 * Reports whether `raw` matches TeamHub's stored event-rule GitHub `owner/repo`
 * filter contract (`reminder/event_rules.go:normalizeRuleScopeList`), which
 * accepts nonempty two-part repository scopes including dot-prefixed repos like
 * `org/.github`.
 */
export function isValidGitHubFilterRepoScope(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase();
  if (
    !cleaned ||
    [...cleaned].length > MAX_EVENT_RULE_SCOPE_RUNES ||
    /[\s\p{Cc}]/u.test(cleaned)
  ) {
    return false;
  }
  const parts = cleaned.split("/");
  return parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0;
}

/**
 * Reports whether `raw` matches TeamHub's stricter GitHub `owner/repo` grammar
 * eligible for OAuth automatic webhook provisioning
 * (`webhook/oauth_provision.go:splitGitHubRepoScope`).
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
  return !containsSensitiveRuleValue(cleaned);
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
  } else if (Array.isArray(next.from)) {
    const allowMe = nextSource === "github" && resolvedEvent === "pr_opened";
    const filtered = next.from.filter(
      (entry) =>
        typeof entry === "string" && (allowMe || entry.toLowerCase() !== "me"),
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
  if (!Array.isArray(rules)) return [];
  return rules.flatMap((rule) => {
    if (
      !rule ||
      typeof rule !== "object" ||
      typeof rule.source !== "string" ||
      typeof rule.event !== "string"
    )
      return [];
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
          typeof entry !== "string" || !isValidGitHubFilterRepoScope(entry),
      )
    ) {
      return t(pm.eventListenerValidationInvalid);
    }
  }
  return null;
}

const SHARED_SENSITIVE_VALUE_PATTERNS = [
  /\/(?:hooks\/v1|webhooks|ingest)\/[^\s"'`<>)}\]]+/.source,
  /hooks\.slack\.com\/[^\s"'`<>)}\]]+/.source,
  /\bwh_[A-Za-z0-9_-]{8,}\b/.source,
  /whsec_/.source,
  /github_pat_/.source,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}/.source,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}/.source,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/.source,
  /\bxox[abprsec]-[A-Za-z0-9-]{8,}\b/.source,
  /\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\b/.source,
  /\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\b/.source,
  /\bAIza[0-9A-Za-z_-]{20,}\b/.source,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b/.source,
  /\blin_api_[A-Za-z0-9_-]{8,}/.source,
  /\bAKIA[A-Z0-9_-]{8,}/.source,
  /\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/.source,
  /\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/.source,
  /-----begin [a-z0-9 -]*private key|-----end [a-z0-9 -]*private key/.source,
] as const;

// Shared secret guard for OAuth provisioning eligibility, rule-chip display,
// and provisioning hints. Includes hyphenated `Bearer-` forms rejected by
// TeamHub's `apps/teamhub/internal/webhook/filter.go:containsSecretMaterial`.
export const SENSITIVE_RULE_VALUE_RE = new RegExp(
  [
    ...SHARED_SENSITIVE_VALUE_PATTERNS,
    /\bbearer-[A-Za-z0-9._~+/=-]+/.source,
  ].join("|"),
  "iu",
);

// External-delivery-only secret guard where Bearer requires whitespace so
// valid hyphenated identifiers (`channel:team:bearer-updates`,
// `linear:BEARER-123456789`) pass validation without relaxing rule/OAuth guards.
const EXTERNAL_DELIVERY_SENSITIVE_VALUE_RE = new RegExp(
  SHARED_SENSITIVE_VALUE_PATTERNS.join("|"),
  "iu",
);

// Dedicated webhook display-name guard mirroring TeamHub
// apps/teamhub/internal/webhook/filter.go:32-42, 658-679 family-specific
// delimiters (including non-alphanumeric separators such as `_` for GitHub
// and AWS token families) plus client-side token families.
const WEBHOOK_NAME_SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\/(?:hooks\/v1|webhooks|ingest)\/[^\s"'`<>)}\]]+/iu,
  /hooks\.slack\.com\/[^\s"'`<>)}\]]+/iu,
  /whsec_/iu,
  /github_pat_/iu,
  /\bwh_[A-Za-z0-9_-]{8,}\b/iu,
  /(?:^|[^a-z0-9])wh_[0-9a-f]{16,32}(?:$|[^a-z0-9])/iu,
  /(?:^|[^a-z0-9_])bearer[ \t]+[a-z0-9._~+/=-]{8,}/iu,
  /(?:^|[^a-z0-9_])bearer-[a-z0-9._~+/=-]+/iu,
  /(?:^|[^a-z0-9])akia[a-z0-9_-]{8,}/iu,
  /(?:^|[^A-Za-z0-9])(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}(?:$|[^A-Za-z0-9])/u,
  /(?:^|[^a-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,}/iu,
  /(?:^|[^a-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}/iu,
  /(?:^|[^a-z0-9_])(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}/iu,
  /\bxox[abprsec]-[a-z0-9-]{8,}\b/iu,
  /\bxapp-[0-9]+-[a-z0-9-]{10,}\b/iu,
  /\bth_(?:agent|run|sess|usr|api|pat)_[a-z0-9._-]{12,}\b/iu,
  /\bAIza[0-9A-Za-z_-]{20,}\b/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b/u,
  /\blin_api_[A-Za-z0-9_-]{8,}/iu,
  /-----begin [a-z0-9 -]*private key|-----end [a-z0-9 -]*private key/iu,
];

const BASIC_AUTH_INLINE_RE =
  /(?:^|[^a-z0-9_])basic[ \t]+([A-Za-z0-9+/]{4,}={0,2})(?=$|[^A-Za-z0-9+/=])/giu;

function isEncodedBasicCredential(token: string): boolean {
  if (typeof atob !== "function") return false;
  try {
    const padded =
      token.length % 4 === 0
        ? token
        : token + "=".repeat((4 - (token.length % 4)) % 4);
    const decoded = atob(padded);
    if (decoded.length < 3 || !decoded.includes(":")) return false;
    for (let i = 0; i < decoded.length; i += 1) {
      const code = decoded.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isLikelyOpaqueBasicToken(token: string): boolean {
  if (token.length < 8) return false;
  if (/[+/=]/u.test(token)) return true;
  const hasLower = /[a-z]/u.test(token);
  const hasUpper = /[A-Z]/u.test(token);
  const hasDigit = /[0-9]/u.test(token);
  return (hasDigit && (hasLower || hasUpper)) || (hasLower && hasUpper);
}

export function redactProvisioningSecrets(value: string): string {
  return value
    .replace(new RegExp(SENSITIVE_RULE_VALUE_RE.source, "giu"), "[redacted]")
    .replace(BASIC_AUTH_INLINE_RE, (match: string, token: string) =>
      isEncodedBasicCredential(token) ||
      (token.length >= 16 && isLikelyOpaqueBasicToken(token))
        ? match.replace(/basic[ \t]+.+$/iu, "[redacted]")
        : match,
    );
}

function containsBasicAuthSecret(trimmed: string): boolean {
  const lowerTrimmed = trimmed.toLowerCase();
  BASIC_AUTH_INLINE_RE.lastIndex = 0;
  let match = BASIC_AUTH_INLINE_RE.exec(trimmed);
  while (match !== null) {
    const token = match[1] ?? "";
    if (isEncodedBasicCredential(token)) return true;
    const opaque = isLikelyOpaqueBasicToken(token);
    if (token.length >= 16 && opaque) return true;
    if (
      lowerTrimmed.startsWith("basic ") &&
      trimmed.slice(6).trim() === token &&
      opaque
    ) {
      return true;
    }
    match = BASIC_AUTH_INLINE_RE.exec(trimmed);
  }
  return false;
}

export function containsSensitiveRuleValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return (
    SENSITIVE_RULE_VALUE_RE.test(trimmed) || containsBasicAuthSecret(trimmed)
  );
}

const MAX_EXTERNAL_TARGET_RUNES = 256;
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
const WEBHOOK_NAME_SECRET_PREFIX_RE =
  /^(?:xox[abprsec]-|xapp-|th_(?:agent|run|sess|usr|api|pat)_|(?:sk|rk)_[a-z0-9]+_|gh[pousr]_|github_pat_|lin_api_|whsec_|hooks\.slack\.com|bearer[ \t]|bearer-|bearer_)/iu;

function runeLength(value: string): number {
  return [...value].length;
}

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
    REDACTED_SENTINEL_RE.test(trimmed) ||
    WEBHOOK_NAME_SENSITIVE_PATTERNS.some((pattern) => pattern.test(trimmed)) ||
    WEBHOOK_NAME_SECRET_PREFIX_RE.test(trimmed) ||
    containsBasicAuthSecret(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function containsExternalDeliverySecret(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return (
    EXTERNAL_DELIVERY_SENSITIVE_VALUE_RE.test(trimmed) ||
    containsBasicAuthSecret(trimmed)
  );
}

function isSafeExternalToken(token: string): boolean {
  return (
    EXTERNAL_TARGET_TOKEN_RE.test(token) &&
    !EXTERNAL_SECRET_PREFIX_RE.test(token) &&
    !containsExternalDeliverySecret(token)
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
  if (
    !cleaned ||
    runeLength(cleaned) > MAX_EXTERNAL_TARGET_RUNES ||
    /[\s\r\n\0\p{Cc}/\\]/u.test(cleaned)
  ) {
    return "";
  }
  if (mode === "linear_issue") {
    cleaned = cleaned.replace(/^linear:/iu, "");
    const colonIdx = cleaned.indexOf(":");
    let display: string;
    if (colonIdx === -1) {
      if (!LINEAR_ISSUE_KEY_RE.test(cleaned)) return "";
      display = cleaned.toUpperCase();
    } else {
      const scope = cleaned.slice(0, colonIdx);
      const issueKey = cleaned.slice(colonIdx + 1);
      if (
        issueKey.includes(":") ||
        !isSafeExternalToken(scope) ||
        !LINEAR_ISSUE_KEY_RE.test(issueKey)
      ) {
        return "";
      }
      display = `${scope}:${issueKey.toUpperCase()}`;
    }
    return runeLength(`linear:${display}`) <= MAX_EXTERNAL_TARGET_RUNES
      ? display
      : "";
  }
  cleaned = cleaned.replace(/^channel:/iu, "").replace(/^#/u, "");
  if (!cleaned) return "";
  const colonIdx = cleaned.indexOf(":");
  let display: string;
  if (colonIdx === -1) {
    if (!isSafeExternalToken(cleaned)) return "";
    display = cleaned;
  } else {
    const scope = cleaned.slice(0, colonIdx);
    const channel = cleaned.slice(colonIdx + 1).replace(/^#/u, "");
    if (
      channel.includes(":") ||
      !isSafeExternalToken(scope) ||
      !isSafeExternalToken(channel)
    ) {
      return "";
    }
    display = `${scope}:${channel}`;
  }
  return runeLength(`channel:${display}`) <= MAX_EXTERNAL_TARGET_RUNES
    ? display
    : "";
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
  if (
    !trimmed ||
    runeLength(trimmed) > MAX_EXTERNAL_TARGET_RUNES ||
    /[\s\r\n\0\p{Cc}]/u.test(trimmed)
  ) {
    return null;
  }
  if (mode === "linear_issue") {
    const withoutPrefix = trimmed.replace(/^linear:/iu, "");
    const urlMatch = LINEAR_URL_RE.exec(withoutPrefix);
    // Strip the optional `linear:` provider prefix strictly once: URLs pass
    // the extracted issue key, while non-URL inputs pass the original trimmed
    // string so a scope literally named `linear` (`linear:linear:ENG-123`) is
    // preserved verbatim.
    const candidate = urlMatch ? urlMatch[1]! : trimmed;
    const safe = sanitizeExternalTargetDisplay(candidate, "linear_issue");
    if (!safe) return null;
    const canonical = `linear:${safe}`;
    if (runeLength(canonical) > MAX_EXTERNAL_TARGET_RUNES) return null;
    return { canonical, display: safe };
  }
  if (mode === "external_channel") {
    const safe = sanitizeExternalTargetDisplay(trimmed, "external_channel");
    if (!safe) return null;
    const canonical = `channel:${safe}`;
    if (runeLength(canonical) > MAX_EXTERNAL_TARGET_RUNES) return null;
    return { canonical, display: safe };
  }
  return null;
}
