-- name: VerifyOwnerDocumentFolder :one
-- Confirms that folder_id is an active folder in document_placements owned by
-- the calling Human actor in tenant_id.
SELECT id
FROM public.document_placements
WHERE id = sqlc.arg(folder_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_human_actor_id = sqlc.arg(owner_actor_id)::text
  AND node_kind = 'folder'
  AND deleted_at IS NULL;

-- name: SetCaptureCalendarSeriesID :one
UPDATE public.capture_sessions
SET calendar_series_id = sqlc.narg(calendar_series_id)::text,
    calendar_series_version = calendar_series_version + 1,
    calendar_series_updated_at = GREATEST(
        clock_timestamp(),
        COALESCE(calendar_series_updated_at, '-infinity'::timestamptz) + interval '1 microsecond'
    ),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(capture_session_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
RETURNING id, calendar_series_id, calendar_series_version, calendar_series_updated_at, updated_at;

-- name: LockCaptureSeriesStateForUpdate :one
-- Acquires a FOR NO KEY UPDATE row lock on capture_sessions BEFORE
-- LockMeetingSummaryConfig so SetMeetingSeries, ConfirmWebSummaryConfig, and
-- ConfirmAgentSummaryConfig follow one strict global lock order without
-- conflicting with foreign-key FOR KEY SHARE checks.
SELECT id, calendar_series_id, calendar_series_version, calendar_series_updated_at
FROM public.capture_sessions
WHERE id = sqlc.arg(capture_session_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
FOR NO KEY UPDATE;

-- name: SyncCaptureCalendarSeriesFromConfirm :exec
-- Conditionally syncs capture_sessions.calendar_series_id from an accepted
-- summary regeneration confirmation without ever overwriting a newer
-- SetMeetingSeries version or a newer confirmation timestamp.
UPDATE public.capture_sessions
SET calendar_series_id = sqlc.narg(calendar_series_id)::text,
    calendar_series_updated_at = COALESCE(
        sqlc.narg(accepted_at)::timestamptz,
        GREATEST(
            clock_timestamp(),
            COALESCE(calendar_series_updated_at, '-infinity'::timestamptz) + interval '1 microsecond'
        )
    ),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(capture_session_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND (
      NOT sqlc.arg(check_series_version)::boolean
      OR calendar_series_version = sqlc.arg(expected_series_version)::bigint
  )
  AND (
      sqlc.narg(accepted_at)::timestamptz IS NULL
      OR calendar_series_updated_at IS NULL
      OR sqlc.narg(accepted_at)::timestamptz > calendar_series_updated_at
  );

-- name: UpdateMeetingSummaryConfigCalendarSeriesID :exec
-- Syncs calendar_series_id on an existing meeting_summary_configs row when the
-- user changes a meeting's recurring series, advancing updated_at monotonically
-- so stale out-of-order summary confirmations never overwrite the newer series.
UPDATE public.meeting_summary_configs
SET calendar_series_id = sqlc.narg(calendar_series_id)::text,
    updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text;

-- name: ListMeetingSeriesHistory :many
-- Lists non-hidden meetings in one recurring calendar_series_id ordered
-- reverse-chronologically (created_at DESC, id DESC) with cursor pagination.
-- Strictly scoped to tenant_id and captures the caller owns or actively belongs to.
-- NEVER reads public.meeting_memos.
SELECT
    capture.id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    capture.created_by_actor_id,
    capture.status,
    capture.calendar_series_id,
    capture.base_timeline_duration_ms,
    capture.transcript_start_offset_ms,
    capture.transcript_end_offset_ms,
    COALESCE(CASE WHEN NOT capture.quick_notes_memo_fused THEN capture.quick_notes_state END, '')::text AS quick_notes_state,
    (CASE WHEN NOT capture.quick_notes_memo_fused THEN capture.quick_notes END)::jsonb AS quick_notes,
    capture.quick_notes_memo_fused,
    capture.audio_deleted_at,
    capture.audio_deletion_last_error,
    capture.audio_deletion_failed_at,
    capture.audio_deletion_attempts,
    capture.retranscribe_count,
    capture.last_retranscribed_at,
    capture.created_at,
    capture.updated_at,
    COALESCE(
        (
            SELECT COUNT(*)::integer
            FROM public.meeting_capture_segments seg
            WHERE seg.meeting_capture_session_id = capture.id
              AND seg.status = 'finalized'
        ),
        0
    )::integer AS continuation_segment_count,
    COALESCE(
        (
            SELECT MAX(out_row.duration_ms)::bigint
            FROM public.capture_media_outputs out_row
            WHERE out_row.capture_session_id = capture.id
              AND out_row.media_type LIKE 'audio/%'
        ),
        capture.base_timeline_duration_ms,
        0
    )::bigint AS base_audio_duration_ms,
    COALESCE(
        (
            SELECT SUM(seg.duration_ms)::bigint
            FROM public.meeting_capture_segments seg
            WHERE seg.meeting_capture_session_id = capture.id
              AND seg.status = 'finalized'
        ),
        0
    )::bigint AS continuation_duration_ms
FROM public.capture_sessions capture
JOIN public.rooms room
  ON room.id = capture.room_id
 AND room.tenant_id = capture.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
WHERE capture.tenant_id = sqlc.arg(tenant_id)::text
  AND capture.calendar_series_id = sqlc.arg(calendar_series_id)::text
  AND capture.hidden_at IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = capture.tenant_id
        AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
        AND hidden.capture_session_id = capture.id
  )
  AND EXISTS (
      SELECT 1
      FROM public.actors owner_actor
      WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
        AND owner_actor.tenant_id = capture.tenant_id
        AND owner_actor.kind = 'human'
        AND NOT EXISTS (
            SELECT 1
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = owner_actor.tenant_id
              AND (
                  em.actor_id = owner_actor.id
                  OR (owner_actor.account_id IS NOT NULL AND em.account_id = owner_actor.account_id)
              )
              AND em.status IN ('suspended', 'offboarded')
        )
  )
  AND (
      (
          capture.created_by_actor_id = sqlc.arg(owner_actor_id)::text
          AND (
              access_room.direct_human_actor_id = sqlc.arg(owner_actor_id)::text
              OR access_room.channel_human_actor_id = sqlc.arg(owner_actor_id)::text
              OR (
                  access_room.side_chat_kind = 'btw'
                  AND access_room.owner_human_actor_id = sqlc.arg(owner_actor_id)::text
              )
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.room_member_states departed_personal
              WHERE departed_personal.room_id = access_room.id
                AND departed_personal.actor_id = sqlc.arg(owner_actor_id)::text
                AND departed_personal.left_at IS NOT NULL
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.room_members active_personal
                    WHERE active_personal.tenant_id = capture.tenant_id
                      AND active_personal.room_id = access_room.id
                      AND active_personal.actor_id = sqlc.arg(owner_actor_id)::text
                      AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                )
          )
      )
      OR EXISTS (
          SELECT 1
          FROM public.room_members membership
          LEFT JOIN public.room_membership_event_floors parent_floor
            ON parent_floor.membership_epoch_id = membership.membership_epoch_id
           AND parent_floor.room_id = access_room.id
          LEFT JOIN public.room_membership_event_floors room_floor
            ON room_floor.membership_epoch_id = membership.membership_epoch_id
           AND room_floor.room_id = room.id
          WHERE membership.tenant_id = capture.tenant_id
            AND membership.room_id = access_room.id
            AND membership.actor_id = sqlc.arg(owner_actor_id)::text
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed
                WHERE departed.room_id = membership.room_id
                  AND departed.actor_id = membership.actor_id
                  AND departed.participation_epoch_id = membership.membership_epoch_id
                  AND departed.left_at IS NOT NULL
            )
            AND (
                (
                    coalesce(parent_floor.floor_room_seq, 0) = 0
                    AND coalesce(room_floor.floor_room_seq, 0) = 0
                )
                OR (
                    NOT EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                )
                OR (
                    CASE
                        WHEN coalesce(room_floor.floor_room_seq, 0) > 0 THEN
                            COALESCE(
                                (
                                    SELECT cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)
                                    FROM public.room_events cap_ev
                                    WHERE cap_ev.room_id = capture.room_id
                                      AND cap_ev.tenant_id = capture.tenant_id
                                      AND cap_ev.event_type = 'capture.session.changed'
                                      AND cap_ev.payload ->> 'status' = 'starting'
                                      AND cap_ev.resource_id = capture.id
                                    ORDER BY cap_ev.room_seq ASC
                                    LIMIT 1
                                ),
                                capture.created_at >= membership.joined_at
                            )
                        ELSE
                            capture.created_at >= membership.joined_at
                    END
                )
            )
      )
  )
  AND (
      sqlc.narg(cursor_created_at)::timestamptz IS NULL
      OR (capture.created_at, capture.id) < (sqlc.narg(cursor_created_at)::timestamptz, sqlc.arg(cursor_id)::text)
  )
