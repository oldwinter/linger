-- +goose Up
-- Wave-2 security, performance, and reliability hardening:
-- 1. Sargable herdr-core terminal snooze lookup columns + partial index (#261).
-- 2. Hot-path indexes for webhook dedupe/rate-limiting, proactive pending wakes,
--    and agent memory revisions/journals (#262).
-- 3. Database-boundary byte caps on agent_memories working memory and summary (#262).

ALTER TABLE public.needs_you_inbox_snoozes
    ADD COLUMN computer_id text GENERATED ALWAYS AS (
        CASE
            WHEN item_kind = 'herdr_terminal'::text AND strpos(item_id, '/'::text) > 1
                THEN left(item_id, strpos(item_id, '/'::text) - 1)
            ELSE NULL::text
        END
    ) STORED,
    ADD COLUMN address text GENERATED ALWAYS AS (
        CASE
            WHEN item_kind = 'herdr_terminal'::text AND strpos(item_id, '/'::text) > 1
                THEN substr(item_id, strpos(item_id, '/'::text) + 1)
            ELSE NULL::text
        END
    ) STORED;

CREATE INDEX needs_you_inbox_snoozes_herdr_terminal_idx
    ON public.needs_you_inbox_snoozes (tenant_id, actor_id, computer_id, address)
    WHERE item_kind = 'herdr_terminal'::text;

CREATE INDEX webhook_deliveries_dedupe_lookup_idx
    ON public.webhook_deliveries (webhook_id, dedupe_key, received_at DESC);

CREATE INDEX webhook_deliveries_rate_limit_idx
    ON public.webhook_deliveries (webhook_id, received_at DESC)
    WHERE status NOT IN ('signature_failed'::text, 'disabled'::text, 'rate_limited'::text);

CREATE INDEX proactive_pending_wakes_webhook_endpoint_idx
    ON public.proactive_pending_wakes (webhook_endpoint_id)
    WHERE webhook_endpoint_id IS NOT NULL;

CREATE INDEX agent_memory_revisions_agent_revision_idx
    ON public.agent_memory_revisions (agent_id, revision ASC, created_at ASC, id ASC);

CREATE INDEX agent_memory_journal_entries_work_item_idx
    ON public.agent_memory_journal_entries (work_item_id);

ALTER TABLE public.agent_memories
    ADD CONSTRAINT agent_memories_memory_size_check CHECK (
        (NOT (document ? 'memory'::text))
        OR (jsonb_typeof(document->'memory') = 'string'::text AND octet_length(document->>'memory') <= 200000)
    ),
    ADD CONSTRAINT agent_memories_summary_size_check CHECK (
        (NOT (document ? 'summary'::text))
        OR (jsonb_typeof(document->'summary') = 'string'::text AND octet_length(document->>'summary') <= 8000)
    );

-- +goose Down
ALTER TABLE public.agent_memories
    DROP CONSTRAINT IF EXISTS agent_memories_summary_size_check,
    DROP CONSTRAINT IF EXISTS agent_memories_memory_size_check;

DROP INDEX IF EXISTS public.agent_memory_journal_entries_work_item_idx;
DROP INDEX IF EXISTS public.agent_memory_revisions_agent_revision_idx;
DROP INDEX IF EXISTS public.proactive_pending_wakes_webhook_endpoint_idx;
DROP INDEX IF EXISTS public.webhook_deliveries_rate_limit_idx;
DROP INDEX IF EXISTS public.webhook_deliveries_dedupe_lookup_idx;
DROP INDEX IF EXISTS public.needs_you_inbox_snoozes_herdr_terminal_idx;

ALTER TABLE public.needs_you_inbox_snoozes
    DROP COLUMN IF EXISTS address,
    DROP COLUMN IF EXISTS computer_id;
