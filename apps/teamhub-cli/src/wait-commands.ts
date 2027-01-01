import { isRecord, sleep as defaultSleep } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { isValidConfirmationRequestId } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import { parseCliDurationMs } from "./duration.js";
import { CliError } from "./errors.js";
import { teamHubData } from "./http-client.js";
import { echo, invalidFlag } from "./input-issues.js";

type ConfirmationStatusResponse =
  components["schemas"]["AgentConfirmationStatusResponse"];

const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60 * 1_000;
const MIN_WAIT_TIMEOUT_MS = 1;
const MAX_WAIT_TIMEOUT_MS = 30 * 60 * 1_000;

const DEFAULT_WAIT_INTERVAL_MS = 2_000;
const MIN_WAIT_INTERVAL_MS = 500;
const MAX_WAIT_INTERVAL_MS = 30_000;

const VALID_CONFIRMATION_STATUSES = new Set([
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
]);

const VALID_EXECUTION_STATUSES = new Set([
  "pending",
  "executing",
  "succeeded",
  "failed",
  "unknown",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "connection_failed",
  "rate_limited",
  "provider_rate_limited",
  "dependency_unavailable",
  "service_upgrading",
  "unavailable",
  "internal_error",
]);

const waitApprovalInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["request_id"],
  properties: {
    request_id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        "Confirmation request ID returned by a Tier C pending_confirmation receipt.",
    },
    timeout_ms: {
      type: "integer",
      minimum: MIN_WAIT_TIMEOUT_MS,
      maximum: MAX_WAIT_TIMEOUT_MS,
      description:
        "Maximum wait duration in milliseconds before timing out (default 600000, max 1800000).",
    },
    interval_ms: {
      type: "integer",
      minimum: MIN_WAIT_INTERVAL_MS,
      maximum: MAX_WAIT_INTERVAL_MS,
      description:
        "Initial polling interval in milliseconds with adaptive backoff (default 2000, range 500..30000).",
    },
  },
} as const;

const waitApprovalOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["request_id", "action", "status", "created_at"],
  properties: {
    request_id: { type: "string", minLength: 1, maxLength: 128 },
    action: { type: "string", minLength: 1, maxLength: 128 },
    status: {
      enum: ["pending", "approved", "rejected", "expired", "cancelled"],
    },
    created_at: { type: "string", format: "date-time" },
    decided_at: { type: "string", format: "date-time" },
    expires_at: { type: "string", format: "date-time" },
    execution_status: {
      enum: ["pending", "executing", "succeeded", "failed", "unknown"],
    },
    summary: { type: "string", maxLength: 512 },
  },
} as const;