ORDER BY capture.created_at DESC, capture.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListVerifiedAudioObjectKeysForCaptures :many
-- Resolves verified retained raw audio object keys for a page of captures in
-- one batched query (never treating non-audio documents, transcript documents,
-- deleted captures, partially-deleted keys, or duration_ms alone as retained audio).
WITH target_captures AS (
    SELECT
        c.id,
        c.tenant_id,
        c.room_id,
        c.document_version_id,
        c.source_audio_document_version_id,
        c.transcript_document_id,
        c.transcript_document_version_id,
        c.audio_deleted_object_keys
    FROM public.capture_sessions c
    WHERE c.tenant_id = sqlc.arg(tenant_id)::text
      AND c.id = ANY(sqlc.arg(capture_session_ids)::text[])
      AND c.audio_deleted_at IS NULL
),
verified_audio AS (
    SELECT
        c.id::text AS capture_session_id,
        mo.object_key::text AS object_key,
        c.audio_deleted_object_keys
    FROM target_captures c
    JOIN public.capture_media_outputs mo
      ON mo.capture_session_id = c.id
    WHERE mo.media_type LIKE 'audio/%'
      AND mo.object_key ~ '^object_[a-f0-9]{32}$'
    UNION
    SELECT
        c.id::text AS capture_session_id,
        dv.content_object_id::text AS object_key,
        c.audio_deleted_object_keys
    FROM target_captures c
    JOIN public.document_versions dv
      ON dv.tenant_id = c.tenant_id
     AND dv.id IN (c.document_version_id, c.source_audio_document_version_id)
    JOIN public.documents doc
      ON doc.id = dv.document_id
     AND doc.tenant_id = dv.tenant_id
     AND doc.status = 'active'
    WHERE dv.media_type LIKE 'audio/%'
      AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
      AND (c.transcript_document_version_id IS NULL OR dv.id <> c.transcript_document_version_id)
      AND (c.transcript_document_id IS NULL OR dv.document_id <> c.transcript_document_id)
    UNION
    SELECT
        c.id::text AS capture_session_id,
        mo.object_key::text AS object_key,
        c.audio_deleted_object_keys
    FROM target_captures c
    JOIN public.meeting_capture_segments seg
      ON seg.meeting_capture_session_id = c.id
     AND seg.tenant_id = c.tenant_id
     AND seg.status = 'finalized'
     AND seg.audio_deleted_at IS NULL
    JOIN public.capture_sessions cont
      ON cont.id = seg.continuation_capture_session_id
     AND cont.tenant_id = c.tenant_id
     AND cont.room_id = c.room_id
     AND cont.audio_deleted_at IS NULL
    JOIN public.capture_media_outputs mo
      ON mo.capture_session_id = cont.id
    WHERE mo.media_type LIKE 'audio/%'
      AND mo.object_key ~ '^object_[a-f0-9]{32}$'
    UNION
    SELECT
        c.id::text AS capture_session_id,
        dv.content_object_id::text AS object_key,
        c.audio_deleted_object_keys
    FROM target_captures c
    JOIN public.meeting_capture_segments seg
      ON seg.meeting_capture_session_id = c.id
     AND seg.tenant_id = c.tenant_id
     AND seg.status = 'finalized'
     AND seg.audio_deleted_at IS NULL
    JOIN public.capture_sessions cont
      ON cont.id = seg.continuation_capture_session_id
     AND cont.tenant_id = c.tenant_id
     AND cont.room_id = c.room_id
     AND cont.audio_deleted_at IS NULL
    JOIN public.document_versions dv
      ON dv.tenant_id = cont.tenant_id
     AND dv.id IN (cont.document_version_id, cont.source_audio_document_version_id)
    JOIN public.documents doc
      ON doc.id = dv.document_id
     AND doc.tenant_id = dv.tenant_id
     AND doc.status = 'active'
    WHERE dv.media_type LIKE 'audio/%'
      AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
      AND (c.transcript_document_version_id IS NULL OR dv.id <> c.transcript_document_version_id)
      AND (cont.transcript_document_version_id IS NULL OR dv.id <> cont.transcript_document_version_id)
    UNION
    SELECT
        c.id::text AS capture_session_id,
        dv.content_object_id::text AS object_key,
        c.audio_deleted_object_keys
    FROM target_captures c
    JOIN public.meeting_capture_segments seg
      ON seg.meeting_capture_session_id = c.id
     AND seg.tenant_id = c.tenant_id
     AND seg.status = 'finalized'
     AND seg.audio_deleted_at IS NULL
    JOIN public.document_versions dv
      ON dv.tenant_id = c.tenant_id
     AND dv.id = seg.audio_document_version_id
    JOIN public.documents doc
      ON doc.id = dv.document_id
     AND doc.tenant_id = dv.tenant_id
     AND doc.status = 'active'
    WHERE dv.media_type LIKE 'audio/%'
      AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
      AND (c.transcript_document_version_id IS NULL OR dv.id <> c.transcript_document_version_id)
      AND (c.transcript_document_id IS NULL OR dv.document_id <> c.transcript_document_id)
      AND (
          doc.owner_actor_id = seg.owner_actor_id
          OR EXISTS (
              SELECT 1
              FROM public.document_context_bindings dcb
              WHERE dcb.tenant_id = c.tenant_id
                AND dcb.document_id = doc.id
                AND dcb.binding_kind = 'room'
                AND dcb.room_id = c.room_id
                AND dcb.status = 'active'
          )
      )
),
transcript_keys AS (
    SELECT
        c.id::text AS capture_session_id,
        dv.content_object_id::text AS object_key
    FROM target_captures c
    JOIN public.document_versions dv
      ON dv.tenant_id = c.tenant_id
     AND dv.id = c.transcript_document_version_id
)
SELECT
    va.capture_session_id::text AS capture_session_id,
    va.object_key::text AS object_key
