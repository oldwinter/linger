-- name: ListWikiPublishApprovedPages :many
SELECT page_key, publish_approved, updated_at
FROM wiki_page_display_states
WHERE tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
  AND publish_approved = true
ORDER BY page_key COLLATE "C";

-- name: UpsertWikiPagePublishApproval :one
INSERT INTO wiki_page_display_states (
    tenant_id,
    owner_actor_id,
    page_key,
    state,
    publish_approved,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id),
    sqlc.arg(owner_actor_id),
    sqlc.arg(page_key),
    'keep',
    sqlc.arg(publish_approved),
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id, page_key) DO UPDATE
SET publish_approved = EXCLUDED.publish_approved,
    updated_at = clock_timestamp()
RETURNING page_key, publish_approved, updated_at;

-- name: CreateWikiGardenSnapshot :one
INSERT INTO wiki_garden_snapshots (
    id,
    tenant_id,
    owner_actor_id,
    token_hash,
    title,
    description,
    wiki_revision_id,
    page_count,
    guide_enabled
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(token_hash)::bytea,
    sqlc.arg(title)::text,
    sqlc.arg(description)::text,
    sqlc.arg(wiki_revision_id)::text,
    sqlc.arg(page_count)::int,
    sqlc.arg(guide_enabled)::boolean
)
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    title,
    description,
    wiki_revision_id,
    page_count,
    guide_enabled,
    revoked_at,
    created_at;

-- name: InsertWikiGardenSnapshotPage :exec
INSERT INTO wiki_garden_snapshot_pages (
    snapshot_id,
    page_key,
    slug,
    title,
    collection,
    sanitized_markdown,
    redaction_summary,
    sha256
)
VALUES (
    sqlc.arg(snapshot_id)::text,
    sqlc.arg(page_key)::text,
    sqlc.arg(slug)::text,
    sqlc.arg(title)::text,
    sqlc.arg(collection)::text,
    sqlc.arg(sanitized_markdown)::text,
    sqlc.arg(redaction_summary)::jsonb,
    sqlc.arg(sha256)::text
);

-- name: ListWikiGardenSnapshots :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    title,
    description,
    wiki_revision_id,
    page_count,
    guide_enabled,
    revoked_at,
    created_at
FROM wiki_garden_snapshots
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY created_at DESC, id DESC;

-- name: RevokeWikiGardenSnapshot :execrows
UPDATE wiki_garden_snapshots
SET revoked_at = COALESCE(revoked_at, clock_timestamp())
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: GetActiveWikiGardenSnapshotByTokenHash :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    title,
    description,
    wiki_revision_id,
    page_count,
    guide_enabled,
    created_at
FROM wiki_garden_snapshots
WHERE token_hash = sqlc.arg(token_hash)::bytea
  AND revoked_at IS NULL;

-- name: ListWikiGardenSnapshotPages :many
SELECT
    snapshot_id,
    page_key,
    slug,
    title,
    collection,
    sanitized_markdown,
    redaction_summary,
    sha256
FROM wiki_garden_snapshot_pages
WHERE snapshot_id = sqlc.arg(snapshot_id)::text
ORDER BY collection COLLATE "C", slug COLLATE "C", page_key COLLATE "C";

-- name: GetWikiGardenSnapshotPageBySlug :one
SELECT
    snapshot_id,
    page_key,
    slug,
    title,
    collection,
    sanitized_markdown,
    redaction_summary,
    sha256
FROM wiki_garden_snapshot_pages
WHERE snapshot_id = sqlc.arg(snapshot_id)::text
  AND slug = sqlc.arg(slug)::text;
