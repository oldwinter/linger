-- name: MarkSideChatRoom :one
UPDATE rooms
SET side_chat_of_room_id = sqlc.arg(side_chat_of_room_id)::text,
    side_chat_kind = sqlc.arg(side_chat_kind)::text,
    owner_human_actor_id = sqlc.arg(owner_human_actor_id)::text,
    memory_excluded = sqlc.arg(memory_excluded)::boolean,
    mute_notifications = sqlc.arg(mute_notifications)::boolean,
    forked_from_message_id = sqlc.narg(forked_from_message_id)::text,
    auto_title = sqlc.arg(auto_title)::boolean,
    quick_ask_ephemeral = sqlc.arg(quick_ask_ephemeral)::boolean,
    reasoning_effort_override = sqlc.narg(reasoning_effort_override)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(room_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND parent_room_id IS NULL
  AND direct_agent_actor_id IS NULL
  AND side_chat_of_room_id IS NULL
RETURNING id;

-- name: GetSideChatDirectPeerForAccount :one
SELECT peer.id, peer.tenant_id, peer.kind, peer.display_name,
       peer.account_id, peer.handle, peer.created_at,
       (registration.status = 'active')::boolean AS active,
       (registration.status = 'archived')::boolean AS archived
FROM rooms side_chat
JOIN rooms parent
  ON parent.id = side_chat.side_chat_of_room_id
 AND parent.tenant_id = side_chat.tenant_id
JOIN actors caller
  ON caller.tenant_id = side_chat.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
 AND (
   (side_chat.side_chat_kind = 'btw' AND side_chat.owner_human_actor_id = caller.id)
   OR (side_chat.side_chat_kind <> 'btw' AND caller.id = parent.direct_human_actor_id)
 )
JOIN active_room_members caller_membership
  ON caller_membership.room_id = side_chat.id
 AND caller_membership.actor_id = caller.id
LEFT JOIN active_room_members btw_peer_membership
  ON btw_peer_membership.room_id = side_chat.id
 AND btw_peer_membership.tenant_id = side_chat.tenant_id
 AND btw_peer_membership.actor_id <> caller.id
 AND side_chat.side_chat_kind = 'btw'
JOIN actors peer
  ON peer.tenant_id = side_chat.tenant_id
 AND peer.id = CASE
       WHEN side_chat.side_chat_kind = 'btw' THEN btw_peer_membership.actor_id
       ELSE parent.direct_agent_actor_id
     END
 AND peer.kind = 'agent'
JOIN agent_registrations registration
  ON registration.actor_id = peer.id
 AND registration.tenant_id = peer.tenant_id
WHERE side_chat.id = sqlc.arg(room_id)::text
  AND side_chat.deleted_at IS NULL
LIMIT 1;

-- name: IsActiveSideChatOfDirectRoom :one
SELECT EXISTS(
  SELECT 1
  FROM rooms
  WHERE id = sqlc.arg(room_id)::text
    AND tenant_id = sqlc.arg(tenant_id)::text
    AND side_chat_of_room_id = sqlc.arg(parent_room_id)::text
    AND side_chat_kind = 'standard'
    AND deletion_started_at IS NULL
    AND deleted_at IS NULL
)::boolean;

-- name: ListSideChatOriginsByRoomIDs :many
-- Only standard Direct Room Side Chats advertise direct-chat Side Chat origin
-- semantics to Agent meta-instructions; /btw cabins never inherit direct-chat
-- prompt permissions in group Rooms.
SELECT id AS room_id,
       side_chat_of_room_id::text AS side_chat_of_room_id,
       coalesce(forked_from_message_id, '')::text AS forked_from_message_id,
       coalesce(reasoning_effort_override, '')::text AS reasoning_effort_override
FROM rooms
WHERE id = ANY(sqlc.arg(room_ids)::text[])
  AND side_chat_of_room_id IS NOT NULL
  AND side_chat_kind = 'standard';

-- name: GetRoomRunSettings :one
SELECT coalesce(reasoning_effort_override, '')::text AS reasoning_effort_override,
       (side_chat_kind='standard' AND memory_excluded AND forked_from_message_id IS NOT NULL)::boolean AS has_branch_context
FROM rooms
WHERE id = sqlc.arg(room_id)::text
  AND deleted_at IS NULL;

-- name: ListSideChatsForDirectRoom :many
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id,
         parent_membership.membership_epoch_id AS parent_membership_epoch_id
  FROM rooms parent
  JOIN actors a
    ON a.tenant_id = parent.tenant_id
   AND a.account_id = sqlc.arg(account_id)::text
   AND a.kind = 'human'
  JOIN active_room_members parent_membership
    ON parent_membership.room_id = parent.id
   AND parent_membership.actor_id = a.id
  WHERE parent.id = sqlc.arg(parent_room_id)::text
    AND parent.deleted_at IS NULL
),
active_meta_runs AS MATERIALIZED (
  SELECT run.run_id, run.context_key, run.status
  FROM agent_local_runs run
  WHERE run.status = 'running'
    AND run.status_room_id IS NOT NULL
  UNION ALL
  SELECT run.run_id, run.context_key, run.status
  FROM agent_local_runs run
  WHERE run.status = 'queued'
    AND run.status_room_id IS NOT NULL
),
running_rooms AS MATERIALIZED (
  SELECT coalesce(array_agg(DISTINCT ctx.room_id), '{}'::text[]) AS ids
  FROM caller
  JOIN active_meta_runs run ON true
  JOIN LATERAL (
    SELECT c.room_id, c.tenant_id, c.agent_actor_id, c.membership_epoch_id
    FROM agent_execution_contexts c
    WHERE c.context_key = run.context_key
      AND c.context_kind = 'meta'
      AND c.tenant_id = caller.tenant_id
    LIMIT 1
  ) ctx ON true
  JOIN active_room_members agent_member
    ON agent_member.room_id = ctx.room_id
   AND agent_member.actor_id = ctx.agent_actor_id
   AND agent_member.membership_epoch_id = ctx.membership_epoch_id
  LEFT JOIN agent_registrations registration
    ON run.status = 'queued'
   AND registration.actor_id = ctx.agent_actor_id
  LEFT JOIN local_computers computer
    ON run.status = 'queued'
   AND computer.computer_id = registration.computer_id
   AND computer.removed_at IS NULL
  WHERE (
    (run.status = 'running' AND NOT agent_local_run_replied(run.run_id))
    OR (
      run.status = 'queued'
      AND (
        coalesce(registration.computer_id, '') = ''
        OR computer.status = 'online'
      )
    )
  )
)
SELECT sc.id, sc.tenant_id, sc.side_chat_of_room_id::text AS side_chat_of_room_id,
       sc.side_chat_kind, sc.memory_excluded, sc.mute_notifications,
       sc.name AS title,
       coalesce(sc.forked_from_message_id, '')::text AS forked_from_message_id,
       coalesce((
         SELECT link.work_item_id
         FROM work_item_room_links link
         WHERE link.tenant_id = sc.tenant_id
           AND link.room_id = sc.id
         ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
         LIMIT 1
       ), '')::text AS bound_work_item_id,
       sc.quick_ask_ephemeral,
       coalesce(sc.reasoning_effort_override, '')::text AS reasoning_effort_override,
       CASE
         WHEN sc_creator.kind = 'agent' THEN 'agent_spawned'
         WHEN sc_creator.kind = 'human' THEN 'user_initiated'
         ELSE 'unknown'
       END::text AS subsession_origin,
       sc.created_at, sc.updated_at, sc.archived_at,
       (
         (sc.id = ANY(running_rooms.ids))
         AND (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
         AND (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM caller.parent_membership_epoch_id)
       )::boolean AS is_running,
       CASE
         WHEN sc.mute_notifications
           OR NOT (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
           OR NOT (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM caller.parent_membership_epoch_id)
         THEN 0::bigint
         ELSE (
           SELECT count(*)
           FROM room_events message_event
           JOIN LATERAL (
             SELECT m.room_id, m.tenant_id, m.message_kind,
                    NOT EXISTS (
                      SELECT 1 FROM agent_runtime_inputs withdrawn
                      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                        AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
                    ) AS visible
             FROM messages m
             WHERE m.id = message_event.resource_id
             LIMIT 1
           ) unread_message ON true
           WHERE message_event.room_id = sc.id
             AND message_event.event_type = 'message.created'
             AND message_event.room_seq > coalesce(state.read_through_room_seq, 0)
             AND message_event.actor_id <> caller.id
             AND unread_message.room_id = message_event.room_id
             AND unread_message.tenant_id = sc.tenant_id
             AND unread_message.message_kind = 'conversation'
             AND unread_message.visible
         )::bigint
       END AS unread_message_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id, '')::text AS latest_message_id,
       coalesce(latest.message_room_seq, 0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message, '')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest_author.id, '')::text AS latest_message_author_id,
       coalesce(latest_author.kind, '')::text AS latest_message_author_kind,
       coalesce(latest_author.display_name, '')::text AS latest_message_author_display_name
