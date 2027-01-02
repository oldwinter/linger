import { isRecord } from "@linger/service-kit";
import type { Context } from "hono";
import { RuntimeExecutionError } from "../provider.js";
import {
  isSupportedLocalRuntimeType,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalComputerPlacementError,
  LocalLookAroundProbeError,
  LocalLookAroundSweepError,
  type LocalComputerManagement,
} from "../../runner-gateway/local-computer-management.js";
import {
  MAX_LOOK_AROUND_PROBE_SCOPE_REPOS,
  MAX_LOOK_AROUND_PROBE_TIMEOUT_MS,
  MIN_LOOK_AROUND_PROBE_TIMEOUT_MS,
} from "../../runner-gateway/runner-look-around-probe.js";
import {
  DEFAULT_LOOK_AROUND_MAX_DURATION_SEC,
  MAX_LOOK_AROUND_MAX_DURATION_SEC,
  MIN_LOOK_AROUND_MAX_DURATION_SEC,
} from "../../runner-gateway/runner-look-around.js";

const LOOK_AROUND_MAX_BODY_BYTES = 256 * 1024;

type LookAroundHttpStatus = 400 | 403 | 404 | 409 | 429 | 502 | 503 | 504;

export interface LookAroundHttpDeps {
  readonly localComputerManagement: LocalComputerManagement | undefined;
  readonly readJsonBody: (
    context: Context,
    maxBytes?: number,
  ) => Promise<unknown>;
  readonly pathId: (context: Context, name: string) => string;
  readonly createHttpError: (
    status: LookAroundHttpStatus,
    code: string,
    message: string,
  ) => Error;
  readonly isHttpError: (error: unknown) => boolean;
  readonly requireManagement: (
    management: LocalComputerManagement | undefined,
  ) => LocalComputerManagement;
  readonly writeJson: (
    context: Context,
    status: 200 | 201,
    value: unknown,
  ) => Response;
}

const isValidId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= 64 &&
  /^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value);

const isValidTimestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

const QUOTA_ERROR_CODES = new Set([
  "QUOTA_EXCEEDED",
  "RATE_LIMITED",
  "USAGE_LIMITED",
  "MODEL_RATE_LIMITED",
]);

