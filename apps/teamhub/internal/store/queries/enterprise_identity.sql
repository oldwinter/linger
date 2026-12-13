-- name: CreateEnterpriseOrganization :one
INSERT INTO enterprise_organizations (
    id, tenant_id, slug, display_name, deployment_fingerprint, status
)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING id, tenant_id, slug, display_name, deployment_fingerprint, status, created_at, updated_at;

-- name: GetEnterpriseOrganizationByID :one
SELECT id, tenant_id, slug, display_name, deployment_fingerprint, status, created_at, updated_at
FROM enterprise_organizations
WHERE id = $1;

-- name: GetEnterpriseOrganizationByTenantID :one
SELECT id, tenant_id, slug, display_name, deployment_fingerprint, status, created_at, updated_at
FROM enterprise_organizations
WHERE tenant_id = $1;

-- name: GetEnterpriseOrganizationBySlug :one
SELECT id, tenant_id, slug, display_name, deployment_fingerprint, status, created_at, updated_at
FROM enterprise_organizations
WHERE slug = $1;

-- name: UpdateEnterpriseOrganization :one
UPDATE enterprise_organizations
SET slug = $2,
    display_name = $3,
    deployment_fingerprint = $4,
    status = $5,
    updated_at = now()
WHERE id = $1
RETURNING id, tenant_id, slug, display_name, deployment_fingerprint, status, created_at, updated_at;

-- name: UpsertEnterpriseMembership :one
INSERT INTO enterprise_memberships (
    id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied,
    sso_provider_id, sso_subject, department, invited_by_account_id, joined_at
)
VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8,
    $9, $10, $11, $12, $13
)
ON CONFLICT (org_id, account_id) DO UPDATE SET
    actor_id = COALESCE(EXCLUDED.actor_id, enterprise_memberships.actor_id),
    role = EXCLUDED.role,
    status = EXCLUDED.status,
    seat_occupied = EXCLUDED.seat_occupied,
    sso_provider_id = COALESCE(EXCLUDED.sso_provider_id, enterprise_memberships.sso_provider_id),
    sso_subject = COALESCE(EXCLUDED.sso_subject, enterprise_memberships.sso_subject),
    department = EXCLUDED.department,
    joined_at = COALESCE(enterprise_memberships.joined_at, EXCLUDED.joined_at),
    offboarded_at = CASE WHEN EXCLUDED.status = 'offboarded' THEN COALESCE(enterprise_memberships.offboarded_at, now()) ELSE NULL END,
    offboarded_by_account_id = CASE WHEN EXCLUDED.status = 'offboarded' THEN enterprise_memberships.offboarded_by_account_id ELSE NULL END,
    offboard_reason = CASE WHEN EXCLUDED.status = 'offboarded' THEN enterprise_memberships.offboard_reason ELSE '' END,
    updated_at = now()
RETURNING id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied,
          sso_provider_id, sso_subject, department, invited_by_account_id,
          joined_at, offboarded_at, offboarded_by_account_id, offboard_reason,
          created_at, updated_at;

-- name: GetEnterpriseMembershipByOrgAndAccount :one
SELECT m.id, m.org_id, m.tenant_id, m.account_id, m.actor_id, m.role, m.status, m.seat_occupied,
       m.sso_provider_id, m.sso_subject, m.department, m.invited_by_account_id,
       m.joined_at, m.offboarded_at, m.offboarded_by_account_id, m.offboard_reason,
       m.created_at, m.updated_at,
       a.email AS account_email
FROM enterprise_memberships m
JOIN accounts a ON a.id = m.account_id
WHERE m.org_id = $1 AND m.account_id = $2;

-- name: GetEnterpriseMembershipByID :one
SELECT m.id, m.org_id, m.tenant_id, m.account_id, m.actor_id, m.role, m.status, m.seat_occupied,
       m.sso_provider_id, m.sso_subject, m.department, m.invited_by_account_id,
       m.joined_at, m.offboarded_at, m.offboarded_by_account_id, m.offboard_reason,
       m.created_at, m.updated_at,
       a.email AS account_email
FROM enterprise_memberships m
JOIN accounts a ON a.id = m.account_id
WHERE m.org_id = $1 AND m.id = $2;

-- name: GetEnterpriseMembershipBySSOSubject :one
SELECT m.id, m.org_id, m.tenant_id, m.account_id, m.actor_id, m.role, m.status, m.seat_occupied,
       m.sso_provider_id, m.sso_subject, m.department, m.invited_by_account_id,
       m.joined_at, m.offboarded_at, m.offboarded_by_account_id, m.offboard_reason,
       m.created_at, m.updated_at,
       a.email AS account_email
FROM enterprise_memberships m
JOIN accounts a ON a.id = m.account_id
WHERE m.org_id = $1 AND m.sso_provider_id = $2 AND m.sso_subject = $3;

