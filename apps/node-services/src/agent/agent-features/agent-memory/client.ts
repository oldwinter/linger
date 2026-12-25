import { createTeamHubAgentRuntimeStateClient } from "@linger/wire-contracts/teamhub-internal/client";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";
import type { TeamHubCliConfigurationSource } from "../../executor/local-backend.js";

export type MemoryDocument = components["schemas"]["AgentMemoryDocument"];
export interface MemoryClient {
  read(
    agentId: string,
    signal?: AbortSignal,
    runtime?: { roomId?: string },
  ): Promise<MemoryDocument>;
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
  // A legacy server cannot persist target. Its CAS revision identifies
  // the exact checkpoint we wrote. Never infer a target for another writer.
  const legacyTargets = new Map<string, { revision: number; target: string }>();
  async function read(
    id: string,
    response: Response,
    submitted?: MemoryDocument,
  ): Promise<MemoryDocument> {
    if (!response.ok)
      throw new Error(`Agent memory request failed (${response.status})`);
    const document = (await response.json()) as MemoryDocument;
    const prior = legacyTargets.get(id);
    const target = submitted?.pending?.target;
    if (document.pending && document.pending.target === undefined) {
      if (
        target !== undefined &&
        submitted?.pending?.stage === document.pending.stage &&
        submitted.pending.prompt === document.pending.prompt
      ) {
        legacyTargets.set(id, { revision: document.revision, target });
        document.pending.target = target;
      } else if (prior?.revision === document.revision) {
        document.pending.target = prior.target;
      }
    }
    if (
      prior &&
      prior.revision < document.revision &&
      legacyTargets.get(id) === prior
    )
      legacyTargets.delete(id);
    return document;
  }
  return {
    read: async (id, signal, runtime) =>
      read(
        id,
        await client.getMemory(
          id,
          signal,
          runtime
            ? {
                view: "runtime",
                ...(runtime.roomId ? { room_id: runtime.roomId } : {}),
              }
            : { view: "maintenance" },
        ),
      ),
    commit: async (id, document, signal) => {
      const response = await client.commitMemory(id, document, signal);
      // An older TeamHub rejects optional rolling-upgrade metadata fields with
      // 400; drop only lossless metadata (`pending.target` / `revision_source`)
      // when no durable sidecar records (`salvaged_journals` / `retired_entries`)
      // would be lost. Never silently drop journals or retired entries on HTTP 400.
      const hasDurableSidecars =
        (document.salvaged_journals !== undefined &&
          document.salvaged_journals.length > 0) ||
        (document.retired_entries !== undefined &&
          document.retired_entries.length > 0);
      const hasEmptyRollingSidecars =
        (document.salvaged_journals !== undefined &&
          document.salvaged_journals.length === 0) ||
        (document.retired_entries !== undefined &&
          document.retired_entries.length === 0);
      const hasLosslessRollingFields =
        document.pending?.target !== undefined ||
        document.revision_source !== undefined ||
        hasEmptyRollingSidecars;
      if (
        response.status === 400 &&
        hasLosslessRollingFields &&
        !hasDurableSidecars
      ) {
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
          id,
          await client.commitMemory(
            id,
            {
              ...rest,
              ...(compatPending ? { pending: compatPending } : {}),
            },
            signal,
          ),
          document,
        );
      }
      return read(id, response, document);
    },
  };
}
