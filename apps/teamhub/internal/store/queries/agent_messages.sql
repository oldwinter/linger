-- name: ListAgentHistoryInboxes :many
-- Authorize each Inbox kind set-wise from the caller's memberships and task
-- relationships instead of evaluating actor_can_read_inbox per tenant row.
WITH actor_memberships AS MATERIALIZED (
    SELECT membership.room_id, membership.membership_epoch_id
    FROM active_room_members membership
    WHERE membership.tenant_id = sqlc.arg(tenant_id)::text
      AND membership.actor_id = sqlc.arg(actor_id)::text
), authorized_task_ids AS (
    SELECT link.work_item_id
    FROM actor_memberships membership
    JOIN work_item_room_links link
      ON link.room_id = membership.room_id
     AND link.tenant_id = sqlc.arg(tenant_id)::text
     AND link.link_type = 'work'
    JOIN rooms room
      ON room.id = link.room_id
     AND room.tenant_id = sqlc.arg(tenant_id)::text
    WHERE room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND room_actor_participating(room.id, sqlc.arg(actor_id)::text)
    UNION
    SELECT assignment.work_item_id
    FROM work_item_assignments assignment
    WHERE assignment.tenant_id = sqlc.arg(tenant_id)::text
      AND assignment.actor_id = sqlc.arg(actor_id)::text
    UNION
    SELECT generation.task_id
    FROM task_execution_generations generation
    JOIN work_items item
      ON item.id = generation.task_id
     AND item.tenant_id = generation.tenant_id
     AND item.task_execution_generation = generation.generation
    WHERE generation.tenant_id = sqlc.arg(tenant_id)::text
      AND generation.coordinator_actor_id = sqlc.arg(actor_id)::text
    UNION
    SELECT participant.task_id
    FROM task_execution_participants participant
    JOIN work_items item
      ON item.id = participant.task_id
     AND item.tenant_id = participant.tenant_id
     AND item.task_execution_generation = participant.generation
    WHERE participant.tenant_id = sqlc.arg(tenant_id)::text
      AND participant.actor_id = sqlc.arg(actor_id)::text
), authorized_inboxes AS (
    SELECT 'room:' || room.id AS inbox_id, 'room'::text AS kind, COALESCE(room.name, '')::text AS name
    FROM actor_memberships membership
    JOIN rooms room
      ON room.id = membership.room_id
     AND room.tenant_id = sqlc.arg(tenant_id)::text
    WHERE room.parent_room_id IS NULL
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
    UNION ALL
    SELECT 'thread:' || thread.id AS inbox_id, 'thread'::text AS kind, COALESCE(thread.name, '')::text AS name
    FROM actor_memberships membership
    JOIN rooms parent
      ON parent.id = membership.room_id
     AND parent.tenant_id = sqlc.arg(tenant_id)::text
     AND parent.deleted_at IS NULL
     AND parent.deletion_started_at IS NULL
    JOIN rooms thread
      ON thread.parent_room_id = parent.id
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    UNION ALL
    -- Preserve collaboration_membership_room_id fallback when a Thread's parent is deleted.
    SELECT 'thread:' || thread.id AS inbox_id, 'thread'::text AS kind, COALESCE(thread.name, '')::text AS name
    FROM actor_memberships membership
    JOIN rooms thread
      ON thread.id = membership.room_id
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.parent_room_id IS NOT NULL
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    WHERE NOT EXISTS (
        SELECT 1
        FROM rooms parent
        WHERE parent.id = thread.parent_room_id
          AND parent.deleted_at IS NULL
    )
    UNION ALL
    SELECT 'task:' || item.id AS inbox_id, 'task'::text AS kind, COALESCE(item.title, '')::text AS name
    FROM authorized_task_ids auth_task
    JOIN work_items item
      ON item.id = auth_task.work_item_id
     AND item.tenant_id = sqlc.arg(tenant_id)::text
     AND item.kind = 'task'
    JOIN work_item_room_links link
      ON link.work_item_id = item.id
     AND link.tenant_id = item.tenant_id
     AND link.link_type = 'work'
    JOIN rooms room
      ON room.id = link.room_id
     AND room.tenant_id = item.tenant_id
     AND room.deleted_at IS NULL
     AND room.deletion_started_at IS NULL
    UNION ALL
    SELECT 'meta:' || inbox.agent_actor_id || ':' || inbox.task_id AS inbox_id, 'meta'::text AS kind, ''::text AS name
    FROM actors caller
    JOIN task_meta_inboxes inbox
      ON inbox.tenant_id = caller.tenant_id
    JOIN work_items item
      ON item.id = inbox.task_id
     AND item.tenant_id = inbox.tenant_id
     AND item.kind = 'task'
    JOIN task_execution_generations generation
      ON generation.task_id = item.id
     AND generation.tenant_id = item.tenant_id
     AND generation.generation = item.task_execution_generation
    JOIN task_execution_participants participant
      ON participant.task_id = item.id
     AND participant.tenant_id = item.tenant_id
     AND participant.generation = item.task_execution_generation
     AND participant.actor_id = inbox.agent_actor_id
    WHERE caller.id = sqlc.arg(actor_id)::text
      AND caller.tenant_id = sqlc.arg(tenant_id)::text
      AND caller.kind = 'agent'
      AND (inbox.agent_actor_id = sqlc.arg(actor_id)::text OR generation.coordinator_actor_id = sqlc.arg(actor_id)::text)
    UNION ALL
    SELECT 'taskmeta:' || callback.task_id AS inbox_id, 'taskmeta'::text AS kind, ''::text AS name
    FROM task_meta_callbacks callback
    JOIN work_items item
      ON item.id = callback.task_id
     AND item.tenant_id = callback.tenant_id
     AND item.kind = 'task'
     AND item.task_execution_generation = callback.generation
    JOIN task_execution_generations generation
      ON generation.task_id = item.id
     AND generation.tenant_id = item.tenant_id
     AND generation.generation = item.task_execution_generation
     AND generation.coordinator_actor_id = callback.coordinator_actor_id
     AND generation.coordinator_context_key = callback.coordinator_context_key
    WHERE callback.tenant_id = sqlc.arg(tenant_id)::text
      AND callback.coordinator_actor_id = sqlc.arg(actor_id)::text
)
SELECT DISTINCT inbox_id::text AS inbox_id, kind, name
FROM authorized_inboxes
ORDER BY inbox_id;

