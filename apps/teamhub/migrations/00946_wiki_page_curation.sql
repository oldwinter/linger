-- +goose Up
-- Server-persisted Wiki page display states and human curation annotations
-- (pinned facts, corrections, and archive exclusions).
CREATE TABLE public.wiki_page_display_states (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    page_key text NOT NULL CHECK (char_length(page_key) BETWEEN 1 AND 512),
    state text NOT NULL CHECK (state IN ('keep', 'hidden', 'archived')),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id, page_key),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX wiki_page_display_states_owner_state_idx
    ON public.wiki_page_display_states (tenant_id, owner_actor_id, state);

CREATE TABLE public.wiki_page_annotations (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    page_key text NOT NULL CHECK (char_length(page_key) BETWEEN 1 AND 512),
    kind text NOT NULL CHECK (kind IN ('pinned_fact', 'correction', 'archive_exclude')),
    target_section text NOT NULL DEFAULT '' CHECK (char_length(target_section) <= 200),
    content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 2000),
    created_by_actor_id text NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (created_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id)
);

CREATE INDEX wiki_page_annotations_owner_page_idx
    ON public.wiki_page_annotations (tenant_id, owner_actor_id, page_key, created_at);

CREATE VIEW memory_source.wiki_page_display_states AS
 SELECT tenant_id,
    owner_actor_id,
    page_key,
    state,
    updated_at
   FROM public.wiki_page_display_states;

-- +goose Down
DROP VIEW memory_source.wiki_page_display_states;
DROP TABLE public.wiki_page_annotations;
DROP TABLE public.wiki_page_display_states;
