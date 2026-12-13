-- +goose Up
-- Another Me built-in crew diagnosis, mixable templates (including life_wheel),
-- human-confirmed grouping and scenario-scoped division of labor, conflict-safe undo,
-- low-interruption proactive suppression, and retrospective comparisons.
-- Follows published migrations 00979 (#969) and 00990-00991 (enterprise).

CREATE TABLE public.crew_owner_states (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    state_version bigint NOT NULL DEFAULT 1 CHECK (state_version >= 1),
    proactive_enabled boolean NOT NULL DEFAULT true,
    snoozed_until timestamp with time zone NULL,
    preferred_templates text[] NOT NULL DEFAULT ARRAY[]::text[],
    declined_matter_keys text[] NOT NULL DEFAULT ARRAY[]::text[],
    last_evaluated_evidence_fingerprint text NOT NULL DEFAULT '' CHECK (char_length(last_evaluated_evidence_fingerprint) <= 128),
    last_proactive_checked_at timestamp with time zone NULL,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id),
    CONSTRAINT crew_owner_states_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE public.crew_groups (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    group_key text NOT NULL CHECK (char_length(btrim(group_key)) BETWEEN 1 AND 80),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    template_kind text NOT NULL CHECK (template_kind IN ('by_purpose', 'expert_panel', 'life_assistant', 'life_wheel', 'mixed')),
    purpose_slot text NOT NULL CHECK (purpose_slot IN ('one_time_goal', 'ongoing_help', 'on_demand_qa', 'finished_shelf', 'scenario_entry')),
    focus_area text NOT NULL DEFAULT '' CHECK (focus_area IN ('', 'health', 'career', 'finances', 'growth', 'family', 'intimacy', 'friends', 'leisure')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
    deleted_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, tenant_id),
    CONSTRAINT crew_groups_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX crew_groups_owner_active_key_idx
    ON public.crew_groups (tenant_id, owner_actor_id, group_key)
    WHERE deleted_at IS NULL;

CREATE INDEX crew_groups_owner_idx
    ON public.crew_groups (tenant_id, owner_actor_id, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL;

CREATE TABLE public.crew_group_members (
    group_id text NOT NULL,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    agent_actor_id text NOT NULL,
    added_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (group_id, agent_actor_id),
    CONSTRAINT crew_group_members_group_fk
        FOREIGN KEY (group_id, tenant_id) REFERENCES public.crew_groups(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_group_members_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_group_members_agent_fk
        FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX crew_group_members_owner_agent_idx
    ON public.crew_group_members (tenant_id, owner_actor_id, agent_actor_id);

CREATE TABLE public.crew_scenarios (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    scenario_key text NOT NULL CHECK (char_length(btrim(scenario_key)) BETWEEN 1 AND 80),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    template_kind text NOT NULL CHECK (template_kind IN ('by_purpose', 'expert_panel', 'life_assistant', 'life_wheel', 'mixed')),
    focus_area text NOT NULL DEFAULT '' CHECK (focus_area IN ('', 'health', 'career', 'finances', 'growth', 'family', 'intimacy', 'friends', 'leisure')),
    group_id text NULL,
    entry_agent_actor_id text NOT NULL,
    single_helper_direct_preserved boolean NOT NULL DEFAULT true CHECK (single_helper_direct_preserved = true),
    active_revision_id text NULL,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
    deleted_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, tenant_id),
    CONSTRAINT crew_scenarios_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_scenarios_group_fk
        FOREIGN KEY (group_id, tenant_id) REFERENCES public.crew_groups(id, tenant_id) ON DELETE SET NULL (group_id),
    CONSTRAINT crew_scenarios_entry_agent_fk
        FOREIGN KEY (entry_agent_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id)
);

CREATE UNIQUE INDEX crew_scenarios_owner_active_key_idx
    ON public.crew_scenarios (tenant_id, owner_actor_id, scenario_key)
    WHERE deleted_at IS NULL;

CREATE INDEX crew_scenarios_owner_idx
    ON public.crew_scenarios (tenant_id, owner_actor_id, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL;

CREATE TABLE public.crew_scenario_roles (
    scenario_id text NOT NULL,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    agent_actor_id text NOT NULL,
    role_kind text NOT NULL CHECK (role_kind IN ('coordinator', 'specialist', 'reviewer', 'reference')),
    responsibility text NOT NULL CHECK (char_length(btrim(responsibility)) BETWEEN 1 AND 240),
    handoff_to_actor_id text NULL,
    handoff_mode text NOT NULL CHECK (handoff_mode IN ('ask_user_first', 'direct_report', 'on_demand')),
    ordinal integer NOT NULL DEFAULT 0 CHECK (ordinal >= 0),
    PRIMARY KEY (scenario_id, agent_actor_id),
    CONSTRAINT crew_scenario_roles_scenario_fk
        FOREIGN KEY (scenario_id, tenant_id) REFERENCES public.crew_scenarios(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_scenario_roles_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_scenario_roles_agent_fk
        FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id),
    CONSTRAINT crew_scenario_roles_handoff_agent_fk
        FOREIGN KEY (handoff_to_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id)
);

CREATE INDEX crew_scenario_roles_owner_agent_idx
    ON public.crew_scenario_roles (tenant_id, owner_actor_id, agent_actor_id);

CREATE TABLE public.crew_suggestions (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    origin text NOT NULL CHECK (origin IN ('manual', 'proactive')),
    status text NOT NULL CHECK (status IN ('proposed', 'snoozed', 'dismissed', 'applied', 'expired', 'superseded')),
    verdict text NOT NULL CHECK (verdict IN ('propose', 'no_change_needed', 'needs_input')),
    template_lens text NOT NULL CHECK (template_lens IN ('auto', 'by_purpose', 'expert_panel', 'life_assistant', 'life_wheel')),
    recommended_template text NOT NULL CHECK (recommended_template IN ('by_purpose', 'expert_panel', 'life_assistant', 'life_wheel', 'mixed')),
    focus_areas text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK (
        cardinality(focus_areas) <= 8
        AND focus_areas <@ ARRAY['health', 'career', 'finances', 'growth', 'family', 'intimacy', 'friends', 'leisure']::text[]
    ),
    matter_key text NOT NULL CHECK (char_length(btrim(matter_key)) BETWEEN 1 AND 128),
    evidence_fingerprint text NOT NULL CHECK (char_length(evidence_fingerprint) <= 128),
    base_crew_version bigint NOT NULL CHECK (base_crew_version >= 1),
    model_used text NOT NULL DEFAULT '' CHECK (char_length(model_used) <= 120),
    payload_json jsonb NOT NULL CHECK (jsonb_typeof(payload_json) = 'object'),
    snoozed_until timestamp with time zone NULL,
    applied_revision_id text NULL,
    proactive_message_id text NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamp with time zone NOT NULL,
    UNIQUE (id, tenant_id),
    CONSTRAINT crew_suggestions_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX crew_suggestions_owner_status_idx
    ON public.crew_suggestions (tenant_id, owner_actor_id, status, created_at DESC, id DESC);

CREATE TABLE public.crew_suppressions (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    matter_key text NOT NULL CHECK (char_length(btrim(matter_key)) BETWEEN 1 AND 128),
    scope text NOT NULL CHECK (scope IN ('snooze', 'permanent')),
    evidence_fingerprint text NOT NULL CHECK (char_length(evidence_fingerprint) <= 128),
    reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 240),
    until_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, matter_key),
    CONSTRAINT crew_suppressions_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE TABLE public.crew_revisions (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    suggestion_id text NULL,
    base_crew_version bigint NOT NULL CHECK (base_crew_version >= 1),
    applied_crew_version bigint NOT NULL CHECK (applied_crew_version >= 2),
    template_kind text NOT NULL CHECK (template_kind IN ('by_purpose', 'expert_panel', 'life_assistant', 'life_wheel', 'mixed')),
    applied_operation_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    scenario_keys text[] NOT NULL DEFAULT ARRAY[]::text[],
    summary text NOT NULL CHECK (char_length(btrim(summary)) BETWEEN 1 AND 300),
    warm_note text NOT NULL DEFAULT '' CHECK (char_length(warm_note) <= 200),
    before_snapshot_json jsonb NOT NULL CHECK (jsonb_typeof(before_snapshot_json) = 'object'),
    after_snapshot_json jsonb NOT NULL CHECK (jsonb_typeof(after_snapshot_json) = 'object'),
    baseline_metrics_json jsonb NOT NULL CHECK (jsonb_typeof(baseline_metrics_json) = 'object'),
    applied_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    undone_at timestamp with time zone NULL,
    undone_crew_version bigint NULL,
    UNIQUE (id, tenant_id),
    CONSTRAINT crew_revisions_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_revisions_suggestion_fk
        FOREIGN KEY (suggestion_id, tenant_id) REFERENCES public.crew_suggestions(id, tenant_id) ON DELETE SET NULL (suggestion_id)
);

CREATE INDEX crew_revisions_owner_applied_idx
    ON public.crew_revisions (tenant_id, owner_actor_id, applied_at DESC, id DESC);

CREATE TABLE public.crew_feedback (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    revision_id text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('keep_helpful', 'tweak_needed', 'revert_preferred')),
    note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 400),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT crew_feedback_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_feedback_revision_fk
        FOREIGN KEY (revision_id, tenant_id) REFERENCES public.crew_revisions(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX crew_feedback_revision_idx
    ON public.crew_feedback (tenant_id, owner_actor_id, revision_id, created_at DESC);

CREATE TABLE public.crew_task_observations (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    scenario_id text NULL,
    scenario_key text NOT NULL CHECK (char_length(btrim(scenario_key)) BETWEEN 1 AND 80),
    crew_revision_id text NULL,
    crew_state_version bigint NOT NULL CHECK (crew_state_version >= 1),
    work_item_id text NULL,
    room_id text NULL,
    message_id text NULL,
    dispatched_actor_id text NOT NULL,
    handoff_mode text NOT NULL CHECK (handoff_mode IN ('ask_user_first', 'direct_report', 'on_demand')),
    role_plan_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(role_plan_json) = 'array'),
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'canceled')),
    manual_handoff_needed boolean NOT NULL DEFAULT false,
    reassigned boolean NOT NULL DEFAULT false,
    repeat_reminder_count integer NOT NULL DEFAULT 0 CHECK (repeat_reminder_count >= 0),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT crew_task_observations_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT crew_task_observations_scenario_fk
        FOREIGN KEY (scenario_id, tenant_id) REFERENCES public.crew_scenarios(id, tenant_id) ON DELETE SET NULL (scenario_id),
    CONSTRAINT crew_task_observations_revision_fk
        FOREIGN KEY (crew_revision_id, tenant_id) REFERENCES public.crew_revisions(id, tenant_id) ON DELETE SET NULL (crew_revision_id),
    CONSTRAINT crew_task_observations_work_item_fk
        FOREIGN KEY (work_item_id, tenant_id) REFERENCES public.work_items(id, tenant_id) ON DELETE SET NULL (work_item_id),
    CONSTRAINT crew_task_observations_agent_fk
        FOREIGN KEY (dispatched_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id)
);

CREATE INDEX crew_task_observations_owner_scenario_idx
    ON public.crew_task_observations (tenant_id, owner_actor_id, scenario_key, created_at DESC);

CREATE INDEX crew_task_observations_revision_idx
    ON public.crew_task_observations (tenant_id, owner_actor_id, crew_revision_id, created_at DESC)
    WHERE crew_revision_id IS NOT NULL;

-- +goose Down
DROP TABLE IF EXISTS public.crew_task_observations;
DROP TABLE IF EXISTS public.crew_feedback;
DROP TABLE IF EXISTS public.crew_revisions;
DROP TABLE IF EXISTS public.crew_suppressions;
DROP TABLE IF EXISTS public.crew_suggestions;
DROP TABLE IF EXISTS public.crew_scenario_roles;
DROP TABLE IF EXISTS public.crew_scenarios;
DROP TABLE IF EXISTS public.crew_group_members;
DROP TABLE IF EXISTS public.crew_groups;
DROP TABLE IF EXISTS public.crew_owner_states;
