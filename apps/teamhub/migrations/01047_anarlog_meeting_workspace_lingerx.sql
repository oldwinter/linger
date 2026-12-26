-- +goose Up
-- Anarlog Wave 1 (Track B1): per-owner private meeting memos, non-destructive
-- transcript revisions & speaker bindings ("This is me"), summary templates,
-- recurring calendar series defaults, workspace preferences, and fused meeting
-- summary configuration.
--
-- Privacy invariant: owner memos live exclusively in public.meeting_memos keyed
-- by (tenant_id, owner_actor_id, capture_session_id) so shared Room capture
-- queries, exports, and Room history shares never inherit private memos by
-- default.

CREATE TABLE public.meeting_memos (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    capture_session_id text NOT NULL,
    memo_markdown text NOT NULL DEFAULT '',
    version integer NOT NULL DEFAULT 1,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, capture_session_id),
    CONSTRAINT meeting_memos_version_check CHECK (version >= 1),
    CONSTRAINT meeting_memos_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT meeting_memos_capture_fkey
        FOREIGN KEY (capture_session_id) REFERENCES public.capture_sessions(id) ON DELETE CASCADE
);

CREATE INDEX meeting_memos_capture_idx
    ON public.meeting_memos USING btree (capture_session_id);

CREATE TABLE public.meeting_transcript_revisions (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    capture_session_id text NOT NULL,
    segments jsonb NOT NULL DEFAULT '[]'::jsonb,
    has_edits boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, capture_session_id),
    CONSTRAINT meeting_transcript_revisions_segments_check CHECK (jsonb_typeof(segments) = 'array'),
    CONSTRAINT meeting_transcript_revisions_version_check CHECK (version >= 1),
    CONSTRAINT meeting_transcript_revisions_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT meeting_transcript_revisions_capture_fkey
        FOREIGN KEY (capture_session_id) REFERENCES public.capture_sessions(id) ON DELETE CASCADE
);

CREATE INDEX meeting_transcript_revisions_capture_idx
    ON public.meeting_transcript_revisions USING btree (capture_session_id);

