-- name: GetCompanionClientState :one
SELECT tenant_id, account_id, endpoint_url, mode, vault_id, device_id, device_name,
       sync_enabled, relay_enabled, air_gapped, auth_token_sealed, master_key_sealed,
       recovery_salt, entitlement_token_sealed, custom_entitlement_public_key,
       relay_url, relay_static_public_key, relay_spki_pins, last_head_commit_id,
       last_server_seq, vector_clock, last_synced_at, last_sync_error,
       created_at, updated_at, recovery_wrapped_master_key, recovery_verify_tag
FROM public.companion_client_state
WHERE tenant_id = $1 AND account_id = $2;

-- name: UpsertCompanionClientState :one
INSERT INTO public.companion_client_state (
    tenant_id, account_id, endpoint_url, mode, vault_id, device_id, device_name,
    sync_enabled, relay_enabled, air_gapped, auth_token_sealed, master_key_sealed,
    recovery_salt, entitlement_token_sealed, custom_entitlement_public_key,
    relay_url, relay_static_public_key, relay_spki_pins, last_head_commit_id,
    last_server_seq, vector_clock, last_synced_at, last_sync_error, updated_at,
    recovery_wrapped_master_key, recovery_verify_tag
)
VALUES (
    $1, $2, $3, $4, $5, $6, $7,
    $8, $9, $10, $11, $12,
    $13, $14, $15,
    $16, $17, $18, $19,
    $20, $21, $22, $23, clock_timestamp(),
    $24, $25
)
ON CONFLICT (tenant_id, account_id) DO UPDATE SET
    endpoint_url = EXCLUDED.endpoint_url,
    mode = EXCLUDED.mode,
    vault_id = EXCLUDED.vault_id,
    device_id = EXCLUDED.device_id,
    device_name = EXCLUDED.device_name,
    sync_enabled = EXCLUDED.sync_enabled,
    relay_enabled = EXCLUDED.relay_enabled,
    air_gapped = EXCLUDED.air_gapped,
    auth_token_sealed = EXCLUDED.auth_token_sealed,
    master_key_sealed = EXCLUDED.master_key_sealed,
    recovery_salt = EXCLUDED.recovery_salt,
    entitlement_token_sealed = EXCLUDED.entitlement_token_sealed,
    custom_entitlement_public_key = EXCLUDED.custom_entitlement_public_key,
    relay_url = EXCLUDED.relay_url,
    relay_static_public_key = EXCLUDED.relay_static_public_key,
    relay_spki_pins = EXCLUDED.relay_spki_pins,
    last_head_commit_id = EXCLUDED.last_head_commit_id,
    last_server_seq = EXCLUDED.last_server_seq,
    vector_clock = EXCLUDED.vector_clock,
    last_synced_at = EXCLUDED.last_synced_at,
    last_sync_error = EXCLUDED.last_sync_error,
    updated_at = clock_timestamp(),
    recovery_wrapped_master_key = EXCLUDED.recovery_wrapped_master_key,
    recovery_verify_tag = EXCLUDED.recovery_verify_tag
RETURNING tenant_id, account_id, endpoint_url, mode, vault_id, device_id, device_name,
          sync_enabled, relay_enabled, air_gapped, auth_token_sealed, master_key_sealed,
          recovery_salt, entitlement_token_sealed, custom_entitlement_public_key,
          relay_url, relay_static_public_key, relay_spki_pins, last_head_commit_id,
          last_server_seq, vector_clock, last_synced_at, last_sync_error,
          created_at, updated_at, recovery_wrapped_master_key, recovery_verify_tag;

-- name: ListAutoSyncCompanionStates :many
SELECT tenant_id, account_id
FROM public.companion_client_state
WHERE sync_enabled = true
  AND air_gapped = false
  AND mode <> 'local_only'
  AND endpoint_url <> ''
  AND auth_token_sealed IS NOT NULL
  AND master_key_sealed IS NOT NULL
ORDER BY updated_at ASC;

-- name: ListEnabledCompanionRelays :many
SELECT tenant_id, account_id, relay_url, relay_static_public_key, relay_spki_pins
FROM public.companion_client_state
WHERE relay_enabled = true AND air_gapped = false AND relay_url <> ''
ORDER BY updated_at DESC;

-- name: HasAnyCompanionAirGapped :one
SELECT EXISTS(
    SELECT 1 FROM public.companion_client_state WHERE air_gapped = true
)::boolean;

-- name: CreateCompanionSyncConflict :one
INSERT INTO public.companion_sync_conflicts (
    id, tenant_id, account_id, source_path, conflict_path,
    local_commit_id, remote_commit_id, remote_device_id,
    local_content, remote_content, status
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'open')
RETURNING id, tenant_id, account_id, source_path, conflict_path,
          local_commit_id, remote_commit_id, remote_device_id,
          local_content, remote_content, status, resolved_at, created_at;

-- name: ListOpenCompanionSyncConflicts :many
SELECT id, tenant_id, account_id, source_path, conflict_path,
       local_commit_id, remote_commit_id, remote_device_id,
       local_content, remote_content, status, resolved_at, created_at
