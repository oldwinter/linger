-- name: RestartResumeDatabaseNow :one
SELECT clock_timestamp()::timestamptz AS now;

-- name: GetRestartResumeSettings :one
SELECT tenant_id, enabled, staleness_window_minutes, max_auto_attempts,
       max_concurrent_resumes, resume_after_manual_quit, updated_at
FROM restart_resume_settings
WHERE tenant_id = sqlc.arg(tenant_id)::text;

-- name: UpsertRestartResumeSettings :one
INSERT INTO restart_resume_settings (
    tenant_id, enabled, staleness_window_minutes, max_auto_attempts,
    max_concurrent_resumes, resume_after_manual_quit, updated_at
) VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(enabled)::boolean,
    sqlc.arg(staleness_window_minutes)::integer,
    sqlc.arg(max_auto_attempts)::integer,
    sqlc.arg(max_concurrent_resumes)::integer,
    sqlc.arg(resume_after_manual_quit)::boolean,
    clock_timestamp()
)
ON CONFLICT (tenant_id) DO UPDATE
SET enabled = EXCLUDED.enabled,
    staleness_window_minutes = EXCLUDED.staleness_window_minutes,
    max_auto_attempts = EXCLUDED.max_auto_attempts,
    max_concurrent_resumes = EXCLUDED.max_concurrent_resumes,
    resume_after_manual_quit = EXCLUDED.resume_after_manual_quit,
    updated_at = EXCLUDED.updated_at
RETURNING tenant_id, enabled, staleness_window_minutes, max_auto_attempts,
          max_concurrent_resumes, resume_after_manual_quit, updated_at;

-- name: InsertRestartResumeShutdownHint :one
INSERT INTO restart_resume_shutdown_hints (
    id, tenant_id, computer_id, cause, reported_at, expires_at
)
SELECT
    sqlc.arg(id)::text,
    lc.owner_tenant_id,
    lc.computer_id,
    sqlc.arg(cause)::text,
    clock_timestamp(),
    sqlc.arg(expires_at)::timestamptz
FROM local_computers lc
WHERE lc.computer_id = sqlc.arg(computer_id)::text
  AND lc.owner_tenant_id = sqlc.arg(tenant_id)::text
  AND lc.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND lc.removed_at IS NULL
  AND lc.status <> 'removed'
RETURNING id, tenant_id, computer_id, cause, reported_at, expires_at, consumed_at;

-- name: GetActiveRestartResumeShutdownHintForRun :one
SELECT id, tenant_id, computer_id, cause, reported_at, expires_at, consumed_at
FROM restart_resume_shutdown_hints
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND consumed_at IS NULL
  AND expires_at > clock_timestamp()
  AND computer_id <> ''
  AND sqlc.arg(computer_id)::text <> ''
  AND computer_id = sqlc.arg(computer_id)::text
  AND reported_at >= sqlc.arg(run_started_at)::timestamptz - interval '5 seconds'
ORDER BY reported_at DESC, id DESC
LIMIT 1;

-- name: GetLatestActiveManualQuitHintForTenant :one
SELECT id, tenant_id, computer_id, cause, reported_at, expires_at, consumed_at
FROM restart_resume_shutdown_hints
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND cause = 'manual_quit'
  AND (consumed_at IS NULL OR consumed_at >= sqlc.arg(last_activity_at)::timestamptz)
  AND expires_at > clock_timestamp()
  AND computer_id <> ''
  AND sqlc.arg(computer_id)::text <> ''
  AND computer_id = sqlc.arg(computer_id)::text
  AND reported_at >= sqlc.arg(last_activity_at)::timestamptz - interval '5 seconds'
ORDER BY reported_at DESC, id DESC
LIMIT 1;

-- name: ConsumeRestartResumeShutdownHintsBefore :execrows
UPDATE restart_resume_shutdown_hints
SET consumed_at = clock_timestamp()
WHERE consumed_at IS NULL
  AND reported_at <= sqlc.arg(cutoff)::timestamptz;

