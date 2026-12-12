-- +goose Up
-- Add parent/child Work Item hierarchy, structured deliverables, 72h waiting
-- watchdog notification tracking, activity details for force-close & waiting
-- watchdog notes, and unified tracking_item snoozes in Needs You inbox.

ALTER TABLE public.work_items
    ADD COLUMN parent_work_item_id text,
    ADD COLUMN deliverables_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN waiting_watchdog_notified_at timestamp with time zone;

ALTER TABLE public.work_items
    ADD CONSTRAINT work_items_parent_not_self_check
        CHECK (parent_work_item_id IS NULL OR parent_work_item_id <> id),
    ADD CONSTRAINT work_items_parent_fkey
        FOREIGN KEY (parent_work_item_id) REFERENCES public.work_items(id) ON DELETE SET NULL,
    ADD CONSTRAINT work_items_deliverables_json_check
        CHECK (jsonb_typeof(deliverables_json) = 'array'::text);

CREATE INDEX work_items_tenant_parent_idx
    ON public.work_items (tenant_id, parent_work_item_id, number ASC)
    WHERE parent_work_item_id IS NOT NULL;

CREATE INDEX work_items_waiting_watchdog_idx
    ON public.work_items (updated_at ASC, id ASC)
    WHERE archived_at IS NULL
      AND state = 'waiting'::text
      AND waiting_watchdog_notified_at IS NULL;

ALTER TABLE public.work_item_activities
    DROP CONSTRAINT work_item_activities_kind_check,
    DROP CONSTRAINT work_item_activities_details_shape;

