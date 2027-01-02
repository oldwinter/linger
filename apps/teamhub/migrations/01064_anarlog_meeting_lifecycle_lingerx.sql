-- +goose Up
-- Anarlog Wave 2 (Track B1 / AN6): meeting full-lifecycle closure.
-- Adds recurring meeting series linkage and default folder inheritance,
-- pre-meeting briefs and auto_prepare_meeting_briefs preference,
-- multi-segment Resume Listening capture continuation preserving immutable
-- prior audio segments, 6-tier audio retention policy defaulting strictly to
-- 'forever' with honest failure/retry/partial-deletion tracking, explicit
-- capture_segment_id transcript linkage, and re-transcription metadata.

ALTER TABLE public.voice_settings
    ADD COLUMN audio_retention_policy text NOT NULL DEFAULT 'forever',
    ADD CONSTRAINT voice_settings_audio_retention_policy_check
        CHECK (audio_retention_policy IN ('dont_save', '1d', '3d', '7d', '30d', 'forever'));

ALTER TABLE public.meeting_workspace_preferences
    ADD COLUMN auto_prepare_meeting_briefs boolean NOT NULL DEFAULT true;

ALTER TABLE public.meeting_series_template_defaults
    ADD COLUMN default_folder_id text NULL,
    ADD CONSTRAINT meeting_series_template_defaults_folder_check
        CHECK (default_folder_id IS NULL OR (length(btrim(default_folder_id)) > 0 AND length(default_folder_id) <= 64));

ALTER TABLE public.capture_sessions
    ADD COLUMN calendar_series_id text NULL,
    ADD COLUMN calendar_series_version bigint NOT NULL DEFAULT 0,
    ADD COLUMN calendar_series_updated_at timestamp with time zone NULL,
    ADD COLUMN base_timeline_duration_ms bigint NULL,
    ADD COLUMN audio_deleted_at timestamp with time zone NULL,
    ADD COLUMN audio_deletion_last_error text NULL,
    ADD COLUMN audio_deletion_failed_at timestamp with time zone NULL,
    ADD COLUMN audio_deletion_next_retry_at timestamp with time zone NULL,
    ADD COLUMN audio_deletion_attempts integer NOT NULL DEFAULT 0,
    ADD COLUMN audio_deleted_object_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN retranscribe_count integer NOT NULL DEFAULT 0,
    ADD COLUMN last_retranscribed_at timestamp with time zone NULL,
    ADD CONSTRAINT capture_sessions_calendar_series_id_check
        CHECK (calendar_series_id IS NULL OR (length(btrim(calendar_series_id)) > 0 AND length(calendar_series_id) <= 256)),
    ADD CONSTRAINT capture_sessions_calendar_series_version_check
        CHECK (calendar_series_version >= 0),
    ADD CONSTRAINT capture_sessions_base_timeline_duration_check
        CHECK (base_timeline_duration_ms IS NULL OR base_timeline_duration_ms >= 0),
    ADD CONSTRAINT capture_sessions_audio_deletion_attempts_check
        CHECK (audio_deletion_attempts >= 0),
    ADD CONSTRAINT capture_sessions_audio_deleted_object_keys_check
        CHECK (jsonb_typeof(audio_deleted_object_keys) = 'array'),
    ADD CONSTRAINT capture_sessions_audio_deleted_no_error_check
        CHECK (audio_deleted_at IS NULL OR (audio_deletion_last_error IS NULL AND audio_deletion_failed_at IS NULL AND audio_deletion_next_retry_at IS NULL)),
    ADD CONSTRAINT capture_sessions_retranscribe_count_check
        CHECK (retranscribe_count >= 0);

CREATE INDEX capture_sessions_tenant_series_created_idx
    ON public.capture_sessions USING btree (tenant_id, calendar_series_id, created_at DESC, id DESC)
    WHERE (calendar_series_id IS NOT NULL);

CREATE INDEX capture_sessions_audio_retention_pending_idx
    ON public.capture_sessions USING btree (tenant_id, created_by_actor_id, audio_deletion_next_retry_at, updated_at, id)
    WHERE (status = 'finalized'::text AND audio_deleted_at IS NULL);

