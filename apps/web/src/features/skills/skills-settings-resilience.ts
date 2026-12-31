import type { QueryClient } from "@tanstack/react-query";

import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentSkillBinding,
  TeamHubLocalSkillCandidate,
  TeamHubLocalSkillImportResult,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  agentSkillBindingsQueryOptions,
  deleteAgentSkillBinding,
  putAgentSkillBinding,
} from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export const safeString = (v: unknown): string =>
  typeof v === "string" ? v : "";

export const nonEmptyString = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v : undefined;

export const finiteNumber = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

/**
 * Sanitizes Skill mutation errors so uncaught JS runtime exceptions and raw
 * host/errno/path details never reach `role="alert"`.
 */
export function safeSkillError(error: unknown, fallback: string): string {
  return formatSafeUiError(error, fallback);
}

/**
 * Normalizes raw `skill-manifests` entries so null/missing names, versions, or
 * metadata fields never crash `.localeCompare` or JSX rendering.
 */
export function normalizeSkillManifests(
  items: unknown,
): TeamHubSkillManifest[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((entry): TeamHubSkillManifest[] => {
    if (!isPlainObject(entry)) return [];
    const skillId = nonEmptyString(entry.skill_id);
    if (!skillId) return [];
    const packageName = nonEmptyString(entry.package_name);
    const name = nonEmptyString(entry.name) ?? packageName ?? skillId;
    return [
      {
        ...entry,
        access_scope:
          entry.access_scope === "platform" || entry.access_scope === "owner"
            ? entry.access_scope
            : "tenant",
        availability: entry.availability === "disabled" ? "disabled" : "active",
        created_at: safeString(entry.created_at),
        description: safeString(entry.description),
        file_count: finiteNumber(entry.file_count),
        manifest_version: safeString(entry.manifest_version),
        name,
        package_name: packageName ?? name,
        package_sha256: safeString(entry.package_sha256),
        size_bytes: finiteNumber(entry.size_bytes),
        skill_id: skillId,
      } as TeamHubSkillManifest,
    ];
  });
}

/**
 * Normalizes raw local `skill-scans` candidates so null/missing `name` or
 * metadata fields never crash sorting, filtering, or rendering.
 */
export function normalizeLocalSkillCandidates(
  items: unknown,
): TeamHubLocalSkillCandidate[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((entry): TeamHubLocalSkillCandidate[] => {
    if (!isPlainObject(entry)) return [];
    const hasStringName = typeof entry.name === "string";
    const rawName = hasStringName ? entry.name : undefined;
    const rawRef = nonEmptyString(entry.candidate_ref);
    if (!hasStringName && !rawRef) return [];
    const name = hasStringName ? rawName! : rawRef!;
    const candidateRef = rawRef ?? nonEmptyString(rawName) ?? "";
    return [
      {
        ...entry,
        candidate_ref: candidateRef,
        description: safeString(entry.description),
        error_code: nonEmptyString(entry.error_code),
        error_detail: nonEmptyString(entry.error_detail),
        file_count: finiteNumber(entry.file_count),
        importability:
          hasStringName && entry.importability === "ready"
            ? "ready"
            : "unsupported",
        manifest_excerpt: nonEmptyString(entry.manifest_excerpt),
        name,
        native_source: nonEmptyString(entry.native_source),
        package_sha256: safeString(entry.package_sha256),
        risk_flags: Array.isArray(entry.risk_flags)
          ? entry.risk_flags.filter(
              (flag): flag is string => typeof flag === "string",
            )
          : [],
        size_bytes: finiteNumber(entry.size_bytes),
      } as TeamHubLocalSkillCandidate,
    ];
  });
}

