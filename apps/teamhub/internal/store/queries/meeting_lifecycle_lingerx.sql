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
  AND created_by_actor_id = sqlc.arg(owner_actor_id)::text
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
            SELECT LEAST(COALESCE(SUM(seg.duration_ms), 0::numeric), 9223372036854775807::numeric)::bigint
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
                    AND parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                )
                OR (
                    parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                    AND NOT EXISTS (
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
                                capture.created_at >= GREATEST(
                                    membership.joined_at,
                                    COALESCE(parent_floor.updated_at, membership.joined_at),
                                    COALESCE(room_floor.updated_at, membership.joined_at),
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
                                )
                            )
                        ELSE
                            capture.created_at >= GREATEST(
                                membership.joined_at,
                                COALESCE(parent_floor.updated_at, membership.joined_at),
                                COALESCE(room_floor.updated_at, membership.joined_at),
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
                            )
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
                    AND parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                )
                OR (
                    parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                    AND NOT EXISTS (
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
                                capture.created_at >= GREATEST(
                                    membership.joined_at,
                                    COALESCE(parent_floor.updated_at, membership.joined_at),
                                    COALESCE(room_floor.updated_at, membership.joined_at),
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
                                )
                            )
                        ELSE
                            capture.created_at >= GREATEST(
                                membership.joined_at,
                                COALESCE(parent_floor.updated_at, membership.joined_at),
                                COALESCE(room_floor.updated_at, membership.joined_at),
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
                            )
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
                    AND parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                )
                OR (
                    parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                    AND NOT EXISTS (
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
                                capture.created_at >= GREATEST(
                                    membership.joined_at,
                                    COALESCE(parent_floor.updated_at, membership.joined_at),
                                    COALESCE(room_floor.updated_at, membership.joined_at),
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
                                )
                            )
                        ELSE
                            capture.created_at >= GREATEST(
                                membership.joined_at,
                                COALESCE(parent_floor.updated_at, membership.joined_at),
                                COALESCE(room_floor.updated_at, membership.joined_at),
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
                            )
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
-- Resolves explicitly bound or unambiguously matched Personal Wiki pages
-- strictly scoped to the authenticated Human owner inside tenant_id by exact
-- document_id or exact lower(page_key) (aligned with VerifyOwnerWikiContact),
-- with no 200-row cap.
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

-- name: ListOwnerPersonalWikiAttendeeIndex :many
-- Lists ALL active Personal Wiki contacts/clients page metadata (without body
-- markdown and with no row cap) strictly scoped to the authenticated Human
-- owner inside tenant_id so Go applies one canonical Unicode normalization
-- rule identically to attendee candidates, page titles, and final slug segments
-- regardless of PostgreSQL database locale.
SELECT
    page.page_key,
    page.document_id,
    COALESCE(doc.title, '')::text AS title
FROM public.personal_wikis wiki
JOIN public.document_wiki_pages page
  ON page.wiki_id = wiki.id
 AND page.tenant_id = wiki.tenant_id
JOIN public.documents doc
  ON doc.id = page.document_id
 AND doc.tenant_id = page.tenant_id
 AND doc.status = 'active'
WHERE wiki.tenant_id = sqlc.arg(tenant_id)::text
  AND wiki.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND wiki.deleted_at IS NULL
  AND page.page_key ~* '^/?(contacts|clients)/'
ORDER BY page.page_key COLLATE "C", page.document_id COLLATE "C";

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

-- name: UpsertVoiceSettingsWithRetention :one
-- Upserts caller-owned voice settings including the 6-tier audio_retention_policy.
-- Workspace imports MUST keep using UpsertVoiceSettings, which preserves any
-- existing audio_retention_policy and defaults new rows to 'forever'.
INSERT INTO public.voice_settings(
  account_id, tenant_id, speech_provider, local_computer_id, local_model_id,
  language, silence_timeout_seconds, use_gpu, keep_loaded_seconds, updated_at,
  tts_show_read_button, tts_auto_read_reply, tts_engine, tts_model_id,
  tts_voice, tts_speed, tts_volume, tts_coexist_policy,
  custom_vocabulary, spoken_languages, summary_output_language,
  audio_retention_policy
) VALUES (
  sqlc.arg(account_id)::text,
  sqlc.arg(tenant_id)::text,
  sqlc.arg(speech_provider)::text,
  sqlc.narg(local_computer_id)::text,
  sqlc.narg(local_model_id)::text,
  sqlc.arg(language)::text,
  sqlc.arg(silence_timeout_seconds)::integer,
  sqlc.arg(use_gpu)::boolean,
  sqlc.arg(keep_loaded_seconds)::integer,
  clock_timestamp(),
  sqlc.arg(tts_show_read_button)::boolean,
  sqlc.arg(tts_auto_read_reply)::boolean,
  sqlc.arg(tts_engine)::text,
  sqlc.narg(tts_model_id)::text,
  sqlc.narg(tts_voice)::text,
  sqlc.arg(tts_speed)::double precision,
  sqlc.arg(tts_volume)::integer,
  sqlc.arg(tts_coexist_policy)::text,
  sqlc.arg(custom_vocabulary)::jsonb,
  sqlc.arg(spoken_languages)::jsonb,
  sqlc.narg(summary_output_language)::text,
  sqlc.arg(audio_retention_policy)::text
)
ON CONFLICT (account_id, tenant_id) DO UPDATE
SET speech_provider = EXCLUDED.speech_provider,
    local_computer_id = EXCLUDED.local_computer_id,
    local_model_id = EXCLUDED.local_model_id,
    language = EXCLUDED.language,
    silence_timeout_seconds = EXCLUDED.silence_timeout_seconds,
    use_gpu = EXCLUDED.use_gpu,
    keep_loaded_seconds = EXCLUDED.keep_loaded_seconds,
    updated_at = EXCLUDED.updated_at,
    tts_show_read_button = EXCLUDED.tts_show_read_button,
    tts_auto_read_reply = EXCLUDED.tts_auto_read_reply,
    tts_engine = EXCLUDED.tts_engine,
    tts_model_id = EXCLUDED.tts_model_id,
    tts_voice = EXCLUDED.tts_voice,
    tts_speed = EXCLUDED.tts_speed,
    tts_volume = EXCLUDED.tts_volume,
    tts_coexist_policy = EXCLUDED.tts_coexist_policy,
    custom_vocabulary = EXCLUDED.custom_vocabulary,
    spoken_languages = EXCLUDED.spoken_languages,
    summary_output_language = EXCLUDED.summary_output_language,
    audio_retention_policy = EXCLUDED.audio_retention_policy
RETURNING account_id, tenant_id, speech_provider, local_computer_id, local_model_id,
          language, silence_timeout_seconds, use_gpu, keep_loaded_seconds, updated_at,
          tts_show_read_button, tts_auto_read_reply, tts_engine, tts_model_id,
          tts_voice, tts_speed, tts_volume, tts_coexist_policy,
          custom_vocabulary, spoken_languages, summary_output_language,
          audio_retention_policy;

-- name: AuthorizeMeetingLifecycleCapture :one
-- Authorizes an active Human actor in tenant_id to access a non-hidden capture
-- session with full lifecycle, audio retention, continuation, and recovery metadata.
SELECT
    capture.id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    capture.created_by_actor_id,
    capture.status,
    capture.voice_session_id,
    capture.document_id,
    capture.document_version_id,
    capture.source_audio_document_id,
    capture.source_audio_document_version_id,
    capture.transcript_document_id,
    capture.transcript_document_version_id,
    capture.transcript_start_offset_ms,
    capture.transcript_end_offset_ms,
    capture.requested_transcript_start_offset_ms,
    capture.transcript_recovery_status,
    capture.transcript_recovered_at,
    capture.quick_notes_state,
    capture.quick_notes,
    capture.quick_notes_memo_fused,
    capture.calendar_series_id,
    capture.calendar_series_version,
    capture.calendar_series_updated_at,
    capture.base_timeline_duration_ms,
    capture.hidden_at,
    capture.audio_deleted_at,
    capture.audio_deletion_last_error,
    capture.audio_deletion_failed_at,
    capture.audio_deletion_next_retry_at,
    capture.audio_deletion_attempts,
    capture.audio_deleted_object_keys,
    capture.retranscribe_count,
    capture.last_retranscribed_at,
    capture.created_at,
    capture.updated_at,
    EXISTS (
        SELECT 1
        FROM public.hidden_meetings hidden
        WHERE hidden.tenant_id = capture.tenant_id
          AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
          AND hidden.capture_session_id = capture.id
    )::boolean AS is_hidden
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
WHERE capture.id = sqlc.arg(capture_session_id)::text
  AND capture.tenant_id = sqlc.arg(tenant_id)::text
  AND capture.hidden_at IS NULL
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
                    AND parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                )
                OR (
                    parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                    AND NOT EXISTS (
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
                                capture.created_at >= GREATEST(
                                    membership.joined_at,
                                    COALESCE(parent_floor.updated_at, membership.joined_at),
                                    COALESCE(room_floor.updated_at, membership.joined_at),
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
                                )
                            )
                        ELSE
                            capture.created_at >= GREATEST(
                                membership.joined_at,
                                COALESCE(parent_floor.updated_at, membership.joined_at),
                                COALESCE(room_floor.updated_at, membership.joined_at),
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
                            )
                    END
                )
            )
      )
  );

