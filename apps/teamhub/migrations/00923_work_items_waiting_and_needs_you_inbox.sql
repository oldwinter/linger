-- +goose Up
-- Extend Work Items with waiting state metadata (wait_reason, wake_source),
-- snoozed_until, and structured external_links, and add backing tables for
-- per-Human Needs You inbox snoozes and active blocked herdr-core terminal
-- alerts.

ALTER TABLE public.work_items
    DROP CONSTRAINT work_items_state_check,
    DROP CONSTRAINT work_items_task_execution_projection_shape;

ALTER TABLE public.work_items
    ADD COLUMN wait_reason text,
    ADD COLUMN wake_source text,
    ADD COLUMN snoozed_until timestamp with time zone,
    ADD COLUMN external_links jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.work_items
    ADD CONSTRAINT work_items_state_check
        CHECK (state = ANY (ARRAY['open'::text, 'in_progress'::text, 'waiting'::text, 'resolved'::text])),
    ADD CONSTRAINT work_items_task_execution_projection_shape
        CHECK ((task_execution_status IS NULL) OR (
            (task_execution_status = ANY (ARRAY['running'::text, 'waiting_for_approval'::text, 'idle'::text, 'failed'::text, 'canceled'::text]))
            AND (state = ANY (ARRAY['in_progress'::text, 'waiting'::text]))
            AND (resolution IS NULL)
        )),
    ADD CONSTRAINT work_items_wait_reason_check
        CHECK ((wait_reason IS NULL) OR ((length(btrim(wait_reason)) >= 1) AND (length(wait_reason) <= 500))),
    ADD CONSTRAINT work_items_wake_source_check
        CHECK ((wake_source IS NULL) OR ((length(btrim(wake_source)) >= 1) AND (length(wake_source) <= 200))),
    ADD CONSTRAINT work_items_waiting_metadata_check
        CHECK ((state = 'waiting'::text) OR ((wait_reason IS NULL) AND (wake_source IS NULL))),
    ADD CONSTRAINT work_items_external_links_check
        CHECK (jsonb_typeof(external_links) = 'array'::text);

ALTER TABLE public.work_item_activities
    DROP CONSTRAINT work_item_activities_from_state_check,
    DROP CONSTRAINT work_item_activities_to_state_check;

ALTER TABLE public.work_item_activities
    ADD CONSTRAINT work_item_activities_from_state_check
        CHECK (from_state = ANY (ARRAY['open'::text, 'in_progress'::text, 'waiting'::text, 'resolved'::text])),
    ADD CONSTRAINT work_item_activities_to_state_check
        CHECK (to_state = ANY (ARRAY['open'::text, 'in_progress'::text, 'waiting'::text, 'resolved'::text]));

CREATE INDEX work_items_tenant_waiting_inbox_idx
    ON public.work_items (tenant_id, updated_at DESC, id DESC)
    WHERE (archived_at IS NULL AND (state = 'waiting'::text OR task_execution_status = 'waiting_for_approval'::text));

CREATE INDEX decisions_tenant_open_inbox_idx
    ON public.decisions (tenant_id, created_at DESC, id DESC)
    WHERE (status = ANY (ARRAY['pending'::text, 'authorizing'::text]));

