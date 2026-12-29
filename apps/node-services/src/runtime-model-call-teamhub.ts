import { isRecord } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";
import type {
  ModelInvoke,
  ModelInvoked,
} from "@linger/wire-contracts/runner-gateway/types";
import { createTeamHubAgentRuntimeStateClient } from "@linger/wire-contracts/teamhub-internal/client";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";

import type { ModelCallKind } from "./model-tasks.js";
import {
  hasNonZeroUsageCounts,
  normalizeModelInvokeUsageToRunUsage,
  reportStandaloneUsageTotals,
} from "./usage-totals.js";

type AnotherMePlacement = components["schemas"]["AnotherMePlacement"];

export type LocalRuntimeType =
  | "codex"
  | "claude"
  | "pi"
  | "antigravity"
  | "acp"
  | "gemini"
  | "cursor"
  | "opencode"
  | "hermes"
  | "dsh";

export interface ModelOwner {
  readonly tenantId: string;
  readonly ownerActorId: string;
}

export type SystemWorkloadKind =
  | "wiki"
  | "wiki_lint"
  | "memory"
  | "agent_memory"
  | "profile_insight"
  | "personal_pulse"
  | "voice"
  | "approval"
  | "look_around"
  | "triage"
  | "routine_default";

export type WorkloadReasoningEffort = "none" | "low" | "medium" | "high";

export interface WorkloadRouteOverride {
  readonly computerId: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model?: string;
  readonly reasoningEffort?: WorkloadReasoningEffort;
  readonly temperature?: number;
}

/** Where an Agent runs; the Daemon refuses a call for a locally stopped Agent. */
export interface ModelPlacement extends ModelOwner {
  /** The Agent Service Agent id. */
  readonly agentId: string;
  readonly computerId: string;
  readonly runtimeType: LocalRuntimeType;
  /** The model configured for this Agent on its local Runtime. */
  readonly model?: string;
  /** Optional reasoning effort configured on a custom workload route. */
  readonly reasoningEffort?: WorkloadReasoningEffort;
  /** Optional explicit sampling temperature configured on a custom workload route. */
  readonly temperature?: number;
  /** The Another Me's own actor; TeamHub placements always carry it. */
  readonly agentActorId?: string;
  /** Optional per-workload routing overrides configured by the Human. */
  readonly workloadOverrides?: Readonly<
    Partial<Record<SystemWorkloadKind, WorkloadRouteOverride>>
  >;
}

/** Placements of active Another Me Agents; with an owner, only that owner's. */
export type AnotherMePlacementSource = (
  owner: ModelOwner | undefined,
  signal?: AbortSignal,
) => Promise<readonly ModelPlacement[]>;

/** Why a background call failed, as its Human is told. */
export type BackgroundFailureReason =
  | "runtime_incompatible"
  | "runtime_auth_required"
  | "runtime_unavailable"
  | "unknown";

/** How one background call that ran on an Another Me's Computer ended. */
export interface BackgroundCallOutcome {
  readonly tenantId: string;
  readonly agentActorId: string;
  readonly kind: ModelCallKind;
  /** Absent for a completed call. */
  readonly failure?: BackgroundFailureReason;
  /** Structured Daemon failure code (for example `local_model_standby`) when present. */
  readonly failureCode?: ModelInvoked["failure_code"];
}

/** One Runtime invocation's token usage passed to usage accounting. */
export interface ModelCallUsageReport {
  readonly kind: string;
  readonly runtimeType: ModelInvoke["runtime_type"];
  readonly model?: string;
  readonly outcome: ModelInvoked["outcome"];
  readonly usage: NonNullable<ModelInvoked["usage"]>;
  readonly tenantId?: string;
}

/** How long a placement lookup may wait before failing as unavailable. */
const PLACEMENT_TIMEOUT_MS = 10_000;