FROM verified_audio va
WHERE NOT (va.audio_deleted_object_keys ? va.object_key)
  AND NOT EXISTS (
      SELECT 1
      FROM transcript_keys tk
      WHERE tk.capture_session_id = va.capture_session_id
        AND tk.object_key = va.object_key
  )
ORDER BY va.capture_session_id ASC, va.object_key ASC;

-- name: ListAuthorizedVisibleMeetingCaptureIDs :many
-- Batched visibility re-authorization check enforcing full AuthorizeMeetingWorkspaceCapture
-- parity (active root/parent room, non-deleted/non-deleting, non-hidden, not personally
-- hidden, active non-suspended/non-offboarded human actor, and personal ownership or active
-- non-departed membership respecting rejoin event floors).
SELECT capture.id::text
FROM public.capture_sessions capture
JOIN public.rooms room
  ON room.id = capture.room_id
 AND room.tenant_id = capture.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
WHERE capture.tenant_id = sqlc.arg(tenant_id)::text
  AND capture.id = ANY(sqlc.arg(capture_session_ids)::text[])
  AND capture.hidden_at IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = capture.tenant_id
        AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
        AND hidden.capture_session_id = capture.id
  )
  AND EXISTS (
      SELECT 1
      FROM public.actors owner_actor
      WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
        AND owner_actor.tenant_id = capture.tenant_id
        AND owner_actor.kind = 'human'
        AND NOT EXISTS (
            SELECT 1
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = owner_actor.tenant_id
              AND (
                  em.actor_id = owner_actor.id
                  OR (owner_actor.account_id IS NOT NULL AND em.account_id = owner_actor.account_id)
              )
              AND em.status IN ('suspended', 'offboarded')
        )
  )
  AND (
      (
          capture.created_by_actor_id = sqlc.arg(owner_actor_id)::text
          AND (
              access_room.direct_human_actor_id = sqlc.arg(owner_actor_id)::text
              OR access_room.channel_human_actor_id = sqlc.arg(owner_actor_id)::text
              OR (
                  access_room.side_chat_kind = 'btw'
                  AND access_room.owner_human_actor_id = sqlc.arg(owner_actor_id)::text
              )
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.room_member_states departed_personal
              WHERE departed_personal.room_id = access_room.id
                AND departed_personal.actor_id = sqlc.arg(owner_actor_id)::text
                AND departed_personal.left_at IS NOT NULL
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.room_members active_personal
                    WHERE active_personal.tenant_id = capture.tenant_id
                      AND active_personal.room_id = access_room.id
                      AND active_personal.actor_id = sqlc.arg(owner_actor_id)::text
                      AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                )
          )
      )
      OR EXISTS (
          SELECT 1
          FROM public.room_members membership
          LEFT JOIN public.room_membership_event_floors parent_floor
            ON parent_floor.membership_epoch_id = membership.membership_epoch_id
           AND parent_floor.room_id = access_room.id
          LEFT JOIN public.room_membership_event_floors room_floor
            ON room_floor.membership_epoch_id = membership.membership_epoch_id
           AND room_floor.room_id = room.id
          WHERE membership.tenant_id = capture.tenant_id
            AND membership.room_id = access_room.id
            AND membership.actor_id = sqlc.arg(owner_actor_id)::text
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed
                WHERE departed.room_id = membership.room_id
                  AND departed.actor_id = membership.actor_id
                  AND departed.participation_epoch_id = membership.membership_epoch_id
                  AND departed.left_at IS NOT NULL
            )
            AND (
                (
                    coalesce(parent_floor.floor_room_seq, 0) = 0
                    AND coalesce(room_floor.floor_room_seq, 0) = 0
                )
                OR (
                    NOT EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                )
                OR (
                    CASE
                        WHEN coalesce(room_floor.floor_room_seq, 0) > 0 THEN
                            COALESCE(
                                (
                                    SELECT cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)
                                    FROM public.room_events cap_ev
                                    WHERE cap_ev.room_id = capture.room_id
                                      AND cap_ev.tenant_id = capture.tenant_id
                                      AND cap_ev.event_type = 'capture.session.changed'
                                      AND cap_ev.payload ->> 'status' = 'starting'
                                      AND cap_ev.resource_id = capture.id
                                    ORDER BY cap_ev.room_seq ASC
                                    LIMIT 1
                                ),
                                capture.created_at >= membership.joined_at
                            )
                        ELSE
                            capture.created_at >= membership.joined_at
                    END
                )
            )
      )
  );