CREATE TABLE public.meeting_pre_briefs (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    calendar_series_id text NOT NULL,
    target_meeting_id text NULL,
    scheduled_for timestamp with time zone NULL,
    headline text NOT NULL DEFAULT '',
    brief_markdown text NOT NULL,
    sections jsonb NOT NULL DEFAULT '[]'::jsonb,
    suggested_agenda jsonb NOT NULL DEFAULT '[]'::jsonb,
    open_action_items jsonb NOT NULL DEFAULT '[]'::jsonb,
    attendee_context jsonb NOT NULL DEFAULT '[]'::jsonb,
    source_capture_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    generation_mode text NOT NULL DEFAULT 'deterministic',
    model_name text NOT NULL DEFAULT '',
    trigger_kind text NOT NULL DEFAULT 'on_demand',
    skipped boolean NOT NULL DEFAULT false,
    skip_reason text NOT NULL DEFAULT '',
    request_hash text NOT NULL DEFAULT '',
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT meeting_pre_briefs_series_check
        CHECK (length(btrim(calendar_series_id)) > 0 AND length(calendar_series_id) <= 256),
    CONSTRAINT meeting_pre_briefs_sections_check CHECK (jsonb_typeof(sections) = 'array'),
    CONSTRAINT meeting_pre_briefs_agenda_check CHECK (jsonb_typeof(suggested_agenda) = 'array'),
    CONSTRAINT meeting_pre_briefs_actions_check CHECK (jsonb_typeof(open_action_items) = 'array'),
    CONSTRAINT meeting_pre_briefs_attendees_check CHECK (jsonb_typeof(attendee_context) = 'array'),
    CONSTRAINT meeting_pre_briefs_sources_check CHECK (jsonb_typeof(source_capture_ids) = 'array'),
    CONSTRAINT meeting_pre_briefs_generation_mode_check
        CHECK (generation_mode IN ('local_llm', 'runtime_llm', 'deterministic')),
    CONSTRAINT meeting_pre_briefs_trigger_kind_check
        CHECK (trigger_kind IN ('on_demand', 'scheduled')),
    CONSTRAINT meeting_pre_briefs_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT meeting_pre_briefs_target_fkey
        FOREIGN KEY (target_meeting_id) REFERENCES public.capture_sessions(id) ON DELETE SET NULL
);

CREATE INDEX meeting_pre_briefs_owner_series_idx
    ON public.meeting_pre_briefs USING btree (tenant_id, owner_actor_id, calendar_series_id, created_at DESC, id DESC);

CREATE INDEX meeting_pre_briefs_owner_series_hash_idx
    ON public.meeting_pre_briefs USING btree (tenant_id, owner_actor_id, calendar_series_id, request_hash, created_at DESC, id DESC)
    WHERE (request_hash <> ''::text);

CREATE TABLE public.meeting_capture_segments (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    meeting_capture_session_id text NOT NULL,
    continuation_capture_session_id text NULL,
    segment_index integer NOT NULL,
    status text NOT NULL DEFAULT 'recording',
    timeline_offset_ms bigint NOT NULL DEFAULT 0,
    duration_ms bigint NOT NULL DEFAULT 0,
    audio_object_key text NULL,
    audio_document_id text NULL,
    audio_document_version_id text NULL,
    audio_filename text NULL,
    audio_media_type text NULL,
    audio_size_bytes bigint NULL,
    audio_sha256 text NULL,
    audio_deleted_at timestamp with time zone NULL,
    transcript_segments jsonb NOT NULL DEFAULT '[]'::jsonb,
    started_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    ended_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT meeting_capture_segments_index_check CHECK (segment_index >= 1),
    CONSTRAINT meeting_capture_segments_status_check
        CHECK (status IN ('recording', 'finalizing', 'finalized', 'failed')),
    CONSTRAINT meeting_capture_segments_offset_check CHECK (timeline_offset_ms >= 0),
    CONSTRAINT meeting_capture_segments_duration_check CHECK (duration_ms >= 0),
    CONSTRAINT meeting_capture_segments_audio_size_check
        CHECK (audio_size_bytes IS NULL OR audio_size_bytes >= 0),
    CONSTRAINT meeting_capture_segments_audio_sha256_check
        CHECK (audio_sha256 IS NULL OR audio_sha256 ~ '^[a-f0-9]{64}$'::text),
    CONSTRAINT meeting_capture_segments_transcript_check
        CHECK (jsonb_typeof(transcript_segments) = 'array'),
    CONSTRAINT meeting_capture_segments_meeting_index_uniq
        UNIQUE (meeting_capture_session_id, segment_index),
    CONSTRAINT meeting_capture_segments_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT meeting_capture_segments_meeting_fkey
        FOREIGN KEY (meeting_capture_session_id) REFERENCES public.capture_sessions(id) ON DELETE CASCADE,
    CONSTRAINT meeting_capture_segments_continuation_fkey
        FOREIGN KEY (continuation_capture_session_id) REFERENCES public.capture_sessions(id) ON DELETE SET NULL
);

