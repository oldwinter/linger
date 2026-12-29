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
  AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
FOR KEY SHARE OF message, membership;

-- name: HasPinnedWidgetRoutineAccess :one
SELECT r.id, r.room_id, r.name, r.enabled
FROM public.room_reminders r
JOIN public.rooms room
  ON room.id = r.room_id
 AND room.tenant_id = r.tenant_id
 AND room.deleted_at IS NULL
JOIN public.active_room_members member
  ON member.room_id = coalesce(room.parent_room_id, room.id)
 AND member.actor_id = sqlc.arg(owner_actor_id)::text
WHERE r.tenant_id = sqlc.arg(tenant_id)::text
  AND r.id = sqlc.arg(routine_id)::text;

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
    updated_at,
    panel_kind,
    template_kind,
    dock_home,
    dock_sidebar,
    panel_spec_json,
    bound_routine_id,
    last_refreshed_at,
    refresh_status,
    refresh_error_code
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
    updated_at,
    panel_kind,
    template_kind,
    dock_home,
    dock_sidebar,
    panel_spec_json,
    bound_routine_id,
    last_refreshed_at,
    refresh_status,
    refresh_error_code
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
    desktop_pinned,
    panel_kind,
    template_kind,
    dock_home,
    dock_sidebar,
    panel_spec_json,
    bound_routine_id,
    last_refreshed_at,
    refresh_status,
    refresh_error_code
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.narg(source_room_id)::text,
    sqlc.narg(source_message_id)::text,
    sqlc.arg(title)::text,
    sqlc.arg(html_fragment)::text,
    sqlc.arg(summary_json)::jsonb,
    sqlc.arg(size_preset)::text,
    sqlc.arg(desktop_pinned)::boolean,
    sqlc.arg(panel_kind)::text,
    sqlc.arg(template_kind)::text,
    sqlc.arg(dock_home)::boolean,
    sqlc.arg(dock_sidebar)::boolean,
    sqlc.arg(panel_spec_json)::jsonb,
    sqlc.narg(bound_routine_id)::text,
    sqlc.narg(last_refreshed_at)::timestamptz,
    sqlc.arg(refresh_status)::text,
    sqlc.arg(refresh_error_code)::text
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
    updated_at,
    panel_kind,
    template_kind,
    dock_home,
    dock_sidebar,
    panel_spec_json,
    bound_routine_id,
    last_refreshed_at,
    refresh_status,
    refresh_error_code;

-- name: UpdatePinnedWidget :one
UPDATE public.pinned_widgets
SET
    title = sqlc.arg(title)::text,
    html_fragment = sqlc.arg(html_fragment)::text,
    size_preset = sqlc.arg(size_preset)::text,
    desktop_pinned = sqlc.arg(desktop_pinned)::boolean,
    summary_json = sqlc.arg(summary_json)::jsonb,
    panel_kind = sqlc.arg(panel_kind)::text,
    template_kind = sqlc.arg(template_kind)::text,
    dock_home = sqlc.arg(dock_home)::boolean,
    dock_sidebar = sqlc.arg(dock_sidebar)::boolean,
    panel_spec_json = sqlc.arg(panel_spec_json)::jsonb,
    bound_routine_id = sqlc.narg(bound_routine_id)::text,
    last_refreshed_at = sqlc.narg(last_refreshed_at)::timestamptz,
    refresh_status = sqlc.arg(refresh_status)::text,
    refresh_error_code = sqlc.arg(refresh_error_code)::text,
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
    updated_at,
    panel_kind,
    template_kind,
    dock_home,
    dock_sidebar,
    panel_spec_json,
    bound_routine_id,
    last_refreshed_at,
    refresh_status,
    refresh_error_code;

-- name: DeletePinnedWidget :execrows
DELETE FROM public.pinned_widgets
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListLatestRoutineRunsByRoutineIDs :many
SELECT DISTINCT ON (routine_id)
    routine_id,
    status,
    started_at,
    finished_at,
    summary
FROM public.routine_runs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND routine_id = ANY(sqlc.arg(routine_ids)::text[])
ORDER BY routine_id, started_at DESC, id DESC;

-- name: InsertLivePanelShare :one
INSERT INTO public.live_panel_shares (
    id,
    tenant_id,
    widget_id,
    owner_actor_id,
    token_hash,
    title,
    description,
    snapshot_spec_json,
    snapshot_html,
    companion_slug,
    companion_public_url,
    allow_team_live_refresh
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(widget_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(token_hash)::bytea,
    sqlc.arg(title)::text,
    sqlc.arg(description)::text,
    sqlc.arg(snapshot_spec_json)::jsonb,
    sqlc.arg(snapshot_html)::text,
    sqlc.arg(companion_slug)::text,
    sqlc.arg(companion_public_url)::text,
    sqlc.arg(allow_team_live_refresh)::boolean
)
RETURNING
    id,
    tenant_id,
    widget_id,
    owner_actor_id,
    token_hash,
    title,
    description,
    snapshot_spec_json,
    snapshot_html,
    companion_slug,
    companion_public_url,
    allow_team_live_refresh,
    created_at,
    updated_at,
    revoked_at;

-- name: ListLivePanelSharesByWidget :many
SELECT
    id,
    tenant_id,
    widget_id,
    owner_actor_id,
    token_hash,
    title,
    description,
    snapshot_spec_json,
    snapshot_html,
    companion_slug,
    companion_public_url,
    allow_team_live_refresh,
    created_at,
    updated_at,
    revoked_at
FROM public.live_panel_shares
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND widget_id = sqlc.arg(widget_id)::text
  AND revoked_at IS NULL
ORDER BY created_at DESC, id DESC
LIMIT 20;

-- name: RevokeLivePanelShare :execrows
UPDATE public.live_panel_shares
SET
    revoked_at = now(),
    updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND widget_id = sqlc.arg(widget_id)::text
  AND revoked_at IS NULL;

-- name: GetActiveLivePanelShareByTokenHash :one
SELECT
    s.id,
    s.tenant_id,
    s.widget_id,
    s.owner_actor_id,
    s.token_hash,
    s.title,
    s.description,
    s.snapshot_spec_json,
    s.snapshot_html,
    s.companion_slug,
    s.companion_public_url,
    s.allow_team_live_refresh,
    s.created_at,
    s.updated_at,
    s.revoked_at,
    w.title AS live_title,
    w.template_kind AS live_template_kind,
    w.panel_spec_json AS live_panel_spec_json,
    w.html_fragment AS live_html_fragment,
    w.last_refreshed_at AS live_last_refreshed_at,
    w.updated_at AS live_updated_at
FROM public.live_panel_shares s
JOIN public.pinned_widgets w
  ON w.id = s.widget_id
 AND w.tenant_id = s.tenant_id
WHERE s.token_hash = sqlc.arg(token_hash)::bytea
  AND s.revoked_at IS NULL;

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
    AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT 20
) excerpt ON TRUE
WHERE room.tenant_id=sqlc.arg(tenant_id)::text AND room.id=ANY(sqlc.arg(room_ids)::text[])
ORDER BY excerpt.position, excerpt.created_at DESC, excerpt.id DESC
LIMIT 40;
