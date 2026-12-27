-- +goose Up
-- Anarlog Wave 1 (Track B2): per-account personal vocabulary hotwords,
-- multi-language spoken ASR hints, and decoupled summary output language.
-- Existing voice_settings rows inherit safe defaults without breaking prior
-- clients or legacy single-language behavior.
ALTER TABLE public.voice_settings
    ADD COLUMN custom_vocabulary jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(custom_vocabulary) = 'array' AND jsonb_array_length(custom_vocabulary) <= 200),
    ADD COLUMN spoken_languages jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(spoken_languages) = 'array' AND jsonb_array_length(spoken_languages) <= 8),
    ADD COLUMN summary_output_language text NULL
        CHECK (
            summary_output_language IS NULL
            OR summary_output_language = 'auto_dominant'
            OR (
                char_length(summary_output_language) BETWEEN 2 AND 32
                AND summary_output_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'
            )
        );

-- Extend memory_source.meeting_summary_inputs while preserving all existing
-- columns in order, exposing personal vocabulary and summary output language
-- from the represented Human's voice_settings row for the meeting's Tenant.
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
    vs.summary_output_language AS summary_output_language
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id AND capture.tenant_id = recording.tenant_id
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
    ) AS summary_attendees
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id AND capture.tenant_id = recording.tenant_id
JOIN memory_source.another_me_subjects subject
  ON subject.agent_management_id = recording.agent_management_id AND subject.tenant_id = recording.tenant_id
LEFT JOIN public.accounts account
  ON account.id = subject.represented_human_account_id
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

ALTER TABLE public.voice_settings
    DROP COLUMN summary_output_language,
    DROP COLUMN spoken_languages,
    DROP COLUMN custom_vocabulary;