-- name: ListEnterpriseMemberships :many
SELECT m.id, m.org_id, m.tenant_id, m.account_id, m.actor_id, m.role, m.status, m.seat_occupied,
       m.sso_provider_id, m.sso_subject, m.department, m.invited_by_account_id,
       m.joined_at, m.offboarded_at, m.offboarded_by_account_id, m.offboard_reason,
       m.created_at, m.updated_at,
       a.email AS account_email
FROM enterprise_memberships m
JOIN accounts a ON a.id = m.account_id
WHERE m.org_id = sqlc.arg(org_id)
  AND (sqlc.arg(status_filter)::text = '' OR m.status = sqlc.arg(status_filter)::text)
  AND (sqlc.arg(role_filter)::text = '' OR m.role = sqlc.arg(role_filter)::text)
ORDER BY m.created_at ASC, m.id ASC
LIMIT sqlc.arg(page_limit)::int
OFFSET sqlc.arg(page_offset)::int;

-- name: CountOccupiedEnterpriseSeats :one
SELECT COUNT(*)::int AS occupied_seats
FROM enterprise_memberships
WHERE org_id = $1 AND seat_occupied = true;

-- name: UpdateEnterpriseMembership :one
UPDATE enterprise_memberships
SET role = $3,
    status = $4,
    seat_occupied = $5,
    department = $6,
    offboarded_at = CASE WHEN $4 = 'offboarded' THEN COALESCE(offboarded_at, now()) ELSE NULL END,
    updated_at = now()
WHERE org_id = $1 AND id = $2
RETURNING id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied,
          sso_provider_id, sso_subject, department, invited_by_account_id,
          joined_at, offboarded_at, offboarded_by_account_id, offboard_reason,
          created_at, updated_at;

-- name: OffboardEnterpriseMembership :one
UPDATE enterprise_memberships
SET status = 'offboarded',
    seat_occupied = false,
    offboarded_at = COALESCE(offboarded_at, now()),
    offboarded_by_account_id = $3,
    offboard_reason = $4,
    updated_at = now()
WHERE org_id = $1 AND id = $2
RETURNING id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied,
          sso_provider_id, sso_subject, department, invited_by_account_id,
          joined_at, offboarded_at, offboarded_by_account_id, offboard_reason,
          created_at, updated_at;

-- name: RevokeAccountAuthSessionsWithReason :execrows
UPDATE auth_sessions
SET revoked_at = COALESCE(revoked_at, now()),
    revoked_reason = CASE WHEN revoked_at IS NULL THEN sqlc.arg(reason)::text ELSE revoked_reason END
WHERE account_id = sqlc.arg(account_id) AND revoked_at IS NULL;

