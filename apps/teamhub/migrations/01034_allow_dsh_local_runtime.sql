-- +goose Up
-- Allow DeepSeek Harness ('dsh') across local runtime placement, deferred
-- runtime switches, system model routes, and subscription account pools.

ALTER TABLE public.agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_placement_check;

ALTER TABLE public.agent_registrations
    ADD CONSTRAINT agent_registrations_placement_check CHECK (
        status = 'revoked'
        OR (
            computer_id IS NOT NULL
            AND computer_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
            AND local_runtime_type IS NOT NULL
            AND local_runtime_type = ANY (ARRAY['codex', 'claude', 'pi', 'antigravity', 'gemini', 'cursor', 'opencode', 'hermes', 'dsh'])
            AND workspace_grant_id IS NOT NULL
            AND workspace_grant_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
        )
    );

ALTER TABLE public.agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_pending_runtime_switch_check;

ALTER TABLE public.agent_registrations
    ADD CONSTRAINT agent_registrations_pending_runtime_switch_check CHECK (
        (
            pending_runtime_type IS NULL
            AND pending_runtime_model IS NULL
            AND pending_runtime_reasoning_effort IS NULL
        )
        OR (
            pending_runtime_type = ANY (ARRAY['codex', 'claude', 'pi', 'antigravity', 'gemini', 'cursor', 'opencode', 'hermes', 'dsh'])
            AND pending_runtime_model IS NOT NULL
            AND length(pending_runtime_model) >= 1
            AND length(pending_runtime_model) <= 120
            AND (
                pending_runtime_reasoning_effort IS NULL
                OR (
                    pending_runtime_reasoning_effort = btrim(pending_runtime_reasoning_effort)
                    AND length(pending_runtime_reasoning_effort) >= 1
                    AND length(pending_runtime_reasoning_effort) <= 20
                )
            )
        )
    );

ALTER TABLE public.system_model_routes
    DROP CONSTRAINT IF EXISTS system_model_routes_runtime_type_check;

ALTER TABLE public.system_model_routes
    ADD CONSTRAINT system_model_routes_runtime_type_check CHECK (
        local_runtime_type IS NULL OR local_runtime_type = ANY (ARRAY[
            'codex'::text,
            'claude'::text,
            'pi'::text,
            'antigravity'::text,
            'gemini'::text,
            'cursor'::text,
            'opencode'::text,
            'hermes'::text,
            'dsh'::text
        ])
    );

ALTER TABLE public.local_computer_subscription_accounts
    DROP CONSTRAINT IF EXISTS local_computer_subscription_accounts_runtime_check;

ALTER TABLE public.local_computer_subscription_accounts
    ADD CONSTRAINT local_computer_subscription_accounts_runtime_check CHECK (
        runtime IN ('claude', 'codex', 'antigravity', 'gemini', 'cursor', 'opencode', 'hermes', 'dsh')
    );

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'DeepSeek Harness local runtime migration is forward-only'; END $$;
-- +goose StatementEnd
