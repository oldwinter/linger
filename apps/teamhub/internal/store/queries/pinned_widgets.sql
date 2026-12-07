-- name: LockPinnedWidgetsOwner :exec
SELECT pg_advisory_xact_lock(
    hashtextextended('pinned_widgets:' || sqlc.arg(tenant_id)::text || ':' || sqlc.arg(owner_actor_id)::text, 0)
);

-- name: HasPinnedWidgetSourceAccess :one
SELECT message.id
FROM public.messages message
JOIN public.rooms room
  ON room.id = message.room_id
 AND room.tenant_id = message.tenant_id
 AND room.deleted_at IS NULL
JOIN public.room_members membership
  ON membership.tenant_id = message.tenant_id
 AND membership.room_id = public.collaboration_membership_room_id(message.room_id)
 AND membership.actor_id = sqlc.arg(owner_actor_id)::text
WHERE message.tenant_id = sqlc.arg(tenant_id)::text
  AND message.room_id = sqlc.arg(source_room_id)::text
  AND message.id = sqlc.arg(source_message_id)::text
  AND message.message_kind = 'conversation'
FOR KEY SHARE OF message, membership;

-- name: ListPinnedWidgetsByOwner :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    source_room_id,
    source_message_id,
    title,
    html_fragment,
    summary_json,
    size_preset,
    desktop_pinned,
    created_at,
    updated_at
FROM public.pinned_widgets
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: GetPinnedWidgetByIDForOwner :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    source_room_id,
    source_message_id,
    title,
    html_fragment,
    summary_json,
    size_preset,
    desktop_pinned,
    created_at,
    updated_at
FROM public.pinned_widgets
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: CountPinnedWidgetsByOwner :one
SELECT count(*)::bigint
FROM public.pinned_widgets
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: CountDesktopPinnedWidgetsByOwner :one
SELECT count(*)::bigint
FROM public.pinned_widgets
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND desktop_pinned = true;

-- name: InsertPinnedWidget :one
INSERT INTO public.pinned_widgets (
    id,
    tenant_id,
    owner_actor_id,
    source_room_id,
    source_message_id,
    title,
    html_fragment,
    summary_json,
    size_preset,
    desktop_pinned
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(source_room_id)::text,
    sqlc.arg(source_message_id)::text,
    sqlc.arg(title)::text,
    sqlc.arg(html_fragment)::text,
    sqlc.arg(summary_json)::jsonb,
    sqlc.arg(size_preset)::text,
    sqlc.arg(desktop_pinned)::boolean
)
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    source_room_id,
    source_message_id,
    title,
    html_fragment,
    summary_json,
    size_preset,
    desktop_pinned,
    created_at,
    updated_at;

-- name: UpdatePinnedWidget :one
UPDATE public.pinned_widgets
SET
    title = sqlc.arg(title)::text,
    size_preset = sqlc.arg(size_preset)::text,
    desktop_pinned = sqlc.arg(desktop_pinned)::boolean,
    summary_json = sqlc.arg(summary_json)::jsonb,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    source_room_id,
    source_message_id,
    title,
    html_fragment,
    summary_json,
    size_preset,
    desktop_pinned,
    created_at,
    updated_at;

-- name: DeletePinnedWidget :execrows
DELETE FROM public.pinned_widgets
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;