-- name: GetRestartRecoveryBySourceRunID :one
SELECT source_run_id, root_run_id, context_key, tenant_id, status_room_id,
       interrupted_cause, last_activity_at, attempt_number, recovery_state,
       suppression_reason, next_eligible_at, resumed_run_id, recovery_origin,
       manual_request_id, created_at, updated_at
FROM agent_run_restart_recoveries
WHERE source_run_id = sqlc.arg(source_run_id)::text;

-- name: GetRestartRecoveryByResumedRunID :one
SELECT r.source_run_id, r.root_run_id, r.context_key, r.tenant_id, r.status_room_id,
       r.interrupted_cause, r.last_activity_at, r.attempt_number, r.recovery_state,
       r.suppression_reason, r.next_eligible_at, r.resumed_run_id, r.recovery_origin,
       r.manual_request_id, r.created_at, r.updated_at,
       GREATEST(r.attempt_number, COALESCE(s.max_auto_attempts, 2))::integer AS max_auto_attempts
FROM agent_run_restart_recoveries r
LEFT JOIN restart_resume_settings s ON s.tenant_id = r.tenant_id
WHERE r.resumed_run_id = sqlc.arg(resumed_run_id)::text;

-- name: UpsertRestartRecoveryRecord :one
INSERT INTO agent_run_restart_recoveries (
    source_run_id, root_run_id, context_key, tenant_id, status_room_id,
    interrupted_cause, last_activity_at, attempt_number, recovery_state,
    suppression_reason, next_eligible_at, resumed_run_id, recovery_origin,
    manual_request_id, updated_at
) VALUES (
    sqlc.arg(source_run_id)::text,
    sqlc.arg(root_run_id)::text,
    sqlc.arg(context_key)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.narg(status_room_id)::text,
    sqlc.arg(interrupted_cause)::text,
    sqlc.arg(last_activity_at)::timestamptz,
    sqlc.arg(attempt_number)::integer,
    sqlc.arg(recovery_state)::text,
    sqlc.narg(suppression_reason)::text,
    sqlc.narg(next_eligible_at)::timestamptz,
    sqlc.narg(resumed_run_id)::text,
    sqlc.narg(recovery_origin)::text,
    sqlc.narg(manual_request_id)::text,
    clock_timestamp()
)
ON CONFLICT (source_run_id) DO UPDATE
SET recovery_state = EXCLUDED.recovery_state,
    suppression_reason = EXCLUDED.suppression_reason,
    next_eligible_at = EXCLUDED.next_eligible_at,
    resumed_run_id = COALESCE(EXCLUDED.resumed_run_id, agent_run_restart_recoveries.resumed_run_id),
    recovery_origin = COALESCE(EXCLUDED.recovery_origin, agent_run_restart_recoveries.recovery_origin),
    manual_request_id = COALESCE(EXCLUDED.manual_request_id, agent_run_restart_recoveries.manual_request_id),
    attempt_number = EXCLUDED.attempt_number,
    updated_at = EXCLUDED.updated_at
RETURNING source_run_id, root_run_id, context_key, tenant_id, status_room_id,
          interrupted_cause, last_activity_at, attempt_number, recovery_state,
          suppression_reason, next_eligible_at, resumed_run_id, recovery_origin,
          manual_request_id, created_at, updated_at;

-- name: TransitionScheduledRestartRecoveryState :execrows
UPDATE agent_run_restart_recoveries
SET recovery_state = sqlc.arg(recovery_state)::text,
    suppression_reason = sqlc.narg(suppression_reason)::text,
    next_eligible_at = sqlc.narg(next_eligible_at)::timestamptz,
    updated_at = clock_timestamp()
WHERE source_run_id = sqlc.arg(source_run_id)::text
  AND recovery_state = 'scheduled';

