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
-- Use the same room selectivity for the probe and history across prepared calls.
-- Otherwise a large first room can keep later one-message rooms on custom plans.
WITH target AS MATERIALIZED (SELECT sqlc.arg(room_id)::text AS id),
recent AS MATERIALIZED (
  SELECT m.id, m.created_at, m.author_actor_id, m.local_run_id, m.message_kind
  FROM messages m WHERE m.room_id=(SELECT target.id FROM target)
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT 32
),
-- Reuse the probe and seek only the older part of this room's time index.
-- Without a range bound PG17 can scan every room at low work_mem. The ID
-- breaks timestamp ties so the two parts neither overlap nor skip replies.
boundary AS MATERIALIZED (
  SELECT r.created_at, r.id FROM recent r ORDER BY r.created_at, r.id LIMIT 1
),
-- Read the oldest key only on fallback. Two time ranges keep the bitmap
-- smaller when messages from many rooms share the same heap pages.
history_bounds AS MATERIALIZED (
  SELECT f.created_at AS first_at, b.created_at AS last_at, b.id,
    CASE
      WHEN NOT isfinite(f.created_at) OR NOT isfinite(b.created_at) THEN f.created_at
      -- Halve the span before making an interval, which could otherwise overflow.
      ELSE f.created_at + (extract(epoch FROM b.created_at) - extract(epoch FROM f.created_at)) / 2 * interval '1 second'
    END AS mid_at
  FROM boundary b CROSS JOIN (
    SELECT m.created_at FROM messages m WHERE m.room_id=(SELECT target.id FROM target)
    ORDER BY m.created_at, m.id LIMIT 1
  ) f
),
room_conv AS MATERIALIZED (
  SELECT m.id, m.created_at, m.author_actor_id, m.local_run_id, a.kind AS author_kind
  FROM (
    SELECT r.id, r.created_at, r.author_actor_id, r.local_run_id
    FROM recent r
    WHERE r.message_kind='conversation'
      AND NOT EXISTS (
        SELECT 1 FROM agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=r.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
        OFFSET 0
      )
    UNION ALL
    SELECT h.id, h.created_at, h.author_actor_id, h.local_run_id
    FROM history_bounds b
    CROSS JOIN LATERAL (VALUES
      (b.first_at, b.mid_at, false),
      (b.mid_at, b.last_at, true)
    ) part(lo, hi, final_part)
    -- Keep each bounded lookup parameterized. Flattening this join lets
    -- PostgreSQL scan unrelated rooms before applying the time bounds.
    CROSS JOIN LATERAL (
      SELECT m.id, m.created_at, m.author_actor_id, m.local_run_id
      FROM messages m
      WHERE m.room_id=(SELECT target.id FROM target) AND m.message_kind='conversation'
        AND m.created_at >= part.lo
        AND (m.created_at < part.hi OR (part.final_part AND m.created_at=part.hi AND m.id < b.id))
      OFFSET 0
    ) h
  ) m
  JOIN actors a ON a.id=m.author_actor_id
),
-- The small ordered probe is usually enough. Past it, keep walking the time
-- index in conversational rooms. Two conversations at the other end suffice
-- to choose that path. Otherwise ask the lazy history scan for two rows: if
-- there are fewer, reuse it below instead of visiting scattered runtime rows
-- in timestamp order. Neither sample limits which messages can qualify.
tip AS (
  SELECT newest.created_at, newest.local_run_id, newest.author_actor_id, author.kind AS author_kind
  FROM (
    (SELECT ordered.created_at, ordered.author_actor_id, ordered.local_run_id
     FROM (
       SELECT r.id, r.created_at, r.author_actor_id, r.local_run_id
       FROM recent r WHERE r.message_kind='conversation'
       ORDER BY r.created_at DESC, r.id DESC
       OFFSET 0
     ) ordered
     WHERE NOT EXISTS (
       SELECT 1 FROM agent_runtime_inputs withdrawn
       WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=ordered.id
         AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
         AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
       OFFSET 0
     )
     LIMIT 1)
    UNION ALL
    (SELECT m.created_at, m.author_actor_id, m.local_run_id
     FROM messages m
     WHERE m.room_id=(SELECT target.id FROM target) AND m.message_kind='conversation'
       AND (m.created_at, m.id) < (SELECT b.created_at, b.id FROM boundary b)
       AND NOT EXISTS (
         SELECT 1 FROM agent_runtime_inputs withdrawn
         WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
           AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
           AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
         OFFSET 0
       )
       AND (EXISTS (
         SELECT 1 FROM (
           SELECT old.id, old.message_kind FROM messages old
           WHERE old.room_id=(SELECT target.id FROM target)
           ORDER BY old.created_at, old.id LIMIT 32
         ) oldest
         WHERE oldest.message_kind='conversation'
           AND NOT EXISTS (
             SELECT 1 FROM agent_runtime_inputs withdrawn
             WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=oldest.id
               AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
               AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
             OFFSET 0
           )
         OFFSET 1
       ) OR EXISTS (
         SELECT 1 FROM room_conv c
         WHERE NOT EXISTS (
           SELECT 1 FROM agent_runtime_inputs withdrawn
           WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=c.id
             AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
             AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
           OFFSET 0
         )
         OFFSET 1
       ))
     ORDER BY m.created_at DESC, m.id DESC LIMIT 1)
    LIMIT 1
  ) newest
  JOIN actors author ON author.id=newest.author_actor_id
),
tip_result AS (
  SELECT CASE
    WHEN tip.author_kind='human' OR tip.local_run_id IS NULL THEN tip.created_at
    WHEN EXISTS (
      SELECT 1 FROM agent_local_run_inputs rel
      JOIN agent_runtime_inputs human_input ON human_input.context_key=rel.context_key AND human_input.input_id=rel.input_id
      JOIN messages hm ON hm.id=human_input.source_message_id
        AND hm.room_id=sqlc.arg(room_id)::text AND hm.message_kind='conversation'
        AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=hm.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
          OFFSET 0
        )
      JOIN actors ha ON ha.id=hm.author_actor_id AND ha.kind='human'
      WHERE rel.run_id=tip.local_run_id AND rel.created_at<=tip.created_at
    ) THEN tip.created_at
  END AS easy_at, tip.local_run_id, tip.created_at, tip.author_actor_id
  FROM tip
),
-- Read raw entries before filtering. This proves a pending-only queue is
-- harmless without decoding any JSON. A third entry means more may follow.
first_wakes AS MATERIALIZED (
  SELECT w.agent_actor_id, w.delivered_at, w.message_id
  FROM proactive_pending_wakes w WHERE w.room_id=(SELECT target.id FROM target)
  ORDER BY w.created_at, w.id LIMIT 3
),
resolved_tip AS (
  SELECT coalesce(tip.easy_at, CASE WHEN (
      SELECT 1 FROM first_wakes q
      WHERE q.delivered_at IS NOT NULL AND q.message_id IS NOT NULL
        AND q.agent_actor_id=tip.author_actor_id
      LIMIT 1
    ) IS NULL AND NOT EXISTS (SELECT 1 FROM first_wakes OFFSET 2) THEN tip.created_at
    WHEN EXISTS (
      SELECT 1 FROM (
        SELECT hm.id FROM recent hm JOIN actors ha ON ha.id=hm.author_actor_id
        WHERE hm.message_kind='conversation' AND ha.kind='human'
        OFFSET 0
      ) human
      WHERE EXISTS (
        SELECT 1 FROM agent_local_run_inputs rel
        JOIN agent_runtime_inputs inp ON inp.context_key=rel.context_key AND inp.input_id=rel.input_id
        WHERE rel.run_id=tip.local_run_id AND rel.created_at<=tip.created_at
          AND jsonb_typeof(inp.payload->'invocationMessageIds')='array'
          AND inp.payload->'invocationMessageIds' @> to_jsonb(human.id)
      )
      AND NOT EXISTS (
        SELECT 1 FROM agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=human.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
        OFFSET 0
      )
    ) THEN tip.created_at
  END) AS created_at
  FROM tip_result tip
),
-- Find the newest non-withdrawn Human or unattributed conversation message
-- lazily after sorting so historical messages do not each probe inbox inputs.
floor_conv AS MATERIALIZED (
  SELECT ordered.created_at
  FROM (
    SELECT h.id, h.created_at
    FROM room_conv h
    WHERE h.author_kind='human' OR h.local_run_id IS NULL
    ORDER BY h.created_at DESC, h.id DESC
    OFFSET 0
  ) ordered
  WHERE NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=ordered.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
    OFFSET 0
  )
  LIMIT 1
),
-- For one Run and author, wake attribution is constant and a Human input
-- remains effective for all later replies. Only the latest reply can win.
candidate_runs AS MATERIALIZED (
  SELECT c.local_run_id, c.author_actor_id, max(c.created_at) AS last_at
  FROM room_conv c
  WHERE c.created_at > coalesce((SELECT created_at FROM floor_conv), '-infinity'::timestamptz)
    AND c.author_kind <> 'human' AND c.local_run_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM agent_runtime_inputs withdrawn
      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=c.id
        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
      OFFSET 0
    )
  GROUP BY c.local_run_id, c.author_actor_id
),
inputs AS MATERIALIZED (
  SELECT c.local_run_id, c.author_actor_id, r.relation='initial' AS initial,
         r.created_at<=c.last_at AS timely, r.source_message_id, r.payload
  FROM candidate_runs c
  CROSS JOIN LATERAL (
    SELECT rel.relation, rel.created_at, inp.source_message_id, inp.payload
    FROM agent_local_run_inputs rel
    JOIN agent_runtime_inputs inp ON inp.context_key=rel.context_key AND inp.input_id=rel.input_id
    WHERE rel.run_id=c.local_run_id AND (rel.relation='initial' OR rel.created_at<=c.last_at)
    OFFSET 0
  ) r
),
refs AS MATERIALIZED (
  SELECT i.local_run_id, i.author_actor_id, i.initial, i.timely, i.source_message_id AS message_id
  FROM inputs i WHERE i.source_message_id IS NOT NULL
  UNION
  SELECT i.local_run_id, i.author_actor_id, i.initial, i.timely, elem #>> '{}'
  FROM inputs i CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(i.payload->'invocationMessageIds')='array'
         THEN i.payload->'invocationMessageIds' ELSE '[]'::jsonb END
  ) elem
  WHERE jsonb_typeof(elem)='string'
),
excluded AS (
  -- A single candidate can stop at the first witness. Keep the payload
  -- toasted until needed and test array membership without expanding it.
  SELECT i.local_run_id, i.author_actor_id FROM inputs i
  WHERE NOT EXISTS (SELECT 1 FROM candidate_runs OFFSET 1)
    AND i.initial AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT h.id FROM room_conv h JOIN inputs j ON j.timely
          AND (j.source_message_id=h.id OR
               jsonb_typeof(j.payload->'invocationMessageIds')='array'
               AND j.payload->'invocationMessageIds' @> to_jsonb(h.id))
        WHERE h.author_kind='human'
        OFFSET 0
      ) matched
      WHERE NOT EXISTS (
        SELECT 1 FROM agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=matched.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
        OFFSET 0
      )
    )
    AND EXISTS (
      SELECT 1 FROM (
        SELECT q.agent_actor_id, q.message_id FROM first_wakes q
        WHERE q.delivered_at IS NOT NULL AND q.message_id IS NOT NULL
        UNION ALL
        SELECT w.agent_actor_id, w.message_id FROM proactive_pending_wakes w
        WHERE w.room_id=(SELECT target.id FROM target) AND w.delivered_at IS NOT NULL
          AND w.message_id IS NOT NULL AND EXISTS (SELECT 1 FROM first_wakes OFFSET 2)
      ) w
      WHERE w.agent_actor_id=i.author_actor_id
        AND (w.message_id=i.source_message_id OR
             jsonb_typeof(i.payload->'invocationMessageIds')='array'
             AND i.payload->'invocationMessageIds' @> to_jsonb(w.message_id))
      -- Keep EXISTS correlated so PG17 can stop before hashing every wake.
      OFFSET 0
    )
  UNION ALL
  -- For multiple Runs, intersect keys before attributing them to Runs.
  -- Duplicate deliveries therefore cannot multiply replies or references.
  (SELECT r.local_run_id, r.author_actor_id FROM refs r
   WHERE EXISTS (SELECT 1 FROM candidate_runs OFFSET 1)
     AND r.initial AND (
       (r.author_actor_id, r.message_id) IN
         (SELECT f.agent_actor_id, f.message_id FROM first_wakes f WHERE f.delivered_at IS NOT NULL)
       OR (r.author_actor_id, r.message_id) IN (
         SELECT n.author_actor_id, n.message_id FROM refs n WHERE n.initial
         INTERSECT
         SELECT w.agent_actor_id, w.message_id FROM proactive_pending_wakes w
         WHERE w.room_id=(SELECT target.id FROM target) AND w.delivered_at IS NOT NULL AND w.message_id IS NOT NULL
       )
     )
   EXCEPT
   SELECT matched.local_run_id, matched.author_actor_id
   FROM (
     SELECT r.local_run_id, r.author_actor_id, hm.id AS message_id
     FROM refs r
     JOIN room_conv hm ON hm.id=r.message_id AND hm.author_kind='human'
     WHERE r.timely AND EXISTS (SELECT 1 FROM candidate_runs OFFSET 1)
     OFFSET 0
   ) matched
   WHERE NOT EXISTS (
     SELECT 1 FROM agent_runtime_inputs withdrawn
     WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=matched.message_id
       AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
       AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE OFFSET 0)
     OFFSET 0
   ))
)
SELECT coalesce((SELECT created_at FROM resolved_tip), greatest(
  coalesce((SELECT created_at FROM floor_conv), '-infinity'::timestamptz),
  coalesce((
    SELECT max(c.last_at) FROM candidate_runs c
    WHERE (c.local_run_id, c.author_actor_id) NOT IN (SELECT local_run_id, author_actor_id FROM excluded)
  ), '-infinity'::timestamptz)
), '-infinity'::timestamptz)::timestamptz;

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
WHERE room_id=sqlc.arg(room_id)::text AND message_kind='conversation'
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=messages.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  );

-- name: ListRoomConversationWindow :many
-- One window of ordinary conversation, oldest first, after the judged ones.
SELECT m.id, m.body, m.created_at, author.kind AS author_kind
FROM messages m
JOIN actors author ON author.id=m.author_actor_id
WHERE m.room_id=sqlc.arg(room_id)::text AND m.message_kind='conversation'
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  )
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
SELECT id, kind, content, due_at, due_text, source_date FROM (
  SELECT id, kind, content, due_at, due_text, source_date::text AS source_date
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
