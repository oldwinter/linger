-- +goose Up
-- Multi-subscription account pool for Local Computers (priority failover,
-- cooldown tracking, and usage telemetry) and quota_reset wait_event_source
-- support on once_wait Room Routines for automatic quota resume.

CREATE TABLE public.local_computer_subscription_accounts (
    id text PRIMARY KEY CHECK (id ~ '^subacct_[a-f0-9]{16,32}$'),
    computer_id text NOT NULL REFERENCES public.local_computers(computer_id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    runtime text NOT NULL CHECK (runtime IN ('claude', 'codex', 'antigravity', 'gemini', 'cursor', 'opencode', 'hermes')),
    label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 120),
    home_dir text NOT NULL DEFAULT '' CHECK (length(home_dir) <= 1024),
    config_ref text NOT NULL DEFAULT '' CHECK (length(config_ref) <= 256),
    priority integer NOT NULL DEFAULT 1 CHECK (priority BETWEEN 1 AND 1000),
    enabled boolean NOT NULL DEFAULT true,
    status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'rate_limited', 'auth_expired', 'disabled')),
    cooldown_until timestamptz,
    last_error text NOT NULL DEFAULT '' CHECK (length(last_error) <= 500),
    input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    cache_read_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
    requests_count bigint NOT NULL DEFAULT 0 CHECK (requests_count >= 0),
    window_reset_at timestamptz,
    usage_updated_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT local_computer_subscription_accounts_owner_fk
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX local_computer_subscription_accounts_computer_runtime_label_idx
    ON public.local_computer_subscription_accounts (computer_id, runtime, lower(label));

CREATE INDEX local_computer_subscription_accounts_computer_runtime_priority_idx
    ON public.local_computer_subscription_accounts (computer_id, runtime, priority ASC, created_at ASC, id ASC);

ALTER TABLE public.room_reminders
    DROP CONSTRAINT room_reminders_wait_event_source_check,
    ADD CONSTRAINT room_reminders_wait_event_source_check
        CHECK (wait_event_source IS NULL OR wait_event_source IN ('github', 'linear', 'webhook', 'quota_reset'));

-- +goose Down
DELETE FROM public.room_reminders WHERE wait_event_source = 'quota_reset';

ALTER TABLE public.room_reminders
    DROP CONSTRAINT room_reminders_wait_event_source_check,
    ADD CONSTRAINT room_reminders_wait_event_source_check
        CHECK (wait_event_source IS NULL OR wait_event_source IN ('github', 'linear', 'webhook'));

DROP TABLE IF EXISTS public.local_computer_subscription_accounts;
