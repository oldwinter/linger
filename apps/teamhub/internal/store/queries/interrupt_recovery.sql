-- name: GetInterruptionEpochStart :one
-- Under the epoch-transition advisory lock, report whether the requested epoch
-- is already active and otherwise delete the prior row while returning its
-- start timestamp. Deleting the prior row waits for every Runtime write still
-- holding FOR KEY SHARE on it.
WITH current_epoch AS (
    SELECT epoch
    FROM agent_service_epochs
), replaced AS (
    DELETE FROM agent_service_epochs
    WHERE epoch IS DISTINCT FROM sqlc.arg(epoch)::text
    RETURNING started_at
)
SELECT
    EXISTS (
        SELECT 1 FROM current_epoch WHERE epoch = sqlc.arg(epoch)::text
    )::boolean AS already_active,
    (SELECT min(started_at) FROM replaced)::timestamptz AS started_at;

-- name: ListInterruptedRecoveryInputs :many
-- Read all decision inputs at one READ COMMITTED statement snapshot. The
-- current epoch is used on Finish. StartEpoch supplies its predecessor's
-- boundary so the five-second skew allowance cannot reach across a restart.
-- Only fetch versions for devices represented by the interrupted IDs.
WITH targets AS MATERIALIZED (
    SELECT r.run_id, c.tenant_id, COALESCE(a.computer_id, '') AS computer_id
    FROM unnest(sqlc.arg(run_ids)::text[]) AS ids(id)
    JOIN agent_local_runs r ON r.run_id = ids.id
    JOIN agent_execution_contexts c ON c.context_key = r.context_key
    LEFT JOIN agent_registrations a ON a.tenant_id = c.tenant_id AND a.agent_management_id = c.agent_management_id
    WHERE c.context_kind <> 'alter_ego'
), devices AS MATERIALIZED (
    SELECT DISTINCT tenant_id, computer_id FROM targets WHERE computer_id <> ''
), versions AS MATERIALIZED (
    SELECT h.* FROM devices d
    CROSS JOIN LATERAL (
        SELECT hint.* FROM restart_resume_shutdown_hints hint
        WHERE hint.tenant_id = d.tenant_id AND hint.computer_id = d.computer_id
          AND hint.consumed_at IS NULL
          AND hint.reported_at >= statement_timestamp() - sqlc.arg(quit_lifetime)::interval
        ORDER BY hint.reported_at DESC, hint.id DESC LIMIT 1
    ) h
)
SELECT source.run_id, source.context_key, source.status, source.terminal,
       source.created_at, source.started_at, source.finished_at, source.status_room_id,
       ctx.tenant_id, ctx.context_kind AS exec_context_kind, ctx.room_id AS exec_room_id,
       ctx.terminated_at, ctx.task_archive_suspended,
       COALESCE(reg.status, '')::text AS registration_status,
       statement_timestamp()::timestamptz AS observed_at,
       COALESCE(sqlc.narg(previous_start)::timestamptz,
                (SELECT min(started_at) FROM agent_service_epochs))::timestamptz AS epoch_start,
       COALESCE(pref.tenant_id, '')::text AS settings_tenant,
       COALESCE(pref.enabled, false)::boolean AS enabled,
       COALESCE(pref.staleness_window_minutes, 0)::integer AS staleness_window_minutes,
       COALESCE(pref.max_auto_attempts, 0)::integer AS max_auto_attempts,
       COALESCE(pref.resume_after_manual_quit, false)::boolean AS resume_after_manual_quit,
       COALESCE(hint.id, '')::text AS hint_id, COALESCE(hint.computer_id, '')::text AS hint_computer_id,
       COALESCE(hint.cause, '')::text AS hint_cause,
       hint.reported_at AS reported_at, hint.expires_at AS expires_at,
       COALESCE(prior.root_run_id, '')::text AS prior_root,
       COALESCE(prior.recovery_origin, '')::text AS prior_origin,
       COALESCE(prior.attempt_number, 0)::integer AS prior_attempt,
       reply.replied::boolean AS replied,
       -- Eligibility subset of GetRestartResumeRunSnapshot.
       (SELECT max(ev.created_at)
        FROM agent_runtime_status_events ev
        WHERE ev.local_run_id = source.run_id
          AND NOT (ev.event_type = 'status.changed' AND ev.payload->>'status' = 'stopped')
       )::timestamptz AS last_status_event_created_at,
       agent_local_run_serves_chat(source.run_id)::boolean AS serves_chat,
       COALESCE(
           NULLIF(agent_local_run_effective_visibility_kind(source.run_id, source.visibility_kind), ''),
           (
               SELECT agent_runtime_input_visibility_kind(inp.payload, COALESCE(inp.source_inbox_id, ''), inp.source_kind)::text
               FROM agent_local_run_inputs link
               JOIN agent_runtime_inputs inp
                 ON inp.context_key = link.context_key AND inp.input_id = link.input_id
               WHERE link.run_id = source.run_id AND link.relation = 'initial'
               ORDER BY agent_local_run_visibility_rank(
                   agent_runtime_input_visibility_kind(inp.payload, COALESCE(inp.source_inbox_id, ''), inp.source_kind)::text
               ) DESC
               LIMIT 1
           ),
           ''
       )::text AS resolved_visibility_kind,
       -- Probe each partial index. Combining statuses into an IN list can
       -- turn this into a hashed scan of all historical Runs.
       (EXISTS (
           SELECT 1 FROM agent_local_runs active
           WHERE active.context_key = source.context_key AND active.status = 'running'
       ) OR EXISTS (
           SELECT 1 FROM agent_local_runs queued
           WHERE queued.context_key = source.context_key AND queued.status = 'queued'
       ))::boolean AS has_active_run_on_context,
       (SELECT (newest.created_at, newest.run_id) > (source.created_at, source.run_id)
        FROM agent_local_runs newest
        WHERE newest.context_key = source.context_key
        ORDER BY newest.created_at DESC, newest.run_id DESC LIMIT 1
       )::boolean AS superseded_by_newer_run,
       EXISTS (
           SELECT 1 FROM agent_local_run_inputs link
           WHERE link.run_id = source.run_id
             AND link.relation = 'initial'
       )::boolean AS has_initial_inputs,
       EXISTS (
           SELECT 1 FROM decisions d
           WHERE d.tenant_id = ctx.tenant_id
             AND d.room_id = COALESCE(source.status_room_id, ctx.room_id)
             AND d.requested_by_actor_id = ctx.agent_actor_id
             AND d.status IN ('pending', 'authorizing')
             AND (d.expires_at IS NULL OR d.expires_at > statement_timestamp())
             AND NOT (d.request ? 'runtime' AND d.request->'runtime'->>'kind' = 'native_question')
       )::boolean AS has_open_non_native_decision,
       EXISTS (
           SELECT 1 FROM agent_local_run_inputs link
           JOIN agent_runtime_inputs inp
             ON inp.context_key = link.context_key AND inp.input_id = link.input_id
           JOIN room_agent_message_cancellations cancel_row
             ON cancel_row.agent_actor_id = ctx.agent_actor_id
            AND cancel_row.message_id = ANY(array_prepend(inp.source_message_id,
                ARRAY(SELECT jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
                         THEN inp.payload->'invocationMessageIds' ELSE '[]'::jsonb END))))
           WHERE link.run_id = source.run_id
       )::boolean AS has_canceled_room_messages,
       (ctx.context_kind <> 'document' OR agent_document_run_claimable(source.run_id, source.context_key))::boolean AS document_run_claimable,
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
FROM targets t
JOIN agent_local_runs source ON source.run_id = t.run_id
JOIN agent_execution_contexts ctx ON ctx.context_key = source.context_key
LEFT JOIN agent_registrations reg ON reg.tenant_id = t.tenant_id AND reg.agent_management_id = ctx.agent_management_id
LEFT JOIN restart_resume_settings pref ON pref.tenant_id = t.tenant_id
LEFT JOIN versions hint ON hint.tenant_id = t.tenant_id AND hint.computer_id = t.computer_id
LEFT JOIN LATERAL (
    SELECT p.root_run_id, p.attempt_number, p.recovery_origin
    FROM agent_run_restart_recoveries p WHERE p.resumed_run_id = t.run_id
    LIMIT 1
) prior ON true
-- Keep the same attribution, continuation and delegated handoff rules as
-- GetAgentLocalRunReplyDelivered, scoped to each source instead of a round trip.
CROSS JOIN LATERAL (
    SELECT ARRAY(
        SELECT ctx.room_id WHERE ctx.room_id IS NOT NULL
        UNION ALL
        SELECT thread.id FROM rooms thread
        WHERE thread.parent_room_id = ctx.room_id AND thread.deleted_at IS NULL
    ) AS room_ids
) scope
CROSS JOIN LATERAL (
    SELECT (
        EXISTS (
            SELECT 1
            FROM messages message
            WHERE message.local_run_id=source.run_id
              AND message.message_kind='conversation'
              AND NOT message.continues
              AND NOT EXISTS (
                  SELECT 1
                  FROM decisions decision
                  WHERE decision.message_id=message.id
                    AND decision.kind='search_key'
                    AND coalesce(decision.view->>'reason','') IN ('setup_tip','quota_tip')
              )
        )
        OR EXISTS (
            SELECT 1
            FROM agent_presentation_sequences sequence
            WHERE sequence.local_run_id=source.run_id
        )
        OR (
            source.started_at IS NOT NULL
            AND ctx.room_id IS NOT NULL
            AND EXISTS (
                SELECT 1
                FROM unnest(scope.room_ids) AS candidate(room_id)
                CROSS JOIN LATERAL (
                    SELECT 1
                    FROM messages message
                    WHERE message.tenant_id=ctx.tenant_id
                      AND message.author_actor_id=ctx.agent_actor_id
                      AND message.message_kind='conversation'
                      AND NOT message.continues
                      AND message.local_run_id IS NULL
                      AND message.created_at>=source.started_at
                      AND message.created_at<=COALESCE(source.finished_at, 'infinity'::timestamptz)
                      AND message.room_id = candidate.room_id
                      AND NOT EXISTS (
                          SELECT 1
                          FROM decisions decision
                          WHERE decision.message_id=message.id
                            AND decision.kind='search_key'
                            AND coalesce(decision.view->>'reason','') IN ('setup_tip','quota_tip')
                      )
                    ORDER BY message.created_at, message.id LIMIT 1
                ) visible
            )
        )
        OR (
            source.started_at IS NOT NULL
            AND ctx.room_id IS NOT NULL
            AND EXISTS (
                SELECT 1
                FROM agent_presentation_sequences sequence
                WHERE sequence.tenant_id=ctx.tenant_id
                  AND sequence.agent_actor_id=ctx.agent_actor_id
                  AND sequence.local_run_id IS NULL
                  AND sequence.created_at>=source.started_at
                  AND (source.finished_at IS NULL OR sequence.created_at<=source.finished_at)
                  AND sequence.room_id = ANY(scope.room_ids)
            )
        )
        OR (
            source.started_at IS NOT NULL
            AND ctx.room_id IS NOT NULL
            AND EXISTS (
                SELECT 1
                FROM message_reactions reaction
                WHERE reaction.tenant_id=ctx.tenant_id
                  AND reaction.actor_id=ctx.agent_actor_id
                  AND reaction.created_at>=source.started_at
                  AND (source.finished_at IS NULL OR reaction.created_at<=source.finished_at)
                  AND reaction.room_id = ANY(scope.room_ids)
            )
        )
        OR (
            source.started_at IS NOT NULL
            AND (
                EXISTS (
                    SELECT 1
                    FROM messages message
                    WHERE message.local_run_id=source.run_id
                      AND message.message_kind='conversation'
                      AND message.continues
                )
                OR (
                    ctx.room_id IS NOT NULL
                    AND EXISTS (
                        SELECT 1
                        FROM unnest(scope.room_ids) AS candidate(room_id)
                        CROSS JOIN LATERAL (
                            SELECT 1
                            FROM messages message
                            WHERE message.tenant_id=ctx.tenant_id
                              AND message.author_actor_id=ctx.agent_actor_id
                              AND message.message_kind='conversation'
                              AND message.continues
                              AND message.local_run_id IS NULL
                              AND message.created_at>=source.started_at
                              AND message.created_at<=COALESCE(source.finished_at, 'infinity'::timestamptz)
                              AND message.room_id = candidate.room_id
                            ORDER BY message.created_at, message.id LIMIT 1
                        ) visible
                    )
                )
            )
            AND EXISTS (
                SELECT 1
                FROM task_execution_generations generation
                JOIN task_meta_messages task_msg
                  ON task_msg.tenant_id=generation.tenant_id
                 AND task_msg.task_id=generation.task_id
                 AND task_msg.agent_actor_id=generation.result_agent_actor_id
                WHERE generation.tenant_id=ctx.tenant_id
                  AND generation.coordinator_context_key=source.context_key
                  AND task_msg.author_actor_id=ctx.agent_actor_id
                  AND task_msg.source='message'
                  AND task_msg.created_at>=source.started_at
                  AND (source.finished_at IS NULL OR task_msg.created_at<=source.finished_at)
            )
        )
    )::boolean AS replied
) reply;

