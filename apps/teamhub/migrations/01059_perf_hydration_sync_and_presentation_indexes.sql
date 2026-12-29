-- +goose NO TRANSACTION
-- +goose Up
-- Eliminate document_text.sync Serializable/RepeatableRead (40001) conflicts
-- and hot-path hydration / presentation-event scan bottlenecks (oldwinter/linger#2333):
-- 1. Serialize concurrent 01058 enqueue_document_text_sync callers via an
--    advisory-locked transitional body before deduplicating unattempted pending
--    rows safely (re-checking state and attempted_at on the outer DELETE so an
--    actively claimed running job can never be deleted under EvalPlanQual).
-- 2. Drop any leftover INVALID (indisvalid = false) remnants of 01059 indexes
--    left by an interrupted prior run, build all 8 indexes CONCURRENTLY, and
--    verify indisvalid = true on every index before switching
--    enqueue_document_text_sync to its lock-free unique_violation handler
--    (which avoids partial-index ON CONFLICT 40001 errors under synchronized
--    REPEATABLE READ and SERIALIZABLE snapshots).
-- 3. Partial and covering indexes for message hydration and status events:
--    - messages_room_visible_created_idx (ListMessagesForRoomAccount; uses
--      IS TRUE predicate so SearchTenantMessagesForAccount keeps its Backward
--      messages_room_created_idx plan invariant from #2720 / 01058)
--    - messages_agent_runtime_mentioned_id_idx (ListRoutineMessageNames)
--    - messages_with_attachments_id_idx (ListMessageAttachments)
--    - room_events_routine_fired_idx and room_events_routine_created_idx
--      (ListRoutineMessageNames)
--    - document_context_bindings_active_room_source_idx
--      (ListMessageAttachments)
--    - agent_runtime_status_events_run_type_ordinal_idx
--      (presentation-events/offer, goal_state, usage telemetry)

-- Step 1: Serialize concurrent 01058 enqueue_document_text_sync writers while
-- deduplicating and building river_job_document_text_sync_pending_idx.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('document_text.sync:' || target_document_id, 0));
    INSERT INTO river_job(kind, queue, args, max_attempts)
    SELECT 'document_text.sync', 'indexing', jsonb_build_object('document_id', target_document_id), 6
    WHERE NOT EXISTS (
        SELECT 1 FROM river_job job
        WHERE job.kind = 'document_text.sync'
          AND job.state IN ('available', 'scheduled')
          AND job.attempted_at IS NULL
          AND job.args ->> 'document_id' = target_document_id);
    IF FOUND THEN
        PERFORM notify_river_queue('indexing');
    END IF;
END $$;
-- +goose StatementEnd

-- Step 2: Deduplicate unattempted pending document_text.sync jobs safely.
-- Re-checking kind, state, and attempted_at on the outer DELETE ensures
-- PostgreSQL EvalPlanQual skips any row River claimed into 'running' while
-- DELETE waited for its row lock.
WITH dup AS (
    SELECT id
    FROM (
        SELECT id,
               row_number() OVER (
                   PARTITION BY args ->> 'document_id'
                   ORDER BY scheduled_at ASC, id ASC
               ) AS rn
        FROM public.river_job
        WHERE kind = 'document_text.sync'::text
          AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
          AND attempted_at IS NULL
    ) ranked
    WHERE rn > 1
)
DELETE FROM public.river_job AS job
USING dup
WHERE job.id = dup.id
  AND job.kind = 'document_text.sync'::text
  AND job.state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
  AND job.attempted_at IS NULL;

-- Step 3: Self-heal any INVALID (indisvalid = false) remnants of 01059 indexes
-- left behind by an interrupted or conflicting prior CONCURRENTLY build so
-- CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS never silently succeeds
-- over an unusable index.
-- +goose StatementBegin
DO $$
DECLARE
    rec record;
    idx_oid oid;
    tbl_oid oid;
BEGIN
    FOR rec IN
        SELECT * FROM (VALUES
            ('public.river_job_document_text_sync_pending_idx', 'public.river_job'),
            ('public.messages_room_visible_created_idx', 'public.messages'),
            ('public.messages_agent_runtime_mentioned_id_idx', 'public.messages'),
            ('public.messages_with_attachments_id_idx', 'public.messages'),
            ('public.room_events_routine_fired_idx', 'public.room_events'),
            ('public.room_events_routine_created_idx', 'public.room_events'),
            ('public.document_context_bindings_active_room_source_idx', 'public.document_context_bindings'),
            ('public.agent_runtime_status_events_run_type_ordinal_idx', 'public.agent_runtime_status_events')
        ) AS t(idx_name, tbl_name)
    LOOP
        idx_oid := to_regclass(rec.idx_name);
        tbl_oid := to_regclass(rec.tbl_name);
        IF idx_oid IS NOT NULL AND EXISTS (
            SELECT 1
            FROM pg_class c
            JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.oid = idx_oid
              AND c.relkind = 'i'
              AND tbl_oid IS NOT NULL
              AND i.indrelid = tbl_oid
              AND NOT i.indisvalid
        ) THEN
            EXECUTE 'DROP INDEX ' || rec.idx_name;
        END IF;
    END LOOP;
END $$;
-- +goose StatementEnd

-- Step 4: Build all 8 indexes non-blockingly.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS river_job_document_text_sync_pending_idx
    ON public.river_job ((args ->> 'document_id'))
    WHERE kind = 'document_text.sync'::text
      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
      AND attempted_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_room_visible_created_idx
    ON public.messages (room_id, created_at DESC, id DESC)
    WHERE (message_kind NOT IN ('agent_runtime'::text, 'task_terminal_notice'::text)) IS TRUE;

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

-- Step 5: Fail closed if any 01059 index is missing or invalid so Goose can
-- never record 01059 applied over an unusable index.
-- +goose StatementBegin
DO $$
DECLARE
    rec record;
    idx_oid oid;
    tbl_oid oid;
BEGIN
    FOR rec IN
        SELECT * FROM (VALUES
            ('public.river_job_document_text_sync_pending_idx', 'public.river_job'),
            ('public.messages_room_visible_created_idx', 'public.messages'),
            ('public.messages_agent_runtime_mentioned_id_idx', 'public.messages'),
            ('public.messages_with_attachments_id_idx', 'public.messages'),
            ('public.room_events_routine_fired_idx', 'public.room_events'),
            ('public.room_events_routine_created_idx', 'public.room_events'),
            ('public.document_context_bindings_active_room_source_idx', 'public.document_context_bindings'),
            ('public.agent_runtime_status_events_run_type_ordinal_idx', 'public.agent_runtime_status_events')
        ) AS t(idx_name, tbl_name)
    LOOP
        idx_oid := to_regclass(rec.idx_name);
        tbl_oid := to_regclass(rec.tbl_name);
        IF idx_oid IS NULL OR NOT EXISTS (
            SELECT 1
            FROM pg_class c
            JOIN pg_index i ON i.indexrelid = c.oid
            WHERE c.oid = idx_oid
              AND c.relkind = 'i'
              AND tbl_oid IS NOT NULL
              AND i.indrelid = tbl_oid
              AND i.indisvalid
        ) THEN
            RAISE EXCEPTION 'migration 01059 index % is missing or invalid', rec.idx_name;
        END IF;
    END LOOP;
END $$;
-- +goose StatementEnd

-- Step 6: Switch enqueue_document_text_sync to the final lock-free unique-index
-- path. Catching unique_violation specifically on
-- river_job_document_text_sync_pending_idx avoids partial-index ON CONFLICT
-- EvalPlanQual 40001 failures under synchronized REPEATABLE READ and
-- SERIALIZABLE snapshots while preserving zero SIREAD scans on river_job.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    v_constraint text;
BEGIN
    BEGIN
        INSERT INTO river_job(kind, queue, args, max_attempts)
        VALUES ('document_text.sync', 'indexing', jsonb_build_object('document_id', target_document_id), 6);
        PERFORM notify_river_queue('indexing');
    EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint <> 'river_job_document_text_sync_pending_idx' THEN
            RAISE;
        END IF;
    END;
END $$;
-- +goose StatementEnd

-- +goose Down
-- Restore the original enqueue_document_text_sync definition before dropping
-- the partial unique index so concurrent callers never observe missing dedup.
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