-- name: MarkRestartRecoveryResumed :one
UPDATE agent_run_restart_recoveries
SET recovery_state = 'resumed',
    suppression_reason = NULL,
    next_eligible_at = NULL,
    resumed_run_id = sqlc.arg(resumed_run_id)::text,
    recovery_origin = sqlc.arg(recovery_origin)::text,
    manual_request_id = COALESCE(sqlc.narg(manual_request_id)::text, manual_request_id),
    attempt_number = sqlc.arg(attempt_number)::integer,
    updated_at = clock_timestamp()
WHERE source_run_id = sqlc.arg(source_run_id)::text
  AND resumed_run_id IS NULL
RETURNING source_run_id, root_run_id, context_key, tenant_id, status_room_id,
          interrupted_cause, last_activity_at, attempt_number, recovery_state,
          suppression_reason, next_eligible_at, resumed_run_id, recovery_origin,
          manual_request_id, created_at, updated_at;

-- name: ExpireStaleManualRestartRecoveries :execrows
UPDATE agent_run_restart_recoveries
SET recovery_state = 'expired',
    suppression_reason = 'expired',
    next_eligible_at = NULL,
    updated_at = clock_timestamp()
WHERE recovery_state IN ('stale_manual_only', 'suppressed_manual_quit', 'suppressed_disabled', 'cap_exhausted')
  AND last_activity_at < clock_timestamp() - interval '24 hours';

-- name: GetRestartResumeRunSnapshot :one
SELECT run.run_id,
       run.context_key,
       run.status,
       run.terminal,
       run.created_at,
       run.updated_at,
       run.started_at,
       run.finished_at,
       run.attempt_count,
       run.status_room_id,
       run.visibility_kind,
       run.visibility_title,
       run.context_kind,
       run.context_id,
       run.policy_mode,
       run.external_taint,
       ctx.tenant_id,
       ctx.agent_actor_id,
       ctx.agent_management_id,
       ctx.context_kind AS exec_context_kind,
       ctx.room_id AS exec_room_id,
       ctx.task_id AS exec_task_id,
       ctx.document_id AS exec_document_id,
       ctx.target_residency,
       ctx.terminated_at,
       ctx.task_archive_suspended,
       COALESCE(reg.status, '')::text AS registration_status,
       COALESCE(reg.computer_id, '')::text AS computer_id,
       COALESCE(reg.local_runtime_type, '')::text AS local_runtime_type,
       COALESCE(reg.runtime_model, '')::text AS runtime_model,
       COALESCE(CASE WHEN lc.removed_at IS NULL THEN lc.status ELSE 'removed' END, '')::text AS computer_status,
       lc.last_seen_at AS computer_last_seen_at,
       (SELECT max(ev.created_at)
        FROM agent_runtime_status_events ev
        WHERE ev.local_run_id = run.run_id
          AND NOT (ev.event_type = 'status.changed' AND ev.payload->>'status' = 'stopped')
       )::timestamptz AS last_status_event_created_at,
       agent_local_run_serves_chat(run.run_id)::boolean AS serves_chat,
       COALESCE(
           NULLIF(agent_local_run_effective_visibility_kind(run.run_id, run.visibility_kind), ''),
           (
               SELECT agent_runtime_input_visibility_kind(inp.payload, COALESCE(inp.source_inbox_id, ''), inp.source_kind)::text
               FROM agent_local_run_inputs link
               JOIN agent_runtime_inputs inp
                 ON inp.context_key = link.context_key AND inp.input_id = link.input_id
               WHERE link.run_id = run.run_id AND link.relation = 'initial'
               ORDER BY agent_local_run_visibility_rank(
                   agent_runtime_input_visibility_kind(inp.payload, COALESCE(inp.source_inbox_id, ''), inp.source_kind)::text
               ) DESC
               LIMIT 1
           ),
           ''
       )::text AS resolved_visibility_kind,
       EXISTS (
           SELECT 1 FROM agent_local_runs active
           WHERE active.context_key = run.context_key
             AND active.status IN ('queued', 'running')
       )::boolean AS has_active_run_on_context,
       EXISTS (
           SELECT 1 FROM agent_local_runs newer
           WHERE newer.context_key = run.context_key
             AND (newer.created_at, newer.run_id) > (run.created_at, run.run_id)
       )::boolean AS superseded_by_newer_run,
       EXISTS (
           SELECT 1 FROM agent_local_run_inputs link
           WHERE link.run_id = run.run_id
             AND link.relation = 'initial'
       )::boolean AS has_initial_inputs,
       EXISTS (
           SELECT 1 FROM decisions d
           WHERE d.tenant_id = ctx.tenant_id
             AND d.room_id = COALESCE(run.status_room_id, ctx.room_id)
             AND d.requested_by_actor_id = ctx.agent_actor_id
             AND d.status IN ('pending', 'authorizing')
             AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())
             AND NOT (d.request ? 'runtime' AND d.request->'runtime'->>'kind' = 'native_question')
       )::boolean AS has_open_non_native_decision,
       EXISTS (
           SELECT 1 FROM agent_local_run_inputs link
           JOIN agent_runtime_inputs inp
             ON inp.context_key = link.context_key AND inp.input_id = link.input_id
           CROSS JOIN LATERAL (
               SELECT inp.source_message_id AS message_id
               UNION
               SELECT jsonb_array_elements_text(
                   CASE WHEN jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
                        THEN inp.payload->'invocationMessageIds'
                        ELSE '[]'::jsonb
                   END
               )
           ) src
           JOIN room_agent_message_cancellations cancel_row
             ON cancel_row.agent_actor_id = ctx.agent_actor_id
            AND cancel_row.message_id = src.message_id
           WHERE link.run_id = run.run_id
       )::boolean AS has_canceled_room_messages,
       (ctx.context_kind <> 'document' OR agent_document_run_claimable(run.run_id, run.context_key))::boolean AS document_run_claimable,
       (ctx.context_kind <> 'meta' OR (
           ctx.room_id IS NOT NULL
           AND ctx.membership_epoch_id IS NOT NULL
           AND EXISTS (
               SELECT 1 FROM active_room_members m
               WHERE m.room_id = ctx.room_id
                 AND m.actor_id = ctx.agent_actor_id
                 AND m.membership_epoch_id = ctx.membership_epoch_id
           )
       ))::boolean AS room_authorized
