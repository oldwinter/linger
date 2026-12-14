import {
  localComputerRunFailure,
  LocalRuntimeAdmissionUnavailableError,
} from "../runner-gateway/local-computer-management.js";
import {
  classifyRunnerGatewayRunFailure,
  formatAdmissionUnavailableDetail,
  formatStructuredErrorDetail,
  formatStructuredFailureDetail,
} from "../runner-gateway/remote-run-failure.js";
import {
  ProviderRunAdmissionUnavailableError,
  ProviderRunInterruptedError,
  ProviderRunStartError,
  RuntimeExecutionError,
  StreamingAgentRunLimitError,
  type RuntimeExecutionFailure,
} from "./provider.js";

interface RetryableAdmissionCause {
  readonly code?: unknown;
  readonly retryable?: unknown;
}

const isRetryableAdmissionNotAdmitted = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;
  const { code, retryable } = cause as RetryableAdmissionCause;
  return code === "EXECUTION_NOT_ADMITTED" && retryable === true;
};

export const runFailure = (
  code: RuntimeExecutionFailure["code"],
  runtimeType: RuntimeExecutionFailure["runtime_type"],
  detail?: string,
): RuntimeExecutionFailure => ({
  code,
  ...(runtimeType ? { runtime_type: runtimeType } : {}),
  ...(detail ? { detail } : {}),
});

/**
 * Every failed Run names its cause for the Room. A Runtime failure keeps the
 * code the Computer derived from structured signals; the Agent Service
 * classifies only what it observed itself, by error type.
 */
export const classifiedRunFailure = (
  error: unknown,
  runtimeType: RuntimeExecutionFailure["runtime_type"],
  options?: { readonly providerStarted?: boolean },
): RuntimeExecutionFailure => {
  if (error instanceof RuntimeExecutionError) {
    return error.failure;
  }
  const localFailure = localComputerRunFailure(error);
  if (localFailure) {
    return localFailure;
  }
  if (error instanceof ProviderRunInterruptedError) {
    return runFailure("interrupted", runtimeType);
  }
  if (error instanceof ProviderRunAdmissionUnavailableError) {
    const detail =
      error.cause instanceof LocalRuntimeAdmissionUnavailableError
        ? formatAdmissionUnavailableDetail(
            error.cause,
            "ProviderRunAdmissionUnavailableError",
          )
        : formatStructuredFailureDetail({
            stage: "runtime_admission",
            code: "runtime_not_ready",
            error: "ProviderRunAdmissionUnavailableError",
          });
    return runFailure("computer_unavailable", runtimeType, detail);
  }
  if (
    error instanceof ProviderRunStartError &&
    isRetryableAdmissionNotAdmitted(error.cause)
  ) {
    return runFailure(
      "computer_unavailable",
      options?.providerStarted ? runtimeType : undefined,
      formatStructuredFailureDetail({
        stage: "operation_admission",
        code: "EXECUTION_NOT_ADMITTED",
        error: "ProviderRunStartError",
      }),
    );
  }
  if (error instanceof StreamingAgentRunLimitError) {
    return runFailure(
      "response_too_large",
      runtimeType,
      formatStructuredFailureDetail({
        stage: "runtime_execution",
        code: "response_too_large",
        error: "StreamingAgentRunLimitError",
      }),
    );
  }
  const gatewayFailure = classifyRunnerGatewayRunFailure(error, runtimeType);
  if (gatewayFailure) {
    return gatewayFailure;
  }
  return runFailure(
    "unclassified",
    // A Run that definitely never started did not reach the Runtime, so
    // naming it would point the user at the wrong component.
    error instanceof ProviderRunStartError && !options?.providerStarted
      ? undefined
      : runtimeType,
    formatUnclassifiedErrorDetail(error),
  );
};

const formatUnclassifiedErrorDetail = (error: unknown): string | undefined => {
  if (error instanceof Error) {
    const cause =
      error instanceof ProviderRunStartError &&
      error.cause instanceof Error &&
      error.cause !== error
        ? error.cause
        : undefined;
    return formatStructuredErrorDetail(error, {
      stage:
        error instanceof ProviderRunStartError ? "run_start" : "run_execution",
      ...(cause ? { cause } : {}),
    });
  }
  return formatStructuredFailureDetail({
    stage: "run_execution",
    error: "non_error_thrown",
    type: typeof error,
  });
};

export const safeMcpContextError = (
  error: unknown,
  message: string,
): unknown =>
  containsMcpContextCredential(error) ? new Error(message) : error;

const containsMcpContextCredential = (value: unknown): boolean => {
  const seen = new Set<object>();
  const visit = (current: unknown): boolean => {
    if (typeof current === "string") {
      return /(?:mcp_ctx_|cli_ctx_)[A-Za-z0-9_-]{43}/u.test(current);
    }
    if (typeof current !== "object" || current === null || seen.has(current)) {
      return false;
    }
    seen.add(current);
    if (Array.isArray(current)) return current.some(visit);
    for (const property of Object.getOwnPropertyNames(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, property);
      if (descriptor && "value" in descriptor && visit(descriptor.value)) {
        return true;
      }
    }
    return false;
  };
  return visit(value);
};
