-- +goose Up
-- Inbound Webhook gateway (webhook_endpoints, webhook_deliveries), extended
-- Task Subscription source types (linear, webhook), webhook authority on
-- proactive pending wakes, and Routine enhancements (5-field cron, model
-- override, precheck hook state, and once_wait event/deadline triggers).

CREATE TABLE public.webhook_endpoints (
    id text PRIMARY KEY CHECK (id ~ '^wh_[a-f0-9]{16,32}$'),
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    target_room_id text,
    target_agent_id text,
    adapter text NOT NULL CHECK (adapter IN ('standard', 'github', 'sentry', 'linear', 'pagerduty', 'stripe')),
    secret_ciphertext bytea NOT NULL CHECK (octet_length(secret_ciphertext) > 0),
    secret_epoch bigint NOT NULL DEFAULT 1 CHECK (secret_epoch >= 1),
    filters_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(filters_json) = 'object'),
    rate_limit_per_hour integer NOT NULL DEFAULT 200 CHECK (rate_limit_per_hour BETWEEN 1 AND 10000),
    enabled boolean NOT NULL DEFAULT true,
    created_by_actor_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT webhook_endpoints_owner_fk FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT webhook_endpoints_created_by_fk FOREIGN KEY (created_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id),
    CONSTRAINT webhook_endpoints_target_room_fk FOREIGN KEY (target_room_id, tenant_id) REFERENCES public.rooms(id, tenant_id),
    CONSTRAINT webhook_endpoints_target_agent_fk FOREIGN KEY (target_agent_id, tenant_id) REFERENCES public.actors(id, tenant_id)
);

CREATE INDEX webhook_endpoints_owner_idx
    ON public.webhook_endpoints (tenant_id, owner_actor_id, created_at DESC, id DESC);

