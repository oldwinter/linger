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
-- Acquires the canonical capture_sessions row lock BEFORE LockMeetingSummaryConfig
-- so SetMeetingSeries and ConfirmWebSummaryConfig share one acyclic lock order.
SELECT id, calendar_series_id, calendar_series_version, calendar_series_updated_at
FROM public.capture_sessions
WHERE id = sqlc.arg(capture_session_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
FOR UPDATE;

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
    capture.quick_notes_state,
    capture.quick_notes,
    capture.quick_notes_memo_fused,
    capture.document_id,
    capture.source_audio_document_id,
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
    capture.quick_notes_state,
    capture.quick_notes,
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
ORDER BY capture.created_at DESC, capture.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListOwnerOpenTrackingItemsForMeetings :many
-- Reads open personal action items (todos/questions) strictly scoped to the
-- requesting Human owner inside tenant_id.
SELECT id, kind, content, due_at, due_text, source_ref, created_at
FROM memory_index.tracking_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND status = 'open'
  AND kind IN ('todo', 'question')
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListSeriesSpeakerBindingsForOwner :many
-- Reads the calling owner's own speaker bindings across prior captures in a series.
SELECT DISTINCT speaker_id, display_name, wiki_contact_id, contact_document_id, is_self
FROM public.meeting_speaker_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = ANY(sqlc.arg(capture_session_ids)::text[])
ORDER BY is_self DESC, display_name ASC, speaker_id ASC;

-- name: ListOwnerPersonalWikiAttendeePages :many
-- Strictly read-only lookup of the authenticated Human's own Personal Wiki
-- contact/client entity pages inside tenant_id for pre-meeting attendee context.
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
  AND page.page_key ~* '^/?(contacts|clients)/'
ORDER BY page.page_key COLLATE "C"
LIMIT sqlc.arg(limit_rows)::integer;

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

-- name: GetMeetingCaptureSegment :one
SELECT *
FROM public.meeting_capture_segments
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND meeting_capture_session_id = sqlc.arg(meeting_capture_session_id)::text;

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

-- name: ResolveAuthorizedContinuationCaptureAudio :one
-- Resolves immutable server-owned audio metadata exclusively from an authorized,
-- finalized continuation capture_sessions row in the same tenant and room.
-- Refuses audio that is already deleted or referenced by another capture/document.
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
                                    WHERE cap_ev.room_id = cont.room_id
                                      AND cap_ev.tenant_id = cont.tenant_id
                                      AND cap_ev.event_type = 'capture.session.changed'
                                      AND cap_ev.payload ->> 'status' = 'starting'
                                      AND cap_ev.resource_id = cont.id
                                    ORDER BY cap_ev.room_seq ASC
                                    LIMIT 1
                                ),
                                cont.created_at >= membership.joined_at
                            )
                        ELSE
                            cont.created_at >= membership.joined_at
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
      doc.owner_actor_id = sqlc.arg(owner_actor_id)::text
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
                    OR dv.created_at >= membership.joined_at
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
-- its bound continuation captures (across document_versions, capture_media_outputs,
-- meeting_capture_segments, document_assets, and document_latest_projections).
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
UPDATE public.meeting_capture_segments
SET status = 'finalized',
    continuation_capture_session_id = COALESCE(sqlc.narg(continuation_capture_session_id)::text, continuation_capture_session_id),
    duration_ms = sqlc.arg(duration_ms)::bigint,
    audio_object_key = COALESCE(sqlc.narg(audio_object_key)::text, audio_object_key),
    audio_document_id = COALESCE(sqlc.narg(audio_document_id)::text, audio_document_id),
    audio_document_version_id = COALESCE(sqlc.narg(audio_document_version_id)::text, audio_document_version_id),
    audio_filename = COALESCE(sqlc.narg(audio_filename)::text, audio_filename),
    audio_media_type = COALESCE(sqlc.narg(audio_media_type)::text, audio_media_type),
    audio_size_bytes = COALESCE(sqlc.narg(audio_size_bytes)::bigint, audio_size_bytes),
    audio_sha256 = COALESCE(sqlc.narg(audio_sha256)::text, audio_sha256),
    transcript_segments = sqlc.arg(transcript_segments)::jsonb,
    ended_at = clock_timestamp(),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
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
-- Inserts one resumed-capture utterance with an explicit capture_segment_id
-- and a caller-allocated collision-free media_epoch (never silently dropping
-- rows via ON CONFLICT DO NOTHING and never shifting playback timestamps).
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
-- Reads a single capture-bound audio/* document version inside tenant_id,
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
WHERE dv.id = sqlc.arg(document_version_id)::text
  AND dv.tenant_id = sqlc.arg(tenant_id)::text
  AND dv.media_type LIKE 'audio/%'
  AND dv.content_object_id ~ '^object_[a-f0-9]{32}$';

-- name: ListAudioRetentionCandidates :many
-- Selects strictly DUE, eligible finalized captures directly inside SQL WHERE
-- BEFORE LIMIT so non-due or retrying-with-backoff oldest rows never starve
-- newer due deletions. Healthy never-failed rows sort strictly ahead of retries.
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
          WHERE active_seg.meeting_capture_session_id = capture.id
            AND active_seg.status IN ('recording', 'finalizing')
      )
      AND (
          capture.document_version_id IS NOT NULL
          OR capture.source_audio_document_version_id IS NOT NULL
          OR EXISTS (
              SELECT 1
              FROM public.capture_media_outputs mo
              WHERE mo.capture_session_id = capture.id
                AND mo.media_type LIKE 'audio/%'
                AND mo.object_key ~ '^object_[a-f0-9]{32}$'
          )
          OR EXISTS (
              SELECT 1
              FROM public.meeting_capture_segments seg
              WHERE seg.meeting_capture_session_id = capture.id
                AND seg.audio_deleted_at IS NULL
                AND (seg.continuation_capture_session_id IS NOT NULL OR seg.audio_document_version_id IS NOT NULL)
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
              AND bad_seg.status <> 'finalized'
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
-- Locks the capture row and re-reads its current owner audio_retention_policy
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
-- Derives immutable raw-audio object keys STRICTLY from server-owned capture
-- media outputs and audio/* document_versions bound to capture_session_id or
-- its verified continuation segments (never trusting unjoined metadata).
-- Excludes transcript_document_version_id and reports external shared refs.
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
    WHERE c.id = sqlc.arg(capture_session_id)::text
      AND dv.media_type LIKE 'audio/%'
      AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
      AND (c.transcript_document_version_id IS NULL OR dv.id <> c.transcript_document_version_id)
      AND (c.transcript_document_id IS NULL OR dv.document_id <> c.transcript_document_id)
    UNION
    SELECT
        mo.object_key::text AS object_key,
        seg.id::text AS segment_id
    FROM public.capture_sessions c
    JOIN public.meeting_capture_segments seg
      ON seg.meeting_capture_session_id = c.id
     AND seg.tenant_id = c.tenant_id
    JOIN public.capture_sessions cont
      ON cont.id = seg.continuation_capture_session_id
     AND cont.tenant_id = c.tenant_id
     AND cont.room_id = c.room_id
    JOIN public.capture_media_outputs mo
      ON mo.capture_session_id = cont.id
    WHERE c.id = sqlc.arg(capture_session_id)::text
      AND seg.audio_deleted_at IS NULL
      AND mo.media_type LIKE 'audio/%'
      AND mo.object_key ~ '^object_[a-f0-9]{32}$'
    UNION
    SELECT
        dv.content_object_id::text AS object_key,
        seg.id::text AS segment_id
    FROM public.capture_sessions c
    JOIN public.meeting_capture_segments seg
      ON seg.meeting_capture_session_id = c.id
     AND seg.tenant_id = c.tenant_id
    JOIN public.capture_sessions cont
      ON cont.id = seg.continuation_capture_session_id
     AND cont.tenant_id = c.tenant_id
     AND cont.room_id = c.room_id
    JOIN public.document_versions dv
      ON dv.tenant_id = cont.tenant_id
     AND dv.id IN (cont.document_version_id, cont.source_audio_document_version_id)
    WHERE c.id = sqlc.arg(capture_session_id)::text
      AND seg.audio_deleted_at IS NULL
      AND dv.media_type LIKE 'audio/%'
      AND dv.content_object_id ~ '^object_[a-f0-9]{32}$'
      AND (c.transcript_document_version_id IS NULL OR dv.id <> c.transcript_document_version_id)
      AND (cont.transcript_document_version_id IS NULL OR dv.id <> cont.transcript_document_version_id)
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
    WHERE c.id = sqlc.arg(capture_session_id)::text
      AND seg.audio_deleted_at IS NULL
      AND dv.media_type LIKE 'audio/%'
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
-- Marks raw audio deleted ONLY after every backing audio object has been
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
