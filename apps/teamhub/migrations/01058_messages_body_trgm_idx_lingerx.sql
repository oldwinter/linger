-- +goose NO TRANSACTION
-- +goose Up
-- Enable pg_trgm when this PostgreSQL runtime provides it so
-- migrations.EnsureMessagesBodyTrgmIndex can build the partial GIN index
-- concurrently outside any transaction block without blocking installs on
-- older bundled PostgreSQL binaries that lack contrib/pg_trgm
-- (oldwinter/linger#2720).
-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm') THEN
        EXECUTE 'CREATE EXTENSION IF NOT EXISTS pg_trgm';
    END IF;
END
$$;
-- +goose StatementEnd

-- +goose Down
-- Fail closed before DROP INDEX CONCURRENTLY so rolling back 01058 can never
-- drop an unrelated object or index on another table that shares this name.
-- +goose StatementBegin
DO $$
DECLARE
    obj_oid oid := to_regclass('public.messages_conversation_body_trgm_idx');
    messages_oid oid := to_regclass('public.messages');
BEGIN
    IF obj_oid IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
        WHERE c.oid = obj_oid
          AND c.relkind = 'i'
          AND messages_oid IS NOT NULL
          AND i.indrelid = messages_oid
    ) THEN
        RAISE EXCEPTION 'refusing to drop unrelated object public.messages_conversation_body_trgm_idx';
    END IF;
END
$$;
-- +goose StatementEnd

DROP INDEX CONCURRENTLY IF EXISTS public.messages_conversation_body_trgm_idx;
