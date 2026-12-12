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
    updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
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

-- name: ListBriefingRooms :many
-- The parent grants thread membership. Departed members cannot use frozen
-- history for live cards, even if they can still browse it in Search.
SELECT r.id
FROM rooms r
JOIN rooms parent ON parent.id=coalesce(r.parent_room_id, r.id) AND parent.tenant_id=r.tenant_id
JOIN active_room_members member ON member.room_id=parent.id AND member.actor_id=sqlc.arg(owner_actor_id)::text
LEFT JOIN room_member_states departure
  ON departure.room_id=parent.id AND departure.actor_id=member.actor_id
 AND departure.participation_epoch_id=member.membership_epoch_id
WHERE r.tenant_id=sqlc.arg(tenant_id)::text AND r.id=ANY(sqlc.arg(room_ids)::text[])
  AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
  AND parent.deleted_at IS NULL AND parent.deletion_started_at IS NULL
  AND departure.left_at IS NULL AND r.side_chat_kind <> 'btw'
  AND NOT EXISTS (SELECT 1 FROM work_item_room_links w WHERE w.room_id=r.id AND w.link_type='work');

-- name: ListBriefingExcerpts :many
-- Keep a busy Room from starving the other selected sources.
SELECT room.id AS room_id, excerpt.id AS message_id, excerpt.body
FROM rooms room
JOIN LATERAL (
  SELECT m.id, left(m.body, 320)::text AS body, m.created_at,
         row_number() OVER (ORDER BY m.created_at DESC, m.id DESC) AS position
  FROM messages m
  WHERE m.tenant_id=room.tenant_id AND m.room_id=room.id
    AND m.created_at >= sqlc.arg(since)::timestamptz AND m.created_at <= now()
    AND m.message_kind='conversation' AND m.card_context_message_id IS NULL
    AND m.id<>sqlc.arg(source_message_id)::text AND btrim(m.body)<>''
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT 20
) excerpt ON TRUE
WHERE room.tenant_id=sqlc.arg(tenant_id)::text AND room.id=ANY(sqlc.arg(room_ids)::text[])
ORDER BY excerpt.position, excerpt.created_at DESC, excerpt.id DESC
LIMIT 40;
