-- name: InsertPendingWake :exec
INSERT INTO proactive_pending_wakes (id, tenant_id, room_id, author_actor_id, agent_actor_id, body, tracking_item_id, source, connection_grant,
                                     local_computer_id, webhook_endpoint_id, fired_routine_id, fired_routine_instruction, routine_run_id, deliver_at, urgent, external_trigger, plan_item_ids)
VALUES (sqlc.arg(id), sqlc.arg(tenant_id), sqlc.arg(room_id), sqlc.arg(author_actor_id),
        sqlc.arg(agent_actor_id), sqlc.arg(body), sqlc.narg(tracking_item_id), sqlc.arg(source), sqlc.arg(connection_grant),
        sqlc.narg(local_computer_id), sqlc.narg(webhook_endpoint_id), sqlc.narg(fired_routine_id), sqlc.narg(fired_routine_instruction), sqlc.narg(routine_run_id), sqlc.narg(deliver_at), sqlc.arg(urgent), sqlc.arg(external_trigger), sqlc.narg(plan_item_ids)::text[]);

-- name: LockRoomPendingWakes :exec
-- Serializes delivery for one Room so wakes go out once and in order.
SELECT pg_advisory_xact_lock(hashtextextended('proactive_pending_wakes:' || sqlc.arg(room_id)::text, 0));

-- name: GetPendingWakeRoom :one
SELECT wake.room_id, wake.delivered_at
FROM proactive_pending_wakes wake
JOIN rooms room
  ON room.id=wake.room_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
JOIN agent_registrations registration
  ON registration.actor_id=wake.agent_actor_id
 AND registration.tenant_id=wake.tenant_id
 AND registration.status='active'
WHERE wake.id=sqlc.arg(id)::text;

-- name: ListUndeliveredWakes :many
SELECT wake.*
FROM proactive_pending_wakes wake
JOIN rooms room
  ON room.id=wake.room_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
JOIN agent_registrations registration
  ON registration.actor_id=wake.agent_actor_id
 AND registration.tenant_id=wake.tenant_id
 AND registration.status='active'
WHERE wake.room_id=sqlc.arg(room_id)::text AND wake.delivered_at IS NULL
ORDER BY wake.created_at, wake.id;

-- name: MarkWakeDelivered :exec
UPDATE proactive_pending_wakes SET delivered_at=clock_timestamp(), message_id=sqlc.arg(message_id)::text,
    body=sqlc.arg(body)::text, plan_item_ids=sqlc.narg(plan_item_ids)::text[]
WHERE id=sqlc.arg(id)::text;

-- name: DeleteOldDeliveredWakes :exec
-- Keep recent wake provenance for reply attribution; older replies are already quiet.
DELETE FROM proactive_pending_wakes
WHERE room_id=sqlc.arg(room_id)::text AND delivered_at < now() - interval '1 day';