-- name: InsertInterruptedRecoveries :many
-- A late observation cannot overwrite any existing decision, including a
-- concurrent manual resume. Return only newly saved decisions for publication.
INSERT INTO agent_run_restart_recoveries (
    source_run_id, root_run_id, context_key, tenant_id, status_room_id,
    interrupted_cause, last_activity_at, attempt_number, recovery_state,
    suppression_reason, next_eligible_at
)
SELECT d.source_run_id, d.root_run_id, d.context_key, d.tenant_id, d.status_room_id,
       d.interrupted_cause, d.last_activity_at, d.attempt_number, d.recovery_state,
       d.suppression_reason, d.next_eligible_at
FROM jsonb_populate_recordset(NULL::agent_run_restart_recoveries, sqlc.arg(decisions)::jsonb) d
ORDER BY d.source_run_id
ON CONFLICT (source_run_id) DO NOTHING
RETURNING *;

-- name: PublishInterruptionInvalidations :exec
SELECT publish_teamhub_realtime_wake('tenant:' || w.tenant_id, 'invalidate.room-run-status', w.room_id, 0, 0)
FROM (SELECT unnest(sqlc.arg(tenant_ids)::text[]) AS tenant_id,
             unnest(sqlc.arg(room_ids)::text[]) AS room_id) w;

