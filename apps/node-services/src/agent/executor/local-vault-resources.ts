import type { McpDescriptor } from "./ghost.js";
import type { AgentIdentityKnowledgeSource } from "./types.js";

/** Authorized local vault binding derived from the Agent's Helper knowledge sources. */
export interface LocalVaultBinding {
  readonly computerId: string;
  readonly vaultId: string;
}

export function extractLocalVaultBindings(
  knowledgeSources?: readonly AgentIdentityKnowledgeSource[],
): { readonly localVaults?: readonly LocalVaultBinding[] } {
  if (!knowledgeSources || knowledgeSources.length === 0) return {};
  const bindings: LocalVaultBinding[] = [];
  for (const source of knowledgeSources) {
    if (
      source.sourceKind === "local_vault" &&
      typeof source.localComputerId === "string" &&
      source.localComputerId.length > 0 &&
      typeof source.localVaultId === "string" &&
      source.localVaultId.length > 0
    ) {
      bindings.push(
        Object.freeze({
          computerId: source.localComputerId,
          vaultId: source.localVaultId,
        }),
      );
    }
  }
  return bindings.length > 0 ? { localVaults: Object.freeze(bindings) } : {};
}

export function resolveActivationResources<TSkill>(
  executionResources: { readonly skills: readonly TSkill[] } | undefined,
  fallbackResources: {
    readonly skills: readonly TSkill[];
    readonly mcpServers?: readonly McpDescriptor[];
  },
  localVaults?: readonly LocalVaultBinding[],
): {
  readonly skills: readonly TSkill[];
  readonly mcpServers?: readonly McpDescriptor[];
  readonly localVaults?: readonly LocalVaultBinding[];
} {
  const base = executionResources
    ? Object.freeze({
        skills: executionResources.skills,
        mcpServers: fallbackResources.mcpServers,
      })
    : fallbackResources;
  if (!localVaults || localVaults.length === 0) return base;
  return Object.freeze({ ...base, localVaults });
}
