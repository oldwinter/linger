import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { TeamHubTransportError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import { translate, type Translate } from "@/i18n/language";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import { webhooksMessages as m } from "./webhooks.messages";

type WebhookDelivery = components["schemas"]["WebhookDelivery"];
type WebhookEndpoint = components["schemas"]["WebhookEndpoint"];
type WebhookEndpointWithSecret =
  components["schemas"]["WebhookEndpointWithSecret"];

export const WEBHOOK_INVALID_RESPONSE_CODE = "WEBHOOK_INVALID_RESPONSE";

const WEBHOOK_INGEST_PATH_SENTINEL_ORIGIN = "https://webhook.invalid";
const EXPLICIT_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const WHITESPACE_RE = /\s/u;

function hasUnsafeIngestPathChar(value: string): boolean {
  if (value.includes("\\") || WHITESPACE_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that a webhook `ingest_path` is a safe same-origin relative path
 * that cannot throw in `new URL(...)` or resolve to a foreign origin.
 */
export function isSafeRelativeWebhookIngestPath(
  value: unknown,
): value is string {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (hasUnsafeIngestPathChar(value)) {
    return false;
  }
  if (value.startsWith("//") || EXPLICIT_URL_SCHEME_RE.test(value)) {
    return false;
  }
  const normalized = value.startsWith("/") ? value : `/${value}`;
  if (normalized.startsWith("//")) {
    return false;
  }
  try {
    const parsed = new URL(normalized, WEBHOOK_INGEST_PATH_SENTINEL_ORIGIN);
    return (
      parsed.origin === WEBHOOK_INGEST_PATH_SENTINEL_ORIGIN &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname.startsWith("/") &&
      !parsed.pathname.startsWith("//")
    );
  } catch {
    return false;
  }
}

export function isWebhookRecord(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function invalidWebhookResponseError(): Error {
  return Object.assign(new Error(translate(m.actionFailed)), {
    code: WEBHOOK_INVALID_RESPONSE_CODE,
  });
}

/** Validates that a webhook endpoint record has a non-empty string id and safe fields. */
export function isValidWebhookEndpoint(
  value: unknown,
  expectedId?: string,
): value is WebhookEndpoint {
  if (!isWebhookRecord(value)) return false;
  if (typeof value.id !== "string" || value.id.trim().length === 0) {
    return false;
  }
  if (
    expectedId !== undefined &&
    expectedId.trim().length > 0 &&
    value.id !== expectedId
  ) {
    return false;
  }
  if (
    value.ingest_path !== undefined &&
    !isSafeRelativeWebhookIngestPath(value.ingest_path)
  ) {
    return false;
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    return false;
  }
  if (value.adapter !== undefined && typeof value.adapter !== "string") {
    return false;
  }
  if (
    value.name !== undefined &&
    value.name !== null &&
    typeof value.name !== "string"
  ) {
    return false;
  }
  return true;
}

/** Validates a create/rotate response carrying both a valid endpoint and a signing secret. */
export function isValidWebhookEndpointWithSecret(
  value: unknown,
  expectedId?: string,
): value is WebhookEndpointWithSecret {
  return (
    isWebhookRecord(value) &&
    isValidWebhookEndpoint(value.endpoint, expectedId) &&
    isSafeRelativeWebhookIngestPath(value.endpoint.ingest_path) &&
    typeof value.secret === "string" &&
    value.secret.trim().length > 0
  );
}

/** Fail-closed guard for PATCH webhook responses. */
export function requireValidWebhookEndpoint(
  parsed: unknown,
  expectedId?: string,
): WebhookEndpoint {
  if (
    !isValidWebhookEndpoint(parsed, expectedId) ||
    !isSafeRelativeWebhookIngestPath(parsed.ingest_path)
  ) {
    throw invalidWebhookResponseError();
  }
  return parsed;
}

/** Fail-closed guard for create and rotate-secret webhook responses. */
export function requireValidWebhookEndpointWithSecret(
  parsed: unknown,
  expectedId?: string,
): WebhookEndpointWithSecret {
  if (!isValidWebhookEndpointWithSecret(parsed, expectedId)) {
    throw invalidWebhookResponseError();
  }
  return {
    endpoint: parsed.endpoint,
    secret: parsed.secret,
  };
}

/** Validates that a webhook delivery item has a non-empty string id. */
export function isValidWebhookDelivery(
  value: unknown,
): value is WebhookDelivery {
  return (
    isWebhookRecord(value) &&
    typeof value.id === "string" &&
    value.id.trim().length > 0
  );
}

/** Drops malformed/null delivery items and normalizes non-object payload summaries. */
export function normalizeWebhookDeliveries(items: unknown): WebhookDelivery[] {
  if (!Array.isArray(items)) return [];
  const normalized: WebhookDelivery[] = [];
  for (const item of items) {
    if (!isValidWebhookDelivery(item)) continue;
    normalized.push({
      ...item,
      payload_summary: isWebhookRecord(item.payload_summary)
        ? item.payload_summary
        : {},
    });
  }
  return normalized;
}

/** Defensively inserts or replaces an endpoint in the TanStack Query list cache. */
export function upsertCachedWebhookEndpoint(
  current: { items?: unknown } | undefined,
  updated: WebhookEndpoint,
): { items: WebhookEndpoint[] } {
  const existingItems = Array.isArray(current?.items)
    ? current.items.filter((item): item is WebhookEndpoint =>
        isValidWebhookEndpoint(item),
      )
    : [];
  if (!isValidWebhookEndpoint(updated)) {
    return { items: existingItems };
  }
  const exists = existingItems.some((item) => item.id === updated.id);
  return {
    items: exists
      ? existingItems.map((item) => (item.id === updated.id ? updated : item))
      : [updated, ...existingItems],
  };
}

/** Defensively removes a deleted endpoint id from the TanStack Query list cache. */
export function removeCachedWebhookEndpoint(
  current: { items?: unknown } | undefined,
  deletedId: string,
): { items: WebhookEndpoint[] } {
  const existingItems = Array.isArray(current?.items)
    ? current.items.filter((item): item is WebhookEndpoint =>
        isValidWebhookEndpoint(item),
      )
    : [];
  return {
    items: existingItems.filter((item) => item.id !== deletedId),
  };
}

/** Sanitizes webhook request errors so raw JS runtime TypeErrors, IPC, or paths never leak. */
export function formatWebhookError(
  error: unknown,
  t: Translate,
  fallback: string = t(m.actionFailed),
): string {
  if (error instanceof TeamHubTransportError) {
    return t(teamHubErrorMessages.unreachable);
  }
  if (isWebhookRecord(error) && error.code === WEBHOOK_INVALID_RESPONSE_CODE) {
    return fallback;
  }
  if (error instanceof Error) {
    const trimmed = error.message.trim();
    if (trimmed && !hasUnsafeErrorDetail(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}
