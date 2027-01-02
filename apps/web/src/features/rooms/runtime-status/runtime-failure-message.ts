import type { TeamHubRunVisibilityKind } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { formatDateTime } from "@/lib/date-format";

import { liveCenterDismissMessages as dm } from "../action-center/live-center-dismiss.messages";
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
  waiting_background_timeout: m.failureWaitingBackgroundTimeout,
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

function isReasoningEffortNotOfferedDetail(detail?: unknown): boolean {
  if (typeof detail !== "string") return false;
  const trimmed = detail.trim();
  if (!trimmed) return false;
  return (
    effortDetailPattern.test(trimmed) &&
    !modelMissingDetailPattern.test(trimmed)
  );
}

/** The cause of a failed Run in words, when the client knows its code. The
 * Runtime, its version and its raw error stay out of it: the reader acts on
 * the cause, and the Activity panel keeps the raw error for diagnosis. */
export function runtimeFailureReason(
  t: Translate,
  failure?: RuntimeExecutionFailure,
): string | undefined {
  if (
    !failure ||
    typeof failure.code !== "string" ||
    !Object.hasOwn(messages, failure.code)
  ) {
    return undefined;
  }
  if (
    failure.code === "model_not_offered" &&
    isReasoningEffortNotOfferedDetail(failure.detail)
  ) {
    return t(m.failureReasoningEffortNotOffered);
  }
  return t(messages[failure.code]);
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
    .filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    )
    .join(" ");
  const code = typeof failure.code === "string" ? failure.code : "";
  return [runtime, code].filter(Boolean).join(" \u00b7 ") || undefined;
}

/** Formats an ISO timestamp for diagnostic display, returning undefined when invalid. */
export function formatFailureTimestamp(
  iso: string | undefined,
  locale: string,
): string | undefined {
  if (typeof iso !== "string" || !iso) return undefined;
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

/**
 * Reports whether an ISO quota reset timestamp is valid and has already passed
 * (<= nowMs), so UI surfaces can render past-tense reset wording instead of
 * future tense.
 */
export function isQuotaResetInPast(
  iso: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (typeof iso !== "string" || !iso) return false;
  const targetMs = Date.parse(iso);
  return Number.isFinite(targetMs) && targetMs <= nowMs;
}

/**
 * Localizes bare runtime stage tokens (e.g. `responding`) for a terminal failed
 * Run using stopped/interrupted phrasing so failed cards never look like the
 * Run is still actively replying. Leaves free-form step summaries intact.
 */
export function formatFailedLatestActivityStage(
  raw: string | null | undefined,
  t: Translate,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  switch (trimmed.toLowerCase()) {
    case "responding":
      return t(dm.failedStageResponding);
    case "thinking":
      return t(dm.failedStageThinking);
    case "running":
      return t(dm.failedStageRunning);
    case "queued":
      return t(dm.failedStageQueued);
    case "planning":
      return t(dm.failedStagePlanning);
    case "searching":
      return t(dm.failedStageSearching);
    case "writing":
      return t(dm.failedStageWriting);
    case "waiting_tool":
    case "tool_running":
      return t(dm.failedStageWaitingTool);
    default:
      return trimmed;
  }
}

/**
 * Formats the remaining wait until a future quota reset ISO timestamp in
 * friendly localized units (e.g. "4d 21h", "2h 15m", "18m", "< 1m").
 * Returns undefined when the timestamp is missing, invalid, or already passed.
 */
export function formatQuotaResetRemaining(
  iso: string | undefined,
  t: Translate,
  nowMs: number = Date.now(),
): string | undefined {
  if (typeof iso !== "string" || !iso) return undefined;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return undefined;
  const diffMs = targetMs - nowMs;
  if (diffMs < 60_000) {
    return t(m.failureQuotaResetLessThanMinute);
  }
  const totalMinutes = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0
      ? t(m.failureQuotaResetDaysHours, { days, hours })
      : t(m.failureQuotaResetDays, { days });
  }
  if (hours > 0) {
    return minutes > 0
      ? t(m.failureQuotaResetHoursMinutes, { hours, minutes })
      : t(m.failureQuotaResetHours, { hours });
  }
  return t(m.failureQuotaResetMinutes, { minutes });
}

