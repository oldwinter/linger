-- +goose Up
-- Phase 1B: background model routing expansion, deterministic agent-memory
-- status-line salvage journals, 14-day retired-line anti-resurrection ledger,
-- and unified cross-layer memory forget audit sources.

-- 1. Expand system_model_routes workload kinds to include agent_memory,
--    look_around, triage, and routine_default.
ALTER TABLE public.system_model_routes
    DROP CONSTRAINT system_model_routes_workload_kind_check;

ALTER TABLE public.system_model_routes
    ADD CONSTRAINT system_model_routes_workload_kind_check CHECK (
        workload_kind = ANY (ARRAY[
            'wiki'::text,
            'wiki_lint'::text,
            'memory'::text,
            'agent_memory'::text,
            'profile_insight'::text,
            'voice'::text,
            'approval'::text,
            'look_around'::text,
            'triage'::text,
            'routine_default'::text
        ])
    );

-- 2. Allow deterministic Stage-0 salvage and explicit forget revision sources.
ALTER TABLE public.agent_memory_revisions
    DROP CONSTRAINT agent_memory_revisions_source_check;

ALTER TABLE public.agent_memory_revisions
    ADD CONSTRAINT agent_memory_revisions_source_check CHECK (
        source = ANY (ARRAY[
            'runtime_consolidation'::text,
            'human_edit'::text,
            'undo'::text,
            'journal'::text,
            'import'::text,
            'salvage'::text,
            'forget'::text
        ])
    );

-- 3. Allow non-work-item salvaged status lines in agent_memory_journal_entries.
ALTER TABLE public.agent_memory_journal_entries
    ALTER COLUMN work_item_id DROP NOT NULL;

ALTER TABLE public.agent_memory_journal_entries
    ADD COLUMN entry_source text NOT NULL DEFAULT 'work_item',
    ADD COLUMN entry_fingerprint text;

ALTER TABLE public.agent_memory_journal_entries
    ADD CONSTRAINT agent_memory_journal_entries_source_check CHECK (
        entry_source = ANY (ARRAY['work_item'::text, 'memory_salvage'::text])
    ),
    ADD CONSTRAINT agent_memory_journal_entries_source_identity_check CHECK (
        (entry_source = 'work_item'::text AND work_item_id IS NOT NULL)
        OR (
            entry_source = 'memory_salvage'::text
            AND entry_fingerprint IS NOT NULL
            AND entry_fingerprint ~ '^[a-f0-9]{64}$'
        )
    );

CREATE UNIQUE INDEX agent_memory_journal_entries_salvage_dedupe_idx
    ON public.agent_memory_journal_entries (agent_id, month_key, entry_fingerprint)
    WHERE entry_fingerprint IS NOT NULL;

-- 4. 14-day anti-resurrection ledger for retired, forgotten, and salvaged lines.
CREATE TABLE public.agent_memory_retired_entries (
    id text NOT NULL,
    agent_id text NOT NULL,
    normalized_text text NOT NULL,
    fingerprint text NOT NULL,
    reason text NOT NULL DEFAULT 'retired',
    retired_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamp with time zone NOT NULL DEFAULT (clock_timestamp() + interval '14 days'),
    PRIMARY KEY (id),
    CONSTRAINT agent_memory_retired_entries_text_check CHECK (
        length(btrim(normalized_text)) >= 1 AND length(normalized_text) <= 2000
    ),
    CONSTRAINT agent_memory_retired_entries_fp_check CHECK (
        fingerprint ~ '^[a-f0-9]{64}$'
    ),
    CONSTRAINT agent_memory_retired_entries_reason_check CHECK (
        reason = ANY (ARRAY['retired'::text, 'forgotten'::text, 'salvaged'::text])
    ),
    CONSTRAINT agent_memory_retired_entries_agent_fp_key UNIQUE (agent_id, fingerprint),
    CONSTRAINT agent_memory_retired_entries_agent_id_fkey
        FOREIGN KEY (agent_id) REFERENCES public.agent_registrations(agent_management_id) ON DELETE CASCADE
);

CREATE INDEX agent_memory_retired_entries_agent_expires_idx
    ON public.agent_memory_retired_entries (agent_id, expires_at DESC);

-- 5. Allow explicit 'forget' revisions on L1 user_memory_revisions.
ALTER TABLE public.user_memory_revisions
    DROP CONSTRAINT user_memory_revisions_source_check;

ALTER TABLE public.user_memory_revisions
    ADD CONSTRAINT user_memory_revisions_source_check CHECK (
        source = ANY (ARRAY[
            'profile'::text,
            'daily'::text,
            'weekly'::text,
            'rollback'::text,
            'forget'::text
        ])
    );

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'memory routing tidyup and forget migration is forward-only'; END $$;
-- +goose StatementEnd