-- name: CheckActiveHumanActorInTenant :one
-- Confirms that owner_actor_id is an active, non-suspended, non-offboarded human
-- actor inside tenant_id.
SELECT EXISTS (
    SELECT 1
    FROM public.actors owner_actor
    WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
      AND owner_actor.tenant_id = sqlc.arg(tenant_id)::text
      AND owner_actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = owner_actor.tenant_id
            AND (
                em.actor_id = owner_actor.id
                OR (owner_actor.account_id IS NOT NULL AND em.account_id = owner_actor.account_id)
            )
            AND em.status IN ('suspended', 'offboarded')
      )
)::boolean AS active;

-- name: ListRecentPublishedSeriesCaptures :many
-- Lists the latest finalized, non-hidden meetings in calendar_series_id for
-- pre-meeting brief synthesis. Strictly isolated to tenant_id and full
-- AuthorizeMeetingWorkspaceCapture visibility parity; NEVER queries public.meeting_memos.
SELECT
    capture.id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    capture.created_by_actor_id,
    capture.calendar_series_id,
    COALESCE(CASE WHEN NOT capture.quick_notes_memo_fused THEN capture.quick_notes_state END, '')::text AS quick_notes_state,
    (CASE WHEN NOT capture.quick_notes_memo_fused THEN capture.quick_notes END)::jsonb AS quick_notes,
    capture.quick_notes_memo_fused,
    capture.created_at,
    capture.updated_at,
    COALESCE(cfg.last_summary_memo_fused, false)::boolean AS last_summary_memo_fused
