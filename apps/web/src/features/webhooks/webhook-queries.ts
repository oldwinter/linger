import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import type { Message } from "@/i18n/messages";

import { webhooksMessages as m } from "./webhooks.messages";

export type WebhookAdapter = components["schemas"]["WebhookAdapter"];
export type WebhookDelivery = components["schemas"]["WebhookDelivery"];
export type WebhookDeliveryStatus =
  components["schemas"]["WebhookDeliveryStatus"];
export type WebhookEndpoint = components["schemas"]["WebhookEndpoint"];
export type WebhookEndpointWithSecret =
  components["schemas"]["WebhookEndpointWithSecret"];
export type WebhookFilters = components["schemas"]["WebhookFilters"];
export type WebhookFilterPatch = components["schemas"]["WebhookFilterPatch"];
export type WebhookWhereOp = components["schemas"]["WebhookWhereOp"];
export type WebhookWhereRule = components["schemas"]["WebhookWhereRule"];
export type WebhookCreateRequest =
  components["schemas"]["WebhookCreateRequest"];
export type WebhookUpdateRequest =
  components["schemas"]["WebhookUpdateRequest"];

export const WEBHOOK_ADAPTERS: readonly WebhookAdapter[] = [
  "github",
  "linear",
  "sentry",
  "pagerduty",
  "stripe",
  "standard",
];

export const WEBHOOK_WHERE_OPS: readonly WebhookWhereOp[] = [
  "eq",
  "neq",
  "in",
  "contains",
  "exists",
  "not_exists",
];

export const WEBHOOK_ADAPTER_LABELS: Record<WebhookAdapter, Message> = {
  github: m.adapterGitHub,
  linear: m.adapterLinear,
  pagerduty: m.adapterPagerDuty,
  sentry: m.adapterSentry,
  standard: m.adapterStandard,
  stripe: m.adapterStripe,
};

export const WEBHOOK_ADAPTER_SIGNATURE_HINTS: Record<WebhookAdapter, Message> =
  {
    github: m.signatureHintGitHub,
    linear: m.signatureHintLinear,
    pagerduty: m.signatureHintPagerDuty,
    sentry: m.signatureHintSentry,
    standard: m.signatureHintStandard,
    stripe: m.signatureHintStripe,
  };

export const WEBHOOK_WHERE_OP_LABELS: Record<WebhookWhereOp, Message> = {
  contains: m.filterOpContains,
  eq: m.filterOpEq,
  exists: m.filterOpExists,
  in: m.filterOpIn,
  neq: m.filterOpNeq,
  not_exists: m.filterOpNotExists,
};

export const DEFAULT_RATE_LIMIT_PER_HOUR = 200;
export const MIN_RATE_LIMIT_PER_HOUR = 1;
export const MAX_RATE_LIMIT_PER_HOUR = 10_000;

const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const MAX_PATH_DEPTH = 8;
const MAX_PATH_LENGTH = 128;
export const MAX_WHERE_RULES = 32;
export const MAX_PICK_PATHS = 64;
export const MAX_WHERE_VALUES_LEN = 64;
const MAX_WHERE_VALUE_RUNES = 512;

export function webhooksQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "webhooks"] as const;
}

export function webhookDeliveriesQueryKey(tenantId: string, hookId: string) {
  return ["teamhub", tenantId, "webhooks", hookId, "deliveries"] as const;
}

export function webhooksListQueryOptions(api: TeamHubApi, tenantId: string) {
  return queryOptions({
    enabled: tenantId.length > 0,
    queryFn: () =>
      teamHubData(
        api.GET("/v0/tenants/{tenantId}/webhooks", {
          params: { path: { tenantId }, query: { limit: 100 } },
        }),
      ),
    queryKey: webhooksQueryKey(tenantId),
    retry: false,
  });
}

export function webhookDeliveriesQueryOptions(
  api: TeamHubApi,
  tenantId: string,
  hookId: string,
) {
  return queryOptions({
    enabled: tenantId.length > 0 && hookId.length > 0,
    queryFn: () =>
      teamHubData(
        api.GET("/v0/tenants/{tenantId}/webhooks/{hookId}/deliveries", {
          params: { path: { hookId, tenantId }, query: { limit: 50 } },
        }),
      ),
    queryKey: webhookDeliveriesQueryKey(tenantId, hookId),
    retry: false,
  });
}

