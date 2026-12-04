-- +goose Up
-- Proactive read-only Look Around sweep schedules and Suggestions Queue per Agent.

CREATE TABLE public.agent_look_around_configs (
    agent_actor_id text PRIMARY KEY REFERENCES public.agent_registrations(actor_id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    cadence_preset text NOT NULL DEFAULT 'weekdays_4h'
        CHECK (cadence_preset IN ('weekdays_4h', 'daily', 'custom_hours')),
    interval_hours integer NOT NULL DEFAULT 4
        CHECK (interval_hours >= 1 AND interval_hours <= 168),
    weekdays_only boolean NOT NULL DEFAULT true,
    active_hours_start integer NOT NULL DEFAULT 8
        CHECK (active_hours_start >= 0 AND active_hours_start <= 23),
    active_hours_end integer NOT NULL DEFAULT 20
        CHECK (active_hours_end >= 1 AND active_hours_end <= 24 AND active_hours_end > active_hours_start),
    timezone text NOT NULL DEFAULT 'UTC'
        CHECK (length(timezone) >= 1 AND length(timezone) <= 128),
    max_duration_sec integer NOT NULL DEFAULT 600
        CHECK (max_duration_sec >= 60 AND max_duration_sec <= 1800),
    max_active_suggestions integer NOT NULL DEFAULT 5
        CHECK (max_active_suggestions >= 1 AND max_active_suggestions <= 20),
    featured_suggestions_limit integer NOT NULL DEFAULT 3
        CHECK (featured_suggestions_limit >= 1 AND featured_suggestions_limit <= 10),
    consecutive_failures integer NOT NULL DEFAULT 0
        CHECK (consecutive_failures >= 0),
    auto_disabled_at timestamp with time zone,
    auto_disabled_reason text NOT NULL DEFAULT '',
    scope_repos_json jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(scope_repos_json) = 'array'),
    scope_channels_json jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(scope_channels_json) = 'array'),
    next_run_at timestamp with time zone,
    last_run_at timestamp with time zone,
    last_status text NOT NULL DEFAULT 'idle'
        CHECK (last_status IN ('idle', 'queued', 'running', 'succeeded', 'failed', 'auto_disabled')),
    last_error text NOT NULL DEFAULT '',
    updated_by_actor_id text,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_agent_look_around_configs_tenant
    ON public.agent_look_around_configs (tenant_id, agent_actor_id);

CREATE INDEX idx_agent_look_around_configs_due
    ON public.agent_look_around_configs (next_run_at)
    WHERE enabled = true AND next_run_at IS NOT NULL;

CREATE TABLE public.agent_suggestions (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    agent_actor_id text NOT NULL REFERENCES public.agent_registrations(actor_id) ON DELETE CASCADE,
    title text NOT NULL CHECK (length(title) >= 1 AND length(title) <= 200),
    summary text NOT NULL CHECK (length(summary) >= 1 AND length(summary) <= 2000),
    rationale text NOT NULL DEFAULT '' CHECK (length(rationale) <= 4000),
    category text NOT NULL DEFAULT 'general'
        CHECK (category IN ('pr_review', 'ci_failure', 'issue_triage', 'stale_branch', 'code_health', 'channel_followup', 'general')),
    priority text NOT NULL DEFAULT 'medium'
        CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
    dedupe_key text NOT NULL CHECK (length(dedupe_key) >= 1 AND length(dedupe_key) <= 200),
    source_url text,
    status text NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'promoted', 'dismissed', 'snoozed')),
    snoozed_until timestamp with time zone,
    promoted_work_item_id text REFERENCES public.work_items(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_agent_suggestions_agent_status
    ON public.agent_suggestions (tenant_id, agent_actor_id, status, created_at DESC);

CREATE INDEX idx_agent_suggestions_agent_dedupe
    ON public.agent_suggestions (tenant_id, agent_actor_id, dedupe_key);

CREATE INDEX idx_agent_suggestions_snoozed_due
    ON public.agent_suggestions (snoozed_until)
    WHERE status = 'snoozed' AND snoozed_until IS NOT NULL;

-- +goose Down
DROP TABLE public.agent_suggestions;
DROP TABLE public.agent_look_around_configs;