/** Fail-closed validation of `POST .../skill-manifests` responses. */
export function parsePublishedSkillManifest(
  raw: unknown,
): TeamHubSkillManifest | null {
  if (!isPlainObject(raw)) return null;
  const skillId = nonEmptyString(raw.skill_id);
  const manifestVersion = nonEmptyString(raw.manifest_version);
  const packageName =
    nonEmptyString(raw.package_name) ?? nonEmptyString(raw.name);
  if (!skillId || !manifestVersion || !packageName) return null;
  return {
    ...raw,
    manifest_version: manifestVersion,
    name: nonEmptyString(raw.name) ?? packageName,
    package_name: packageName,
    skill_id: skillId,
  } as TeamHubSkillManifest;
}

/** Fail-closed validation of `POST .../skill-packages` or `PUT .../skill-bindings` responses. */
export function parseAgentSkillBinding(
  raw: unknown,
): TeamHubAgentSkillBinding | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.skill)) return null;
  const skillId = nonEmptyString(raw.skill.skill_id);
  const manifestVersion = nonEmptyString(raw.skill.manifest_version);
  if (!skillId || !manifestVersion) return null;
  return raw as unknown as TeamHubAgentSkillBinding;
}

/** Fail-closed validation of `POST .../skill-imports` responses. */
export function parseLocalSkillImportResult(
  raw: unknown,
): TeamHubLocalSkillImportResult | null {
  if (!isPlainObject(raw)) return null;
  const manifest = parsePublishedSkillManifest(raw.manifest);
  if (!manifest) return null;
  return {
    ...raw,
    manifest,
    updated_existing: Boolean(raw.updated_existing),
  };
}

/** Localizes read-only/unsupported local Skill reasons with unsafe-detail sanitization. */
export function localizedUnsupportedLocalSkillReason(
  candidate: TeamHubLocalSkillCandidate,
  t: Translate,
): string {
  switch (candidate.error_code) {
    case "LOCAL_SKILL_BINARY_UNSUPPORTED":
      return t(m.localReasonBinary);
    case "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED":
      return t(m.localReasonSecretFile);
    case "LOCAL_SKILL_SYMLINK_UNSUPPORTED":
      return t(m.localReasonSymlink);
    case "LOCAL_SKILL_UNSAFE_PATH":
      return t(m.localReasonUnsafePath);
    case "LOCAL_SKILL_NATIVE_ONLY":
      return t(m.localReasonNativeOnly);
    default:
      return candidate.error_detail
        ? formatSafeUiError(
            { message: candidate.error_detail },
            t(m.localReasonReadOnly),
          )
        : t(m.localReasonReadOnly);
  }
}

/** Maps structured local Skill import error codes and sanitizes unknown/runtime errors. */
export function localizedLocalSkillImportError(
  error: unknown,
  skillName: string,
  t: Translate,
): string {
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "LOCAL_SKILL_CAPABILITY_UNAVAILABLE":
        return t(m.localImportUpgradeRequired);
      case "SKILL_ALREADY_EXISTS":
        return t(m.localImportConflictError, { name: skillName });
      case "LOCAL_SKILL_SCRIPTS_CONFIRMATION_REQUIRED":
        return t(m.localImportScriptsRequiredError, { name: skillName });
      case "LOCAL_SKILL_CHANGED":
        return t(m.localImportChangedError, { name: skillName });
      case "PAYLOAD_TOO_LARGE":
      case "LOCAL_SKILL_LIMIT_EXCEEDED":
        return t(m.localImportTooLargeError, { name: skillName });
      case "LOCAL_SKILL_BINARY_UNSUPPORTED":
        return t(m.localReasonBinary);
      case "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED":
        return t(m.localReasonSecretFile);
      case "LOCAL_SKILL_SYMLINK_UNSUPPORTED":
        return t(m.localReasonSymlink);
      case "LOCAL_SKILL_UNSAFE_PATH":
        return t(m.localReasonUnsafePath);
      default:
        return formatSafeUiError(error, t(m.localImportFailed));
    }
  }
  return formatSafeUiError(error, t(m.localImportFailed));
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