const parseLookAroundSweepRequest = (
  value: unknown,
  createHttpError: LookAroundHttpDeps["createHttpError"],
) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "run_id",
          "agent_id",
          "runtime_type",
          "runtime_override",
          "model_id",
          "model_override",
          "reasoning_effort",
          "reasoning_effort_override",
          "workspace_grant_id",
          "assignment_revision",
          "policy_mode",
          "prompt",
          "max_duration_sec",
        ].includes(key),
    )
  ) {
    throw createHttpError(
      400,
      "LOOK_AROUND_INVALID_REQUEST",
      "Look Around sweep request is invalid",
    );
  }
  if (value.policy_mode !== "read_only_sweep") {
    throw createHttpError(
      400,
      "LOOK_AROUND_POLICY_MODE_INVALID",
      'Look Around sweeps require policy_mode "read_only_sweep"',
    );
  }
  if (
    !isValidId(value.run_id) ||
    !isValidId(value.agent_id) ||
    typeof value.runtime_type !== "string" ||
    !isSupportedLocalRuntimeType(value.runtime_type) ||
    (value.runtime_override !== undefined &&
      (typeof value.runtime_override !== "string" ||
        !isSupportedLocalRuntimeType(value.runtime_override))) ||
    typeof value.model_id !== "string" ||
    value.model_id.trim().length === 0 ||
    value.model_id.length > 256 ||
    (value.model_override !== undefined &&
      (typeof value.model_override !== "string" ||
        value.model_override.length > 256)) ||
    (value.reasoning_effort !== undefined &&
      (typeof value.reasoning_effort !== "string" ||
        value.reasoning_effort.length > 64)) ||
    (value.reasoning_effort_override !== undefined &&
      (typeof value.reasoning_effort_override !== "string" ||
        value.reasoning_effort_override.length > 64)) ||
    typeof value.workspace_grant_id !== "string" ||
    value.workspace_grant_id.trim().length === 0 ||
    value.workspace_grant_id.length > 128 ||
    !Number.isInteger(value.assignment_revision) ||
    (value.assignment_revision as number) < 0 ||
    typeof value.prompt !== "string" ||
    value.prompt.trim().length === 0 ||
    value.prompt.length > 200_000 ||
    (value.max_duration_sec !== undefined &&
      (!Number.isInteger(value.max_duration_sec) ||
        (value.max_duration_sec as number) < MIN_LOOK_AROUND_MAX_DURATION_SEC ||
        (value.max_duration_sec as number) > MAX_LOOK_AROUND_MAX_DURATION_SEC))
  ) {
    throw createHttpError(
      400,
      "LOOK_AROUND_INVALID_REQUEST",
      "Look Around sweep request fields are invalid",
    );
  }
  return {
    run_id: value.run_id,
    agent_id: value.agent_id,
    runtime_type: value.runtime_type,
    ...(typeof value.runtime_override === "string"
      ? { runtime_override: value.runtime_override }
      : {}),
    model_id: value.model_id.trim(),
    ...(typeof value.model_override === "string" &&
    value.model_override.trim().length > 0
      ? { model_override: value.model_override.trim() }
      : {}),
    ...(typeof value.reasoning_effort === "string" &&
    value.reasoning_effort.trim().length > 0
      ? { reasoning_effort: value.reasoning_effort.trim() }
      : {}),
    ...(typeof value.reasoning_effort_override === "string" &&
    value.reasoning_effort_override.trim().length > 0
      ? { reasoning_effort_override: value.reasoning_effort_override.trim() }
      : {}),
    workspace_grant_id: value.workspace_grant_id.trim(),
    assignment_revision: value.assignment_revision as number,
    policy_mode: "read_only_sweep" as const,
    prompt: value.prompt,
    max_duration_sec:
      typeof value.max_duration_sec === "number"
        ? value.max_duration_sec
        : DEFAULT_LOOK_AROUND_MAX_DURATION_SEC,
  };
};

const parseLookAroundProbeRequest = (
  value: unknown,
  createHttpError: LookAroundHttpDeps["createHttpError"],
) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "workspace_grant_id",
          "scope_repos",
          "check_wake",
          "include_gh",
          "timeout_ms",
          "expires_at",
        ].includes(key),
    ) ||
    typeof value.workspace_grant_id !== "string" ||
    value.workspace_grant_id.trim().length === 0 ||
    value.workspace_grant_id.length > 128 ||
    (value.scope_repos !== undefined &&
      (!Array.isArray(value.scope_repos) ||
        value.scope_repos.length > MAX_LOOK_AROUND_PROBE_SCOPE_REPOS ||
        value.scope_repos.some(
          (entry) =>
            typeof entry !== "string" ||
            entry.trim().length === 0 ||
            entry.length > 200,
        ))) ||
    (value.check_wake !== undefined && typeof value.check_wake !== "boolean") ||
    (value.include_gh !== undefined && typeof value.include_gh !== "boolean") ||
    (value.timeout_ms !== undefined &&
      (!Number.isInteger(value.timeout_ms) ||
        (value.timeout_ms as number) < MIN_LOOK_AROUND_PROBE_TIMEOUT_MS ||
        (value.timeout_ms as number) > MAX_LOOK_AROUND_PROBE_TIMEOUT_MS)) ||
    (value.expires_at !== undefined && !isValidTimestamp(value.expires_at))
  ) {
    throw createHttpError(
      400,
      "LOOK_AROUND_PROBE_INVALID",
      "Look Around probe request is invalid",
    );
  }
  return {
    workspace_grant_id: value.workspace_grant_id.trim(),
    ...(Array.isArray(value.scope_repos)
      ? { scope_repos: value.scope_repos.map((entry: string) => entry.trim()) }
      : {}),
    ...(typeof value.check_wake === "boolean"
      ? { check_wake: value.check_wake }
      : {}),
    ...(typeof value.include_gh === "boolean"
      ? { include_gh: value.include_gh }
      : {}),
    ...(typeof value.timeout_ms === "number"
      ? { timeout_ms: value.timeout_ms }
      : {}),
    ...(typeof value.expires_at === "string"
      ? { expires_at: value.expires_at }
      : {}),
  };
};

