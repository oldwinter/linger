import { displayText } from "./display-text.js";

/**
 * Dedicated CLI exit code for Wave 0+ Tier C operations that were accepted by
 * TeamHub and are waiting on a Sponsor `cli_action_confirmation` card.
 *
 * Output contract:
 * - Payload is emitted ONLY to stdout (`stderr` remains empty).
 * - Status literal is uniquely `"pending_confirmation"`.
 * - Payload conforms to `pendingConfirmationOutputSchema` (strictly aligned
 *   with TeamHub's 7-field `CliPendingConfirmationResponse`).
 */
export const EXIT_CODE_PENDING_CONFIRMATION = 6 as const;

export const PENDING_CONFIRMATION_STATUS = "pending_confirmation" as const;

/**
 * Authoritative syntax for confirmation request IDs accepted by
 * `teamhub wait approval <request-id>` and bridged by MCP `invoke_capability`.
 */
export const CONFIRMATION_REQUEST_ID_RE =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function isValidConfirmationRequestId(value: unknown): value is string {
  return typeof value === "string" && CONFIRMATION_REQUEST_ID_RE.test(value);
}

/** Legacy pre-Wave-0 confirmation/approval status literals (do not use for new commands). */
export const LEGACY_CONFIRM_STATUSES = [
  "confirmation_pending",
  "pending_approval",
] as const;

/**
 * Frozen ratchet allowlist of pre-Wave-0 commands that still emit legacy
 * confirmation payloads (`confirmation_pending` / `pending_approval`) with
 * exit code `0` for backwards compatibility.
 *
 * New Tier C commands MUST NOT be added here; they must return
 * `status: "pending_confirmation"` on stdout with exit code `6`.
 */
export const legacyConfirmExitZeroCommands: ReadonlySet<string> = new Set([
  "agent create",
  "agent update",
  "apps execute",
  "feishu-mail reply",
  "feishu-mail send",
  "github comment",
  "github create-issue",
  "gmail reply",
  "gmail send",
  "notion edit",
  "outlook reply",
  "outlook send",
  "room create",
  "slack send",
]);

/**
 * Strict 7-field JSON Schema for Wave 0+ Tier C confirmation receipts, matching
 * TeamHub's `CliPendingConfirmationResponse` (`apps/teamhub/internal/app/cli_facade.go`).
 */
export const pendingConfirmationOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "approval_request_id",
    "room_id",
    "message_id",
    "expires_at",
    "action_code",
    "action_summary",
  ],
  properties: {
    status: {
      const: PENDING_CONFIRMATION_STATUS,
      description:
        "Waiting for Sponsor approval via a cli_action_confirmation card.",
    },
    approval_request_id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "Decision ID of the pending Sponsor confirmation card.",
    },
    room_id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "Room holding the Sponsor confirmation card.",
    },
    message_id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "Message ID of the Sponsor confirmation card.",
    },
    expires_at: {
      type: "string",
      format: "date-time",
      description:
        "RFC 3339 UTC timestamp when this confirmation card expires.",
    },
    action_code: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: "^[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*){1,2}$",
      description:
        "Registered static 2- to 3-segment action code for the pending action.",
    },
    action_summary: {
      type: "string",
      minLength: 1,
      maxLength: 512,
      description: "Server-authored summary of the pending action.",
    },
  },
} as const;

export function isPendingConfirmationResult(
  result: Record<string, unknown>,
): boolean {
  return result.status === PENDING_CONFIRMATION_STATUS;
}

export function renderPendingConfirmation(
  result: Record<string, unknown>,
): string {
  const lines = [
    "Confirmation required before executing this action.",
    `Status: ${displayText(result.status)}`,
    result.approval_request_id !== undefined
      ? `Approval request: ${displayText(result.approval_request_id)}`
      : undefined,
    result.action_code !== undefined
      ? `Action: ${displayText(result.action_code)}${result.action_summary !== undefined ? ` — ${displayText(result.action_summary)}` : ""}`
      : undefined,
    result.expires_at !== undefined
      ? `Expires at: ${displayText(result.expires_at)}`
      : undefined,
    result.message_id !== undefined
      ? `Card message: ${displayText(result.message_id)}${result.room_id !== undefined ? ` (Room: ${displayText(result.room_id)})` : ""}`
      : undefined,
    "Do not run this command again; wait for the Sponsor's decision on the confirmation card.",
  ];
  return lines.filter((line) => line !== undefined).join("\n");
}
