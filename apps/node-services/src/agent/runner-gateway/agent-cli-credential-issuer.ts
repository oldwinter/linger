import type { components } from "@linger/wire-contracts/teamhub-internal/types";

type Credential = components["schemas"]["AgentAccessCredential"];

/** The TeamHub endpoint and identity a CLI credential is installed with. */
export interface AgentCliProfile {
  readonly url: string;
  readonly tenantId: string;
  readonly agentId: string;
}

export interface AgentCliIdentity {
  readonly tenantId: string;
  readonly agentId: string;
}

/** The Computer and workspace grant a credential is installed on. */
export interface AgentCliCredentialPlacement {
  readonly computerId: string;
  readonly workspaceGrantId: string;
}

/** Parameters for minting a short-lived server-signed th_run_* Run Token. */
export interface AgentRunTokenRequest {
  readonly runId: string;
  readonly contextKind?: "room" | "task" | "document" | "look_around";
  readonly contextId?: string;
  readonly policyMode?: "default" | "read_only_sweep";
  readonly computerId?: string;
  readonly workspaceGrantId?: string;
  readonly ttlSeconds?: number;
}

/** A short-lived server-signed th_run_* Run Token issued by TeamHub. */
export interface IssuedAgentRunToken {
  readonly jti: string;
  readonly accessToken: string;
  readonly runId: string;
  readonly contextKind: string;
  readonly contextId: string;
  readonly policyMode: string;
  readonly externalNonOwner: boolean;
  readonly assignmentRevision: number;
  readonly expiresAt: string;
}

/** Scope for revoking active th_run_* Run Tokens for an Agent. */
export interface AgentRunTokenRevokeRequest {
  readonly runId?: string;
  readonly jti?: string;
}

const RUN_TOKEN_RE = /^th_run_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;

/** Issues the Agent CLI credentials the Runner Gateway installs on Computers. */
export interface AgentCliCredentialIssuer {
  profile(identity: AgentCliIdentity): AgentCliProfile;
  /**
   * Shared by every waiter, so it takes no caller signal. TeamHub refuses a
   * placement the Agent's registration no longer names, so a Computer the
   * Agent moved away from cannot obtain a credential. When `heldSha256` is
   * the token hash of the Agent's live credential for the placement, TeamHub
   * issues nothing and this resolves to "current"; otherwise TeamHub issues a
   * new credential and revokes the Agent's previous Computer credential.
   */
  issue(
    identity: AgentCliIdentity,
    placement: AgentCliCredentialPlacement,
    heldSha256?: string,
  ): Promise<{ readonly accessToken: string } | "current">;
  /** Mints a short-lived server-signed th_run_* token for one active Run. */
  issueRunToken?(
    identity: AgentCliIdentity,
    request: AgentRunTokenRequest,
    signal?: AbortSignal,
  ): Promise<IssuedAgentRunToken>;
  /** Revokes active th_run_* tokens for an Agent or specific Run. */
  revokeRunTokens?(
    identity: AgentCliIdentity,
    request: AgentRunTokenRevokeRequest,
    signal?: AbortSignal,
  ): Promise<void>;
}

/**
 * Issues each credential from TeamHub with the Agent Service token. The CLI
 * reaches TeamHub at `cliBaseUrl`, over HTTP or HTTPS.
 */