-- name: CanReadAgentHistoryInbox :one
SELECT actor_can_read_inbox(sqlc.arg(tenant_id)::text,sqlc.arg(actor_id)::text,sqlc.arg(inbox_id)::text)::boolean AS allowed;

-- name: ReadAgentHistoryMessages :many
-- Explicit resources authorize once in the current read snapshot. Room/Task
-- aliases share one source stream and must not duplicate history.
WITH requested_inboxes AS MATERIALIZED (
 SELECT selected.inbox_id
 FROM unnest(sqlc.arg(inbox_ids)::text[]) selected(inbox_id)
 UNION
 SELECT sqlc.arg(inbox_id)::text WHERE sqlc.arg(inbox_id)::text<>'' AND cardinality(sqlc.arg(inbox_ids)::text[])=0
), authorized_scopes AS MATERIALIZED (
 SELECT inbox_id,agent_inbox_resource_room(sqlc.arg(tenant_id)::text,inbox_id) AS room_id,
        actor_inbox_visible_through(sqlc.arg(tenant_id)::text,sqlc.arg(actor_id)::text,inbox_id) AS visible_through
 FROM requested_inboxes
 WHERE actor_can_read_inbox(sqlc.arg(tenant_id)::text,sqlc.arg(actor_id)::text,inbox_id)
), room_scopes AS MATERIALIZED (
 SELECT room_id,max(visible_through) AS visible_through FROM authorized_scopes WHERE room_id IS NOT NULL AND (sqlc.arg(inbox_id)::text='' OR room_id=agent_inbox_resource_room(sqlc.arg(tenant_id)::text,sqlc.arg(inbox_id)::text)) GROUP BY room_id
), private_scopes AS MATERIALIZED (
 SELECT inbox_id,max(visible_through) AS visible_through FROM authorized_scopes WHERE room_id IS NULL AND (sqlc.arg(inbox_id)::text='' OR inbox_id=sqlc.arg(inbox_id)::text) GROUP BY inbox_id
), authorized AS (
 SELECT message.*,
        CASE WHEN sqlc.arg(inbox_id)::text<>'' THEN sqlc.arg(inbox_id)::text ELSE message.inbox_id END AS read_inbox_id
 -- Filter visibility, search and paging before expanding view resources.
 FROM room_scopes scope
 CROSS JOIN LATERAL (
  -- Separate seek branches keep prepared generic plans indexable, including
  -- a cursor near the end of retained history. Each filters before LIMIT.
  (SELECT candidate.id,event.room_seq
  FROM messages candidate
  CROSS JOIN LATERAL (
   SELECT event.room_seq
   FROM room_events event
   JOIN actors author ON author.id=candidate.author_actor_id AND author.tenant_id=candidate.tenant_id
   WHERE event.tenant_id=candidate.tenant_id AND event.room_id=candidate.room_id
     AND event.resource_id=candidate.id AND event.event_type='message.created'
     AND event.room_seq<=scope.visible_through
   -- Keep messages in ordering-index order; a flattened join can scan and
   -- sort every retained creation event before applying the page limit.
   OFFSET 0
  ) event
  WHERE candidate.tenant_id=sqlc.arg(tenant_id)::text AND candidate.room_id=scope.room_id
    AND candidate.message_kind IN ('conversation','agent_runtime','task_terminal_notice')
    AND NOT EXISTS (
        SELECT 1 FROM agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=candidate.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs remaining
              WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id
                AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
          )
    )
    -- One optional-filter gate keeps a parameter-blind page from multiplying
    -- independent OR selectivities into an estimated single matching row,
    -- then preferring a full-Room bitmap scan/sort over the ordering index.
    AND CASE WHEN sqlc.arg(message_id)::text='' AND cardinality(sqlc.arg(message_ids)::text[])=0 AND sqlc.arg(query)::text='' THEN true
        ELSE (sqlc.arg(message_id)::text='' OR candidate.id=sqlc.arg(message_id)::text)
          AND (cardinality(sqlc.arg(message_ids)::text[])=0 OR candidate.id=ANY(sqlc.arg(message_ids)::text[]))
          AND (sqlc.arg(query)::text='' OR strpos(lower(candidate.body),lower(sqlc.arg(query)::text))>0) END
    AND sqlc.arg(cursor_id)::text=''
   ORDER BY candidate.created_at DESC,candidate.id DESC LIMIT sqlc.arg(page_limit)::int)
  UNION ALL
  (SELECT candidate.id,event.room_seq
  FROM messages candidate
  CROSS JOIN LATERAL (
   SELECT event.room_seq
   FROM room_events event
   JOIN actors author ON author.id=candidate.author_actor_id AND author.tenant_id=candidate.tenant_id
   WHERE event.tenant_id=candidate.tenant_id AND event.room_id=candidate.room_id
     AND event.resource_id=candidate.id AND event.event_type='message.created'
     AND event.room_seq<=scope.visible_through
   OFFSET 0
  ) event
  WHERE candidate.tenant_id=sqlc.arg(tenant_id)::text AND candidate.room_id=scope.room_id
    AND candidate.message_kind IN ('conversation','agent_runtime','task_terminal_notice')
    AND NOT EXISTS (
        SELECT 1 FROM agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=candidate.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs remaining
              WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id
                AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
          )
    )
    -- One optional-filter gate keeps a parameter-blind page from multiplying
    -- independent OR selectivities into an estimated single matching row,
    -- then preferring a full-Room bitmap scan/sort over the ordering index.
    AND CASE WHEN sqlc.arg(message_id)::text='' AND cardinality(sqlc.arg(message_ids)::text[])=0 AND sqlc.arg(query)::text='' THEN true
        ELSE (sqlc.arg(message_id)::text='' OR candidate.id=sqlc.arg(message_id)::text)
          AND (cardinality(sqlc.arg(message_ids)::text[])=0 OR candidate.id=ANY(sqlc.arg(message_ids)::text[]))
          AND (sqlc.arg(query)::text='' OR strpos(lower(candidate.body),lower(sqlc.arg(query)::text))>0) END
    AND sqlc.arg(cursor_id)::text<>''
    AND (candidate.created_at,candidate.id)<(sqlc.arg(cursor_time)::timestamptz,sqlc.arg(cursor_id)::text)
   ORDER BY candidate.created_at DESC,candidate.id DESC LIMIT sqlc.arg(page_limit)::int)
 ) candidate
 CROSS JOIN LATERAL (
  SELECT * FROM agent_history_messages message
  WHERE message.tenant_id=sqlc.arg(tenant_id)::text AND message.message_id=candidate.id
    AND message.source_room_id=scope.room_id AND message.source_sequence=candidate.room_seq
  -- Preserve parameterized hydration instead of flattening into a tenant scan.
  OFFSET 0
 ) message
 UNION ALL
 SELECT message.*,
        CASE WHEN sqlc.arg(inbox_id)::text<>'' THEN sqlc.arg(inbox_id)::text ELSE message.inbox_id END AS read_inbox_id
 FROM agent_history_messages message
 JOIN private_scopes scope ON message.inbox_id=scope.inbox_id AND message.source_sequence<=scope.visible_through
 WHERE message.tenant_id=sqlc.arg(tenant_id)::text AND message.source_room_id IS NULL

)
SELECT message_id,read_inbox_id::text AS inbox_id,author_actor_id,author,author_kind,body,segments,
       message_kind,created_at,context_message_ids,resource_references
