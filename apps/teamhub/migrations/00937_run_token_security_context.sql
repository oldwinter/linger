-- +goose Up
-- Bind immutable execution security context and external taint onto local runs
-- and delegated task work items, and track Look Around sweep run lifecycles
-- for server-signed short-lived Run Token verification and revocation.

ALTER TABLE public.agent_local_runs
    ADD COLUMN context_kind text,
    ADD COLUMN context_id text,
    ADD COLUMN policy_mode text NOT NULL DEFAULT 'default',
    ADD COLUMN external_taint jsonb;

ALTER TABLE public.agent_local_runs
    ADD CONSTRAINT agent_local_runs_context_kind_check CHECK (
        context_kind IS NULL OR context_kind IN ('room', 'task', 'look_around', 'document')
    ),
    ADD CONSTRAINT agent_local_runs_context_id_check CHECK (
        context_id IS NULL OR (length(context_id) >= 1 AND length(context_id) <= 256)
    ),
    ADD CONSTRAINT agent_local_runs_context_pair_check CHECK (
        (context_kind IS NULL) = (context_id IS NULL)
    ),
    ADD CONSTRAINT agent_local_runs_policy_mode_check CHECK (
        policy_mode IN ('default', 'read_only_sweep')
    ),
    ADD CONSTRAINT agent_local_runs_external_taint_check CHECK (
        external_taint IS NULL OR jsonb_typeof(external_taint) = 'object'
    );

ALTER TABLE public.work_items
    ADD COLUMN external_taint jsonb;

ALTER TABLE public.work_items
    ADD CONSTRAINT work_items_external_taint_check CHECK (
        external_taint IS NULL OR jsonb_typeof(external_taint) = 'object'
    );

CREATE TABLE public.agent_look_around_runs (
    run_id text PRIMARY KEY CHECK (length(run_id) >= 1 AND length(run_id) <= 256),
    tenant_id text NOT NULL,
    agent_actor_id text NOT NULL REFERENCES public.agent_registrations(actor_id) ON DELETE CASCADE,
    agent_management_id text NOT NULL,
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
    policy_mode text NOT NULL DEFAULT 'read_only_sweep' CHECK (policy_mode = 'read_only_sweep'),
    assignment_revision bigint NOT NULL CHECK (assignment_revision >= 1),
    started_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT agent_look_around_runs_terminal_check CHECK (
        (status IN ('queued', 'running') AND finished_at IS NULL) OR
        (status IN ('succeeded', 'failed', 'canceled') AND finished_at IS NOT NULL)
    )
);

CREATE INDEX idx_agent_look_around_runs_active
    ON public.agent_look_around_runs (tenant_id, agent_actor_id, status)
    WHERE status IN ('queued', 'running');

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.populate_agent_local_run_security_context()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_ctx record;
    v_work_taint jsonb;
    v_link record;
    v_agent_name text;
    v_asker_name text;
