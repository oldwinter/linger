import type {
  SubscriptionProfileConfig,
  SubscriptionProfileRuntimeState,
} from "@linger/wire-contracts/runner-gateway/types";
import { isRecord } from "@linger/service-kit";
import { TeamHubRuntimeStateError } from "../executor/teamhub-runtime-state-client.js";

export interface TeamHubSubscriptionPoolSnapshot {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly profiles: readonly SubscriptionProfileConfig[];
}

export interface TeamHubSubscriptionPoolTelemetryReport {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly revision: number;
  readonly observedAt: string;
  readonly profiles: readonly SubscriptionProfileRuntimeState[];
}

export interface TeamHubSubscriptionPoolClient {
  fetchAuthoritativeConfig(
    computerId: string,
    signal?: AbortSignal,
  ): Promise<TeamHubSubscriptionPoolSnapshot>;
  reportTelemetry(
    report: TeamHubSubscriptionPoolTelemetryReport,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface TeamHubSubscriptionPoolClientOptions {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly fetch?: typeof fetch;
  readonly requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export function createTeamHubSubscriptionPoolClient(
  options: TeamHubSubscriptionPoolClientOptions,
): TeamHubSubscriptionPoolClient {
  const baseUrl = options.baseUrl.replace(/\/+$/u, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const requestJson = async (
    method: "GET" | "POST",
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timer.unref();
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${options.serviceToken}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: combinedSignal,
      });
      if (!response.ok) {
        let code: string | undefined;
        let message = `TeamHub subscription pool sync returned HTTP ${response.status}`;
        try {
          const parsed = (await response.json()) as unknown;
          if (isRecord(parsed) && isRecord(parsed.error)) {
            if (typeof parsed.error.code === "string") code = parsed.error.code;
            if (typeof parsed.error.message === "string") {
              message = parsed.error.message;
            }
          }
        } catch {
          // Non-JSON error bodies fall back to status text.
        }
        const retryable = response.status >= 500 || response.status === 429;
        throw new TeamHubRuntimeStateError(
          response.status,
          message,
          code,
          retryable,
        );
      }
      if (response.status === 204) return undefined;
      return (await response.json()) as unknown;
    } catch (error) {
      if (error instanceof TeamHubRuntimeStateError) throw error;
      throw new TeamHubRuntimeStateError(
        null,
        error instanceof Error
          ? error.message
          : "TeamHub subscription pool request failed",
        "TEAMHUB_UNREACHABLE",
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async fetchAuthoritativeConfig(computerId, signal) {
      const raw = await requestJson(
        "GET",
        `/internal/v1/local-computers/${encodeURIComponent(computerId)}/subscription-accounts`,
        undefined,
        signal,
      );
      if (
        !isRecord(raw) ||
        typeof raw.tenant_id !== "string" ||
        typeof raw.owner_actor_id !== "string" ||
        typeof raw.computer_id !== "string" ||
        !Array.isArray(raw.profiles)
      ) {
        throw new TeamHubRuntimeStateError(
          502,
          "Invalid authoritative subscription pool snapshot from TeamHub",
          "INVALID_SNAPSHOT",
          false,
        );
      }
      const profiles: SubscriptionProfileConfig[] = [];
      for (const item of raw.profiles) {
        if (
          !isRecord(item) ||
          typeof item.id !== "string" ||
          typeof item.runtime !== "string" ||
          typeof item.label !== "string" ||
          typeof item.priority !== "number" ||
          typeof item.enabled !== "boolean"
        ) {
          continue;
        }
        profiles.push({
          id: item.id,
          runtime: item.runtime as SubscriptionProfileConfig["runtime"],
          label: item.label,
          ...(typeof item.home_dir === "string" && item.home_dir.length > 0
            ? { home_dir: item.home_dir }
            : {}),
          ...(typeof item.config_ref === "string" && item.config_ref.length > 0
            ? { config_ref: item.config_ref }
            : {}),
          priority: item.priority,
          enabled: item.enabled,
        });
      }
      return {
        tenantId: raw.tenant_id,
        ownerActorId: raw.owner_actor_id,
        computerId: raw.computer_id,
        profiles,
      };
    },

    async reportTelemetry(report, signal) {
      await requestJson(
        "POST",
        `/internal/v1/local-computers/${encodeURIComponent(report.computerId)}/subscription-accounts/telemetry`,
        {
          tenant_id: report.tenantId,
          owner_actor_id: report.ownerActorId,
          revision: report.revision,
          observed_at: report.observedAt,
          profiles: report.profiles,
        },
        signal,
      );
    },
  };
}
