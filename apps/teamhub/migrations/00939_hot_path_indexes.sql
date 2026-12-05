-- +goose Up
-- Empirical hot-path indexes identified via PostgreSQL EXPLAIN audit across
-- recent migrations (00935-00938) and 5s room-activity polling:
-- 1. ListTenantRunningTasks / ListRoomRunningTasks / ListCoordinatorActiveTasks
--    on work_items (avoids repeated tenant-wide scans + sort across resolved tasks).
-- 2. ListWorkItemsForHuman / ListWorkItemsForAgent active/completed state-filtered
--    cursor pagination on work_items (avoids scanning resolved rows after 00935).
-- 3. revoke_agent_run_tokens_on_run_terminal trigger (WHERE run_id = NEW.run_id
--    AND revoked_at IS NULL) on agent_run_tokens.
-- 4. RevokeAgent / RevokeRunTokens (WHERE agent_management_id = $1 AND revoked_at IS NULL)
--    on agent_run_tokens.

CREATE INDEX IF NOT EXISTS work_items_tenant_running_tasks_idx
    ON public.work_items (tenant_id, created_at, id)
    WHERE kind = 'task'::text
      AND archived_at IS NULL
      AND task_execution_status IN ('running'::text, 'waiting_for_approval'::text);

CREATE INDEX IF NOT EXISTS work_items_tenant_state_updated_idx
    ON public.work_items (tenant_id, state, updated_at DESC, id DESC)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS agent_run_tokens_active_run_id_idx
    ON public.agent_run_tokens (run_id)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS agent_run_tokens_active_agent_mgmt_idx
    ON public.agent_run_tokens (agent_management_id)
    WHERE revoked_at IS NULL;

-- +goose Down
DROP INDEX IF EXISTS public.agent_run_tokens_active_agent_mgmt_idx;
DROP INDEX IF EXISTS public.agent_run_tokens_active_run_id_idx;
DROP INDEX IF EXISTS public.work_items_tenant_state_updated_idx;
DROP INDEX IF EXISTS public.work_items_tenant_running_tasks_idx;
