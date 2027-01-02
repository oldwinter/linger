-- name: LockLifeAlchemyOwner :exec
SELECT pg_advisory_xact_lock(
    hashtextextended('life_alchemy:' || sqlc.arg(tenant_id)::text || ':' || sqlc.arg(owner_actor_id)::text, 0)
);

-- name: ListLifeTicketsByOwner :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    month_key,
    serial_no,
    title,
    redacted_title,
    subtitle,
    stamp_kind,
    stats_json,
    highlights_json,
    redacted_highlights_json,
    source_refs_json,
    redaction_count,
    flipped_note,
    generated_at,
    created_at,
    updated_at
FROM public.life_tickets
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY month_key DESC, id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: GetLifeTicketByIDForOwner :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    month_key,
    serial_no,
    title,
    redacted_title,
    subtitle,
    stamp_kind,
    stats_json,
    highlights_json,
    redacted_highlights_json,
    source_refs_json,
    redaction_count,
    flipped_note,
    generated_at,
    created_at,
    updated_at
FROM public.life_tickets
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: GetLifeTicketByMonthForOwner :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    month_key,
    serial_no,
    title,
    redacted_title,
    subtitle,
    stamp_kind,
    stats_json,
    highlights_json,
    redacted_highlights_json,
    source_refs_json,
    redaction_count,
    flipped_note,
    generated_at,
    created_at,
    updated_at
FROM public.life_tickets
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND month_key = sqlc.arg(month_key)::text;

