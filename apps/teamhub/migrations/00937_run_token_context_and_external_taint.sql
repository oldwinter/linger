-- +goose Up
-- Immutable Run security context, persisted external non-Owner taint across
-- Runs and delegated Tasks, and short-lived server-signed Run Token tracking.

ALTER TABLE public.agent_local_runs
    ADD COLUMN context_kind text CHECK (context_kind IS NULL OR context_kind IN ('room', 'task', 'look_around', 'document')),
    ADD COLUMN context_id text CHECK (context_id IS NULL OR (length(context_id) >= 1 AND length(context_id) <= 256)),
    ADD COLUMN policy_mode text NOT NULL DEFAULT 'default' CHECK (policy_mode IN ('default', 'read_only_sweep')),
    ADD COLUMN external_taint jsonb CHECK (external_taint IS NULL OR jsonb_typeof(external_taint) = 'object');

ALTER TABLE public.work_items
    ADD COLUMN external_taint jsonb CHECK (external_taint IS NULL OR jsonb_typeof(external_taint) = 'object');

CREATE TABLE public.agent_run_tokens (
    jti text PRIMARY KEY CHECK (length(jti) BETWEEN 1 AND 128),
    tenant_id text NOT NULL,
    agent_actor_id text NOT NULL,
    agent_management_id text NOT NULL,
    run_id text NOT NULL CHECK (length(run_id) BETWEEN 1 AND 256),
    context_kind text NOT NULL CHECK (context_kind IN ('room', 'task', 'look_around', 'document')),
    context_id text NOT NULL CHECK (length(context_id) BETWEEN 1 AND 256),
    participant_task_id text NOT NULL DEFAULT '' CHECK (length(participant_task_id) <= 256),
    policy_mode text NOT NULL DEFAULT 'default' CHECK (policy_mode IN ('default', 'read_only_sweep')),
    external_taint jsonb CHECK (external_taint IS NULL OR jsonb_typeof(external_taint) = 'object'),
    assignment_revision bigint NOT NULL CHECK (assignment_revision >= 0),
    issued_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT agent_run_tokens_agent_fk
        FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX agent_run_tokens_run_idx
    ON public.agent_run_tokens (tenant_id, agent_actor_id, run_id)
    WHERE revoked_at IS NULL;

CREATE INDEX agent_run_tokens_expires_idx
    ON public.agent_run_tokens (expires_at);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.revoke_agent_run_tokens_on_run_terminal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE public.agent_run_tokens
    SET revoked_at = COALESCE(revoked_at, clock_timestamp())
    WHERE run_id = NEW.run_id
      AND revoked_at IS NULL;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER agent_local_runs_revoke_run_tokens_on_terminal
    AFTER UPDATE OF status ON public.agent_local_runs
    FOR EACH ROW
    WHEN (
        OLD.status = ANY (ARRAY['queued'::text, 'running'::text])
        AND NEW.status = ANY (ARRAY['succeeded'::text, 'failed'::text, 'canceled'::text])
    )
    EXECUTE FUNCTION public.revoke_agent_run_tokens_on_run_terminal();

-- +goose Down
DROP TRIGGER IF EXISTS agent_local_runs_revoke_run_tokens_on_terminal ON public.agent_local_runs;
DROP FUNCTION IF EXISTS public.revoke_agent_run_tokens_on_run_terminal();
DROP TABLE public.agent_run_tokens;

ALTER TABLE public.work_items
    DROP COLUMN external_taint;

ALTER TABLE public.agent_local_runs
    DROP COLUMN external_taint,
    DROP COLUMN policy_mode,
    DROP COLUMN context_id,
    DROP COLUMN context_kind;
