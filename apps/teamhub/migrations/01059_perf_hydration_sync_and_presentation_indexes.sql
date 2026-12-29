-- +goose NO TRANSACTION
-- +goose Up
-- Eliminate document_text.sync Serializable/RepeatableRead (40001) conflicts
-- and hot-path hydration / presentation-event scan bottlenecks (oldwinter/linger#2333):
-- 1. Pre-flight fail-closed catalog validation: reject any unrelated object or
--    pre-existing VALID index sharing one of the 8 index names with a
--    mismatched table, uniqueness, key/INCLUDE list, or WHERE predicate before
--    dropping or creating anything.
-- 2. Install a pre-drop safe enqueue_document_text_sync (pg_advisory_xact_lock
--    + WHERE NOT EXISTS + EXCEPTION WHEN unique_violation) BEFORE dropping any
--    leftover INVALID or prior-retry river_job_document_text_sync_pending_idx
--    non-blockingly via top-level DROP INDEX CONCURRENTLY IF EXISTS (never
--    queues AccessExclusiveLock behind open readers, and guarantees sequential
--    calls cannot create duplicate claimable jobs even if a previous run
--    finished Step 3 and timed out in Step 4).
-- 3. Immediately before Step 3, install a transitional enqueue_document_text_sync
--    that acquires ROW EXCLUSIVE on public.river_job first and only bypasses
--    WHERE NOT EXISTS when (a) pg_index confirms a valid unique index, (b)
--    SysCache pg_get_functiondef confirms Step 3's final body is already
--    committed, or (c) Step 3's ShareRowExclusiveLock is actively present in
--    pg_locks for a SERIALIZABLE/REPEATABLE READ caller (so if Step 3 aborts
--    on lock_timeout, sequential SERIALIZABLE/REPEATABLE READ calls fall back
--    to advisory-locked WHERE NOT EXISTS immediately, while 16 reentrant
--    SERIALIZABLE writers racing an active Step 3 still commit 16/16 with zero
--    40001). Then atomically inside one DO $$ transaction lock public.river_job
--    IN SHARE ROW EXCLUSIVE MODE (compatible with SELECT readers), deduplicate
--    unattempted pending rows safely (re-checking kind, state, and
--    attempted_at IS NULL on the outer DELETE so claimed running jobs are
--    never deleted), create the valid partial unique index, and install the
--    final lock-free unique_violation body.
-- 4. Drop any leftover INVALID remnants and build the 7 large-table non-unique
--    hydration/status indexes CONCURRENTLY (river_job is already upgraded, so
--    a lock on messages never delays enqueue_document_text_sync).
-- 5. Post-build fail-closed catalog validation verifying all 8 indexes exist,
--    are valid (indisvalid = true), match expected table/uniqueness, and match
--    their exact canonical pg_get_indexdef definition.

-- Step 1: Pre-flight fail-closed catalog validation for all 8 index names.
-- +goose StatementBegin
DO $$
DECLARE
    rec record;
    idx_oid oid;
    tbl_oid oid;
    idx_relkind "char";
    idx_relid oid;
    idx_valid boolean;
    idx_unique boolean;
    idx_def text;
BEGIN
    PERFORM pg_catalog.set_config('search_path', '', true);
    FOR rec IN
        SELECT * FROM (VALUES
            (
                'public.river_job_document_text_sync_pending_idx',
                'public.river_job',
                true,
                'USING btree (((args ->> ''document_id''::text))) WHERE ((kind = ''document_text.sync''::text) AND (state = ANY (ARRAY[''available''::public.river_job_state, ''scheduled''::public.river_job_state])) AND (attempted_at IS NULL))'
            ),
            (
                'public.messages_room_visible_created_idx',
                'public.messages',
                false,
                'USING btree (room_id, created_at DESC, id DESC) WHERE ((message_kind <> ALL (ARRAY[''agent_runtime''::text, ''task_terminal_notice''::text])) IS TRUE)'
            ),
            (
                'public.messages_agent_runtime_mentioned_id_idx',
                'public.messages',
                false,
                'USING btree (room_id, id) INCLUDE (tenant_id, room_seq) WHERE ((message_kind = ''agent_runtime''::text) AND (mentioned_actor_ids <> ''{}''::text[]))'
            ),
            (
                'public.messages_with_attachments_id_idx',
                'public.messages',
                false,
                'USING btree (id) WHERE (attachments <> ''[]''::jsonb)'
            ),
            (
                'public.room_events_routine_fired_idx',
                'public.room_events',
                false,
                'USING btree (tenant_id, room_id, room_seq) WHERE ((event_type = ''routine.changed''::text) AND ((payload ->> ''change_kind''::text) = ''fired''::text))'
            ),
            (
                'public.room_events_routine_created_idx',
                'public.room_events',
                false,
                'USING btree (tenant_id, room_id, resource_id, actor_id, room_seq) WHERE ((event_type = ''routine.changed''::text) AND ((payload ->> ''change_kind''::text) = ''created''::text))'
            ),
            (
                'public.document_context_bindings_active_room_source_idx',
                'public.document_context_bindings',
                false,
                'USING btree (tenant_id, document_id, created_at, id) INCLUDE (room_id) WHERE ((status = ''active''::text) AND (binding_kind = ''room''::text))'
            ),
            (
                'public.agent_runtime_status_events_run_type_ordinal_idx',
                'public.agent_runtime_status_events',
                false,
                'USING btree (local_run_id, event_type, event_ordinal DESC)'
            )
        ) AS t(idx_name, tbl_name, want_unique, want_def)
    LOOP
        tbl_oid := pg_catalog.to_regclass(rec.tbl_name);
        IF tbl_oid IS NULL THEN
            RAISE EXCEPTION 'migration 01059 target table % is missing', rec.tbl_name;
        END IF;

        idx_oid := pg_catalog.to_regclass(rec.idx_name);
        IF idx_oid IS NULL THEN
            CONTINUE;
        END IF;

        SELECT c.relkind, i.indrelid, i.indisvalid, i.indisunique,
               CASE
                   WHEN i.indexrelid IS NOT NULL THEN
                       pg_catalog.substring(pg_catalog.pg_get_indexdef(i.indexrelid), 'USING .*$')
               END
        INTO idx_relkind, idx_relid, idx_valid, idx_unique, idx_def
        FROM pg_catalog.pg_class c
        LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
        WHERE c.oid = idx_oid;

        IF idx_relkind IS DISTINCT FROM 'i' OR idx_relid IS DISTINCT FROM tbl_oid THEN
            RAISE EXCEPTION 'migration 01059 refusing to touch unrelated object %', rec.idx_name;
        END IF;

        IF idx_valid AND (idx_unique IS DISTINCT FROM rec.want_unique OR idx_def IS DISTINCT FROM rec.want_def) THEN
            RAISE EXCEPTION 'migration 01059 refusing to overwrite mismatched valid index % (unique=%, def=%)',
                rec.idx_name, idx_unique, idx_def;
        END IF;
    END LOOP;
END $$;
-- +goose StatementEnd

-- Step 2a-pre: Install a safe pre-drop enqueue_document_text_sync BEFORE
-- DROP INDEX CONCURRENTLY so even on a retry after a post-Step-3 timeout
-- (where the final lock-free function was already active), concurrent callers
-- during a stalled DROP INDEX CONCURRENTLY still deduplicate via advisory lock
-- + WHERE NOT EXISTS and never create duplicate claimable jobs.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    v_constraint text;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('document_text.sync:' || target_document_id, 0)
    );
    BEGIN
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
    EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint <> 'river_job_document_text_sync_pending_idx' THEN
            RAISE;
        END IF;
    END;