CREATE TABLE public.meeting_speaker_bindings (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    capture_session_id text NOT NULL,
    speaker_id text NOT NULL,
    display_name text NOT NULL,
    wiki_contact_id text,
    contact_document_id text,
    is_self boolean NOT NULL DEFAULT false,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, capture_session_id, speaker_id),
    CONSTRAINT meeting_speaker_bindings_speaker_id_check
        CHECK (speaker_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'::text),
    CONSTRAINT meeting_speaker_bindings_display_name_check
        CHECK (length(btrim(display_name)) > 0 AND length(display_name) <= 120),
    CONSTRAINT meeting_speaker_bindings_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT meeting_speaker_bindings_capture_fkey
        FOREIGN KEY (capture_session_id) REFERENCES public.capture_sessions(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX meeting_speaker_bindings_one_self_idx
    ON public.meeting_speaker_bindings (tenant_id, owner_actor_id, capture_session_id)
    WHERE (is_self = true);

CREATE TABLE public.meeting_workspace_preferences (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    auto_summarize_meetings boolean NOT NULL DEFAULT true,
    default_template_id text NOT NULL DEFAULT 'auto',
    default_length_mode text NOT NULL DEFAULT 'standard',
    auto_format_instructions text NOT NULL DEFAULT '',
    auto_format_variables jsonb NOT NULL DEFAULT '[]'::jsonb,
    favorite_template_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    self_speaker_display_name text,
    self_speaker_default_speaker_id text,
    self_speaker_wiki_contact_id text,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id),
    CONSTRAINT meeting_workspace_preferences_length_mode_check
        CHECK (default_length_mode IN ('concise', 'standard', 'detailed')),
    CONSTRAINT meeting_workspace_preferences_auto_vars_check
        CHECK (jsonb_typeof(auto_format_variables) = 'array'),
    CONSTRAINT meeting_workspace_preferences_favorites_check
        CHECK (jsonb_typeof(favorite_template_ids) = 'array'),
    CONSTRAINT meeting_workspace_preferences_self_speaker_id_check
        CHECK (self_speaker_default_speaker_id IS NULL OR self_speaker_default_speaker_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'::text),
    CONSTRAINT meeting_workspace_preferences_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE public.meeting_summary_templates (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    slug text NOT NULL,
    name_en text NOT NULL,
    name_zh_cn text NOT NULL DEFAULT '',
    description_en text NOT NULL DEFAULT '',
    description_zh_cn text NOT NULL DEFAULT '',
    sections jsonb NOT NULL DEFAULT '[]'::jsonb,
    prompt_instructions text NOT NULL DEFAULT '',
    allowed_variables jsonb NOT NULL DEFAULT '[]'::jsonb,
    default_length_mode text NOT NULL DEFAULT 'standard',
    is_favorite boolean NOT NULL DEFAULT false,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT meeting_summary_templates_slug_check
        CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,63}$'::text),
    CONSTRAINT meeting_summary_templates_name_en_check
        CHECK (length(btrim(name_en)) > 0 AND length(name_en) <= 120),
    CONSTRAINT meeting_summary_templates_sections_check
        CHECK (jsonb_typeof(sections) = 'array'),
    CONSTRAINT meeting_summary_templates_vars_check
        CHECK (jsonb_typeof(allowed_variables) = 'array'),
    CONSTRAINT meeting_summary_templates_length_mode_check
        CHECK (default_length_mode IN ('concise', 'standard', 'detailed')),
    CONSTRAINT meeting_summary_templates_owner_slug_uniq
        UNIQUE (tenant_id, owner_actor_id, slug),
    CONSTRAINT meeting_summary_templates_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX meeting_summary_templates_owner_idx
    ON public.meeting_summary_templates USING btree (tenant_id, owner_actor_id);

CREATE TABLE public.meeting_series_template_defaults (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    calendar_series_id text NOT NULL,
    template_id text NOT NULL,
    length_mode text NOT NULL DEFAULT 'standard',
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, calendar_series_id),
    CONSTRAINT meeting_series_template_defaults_series_check
        CHECK (length(btrim(calendar_series_id)) > 0 AND length(calendar_series_id) <= 256),
    CONSTRAINT meeting_series_template_defaults_length_mode_check
        CHECK (length_mode IN ('concise', 'standard', 'detailed')),
    CONSTRAINT meeting_series_template_defaults_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE public.meeting_summary_configs (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    capture_session_id text NOT NULL,
    template_id text,
    length_mode text,
    calendar_series_id text,
    manual_requested_at timestamp with time zone,
    last_summary_memo_fused boolean NOT NULL DEFAULT false,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, capture_session_id),
    CONSTRAINT meeting_summary_configs_length_mode_check
        CHECK (length_mode IS NULL OR length_mode IN ('concise', 'standard', 'detailed')),
    CONSTRAINT meeting_summary_configs_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT meeting_summary_configs_capture_fkey
        FOREIGN KEY (capture_session_id) REFERENCES public.capture_sessions(id) ON DELETE CASCADE
);

CREATE INDEX meeting_summary_configs_capture_idx
    ON public.meeting_summary_configs USING btree (capture_session_id);

-- Track whether capture_sessions.quick_notes was generated with owner private
-- memo fusion so default share paths (include_memo=false) never export
-- memo-fused quick notes.
ALTER TABLE public.capture_sessions
    ADD COLUMN quick_notes_memo_fused boolean NOT NULL DEFAULT false;

-- Extend memory_source.meeting_summary_inputs while preserving all existing
-- columns in order. Exposes auto_summarize_meetings and
-- manual_summary_requested_at without hiding meetings from listing/manual
-- regeneration, and exposes resolved custom template metadata alongside the
-- represented Human's own private memo.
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

-- +goose Down
DROP VIEW memory_source.meeting_summary_inputs;
CREATE VIEW memory_source.meeting_summary_inputs AS
SELECT recording.*, account.generation_language AS output_language
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id AND capture.tenant_id = recording.tenant_id
JOIN memory_source.another_me_subjects subject
  ON subject.agent_management_id = recording.agent_management_id AND subject.tenant_id = recording.tenant_id
LEFT JOIN public.accounts account ON account.id = subject.represented_human_account_id
WHERE capture.quick_notes_state IS DISTINCT FROM 'pending'
   OR recording.ready_at <= now() - interval '12 minutes';

ALTER TABLE public.capture_sessions
    DROP COLUMN quick_notes_memo_fused;

DROP TABLE public.meeting_summary_configs;
DROP TABLE public.meeting_series_template_defaults;
DROP TABLE public.meeting_summary_templates;
DROP TABLE public.meeting_workspace_preferences;
DROP TABLE public.meeting_speaker_bindings;
DROP TABLE public.meeting_transcript_revisions;
DROP TABLE public.meeting_memos;
