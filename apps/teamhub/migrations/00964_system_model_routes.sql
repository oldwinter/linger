-- +goose Up
-- Per-owner routing overrides for built-in system and background model
-- workloads (Wiki generation, nightly Wiki lint, Personal Memory, Profile &
-- Insights, Voice & Meetings, Tool Permission Review). Absent rows or rows
-- with mode = 'follow_another_me' inherit Another Me's placement.
CREATE TABLE public.system_model_routes (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    workload_kind text NOT NULL,
    mode text NOT NULL DEFAULT 'follow_another_me',
    computer_id text,
    local_runtime_type text,
    runtime_model text,
    runtime_reasoning_effort text,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT system_model_routes_pkey PRIMARY KEY (tenant_id, owner_actor_id, workload_kind),
    CONSTRAINT system_model_routes_workload_kind_check CHECK (
        workload_kind = ANY (ARRAY[
            'wiki'::text,
            'wiki_lint'::text,
            'memory'::text,
            'profile_insight'::text,
            'voice'::text,
            'approval'::text
        ])
    ),
    CONSTRAINT system_model_routes_mode_check CHECK (
        mode = ANY (ARRAY['follow_another_me'::text, 'custom'::text])
    ),
    CONSTRAINT system_model_routes_runtime_type_check CHECK (
        local_runtime_type IS NULL OR local_runtime_type = ANY (ARRAY[
            'codex'::text,
            'claude'::text,
            'pi'::text,
            'antigravity'::text,
            'gemini'::text,
            'cursor'::text,
            'opencode'::text,
            'hermes'::text
        ])
    ),
    CONSTRAINT system_model_routes_runtime_model_check CHECK (
        runtime_model IS NULL OR (runtime_model = btrim(runtime_model) AND length(runtime_model) >= 1 AND length(runtime_model) <= 160)
    ),
    CONSTRAINT system_model_routes_effort_check CHECK (
        runtime_reasoning_effort IS NULL OR runtime_reasoning_effort = ANY (ARRAY[
            'none'::text,
            'low'::text,
            'medium'::text,
            'high'::text
        ])
    ),
    CONSTRAINT system_model_routes_custom_fields_check CHECK (
        (
            mode = 'follow_another_me'::text
            AND computer_id IS NULL
            AND local_runtime_type IS NULL
            AND runtime_model IS NULL
            AND runtime_reasoning_effort IS NULL
        )
        OR (
            mode = 'custom'::text
            AND computer_id IS NOT NULL
            AND local_runtime_type IS NOT NULL
        )
    ),
    CONSTRAINT system_model_routes_owner_fkey FOREIGN KEY (owner_actor_id, tenant_id)
        REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT system_model_routes_computer_fkey FOREIGN KEY (computer_id)
        REFERENCES public.local_computers(computer_id) ON DELETE CASCADE
);

CREATE INDEX system_model_routes_computer_idx
    ON public.system_model_routes (computer_id)
    WHERE computer_id IS NOT NULL;

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'system model routes migration is forward-only'; END $$;
-- +goose StatementEnd
