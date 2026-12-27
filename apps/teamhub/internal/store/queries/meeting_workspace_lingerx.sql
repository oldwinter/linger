-- name: AuthorizeMeetingWorkspaceCapture :one
-- Authorizes a Human actor in tenant_id to access a capture session when they
-- created it or actively belong to its Room.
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
WHERE capture.id = sqlc.arg(capture_session_id)::text
  AND capture.tenant_id = sqlc.arg(tenant_id)::text
  AND (
      capture.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR EXISTS (
          SELECT 1
          FROM public.room_members membership
          WHERE membership.tenant_id = capture.tenant_id
            AND membership.room_id = public.collaboration_membership_room_id(capture.room_id)
            AND membership.actor_id = sqlc.arg(owner_actor_id)::text
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed
                WHERE departed.room_id = capture.room_id
                  AND departed.actor_id = membership.actor_id
                  AND departed.participation_epoch_id = membership.membership_epoch_id
                  AND departed.left_at IS NOT NULL
            )
      )
  );

-- name: GetHumanActorDisplayName :one
SELECT display_name
FROM public.actors
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND id = sqlc.arg(actor_id)::text
  AND kind = 'human';

-- name: VerifyOwnerContactDocument :one
-- Confirms that contact_document_id exists in the same tenant, is active, and
-- is owned by the calling Human actor or bound to their Personal Wiki.
SELECT d.id
FROM public.documents d
WHERE d.id = sqlc.arg(document_id)::text
  AND d.tenant_id = sqlc.arg(tenant_id)::text
  AND d.status = 'active'
  AND (
      d.owner_actor_id = sqlc.arg(owner_actor_id)::text
      OR EXISTS (
          SELECT 1
          FROM public.personal_wikis w
          JOIN public.document_wiki_pages p
            ON p.wiki_id = w.id
           AND p.tenant_id = w.tenant_id
          WHERE w.tenant_id = d.tenant_id
            AND w.owner_actor_id = sqlc.arg(owner_actor_id)::text
            AND w.deleted_at IS NULL
            AND p.document_id = d.id
      )
  );

-- name: VerifyOwnerWikiContact :one
-- Confirms that wiki_contact_id exists as an active page inside the calling
-- Human actor's own Personal Wiki in tenant_id and returns its document_id.
SELECT p.document_id
FROM public.personal_wikis w
JOIN public.document_wiki_pages p
  ON p.wiki_id = w.id
 AND p.tenant_id = w.tenant_id
JOIN public.documents d
  ON d.id = p.document_id
 AND d.tenant_id = w.tenant_id
 AND d.status = 'active'
WHERE w.tenant_id = sqlc.arg(tenant_id)::text
  AND w.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND w.deleted_at IS NULL
  AND p.page_key = lower(sqlc.arg(page_key)::text);

-- name: GetMeetingMemo :one
SELECT *
FROM public.meeting_memos
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text;

-- name: InsertMeetingMemoInitial :one
INSERT INTO public.meeting_memos (
    tenant_id,
    owner_actor_id,
    capture_session_id,
    memo_markdown,
    version
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(capture_session_id)::text,
    sqlc.arg(memo_markdown)::text,
    1
)
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO NOTHING
RETURNING *;

-- name: UpdateMeetingMemoCAS :one
UPDATE public.meeting_memos
SET memo_markdown = sqlc.arg(memo_markdown)::text,
    version = version + 1,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text
  AND version = sqlc.arg(expected_version)::integer
RETURNING *;

-- name: ListMeetingOriginalTranscriptSegments :many
-- Reads the immutable raw ASR segments for a capture session along with each
-- utterance's explicit capture_segment_index (0 for the original recording
-- across all runtime restart media_epochs; 1..N strictly for resumed capture
-- segments linked via capture_segment_id).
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
  AND (
      session.transcript_end_offset_ms IS NULL
      OR segment.start_offset_ms < session.transcript_end_offset_ms
  )
ORDER BY segment.start_offset_ms, segment.end_offset_ms, segment.id;

-- name: GetMeetingTranscriptRevision :one
SELECT *
FROM public.meeting_transcript_revisions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text;