FROM agent_local_runs run
JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
LEFT JOIN agent_registrations reg
  ON reg.agent_management_id = ctx.agent_management_id
 AND reg.tenant_id = ctx.tenant_id
LEFT JOIN local_computers lc
  ON lc.computer_id = reg.computer_id
WHERE run.run_id = sqlc.arg(run_id)::text;

-- name: ListDueScheduledRestartRecoveries :many
-- Drive due rows from idx_restart_recoveries_due, branch optional computer_id
-- filtering for stable generic cardinality, compute chat-serving priority once
-- only for background meta Runs, and defer effective visibility to the top page.
WITH due_recoveries AS MATERIALIZED (
    SELECT rec.source_run_id, rec.root_run_id, rec.context_key, rec.tenant_id,
           rec.status_room_id, rec.interrupted_cause, rec.last_activity_at,
           rec.attempt_number, rec.recovery_state, rec.next_eligible_at
    FROM agent_run_restart_recoveries rec
    WHERE rec.recovery_state = 'scheduled'
      AND rec.next_eligible_at IS NULL
    UNION ALL
    SELECT rec.source_run_id, rec.root_run_id, rec.context_key, rec.tenant_id,
           rec.status_room_id, rec.interrupted_cause, rec.last_activity_at,
           rec.attempt_number, rec.recovery_state, rec.next_eligible_at
    FROM agent_run_restart_recoveries rec
    WHERE rec.recovery_state = 'scheduled'
      AND rec.next_eligible_at <= sqlc.arg(now)::timestamptz
),
candidates AS MATERIALIZED (
    SELECT rec.source_run_id, rec.root_run_id, rec.context_key, rec.tenant_id,
           rec.status_room_id, rec.interrupted_cause, rec.last_activity_at,
           rec.attempt_number, rec.recovery_state, rec.next_eligible_at,
           ctx.context_kind AS exec_context_kind,
           run.context_key AS run_context_key,
           run.visibility_kind,
           COALESCE(reg.computer_id, '')::text AS computer_id,
           COALESCE(reg.local_runtime_type, '')::text AS local_runtime_type,
           COALESCE(reg.runtime_model, '')::text AS runtime_model,
           COALESCE(CASE WHEN lc.removed_at IS NULL THEN lc.status ELSE 'removed' END, '')::text AS computer_status,
           (ctx.context_kind = 'meta' AND COALESCE(run.visibility_kind, '') NOT IN ('foreground', 'starting')) AS needs_sort_serves_chat
    FROM due_recoveries rec
    JOIN agent_local_runs run ON run.run_id = rec.source_run_id
    JOIN agent_execution_contexts ctx ON ctx.context_key = rec.context_key
    LEFT JOIN agent_registrations reg
      ON reg.agent_management_id = ctx.agent_management_id
     AND reg.tenant_id = ctx.tenant_id
    LEFT JOIN local_computers lc
      ON lc.computer_id = reg.computer_id
    WHERE sqlc.arg(computer_id)::text = ''
    UNION ALL
    SELECT rec.source_run_id, rec.root_run_id, rec.context_key, rec.tenant_id,
           rec.status_room_id, rec.interrupted_cause, rec.last_activity_at,
           rec.attempt_number, rec.recovery_state, rec.next_eligible_at,
           ctx.context_kind AS exec_context_kind,
           run.context_key AS run_context_key,
           run.visibility_kind,
           COALESCE(reg.computer_id, '')::text AS computer_id,
           COALESCE(reg.local_runtime_type, '')::text AS local_runtime_type,
           COALESCE(reg.runtime_model, '')::text AS runtime_model,
           COALESCE(CASE WHEN lc.removed_at IS NULL THEN lc.status ELSE 'removed' END, '')::text AS computer_status,
           (ctx.context_kind = 'meta' AND COALESCE(run.visibility_kind, '') NOT IN ('foreground', 'starting')) AS needs_sort_serves_chat
    FROM due_recoveries rec
    JOIN agent_local_runs run ON run.run_id = rec.source_run_id
    JOIN agent_execution_contexts ctx ON ctx.context_key = rec.context_key
    JOIN agent_registrations reg
      ON reg.agent_management_id = ctx.agent_management_id
     AND reg.tenant_id = ctx.tenant_id
     AND reg.computer_id = sqlc.arg(computer_id)::text
    LEFT JOIN local_computers lc
      ON lc.computer_id = reg.computer_id
    WHERE sqlc.arg(computer_id)::text <> ''
),
bg_chat_runs AS MATERIALIZED (
    SELECT DISTINCT c.source_run_id
    FROM candidates c
    JOIN agent_local_run_inputs relation
      ON relation.run_id = c.source_run_id
    JOIN agent_runtime_inputs input
      ON input.context_key = relation.context_key
     AND input.input_id = relation.input_id
    WHERE c.needs_sort_serves_chat
      AND (
          relation.context_key = c.context_key
          OR EXISTS (
              SELECT 1
              FROM agent_execution_contexts rel_ctx
              WHERE rel_ctx.context_key = relation.context_key
                AND rel_ctx.context_kind = 'meta'
          )
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(input.payload->'acceptedNotification'->'messages') = 'array'
                   THEN input.payload->'acceptedNotification'->'messages'
                   ELSE '[]'::jsonb
              END
          ) AS msg(value)
          WHERE (msg.value->>'messageKind' = 'agent_runtime' AND msg.value->>'humanWaiting' = 'true')
             OR (msg.value->>'messageKind' = 'conversation' AND msg.value->>'authorType' = 'user' AND msg.value->>'mentioned' = 'true')
      )
),
ranked AS (
    SELECT c.source_run_id, c.root_run_id, c.context_key, c.tenant_id,
           c.status_room_id, c.interrupted_cause, c.last_activity_at,
           c.attempt_number, c.recovery_state, c.next_eligible_at,
           c.exec_context_kind, c.run_context_key, c.visibility_kind,
           c.computer_id, c.local_runtime_type, c.runtime_model,
           c.computer_status, c.needs_sort_serves_chat,
           (bg.source_run_id IS NOT NULL) AS bg_serves_chat,
           CASE
               WHEN c.exec_context_kind = 'meta' AND (
                   c.visibility_kind IN ('foreground', 'starting')
                   OR bg.source_run_id IS NOT NULL
               ) THEN 1
               WHEN c.exec_context_kind = 'document' THEN 2
               WHEN c.exec_context_kind = 'meta' THEN 3
               ELSE 4
           END AS priority_rank
    FROM candidates c
    LEFT JOIN bg_chat_runs bg ON bg.source_run_id = c.source_run_id
    ORDER BY priority_rank ASC, c.last_activity_at DESC, c.source_run_id ASC
    LIMIT sqlc.arg(batch_limit)::integer
)
SELECT top.source_run_id,
       top.root_run_id,
       top.context_key,
       top.tenant_id,
       top.status_room_id,
       top.interrupted_cause,
       top.last_activity_at,
       top.attempt_number,
       top.recovery_state,
       top.next_eligible_at,
       top.exec_context_kind,
       top.computer_id,
       top.local_runtime_type,
       top.runtime_model,
       top.computer_status,
       CASE
           WHEN top.needs_sort_serves_chat THEN top.bg_serves_chat
           WHEN top.run_context_key = top.context_key AND top.exec_context_kind <> 'meta' THEN false
           ELSE EXISTS (
               SELECT 1
               FROM agent_local_run_inputs relation
               JOIN agent_runtime_inputs input
                 ON input.context_key = relation.context_key
                AND input.input_id = relation.input_id
               WHERE relation.run_id = top.source_run_id
                 AND (
                     (relation.context_key = top.context_key AND top.exec_context_kind = 'meta')
                     OR EXISTS (
                         SELECT 1
                         FROM agent_execution_contexts rel_ctx
                         WHERE rel_ctx.context_key = relation.context_key
                           AND rel_ctx.context_kind = 'meta'
                     )
                 )
                 AND EXISTS (
                     SELECT 1
                     FROM jsonb_array_elements(
                         CASE WHEN jsonb_typeof(input.payload->'acceptedNotification'->'messages') = 'array'
                              THEN input.payload->'acceptedNotification'->'messages'
                              ELSE '[]'::jsonb
                         END
                     ) AS msg(value)
                     WHERE (msg.value->>'messageKind' = 'agent_runtime' AND msg.value->>'humanWaiting' = 'true')
                        OR (msg.value->>'messageKind' = 'conversation' AND msg.value->>'authorType' = 'user' AND msg.value->>'mentioned' = 'true')
                 )
           )
       END::boolean AS serves_chat,
       CASE
           WHEN top.visibility_kind = 'starting'
            AND EXISTS (
                SELECT 1
                FROM agent_runtime_status_events event
                WHERE event.local_run_id = top.source_run_id
                  AND event.event_type = 'presentation.output_created'
            )
           THEN 'foreground'
           ELSE COALESCE(top.visibility_kind, '')
       END::text AS effective_visibility_kind