-- name: CountLifeTicketsByOwner :one
SELECT count(*)::bigint
FROM public.life_tickets
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: UpsertLifeTicket :one
INSERT INTO public.life_tickets (
    id,
    tenant_id,
    owner_actor_id,
    month_key,
    serial_no,
    title,
    redacted_title,
    subtitle,
    stamp_kind,
    stats_json,
    highlights_json,
    redacted_highlights_json,
    source_refs_json,
    redaction_count,
    flipped_note,
    generated_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(month_key)::text,
    sqlc.arg(serial_no)::text,
    sqlc.arg(title)::text,
    sqlc.arg(redacted_title)::text,
    sqlc.arg(subtitle)::text,
    sqlc.arg(stamp_kind)::text,
    sqlc.arg(stats_json)::jsonb,
    sqlc.arg(highlights_json)::jsonb,
    sqlc.arg(redacted_highlights_json)::jsonb,
    sqlc.arg(source_refs_json)::jsonb,
    sqlc.arg(redaction_count)::integer,
    sqlc.arg(flipped_note)::text,
    sqlc.arg(generated_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, month_key) DO UPDATE
SET serial_no = excluded.serial_no,
    title = excluded.title,
    redacted_title = excluded.redacted_title,
    subtitle = excluded.subtitle,
    stamp_kind = CASE
        WHEN life_tickets.stamp_kind <> 'paper' THEN life_tickets.stamp_kind
        ELSE excluded.stamp_kind
    END,
    stats_json = excluded.stats_json,
    highlights_json = excluded.highlights_json,
    redacted_highlights_json = excluded.redacted_highlights_json,
    source_refs_json = excluded.source_refs_json,
    redaction_count = excluded.redaction_count,
    generated_at = excluded.generated_at,
    updated_at = now()
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    month_key,
    serial_no,
    title,
    redacted_title,
    subtitle,
    stamp_kind,
    stats_json,
    highlights_json,
    redacted_highlights_json,
    source_refs_json,
    redaction_count,
    flipped_note,
    generated_at,
    created_at,
    updated_at;

-- name: UpdateLifeTicketAnnotation :one
UPDATE public.life_tickets
SET flipped_note = sqlc.arg(flipped_note)::text,
    stamp_kind = sqlc.arg(stamp_kind)::text,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    month_key,
    serial_no,
    title,
    redacted_title,
    subtitle,
    stamp_kind,
    stats_json,
    highlights_json,
    redacted_highlights_json,
    source_refs_json,
    redaction_count,
    flipped_note,
    generated_at,
    created_at,
    updated_at;

-- name: DeleteOldestLifeTicketForOwner :exec
DELETE FROM public.life_tickets
WHERE id IN (
    SELECT id
    FROM public.life_tickets
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND month_key <> sqlc.arg(keep_month_key)::text
    ORDER BY month_key ASC, id ASC
    LIMIT 1
);

-- name: ListLifeUndercurrentsByOwner :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    pattern_key,
    title,
    hypothesis,
    evidence_summary,
    signal_json,
    evidence_days,
    required_days,
    status,
    started_at,
    ends_at,
    feedback_note,
    created_at,
    updated_at
FROM public.life_undercurrent_experiments
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY
    CASE status
        WHEN 'trying' THEN 0
        WHEN 'surfaced' THEN 1
        WHEN 'collecting' THEN 2
        WHEN 'dismissed' THEN 3
        ELSE 4
    END,
    updated_at DESC,
    id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: GetLifeUndercurrentByIDForOwner :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    pattern_key,
    title,
    hypothesis,
    evidence_summary,
    signal_json,
    evidence_days,
    required_days,
    status,
    started_at,
    ends_at,
    feedback_note,
    created_at,
    updated_at
FROM public.life_undercurrent_experiments
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: UpsertLifeUndercurrentObservation :one
INSERT INTO public.life_undercurrent_experiments (
    id,
    tenant_id,
    owner_actor_id,
    pattern_key,
    title,
    hypothesis,
    evidence_summary,
    signal_json,
    evidence_days,
    required_days,
    status,
    started_at,
    ends_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(pattern_key)::text,
    sqlc.arg(title)::text,
    sqlc.arg(hypothesis)::text,
    sqlc.arg(evidence_summary)::text,
    sqlc.arg(signal_json)::jsonb,
    sqlc.arg(evidence_days)::integer,
    sqlc.arg(required_days)::integer,
    sqlc.arg(status)::text,
    sqlc.narg(started_at)::timestamptz,
    sqlc.narg(ends_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, pattern_key) DO UPDATE
SET title = excluded.title,
    hypothesis = excluded.hypothesis,
    evidence_summary = excluded.evidence_summary,
    signal_json = excluded.signal_json,
    evidence_days = GREATEST(life_undercurrent_experiments.evidence_days, excluded.evidence_days),
    status = CASE
        WHEN life_undercurrent_experiments.status IN ('muted', 'dismissed', 'trying') THEN life_undercurrent_experiments.status
        WHEN GREATEST(life_undercurrent_experiments.evidence_days, excluded.evidence_days) >= life_undercurrent_experiments.required_days THEN 'surfaced'
        ELSE 'collecting'
    END,
    updated_at = now()
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    pattern_key,
    title,
    hypothesis,
    evidence_summary,
    signal_json,
    evidence_days,
    required_days,
    status,
    started_at,
    ends_at,
    feedback_note,
    created_at,
    updated_at;

-- name: ApplyLifeUndercurrentAction :one
UPDATE public.life_undercurrent_experiments
SET status = CASE
        WHEN sqlc.arg(status)::text = 'unmute' THEN
            CASE
                WHEN evidence_days >= required_days THEN 'surfaced'
                ELSE 'collecting'
            END
        ELSE sqlc.arg(status)::text
    END,
    started_at = CASE
        WHEN sqlc.arg(status)::text = 'trying' THEN coalesce(started_at, sqlc.arg(now_at)::timestamptz)
        WHEN sqlc.arg(status)::text = 'unmute' THEN NULL
        ELSE started_at
    END,
    ends_at = CASE
        WHEN sqlc.arg(status)::text = 'trying' THEN coalesce(ends_at, sqlc.arg(trial_ends_at)::timestamptz)
        WHEN sqlc.arg(status)::text = 'unmute' THEN NULL
        ELSE ends_at
    END,
    feedback_note = CASE
        WHEN sqlc.arg(update_note)::boolean THEN sqlc.arg(feedback_note)::text
        ELSE feedback_note
    END,
    updated_at = sqlc.arg(now_at)::timestamptz
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND (
      sqlc.arg(status)::text IN ('muted', 'dismissed', 'unmute')
      OR evidence_days >= required_days
  )
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    pattern_key,
    title,
    hypothesis,
    evidence_summary,
    signal_json,
    evidence_days,
    required_days,
    status,
    started_at,
    ends_at,
    feedback_note,
    created_at,
    updated_at;

-- name: ListLifeFlashbackDismissalsForDate :many
SELECT source_ref
FROM public.life_flashback_dismissals
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND flashback_date = sqlc.arg(flashback_date)::date
ORDER BY created_at DESC
LIMIT 64;

-- name: UpsertLifeFlashbackDismissal :exec
INSERT INTO public.life_flashback_dismissals (
    tenant_id,
    owner_actor_id,
    flashback_date,
    source_ref,
    action
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(flashback_date)::date,
    sqlc.arg(source_ref)::text,
    sqlc.arg(action)::text
)
ON CONFLICT (tenant_id, owner_actor_id, flashback_date, source_ref) DO UPDATE
SET action = excluded.action;

-- Human-only source queries (strictly excludes agent_memory_journal_entries).

-- name: ListPocketNotesInDateRange :many
SELECT note_date, body, updated_at
FROM public.pocket_notes
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND hidden_at IS NULL
  AND note_date >= sqlc.arg(start_date)::date
  AND note_date < sqlc.arg(end_date)::date
ORDER BY note_date DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListPocketNotesOlderThanDate :many
SELECT note_date, body, updated_at
FROM public.pocket_notes
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND hidden_at IS NULL
  AND note_date <= sqlc.arg(max_date)::date
ORDER BY note_date DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListOwnerWorkItemsInRange :many
SELECT id, title, state, resolution, created_at, updated_at
FROM public.work_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND created_by_actor_id = sqlc.arg(owner_actor_id)::text
  AND archived_at IS NULL
  AND updated_at >= sqlc.arg(start_at)::timestamptz
  AND updated_at < sqlc.arg(end_at)::timestamptz
ORDER BY updated_at DESC, id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListOwnerTrackingItemsInRange :many
SELECT id, kind, content, status, source_date, updated_at
FROM memory_index.tracking_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND source_date >= sqlc.arg(start_date)::date
  AND source_date < sqlc.arg(end_date)::date
ORDER BY source_date DESC, id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListOwnerFinalizedMeetingsInRange :many
WITH member_rooms AS MATERIALIZED (
    SELECT
        room.id,
        room.parent_room_id,
        membership.membership_epoch_id,
        GREATEST(
            membership.joined_at,
            COALESCE(parent_floor.updated_at, membership.joined_at),
            COALESCE(
                (
                    SELECT MAX(rejoin_ev.occurred_at)
                    FROM public.room_events rejoin_ev
                    WHERE rejoin_ev.room_id = membership.room_id
                      AND rejoin_ev.tenant_id = membership.tenant_id
                      AND rejoin_ev.resource_id = membership.actor_id
                      AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                      AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                      AND (
                          rejoin_ev.event_type <> 'room.participation.changed'::text
                          OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                      )
                ),
                membership.joined_at
            )
        ) AS joined_at,
        coalesce(parent_floor.floor_room_seq, 0)::bigint AS parent_floor_seq,
        (
            parent_floor.updated_at IS NOT NULL
            OR (
                coalesce(parent_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= parent_floor.floor_room_seq
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= parent_floor.floor_room_seq
                    )
                )
            )
        )::boolean AS has_parent_rejoin_floor
    FROM public.room_members membership
    JOIN public.rooms room
      ON room.id = membership.room_id
     AND room.tenant_id = membership.tenant_id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
     AND parent_floor.room_id = membership.room_id
    WHERE membership.actor_id = sqlc.arg(owner_actor_id)::text
      AND membership.tenant_id = sqlc.arg(tenant_id)::text
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.room_member_states departed
          WHERE departed.room_id = membership.room_id
            AND departed.actor_id = membership.actor_id
            AND departed.participation_epoch_id = membership.membership_epoch_id
            AND departed.left_at IS NOT NULL
      )
),
accessible_rooms AS (
    SELECT
        mr.id AS room_id,
        mr.joined_at AS floor_joined_at,
        mr.parent_floor_seq AS target_floor_seq,
        mr.has_parent_rejoin_floor AS rejoin_floor_active
    FROM member_rooms mr
    WHERE mr.parent_room_id IS NULL
    UNION ALL
    SELECT
        thread.id AS room_id,
        GREATEST(mr.joined_at, COALESCE(thread_floor.updated_at, mr.joined_at)) AS floor_joined_at,
        coalesce(thread_floor.floor_room_seq, 0)::bigint AS target_floor_seq,
        (
            mr.has_parent_rejoin_floor
            OR thread_floor.updated_at IS NOT NULL
            OR (
                coalesce(thread_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = mr.id
                          AND prior_departure.actor_id = sqlc.arg(owner_actor_id)::text
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM mr.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = mr.id
                          AND prior_added.tenant_id = sqlc.arg(tenant_id)::text
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = sqlc.arg(owner_actor_id)::text
                        OFFSET 1
                        LIMIT 1
                    )
                )
            )
        )::boolean AS rejoin_floor_active
    FROM member_rooms mr
    JOIN public.rooms thread
      ON thread.parent_room_id = mr.id
     AND mr.parent_room_id IS NULL
     AND thread.parent_room_id IS NOT NULL
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    LEFT JOIN public.room_membership_event_floors thread_floor
      ON thread_floor.membership_epoch_id = mr.membership_epoch_id
     AND thread_floor.room_id = thread.id
)
SELECT
    capture.id,
    capture.room_id,
    capture.created_at,
    coalesce(
        CASE
            WHEN capture.quick_notes_state = 'ready' THEN NULLIF(btrim(capture.quick_notes ->> 'title'), '')
            ELSE NULL
        END,
        ''
    )::text AS title
