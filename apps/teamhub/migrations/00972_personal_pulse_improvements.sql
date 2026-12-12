-- +goose Up
-- Personal Pulse v2 improvements:
-- 1. Bidirectional work_items.goal_id foreign key so Tasks and Goals stay linked
--    across Dashboard filters, badges, and checkpoint ready-to-verify prompts.
-- 2. Card-level snooze and mute columns on personal_moment_feedback so quiet
--    feedback acts immediately without polluting permanent Proactive Rules.
-- 3. Per-owner read watermark and distillation timestamp in personal_pulse_state.

ALTER TABLE public.work_items
    ADD COLUMN goal_id text;

ALTER TABLE public.work_items
    ADD CONSTRAINT work_items_goal_id_fkey
        FOREIGN KEY (goal_id) REFERENCES public.personal_goals(id) ON DELETE SET NULL;

CREATE INDEX work_items_tenant_goal_idx
    ON public.work_items USING btree (tenant_id, goal_id, updated_at DESC, id DESC)
    WHERE goal_id IS NOT NULL;

UPDATE public.work_items wi
SET goal_id = g.id
FROM public.personal_goals g
WHERE wi.goal_id IS NULL
  AND wi.tenant_id = g.tenant_id
  AND g.linked_work_item_ids_json ? wi.id;

ALTER TABLE public.personal_moment_feedback
    ADD COLUMN snoozed_until timestamp with time zone,
    ADD COLUMN muted boolean NOT NULL DEFAULT false;

CREATE TABLE public.personal_pulse_state (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    last_moments_seen_at timestamp with time zone,
    last_distilled_at timestamp with time zone,
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, owner_actor_id),
    CONSTRAINT personal_pulse_state_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE public.personal_pulse_state;

ALTER TABLE public.personal_moment_feedback
    DROP COLUMN muted,
    DROP COLUMN snoozed_until;

DROP INDEX IF EXISTS public.work_items_tenant_goal_idx;

ALTER TABLE public.work_items
    DROP CONSTRAINT IF EXISTS work_items_goal_id_fkey,
    DROP COLUMN goal_id;