/** Active Another Me placements read from TeamHub. */
export function createTeamHubAnotherMePlacementSource(options: {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}): AnotherMePlacementSource {
  const timeoutMs = options.timeoutMs ?? PLACEMENT_TIMEOUT_MS;
  const client = createTeamHubAgentRuntimeStateClient({
    baseUrl: options.baseUrl,
    serviceToken: options.serviceToken,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return async (owner, signal) => {
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const response = await client.listAnotherMePlacements(owner, requestSignal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(
        `TeamHub Another Me placements request failed (${response.status})`,
      );
    }
    const body: unknown = await response.json();
    return (isRecord(body) && Array.isArray(body.items) ? body.items : [])
      .filter(isPlacementItem)
      .map((item) => {
        const workloadOverrides = parseWorkloadOverrides(
          item.workload_overrides,
        );
        return {
          tenantId: item.tenant_id,
          ownerActorId: item.owner_actor_id,
          agentId: item.agent_id,
          computerId: item.computer_id,
          runtimeType: item.local_runtime_type,
          ...(typeof item.runtime_model === "string" && item.runtime_model
            ? { model: item.runtime_model }
            : {}),
          agentActorId: item.agent_actor_id,
          ...(workloadOverrides ? { workloadOverrides } : {}),
        };
      });
  };
}

/** How long a background outcome report may take before it is dropped. */
const BACKGROUND_REPORT_TIMEOUT_MS = 10_000;

/** Sends each background call's outcome to TeamHub, which counts an Another
 * Me's failures in a row for its Human. Nobody waits on a report: a failed
 * one, including a TeamHub that predates the route, only logs a warning. */
export function createTeamHubBackgroundOutcomeReporter(options: {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly logger: Pick<JsonLogger, "log">;
  readonly fetch?: typeof fetch;
}): (outcome: BackgroundCallOutcome) => void {
  const client = createTeamHubAgentRuntimeStateClient({
    baseUrl: options.baseUrl,
    serviceToken: options.serviceToken,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return (outcome) => {
    const failed = (fields: Record<string, unknown>) =>
      options.logger.log("warn", "model_call.background_report_failed", {
        kind: outcome.kind,
        agent_actor_id: outcome.agentActorId,
        ...fields,
      });
    client
      .recordAnotherMeBackgroundCall(
        {
          tenant_id: outcome.tenantId,
          agent_actor_id: outcome.agentActorId,
          outcome: outcome.failure ? "failed" : "completed",
          ...(outcome.failure ? { reason: outcome.failure } : {}),
        },
        AbortSignal.timeout(BACKGROUND_REPORT_TIMEOUT_MS),
      )
      .then(
        (response) => {
          // A body that already errored rejects its cancel.
          void response.body?.cancel().catch(() => undefined);
          if (!response.ok) failed({ status: response.status });
        },
        (error: unknown) => failed({ error }),
      );
  };
}

/**
 * Reports each Runtime model-call attempt's token usage to TeamHub's standalone
 * agent_usage_totals endpoint. Nobody waits on a report; failures only log a
 * warning.
 */
export function createTeamHubModelCallUsageReporter(options: {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly logger: Pick<JsonLogger, "log">;
  readonly fetch?: typeof fetch;
}): (report: ModelCallUsageReport) => void {
  const client = createTeamHubAgentRuntimeStateClient({
    baseUrl: options.baseUrl,
    serviceToken: options.serviceToken,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return (report) => {
    const entry = normalizeModelInvokeUsageToRunUsage(
      report.runtimeType,
      report.model,
      report.usage,
    );
    if (!hasNonZeroUsageCounts(entry)) return;
    void reportStandaloneUsageTotals({
      client,
      logger: options.logger,
      failureEvent: "model_call.usage_report_failed",
      runtimeType: report.runtimeType,
      entry,
      ...(report.tenantId ? { tenantId: report.tenantId } : {}),
      ...(report.tenantId && report.kind ? { workloadKind: report.kind } : {}),
      logFields: { kind: report.kind, outcome: report.outcome },
    });
  };
}

const SYSTEM_WORKLOAD_KINDS: ReadonlySet<SystemWorkloadKind> = new Set([
  "wiki",
  "wiki_lint",
  "memory",
  "agent_memory",
  "profile_insight",
  "personal_pulse",
  "voice",
  "approval",
  "look_around",
  "triage",
  "routine_default",
]);

function isLocalRuntimeType(value: unknown): value is LocalRuntimeType {
  return (
    value === "codex" ||
    value === "claude" ||
    value === "pi" ||
    value === "antigravity" ||
    value === "acp" ||
    value === "gemini" ||
    value === "cursor" ||
    value === "opencode" ||
    value === "hermes" ||
    value === "dsh"
  );
}

function isWorkloadReasoningEffort(
  value: unknown,
): value is WorkloadReasoningEffort {
  return (
    value === "none" ||
    value === "low" ||
    value === "medium" ||
    value === "high"
  );
}

function parseWorkloadOverrides(
  value: unknown,
):
  | Readonly<Partial<Record<SystemWorkloadKind, WorkloadRouteOverride>>>
  | undefined {
  if (!isRecord(value)) return undefined;
  const parsed: Partial<Record<SystemWorkloadKind, WorkloadRouteOverride>> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (!SYSTEM_WORKLOAD_KINDS.has(key as SystemWorkloadKind) || !isRecord(raw))
      continue;
    if (
      typeof raw.computer_id !== "string" ||
      !raw.computer_id ||
      !isLocalRuntimeType(raw.local_runtime_type)
    )
      continue;
    const model =
      typeof raw.runtime_model === "string" && raw.runtime_model.trim()
        ? raw.runtime_model.trim()
        : undefined;
    const reasoningEffort = isWorkloadReasoningEffort(
      raw.runtime_reasoning_effort,
    )
      ? raw.runtime_reasoning_effort
      : undefined;
    const temperature =
      typeof raw.runtime_temperature === "number" &&
      Number.isFinite(raw.runtime_temperature) &&
      raw.runtime_temperature >= 0 &&
      raw.runtime_temperature <= 2
        ? Math.round(raw.runtime_temperature * 100) / 100
        : undefined;
    parsed[key as SystemWorkloadKind] = {
      computerId: raw.computer_id,
      runtimeType: raw.local_runtime_type,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    };
    count += 1;
  }
  return count > 0 ? parsed : undefined;
}

function isPlacementItem(item: unknown): item is AnotherMePlacement {
  return (
    isRecord(item) &&
    typeof item.tenant_id === "string" &&
    typeof item.owner_actor_id === "string" &&
    typeof item.agent_id === "string" &&
    typeof item.agent_actor_id === "string" &&
    typeof item.computer_id === "string" &&
    isLocalRuntimeType(item.local_runtime_type)
  );
}