FROM ranked top
ORDER BY top.priority_rank ASC, top.last_activity_at DESC, top.source_run_id ASC;

-- name: CountDueHighPriorityRestartRecoveriesForComputer :one
SELECT count(*)::bigint
FROM agent_run_restart_recoveries rec
JOIN agent_execution_contexts ctx ON ctx.context_key = rec.context_key
LEFT JOIN agent_registrations reg
  ON reg.agent_management_id = ctx.agent_management_id
 AND reg.tenant_id = ctx.tenant_id
WHERE rec.recovery_state = 'scheduled'
  AND (rec.next_eligible_at IS NULL OR rec.next_eligible_at <= sqlc.arg(now)::timestamptz)
  AND (sqlc.arg(computer_id)::text = '' OR COALESCE(reg.computer_id, '') = sqlc.arg(computer_id)::text)
  AND ctx.context_kind IN ('meta', 'document');

-- name: ListActiveAutoResumedRuns :many
SELECT run.run_id,
       rec.tenant_id,
       COALESCE(reg.computer_id, '')::text AS computer_id,
       COALESCE(reg.local_runtime_type, '')::text AS local_runtime_type,
       COALESCE(reg.runtime_model, '')::text AS runtime_model
FROM agent_run_restart_recoveries rec
JOIN agent_local_runs run ON run.run_id = rec.resumed_run_id
JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
LEFT JOIN agent_registrations reg
  ON reg.agent_management_id = ctx.agent_management_id
 AND reg.tenant_id = ctx.tenant_id
