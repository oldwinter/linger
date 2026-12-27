import {
  AgentRunnerDesiredStateError,
  LocalAgentRunnerReadinessError,
  LocalComputerOfflineError,
  LocalRuntimeAdmissionUnavailableError,
  RunnerWorkspaceGrantReadOnlyError,
  RunnerWorkspaceGrantUnavailableError,
} from "./runner-gateway-errors.js";
import {
  OPERATION_OUTCOME_UNKNOWN,
  RunnerGatewayError,
  RunnerGatewayProtocolError,
  RunnerOperationError,
} from "./runner-operation.js";
import {
  ProviderRunAdmissionUnavailableError,
  ProviderRunCleanupError,
  ProviderRunInterruptedError,
  ProviderRunStartError,
  RuntimeExecutionError,
  sanitizeRuntimeFailureDetail,
  type RuntimeExecutionFailure,
} from "../executor/provider.js";

const ALLOWED_DETAIL_STAGES: ReadonlySet<string> = new Set([
  "operation_admission",
  "operation_preparation",
  "context_view",
  "runner_protocol",
  "runtime_execution",
  "runtime_admission",
  "runtime_cleanup",
  "runtime_replacement",
  "placement_drift",
  "runner_connection",
  "runner_readiness",
  "workspace_authorization",
  "runner_operation",
  "runner_gateway",
  "run_start",
  "run_execution",
  "unknown",
]);

const ALLOWED_DETAIL_CODES: ReadonlySet<string> = new Set([
  // Daemon / RunnerOperationError wire & internal codes
  "RUNNER_STOPPED",
  "RUNTIME_NOT_ENABLED",
  "RUNTIME_CLEANUP_UNCONFIRMED",
  "EXECUTION_NOT_ADMITTED",
  "OPERATION_CAPACITY_BUSY",
  "RUNTIME_EXECUTION_FAILED",
  "CONTEXT_VIEW_FAILED",
  "CONTEXT_RECOVERY_REQUIRED",
  "SKILL_PACKAGE_UNAVAILABLE",
  "DAEMON_RESTARTED",
  "OPERATION_OUTCOME_UNKNOWN",
  "host_restart",
  "update_install",
  "agent_moved",
  "cancelled",
  "runner_event_invalid",
  // Structured classification codes
  "runtime_not_ready",
  "agent_runner_desired_state",
  "computer_offline",
  "agent_runner_not_ready",
  "protocol_error",
  "workspace_grant_missing",
  "workspace_grant_read_only",
  "runner_operation_error",
  "runner_gateway_error",
  "response_too_large",
  "model_not_offered",
  "runtime_replacement_budget_exhausted",
  "runtime_cleanup_failed",
  // Standard Node / POSIX system error codes
  "EACCES",
  "EADDRINUSE",
  "EAGAIN",
  "EAI_AGAIN",
  "EBUSY",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EEXIST",
  "EHOSTUNREACH",
  "EISDIR",
  "EMFILE",
  "ENETUNREACH",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "ENOTFOUND",
  "EPERM",
  "EPIPE",
  "EROFS",
  "ETIMEDOUT",
  "ERR_ABORTED",
  "ABORT_ERR",
  "unknown",
]);

const ALLOWED_DETAIL_ERRORS: ReadonlySet<string> = new Set([
  // Standard JS Error names
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "DOMException",
  // Internal Executor / RunnerGateway Error names
  "RuntimeExecutionError",
  "ProviderRunStartError",
  "ProviderRunAdmissionUnavailableError",
  "ProviderRunCleanupError",
  "ProviderRunInterruptedError",
  "ProviderRunYieldedError",
  "ProviderSessionInspectionError",
  "StreamingAgentRunLimitError",
  "ContextRuntimeCleanupError",
  "ContextActivationError",
  "AgentManagerError",
  "AgentIdentityResolutionError",
  "AgentIdentityHttpError",
  "AgentRunnerDesiredStateError",
  "LocalComputerPlacementError",
  "LocalComputerOfflineError",
  "LocalRuntimeAdmissionUnavailableError",
  "LocalComputerModelError",
  "LocalModelUnavailableError",
  "LocalRuntimeAuthenticationRequiredError",
  "LocalAgentRunnerReadinessError",
  "LocalComputerNotFoundError",
  "LocalComputerCapabilityError",
  "RunnerGatewayError",
  "RunnerGatewayProtocolError",
  "RunnerUpgradeRequiredError",
  "RunnerDaemonIdentityInUseError",
  "RunnerOperationError",
  "RunnerOperationInputError",
  "RunnerWorkspaceGrantUnavailableError",
  "RunnerWorkspaceGrantReadOnlyError",
  "RunnerModelInvokeUnavailableError",
  "RunnerModelInvokeYieldedError",
  "RunnerModelInvokeTimeoutError",
  "TeamHubRuntimeStateError",
  "TeamHubMcpContextResolverError",
  "LocalComputerHttpError",
  "non_error_thrown",
  "unknown_error",
]);