-- name: ConsumeObservedShutdownHints :one
-- Verify the exact versions read, in stable lock order. Retire their shadowed
-- predecessors too, so a short update TTL cannot resurrect a longer quit.
-- A same-device sibling may still need the winning version on Finish or Sweep.
WITH observed AS MATERIALIZED (
    SELECT locked.* FROM (
        SELECT value->>'id' AS id, value->>'tenant_id' AS tenant_id,
               value->>'computer_id' AS computer_id, value->>'cause' AS cause,
               (value->>'reported_at')::timestamptz AS reported_at,
               (value->>'expires_at')::timestamptz AS expires_at
        FROM jsonb_array_elements(sqlc.arg(versions)::jsonb)
        ORDER BY 1
    ) expected
    CROSS JOIN LATERAL (
        SELECT h.* FROM restart_resume_shutdown_hints h
        WHERE h.id = expected.id AND h.consumed_at IS NULL
          AND (h.tenant_id, h.computer_id, h.cause, h.reported_at, h.expires_at) =
              (expected.tenant_id, expected.computer_id, expected.cause, expected.reported_at, expected.expires_at)
        FOR UPDATE OF h
    ) locked
), needed AS MATERIALIZED (
    SELECT o.id FROM observed o
    WHERE o.expires_at > statement_timestamp() AND (
        EXISTS (
            SELECT 1 FROM agent_local_runs r
            JOIN agent_execution_contexts c ON c.context_key = r.context_key
            JOIN agent_registrations a ON a.tenant_id = c.tenant_id AND a.agent_management_id = c.agent_management_id
            WHERE r.status = 'running' AND c.context_kind <> 'alter_ego'
              AND c.tenant_id = o.tenant_id AND a.computer_id = o.computer_id
              AND COALESCE(r.started_at, r.created_at) <= o.reported_at + interval '5 seconds'
        ) OR (o.cause = 'manual_quit' AND EXISTS (
            SELECT 1 FROM agent_run_restart_recoveries pending
            JOIN agent_local_runs r ON r.run_id = pending.source_run_id
            JOIN agent_execution_contexts c ON c.context_key = r.context_key
            JOIN agent_registrations a ON a.tenant_id = c.tenant_id AND a.agent_management_id = c.agent_management_id
            WHERE pending.recovery_state = 'scheduled' AND pending.interrupted_cause <> 'manual_quit'
              AND pending.tenant_id = o.tenant_id AND a.computer_id = o.computer_id
              AND COALESCE(r.started_at, r.created_at) <= o.reported_at
        ))
    )
), covered AS MATERIALIZED (
    -- Limit writes even after a burst of reports. Drain oldest first so the
    -- winning version remains a fence until every predecessor is retired.
    SELECT candidate.id FROM observed o
    CROSS JOIN LATERAL (
        SELECT h.id FROM restart_resume_shutdown_hints h
        WHERE h.tenant_id = o.tenant_id AND h.computer_id = o.computer_id
          AND h.consumed_at IS NULL AND h.reported_at >= statement_timestamp() - sqlc.arg(quit_lifetime)::interval
          AND (h.reported_at, h.id) <= (o.reported_at, o.id)
        ORDER BY h.reported_at, h.id LIMIT 64
    ) candidate
), retired AS (
    UPDATE restart_resume_shutdown_hints h SET consumed_at = clock_timestamp()
    WHERE h.consumed_at IS NULL AND h.id = ANY(ARRAY(
        SELECT c.id FROM covered c WHERE NOT EXISTS (SELECT FROM needed n WHERE n.id = c.id)
    ))
)
SELECT count(*) FROM observed;

