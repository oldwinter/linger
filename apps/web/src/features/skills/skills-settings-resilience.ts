import type { QueryClient } from "@tanstack/react-query";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentSkillBinding,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import {
  agentSkillBindingsQueryOptions,
  deleteAgentSkillBinding,
  putAgentSkillBinding,
} from "./skills-queries";

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export const safeString = (v: unknown): string =>
  typeof v === "string" ? v : "";

export const nonEmptyString = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v : undefined;

export const finiteNumber = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

const RUNTIME_ERROR_NAME_RE =
  /^(?:Type|Reference|Syntax|Range|URI|Eval|Aggregate)Error$/;

/**
 * Sanitizes Skill mutation errors so uncaught JS runtime exceptions and raw
 * host/errno/path details never reach `role="alert"`.
 */
export function safeSkillError(error: unknown, fallback: string): string {
  if (error instanceof Error && RUNTIME_ERROR_NAME_RE.test(error.name)) {
    return fallback;
  }
  const message = error instanceof Error ? error.message.trim() : "";
  return message && !hasUnsafeErrorDetail(message) ? message : fallback;
}

/**
 * Normalizes raw tenant-agent payloads so malformed `actor.display_name` or
 * `runtime.placement.runtime_type` fields never crash `ActorAvatar` or JSX.
 */
export function normalizeTenantAgents(items: unknown): TeamHubTenantAgent[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((entry): TeamHubTenantAgent[] => {
    if (!isPlainObject(entry) || !isPlainObject(entry.actor)) return [];
    const actorId = nonEmptyString(entry.actor.id);
    if (!actorId) return [];
    const displayName = nonEmptyString(entry.actor.display_name) ?? actorId;
    const rawRuntime = isPlainObject(entry.runtime) ? entry.runtime : undefined;
    const rawPlacement =
      rawRuntime && isPlainObject(rawRuntime.placement)
        ? rawRuntime.placement
        : undefined;
    const placement = rawPlacement
      ? {
          ...rawPlacement,
          runtime_type: nonEmptyString(rawPlacement.runtime_type),
        }
      : undefined;
    return [
      {
        ...entry,
        actor: {
          ...entry.actor,
          display_name: displayName,
          id: actorId,
        },
        created_by: isPlainObject(entry.created_by)
          ? entry.created_by
          : undefined,
        runtime: rawRuntime ? { ...rawRuntime, placement } : entry.runtime,
      } as TeamHubTenantAgent,
    ];
  });
}

/**
 * Fail-closed validation of `GET .../skill-bindings` responses before reading
 * `binding_version` or mutating agent bindings.
 */
export function parseAgentBindingsSnapshot(raw: unknown): {
  readonly bindingVersion: number;
  readonly items: readonly TeamHubAgentSkillBinding[];
} | null {
  if (
    !isPlainObject(raw) ||
    typeof raw.binding_version !== "number" ||
    !Number.isFinite(raw.binding_version)
  ) {
    return null;
  }
  const items = Array.isArray(raw.items)
    ? raw.items.filter(
        (binding): binding is TeamHubAgentSkillBinding =>
          isPlainObject(binding) &&
          isPlainObject(binding.skill) &&
          typeof binding.skill.skill_id === "string",
      )
    : [];
  return {
    bindingVersion: raw.binding_version,
    items,
  };
}

export interface AgentBindingMutationInput {
  readonly action: "bind" | "toggle" | "unbind";
  readonly agent: TeamHubTenantAgent;
  readonly manifestVersion: string;
  readonly skillId: string;
}

/**
 * Executes a bind, toggle, or unbind mutation with fail-closed validation on
 * both the prefetched binding snapshot and write response.
 */
export async function executeAgentSkillBindingMutation(params: {
  readonly client: TeamHubClient;
  readonly fallbackError: string;
  readonly input: AgentBindingMutationInput;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
}): Promise<void> {
  const { client, fallbackError, input, queryClient, tenantId } = params;
  const current = await queryClient.fetchQuery(
    agentSkillBindingsQueryOptions(client, tenantId, input.agent.actor.id),
  );
  const snapshot = parseAgentBindingsSnapshot(current);
  if (!snapshot) {
    throw new Error(fallbackError);
  }
  const existing = snapshot.items.find(
    (item) => item.skill.skill_id === input.skillId,
  );
  if (input.action === "unbind") {
    await deleteAgentSkillBinding(
      client,
      tenantId,
      input.agent.actor.id,
      input.skillId,
      snapshot.bindingVersion,
    );
  } else if (input.action === "toggle" && existing) {
    const version =
      nonEmptyString(existing.skill.manifest_version) ??
      nonEmptyString(input.manifestVersion);
    if (!version) {
      throw new Error(fallbackError);
    }
    const saved = await putAgentSkillBinding(
      client,
      tenantId,
      input.agent.actor.id,
      input.skillId,
      {
        config: isPlainObject(existing.config) ? existing.config : {},
        enabled: !existing.enabled,
        expected_binding_version: snapshot.bindingVersion,
        manifest_version: version,
      },
    );
    if (!isPlainObject(saved)) {
      throw new Error(fallbackError);
    }
  } else {
    const saved = await putAgentSkillBinding(
      client,
      tenantId,
      input.agent.actor.id,
      input.skillId,
      {
        config: isPlainObject(existing?.config) ? existing.config : {},
        enabled: true,
        expected_binding_version: snapshot.bindingVersion,
        manifest_version: input.manifestVersion,
      },
    );
    if (!isPlainObject(saved)) {
      throw new Error(fallbackError);
    }
  }
}
