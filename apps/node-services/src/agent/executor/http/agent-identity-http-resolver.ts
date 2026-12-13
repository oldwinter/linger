import type {
  AgentIdentityKnowledgeSource,
  AgentIdentityResolver,
  AgentRepresentedHuman,
  AgentType,
  HelperLocalVaultAccessMode,
  HelperLocalVaultMeta,
  HelperPurpose,
  ResolvedAgentIdentity,
  AgentId,
} from "../types.js";
import {
  AgentIdentityResolutionError,
  type AgentIdentityResolutionErrorKind,
} from "../agent-manager-api.js";
import {
  createTeamHubAgentIdentityUrl,
  getTeamHubAgentIdentity,
  type TeamHubAgentCallbackFetch,
} from "@linger/wire-contracts/teamhub-internal/client";
import { isRecord } from "@linger/service-kit";

export interface AgentIdentityHttpResolverOptions {
  baseUrl: string;
  serviceToken: string;
  requestTimeoutMs?: number;
  fetch?: TeamHubAgentCallbackFetch;
}

export class AgentIdentityHttpError extends AgentIdentityResolutionError {
  constructor(
    kind: AgentIdentityResolutionErrorKind,
    readonly status: number | null,
    readonly identityUrl: string,
    message: string,
    readonly responseBody: string | null = null,
  ) {
    super(kind, message);
    this.name = "AgentIdentityHttpError";
  }
}

