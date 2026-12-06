-- +goose Up
-- Empirical hot-path and retention indexes verified via PostgreSQL 17
-- EXPLAIN (ANALYZE, BUFFERS) (oldwinter/linger#424):
-- 1. GetAgentLocalRunReplyDelivered / ListAgentLocalRunReplyInboxes:
--    composite/partial indexes on agent_presentation_sequences (unattributed
--    rows with local_run_id IS NULL) and message_reactions by
--    (tenant_id, actor, room_id, created_at DESC).
-- 2. NextTaskExecutionClaimDelay / ClaimTaskExecutionForWorker /
--    ReleaseTaskExecutionLeaseAfterRuntimeCleanup: partial index on
--    task_effects covering live cleanup_runtime effects.
-- 3. EnqueueDueConnectionReconciles: partial index on external_connections
--    ordered by (next_status_check_at, id) for active/repairable statuses.
-- 4. ListRoomsForTenantAccount: partial index on room_events for unread
--    document.comment.changed counts, and drop the duplicate
--    room_events_room_seq_idx already covered by unique constraint
--    room_events_room_id_room_seq_key (room_id, room_seq).
-- 5. Hourly retention batched deletes: indexes for auth_sessions
--    (expires_at / revoked_at), voice_sessions (closed_at), and
--    room_reminders (disabled one-shot routines updated_at).

CREATE INDEX IF NOT EXISTS agent_presentation_sequences_unattributed_reply_idx
    ON public.agent_presentation_sequences (tenant_id, agent_actor_id, room_id, created_at DESC)
    WHERE local_run_id IS NULL;

CREATE INDEX IF NOT EXISTS message_reactions_tenant_actor_room_created_idx
    ON public.message_reactions (tenant_id, actor_id, room_id, created_at DESC);

CREATE INDEX IF NOT EXISTS task_effects_live_cleanup_idx
    ON public.task_effects (task_id, generation, status, lease_expires_at)
    WHERE operation = 'cleanup_runtime'::text
      AND status IN ('pending'::text, 'dispatching'::text);

CREATE INDEX IF NOT EXISTS external_connections_due_status_check_idx
    ON public.external_connections (next_status_check_at, id)
    WHERE status IN ('pending'::text, 'active'::text, 'expired'::text, 'failed'::text, 'disconnecting'::text);

CREATE INDEX IF NOT EXISTS room_events_document_comment_room_seq_idx
    ON public.room_events (room_id, room_seq)
    WHERE event_type = 'document.comment.changed'::text;

DROP INDEX IF EXISTS public.room_events_room_seq_idx;

CREATE INDEX IF NOT EXISTS auth_sessions_expires_at_idx
    ON public.auth_sessions (expires_at);

CREATE INDEX IF NOT EXISTS auth_sessions_revoked_at_idx
    ON public.auth_sessions (revoked_at)
    WHERE revoked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS voice_sessions_closed_retention_idx
    ON public.voice_sessions (closed_at)
    WHERE closed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS room_reminders_disabled_oneshot_updated_idx
    ON public.room_reminders (updated_at)
    WHERE NOT enabled
      AND cadence_kind IN ('once'::text, 'once_wait'::text);

-- +goose Down
DROP INDEX IF EXISTS public.room_reminders_disabled_oneshot_updated_idx;
DROP INDEX IF EXISTS public.voice_sessions_closed_retention_idx;
DROP INDEX IF EXISTS public.auth_sessions_revoked_at_idx;
DROP INDEX IF EXISTS public.auth_sessions_expires_at_idx;

CREATE INDEX IF NOT EXISTS room_events_room_seq_idx
    ON public.room_events USING btree (room_id, room_seq);

DROP INDEX IF EXISTS public.room_events_document_comment_room_seq_idx;
DROP INDEX IF EXISTS public.external_connections_due_status_check_idx;
DROP INDEX IF EXISTS public.task_effects_live_cleanup_idx;
DROP INDEX IF EXISTS public.message_reactions_tenant_actor_room_created_idx;
DROP INDEX IF EXISTS public.agent_presentation_sequences_unattributed_reply_idx;
