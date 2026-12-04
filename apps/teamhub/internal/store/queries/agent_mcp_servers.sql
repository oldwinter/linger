-- name: AuthorizeAgentMCPServerRead :one
SELECT registration.actor_id, registration.tenant_id, registration.agent_management_id,
       registration.inherit_shared_mcps, caller.id AS caller_actor_id
FROM agent_registrations registration
JOIN actors caller ON caller.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active'
  AND registration.agent_type IN ('general', 'anotherme')
  AND caller.account_id = sqlc.arg(account_id)::text
  AND caller.kind = 'human'
  AND (
      registration.created_by_actor_id = caller.id
      OR (registration.agent_type = 'anotherme' AND registration.represented_human_actor_id = caller.id)
      OR (registration.agent_type = 'general' AND registration.visibility_scope = 'workspace')
  );

-- name: AuthorizeAgentMCPServerWrite :one
SELECT registration.actor_id, registration.tenant_id, registration.agent_management_id,
       registration.inherit_shared_mcps, caller.id AS caller_actor_id
FROM agent_registrations registration
JOIN actors caller ON caller.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active'
  AND registration.agent_type IN ('general', 'anotherme')
  AND caller.account_id = sqlc.arg(account_id)::text
  AND caller.kind = 'human'
  AND (
      registration.created_by_actor_id = caller.id
      OR (registration.agent_type = 'anotherme' AND registration.represented_human_actor_id = caller.id)
  )
FOR UPDATE OF registration;

-- name: LockMCPServerScope :exec
SELECT pg_advisory_xact_lock(
    hashtextextended('mcp-server-scope:' || sqlc.arg(tenant_id)::text || ':' || sqlc.arg(scope_key)::text, 0)
);

-- name: AuthorizeTenantSharedMCPServerAccess :one
SELECT caller.id AS caller_actor_id, caller.tenant_id
FROM actors caller
WHERE caller.tenant_id = sqlc.arg(tenant_id)::text
  AND caller.account_id = sqlc.arg(account_id)::text
  AND caller.kind = 'human';

-- name: GetAgentRegistrationByManagementIDForMCP :one
SELECT actor_id, tenant_id, agent_management_id, inherit_shared_mcps
FROM agent_registrations
WHERE agent_management_id = sqlc.arg(agent_management_id)::text
  AND status = 'active';

-- name: GetAgentRegistrationByActorIDForMCP :one
SELECT actor_id, tenant_id, agent_management_id, inherit_shared_mcps
FROM agent_registrations
WHERE actor_id = sqlc.arg(agent_actor_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'active';

-- name: ListAgentOwnedMCPServers :many
SELECT mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
       args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
       allowed_tools_json, enabled, created_by_actor_id, created_at, updated_at
FROM agent_mcp_servers
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND scope = 'agent'
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
ORDER BY lower(name), mcp_server_id;

-- name: ListTenantSharedMCPServers :many
SELECT mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
       args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
       allowed_tools_json, enabled, created_by_actor_id, created_at, updated_at
FROM agent_mcp_servers
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND scope = 'tenant_shared'
ORDER BY lower(name), mcp_server_id;

-- name: ListEffectiveAgentMCPServers :many
SELECT s.mcp_server_id, s.tenant_id, s.scope, s.agent_actor_id, s.name, s.transport, s.url, s.command,
       s.args_json, s.headers_ciphertext, s.env_ciphertext, s.secret_metadata_json,
       s.allowed_tools_json, s.enabled, s.created_by_actor_id, s.created_at, s.updated_at
FROM agent_mcp_servers s
JOIN agent_registrations r
  ON r.actor_id = sqlc.arg(agent_actor_id)::text
 AND r.tenant_id = s.tenant_id
 AND r.status = 'active'
WHERE s.enabled = true
  AND (
      (s.scope = 'agent' AND s.agent_actor_id = r.actor_id)
      OR (s.scope = 'tenant_shared' AND r.inherit_shared_mcps = true)
  )
ORDER BY CASE WHEN s.scope = 'agent' THEN 0 ELSE 1 END, lower(s.name), s.mcp_server_id;

-- name: GetAgentMCPServerByID :one
SELECT mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
       args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
       allowed_tools_json, enabled, created_by_actor_id, created_at, updated_at
FROM agent_mcp_servers
WHERE mcp_server_id = sqlc.arg(mcp_server_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: GetAgentMCPServerByIDForUpdate :one
SELECT mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
       args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
       allowed_tools_json, enabled, created_by_actor_id, created_at, updated_at
FROM agent_mcp_servers
WHERE mcp_server_id = sqlc.arg(mcp_server_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
FOR UPDATE;

-- name: InsertAgentMCPServer :one
INSERT INTO agent_mcp_servers (
    mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
    args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
    allowed_tools_json, enabled, created_by_actor_id
)
VALUES (
    sqlc.arg(mcp_server_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(scope)::text,
    sqlc.narg(agent_actor_id)::text,
    sqlc.arg(name)::text,
    sqlc.arg(transport)::text,
    sqlc.narg(url)::text,
    sqlc.narg(command)::text,
    sqlc.arg(args_json)::jsonb,
    sqlc.narg(headers_ciphertext)::bytea,
    sqlc.narg(env_ciphertext)::bytea,
    sqlc.arg(secret_metadata_json)::jsonb,
    sqlc.arg(allowed_tools_json)::jsonb,
    sqlc.arg(enabled)::boolean,
    sqlc.arg(created_by_actor_id)::text
)
RETURNING mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
          args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
          allowed_tools_json, enabled, created_by_actor_id, created_at, updated_at;

-- name: UpdateAgentMCPServer :one
UPDATE agent_mcp_servers
SET name = sqlc.arg(name)::text,
    url = sqlc.narg(url)::text,
    command = sqlc.narg(command)::text,
    args_json = sqlc.arg(args_json)::jsonb,
    headers_ciphertext = sqlc.narg(headers_ciphertext)::bytea,
    env_ciphertext = sqlc.narg(env_ciphertext)::bytea,
    secret_metadata_json = sqlc.arg(secret_metadata_json)::jsonb,
    allowed_tools_json = sqlc.arg(allowed_tools_json)::jsonb,
    enabled = sqlc.arg(enabled)::boolean,
    updated_at = clock_timestamp()
WHERE mcp_server_id = sqlc.arg(mcp_server_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
RETURNING mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
          args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
          allowed_tools_json, enabled, created_by_actor_id, created_at, updated_at;

-- name: DeleteAgentMCPServer :execrows
DELETE FROM agent_mcp_servers
WHERE mcp_server_id = sqlc.arg(mcp_server_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: SetAgentInheritSharedMCPs :execrows
UPDATE agent_registrations
SET inherit_shared_mcps = sqlc.arg(inherit_shared_mcps)::boolean,
    configuration_revision = configuration_revision + 1,
    runtime_configuration_revision = runtime_configuration_revision + 1,
    updated_at = clock_timestamp()
WHERE actor_id = sqlc.arg(agent_actor_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'active';

-- name: BumpAgentMCPConfigurationRevision :exec
UPDATE agent_registrations
SET configuration_revision = configuration_revision + 1,
    runtime_configuration_revision = runtime_configuration_revision + 1,
    updated_at = clock_timestamp()
WHERE actor_id = sqlc.arg(agent_actor_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'active';

-- name: BumpTenantSharedMCPConfigurationRevisions :exec
UPDATE agent_registrations
SET configuration_revision = configuration_revision + 1,
    runtime_configuration_revision = runtime_configuration_revision + 1,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND inherit_shared_mcps = true
  AND status = 'active';
