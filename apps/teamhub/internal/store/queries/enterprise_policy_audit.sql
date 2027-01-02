-- name: UpsertEnterpriseSecurityPolicy :one
INSERT INTO enterprise_security_policies (
    org_id, tenant_id, policy_version,
    airgap_zero_egress, block_public_cloud_models,
    allowed_model_providers, allowed_egress_cidrs,
    allow_external_mcp, allowed_mcp_servers,
    allow_web_search, allow_mobile_relay, allow_skill_external_install,
    require_sso_login, max_session_ttl_hours, audit_retention_days,
    dlp_redact_secrets, custom_rules_json, locked_fields,
    updated_by_account_id
)
VALUES (
    $1, $2, 1,
    $3, $4,
    $5, $6,
    $7, $8,
    $9, $10, $11,
    $12, $13, $14,
    $15, $16, $17,
    $18
)
ON CONFLICT (org_id) DO UPDATE SET
    policy_version = enterprise_security_policies.policy_version + 1,
    airgap_zero_egress = EXCLUDED.airgap_zero_egress,
    block_public_cloud_models = EXCLUDED.block_public_cloud_models,
    allowed_model_providers = EXCLUDED.allowed_model_providers,
    allowed_egress_cidrs = EXCLUDED.allowed_egress_cidrs,
    allow_external_mcp = EXCLUDED.allow_external_mcp,
    allowed_mcp_servers = EXCLUDED.allowed_mcp_servers,
    allow_web_search = EXCLUDED.allow_web_search,
    allow_mobile_relay = EXCLUDED.allow_mobile_relay,
    allow_skill_external_install = EXCLUDED.allow_skill_external_install,
    require_sso_login = EXCLUDED.require_sso_login,
    max_session_ttl_hours = EXCLUDED.max_session_ttl_hours,
    audit_retention_days = EXCLUDED.audit_retention_days,
    dlp_redact_secrets = EXCLUDED.dlp_redact_secrets,
    custom_rules_json = EXCLUDED.custom_rules_json,
    locked_fields = EXCLUDED.locked_fields,
    updated_by_account_id = EXCLUDED.updated_by_account_id,
    updated_at = now()
RETURNING org_id, tenant_id, policy_version,
          airgap_zero_egress, block_public_cloud_models,
          allowed_model_providers, allowed_egress_cidrs,
          allow_external_mcp, allowed_mcp_servers,
          allow_web_search, allow_mobile_relay, allow_skill_external_install,
          require_sso_login, max_session_ttl_hours, audit_retention_days,
          dlp_redact_secrets, custom_rules_json, locked_fields,
          updated_by_account_id, created_at, updated_at;

-- name: GetEnterpriseSecurityPolicyByOrgID :one
SELECT org_id, tenant_id, policy_version,
       airgap_zero_egress, block_public_cloud_models,
       allowed_model_providers, allowed_egress_cidrs,
       allow_external_mcp, allowed_mcp_servers,
       allow_web_search, allow_mobile_relay, allow_skill_external_install,
       require_sso_login, max_session_ttl_hours, audit_retention_days,
       dlp_redact_secrets, custom_rules_json, locked_fields,
       updated_by_account_id, created_at, updated_at
FROM enterprise_security_policies
WHERE org_id = $1;

-- name: GetEnterpriseSecurityPolicyByTenantID :one
SELECT org_id, tenant_id, policy_version,
       airgap_zero_egress, block_public_cloud_models,
       allowed_model_providers, allowed_egress_cidrs,
       allow_external_mcp, allowed_mcp_servers,
       allow_web_search, allow_mobile_relay, allow_skill_external_install,
       require_sso_login, max_session_ttl_hours, audit_retention_days,
       dlp_redact_secrets, custom_rules_json, locked_fields,
       updated_by_account_id, created_at, updated_at
FROM enterprise_security_policies
WHERE tenant_id = $1;