-- name: ListMeetingJoinedOriginalTranscriptSegments :many
-- Reads immutable raw ASR segments for a capture session together with each
-- utterance's explicit capture_segment_index (0 for the original recording
-- across runtime restart media_epochs; 1..N strictly for resumed capture segments).
SELECT
    segment.id,
    segment.event_id,
    segment.voice_session_id,
    segment.capture_session_id,
    segment.media_epoch,
    segment.lane,
    segment.start_offset_ms,
    segment.end_offset_ms,
    segment.text,
    segment.normalized_text,
    segment.kind,
    segment.accepted_at,
    segment.speaker_id,
    segment.seq,
    segment.superseded_at,
    segment.capture_segment_id,
    COALESCE(mcs.segment_index, 0)::integer AS capture_segment_index
FROM public.voice_transcript_segments segment
JOIN public.capture_sessions session
  ON session.id = segment.capture_session_id
LEFT JOIN public.meeting_capture_segments mcs
  ON mcs.id = segment.capture_segment_id
 AND mcs.meeting_capture_session_id = session.id
WHERE session.id = sqlc.arg(capture_session_id)::text
  AND segment.superseded_at IS NULL
  AND segment.start_offset_ms >= session.requested_transcript_start_offset_ms
ORDER BY segment.start_offset_ms ASC, segment.end_offset_ms ASC, segment.seq ASC, segment.id ASC;

-- name: ListMeetingCaptureSegments :many
SELECT *
FROM public.meeting_capture_segments
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text
ORDER BY segment_index ASC;

-- name: ListMeetingCaptureSegmentsForUpdate :many
SELECT *
FROM public.meeting_capture_segments
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text
ORDER BY segment_index ASC
FOR UPDATE;

-- name: GetMeetingCaptureSegmentForUpdate :one
SELECT *
FROM public.meeting_capture_segments
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text
FOR UPDATE;

-- name: GetMeetingCaptureSegmentContinuationID :one
SELECT continuation_capture_session_id
FROM public.meeting_capture_segments
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text;

-- name: ReclaimBlockingActiveMeetingCaptureSegments :exec
-- Removes stale abandoned recording/finalizing continuation segments past
-- stale_before, and when evict_non_creator is true (meeting creator resuming
-- or retranscribing), clears uncompleted non-creator segments so a peer cannot
-- permanently lock the creator out.
DELETE FROM public.meeting_capture_segments
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text
  AND status IN ('recording', 'finalizing')
  AND (
      updated_at <= sqlc.arg(stale_before)::timestamptz
      OR (
          sqlc.arg(evict_non_creator)::boolean
          AND owner_actor_id <> sqlc.arg(meeting_creator_actor_id)::text
      )
  );

-- name: DeleteExpiredMeetingCaptureSegmentByID :exec
DELETE FROM public.meeting_capture_segments
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND status IN ('recording', 'finalizing');

-- name: GetMeetingCaptureSegmentMaxIndex :one
SELECT COALESCE(MAX(segment_index), 0)::integer
FROM public.meeting_capture_segments
WHERE meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text;

-- name: HasActiveMeetingCaptureSegment :one
SELECT EXISTS (
    SELECT 1
    FROM public.meeting_capture_segments
    WHERE meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text
      AND status IN ('recording', 'finalizing')
)::boolean;