-- name: CreateEnterpriseMemberInvitation :one
INSERT INTO enterprise_member_invitations (
    id, org_id, tenant_id, email, role, token_hash, invited_by_account_id, expires_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
RETURNING id, org_id, tenant_id, email, role, status, invited_by_account_id,
          accepted_by_account_id, expires_at, accepted_at, revoked_at, created_at;

-- name: GetEnterpriseMemberInvitationByTokenHash :one
SELECT id, org_id, tenant_id, email, role, status, invited_by_account_id,
       accepted_by_account_id, expires_at, accepted_at, revoked_at, created_at
FROM enterprise_member_invitations
WHERE token_hash = $1;

-- name: ListEnterpriseMemberInvitations :many
SELECT id, org_id, tenant_id, email, role, status, invited_by_account_id,
       accepted_by_account_id, expires_at, accepted_at, revoked_at, created_at
FROM enterprise_member_invitations
WHERE org_id = sqlc.arg(org_id)
  AND (sqlc.arg(status_filter)::text = '' OR status = sqlc.arg(status_filter)::text)
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: AcceptEnterpriseMemberInvitation :one
UPDATE enterprise_member_invitations
SET status = 'accepted',
    accepted_by_account_id = $2,
    accepted_at = now()
WHERE id = $1 AND status = 'pending' AND expires_at > now()
RETURNING id, org_id, tenant_id, email, role, status, invited_by_account_id,
          accepted_by_account_id, expires_at, accepted_at, revoked_at, created_at;

-- name: RevokeEnterpriseMemberInvitation :one
UPDATE enterprise_member_invitations
SET status = 'revoked',
    revoked_at = now()
WHERE org_id = $1 AND id = $2 AND status = 'pending'
RETURNING id, org_id, tenant_id, email, role, status, invited_by_account_id,
          accepted_by_account_id, expires_at, accepted_at, revoked_at, created_at;

-- name: CreateEnterpriseSSOProvider :one
INSERT INTO enterprise_sso_providers (
    id, org_id, tenant_id, slug, display_name, protocol, enabled,
    issuer_url, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
    client_id, client_secret_encrypted, scopes, allowed_email_domains,
    default_role, role_claim_name, role_mapping_json,
    jit_provisioning_enabled, enforce_sso_only, extra_config_json, created_by_account_id
)
VALUES (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, $10, $11, $12,
    $13, $14, $15, $16,
    $17, $18, $19,
    $20, $21, $22, $23
)
RETURNING id, org_id, tenant_id, slug, display_name, protocol, enabled,
          issuer_url, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
          client_id, client_secret_encrypted, scopes, allowed_email_domains,
          default_role, role_claim_name, role_mapping_json,
          jit_provisioning_enabled, enforce_sso_only, extra_config_json,
          created_by_account_id, created_at, updated_at;

-- name: GetEnterpriseSSOProviderByID :one
SELECT id, org_id, tenant_id, slug, display_name, protocol, enabled,
       issuer_url, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
       client_id, client_secret_encrypted, scopes, allowed_email_domains,
       default_role, role_claim_name, role_mapping_json,
       jit_provisioning_enabled, enforce_sso_only, extra_config_json,
       created_by_account_id, created_at, updated_at
FROM enterprise_sso_providers
WHERE org_id = $1 AND id = $2;

-- name: GetEnterpriseSSOProviderBySlug :one
SELECT id, org_id, tenant_id, slug, display_name, protocol, enabled,
       issuer_url, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
       client_id, client_secret_encrypted, scopes, allowed_email_domains,
       default_role, role_claim_name, role_mapping_json,
       jit_provisioning_enabled, enforce_sso_only, extra_config_json,
       created_by_account_id, created_at, updated_at
FROM enterprise_sso_providers
WHERE slug = $1 AND enabled = true
ORDER BY created_at ASC
LIMIT 1;

-- name: ListEnterpriseSSOProviders :many
SELECT id, org_id, tenant_id, slug, display_name, protocol, enabled,
       issuer_url, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
       client_id, client_secret_encrypted, scopes, allowed_email_domains,
       default_role, role_claim_name, role_mapping_json,
       jit_provisioning_enabled, enforce_sso_only, extra_config_json,
       created_by_account_id, created_at, updated_at
FROM enterprise_sso_providers
WHERE org_id = $1
ORDER BY slug ASC, id ASC;

-- name: ListEnabledEnterpriseSSOProvidersPublic :many
SELECT id, org_id, slug, display_name, protocol, enforce_sso_only
FROM enterprise_sso_providers
WHERE enabled = true
ORDER BY slug ASC, id ASC;

-- name: UpdateEnterpriseSSOProvider :one
UPDATE enterprise_sso_providers
SET display_name = $3,
    enabled = $4,
    issuer_url = $5,
    authorization_endpoint = $6,
    token_endpoint = $7,
    userinfo_endpoint = $8,
    jwks_uri = $9,
    client_id = $10,
    client_secret_encrypted = $11,
    scopes = $12,
    allowed_email_domains = $13,
    default_role = $14,
    role_claim_name = $15,
    role_mapping_json = $16,
    jit_provisioning_enabled = $17,
    enforce_sso_only = $18,
    extra_config_json = $19,
    updated_at = now()
WHERE org_id = $1 AND id = $2
RETURNING id, org_id, tenant_id, slug, display_name, protocol, enabled,
          issuer_url, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
          client_id, client_secret_encrypted, scopes, allowed_email_domains,
          default_role, role_claim_name, role_mapping_json,
          jit_provisioning_enabled, enforce_sso_only, extra_config_json,
          created_by_account_id, created_at, updated_at;

-- name: DeleteEnterpriseSSOProvider :execrows
DELETE FROM enterprise_sso_providers
WHERE org_id = $1 AND id = $2;

-- name: CreateEnterpriseOIDCState :one
INSERT INTO enterprise_oidc_states (
    state_hash, org_id, provider_id, nonce, pkce_verifier_encrypted,
    redirect_uri, post_login_path, client_ip, expires_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
RETURNING state_hash, org_id, provider_id, nonce, pkce_verifier_encrypted,
          redirect_uri, post_login_path, client_ip, expires_at, consumed_at, created_at;

-- name: ConsumeEnterpriseOIDCState :one
UPDATE enterprise_oidc_states
SET consumed_at = now()
WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > now()
RETURNING state_hash, org_id, provider_id, nonce, pkce_verifier_encrypted,
          redirect_uri, post_login_path, client_ip, expires_at, consumed_at, created_at;

-- name: DeleteExpiredEnterpriseOIDCStates :execrows
DELETE FROM enterprise_oidc_states
WHERE expires_at <= now() OR consumed_at IS NOT NULL;