FROM public.capture_sessions capture
JOIN public.rooms room
  ON room.id = capture.room_id
 AND room.tenant_id = capture.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
LEFT JOIN public.meeting_summary_configs cfg
  ON cfg.tenant_id = capture.tenant_id
 AND cfg.owner_actor_id = sqlc.arg(owner_actor_id)::text
 AND cfg.capture_session_id = capture.id
WHERE capture.tenant_id = sqlc.arg(tenant_id)::text
  AND capture.calendar_series_id = sqlc.arg(calendar_series_id)::text
  AND capture.status = 'finalized'
  AND capture.hidden_at IS NULL
  AND NOT capture.quick_notes_memo_fused
  AND (
      (NOT sqlc.arg(require_quick_notes_ready)::boolean AND NOT COALESCE(cfg.last_summary_memo_fused, false))
      OR (capture.quick_notes_state = 'ready' AND capture.quick_notes IS NOT NULL)
  )
  AND (sqlc.narg(exclude_meeting_id)::text IS NULL OR capture.id <> sqlc.narg(exclude_meeting_id)::text)
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = capture.tenant_id
        AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
        AND hidden.capture_session_id = capture.id
  )
  AND EXISTS (
      SELECT 1
      FROM public.actors owner_actor
      WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
        AND owner_actor.tenant_id = capture.tenant_id
        AND owner_actor.kind = 'human'
        AND NOT EXISTS (
            SELECT 1
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = owner_actor.tenant_id
              AND (
                  em.actor_id = owner_actor.id
                  OR (owner_actor.account_id IS NOT NULL AND em.account_id = owner_actor.account_id)
              )
              AND em.status IN ('suspended', 'offboarded')
        )
  )
  AND (
      (
          capture.created_by_actor_id = sqlc.arg(owner_actor_id)::text
          AND (
              access_room.direct_human_actor_id = sqlc.arg(owner_actor_id)::text
              OR access_room.channel_human_actor_id = sqlc.arg(owner_actor_id)::text
              OR (
                  access_room.side_chat_kind = 'btw'
                  AND access_room.owner_human_actor_id = sqlc.arg(owner_actor_id)::text
              )
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.room_member_states departed_personal
              WHERE departed_personal.room_id = access_room.id
                AND departed_personal.actor_id = sqlc.arg(owner_actor_id)::text
                AND departed_personal.left_at IS NOT NULL
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.room_members active_personal
                    WHERE active_personal.tenant_id = capture.tenant_id
                      AND active_personal.room_id = access_room.id
                      AND active_personal.actor_id = sqlc.arg(owner_actor_id)::text
                      AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                )
          )
      )
      OR EXISTS (
          SELECT 1
          FROM public.room_members membership
          LEFT JOIN public.room_membership_event_floors parent_floor
            ON parent_floor.membership_epoch_id = membership.membership_epoch_id
           AND parent_floor.room_id = access_room.id
          LEFT JOIN public.room_membership_event_floors room_floor
            ON room_floor.membership_epoch_id = membership.membership_epoch_id
           AND room_floor.room_id = room.id
          WHERE membership.tenant_id = capture.tenant_id
            AND membership.room_id = access_room.id
            AND membership.actor_id = sqlc.arg(owner_actor_id)::text
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed
                WHERE departed.room_id = membership.room_id
                  AND departed.actor_id = membership.actor_id
                  AND departed.participation_epoch_id = membership.membership_epoch_id
                  AND departed.left_at IS NOT NULL
            )
            AND (
                (
                    coalesce(parent_floor.floor_room_seq, 0) = 0
                    AND coalesce(room_floor.floor_room_seq, 0) = 0
                )
                OR (
                    NOT EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                    )
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                )
                OR (
                    CASE
                        WHEN coalesce(room_floor.floor_room_seq, 0) > 0 THEN
                            COALESCE(
                                (
                                    SELECT cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)
                                    FROM public.room_events cap_ev
                                    WHERE cap_ev.room_id = capture.room_id
                                      AND cap_ev.tenant_id = capture.tenant_id
                                      AND cap_ev.event_type = 'capture.session.changed'
                                      AND cap_ev.payload ->> 'status' = 'starting'
                                      AND cap_ev.resource_id = capture.id
                                    ORDER BY cap_ev.room_seq ASC
                                    LIMIT 1
                                ),
                                capture.created_at >= membership.joined_at
                            )
                        ELSE
                            capture.created_at >= membership.joined_at
                    END
                )
            )
      )
  )
  AND (
      sqlc.narg(cursor_created_at)::timestamptz IS NULL
      OR (capture.created_at, capture.id) < (sqlc.narg(cursor_created_at)::timestamptz, sqlc.arg(cursor_id)::text)
  )