FROM public.companion_sync_conflicts
WHERE tenant_id = $1 AND account_id = $2 AND status = 'open'
ORDER BY created_at DESC, id DESC;

-- name: ListAllCompanionSyncConflicts :many
SELECT id, tenant_id, account_id, source_path, conflict_path,
       local_commit_id, remote_commit_id, remote_device_id,
       local_content, remote_content, status, resolved_at, created_at
FROM public.companion_sync_conflicts
WHERE tenant_id = $1 AND account_id = $2
ORDER BY created_at DESC, id DESC
LIMIT 200;

-- name: GetCompanionSyncConflict :one
SELECT id, tenant_id, account_id, source_path, conflict_path,
       local_commit_id, remote_commit_id, remote_device_id,
       local_content, remote_content, status, resolved_at, created_at
FROM public.companion_sync_conflicts
WHERE id = $1 AND tenant_id = $2 AND account_id = $3;

-- name: ResolveCompanionSyncConflict :one
UPDATE public.companion_sync_conflicts
SET status = $4, resolved_at = clock_timestamp()
WHERE id = $1 AND tenant_id = $2 AND account_id = $3
RETURNING id, tenant_id, account_id, source_path, conflict_path,
          local_commit_id, remote_commit_id, remote_device_id,
          local_content, remote_content, status, resolved_at, created_at;

-- name: CountOpenCompanionSyncConflicts :one
SELECT COUNT(*)::integer
FROM public.companion_sync_conflicts
WHERE tenant_id = $1 AND account_id = $2 AND status = 'open';

-- name: CreateCompanionLocalSnapshot :one
INSERT INTO public.companion_local_snapshots (
    id, tenant_id, account_id, kind, source_commit_id, target_commit_id,
    summary, file_count, total_bytes, manifest_json, payload_zstd
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
RETURNING id, tenant_id, account_id, kind, source_commit_id, target_commit_id,
          summary, file_count, total_bytes, manifest_json, created_at;

-- name: ListCompanionLocalSnapshots :many
SELECT id, tenant_id, account_id, kind, source_commit_id, target_commit_id,
       summary, file_count, total_bytes, manifest_json, created_at
FROM public.companion_local_snapshots
WHERE tenant_id = $1 AND account_id = $2
ORDER BY created_at DESC, id DESC
LIMIT 100;

-- name: GetCompanionLocalSnapshot :one
SELECT id, tenant_id, account_id, kind, source_commit_id, target_commit_id,
       summary, file_count, total_bytes, manifest_json, payload_zstd, created_at
FROM public.companion_local_snapshots
WHERE id = $1 AND tenant_id = $2 AND account_id = $3;

-- name: UpsertCompanionGardenDeployment :one
INSERT INTO public.companion_garden_deployments (
    slug, tenant_id, account_id, title, public_url, custom_domain,
    custom_domain_status, verification_token, page_count, bundle_sha256,
    status, published_at, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'published', clock_timestamp(), clock_timestamp())
ON CONFLICT (tenant_id, account_id, slug) DO UPDATE SET
    title = EXCLUDED.title,
    public_url = EXCLUDED.public_url,
    page_count = EXCLUDED.page_count,
    bundle_sha256 = EXCLUDED.bundle_sha256,
    status = 'published',
    published_at = clock_timestamp(),
    updated_at = clock_timestamp()
RETURNING slug, tenant_id, account_id, title, public_url, custom_domain,
          custom_domain_status, verification_token, page_count, bundle_sha256,
          status, published_at, updated_at;

-- name: ListCompanionGardenDeployments :many
SELECT slug, tenant_id, account_id, title, public_url, custom_domain,
       custom_domain_status, verification_token, page_count, bundle_sha256,
       status, published_at, updated_at
FROM public.companion_garden_deployments
WHERE tenant_id = $1 AND account_id = $2
ORDER BY updated_at DESC, slug ASC;

-- name: GetCompanionGardenDeployment :one
SELECT slug, tenant_id, account_id, title, public_url, custom_domain,
       custom_domain_status, verification_token, page_count, bundle_sha256,
       status, published_at, updated_at
FROM public.companion_garden_deployments
WHERE tenant_id = $1 AND account_id = $2 AND slug = $3;

-- name: MarkCompanionGardenUnpublished :one
UPDATE public.companion_garden_deployments
SET status = 'unpublished', updated_at = clock_timestamp()
WHERE tenant_id = $1 AND account_id = $2 AND slug = $3
RETURNING slug, tenant_id, account_id, title, public_url, custom_domain,
          custom_domain_status, verification_token, page_count, bundle_sha256,
          status, published_at, updated_at;

-- name: UpdateCompanionGardenCustomDomain :one
UPDATE public.companion_garden_deployments
SET custom_domain = $4,
    custom_domain_status = $5,
    verification_token = $6,
    updated_at = clock_timestamp()
WHERE tenant_id = $1 AND account_id = $2 AND slug = $3
RETURNING slug, tenant_id, account_id, title, public_url, custom_domain,
          custom_domain_status, verification_token, page_count, bundle_sha256,
          status, published_at, updated_at;
