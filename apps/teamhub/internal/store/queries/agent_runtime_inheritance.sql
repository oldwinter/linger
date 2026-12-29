-- Queries for resolving inherited Agent runtime configuration during General
-- Agent creation. All reads strictly scope by tenant_id and Sponsor ownership.

-- name: GetAgentRuntimeInheritanceSource :one
SELECT actor_id,
       tenant_id,
       status,
       agent_type,
       created_by_actor_id,
       represented_human_actor_id,
       user_artifact_owner_actor_id,
       computer_id,
       workspace_grant_id,
       local_runtime_type,
       runtime_model,
       runtime_reasoning_effort,
       follows_another_me_runtime,
       pending_runtime_type,
       pending_runtime_model,
       pending_runtime_reasoning_effort
FROM agent_registrations
WHERE actor_id = sqlc.arg(actor_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: GetSponsorAnotherMeRuntimeSource :one
SELECT actor_id,
       tenant_id,
       status,
       agent_type,
       created_by_actor_id,
       represented_human_actor_id,
       user_artifact_owner_actor_id,
       computer_id,
       workspace_grant_id,
       local_runtime_type,
       runtime_model,
       runtime_reasoning_effort,
       follows_another_me_runtime,
       pending_runtime_type,
       pending_runtime_model,
       pending_runtime_reasoning_effort
FROM agent_registrations
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) = sqlc.arg(sponsor_actor_id)::text
  AND agent_type = 'anotherme'
  AND status = 'active'
LIMIT 1;
