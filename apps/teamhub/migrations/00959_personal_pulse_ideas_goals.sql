-- +goose Up
-- Personal Pulse (Ideas, Host-Verified Goals, and Moments editorial feedback):
-- Every record belongs strictly to one Human Actor in one Tenant and stores
-- permanently secret- and path-scrubbed summaries. Goal acceptance contracts
-- carry a host-owned lock and monotonic revision so autonomous agents can
-- read criteria without weakening them.

CREATE TABLE public.personal_ideas (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    source_key text NOT NULL DEFAULT '',
    origin_kind text NOT NULL DEFAULT 'manual',
    status text NOT NULL DEFAULT 'fresh',
    title text NOT NULL,
    summary text NOT NULL DEFAULT '',
    why_now text NOT NULL DEFAULT '',
    suggested_first_step text NOT NULL DEFAULT '',
    evidence_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    confidence integer NOT NULL DEFAULT 75,
    promoted_goal_id text,
    last_run_room_id text NOT NULL DEFAULT '',
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT personal_ideas_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT personal_ideas_origin_kind_check
        CHECK (origin_kind IN ('manual', 'wiki_collision', 'local_pattern', 'pocket_note', 'unmet_promise', 'undercurrent', 'meeting')),
    CONSTRAINT personal_ideas_status_check
        CHECK (status IN ('fresh', 'incubating', 'promoted', 'dismissed')),
    CONSTRAINT personal_ideas_source_key_len_check
        CHECK (char_length(source_key) <= 160),
    CONSTRAINT personal_ideas_title_len_check
        CHECK (char_length(btrim(title)) BETWEEN 1 AND 140),
    CONSTRAINT personal_ideas_summary_len_check
        CHECK (char_length(summary) <= 600),
    CONSTRAINT personal_ideas_why_now_len_check
        CHECK (char_length(why_now) <= 400),
    CONSTRAINT personal_ideas_first_step_len_check
        CHECK (char_length(suggested_first_step) <= 320),
    CONSTRAINT personal_ideas_evidence_json_check
        CHECK (
            jsonb_typeof(evidence_json) = 'array'
            AND jsonb_array_length(evidence_json) <= 12
            AND octet_length(evidence_json::text) <= 8192
        ),
    CONSTRAINT personal_ideas_tags_json_check
        CHECK (
            jsonb_typeof(tags_json) = 'array'
            AND jsonb_array_length(tags_json) <= 8
            AND octet_length(tags_json::text) <= 1024
        ),
    CONSTRAINT personal_ideas_confidence_check
        CHECK (confidence BETWEEN 0 AND 100),
    CONSTRAINT personal_ideas_last_run_room_id_len_check
        CHECK (char_length(last_run_room_id) <= 128)
);

CREATE UNIQUE INDEX personal_ideas_owner_source_key_uidx
    ON public.personal_ideas USING btree (tenant_id, owner_actor_id, source_key)
    WHERE source_key <> '';

CREATE INDEX personal_ideas_owner_status_idx
    ON public.personal_ideas USING btree (tenant_id, owner_actor_id, status, updated_at DESC, id DESC);

CREATE TABLE public.personal_goals (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    source_idea_id text,
    title text NOT NULL,
    outcome text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'active',
    health text NOT NULL DEFAULT 'on_track',
    cadence text NOT NULL DEFAULT 'weekly',
    target_date date,
    contract_locked boolean NOT NULL DEFAULT false,
    contract_revision integer NOT NULL DEFAULT 1,
    contract_locked_at timestamp with time zone,
    checkpoints_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    boundaries_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    linked_work_item_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    last_checkin_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT personal_goals_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT personal_goals_source_idea_fkey
        FOREIGN KEY (source_idea_id) REFERENCES public.personal_ideas(id) ON DELETE SET NULL,
    CONSTRAINT personal_goals_title_len_check
        CHECK (char_length(btrim(title)) BETWEEN 1 AND 140),
    CONSTRAINT personal_goals_outcome_len_check
        CHECK (char_length(outcome) <= 800),
    CONSTRAINT personal_goals_status_check
        CHECK (status IN ('active', 'paused', 'achieved', 'archived')),
    CONSTRAINT personal_goals_health_check
        CHECK (health IN ('on_track', 'drifting', 'waiting_on_you', 'achieved', 'paused')),
    CONSTRAINT personal_goals_cadence_check
        CHECK (cadence IN ('daily', 'weekly', 'on_change', 'manual')),
    CONSTRAINT personal_goals_contract_revision_check
        CHECK (contract_revision >= 1),
    CONSTRAINT personal_goals_checkpoints_json_check
        CHECK (
            jsonb_typeof(checkpoints_json) = 'array'
            AND jsonb_array_length(checkpoints_json) <= 24
            AND octet_length(checkpoints_json::text) <= 24576
        ),
    CONSTRAINT personal_goals_boundaries_json_check
        CHECK (
            jsonb_typeof(boundaries_json) = 'object'
            AND octet_length(boundaries_json::text) <= 4096
        ),
    CONSTRAINT personal_goals_linked_work_items_json_check
        CHECK (
            jsonb_typeof(linked_work_item_ids_json) = 'array'
            AND jsonb_array_length(linked_work_item_ids_json) <= 32
            AND octet_length(linked_work_item_ids_json::text) <= 4096
        )
);

CREATE INDEX personal_goals_owner_status_idx
    ON public.personal_goals USING btree (tenant_id, owner_actor_id, status, updated_at DESC, id DESC);

ALTER TABLE public.personal_ideas
    ADD CONSTRAINT personal_ideas_promoted_goal_fkey
        FOREIGN KEY (promoted_goal_id) REFERENCES public.personal_goals(id) ON DELETE SET NULL;

CREATE TABLE public.personal_moment_feedback (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    moment_key text NOT NULL,
    action text NOT NULL,
    note text NOT NULL DEFAULT '',
    applied_rule_id text NOT NULL DEFAULT '',
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, owner_actor_id, moment_key),
    CONSTRAINT personal_moment_feedback_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT personal_moment_feedback_key_check
        CHECK (char_length(btrim(moment_key)) BETWEEN 1 AND 160),
    CONSTRAINT personal_moment_feedback_action_check
        CHECK (action IN ('tell_sooner', 'follow_up_later', 'stay_silent', 'keep_note', 'acknowledge')),
    CONSTRAINT personal_moment_feedback_note_len_check
        CHECK (char_length(note) <= 240),
    CONSTRAINT personal_moment_feedback_rule_id_len_check
        CHECK (char_length(applied_rule_id) <= 128)
);

CREATE INDEX personal_moment_feedback_owner_updated_idx
    ON public.personal_moment_feedback USING btree (tenant_id, owner_actor_id, updated_at DESC);

-- +goose Down
ALTER TABLE public.personal_ideas
    DROP CONSTRAINT IF EXISTS personal_ideas_promoted_goal_fkey;
DROP TABLE public.personal_moment_feedback;
DROP TABLE public.personal_goals;
DROP TABLE public.personal_ideas;
