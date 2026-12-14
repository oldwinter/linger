import { RunnerGatewayError } from "./runner-operation.js";

export class AgentRunnerDesiredStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentRunnerDesiredStateError";
  }
}

export class LocalComputerPlacementError extends Error {
  constructor(message = "Local Computer is unavailable") {
    super(message);
    this.name = "LocalComputerPlacementError";
  }
}

export class LocalComputerOfflineError extends LocalComputerPlacementError {
  constructor(message = "Local Computer is offline") {
    super(message);
    this.name = "LocalComputerOfflineError";
  }
}

/** A new-runtime admission diagnostic, not proof that an active Turn stopped. */
export class LocalRuntimeAdmissionUnavailableError extends LocalComputerOfflineError {
  readonly diagnosticStatus?: string;
  readonly diagnosticCode?: string;

  constructor(
    message = "Local Computer runtime is unavailable",
    details?: {
      readonly diagnosticStatus?: string;
      readonly diagnosticCode?: string;
    },
  ) {
    super(message);
    this.name = "LocalRuntimeAdmissionUnavailableError";
    if (details?.diagnosticStatus) {
      this.diagnosticStatus = details.diagnosticStatus;
    }
    if (details?.diagnosticCode) {
      this.diagnosticCode = details.diagnosticCode;
    }
  }
}

export class LocalAgentRunnerReadinessError extends LocalComputerPlacementError {
  constructor(message = "Local Agent Runner is not ready") {
    super(message);
    this.name = "LocalAgentRunnerReadinessError";
  }
}

export class RunnerWorkspaceGrantUnavailableError extends RunnerGatewayError {
  readonly code = "workspace_grant_missing";

  constructor(message = "Runner workspace grant is unavailable") {
    super(message);
    this.name = "RunnerWorkspaceGrantUnavailableError";
  }
}

export class RunnerWorkspaceGrantReadOnlyError extends RunnerGatewayError {
  readonly code = "workspace_grant_read_only";

  constructor(message = "Runner workspace grant is read-only") {
    super(message);
    this.name = "RunnerWorkspaceGrantReadOnlyError";
  }
}
