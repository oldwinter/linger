-- +goose Up
-- Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
-- Adds optional raster image dimensions on document_versions and per-account
-- soft-hide records for the cross-conversation Library Image Gallery so hiding
-- an image from the gallery never alters or deletes the source message.

ALTER TABLE public.document_versions
    ADD COLUMN IF NOT EXISTS image_width integer,
    ADD COLUMN IF NOT EXISTS image_height integer;

ALTER TABLE public.document_versions
    DROP CONSTRAINT IF EXISTS document_versions_image_width_check;

ALTER TABLE public.document_versions
    ADD CONSTRAINT document_versions_image_width_check
        CHECK (image_width IS NULL OR image_width > 0);

ALTER TABLE public.document_versions
    DROP CONSTRAINT IF EXISTS document_versions_image_height_check;

ALTER TABLE public.document_versions
    ADD CONSTRAINT document_versions_image_height_check
        CHECK (image_height IS NULL OR image_height > 0);

CREATE TABLE IF NOT EXISTS public.gallery_hidden_items (
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    document_version_id text NOT NULL,
    hidden_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, tenant_id, document_version_id),
    FOREIGN KEY (document_version_id, tenant_id)
        REFERENCES public.document_versions(id, tenant_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_gallery_hidden_items_tenant_account
    ON public.gallery_hidden_items (tenant_id, account_id, hidden_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_tenant_attachments_created
    ON public.messages (tenant_id, created_at DESC, id DESC)
    WHERE message_kind = 'conversation' AND attachments <> '[]'::jsonb;

-- +goose Down
DROP INDEX IF EXISTS public.idx_messages_tenant_attachments_created;
DROP INDEX IF EXISTS public.idx_gallery_hidden_items_tenant_account;
DROP TABLE IF EXISTS public.gallery_hidden_items;

ALTER TABLE public.document_versions
    DROP CONSTRAINT IF EXISTS document_versions_image_height_check;

ALTER TABLE public.document_versions
    DROP CONSTRAINT IF EXISTS document_versions_image_width_check;

ALTER TABLE public.document_versions
    DROP COLUMN IF EXISTS image_height,
    DROP COLUMN IF EXISTS image_width;