FROM caller
CROSS JOIN running_rooms
JOIN rooms parent
  ON parent.id = sqlc.arg(parent_room_id)::text
 AND parent.tenant_id = caller.tenant_id
 AND parent.deleted_at IS NULL
JOIN rooms sc
  ON sc.side_chat_of_room_id = parent.id
 AND sc.tenant_id = parent.tenant_id
JOIN active_room_members membership
  ON membership.room_id = sc.id
 AND membership.actor_id = caller.id
LEFT JOIN LATERAL (
  SELECT a.kind
  FROM actors a
  WHERE sc.created_by_actor_id IS NOT NULL
    AND a.id = sc.created_by_actor_id
  LIMIT 1
) sc_creator ON true
LEFT JOIN room_member_states state
  ON state.room_id = sc.id
 AND state.actor_id = caller.id
LEFT JOIN room_member_states parent_state
  ON parent_state.room_id = parent.id
 AND parent_state.actor_id = caller.id
LEFT JOIN LATERAL (
    SELECT message.id AS message_id, event.room_seq AS message_room_seq,
           message.body AS raw_message, message.created_at AS message_created_at,
           message.author_actor_id
    FROM room_events event
    JOIN LATERAL (
      SELECT m.id, m.room_id, m.tenant_id, m.body, m.created_at,
             m.author_actor_id, m.message_kind, m.card_context_message_id,
             NOT EXISTS (
               SELECT 1 FROM agent_runtime_inputs withdrawn
               WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                 AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                 AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
             ) AS visible
      FROM messages m
      WHERE m.id = event.resource_id
      LIMIT 1
    ) message ON true
    WHERE event.room_id = sc.id
      AND event.event_type = 'message.created'
      AND (
        (
          (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
          AND (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM caller.parent_membership_epoch_id)
        )
        OR (
          state.left_at IS NOT NULL
          AND state.participation_epoch_id = membership.membership_epoch_id
          AND event.room_seq <= state.left_room_seq
        )
      )
      AND message.room_id = event.room_id
      AND message.tenant_id = sc.tenant_id
      AND message.message_kind = 'conversation'
      AND message.card_context_message_id IS NULL
      AND message.visible
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
  SELECT a.id, a.kind, a.display_name
  FROM actors a
  WHERE latest.author_actor_id IS NOT NULL
    AND a.id = latest.author_actor_id
  LIMIT 1
) latest_author ON true
WHERE sc.deleted_at IS NULL
  AND sc.deletion_started_at IS NULL
  AND (
    (sc.side_chat_kind = 'btw' AND sc.owner_human_actor_id = caller.id)
    OR (
      sc.side_chat_kind <> 'btw'
      AND (parent.direct_human_actor_id IS NULL OR parent.direct_human_actor_id = caller.id)
    )
  )
  AND (sqlc.arg(side_chat_kind)::text = '' OR sc.side_chat_kind = sqlc.arg(side_chat_kind)::text)
  AND (sqlc.arg(include_archived)::boolean OR sc.archived_at IS NULL)
  AND (
    (sqlc.arg(ephemeral_filter)::text = 'exclude' AND NOT sc.quick_ask_ephemeral)
    OR (sqlc.arg(ephemeral_filter)::text = 'only' AND sc.quick_ask_ephemeral)
    OR sqlc.arg(ephemeral_filter)::text = 'include'
  )
ORDER BY (sc.archived_at IS NULL) DESC,
         COALESCE(latest.message_created_at, sc.updated_at) DESC,
         sc.id DESC;

-- name: ListSideChatsForTenantAccount :many
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.tenant_id = sqlc.arg(tenant_id)::text
    AND a.account_id = sqlc.arg(account_id)::text
    AND a.kind = 'human'
),
caller_room_ids AS MATERIALIZED (
  SELECT coalesce(array_agg(m.room_id), '{}'::text[]) AS ids
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
active_meta_runs AS MATERIALIZED (
  SELECT run.run_id, run.context_key, run.status
  FROM agent_local_runs run
  WHERE run.status = 'running'
    AND run.status_room_id IS NOT NULL
  UNION ALL
  SELECT run.run_id, run.context_key, run.status
  FROM agent_local_runs run
  WHERE run.status = 'queued'
    AND run.status_room_id IS NOT NULL
),
running_rooms AS MATERIALIZED (
  SELECT coalesce(array_agg(DISTINCT ctx.room_id), '{}'::text[]) AS ids
  FROM active_meta_runs run
  JOIN LATERAL (
    SELECT c.room_id, c.tenant_id, c.agent_actor_id, c.membership_epoch_id
    FROM agent_execution_contexts c
    WHERE c.context_key = run.context_key
      AND c.context_kind = 'meta'
      AND c.tenant_id = sqlc.arg(tenant_id)::text
    LIMIT 1
  ) ctx ON true
  JOIN active_room_members agent_member
    ON agent_member.room_id = ctx.room_id
   AND agent_member.actor_id = ctx.agent_actor_id
   AND agent_member.membership_epoch_id = ctx.membership_epoch_id
  LEFT JOIN agent_registrations registration
    ON run.status = 'queued'
   AND registration.actor_id = ctx.agent_actor_id
  LEFT JOIN local_computers computer
    ON run.status = 'queued'
   AND computer.computer_id = registration.computer_id
   AND computer.removed_at IS NULL
  WHERE (
    (run.status = 'running' AND NOT agent_local_run_replied(run.run_id))
    OR (
      run.status = 'queued'
      AND (
        coalesce(registration.computer_id, '') = ''
        OR computer.status = 'online'
      )
    )
  )
)
SELECT sc.id, sc.tenant_id, sc.side_chat_of_room_id::text AS side_chat_of_room_id,
       sc.side_chat_kind, sc.memory_excluded, sc.mute_notifications,
       sc.name AS title,
       coalesce(sc.forked_from_message_id, '')::text AS forked_from_message_id,
       coalesce((
         SELECT link.work_item_id
         FROM work_item_room_links link
         WHERE link.tenant_id = sc.tenant_id
           AND link.room_id = sc.id
         ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
         LIMIT 1
       ), '')::text AS bound_work_item_id,
       sc.quick_ask_ephemeral,
       coalesce(sc.reasoning_effort_override, '')::text AS reasoning_effort_override,
       CASE
         WHEN sc_creator.kind = 'agent' THEN 'agent_spawned'
         WHEN sc_creator.kind = 'human' THEN 'user_initiated'
         ELSE 'unknown'
       END::text AS subsession_origin,
       sc.created_at, sc.updated_at, sc.archived_at,
       (
         (sc.id = ANY(running_rooms.ids))
         AND (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
         AND (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM parent_membership.membership_epoch_id)
       )::boolean AS is_running,
       CASE
         WHEN sc.mute_notifications
           OR NOT (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
           OR NOT (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM parent_membership.membership_epoch_id)
         THEN 0::bigint
         ELSE (
           SELECT count(*)
           FROM room_events message_event
           JOIN LATERAL (
             SELECT m.room_id, m.tenant_id, m.message_kind,
                    NOT EXISTS (
                      SELECT 1 FROM agent_runtime_inputs withdrawn
                      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                        AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
                    ) AS visible
             FROM messages m
             WHERE m.id = message_event.resource_id
             LIMIT 1
           ) unread_message ON true
           WHERE message_event.room_id = sc.id
             AND message_event.event_type = 'message.created'
             AND message_event.room_seq > coalesce(state.read_through_room_seq, 0)
             AND message_event.actor_id <> caller.id
             AND unread_message.room_id = message_event.room_id
             AND unread_message.tenant_id = sc.tenant_id
             AND unread_message.message_kind = 'conversation'
             AND unread_message.visible
         )::bigint
       END AS unread_message_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id, '')::text AS latest_message_id,
       coalesce(latest.message_room_seq, 0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message, '')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest_author.id, '')::text AS latest_message_author_id,
       coalesce(latest_author.kind, '')::text AS latest_message_author_kind,
       coalesce(latest_author.display_name, '')::text AS latest_message_author_display_name
FROM caller
CROSS JOIN caller_room_ids
CROSS JOIN running_rooms
JOIN rooms sc
  ON sc.id = ANY(caller_room_ids.ids)
 AND sc.tenant_id = caller.tenant_id
JOIN active_room_members membership
  ON membership.room_id = sc.id
 AND membership.actor_id = caller.id
JOIN LATERAL (
  SELECT p.id, p.direct_human_actor_id, p.archived_at
  FROM rooms p
  WHERE p.id = sc.side_chat_of_room_id
    AND p.deleted_at IS NULL
    AND p.deletion_started_at IS NULL
  LIMIT 1
) parent ON parent.id = ANY(caller_room_ids.ids)
JOIN active_room_members parent_membership
  ON parent_membership.room_id = parent.id
 AND parent_membership.actor_id = caller.id
LEFT JOIN LATERAL (
  SELECT a.kind
  FROM actors a
  WHERE sc.created_by_actor_id IS NOT NULL
    AND a.id = sc.created_by_actor_id
  LIMIT 1
) sc_creator ON true
LEFT JOIN room_member_states state
  ON state.room_id = sc.id
 AND state.actor_id = caller.id
LEFT JOIN room_member_states parent_state
  ON parent_state.room_id = parent.id
 AND parent_state.actor_id = caller.id
LEFT JOIN LATERAL (
    SELECT message.id AS message_id, event.room_seq AS message_room_seq,
           message.body AS raw_message, message.created_at AS message_created_at,
           message.author_actor_id
    FROM room_events event
    JOIN LATERAL (
      SELECT m.id, m.room_id, m.tenant_id, m.body, m.created_at,
             m.author_actor_id, m.message_kind, m.card_context_message_id,
             NOT EXISTS (
               SELECT 1 FROM agent_runtime_inputs withdrawn
               WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                 AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                 AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
             ) AS visible
      FROM messages m
      WHERE m.id = event.resource_id
      LIMIT 1
    ) message ON true
    WHERE event.room_id = sc.id
      AND event.event_type = 'message.created'
      AND (
        (
          (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
          AND (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM parent_membership.membership_epoch_id)
        )
        OR (
          state.left_at IS NOT NULL
          AND state.participation_epoch_id = membership.membership_epoch_id
          AND event.room_seq <= state.left_room_seq
        )
      )
      AND message.room_id = event.room_id
      AND message.tenant_id = sc.tenant_id
      AND message.message_kind = 'conversation'
      AND message.card_context_message_id IS NULL
      AND message.visible
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
  SELECT a.id, a.kind, a.display_name
  FROM actors a
  WHERE latest.author_actor_id IS NOT NULL
    AND a.id = latest.author_actor_id
  LIMIT 1
) latest_author ON true
WHERE sc.tenant_id = sqlc.arg(tenant_id)::text
  AND sc.side_chat_of_room_id IS NOT NULL
  AND sc.side_chat_kind = 'standard'
  AND (parent.direct_human_actor_id IS NULL OR parent.direct_human_actor_id = caller.id)
  AND sc.deleted_at IS NULL
  AND sc.deletion_started_at IS NULL
  AND (sqlc.arg(include_archived)::boolean OR (sc.archived_at IS NULL AND parent.archived_at IS NULL))
  AND (
    (sqlc.arg(ephemeral_filter)::text = 'exclude' AND NOT sc.quick_ask_ephemeral)
    OR (sqlc.arg(ephemeral_filter)::text = 'only' AND sc.quick_ask_ephemeral)
    OR sqlc.arg(ephemeral_filter)::text = 'include'
  )
ORDER BY (sc.archived_at IS NULL) DESC,
         COALESCE(latest.message_created_at, sc.updated_at) DESC,
         sc.id DESC;

-- name: GetSideChatSummaryForAccount :one
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM rooms parent
  JOIN actors a
    ON a.tenant_id = parent.tenant_id
   AND a.account_id = sqlc.arg(account_id)::text
   AND a.kind = 'human'
  WHERE parent.id = sqlc.arg(parent_room_id)::text
    AND parent.deleted_at IS NULL
)
SELECT sc.id, sc.tenant_id, sc.side_chat_of_room_id::text AS side_chat_of_room_id,
       sc.side_chat_kind, sc.memory_excluded, sc.mute_notifications,
       sc.name AS title,
       coalesce(sc.forked_from_message_id, '')::text AS forked_from_message_id,
       coalesce((
         SELECT link.work_item_id
         FROM work_item_room_links link
         WHERE link.tenant_id = sc.tenant_id
           AND link.room_id = sc.id
         ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
         LIMIT 1
       ), '')::text AS bound_work_item_id,
       sc.quick_ask_ephemeral,
       coalesce(sc.reasoning_effort_override, '')::text AS reasoning_effort_override,
       CASE
         WHEN sc_creator.kind = 'agent' THEN 'agent_spawned'
         WHEN sc_creator.kind = 'human' THEN 'user_initiated'
         ELSE 'unknown'
       END::text AS subsession_origin,
       sc.created_at, sc.updated_at, sc.archived_at,
       (
         (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
         AND (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM parent_membership.membership_epoch_id)
         AND (
           EXISTS (
             SELECT 1
             FROM agent_local_runs run
             JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
             JOIN active_room_members agent_member
               ON agent_member.room_id = ctx.room_id
              AND agent_member.actor_id = ctx.agent_actor_id
              AND agent_member.membership_epoch_id = ctx.membership_epoch_id
             WHERE run.status = 'running'
               AND run.status_room_id IS NOT NULL
               AND ctx.context_kind = 'meta'
               AND ctx.room_id = sc.id
               AND ctx.tenant_id = sc.tenant_id
               AND NOT agent_local_run_replied(run.run_id)
           )
           OR EXISTS (
             SELECT 1
             FROM agent_local_runs run
             JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
             JOIN active_room_members agent_member
               ON agent_member.room_id = ctx.room_id
              AND agent_member.actor_id = ctx.agent_actor_id
              AND agent_member.membership_epoch_id = ctx.membership_epoch_id
             LEFT JOIN agent_registrations registration
               ON registration.actor_id = ctx.agent_actor_id
             LEFT JOIN local_computers computer
               ON computer.computer_id = registration.computer_id
              AND computer.removed_at IS NULL
             WHERE run.status = 'queued'
               AND run.status_room_id IS NOT NULL
               AND ctx.context_kind = 'meta'
               AND ctx.room_id = sc.id
               AND ctx.tenant_id = sc.tenant_id
               AND (
                 coalesce(registration.computer_id, '') = ''
                 OR computer.status = 'online'
               )
           )
         )
       )::boolean AS is_running,
       CASE
         WHEN sc.mute_notifications
           OR NOT (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
           OR NOT (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM parent_membership.membership_epoch_id)
         THEN 0::bigint
         ELSE (
           SELECT count(*)
           FROM room_events message_event
           JOIN LATERAL (
             SELECT m.room_id, m.tenant_id, m.message_kind,
                    NOT EXISTS (
                      SELECT 1 FROM agent_runtime_inputs withdrawn
                      WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                        AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                        AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
                    ) AS visible
             FROM messages m
             WHERE m.id = message_event.resource_id
             LIMIT 1
           ) unread_message ON true
           WHERE message_event.room_id = sc.id
             AND message_event.event_type = 'message.created'
             AND message_event.room_seq > coalesce(state.read_through_room_seq, 0)
             AND message_event.actor_id <> caller.id
             AND unread_message.room_id = message_event.room_id
             AND unread_message.tenant_id = sc.tenant_id
             AND unread_message.message_kind = 'conversation'
             AND unread_message.visible
         )::bigint
       END AS unread_message_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id, '')::text AS latest_message_id,
       coalesce(latest.message_room_seq, 0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message, '')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest_author.id, '')::text AS latest_message_author_id,
       coalesce(latest_author.kind, '')::text AS latest_message_author_kind,
       coalesce(latest_author.display_name, '')::text AS latest_message_author_display_name
FROM caller
JOIN rooms sc
  ON sc.id = sqlc.arg(side_chat_id)::text
 AND sc.side_chat_of_room_id = sqlc.arg(parent_room_id)::text
 AND sc.tenant_id = caller.tenant_id
JOIN rooms parent
  ON parent.id = sqlc.arg(parent_room_id)::text
 AND parent.tenant_id = caller.tenant_id
 AND parent.deleted_at IS NULL
JOIN active_room_members membership
  ON membership.room_id = sc.id
 AND membership.actor_id = caller.id
LEFT JOIN active_room_members parent_membership
  ON parent_membership.room_id = parent.id
 AND parent_membership.actor_id = caller.id
LEFT JOIN LATERAL (
  SELECT a.kind
  FROM actors a
  WHERE sc.created_by_actor_id IS NOT NULL
    AND a.id = sc.created_by_actor_id
  LIMIT 1
) sc_creator ON true
LEFT JOIN room_member_states state
  ON state.room_id = sc.id
 AND state.actor_id = caller.id
LEFT JOIN room_member_states parent_state
  ON parent_state.room_id = parent.id
 AND parent_state.actor_id = caller.id
LEFT JOIN LATERAL (
    SELECT message.id AS message_id, event.room_seq AS message_room_seq,
           message.body AS raw_message, message.created_at AS message_created_at,
           message.author_actor_id
    FROM room_events event
    JOIN LATERAL (
      SELECT m.id, m.room_id, m.tenant_id, m.body, m.created_at,
             m.author_actor_id, m.message_kind, m.card_context_message_id,
             NOT EXISTS (
               SELECT 1 FROM agent_runtime_inputs withdrawn
               WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                 AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                 AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
             ) AS visible
      FROM messages m
      WHERE m.id = event.resource_id
      LIMIT 1
    ) message ON true
    WHERE event.room_id = sc.id
      AND event.event_type = 'message.created'
      AND (
        (
          (state.left_at IS NULL OR state.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
          AND (parent_state.left_at IS NULL OR parent_state.participation_epoch_id IS DISTINCT FROM parent_membership.membership_epoch_id)
        )
        OR (
          state.left_at IS NOT NULL
          AND state.participation_epoch_id = membership.membership_epoch_id
          AND event.room_seq <= state.left_room_seq
        )
      )
      AND message.room_id = event.room_id
      AND message.tenant_id = sc.tenant_id
      AND message.message_kind = 'conversation'
      AND message.card_context_message_id IS NULL
      AND message.visible
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
  SELECT a.id, a.kind, a.display_name
  FROM actors a
  WHERE latest.author_actor_id IS NOT NULL
    AND a.id = latest.author_actor_id
  LIMIT 1
) latest_author ON true
WHERE sc.deleted_at IS NULL
  AND sc.deletion_started_at IS NULL
  AND (
    (sc.side_chat_kind = 'btw' AND sc.owner_human_actor_id = caller.id)
    OR (
      sc.side_chat_kind <> 'btw'
      AND (parent.direct_human_actor_id IS NULL OR parent.direct_human_actor_id = caller.id)
    )
  );

-- name: UpdateSideChatRoom :one
UPDATE rooms
SET name = CASE WHEN sqlc.arg(set_title)::boolean THEN sqlc.arg(title)::text ELSE name END,
    auto_title = CASE WHEN sqlc.arg(set_title)::boolean THEN false ELSE auto_title END,
    quick_ask_ephemeral = CASE
      WHEN sqlc.arg(promote)::boolean THEN false
      ELSE quick_ask_ephemeral
    END,
    reasoning_effort_override = CASE
      WHEN sqlc.arg(promote)::boolean OR sqlc.arg(clear_reasoning_effort_override)::boolean THEN NULL
      WHEN sqlc.arg(set_reasoning_effort_override)::boolean THEN sqlc.arg(reasoning_effort_override)::text
      ELSE reasoning_effort_override
    END,
    archived_at = CASE
      WHEN sqlc.arg(promote)::boolean THEN NULL
      WHEN NOT sqlc.arg(set_archived)::boolean THEN archived_at
      WHEN sqlc.arg(archived)::boolean THEN COALESCE(archived_at, clock_timestamp())
      ELSE NULL
    END,
    archived_by_actor_id = CASE
      WHEN sqlc.arg(promote)::boolean THEN NULL
      WHEN NOT sqlc.arg(set_archived)::boolean THEN archived_by_actor_id
      WHEN sqlc.arg(archived)::boolean THEN COALESCE(archived_by_actor_id, sqlc.arg(archived_by_actor_id)::text)
      ELSE NULL
    END,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(side_chat_id)::text
  AND side_chat_of_room_id = sqlc.arg(parent_room_id)::text
  AND deleted_at IS NULL
  AND deletion_started_at IS NULL
  AND (side_chat_kind <> 'btw' OR owner_human_actor_id = sqlc.arg(caller_actor_id)::text)
RETURNING id, tenant_id, name, description, created_by_actor_id,
          next_room_seq, created_at, updated_at,
          deletion_started_at, deletion_started_by_actor_id,
          deleted_at, deleted_by_actor_id,
          direct_human_actor_id, direct_agent_actor_id, parent_room_id, root_message_id,
          team_md_raw_markdown, team_md_collaborate_pattern, team_md_document,
          team_md_revision, team_md_updated_at, team_md_updated_by_actor_id,
          side_chat_of_room_id, forked_from_message_id, archived_at, auto_title,
          archived_by_actor_id, quick_ask_ephemeral, reasoning_effort_override,
          side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications,
          channel_kind, channel_human_actor_id, channel_agent_actor_id;

-- name: AutoTitleSideChatRoom :one
UPDATE rooms
SET name = sqlc.arg(title)::text,
    auto_title = false,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(room_id)::text
  AND side_chat_of_room_id IS NOT NULL
  AND auto_title = true
  AND deleted_at IS NULL
  AND deletion_started_at IS NULL
RETURNING id, tenant_id, name, description, created_by_actor_id,
          next_room_seq, created_at, updated_at,
          deletion_started_at, deletion_started_by_actor_id,
          deleted_at, deleted_by_actor_id,
          direct_human_actor_id, direct_agent_actor_id, parent_room_id, root_message_id,
          team_md_raw_markdown, team_md_collaborate_pattern, team_md_document,
          team_md_revision, team_md_updated_at, team_md_updated_by_actor_id,
          side_chat_of_room_id, forked_from_message_id, archived_at, auto_title,
          archived_by_actor_id, quick_ask_ephemeral, reasoning_effort_override,
          side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications,
          channel_kind, channel_human_actor_id, channel_agent_actor_id;

-- name: ListRecentSideChatMessagesForRecap :many
SELECT m.id, m.body, m.card_title, m.created_at,
       author.kind AS author_kind, author.display_name AS author_display_name
FROM messages m
JOIN actors author ON author.id = m.author_actor_id AND author.tenant_id = m.tenant_id
WHERE m.room_id = sqlc.arg(side_chat_id)::text
  AND m.message_kind = 'conversation'
  AND m.card_context_message_id IS NULL
  AND m.room_seq IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  )
ORDER BY m.room_seq DESC
LIMIT sqlc.arg(message_limit)::int;

-- name: ListActiveRoomAgentsForSideChat :many
SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name,
       actor.account_id, actor.handle, actor.created_at,
       registration.agent_type,
       (registration.status = 'active')::boolean AS active
FROM active_room_members membership
JOIN actors actor
  ON actor.id = membership.actor_id
 AND actor.tenant_id = membership.tenant_id
 AND actor.kind = 'agent'
JOIN agent_registrations registration
  ON registration.actor_id = actor.id
 AND registration.tenant_id = actor.tenant_id
WHERE membership.room_id = sqlc.arg(room_id)::text
  AND membership.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active'
ORDER BY membership.joined_at ASC, actor.id ASC;

-- name: GetCallerActiveAnotherMeForSideChat :one
SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name,
       actor.account_id, actor.handle, actor.created_at,
       (registration.status = 'active')::boolean AS active
FROM agent_registrations registration
JOIN actors actor
  ON actor.id = registration.actor_id
 AND actor.tenant_id = registration.tenant_id
 AND actor.kind = 'agent'
WHERE registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.agent_type = 'anotherme'
  AND registration.represented_human_actor_id = sqlc.arg(human_actor_id)::text
  AND registration.status = 'active'
ORDER BY actor.created_at ASC, actor.id ASC
LIMIT 1;

-- name: GetParentRoomAgentMetaContextKey :one
SELECT ctx.context_key
FROM agent_execution_contexts ctx
JOIN active_room_members member
  ON member.room_id = ctx.room_id
 AND member.tenant_id = ctx.tenant_id
 AND member.actor_id = ctx.agent_actor_id
 AND member.membership_epoch_id = ctx.membership_epoch_id
WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
  AND ctx.context_kind = 'meta'
  AND ctx.room_id = sqlc.arg(room_id)::text
  AND ctx.agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND ctx.terminal_reason IS NULL
LIMIT 1;

-- name: ListActiveRoomMembersForGroupSideChat :many
SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name,
       actor.account_id, actor.handle, actor.created_at,
       membership.role,
       COALESCE(self_state.left_at, owner_state.left_at)::timestamptz AS parent_left_at
FROM active_room_members membership
JOIN actors actor
  ON actor.id = membership.actor_id
 AND actor.tenant_id = membership.tenant_id
LEFT JOIN agent_registrations registration
  ON registration.actor_id = actor.id
 AND registration.tenant_id = actor.tenant_id
LEFT JOIN room_member_states self_state
  ON self_state.room_id = membership.room_id
 AND self_state.actor_id = membership.actor_id
 AND self_state.participation_epoch_id = membership.membership_epoch_id
 AND self_state.left_at IS NOT NULL
LEFT JOIN active_room_members owner_membership
  ON actor.kind = 'agent'
 AND registration.agent_type = 'anotherme'
 AND owner_membership.room_id = membership.room_id
 AND owner_membership.tenant_id = membership.tenant_id
 AND owner_membership.actor_id = registration.represented_human_actor_id
LEFT JOIN room_member_states owner_state
  ON owner_state.room_id = owner_membership.room_id
 AND owner_state.actor_id = owner_membership.actor_id
 AND owner_state.participation_epoch_id = owner_membership.membership_epoch_id
 AND owner_state.left_at IS NOT NULL
WHERE membership.room_id = sqlc.arg(room_id)::text
  AND membership.tenant_id = sqlc.arg(tenant_id)::text
  AND (actor.kind = 'human' OR (actor.kind = 'agent' AND registration.status = 'active'))
ORDER BY membership.joined_at ASC, actor.id ASC;

-- name: SetSideChatInheritedDepartedState :exec
INSERT INTO room_member_states(
  room_id, actor_id, read_through_room_seq, left_at, left_room_seq, participation_epoch_id
)
SELECT membership.room_id,
       membership.actor_id,
       0::bigint,
       sqlc.arg(left_at)::timestamptz,
       0::bigint,
       membership.membership_epoch_id
FROM room_members membership
WHERE membership.room_id = sqlc.arg(room_id)::text
  AND membership.actor_id = sqlc.arg(actor_id)::text
ON CONFLICT (room_id, actor_id) DO UPDATE
SET participation_epoch_id = excluded.participation_epoch_id,
    left_at = excluded.left_at,
    left_room_seq = 0::bigint,
    read_through_room_seq = 0::bigint,
    updated_at = now();

-- name: ListRoomIDsInCanonicalLockOrder :many
SELECT id
FROM rooms
WHERE id = ANY(sqlc.arg(room_ids)::text[])
ORDER BY (side_chat_of_room_id IS NULL AND parent_room_id IS NULL) DESC,
         (parent_room_id IS NULL) DESC,
         id ASC;

-- name: ListActiveStandardSideChatIDsByParentRoom :many
SELECT id
FROM rooms
WHERE side_chat_of_room_id = sqlc.arg(parent_room_id)::text
  AND side_chat_kind = 'standard'
  AND deleted_at IS NULL
  AND deletion_started_at IS NULL
ORDER BY id ASC;

-- name: ListActiveBtwSideChatIDsByParentRoomAndMember :many
SELECT r.id,
       (r.owner_human_actor_id = sqlc.arg(actor_id)::text)::boolean AS owned_by_actor
FROM public.rooms r
WHERE r.side_chat_of_room_id = sqlc.arg(parent_room_id)::text
  AND r.side_chat_kind = 'btw'
  AND r.deleted_at IS NULL
  AND r.deletion_started_at IS NULL
  AND (
    r.owner_human_actor_id = sqlc.arg(actor_id)::text
    OR EXISTS (
      SELECT 1
      FROM public.room_members m
      WHERE m.room_id = r.id
        AND m.tenant_id = r.tenant_id
        AND m.actor_id = sqlc.arg(actor_id)::text
    )
  )
ORDER BY r.id ASC;

-- name: ListDetachableGroupSideChatIDs :many
SELECT id FROM rooms
WHERE side_chat_of_room_id = sqlc.arg(parent_room_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND side_chat_kind = 'standard' AND NOT quick_ask_ephemeral
  AND parent_room_id IS NULL AND root_message_id IS NULL
  AND direct_human_actor_id IS NULL AND direct_agent_actor_id IS NULL
  AND channel_kind IS NULL
  AND archived_at IS NULL AND deleted_at IS NULL AND deletion_started_at IS NULL
ORDER BY id ASC;

-- name: DetachActiveGroupSideChats :many
UPDATE rooms
SET side_chat_of_room_id = NULL, owner_human_actor_id = NULL,
    forked_from_message_id = NULL,
    reasoning_effort_override = NULL, auto_title = false, updated_at = now()
WHERE side_chat_of_room_id = sqlc.arg(parent_room_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND side_chat_kind = 'standard' AND NOT quick_ask_ephemeral
  AND parent_room_id IS NULL AND root_message_id IS NULL
  AND direct_human_actor_id IS NULL AND direct_agent_actor_id IS NULL
  AND channel_kind IS NULL
  AND archived_at IS NULL AND deleted_at IS NULL AND deletion_started_at IS NULL
  AND id = ANY(sqlc.arg(child_ids)::text[])
RETURNING id,tenant_id,name,description,created_by_actor_id,next_room_seq,created_at,updated_at,
          deletion_started_at,deletion_started_by_actor_id,
          deleted_at,deleted_by_actor_id,
          direct_human_actor_id,direct_agent_actor_id,parent_room_id,root_message_id,
          team_md_raw_markdown,team_md_collaborate_pattern,team_md_document,
          team_md_revision,team_md_updated_at,team_md_updated_by_actor_id,
          side_chat_of_room_id,forked_from_message_id,archived_at,auto_title,
          archived_by_actor_id,quick_ask_ephemeral,reasoning_effort_override,
          side_chat_kind,owner_human_actor_id,memory_excluded,mute_notifications,
          channel_kind,channel_human_actor_id,channel_agent_actor_id;

-- name: ListLiveChildSideChatIDsByParentRoom :many
SELECT id
FROM rooms
WHERE side_chat_of_room_id = sqlc.arg(parent_room_id)::text
  AND deleted_at IS NULL
ORDER BY id ASC;

-- name: IsSideChatRoom :one
SELECT EXISTS(
  SELECT 1 FROM rooms
  WHERE id = sqlc.arg(room_id)::text
    AND side_chat_of_room_id IS NOT NULL
)::boolean;

-- name: GetMessageSteerDeliveryOutcome :one
SELECT
  EXISTS (
    SELECT 1
    FROM agent_runtime_inputs input
    JOIN agent_execution_contexts ctx ON ctx.context_key = input.context_key
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND input.source_message_id = sqlc.arg(message_id)::text
      AND input.source_kind = 'inbox'
      AND input.status = 'steering'
  )::boolean AS steered,
  coalesce((
    SELECT coalesce(nullif(input.selection_result->>'target_run_id', ''), input.local_run_id, '')
    FROM agent_runtime_inputs input
    JOIN agent_execution_contexts ctx ON ctx.context_key = input.context_key
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND input.source_message_id = sqlc.arg(message_id)::text
      AND input.source_kind = 'inbox'
    ORDER BY (input.status = 'steering') DESC, input.input_sequence ASC
    LIMIT 1
  ), '')::text AS local_run_id;