-- name: GetRoomLastConversationAt :one
-- Only answers from a Run started by a delivered wake are excluded. Ordinary
-- replies, including late results and Runs merely steered by a wake, reset quiet.
WITH tip_conv AS (
  SELECT tip.created_at, tip.author_actor_id, tip.local_run_id, author.kind AS author_kind
  FROM (
    SELECT m.created_at, m.author_actor_id, m.local_run_id
    FROM (
      SELECT m.created_at, m.author_actor_id, m.local_run_id, m.message_kind
      FROM messages m
      WHERE m.room_id=sqlc.arg(room_id)::text
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 32
    ) m
    WHERE m.message_kind='conversation'
    LIMIT 1
  ) tip
  JOIN actors author ON author.id=tip.author_actor_id
),
tip_result AS (
  SELECT CASE
    WHEN tip.author_kind='human' OR tip.local_run_id IS NULL THEN tip.created_at
    WHEN EXISTS (
      SELECT 1
      FROM agent_local_run_inputs human_relation
      JOIN agent_runtime_inputs human_input
        ON human_input.context_key=human_relation.context_key
       AND human_input.input_id=human_relation.input_id
      JOIN messages human_message
        ON human_message.id=human_input.source_message_id
       AND human_message.room_id=sqlc.arg(room_id)::text
       AND human_message.message_kind='conversation'
      JOIN actors human_author
        ON human_author.id=human_message.author_actor_id
       AND human_author.kind='human'
      WHERE human_relation.run_id=tip.local_run_id
        AND human_relation.created_at <= tip.created_at
        AND human_input.source_message_id IS NOT NULL
    ) THEN tip.created_at
    WHEN (
      SELECT 1
      FROM proactive_pending_wakes wake
      WHERE wake.room_id=sqlc.arg(room_id)::text
      ORDER BY wake.created_at DESC, wake.id DESC
      LIMIT 1
    ) IS NULL THEN tip.created_at
    WHEN EXISTS (
      SELECT 1
      FROM (
        SELECT DISTINCT elem #>> '{}' AS message_id
        FROM agent_local_run_inputs human_relation
        JOIN agent_runtime_inputs human_input
          ON human_input.context_key=human_relation.context_key
         AND human_input.input_id=human_relation.input_id
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(human_input.payload->'invocationMessageIds')='array'
               THEN human_input.payload->'invocationMessageIds'
               ELSE '[]'::jsonb END
        ) AS elem
        WHERE human_relation.run_id=tip.local_run_id
          AND human_relation.created_at <= tip.created_at
          AND jsonb_typeof(elem)='string'
      ) tip_ref
      JOIN messages human_message
        ON human_message.id=tip_ref.message_id
       AND human_message.room_id=sqlc.arg(room_id)::text
       AND human_message.message_kind='conversation'
      JOIN actors human_author
        ON human_author.id=human_message.author_actor_id
       AND human_author.kind='human'
    ) THEN tip.created_at
  END AS created_at
  FROM tip_conv tip
),
room_conv AS MATERIALIZED (
  SELECT m.id, m.created_at, m.author_actor_id, m.local_run_id, author.kind AS author_kind
  FROM messages m
  JOIN actors author ON author.id=m.author_actor_id
  WHERE m.room_id=sqlc.arg(room_id)::text
    AND m.message_kind='conversation'
),
base_summary AS MATERIALIZED (
  SELECT max(created_at) FILTER (WHERE author_kind='human' OR local_run_id IS NULL) AS easy_max,
         coalesce(bool_or(author_kind='human'), false) AS has_human_conv
  FROM room_conv
),
candidate_runs AS MATERIALIZED (
  SELECT rc.local_run_id,
         rc.author_actor_id,
         max(rc.created_at) AS max_created_at
  FROM room_conv rc
  CROSS JOIN base_summary bs
  WHERE rc.author_kind <> 'human'
    AND rc.local_run_id IS NOT NULL
    AND (bs.easy_max IS NULL OR rc.created_at > bs.easy_max)
  GROUP BY rc.local_run_id, rc.author_actor_id
),
candidate_run_inputs AS MATERIALIZED (
  SELECT cand.local_run_id,
         cand.author_actor_id,
         ref.is_initial,
         ref.is_before_tip,
         ref.source_message_id,
         ref.invocation_message_ids
  FROM candidate_runs cand
  CROSS JOIN LATERAL (
    SELECT relation.relation='initial' AS is_initial,
           relation.created_at <= cand.max_created_at AS is_before_tip,
           input.source_message_id,
           CASE WHEN jsonb_typeof(input.payload->'invocationMessageIds')='array'
                THEN input.payload->'invocationMessageIds'
                ELSE '[]'::jsonb END AS invocation_message_ids
    FROM agent_local_run_inputs relation
    JOIN agent_runtime_inputs input
      ON input.context_key=relation.context_key
     AND input.input_id=relation.input_id
    WHERE relation.run_id=cand.local_run_id
      AND (relation.relation='initial' OR relation.created_at <= cand.max_created_at)
    OFFSET 0
  ) ref
  WHERE (
    SELECT 1
    FROM proactive_pending_wakes wake
    WHERE wake.room_id=sqlc.arg(room_id)::text
    ORDER BY wake.created_at DESC, wake.id DESC
    LIMIT 1
  ) IS NOT NULL
),
candidate_run_refs AS MATERIALIZED (
  SELECT cri.source_message_id AS message_id,
         cri.author_actor_id,
         cri.local_run_id,
         cri.is_initial,
         cri.is_before_tip
  FROM candidate_run_inputs cri
  WHERE cri.source_message_id IS NOT NULL
  UNION
  SELECT elem #>> '{}' AS message_id,
         cri.author_actor_id,
         cri.local_run_id,
         cri.is_initial,
         cri.is_before_tip
  FROM candidate_run_inputs cri
  CROSS JOIN LATERAL jsonb_array_elements(cri.invocation_message_ids) AS elem
  WHERE jsonb_typeof(elem)='string'
),
human_overridden_runs AS MATERIALIZED (
  SELECT DISTINCT r.local_run_id, r.author_actor_id
  FROM candidate_run_refs r
  JOIN room_conv hm
    ON hm.id=r.message_id
   AND hm.author_kind='human'
  WHERE r.is_before_tip
    AND EXISTS (SELECT 1 FROM base_summary bs WHERE bs.has_human_conv)
),
wake_started_runs AS MATERIALIZED (
  SELECT matched.local_run_id, matched.author_actor_id
  FROM (
    SELECT r.local_run_id, r.author_actor_id, wake.message_id AS wake_message_id
    FROM (
      SELECT wake.agent_actor_id, wake.message_id
      FROM proactive_pending_wakes wake
      WHERE wake.room_id=sqlc.arg(room_id)::text
        AND wake.delivered_at IS NOT NULL
        AND wake.message_id IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM (
            SELECT cand.local_run_id, cand.author_actor_id FROM candidate_runs cand
            EXCEPT
            SELECT ho.local_run_id, ho.author_actor_id FROM human_overridden_runs ho
          ) unverified
        )
      OFFSET 0
    ) wake
    FULL JOIN (
      SELECT r.local_run_id, r.author_actor_id, r.message_id
      FROM candidate_run_refs r
      WHERE r.is_initial
    ) r
      ON r.author_actor_id=wake.agent_actor_id
     AND r.message_id=wake.message_id
    OFFSET 0
  ) matched
  WHERE matched.local_run_id IS NOT NULL
    AND matched.wake_message_id IS NOT NULL
  GROUP BY matched.local_run_id, matched.author_actor_id
)
SELECT coalesce(
  (SELECT created_at FROM tip_result),
  (
    SELECT greatest(
      (SELECT easy_max FROM base_summary),
      (
        SELECT max(resolved.max_created_at)
        FROM (
          SELECT max(combined.max_created_at) AS max_created_at
          FROM (
            SELECT cand.local_run_id, cand.author_actor_id, cand.max_created_at, false AS is_wake, false AS is_human
            FROM candidate_runs cand
            UNION ALL
            SELECT ws.local_run_id, ws.author_actor_id, NULL::timestamptz, true, false
            FROM wake_started_runs ws
            UNION ALL
            SELECT ho.local_run_id, ho.author_actor_id, NULL::timestamptz, false, true
            FROM human_overridden_runs ho
          ) combined
          GROUP BY combined.local_run_id, combined.author_actor_id
          HAVING max(combined.max_created_at) IS NOT NULL
             AND (NOT bool_or(combined.is_wake) OR bool_or(combined.is_human))
        ) resolved
      )
    )
  ),
  '-infinity'::timestamptz
)::timestamptz;