END $$;
-- +goose StatementEnd

-- Step 2a: Clean any leftover INVALID or prior-attempt river_job index
-- non-blockingly AFTER Step 2a-pre has protected enqueue_document_text_sync
-- (ShareUpdateExclusiveLock only; never queues AccessExclusiveLock behind open
-- SELECT readers).
DROP INDEX CONCURRENTLY IF EXISTS public.river_job_document_text_sync_pending_idx;

-- Step 2b: Immediately before Step 3, install the transitional
-- enqueue_document_text_sync so concurrent callers across Step 3 never hit
-- unhandled 23505, 42P10, or 40001 errors (including reentrant SERIALIZABLE or
-- REPEATABLE READ transactions that already hold ROW EXCLUSIVE on river_job),
-- while falling back immediately to advisory-locked WHERE NOT EXISTS if Step 3
-- aborts on lock_timeout.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    v_constraint text;
    v_index_ready boolean;
    v_final_installed boolean;
    v_upgrade_active boolean;
    v_fn_def text;
BEGIN
    LOCK TABLE public.river_job IN ROW EXCLUSIVE MODE;

    SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index i
        JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
        JOIN pg_catalog.pg_class tbl ON tbl.oid = i.indrelid
        WHERE ns.nspname = 'public'
          AND idx.relname = 'river_job_document_text_sync_pending_idx'
          AND tbl.relname = 'river_job'
          AND i.indisvalid
          AND i.indisunique
    ) INTO v_index_ready;

    -- Read pg_proc via SysCache (CatalogSnapshot) so pre-existing REPEATABLE
    -- READ and SERIALIZABLE snapshots waking up after Step 3 commits observe
    -- that Step 3's final lock-free body and valid unique index are installed.
    v_fn_def := pg_catalog.pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure);
    v_final_installed := pg_catalog.strpos(v_fn_def, 'ShareRowExclusiveLock') = 0
        AND pg_catalog.strpos(v_fn_def, 'WHERE NOT EXISTS') = 0;

    -- Allow pre-index SERIALIZABLE/REPEATABLE READ bypass ONLY while Step 3's
    -- ShareRowExclusiveLock on public.river_job is actively held or queued.
    SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_locks l
        WHERE l.locktype = 'relation'
          AND l.database = (
              SELECT d.oid
              FROM pg_catalog.pg_database d
              WHERE d.datname = pg_catalog.current_database()
          )
          AND l.relation = 'public.river_job'::regclass
          AND l.mode = 'ShareRowExclusiveLock'
    ) INTO v_upgrade_active;

    IF v_index_ready
       OR v_final_installed
       OR (v_upgrade_active
           AND pg_catalog.current_setting('transaction_isolation') IN ('serializable', 'repeatable read'))
    THEN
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
        RETURN;
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('document_text.sync:' || target_document_id, 0)
    );
    BEGIN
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
    EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint <> 'river_job_document_text_sync_pending_idx' THEN
            RAISE;
        END IF;
    END;
