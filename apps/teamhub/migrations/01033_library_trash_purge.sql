-- +goose Up
-- Support permanent payload purge of trashed Documents while retaining the
-- immutable root identity tombstone row enforced by protect_document_identity().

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

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.protect_document_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    expected_version_number integer;
BEGIN
    IF TG_OP='INSERT' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(NEW.document_id,0));
        SELECT coalesce(max(version_number),0)+1 INTO expected_version_number
        FROM document_versions
        WHERE document_id=NEW.document_id;
        IF NEW.version_number<>expected_version_number THEN
            RAISE EXCEPTION 'Document Version number is not contiguous';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='DELETE' AND current_setting('teamhub.document_retention',true)='on' THEN
        RETURN OLD;
    END IF;
    IF TG_OP='UPDATE' AND current_setting('teamhub.document_retention',true)='on'
       AND NEW.base_version_id IS NULL
       AND (NEW.id,NEW.tenant_id,NEW.document_id,NEW.version_number,NEW.filename,
            NEW.representation_format,NEW.media_type,NEW.size_bytes,NEW.sha256,
            NEW.content_object_id,NEW.source,NEW.created_by_actor_id,NEW.source_revision_id,
            NEW.source_invocation_id,NEW.exporter_schema_version,NEW.created_at)
       IS NOT DISTINCT FROM
           (OLD.id,OLD.tenant_id,OLD.document_id,OLD.version_number,OLD.filename,
            OLD.representation_format,OLD.media_type,OLD.size_bytes,OLD.sha256,
            OLD.content_object_id,OLD.source,OLD.created_by_actor_id,OLD.source_revision_id,
            OLD.source_invocation_id,OLD.exporter_schema_version,OLD.created_at) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Document Version is immutable after insertion';
END $$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.protect_document_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    expected_version_number integer;
BEGIN
    IF TG_OP='INSERT' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(NEW.document_id,0));
        SELECT coalesce(max(version_number),0)+1 INTO expected_version_number
        FROM document_versions
        WHERE document_id=NEW.document_id;
        IF NEW.version_number<>expected_version_number THEN
            RAISE EXCEPTION 'Document Version number is not contiguous';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Document Version is immutable after insertion';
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

DROP INDEX IF EXISTS public.idx_documents_tenant_trashed_unpurged;

ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS documents_purged_at_check;

ALTER TABLE public.documents
    DROP COLUMN IF EXISTS purged_at;