-- name: GetStrictestEnterpriseMaxSessionTTLHours :one
-- Returns the strictest (minimum) positive max_session_ttl_hours policy across
-- explicit tenant_ids, active enterprise memberships of account_id, and
-- non-inactive actor tenants of account_id in a single indexed query. Returns
-- 0 when no policy row applies.
SELECT COALESCE(MIN(p.max_session_ttl_hours), 0)::int AS max_session_ttl_hours
FROM enterprise_security_policies p
WHERE p.max_session_ttl_hours > 0
  AND p.tenant_id IN (
      SELECT unnest(sqlc.arg(tenant_ids)::text[])
      UNION
      SELECT m.tenant_id
      FROM enterprise_memberships m
      WHERE sqlc.arg(account_id)::text <> ''
        AND m.account_id = sqlc.arg(account_id)::text
        AND m.status = 'active'
      UNION
      SELECT a.tenant_id
      FROM actors a
      WHERE sqlc.arg(account_id)::text <> ''
        AND a.account_id = sqlc.arg(account_id)::text
        AND NOT EXISTS (
            SELECT 1
            FROM enterprise_memberships m
            WHERE m.tenant_id = a.tenant_id
              AND m.account_id = sqlc.arg(account_id)::text
              AND m.status <> 'active'
        )
  );

-- name: AppendEnterpriseAuditEvent :one
INSERT INTO enterprise_audit_events (
    id, org_id, tenant_id, chain_seq, occurred_at,
    category, action, outcome, severity,
    actor_account_id, actor_actor_id, actor_email, actor_role,
    target_type, target_id, request_id, client_ip, user_agent,
    metadata_json, prev_hash, event_hash
)
VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9,
    $10, $11, $12, $13,
    $14, $15, $16, $17, $18,
    $19, $20, $21
)
RETURNING id, org_id, tenant_id, chain_seq, occurred_at,
          category, action, outcome, severity,
          actor_account_id, actor_actor_id, actor_email, actor_role,
          target_type, target_id, request_id, client_ip, user_agent,
          metadata_json, prev_hash, event_hash;

-- name: GetLatestEnterpriseAuditEvent :one
SELECT id, org_id, tenant_id, chain_seq, occurred_at,
       category, action, outcome, severity,
       actor_account_id, actor_actor_id, actor_email, actor_role,
       target_type, target_id, request_id, client_ip, user_agent,
       metadata_json, prev_hash, event_hash
FROM enterprise_audit_events
WHERE org_id = $1
ORDER BY chain_seq DESC
LIMIT 1;

-- name: ListEnterpriseAuditEvents :many
SELECT id, org_id, tenant_id, chain_seq, occurred_at,
       category, action, outcome, severity,
       actor_account_id, actor_actor_id, actor_email, actor_role,
       target_type, target_id, request_id, client_ip, user_agent,
       metadata_json, prev_hash, event_hash
FROM enterprise_audit_events
WHERE org_id = sqlc.arg(org_id)
  AND (sqlc.arg(category_filter)::text = '' OR category = sqlc.arg(category_filter)::text)
  AND (sqlc.arg(action_filter)::text = '' OR action = sqlc.arg(action_filter)::text)
  AND (sqlc.arg(outcome_filter)::text = '' OR outcome = sqlc.arg(outcome_filter)::text)
  AND (sqlc.arg(actor_account_id_filter)::text = '' OR actor_account_id = sqlc.arg(actor_account_id_filter)::text)
  AND (sqlc.arg(before_seq)::bigint = 0 OR chain_seq < sqlc.arg(before_seq)::bigint)
ORDER BY chain_seq DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: ListEnterpriseAuditEventsRange :many
SELECT id, org_id, tenant_id, chain_seq, occurred_at,
       category, action, outcome, severity,
       actor_account_id, actor_actor_id, actor_email, actor_role,
       target_type, target_id, request_id, client_ip, user_agent,
       metadata_json, prev_hash, event_hash
FROM enterprise_audit_events
WHERE org_id = sqlc.arg(org_id)
  AND chain_seq >= sqlc.arg(from_seq)::bigint
  AND (sqlc.arg(to_seq)::bigint = 0 OR chain_seq <= sqlc.arg(to_seq)::bigint)
ORDER BY chain_seq ASC
LIMIT sqlc.arg(max_rows)::int;

-- name: CountEnterpriseAuditEvents :one
SELECT COUNT(*)::bigint AS total_count
FROM enterprise_audit_events
WHERE org_id = $1;
