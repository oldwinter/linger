-- +goose Up
-- Allow delegated Tasks with terminal non-running execution status (idle, failed,
-- canceled) to hold Work Item state='resolved' (with optional resolution), and
-- idempotently resolve historical delegated Tasks that finished cleanly
-- (task_execution_status='idle', task_execution_reason_code='run_succeeded')
-- without pending approval cards while leaving waiting/running/failed/canceled
-- Tasks untouched.

ALTER TABLE public.work_items
    DROP CONSTRAINT work_items_task_execution_projection_shape;

ALTER TABLE public.work_items
    ADD CONSTRAINT work_items_task_execution_projection_shape
        CHECK ((task_execution_status IS NULL) OR (
            (task_execution_status = ANY (ARRAY['running'::text, 'waiting_for_approval'::text, 'idle'::text, 'failed'::text, 'canceled'::text]))
            AND (
                (state = ANY (ARRAY['in_progress'::text, 'waiting'::text]) AND resolution IS NULL)
                OR (state = 'resolved'::text AND task_execution_status = ANY (ARRAY['idle'::text, 'failed'::text, 'canceled'::text]))
            )
        ));

UPDATE public.work_items AS wi
SET state = 'resolved',
    resolution = 'completed',
    wait_reason = NULL,
    wake_source = NULL,
    snoozed_until = NULL,
    version = wi.version + 1,
    updated_at = GREATEST(wi.updated_at, COALESCE(wi.task_execution_updated_at, now()))
WHERE wi.kind = 'task'
  AND wi.task_execution_generation IS NOT NULL
  AND wi.state = 'in_progress'
  AND wi.task_execution_status = 'idle'
  AND wi.task_execution_reason_code = 'run_succeeded'
  AND NOT EXISTS (
      SELECT 1
      FROM public.decisions AS d
      WHERE d.tenant_id = wi.tenant_id
        AND d.alter_ego_task_id = wi.id
        AND d.status = 'pending'
        AND d.kind NOT IN (
            'connection_auth',
            'provider_key',
            'browser_connection',
            'computer_permission',
            'document_access',
            'search_key'
        )
  );

-- +goose Down
UPDATE public.work_items
SET state = 'in_progress',
    resolution = NULL,
    wait_reason = NULL,
    wake_source = NULL,
    snoozed_until = NULL
WHERE kind = 'task'
  AND task_execution_generation IS NOT NULL
  AND state = 'resolved';

ALTER TABLE public.work_items
    DROP CONSTRAINT work_items_task_execution_projection_shape;

ALTER TABLE public.work_items
    ADD CONSTRAINT work_items_task_execution_projection_shape
        CHECK ((task_execution_status IS NULL) OR (
            (task_execution_status = ANY (ARRAY['running'::text, 'waiting_for_approval'::text, 'idle'::text, 'failed'::text, 'canceled'::text]))
            AND (state = ANY (ARRAY['in_progress'::text, 'waiting'::text]))
            AND (resolution IS NULL)
        ));
