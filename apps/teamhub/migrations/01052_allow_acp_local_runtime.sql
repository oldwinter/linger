-- +goose Up
-- An Agent may run on an external ACP 1.0 CLI plugin on a Local Computer.
-- Fork live-upgrade adaptation: retain the five fork-only local runtimes
-- already permitted by 01034_allow_dsh_local_runtime.sql alongside 'acp' so
-- PostgreSQL's immediate CHECK validation does not fail upgrading existing
-- fork databases before 01056 runs.
ALTER TABLE agent_registrations DROP CONSTRAINT agent_registrations_placement_check;
ALTER TABLE agent_registrations ADD CONSTRAINT agent_registrations_placement_check CHECK (
    status = 'revoked'
    OR (
        computer_id IS NOT NULL
        AND computer_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
        AND local_runtime_type IS NOT NULL
        AND local_runtime_type = ANY (ARRAY['codex', 'claude', 'pi', 'antigravity', 'gemini', 'cursor', 'opencode', 'hermes', 'dsh', 'acp'])
        AND workspace_grant_id IS NOT NULL
        AND workspace_grant_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
    )
);

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'the ACP local runtime is forward-only'; END $$;
-- +goose StatementEnd
