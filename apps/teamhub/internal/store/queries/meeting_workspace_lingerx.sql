-- name: AuthorizeMeetingWorkspaceCapture :one
-- Authorizes an active Human actor in tenant_id to access a non-hidden capture
-- session in an active root Room or depth-1 Thread when they own the personal
-- Room as creator or hold active non-departed membership above any rejoin floor.
SELECT
    capture.id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    capture.created_by_actor_id,
    capture.status,
    capture.transcript_start_offset_ms,
    capture.transcript_end_offset_ms,
    capture.requested_transcript_start_offset_ms,
    capture.quick_notes_state,
    capture.quick_notes,
    capture.quick_notes_memo_fused,
    capture.calendar_series_id,
    capture.calendar_series_version,
    capture.calendar_series_updated_at,
    capture.hidden_at,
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
-- Reads the immutable raw ASR segments for a capture session without mutating
-- voice_transcript_segments.
SELECT segment.*
FROM public.voice_transcript_segments segment
JOIN public.capture_sessions session
  ON session.id = segment.capture_session_id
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
WITH targets AS (
    SELECT tenant_id, owner_actor_id, capture_session_id
    FROM public.meeting_summary_configs
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND owner_actor_id = sqlc.arg(owner_actor_id)::text
      AND template_id = sqlc.arg(template_id)::text
    ORDER BY capture_session_id ASC
    FOR UPDATE
)
UPDATE public.meeting_summary_configs cfg
SET template_id = NULL
FROM targets
WHERE cfg.tenant_id = targets.tenant_id
  AND cfg.owner_actor_id = targets.owner_actor_id
  AND cfg.capture_session_id = targets.capture_session_id;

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

-- name: LockMeetingSummaryConfig :exec
SELECT pg_advisory_xact_lock(
    hashtextextended(
        'meeting_summary_config:' || sqlc.arg(tenant_id)::text || ':' || sqlc.arg(owner_actor_id)::text || ':' || sqlc.arg(capture_session_id)::text,
        0
    )
);

-- name: LockMeetingSummaryTemplateForShare :exec
SELECT 1
FROM public.meeting_summary_templates
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND id = sqlc.arg(template_id)::text
FOR SHARE;

-- name: ConfirmWebMeetingSummaryConfig :one
WITH resolved AS (
    SELECT
        CASE
            WHEN sqlc.narg(template_id)::text IS NULL THEN NULL::text
            WHEN sqlc.arg(template_is_builtin)::boolean THEN sqlc.narg(template_id)::text
            WHEN EXISTS (
                SELECT 1
                FROM public.meeting_summary_templates tpl
                WHERE tpl.tenant_id = sqlc.arg(tenant_id)::text
                  AND tpl.owner_actor_id = sqlc.arg(owner_actor_id)::text
                  AND tpl.id = sqlc.narg(template_id)::text
            ) THEN sqlc.narg(template_id)::text
            ELSE NULL::text
        END AS template_id,
        COALESCE(sqlc.narg(accepted_at)::timestamptz, clock_timestamp()) AS insert_at
)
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
)
SELECT
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(capture_session_id)::text,
    resolved.template_id,
    sqlc.narg(length_mode)::text,
    sqlc.narg(calendar_series_id)::text,
    resolved.insert_at,
    sqlc.arg(last_summary_memo_fused)::boolean,
    resolved.insert_at
FROM resolved
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO UPDATE
SET template_id = CASE
        WHEN sqlc.narg(accepted_at)::timestamptz IS NULL
          OR sqlc.narg(accepted_at)::timestamptz > public.meeting_summary_configs.updated_at
        THEN EXCLUDED.template_id
        ELSE public.meeting_summary_configs.template_id
    END,
    length_mode = CASE
        WHEN sqlc.narg(accepted_at)::timestamptz IS NULL
          OR sqlc.narg(accepted_at)::timestamptz > public.meeting_summary_configs.updated_at
        THEN EXCLUDED.length_mode
        ELSE public.meeting_summary_configs.length_mode
    END,
    calendar_series_id = CASE
        WHEN sqlc.narg(accepted_at)::timestamptz IS NULL
          OR sqlc.narg(accepted_at)::timestamptz > public.meeting_summary_configs.updated_at
        THEN EXCLUDED.calendar_series_id
        ELSE public.meeting_summary_configs.calendar_series_id
    END,
    manual_requested_at = GREATEST(
        COALESCE(public.meeting_summary_configs.manual_requested_at, '-infinity'::timestamptz),
        COALESCE(
            sqlc.narg(accepted_at)::timestamptz,
            GREATEST(clock_timestamp(), public.meeting_summary_configs.updated_at + interval '1 microsecond')
        )
    ),
    last_summary_memo_fused = public.meeting_summary_configs.last_summary_memo_fused OR EXCLUDED.last_summary_memo_fused,
    updated_at = CASE
        WHEN sqlc.narg(accepted_at)::timestamptz IS NULL
        THEN GREATEST(clock_timestamp(), public.meeting_summary_configs.updated_at + interval '1 microsecond')
        WHEN sqlc.narg(accepted_at)::timestamptz > public.meeting_summary_configs.updated_at
        THEN sqlc.narg(accepted_at)::timestamptz
        ELSE public.meeting_summary_configs.updated_at
    END
RETURNING *;

-- name: ConfirmAgentMeetingSummaryConfig :one
INSERT INTO public.meeting_summary_configs (
    tenant_id,
    owner_actor_id,
    capture_session_id,
    manual_requested_at,
    last_summary_memo_fused,
    updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(capture_session_id)::text,
    COALESCE(sqlc.narg(accepted_at)::timestamptz, clock_timestamp()),
    sqlc.arg(last_summary_memo_fused)::boolean,
    'epoch'::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO UPDATE
SET manual_requested_at = GREATEST(
        COALESCE(public.meeting_summary_configs.manual_requested_at, '-infinity'::timestamptz),
        COALESCE(sqlc.narg(accepted_at)::timestamptz, clock_timestamp())
    ),
    last_summary_memo_fused = public.meeting_summary_configs.last_summary_memo_fused OR EXCLUDED.last_summary_memo_fused
RETURNING *;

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
    'epoch'::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO UPDATE
SET last_summary_memo_fused = public.meeting_summary_configs.last_summary_memo_fused OR EXCLUDED.last_summary_memo_fused;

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
-- Strictly scoped to a finalized, non-hidden capture in tenant_id inside an
-- active root Room or depth-1 Thread where an active Human caller owns the
-- personal Room as creator or holds active non-departed membership above any
-- rejoin floor.
UPDATE public.capture_sessions capture
SET quick_notes_state = 'pending',
    quick_notes = NULL,
    quick_notes_memo_fused = false,
    updated_at = clock_timestamp()
FROM public.rooms room
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
WHERE capture.id = sqlc.arg(id)::text
  AND capture.tenant_id = sqlc.arg(tenant_id)::text
  AND room.id = capture.room_id
  AND room.tenant_id = capture.tenant_id
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND capture.status = 'finalized'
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
RETURNING capture.status;
