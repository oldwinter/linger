import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

export type ManagedSetupRuntime = components["schemas"]["ManagedSetupRuntime"];
export type RuntimeSetupAction = components["schemas"]["RuntimeSetupAction"];
export type RuntimeSetupLoginMethod =
  components["schemas"]["RuntimeSetupLoginMethod"];
export type RuntimeSetupStatus = components["schemas"]["RuntimeSetupStatus"];

const setupPhases = new Set<RuntimeSetupStatus["phase"]>([
  "idle",
  "installing",
  "installed",
  "awaiting_oauth",
  "completing",
  "ready",
  "failed",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readOptionalStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error("Invalid runtime setup status");
  }
  return value;
}

function readOptionalError(
  raw: unknown,
): RuntimeSetupStatus["error"] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error("Invalid runtime setup status");
  }
  const code = readOptionalStringField(raw, "code");
  const message = readOptionalStringField(raw, "message");
  return {
    ...(raw as unknown as NonNullable<RuntimeSetupStatus["error"]>),
    code: code ?? "",
    message: message ?? "",
    retryable: Boolean(raw.retryable),
  };
}

function readOptionalProgress(
  raw: unknown,
): RuntimeSetupStatus["progress"] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (
    !isPlainObject(raw) ||
    typeof raw.completed !== "number" ||
    !Number.isFinite(raw.completed)
  ) {
    throw new Error("Invalid runtime setup status");
  }
  if (
    raw.total !== undefined &&
    raw.total !== null &&
    (typeof raw.total !== "number" || !Number.isFinite(raw.total))
  ) {
    throw new Error("Invalid runtime setup status");
  }
  return {
    completed: raw.completed,
    ...(typeof raw.total === "number" ? { total: raw.total } : {}),
  };
}

export function validateSetupStatus(status: unknown): RuntimeSetupStatus {
  if (
    !isPlainObject(status) ||
    typeof status.phase !== "string" ||
    !setupPhases.has(status.phase as RuntimeSetupStatus["phase"])
  ) {
    throw new Error("Invalid runtime setup status");
  }
  const authUrl = readOptionalStringField(status, "auth_url");
  const userCode = readOptionalStringField(status, "user_code");
  const error = readOptionalError(status.error);
  const progress = readOptionalProgress(status.progress);

  return {
    ...(status as unknown as RuntimeSetupStatus),
    phase: status.phase as RuntimeSetupStatus["phase"],
    ...(authUrl !== undefined
      ? { auth_url: authUrl }
      : { auth_url: undefined }),
    ...(userCode !== undefined
      ? { user_code: userCode }
      : { user_code: undefined }),
    accepts_code:
      typeof status.accepts_code === "boolean"
        ? status.accepts_code
        : undefined,
    error,
    progress,
  };
}

export function isManagedSetupRuntime(
  runtime: TeamHubLocalRuntimeType,
): runtime is ManagedSetupRuntime {
  return (
    runtime === "codex" || runtime === "claude" || runtime === "antigravity"
  );
}

export function getLocalComputerRuntimeSetup(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runtimeType: ManagedSetupRuntime,
  signal?: AbortSignal,
): Promise<RuntimeSetupStatus> {
  return teamHubData(
    client.api.GET(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup/{runtimeType}",
      {
        params: { path: { tenantId, computerId, runtimeType } },
        signal,
      },
    ),
  ).then(validateSetupStatus);
}

export interface RuntimeSetupActionOptions {
  readonly method?: RuntimeSetupLoginMethod;
  readonly code?: string;
}

export function actOnLocalComputerRuntimeSetup(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runtime: ManagedSetupRuntime,
  action: RuntimeSetupAction,
  options?: RuntimeSetupActionOptions,
  signal?: AbortSignal,
): Promise<RuntimeSetupStatus> {
  return teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      {
        params: { path: { tenantId, computerId } },
        body: {
          runtime,
          action,
          ...(options?.method ? { method: options.method } : {}),
          ...(options?.code ? { code: options.code } : {}),
        },
        signal,
      },
    ),
  ).then(validateSetupStatus);
}