WHERE rec.recovery_state = 'resumed'
  AND rec.recovery_origin = 'auto_restart'
  AND run.status IN ('queued', 'running');

-- name: GetAgentRegistrationPlacementForActor :one
SELECT COALESCE(computer_id, '')::text AS computer_id,
       COALESCE(local_runtime_type, '')::text AS local_runtime_type,
       COALESCE(runtime_model, '')::text AS runtime_model
FROM agent_registrations
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND actor_id = sqlc.arg(actor_id)::text
  AND status = 'active'
LIMIT 1;

-- name: CreateRecoveryAgentLocalRun :one
INSERT INTO agent_local_runs(
    run_id, context_key, status, status_room_id, visibility_kind, visibility_title,
    context_kind, context_id, policy_mode, external_taint
)
SELECT
    sqlc.arg(new_run_id)::text,
    src.context_key,
    'queued',
    src.status_room_id,
    src.visibility_kind,
    src.visibility_title,
    src.context_kind,
    src.context_id,
    src.policy_mode,
    src.external_taint
FROM agent_local_runs src
WHERE src.run_id = sqlc.arg(source_run_id)::text
  AND src.context_key = sqlc.arg(context_key)::text
RETURNING *;

-- name: CopyRecoveryRunInitialInputs :execrows
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal)
SELECT
    sqlc.arg(new_run_id)::text,
    link.context_key,
    link.input_id,
    'initial',
    link.ordinal
