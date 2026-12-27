-- Batched read queries for Vault Mirror workspace collection.

-- name: ListVaultMirrorOwnerAgents :many
SELECT ar.actor_id,
       COALESCE(ar.agent_management_id, '')::text AS agent_management_id,
       a.display_name,
       ar.description,
       ar.instructions,
       ar.agent_type,
       ar.status,
       COALESCE(ar.helper_purpose, '')::text AS helper_purpose,
       ar.helper_rule,
       COALESCE(ar.avatar_key, '')::text AS avatar_key,
       ar.configuration_revision,
       ar.inherit_shared_mcps,
       ar.updated_at
FROM agent_registrations ar
JOIN actors a
  ON a.id = ar.actor_id
 AND a.tenant_id = ar.tenant_id
WHERE ar.tenant_id = sqlc.arg(tenant_id)::text
  AND (
      ar.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR (ar.agent_type = 'anotherme' AND ar.represented_human_actor_id = sqlc.arg(owner_actor_id)::text)
  )
  AND ar.status IN ('active', 'archived')
ORDER BY CASE WHEN ar.agent_type = 'anotherme' THEN 0 ELSE 1 END,
         a.created_at ASC,
         ar.actor_id ASC;

-- name: ListVaultMirrorAgentMemories :many
SELECT m.agent_id, m.revision, m.document
FROM agent_memories m
JOIN agent_registrations ar
  ON ar.agent_management_id = m.agent_id
 AND ar.tenant_id = sqlc.arg(tenant_id)::text
WHERE m.agent_id = ANY(sqlc.arg(agent_management_ids)::text[])
ORDER BY m.agent_id ASC;

-- name: ListVaultMirrorAgentMemoryJournalEntries :many
WITH requested_agents AS (
    SELECT DISTINCT agent_id
    FROM unnest(sqlc.arg(agent_management_ids)::text[]) AS req(agent_id)
)
SELECT j.id, j.agent_id, j.work_item_id, j.month_key, j.entry_line,
       j.occurred_at, j.created_at, j.entry_source, j.entry_fingerprint
FROM requested_agents req
JOIN agent_registrations ar
  ON ar.agent_management_id = req.agent_id
 AND ar.tenant_id = sqlc.arg(tenant_id)::text
CROSS JOIN LATERAL (
    SELECT e.id, e.agent_id, e.work_item_id, e.month_key, e.entry_line,
           e.occurred_at, e.created_at, e.entry_source, e.entry_fingerprint
    FROM agent_memory_journal_entries e
    WHERE e.agent_id = req.agent_id
    ORDER BY e.month_key DESC, e.occurred_at ASC, e.id ASC
    LIMIT 1000
) j
ORDER BY j.agent_id ASC, j.month_key DESC, j.occurred_at ASC, j.id ASC;

-- name: ListVaultMirrorAgentMemoryLatestRevisionTimes :many
WITH requested_agents AS (
    SELECT DISTINCT agent_id
    FROM unnest(sqlc.arg(agent_management_ids)::text[]) AS req(agent_id)
)
SELECT r.agent_id, r.created_at
FROM requested_agents req
JOIN agent_registrations ar
  ON ar.agent_management_id = req.agent_id
 AND ar.tenant_id = sqlc.arg(tenant_id)::text
CROSS JOIN LATERAL (
    SELECT rev.agent_id, rev.created_at
    FROM agent_memory_revisions rev
    WHERE rev.agent_id = req.agent_id
      AND rev.created_at >= clock_timestamp() - interval '90 days'
    ORDER BY rev.created_at DESC, rev.id DESC
    LIMIT 1
) r
ORDER BY r.agent_id ASC;

-- name: ListVaultMirrorAgentLookAroundConfigs :many
SELECT agent_actor_id, enabled, cadence_preset, interval_hours, weekdays_only,
       active_hours_start, active_hours_end, timezone, max_duration_sec,
       max_active_suggestions, featured_suggestions_limit,
       scope_repos_json, scope_channels_json
FROM agent_look_around_configs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = ANY(sqlc.arg(agent_actor_ids)::text[])
ORDER BY agent_actor_id ASC;

-- name: ListVaultMirrorAgentRoutines :many
SELECT rr.id,
       rr.room_id,
       rr.name,
       COALESCE(rr.cadence_kind, '')::text AS cadence_kind,
       rr.timezone,
       COALESCE(rr.cron_expression, '')::text AS cron_expression,
       rr.hour,
       rr.minute,
       rr.weekdays,
       rr.interval_minutes,
       rr.instruction,
       COALESCE(rr.model_override, '')::text AS model_override,
       rr.enabled,
       (rr.precheck_command IS NOT NULL AND rr.precheck_command <> '')::boolean AS has_precheck,
       COALESCE(rr.mention_actor_id, '')::text AS mention_actor_id,
       COALESCE(rr.template_agent_actor_id, '')::text AS template_agent_actor_id
