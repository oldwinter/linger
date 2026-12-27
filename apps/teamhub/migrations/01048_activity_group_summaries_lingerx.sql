-- +goose Up
-- Persisted bilingual human-readable summaries for collapsed Room activity
-- groups, keyed strictly by (tenant_id, room_id, segment_key) with composite
-- room foreign key so cross-tenant reads or orphaned cache entries cannot exist.
CREATE TABLE IF NOT EXISTS public.activity_group_summaries (
    tenant_id text NOT NULL,
    room_id text NOT NULL,
    segment_key text NOT NULL,
    entry_signature text NOT NULL DEFAULT '',
    summary_zh text NOT NULL DEFAULT '',
    summary_en text NOT NULL DEFAULT '',
    model text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, room_id, segment_key),
    CONSTRAINT activity_group_summaries_room_fkey
        FOREIGN KEY (room_id, tenant_id) REFERENCES public.rooms(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_activity_group_summaries_room_updated
    ON public.activity_group_summaries (tenant_id, room_id, updated_at DESC);

-- +goose Down
-- Retain cached summaries on downgrade; forward-only schema evolution.
SELECT 1;