const lookAroundProbeHttpStatus = (code: string): LookAroundHttpStatus => {
  switch (code) {
    case "LOOK_AROUND_PROBE_FORBIDDEN":
      return 403;
    case "LOOK_AROUND_PROBE_INVALID":
      return 400;
    case "LOOK_AROUND_PROBE_GRANT_UNAVAILABLE":
    case "LOOK_AROUND_PROBE_UNSUPPORTED":
      return 409;
    case "LOOK_AROUND_PROBE_TIMEOUT":
    case "LOOK_AROUND_PROBE_EXPIRED":
      return 504;
    default:
      return 502;
  }
};

const mapLookAroundProbeError = (
  error: unknown,
  deps: LookAroundHttpDeps,
): Error => {
  if (deps.isHttpError(error)) return error as Error;
  if (error instanceof LocalComputerOfflineError) {
    return deps.createHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      "Local Computer is offline",
    );
  }
  if (error instanceof LocalComputerNotFoundError) {
    return deps.createHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      "Local Computer was not found",
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return deps.createHttpError(
      409,
      "LOOK_AROUND_PROBE_UNSUPPORTED",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local Computer Look Around probe failed");
};

const mapLookAroundSweepError = (
  error: unknown,
  deps: LookAroundHttpDeps,
): Error => {
  if (deps.isHttpError(error)) return error as Error;
  if (error instanceof LocalComputerOfflineError) {
    return deps.createHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      "Local Computer is offline",
    );
  }
  if (error instanceof LocalComputerNotFoundError) {
    return deps.createHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      "Local Computer was not found",
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return deps.createHttpError(409, "LOOK_AROUND_UNSUPPORTED", error.message);
  }
  if (error instanceof LocalComputerPlacementError) {
    return deps.createHttpError(
      409,
      "LOCAL_COMPUTER_PLACEMENT_ERROR",
      error.message,
    );
  }
  if (error instanceof LocalLookAroundSweepError) {
    if (error.code === "LOOK_AROUND_POLICY_MODE_INVALID") {
      return deps.createHttpError(400, error.code, error.message);
    }
    if (error.code === "LOOK_AROUND_PRIVACY_BLOCKED") {
      return deps.createHttpError(403, error.code, error.message);
    }
    if (error.code === "LOOK_AROUND_RUNTIME_UNSUPPORTED") {
      return deps.createHttpError(409, error.code, error.message);
    }
    if (error.code === "LOOK_AROUND_LOCAL_YIELDED") {
      return deps.createHttpError(503, error.code, error.message);
    }
    if (error.code === "LOOK_AROUND_TIMEOUT") {
      return deps.createHttpError(504, error.code, error.message);
    }
    return deps.createHttpError(502, error.code, error.message);
  }
  if (error instanceof RuntimeExecutionError) {
    const normalizedCode = error.failure.code.toUpperCase();
    if (QUOTA_ERROR_CODES.has(normalizedCode)) {
      return deps.createHttpError(429, normalizedCode, error.message);
    }
    return deps.createHttpError(
      502,
      "LOOK_AROUND_EXECUTION_FAILED",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Look Around sweep execution failed");
};

export const handleLocalComputerLookAroundProbe = async (
  deps: LookAroundHttpDeps,
  context: Context,
): Promise<Response> => {
  const available = deps.requireManagement(deps.localComputerManagement);
  if (!available.probeLookAround) {
    throw deps.createHttpError(
      503,
      "LOOK_AROUND_PROBE_UNAVAILABLE",
      "Look Around Stage-0 probe is unavailable",
    );
  }
  const body = parseLookAroundProbeRequest(
    await deps.readJsonBody(context),
    deps.createHttpError,
  );
  try {
    const outcome = await available.probeLookAround({
      tenantId: deps.pathId(context, "tenantId"),
      ownerActorId: deps.pathId(context, "ownerActorId"),
      computerId: deps.pathId(context, "computerId"),
      workspaceGrantId: body.workspace_grant_id,
      ...(body.scope_repos ? { scopeRepos: body.scope_repos } : {}),
      ...(body.check_wake !== undefined ? { checkWake: body.check_wake } : {}),
      ...(body.include_gh !== undefined ? { includeGh: body.include_gh } : {}),
      ...(body.timeout_ms !== undefined ? { timeoutMs: body.timeout_ms } : {}),
      ...(body.expires_at ? { expiresAt: body.expires_at } : {}),
      signal: context.req.raw.signal,
    });
    return deps.writeJson(context, 200, outcome);
  } catch (error) {
    if (error instanceof LocalLookAroundProbeError) {
      context.header("cache-control", "no-store");
      context.status(lookAroundProbeHttpStatus(error.code));
      return context.json({
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
        },
      });
    }
    throw mapLookAroundProbeError(error, deps);
  }
};

export const handleLocalComputerLookAroundRun = async (
  deps: LookAroundHttpDeps,
  context: Context,
): Promise<Response> => {
  const available = deps.requireManagement(deps.localComputerManagement);
  if (!available.runLookAroundSweep) {
    throw deps.createHttpError(
      503,
      "LOOK_AROUND_UNAVAILABLE",
      "Look Around dispatch is unavailable",
    );
  }
  const body = parseLookAroundSweepRequest(
    await deps.readJsonBody(context, LOOK_AROUND_MAX_BODY_BYTES),
    deps.createHttpError,
  );
  try {
    const result = await available.runLookAroundSweep({
      tenantId: deps.pathId(context, "tenantId"),
      ownerActorId: deps.pathId(context, "ownerActorId"),
      computerId: deps.pathId(context, "computerId"),
      agentId: body.agent_id,
      runId: body.run_id,
      runtimeType: body.runtime_type,
      ...(body.runtime_override
        ? { runtimeOverride: body.runtime_override }
        : {}),
      modelId: body.model_id,
      ...(body.model_override ? { modelOverride: body.model_override } : {}),
      ...(body.reasoning_effort
        ? { reasoningEffort: body.reasoning_effort }
        : {}),
      ...(body.reasoning_effort_override
        ? { reasoningEffortOverride: body.reasoning_effort_override }
        : {}),
      workspaceGrantId: body.workspace_grant_id,
      assignmentRevision: body.assignment_revision,
      policyMode: body.policy_mode,
      prompt: body.prompt,
      maxDurationSec: body.max_duration_sec,
      signal: context.req.raw.signal,
    });
    return deps.writeJson(context, 200, {
      run_id: result.runId,
      operation_id: result.operationId,
      final_response: result.finalResponse,
    });
  } catch (error) {
    if (
      error instanceof RuntimeExecutionError &&
      QUOTA_ERROR_CODES.has(error.failure.code.toUpperCase()) &&
      error.failure.quota_resets_at
    ) {
      const resetsAtMs = Date.parse(error.failure.quota_resets_at);
      if (Number.isFinite(resetsAtMs) && resetsAtMs > Date.now()) {
        context.header(
          "retry-after",
          String(Math.max(1, Math.ceil((resetsAtMs - Date.now()) / 1_000))),
        );
      }
    }
    throw mapLookAroundSweepError(error, deps);
  }
};
