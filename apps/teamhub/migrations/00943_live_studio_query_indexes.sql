-- +goose Up
-- Hot-path indexes for Live Studio 15s snapshot polling and overnight timelapse
-- queries:
-- 1. work_item_activities(tenant_id, occurred_at DESC, id DESC) for timelapse
--    activity timeline and timelapse WorkItem candidate discovery.
-- 2. work_item_activities(tenant_id, kind, occurred_at DESC, id DESC) for 15s
--    snapshot handoff queries filtering kind = 'assignment_added'.
-- 3. agent_execution_contexts(tenant_id, agent_actor_id, context_key) for
--    snapshot/timelapse run and compaction lookups.
-- 4. agent_local_runs(context_key, finished_at DESC, run_id DESC) for Sargable
--    time-windowed run queries in snapshot and timelapse projections.

CREATE INDEX IF NOT EXISTS work_item_activities_tenant_occurred_idx
    ON public.work_item_activities (tenant_id, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS work_item_activities_tenant_kind_occurred_idx
    ON public.work_item_activities (tenant_id, kind, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS agent_execution_contexts_tenant_agent_idx
    ON public.agent_execution_contexts (tenant_id, agent_actor_id, context_key);

CREATE INDEX IF NOT EXISTS agent_local_runs_context_finished_idx
    ON public.agent_local_runs (context_key, finished_at DESC, run_id DESC)
    WHERE finished_at IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS public.agent_local_runs_context_finished_idx;
DROP INDEX IF EXISTS public.agent_execution_contexts_tenant_agent_idx;
DROP INDEX IF EXISTS public.work_item_activities_tenant_kind_occurred_idx;
DROP INDEX IF EXISTS public.work_item_activities_tenant_occurred_idx;