-- name: GetAnotherMeDirectRoomAgent :one
-- The AnotherMe of a direct Room, when the Room is a Human's AnotherMe Room.
SELECT direct.direct_agent_actor_id::text AS agent_actor_id, direct.direct_human_actor_id::text AS human_actor_id
FROM rooms direct
JOIN agent_registrations registration
  ON registration.actor_id=direct.direct_agent_actor_id AND registration.represented_human_actor_id=direct.direct_human_actor_id
WHERE direct.id=sqlc.arg(room_id)::text AND registration.tenant_id=sqlc.arg(tenant_id)::text
  AND registration.agent_type='anotherme' AND registration.status<>'revoked';

-- name: GetAnotherMeRoomForAgent :one
-- The AnotherMe direct Room of an active AnotherMe, addressed by Agent Service.
SELECT direct.id AS room_id, direct.direct_agent_actor_id::text AS agent_actor_id,
       direct.direct_human_actor_id::text AS human_actor_id, registration.tenant_id
FROM agent_registrations registration
JOIN rooms direct
  ON direct.direct_agent_actor_id=registration.actor_id AND direct.direct_human_actor_id=registration.represented_human_actor_id
WHERE registration.agent_management_id=sqlc.arg(agent_management_id)::text AND direct.id=sqlc.arg(room_id)::text
  AND registration.agent_type='anotherme' AND registration.status='active';

