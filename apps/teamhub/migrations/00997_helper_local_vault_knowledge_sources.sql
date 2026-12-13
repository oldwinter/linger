-- +goose Up
-- Extend Helper knowledge sources to attach locally mounted Obsidian Vaults
-- and Markdown folders hosted on a Sponsor-owned Local Computer without
-- storing host absolute paths or copying vault contents into TeamHub.

ALTER TABLE public.agent_knowledge_sources
    DROP CONSTRAINT agent_knowledge_sources_source_kind_check,
    DROP CONSTRAINT agent_knowledge_sources_shape_check;

ALTER TABLE public.agent_knowledge_sources
    ADD COLUMN local_computer_id text NULL,
    ADD COLUMN local_vault_id text NULL,
    ADD COLUMN local_vault_meta jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.agent_knowledge_sources
    ADD CONSTRAINT agent_knowledge_sources_source_kind_check
        CHECK (source_kind IN ('note', 'document', 'wiki_page', 'local_vault')),
    ADD CONSTRAINT agent_knowledge_sources_local_vault_meta_check
        CHECK (jsonb_typeof(local_vault_meta) = 'object'),
    ADD CONSTRAINT agent_knowledge_sources_shape_check CHECK (
        (
            source_kind = 'note'
            AND char_length(btrim(content)) >= 1
            AND document_id IS NULL
            AND wiki_page_key IS NULL
            AND local_computer_id IS NULL
            AND local_vault_id IS NULL
        )
        OR (
            source_kind = 'document'
            AND document_id IS NOT NULL
            AND wiki_page_key IS NULL
            AND local_computer_id IS NULL
            AND local_vault_id IS NULL
        )
        OR (
            source_kind = 'wiki_page'
            AND wiki_page_key IS NOT NULL
            AND char_length(btrim(wiki_page_key)) BETWEEN 1 AND 512
            AND position('*' in wiki_page_key) = 0
            AND position('..' in wiki_page_key) = 0
            AND document_id IS NULL
            AND local_computer_id IS NULL
            AND local_vault_id IS NULL
        )
        OR (
            source_kind = 'local_vault'
            AND local_computer_id IS NOT NULL
            AND char_length(btrim(local_computer_id)) BETWEEN 1 AND 128
            AND local_vault_id IS NOT NULL
            AND local_vault_id ~ '^lvlt_[A-Za-z0-9_-]{8,64}$'
            AND document_id IS NULL
            AND wiki_page_key IS NULL
        )
    );

CREATE UNIQUE INDEX agent_knowledge_sources_local_vault_unique_idx
    ON public.agent_knowledge_sources (tenant_id, agent_actor_id, local_computer_id, local_vault_id)
    WHERE source_kind = 'local_vault' AND local_computer_id IS NOT NULL AND local_vault_id IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS public.agent_knowledge_sources_local_vault_unique_idx;

DELETE FROM public.agent_knowledge_sources
WHERE source_kind = 'local_vault';

ALTER TABLE public.agent_knowledge_sources
    DROP CONSTRAINT IF EXISTS agent_knowledge_sources_shape_check,
    DROP CONSTRAINT IF EXISTS agent_knowledge_sources_local_vault_meta_check,
    DROP CONSTRAINT IF EXISTS agent_knowledge_sources_source_kind_check;

ALTER TABLE public.agent_knowledge_sources
    DROP COLUMN IF EXISTS local_vault_meta,
    DROP COLUMN IF EXISTS local_vault_id,
    DROP COLUMN IF EXISTS local_computer_id;

ALTER TABLE public.agent_knowledge_sources
    ADD CONSTRAINT agent_knowledge_sources_source_kind_check
        CHECK (source_kind IN ('note', 'document', 'wiki_page')),
    ADD CONSTRAINT agent_knowledge_sources_shape_check CHECK (
        (
            source_kind = 'note'
            AND char_length(btrim(content)) >= 1
            AND document_id IS NULL
            AND wiki_page_key IS NULL
        )
        OR (
            source_kind = 'document'
            AND document_id IS NOT NULL
            AND wiki_page_key IS NULL
        )
        OR (
            source_kind = 'wiki_page'
            AND wiki_page_key IS NOT NULL
            AND char_length(btrim(wiki_page_key)) BETWEEN 1 AND 512
            AND position('*' in wiki_page_key) = 0
            AND position('..' in wiki_page_key) = 0
            AND document_id IS NULL
        )
    );
