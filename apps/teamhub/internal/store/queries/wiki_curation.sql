-- name: ListWikiPageDisplayStates :many
SELECT page_key, state, updated_at
FROM wiki_page_display_states
WHERE tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
ORDER BY page_key COLLATE "C";

-- name: UpsertWikiPageDisplayState :one
INSERT INTO wiki_page_display_states (
    tenant_id,
    owner_actor_id,
    page_key,
    state,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id),
    sqlc.arg(owner_actor_id),
    sqlc.arg(page_key),
    sqlc.arg(state),
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id, page_key) DO UPDATE
SET state = EXCLUDED.state,
    updated_at = clock_timestamp()
RETURNING page_key, state, updated_at;

-- name: DeleteWikiPageDisplayState :exec
DELETE FROM wiki_page_display_states
WHERE tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
  AND page_key = sqlc.arg(page_key);

-- name: ListWikiPageAnnotations :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    page_key,
    kind,
    target_section,
    content,
    created_by_actor_id,
    created_at,
    updated_at
FROM wiki_page_annotations
WHERE tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
  AND (sqlc.narg(page_key)::text IS NULL OR page_key = sqlc.narg(page_key)::text)
ORDER BY page_key COLLATE "C", created_at ASC, id ASC;

-- name: CreateWikiPageAnnotation :one
INSERT INTO wiki_page_annotations (
    id,
    tenant_id,
    owner_actor_id,
    page_key,
    kind,
    target_section,
    content,
    created_by_actor_id
)
VALUES (
    sqlc.arg(id),
    sqlc.arg(tenant_id),
    sqlc.arg(owner_actor_id),
    sqlc.arg(page_key),
    sqlc.arg(kind),
    sqlc.arg(target_section),
    sqlc.arg(content),
    sqlc.arg(created_by_actor_id)
)
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    page_key,
    kind,
    target_section,
    content,
    created_by_actor_id,
    created_at,
    updated_at;

-- name: UpdateWikiPageAnnotation :one
UPDATE wiki_page_annotations
SET kind = sqlc.arg(kind),
    target_section = sqlc.arg(target_section),
    content = sqlc.arg(content),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)
  AND tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    page_key,
    kind,
    target_section,
    content,
    created_by_actor_id,
    created_at,
    updated_at;

-- name: GetWikiPageAnnotation :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    page_key,
    kind,
    target_section,
    content,
    created_by_actor_id,
    created_at,
    updated_at
FROM wiki_page_annotations
WHERE id = sqlc.arg(id)
  AND tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id);

-- name: DeleteWikiPageAnnotation :execrows
DELETE FROM wiki_page_annotations
WHERE id = sqlc.arg(id)
  AND tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id);