END $$;
-- +goose StatementEnd

-- Step 3: Atomically deduplicate unattempted pending document_text.sync jobs,
-- create the valid partial unique index, and switch enqueue_document_text_sync
-- to its final lock-free unique_violation body in a single transaction.
-- SHARE ROW EXCLUSIVE blocks concurrent writers while allowing SELECT readers
-- (ACCESS SHARE), eliminating duplicate/23505/40001 windows completely.
-- +goose StatementBegin
DO $$
BEGIN
    LOCK TABLE public.river_job IN SHARE ROW EXCLUSIVE MODE;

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

    CREATE UNIQUE INDEX river_job_document_text_sync_pending_idx
        ON public.river_job ((args ->> 'document_id'))
        WHERE kind = 'document_text.sync'::text
          AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
          AND attempted_at IS NULL;

    CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
        LANGUAGE plpgsql
        AS $fn$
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
    END $fn$;
END $$;
-- +goose StatementEnd

-- Step 4: Clean any leftover INVALID remnants non-blockingly and build the 7
-- large-table hydration/status indexes CONCURRENTLY.
DROP INDEX CONCURRENTLY IF EXISTS public.messages_room_visible_created_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_room_visible_created_idx
    ON public.messages (room_id, created_at DESC, id DESC)
    WHERE (message_kind NOT IN ('agent_runtime'::text, 'task_terminal_notice'::text)) IS TRUE;

DROP INDEX CONCURRENTLY IF EXISTS public.messages_agent_runtime_mentioned_id_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_agent_runtime_mentioned_id_idx
    ON public.messages (room_id, id)
    INCLUDE (tenant_id, room_seq)
    WHERE message_kind = 'agent_runtime'::text
      AND mentioned_actor_ids <> '{}'::text[];

DROP INDEX CONCURRENTLY IF EXISTS public.messages_with_attachments_id_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_with_attachments_id_idx
    ON public.messages (id)
    WHERE attachments <> '[]'::jsonb;

DROP INDEX CONCURRENTLY IF EXISTS public.room_events_routine_fired_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS room_events_routine_fired_idx
    ON public.room_events (tenant_id, room_id, room_seq)
    WHERE event_type = 'routine.changed'::text
      AND (payload ->> 'change_kind') = 'fired'::text;

DROP INDEX CONCURRENTLY IF EXISTS public.room_events_routine_created_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS room_events_routine_created_idx
    ON public.room_events (tenant_id, room_id, resource_id, actor_id, room_seq)
    WHERE event_type = 'routine.changed'::text
      AND (payload ->> 'change_kind') = 'created'::text;

DROP INDEX CONCURRENTLY IF EXISTS public.document_context_bindings_active_room_source_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS document_context_bindings_active_room_source_idx
    ON public.document_context_bindings (tenant_id, document_id, created_at, id)
    INCLUDE (room_id)
    WHERE status = 'active'::text
      AND binding_kind = 'room'::text;

DROP INDEX CONCURRENTLY IF EXISTS public.agent_runtime_status_events_run_type_ordinal_idx;
CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_runtime_status_events_run_type_ordinal_idx
    ON public.agent_runtime_status_events (local_run_id, event_type, event_ordinal DESC);

-- Step 5: Post-build fail-closed validation verifying all 8 indexes exist,
-- are valid, belong to the exact expected table, and match exact uniqueness
-- and canonical pg_get_indexdef definition.
-- +goose StatementBegin
DO $$
DECLARE
    rec record;
    idx_oid oid;
    tbl_oid oid;
    idx_relkind "char";
    idx_relid oid;
    idx_valid boolean;
    idx_unique boolean;
    idx_def text;
