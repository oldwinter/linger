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

const asString = (value: unknown) =>
  typeof value === "string" ? value : undefined;

const asNonEmptyString = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : undefined;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function normalizeTeamHubErrorDetails(
  raw: unknown,
): TeamHubErrorResponse["error"]["details"] {
  if (!Array.isArray(raw)) return undefined;
  const normalized: TeamHubErrorDetailItem[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const { code, field, limit_bytes: rawLimit, reason } = entry;
    if (
      (field !== undefined && typeof field !== "string") ||
      (reason !== undefined && typeof reason !== "string")
    ) {
      continue;
    }
    const limitBytes =
      typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 0
        ? rawLimit
        : undefined;
    if (reason === undefined && limitBytes === undefined) continue;
    const item: TeamHubErrorDetailItem = {
      field: field ?? "",
      reason: reason ?? "",
    };
    if (typeof code === "string") item.code = code;
    if (limitBytes !== undefined) item.limit_bytes = limitBytes;
    normalized.push(item);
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

  const root = isPlainRecord(raw) ? raw : undefined;
  const bodyError = root && isPlainRecord(root.error) ? root.error : undefined;
  const blockedPayload =
    response.status === 422 && root?.blocked === true
      ? (root as {
          blocked: true;
          code?: string;
          message?: string;
        })
      : undefined;

  const code =
    asNonEmptyString(bodyError?.code) ??
    asNonEmptyString(blockedPayload?.code) ??
    `HTTP_${response.status}`;
  const serverMessage =
    asString(bodyError?.message) ?? asString(blockedPayload?.message);
  const blockedMessage = asString(blockedPayload?.message);
  const rawDrifted = bodyError?.drifted_keys;

  return new TeamHubError({
    code,
    details:
      (blockedPayload as unknown as TeamHubErrorResponse["error"]["details"]) ??
      normalizeTeamHubErrorDetails(bodyError?.details),
    driftedKeys: Array.isArray(rawDrifted)
      ? rawDrifted.filter((item): item is string => typeof item === "string")
      : undefined,
    message: blockedMessage
      ? blockedMessage
      : teamHubErrorText(
          { code, message: serverMessage, status: response.status },
          translate,
        ),
    requestId: asString(bodyError?.request_id),
    retryAfterSeconds: parseRetryAfterSeconds(
      response.headers.get("Retry-After"),
    ),
    retryable:
      typeof bodyError?.retryable === "boolean"
        ? bodyError.retryable
        : undefined,
    serverMessage,
    status: response.status,
  });
}

function parseRetryAfterSeconds(value: string | null) {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}
