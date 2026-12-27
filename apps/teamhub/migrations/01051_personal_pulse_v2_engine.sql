-- +goose Up
-- Personal Pulse v2 engine: async synthesized editions cache, explicit owner
-- curation settings, topic/entity negative-feedback cooldown ledger, additive
-- Personal Ideas metadata, synthesis-request watermark, and independent
-- personal_pulse background workload routing.
--
-- Privacy & compatibility invariants:
-- - Every table is keyed strictly by (tenant_id, owner_actor_id) with cascading
--   foreign keys to public.actors(id, tenant_id).
-- - All changes to existing tables are strictly additive with safe defaults so
--   mixed-version readers and contract_locked / agent-personal-pulse contracts
--   remain 100% backwards-compatible.

CREATE TABLE public.personal_pulse_editions (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    edition_day date NOT NULL,
    locale text NOT NULL DEFAULT 'en',
    edition_slot text NOT NULL DEFAULT 'morning',
    headline text NOT NULL DEFAULT '',
    summary_narration text NOT NULL DEFAULT '',
    highlights_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    cards_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    overflow_cards_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    idea_suggestions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    goal_recommendations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    active_goal_nudges_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    generation_source text NOT NULL DEFAULT 'fallback',
    model_name text NOT NULL DEFAULT '',
    input_fingerprint text NOT NULL DEFAULT '',
    generated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, edition_day, locale),
    CONSTRAINT personal_pulse_editions_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT personal_pulse_editions_locale_check
        CHECK (char_length(btrim(locale)) BETWEEN 1 AND 32),
    CONSTRAINT personal_pulse_editions_slot_check
        CHECK (edition_slot IN ('morning', 'midday', 'evening', 'late')),
    CONSTRAINT personal_pulse_editions_source_check
        CHECK (generation_source IN ('llm', 'fallback')),
    CONSTRAINT personal_pulse_editions_highlights_check
        CHECK (jsonb_typeof(highlights_json) = 'array' AND octet_length(highlights_json::text) <= 8192),
    CONSTRAINT personal_pulse_editions_cards_check
        CHECK (jsonb_typeof(cards_json) = 'array' AND octet_length(cards_json::text) <= 65536),
    CONSTRAINT personal_pulse_editions_overflow_cards_check
        CHECK (jsonb_typeof(overflow_cards_json) = 'array' AND octet_length(overflow_cards_json::text) <= 65536),
    CONSTRAINT personal_pulse_editions_ideas_check
        CHECK (jsonb_typeof(idea_suggestions_json) = 'array' AND octet_length(idea_suggestions_json::text) <= 32768),
    CONSTRAINT personal_pulse_editions_goal_recs_check
        CHECK (jsonb_typeof(goal_recommendations_json) = 'array' AND octet_length(goal_recommendations_json::text) <= 32768),
    CONSTRAINT personal_pulse_editions_goal_nudges_check
        CHECK (jsonb_typeof(active_goal_nudges_json) = 'object' AND octet_length(active_goal_nudges_json::text) <= 16384),
    CONSTRAINT personal_pulse_editions_model_name_check
        CHECK (char_length(model_name) <= 160),
    CONSTRAINT personal_pulse_editions_fingerprint_check
        CHECK (char_length(input_fingerprint) <= 128)
);

CREATE INDEX personal_pulse_editions_owner_generated_idx
    ON public.personal_pulse_editions USING btree (tenant_id, owner_actor_id, generated_at DESC);

CREATE TABLE public.personal_pulse_curation (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    focus_prompt text NOT NULL DEFAULT '',
    muted_topics jsonb NOT NULL DEFAULT '[]'::jsonb,
    auto_nightly_enabled boolean NOT NULL DEFAULT true,
    local_morning_hour smallint NOT NULL DEFAULT 7,
    timezone text NOT NULL DEFAULT 'UTC',
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id),
    CONSTRAINT personal_pulse_curation_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT personal_pulse_curation_focus_len_check
        CHECK (char_length(focus_prompt) <= 400),
    CONSTRAINT personal_pulse_curation_muted_topics_check
        CHECK (
            jsonb_typeof(muted_topics) = 'array'
            AND jsonb_array_length(muted_topics) <= 32
            AND octet_length(muted_topics::text) <= 4096
        ),
    CONSTRAINT personal_pulse_curation_morning_hour_check
        CHECK (local_morning_hour BETWEEN 0 AND 23),
    CONSTRAINT personal_pulse_curation_timezone_len_check
        CHECK (char_length(btrim(timezone)) BETWEEN 1 AND 64)
);