FROM authorized
WHERE (sqlc.arg(message_id)::text='' OR message_id=sqlc.arg(message_id)::text)
  AND (cardinality(sqlc.arg(message_ids)::text[])=0 OR message_id=ANY(sqlc.arg(message_ids)::text[]))
  AND (sqlc.arg(query)::text='' OR strpos(lower(body),lower(sqlc.arg(query)::text))>0)
  AND (sqlc.arg(cursor_id)::text='' OR (created_at,message_id)<(sqlc.arg(cursor_time)::timestamptz,sqlc.arg(cursor_id)::text))
ORDER BY created_at DESC,message_id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: ReadUnscopedAgentHistoryMessages :many
-- Split direct ID lookup, global substring search, and unscoped browse via
-- parameter-gated branches so prepared generic plans keep PK lookups and
-- authorize each canonical Inbox set-wise instead of per Message row.
-- Keep unscoped_memberships first so sqlc preserves the public
-- ReadUnscopedAgentHistoryMessagesParams argument order ($1..$8).
WITH unscoped_memberships AS MATERIALIZED (
    SELECT membership.room_id, membership.membership_epoch_id
    FROM active_room_members membership
    WHERE membership.tenant_id = sqlc.arg(tenant_id)::text
      AND membership.actor_id = sqlc.arg(actor_id)::text
      AND sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
), direct_ids AS MATERIALIZED (
    SELECT sqlc.arg(message_id)::text AS id
    WHERE sqlc.arg(message_id)::text <> ''
      AND (cardinality(sqlc.arg(message_ids)::text[]) = 0 OR sqlc.arg(message_id)::text = ANY(sqlc.arg(message_ids)::text[]))
    UNION ALL
    SELECT DISTINCT selected.id
    FROM unnest(sqlc.arg(message_ids)::text[]) AS selected(id)
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) > 0
), direct_room_candidates AS (
    SELECT m.id AS message_id,
           CASE
               WHEN r.parent_room_id IS NOT NULL THEN 'thread:' || m.room_id
               WHEN wl.work_item_id IS NOT NULL THEN 'task:' || wl.work_item_id
               ELSE 'room:' || m.room_id
           END AS inbox_id,
           m.room_id AS source_room_id,
           ev.room_seq AS source_sequence,
           m.created_at
    FROM direct_ids req
    CROSS JOIN LATERAL (
        SELECT m.id, m.tenant_id, m.room_id, m.body, m.created_at
        FROM messages m
        WHERE m.id = req.id
          AND m.tenant_id = sqlc.arg(tenant_id)::text
          AND m.message_kind IN ('conversation', 'agent_runtime', 'task_terminal_notice')
          AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs withdrawn
              WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                AND NOT EXISTS (
                    SELECT 1 FROM agent_runtime_inputs remaining
                    WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id
                      AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                )
          )
          AND (sqlc.arg(query)::text = '' OR strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0)
          AND (sqlc.arg(cursor_id)::text = '' OR (m.created_at, m.id) < (sqlc.arg(cursor_time)::timestamptz, sqlc.arg(cursor_id)::text))
        LIMIT 1
    ) m
    JOIN room_events ev
      ON ev.tenant_id = m.tenant_id
     AND ev.room_id = m.room_id
     AND ev.resource_id = m.id
     AND ev.event_type = 'message.created'
    JOIN rooms r
      ON r.id = m.room_id
     AND r.tenant_id = m.tenant_id
     AND r.deleted_at IS NULL
     AND r.deletion_started_at IS NULL
    LEFT JOIN LATERAL (
        SELECT link.work_item_id
        FROM work_item_room_links link
        JOIN work_items item
          ON item.id = link.work_item_id
         AND item.tenant_id = link.tenant_id
         AND item.kind = 'task'
        WHERE link.room_id = m.room_id
          AND link.tenant_id = m.tenant_id
          AND link.link_type = 'work'
        LIMIT 1
    ) wl ON true
    WHERE (sqlc.arg(message_id)::text <> '' OR cardinality(sqlc.arg(message_ids)::text[]) > 0)
), direct_room_authorized AS (
    SELECT cand.message_id, cand.inbox_id, cand.source_room_id, cand.source_sequence, cand.created_at
    FROM direct_room_candidates cand
    JOIN rooms r
      ON r.id = cand.source_room_id
     AND r.tenant_id = sqlc.arg(tenant_id)::text
    WHERE (
        (left(cand.inbox_id, 5) = 'room:' AND EXISTS (
            SELECT 1
            FROM active_room_members mem
            LEFT JOIN room_member_states st
              ON st.room_id = mem.room_id
             AND st.actor_id = mem.actor_id
             AND st.left_at IS NOT NULL
            WHERE mem.room_id = r.id
              AND mem.tenant_id = sqlc.arg(tenant_id)::text
              AND mem.actor_id = sqlc.arg(actor_id)::text
              AND cand.source_sequence <= CASE
                  WHEN st.left_at IS NOT NULL
                  THEN actor_inbox_visible_through(sqlc.arg(tenant_id)::text, sqlc.arg(actor_id)::text, cand.inbox_id)
                  ELSE 9223372036854775807::bigint
                END
        ))
        OR (left(cand.inbox_id, 7) = 'thread:' AND EXISTS (
            SELECT 1
            FROM rooms parent
            JOIN active_room_members mem
              ON mem.room_id = parent.id
             AND mem.tenant_id = sqlc.arg(tenant_id)::text
             AND mem.actor_id = sqlc.arg(actor_id)::text
            LEFT JOIN room_member_states parent_st
              ON parent_st.room_id = parent.id
             AND parent_st.actor_id = mem.actor_id
             AND parent_st.left_at IS NOT NULL
            LEFT JOIN room_member_states thread_st
              ON thread_st.room_id = r.id
             AND thread_st.actor_id = mem.actor_id
             AND thread_st.left_at IS NOT NULL
            WHERE parent.id = CASE
                  WHEN EXISTS (SELECT 1 FROM rooms p WHERE p.id = r.parent_room_id AND p.deleted_at IS NULL)
                  THEN r.parent_room_id
                  ELSE r.id
                END
              AND parent.tenant_id = sqlc.arg(tenant_id)::text
              AND parent.deleted_at IS NULL
              AND parent.deletion_started_at IS NULL
              AND cand.source_sequence <= CASE
                  WHEN parent_st.left_at IS NOT NULL OR thread_st.left_at IS NOT NULL
                  THEN actor_inbox_visible_through(sqlc.arg(tenant_id)::text, sqlc.arg(actor_id)::text, cand.inbox_id)
                  ELSE 9223372036854775807::bigint
                END
        ))
        OR (left(cand.inbox_id, 5) = 'task:' AND EXISTS (
            SELECT 1
            FROM work_items item
            LEFT JOIN task_execution_generations gen
              ON gen.task_id = item.id
             AND gen.tenant_id = item.tenant_id
             AND gen.generation = item.task_execution_generation
            WHERE item.id = substring(cand.inbox_id FROM 6)
              AND item.tenant_id = sqlc.arg(tenant_id)::text
              AND item.kind = 'task'
              AND (
                  gen.coordinator_actor_id = sqlc.arg(actor_id)::text
                  OR EXISTS (
                      SELECT 1
                      FROM active_room_members mem
                      WHERE mem.room_id = r.id
                        AND mem.actor_id = sqlc.arg(actor_id)::text
                        AND room_actor_participating(r.id, sqlc.arg(actor_id)::text)
                  )
                  OR EXISTS (
                      SELECT 1 FROM work_item_assignments a
                      WHERE a.work_item_id = item.id
                        AND a.tenant_id = sqlc.arg(tenant_id)::text
                        AND a.actor_id = sqlc.arg(actor_id)::text
                  )
                  OR EXISTS (
                      SELECT 1 FROM task_execution_participants p
                      WHERE p.task_id = item.id
                        AND p.tenant_id = sqlc.arg(tenant_id)::text
                        AND p.generation = item.task_execution_generation
                        AND p.actor_id = sqlc.arg(actor_id)::text
                  )
              )
        ))
    )
), direct_meta_authorized AS (
    SELECT m.id AS message_id,
           'meta:' || m.agent_actor_id || ':' || m.task_id AS inbox_id,
           m.created_at
    FROM direct_ids req
    CROSS JOIN LATERAL (
        SELECT m.id, m.tenant_id, m.task_id, m.agent_actor_id, m.body, m.created_at
        FROM task_meta_messages m
        WHERE m.id = req.id
          AND m.tenant_id = sqlc.arg(tenant_id)::text
          AND (sqlc.arg(query)::text = '' OR strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0)
          AND (sqlc.arg(cursor_id)::text = '' OR (m.created_at, m.id) < (sqlc.arg(cursor_time)::timestamptz, sqlc.arg(cursor_id)::text))
        LIMIT 1
    ) m
    JOIN actors caller
      ON caller.id = sqlc.arg(actor_id)::text
     AND caller.tenant_id = sqlc.arg(tenant_id)::text
     AND caller.kind = 'agent'
    JOIN task_meta_inboxes inbox
      ON inbox.task_id = m.task_id
     AND inbox.tenant_id = m.tenant_id
     AND inbox.agent_actor_id = m.agent_actor_id
    JOIN work_items item
      ON item.id = inbox.task_id
     AND item.tenant_id = inbox.tenant_id
     AND item.kind = 'task'
    JOIN task_execution_generations gen
      ON gen.task_id = item.id
     AND gen.tenant_id = item.tenant_id
     AND gen.generation = item.task_execution_generation
    JOIN task_execution_participants part
      ON part.task_id = item.id
     AND part.tenant_id = item.tenant_id
     AND part.generation = item.task_execution_generation
     AND part.actor_id = inbox.agent_actor_id
    WHERE (sqlc.arg(message_id)::text <> '' OR cardinality(sqlc.arg(message_ids)::text[]) > 0)
      AND (inbox.agent_actor_id = sqlc.arg(actor_id)::text OR gen.coordinator_actor_id = sqlc.arg(actor_id)::text)
), direct_taskmeta_authorized AS (
    SELECT m.id AS message_id,
           'taskmeta:' || m.task_id AS inbox_id,
           m.created_at
    FROM direct_ids req
    CROSS JOIN LATERAL (
        SELECT m.id, m.tenant_id, m.task_id, m.generation, m.body, m.created_at
        FROM task_meta_callback_messages m
        WHERE m.id = req.id
          AND m.tenant_id = sqlc.arg(tenant_id)::text
          AND (sqlc.arg(query)::text = '' OR strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0)
          AND (sqlc.arg(cursor_id)::text = '' OR (m.created_at, m.id) < (sqlc.arg(cursor_time)::timestamptz, sqlc.arg(cursor_id)::text))
        LIMIT 1
    ) m
    JOIN task_meta_callbacks cb
      ON cb.task_id = m.task_id
     AND cb.tenant_id = m.tenant_id
     AND cb.generation = m.generation
     AND cb.coordinator_actor_id = sqlc.arg(actor_id)::text
    JOIN work_items item
      ON item.id = cb.task_id
     AND item.tenant_id = cb.tenant_id
     AND item.kind = 'task'
     AND item.task_execution_generation = cb.generation
    JOIN task_execution_generations gen
      ON gen.task_id = item.id
     AND gen.tenant_id = item.tenant_id
     AND gen.generation = item.task_execution_generation
     AND gen.coordinator_actor_id = cb.coordinator_actor_id
     AND gen.coordinator_context_key = cb.coordinator_context_key
    WHERE (sqlc.arg(message_id)::text <> '' OR cardinality(sqlc.arg(message_ids)::text[]) > 0)
), unscoped_task_ids AS (
    SELECT link.work_item_id
    FROM unscoped_memberships membership
    JOIN work_item_room_links link
      ON link.room_id = membership.room_id
     AND link.tenant_id = sqlc.arg(tenant_id)::text
     AND link.link_type = 'work'
    JOIN rooms room
      ON room.id = link.room_id
     AND room.tenant_id = sqlc.arg(tenant_id)::text
    WHERE room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND room_actor_participating(room.id, sqlc.arg(actor_id)::text)
    UNION
    SELECT assignment.work_item_id
    FROM work_item_assignments assignment
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
      AND assignment.tenant_id = sqlc.arg(tenant_id)::text
      AND assignment.actor_id = sqlc.arg(actor_id)::text
    UNION
    SELECT gen.task_id
    FROM task_execution_generations gen
    JOIN work_items item
      ON item.id = gen.task_id
     AND item.tenant_id = gen.tenant_id
     AND item.task_execution_generation = gen.generation
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
      AND gen.tenant_id = sqlc.arg(tenant_id)::text
      AND gen.coordinator_actor_id = sqlc.arg(actor_id)::text
    UNION
    SELECT part.task_id
    FROM task_execution_participants part
    JOIN work_items item
      ON item.id = part.task_id
     AND item.tenant_id = part.tenant_id
     AND item.task_execution_generation = part.generation
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
      AND part.tenant_id = sqlc.arg(tenant_id)::text
      AND part.actor_id = sqlc.arg(actor_id)::text
), unscoped_room_scopes AS MATERIALIZED (
    -- Each Room maps to one canonical Inbox in agent_history_messages:
    -- thread -> task work room -> plain room. Delegate any leave-state cutoff
    -- directly to actor_inbox_visible_through while keeping active scopes fast.
    SELECT room.id AS room_id,
           'room:' || room.id AS inbox_id,
           CASE
               WHEN st.left_at IS NOT NULL
               THEN actor_inbox_visible_through(sqlc.arg(tenant_id)::text, sqlc.arg(actor_id)::text, 'room:' || room.id)
               ELSE 9223372036854775807::bigint
           END AS visible_through
    FROM unscoped_memberships mem
    JOIN rooms room
      ON room.id = mem.room_id
     AND room.tenant_id = sqlc.arg(tenant_id)::text
     AND room.parent_room_id IS NULL
     AND room.deleted_at IS NULL
     AND room.deletion_started_at IS NULL
    LEFT JOIN room_member_states st
      ON st.room_id = room.id
     AND st.actor_id = sqlc.arg(actor_id)::text
     AND st.left_at IS NOT NULL
    WHERE NOT EXISTS (
        SELECT 1
        FROM work_item_room_links wl
        JOIN work_items wi
          ON wi.id = wl.work_item_id
         AND wi.tenant_id = wl.tenant_id
         AND wi.kind = 'task'
        WHERE wl.room_id = room.id
          AND wl.tenant_id = room.tenant_id
          AND wl.link_type = 'work'
    )
    UNION ALL
    SELECT thread.id AS room_id,
           'thread:' || thread.id AS inbox_id,
           CASE
               WHEN parent_st.left_at IS NOT NULL OR thread_st.left_at IS NOT NULL
               THEN actor_inbox_visible_through(sqlc.arg(tenant_id)::text, sqlc.arg(actor_id)::text, 'thread:' || thread.id)
               ELSE 9223372036854775807::bigint
           END AS visible_through
    FROM unscoped_memberships mem
    JOIN rooms parent
      ON parent.id = mem.room_id
     AND parent.tenant_id = sqlc.arg(tenant_id)::text
     AND parent.deleted_at IS NULL
     AND parent.deletion_started_at IS NULL
    JOIN rooms thread
      ON thread.parent_room_id = parent.id
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    LEFT JOIN room_member_states parent_st
      ON parent_st.room_id = parent.id
     AND parent_st.actor_id = sqlc.arg(actor_id)::text
     AND parent_st.left_at IS NOT NULL
    LEFT JOIN room_member_states thread_st
      ON thread_st.room_id = thread.id
     AND thread_st.actor_id = sqlc.arg(actor_id)::text
     AND thread_st.left_at IS NOT NULL
    UNION ALL
    SELECT thread.id AS room_id,
           'thread:' || thread.id AS inbox_id,
           CASE
               WHEN thread_st.left_at IS NOT NULL
               THEN actor_inbox_visible_through(sqlc.arg(tenant_id)::text, sqlc.arg(actor_id)::text, 'thread:' || thread.id)
               ELSE 9223372036854775807::bigint
           END AS visible_through
    FROM unscoped_memberships mem
    JOIN rooms thread
      ON thread.id = mem.room_id
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.parent_room_id IS NOT NULL
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    LEFT JOIN room_member_states thread_st
      ON thread_st.room_id = thread.id
     AND thread_st.actor_id = sqlc.arg(actor_id)::text
     AND thread_st.left_at IS NOT NULL
    WHERE NOT EXISTS (
        SELECT 1
        FROM rooms parent
        WHERE parent.id = thread.parent_room_id
          AND parent.deleted_at IS NULL
    )
    UNION ALL
    SELECT room.id AS room_id,
           'task:' || item.id AS inbox_id,
           9223372036854775807::bigint AS visible_through
    FROM unscoped_task_ids auth_task
    JOIN work_items item
      ON item.id = auth_task.work_item_id
     AND item.tenant_id = sqlc.arg(tenant_id)::text
     AND item.kind = 'task'
    JOIN work_item_room_links link
      ON link.work_item_id = item.id
     AND link.tenant_id = item.tenant_id
     AND link.link_type = 'work'
    JOIN rooms room
      ON room.id = link.room_id
     AND room.tenant_id = item.tenant_id
     AND room.parent_room_id IS NULL
     AND room.deleted_at IS NULL
     AND room.deletion_started_at IS NULL
), unscoped_room_search_hits AS (
    SELECT candidate.id AS message_id,
           scope.inbox_id,
           candidate.room_id AS source_room_id,
           ev.room_seq AS source_sequence,
           candidate.created_at
    FROM unscoped_room_scopes scope
    JOIN messages candidate
      ON candidate.tenant_id = sqlc.arg(tenant_id)::text
     AND candidate.room_id = scope.room_id
     AND candidate.message_kind IN ('conversation', 'agent_runtime', 'task_terminal_notice')
     AND NOT EXISTS (
         SELECT 1 FROM agent_runtime_inputs withdrawn
         WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=candidate.id
           AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
           AND NOT EXISTS (
               SELECT 1 FROM agent_runtime_inputs remaining
               WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id
                 AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
           )
     )
     AND strpos(lower(candidate.body), lower(sqlc.arg(query)::text)) > 0
     AND (sqlc.arg(cursor_id)::text = '' OR (candidate.created_at, candidate.id) < (sqlc.arg(cursor_time)::timestamptz, sqlc.arg(cursor_id)::text))
    CROSS JOIN LATERAL (
        SELECT ev.room_seq
        FROM room_events ev
        WHERE ev.tenant_id = candidate.tenant_id
          AND ev.room_id = candidate.room_id
          AND ev.resource_id = candidate.id
          AND ev.event_type = 'message.created'
          AND ev.room_seq <= scope.visible_through
        OFFSET 0
    ) ev
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
      AND sqlc.arg(query)::text <> ''
      AND EXISTS (SELECT 1 FROM unscoped_room_scopes)
), unscoped_room_browse_hits AS (
    SELECT hit.message_id, scope.inbox_id, scope.room_id AS source_room_id, hit.room_seq AS source_sequence, hit.created_at
    FROM unscoped_room_scopes scope
    CROSS JOIN LATERAL (
        (SELECT candidate.id AS message_id, ev.room_seq, candidate.created_at
         FROM messages candidate
         CROSS JOIN LATERAL (
             SELECT ev.room_seq
             FROM room_events ev
             WHERE ev.tenant_id = candidate.tenant_id
               AND ev.room_id = candidate.room_id
               AND ev.resource_id = candidate.id
               AND ev.event_type = 'message.created'
               AND ev.room_seq <= scope.visible_through
             OFFSET 0
         ) ev
         WHERE candidate.tenant_id = sqlc.arg(tenant_id)::text
           AND candidate.room_id = scope.room_id
           AND candidate.message_kind IN ('conversation', 'agent_runtime', 'task_terminal_notice')
           AND NOT EXISTS (
               SELECT 1 FROM agent_runtime_inputs withdrawn
               WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=candidate.id
                 AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                 AND NOT EXISTS (
                     SELECT 1 FROM agent_runtime_inputs remaining
                     WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id
                       AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                 )
           )
           AND sqlc.arg(cursor_id)::text = ''
         ORDER BY candidate.created_at DESC, candidate.id DESC
         LIMIT sqlc.arg(page_limit)::int)
        UNION ALL
        (SELECT candidate.id AS message_id, ev.room_seq, candidate.created_at
         FROM messages candidate
         CROSS JOIN LATERAL (
             SELECT ev.room_seq
             FROM room_events ev
             WHERE ev.tenant_id = candidate.tenant_id
               AND ev.room_id = candidate.room_id
               AND ev.resource_id = candidate.id
               AND ev.event_type = 'message.created'
               AND ev.room_seq <= scope.visible_through
             OFFSET 0
         ) ev
         WHERE candidate.tenant_id = sqlc.arg(tenant_id)::text
           AND candidate.room_id = scope.room_id
           AND candidate.message_kind IN ('conversation', 'agent_runtime', 'task_terminal_notice')
           AND NOT EXISTS (
               SELECT 1 FROM agent_runtime_inputs withdrawn
               WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=candidate.id
                 AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                 AND NOT EXISTS (
                     SELECT 1 FROM agent_runtime_inputs remaining
                     WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id
                       AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                 )
           )
           AND sqlc.arg(cursor_id)::text <> ''
           AND (candidate.created_at, candidate.id) < (sqlc.arg(cursor_time)::timestamptz, sqlc.arg(cursor_id)::text)
         ORDER BY candidate.created_at DESC, candidate.id DESC
         LIMIT sqlc.arg(page_limit)::int)
    ) hit
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
      AND sqlc.arg(query)::text = ''
), unscoped_meta_hits AS (
    SELECT m.id AS message_id,
           'meta:' || inbox.agent_actor_id || ':' || inbox.task_id AS inbox_id,
           m.created_at
    FROM actors caller
    JOIN task_meta_inboxes inbox
      ON inbox.tenant_id = caller.tenant_id
    JOIN work_items item
      ON item.id = inbox.task_id
     AND item.tenant_id = inbox.tenant_id
     AND item.kind = 'task'
    JOIN task_execution_generations gen
      ON gen.task_id = item.id
     AND gen.tenant_id = item.tenant_id
     AND gen.generation = item.task_execution_generation
    JOIN task_execution_participants part
      ON part.task_id = item.id
     AND part.tenant_id = item.tenant_id
     AND part.generation = item.task_execution_generation
     AND part.actor_id = inbox.agent_actor_id
    JOIN task_meta_messages m
      ON m.tenant_id = inbox.tenant_id
     AND m.task_id = inbox.task_id
     AND m.agent_actor_id = inbox.agent_actor_id
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
      AND caller.id = sqlc.arg(actor_id)::text
      AND caller.tenant_id = sqlc.arg(tenant_id)::text
      AND caller.kind = 'agent'
      AND (inbox.agent_actor_id = sqlc.arg(actor_id)::text OR gen.coordinator_actor_id = sqlc.arg(actor_id)::text)
      AND (sqlc.arg(query)::text = '' OR strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0)
      AND (sqlc.arg(cursor_id)::text = '' OR (m.created_at, m.id) < (sqlc.arg(cursor_time)::timestamptz, sqlc.arg(cursor_id)::text))
), unscoped_taskmeta_hits AS (
    SELECT m.id AS message_id,
           'taskmeta:' || cb.task_id AS inbox_id,
           m.created_at
    FROM task_meta_callbacks cb
    JOIN work_items item
      ON item.id = cb.task_id
     AND item.tenant_id = cb.tenant_id
     AND item.kind = 'task'
     AND item.task_execution_generation = cb.generation
    JOIN task_execution_generations gen
      ON gen.task_id = item.id
     AND gen.tenant_id = item.tenant_id
     AND gen.generation = item.task_execution_generation
     AND gen.coordinator_actor_id = cb.coordinator_actor_id
     AND gen.coordinator_context_key = cb.coordinator_context_key
    JOIN task_meta_callback_messages m
      ON m.tenant_id = cb.tenant_id
     AND m.task_id = cb.task_id
     AND m.generation = cb.generation
    WHERE sqlc.arg(message_id)::text = ''
      AND cardinality(sqlc.arg(message_ids)::text[]) = 0
      AND cb.tenant_id = sqlc.arg(tenant_id)::text
      AND cb.coordinator_actor_id = sqlc.arg(actor_id)::text
      AND (sqlc.arg(query)::text = '' OR strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0)
      AND (sqlc.arg(cursor_id)::text = '' OR (m.created_at, m.id) < (sqlc.arg(cursor_time)::timestamptz, sqlc.arg(cursor_id)::text))
), ranked AS (
    SELECT 'room'::text AS src_kind, message_id, inbox_id, source_room_id, source_sequence, created_at FROM direct_room_authorized
    UNION ALL
    SELECT 'meta'::text, message_id, inbox_id, NULL::text, NULL::bigint, created_at FROM direct_meta_authorized
    UNION ALL
    SELECT 'taskmeta'::text, message_id, inbox_id, NULL::text, NULL::bigint, created_at FROM direct_taskmeta_authorized
    UNION ALL
    SELECT 'room'::text, message_id, inbox_id, source_room_id, source_sequence, created_at FROM unscoped_room_search_hits
    UNION ALL
    SELECT 'room'::text, message_id, inbox_id, source_room_id, source_sequence, created_at FROM unscoped_room_browse_hits
    UNION ALL
    SELECT 'meta'::text, message_id, inbox_id, NULL::text, NULL::bigint, created_at FROM unscoped_meta_hits
    UNION ALL
    SELECT 'taskmeta'::text, message_id, inbox_id, NULL::text, NULL::bigint, created_at FROM unscoped_taskmeta_hits
    ORDER BY created_at DESC, message_id DESC
    LIMIT sqlc.arg(page_limit)::int
)
SELECT r.message_id::text AS message_id,
       r.inbox_id::text AS inbox_id,
       hydrated.author_actor_id,
       hydrated.author,
       hydrated.author_kind,
       hydrated.body,
       hydrated.segments,
       hydrated.message_kind,
       hydrated.created_at,
       hydrated.context_message_ids::jsonb AS context_message_ids,
       hydrated.resource_references::jsonb AS resource_references