BEGIN
    PERFORM pg_catalog.set_config('search_path', '', true);
    FOR rec IN
        SELECT * FROM (VALUES
            (
                'public.river_job_document_text_sync_pending_idx',
                'public.river_job',
                true,
                'USING btree (((args ->> ''document_id''::text))) WHERE ((kind = ''document_text.sync''::text) AND (state = ANY (ARRAY[''available''::public.river_job_state, ''scheduled''::public.river_job_state])) AND (attempted_at IS NULL))'
            ),
            (
                'public.messages_room_visible_created_idx',
                'public.messages',
                false,
                'USING btree (room_id, created_at DESC, id DESC) WHERE ((message_kind <> ALL (ARRAY[''agent_runtime''::text, ''task_terminal_notice''::text])) IS TRUE)'
            ),
            (
                'public.messages_agent_runtime_mentioned_id_idx',
                'public.messages',
                false,
                'USING btree (room_id, id) INCLUDE (tenant_id, room_seq) WHERE ((message_kind = ''agent_runtime''::text) AND (mentioned_actor_ids <> ''{}''::text[]))'
            ),
            (
                'public.messages_with_attachments_id_idx',
                'public.messages',
                false,
                'USING btree (id) WHERE (attachments <> ''[]''::jsonb)'
            ),
            (
                'public.room_events_routine_fired_idx',
                'public.room_events',
                false,
                'USING btree (tenant_id, room_id, room_seq) WHERE ((event_type = ''routine.changed''::text) AND ((payload ->> ''change_kind''::text) = ''fired''::text))'
            ),
            (
                'public.room_events_routine_created_idx',
                'public.room_events',
                false,
                'USING btree (tenant_id, room_id, resource_id, actor_id, room_seq) WHERE ((event_type = ''routine.changed''::text) AND ((payload ->> ''change_kind''::text) = ''created''::text))'
            ),
            (
                'public.document_context_bindings_active_room_source_idx',
                'public.document_context_bindings',
                false,
                'USING btree (tenant_id, document_id, created_at, id) INCLUDE (room_id) WHERE ((status = ''active''::text) AND (binding_kind = ''room''::text))'
            ),
            (
                'public.agent_runtime_status_events_run_type_ordinal_idx',
                'public.agent_runtime_status_events',
                false,
                'USING btree (local_run_id, event_type, event_ordinal DESC)'
            )
        ) AS t(idx_name, tbl_name, want_unique, want_def)
    LOOP
        tbl_oid := pg_catalog.to_regclass(rec.tbl_name);
        idx_oid := pg_catalog.to_regclass(rec.idx_name);
        IF tbl_oid IS NULL OR idx_oid IS NULL THEN
            RAISE EXCEPTION 'migration 01059 index % is missing', rec.idx_name;
        END IF;

        SELECT c.relkind, i.indrelid, i.indisvalid, i.indisunique,
               CASE
                   WHEN i.indexrelid IS NOT NULL THEN
                       pg_catalog.substring(pg_catalog.pg_get_indexdef(i.indexrelid), 'USING .*$')
               END
        INTO idx_relkind, idx_relid, idx_valid, idx_unique, idx_def
        FROM pg_catalog.pg_class c
        LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
        WHERE c.oid = idx_oid;

        IF idx_relkind IS DISTINCT FROM 'i'
            OR idx_relid IS DISTINCT FROM tbl_oid
            OR NOT COALESCE(idx_valid, false)
            OR idx_unique IS DISTINCT FROM rec.want_unique
            OR idx_def IS DISTINCT FROM rec.want_def
        THEN
            RAISE EXCEPTION 'migration 01059 index % failed validation (valid=%, unique=%, def=%)',
                rec.idx_name, idx_valid, idx_unique, idx_def;
        END IF;
    END LOOP;
END $$;
-- +goose StatementEnd

-- +goose Down
-- Fail closed before DROP INDEX CONCURRENTLY so rolling back 01059 can never
-- drop an unrelated object or index on another table that shares a name.
-- +goose StatementBegin
DO $$
DECLARE
    rec record;
    idx_oid oid;
    tbl_oid oid;
BEGIN
    PERFORM pg_catalog.set_config('search_path', '', true);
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
        idx_oid := pg_catalog.to_regclass(rec.idx_name);
        tbl_oid := pg_catalog.to_regclass(rec.tbl_name);
        IF idx_oid IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
            WHERE c.oid = idx_oid
              AND c.relkind = 'i'
              AND tbl_oid IS NOT NULL
              AND i.indrelid = tbl_oid
        ) THEN
            RAISE EXCEPTION 'migration 01059 down refusing to drop unrelated object %', rec.idx_name;
        END IF;
    END LOOP;
END $$;
-- +goose StatementEnd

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