CREATE INDEX meeting_capture_segments_meeting_idx
    ON public.meeting_capture_segments USING btree (meeting_capture_session_id, segment_index ASC);

CREATE UNIQUE INDEX meeting_capture_segments_one_active_idx
    ON public.meeting_capture_segments (meeting_capture_session_id)
    WHERE (status IN ('recording', 'finalizing'));

CREATE UNIQUE INDEX meeting_capture_segments_continuation_uniq_idx
    ON public.meeting_capture_segments (continuation_capture_session_id)
    WHERE (continuation_capture_session_id IS NOT NULL);

CREATE UNIQUE INDEX meeting_capture_segments_audio_doc_ver_uniq_idx
    ON public.meeting_capture_segments (audio_document_version_id)
    WHERE (audio_document_version_id IS NOT NULL);

ALTER TABLE public.voice_transcript_segments
    ADD COLUMN capture_segment_id text NULL,
    ADD CONSTRAINT voice_transcript_segments_capture_segment_fkey
        FOREIGN KEY (capture_segment_id) REFERENCES public.meeting_capture_segments(id) ON DELETE SET NULL;

CREATE INDEX voice_transcript_segments_capture_segment_idx
    ON public.voice_transcript_segments USING btree (capture_session_id, capture_segment_id)
    WHERE (capture_segment_id IS NOT NULL);

-- Preserve exact column list and order of memory_source.meeting_summary_inputs
-- while allowing series template inheritance from capture_sessions.calendar_series_id
-- and exposing effective transcript version metadata for Memory refresh.
CREATE OR REPLACE VIEW memory_source.meeting_summary_inputs AS
SELECT
    recording.*,
    account.generation_language AS output_language,
    COALESCE(memo.memo_markdown, '')::text AS owner_memo_markdown,
    memo.updated_at AS owner_memo_updated_at,
    COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')::text AS summary_template_id,
    COALESCE(cfg.length_mode, series.length_mode, pref.default_length_mode, 'standard')::text AS summary_length_mode,
    COALESCE(pref.auto_format_instructions, '')::text AS auto_format_instructions,
    COALESCE(pref.auto_format_variables, '[]'::jsonb) AS auto_format_variables,
    COALESCE(pref.auto_summarize_meetings, true) AS auto_summarize_meetings,
    cfg.manual_requested_at AS manual_summary_requested_at,
    rev.updated_at AS transcript_revision_updated_at,
    COALESCE(tpl.name_en, '')::text AS summary_template_name_en,
    COALESCE(tpl.sections, '[]'::jsonb) AS summary_template_sections,
    COALESCE(tpl.prompt_instructions, '')::text AS summary_template_prompt_instructions,
    COALESCE(tpl.allowed_variables, '[]'::jsonb) AS summary_template_allowed_variables,
    COALESCE(
        (
            SELECT jsonb_agg(b.display_name ORDER BY b.is_self DESC, b.speaker_id)
            FROM public.meeting_speaker_bindings b
            WHERE b.tenant_id = recording.tenant_id
              AND b.owner_actor_id = subject.represented_human_actor_id
              AND b.capture_session_id = recording.capture_id
              AND length(btrim(b.display_name)) > 0
        ),
        CASE
            WHEN length(btrim(COALESCE(pref.self_speaker_display_name, ''))) > 0
                THEN jsonb_build_array(btrim(pref.self_speaker_display_name))
            WHEN length(btrim(COALESCE(recording.creator_name, ''))) > 0
                THEN jsonb_build_array(btrim(recording.creator_name))
            ELSE '[]'::jsonb
        END
    ) AS summary_attendees,
    COALESCE(vs.custom_vocabulary, '[]'::jsonb) AS custom_vocabulary,
    vs.summary_output_language AS summary_output_language,
    COALESCE(rev.version, 0)::integer AS transcript_revision_version,
    capture.retranscribe_count AS capture_retranscribe_count,
    COALESCE(
        (
            SELECT COUNT(*)::integer
            FROM public.meeting_capture_segments seg
            WHERE seg.meeting_capture_session_id = capture.id
              AND seg.status = 'finalized'
        ),
        0
    )::integer AS continuation_segment_count,
    NULLIF(
        GREATEST(
            COALESCE(rev.updated_at, 'epoch'::timestamptz),
            COALESCE(capture.last_retranscribed_at, 'epoch'::timestamptz),
            COALESCE(
                (
                    SELECT MAX(COALESCE(seg.ended_at, seg.updated_at))
                    FROM public.meeting_capture_segments seg
                    WHERE seg.meeting_capture_session_id = capture.id
                      AND seg.status = 'finalized'
                ),
                'epoch'::timestamptz
            ),
            COALESCE(
                (
                    SELECT MAX(b.updated_at)
                    FROM public.meeting_speaker_bindings b
                    WHERE b.tenant_id = recording.tenant_id
                      AND b.owner_actor_id = subject.represented_human_actor_id
                      AND b.capture_session_id = recording.capture_id
                ),
                'epoch'::timestamptz
            )
        ),
        'epoch'::timestamptz
    )::timestamp with time zone AS effective_transcript_updated_at
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id
 AND capture.tenant_id = recording.tenant_id
 AND capture.hidden_at IS NULL