const ALLOWED_DETAIL_STATUSES: ReadonlySet<string> = new Set([
  "not_installed",
  "authentication_required",
  "ready",
  "incompatible",
  "error",
  "missing",
  "unsupported",
  "unknown",
]);

const ALLOWED_DETAIL_REASONS: ReadonlySet<string> = new Set([
  "RUNTIME_NOT_INSTALLED",
  "RUNTIME_AUTHENTICATION_REQUIRED",
  "RUNTIME_INCOMPATIBLE",
  "RUNTIME_DIAGNOSTIC_FAILED",
  "RUNTIME_PROXY_UNREACHABLE",
  "RUNTIME_CATALOG_UPSTREAM_FAILED",
  "RUNTIME_CATALOG_TIMEOUT",
  "RUNTIME_CATALOG_EMPTY",
  "RUNTIME_CATALOG_STALE",
  "RUNTIME_UNSUPPORTED",
  "RUNTIME_MODEL_CATALOG_EMPTY",
  "unknown",
]);

const ALLOWED_DETAIL_VALUE_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
  "undefined",
  "object",
  "function",
  "unknown",
]);

const whitelistRequired = (
  value: unknown,
  allowed: ReadonlySet<string>,
  fallback: string,
): string => {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return allowed.has(trimmed) ? trimmed : fallback;
};

const whitelistOptional = (
  value: unknown,
  allowed: ReadonlySet<string>,
  fallback: string,
): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  return allowed.has(trimmed) ? trimmed : fallback;
};

const safeErrorCode = (error: Error): string | undefined =>
  "code" in error
    ? whitelistOptional(
        (error as { readonly code?: unknown }).code,
        ALLOWED_DETAIL_CODES,
        "unknown",
      )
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
 * Formats a public `failure.detail` strictly from closed internal enum
 * whitelists (`stage`, `code`, `error`, `status`, `reason`, `cause`).
 * Unrecognized values are mapped to fixed safe placeholders (`unknown` /
 * `unknown_error`) so local paths, URLs, and token-shaped strings can never
 * leak into public Room diagnostics.
 */
export const formatStructuredFailureDetail = (
  fields: StructuredFailureDetailFields,
): string | undefined => {
  const parts: string[] = [
    `stage=${whitelistRequired(fields.stage, ALLOWED_DETAIL_STAGES, "unknown")}`,
  ];
  const code = whitelistOptional(fields.code, ALLOWED_DETAIL_CODES, "unknown");
  if (code !== undefined) parts.push(`code=${code}`);
  const error = whitelistOptional(
    fields.error,
    ALLOWED_DETAIL_ERRORS,
    "unknown_error",
  );
  if (error !== undefined) parts.push(`error=${error}`);
  const status = whitelistOptional(
    fields.status,
    ALLOWED_DETAIL_STATUSES,
    "unknown",
  );
  if (status !== undefined) parts.push(`status=${status}`);
  const reason = whitelistOptional(
    fields.reason,
    ALLOWED_DETAIL_REASONS,
    "unknown",
  );
  if (reason !== undefined) parts.push(`reason=${reason}`);
  const cause = whitelistOptional(
    fields.cause,
    ALLOWED_DETAIL_ERRORS,
    "unknown_error",
  );
  if (cause !== undefined) parts.push(`cause=${cause}`);
  const causeCode = whitelistOptional(
    fields.causeCode,
    ALLOWED_DETAIL_CODES,
    "unknown",
  );
  if (causeCode !== undefined) parts.push(`cause_code=${causeCode}`);
  const type = whitelistOptional(
    fields.type,
    ALLOWED_DETAIL_VALUE_TYPES,
    "unknown",
  );
  if (type !== undefined) parts.push(`type=${type}`);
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
    error: whitelistRequired(
      error.name,
      ALLOWED_DETAIL_ERRORS,
      "unknown_error",
    ),
    ...(options?.status ? { status: options.status } : {}),
    ...(options?.reason ? { reason: options.reason } : {}),
    ...(options?.cause
      ? {
          cause: whitelistRequired(
            options.cause.name,
            ALLOWED_DETAIL_ERRORS,
            "unknown_error",
          ),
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
    error: whitelistRequired(errorName, ALLOWED_DETAIL_ERRORS, "unknown_error"),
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
  if (typedCause instanceof RunnerWorkspaceGrantUnavailableError) {
    return build(
      "execution_failed",
      formatStructuredErrorDetail(typedCause, {
        stage: "workspace_authorization",
        code: typedCause.code,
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
        code:
          whitelistOptional(typedCause.code, ALLOWED_DETAIL_CODES, "unknown") ??
          "runner_operation_error",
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
