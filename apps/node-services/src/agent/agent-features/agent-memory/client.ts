import { createTeamHubAgentRuntimeStateClient } from "@linger/wire-contracts/teamhub-internal/client";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";
import type { TeamHubCliConfigurationSource } from "../../executor/local-backend.js";

export type MemoryDocument = components["schemas"]["AgentMemoryDocument"];
export interface MemoryClient {
  read(agentId: string, signal?: AbortSignal): Promise<MemoryDocument>;
  commit(
    agentId: string,
    document: MemoryDocument,
    signal?: AbortSignal,
  ): Promise<MemoryDocument>;
}
export function createMemoryClient(
  options: TeamHubCliConfigurationSource,
): MemoryClient {
  const client = createTeamHubAgentRuntimeStateClient(options);
  async function read(response: Response): Promise<MemoryDocument> {
    if (!response.ok)
      throw new Error(`Agent memory request failed (${response.status})`);
    return (await response.json()) as MemoryDocument;
  }
  return {
    read: async (id, signal) => read(await client.getMemory(id, signal)),
    commit: async (id, document, signal) => {
      const response = await client.commitMemory(id, document, signal);
      // An older TeamHub rejects optional rolling-upgrade fields with 400;
      // drop them once so rolling upgrades keep committing memory checkpoints.
      const hasRollingFields =
        document.pending?.target !== undefined ||
        document.retired_entries !== undefined ||
        document.salvaged_journals !== undefined ||
        document.revision_source !== undefined;
      if (response.status === 400 && hasRollingFields) {
        await response.body?.cancel();
        const {
          retired_entries: _retired,
          salvaged_journals: _salvaged,
          revision_source: _source,
          pending,
          ...rest
        } = document;
        const compatPending = pending
          ? (() => {
              const { target: _omitted, ...pendingWithoutTarget } = pending;
              return pendingWithoutTarget;
            })()
          : undefined;
        return read(
          await client.commitMemory(
            id,
            {
              ...rest,
              ...(compatPending ? { pending: compatPending } : {}),
            },
            signal,
          ),
        );
      }
      return read(response);
    },
  };
}