-- name: CountRoomConversationMessages :one
SELECT count(*)::bigint FROM messages
WHERE room_id=sqlc.arg(room_id)::text AND message_kind='conversation';

-- name: ListRoomConversationWindow :many
-- One window of ordinary conversation, oldest first, after the judged ones.
SELECT m.id, m.body, m.created_at, author.kind AS author_kind
FROM messages m
JOIN actors author ON author.id=m.author_actor_id
WHERE m.room_id=sqlc.arg(room_id)::text AND m.message_kind='conversation'
ORDER BY m.created_at, m.id
OFFSET sqlc.arg(skip)::bigint LIMIT sqlc.arg(take)::bigint;

-- name: GetConversationWindowProgress :one
SELECT judged_count FROM proactive_conversation_windows WHERE room_id=sqlc.arg(room_id)::text;

-- name: StartConversationWindowProgress :exec
INSERT INTO proactive_conversation_windows (room_id, tenant_id, judged_count)
VALUES (sqlc.arg(room_id), sqlc.arg(tenant_id), sqlc.arg(judged_count))
ON CONFLICT (room_id) DO NOTHING;

-- name: AdvanceConversationWindowProgress :execrows
UPDATE proactive_conversation_windows SET judged_count=sqlc.arg(judged_count), updated_at=now()
WHERE room_id=sqlc.arg(room_id)::text AND judged_count=sqlc.arg(expected_judged_count);

-- name: LockDeliveryTrackingItems :many
-- All IDs originate in persisted wakes or their Room inputs. Lock the
-- transaction's entire set before testing eligibility in delivery order.
SELECT id, tenant_id, owner_actor_id, created_at FROM memory_index.tracking_items
WHERE status='open' AND (id=ANY(sqlc.arg(ids)::text[])
  OR owner_actor_id=ANY(sqlc.arg(rebuild_owners)::text[]))
ORDER BY id FOR SHARE;

-- name: ListOpenTrackingItemsByID :many
-- Lock in item order like sends and closures, then present by deadline.
SELECT id, kind, content, due_at, due_text FROM (
  SELECT id, kind, content, due_at, due_text
  FROM memory_index.tracking_items
  WHERE tenant_id=sqlc.arg(tenant_id)::text AND owner_actor_id=sqlc.arg(owner_actor_id)::text
    AND id = ANY(sqlc.arg(ids)::text[]) AND status='open'
  ORDER BY id FOR SHARE
) locked
ORDER BY due_at NULLS LAST, id;

-- name: DeletePendingWake :exec
DELETE FROM proactive_pending_wakes WHERE id=sqlc.arg(id)::text AND delivered_at IS NULL;

-- name: DeleteRoomUndeliveredWakes :exec
WITH deleted AS (
    DELETE FROM proactive_pending_wakes
    WHERE room_id=sqlc.arg(room_id)::text AND delivered_at IS NULL
    RETURNING routine_run_id, tenant_id
)
UPDATE routine_runs
SET status='canceled',
    finished_at=clock_timestamp(),
    summary='canceled: room wakes cleared',
    updated_at=clock_timestamp()
FROM deleted
WHERE routine_runs.id=deleted.routine_run_id
  AND routine_runs.tenant_id=deleted.tenant_id
  AND routine_runs.status='running';

-- name: DeleteAgentUndeliveredWakes :exec
WITH deleted AS (
    DELETE FROM proactive_pending_wakes
    WHERE tenant_id=sqlc.arg(tenant_id)::text
      AND agent_actor_id=sqlc.arg(agent_actor_id)::text
      AND delivered_at IS NULL
    RETURNING routine_run_id, tenant_id
)
UPDATE routine_runs
SET status='canceled',
    finished_at=clock_timestamp(),
    summary='canceled: agent wakes cleared',
    updated_at=clock_timestamp()
FROM deleted
WHERE routine_runs.id=deleted.routine_run_id
  AND routine_runs.tenant_id=deleted.tenant_id
  AND routine_runs.status='running';

-- name: DeleteUndeliveredWakeForRoutineRun :execrows
DELETE FROM proactive_pending_wakes
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND room_id=sqlc.arg(room_id)::text
  AND fired_routine_id=sqlc.arg(routine_id)::text
  AND routine_run_id=sqlc.arg(routine_run_id)::text
  AND delivered_at IS NULL;

