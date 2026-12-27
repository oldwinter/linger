// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import { isRecord } from "@linger/service-kit";
import type { TeamHubAgentCallbackFetch } from "@linger/wire-contracts/teamhub-internal/client";

import {
  isTeamHubNotFound,
  type TeamHubRuntimeStateClient,
} from "../../executor/teamhub-runtime-state-client.js";
import type { AgentLogger } from "../../observability/agent-log.js";
import type {
  SoulGrowthAuthorizationResolver,
  SoulGrowthResolvedAgentMetadata,
  SoulGrowthScopeOwnershipDecision,
} from "./service.js";
import {
  isValidSoulGrowthAgentId,
  isValidSoulGrowthTenantId,
} from "./traits-md.js";

const DEFAULT_RESOLVER_TIMEOUT_MS = 10_000;

interface AnotherMePlacementRecord {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly agentId: string;
  readonly computerId: string;
  readonly runtimeModel?: string;
}

export interface CreateSoulGrowthAuthorizationResolverOptions {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly runtimeStateClient: Pick<TeamHubRuntimeStateClient, "getConfig">;
  readonly fetch?: TeamHubAgentCallbackFetch;
  readonly requestTimeoutMs?: number;
  readonly logger?: Pick<AgentLogger, "log">;
}

function buildAnotherMePlacementsUrl(baseUrl: string, tenantId: string): URL {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("TeamHub base URL must use HTTP or HTTPS");
  }
  url.search = "";
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/v0/agent-runtime/another-me-placements`;
  url.searchParams.set("tenant_id", tenantId);
  return url;
}

function parseAnotherMePlacement(
  item: unknown,
  expectedTenantId: string,
): AnotherMePlacementRecord | undefined {
  if (!isRecord(item)) return undefined;
  if (
    typeof item.tenant_id !== "string" ||
    item.tenant_id !== expectedTenantId ||
    typeof item.owner_actor_id !== "string" ||
    !item.owner_actor_id.trim() ||
    typeof item.agent_id !== "string" ||
    !item.agent_id.trim() ||
    typeof item.computer_id !== "string" ||
    !item.computer_id.trim()
  ) {
    return undefined;
  }
  const runtimeModel =
    typeof item.runtime_model === "string" && item.runtime_model.trim()
      ? item.runtime_model.trim()
      : undefined;
  return {
    tenantId: item.tenant_id,
    ownerActorId: item.owner_actor_id.trim(),
    agentId: item.agent_id.trim(),
    computerId: item.computer_id.trim(),
    ...(runtimeModel ? { runtimeModel } : {}),
  };
}

/**
 * Production read-only TeamHub authorization & metadata resolver for
 * `SoulGrowthService`. Verifies fresh-install tenant/agent ownership fail-closed
 * before any sidecar files exist on disk, enforces strict case-sensitive
 * tenant matching, and hydrates `ownerActorId` + `agentInstructions` for
 * cold-start reflection guardrails.
 */
export function createSoulGrowthAuthorizationResolver(
  options: CreateSoulGrowthAuthorizationResolverOptions,
): SoulGrowthAuthorizationResolver {
  const fetchRequest = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_RESOLVER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("requestTimeoutMs must be a positive safe integer");
  }

  const listTenantAnotherMePlacements = async (
    tenantId: string,
  ): Promise<readonly AnotherMePlacementRecord[]> => {
    const url = buildAnotherMePlacementsUrl(options.baseUrl, tenantId);
    const response = await fetchRequest(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${options.serviceToken}`,
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `TeamHub another-me-placements returned HTTP ${String(response.status)}`,
      );
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.items)) {
      return [];
    }
    const matches: AnotherMePlacementRecord[] = [];
    for (const item of body.items) {
      const parsed = parseAnotherMePlacement(item, tenantId);
      if (parsed) matches.push(parsed);
    }
    return matches;
  };

  const checkTenantAgent = async (
    tenantId: string,
    agentId: string,
  ): Promise<SoulGrowthScopeOwnershipDecision> => {
    if (
      !isValidSoulGrowthTenantId(tenantId) ||
      !isValidSoulGrowthAgentId(agentId)
    ) {
      return { status: "not_found" };
    }

    if (agentId === "anotherme") {
      try {
        const placements = await listTenantAnotherMePlacements(tenantId);
        const primary = placements[0];
        if (!primary) {
          return { status: "not_found" };
        }

        let agentName: string | undefined;
        let agentInstructions: string | undefined;
        let ownerActorId = primary.ownerActorId;
        let computerId = primary.computerId;
        let localModel = primary.runtimeModel;

        try {
          const snapshot = await options.runtimeStateClient.getConfig(
            primary.agentId,
            undefined,
            AbortSignal.timeout(timeoutMs),
          );
          if (snapshot.tenant_id === tenantId) {
            agentName = snapshot.agent.name || undefined;
            agentInstructions = snapshot.agent.instructions;
            ownerActorId =
              ownerActorId || snapshot.runtime.placement.owner_actor_id;
            computerId = computerId || snapshot.runtime.placement.computer_id;
            localModel = localModel ?? snapshot.runtime.model;
          }
        } catch (error) {
          options.logger?.log(
            "warn",
            "soul_growth.anotherme_config_hydration_failed",
            {
              tenant_id: tenantId,
              raw_agent_id: primary.agentId,
              error,
            },
          );
        }

        const metadata: SoulGrowthResolvedAgentMetadata = {
          rawAgentId: primary.agentId,
          agentType: "anotherme",
          ownerActorId,
          computerId,
          ...(agentName ? { agentName } : {}),
          ...(agentInstructions !== undefined ? { agentInstructions } : {}),
          ...(localModel ? { localModel } : {}),
        };
        return { status: "authorized", metadata };
      } catch (error) {
        options.logger?.log(
          "warn",
          "soul_growth.anotherme_authorization_failed",
          {
            tenant_id: tenantId,
            error,
          },
        );
        return { status: "not_found" };
      }
    }

    try {
      const snapshot = await options.runtimeStateClient.getConfig(
        agentId,
        undefined,
        AbortSignal.timeout(timeoutMs),
      );
      if (snapshot.tenant_id !== tenantId) {
        return { status: "forbidden" };
      }
      const metadata: SoulGrowthResolvedAgentMetadata = {
        rawAgentId: snapshot.agent_id,
        agentType: "general",
        ...(snapshot.agent.name ? { agentName: snapshot.agent.name } : {}),
        agentInstructions: snapshot.agent.instructions,
        ...(snapshot.runtime.placement.owner_actor_id
          ? { ownerActorId: snapshot.runtime.placement.owner_actor_id }
          : {}),
        ...(snapshot.runtime.placement.computer_id
          ? { computerId: snapshot.runtime.placement.computer_id }
          : {}),
        ...(snapshot.runtime.model
          ? { localModel: snapshot.runtime.model }
          : {}),
      };
      return { status: "authorized", metadata };
    } catch (error) {
      if (isTeamHubNotFound(error)) {
        return { status: "not_found" };
      }
      options.logger?.log("warn", "soul_growth.agent_authorization_failed", {
        tenant_id: tenantId,
        agent_id: agentId,
        error,
      });
      return { status: "not_found" };
    }
  };

  const hasTenant = async (tenantId: string): Promise<boolean> => {
    if (!isValidSoulGrowthTenantId(tenantId)) return false;
    try {
      const placements = await listTenantAnotherMePlacements(tenantId);
      return placements.length > 0;
    } catch (error) {
      options.logger?.log("warn", "soul_growth.tenant_authorization_failed", {
        tenant_id: tenantId,
        error,
      });
      return false;
    }
  };

  const resolveAgentMetadata = async (
    tenantId: string,
    agentId: string,
  ): Promise<SoulGrowthResolvedAgentMetadata | undefined> => {
    const decision = await checkTenantAgent(tenantId, agentId);
    if (
      typeof decision === "object" &&
      decision.status === "authorized" &&
      decision.metadata
    ) {
      return decision.metadata;
    }
    return undefined;
  };

  return {
    hasTenant,
    checkTenantAgent,
    resolveAgentMetadata,
  };
}