/**
 * Resolves a full inbound callback URL from the endpoint's relative
 * `ingest_path` (e.g. `/hooks/v1/wh_...`).
 */
export function buildWebhookCallbackUrl(
  ingestPath: string | null | undefined,
  configuredBaseUrl?: string,
): string {
  if (typeof ingestPath !== "string" || ingestPath.trim().length === 0) {
    return "";
  }
  const normalizedPath = ingestPath.startsWith("/")
    ? ingestPath
    : `/${ingestPath}`;
  return new URL(
    normalizedPath,
    resolveTeamHubBaseUrl(configuredBaseUrl),
  ).toString();
}

export function isValidFilterPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return false;
  const segments = trimmed.split(".");
  if (segments.length === 0 || segments.length > MAX_PATH_DEPTH) return false;
  return segments.every((segment) => PATH_SEGMENT_PATTERN.test(segment));
}

/**
 * Validates and canonicalizes a `where` rule path matching TeamHub's
 * `NormalizeFilterConfig`: `headers.*` paths must have exactly one header
 * segment and are lowercased.
 */
export function normalizeWebhookWherePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!isValidFilterPath(trimmed)) return null;
  if (isHeaderFilterPath(trimmed)) {
    const headerName = trimmed.toLowerCase().slice("headers.".length);
    if (!headerName || headerName.includes(".")) return null;
    return `headers.${headerName}`;
  }
  return trimmed;
}

export interface WhereRuleDraft {
  readonly id: string;
  readonly path: string;
  readonly op: WebhookWhereOp;
  readonly valueText: string;
}

function scalarToDisplayString(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  return JSON.stringify(value);
}

export function formatRuleValueForDraft(rule: WebhookWhereRule): string {
  if (rule.op === "exists" || rule.op === "not_exists") return "";
  if (rule.op === "in") {
    return (Array.isArray(rule.values) ? rule.values : [])
      .map(scalarToDisplayString)
      .join(", ");
  }
  return scalarToDisplayString(rule.value);
}

export function isHeaderFilterPath(path: string): boolean {
  return path.trim().toLowerCase().startsWith("headers.");
}

export function parseScalarInput(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

/**
 * Parses a filter rule scalar value according to its path. HTTP `headers.*`
 * values are always strings on TeamHub and must never be coerced to numbers or
 * booleans.
 */
export function parseFilterScalarForPath(
  path: string,
  raw: string,
): string | number | boolean {
  const trimmed = raw.trim();
  if (isHeaderFilterPath(path)) {
    return trimmed;
  }
  return parseScalarInput(trimmed);
}

function isValidWhereString(value: string): boolean {
  if (value.includes("\0")) return false;
  let runes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const low = value.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
    runes += 1;
    if (runes > MAX_WHERE_VALUE_RUNES) return false;
  }
  return true;
}

/** Validates and canonicalizes a `where` operator matching TeamHub's `normalizeWhereOp`. */
export function normalizeWebhookWhereOp(raw: unknown): WebhookWhereOp | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "eq":
    case "=":
      return "eq";
    case "neq":
    case "!=":
      return "neq";
    case "in":
      return "in";
    case "contains":
      return "contains";
    case "exists":
      return "exists";
    case "not_exists":
    case "!exists":
      return "not_exists";
    default:
      return null;
  }
}

/** Validates a webhook `where` scalar matching TeamHub's `validWhereScalar`. */
export function isValidWhereScalar(
  value: unknown,
): value is string | number | boolean {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return isValidWhereString(value);
  return false;
}

function hasNoWhereValues(values: unknown): boolean {
  return (
    values === undefined ||
    values === null ||
    (Array.isArray(values) && values.length === 0)
  );
}

function isValidWebhookWhereRule(rule: unknown): rule is WebhookWhereRule {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return false;
  const record = rule as {
    readonly op?: unknown;
    readonly path?: unknown;
    readonly value?: unknown;
    readonly values?: unknown;
  };
  if (typeof record.path !== "string") return false;
  if (
    record.path.trim().length > 0 &&
    normalizeWebhookWherePath(record.path) === null
  ) {
    return false;
  }
  const op = normalizeWebhookWhereOp(record.op);
  if (!op) return false;
  if (op === "exists" || op === "not_exists") {
    return (
      (record.value === undefined || record.value === null) &&
      hasNoWhereValues(record.values)
    );
  }
  if (op === "in") {
    return (
      (record.value === undefined || record.value === null) &&
      Array.isArray(record.values) &&
      record.values.length > 0 &&
      record.values.length <= MAX_WHERE_VALUES_LEN &&
      record.values.every(isValidWhereScalar)
    );
  }
  return isValidWhereScalar(record.value) && hasNoWhereValues(record.values);
}