JOIN memory_source.another_me_subjects subject
  ON subject.agent_management_id = recording.agent_management_id AND subject.tenant_id = recording.tenant_id
LEFT JOIN public.accounts account
  ON account.id = subject.represented_human_account_id
LEFT JOIN public.voice_settings vs
  ON vs.account_id = subject.represented_human_account_id
 AND vs.tenant_id = recording.tenant_id
LEFT JOIN public.meeting_memos memo
  ON memo.tenant_id = recording.tenant_id
 AND memo.owner_actor_id = subject.represented_human_actor_id
 AND memo.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_workspace_preferences pref
  ON pref.tenant_id = recording.tenant_id
 AND pref.owner_actor_id = subject.represented_human_actor_id
LEFT JOIN public.meeting_summary_configs cfg
  ON cfg.tenant_id = recording.tenant_id
 AND cfg.owner_actor_id = subject.represented_human_actor_id
 AND cfg.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_series_template_defaults series
  ON series.tenant_id = recording.tenant_id
 AND series.owner_actor_id = subject.represented_human_actor_id
 AND series.calendar_series_id = COALESCE(cfg.calendar_series_id, capture.calendar_series_id)
LEFT JOIN public.meeting_summary_templates tpl
  ON tpl.tenant_id = recording.tenant_id
 AND tpl.owner_actor_id = subject.represented_human_actor_id
 AND tpl.id = COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')
LEFT JOIN public.meeting_transcript_revisions rev
  ON rev.tenant_id = recording.tenant_id
 AND rev.owner_actor_id = subject.represented_human_actor_id
 AND rev.capture_session_id = recording.capture_id
WHERE capture.quick_notes_state IS DISTINCT FROM 'pending'
   OR recording.ready_at <= now() - interval '12 minutes';

-- +goose Down
DROP VIEW memory_source.meeting_summary_inputs;
CREATE VIEW memory_source.meeting_summary_inputs AS
SELECT
    recording.*,
    account.generation_language AS output_language,
    COALESCE(memo.memo_markdown, '')::text AS owner_memo_markdown,
    memo.updated_at AS owner_memo_updated_at,
    COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')::text AS summary_template_id,
    COALESCE(cfg.length_mode, series.length_mode, pref.default_length_mode, 'standard')::text AS summary_length_mode,
    COALESCE(pref.auto_format_instructions, '')::text AS auto_format_instructions,
    COALESCE(pref.auto_format_variables, '[]'::jsonb) AS auto_format_variables,
    COALESCE(pref.auto_summarize_meetings, true) AS auto_summarize_meetings,
    cfg.manual_requested_at AS manual_summary_requested_at,
    rev.updated_at AS transcript_revision_updated_at,
    COALESCE(tpl.name_en, '')::text AS summary_template_name_en,
    COALESCE(tpl.sections, '[]'::jsonb) AS summary_template_sections,
    COALESCE(tpl.prompt_instructions, '')::text AS summary_template_prompt_instructions,
    COALESCE(tpl.allowed_variables, '[]'::jsonb) AS summary_template_allowed_variables,
    COALESCE(
        (
            SELECT jsonb_agg(b.display_name ORDER BY b.is_self DESC, b.speaker_id)
            FROM public.meeting_speaker_bindings b
            WHERE b.tenant_id = recording.tenant_id
              AND b.owner_actor_id = subject.represented_human_actor_id
              AND b.capture_session_id = recording.capture_id
              AND length(btrim(b.display_name)) > 0
        ),
        CASE
            WHEN length(btrim(COALESCE(pref.self_speaker_display_name, ''))) > 0
                THEN jsonb_build_array(btrim(pref.self_speaker_display_name))
            WHEN length(btrim(COALESCE(recording.creator_name, ''))) > 0
                THEN jsonb_build_array(btrim(recording.creator_name))
            ELSE '[]'::jsonb
        END
    ) AS summary_attendees,
    COALESCE(vs.custom_vocabulary, '[]'::jsonb) AS custom_vocabulary,
    vs.summary_output_language AS summary_output_language
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id
 AND capture.tenant_id = recording.tenant_id
 AND capture.hidden_at IS NULL