BEGIN
    SELECT context.tenant_id,
           context.agent_actor_id,
           context.context_kind,
           context.room_id,
           context.task_id,
           context.document_id
    INTO v_ctx
    FROM public.agent_execution_contexts context
    WHERE context.context_key = NEW.context_key;

    IF FOUND THEN
        IF NEW.context_kind IS NULL THEN
            IF v_ctx.context_kind = 'meta' AND v_ctx.room_id IS NOT NULL THEN
                NEW.context_kind := 'room';
                NEW.context_id := v_ctx.room_id;
            ELSIF v_ctx.context_kind = 'alter_ego' AND v_ctx.task_id IS NOT NULL THEN
                NEW.context_kind := 'task';
                NEW.context_id := v_ctx.task_id;
            ELSIF v_ctx.context_kind = 'document' AND v_ctx.document_id IS NOT NULL THEN
                NEW.context_kind := 'document';
                NEW.context_id := v_ctx.document_id;
            END IF;
        END IF;

        IF NEW.external_taint IS NULL THEN
            IF NEW.context_kind = 'task' AND NEW.context_id IS NOT NULL THEN
                SELECT item.external_taint
                INTO v_work_taint
                FROM public.work_items item
                WHERE item.id = NEW.context_id
                  AND item.tenant_id = v_ctx.tenant_id
                  AND item.external_taint IS NOT NULL
                  AND COALESCE((item.external_taint ->> 'tainted')::boolean, false) = true;

                IF v_work_taint IS NOT NULL THEN
                    NEW.external_taint := v_work_taint;
                END IF;
            END IF;

            IF NEW.external_taint IS NULL AND NEW.context_kind IN ('room', 'task') AND NEW.context_id IS NOT NULL THEN
                SELECT link.id,
                       link.provider,
                       link.trigger_external_user_id,
                       link.trigger_display_name,
                       agent.display_name AS agent_display_name
                INTO v_link
                FROM public.external_conversation_links link
                JOIN public.actors agent
                  ON agent.id = link.agent_actor_id
                 AND agent.tenant_id = link.tenant_id
                WHERE link.tenant_id = v_ctx.tenant_id
                  AND link.agent_actor_id = v_ctx.agent_actor_id
                  AND link.triggered_by_owner = false
                  AND link.muted_at IS NULL
                  AND (
                      (NEW.context_kind = 'task' AND link.task_id = NEW.context_id)
                      OR (NEW.context_kind = 'room' AND link.room_id = NEW.context_id)
                  )
                ORDER BY link.updated_at DESC, link.id DESC
                LIMIT 1;

                IF FOUND THEN
                    v_asker_name := btrim(COALESCE(v_link.trigger_display_name, ''));
                    IF v_asker_name = '' THEN
                        v_asker_name := COALESCE(v_link.trigger_external_user_id, '');
                    END IF;
                    v_agent_name := COALESCE(v_link.agent_display_name, '');
                    NEW.external_taint := jsonb_build_object(
                        'tainted', true,
                        'provider', v_link.provider,
                        'link_id', v_link.id,
                        'asker_external_user_id', v_link.trigger_external_user_id,
                        'asker_display_name', v_asker_name,
                        'agent_display_name', v_agent_name
                    );
                END IF;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.guard_agent_local_run_security_context()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.context_kind IS NOT NULL
       AND (NEW.context_kind IS DISTINCT FROM OLD.context_kind
            OR NEW.context_id IS DISTINCT FROM OLD.context_id) THEN
        RAISE EXCEPTION 'agent_local_runs security context is immutable';
    END IF;

    IF OLD.policy_mode = 'read_only_sweep' AND NEW.policy_mode IS DISTINCT FROM OLD.policy_mode THEN
        RAISE EXCEPTION 'agent_local_runs read_only_sweep policy_mode is immutable';
    END IF;

    IF OLD.external_taint IS NOT NULL
       AND COALESCE((OLD.external_taint ->> 'tainted')::boolean, false) = true
       AND (NEW.external_taint IS NULL
            OR COALESCE((NEW.external_taint ->> 'tainted')::boolean, false) = false) THEN
        RAISE EXCEPTION 'agent_local_runs external_taint is immutable once tainted';
    END IF;

    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER agent_local_runs_populate_security_context
    BEFORE INSERT ON public.agent_local_runs
    FOR EACH ROW
    EXECUTE FUNCTION public.populate_agent_local_run_security_context();

CREATE TRIGGER agent_local_runs_guard_security_context
    BEFORE UPDATE ON public.agent_local_runs
    FOR EACH ROW
    EXECUTE FUNCTION public.guard_agent_local_run_security_context();

-- +goose Down
DROP TRIGGER IF EXISTS agent_local_runs_guard_security_context ON public.agent_local_runs;
DROP TRIGGER IF EXISTS agent_local_runs_populate_security_context ON public.agent_local_runs;
DROP FUNCTION IF EXISTS public.guard_agent_local_run_security_context();
DROP FUNCTION IF EXISTS public.populate_agent_local_run_security_context();
DROP TABLE IF EXISTS public.agent_look_around_runs;
ALTER TABLE public.work_items
    DROP CONSTRAINT IF EXISTS work_items_external_taint_check,
    DROP COLUMN IF EXISTS external_taint;
ALTER TABLE public.agent_local_runs
    DROP CONSTRAINT IF EXISTS agent_local_runs_external_taint_check,
    DROP CONSTRAINT IF EXISTS agent_local_runs_policy_mode_check,
    DROP CONSTRAINT IF EXISTS agent_local_runs_context_pair_check,
    DROP CONSTRAINT IF EXISTS agent_local_runs_context_id_check,
    DROP CONSTRAINT IF EXISTS agent_local_runs_context_kind_check,
    DROP COLUMN IF EXISTS external_taint,
    DROP COLUMN IF EXISTS policy_mode,
    DROP COLUMN IF EXISTS context_id,
    DROP COLUMN IF EXISTS context_kind;
