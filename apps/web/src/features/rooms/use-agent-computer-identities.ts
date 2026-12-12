import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import {
  buildAgentComputerMap,
  buildComputerDirectoryIndex,
  mergeComputersWithAgentAvailability,
  type AgentComputerIdentity,
  type ComputerDirectoryIndex,
  type LocalComputerSummary,
} from "./agent-computer-identity";

const EMPTY_COMPUTERS: readonly LocalComputerSummary[] = [];
const EMPTY_AGENTS: readonly TeamHubTenantAgent[] = [];
const EMPTY_AVAILABILITY: readonly TeamHubTenantAgentAvailabilitySnapshot[] =
  [];

/**
 * Resolves multi-computer identity metadata for visible Agents by combining
 * the current Desktop machine's computerId, the current user's owned Computers,
 * and Computers observed via visible Agents' availability snapshots.
 */
export function useAgentComputerIdentities({
  agentAvailability,
  agentDirectory,
  client,
  enabled = true,
  tenantId,
}: {
  agentAvailability?: readonly TeamHubTenantAgentAvailabilitySnapshot[];
  agentDirectory?: readonly TeamHubTenantAgent[];
  client: TeamHubClient;
  enabled?: boolean;
  tenantId: string;
}): {
  readonly agentComputers: ReadonlyMap<string, AgentComputerIdentity>;
  readonly computerDirectory: ComputerDirectoryIndex;
  readonly computerLabels: ReadonlyMap<string, string> | undefined;
  readonly thisComputerId: string | undefined;
} {
  const desktopComputer = useDesktopComputer();
  const thisComputerId = desktopComputer?.status?.computerId;
  const localComputers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled,
    retry: false,
  });

  const ownedComputers = localComputers.data?.items ?? EMPTY_COMPUTERS;
  const agents = agentDirectory ?? EMPTY_AGENTS;
  const availability = agentAvailability ?? EMPTY_AVAILABILITY;

  const computerDirectory = useMemo(() => {
    const merged = mergeComputersWithAgentAvailability(
      ownedComputers,
      availability,
    );
    return buildComputerDirectoryIndex(merged, thisComputerId);
  }, [availability, ownedComputers, thisComputerId]);

  const agentComputers = useMemo(
    () => buildAgentComputerMap(agents, computerDirectory, availability),
    [agents, availability, computerDirectory],
  );

  const computerLabels = useMemo(() => {
    if (agentComputers.size === 0) return undefined;
    const labels = new Map<string, string>();
    for (const [actorId, identity] of agentComputers) {
      labels.set(actorId, identity.computer.displayName);
    }
    return labels;
  }, [agentComputers]);

  return {
    agentComputers,
    computerDirectory,
    computerLabels,
    thisComputerId,
  };
}
