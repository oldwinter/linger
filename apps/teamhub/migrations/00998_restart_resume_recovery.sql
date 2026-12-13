-- +goose Up
-- Fork-isolated L2 Restart-Resume Recovery sidecar state, per-Tenant settings,
-- and durable Desktop shutdown cause hints. Leaves upstream agent_local_runs DDL
-- untouched to minimize upstream-sync conflict surface.
CREATE TABLE public.agent_run_restart_recoveries (
    source_run_id       text PRIMARY KEY REFERENCES public.agent_local_runs(run_id) ON DELETE CASCADE,
    root_run_id         text NOT NULL REFERENCES public.agent_local_runs(run_id) ON DELETE CASCADE,
    context_key         text NOT NULL,
    tenant_id           text NOT NULL,
    status_room_id      text NULL,
    interrupted_cause   text NOT NULL
        CHECK (interrupted_cause IN (
            'process_interrupted',
            'update_install',
            'clean_restart_update',
            'force_switch_update',
            'host_restart',
            'computer_unavailable',
            'computer_disconnected',
            'manual_quit'
        )),
    last_activity_at    timestamp with time zone NOT NULL,
    attempt_number      integer NOT NULL DEFAULT 0 CHECK (attempt_number >= 0),
    recovery_state      text NOT NULL
        CHECK (recovery_state IN (
            'scheduled',
            'resumed',
            'stale_manual_only',
            'suppressed_manual_quit',
            'suppressed_disabled',
            'cap_exhausted',
            'excluded',
            'expired'
        )),
    suppression_reason  text NULL,
    next_eligible_at    timestamp with time zone NULL,
    resumed_run_id      text NULL REFERENCES public.agent_local_runs(run_id) ON DELETE SET NULL,
    recovery_origin     text NULL
        CHECK (recovery_origin IS NULL OR recovery_origin IN ('auto_restart', 'manual_resume')),
    manual_request_id   text NULL,
    created_at          timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at          timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_restart_recoveries_due
    ON public.agent_run_restart_recoveries (recovery_state, next_eligible_at)
    WHERE recovery_state = 'scheduled';

CREATE INDEX idx_restart_recoveries_room
    ON public.agent_run_restart_recoveries (status_room_id, updated_at DESC)
    WHERE status_room_id IS NOT NULL;

CREATE INDEX idx_restart_recoveries_resumed_run
    ON public.agent_run_restart_recoveries (resumed_run_id)
    WHERE resumed_run_id IS NOT NULL;

CREATE INDEX idx_restart_recoveries_context
    ON public.agent_run_restart_recoveries (context_key, created_at DESC);

CREATE TABLE public.restart_resume_settings (
    tenant_id                 text PRIMARY KEY,
    enabled                   boolean NOT NULL DEFAULT true,
    staleness_window_minutes  integer NOT NULL DEFAULT 20
        CHECK (staleness_window_minutes BETWEEN 5 AND 120),
    max_auto_attempts         integer NOT NULL DEFAULT 2
        CHECK (max_auto_attempts BETWEEN 1 AND 5),
    max_concurrent_resumes    integer NOT NULL DEFAULT 2
        CHECK (max_concurrent_resumes BETWEEN 1 AND 4),
    resume_after_manual_quit  boolean NOT NULL DEFAULT false,
    updated_at                timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE public.restart_resume_shutdown_hints (
    id          text PRIMARY KEY,
    tenant_id   text NOT NULL,
    computer_id text NOT NULL DEFAULT '',
    cause       text NOT NULL
        CHECK (cause IN ('manual_quit', 'clean_restart_update', 'force_switch_update')),
    reported_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    expires_at  timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone NULL
);

CREATE INDEX idx_restart_shutdown_hints_active
    ON public.restart_resume_shutdown_hints (tenant_id, reported_at DESC)
    WHERE consumed_at IS NULL;

-- +goose Down
DROP TABLE public.restart_resume_shutdown_hints;

DROP TABLE public.restart_resume_settings;

DROP TABLE public.agent_run_restart_recoveries;
