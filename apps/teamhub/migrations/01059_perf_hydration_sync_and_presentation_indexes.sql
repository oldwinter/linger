-- +goose NO TRANSACTION
-- +goose Up
-- Eliminate document_text.sync Serializable/RepeatableRead (40001) conflicts
-- and hot-path hydration / presentation-event scan bottlenecks (oldwinter/linger#2333):
-- 1. Pre-flight fail-closed catalog validation under search_path = '': reject
--    any unrelated object or pre-existing VALID index sharing one of the 8
--    target names with a mismatched table, uniqueness, key/INCLUDE list, or
--    WHERE predicate before changing any function or index.
-- 2. Conditionally install a safe 01058-equivalent enqueue_document_text_sync
--    (advisory lock + WHERE NOT EXISTS + EXCEPTION WHEN unique_violation, fully
--    schema-qualified with SET search_path = public, pg_temp) ONLY when the
--    canonical valid river_job_document_text_sync_pending_idx does not already
--    exist. On retry after a Step 4 timeout, Step 2 is a no-op so the final
--    lock-free function is never downgraded.
-- 3. Single atomic DO $$ transaction for public.river_job: if the canonical
--    valid river_job_document_text_sync_pending_idx already exists (Step 4
--    timeout retry), keep it untouched (zero index drop, zero SRX lock) and
--    ensure only that the final lock-free function is installed. Otherwise
--    atomically drop any rare externally-left INVALID remnant, lock
--    public.river_job IN SHARE ROW EXCLUSIVE MODE (compatible with SELECT
--    readers), deduplicate unattempted pending rows safely (re-checking kind,
--    state, and attempted_at IS NULL on the outer DELETE so claimed running
--    jobs are never deleted), create the valid partial unique index, and
--    install the final lock-free enqueue_document_text_sync body.
-- 4. Clean any leftover INVALID remnants non-blockingly and build the 7
--    large-table non-unique hydration/status indexes CONCURRENTLY.
-- 5. Post-build fail-closed catalog validation under search_path = '' verifying
--    all 8 indexes exist, are valid (indisvalid = true), belong to the exact
--    expected table, and match exact uniqueness and canonical pg_get_indexdef.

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

-- Step 2: Conditionally install a safe 01058-equivalent + unique_violation
-- guard ONLY if the canonical valid river_job_document_text_sync_pending_idx
-- does not already exist. On retry after a Step 4 timeout where Step 3 already
-- committed, this is a no-op so the final lock-free function is never
-- downgraded.
-- +goose StatementBegin
DO $$
DECLARE
    v_idx_oid oid;
    v_idx_valid boolean := false;
BEGIN
    PERFORM pg_catalog.set_config('search_path', '', true);

    v_idx_oid := pg_catalog.to_regclass('public.river_job_document_text_sync_pending_idx');
    IF v_idx_oid IS NOT NULL THEN
        SELECT COALESCE(i.indisvalid, false)
        INTO v_idx_valid
        FROM pg_catalog.pg_index i
        WHERE i.indexrelid = v_idx_oid;
    END IF;

    IF v_idx_oid IS NOT NULL AND v_idx_valid THEN
        RETURN;
    END IF;

    CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
        LANGUAGE plpgsql
        SET search_path = public, pg_temp
        AS $fn$
    DECLARE
        v_constraint text;
    BEGIN
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('document_text.sync:' || target_document_id, 0)
        );
        BEGIN
            INSERT INTO public.river_job(kind, queue, args, max_attempts)
            SELECT 'document_text.sync', 'indexing', pg_catalog.jsonb_build_object('document_id', target_document_id), 6
            WHERE NOT EXISTS (
                SELECT 1 FROM public.river_job job
                WHERE job.kind = 'document_text.sync'::text
                  AND job.state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
                  AND job.attempted_at IS NULL
                  AND job.args ->> 'document_id' = target_document_id);
            IF FOUND THEN
                PERFORM public.notify_river_queue('indexing');
            END IF;
        EXCEPTION WHEN unique_violation THEN
            GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
            IF v_constraint <> 'river_job_document_text_sync_pending_idx' THEN
                RAISE;
            END IF;
        END;
    END $fn$;
