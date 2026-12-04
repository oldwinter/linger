-- +goose Up
-- Store 90-day revision snapshots for editable Agent working memory and
-- deterministic zero-LLM monthly work journal entries appended when Work Items
-- are resolved.

CREATE TABLE public.agent_memory_revisions (
    id text NOT NULL,
    agent_id text NOT NULL,
    revision bigint NOT NULL,
    source text NOT NULL,
    actor_id text,
    note text NOT NULL DEFAULT '',
    before_summary text NOT NULL DEFAULT '',
    after_summary text NOT NULL DEFAULT '',
    before_memory text NOT NULL DEFAULT '',
    after_memory text NOT NULL DEFAULT '',
    restored_from_revision_id text,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (id),
    CONSTRAINT agent_memory_revisions_revision_check CHECK (revision > 0),
    CONSTRAINT agent_memory_revisions_source_check CHECK (
        source = ANY (ARRAY['runtime_consolidation'::text, 'human_edit'::text, 'undo'::text, 'journal'::text, 'import'::text])
    ),
    CONSTRAINT agent_memory_revisions_agent_id_fkey
        FOREIGN KEY (agent_id) REFERENCES public.agent_registrations(agent_management_id) ON DELETE CASCADE
);

CREATE INDEX agent_memory_revisions_agent_created_idx
    ON public.agent_memory_revisions (agent_id, created_at DESC, id DESC);

CREATE INDEX agent_memory_revisions_created_at_idx
    ON public.agent_memory_revisions (created_at ASC);

CREATE TABLE public.agent_memory_journal_entries (
    id text NOT NULL,
    agent_id text NOT NULL,
    work_item_id text NOT NULL,
    month_key text NOT NULL,
    entry_line text NOT NULL,
    occurred_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (id),
    CONSTRAINT agent_memory_journal_entries_month_key_check CHECK (month_key ~ '^[0-9]{4}-[0-9]{2}$'),
    CONSTRAINT agent_memory_journal_entries_entry_line_check CHECK (length(btrim(entry_line)) >= 1 AND length(entry_line) <= 1000),
    CONSTRAINT agent_memory_journal_entries_agent_work_item_key UNIQUE (agent_id, work_item_id),
    CONSTRAINT agent_memory_journal_entries_agent_id_fkey
        FOREIGN KEY (agent_id) REFERENCES public.agent_registrations(agent_management_id) ON DELETE CASCADE,
    CONSTRAINT agent_memory_journal_entries_work_item_id_fkey
        FOREIGN KEY (work_item_id) REFERENCES public.work_items(id) ON DELETE CASCADE
);

CREATE INDEX agent_memory_journal_entries_agent_month_idx
    ON public.agent_memory_journal_entries (agent_id, month_key DESC, occurred_at ASC, id ASC);

-- +goose Down
DROP TABLE IF EXISTS public.agent_memory_journal_entries;
DROP TABLE IF EXISTS public.agent_memory_revisions;