FROM accessible_rooms accessible
JOIN public.capture_sessions capture
  ON capture.room_id = accessible.room_id
 AND capture.tenant_id = sqlc.arg(tenant_id)::text
WHERE capture.status = 'finalized'
  AND capture.hidden_at IS NULL
  AND (
      NOT accessible.rejoin_floor_active
      OR (
          CASE
              WHEN accessible.target_floor_seq > 0 THEN
                  COALESCE(
                      (
                          SELECT cap_ev.room_seq > accessible.target_floor_seq
                          FROM public.room_events cap_ev
                          WHERE cap_ev.room_id = capture.room_id
                            AND cap_ev.tenant_id = capture.tenant_id
                            AND cap_ev.event_type = 'capture.session.changed'
                            AND cap_ev.payload ->> 'status' = 'starting'
                            AND cap_ev.resource_id = capture.id
                          ORDER BY cap_ev.room_seq ASC
                          LIMIT 1
                      ),
                      capture.created_at >= accessible.floor_joined_at
                  )
              ELSE
                  capture.created_at >= accessible.floor_joined_at
          END
      )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = capture.tenant_id
        AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
        AND hidden.capture_session_id = capture.id
  )
  AND capture.created_at >= sqlc.arg(start_at)::timestamptz
  AND capture.created_at < sqlc.arg(end_at)::timestamptz