FROM ranked r
CROSS JOIN LATERAL (
    SELECT m.author_actor_id,
           author.display_name AS author,
           author.kind AS author_kind,
           m.body,
           m.segments,
           m.message_kind,
           m.created_at,
           to_jsonb(m.context_message_ids) AS context_message_ids,
           (COALESCE((
               SELECT jsonb_agg(jsonb_build_object('document_id', refs.document_id))
               FROM (
                   SELECT (v.value ->> 'document_id') AS document_id
                   FROM jsonb_array_elements(m.segments) v(value)
                   WHERE (v.value ->> 'document_id') IS NOT NULL
                   UNION
                   SELECT (a.value ->> 'document_id') AS document_id
                   FROM jsonb_array_elements(m.attachments) a(value)
                   WHERE (a.value ->> 'document_id') IS NOT NULL
               ) refs
           ), '[]'::jsonb))::jsonb AS resource_references
    FROM messages m
    JOIN actors author ON author.id = m.author_actor_id AND author.tenant_id = m.tenant_id
    WHERE r.src_kind = 'room'
      AND m.id = r.message_id
      AND m.tenant_id = sqlc.arg(tenant_id)::text
    UNION ALL
    SELECT m.author_actor_id,
           author.display_name AS author,
           author.kind AS author_kind,
           m.body,
           m.segments,
           'conversation'::text AS message_kind,
           m.created_at,
           '[]'::jsonb AS context_message_ids,
           (COALESCE((
               SELECT jsonb_agg(jsonb_build_object('document_id', (v.value ->> 'document_id')))
               FROM jsonb_array_elements(m.segments) v(value)
               WHERE (v.value ->> 'document_id') IS NOT NULL
           ), '[]'::jsonb))::jsonb AS resource_references
    FROM task_meta_messages m
    JOIN actors author ON author.id = m.author_actor_id AND author.tenant_id = m.tenant_id
    WHERE r.src_kind = 'meta'
      AND m.id = r.message_id
      AND m.tenant_id = sqlc.arg(tenant_id)::text
    UNION ALL
    SELECT m.author_actor_id,
           author.display_name AS author,
           author.kind AS author_kind,
           m.body,
           m.segments,
           'conversation'::text AS message_kind,
           m.created_at,
           '[]'::jsonb AS context_message_ids,
           (COALESCE((
               SELECT jsonb_agg(jsonb_build_object('document_id', (v.value ->> 'document_id')))
               FROM jsonb_array_elements(m.segments) v(value)
               WHERE (v.value ->> 'document_id') IS NOT NULL
           ), '[]'::jsonb))::jsonb AS resource_references
    FROM task_meta_callback_messages m
    JOIN actors author ON author.id = m.author_actor_id AND author.tenant_id = m.tenant_id
    WHERE r.src_kind = 'taskmeta'
      AND m.id = r.message_id
      AND m.tenant_id = sqlc.arg(tenant_id)::text
) hydrated
ORDER BY hydrated.created_at DESC, r.message_id DESC;