-- name: SuppressScheduledRunForQuit :execrows
UPDATE agent_run_restart_recoveries SET recovery_state = 'suppressed_manual_quit',
    suppression_reason = 'manual_quit', interrupted_cause = 'manual_quit',
    next_eligible_at = NULL, updated_at = clock_timestamp()
WHERE source_run_id = sqlc.arg(source_run_id)::text AND recovery_state = 'scheduled'
  AND resumed_run_id IS NULL;

-- name: LatestShutdownHintAtDispatch :one
-- Do not filter on expiry until after choosing a version. A short-lived
-- update can still supersede an older manual quit while awaiting cleanup.
SELECT h.* FROM restart_resume_shutdown_hints h
WHERE h.tenant_id = sqlc.arg(tenant_id) AND h.computer_id = sqlc.arg(computer_id)
  AND h.computer_id <> '' AND h.consumed_at IS NULL
  AND h.reported_at >= sqlc.arg(started_at)::timestamptz
ORDER BY h.reported_at DESC, h.id DESC LIMIT 1;

-- name: RetireIdleShutdownHints :exec
-- Only a Computer actually taken offline by an empty epoch can be idle.
-- A pending dispatch on that Computer must still see a late quit. Delegated
-- Tasks use consumed_at as a fence, so keep the durable rows.
WITH idle AS (
    SELECT h.id FROM local_computers lc
    CROSS JOIN LATERAL (
        SELECT hint.id, hint.tenant_id, hint.computer_id, hint.reported_at
        FROM restart_resume_shutdown_hints hint
        WHERE hint.tenant_id = lc.owner_tenant_id AND hint.computer_id = lc.computer_id
          AND hint.consumed_at IS NULL
          AND hint.reported_at >= statement_timestamp() - interval '24 hours'
          AND hint.reported_at < (SELECT started_at FROM agent_service_epochs)
        ORDER BY hint.reported_at, hint.id LIMIT 64
    ) h
    WHERE lc.computer_id = ANY(sqlc.arg(computer_ids)::text[])
      AND NOT EXISTS (
          SELECT FROM agent_local_runs r
          JOIN agent_execution_contexts c ON c.context_key = r.context_key
          JOIN agent_registrations a ON a.tenant_id = c.tenant_id AND a.agent_management_id = c.agent_management_id
          WHERE r.status = 'running' AND c.context_kind <> 'alter_ego'
            AND c.tenant_id = h.tenant_id AND a.computer_id = h.computer_id
      )
      AND NOT EXISTS (
          SELECT FROM agent_run_restart_recoveries pending
          JOIN agent_execution_contexts c ON c.context_key = pending.context_key
          JOIN agent_registrations a ON a.tenant_id = c.tenant_id AND a.agent_management_id = c.agent_management_id
          WHERE pending.recovery_state = 'scheduled'
            AND pending.tenant_id = h.tenant_id AND a.computer_id = h.computer_id
      )
    ORDER BY h.tenant_id, h.reported_at, h.id LIMIT 64
)
UPDATE restart_resume_shutdown_hints h SET consumed_at = clock_timestamp()
WHERE h.consumed_at IS NULL AND h.id = ANY(ARRAY(SELECT id FROM idle));

