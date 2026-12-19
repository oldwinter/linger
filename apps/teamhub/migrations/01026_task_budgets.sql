-- +goose Up
CREATE TABLE public.task_budgets (
    root_task_id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    unit text NOT NULL CHECK (unit IN ('tokens', 'seconds')),
    ceiling bigint NOT NULL CHECK (ceiling BETWEEN 1 AND 1000000000000),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    ended boolean NOT NULL DEFAULT false,
    UNIQUE (root_task_id, tenant_id),
    FOREIGN KEY (root_task_id, tenant_id) REFERENCES public.work_items(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

-- Moving a Task later must not refund its usage or bypass the gate.
CREATE TABLE public.task_budget_members (
    task_id text PRIMARY KEY,
    tenant_id text NOT NULL,
    root_task_id text NOT NULL,
    paused_at timestamptz,
    paused_attempt_id text,
    CHECK ((paused_at IS NULL) = (paused_attempt_id IS NULL)),
    FOREIGN KEY (task_id, tenant_id) REFERENCES public.work_items(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (root_task_id, tenant_id) REFERENCES public.task_budgets(root_task_id, tenant_id) ON DELETE CASCADE
);
CREATE INDEX task_budget_members_root ON public.task_budget_members(root_task_id, task_id);
CREATE INDEX agent_execution_contexts_budget_task ON public.agent_execution_contexts(tenant_id, task_id)
    WHERE context_kind = 'alter_ego';

-- +goose Down
DROP INDEX public.agent_execution_contexts_budget_task;
DROP TABLE public.task_budget_members;
DROP TABLE public.task_budgets;
