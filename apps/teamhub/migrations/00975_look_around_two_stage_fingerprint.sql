-- +goose Up
-- Stage-0 deterministic Look Around fingerprint persistence, zero-token skip
-- statuses (skipped_unchanged, skipped_asleep), and feedback window index.

ALTER TABLE public.agent_look_around_configs
    ADD COLUMN IF NOT EXISTS last_fingerprint text NOT NULL DEFAULT ''
        CHECK (length(last_fingerprint) <= 128);

ALTER TABLE public.agent_look_around_configs
    DROP CONSTRAINT IF EXISTS agent_look_around_configs_last_status_check;

ALTER TABLE public.agent_look_around_configs
    ADD CONSTRAINT agent_look_around_configs_last_status_check
        CHECK (last_status IN (
            'idle',
            'queued',
            'running',
            'succeeded',
            'failed',
            'auto_disabled',
            'skipped_unchanged',
            'skipped_asleep'
        ));

CREATE INDEX IF NOT EXISTS idx_agent_suggestions_agent_status_updated
    ON public.agent_suggestions (tenant_id, agent_actor_id, status, updated_at DESC);

-- +goose Down
DROP INDEX IF EXISTS public.idx_agent_suggestions_agent_status_updated;

UPDATE public.agent_look_around_configs
SET last_status = 'idle'
WHERE last_status IN ('skipped_unchanged', 'skipped_asleep');

ALTER TABLE public.agent_look_around_configs
    DROP CONSTRAINT IF EXISTS agent_look_around_configs_last_status_check;

ALTER TABLE public.agent_look_around_configs
    ADD CONSTRAINT agent_look_around_configs_last_status_check
        CHECK (last_status IN ('idle', 'queued', 'running', 'succeeded', 'failed', 'auto_disabled'));

ALTER TABLE public.agent_look_around_configs
    DROP COLUMN IF EXISTS last_fingerprint;
