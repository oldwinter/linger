-- +goose Up
-- Public Knowledge Garden explicit owner publish-approval flag (independent of
-- Markdown auto-refresh and nightly lint pipelines) plus immutable public
-- garden snapshots keyed by opaque SHA-256 token hashes.
ALTER TABLE public.wiki_page_display_states
    ADD COLUMN IF NOT EXISTS publish_approved boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS wiki_page_display_states_publish_approved_idx
    ON public.wiki_page_display_states (tenant_id, owner_actor_id, page_key)
    WHERE publish_approved = true;

CREATE TABLE IF NOT EXISTS public.wiki_garden_snapshots (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
    wiki_revision_id text NOT NULL DEFAULT '' CHECK (char_length(wiki_revision_id) <= 128),
    page_count integer NOT NULL DEFAULT 0 CHECK (page_count >= 0),
    guide_enabled boolean NOT NULL DEFAULT false,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS wiki_garden_snapshots_owner_created_idx
    ON public.wiki_garden_snapshots (tenant_id, owner_actor_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS public.wiki_garden_snapshot_pages (
    snapshot_id text NOT NULL REFERENCES public.wiki_garden_snapshots(id) ON DELETE CASCADE,
    page_key text NOT NULL CHECK (char_length(page_key) BETWEEN 1 AND 512),
    slug text NOT NULL CHECK (char_length(slug) BETWEEN 1 AND 160),
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 255),
    collection text NOT NULL CHECK (char_length(collection) BETWEEN 1 AND 64),
    sanitized_markdown text NOT NULL,
    redaction_summary jsonb NOT NULL DEFAULT '[]'::jsonb,
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    PRIMARY KEY (snapshot_id, page_key),
    UNIQUE (snapshot_id, slug)
);

CREATE INDEX IF NOT EXISTS wiki_garden_snapshot_pages_collection_slug_idx
    ON public.wiki_garden_snapshot_pages (snapshot_id, collection, slug);

-- +goose Down
DROP INDEX IF EXISTS public.wiki_garden_snapshot_pages_collection_slug_idx;
DROP TABLE IF EXISTS public.wiki_garden_snapshot_pages;
DROP INDEX IF EXISTS public.wiki_garden_snapshots_owner_created_idx;
DROP TABLE IF EXISTS public.wiki_garden_snapshots;
DROP INDEX IF EXISTS public.wiki_page_display_states_publish_approved_idx;
ALTER TABLE public.wiki_page_display_states
    DROP COLUMN IF EXISTS publish_approved;