-- name: ExpireShutdownHints :exec
-- Retire shadowed versions oldest first. Removing only an expired upgrade
-- would otherwise expose an older live quit. Both the input and writes are
-- capped, and the partial index excludes already retired history.
WITH expired AS MATERIALIZED (
    SELECT h.* FROM restart_resume_shutdown_hints h
    WHERE h.consumed_at IS NULL AND h.expires_at <= statement_timestamp()
    ORDER BY h.tenant_id, h.reported_at DESC LIMIT 64 FOR UPDATE OF h SKIP LOCKED
), victims AS (
    SELECT e.id, e.reported_at FROM expired e
    UNION
    -- A quit reported more than one full lifetime ago cannot still be
    -- live. Probe only predecessors of more recent expired upgrades.
    SELECT older.id, older.reported_at FROM expired e
    CROSS JOIN LATERAL (
        SELECT h.id, h.reported_at FROM restart_resume_shutdown_hints h
        WHERE h.tenant_id = e.tenant_id AND h.computer_id = e.computer_id
          AND h.consumed_at IS NULL
          AND h.reported_at >= statement_timestamp() - sqlc.arg(quit_lifetime)::interval
          AND (h.reported_at, h.id) < (e.reported_at, e.id)
        ORDER BY h.reported_at, h.id LIMIT 64
    ) older
    WHERE e.reported_at >= statement_timestamp() - sqlc.arg(quit_lifetime)::interval
      AND e.cause <> 'manual_quit'
    ORDER BY 2, 1 LIMIT 64
)
UPDATE restart_resume_shutdown_hints h SET consumed_at = clock_timestamp()
WHERE h.consumed_at IS NULL AND h.id = ANY(ARRAY(SELECT id FROM victims));
