-- +goose Up
-- Multi-agent Personal Wiki write proposal queue: specialized Agents submit
-- cited structured proposals that the Human owner reviews and accepts into
-- high-priority Wiki curation annotations with targeted incremental refresh.
CREATE TABLE public.wiki_proposals (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    proposer_actor_id text NOT NULL,
    page_key text NOT NULL CHECK (char_length(page_key) BETWEEN 1 AND 512),
    kind text NOT NULL CHECK (kind IN ('add_fact', 'update_claim', 'add_adr', 'add_runbook', 'add_idea', 'correction')),
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    target_section text NOT NULL DEFAULT '' CHECK (char_length(target_section) <= 200),
    content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
    source_refs text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK (coalesce(array_length(source_refs, 1), 0) <= 20),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
    decision_note text NOT NULL DEFAULT '' CHECK (char_length(decision_note) <= 1000),
    decided_by_actor_id text NULL,
    decided_at timestamp with time zone NULL,
    merged_annotation_id text NULL REFERENCES public.wiki_page_annotations(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (proposer_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id),
    FOREIGN KEY (decided_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id)
);

CREATE INDEX wiki_proposals_owner_status_idx
    ON public.wiki_proposals (tenant_id, owner_actor_id, status, created_at DESC, id DESC);

CREATE INDEX wiki_proposals_owner_page_idx
    ON public.wiki_proposals (tenant_id, owner_actor_id, page_key, created_at DESC);

-- +goose Down
DROP TABLE public.wiki_proposals;