/** Drops null, unknown-operator, or server-invalid where-filter entries. */
export function normalizeWebhookWhereRules(rules: unknown): WebhookWhereRule[] {
  if (!Array.isArray(rules)) return [];
  const normalized: WebhookWhereRule[] = [];
  for (const rule of rules) {
    if (!isValidWebhookWhereRule(rule)) continue;
    const op = normalizeWebhookWhereOp(rule.op);
    if (!op) continue;
    const canonicalPath =
      rule.path.trim().length > 0
        ? normalizeWebhookWherePath(rule.path)
        : rule.path;
    if (canonicalPath === null) continue;
    normalized.push(
      canonicalizeWhereRule({ ...rule, op, path: canonicalPath }),
    );
  }
  return normalized;
}

/** Drops invalid-path entries as well and returns canonical rules for Edit/PATCH. */
export function normalizeEditableWebhookWhereRules(
  rules: unknown,
): WebhookWhereRule[] {
  if (!Array.isArray(rules)) return [];
  const normalized: WebhookWhereRule[] = [];
  for (const rule of rules) {
    if (!isValidWebhookWhereRule(rule)) continue;
    const op = normalizeWebhookWhereOp(rule.op);
    if (!op) continue;
    const canonicalPath = normalizeWebhookWherePath(rule.path);
    if (!canonicalPath) continue;
    normalized.push(
      canonicalizeWhereRule({ ...rule, op, path: canonicalPath }),
    );
  }
  return normalized;
}

/** Drops null or non-string pick-field entries from untrusted payloads. */
export function normalizeWebhookPickFields(pick: unknown): string[] {
  if (!Array.isArray(pick)) return [];
  return pick.filter((entry): entry is string => typeof entry === "string");
}

function canonicalizeWhereRule(rule: WebhookWhereRule): WebhookWhereRule {
  const op = normalizeWebhookWhereOp(rule.op) ?? rule.op;
  const path =
    typeof rule.path === "string"
      ? rule.path.trim().length > 0
        ? (normalizeWebhookWherePath(rule.path) ?? rule.path.trim())
        : rule.path
      : "";
  if (op === "exists" || op === "not_exists") {
    return { op, path };
  }
  if (op === "in") {
    return {
      op,
      path,
      values: Array.isArray(rule.values) ? [...rule.values] : [],
    };
  }
  return {
    op,
    path,
    value: rule.value,
  };
}

function trimmedWebhookPickFields(pick: unknown): string[] {
  if (!Array.isArray(pick)) return [];
  const fields: string[] = [];
  for (const entry of pick) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length > 0) fields.push(trimmed);
  }
  return fields;
}

/**
 * Builds a minimal partial `filter_patch` comparing the previous endpoint
 * filters with the edited filters. Only changed fields are included; cleared
 * fields are explicitly set to `null`. Returns `undefined` when unchanged.
 */
