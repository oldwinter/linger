-- +goose Up
ALTER TABLE public.rooms
    ADD COLUMN IF NOT EXISTS archived_at timestamp with time zone,
    ADD COLUMN archived_by_actor_id text;

-- Backfill any Side Chat archived under migration 00947 before archived_by_actor_id existed.
UPDATE public.rooms
SET archived_by_actor_id = created_by_actor_id
WHERE archived_at IS NOT NULL
  AND archived_by_actor_id IS NULL;

ALTER TABLE public.rooms
    ADD CONSTRAINT rooms_archive_shape CHECK (
        (archived_at IS NULL) = (archived_by_actor_id IS NULL)
    ),
    ADD CONSTRAINT rooms_archived_by_actor_fk FOREIGN KEY (archived_by_actor_id, tenant_id)
        REFERENCES public.actors (id, tenant_id);

CREATE INDEX IF NOT EXISTS rooms_tenant_archived_idx
    ON public.rooms (tenant_id, archived_at DESC, id)
    WHERE deleted_at IS NULL AND archived_at IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS public.rooms_tenant_archived_idx;

ALTER TABLE public.rooms
    DROP CONSTRAINT IF EXISTS rooms_archived_by_actor_fk,
    DROP CONSTRAINT IF EXISTS rooms_archive_shape,
    DROP COLUMN IF EXISTS archived_by_actor_id;