export const createAgentIdentityHttpResolver = (
  options: AgentIdentityHttpResolverOptions,
): AgentIdentityResolver => {
  const baseUrl = options.baseUrl;
  const serviceToken = requireNonEmpty(options.serviceToken, "serviceToken");
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new TypeError("requestTimeoutMs must be a positive safe integer");
  }
  const fetchRequest = options.fetch ?? globalThis.fetch;

  return {
    async resolveIdentity(agentId: AgentId): Promise<ResolvedAgentIdentity> {
      const identityUrl = createTeamHubAgentIdentityUrl(baseUrl, agentId);
      let response: Response;
      try {
        response = await getTeamHubAgentIdentity({
          baseUrl,
          agentId,
          fetch: fetchRequest,
          serviceToken,
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch (error) {
        throw new AgentIdentityHttpError(
          "transient",
          null,
          identityUrl,
          `Agent identity callback failed: ${errorMessage(error)}`,
        );
      }
      if (!response.ok) {
        const responseBody = await readErrorBody(response);
        const detail = responseBody ? `: ${responseBody}` : "";
        throw new AgentIdentityHttpError(
          classifyHttpFailure(response.status),
          response.status,
          identityUrl,
          `Agent identity callback returned HTTP ${response.status}${detail}`,
          responseBody,
        );
      }
      const identity = parseAgentIdentity(
        await readJson(response, identityUrl),
        {
          agentId,
          identityUrl,
          status: response.status,
        },
      );
      return identity;
    },
  };
};

const parseAgentIdentity = (
  value: unknown,
  context: { agentId: AgentId; identityUrl: string; status: number },
): ResolvedAgentIdentity => {
  if (!isRecord(value) || !isRecord(value.actor) || !isRecord(value.sponsor)) {
    throw invalidResponse(context, "body, actor, and sponsor must be objects");
  }
  if (value.agent_id !== context.agentId) {
    throw invalidResponse(
      context,
      "response agent_id must match the requested Agent ID",
    );
  }
  if (value.actor.kind !== "agent") {
    throw invalidResponse(context, 'actor.kind must be "agent"');
  }
  const actorId = readNonEmptyString(value.actor.id);
  if (!actorId) {
    throw invalidResponse(context, "actor.id must be a non-empty string");
  }
  if (!readNonEmptyString(value.actor.display_name)) {
    throw invalidResponse(
      context,
      "actor.display_name must be a non-empty string",
    );
  }
  const agentType = readAgentType(value.agent_type);
  if (!agentType) {
    throw invalidResponse(
      context,
      'agent_type must be "general" or "anotherme"',
    );
  }
  const sponsorActorId = readNonEmptyString(value.sponsor.id);
  if (!sponsorActorId) {
    throw invalidResponse(context, "sponsor.id must be a non-empty string");
  }
  if (sponsorActorId === actorId) {
    throw invalidResponse(context, "sponsor.id must differ from actor.id");
  }
  const sponsorDisplayName = readNonEmptyString(value.sponsor.display_name);
  if (!sponsorDisplayName) {
    throw invalidResponse(
      context,
      "sponsor.display_name must be a non-empty string",
    );
  }
  const representedHuman = readRepresentedHuman(value.represented_human, {
    actorId,
    agentType,
    context,
  });
  const helperPurpose = readHelperPurpose(value.helper_purpose, context);
  const helperRule = readOptionalString(
    value.helper_rule,
    "helper_rule",
    2_000,
    context,
  );
  const knowledgeSources = readKnowledgeSources(
    value.knowledge_sources,
    context,
  );
  return Object.freeze({
    actorId,
    agentType,
    sponsor: Object.freeze({
      actorId: sponsorActorId,
      displayName: sponsorDisplayName,
    }),
    ...(representedHuman ? { representedHuman } : {}),
    ...(helperPurpose ? { helperPurpose } : {}),
    ...(helperRule ? { helperRule } : {}),
    ...(knowledgeSources ? { knowledgeSources } : {}),
  });
};

const readHelperPurpose = (
  value: unknown,
  context: { identityUrl: string; status: number },
): HelperPurpose | undefined => {
  if (value === undefined) return undefined;
  if (
    value === "one_time_goal" ||
    value === "ongoing_help" ||
    value === "on_demand_qa"
  ) {
    return value;
  }
  throw invalidResponse(
    context,
    'helper_purpose must be "one_time_goal", "ongoing_help", or "on_demand_qa"',
  );
};

const unicodeCodePointLength = (value: string): number => {
  let count = 0;
  for (let index = 0; index < value.length; ) {
    const codePoint = value.codePointAt(index);
    index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
};

const readOptionalString = (
  value: unknown,
  field: string,
  maxLength: number,
  context: { identityUrl: string; status: number },
): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || unicodeCodePointLength(value) > maxLength) {
    throw invalidResponse(
      context,
      `${field} must be a string within ${maxLength} characters`,
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const readKnowledgeSources = (
  value: unknown,
  context: { identityUrl: string; status: number },
): readonly AgentIdentityKnowledgeSource[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 50) {
    throw invalidResponse(
      context,
      "knowledge_sources must be an array of at most 50 items",
    );
  }
  const items: AgentIdentityKnowledgeSource[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      throw invalidResponse(
        context,
        "knowledge_sources entry must be an object",
      );
    }
    const id = readNonEmptyString(entry.id);
    const title = readNonEmptyString(entry.title);
    const kind = entry.source_kind;
    if (
      !id ||
      !title ||
      (kind !== "note" &&
        kind !== "document" &&
        kind !== "wiki_page" &&
        kind !== "local_vault")
    ) {
      throw invalidResponse(
        context,
        "knowledge_sources entry requires id, title, and valid source_kind",
      );
    }
    const documentId = readOptionalString(
      entry.document_id,
      "knowledge_sources[].document_id",
      128,
      context,
    );
    const wikiPageKey = readOptionalString(
      entry.wiki_page_key,
      "knowledge_sources[].wiki_page_key",
      512,
      context,
    );
    const localComputerId = readOptionalString(
      entry.local_computer_id,
      "knowledge_sources[].local_computer_id",
      128,
      context,
    );
    const localVaultId = readOptionalString(
      entry.local_vault_id,
      "knowledge_sources[].local_vault_id",
      80,
      context,
    );
    const localVaultMeta = readOptionalLocalVaultMeta(
      entry.local_vault_meta,
      context,
    );
    const provenanceLabel = readOptionalString(
      entry.provenance_label,
      "knowledge_sources[].provenance_label",
      200,
      context,
    );
    const excerpt = readOptionalString(
      entry.excerpt,
      "knowledge_sources[].excerpt",
      2_000,
      context,
    );
    items.push(
      Object.freeze({
        id,
        sourceKind: kind,
        title,
        ...(documentId ? { documentId } : {}),
        ...(wikiPageKey ? { wikiPageKey } : {}),
        ...(localComputerId ? { localComputerId } : {}),
        ...(localVaultId ? { localVaultId } : {}),
        ...(localVaultMeta ? { localVaultMeta } : {}),
        ...(provenanceLabel ? { provenanceLabel } : {}),
        ...(excerpt ? { excerpt } : {}),
      }),
    );
  }
  return items.length > 0 ? Object.freeze(items) : undefined;
};

const readOptionalLocalVaultMeta = (
  value: unknown,
  context: { identityUrl: string; status: number },
): HelperLocalVaultMeta | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw invalidResponse(
      context,
      "knowledge_sources[].local_vault_meta must be an object",
    );
  }
  const vaultName = readOptionalString(
    value.vault_name,
    "knowledge_sources[].local_vault_meta.vault_name",
    200,
    context,
  );
  const writableSubpath = readOptionalString(
    value.writable_subpath,
    "knowledge_sources[].local_vault_meta.writable_subpath",
    240,
    context,
  );
  const indexedAt = readOptionalString(
    value.indexed_at,
    "knowledge_sources[].local_vault_meta.indexed_at",
    64,
    context,
  );
  let accessMode: HelperLocalVaultAccessMode | undefined;
  if (value.access_mode !== undefined) {
    if (
      value.access_mode !== "read_only" &&
      value.access_mode !== "append_inbox"
    ) {
      throw invalidResponse(
        context,
        "knowledge_sources[].local_vault_meta.access_mode is invalid",
      );
    }
    accessMode = value.access_mode;
  }
  let isObsidianVault: boolean | undefined;
  if (value.is_obsidian_vault !== undefined) {
    if (typeof value.is_obsidian_vault !== "boolean") {
      throw invalidResponse(
        context,
        "knowledge_sources[].local_vault_meta.is_obsidian_vault must be a boolean",
      );
    }
    isObsidianVault = value.is_obsidian_vault;
  }
  let noteCount: number | undefined;
  if (value.note_count !== undefined) {
    if (
      typeof value.note_count !== "number" ||
      !Number.isInteger(value.note_count) ||
      value.note_count < 0
    ) {
      throw invalidResponse(
        context,
        "knowledge_sources[].local_vault_meta.note_count must be a non-negative integer",
      );
    }
    noteCount = value.note_count;
  }
  return Object.freeze({
    ...(isObsidianVault !== undefined ? { isObsidianVault } : {}),
    ...(vaultName ? { vaultName } : {}),
    ...(accessMode ? { accessMode } : {}),
    ...(writableSubpath ? { writableSubpath } : {}),
    ...(noteCount !== undefined ? { noteCount } : {}),
    ...(indexedAt ? { indexedAt } : {}),
  });
};

