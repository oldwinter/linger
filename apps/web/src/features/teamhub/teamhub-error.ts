import { translate } from "@/i18n/language";

import { teamHubErrorMessages } from "./teamhub-error.messages";
import { teamHubErrorText } from "./teamhub-error-text";
import type { TeamHubErrorResponse } from "./teamhub-types";

export class TeamHubError extends Error {
  readonly code: string;
  readonly details?: TeamHubErrorResponse["error"]["details"];
  readonly driftedKeys?: readonly string[];
  readonly requestId?: string;
  readonly retryAfterSeconds?: number;
  readonly retryable: boolean;
  /** TeamHub's own English message, for diagnostics; `message` is worded. */
  readonly serverMessage?: string;
  readonly status: number;

  constructor(input: {
    code: string;
    details?: TeamHubErrorResponse["error"]["details"];
    driftedKeys?: readonly string[];
    message: string;
    requestId?: string;
    retryAfterSeconds?: number;
    retryable?: boolean;
    serverMessage?: string;
    status: number;
  }) {
    super(input.message);
    this.name = "TeamHubError";
    this.code = input.code;
    this.serverMessage = input.serverMessage;
    this.details = input.details;
    this.driftedKeys = input.driftedKeys;
    this.requestId = input.requestId;
    this.retryAfterSeconds = input.retryAfterSeconds;
    this.retryable = input.retryable ?? false;
    this.status = input.status;
  }
}

/** A request that never got a response; it reads as a connection problem. */
export class TeamHubTransportError extends Error {
  constructor(message: string = translate(teamHubErrorMessages.unreachable)) {
    super(message);
    this.name = "TeamHubTransportError";
  }
}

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

export async function readTeamHubError(response: Response) {
  let raw: unknown;

  try {
    raw = await response.clone().json();
  } catch {
    raw = undefined;
  }

  const body =
    raw && typeof raw === "object" ? (raw as TeamHubErrorResponse) : undefined;
  const blockedPayload =
    response.status === 422 &&
    raw &&
    typeof raw === "object" &&
    "blocked" in raw &&
    (raw as { blocked?: unknown }).blocked === true
      ? (raw as {
          blocked: true;
          code?: string;
          message?: string;
        })
      : undefined;

  const rawCode = body?.error?.code;
  const code =
    (typeof rawCode === "string" && rawCode.trim() ? rawCode : undefined) ??
    (typeof blockedPayload?.code === "string" && blockedPayload.code.trim()
      ? blockedPayload.code
      : undefined) ??
    `HTTP_${response.status}`;
  const rawServerMessage = body?.error?.message;
  const serverMessage =
    typeof rawServerMessage === "string"
      ? rawServerMessage
      : typeof blockedPayload?.message === "string"
        ? blockedPayload.message
        : undefined;
  const details =
    body?.error?.details !== undefined
      ? normalizeTeamHubErrorDetails(body.error.details)
      : (blockedPayload as unknown as TeamHubErrorResponse["error"]["details"]);
  const rawDriftedKeys = (body?.error as { drifted_keys?: unknown } | undefined)
    ?.drifted_keys;
  const driftedKeys = Array.isArray(rawDriftedKeys)
    ? rawDriftedKeys.filter((item): item is string => typeof item === "string")
    : undefined;
  const requestId =
    typeof body?.error?.request_id === "string"
      ? body.error.request_id
      : undefined;
  const retryable =
    typeof body?.error?.retryable === "boolean"
      ? body.error.retryable
      : undefined;
  return new TeamHubError({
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
  });
}

function parseRetryAfterSeconds(value: string | null) {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}