ORDER BY capture.created_at DESC, capture.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListOwnerOpenTrackingItemsForMeetings :many
-- Reads open personal action items (todos/questions) strictly scoped to the
-- requesting Human owner inside tenant_id, matching ONLY the exact canonical
-- recording path (`evidence/YYYY-MM-DD/sessions/recordings/<capture_id>.md`)
-- BEFORE applying LIMIT so partial-ID lookalikes never match and unrelated
-- recent open tasks cannot truncate older series action items.
SELECT
    ti.id,
    ti.kind,
    ti.content,
    ti.due_at,
    ti.due_text,
    ti.source_ref,
    (regexp_match(
        btrim(ti.source_ref),
        '^evidence/[0-9]{4}-[0-9]{2}-[0-9]{2}/sessions/recordings/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.md$'
    ))[1]::text AS matched_capture_id,
    ti.created_at
FROM memory_index.tracking_items ti
WHERE ti.tenant_id = sqlc.arg(tenant_id)::text
  AND ti.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND ti.status = 'open'
  AND ti.kind IN ('todo', 'question')
  AND (regexp_match(
      btrim(ti.source_ref),
      '^evidence/[0-9]{4}-[0-9]{2}-[0-9]{2}/sessions/recordings/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.md$'
  ))[1] = ANY(sqlc.arg(capture_session_ids)::text[])