-- name: CheckContinuationCaptureCreatesCycle :one
-- Walks existing continuation links starting from target_capture_session_id
-- (bounded to 64 hops with cycle detection) to reject self-loops, 2-cycles
-- (A <-> B), and multi-hop cycles (A -> B -> C -> A) fail-closed before
-- inserting or completing a continuation link.
WITH RECURSIVE chain(capture_id, depth, visited) AS (
    SELECT
        sqlc.arg(target_capture_session_id)::text,
        0::integer,
        ARRAY[sqlc.arg(target_capture_session_id)::text]::text[]
    UNION ALL
    SELECT
        seg.continuation_capture_session_id,
        chain.depth + 1,
        chain.visited || seg.continuation_capture_session_id
    FROM chain
    JOIN public.meeting_capture_segments seg
      ON seg.tenant_id = sqlc.arg(tenant_id)::text
     AND seg.meeting_capture_session_id = chain.capture_id
     AND seg.continuation_capture_session_id IS NOT NULL
    WHERE chain.depth < 64
      AND NOT (seg.continuation_capture_session_id = ANY(chain.visited))
)
SELECT (
    sqlc.arg(source_capture_session_id)::text = sqlc.arg(target_capture_session_id)::text
    OR EXISTS (
        SELECT 1
        FROM chain
        WHERE chain.capture_id = sqlc.arg(source_capture_session_id)::text
    )
    OR EXISTS (
        SELECT 1
        FROM chain
        WHERE chain.depth >= 64
    )
)::boolean AS creates_cycle;

-- name: ResolveAuthorizedContinuationCaptureAudio :one
-- Resolves immutable server-owned audio metadata exclusively from an authorized,
-- finalized continuation capture_sessions row in the same tenant and room.
SELECT
    cont.id AS continuation_capture_id,
    COALESCE(mo.object_key, dv.content_object_id)::text AS audio_object_key,
    COALESCE(mo.document_id, dv.document_id, cont.source_audio_document_id, cont.document_id, '')::text AS audio_document_id,
    COALESCE(mo.document_version_id, dv.id, cont.source_audio_document_version_id, cont.document_version_id, '')::text AS audio_document_version_id,
    COALESCE(mo.filename, dv.filename, 'continuation.m4a')::text AS audio_filename,
    COALESCE(mo.media_type, dv.media_type, '')::text AS audio_media_type,
    COALESCE(mo.size_bytes, dv.size_bytes, 0)::bigint AS audio_size_bytes,
    COALESCE(mo.sha256, dv.sha256, '')::text AS audio_sha256,
    COALESCE(mo.duration_ms, 0)::bigint AS duration_ms
FROM public.capture_sessions cont
JOIN public.rooms room
  ON room.id = cont.room_id
 AND room.tenant_id = cont.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
LEFT JOIN LATERAL (
    SELECT cmo.object_key, cmo.document_id, cmo.document_version_id, cmo.filename, cmo.media_type, cmo.size_bytes, cmo.sha256, cmo.duration_ms
    FROM public.capture_media_outputs cmo
    WHERE cmo.capture_session_id = cont.id
      AND cmo.media_type LIKE 'audio/%'
      AND cmo.object_key ~ '^object_[a-f0-9]{32}$'
    ORDER BY CASE WHEN cmo.purpose = 'source' THEN 0 ELSE 1 END, cmo.created_at DESC
    LIMIT 1
) mo ON true
LEFT JOIN public.document_versions dv
  ON dv.tenant_id = cont.tenant_id
 AND dv.id = COALESCE(cont.source_audio_document_version_id, cont.document_version_id)
 AND dv.media_type LIKE 'audio/%'
 AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
 AND (cont.transcript_document_version_id IS NULL OR dv.id <> cont.transcript_document_version_id)
WHERE cont.id = sqlc.arg(continuation_capture_session_id)::text
  AND cont.tenant_id = sqlc.arg(tenant_id)::text
  AND cont.room_id = sqlc.arg(room_id)::text
  AND cont.id <> sqlc.arg(meeting_capture_session_id)::text
  AND cont.status = 'finalized'
  AND cont.hidden_at IS NULL
  AND cont.audio_deleted_at IS NULL
  AND COALESCE(mo.object_key, dv.content_object_id) IS NOT NULL
  AND NOT (COALESCE(cont.audio_deleted_object_keys, '[]'::jsonb) ? COALESCE(mo.object_key, dv.content_object_id))
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = cont.tenant_id
        AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
        AND hidden.capture_session_id = cont.id
  )
  AND EXISTS (
      SELECT 1
      FROM public.actors owner_actor
      WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
        AND owner_actor.tenant_id = cont.tenant_id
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
          cont.created_by_actor_id = sqlc.arg(owner_actor_id)::text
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
                    WHERE active_personal.tenant_id = cont.tenant_id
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
          WHERE membership.tenant_id = cont.tenant_id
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
                    AND parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                )
                OR (
                    parent_floor.updated_at IS NULL
                    AND room_floor.updated_at IS NULL
                    AND NOT EXISTS (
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
                                    WHERE cap_ev.room_id = cont.room_id
                                      AND cap_ev.tenant_id = cont.tenant_id
                                      AND cap_ev.event_type = 'capture.session.changed'
                                      AND cap_ev.payload ->> 'status' = 'starting'
                                      AND cap_ev.resource_id = cont.id
                                    ORDER BY cap_ev.room_seq ASC
                                    LIMIT 1
                                ),
                                cont.created_at >= GREATEST(
                                    membership.joined_at,
                                    COALESCE(parent_floor.updated_at, membership.joined_at),
                                    COALESCE(room_floor.updated_at, membership.joined_at),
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
                                )
                            )
                        ELSE
                            cont.created_at >= GREATEST(
                                membership.joined_at,
                                COALESCE(parent_floor.updated_at, membership.joined_at),
                                COALESCE(room_floor.updated_at, membership.joined_at),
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
                            )
                    END
                )
            )
      )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.meeting_capture_segments existing_seg
      WHERE existing_seg.continuation_capture_session_id = cont.id
        AND existing_seg.meeting_capture_session_id <> sqlc.arg(meeting_capture_session_id)::text
  );

