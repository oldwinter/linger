import type { TeamHubRunVisibilityKind } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { formatDateTime } from "@/lib/date-format";

import type { RuntimeExecutionFailure } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

const messages: Record<RuntimeExecutionFailure["code"], Message<string>> = {
  session_not_found: m.failureSessionNotFound,
  protocol_incompatible: m.failureProtocolIncompatible,
  authentication_required: m.failureAuthenticationRequired,
  byok_authentication_failed: m.failureByokAuthenticationFailed,
  network_error: m.failureNetworkError,
  rate_limited: m.failureRateLimited,
  model_unavailable: m.failureModelUnavailable,
  model_not_offered: m.failureModelNotOffered,
  local_model_unavailable: m.failureLocalModelUnavailable,
  model_gateway_unavailable: m.failureModelGatewayUnavailable,
  airgap_cloud_model_blocked: m.failureAirgapCloudModelBlocked,
  context_too_long: m.failureContextTooLong,
  model_service_error: m.failureModelServiceError,
  timeout: m.failureTimeout,
  execution_failed: m.failureExecutionFailed,
  execution_outcome_unknown: m.failureExecutionOutcomeUnknown,
  reply_undelivered: m.failureReplyUndelivered,
  reply_not_sent: m.failureReplyNotSent,
  interrupted: m.failureInterrupted,
  computer_unavailable: m.failureComputerUnavailable,
  cleanup_unconfirmed: m.failureCleanupUnconfirmed,
  response_too_large: m.failureResponseTooLarge,
  unclassified: m.failureUnclassified,
};

/**
 * An interrupted Run was stopped from outside, by a restart such as the one
 * macOS asks for after a permission grant, or by stopping the Agent. Nothing
 * failed, so the Room shows it as a stop, not as an error.
 */
export function isRunInterruption(failure?: RuntimeExecutionFailure): boolean {
  return failure?.code === "interrupted";
}

/** Why a Run failed, or "Couldn't finish" alone when its cause is not known. */
export function runtimeFailureMessage(
  t: Translate,
  failure?: RuntimeExecutionFailure,
): string {
  return runtimeFailureReason(t, failure) ?? t(m.runFailed);
}

const effortDetailPattern =
  /\b(?:reasoning[\s_-]?effort|thinking[\s_-]?(?:level|effort)|effort)\b/i;
const modelMissingDetailPattern =
  /\bmodel\b[^\n]*\b(?:unavailable|not\s+(?:found|offered|available)|missing)\b/i;

function isReasoningEffortNotOfferedDetail(detail?: string): boolean {
  const trimmed = detail?.trim();
  if (!trimmed) return false;
  return (
    effortDetailPattern.test(trimmed) &&
    !modelMissingDetailPattern.test(trimmed)
  );
}

/** The cause of a failed Run in words, when the client knows its code. The
 * Runtime and its version stay out of it: the reader acts on the cause. */
export function runtimeFailureReason(
  t: Translate,
  failure?: RuntimeExecutionFailure,
): string | undefined {
  if (!failure || !Object.hasOwn(messages, failure.code)) return undefined;
  if (
    failure.code === "model_not_offered" &&
    isReasoningEffortNotOfferedDetail(failure.detail)
  ) {
    return t(m.failureReasoningEffortNotOffered);
  }
  return t(messages[failure.code]);
}

/** Codes whose words say only that something broke, not what. */
const unspecificCodes: ReadonlySet<string> = new Set([
  "execution_failed",
  "unclassified",
]);

/**
 * The cause a failed Run's status line names. When the code says only that
 * something broke, the failure's redacted detail, such as a model service
 * refusing a request parameter, tells the reader what to change. A specific
 * code keeps its own advice.
 */
export function runtimeFailureLineReason(
  t: Translate,
  failure?: RuntimeExecutionFailure,
): string | undefined {
  const reason = runtimeFailureReason(t, failure);
  const detail = failure?.detail?.trim();
  if (!failure || !detail) return reason;
  return reason && !unspecificCodes.has(failure.code) ? reason : detail;
}

/**
 * The machine identifiers behind a failure, such as
 * `codex 0.170.0 · execution_failed`, for someone diagnosing it. They are not
 * translated: support and logs use the same words.
 */