-- name: InsertMeetingTranscriptRevisionInitial :one
INSERT INTO public.meeting_transcript_revisions (
    tenant_id,
    owner_actor_id,
    capture_session_id,
    segments,
    has_edits,
    version
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(capture_session_id)::text,
    sqlc.arg(segments)::jsonb,
    sqlc.arg(has_edits)::boolean,
    1
)
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO NOTHING
RETURNING *;

-- name: UpdateMeetingTranscriptRevisionCAS :one
UPDATE public.meeting_transcript_revisions
SET segments = sqlc.arg(segments)::jsonb,
    has_edits = sqlc.arg(has_edits)::boolean,
    version = version + 1,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text
  AND version = sqlc.arg(expected_version)::integer
RETURNING *;

-- name: ListMeetingSpeakerBindings :many
SELECT *
FROM public.meeting_speaker_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text
ORDER BY speaker_id;

-- name: ClearMeetingSelfSpeaker :exec
UPDATE public.meeting_speaker_bindings
SET is_self = false,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text
  AND is_self = true
  AND speaker_id <> sqlc.arg(keep_speaker_id)::text;

-- name: UpsertMeetingSpeakerBinding :one
INSERT INTO public.meeting_speaker_bindings (
    tenant_id,
    owner_actor_id,
    capture_session_id,
    speaker_id,
    display_name,
    wiki_contact_id,
    contact_document_id,
    is_self,
    updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(capture_session_id)::text,
    sqlc.arg(speaker_id)::text,
    sqlc.arg(display_name)::text,
    sqlc.narg(wiki_contact_id)::text,
    sqlc.narg(contact_document_id)::text,
    sqlc.arg(is_self)::boolean,
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id, speaker_id) DO UPDATE
SET display_name = EXCLUDED.display_name,
    wiki_contact_id = EXCLUDED.wiki_contact_id,
    contact_document_id = EXCLUDED.contact_document_id,
    is_self = EXCLUDED.is_self,
    updated_at = clock_timestamp()
RETURNING *;

-- name: DeleteMeetingSpeakerBinding :one
DELETE FROM public.meeting_speaker_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text
  AND speaker_id = sqlc.arg(speaker_id)::text
RETURNING speaker_id;

