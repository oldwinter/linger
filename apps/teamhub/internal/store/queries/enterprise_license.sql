-- name: InsertEnterpriseLicense :one
INSERT INTO enterprise_licenses (
    id, org_id, license_id, envelope_version, key_id,
    customer_name, customer_org_id, edition, seat_cap, max_inference_nodes,
    issued_at, not_before, expires_at, grace_period_days,
    modules_json, deployment_fingerprint, envelope_json, payload_sha256,
    installed_by_account_id
)
VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9, $10,
    $11, $12, $13, $14,
    $15, $16, $17, $18,
    $19
)
RETURNING id, org_id, license_id, envelope_version, key_id,
          customer_name, customer_org_id, edition, seat_cap, max_inference_nodes,
          issued_at, not_before, expires_at, grace_period_days,
          modules_json, deployment_fingerprint, envelope_json, payload_sha256,
          installed_by_account_id, installed_at, revoked_at;

-- name: GetEnterpriseLicenseByID :one
SELECT id, org_id, license_id, envelope_version, key_id,
       customer_name, customer_org_id, edition, seat_cap, max_inference_nodes,
       issued_at, not_before, expires_at, grace_period_days,
       modules_json, deployment_fingerprint, envelope_json, payload_sha256,
       installed_by_account_id, installed_at, revoked_at
FROM enterprise_licenses
WHERE id = $1;

-- name: GetEnterpriseLicenseByLicenseID :one
SELECT id, org_id, license_id, envelope_version, key_id,
       customer_name, customer_org_id, edition, seat_cap, max_inference_nodes,
       issued_at, not_before, expires_at, grace_period_days,
       modules_json, deployment_fingerprint, envelope_json, payload_sha256,
       installed_by_account_id, installed_at, revoked_at
FROM enterprise_licenses
WHERE license_id = $1;

-- name: ListEnterpriseLicensesByOrg :many
SELECT id, org_id, license_id, envelope_version, key_id,
       customer_name, customer_org_id, edition, seat_cap, max_inference_nodes,
       issued_at, not_before, expires_at, grace_period_days,
       modules_json, deployment_fingerprint, envelope_json, payload_sha256,
       installed_by_account_id, installed_at, revoked_at
FROM enterprise_licenses
WHERE org_id = $1
ORDER BY installed_at DESC, id DESC;

-- name: RevokeEnterpriseLicense :execrows
UPDATE enterprise_licenses
SET revoked_at = COALESCE(revoked_at, now())
WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL;

-- name: UpsertEnterpriseLicenseState :one
INSERT INTO enterprise_license_state (
    org_id, active_license_id, status, effective_edition,
    effective_seat_cap, effective_max_inference_nodes, effective_modules_json,
    high_water_mark_at, clock_rollback_detected_at, clock_rollback_seconds,
    last_evaluated_at, updated_at
)
VALUES (
    $1, $2, $3, $4,
    $5, $6, $7,
    $8, $9, $10,
    $11, now()
)
ON CONFLICT (org_id) DO UPDATE SET
    active_license_id = EXCLUDED.active_license_id,
    status = EXCLUDED.status,
    effective_edition = EXCLUDED.effective_edition,
    effective_seat_cap = EXCLUDED.effective_seat_cap,
    effective_max_inference_nodes = EXCLUDED.effective_max_inference_nodes,
    effective_modules_json = EXCLUDED.effective_modules_json,
    high_water_mark_at = GREATEST(enterprise_license_state.high_water_mark_at, EXCLUDED.high_water_mark_at),
    clock_rollback_detected_at = COALESCE(EXCLUDED.clock_rollback_detected_at, enterprise_license_state.clock_rollback_detected_at),
    clock_rollback_seconds = GREATEST(enterprise_license_state.clock_rollback_seconds, EXCLUDED.clock_rollback_seconds),
    last_evaluated_at = EXCLUDED.last_evaluated_at,
    updated_at = now()
RETURNING org_id, active_license_id, status, effective_edition,
          effective_seat_cap, effective_max_inference_nodes, effective_modules_json,
          high_water_mark_at, clock_rollback_detected_at, clock_rollback_seconds,
          last_evaluated_at, updated_at;

-- name: GetEnterpriseLicenseState :one
SELECT org_id, active_license_id, status, effective_edition,
       effective_seat_cap, effective_max_inference_nodes, effective_modules_json,
       high_water_mark_at, clock_rollback_detected_at, clock_rollback_seconds,
       last_evaluated_at, updated_at
FROM enterprise_license_state
WHERE org_id = $1;

-- name: UpdateEnterpriseLicenseClockWatermark :one
UPDATE enterprise_license_state
SET high_water_mark_at = GREATEST(high_water_mark_at, sqlc.arg(observed_at)::timestamptz),
    clock_rollback_detected_at = CASE
        WHEN sqlc.arg(rollback_detected)::boolean THEN sqlc.arg(observed_at)::timestamptz
        ELSE clock_rollback_detected_at
    END,
    clock_rollback_seconds = CASE
        WHEN sqlc.arg(rollback_detected)::boolean THEN GREATEST(clock_rollback_seconds, sqlc.arg(rollback_seconds)::bigint)
        ELSE clock_rollback_seconds
    END,
    last_evaluated_at = sqlc.arg(observed_at)::timestamptz,
    updated_at = now()
WHERE org_id = sqlc.arg(org_id)
RETURNING org_id, active_license_id, status, effective_edition,
          effective_seat_cap, effective_max_inference_nodes, effective_modules_json,
          high_water_mark_at, clock_rollback_detected_at, clock_rollback_seconds,
          last_evaluated_at, updated_at;
