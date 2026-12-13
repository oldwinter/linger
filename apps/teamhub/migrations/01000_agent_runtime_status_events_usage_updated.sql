-- +goose Up
-- Allow usage.updated presentation events in both agent_runtime_status_events
-- CHECK constraints so live token/latency telemetry persists without rolling
-- back mixed activity.* batches (#943).
ALTER TABLE public.agent_runtime_status_events
    DROP CONSTRAINT agent_runtime_status_events_metadata_check,
    DROP CONSTRAINT agent_runtime_status_events_type_check;

ALTER TABLE public.agent_runtime_status_events
    ADD CONSTRAINT agent_runtime_status_events_metadata_check CHECK (
        (
            (event_type = ANY (ARRAY['activity.started'::text, 'activity.updated'::text]))
            AND (activity_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text)
            AND (invocation_id IS NULL)
            AND (outcome IS NULL)
            AND (message_id IS NULL)
        )
        OR (
            (event_type = 'activity.finished'::text)
            AND (activity_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text)
            AND (outcome = ANY (ARRAY['succeeded'::text, 'failed'::text, 'canceled'::text, 'declined'::text]))
            AND (invocation_id IS NULL)
            AND (message_id IS NULL)
        )
        OR (
            (event_type = ANY (ARRAY['status.changed'::text, 'plan.updated'::text, 'usage.updated'::text]))
            AND (activity_id IS NULL)
            AND (invocation_id IS NULL)
            AND (outcome IS NULL)
            AND (message_id IS NULL)
        )
        OR (
            (event_type = 'presentation.output_created'::text)
            AND (activity_id IS NULL)
            AND (outcome IS NULL)
            AND ((invocation_id IS NULL) OR (invocation_id ~ '^agent-invocation-sha256:[a-f0-9]{64}$'::text))
            AND (jsonb_typeof((payload -> 'output_id'::text)) = 'string'::text)
            AND ((length((payload ->> 'output_id'::text)) >= 1) AND (length((payload ->> 'output_id'::text)) <= 256))
            AND ((payload ->> 'output_kind'::text) = ANY (ARRAY['message'::text, 'card'::text]))
            AND ((payload ->> 'surface'::text) = ANY (ARRAY['room_timeline'::text, 'workspace'::text]))
            AND (((payload ->> 'output_kind'::text) <> 'message'::text) OR (message_id IS NOT NULL))
        )
    ),
    ADD CONSTRAINT agent_runtime_status_events_type_check CHECK (
        event_type = ANY (ARRAY[
            'status.changed'::text,
            'plan.updated'::text,
            'activity.started'::text,
            'activity.updated'::text,
            'activity.finished'::text,
            'presentation.output_created'::text,
            'usage.updated'::text
        ])
    );

-- +goose Down
ALTER TABLE public.agent_runtime_status_events
    DISABLE TRIGGER agent_runtime_status_event_guard;
DELETE FROM public.agent_runtime_status_events
WHERE event_type = 'usage.updated';
ALTER TABLE public.agent_runtime_status_events
    ENABLE TRIGGER agent_runtime_status_event_guard;

ALTER TABLE public.agent_runtime_status_events
    DROP CONSTRAINT agent_runtime_status_events_metadata_check,
    DROP CONSTRAINT agent_runtime_status_events_type_check;

ALTER TABLE public.agent_runtime_status_events
    ADD CONSTRAINT agent_runtime_status_events_metadata_check CHECK (
        (
            (event_type = ANY (ARRAY['activity.started'::text, 'activity.updated'::text]))
            AND (activity_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text)
            AND (invocation_id IS NULL)
            AND (outcome IS NULL)
            AND (message_id IS NULL)
        )
        OR (
            (event_type = 'activity.finished'::text)
            AND (activity_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text)
            AND (outcome = ANY (ARRAY['succeeded'::text, 'failed'::text, 'canceled'::text, 'declined'::text]))
            AND (invocation_id IS NULL)
            AND (message_id IS NULL)
        )
        OR (
            (event_type = ANY (ARRAY['status.changed'::text, 'plan.updated'::text]))
            AND (activity_id IS NULL)
            AND (invocation_id IS NULL)
            AND (outcome IS NULL)
            AND (message_id IS NULL)
        )
        OR (
            (event_type = 'presentation.output_created'::text)
            AND (activity_id IS NULL)
            AND (outcome IS NULL)
            AND ((invocation_id IS NULL) OR (invocation_id ~ '^agent-invocation-sha256:[a-f0-9]{64}$'::text))
            AND (jsonb_typeof((payload -> 'output_id'::text)) = 'string'::text)
            AND ((length((payload ->> 'output_id'::text)) >= 1) AND (length((payload ->> 'output_id'::text)) <= 256))
            AND ((payload ->> 'output_kind'::text) = ANY (ARRAY['message'::text, 'card'::text]))
            AND ((payload ->> 'surface'::text) = ANY (ARRAY['room_timeline'::text, 'workspace'::text]))
            AND (((payload ->> 'output_kind'::text) <> 'message'::text) OR (message_id IS NOT NULL))
        )
    ),
    ADD CONSTRAINT agent_runtime_status_events_type_check CHECK (
        event_type = ANY (ARRAY[
            'status.changed'::text,
            'plan.updated'::text,
            'activity.started'::text,
            'activity.updated'::text,
            'activity.finished'::text,
            'presentation.output_created'::text
        ])
    );