const executableOverrideEnvVars: Readonly<Record<string, string>> = {
  antigravity: "LINGER_ANTIGRAVITY_PATH",
  claude: "LINGER_CLAUDE_PATH",
  codex: "LINGER_CODEX_PATH",
  cursor: "LINGER_CURSOR_PATH",
  dsh: "LINGER_DSH_PATH",
  gemini: "LINGER_GEMINI_PATH",
  hermes: "LINGER_HERMES_PATH",
  opencode: "LINGER_OPENCODE_PATH",
  pi: "LINGER_PI_PATH",
};

/** Environment variable that overrides a local runtime's executable path. */
export function runtimeExecutableOverrideEnvVar(
  runtimeType?: string,
): string | undefined {
  if (typeof runtimeType !== "string" || !runtimeType) return undefined;
  return Object.hasOwn(executableOverrideEnvVars, runtimeType)
    ? executableOverrideEnvVars[runtimeType]
    : undefined;
}

/** Concise localized explanation when a runtime failed while running through a custom CLI override. */
export function runtimeExecutableOverrideHint(
  t: Translate,
  failure?: Pick<
    RuntimeExecutionFailure,
    "executable_override" | "executable_override_source" | "runtime_type"
  >,
): string | undefined {
  if (
    typeof failure?.executable_override !== "string" ||
    !failure.executable_override.trim()
  ) {
    return undefined;
  }
  if (failure.executable_override_source === "env") {
    const envVar = runtimeExecutableOverrideEnvVar(failure.runtime_type);
    if (envVar) {
      return t(m.failureExecutableOverrideEnvHint, { envVar });
    }
  }
  if (failure.executable_override_source === "config") {
    return t(m.failureExecutableOverrideConfigHint);
  }
  return t(m.failureExecutableOverrideHint);
}

/** Human-readable trigger/source label for a failed Run's visibility kind. */
export function runtimeRunTriggerLabel(
  t: Translate,
  visibilityKind?: TeamHubRunVisibilityKind,
  visibilityTitle?: string,
): string | undefined {
  const title =
    typeof visibilityTitle === "string" ? visibilityTitle.trim() : undefined;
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
  if (
    typeof input.failure?.detail === "string" &&
    input.failure.detail.trim()
  ) {
    lines.push(`Detail: ${input.failure.detail.trim()}`);
  }
  if (typeof input.stopReason === "string" && input.stopReason.trim()) {
    lines.push(`Stop reason: ${input.stopReason.trim()}`);
  }
  if (
    typeof input.failure?.account_email === "string" &&
    input.failure.account_email.trim()
  ) {
    lines.push(`Account: ${input.failure.account_email.trim()}`);
  }
  if (
    typeof input.failure?.quota_resets_at === "string" &&
    input.failure.quota_resets_at
  ) {
    lines.push(`Quota resets at: ${input.failure.quota_resets_at}`);
  }
  if (
    typeof input.failure?.executable_override === "string" &&
    input.failure.executable_override.trim()
  ) {
    const envVar =
      input.failure.executable_override_source === "env"
        ? runtimeExecutableOverrideEnvVar(input.failure.runtime_type)
        : undefined;
    const sourceTag =
      input.failure.executable_override_source === "env"
        ? envVar
          ? ` (env: ${envVar})`
          : " (env)"
        : input.failure.executable_override_source === "config"
          ? " (config)"
          : "";
    lines.push(
      `Executable override: ${input.failure.executable_override.trim()}${sourceTag}`,
    );
  }
  if (
    typeof input.failure?.profile_id === "string" &&
    input.failure.profile_id
  ) {
    lines.push(`Profile ID: ${input.failure.profile_id}`);
  }
  if (typeof input.latestActivity === "string" && input.latestActivity.trim()) {
    lines.push(`Last step: ${input.latestActivity.trim()}`);
  }
  return lines.join("\n");
}
