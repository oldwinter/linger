-- name: GetLocalPrivacyRouterConfig :one
SELECT tenant_id, computer_id, policy_json, glossary_json,
       routing_policies_json, reference_model_id, updated_at
FROM local_privacy_router_configs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND computer_id = sqlc.arg(computer_id)::text;

-- name: UpsertLocalPrivacyRouterConfig :one
INSERT INTO local_privacy_router_configs (
  tenant_id, computer_id, policy_json, glossary_json,
  routing_policies_json, reference_model_id, updated_at
) VALUES (
  sqlc.arg(tenant_id)::text,
  sqlc.arg(computer_id)::text,
  sqlc.arg(policy_json)::jsonb,
  sqlc.arg(glossary_json)::jsonb,
  sqlc.arg(routing_policies_json)::jsonb,
  sqlc.arg(reference_model_id)::text,
  clock_timestamp()
)
ON CONFLICT (tenant_id, computer_id) DO UPDATE
SET policy_json = EXCLUDED.policy_json,
    glossary_json = EXCLUDED.glossary_json,
    routing_policies_json = EXCLUDED.routing_policies_json,
    reference_model_id = EXCLUDED.reference_model_id,
    updated_at = EXCLUDED.updated_at
RETURNING tenant_id, computer_id, policy_json, glossary_json,
          routing_policies_json, reference_model_id, updated_at;

-- name: GetLocalComputeMeshConfig :one
SELECT computer_id, game_mode_enabled, updated_at
FROM local_compute_mesh_configs
WHERE computer_id = sqlc.arg(computer_id)::text;

-- name: UpsertLocalComputeMeshConfig :one
INSERT INTO local_compute_mesh_configs (
  computer_id, game_mode_enabled, updated_at
) VALUES (
  sqlc.arg(computer_id)::text,
  sqlc.arg(game_mode_enabled)::boolean,
  clock_timestamp()
)
ON CONFLICT (computer_id) DO UPDATE
SET game_mode_enabled = EXCLUDED.game_mode_enabled,
    updated_at = EXCLUDED.updated_at
RETURNING computer_id, game_mode_enabled, updated_at;
