-- +goose Up
-- Connection-level default write approval policy inherited by new Agent grants.
ALTER TABLE public.external_connections
    ADD COLUMN IF NOT EXISTS default_write_policy text NOT NULL DEFAULT 'auto'
        CHECK (default_write_policy IN ('auto', 'always_allow', 'always_ask'));

-- +goose Down
ALTER TABLE public.external_connections
    DROP COLUMN IF EXISTS default_write_policy;