ALTER TABLE public.work_item_activities
    ADD CONSTRAINT work_item_activities_kind_check
        CHECK (kind IN (
            'created',
            'metadata_updated',
            'state_transitioned',
            'archived',
            'unarchived',
            'assignment_added',
            'assignment_removed',
            'access_grant_added',
            'access_grant_removed',
            'comment_edited',
            'comment_deleted',
            'work_room_created',
            'execution_control_requested',
            'task_recovery_decision',
            'mandate_recorded',
            'waiting_watchdog_notified'
        )),
    ADD CONSTRAINT work_item_activities_details_shape CHECK (
        (jsonb_typeof(details) = 'object'::text) AND (
            (
                (kind <> ALL (ARRAY['state_transitioned'::text, 'execution_control_requested'::text, 'task_recovery_decision'::text, 'mandate_recorded'::text, 'waiting_watchdog_notified'::text]))
                AND (details = '{}'::jsonb)
            )
            OR (
                (kind = 'state_transitioned'::text) AND (
                    (details = '{}'::jsonb)
                    OR (
                        (jsonb_typeof(details -> 'force'::text) = 'boolean'::text)
                        AND ((details ->> 'force'::text)::boolean IS TRUE)
                        AND (jsonb_typeof(details -> 'force_reason'::text) = 'string'::text)
                        AND (length(btrim(details ->> 'force_reason'::text)) >= 1)
                        AND (length(details ->> 'force_reason'::text) <= 500)
                        AND ((NOT (details ? 'blocking_decision_ids'::text)) OR (jsonb_typeof(details -> 'blocking_decision_ids'::text) = 'array'::text))
                        AND ((NOT (details ? 'blocking_child_work_item_ids'::text)) OR (jsonb_typeof(details -> 'blocking_child_work_item_ids'::text) = 'array'::text))
                        AND ((NOT (details ? 'active_task_status'::text)) OR ((jsonb_typeof(details -> 'active_task_status'::text) = 'string'::text) AND (length(details ->> 'active_task_status'::text) <= 64)))
                        AND ((details - ARRAY['force'::text, 'force_reason'::text, 'blocking_decision_ids'::text, 'blocking_child_work_item_ids'::text, 'active_task_status'::text]) = '{}'::jsonb)
                    )
                )
            )
            OR (
                (kind = 'execution_control_requested'::text)
                AND ((details ->> 'action'::text) = ANY (ARRAY['pause'::text, 'resume'::text, 'terminate'::text]))
                AND (jsonb_typeof((details -> 'generation'::text)) = 'number'::text)
                AND (((details ->> 'generation'::text))::bigint >= 1)
                AND (jsonb_typeof((details -> 'control_revision'::text)) = 'number'::text)
                AND (((details ->> 'control_revision'::text))::bigint >= 1)
                AND ((details ->> 'source_kind'::text) = 'human'::text)
                AND ((length((details ->> 'source_id'::text)) >= 1) AND (length((details ->> 'source_id'::text)) <= 255))
                AND ((NOT (details ? 'reason'::text)) OR ((jsonb_typeof((details -> 'reason'::text)) = 'string'::text) AND (length((details ->> 'reason'::text)) <= 1000)))
                AND ((details - ARRAY['action'::text, 'generation'::text, 'control_revision'::text, 'source_kind'::text, 'source_id'::text, 'reason'::text]) = '{}'::jsonb)
            )
            OR (
                (kind = 'task_recovery_decision'::text)
                AND ((details ->> 'action'::text) = ANY (ARRAY['retry'::text, 'terminate'::text]))
                AND (jsonb_typeof((details -> 'generation'::text)) = 'number'::text)
                AND (((details ->> 'generation'::text))::bigint >= 1)
                AND ((length((details ->> 'intervention_id'::text)) >= 1) AND (length((details ->> 'intervention_id'::text)) <= 255))
                AND (jsonb_typeof((details -> 'intervention_version'::text)) = 'number'::text)
                AND (((details ->> 'intervention_version'::text))::bigint >= 2)
                AND ((details ->> 'source_kind'::text) = 'human'::text)
                AND ((details - ARRAY['action'::text, 'generation'::text, 'intervention_id'::text, 'intervention_version'::text, 'source_kind'::text]) = '{}'::jsonb)
            )
            OR (
                (kind = 'mandate_recorded'::text)
                AND ((details ->> 'owner_actor_id'::text) <> ''::text)
                AND ((details ->> 'rule_id'::text) ~ '^pr_[a-f0-9]{32}$'::text)
                AND ((length((details ->> 'rule_text'::text)) >= 1) AND (length((details ->> 'rule_text'::text)) <= 200))
                AND (jsonb_typeof((details -> 'guideline_version'::text)) = 'number'::text)
                AND (((details ->> 'guideline_version'::text))::integer >= 1)
                AND ((length((details ->> 'event_source'::text)) >= 1) AND (length((details ->> 'event_source'::text)) <= 100))
                AND ((length((details ->> 'event_external_id'::text)) >= 1) AND (length((details ->> 'event_external_id'::text)) <= 500))
                AND ((details ->> 'strength'::text) = ANY (ARRAY['create'::text, 'create_and_delegate'::text]))
                AND ((details - ARRAY['owner_actor_id'::text, 'rule_id'::text, 'rule_text'::text, 'guideline_version'::text, 'event_source'::text, 'event_external_id'::text, 'strength'::text]) = '{}'::jsonb)
            )
            OR (
                (kind = 'waiting_watchdog_notified'::text)
                AND (jsonb_typeof(details -> 'note'::text) = 'string'::text)
                AND (length(btrim(details ->> 'note'::text)) >= 1)
                AND (length(details ->> 'note'::text) <= 1000)
                AND ((NOT (details ? 'wait_reason'::text)) OR ((jsonb_typeof(details -> 'wait_reason'::text) = 'string'::text) AND (length(details ->> 'wait_reason'::text) <= 500)))
                AND (jsonb_typeof(details -> 'hours_waited'::text) = 'number'::text)
                AND (((details ->> 'hours_waited'::text))::integer >= 1)
                AND ((details - ARRAY['note'::text, 'wait_reason'::text, 'hours_waited'::text]) = '{}'::jsonb)
            )
        )
    );

ALTER TABLE public.needs_you_inbox_snoozes
    DROP CONSTRAINT needs_you_inbox_snoozes_kind_check;

ALTER TABLE public.needs_you_inbox_snoozes
    ADD CONSTRAINT needs_you_inbox_snoozes_kind_check
        CHECK (item_kind = ANY (ARRAY['decision'::text, 'work_item'::text, 'herdr_terminal'::text, 'tracking_item'::text]));

-- +goose Down
DELETE FROM public.needs_you_inbox_snoozes WHERE item_kind = 'tracking_item';

ALTER TABLE public.needs_you_inbox_snoozes
    DROP CONSTRAINT needs_you_inbox_snoozes_kind_check;

ALTER TABLE public.needs_you_inbox_snoozes
    ADD CONSTRAINT needs_you_inbox_snoozes_kind_check
        CHECK (item_kind = ANY (ARRAY['decision'::text, 'work_item'::text, 'herdr_terminal'::text]));

DELETE FROM public.work_item_activities WHERE kind = 'waiting_watchdog_notified';
UPDATE public.work_item_activities SET details = '{}'::jsonb WHERE kind = 'state_transitioned' AND details <> '{}'::jsonb;