ORDER BY ti.created_at DESC, ti.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListSeriesSpeakerBindingsForOwner :many
-- Reads the calling owner's own speaker bindings across prior captures in a series.
SELECT DISTINCT speaker_id, display_name, wiki_contact_id, contact_document_id, is_self
FROM public.meeting_speaker_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = ANY(sqlc.arg(capture_session_ids)::text[])
ORDER BY is_self DESC, display_name ASC, speaker_id ASC;

-- name: ListOwnerBoundPersonalWikiPages :many
-- Resolves explicitly bound Personal Wiki pages strictly scoped to the
-- authenticated Human owner inside tenant_id by exact document_id or exact
-- lower(page_key) (aligned with VerifyOwnerWikiContact), with no 200-row cap.
SELECT
    page.page_key,
    page.document_id,
    COALESCE(doc.title, '')::text AS title,
    left(COALESCE(dt.markdown, ''), 4000)::text AS markdown
FROM public.personal_wikis wiki
JOIN public.document_wiki_pages page
  ON page.wiki_id = wiki.id
 AND page.tenant_id = wiki.tenant_id
JOIN public.documents doc
  ON doc.id = page.document_id
 AND doc.tenant_id = page.tenant_id
 AND doc.status = 'active'
LEFT JOIN public.document_texts dt
  ON dt.document_id = doc.id
 AND dt.tenant_id = doc.tenant_id
WHERE wiki.tenant_id = sqlc.arg(tenant_id)::text
  AND wiki.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND wiki.deleted_at IS NULL
  AND (
      page.document_id = ANY(sqlc.arg(document_ids)::text[])
      OR lower(page.page_key) = ANY(sqlc.arg(page_keys)::text[])
  )
ORDER BY page.page_key COLLATE "C";

-- name: ListOwnerUnambiguousPersonalWikiAttendeePages :many
-- Matches genuinely UNBOUND attendee candidate tokens against the FULL owner
-- Personal Wiki contacts/clients corpus (no 200-row pre-cap) by exact
-- normalized title OR exact normalized final slug segment (excluding directory
-- prefixes), returning ONLY unambiguous corpus-wide unique matches (match_count = 1).
WITH candidates AS (
    SELECT DISTINCT unnest(sqlc.arg(normalized_names)::text[]) AS candidate_token
),
eligible_pages AS (
    SELECT
        page.page_key,
        page.document_id,
        COALESCE(doc.title, '')::text AS title,
        left(COALESCE(dt.markdown, ''), 4000)::text AS markdown,
        btrim(regexp_replace(lower(COALESCE(doc.title, '')), '[[:space:]_-]+', ' ', 'g')) AS norm_title,
        btrim(regexp_replace(
            regexp_replace(
                regexp_replace(lower(page.page_key), '^.*/', ''),
                '\.md$',
                ''
            ),
            '[[:space:]_-]+',
            ' ',
            'g'
        )) AS final_slug
    FROM public.personal_wikis wiki
    JOIN public.document_wiki_pages page
      ON page.wiki_id = wiki.id
     AND page.tenant_id = wiki.tenant_id
    JOIN public.documents doc
      ON doc.id = page.document_id
     AND doc.tenant_id = page.tenant_id
     AND doc.status = 'active'
    LEFT JOIN public.document_texts dt
      ON dt.document_id = doc.id
     AND dt.tenant_id = doc.tenant_id
    WHERE wiki.tenant_id = sqlc.arg(tenant_id)::text
      AND wiki.owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND wiki.deleted_at IS NULL
      AND page.page_key ~* '^/?(contacts|clients)/'
),
matched AS (
    SELECT
        c.candidate_token,
        ep.page_key,
        ep.document_id,
        ep.title,
        ep.markdown,
        COUNT(*) OVER (PARTITION BY c.candidate_token)::integer AS match_count
    FROM candidates c
    JOIN eligible_pages ep
      ON (ep.norm_title <> '' AND ep.norm_title = c.candidate_token)
      OR (ep.final_slug <> '' AND ep.final_slug = c.candidate_token)
)
SELECT
    candidate_token::text AS candidate_token,
    page_key,
    document_id,
    title,
    markdown
FROM matched
WHERE match_count = 1
ORDER BY candidate_token COLLATE "C", page_key COLLATE "C";