function parseConfirmationResponse(raw: unknown): ConfirmationStatusResponse {
  if (!isRecord(raw)) {
    throw new CliError(
      "invalid_response",
      "TeamHub returned an invalid confirmation status payload.",
    );
  }
  const {
    request_id,
    action,
    status,
    created_at,
    decided_at,
    expires_at,
    execution_status,
    summary,
  } = raw;
  if (
    typeof request_id !== "string" ||
    !request_id ||
    typeof action !== "string" ||
    !action ||
    typeof status !== "string" ||
    !VALID_CONFIRMATION_STATUSES.has(status) ||
    typeof created_at !== "string" ||
    !created_at
  ) {
    throw new CliError(
      "invalid_response",
      "TeamHub returned a confirmation status missing required fields.",
    );
  }
  if (decided_at !== undefined && typeof decided_at !== "string") {
    throw new CliError(
      "invalid_response",
      "TeamHub returned an invalid decided_at field.",
    );
  }
  if (expires_at !== undefined && typeof expires_at !== "string") {
    throw new CliError(
      "invalid_response",
      "TeamHub returned an invalid expires_at field.",
    );
  }
  if (
    execution_status !== undefined &&
    (typeof execution_status !== "string" ||
      !VALID_EXECUTION_STATUSES.has(execution_status))
  ) {
    throw new CliError(
      "invalid_response",
      "TeamHub returned an invalid execution_status field.",
    );
  }
  if (summary !== undefined && typeof summary !== "string") {
    throw new CliError(
      "invalid_response",
      "TeamHub returned an invalid summary field.",
    );
  }
  return {
    request_id,
    action,
    status: status as ConfirmationStatusResponse["status"],
    created_at,
    ...(decided_at !== undefined ? { decided_at } : {}),
    ...(expires_at !== undefined ? { expires_at } : {}),
    ...(execution_status !== undefined
      ? {
          execution_status:
            execution_status as ConfirmationStatusResponse["execution_status"],
        }
      : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}

function isTransientPollError(error: unknown): error is CliError {
  if (!(error instanceof CliError)) return false;
  const httpStatus =
    typeof error.details.http_status === "number"
      ? error.details.http_status
      : undefined;
  if (httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 500)) {
    return true;
  }
  return TRANSIENT_ERROR_CODES.has(error.code);
}

function buildTimeoutError(requestId: string, action?: string): CliError {
  return new CliError(
    "approval_timeout",
    `Timed out waiting for Sponsor approval on ${requestId}.`,
    {
      request_id: requestId,
      approval_status: "pending",
      ...(action ? { action } : {}),
      retryable: true,
    },
  );
}

function renderWaitApproval(result: Record<string, unknown>): string {
  const lines = [
    `Approval ${displayText(result.request_id)}: ${displayText(result.status)}`,
    `Action: ${displayText(result.action)}`,
    result.execution_status !== undefined
      ? `Execution: ${displayText(result.execution_status)}`
      : undefined,
    result.decided_at !== undefined
      ? `Decided at: ${displayText(result.decided_at)}`
      : undefined,
    result.expires_at !== undefined
      ? `Expires at: ${displayText(result.expires_at)}`
      : undefined,
    typeof result.summary === "string" && result.summary.trim()
      ? `Summary: ${displayText(result.summary)}`
      : undefined,
  ];
  return lines.filter((item): item is string => item !== undefined).join("\n");
}

export const waitCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["wait", "approval"],
    toolName: "wait_approval",
    description:
      "Wait until a Sponsor confirmation card settles (approved, rejected, cancelled, or expired) without manual polling loops.",
    readOnly: true,
    tier: "A",
    operationId: false,
    discoveryTags: [
      "wait",
      "approval",
      "confirmation",
      "decision",
      "tier-c",
      "pending",
    ],
    discoveryAliases: [
      "wait approval",
      "wait for approval",
      "await confirmation",
      "check approval status",
    ],
    usage: ["<request-id> [--timeout <dur>] [--interval <dur>] [flags]"],
    arguments: [
      "<request-id>  Confirmation request ID returned by a Tier C exit code 6 receipt.",
    ],
    options: {
      "--timeout": {
        description:
          "Maximum duration to wait before timing out (default 10m, max 30m).",
        rejectLeadingHyphen: true,
      },
      "--interval": {
        description:
          "Initial polling interval with adaptive backoff (default 2s, min 500ms, max 30s).",
        rejectLeadingHyphen: true,
      },
    },
    notes: [
      "Exits 0 when approved, returns structured non-zero errors on rejected/cancelled/expired/timeout, and composes with --json, --fields, --compact, and --max-tokens.",
    ],
    examples: [
      "teamhub wait approval dec_0123456789abcdef --json",
      "teamhub wait approval dec_0123456789abcdef --timeout 5m --interval 1s --fields request_id,status,execution_status",
    ],
    inputSchema: waitApprovalInputSchema,
    outputSchema: waitApprovalOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const requestId = args.positionals[0]!.trim();
      if (!isValidConfirmationRequestId(requestId)) {
        throw invalidFlag(
          "request-id",
          "invalid_format",
          `expected a valid confirmation request ID; got ${echo(args.positionals[0]!)}.`,
        );
      }
      const rawTimeout = option(args, "--timeout");
      const timeoutMs =
        rawTimeout !== undefined
          ? parseCliDurationMs(rawTimeout, "--timeout", {
              minMs: MIN_WAIT_TIMEOUT_MS,
              maxMs: MAX_WAIT_TIMEOUT_MS,
              minLabel: "1ms",
              maxLabel: "30m",
            })
          : DEFAULT_WAIT_TIMEOUT_MS;
      const rawInterval = option(args, "--interval");
      const intervalMs =
        rawInterval !== undefined
          ? parseCliDurationMs(rawInterval, "--interval", {
              minMs: MIN_WAIT_INTERVAL_MS,
              maxMs: MAX_WAIT_INTERVAL_MS,
              minLabel: "500ms",
              maxLabel: "30s",
            })
          : DEFAULT_WAIT_INTERVAL_MS;
      return {
        input: {
          request_id: requestId,
          timeout_ms: timeoutMs,
          interval_ms: intervalMs,
        },
      };
    },
    async execute(input, context) {
      const requestId = String(input.request_id);
      const timeoutMs = Number(input.timeout_ms ?? DEFAULT_WAIT_TIMEOUT_MS);
      const baseIntervalMs = Number(
        input.interval_ms ?? DEFAULT_WAIT_INTERVAL_MS,
      );
      const sleep = context.sleep ?? defaultSleep;
      const now = () => context.timing?.now() ?? Date.now();
      const deadline = now() + timeoutMs;

      let currentIntervalMs = baseIntervalMs;
      let transientAttempts = 0;
      let lastAction: string | undefined;

      for (;;) {
        if (context.signal?.aborted) {
          throw buildTimeoutError(requestId, lastAction);
        }
        const remainingBeforeRequest = deadline - now();
        if (remainingBeforeRequest <= 0) {
          throw buildTimeoutError(requestId, lastAction);
        }

        const attemptController = new AbortController();
        const onParentAbort = () => attemptController.abort();
        context.signal?.addEventListener("abort", onParentAbort, {
          once: true,
        });
        const attemptTimer = setTimeout(
          () => {
            attemptController.abort();
          },
          Math.max(1, remainingBeforeRequest),
        );

        let payload: ConfirmationStatusResponse;
        try {
          const raw = await teamHubData(
            context.client.api.GET("/api/agent/v1/confirmations/{requestId}", {
              params: { path: { requestId } },
              signal: attemptController.signal,
            }),
          );
          payload = parseConfirmationResponse(raw);
          transientAttempts = 0;
        } catch (error) {
          if (context.signal?.aborted || deadline - now() <= 0) {
            throw buildTimeoutError(requestId, lastAction);
          }
          if (!isTransientPollError(error)) {
            throw error;
          }
          transientAttempts += 1;
          const remaining = deadline - now();
          if (remaining <= 0) {
            throw buildTimeoutError(requestId, lastAction);
          }
          const retryAfterSeconds =
            typeof error.details.retry_after_seconds === "number" &&
            error.details.retry_after_seconds > 0
              ? error.details.retry_after_seconds
              : undefined;
          const backoffMs =
            retryAfterSeconds !== undefined
              ? Math.min(MAX_WAIT_INTERVAL_MS, retryAfterSeconds * 1_000)
              : Math.min(
                  MAX_WAIT_INTERVAL_MS,
                  baseIntervalMs * 2 ** Math.min(transientAttempts - 1, 4),
                );
          try {
            await sleep(Math.min(backoffMs, remaining), context.signal);
          } catch {
            throw buildTimeoutError(requestId, lastAction);
          }
          continue;
        } finally {
          clearTimeout(attemptTimer);
          context.signal?.removeEventListener("abort", onParentAbort);
        }

        lastAction = payload.action;

        switch (payload.status) {
          case "approved":
            return { ...payload };
          case "rejected":
            throw new CliError(
              "approval_rejected",
              `The Sponsor rejected confirmation request ${payload.request_id}.`,
              {
                request_id: payload.request_id,
                approval_status: "rejected",
                action: payload.action,
                retryable: false,
              },
            );
          case "cancelled":
            throw new CliError(
              "approval_cancelled",
              `Confirmation request ${payload.request_id} was cancelled before approval.`,
              {
                request_id: payload.request_id,
                approval_status: "cancelled",
                action: payload.action,
                retryable: false,
              },
            );
          case "expired":
            throw new CliError(
              "approval_expired",
              `Confirmation request ${payload.request_id} expired before the Sponsor decided it.`,
              {
                request_id: payload.request_id,
                approval_status: "expired",
                action: payload.action,
                retryable: true,
              },
            );
          case "pending": {
            const remaining = deadline - now();
            if (remaining <= 0) {
              throw buildTimeoutError(requestId, lastAction);
            }
            const waitMs = Math.min(currentIntervalMs, remaining);
            try {
              await sleep(waitMs, context.signal);
            } catch {
              throw buildTimeoutError(requestId, lastAction);
            }
            currentIntervalMs = Math.min(
              MAX_WAIT_INTERVAL_MS,
              Math.round(currentIntervalMs * 1.25),
            );
            break;
          }
        }
      }
    },
    render: renderWaitApproval,
  },
];