CREATE TABLE public.needs_you_inbox_snoozes (
    tenant_id text NOT NULL,
    actor_id text NOT NULL,
    item_kind text NOT NULL,
    item_id text NOT NULL,
    snoozed_until timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, actor_id, item_kind, item_id),
    CONSTRAINT needs_you_inbox_snoozes_kind_check
        CHECK (item_kind = ANY (ARRAY['decision'::text, 'work_item'::text, 'herdr_terminal'::text])),
    CONSTRAINT needs_you_inbox_snoozes_item_id_check
        CHECK (length(btrim(item_id)) >= 1 AND length(item_id) <= 320),
    CONSTRAINT needs_you_inbox_snoozes_actor_fk
        FOREIGN KEY (actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX needs_you_inbox_snoozes_actor_until_idx
    ON public.needs_you_inbox_snoozes (tenant_id, actor_id, snoozed_until DESC);

CREATE TABLE public.herdr_core_terminal_alerts (
    computer_id text NOT NULL,
    address text NOT NULL,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    machine text NOT NULL DEFAULT '',
    turn bigint NOT NULL DEFAULT 0 CHECK (turn >= 0),
    status_ms bigint NOT NULL DEFAULT 0 CHECK (status_ms >= 0),
    app text NOT NULL DEFAULT '',
    name text NOT NULL DEFAULT '',
    cwd text NOT NULL DEFAULT '',
    title text NOT NULL DEFAULT '',
    room_id text NOT NULL DEFAULT '',
    work_item_id text NOT NULL DEFAULT '',
    block_kind text NOT NULL DEFAULT '',
    block_reason text NOT NULL DEFAULT '',
    tail text NOT NULL DEFAULT '',
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (computer_id, address),
    CONSTRAINT herdr_core_terminal_alerts_address_check
        CHECK (length(btrim(address)) >= 1 AND length(address) <= 256),
    CONSTRAINT herdr_core_terminal_alerts_computer_fk
        FOREIGN KEY (computer_id) REFERENCES public.local_computers(computer_id) ON DELETE CASCADE
);

CREATE INDEX herdr_core_terminal_alerts_owner_idx
    ON public.herdr_core_terminal_alerts (tenant_id, owner_actor_id, updated_at DESC);

-- +goose Down
DROP TABLE IF EXISTS public.herdr_core_terminal_alerts;
DROP TABLE IF EXISTS public.needs_you_inbox_snoozes;
DROP INDEX IF EXISTS public.decisions_tenant_open_inbox_idx;
DROP INDEX IF EXISTS public.work_items_tenant_waiting_inbox_idx;

UPDATE public.work_item_activities SET from_state = 'in_progress' WHERE from_state = 'waiting';
UPDATE public.work_item_activities SET to_state = 'in_progress' WHERE to_state = 'waiting';

ALTER TABLE public.work_item_activities
    DROP CONSTRAINT work_item_activities_from_state_check,
    DROP CONSTRAINT work_item_activities_to_state_check;

ALTER TABLE public.work_item_activities
    ADD CONSTRAINT work_item_activities_from_state_check
        CHECK (from_state = ANY (ARRAY['open'::text, 'in_progress'::text, 'resolved'::text])),
    ADD CONSTRAINT work_item_activities_to_state_check
        CHECK (to_state = ANY (ARRAY['open'::text, 'in_progress'::text, 'resolved'::text]));

UPDATE public.work_items
SET state = 'in_progress', wait_reason = NULL, wake_source = NULL
WHERE state = 'waiting';

ALTER TABLE public.work_items
    DROP CONSTRAINT work_items_state_check,
    DROP CONSTRAINT work_items_task_execution_projection_shape,
    DROP CONSTRAINT work_items_wait_reason_check,
    DROP CONSTRAINT work_items_wake_source_check,
    DROP CONSTRAINT work_items_waiting_metadata_check,
    DROP CONSTRAINT work_items_external_links_check;

ALTER TABLE public.work_items
    DROP COLUMN external_links,
    DROP COLUMN snoozed_until,
    DROP COLUMN wake_source,
    DROP COLUMN wait_reason;

ALTER TABLE public.work_items
    ADD CONSTRAINT work_items_state_check
        CHECK (state = ANY (ARRAY['open'::text, 'in_progress'::text, 'resolved'::text])),
    ADD CONSTRAINT work_items_task_execution_projection_shape
        CHECK ((task_execution_status IS NULL) OR (
            (task_execution_status = ANY (ARRAY['running'::text, 'waiting_for_approval'::text, 'idle'::text, 'failed'::text, 'canceled'::text]))
            AND (state = 'in_progress'::text)
            AND (resolution IS NULL)
        ));