export function runtimeFailureDiagnostic(
  failure?: RuntimeExecutionFailure,
): string | undefined {
  if (!failure) return undefined;
  const runtime = [failure.runtime_type, failure.runtime_version]
    .filter(Boolean)
    .join(" ");
  return [runtime, failure.code].filter(Boolean).join(" \u00b7 ");
}

/** Formats an ISO timestamp for diagnostic display, returning undefined when invalid. */
export function formatFailureTimestamp(
  iso: string | undefined,
  locale: string,
): string | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return undefined;
  return formatDateTime(
    parsed,
    {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    },
    locale,
  );
}

/** Human-readable trigger/source label for a failed Run's visibility kind. */
export function runtimeRunTriggerLabel(
  t: Translate,
  visibilityKind?: TeamHubRunVisibilityKind,
  visibilityTitle?: string,
): string | undefined {
  const title = visibilityTitle?.trim();
  switch (visibilityKind) {
    case "background_proactive":
      return t(m.failureTriggerProactive);
    case "background_routine":
      return t(m.failureTriggerRoutine);
    case "background_callback":
      return title
        ? t(m.failureTriggerCallbackNamed, { title })
        : t(m.failureTriggerCallback);
    case "background_check":
      return t(m.failureTriggerCheck);
    case "foreground":
    case "starting":
      return t(m.failureTriggerChat);
    default:
      return undefined;
  }
}

export interface RuntimeFailureDiagnosticsReportInput {
  agentDisplayName?: string;
  attemptCount?: number;
  failedAt?: string;
  failure?: RuntimeExecutionFailure;
  latestActivity?: string;
  reason?: string;
  roomId?: string;
  roomName?: string;
  runId?: string;
  statusRoomId?: string;
  statusRoomName?: string;
  stopReason?: string;
  visibilityKind?: TeamHubRunVisibilityKind;
  visibilityTitle?: string;
}

/**
 * Plain-text diagnostic report copied to the clipboard for troubleshooting and
 * bug reports. Uses stable English keys so logs and support tools parse it
 * consistently regardless of UI language.
 */
export function formatRuntimeFailureDiagnostics(
  input: RuntimeFailureDiagnosticsReportInput,
): string {
  const lines: string[] = [];
  if (input.roomName || input.roomId) {
    lines.push(
      `Room: ${[input.roomName, input.roomId ? `(${input.roomId})` : ""].filter(Boolean).join(" ")}`,
    );
  }
  if (input.statusRoomId && input.statusRoomId !== input.roomId) {
    lines.push(
      `Thread: ${[input.statusRoomName, `(${input.statusRoomId})`].filter(Boolean).join(" ")}`,
    );
  }
  if (input.agentDisplayName) {
    lines.push(`Agent: ${input.agentDisplayName}`);
  }
  if (input.runId) {
    lines.push(`Run ID: ${input.runId}`);
  }
  if (input.failedAt) {
    lines.push(`Failed at: ${input.failedAt}`);
  }
  if (input.attemptCount !== undefined && input.attemptCount > 0) {
    lines.push(`Attempts: ${input.attemptCount}`);
  }
  if (input.visibilityKind) {
    lines.push(
      `Trigger: ${input.visibilityTitle ? `${input.visibilityKind} (${input.visibilityTitle})` : input.visibilityKind}`,
    );
  }
  const diagnostic = runtimeFailureDiagnostic(input.failure);
  if (diagnostic) {
    lines.push(`Diagnostic: ${diagnostic}`);
  }
  if (input.reason) {
    lines.push(`Reason: ${input.reason}`);
  }
  if (input.failure?.detail?.trim()) {
    lines.push(`Detail: ${input.failure.detail.trim()}`);
  }
  if (input.stopReason?.trim()) {
    lines.push(`Stop reason: ${input.stopReason.trim()}`);
  }
  if (input.failure?.quota_resets_at) {
    lines.push(`Quota resets at: ${input.failure.quota_resets_at}`);
  }
  if (input.failure?.profile_id) {
    lines.push(`Profile ID: ${input.failure.profile_id}`);
  }
  if (input.latestActivity?.trim()) {
    lines.push(`Last step: ${input.latestActivity.trim()}`);
  }
  return lines.join("\n");
}