-- name: ResolveAuthorizedAudioDocumentVersion :one
-- Resolves immutable server-owned audio metadata exclusively from an authorized
-- active audio/* document_versions row in the same tenant bound to an active
-- meeting room (respecting departed/rejoined membership floors) or owned by
-- the calling active Human actor, and not shared with any other capture or doc.
SELECT
    dv.document_id::text AS audio_document_id,
    dv.id::text AS audio_document_version_id,
    dv.content_object_id::text AS audio_object_key,
    dv.filename::text AS audio_filename,
    dv.media_type::text AS audio_media_type,
    dv.size_bytes::bigint AS audio_size_bytes,
    dv.sha256::text AS audio_sha256
FROM public.document_versions dv
JOIN public.documents doc
  ON doc.id = dv.document_id
 AND doc.tenant_id = dv.tenant_id
 AND doc.status = 'active'
JOIN public.rooms room
  ON room.id = sqlc.arg(room_id)::text
 AND room.tenant_id = dv.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
WHERE dv.id = sqlc.arg(document_version_id)::text
  AND dv.tenant_id = sqlc.arg(tenant_id)::text
  AND dv.media_type LIKE 'audio/%'
  AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
  AND EXISTS (
      SELECT 1
      FROM public.actors owner_actor
      WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
        AND owner_actor.tenant_id = dv.tenant_id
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
          doc.owner_actor_id = sqlc.arg(owner_actor_id)::text
          AND EXISTS (
              SELECT 1
              FROM public.capture_sessions meeting_cap
              WHERE meeting_cap.id = sqlc.arg(meeting_capture_session_id)::text
                AND meeting_cap.tenant_id = dv.tenant_id
                AND meeting_cap.created_by_actor_id = sqlc.arg(owner_actor_id)::text
          )
      )
      OR (
          EXISTS (
              SELECT 1
              FROM public.document_context_bindings dcb
              WHERE dcb.tenant_id = doc.tenant_id
                AND dcb.document_id = doc.id
                AND dcb.binding_kind = 'room'
                AND dcb.room_id = room.id
                AND dcb.status = 'active'
          )
          AND EXISTS (
              SELECT 1
              FROM public.room_members membership
              LEFT JOIN public.room_membership_event_floors parent_floor
                ON parent_floor.membership_epoch_id = membership.membership_epoch_id
               AND parent_floor.room_id = access_room.id
              LEFT JOIN public.room_membership_event_floors room_floor
                ON room_floor.membership_epoch_id = membership.membership_epoch_id
               AND room_floor.room_id = room.id
              WHERE membership.tenant_id = dv.tenant_id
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
                        AND parent_floor.updated_at IS NULL
                        AND room_floor.updated_at IS NULL
                    )
                    OR (
                        parent_floor.updated_at IS NULL
                        AND room_floor.updated_at IS NULL
                        AND NOT EXISTS (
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
                    OR dv.created_at >= GREATEST(
                        membership.joined_at,
                        COALESCE(parent_floor.updated_at, membership.joined_at),
                        COALESCE(room_floor.updated_at, membership.joined_at),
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
                    )
                )
          )
      )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.capture_sessions other_cap
      WHERE other_cap.id <> sqlc.arg(meeting_capture_session_id)::text
        AND (
            other_cap.document_version_id = dv.id
            OR other_cap.source_audio_document_version_id = dv.id
            OR other_cap.transcript_document_version_id = dv.id
        )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.capture_sessions self_cap
      WHERE self_cap.id = sqlc.arg(meeting_capture_session_id)::text
        AND (
            self_cap.transcript_document_version_id = dv.id
            OR self_cap.transcript_document_id = dv.document_id
            OR self_cap.document_version_id = dv.id
            OR self_cap.source_audio_document_version_id = dv.id
        )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.meeting_capture_segments other_seg
      WHERE other_seg.audio_document_version_id = dv.id
        AND other_seg.meeting_capture_session_id <> sqlc.arg(meeting_capture_session_id)::text
  );

-- name: CheckAudioObjectExternalReferenceCount :one
-- Counts live references to object_key outside the given meeting capture and
-- its bound continuation captures for bind, export, and re-transcription checks.
WITH owned_captures AS (
    SELECT c.id, c.tenant_id, c.document_version_id, c.source_audio_document_version_id, c.transcript_document_version_id
    FROM public.capture_sessions c
    WHERE c.id = sqlc.arg(capture_session_id)::text
    UNION
    SELECT cont.id, cont.tenant_id, cont.document_version_id, cont.source_audio_document_version_id, cont.transcript_document_version_id
    FROM public.meeting_capture_segments seg
    JOIN public.capture_sessions cont
      ON cont.id = seg.continuation_capture_session_id
     AND cont.tenant_id = seg.tenant_id
    WHERE seg.meeting_capture_session_id = sqlc.arg(capture_session_id)::text
),
owned_audio_doc_versions AS (
    SELECT oc.document_version_id AS version_id FROM owned_captures oc WHERE oc.document_version_id IS NOT NULL
    UNION
    SELECT oc.source_audio_document_version_id AS version_id FROM owned_captures oc WHERE oc.source_audio_document_version_id IS NOT NULL
    UNION
    SELECT seg.audio_document_version_id AS version_id
    FROM public.meeting_capture_segments seg
    WHERE seg.meeting_capture_session_id = sqlc.arg(capture_session_id)::text
      AND seg.audio_document_version_id IS NOT NULL
)
SELECT (
    (
        SELECT COUNT(*)
        FROM public.document_versions dv
        WHERE dv.content_object_id = sqlc.arg(object_key)::text
          AND (
              dv.id NOT IN (SELECT version_id FROM owned_audio_doc_versions)
              OR dv.media_type NOT LIKE 'audio/%'
              OR dv.id IN (SELECT oc.transcript_document_version_id FROM owned_captures oc WHERE oc.transcript_document_version_id IS NOT NULL)
          )
    ) +
    (
        SELECT COUNT(*)
        FROM public.capture_media_outputs cmo
        WHERE cmo.object_key = sqlc.arg(object_key)::text
          AND (
              cmo.capture_session_id NOT IN (SELECT id FROM owned_captures)
              OR cmo.media_type NOT LIKE 'audio/%'
          )
    ) +
    (
        SELECT COUNT(*)
        FROM public.meeting_capture_segments other_seg
        WHERE other_seg.meeting_capture_session_id <> sqlc.arg(capture_session_id)::text
          AND (
              other_seg.audio_object_key = sqlc.arg(object_key)::text
              OR EXISTS (
                  SELECT 1
                  FROM public.document_versions dv2
                  WHERE dv2.id = other_seg.audio_document_version_id
                    AND dv2.content_object_id = sqlc.arg(object_key)::text
              )
          )
    ) +
    (
        SELECT COUNT(*)
        FROM public.document_assets da
        WHERE da.content_object_id = sqlc.arg(object_key)::text
          AND da.deleted_at IS NULL
    ) +
    (
        SELECT COUNT(*)
        FROM public.document_latest_projections dlp
        WHERE dlp.content_object_id = sqlc.arg(object_key)::text
    ) +
    (
        SELECT COUNT(*)
        FROM public.voice_media_epochs vme
        WHERE vme.playlist_object_key = sqlc.arg(object_key)::text
    ) +
    (
        SELECT COUNT(*)
        FROM public.skill_manifests sm,
             jsonb_array_elements(sm.files) AS f
        WHERE f->>'object_key' = sqlc.arg(object_key)::text
    )
)::bigint AS external_ref_count;

-- name: CheckCaptureOwnedAudioExternalReferenceCount :one
-- Deletion-only external reference guard: counts ANY reference to object_key
-- outside capture_session_id itself and its creator-owned non-capture segments,
-- strictly preserving independent continuation capture ownership across accounts.
WITH self_capture AS (
    SELECT c.id, c.tenant_id, c.created_by_actor_id, c.document_version_id, c.source_audio_document_version_id, c.transcript_document_version_id
    FROM public.capture_sessions c
    WHERE c.id = sqlc.arg(capture_session_id)::text
),
owned_audio_doc_versions AS (
    SELECT sc.document_version_id AS version_id FROM self_capture sc WHERE sc.document_version_id IS NOT NULL
    UNION
    SELECT sc.source_audio_document_version_id AS version_id FROM self_capture sc WHERE sc.source_audio_document_version_id IS NOT NULL
    UNION
    SELECT seg.audio_document_version_id AS version_id
    FROM self_capture sc
    JOIN public.meeting_capture_segments seg
      ON seg.meeting_capture_session_id = sc.id
     AND seg.tenant_id = sc.tenant_id
     AND seg.continuation_capture_session_id IS NULL
     AND seg.audio_document_version_id IS NOT NULL
    JOIN public.document_versions dv
      ON dv.id = seg.audio_document_version_id
     AND dv.tenant_id = sc.tenant_id
    JOIN public.documents doc
      ON doc.id = dv.document_id
     AND doc.tenant_id = dv.tenant_id
     AND doc.owner_actor_id = sc.created_by_actor_id
)
SELECT (
    (
        SELECT COUNT(*)
        FROM public.document_versions dv
        WHERE dv.content_object_id = sqlc.arg(object_key)::text
          AND (
              dv.id NOT IN (SELECT version_id FROM owned_audio_doc_versions)
              OR dv.media_type NOT LIKE 'audio/%'
              OR dv.id IN (SELECT sc.transcript_document_version_id FROM self_capture sc WHERE sc.transcript_document_version_id IS NOT NULL)
          )
    ) +
    (
        SELECT COUNT(*)
        FROM public.capture_media_outputs cmo
        WHERE cmo.object_key = sqlc.arg(object_key)::text
          AND (
              cmo.capture_session_id <> sqlc.arg(capture_session_id)::text
              OR cmo.media_type NOT LIKE 'audio/%'
          )
    ) +
    (
        SELECT COUNT(*)
        FROM public.meeting_capture_segments other_seg
        WHERE other_seg.meeting_capture_session_id <> sqlc.arg(capture_session_id)::text
          AND other_seg.continuation_capture_session_id IS DISTINCT FROM sqlc.arg(capture_session_id)::text
          AND (
              other_seg.audio_object_key = sqlc.arg(object_key)::text
              OR EXISTS (
                  SELECT 1
                  FROM public.document_versions dv2
                  WHERE dv2.id = other_seg.audio_document_version_id
                    AND dv2.content_object_id = sqlc.arg(object_key)::text
              )
          )
    ) +
    (
        SELECT COUNT(*)
        FROM public.document_assets da
        WHERE da.content_object_id = sqlc.arg(object_key)::text
          AND da.deleted_at IS NULL
    ) +
    (
        SELECT COUNT(*)
        FROM public.document_latest_projections dlp
        WHERE dlp.content_object_id = sqlc.arg(object_key)::text
    ) +
    (
        SELECT COUNT(*)
        FROM public.voice_media_epochs vme
        WHERE vme.playlist_object_key = sqlc.arg(object_key)::text
    ) +
    (
        SELECT COUNT(*)
        FROM public.skill_manifests sm,
             jsonb_array_elements(sm.files) AS f
        WHERE f->>'object_key' = sqlc.arg(object_key)::text
    )
)::bigint AS external_ref_count;

-- name: InsertMeetingCaptureSegment :one
INSERT INTO public.meeting_capture_segments (
    id,
    tenant_id,
    owner_actor_id,
    meeting_capture_session_id,
    continuation_capture_session_id,
    segment_index,
    status,
    timeline_offset_ms,
    duration_ms,
    audio_object_key,
    audio_document_id,
    audio_document_version_id,
    audio_filename,
    audio_media_type,
    audio_size_bytes,
    audio_sha256,
    transcript_segments,
    started_at,
    ended_at
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(meeting_capture_session_id)::text,
    sqlc.narg(continuation_capture_session_id)::text,
    sqlc.arg(segment_index)::integer,
    sqlc.arg(status)::text,
    sqlc.arg(timeline_offset_ms)::bigint,
    sqlc.arg(duration_ms)::bigint,
    sqlc.narg(audio_object_key)::text,
    sqlc.narg(audio_document_id)::text,
    sqlc.narg(audio_document_version_id)::text,
    sqlc.narg(audio_filename)::text,
    sqlc.narg(audio_media_type)::text,
    sqlc.narg(audio_size_bytes)::bigint,
    sqlc.narg(audio_sha256)::text,
    sqlc.arg(transcript_segments)::jsonb,
    clock_timestamp(),
    sqlc.narg(ended_at)::timestamptz
)
RETURNING *;

-- name: CompleteMeetingCaptureSegment :one
-- Writes the exact server-validated effective continuation source columns on
-- completion rather than silently preserving unvalidated prior columns via COALESCE.
UPDATE public.meeting_capture_segments
SET status = 'finalized',
    continuation_capture_session_id = sqlc.narg(continuation_capture_session_id)::text,
    duration_ms = sqlc.arg(duration_ms)::bigint,
    audio_object_key = sqlc.narg(audio_object_key)::text,
    audio_document_id = sqlc.narg(audio_document_id)::text,
    audio_document_version_id = sqlc.narg(audio_document_version_id)::text,
    audio_filename = sqlc.narg(audio_filename)::text,
    audio_media_type = sqlc.narg(audio_media_type)::text,
    audio_size_bytes = sqlc.narg(audio_size_bytes)::bigint,
    audio_sha256 = sqlc.narg(audio_sha256)::text,
    transcript_segments = sqlc.arg(transcript_segments)::jsonb,
    ended_at = clock_timestamp(),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text
  AND status IN ('recording', 'finalizing')
RETURNING *;

-- name: FreezeCaptureBaseTimelineDuration :exec
-- Freezes the original recording segment 0 duration immutably before any
-- continuation segment extends transcript_end_offset_ms.
UPDATE public.capture_sessions
SET base_timeline_duration_ms = COALESCE(base_timeline_duration_ms, sqlc.arg(base_duration_ms)::bigint)
WHERE id = sqlc.arg(capture_session_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: AdvanceCaptureTranscriptEndOffset :exec
UPDATE public.capture_sessions
SET transcript_start_offset_ms = COALESCE(transcript_start_offset_ms, requested_transcript_start_offset_ms, 0),
    transcript_end_offset_ms = GREATEST(
        COALESCE(transcript_end_offset_ms, COALESCE(transcript_start_offset_ms, requested_transcript_start_offset_ms, 0)),
        sqlc.arg(min_end_offset_ms)::bigint
    ),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(capture_session_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: GetVoiceSessionMaxMediaEpoch :one
SELECT COALESCE(MAX(media_epoch), 0)::integer
FROM public.voice_transcript_segments
WHERE voice_session_id = sqlc.arg(voice_session_id)::text;

-- name: InsertMergedVoiceTranscriptSegment :one
INSERT INTO public.voice_transcript_segments (
    id,
    event_id,
    voice_session_id,
    capture_session_id,
    capture_segment_id,
    media_epoch,
    lane,
    start_offset_ms,
    end_offset_ms,
    text,
    normalized_text,
    kind,
    speaker_id,
    seq
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(event_id)::text,
    sqlc.arg(voice_session_id)::text,
    sqlc.arg(capture_session_id)::text,
    sqlc.arg(capture_segment_id)::text,
    sqlc.arg(media_epoch)::integer,
    'live',
    sqlc.arg(start_offset_ms)::bigint,
    sqlc.arg(end_offset_ms)::bigint,
    sqlc.arg(text)::text,
    sqlc.arg(normalized_text)::text,
    'speech',
    sqlc.narg(speaker_id)::text,
    nextval('public.voice_transcript_segment_seq')
)
RETURNING *;

-- name: ListCaptureMediaOutputsForMeeting :many
SELECT *
FROM public.capture_media_outputs
WHERE capture_session_id = sqlc.arg(capture_session_id)::text
ORDER BY CASE WHEN purpose = 'final' THEN 0 ELSE 1 END, created_at DESC;

-- name: GetVerifiedAudioDocumentVersion :one
-- Reads a single active capture-bound audio/* document version inside tenant_id,
-- explicitly rejecting non-audio media types and invalid object key prefixes.
SELECT
    dv.id,
    dv.document_id,
    dv.content_object_id,
    dv.filename,
    dv.media_type,
    dv.size_bytes,
    dv.sha256
FROM public.document_versions dv
JOIN public.documents doc
  ON doc.id = dv.document_id
 AND doc.tenant_id = dv.tenant_id
 AND doc.status = 'active'
WHERE dv.id = sqlc.arg(document_version_id)::text
  AND dv.tenant_id = sqlc.arg(tenant_id)::text
  AND dv.media_type LIKE 'audio/%'
  AND dv.content_object_id ~ '^object_[a-f0-9]{32}$';

-- name: ListAudioRetentionCandidates :many
-- Selects strictly DUE, eligible finalized captures that hold at least one
-- verified creator-owned raw audio target (or partial deletion progress awaiting
-- reconciliation) BEFORE LIMIT so non-audio Markdown rows or retrying-with-backoff
-- rows can never starve newer due audio deletions.
WITH enriched AS (
    SELECT
        capture.id,
        capture.tenant_id,
        capture.created_by_actor_id,
        creator.account_id AS creator_account_id,
        capture.status,
        capture.document_id,
        capture.document_version_id,
        capture.source_audio_document_id,
        capture.source_audio_document_version_id,
        capture.transcript_document_id,
        capture.transcript_document_version_id,
        capture.transcript_recovery_status,
        capture.transcript_recovered_at,
        capture.quick_notes_state,
        capture.audio_deletion_attempts,
        capture.audio_deletion_failed_at,
        capture.audio_deletion_next_retry_at,
        capture.audio_deleted_object_keys,
        capture.created_at,
        capture.updated_at,
        vs.audio_retention_policy,
        GREATEST(
            capture.created_at,
            COALESCE(capture.transcript_recovered_at, capture.created_at),
            COALESCE(
                (
                    SELECT MAX(mo.created_at)
                    FROM public.capture_media_outputs mo
                    WHERE mo.capture_session_id = capture.id
                ),
                capture.created_at
            ),
            COALESCE(
                (
                    SELECT MAX(COALESCE(seg.ended_at, seg.updated_at))
                    FROM public.meeting_capture_segments seg
                    WHERE seg.meeting_capture_session_id = capture.id
                      AND seg.status = 'finalized'
                ),
                capture.created_at
            )
        )::timestamptz AS audio_completed_at
    FROM public.capture_sessions capture
    JOIN public.actors creator
      ON creator.id = capture.created_by_actor_id
     AND creator.tenant_id = capture.tenant_id
     AND creator.account_id IS NOT NULL
    JOIN public.voice_settings vs
      ON vs.account_id = creator.account_id
     AND vs.tenant_id = capture.tenant_id
    WHERE capture.status = 'finalized'
      AND capture.audio_deleted_at IS NULL
      AND vs.audio_retention_policy <> 'forever'
      AND (
          capture.audio_deletion_next_retry_at IS NULL
          OR capture.audio_deletion_next_retry_at <= sqlc.arg(now)::timestamptz
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.meeting_capture_segments active_seg
          WHERE (
              active_seg.meeting_capture_session_id = capture.id
              OR active_seg.continuation_capture_session_id = capture.id
          )
            AND active_seg.status IN ('recording', 'finalizing')
            AND active_seg.owner_actor_id = capture.created_by_actor_id
            AND active_seg.updated_at > sqlc.arg(stale_before)::timestamptz
      )
      AND (
          jsonb_array_length(COALESCE(capture.audio_deleted_object_keys, '[]'::jsonb)) > 0
          OR EXISTS (
              SELECT 1
              FROM public.capture_media_outputs mo
              WHERE mo.capture_session_id = capture.id
                AND mo.media_type LIKE 'audio/%'
                AND mo.object_key ~ '^object_[a-f0-9]{32}$'
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.document_versions tdv
                    WHERE tdv.tenant_id = capture.tenant_id
                      AND tdv.id = capture.transcript_document_version_id
                      AND tdv.content_object_id = mo.object_key
                )
          )
          OR EXISTS (
              SELECT 1
              FROM public.document_versions dv
              JOIN public.documents doc
                ON doc.id = dv.document_id
               AND doc.tenant_id = dv.tenant_id
               AND doc.status = 'active'
              WHERE dv.tenant_id = capture.tenant_id
                AND dv.id IN (capture.document_version_id, capture.source_audio_document_version_id)
                AND dv.media_type LIKE 'audio/%'
                AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
                AND (capture.transcript_document_version_id IS NULL OR dv.id <> capture.transcript_document_version_id)
                AND (capture.transcript_document_id IS NULL OR dv.document_id <> capture.transcript_document_id)
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.document_versions tdv
                    WHERE tdv.tenant_id = capture.tenant_id
                      AND tdv.id = capture.transcript_document_version_id
                      AND tdv.content_object_id = dv.content_object_id
                )
          )
          OR EXISTS (
              SELECT 1
              FROM public.meeting_capture_segments seg
              JOIN public.document_versions dv
                ON dv.tenant_id = capture.tenant_id
               AND dv.id = seg.audio_document_version_id
              JOIN public.documents doc
                ON doc.id = dv.document_id
               AND doc.tenant_id = dv.tenant_id
               AND doc.status = 'active'
              WHERE seg.meeting_capture_session_id = capture.id
                AND seg.tenant_id = capture.tenant_id
                AND seg.audio_deleted_at IS NULL
                AND seg.continuation_capture_session_id IS NULL
                AND doc.owner_actor_id = capture.created_by_actor_id
                AND dv.media_type LIKE 'audio/%'
                AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
                AND (capture.transcript_document_version_id IS NULL OR dv.id <> capture.transcript_document_version_id)
                AND (capture.transcript_document_id IS NULL OR dv.document_id <> capture.transcript_document_id)
                AND NOT EXISTS (
                    SELECT 1
                    FROM public.document_versions tdv
                    WHERE tdv.tenant_id = capture.tenant_id
                      AND tdv.id = capture.transcript_document_version_id
                      AND tdv.content_object_id = dv.content_object_id
                )
          )
      )
)
SELECT *
FROM enriched e
WHERE (
    (
        e.audio_retention_policy = 'dont_save'
        AND e.transcript_document_id IS NOT NULL
        AND e.transcript_document_version_id IS NOT NULL
        AND (
            e.transcript_recovery_status IS NULL
            OR (e.transcript_recovery_status = 'succeeded' AND e.transcript_recovered_at IS NOT NULL)
        )
        AND NOT EXISTS (
            SELECT 1
            FROM public.meeting_capture_segments bad_seg
            WHERE bad_seg.meeting_capture_session_id = e.id
              AND bad_seg.owner_actor_id = e.created_by_actor_id
              AND (
                  bad_seg.status = 'failed'
                  OR (
                      bad_seg.status IN ('recording', 'finalizing')
                      AND bad_seg.updated_at > sqlc.arg(stale_before)::timestamptz
                  )
              )
        )
    )
    OR (
        e.audio_retention_policy IN ('1d', '3d', '7d', '30d')
        AND (
            e.transcript_recovery_status IS NULL
            OR e.transcript_recovery_status IN ('succeeded', 'failed')
        )
        AND e.audio_completed_at + (
            CASE e.audio_retention_policy
                WHEN '1d' THEN interval '1 day'
                WHEN '3d' THEN interval '3 days'
                WHEN '7d' THEN interval '7 days'
                WHEN '30d' THEN interval '30 days'
            END
        ) <= sqlc.arg(now)::timestamptz
    )
)
ORDER BY
    (e.audio_deletion_failed_at IS NOT NULL) ASC,
    COALESCE(e.audio_deletion_failed_at, 'epoch'::timestamptz) ASC,
    e.audio_completed_at ASC,
    e.id ASC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: GetAudioRetentionTargetForUpdate :one
-- Locks the capture row and re-reads its current creator audio_retention_policy
-- and completion state inside the sweep transaction to serialize cleanly with
-- policy switches (forever) and Resume Listening continuations.
SELECT
    capture.id,
    capture.tenant_id,
    capture.created_by_actor_id,
    creator.account_id AS creator_account_id,
    capture.status,
    capture.audio_deleted_at,
    capture.document_id,
    capture.document_version_id,
    capture.source_audio_document_id,
    capture.source_audio_document_version_id,
    capture.transcript_document_id,
    capture.transcript_document_version_id,
    capture.transcript_recovery_status,
    capture.transcript_recovered_at,
    capture.audio_deletion_attempts,
    capture.audio_deleted_object_keys,
    capture.created_at,
    capture.updated_at,
    COALESCE(vs.audio_retention_policy, 'forever')::text AS audio_retention_policy,
    EXISTS (
        SELECT 1
        FROM public.meeting_capture_segments ref_seg
        WHERE ref_seg.continuation_capture_session_id = capture.id
          AND ref_seg.status IN ('recording', 'finalizing')
          AND ref_seg.owner_actor_id = capture.created_by_actor_id
          AND ref_seg.updated_at > sqlc.arg(stale_before)::timestamptz
    )::boolean AS has_active_referencing_segment,
    GREATEST(
        capture.created_at,
        COALESCE(capture.transcript_recovered_at, capture.created_at),
        COALESCE(
            (
                SELECT MAX(mo.created_at)
                FROM public.capture_media_outputs mo
                WHERE mo.capture_session_id = capture.id
            ),
            capture.created_at
        ),
        COALESCE(
            (
                SELECT MAX(COALESCE(seg.ended_at, seg.updated_at))
                FROM public.meeting_capture_segments seg
                WHERE seg.meeting_capture_session_id = capture.id
                  AND seg.status = 'finalized'
            ),
            capture.created_at
        )
    )::timestamptz AS audio_completed_at
FROM public.capture_sessions capture
JOIN public.actors creator
  ON creator.id = capture.created_by_actor_id
 AND creator.tenant_id = capture.tenant_id
LEFT JOIN public.voice_settings vs
  ON vs.account_id = creator.account_id
 AND vs.tenant_id = capture.tenant_id
WHERE capture.id = sqlc.arg(capture_session_id)::text
FOR UPDATE OF capture;

-- name: ListVerifiedCaptureAudioDeletionTargets :many
-- Derives immutable raw-audio object keys STRICTLY owned by capture_session_id
-- (its own capture_media_outputs, its own active audio/* document_versions, and
-- non-capture continuation segments whose active audio/* document is owned by
-- the main capture's creator). Independent continuation source captures and
-- other creators' room-shared audio documents retain their own retention lifecycle
-- and are NEVER included in another capture's deletion set.
WITH verified_targets AS (
    SELECT
        mo.object_key::text AS object_key,
        ''::text AS segment_id
    FROM public.capture_sessions c
    JOIN public.capture_media_outputs mo
      ON mo.capture_session_id = c.id
    WHERE c.id = sqlc.arg(capture_session_id)::text
      AND mo.media_type LIKE 'audio/%'
      AND mo.object_key ~ '^object_[a-f0-9]{32}$'
    UNION
    SELECT
        dv.content_object_id::text AS object_key,
        ''::text AS segment_id
    FROM public.capture_sessions c
    JOIN public.document_versions dv
      ON dv.tenant_id = c.tenant_id
     AND dv.id IN (c.document_version_id, c.source_audio_document_version_id)
    JOIN public.documents doc
      ON doc.id = dv.document_id
     AND doc.tenant_id = dv.tenant_id
     AND doc.status = 'active'
    WHERE c.id = sqlc.arg(capture_session_id)::text
      AND dv.media_type LIKE 'audio/%'
      AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
      AND (c.transcript_document_version_id IS NULL OR dv.id <> c.transcript_document_version_id)
      AND (c.transcript_document_id IS NULL OR dv.document_id <> c.transcript_document_id)
    UNION
    SELECT
        dv.content_object_id::text AS object_key,
        seg.id::text AS segment_id
    FROM public.capture_sessions c
    JOIN public.meeting_capture_segments seg
      ON seg.meeting_capture_session_id = c.id
     AND seg.tenant_id = c.tenant_id
    JOIN public.document_versions dv
      ON dv.tenant_id = c.tenant_id
     AND dv.id = seg.audio_document_version_id
    JOIN public.documents doc
      ON doc.id = dv.document_id
     AND doc.tenant_id = dv.tenant_id
     AND doc.status = 'active'
    WHERE c.id = sqlc.arg(capture_session_id)::text
      AND seg.audio_deleted_at IS NULL
      AND seg.continuation_capture_session_id IS NULL
      AND doc.owner_actor_id = c.created_by_actor_id
      AND dv.media_type LIKE 'audio/%'
      AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
      AND (c.transcript_document_version_id IS NULL OR dv.id <> c.transcript_document_version_id)
      AND (c.transcript_document_id IS NULL OR dv.document_id <> c.transcript_document_id)
),
transcript_keys AS (
    SELECT dv.content_object_id AS object_key
    FROM public.capture_sessions c
    JOIN public.document_versions dv
      ON dv.tenant_id = c.tenant_id
     AND dv.id = c.transcript_document_version_id
    WHERE c.id = sqlc.arg(capture_session_id)::text
)
SELECT
    vt.object_key::text,
    vt.segment_id::text
FROM verified_targets vt
WHERE vt.object_key NOT IN (SELECT tk.object_key FROM transcript_keys tk)
ORDER BY vt.segment_id ASC, vt.object_key ASC;

-- name: MarkCaptureAudioDeleted :exec
-- Marks raw audio deleted ONLY after every owned backing audio object has been
-- removed. Preserves memo_markdown, quick_notes, transcript documents, and
-- transcript segments untouched.
UPDATE public.capture_sessions
SET audio_deleted_at = sqlc.arg(deleted_at)::timestamptz,
    audio_deleted_object_keys = sqlc.arg(deleted_object_keys)::jsonb,
    audio_deletion_last_error = NULL,
    audio_deletion_failed_at = NULL,
    audio_deletion_next_retry_at = NULL
WHERE id = sqlc.arg(capture_session_id)::text
  AND audio_deleted_at IS NULL;

-- name: MarkMeetingCaptureSegmentsAudioDeletedByIDs :exec
-- Marks ONLY the exact snapshot of deleted segment IDs as audio_deleted_at so
-- a concurrently appended continuation segment can never be falsely marked deleted.
UPDATE public.meeting_capture_segments
SET audio_deleted_at = sqlc.arg(deleted_at)::timestamptz,
    updated_at = clock_timestamp()
WHERE meeting_capture_session_id = sqlc.arg(capture_session_id)::text
  AND id = ANY(sqlc.arg(segment_ids)::text[])
  AND audio_deleted_at IS NULL;

-- name: MarkLinkedContinuationSegmentsAudioDeleted :exec
-- Syncs finalized continuation segment links pointing at an independent
-- continuation capture once that capture's own retention sweep deletes its audio.
-- Locks target rows in deterministic id order and preserves updated_at so
-- external retention propagation never deadlocks or invalidates another
-- capture's segment mutation snapshot.
WITH locked_links AS (
    SELECT id
    FROM public.meeting_capture_segments
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND continuation_capture_session_id = sqlc.arg(continuation_capture_session_id)::text
      AND status NOT IN ('recording', 'finalizing')
      AND audio_deleted_at IS NULL
    ORDER BY id ASC
    FOR UPDATE
)
UPDATE public.meeting_capture_segments seg
SET audio_deleted_at = sqlc.arg(deleted_at)::timestamptz
FROM locked_links
WHERE seg.id = locked_links.id;

-- name: RecordCaptureAudioDeletionFailure :exec
-- Persists an honest failure state, backoff retry timestamp, and partial
-- deleted_object_keys progress without setting audio_deleted_at and without
-- resetting updated_at.
UPDATE public.capture_sessions
SET audio_deletion_last_error = sqlc.arg(last_error)::text,
    audio_deletion_failed_at = sqlc.arg(failed_at)::timestamptz,
    audio_deletion_next_retry_at = sqlc.arg(next_retry_at)::timestamptz,
    audio_deletion_attempts = audio_deletion_attempts + 1,
    audio_deleted_object_keys = sqlc.arg(deleted_object_keys)::jsonb
WHERE id = sqlc.arg(capture_session_id)::text
  AND audio_deleted_at IS NULL;

-- name: GetActorAudioRetentionPolicy :one
SELECT COALESCE(vs.audio_retention_policy, 'forever')::text AS audio_retention_policy
FROM public.actors a
LEFT JOIN public.voice_settings vs
  ON vs.account_id = a.account_id
 AND vs.tenant_id = a.tenant_id
WHERE a.tenant_id = sqlc.arg(tenant_id)::text
  AND a.id = sqlc.arg(owner_actor_id)::text;

-- name: RecordCaptureRetranscribed :one
UPDATE public.capture_sessions
SET retranscribe_count = retranscribe_count + 1,
    last_retranscribed_at = clock_timestamp(),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(capture_session_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND audio_deleted_at IS NULL
RETURNING retranscribe_count, last_retranscribed_at;