export function buildWebhookFilterPatch(
  previous: WebhookFilters | null | undefined,
  next: WebhookFilters,
): WebhookFilterPatch | undefined {
  const prev =
    previous && typeof previous === "object" && !Array.isArray(previous)
      ? previous
      : undefined;
  const prevWhere = normalizeEditableWebhookWhereRules(prev?.where);
  const nextWhere = normalizeEditableWebhookWhereRules(next.where);
  const prevPick = trimmedWebhookPickFields(prev?.pick);
  const nextPick = trimmedWebhookPickFields(next.pick);
  const prevSubject =
    typeof prev?.subject_from === "string" ? prev.subject_from.trim() : "";
  const nextSubject =
    typeof next.subject_from === "string" ? next.subject_from.trim() : "";
  const prevContains =
    typeof prev?.contains === "string" ? prev.contains.trim() : "";
  const nextContains =
    typeof next.contains === "string" ? next.contains.trim() : "";

  const patch: WebhookFilterPatch = {};
  if (JSON.stringify(prevWhere) !== JSON.stringify(nextWhere)) {
    patch.where = nextWhere.length > 0 ? nextWhere : null;
  }
  if (JSON.stringify(prevPick) !== JSON.stringify(nextPick)) {
    patch.pick = nextPick.length > 0 ? nextPick : null;
  }
  if (prevSubject !== nextSubject) {
    patch.subject_from = nextSubject || null;
  }
  if (prevContains !== nextContains) {
    patch.contains = nextContains || null;
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

export function whereRulesToDrafts(
  rules: readonly WebhookWhereRule[] | undefined,
): WhereRuleDraft[] {
  return normalizeEditableWebhookWhereRules(rules).map((rule, index) => ({
    id: `rule-${index}-${rule.path}`,
    op: rule.op,
    path: rule.path,
    valueText: formatRuleValueForDraft(rule),
  }));
}

/**
 * Formats a `where` filter rule for summary cards without exposing raw match
 * values (which may hold token-like secrets or private header values).
 */
export function formatRedactedWhereRuleSummary(rule: WebhookWhereRule): string {
  if (!rule || typeof rule !== "object") return "";
  const path = typeof rule.path === "string" ? rule.path : "";
  if (rule.op === "exists") return `${path} exists`;
  if (rule.op === "not_exists") return `${path} !exists`;
  if (rule.op === "in") {
    const count = Array.isArray(rule.values) ? rule.values.length : 0;
    return `${path} in (${count})`;
  }
  const rawOp: unknown = rule.op;
  const opToken =
    rawOp === "eq"
      ? "="
      : rawOp === "neq"
        ? "!="
        : rawOp === "contains"
          ? "contains"
          : typeof rawOp === "string" && rawOp.trim().length > 0
            ? rawOp.trim()
            : "?";
  return `${path} ${opToken} •••`;
}

export function deliveryStatusPresentation(status: WebhookDeliveryStatus): {
  label: Message;
  rawLabel?: string;
  tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  switch (status) {
    case "routed_subscription":
      return { label: m.deliveryStatusRoutedSubscription, tone: "success" };
    case "routed_proactive":
      return { label: m.deliveryStatusRoutedProactive, tone: "success" };
    case "routed_room":
      return { label: m.deliveryStatusRoutedRoom, tone: "success" };
    case "routed_once_wait":
      return { label: m.deliveryStatusRoutedOnceWait, tone: "success" };
    case "routed_event_listener":
      return { label: m.deliveryStatusRoutedEventListener, tone: "success" };
    case "accepted":
      return { label: m.deliveryStatusAccepted, tone: "info" };
    case "filtered_out":
      return { label: m.deliveryStatusFilteredOut, tone: "neutral" };
    case "rate_limited":
      return { label: m.deliveryStatusRateLimited, tone: "warning" };
    case "disabled":
      return { label: m.deliveryStatusDisabled, tone: "warning" };
    case "signature_failed":
      return { label: m.deliveryStatusSignatureFailed, tone: "danger" };
    case "payload_invalid":
      return { label: m.deliveryStatusPayloadInvalid, tone: "danger" };
    case "delivery_failed":
      return { label: m.deliveryStatusDeliveryFailed, tone: "danger" };
    default: {
      const rawValue: unknown = status;
      const raw = typeof rawValue === "string" ? rawValue.trim() : "";
      return {
        label: m.deliveryStatusUnknown,
        ...(raw ? { rawLabel: raw } : {}),
        tone: "neutral",
      };
    }
  }
}

export function deliveryErrorHint(errorCode?: string): Message | null {
  switch (errorCode) {
    case "signature_invalid":
      return m.deliveryErrorSignatureInvalid;
    case "timestamp_replay":
      return m.deliveryErrorTimestampReplay;
    case "rate_limit_exceeded":
      return m.deliveryErrorRateLimitExceeded;
    case "webhook_disabled":
      return m.deliveryErrorWebhookDisabled;
    case "invalid_json_object":
    case "event_build_failed":
      return m.deliveryErrorInvalidJson;
    case "room_delivery_failed":
      return m.deliveryErrorRoomDeliveryFailed;
    case "routing_error":
    case "proactive_enqueue_failed":
      return m.deliveryErrorRoutingError;
    default:
      return null;
  }
}