ORDER BY capture.created_at DESC, capture.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListOwnerActivityDatesSince :many
WITH member_rooms AS MATERIALIZED (
    SELECT
        room.id,
        room.parent_room_id,
        membership.membership_epoch_id,
        GREATEST(
            membership.joined_at,
            COALESCE(parent_floor.updated_at, membership.joined_at),
            COALESCE(
                (
                    SELECT MAX(rejoin_ev.occurred_at)
                    FROM public.room_events rejoin_ev
                    WHERE rejoin_ev.room_id = membership.room_id
                      AND rejoin_ev.tenant_id = membership.tenant_id
                      AND rejoin_ev.resource_id = membership.actor_id
                      AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                      AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                      AND (
                          rejoin_ev.event_type <> 'room.participation.changed'::text
                          OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                      )
                ),
                membership.joined_at
            )
        ) AS joined_at,
        coalesce(parent_floor.floor_room_seq, 0)::bigint AS parent_floor_seq,
        (
            parent_floor.updated_at IS NOT NULL
            OR (
                coalesce(parent_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= parent_floor.floor_room_seq
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= parent_floor.floor_room_seq
                    )
                )
            )
        )::boolean AS has_parent_rejoin_floor
    FROM public.room_members membership
    JOIN public.rooms room
      ON room.id = membership.room_id
     AND room.tenant_id = membership.tenant_id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
     AND parent_floor.room_id = membership.room_id
    WHERE membership.tenant_id = sqlc.arg(tenant_id)::text
      AND membership.actor_id = sqlc.arg(owner_actor_id)::text
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.room_member_states departed
          WHERE departed.room_id = membership.room_id
            AND departed.actor_id = membership.actor_id
            AND departed.participation_epoch_id = membership.membership_epoch_id
            AND departed.left_at IS NOT NULL
      )
),
accessible_capture_rooms AS (
    SELECT
        mr.id AS room_id,
        mr.joined_at AS floor_joined_at,
        mr.parent_floor_seq AS target_floor_seq,
        mr.has_parent_rejoin_floor AS rejoin_floor_active
    FROM member_rooms mr
    WHERE mr.parent_room_id IS NULL
    UNION ALL
    SELECT
        thread.id AS room_id,
        GREATEST(mr.joined_at, COALESCE(thread_floor.updated_at, mr.joined_at)) AS floor_joined_at,
        coalesce(thread_floor.floor_room_seq, 0)::bigint AS target_floor_seq,
        (
            mr.has_parent_rejoin_floor
            OR thread_floor.updated_at IS NOT NULL
            OR (
                coalesce(thread_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = mr.id
                          AND prior_departure.actor_id = sqlc.arg(owner_actor_id)::text
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM mr.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = mr.id
                          AND prior_added.tenant_id = sqlc.arg(tenant_id)::text
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = sqlc.arg(owner_actor_id)::text
                        OFFSET 1
                        LIMIT 1
                    )
                )
            )
        )::boolean AS rejoin_floor_active
    FROM member_rooms mr
    JOIN public.rooms thread
      ON thread.parent_room_id = mr.id
     AND mr.parent_room_id IS NULL
     AND thread.parent_room_id IS NOT NULL
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    LEFT JOIN public.room_membership_event_floors thread_floor
      ON thread_floor.membership_epoch_id = mr.membership_epoch_id
     AND thread_floor.room_id = thread.id
)
SELECT activity_date::date AS activity_date, count(*)::bigint AS event_count
FROM (
    SELECT note_date AS activity_date
    FROM public.pocket_notes
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND hidden_at IS NULL
      AND note_date >= sqlc.arg(since_date)::date
    UNION ALL
    SELECT (updated_at AT TIME ZONE 'UTC')::date AS activity_date
    FROM public.work_items
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND created_by_actor_id = sqlc.arg(owner_actor_id)::text
      AND archived_at IS NULL
      AND updated_at >= sqlc.arg(since_at)::timestamptz
    UNION ALL
    SELECT source_date AS activity_date
    FROM memory_index.tracking_items
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND source_date >= sqlc.arg(since_date)::date
    UNION ALL
    SELECT (capture.created_at AT TIME ZONE 'UTC')::date AS activity_date
    FROM accessible_capture_rooms accessible
    JOIN public.capture_sessions capture
      ON capture.room_id = accessible.room_id
     AND capture.tenant_id = sqlc.arg(tenant_id)::text
     AND capture.status = 'finalized'
     AND capture.hidden_at IS NULL
     AND capture.created_at >= sqlc.arg(since_at)::timestamptz
    WHERE (
        NOT accessible.rejoin_floor_active
        OR (
            CASE
                WHEN accessible.target_floor_seq > 0 THEN
                    COALESCE(
                        (
                            SELECT cap_ev.room_seq > accessible.target_floor_seq
                            FROM public.room_events cap_ev
                            WHERE cap_ev.room_id = capture.room_id
                              AND cap_ev.tenant_id = capture.tenant_id
                              AND cap_ev.event_type = 'capture.session.changed'
                              AND cap_ev.payload ->> 'status' = 'starting'
                              AND cap_ev.resource_id = capture.id
                            ORDER BY cap_ev.room_seq ASC
                            LIMIT 1
                        ),
                        capture.created_at >= accessible.floor_joined_at
                    )
                ELSE
                    capture.created_at >= accessible.floor_joined_at
            END
        )
    )
      AND NOT EXISTS (
        SELECT 1
        FROM public.hidden_meetings hidden
        WHERE hidden.tenant_id = capture.tenant_id
          AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
          AND hidden.capture_session_id = capture.id
    )
) events
GROUP BY activity_date
ORDER BY activity_date ASC;
