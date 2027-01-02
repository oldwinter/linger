import { translate } from "@/i18n/language";

import { teamHubErrorText } from "./teamhub-error-text";
import type { TeamHubErrorResponse } from "./teamhub-types";

type TeamHubErrorDetailItem = NonNullable<
  TeamHubErrorResponse["error"]["details"]
>[number];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function normalizeTeamHubErrorDetails(
  raw: unknown,
): TeamHubErrorResponse["error"]["details"] {
  if (!Array.isArray(raw)) return undefined;
  const normalized: TeamHubErrorDetailItem[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    if (entry.field !== undefined && typeof entry.field !== "string") continue;
    if (entry.reason !== undefined && typeof entry.reason !== "string") {
      continue;
    }
    const field = entry.field;
    const reason = entry.reason;
    const code = typeof entry.code === "string" ? entry.code : undefined;
    const limitBytes =
      typeof entry.limit_bytes === "number" &&
      Number.isFinite(entry.limit_bytes) &&
      entry.limit_bytes >= 0
        ? entry.limit_bytes
        : undefined;
    if (
      field === undefined &&
      reason === undefined &&
      code === undefined &&
      limitBytes === undefined
    ) {
      continue;
    }
    if (reason === undefined && limitBytes === undefined) {
      continue;
    }
    normalized.push({
      ...(code !== undefined ? { code } : {}),
      field: field ?? "",
      ...(limitBytes !== undefined ? { limit_bytes: limitBytes } : {}),
      reason: reason ?? "",
    });
  }
  return normalized;
}

function parseRetryAfterSeconds(value: string | null) {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

export async function parseTeamHubErrorFields(response: Response) {
  let raw: unknown;

  try {
    raw = await response.clone().json();
  } catch {
    raw = undefined;
  }

  const root = isPlainRecord(raw) ? raw : undefined;
  const bodyError = root && isPlainRecord(root.error) ? root.error : undefined;
  const blockedPayload =
    response.status === 422 && root && root.blocked === true
      ? (root as {
          blocked: true;
          code?: string;
          message?: string;
        })
      : undefined;

  const rawCode = bodyError?.code;
  const code =
    (typeof rawCode === "string" && rawCode.trim() ? rawCode : undefined) ??
    (typeof blockedPayload?.code === "string" && blockedPayload.code.trim()
      ? blockedPayload.code
      : undefined) ??
    `HTTP_${response.status}`;
  const rawServerMessage = bodyError?.message;
  const serverMessage =
    typeof rawServerMessage === "string"
      ? rawServerMessage
      : typeof blockedPayload?.message === "string"
        ? blockedPayload.message
        : undefined;
  const normalizedErrorDetails =
    bodyError?.details !== undefined
      ? normalizeTeamHubErrorDetails(bodyError.details)
      : undefined;
  const details =
    (blockedPayload as unknown as TeamHubErrorResponse["error"]["details"]) ??
    normalizedErrorDetails;
  const rawDriftedKeys = bodyError?.drifted_keys;
  const driftedKeys = Array.isArray(rawDriftedKeys)
    ? rawDriftedKeys.filter((item): item is string => typeof item === "string")
    : undefined;
  const requestId =
    typeof bodyError?.request_id === "string"
      ? bodyError.request_id
      : undefined;
  const retryable =
    typeof bodyError?.retryable === "boolean" ? bodyError.retryable : undefined;

  return {
    code,
    details,
    driftedKeys,
    message:
      typeof blockedPayload?.message === "string" && blockedPayload.message
        ? blockedPayload.message
        : teamHubErrorText(
            { code, message: serverMessage, status: response.status },
            translate,
          ),
    requestId,
    retryAfterSeconds: parseRetryAfterSeconds(
      response.headers.get("Retry-After"),
    ),
    retryable,
    serverMessage,
    status: response.status,
  };
}