-- name: DeleteUndeliveredWakesForRoutine :execrows
DELETE FROM proactive_pending_wakes
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND room_id=sqlc.arg(room_id)::text
  AND fired_routine_id=sqlc.arg(routine_id)::text
  AND delivered_at IS NULL;

-- name: ListUndeliveredWakeRoomIDsForRoutines :many
SELECT DISTINCT room_id
FROM proactive_pending_wakes
WHERE fired_routine_id=ANY(sqlc.arg(routine_ids)::text[])
  AND delivered_at IS NULL
ORDER BY room_id ASC;

-- name: DeleteUndeliveredWakesForRoutines :execrows
DELETE FROM proactive_pending_wakes
WHERE fired_routine_id=ANY(sqlc.arg(routine_ids)::text[])
  AND delivered_at IS NULL;

-- name: GetUndeliveredWakeForRoutineRun :one
SELECT *
FROM proactive_pending_wakes
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND room_id=sqlc.arg(room_id)::text
  AND fired_routine_id=sqlc.arg(routine_id)::text
  AND routine_run_id=sqlc.arg(routine_run_id)::text
  AND delivered_at IS NULL
FOR NO KEY UPDATE;

-- name: UpdateUndeliveredWakeBody :execrows
UPDATE proactive_pending_wakes
SET body=sqlc.arg(body)::text
WHERE id=sqlc.arg(id)::text
  AND delivered_at IS NULL;

-- name: ListUndeliveredWakeRoomIDsForWebhookEndpoint :many
SELECT DISTINCT room_id
FROM proactive_pending_wakes
WHERE webhook_endpoint_id = sqlc.arg(webhook_endpoint_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND delivered_at IS NULL
ORDER BY room_id ASC;

-- name: CancelUndeliveredWakesForWebhookEndpoint :exec
WITH deleted AS (
    DELETE FROM proactive_pending_wakes
    WHERE webhook_endpoint_id = sqlc.arg(webhook_endpoint_id)::text
      AND tenant_id = sqlc.arg(tenant_id)::text
      AND delivered_at IS NULL
    RETURNING routine_run_id, tenant_id
)
UPDATE routine_runs
SET status = 'canceled',
    finished_at = clock_timestamp(),
    summary = 'canceled: webhook endpoint deleted',
    updated_at = clock_timestamp()
FROM deleted
WHERE routine_runs.id = deleted.routine_run_id
  AND routine_runs.tenant_id = deleted.tenant_id
  AND routine_runs.status = 'running';

-- name: ListUndeliveredWakeRoomIDsForWebhookEndpoints :many
SELECT DISTINCT room_id
FROM proactive_pending_wakes
WHERE webhook_endpoint_id = ANY(sqlc.arg(webhook_endpoint_ids)::text[])
  AND delivered_at IS NULL
ORDER BY room_id ASC;

-- name: CancelUndeliveredWakesForWebhookEndpoints :exec
WITH deleted AS (
    DELETE FROM proactive_pending_wakes
    WHERE webhook_endpoint_id = ANY(sqlc.arg(webhook_endpoint_ids)::text[])
      AND delivered_at IS NULL
    RETURNING routine_run_id, tenant_id
)
UPDATE routine_runs
SET status = 'canceled',
    finished_at = clock_timestamp(),
    summary = sqlc.arg(summary)::text,
    updated_at = clock_timestamp()
FROM deleted
WHERE routine_runs.id = deleted.routine_run_id
  AND routine_runs.tenant_id = deleted.tenant_id
  AND routine_runs.status = 'running';

-- name: ListRunningRoutineRunsForWebhookEndpoints :many
SELECT DISTINCT
       rr.id,
       rr.tenant_id,
       rr.room_id,
       rr.routine_id,
       rr.run_session_id,
       rr.message_id
FROM routine_runs rr
WHERE rr.status = 'running'
  AND (
      rr.webhook_endpoint_id = ANY(sqlc.arg(webhook_endpoint_ids)::text[])
      OR EXISTS (
          SELECT 1
          FROM proactive_pending_wakes wake
          WHERE wake.routine_run_id = rr.id
            AND wake.tenant_id = rr.tenant_id
            AND wake.webhook_endpoint_id = ANY(sqlc.arg(webhook_endpoint_ids)::text[])
      )
  )
ORDER BY rr.id ASC;
