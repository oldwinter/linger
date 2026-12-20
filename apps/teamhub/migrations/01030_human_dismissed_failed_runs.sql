-- +goose Up
-- Persist per-Human dismissals of specific failed Room Local Runs so Live
-- Center and room-activity alerts stay cleared across refreshes, restarts,
-- and devices without affecting 7-day failure history or future failed Runs.
CREATE TABLE public.human_dismissed_failed_runs (
    tenant_id text NOT NULL,
    actor_id text NOT NULL,
    run_id text NOT NULL,
    room_id text NOT NULL,
    dismissed_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, actor_id, run_id),
    CONSTRAINT human_dismissed_failed_runs_run_id_check
        CHECK (length(btrim(run_id)) >= 1 AND length(run_id) <= 256),
    CONSTRAINT human_dismissed_failed_runs_actor_fk
        FOREIGN KEY (actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT human_dismissed_failed_runs_room_fk
        FOREIGN KEY (room_id, tenant_id) REFERENCES public.rooms(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT human_dismissed_failed_runs_run_fk
        FOREIGN KEY (run_id) REFERENCES public.agent_local_runs(run_id) ON DELETE CASCADE
);

CREATE INDEX human_dismissed_failed_runs_run_idx
    ON public.human_dismissed_failed_runs USING btree (run_id);

CREATE INDEX human_dismissed_failed_runs_tenant_actor_room_idx
    ON public.human_dismissed_failed_runs USING btree (tenant_id, actor_id, room_id);

-- +goose Down
DROP TABLE public.human_dismissed_failed_runs;
