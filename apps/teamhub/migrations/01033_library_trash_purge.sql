-- +goose Up
-- Support permanent payload purge of trashed Documents while retaining the
-- immutable root identity tombstone row enforced by protect_document_identity(),
-- and persist detached object keys in a retryable GC queue so crashes or disk
-- errors never strand unreferenced objects in artifact storage.

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS purged_at timestamp with time zone;

ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS documents_purged_at_check;

ALTER TABLE public.documents
    ADD CONSTRAINT documents_purged_at_check
        CHECK (purged_at IS NULL OR status = 'trashed');

CREATE INDEX IF NOT EXISTS idx_documents_tenant_trashed_unpurged
    ON public.documents (tenant_id, trashed_at DESC, id DESC)
    WHERE status = 'trashed' AND purged_at IS NULL;

CREATE TABLE IF NOT EXISTS public.document_purge_object_gc (
    object_key text PRIMARY KEY,
    expected_size_bytes bigint NOT NULL DEFAULT 0 CHECK (expected_size_bytes >= 0),
    enqueued_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    last_error text
);

CREATE INDEX IF NOT EXISTS idx_document_purge_object_gc_due
    ON public.document_purge_object_gc (next_attempt_at ASC, object_key ASC);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.protect_document_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP='INSERT' THEN
        IF NEW.status<>'active' OR NEW.trashed_at IS NOT NULL OR NEW.restored_at IS NOT NULL OR NEW.purged_at IS NOT NULL THEN
            RAISE EXCEPTION 'Document lifecycle must start active';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Document root identity is retained'; END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.owner_actor_id IS DISTINCT FROM OLD.owner_actor_id
       OR NEW.owner_actor_kind IS DISTINCT FROM OLD.owner_actor_kind
       OR NEW.creator_actor_id IS DISTINCT FROM OLD.creator_actor_id
       OR NEW.creator_actor_kind IS DISTINCT FROM OLD.creator_actor_kind
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Document identity, owner, and creator are immutable';
    END IF;
    IF NEW.updated_at<OLD.updated_at THEN RAISE EXCEPTION 'Document updated time is irreversible'; END IF;
    IF OLD.purged_at IS NOT NULL THEN
        IF NEW.status IS DISTINCT FROM OLD.status OR NEW.purged_at IS DISTINCT FROM OLD.purged_at THEN
            RAISE EXCEPTION 'Purged Document tombstone is irreversible';
        END IF;
    END IF;
    IF NEW.purged_at IS DISTINCT FROM OLD.purged_at THEN
        IF NOT (OLD.status='trashed' AND NEW.status='trashed' AND OLD.purged_at IS NULL
                AND NEW.purged_at IS NOT NULL AND NEW.purged_at>=OLD.updated_at) THEN
            RAISE EXCEPTION 'Document purge requires a trashed Document';
        END IF;
    END IF;
    IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at OR NEW.restored_at IS DISTINCT FROM OLD.restored_at THEN
        IF NOT (OLD.status='active' AND NEW.status='trashed' AND NEW.trashed_at IS NOT NULL
                AND NEW.trashed_at>=OLD.updated_at AND NEW.restored_at IS NOT DISTINCT FROM OLD.restored_at)
           AND NOT (OLD.status='trashed' AND OLD.purged_at IS NULL AND NEW.status='active' AND NEW.restored_at IS NOT NULL
                AND NEW.restored_at>=OLD.updated_at AND NEW.trashed_at IS NOT DISTINCT FROM OLD.trashed_at) THEN
            RAISE EXCEPTION 'Document lifecycle timestamps require their exact transition';
        END IF;
    END IF;
    RETURN NEW;
END $$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DO $$
BEGIN
    LOCK TABLE public.documents, public.document_purge_object_gc IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.documents WHERE purged_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot downgrade migration 01033 while purged Document tombstones exist';
    END IF;
    IF EXISTS (SELECT 1 FROM public.document_purge_object_gc) THEN
        RAISE EXCEPTION 'Cannot downgrade migration 01033 while pending purge GC objects exist';
    END IF;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.protect_document_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP='INSERT' THEN
        IF NEW.status<>'active' OR NEW.trashed_at IS NOT NULL OR NEW.restored_at IS NOT NULL THEN
            RAISE EXCEPTION 'Document lifecycle must start active';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Document root identity is retained'; END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.owner_actor_id IS DISTINCT FROM OLD.owner_actor_id
       OR NEW.owner_actor_kind IS DISTINCT FROM OLD.owner_actor_kind
       OR NEW.creator_actor_id IS DISTINCT FROM OLD.creator_actor_id
       OR NEW.creator_actor_kind IS DISTINCT FROM OLD.creator_actor_kind
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Document identity, owner, and creator are immutable';
    END IF;
    IF NEW.updated_at<OLD.updated_at THEN RAISE EXCEPTION 'Document updated time is irreversible'; END IF;
    IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at OR NEW.restored_at IS DISTINCT FROM OLD.restored_at THEN
        IF NOT (OLD.status='active' AND NEW.status='trashed' AND NEW.trashed_at IS NOT NULL
                AND NEW.trashed_at>=OLD.updated_at AND NEW.restored_at IS NOT DISTINCT FROM OLD.restored_at)
           AND NOT (OLD.status='trashed' AND NEW.status='active' AND NEW.restored_at IS NOT NULL
                AND NEW.restored_at>=OLD.updated_at AND NEW.trashed_at IS NOT DISTINCT FROM OLD.trashed_at) THEN
            RAISE EXCEPTION 'Document lifecycle timestamps require their exact transition';
        END IF;
    END IF;
    RETURN NEW;
END $$;
-- +goose StatementEnd

DROP INDEX IF EXISTS public.idx_document_purge_object_gc_due;
DROP TABLE IF EXISTS public.document_purge_object_gc;

DROP INDEX IF EXISTS public.idx_documents_tenant_trashed_unpurged;

ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS documents_purged_at_check;

ALTER TABLE public.documents
    DROP COLUMN IF EXISTS purged_at;