-- name: ListVisibleAgentHistoryThreads :many
-- Map only this page. Check each distinct Thread once, using the same authority
-- as a direct Thread read in the caller's repeatable-read snapshot.
WITH page AS MATERIALIZED (
    SELECT m.id, m.room_id FROM messages m
    WHERE m.tenant_id=sqlc.arg(tenant_id)::text AND m.id=ANY(sqlc.arg(message_ids)::text[])
      AND NOT EXISTS (
        SELECT 1 FROM agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
), links AS MATERIALIZED (
    SELECT p.id AS message_id, t.id AS thread_id
    FROM page p JOIN rooms t ON t.parent_room_id=p.room_id AND t.root_message_id=p.id
    WHERE t.tenant_id=sqlc.arg(tenant_id)::text
    UNION ALL
    SELECT p.id AS message_id, t.id AS thread_id
    FROM page p JOIN rooms t ON t.id=p.room_id
    WHERE t.tenant_id=sqlc.arg(tenant_id)::text AND t.parent_room_id IS NOT NULL
), threads AS MATERIALIZED (
    SELECT DISTINCT links.thread_id FROM links
), visible AS MATERIALIZED (
    SELECT threads.thread_id FROM threads
    WHERE actor_can_read_inbox(sqlc.arg(tenant_id)::text,sqlc.arg(actor_id)::text,'thread:'||threads.thread_id)
)
SELECT links.message_id, links.thread_id
FROM links JOIN visible ON visible.thread_id=links.thread_id;

-- name: IsAgentReplySourceMessage :one
SELECT EXISTS(
  SELECT 1 FROM messages message
  WHERE message.tenant_id=sqlc.arg(tenant_id)::text
    AND message.room_id=sqlc.arg(room_id)::text
    AND message.id=sqlc.arg(message_id)::text
    AND (message.message_kind='conversation'
      OR (message.message_kind='agent_runtime'
        AND sqlc.arg(agent_actor_id)::text=ANY(message.mentioned_actor_ids)))
    AND NOT EXISTS (
      SELECT 1 FROM agent_runtime_inputs withdrawn
      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id
        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
        AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
    ));