FROM room_reminders rr
JOIN rooms rm
  ON rm.id = rr.room_id
 AND rm.tenant_id = rr.tenant_id
 AND rm.deleted_at IS NULL
JOIN active_room_members arm
  ON arm.room_id = rr.room_id
 AND arm.tenant_id = rr.tenant_id
 AND arm.actor_id = sqlc.arg(owner_actor_id)::text
WHERE rr.tenant_id = sqlc.arg(tenant_id)::text
  AND (
      rr.mention_actor_id = ANY(sqlc.arg(agent_actor_ids)::text[])
      OR rr.template_agent_actor_id = ANY(sqlc.arg(agent_actor_ids)::text[])
  )
  AND rr.cadence_kind IN ('daily', 'weekly', 'every_n_minutes', 'cron')
ORDER BY rr.created_at ASC, rr.id ASC;

-- name: ListVaultMirrorAgentOwnedMCPServers :many
SELECT mcp_server_id, tenant_id, scope, agent_actor_id, name, transport, url, command,
       args_json, headers_ciphertext, env_ciphertext, secret_metadata_json,
       allowed_tools_json, enabled, created_by_actor_id, created_at, updated_at
FROM agent_mcp_servers
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND scope = 'agent'
  AND agent_actor_id = ANY(sqlc.arg(agent_actor_ids)::text[])
ORDER BY agent_actor_id ASC, lower(name) ASC, mcp_server_id ASC;

-- name: ListVaultMirrorAgentConnectorKeys :many
SELECT DISTINCT g.agent_actor_id,
       COALESCE(NULLIF(conn.toolkit_slug, ''), conn.provider)::text AS connector_key
FROM external_connection_agent_grants g
JOIN external_connections conn ON conn.id = g.connection_id
WHERE g.tenant_id = sqlc.arg(tenant_id)::text
  AND g.agent_actor_id = ANY(sqlc.arg(agent_actor_ids)::text[])
  AND g.status = 'active'
  AND conn.status = 'active'
ORDER BY g.agent_actor_id ASC, connector_key ASC;

-- name: ListVaultMirrorAgentWebhookNames :many
SELECT target_agent_id::text AS agent_actor_id, name
FROM webhook_endpoints
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND target_agent_id = ANY(sqlc.arg(agent_actor_ids)::text[])
ORDER BY target_agent_id ASC, name ASC;

-- name: ListVaultMirrorAgentBoundSkills :many
SELECT binding.agent_actor_id,
       binding.skill_id,
       binding.manifest_version,
       binding.enabled,
       manifest.manifest_id,
       skill.name AS skill_name
FROM agent_skill_bindings binding
JOIN skills skill
  ON skill.skill_id = binding.skill_id
 AND cardinality(skill.default_agent_types) = 0
JOIN skill_manifests manifest
  ON manifest.skill_id = binding.skill_id
 AND manifest.manifest_version = binding.manifest_version
 AND manifest.package_state = 'sealed'
 AND manifest.state = 'active'
WHERE binding.tenant_id = sqlc.arg(tenant_id)::text
  AND binding.agent_actor_id = ANY(sqlc.arg(agent_actor_ids)::text[])
  AND binding.enabled = true
  AND binding.deleted_at IS NULL
  AND (
      (skill.owner_kind = 'tenant' AND skill.tenant_id = binding.tenant_id)
      OR (skill.owner_kind = 'platform' AND skill.tenant_id IS NULL)
  )
ORDER BY binding.agent_actor_id ASC, binding.skill_id ASC;

-- name: ListVaultMirrorSkillPackageFilesByManifestIDs :many
SELECT manifest.manifest_id,
       file.path::text AS path,
       file.size_bytes::bigint AS size_bytes,
       file.object_key::text AS object_key
FROM skill_manifests manifest
JOIN skills skill
  ON skill.skill_id = manifest.skill_id
CROSS JOIN LATERAL jsonb_to_recordset(manifest.files)
    AS file(path text, media_type text, size_bytes bigint, sha256 text, object_key text)
WHERE manifest.manifest_id = ANY(sqlc.arg(manifest_ids)::text[])
  AND manifest.package_state = 'sealed'
  AND manifest.state = 'active'
  AND (
      (skill.owner_kind = 'tenant' AND skill.tenant_id = sqlc.arg(tenant_id)::text)
      OR (skill.owner_kind = 'platform' AND skill.tenant_id IS NULL)
  )
ORDER BY manifest.manifest_id ASC, file.path COLLATE "C";