JOIN memory_source.another_me_subjects subject
  ON subject.agent_management_id = recording.agent_management_id AND subject.tenant_id = recording.tenant_id
LEFT JOIN public.accounts account
  ON account.id = subject.represented_human_account_id
LEFT JOIN public.voice_settings vs
  ON vs.account_id = subject.represented_human_account_id
 AND vs.tenant_id = recording.tenant_id
LEFT JOIN public.meeting_memos memo
  ON memo.tenant_id = recording.tenant_id
 AND memo.owner_actor_id = subject.represented_human_actor_id
 AND memo.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_workspace_preferences pref
  ON pref.tenant_id = recording.tenant_id
 AND pref.owner_actor_id = subject.represented_human_actor_id
LEFT JOIN public.meeting_summary_configs cfg
  ON cfg.tenant_id = recording.tenant_id
 AND cfg.owner_actor_id = subject.represented_human_actor_id
 AND cfg.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_series_template_defaults series
  ON series.tenant_id = recording.tenant_id
 AND series.owner_actor_id = subject.represented_human_actor_id
 AND series.calendar_series_id = cfg.calendar_series_id
LEFT JOIN public.meeting_summary_templates tpl
  ON tpl.tenant_id = recording.tenant_id
 AND tpl.owner_actor_id = subject.represented_human_actor_id
 AND tpl.id = COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')
LEFT JOIN public.meeting_transcript_revisions rev
  ON rev.tenant_id = recording.tenant_id
 AND rev.owner_actor_id = subject.represented_human_actor_id
 AND rev.capture_session_id = recording.capture_id
WHERE capture.quick_notes_state IS DISTINCT FROM 'pending'
   OR recording.ready_at <= now() - interval '12 minutes';

DROP INDEX IF EXISTS public.voice_transcript_segments_capture_segment_idx;
ALTER TABLE public.voice_transcript_segments
    DROP CONSTRAINT IF EXISTS voice_transcript_segments_capture_segment_fkey,
    DROP COLUMN IF EXISTS capture_segment_id;

DROP TABLE IF EXISTS public.meeting_capture_segments;
DROP TABLE IF EXISTS public.meeting_pre_briefs;

DROP INDEX IF EXISTS public.capture_sessions_audio_retention_pending_idx;
DROP INDEX IF EXISTS public.capture_sessions_tenant_series_created_idx;

ALTER TABLE public.capture_sessions
    DROP CONSTRAINT IF EXISTS capture_sessions_retranscribe_count_check,
    DROP CONSTRAINT IF EXISTS capture_sessions_audio_deleted_no_error_check,
    DROP CONSTRAINT IF EXISTS capture_sessions_audio_deleted_object_keys_check,
    DROP CONSTRAINT IF EXISTS capture_sessions_audio_deletion_attempts_check,
    DROP CONSTRAINT IF EXISTS capture_sessions_base_timeline_duration_check,
    DROP CONSTRAINT IF EXISTS capture_sessions_calendar_series_version_check,
    DROP CONSTRAINT IF EXISTS capture_sessions_calendar_series_id_check,
    DROP COLUMN IF EXISTS last_retranscribed_at,
    DROP COLUMN IF EXISTS retranscribe_count,
    DROP COLUMN IF EXISTS audio_deleted_object_keys,
    DROP COLUMN IF EXISTS audio_deletion_attempts,
    DROP COLUMN IF EXISTS audio_deletion_next_retry_at,
    DROP COLUMN IF EXISTS audio_deletion_failed_at,
    DROP COLUMN IF EXISTS audio_deletion_last_error,
    DROP COLUMN IF EXISTS audio_deleted_at,
    DROP COLUMN IF EXISTS base_timeline_duration_ms,
    DROP COLUMN IF EXISTS calendar_series_updated_at,
    DROP COLUMN IF EXISTS calendar_series_version,
    DROP COLUMN IF EXISTS calendar_series_id;

ALTER TABLE public.meeting_series_template_defaults
    DROP CONSTRAINT IF EXISTS meeting_series_template_defaults_folder_check,
    DROP COLUMN IF EXISTS default_folder_id;

ALTER TABLE public.meeting_workspace_preferences
    DROP COLUMN IF EXISTS auto_prepare_meeting_briefs;

ALTER TABLE public.voice_settings
    DROP CONSTRAINT IF EXISTS voice_settings_audio_retention_policy_check,
    DROP COLUMN IF EXISTS audio_retention_policy;
