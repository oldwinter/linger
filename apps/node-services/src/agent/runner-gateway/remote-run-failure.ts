import { AgentRunnerDesiredStateError } from "./agent-runner-desired-state.js";
import {
  LocalAgentRunnerReadinessError,
  LocalComputerOfflineError,
  LocalRuntimeAdmissionUnavailableError,
} from "./local-computer-management.js";
import {
  OPERATION_OUTCOME_UNKNOWN,
  RunnerGatewayError,
  RunnerGatewayProtocolError,
  RunnerOperationError,
} from "./runner-operation.js";
import { RunnerWorkspaceGrantReadOnlyError } from "./runner-operation-preparation.js";
import {
  ProviderRunAdmissionUnavailableError,
  ProviderRunCleanupError,
  ProviderRunInterruptedError,
  ProviderRunStartError,
  RuntimeExecutionError,
  sanitizeRuntimeFailureDetail,
  type RuntimeExecutionFailure,
} from "../executor/provider.js";

const SAFE_DETAIL_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u;

const safeDetailToken = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_DETAIL_TOKEN_PATTERN.test(trimmed) ? trimmed : undefined;
};

const safeErrorCode = (error: Error): string | undefined =>
  "code" in error
    ? safeDetailToken((error as { readonly code?: unknown }).code)
    : undefined;

export interface StructuredFailureDetailFields {
  readonly stage: string;
  readonly code?: string;
  readonly error?: string;
  readonly status?: string;
  readonly reason?: string;
  readonly cause?: string;
  readonly causeCode?: string;
  readonly type?: string;
}

/**
 * Formats a public `failure.detail` strictly from whitelisted structured
 * identifier tokens (`stage`, `code`, `error`, `status`, `reason`, `cause`).
 * Never accepts raw `error.message` or free-form text so local paths, URLs,
 * and credentials can never leak into public Room diagnostics.
 */
export const formatStructuredFailureDetail = (
  fields: StructuredFailureDetailFields,
): string | undefined => {
  const entries: ReadonlyArray<readonly [string, unknown]> = [
    ["stage", fields.stage],
    ["code", fields.code],
    ["error", fields.error],
    ["status", fields.status],
    ["reason", fields.reason],
    ["cause", fields.cause],
    ["cause_code", fields.causeCode],
    ["type", fields.type],
  ];
  const parts: string[] = [];
  for (const [key, raw] of entries) {
    const token = safeDetailToken(raw);
    if (token !== undefined) {
      parts.push(`${key}=${token}`);
    }
  }
  if (parts.length === 0) return undefined;
  return sanitizeRuntimeFailureDetail(parts.join("; "));
};

export const isAgentRunnerDesiredStateError = (
  error: unknown,
): error is AgentRunnerDesiredStateError =>
  error instanceof AgentRunnerDesiredStateError;

export const mapProviderStartRunError = (error: unknown): unknown => {
  if (error instanceof LocalRuntimeAdmissionUnavailableError) {
    return new ProviderRunAdmissionUnavailableError({ cause: error });
  }
  if (error instanceof AgentRunnerDesiredStateError) {
    return new ProviderRunStartError("definitely_not_started", error.message, {
      cause: error,
    });
  }
  return error;
};

export const mapRemoteRunStartError = (
  error: unknown,
  runtimeType?: RuntimeExecutionFailure["runtime_type"],
): unknown => {
  const mapped = mapProviderStartRunError(error);
  if (mapped !== error) {
    return mapped;
  }
  return localRunFailure(error, false, runtimeType);
};

export const localRunFailure = (
  error: unknown,
  executionStarted: boolean,
  runtimeType?: RuntimeExecutionFailure["runtime_type"],
): unknown => {
  if (!(error instanceof RunnerOperationError)) return error;
  // The Computer refused the start before any native execution: the Agent
  // cannot run there until its Runner or Runtime is turned back on.
  if (
    !executionStarted &&
    (error.code === "RUNNER_STOPPED" || error.code === "RUNTIME_NOT_ENABLED")
  ) {
    const detail = formatStructuredFailureDetail({
      stage: "operation_admission",
      code: error.code,
    });
    return new RuntimeExecutionError(
      {
        code: "computer_unavailable",
        ...(runtimeType ? { runtime_type: runtimeType } : {}),
        ...(detail ? { detail } : {}),
      },
      { cause: error },
    );
  }
  if (error.code === "RUNTIME_CLEANUP_UNCONFIRMED") {
    return new ProviderRunCleanupError({ cause: error });
  }
  // These fail run.start at admission, before any native execution; a
  // retryable View fetch failure (a source changed after the snapshot) is
  // retried by a new attempt that snapshots the View again.
  if (
    !executionStarted &&
    (error.code === "EXECUTION_NOT_ADMITTED" ||
      error.code === "CONTEXT_VIEW_FAILED") &&
    error.retryable
  ) {
    return new ProviderRunStartError("definitely_not_started", error.message, {
      cause: error,
    });
  }
  // A restarted Daemon, an update/host restart interruption, and a start the
  // Computer never confirmed all leave the native outcome unknown: the Run was
  // interrupted, not refused or moved away.
  if (
    error.code === "cancelled" ||
    error.code === "DAEMON_RESTARTED" ||
    error.code === "host_restart" ||
    error.code === "update_install" ||
    error.code === OPERATION_OUTCOME_UNKNOWN
  ) {
    return new ProviderRunInterruptedError(error.message, { cause: error });
  }
  if (error.code === "runner_event_invalid") {
    const detail = formatStructuredFailureDetail({
      stage: "runner_protocol",
      code: error.code,
    });
    return new RuntimeExecutionError(
      {
        code: "protocol_incompatible",
        ...(runtimeType ? { runtime_type: runtimeType } : {}),
        ...(detail ? { detail } : {}),
      },
      { cause: error },
    );
  }
  if (
    error.code === "RUNTIME_EXECUTION_FAILED" ||
    error.code === "CONTEXT_VIEW_FAILED" ||
    error.code === "CONTEXT_RECOVERY_REQUIRED" ||
    error.code === "SKILL_PACKAGE_UNAVAILABLE"
  ) {
    const stage =
      error.code === "RUNTIME_EXECUTION_FAILED"
        ? executionStarted
          ? "runtime_execution"
          : "operation_admission"
        : "context_view";
    const detail = formatStructuredFailureDetail({
      stage,
      code: error.code,
    });
    return new RuntimeExecutionError(
      {
        code: "execution_failed",
        ...(runtimeType ? { runtime_type: runtimeType } : {}),
        ...(detail ? { detail } : {}),
      },
      { cause: error },
    );
  }
  return error;
};