CREATE TABLE public.webhook_deliveries (
    id text PRIMARY KEY CHECK (id ~ '^whd_[a-f0-9]{32}$'),
    webhook_id text NOT NULL REFERENCES public.webhook_endpoints(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    adapter text NOT NULL CHECK (adapter IN ('standard', 'github', 'sentry', 'linear', 'pagerduty', 'stripe')),
    event_type text NOT NULL DEFAULT '' CHECK (length(event_type) <= 200),
    subject_key text NOT NULL DEFAULT '' CHECK (length(subject_key) <= 512),
    dedupe_key text NOT NULL DEFAULT '' CHECK (length(dedupe_key) <= 256),
    status text NOT NULL CHECK (status IN (
        'accepted',
        'routed_subscription',
        'routed_proactive',
        'routed_room',
        'routed_once_wait',
        'filtered_out',
        'signature_failed',
        'rate_limited',
        'disabled',
        'payload_invalid',
        'delivery_failed'
    )),
    http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    payload_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    error_code text NOT NULL DEFAULT '' CHECK (length(error_code) <= 128),
    received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX webhook_deliveries_hook_time_idx
    ON public.webhook_deliveries (webhook_id, received_at DESC, id DESC);

CREATE INDEX webhook_deliveries_retention_idx
    ON public.webhook_deliveries (received_at);

ALTER TABLE public.task_subscriptions
    DROP CONSTRAINT task_subscriptions_source_type_check,
    ADD CONSTRAINT task_subscriptions_source_type_check CHECK (
        source_type IN ('mail', 'herdr', 'github', 'linear', 'webhook')
    );

ALTER TABLE public.proactive_pending_wakes
    ADD COLUMN webhook_endpoint_id text REFERENCES public.webhook_endpoints(id) ON DELETE CASCADE;

ALTER TABLE public.room_reminders
    ADD COLUMN cron_expression text,
    ADD COLUMN model_override text CHECK (model_override IS NULL OR (length(model_override) BETWEEN 1 AND 128)),
    ADD COLUMN precheck_command text CHECK (precheck_command IS NULL OR (length(precheck_command) BETWEEN 1 AND 1000)),
    ADD COLUMN wait_event_source text CHECK (wait_event_source IS NULL OR wait_event_source IN ('github', 'linear', 'webhook')),
    ADD COLUMN wait_event_key text CHECK (wait_event_key IS NULL OR (length(wait_event_key) BETWEEN 1 AND 512)),
    ADD COLUMN wait_event_kinds text[],
    ADD COLUMN last_fire_status text CHECK (last_fire_status IS NULL OR last_fire_status IN (
        'fired',
        'skipped_precheck',
        'skipped_overlap',
        'skipped_inactive',
        'skipped_closed',
        'event_triggered',
        'deadline_triggered'
    )),
    ADD COLUMN last_fire_at timestamptz,
    ADD COLUMN last_fire_detail text NOT NULL DEFAULT '' CHECK (length(last_fire_detail) <= 500);

ALTER TABLE public.room_reminders
    DROP CONSTRAINT room_reminders_cadence_kind_check,
    DROP CONSTRAINT room_reminders_cadence_shape;

ALTER TABLE public.room_reminders
    ADD CONSTRAINT room_reminders_cadence_kind_check CHECK (
        cadence_kind = ANY (ARRAY['daily'::text, 'weekly'::text, 'every_n_minutes'::text, 'once'::text, 'cron'::text, 'once_wait'::text])
    ),
    ADD CONSTRAINT room_reminders_cadence_shape CHECK (
        (
            (cadence_kind IS NULL)
            AND (run_at IS NULL)
            AND (interval_minutes IS NULL)
            AND (cron_expression IS NULL)
            AND (wait_event_source IS NULL)
            AND (wait_event_key IS NULL)
            AND (wait_event_kinds IS NULL)
        )
        OR (
            (
                (cadence_kind = 'daily'::text)
                AND (hour IS NOT NULL)
                AND (minute IS NOT NULL)
                AND (weekdays IS NULL)
                AND (interval_minutes IS NULL)
                AND (run_at IS NULL)
                AND (cron_expression IS NULL)
                AND (wait_event_source IS NULL)
                AND (wait_event_key IS NULL)
                AND (wait_event_kinds IS NULL)
            )
            OR (
                (cadence_kind = 'weekly'::text)
                AND (hour IS NOT NULL)
                AND (minute IS NOT NULL)
                AND (interval_minutes IS NULL)
                AND (run_at IS NULL)
                AND (cron_expression IS NULL)
                AND (wait_event_source IS NULL)
                AND (wait_event_key IS NULL)
                AND (wait_event_kinds IS NULL)
                AND (
                    (weekdays IS NOT NULL)
                    AND (cardinality(weekdays) >= 1)
                    AND (cardinality(weekdays) <= 7)
                    AND (array_ndims(weekdays) = 1)
                    AND (array_position(weekdays, NULL::text) IS NULL)
                    AND (weekdays <@ ARRAY['monday'::text, 'tuesday'::text, 'wednesday'::text, 'thursday'::text, 'friday'::text, 'saturday'::text, 'sunday'::text])
                )
            )
            OR (
                (cadence_kind = 'every_n_minutes'::text)
                AND (interval_minutes IS NOT NULL)
                AND (hour IS NULL)
                AND (minute IS NULL)
                AND (weekdays IS NULL)
                AND (run_at IS NULL)
                AND (cron_expression IS NULL)
                AND (wait_event_source IS NULL)
                AND (wait_event_key IS NULL)
                AND (wait_event_kinds IS NULL)
            )
            OR (
                (cadence_kind = 'once'::text)
                AND (run_at IS NOT NULL)
                AND (hour IS NULL)
                AND (minute IS NULL)
                AND (weekdays IS NULL)
                AND (interval_minutes IS NULL)
                AND (cron_expression IS NULL)
                AND (wait_event_source IS NULL)
                AND (wait_event_key IS NULL)
                AND (wait_event_kinds IS NULL)
            )
            OR (
                (cadence_kind = 'cron'::text)
                AND (cron_expression IS NOT NULL)
                AND (length(cron_expression) BETWEEN 9 AND 120)
                AND (hour IS NULL)
                AND (minute IS NULL)
                AND (weekdays IS NULL)
                AND (interval_minutes IS NULL)
                AND (run_at IS NULL)
                AND (wait_event_source IS NULL)
                AND (wait_event_key IS NULL)
                AND (wait_event_kinds IS NULL)
            )
            OR (
                (cadence_kind = 'once_wait'::text)
                AND (run_at IS NOT NULL)
                AND (wait_event_source IS NOT NULL)
                AND (wait_event_key IS NOT NULL)
                AND (hour IS NULL)
                AND (minute IS NULL)
                AND (weekdays IS NULL)
                AND (interval_minutes IS NULL)
                AND (cron_expression IS NULL)
                AND (
                    wait_event_kinds IS NULL
                    OR (
                        cardinality(wait_event_kinds) >= 1
                        AND cardinality(wait_event_kinds) <= 32
                        AND array_ndims(wait_event_kinds) = 1
                        AND array_position(wait_event_kinds, NULL::text) IS NULL
                    )
                )
            )
        )
    );

CREATE INDEX room_reminders_once_wait_event_idx
    ON public.room_reminders (tenant_id, wait_event_source, wait_event_key)
    WHERE cadence_kind = 'once_wait' AND enabled;

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN
    RAISE EXCEPTION 'webhooks and routine enhancements migration is forward-only';
END $$;
-- +goose StatementEnd
