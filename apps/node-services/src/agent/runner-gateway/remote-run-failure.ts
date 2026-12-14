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
import {
  formatRuntimeFailureDetail,
  ProviderRunAdmissionUnavailableError,
  ProviderRunCleanupError,
  ProviderRunInterruptedError,
  ProviderRunStartError,
  RuntimeExecutionError,
  type RuntimeExecutionFailure,
} from "../executor/provider.js";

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
    const detail = formatRuntimeFailureDetail(error.message);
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
    const detail = formatRuntimeFailureDetail(
      error.message ? `${error.code}: ${error.message}` : error.code,
    );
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
    const rawDetail =
      error.code === "RUNTIME_EXECUTION_FAILED"
        ? error.message || error.code
        : error.message
          ? `${error.code}: ${error.message}`
          : error.code;
    const detail = formatRuntimeFailureDetail(rawDetail);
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
): string | undefined => {
  const name = error.name || "Error";
  const code =
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string" &&
    (error as { readonly code: string }).code.trim().length > 0
      ? (error as { readonly code: string }).code.trim()
      : undefined;
  const prefix = code ? `${name} (${code})` : name;
  const message = error.message.trim();
  return formatRuntimeFailureDetail(message ? `${prefix}: ${message}` : prefix);
};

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
      formatRuntimeFailureDetail(error.message),
    );
  }
  const typedCause =
    error instanceof ProviderRunStartError && error.cause !== undefined
      ? error.cause
      : error;
  if (
    typedCause instanceof AgentRunnerDesiredStateError ||
    typedCause instanceof LocalComputerOfflineError ||
    typedCause instanceof LocalAgentRunnerReadinessError
  ) {
    return build(
      "computer_unavailable",
      formatStructuredErrorDetail(typedCause),
    );
  }
  if (typedCause instanceof RunnerGatewayProtocolError) {
    return build(
      "protocol_incompatible",
      formatStructuredErrorDetail(typedCause),
    );
  }
  if (typedCause instanceof RunnerOperationError) {
    return build("execution_failed", formatStructuredErrorDetail(typedCause));
  }
  if (typedCause instanceof RunnerGatewayError) {
    return build(
      "computer_unavailable",
      formatStructuredErrorDetail(typedCause),
    );
  }
  return undefined;
};