FROM agent_local_run_inputs link
WHERE link.run_id = sqlc.arg(source_run_id)::text
  AND link.context_key = sqlc.arg(context_key)::text
  AND link.relation = 'initial'
ORDER BY link.ordinal ASC
ON CONFLICT (run_id, input_id) DO NOTHING;

-- name: ListRestartRecoveryProjectionsByRunIDs :many
SELECT target.run_id::text AS run_id,
       COALESCE(as_resumed.recovery_origin, '')::text AS recovery_origin,
       COALESCE(as_resumed.source_run_id, '')::text AS resumed_from_run_id,
       (
           as_source.source_run_id IS NOT NULL
           AND run.status = 'failed'
           AND as_source.resumed_run_id IS NULL
           AND as_source.recovery_state IN (
               'stale_manual_only',
               'suppressed_manual_quit',
               'suppressed_disabled',
               'cap_exhausted'
           )
           AND as_source.last_activity_at > clock_timestamp() - interval '24 hours'
           AND NOT EXISTS (
               SELECT 1 FROM agent_local_runs newer
               WHERE newer.context_key = run.context_key
                 AND (newer.created_at, newer.run_id) > (run.created_at, run.run_id)
           )
       )::boolean AS resume_available,
       COALESCE(
           CASE
               WHEN as_source.source_run_id IS NOT NULL
                AND run.status = 'failed'
                AND as_source.resumed_run_id IS NULL
               THEN as_source.suppression_reason
           END,
           ''
       )::text AS recovery_suppression_reason,
       COALESCE(
           CASE
               WHEN as_source.source_run_id IS NOT NULL
                AND run.status = 'failed'
               THEN NULLIF(as_source.interrupted_cause, '')
           END,
           NULLIF(as_resumed.interrupted_cause, ''),
           ''
       )::text AS recovery_interrupted_cause,
       COALESCE(
           CASE
               WHEN as_resumed.recovery_origin = 'auto_restart'
                AND as_resumed.attempt_number > 0
               THEN as_resumed.attempt_number
           END,
           0
       )::integer AS recovery_attempt_number,
       COALESCE(
           CASE
               WHEN as_resumed.recovery_origin = 'auto_restart'
                AND as_resumed.attempt_number > 0
               THEN GREATEST(as_resumed.attempt_number, COALESCE(resumed_settings.max_auto_attempts, 2))
           END,
           0
       )::integer AS recovery_max_attempts
