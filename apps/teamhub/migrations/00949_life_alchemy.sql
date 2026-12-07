-- +goose Up
-- Personal Life Waste Alchemy ("#05" light edition): monthly perforated receipt
-- ticket stubs, silent 14-day undercurrent observations, and per-day slow
-- flashback action records. Every row belongs strictly to one Human Actor in
-- one Tenant and stores only permanently secret- and path-scrubbed summaries.
CREATE TABLE public.life_tickets (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    month_key text NOT NULL,
    serial_no text NOT NULL,
    title text NOT NULL,
    redacted_title text NOT NULL,
    subtitle text NOT NULL DEFAULT '',
    stamp_kind text NOT NULL DEFAULT 'paper',
    stats_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    highlights_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    redacted_highlights_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    source_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    redaction_count integer NOT NULL DEFAULT 0,
    flipped_note text NOT NULL DEFAULT '',
    generated_at timestamp with time zone NOT NULL DEFAULT now(),
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT life_tickets_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT life_tickets_owner_month_unique
        UNIQUE (tenant_id, owner_actor_id, month_key),
    CONSTRAINT life_tickets_month_key_check
        CHECK (month_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT life_tickets_serial_no_check
        CHECK (char_length(btrim(serial_no)) BETWEEN 1 AND 32),
    CONSTRAINT life_tickets_title_len_check
        CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    CONSTRAINT life_tickets_redacted_title_len_check
        CHECK (char_length(btrim(redacted_title)) BETWEEN 1 AND 120),
    CONSTRAINT life_tickets_subtitle_len_check
        CHECK (char_length(subtitle) <= 200),
    CONSTRAINT life_tickets_stamp_kind_check
        CHECK (stamp_kind IN ('paper', 'compass', 'lantern', 'sprout', 'archive', 'spark')),
    CONSTRAINT life_tickets_stats_json_check
        CHECK (
            jsonb_typeof(stats_json) = 'object'
            AND octet_length(stats_json::text) <= 4096
        ),
    CONSTRAINT life_tickets_highlights_json_check
        CHECK (
            jsonb_typeof(highlights_json) = 'array'
            AND jsonb_array_length(highlights_json) <= 12
            AND octet_length(highlights_json::text) <= 8192
        ),
    CONSTRAINT life_tickets_redacted_highlights_json_check
        CHECK (
            jsonb_typeof(redacted_highlights_json) = 'array'
            AND jsonb_array_length(redacted_highlights_json) <= 12
            AND octet_length(redacted_highlights_json::text) <= 8192
        ),
    CONSTRAINT life_tickets_source_refs_json_check
        CHECK (
            jsonb_typeof(source_refs_json) = 'array'
            AND jsonb_array_length(source_refs_json) <= 24
            AND octet_length(source_refs_json::text) <= 4096
        ),
    CONSTRAINT life_tickets_redaction_count_check
        CHECK (redaction_count >= 0),
    CONSTRAINT life_tickets_flipped_note_len_check
        CHECK (char_length(flipped_note) <= 280)
);

CREATE INDEX life_tickets_owner_month_idx
    ON public.life_tickets USING btree (tenant_id, owner_actor_id, month_key DESC, id DESC);

CREATE TABLE public.life_undercurrent_experiments (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    pattern_key text NOT NULL,
    title text NOT NULL,
    hypothesis text NOT NULL,
    evidence_summary text NOT NULL DEFAULT '',
    signal_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    evidence_days integer NOT NULL DEFAULT 0,
    required_days integer NOT NULL DEFAULT 14,
    status text NOT NULL DEFAULT 'collecting',
    started_at timestamp with time zone,
    ends_at timestamp with time zone,
    feedback_note text NOT NULL DEFAULT '',
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT life_undercurrent_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT life_undercurrent_owner_pattern_unique
        UNIQUE (tenant_id, owner_actor_id, pattern_key),
    CONSTRAINT life_undercurrent_pattern_key_check
        CHECK (pattern_key ~ '^[a-z0-9_]{1,64}$'),
    CONSTRAINT life_undercurrent_title_len_check
        CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    CONSTRAINT life_undercurrent_hypothesis_len_check
        CHECK (char_length(btrim(hypothesis)) BETWEEN 1 AND 320),
    CONSTRAINT life_undercurrent_evidence_summary_len_check
        CHECK (char_length(evidence_summary) <= 320),
    CONSTRAINT life_undercurrent_signal_json_check
        CHECK (
            jsonb_typeof(signal_json) = 'object'
            AND octet_length(signal_json::text) <= 4096
        ),
    CONSTRAINT life_undercurrent_evidence_days_check
        CHECK (evidence_days BETWEEN 0 AND 365),
    CONSTRAINT life_undercurrent_required_days_check
        CHECK (required_days BETWEEN 14 AND 90),
    CONSTRAINT life_undercurrent_status_check
        CHECK (status IN ('collecting', 'surfaced', 'trying', 'dismissed', 'muted')),
    CONSTRAINT life_undercurrent_window_check
        CHECK (ends_at IS NULL OR started_at IS NULL OR ends_at >= started_at),
    CONSTRAINT life_undercurrent_feedback_note_len_check
        CHECK (char_length(feedback_note) <= 280)
);

CREATE INDEX life_undercurrent_owner_status_idx
    ON public.life_undercurrent_experiments USING btree (tenant_id, owner_actor_id, status, updated_at DESC, id DESC);

CREATE TABLE public.life_flashback_dismissals (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    flashback_date date NOT NULL,
    source_ref text NOT NULL,
    action text NOT NULL DEFAULT 'skip',
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, owner_actor_id, flashback_date, source_ref),
    CONSTRAINT life_flashback_dismissals_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT life_flashback_dismissals_ref_check
        CHECK (char_length(btrim(source_ref)) BETWEEN 1 AND 160),
    CONSTRAINT life_flashback_dismissals_action_check
        CHECK (action IN ('skip', 'save_note'))
);

CREATE INDEX life_flashback_dismissals_owner_date_idx
    ON public.life_flashback_dismissals USING btree (tenant_id, owner_actor_id, flashback_date DESC);

-- +goose Down
DROP TABLE public.life_flashback_dismissals;
DROP TABLE public.life_undercurrent_experiments;
DROP TABLE public.life_tickets;
