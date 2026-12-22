-- name: ListOwnerSystemModelRoutes :many
SELECT
    route.tenant_id,
    route.owner_actor_id,
    route.workload_kind,
    route.mode,
    coalesce(route.computer_id, '')::text AS computer_id,
    coalesce(route.local_runtime_type, '')::text AS local_runtime_type,
    coalesce(route.runtime_model, '')::text AS runtime_model,
    coalesce(route.runtime_reasoning_effort, '')::text AS runtime_reasoning_effort,
    route.runtime_temperature,
    route.updated_at
FROM system_model_routes route
WHERE route.tenant_id = sqlc.arg(tenant_id)::text
  AND route.owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY route.workload_kind;

-- name: ListActiveSystemModelRouteOverrides :many
-- Active custom overrides paired with a live (non-removed) Local Computer owned
-- by the same Human. Empty tenant_id or owner_actor_id matches all owners,
-- matching ListAnotherMePlacements.
SELECT
    route.tenant_id,
    route.owner_actor_id,
    route.workload_kind,
    route.computer_id::text AS computer_id,
    route.local_runtime_type::text AS local_runtime_type,
    coalesce(route.runtime_model, '')::text AS runtime_model,
    coalesce(route.runtime_reasoning_effort, '')::text AS runtime_reasoning_effort,
    route.runtime_temperature
FROM system_model_routes route
JOIN local_computers computer
  ON computer.computer_id = route.computer_id
 AND computer.owner_tenant_id = route.tenant_id
 AND computer.owner_actor_id = route.owner_actor_id
 AND computer.removed_at IS NULL
WHERE route.mode = 'custom'
  AND route.computer_id IS NOT NULL
  AND route.local_runtime_type IS NOT NULL
  AND (sqlc.arg(tenant_id)::text = '' OR route.tenant_id = sqlc.arg(tenant_id)::text)
  AND (sqlc.arg(owner_actor_id)::text = '' OR route.owner_actor_id = sqlc.arg(owner_actor_id)::text)
ORDER BY route.tenant_id, route.owner_actor_id, route.workload_kind;

-- name: UpsertSystemModelRoute :one
INSERT INTO system_model_routes (
    tenant_id,
    owner_actor_id,
    workload_kind,
    mode,
    computer_id,
    local_runtime_type,
    runtime_model,
    runtime_reasoning_effort,
    runtime_temperature,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(workload_kind)::text,
    sqlc.arg(mode)::text,
    sqlc.narg(computer_id)::text,
    sqlc.narg(local_runtime_type)::text,
    sqlc.narg(runtime_model)::text,
    sqlc.narg(runtime_reasoning_effort)::text,
    sqlc.narg(runtime_temperature)::double precision,
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id, workload_kind) DO UPDATE
SET mode = EXCLUDED.mode,
    computer_id = EXCLUDED.computer_id,
    local_runtime_type = EXCLUDED.local_runtime_type,
    runtime_model = EXCLUDED.runtime_model,
    runtime_reasoning_effort = EXCLUDED.runtime_reasoning_effort,
    runtime_temperature = EXCLUDED.runtime_temperature,
    updated_at = EXCLUDED.updated_at
RETURNING
    tenant_id,
    owner_actor_id,
    workload_kind,
    mode,
    coalesce(computer_id, '')::text AS computer_id,
    coalesce(local_runtime_type, '')::text AS local_runtime_type,
    coalesce(runtime_model, '')::text AS runtime_model,
    coalesce(runtime_reasoning_effort, '')::text AS runtime_reasoning_effort,
    runtime_temperature,
    updated_at;