const readRepresentedHuman = (
  value: unknown,
  input: {
    actorId: string;
    agentType: AgentType;
    context: { identityUrl: string; status: number };
  },
): AgentRepresentedHuman | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (input.agentType !== "anotherme") {
    throw invalidResponse(
      input.context,
      "represented_human is allowed only for anotherme",
    );
  }
  if (!isRecord(value)) {
    throw invalidResponse(input.context, "represented_human must be an object");
  }
  const actorId = readNonEmptyString(value.id);
  if (!actorId || actorId === input.actorId) {
    throw invalidResponse(
      input.context,
      "represented_human.id must be non-empty and differ from actor.id",
    );
  }
  const displayName = readNonEmptyString(value.display_name);
  if (!displayName) {
    throw invalidResponse(
      input.context,
      "represented_human.display_name must be a non-empty string",
    );
  }
  let memory: AgentRepresentedHuman["memory"];
  if (value.memory !== undefined) {
    const version = isRecord(value.memory) ? value.memory.version : undefined;
    const markdown = isRecord(value.memory) ? value.memory.markdown : undefined;
    if (
      !Number.isSafeInteger(version) ||
      Number(version) < 1 ||
      typeof markdown !== "string" ||
      !markdown ||
      Buffer.byteLength(markdown, "utf8") > 16_384
    )
      throw invalidResponse(
        input.context,
        "represented_human.memory must contain a positive version and bounded markdown",
      );
    memory = Object.freeze({ version: Number(version), markdown });
  }
  return Object.freeze({
    actorId: actorId,
    displayName,
    ...(memory ? { memory } : {}),
  });
};

const invalidResponse = (
  context: { identityUrl: string; status: number },
  detail: string,
): AgentIdentityHttpError =>
  new AgentIdentityHttpError(
    "permanent",
    context.status,
    context.identityUrl,
    `Invalid Agent identity response: ${detail}`,
  );

const readJson = async (
  response: Response,
  identityUrl: string,
): Promise<unknown> => {
  try {
    return (await response.json()) as unknown;
  } catch (error) {
    const transient =
      error instanceof Error &&
      ["AbortError", "TimeoutError", "TypeError"].includes(error.name);
    throw new AgentIdentityHttpError(
      transient ? "transient" : "permanent",
      response.status,
      identityUrl,
      `Invalid Agent identity response: ${errorMessage(error)}`,
    );
  }
};

const readErrorBody = async (response: Response): Promise<string | null> => {
  try {
    const body = (await response.text()).trim();
    if (!body) {
      return null;
    }
    const maximumLength = 4_096;
    return body.length <= maximumLength
      ? body
      : `${body.slice(0, maximumLength)}...`;
  } catch {
    return null;
  }
};

const classifyHttpFailure = (
  status: number,
): AgentIdentityResolutionErrorKind => {
  if (status === 404) {
    return "not_found";
  }
  return status >= 500 && status <= 599 ? "transient" : "permanent";
};

const requireNonEmpty = (value: string, name: string): string => {
  if (!value.trim()) {
    throw new TypeError(`${name} must not be empty`);
  }
  return value;
};

const readNonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const readAgentType = (value: unknown): AgentType | null =>
  value === "general" || value === "anotherme" ? value : null;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