export function createTeamHubAgentCliCredentialIssuer(options: {
  readonly baseUrl: string;
  readonly cliBaseUrl?: string;
  readonly serviceToken: string;
  readonly fetch?: typeof globalThis.fetch;
}): AgentCliCredentialIssuer {
  const cliUrl = options.cliBaseUrl ?? options.baseUrl;
  return {
    profile: (identity) => ({
      url: cliUrl,
      tenantId: identity.tenantId,
      agentId: identity.agentId,
    }),
    async issue(identity, placement, heldSha256) {
      const { protocol } = new URL(cliUrl);
      if (protocol !== "https:" && protocol !== "http:") {
        throw new Error("TeamHub CLI requires an HTTP or HTTPS URL");
      }
      const url = new URL(options.baseUrl);
      url.pathname = `${url.pathname.replace(/\/+$/u, "")}/internal/agents/${encodeURIComponent(identity.agentId)}/access-credentials`;
      const body: components["schemas"]["ManagedAgentAccessCredentialRequest"] =
        {
          label: "Managed Agent CLI",
          computer_id: placement.computerId,
          workspace_grant_id: placement.workspaceGrantId,
          ...(heldSha256 === undefined
            ? {}
            : { held_token_sha256: heldSha256 }),
        };
      let response: Response;
      try {
        response = await (options.fetch ?? globalThis.fetch)(url, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(20_000),
          headers: {
            authorization: `Bearer ${options.serviceToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
      } catch {
        // Fetch exceptions may carry authorization material.
        throw new Error("TeamHub CLI credential preparation failed");
      }
      if (response.status === 204 && heldSha256 !== undefined) return "current";
      if (response.status !== 201) {
        throw new Error(
          `TeamHub CLI credential preparation failed (${response.status})`,
        );
      }
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        throw new Error("TeamHub returned an invalid Agent CLI identity");
      }
      const credential = value as Credential | null;
      if (
        !credential ||
        credential.agent_id !== identity.agentId ||
        credential.tenant_id !== identity.tenantId ||
        typeof credential.credential_id !== "string" ||
        !/^th_agent_[A-Za-z0-9_-]{43}$/u.test(credential.access_token)
      ) {
        throw new Error("TeamHub returned an invalid Agent CLI identity");
      }
      return { accessToken: credential.access_token };
    },
    async issueRunToken(identity, request, signal) {
      const url = new URL(options.baseUrl);
      url.pathname = `${url.pathname.replace(/\/+$/u, "")}/internal/agents/${encodeURIComponent(identity.agentId)}/run-tokens`;
      const timeoutSignal = AbortSignal.timeout(20_000);
      const effectiveSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;
      let response: Response;
      try {
        response = await (options.fetch ?? globalThis.fetch)(url, {
          method: "POST",
          redirect: "error",
          signal: effectiveSignal,
          headers: {
            authorization: `Bearer ${options.serviceToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            run_id: request.runId,
            ...(request.contextKind
              ? { context_kind: request.contextKind }
              : {}),
            ...(request.contextId ? { context_id: request.contextId } : {}),
            ...(request.policyMode ? { policy_mode: request.policyMode } : {}),
            ...(request.computerId ? { computer_id: request.computerId } : {}),
            ...(request.workspaceGrantId
              ? { workspace_grant_id: request.workspaceGrantId }
              : {}),
            ...(request.ttlSeconds !== undefined
              ? { ttl_seconds: request.ttlSeconds }
              : {}),
          }),
        });
      } catch {
        throw new Error("TeamHub Run Token issuance failed");
      }
      if (response.status !== 201) {
        throw new Error(
          `TeamHub Run Token issuance failed (${response.status})`,
        );
      }
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        throw new Error("TeamHub returned an invalid Run Token payload");
      }
      const issued = value as Record<string, unknown> | null;
      if (
        !issued ||
        issued.agent_id !== identity.agentId ||
        issued.tenant_id !== identity.tenantId ||
        typeof issued.jti !== "string" ||
        typeof issued.run_id !== "string" ||
        typeof issued.context_kind !== "string" ||
        typeof issued.context_id !== "string" ||
        typeof issued.policy_mode !== "string" ||
        typeof issued.expires_at !== "string" ||
        typeof issued.access_token !== "string" ||
        !RUN_TOKEN_RE.test(issued.access_token)
      ) {
        throw new Error("TeamHub returned an invalid Run Token payload");
      }
      return {
        jti: issued.jti,
        accessToken: issued.access_token,
        runId: issued.run_id,
        contextKind: issued.context_kind,
        contextId: issued.context_id,
        policyMode: issued.policy_mode,
        externalNonOwner: issued.external_non_owner === true,
        assignmentRevision:
          typeof issued.assignment_revision === "number"
            ? issued.assignment_revision
            : 0,
        expiresAt: issued.expires_at,
      };
    },
    async revokeRunTokens(identity, request, signal) {
      const url = new URL(options.baseUrl);
      url.pathname = `${url.pathname.replace(/\/+$/u, "")}/internal/agents/${encodeURIComponent(identity.agentId)}/run-tokens/revoke`;
      const timeoutSignal = AbortSignal.timeout(10_000);
      const effectiveSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;
      let response: Response;
      try {
        response = await (options.fetch ?? globalThis.fetch)(url, {
          method: "POST",
          redirect: "error",
          signal: effectiveSignal,
          headers: {
            authorization: `Bearer ${options.serviceToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ...(request.runId ? { run_id: request.runId } : {}),
            ...(request.jti ? { jti: request.jti } : {}),
          }),
        });
      } catch {
        throw new Error("TeamHub Run Token revocation failed");
      }
      if (response.status !== 200 && response.status !== 204) {
        throw new Error(
          `TeamHub Run Token revocation failed (${response.status})`,
        );
      }
    },
  };
}