END $$;
-- +goose StatementEnd

-- Step 3: Single atomic transaction upgrading public.river_job.
-- If the canonical valid river_job_document_text_sync_pending_idx already
-- exists (retry after a Step 4 timeout), keep the valid index untouched (zero
-- index drop, zero SRX lock) and ensure the final lock-free function is
-- installed. Otherwise atomically drop any rare externally-left INVALID
-- remnant, lock public.river_job IN SHARE ROW EXCLUSIVE MODE (compatible with
-- SELECT readers), deduplicate unattempted pending rows safely (re-checking
-- kind, state, and attempted_at IS NULL on the outer DELETE so claimed running
-- jobs are never deleted), create the valid partial unique index, and switch
-- enqueue_document_text_sync to its final lock-free unique_violation body.
-- +goose StatementBegin
DO $$
DECLARE
    v_idx_oid oid;
    v_idx_valid boolean := false;
    v_fn_def text;
    v_fn_proconfig text[];
BEGIN
    PERFORM pg_catalog.set_config('search_path', '', true);
    v_idx_oid := pg_catalog.to_regclass('public.river_job_document_text_sync_pending_idx');
    IF v_idx_oid IS NOT NULL THEN
        SELECT COALESCE(i.indisvalid, false) INTO v_idx_valid
        FROM pg_catalog.pg_index i WHERE i.indexrelid = v_idx_oid;
    END IF;

    IF NOT (v_idx_oid IS NOT NULL AND v_idx_valid) THEN
        IF v_idx_oid IS NOT NULL THEN
            EXECUTE 'DROP INDEX public.river_job_document_text_sync_pending_idx';
        END IF;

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
    END IF;

    v_fn_def := pg_catalog.pg_get_functiondef('public.enqueue_document_text_sync(text)'::regprocedure);
    SELECT p.proconfig INTO v_fn_proconfig
    FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.enqueue_document_text_sync(text)'::regprocedure;
    IF NOT (v_idx_oid IS NOT NULL AND v_idx_valid)
        OR pg_catalog.strpos(v_fn_def, 'WHERE NOT EXISTS') > 0
        OR pg_catalog.strpos(v_fn_def, 'pg_advisory_xact_lock') > 0
        OR v_fn_proconfig IS NULL
        OR NOT ('search_path=public, pg_temp' = ANY (v_fn_proconfig))
    THEN
        CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
            LANGUAGE plpgsql
            SET search_path = public, pg_temp
            AS $fn$
        DECLARE
            v_constraint text;
        BEGIN
            BEGIN
                INSERT INTO public.river_job(kind, queue, args, max_attempts)
                VALUES ('document_text.sync', 'indexing', pg_catalog.jsonb_build_object('document_id', target_document_id), 6);
                PERFORM public.notify_river_queue('indexing');
            EXCEPTION WHEN unique_violation THEN
                GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
                IF v_constraint <> 'river_job_document_text_sync_pending_idx' THEN
                    RAISE;
                END IF;
            END;
        END $fn$;
    END IF;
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

-- Restore the original enqueue_document_text_sync definition (schema-qualified
-- so SET search_path = '' callers stay safe) before dropping the partial unique
-- index so concurrent callers never observe missing dedup.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enqueue_document_text_sync(target_document_id text) RETURNS void
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
    AS $$
BEGIN
    INSERT INTO public.river_job(kind, queue, args, max_attempts)
    SELECT 'document_text.sync', 'indexing', pg_catalog.jsonb_build_object('document_id', target_document_id), 6
    WHERE NOT EXISTS (
        SELECT 1 FROM public.river_job job
        WHERE job.kind = 'document_text.sync'::text
          AND job.state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state)
          AND job.args ->> 'document_id' = target_document_id);
    IF FOUND THEN
        PERFORM public.notify_river_queue('indexing');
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