ALTER TABLE public.work_item_activities
    DROP CONSTRAINT work_item_activities_kind_check,
    DROP CONSTRAINT work_item_activities_details_shape;

ALTER TABLE public.work_item_activities
    ADD CONSTRAINT work_item_activities_kind_check CHECK (kind IN ('created', 'metadata_updated', 'state_transitioned', 'archived', 'unarchived', 'assignment_added', 'assignment_removed', 'access_grant_added', 'access_grant_removed', 'comment_edited', 'comment_deleted', 'work_room_created', 'execution_control_requested', 'task_recovery_decision', 'mandate_recorded')),
    ADD CONSTRAINT work_item_activities_details_shape CHECK (((jsonb_typeof(details) = 'object'::text) AND (((kind <> ALL (ARRAY['execution_control_requested'::text, 'task_recovery_decision'::text, 'mandate_recorded'::text])) AND (details = '{}'::jsonb)) OR ((kind = 'execution_control_requested'::text) AND ((details ->> 'action'::text) = ANY (ARRAY['pause'::text, 'resume'::text, 'terminate'::text])) AND (jsonb_typeof((details -> 'generation'::text)) = 'number'::text) AND (((details ->> 'generation'::text))::bigint >= 1) AND (jsonb_typeof((details -> 'control_revision'::text)) = 'number'::text) AND (((details ->> 'control_revision'::text))::bigint >= 1) AND ((details ->> 'source_kind'::text) = 'human'::text) AND ((length((details ->> 'source_id'::text)) >= 1) AND (length((details ->> 'source_id'::text)) <= 255)) AND ((NOT (details ? 'reason'::text)) OR ((jsonb_typeof((details -> 'reason'::text)) = 'string'::text) AND (length((details ->> 'reason'::text)) <= 1000))) AND ((details - ARRAY['action'::text, 'generation'::text, 'control_revision'::text, 'source_kind'::text, 'source_id'::text, 'reason'::text]) = '{}'::jsonb)) OR ((kind = 'task_recovery_decision'::text) AND ((details ->> 'action'::text) = ANY (ARRAY['retry'::text, 'terminate'::text])) AND (jsonb_typeof((details -> 'generation'::text)) = 'number'::text) AND (((details ->> 'generation'::text))::bigint >= 1) AND ((length((details ->> 'intervention_id'::text)) >= 1) AND (length((details ->> 'intervention_id'::text)) <= 255)) AND (jsonb_typeof((details -> 'intervention_version'::text)) = 'number'::text) AND (((details ->> 'intervention_version'::text))::bigint >= 2) AND ((details ->> 'source_kind'::text) = 'human'::text) AND ((details - ARRAY['action'::text, 'generation'::text, 'intervention_id'::text, 'intervention_version'::text, 'source_kind'::text]) = '{}'::jsonb))) OR ((kind = 'mandate_recorded'::text) AND ((details ->> 'owner_actor_id'::text) <> ''::text) AND ((details ->> 'rule_id'::text) ~ '^pr_[a-f0-9]{32}$'::text) AND ((length((details ->> 'rule_text'::text)) >= 1) AND (length((details ->> 'rule_text'::text)) <= 200)) AND (jsonb_typeof((details -> 'guideline_version'::text)) = 'number'::text) AND (((details ->> 'guideline_version'::text))::integer >= 1) AND ((length((details ->> 'event_source'::text)) >= 1) AND (length((details ->> 'event_source'::text)) <= 100)) AND ((length((details ->> 'event_external_id'::text)) >= 1) AND (length((details ->> 'event_external_id'::text)) <= 500)) AND ((details ->> 'strength'::text) = ANY (ARRAY['create'::text, 'create_and_delegate'::text])) AND ((details - ARRAY['owner_actor_id'::text, 'rule_id'::text, 'rule_text'::text, 'guideline_version'::text, 'event_source'::text, 'event_external_id'::text, 'strength'::text]) = '{}'::jsonb))));

DROP INDEX IF EXISTS public.work_items_waiting_watchdog_idx;
DROP INDEX IF EXISTS public.work_items_tenant_parent_idx;

ALTER TABLE public.work_items
    DROP CONSTRAINT IF EXISTS work_items_deliverables_json_check,
    DROP CONSTRAINT IF EXISTS work_items_parent_fkey,
    DROP CONSTRAINT IF EXISTS work_items_parent_not_self_check;

ALTER TABLE public.work_items
    DROP COLUMN IF EXISTS waiting_watchdog_notified_at,
    DROP COLUMN IF EXISTS deliverables_json,
    DROP COLUMN IF EXISTS parent_work_item_id;