export const formatStructuredErrorDetail = (
  error: Error,
  options?: {
    readonly stage?: string;
    readonly code?: string;
    readonly status?: string;
    readonly reason?: string;
    readonly cause?: Error;
  },
): string | undefined =>
  formatStructuredFailureDetail({
    stage: options?.stage ?? "run_execution",
    code: options?.code ?? safeErrorCode(error),
    error: safeDetailToken(error.name) ?? "Error",
    ...(options?.status ? { status: options.status } : {}),
    ...(options?.reason ? { reason: options.reason } : {}),
    ...(options?.cause
      ? {
          cause: safeDetailToken(options.cause.name) ?? "Error",
          causeCode: safeErrorCode(options.cause),
        }
      : {}),
  });

export const formatAdmissionUnavailableDetail = (
  error: LocalRuntimeAdmissionUnavailableError,
  errorName: string = error.name || "LocalRuntimeAdmissionUnavailableError",
): string | undefined =>
  formatStructuredFailureDetail({
    stage: "runtime_admission",
    code: "runtime_not_ready",
    error:
      safeDetailToken(errorName) ?? "LocalRuntimeAdmissionUnavailableError",
    ...(error.diagnosticStatus ? { status: error.diagnosticStatus } : {}),
    ...(error.diagnosticCode ? { reason: error.diagnosticCode } : {}),
  });

export const classifyRunnerGatewayRunFailure = (
  error: unknown,
  runtimeType: RuntimeExecutionFailure["runtime_type"],
): RuntimeExecutionFailure | undefined => {
  const build = (
    code: RuntimeExecutionFailure["code"],
    detail?: string,
  ): RuntimeExecutionFailure => ({
    code,
    ...(runtimeType ? { runtime_type: runtimeType } : {}),
    ...(detail ? { detail } : {}),
  });
  if (error instanceof LocalRuntimeAdmissionUnavailableError) {
    return build(
      "computer_unavailable",
      formatAdmissionUnavailableDetail(error),
    );
  }
  const typedCause =
    error instanceof ProviderRunStartError && error.cause !== undefined
      ? error.cause
      : error;
  if (typedCause instanceof LocalRuntimeAdmissionUnavailableError) {
    return build(
      "computer_unavailable",
      formatAdmissionUnavailableDetail(typedCause),
    );
  }
  if (typedCause instanceof AgentRunnerDesiredStateError) {
    return build(
      "computer_unavailable",
      formatStructuredErrorDetail(typedCause, {
        stage: "placement_drift",
        code: "agent_runner_desired_state",
      }),
    );
  }
  if (typedCause instanceof LocalComputerOfflineError) {
    return build(
      "computer_unavailable",
      formatStructuredErrorDetail(typedCause, {
        stage: "runner_connection",
        code: "computer_offline",
      }),
    );
  }
  if (typedCause instanceof LocalAgentRunnerReadinessError) {
    return build(
      "computer_unavailable",
      formatStructuredErrorDetail(typedCause, {
        stage: "runner_readiness",
        code: "agent_runner_not_ready",
      }),
    );
  }
  if (typedCause instanceof RunnerGatewayProtocolError) {
    return build(
      "protocol_incompatible",
      formatStructuredErrorDetail(typedCause, {
        stage: "runner_protocol",
        code: "protocol_error",
      }),
    );
  }
  if (typedCause instanceof RunnerWorkspaceGrantReadOnlyError) {
    return build(
      "execution_failed",
      formatStructuredErrorDetail(typedCause, {
        stage: "workspace_authorization",
        code: typedCause.code,
      }),
    );
  }
  if (typedCause instanceof RunnerOperationError) {
    return build(
      "execution_failed",
      formatStructuredErrorDetail(typedCause, {
        stage: "runner_operation",
        code: safeDetailToken(typedCause.code) ?? "runner_operation_error",
      }),
    );
  }
  if (typedCause instanceof RunnerGatewayError) {
    return build(
      "computer_unavailable",
      formatStructuredErrorDetail(typedCause, {
        stage: "runner_gateway",
        code: safeErrorCode(typedCause) ?? "runner_gateway_error",
      }),
    );
  }
  return undefined;
};
