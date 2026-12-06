-- name: GetRoomSidebarOrganization :one
SELECT account_id, tenant_id, organization, updated_at
FROM room_sidebar_organizations
WHERE account_id = sqlc.arg(account_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: UpsertRoomSidebarOrganization :one
INSERT INTO room_sidebar_organizations(
  account_id, tenant_id, organization, updated_at
) VALUES (
  sqlc.arg(account_id)::text,
  sqlc.arg(tenant_id)::text,
  sqlc.arg(organization)::jsonb,
  clock_timestamp()
)
ON CONFLICT (account_id, tenant_id) DO UPDATE
SET organization = EXCLUDED.organization,
    updated_at = EXCLUDED.updated_at
RETURNING account_id, tenant_id, organization, updated_at;
