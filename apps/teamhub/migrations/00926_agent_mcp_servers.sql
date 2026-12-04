-- +goose Up
-- Per-Agent and Tenant-shared external MCP server registry with encrypted
-- HTTP authentication headers and Stdio environment credentials. Plaintext
-- secrets are never returned by public APIs or written into Agent prompts.

ALTER TABLE public.agent_registrations
    ADD COLUMN inherit_shared_mcps boolean NOT NULL DEFAULT false;

CREATE TABLE public.agent_mcp_servers (
    mcp_server_id text PRIMARY KEY,
    tenant_id text NOT NULL,
    scope text NOT NULL CHECK (scope IN ('agent', 'tenant_shared')),
    agent_actor_id text REFERENCES public.agent_registrations(actor_id) ON DELETE CASCADE,
    name text NOT NULL CHECK (length(name) >= 1 AND length(name) <= 64),
    transport text NOT NULL CHECK (transport IN ('streamable_http', 'sse', 'stdio')),
    url text,
    command text,
    args_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(args_json) = 'array'),
    headers_ciphertext bytea,
    env_ciphertext bytea,
    secret_metadata_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(secret_metadata_json) = 'array'),
    allowed_tools_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(allowed_tools_json) = 'array'),
    enabled boolean NOT NULL DEFAULT true,
    created_by_actor_id text NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT agent_mcp_servers_scope_agent_check
        CHECK ((scope = 'agent') = (agent_actor_id IS NOT NULL)),
    CONSTRAINT agent_mcp_servers_transport_shape_check
        CHECK (
            (transport IN ('streamable_http', 'sse') AND url IS NOT NULL AND command IS NULL)
            OR (transport = 'stdio' AND command IS NOT NULL AND url IS NULL)
        )
);

CREATE UNIQUE INDEX idx_agent_mcp_servers_scope_name
    ON public.agent_mcp_servers (tenant_id, scope, COALESCE(agent_actor_id, ''), lower(name));

CREATE INDEX idx_agent_mcp_servers_tenant_agent
    ON public.agent_mcp_servers (tenant_id, agent_actor_id)
    WHERE scope = 'agent';

CREATE INDEX idx_agent_mcp_servers_tenant_shared
    ON public.agent_mcp_servers (tenant_id)
    WHERE scope = 'tenant_shared';

-- +goose Down
DROP TABLE public.agent_mcp_servers;
ALTER TABLE public.agent_registrations DROP COLUMN inherit_shared_mcps;