FROM unnest(sqlc.arg(run_ids)::text[]) AS target(run_id)
JOIN agent_local_runs run ON run.run_id = target.run_id
LEFT JOIN agent_run_restart_recoveries as_resumed ON as_resumed.resumed_run_id = target.run_id
LEFT JOIN restart_resume_settings resumed_settings ON resumed_settings.tenant_id = as_resumed.tenant_id
LEFT JOIN agent_run_restart_recoveries as_source ON as_source.source_run_id = target.run_id;

-- name: GetRestartRecoveryProjectionForRun :one
SELECT run.run_id::text AS run_id,
       COALESCE(as_resumed.recovery_origin, '')::text AS recovery_origin,
       COALESCE(as_resumed.source_run_id, '')::text AS resumed_from_run_id,
       (
           as_source.source_run_id IS NOT NULL
           AND run.status = 'failed'
           AND as_source.resumed_run_id IS NULL
           AND as_source.recovery_state IN (
               'stale_manual_only',
               'suppressed_manual_quit',
               'suppressed_disabled',
               'cap_exhausted'
           )
           AND as_source.last_activity_at > clock_timestamp() - interval '24 hours'
           AND NOT EXISTS (
               SELECT 1 FROM agent_local_runs newer
               WHERE newer.context_key = run.context_key
                 AND (newer.created_at, newer.run_id) > (run.created_at, run.run_id)
           )
       )::boolean AS resume_available,
       COALESCE(
           CASE
               WHEN as_source.source_run_id IS NOT NULL
                AND run.status = 'failed'
                AND as_source.resumed_run_id IS NULL
               THEN as_source.suppression_reason
           END,
           ''
       )::text AS recovery_suppression_reason,
       COALESCE(
           CASE
               WHEN as_source.source_run_id IS NOT NULL
                AND run.status = 'failed'
               THEN NULLIF(as_source.interrupted_cause, '')
           END,
           NULLIF(as_resumed.interrupted_cause, ''),
           ''
       )::text AS recovery_interrupted_cause,
       COALESCE(
           CASE
               WHEN as_resumed.recovery_origin = 'auto_restart'
                AND as_resumed.attempt_number > 0
               THEN as_resumed.attempt_number
           END,
           0
       )::integer AS recovery_attempt_number,
       COALESCE(
           CASE
               WHEN as_resumed.recovery_origin = 'auto_restart'
                AND as_resumed.attempt_number > 0
               THEN GREATEST(as_resumed.attempt_number, COALESCE(resumed_settings.max_auto_attempts, 2))
           END,
           0
       )::integer AS recovery_max_attempts
FROM agent_local_runs run
LEFT JOIN agent_run_restart_recoveries as_resumed ON as_resumed.resumed_run_id = run.run_id
LEFT JOIN restart_resume_settings resumed_settings ON resumed_settings.tenant_id = as_resumed.tenant_id
LEFT JOIN agent_run_restart_recoveries as_source ON as_source.source_run_id = run.run_id
WHERE run.run_id = sqlc.arg(run_id)::text;

-- name: ListPreTerminateRunTimestamps :many
SELECT run_id, updated_at, started_at, created_at
FROM agent_local_runs
WHERE run_id = ANY(sqlc.arg(run_ids)::text[]);