CREATE TABLE public.personal_pulse_suppressions (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    topic_key text NOT NULL,
    entity_anchors jsonb NOT NULL DEFAULT '[]'::jsonb,
    reason text NOT NULL DEFAULT 'dismissed',
    exposure_count integer NOT NULL DEFAULT 0,
    suppressed_until timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT personal_pulse_suppressions_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT personal_pulse_suppressions_owner_topic_uniq
        UNIQUE (tenant_id, owner_actor_id, topic_key),
    CONSTRAINT personal_pulse_suppressions_topic_key_check
        CHECK (char_length(btrim(topic_key)) BETWEEN 1 AND 160),
    CONSTRAINT personal_pulse_suppressions_anchors_check
        CHECK (
            jsonb_typeof(entity_anchors) = 'array'
            AND jsonb_array_length(entity_anchors) <= 24
            AND octet_length(entity_anchors::text) <= 4096
        ),
    CONSTRAINT personal_pulse_suppressions_reason_check
        CHECK (reason IN ('dismissed', 'not_interested', 'muted', 'curation_mute', 'exposure_fatigue')),
    CONSTRAINT personal_pulse_suppressions_exposure_check
        CHECK (exposure_count >= 0)
);

CREATE INDEX personal_pulse_suppressions_owner_until_idx
    ON public.personal_pulse_suppressions USING btree (tenant_id, owner_actor_id, suppressed_until);

ALTER TABLE public.personal_ideas
    ADD COLUMN suggestion_category text NOT NULL DEFAULT 'manual',
    ADD COLUMN run_prompt text NOT NULL DEFAULT '',
    ADD COLUMN topic_signature text NOT NULL DEFAULT '';

ALTER TABLE public.personal_ideas
    ADD CONSTRAINT personal_ideas_suggestion_category_check
        CHECK (suggestion_category IN ('errand', 'connection', 'unblock', 'wiki_gap', 'manual')),
    ADD CONSTRAINT personal_ideas_run_prompt_len_check
        CHECK (char_length(run_prompt) <= 1200),
    ADD CONSTRAINT personal_ideas_topic_signature_len_check
        CHECK (char_length(topic_signature) <= 160);

ALTER TABLE public.personal_pulse_state
    ADD COLUMN synthesis_requested_at timestamp with time zone;

ALTER TABLE public.system_model_routes
    DROP CONSTRAINT system_model_routes_workload_kind_check;

ALTER TABLE public.system_model_routes
    ADD CONSTRAINT system_model_routes_workload_kind_check CHECK (
        workload_kind = ANY (ARRAY[
            'wiki'::text,
            'wiki_lint'::text,
            'memory'::text,
            'agent_memory'::text,
            'profile_insight'::text,
            'personal_pulse'::text,
            'voice'::text,
            'approval'::text,
            'look_around'::text,
            'triage'::text,
            'routine_default'::text
        ])
    );

-- +goose Down
DELETE FROM public.system_model_routes
WHERE workload_kind = 'personal_pulse';

ALTER TABLE public.system_model_routes
    DROP CONSTRAINT system_model_routes_workload_kind_check;

ALTER TABLE public.system_model_routes
    ADD CONSTRAINT system_model_routes_workload_kind_check CHECK (
        workload_kind = ANY (ARRAY[
            'wiki'::text,
            'wiki_lint'::text,
            'memory'::text,
            'agent_memory'::text,
            'profile_insight'::text,
            'voice'::text,
            'approval'::text,
            'look_around'::text,
            'triage'::text,
            'routine_default'::text
        ])
    );

ALTER TABLE public.personal_pulse_state
    DROP COLUMN IF EXISTS synthesis_requested_at;

ALTER TABLE public.personal_ideas
    DROP CONSTRAINT IF EXISTS personal_ideas_topic_signature_len_check,
    DROP CONSTRAINT IF EXISTS personal_ideas_run_prompt_len_check,
    DROP CONSTRAINT IF EXISTS personal_ideas_suggestion_category_check;

ALTER TABLE public.personal_ideas
    DROP COLUMN IF EXISTS topic_signature,
    DROP COLUMN IF EXISTS run_prompt,
    DROP COLUMN IF EXISTS suggestion_category;

DROP TABLE IF EXISTS public.personal_pulse_suppressions;
DROP TABLE IF EXISTS public.personal_pulse_curation;
DROP TABLE IF EXISTS public.personal_pulse_editions;
