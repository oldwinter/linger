-- +goose NO TRANSACTION
-- +goose Up
-- Eliminate document_text.sync Serializable (40001) conflicts and hot-path
-- hydration / presentation-event scan bottlenecks (oldwinter/linger#2333):
-- 1. Deduplicate unattempted pending document_text.sync River jobs and enforce
--    uniqueness via a non-blocking partial unique index + ON CONFLICT DO NOTHING
--    in enqueue_document_text_sync, eliminating the unindexed WHERE NOT EXISTS
--    scan on river_job that caused SIREAD rw-antidependency cycles under
--    pgx.Serializable. Restricting the index predicate to attempted_at IS NULL
--    ensures River's Snooze, Scheduler, and Rescuer transitions on previously
--    attempted rows can never hit 23505 unique violations.
-- 2. Partial and covering indexes for message hydration:
--    - messages_room_visible_created_idx (ListMessagesForRoomAccount)
--    - messages_agent_runtime_mentioned_id_idx (ListRoutineMessageNames)
--    - messages_with_attachments_id_idx (ListMessageAttachments)
--    - room_events_routine_fired_idx and room_events_routine_created_idx
--      (ListRoutineMessageNames)
--    - document_context_bindings_active_room_source_idx
--      (ListMessageAttachments)
-- 3. Composite index on agent_runtime_status_events (local_run_id, event_type,
--    event_ordinal DESC) for presentation-events/offer, GetAgentRunStatus,
--    GetLatestAgentRuntimeGoalStateEventForRun, and usage telemetry lookups.

DELETE FROM public.river_job job
USING (
    SELECT id,
           row_number() OVER (
               PARTITION BY args ->> 'document_id'
               ORDER BY scheduled_at ASC, id ASC
           ) AS rn
    FROM public.river_job
    WHERE kind = 'document_text.sync'::text
      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
      AND attempted_at IS NULL
) dup
WHERE job.id = dup.id
  AND dup.rn > 1;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS river_job_document_text_sync_pending_idx
    ON public.river_job ((args ->> 'document_id'))
    WHERE kind = 'document_text.sync'::text
      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
      AND attempted_at IS NULL;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO river_job(kind, queue, args, max_attempts)
    VALUES ('document_text.sync', 'indexing', jsonb_build_object('document_id', target_document_id), 6)
    ON CONFLICT ((args ->> 'document_id'))
    WHERE kind = 'document_text.sync'::text
      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
      AND attempted_at IS NULL
    DO NOTHING;
    IF FOUND THEN
        PERFORM notify_river_queue('indexing');
    END IF;
END $$;
-- +goose StatementEnd

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_room_visible_created_idx
    ON public.messages (room_id, created_at DESC, id DESC)
    WHERE message_kind NOT IN ('agent_runtime'::text, 'task_terminal_notice'::text);

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_agent_runtime_mentioned_id_idx
    ON public.messages (room_id, id)
    INCLUDE (tenant_id, room_seq)
    WHERE message_kind = 'agent_runtime'::text
      AND mentioned_actor_ids <> '{}'::text[];

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_with_attachments_id_idx
    ON public.messages (id)
    WHERE attachments <> '[]'::jsonb;

CREATE INDEX CONCURRENTLY IF NOT EXISTS room_events_routine_fired_idx
    ON public.room_events (tenant_id, room_id, room_seq)
    WHERE event_type = 'routine.changed'::text
      AND (payload ->> 'change_kind') = 'fired'::text;

CREATE INDEX CONCURRENTLY IF NOT EXISTS room_events_routine_created_idx
    ON public.room_events (tenant_id, room_id, resource_id, actor_id, room_seq)
    WHERE event_type = 'routine.changed'::text
      AND (payload ->> 'change_kind') = 'created'::text;

CREATE INDEX CONCURRENTLY IF NOT EXISTS document_context_bindings_active_room_source_idx
    ON public.document_context_bindings (tenant_id, document_id, created_at, id)
    INCLUDE (room_id)
    WHERE status = 'active'::text
      AND binding_kind = 'room'::text;

CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_runtime_status_events_run_type_ordinal_idx
    ON public.agent_runtime_status_events (local_run_id, event_type, event_ordinal DESC);

-- +goose Down
-- Restore the original enqueue_document_text_sync definition before dropping
-- the partial unique index referenced by ON CONFLICT.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO river_job(kind, queue, args, max_attempts)
    SELECT 'document_text.sync', 'indexing', jsonb_build_object('document_id', target_document_id), 6
    WHERE NOT EXISTS (
        SELECT 1 FROM river_job job
        WHERE job.kind = 'document_text.sync'
          AND job.state IN ('available', 'scheduled')
          AND job.args->>'document_id' = target_document_id);
    IF FOUND THEN
        PERFORM notify_river_queue('indexing');
    END IF;
END $$;
-- +goose StatementEnd

DROP INDEX CONCURRENTLY IF EXISTS public.agent_runtime_status_events_run_type_ordinal_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.document_context_bindings_active_room_source_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.room_events_routine_created_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.room_events_routine_fired_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.messages_with_attachments_id_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.messages_agent_runtime_mentioned_id_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.messages_room_visible_created_idx;
DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx;
