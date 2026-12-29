-- name: InsertInterruptedRecovery :one
-- An observation can only create a decision. A late observer must not
-- overwrite a concurrent manual or automatic resume, even after its Run is gone.
INSERT INTO agent_run_restart_recoveries (
    source_run_id, root_run_id, context_key, tenant_id, status_room_id,
    interrupted_cause, last_activity_at, attempt_number, recovery_state,
    suppression_reason, next_eligible_at
) VALUES (
    sqlc.arg(source_run_id), sqlc.arg(root_run_id), sqlc.arg(context_key),
    sqlc.arg(tenant_id), sqlc.narg(status_room_id), sqlc.arg(interrupted_cause),
    sqlc.arg(last_activity_at), sqlc.arg(attempt_number), sqlc.arg(recovery_state),
    sqlc.narg(suppression_reason), sqlc.narg(next_eligible_at)
)
ON CONFLICT (source_run_id) DO NOTHING
RETURNING *;

-- name: ConsumeObservedShutdownHint :execrows
-- Match the exact decision input, not a range of timestamps. At READ COMMITTED
-- a later statement can see new hints or a replacement of an observed hint.
-- Keep a quit visible to an earlier scheduled decision on this Computer.
-- Also keep a newer upgrade visible if removing it would expose an older
-- quit at dispatch. Restrict both lookups to active hints and pending work.
UPDATE restart_resume_shutdown_hints AS hint
SET consumed_at = CASE WHEN (
    hint.cause = 'manual_quit' OR EXISTS (
        SELECT 1 FROM restart_resume_shutdown_hints older
        WHERE older.tenant_id = hint.tenant_id AND older.computer_id = hint.computer_id
          AND older.consumed_at IS NULL AND older.expires_at > clock_timestamp()
          -- Expired, unobserved hints can remain in the partial index indefinitely.
          AND older.reported_at >= statement_timestamp() - sqlc.arg(quit_lifetime)::interval
          AND older.cause = 'manual_quit'
          AND (older.reported_at, older.id) < (hint.reported_at, hint.id)
    )
) AND EXISTS (
    SELECT 1
    FROM agent_run_restart_recoveries rec
    JOIN agent_local_runs run ON run.run_id = rec.source_run_id
    JOIN agent_execution_contexts ctx ON ctx.context_key = rec.context_key
    JOIN agent_registrations reg
      ON reg.agent_management_id = ctx.agent_management_id AND reg.tenant_id = ctx.tenant_id
    WHERE rec.recovery_state = 'scheduled'
      AND rec.tenant_id = hint.tenant_id
      AND reg.computer_id = hint.computer_id
      AND rec.interrupted_cause <> 'manual_quit'
      AND COALESCE(run.started_at, run.created_at) <= hint.reported_at + interval '5 seconds'
) THEN NULL ELSE clock_timestamp() END
WHERE hint.id = sqlc.arg(id)
  AND hint.tenant_id = sqlc.arg(tenant_id)
  AND hint.computer_id = sqlc.arg(computer_id)
  AND hint.cause = sqlc.arg(cause)
  AND hint.reported_at = sqlc.arg(reported_at)
  AND hint.expires_at = sqlc.arg(expires_at)
  AND hint.consumed_at IS NULL;
