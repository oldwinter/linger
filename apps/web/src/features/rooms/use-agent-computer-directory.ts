import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useDesktopComputer } from "../local-computer/desktop-computer";
import { localComputersQueryOptions } from "../local-computer/local-computer-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import {
  buildAgentComputerMap,
  buildComputerDirectoryIndex,
  hasUnownedLocalPlacement,
  type AgentComputerIdentity,
  type ComputerDirectoryIndex,
  type LocalComputerSummary,
} from "./agent-computer-identity";
import {
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
} from "./room-queries";

const EMPTY_COMPUTERS: readonly LocalComputerSummary[] = [];
const EMPTY_AGENTS: readonly TeamHubTenantAgent[] = [];
const EMPTY_AVAILABILITY: readonly TeamHubTenantAgentAvailabilitySnapshot[] =
  [];

export interface UseAgentComputerDirectoryOptions {
  readonly agents?: readonly TeamHubTenantAgent[];
  readonly availability?: readonly TeamHubTenantAgentAvailabilitySnapshot[];
  readonly client: TeamHubClient;
  readonly currentActorId?: string;
  readonly enabled?: boolean;
  readonly includeSingleComputer?: boolean;
  /** Optional periodic refresh interval for local-computers (e.g. sidebar 60s). */
  readonly refetchComputersInterval?: number | false;
  readonly tenantId: string;
}

export interface AgentComputerDirectoryState {
  readonly agentComputerByActorId: ReadonlyMap<string, AgentComputerIdentity>;
  readonly computers: readonly LocalComputerSummary[];
  readonly agents: readonly TeamHubTenantAgent[];
  readonly directory: ComputerDirectoryIndex;
  readonly thisComputerId?: string;
}

/**
 * Shared TanStack Query adapter that builds the unified Computer directory
 * (owned local computers + multiplayer teammates' computers via availability
 * snapshots) and maps each Agent actor id to its resolved host identity.
 */
export function useAgentComputerDirectory({
  agents,
  availability,
  client,
  currentActorId,
  enabled = true,
  includeSingleComputer = false,
  refetchComputersInterval = false,
  tenantId,
}: UseAgentComputerDirectoryOptions): AgentComputerDirectoryState {
  const desktopComputer = useDesktopComputer();
  const canListComputers =
    enabled &&
    Boolean(tenantId) &&
    typeof client.listTenantLocalComputers === "function";
  const canQueryApi =
    enabled && Boolean(tenantId) && typeof client.api?.GET === "function";

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: canListComputers,
    refetchInterval: refetchComputersInterval,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 30_000,
  });
  const ownedComputers = computersQuery.data?.items ?? EMPTY_COMPUTERS;

  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: canQueryApi && agents === undefined,
    retry: false,
  });
  const resolvedAgents = agents ?? agentsQuery.data?.items ?? EMPTY_AGENTS;

  const needsTeammateBridge = useMemo(
    () =>
      availability === undefined &&
      hasUnownedLocalPlacement(resolvedAgents, ownedComputers),
    [availability, ownedComputers, resolvedAgents],
  );

  // Subscribes passively to already-cached availability snapshots without
  // starting an extra 5s polling loop; fetches once when an unowned local
  // placement (teammate computer) needs its display_name and online status.
  const availabilityQuery = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    enabled: canQueryApi && availability === undefined && needsTeammateBridge,
    refetchInterval: false,
    retry: false,
  });
  const resolvedAvailability =
    availability ?? availabilityQuery.data?.items ?? EMPTY_AVAILABILITY;

  const thisComputerId = desktopComputer?.status?.computerId;

  const directory = useMemo(
    () =>
      buildComputerDirectoryIndex(ownedComputers, thisComputerId, {
        agents: resolvedAgents,
        availability: resolvedAvailability,
        currentActorId,
      }),
    [
      currentActorId,
      ownedComputers,
      resolvedAgents,
      resolvedAvailability,
      thisComputerId,
    ],
  );

  const agentComputerByActorId = useMemo(
    () =>
      buildAgentComputerMap(
        resolvedAgents,
        directory,
        resolvedAvailability,
        includeSingleComputer,
      ),
    [directory, includeSingleComputer, resolvedAgents, resolvedAvailability],
  );

  return {
    agentComputerByActorId,
    computers: ownedComputers,
    agents: resolvedAgents,
    directory,
    thisComputerId,
  };
}