-- name: GetMeetingWorkspacePreferences :one
SELECT *
FROM public.meeting_workspace_preferences
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: UpsertMeetingWorkspacePreferences :one
INSERT INTO public.meeting_workspace_preferences (
    tenant_id,
    owner_actor_id,
    auto_summarize_meetings,
    auto_prepare_meeting_briefs,
    default_template_id,
    default_length_mode,
    auto_format_instructions,
    auto_format_variables,
    favorite_template_ids,
    self_speaker_display_name,
    self_speaker_default_speaker_id,
    self_speaker_wiki_contact_id,
    updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(auto_summarize_meetings)::boolean,
    sqlc.arg(auto_prepare_meeting_briefs)::boolean,
    sqlc.arg(default_template_id)::text,
    sqlc.arg(default_length_mode)::text,
    sqlc.arg(auto_format_instructions)::text,
    sqlc.arg(auto_format_variables)::jsonb,
    sqlc.arg(favorite_template_ids)::jsonb,
    sqlc.narg(self_speaker_display_name)::text,
    sqlc.narg(self_speaker_default_speaker_id)::text,
    sqlc.narg(self_speaker_wiki_contact_id)::text,
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET auto_summarize_meetings = EXCLUDED.auto_summarize_meetings,
    auto_prepare_meeting_briefs = EXCLUDED.auto_prepare_meeting_briefs,
    default_template_id = EXCLUDED.default_template_id,
    default_length_mode = EXCLUDED.default_length_mode,
    auto_format_instructions = EXCLUDED.auto_format_instructions,
    auto_format_variables = EXCLUDED.auto_format_variables,
    favorite_template_ids = EXCLUDED.favorite_template_ids,
    self_speaker_display_name = EXCLUDED.self_speaker_display_name,
    self_speaker_default_speaker_id = EXCLUDED.self_speaker_default_speaker_id,
    self_speaker_wiki_contact_id = EXCLUDED.self_speaker_wiki_contact_id,
    updated_at = clock_timestamp()
RETURNING *;

-- name: ListMeetingSummaryTemplates :many
SELECT *
FROM public.meeting_summary_templates
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY is_favorite DESC, updated_at DESC, id;

-- name: GetMeetingSummaryTemplate :one
SELECT *
FROM public.meeting_summary_templates
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND id = sqlc.arg(id)::text;

-- name: CreateMeetingSummaryTemplate :one
INSERT INTO public.meeting_summary_templates (
    id,
    tenant_id,
    owner_actor_id,
    slug,
    name_en,
    name_zh_cn,
    description_en,
    description_zh_cn,
    sections,
    prompt_instructions,
    allowed_variables,
    default_length_mode,
    is_favorite
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(slug)::text,
    sqlc.arg(name_en)::text,
    sqlc.arg(name_zh_cn)::text,
    sqlc.arg(description_en)::text,
    sqlc.arg(description_zh_cn)::text,
    sqlc.arg(sections)::jsonb,
    sqlc.arg(prompt_instructions)::text,
    sqlc.arg(allowed_variables)::jsonb,
    sqlc.arg(default_length_mode)::text,
    sqlc.arg(is_favorite)::boolean
)
RETURNING *;

-- name: UpdateMeetingSummaryTemplate :one
UPDATE public.meeting_summary_templates
SET name_en = sqlc.arg(name_en)::text,
    name_zh_cn = sqlc.arg(name_zh_cn)::text,
    description_en = sqlc.arg(description_en)::text,
    description_zh_cn = sqlc.arg(description_zh_cn)::text,
    sections = sqlc.arg(sections)::jsonb,
    prompt_instructions = sqlc.arg(prompt_instructions)::text,
    allowed_variables = sqlc.arg(allowed_variables)::jsonb,
    default_length_mode = sqlc.arg(default_length_mode)::text,
    is_favorite = sqlc.arg(is_favorite)::boolean,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND id = sqlc.arg(id)::text
RETURNING *;

-- name: DeleteMeetingSummaryTemplate :one
DELETE FROM public.meeting_summary_templates
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND id = sqlc.arg(id)::text
RETURNING id;

-- name: ResetDeletedTemplateFromPreferences :exec
UPDATE public.meeting_workspace_preferences
SET default_template_id = CASE
        WHEN default_template_id = sqlc.arg(template_id)::text THEN 'auto'
        ELSE default_template_id
    END,
    favorite_template_ids = COALESCE(
        (
            SELECT jsonb_agg(elem)
            FROM jsonb_array_elements(favorite_template_ids) AS elem
            WHERE elem #>> '{}' <> sqlc.arg(template_id)::text
        ),
        '[]'::jsonb
    ),
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: DeleteSeriesDefaultsForTemplate :exec
DELETE FROM public.meeting_series_template_defaults
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND template_id = sqlc.arg(template_id)::text;

-- name: ResetSummaryConfigsForTemplate :exec
UPDATE public.meeting_summary_configs
SET template_id = NULL,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND template_id = sqlc.arg(template_id)::text;

-- name: ListMeetingSeriesTemplateDefaults :many
SELECT *
FROM public.meeting_series_template_defaults
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY calendar_series_id;

-- name: GetMeetingSeriesTemplateDefault :one
SELECT *
FROM public.meeting_series_template_defaults
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND calendar_series_id = sqlc.arg(calendar_series_id)::text;

-- name: UpsertMeetingSeriesTemplateDefault :one
INSERT INTO public.meeting_series_template_defaults (
    tenant_id,
    owner_actor_id,
    calendar_series_id,
    template_id,
    length_mode,
    default_folder_id,
    updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(calendar_series_id)::text,
    sqlc.arg(template_id)::text,
    sqlc.arg(length_mode)::text,
    sqlc.narg(default_folder_id)::text,
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id, calendar_series_id) DO UPDATE
SET template_id = EXCLUDED.template_id,
    length_mode = EXCLUDED.length_mode,
    default_folder_id = EXCLUDED.default_folder_id,
    updated_at = clock_timestamp()
RETURNING *;

-- name: DeleteMeetingSeriesTemplateDefault :one
DELETE FROM public.meeting_series_template_defaults
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND calendar_series_id = sqlc.arg(calendar_series_id)::text
RETURNING calendar_series_id;

-- name: GetMeetingSummaryConfig :one
SELECT *
FROM public.meeting_summary_configs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text;

-- name: UpsertMeetingSummaryConfig :one
INSERT INTO public.meeting_summary_configs (
    tenant_id,
    owner_actor_id,
    capture_session_id,
    template_id,
    length_mode,
    calendar_series_id,
    manual_requested_at,
    last_summary_memo_fused,
    updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(capture_session_id)::text,
    sqlc.narg(template_id)::text,
    sqlc.narg(length_mode)::text,
    sqlc.narg(calendar_series_id)::text,
    sqlc.narg(manual_requested_at)::timestamptz,
    sqlc.arg(last_summary_memo_fused)::boolean,
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO UPDATE
SET template_id = EXCLUDED.template_id,
    length_mode = EXCLUDED.length_mode,
    calendar_series_id = EXCLUDED.calendar_series_id,
    manual_requested_at = COALESCE(EXCLUDED.manual_requested_at, public.meeting_summary_configs.manual_requested_at),
    last_summary_memo_fused = public.meeting_summary_configs.last_summary_memo_fused OR EXCLUDED.last_summary_memo_fused,
    updated_at = clock_timestamp()
RETURNING *;

-- name: RestoreMeetingSummaryConfig :exec
UPDATE public.meeting_summary_configs
SET template_id = sqlc.narg(template_id)::text,
    length_mode = sqlc.narg(length_mode)::text,
    calendar_series_id = sqlc.narg(calendar_series_id)::text,
    manual_requested_at = sqlc.narg(manual_requested_at)::timestamptz,
    last_summary_memo_fused = public.meeting_summary_configs.last_summary_memo_fused OR sqlc.arg(last_summary_memo_fused)::boolean,
    updated_at = sqlc.arg(updated_at)::timestamptz
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text;

-- name: ClearUncommittedMeetingSummaryConfig :exec
UPDATE public.meeting_summary_configs
SET template_id = NULL,
    length_mode = NULL,
    calendar_series_id = NULL,
    manual_requested_at = NULL,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text
  AND last_summary_memo_fused = true;

-- name: DeleteUntaintedMeetingSummaryConfig :exec
DELETE FROM public.meeting_summary_configs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND capture_session_id = sqlc.arg(capture_session_id)::text
  AND last_summary_memo_fused = false;

-- name: MarkMeetingSummaryMemoFused :exec
INSERT INTO public.meeting_summary_configs (
    tenant_id,
    owner_actor_id,
    capture_session_id,
    last_summary_memo_fused,
    updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(capture_session_id)::text,
    sqlc.arg(last_summary_memo_fused)::boolean,
    clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO UPDATE
SET last_summary_memo_fused = public.meeting_summary_configs.last_summary_memo_fused OR EXCLUDED.last_summary_memo_fused,
    updated_at = clock_timestamp();

-- name: SettleCaptureQuickNotesWithMemoFlag :one
UPDATE public.capture_sessions
SET quick_notes_state = sqlc.arg(state),
    quick_notes = sqlc.narg(notes),
    quick_notes_memo_fused = sqlc.arg(memo_fused)::boolean,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND quick_notes_state = 'pending'
RETURNING status;

-- name: ForceMarkCaptureQuickNotesPending :one
-- Strictly scoped to a finalized, non-hidden capture in tenant_id that the
-- caller owns or actively belongs to.
UPDATE public.capture_sessions capture
SET quick_notes_state = 'pending',
    quick_notes = NULL,
    quick_notes_memo_fused = false,
    updated_at = clock_timestamp()
WHERE capture.id = sqlc.arg(id)::text
  AND capture.tenant_id = sqlc.arg(tenant_id)::text
  AND capture.status = 'finalized'
  AND capture.hidden_at IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = capture.tenant_id
        AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
        AND hidden.capture_session_id = capture.id
  )
  AND (
      capture.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR EXISTS (
          SELECT 1
          FROM public.room_members membership
          WHERE membership.tenant_id = capture.tenant_id
            AND membership.room_id = public.collaboration_membership_room_id(capture.room_id)
            AND membership.actor_id = sqlc.arg(owner_actor_id)::text
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed
                WHERE departed.room_id = capture.room_id
                  AND departed.actor_id = membership.actor_id
                  AND departed.participation_epoch_id = membership.membership_epoch_id
                  AND departed.left_at IS NOT NULL
            )
      )
  )
RETURNING capture.status;