-- name: InsertMeetingPreBrief :one
INSERT INTO public.meeting_pre_briefs (
    id,
    tenant_id,
    owner_actor_id,
    calendar_series_id,
    target_meeting_id,
    scheduled_for,
    headline,
    brief_markdown,
    sections,
    suggested_agenda,
    open_action_items,
    attendee_context,
    source_capture_ids,
    generation_mode,
    model_name,
    trigger_kind,
    skipped,
    skip_reason,
    request_hash
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(calendar_series_id)::text,
    sqlc.narg(target_meeting_id)::text,
    sqlc.narg(scheduled_for)::timestamptz,
    sqlc.arg(headline)::text,
    sqlc.arg(brief_markdown)::text,
    sqlc.arg(sections)::jsonb,
    sqlc.arg(suggested_agenda)::jsonb,
    sqlc.arg(open_action_items)::jsonb,
    sqlc.arg(attendee_context)::jsonb,
    sqlc.arg(source_capture_ids)::jsonb,
    sqlc.arg(generation_mode)::text,
    sqlc.arg(model_name)::text,
    sqlc.arg(trigger_kind)::text,
    sqlc.arg(skipped)::boolean,
    sqlc.arg(skip_reason)::text,
    sqlc.arg(request_hash)::text
)
RETURNING *;

-- name: GetCachedMeetingPreBriefByHash :one
-- Returns the most recent persisted pre-meeting brief (including skipped or
-- no-history results) matching exact normalized request_hash for this owner/series.
SELECT *
FROM public.meeting_pre_briefs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND calendar_series_id = sqlc.arg(calendar_series_id)::text
  AND request_hash = sqlc.arg(request_hash)::text
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: GetPreBriefCommandReplay :one
-- Reads a pre-brief idempotency record together with its reservation ownership
-- token (stored in resource_id while state='reserved') and server-side staleness
-- check so abandoned reservations can be recovered safely without racing active owners.
SELECT
    request_hash,
    resource_id,
    response_status,
    response_body,
    state,
    created_at,
    (created_at <= clock_timestamp() - make_interval(secs => sqlc.arg(stale_ttl_secs)::double precision))::boolean AS is_stale
FROM public.command_replays
WHERE scope = sqlc.arg(scope)::text
  AND operation = sqlc.arg(operation)::text
  AND key = sqlc.arg(key)::text;

-- name: TakeOverStalePreBriefCommandReplay :execrows
-- Atomically replaces an abandoned pre-brief reservation only when it is still
-- reserved and matches the exact observed owner token and reservation timestamp.
UPDATE public.command_replays
SET resource_id = sqlc.arg(new_owner_token)::text,
    created_at = clock_timestamp()
WHERE scope = sqlc.arg(scope)::text
  AND operation = sqlc.arg(operation)::text
  AND key = sqlc.arg(key)::text
  AND state = 'reserved'
  AND resource_id IS NOT DISTINCT FROM sqlc.narg(expected_owner_token)::text
  AND created_at = sqlc.arg(expected_created_at)::timestamptz;

-- name: CompleteOwnedPreBriefCommandReplay :execrows
-- Transitions a pre-brief reservation to completed ONLY if the caller still
-- holds the exact reservation ownership token in resource_id.
UPDATE public.command_replays
SET resource_id = sqlc.arg(brief_id)::text,
    response_status = sqlc.arg(response_status)::int,
    response_body = sqlc.arg(response_body)::bytea,
    state = 'completed'
WHERE scope = sqlc.arg(scope)::text
  AND operation = sqlc.arg(operation)::text
  AND key = sqlc.arg(key)::text
  AND state = 'reserved'
  AND resource_id = sqlc.arg(owner_token)::text;

-- name: RenewOwnedPreBriefCommandReplay :execrows
-- Extends an active pre-brief reservation lease ONLY if the caller still holds
-- the exact reservation ownership token in resource_id while state='reserved'.
UPDATE public.command_replays
SET created_at = clock_timestamp()
WHERE scope = sqlc.arg(scope)::text
  AND operation = sqlc.arg(operation)::text
  AND key = sqlc.arg(key)::text
  AND state = 'reserved'
  AND resource_id = sqlc.arg(owner_token)::text;

-- name: DeleteOwnedReservedPreBriefCommandReplay :execrows
-- Releases a pre-brief reservation ONLY if it is still reserved by owner_token,
-- ensuring a late/aborted previous attempt can never delete a newer owner's lock.
DELETE FROM public.command_replays
WHERE scope = sqlc.arg(scope)::text
  AND operation = sqlc.arg(operation)::text
  AND key = sqlc.arg(key)::text
  AND state = 'reserved'
  AND resource_id = sqlc.arg(owner_token)::text;
