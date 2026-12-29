-- name: GetRoomForAccount :one
SELECT r.id, r.tenant_id, r.name, r.description, r.created_by_actor_id,
       r.next_room_seq, r.created_at, r.updated_at,
       r.deletion_started_at,r.deletion_started_by_actor_id,
       r.deleted_at, r.deleted_by_actor_id,
       r.direct_human_actor_id, r.direct_agent_actor_id, r.parent_room_id, r.root_message_id,
       r.team_md_raw_markdown, r.team_md_collaborate_pattern, r.team_md_document,
       r.team_md_revision, r.team_md_updated_at, r.team_md_updated_by_actor_id,
       r.side_chat_of_room_id, r.forked_from_message_id, r.archived_at, r.auto_title,
       r.archived_by_actor_id, r.quick_ask_ephemeral, r.reasoning_effort_override,
       r.side_chat_kind, r.owner_human_actor_id, r.memory_excluded, r.mute_notifications,
       r.channel_kind, r.channel_human_actor_id, r.channel_agent_actor_id
FROM rooms r
JOIN actors caller ON caller.tenant_id=r.tenant_id AND caller.account_id=$2 AND caller.kind='human'
JOIN rooms access_room
  ON access_room.id=COALESCE(r.parent_room_id, r.id)
 AND access_room.deleted_at IS NULL
JOIN room_members membership
  ON membership.room_id=access_room.id AND membership.actor_id=caller.id
WHERE r.id=$1 AND r.deleted_at IS NULL
  AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
FOR KEY SHARE OF membership;

-- name: GetRoomTenantID :one
SELECT tenant_id
FROM rooms
WHERE id=$1 AND deleted_at IS NULL;

-- name: ListRoomsForTenantAccount :many
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.tenant_id = sqlc.arg(tenant_id)::text
    AND a.account_id = sqlc.arg(account_id)::text
    AND a.kind = 'human'
)
SELECT r.id, r.tenant_id, r.name, r.description, r.created_by_actor_id,
       coalesce((
         SELECT max(visible_event.room_seq)
         FROM room_events visible_event
         WHERE visible_event.room_id=r.id
           AND (participation.left_at IS NULL OR visible_event.room_seq<=participation.left_room_seq)
           AND NOT (
             visible_event.event_type='message.created' AND EXISTS (
               SELECT 1 FROM messages hidden_message
               WHERE hidden_message.id=visible_event.resource_id
                 AND hidden_message.room_id=visible_event.room_id
                 AND hidden_message.message_kind='task_terminal_notice'
             )
           )
       ),0)::bigint AS next_room_seq,
       r.created_at, r.updated_at,
       caller.id AS caller_actor_id,
       (participation.left_at IS NOT NULL)::boolean AS has_left,
       coalesce(state.read_through_room_seq,0)::bigint AS read_through_room_seq,
       CASE
         WHEN r.archived_at IS NOT NULL OR access_room.archived_at IS NOT NULL
           OR r.mute_notifications OR access_room.mute_notifications
           OR participation.left_at IS NOT NULL THEN 0::bigint
         ELSE (
           SELECT count(*)
           FROM room_events message_event
           JOIN LATERAL (
             SELECT m.room_id, m.tenant_id, m.message_kind
             FROM messages m
             WHERE m.id = message_event.resource_id
             LIMIT 1
           ) unread_message ON true
           WHERE message_event.room_id = r.id
             AND message_event.event_type = 'message.created'
             AND message_event.room_seq > coalesce(state.read_through_room_seq, 0)
             AND message_event.actor_id <> caller.id
             AND unread_message.room_id = message_event.room_id
             AND unread_message.tenant_id = r.tenant_id
             AND unread_message.message_kind = 'conversation'
         )::bigint
       END AS unread_message_count,
       CASE
         WHEN r.archived_at IS NOT NULL OR access_room.archived_at IS NOT NULL
           OR r.mute_notifications OR access_room.mute_notifications THEN 0::bigint
         ELSE ((SELECT count(*) FROM messages mentioning
                WHERE mentioning.room_id=r.id AND mentioning.mentioned_actor_ids<>'{}'
                  AND caller.id=ANY(mentioning.mentioned_actor_ids) AND participation.left_at IS NULL
                  AND mentioning.room_seq>coalesce(state.read_through_room_seq,0)) +
               (SELECT count(*) FROM room_events comment_event
                WHERE comment_event.room_id=r.id AND comment_event.event_type='document.comment.changed'
                  AND participation.left_at IS NULL
                  AND comment_event.room_seq>coalesce(state.read_through_room_seq,0)
                  AND comment_event.payload->'attention_actor_ids' @> jsonb_build_array(caller.id)))::bigint
       END AS unread_mention_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id,'')::text AS latest_message_id,
       coalesce(latest.message_room_seq,0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message,'')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest_author.id,'')::text AS latest_message_author_id,
       coalesce(latest_author.kind,'')::text AS latest_message_author_kind,
       coalesce(latest_author.display_name,'')::text AS latest_message_author_display_name,
       (r.direct_agent_actor_id IS NOT NULL)::boolean AS is_direct,
       coalesce(direct_peer.id,'')::text AS direct_peer_id,
       coalesce(direct_peer.kind,'')::text AS direct_peer_kind,
       coalesce(direct_peer.display_name,'')::text AS direct_peer_display_name,
       coalesce(direct_registration.status='active',false)::boolean AS direct_peer_active,
       coalesce(direct_registration.status='archived',false)::boolean AS direct_peer_archived,
       (r.parent_room_id IS NOT NULL)::boolean AS is_thread,
       coalesce(r.parent_room_id,'')::text AS parent_room_id,
       coalesce(r.root_message_id,'')::text AS root_message_id,
       coalesce(r.channel_kind,'')::text AS channel_kind,
       state.pinned_at,
       coalesce(r.archived_at, access_room.archived_at)::timestamptz AS archived_at,
       coalesce(preview.ids,'{}')::text[] AS member_preview_ids,
       coalesce(preview.kinds,'{}')::text[] AS member_preview_kinds,
       coalesce(preview.names,'{}')::text[] AS member_preview_names
FROM caller
JOIN rooms r
  ON r.tenant_id = caller.tenant_id
JOIN rooms access_room
  ON access_room.id = COALESCE(r.parent_room_id, r.id)
 AND access_room.deleted_at IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.actor_id = (SELECT c.id FROM caller c LIMIT 1)
LEFT JOIN room_member_states participation
  ON participation.room_id = access_room.id
 AND participation.actor_id = (SELECT c.id FROM caller c LIMIT 1)
 AND participation.participation_epoch_id = membership.membership_epoch_id
LEFT JOIN room_member_states state ON state.room_id=r.id AND state.actor_id=caller.id
LEFT JOIN LATERAL (
  SELECT a.id, a.kind, a.display_name
  FROM actors a
  WHERE r.direct_agent_actor_id IS NOT NULL
    AND a.id=r.direct_agent_actor_id
  LIMIT 1
) direct_peer ON true
LEFT JOIN LATERAL (
  SELECT reg.status
  FROM agent_registrations reg
  WHERE r.direct_agent_actor_id IS NOT NULL
    AND reg.actor_id=r.direct_agent_actor_id
  LIMIT 1
) direct_registration ON true
LEFT JOIN LATERAL (
    SELECT message.id AS message_id,event.room_seq AS message_room_seq,
           message.body AS raw_message,message.created_at AS message_created_at,
           message.author_actor_id
    FROM room_events event
    JOIN LATERAL (
      SELECT m.id,m.room_id,m.tenant_id,m.body,m.created_at,
             m.author_actor_id,m.message_kind,m.card_context_message_id
      FROM messages m
      WHERE m.id=event.resource_id
      LIMIT 1
    ) message ON true
    WHERE event.room_id=r.id AND event.event_type='message.created'
      AND (participation.left_at IS NULL OR event.room_seq<=participation.left_room_seq)
      AND message.room_id=event.room_id
      AND message.tenant_id=r.tenant_id
      AND message.message_kind='conversation'
      AND message.card_context_message_id IS NULL
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
  SELECT a.id, a.kind, a.display_name
  FROM actors a
  WHERE latest.author_actor_id IS NOT NULL
    AND a.id=latest.author_actor_id
  LIMIT 1
) latest_author ON true
-- The avatar mosaic: the first nine current members of the Room a Thread
-- belongs to, Humans and Agents alike, in join order (room_members_room_joined_idx).
LEFT JOIN LATERAL (
    SELECT array_agg(member_actor.id ORDER BY first_member.joined_at, member_actor.id) AS ids,
           array_agg(member_actor.kind ORDER BY first_member.joined_at, member_actor.id) AS kinds,
           array_agg(member_actor.display_name ORDER BY first_member.joined_at, member_actor.id) AS names
    FROM (
        SELECT preview_member.actor_id, preview_member.joined_at
        FROM active_room_members preview_member
        WHERE preview_member.room_id=access_room.id
        ORDER BY preview_member.joined_at, preview_member.actor_id
        LIMIT 9
    ) first_member
    JOIN LATERAL (
        SELECT a.id, a.kind, a.display_name
        FROM actors a
        WHERE a.id=first_member.actor_id
        LIMIT 1
    ) member_actor ON true
) preview ON true
WHERE r.tenant_id=sqlc.arg(tenant_id)::text
  AND r.deleted_at IS NULL
  AND r.side_chat_of_room_id IS NULL
  AND (r.parent_room_id IS NULL OR (participation.left_at IS NULL AND EXISTS (
      SELECT 1 FROM thread_room_list_actors listed
      WHERE listed.thread_room_id=r.id AND listed.actor_id=caller.id
  )))
  AND NOT EXISTS (
    SELECT 1 FROM work_item_room_links work_room
    WHERE work_room.tenant_id=r.tenant_id
      AND work_room.room_id=r.id
      AND work_room.link_type='work'
  )
  AND (sqlc.arg(cursor)::text = '' OR (r.created_at, r.id) > (
      SELECT created_at, id FROM rooms WHERE id=sqlc.arg(cursor)::text AND tenant_id=sqlc.arg(tenant_id)::text
  ))
ORDER BY r.created_at, r.id
LIMIT sqlc.arg(page_limit)::int;

-- name: CreateRoom :one
INSERT INTO rooms(id, tenant_id, name, description, created_by_actor_id)
VALUES ($1, $2, $3, $4, $5)
RETURNING id, tenant_id, name, description, created_by_actor_id,
          next_room_seq, created_at, updated_at,
          deletion_started_at,deletion_started_by_actor_id,
          deleted_at, deleted_by_actor_id,
          direct_human_actor_id, direct_agent_actor_id, parent_room_id, root_message_id,
          team_md_raw_markdown, team_md_collaborate_pattern, team_md_document,
          team_md_revision, team_md_updated_at, team_md_updated_by_actor_id,
          side_chat_of_room_id, forked_from_message_id, archived_at, auto_title,
          archived_by_actor_id, quick_ask_ephemeral, reasoning_effort_override,
          side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications,
          channel_kind, channel_human_actor_id, channel_agent_actor_id;

-- name: UpdateRoom :one
UPDATE rooms
SET name=$2,description=$3,updated_at=now()
WHERE id=$1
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

-- name: SetRoomArchive :one
UPDATE rooms
SET archived_at=sqlc.narg(archived_at)::timestamptz,
    archived_by_actor_id=sqlc.narg(archived_by_actor_id)::text,
    updated_at=now()
WHERE id=sqlc.arg(room_id)::text
  AND deletion_started_at IS NULL
  AND deleted_at IS NULL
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

-- name: GetEffectiveRoomArchivedAt :one
SELECT coalesce(r.archived_at, parent.archived_at)::timestamptz AS archived_at
FROM rooms r
LEFT JOIN rooms parent
  ON parent.id=coalesce(r.parent_room_id, r.side_chat_of_room_id)
 AND parent.deleted_at IS NULL
WHERE r.id=sqlc.arg(room_id)::text
  AND r.deleted_at IS NULL;

-- name: CreateRoomMember :one
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
SELECT $1,$2,$3,$4,$5
FROM rooms
WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL
RETURNING *;

-- name: UpdateRoomMemberRole :one
UPDATE room_members SET role=$3,updated_at=now()
WHERE room_id=$1 AND actor_id=$2
RETURNING *;

-- name: ListRoomBoundDocumentIDsForLock :many
-- Every Room-bound Document, in any binding status, for the Document lock that
-- precedes delivery Account locks on Room membership writes.
SELECT document_id FROM document_context_bindings
WHERE room_id=sqlc.arg(room_id)::text AND binding_kind='room'
ORDER BY document_id;

-- name: DeleteRoomMemberForMembershipEpoch :exec
DELETE FROM room_members
WHERE membership_epoch_id=sqlc.arg(membership_epoch_id)::text;

-- name: GetRoomOwnerAuthority :one
SELECT r.tenant_id,caller.id AS caller_actor_id,membership.role
FROM rooms r
JOIN actors caller ON caller.tenant_id=r.tenant_id AND caller.account_id=$2 AND caller.kind='human'
JOIN room_members membership ON membership.room_id=r.id AND membership.actor_id=caller.id
WHERE r.id=$1 AND r.deleted_at IS NULL
  AND r.deletion_started_at IS NULL
FOR UPDATE OF membership;

-- name: ListRoomMembersForDeletion :many
SELECT membership.actor_id, actor.kind AS actor_kind
FROM active_room_members membership
JOIN actors actor
  ON actor.id=membership.actor_id
 AND actor.tenant_id=membership.tenant_id
WHERE membership.room_id=sqlc.arg(room_id)::text
ORDER BY membership.actor_id;

-- name: ListRoomMembersForDeletionByRooms :many
SELECT membership.room_id, membership.actor_id, actor.kind AS actor_kind
FROM active_room_members membership
JOIN actors actor
  ON actor.id=membership.actor_id
 AND actor.tenant_id=membership.tenant_id
WHERE membership.tenant_id = sqlc.arg(tenant_id)::text
  AND membership.room_id = ANY(sqlc.arg(room_ids)::text[])
ORDER BY membership.room_id, membership.actor_id;

-- name: HasWorkRoomLink :one
SELECT EXISTS(
    SELECT 1 FROM work_item_room_links
    WHERE room_id=sqlc.arg(room_id)::text AND link_type='work'
);

-- name: HasAnyWorkRoomLinkForRooms :one
SELECT EXISTS(
    SELECT 1 FROM work_item_room_links
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND room_id = ANY(sqlc.arg(room_ids)::text[])
      AND link_type='work'
);

-- name: BeginRoomDeletion :one
UPDATE rooms
SET deletion_started_at=sqlc.arg(deletion_started_at)::timestamptz,
    deletion_started_by_actor_id=sqlc.arg(deletion_started_by_actor_id)::text,
    updated_at=sqlc.arg(deletion_started_at)::timestamptz
WHERE id=sqlc.arg(room_id)::text
  AND deletion_started_at IS NULL
  AND deleted_at IS NULL
RETURNING id;

-- name: GetDeletingRoomForUpdate :one
SELECT tenant_id,deletion_started_by_actor_id
FROM rooms
WHERE id=sqlc.arg(room_id)::text
  AND deletion_started_at IS NOT NULL
  AND deleted_at IS NULL
FOR NO KEY UPDATE;

-- name: HasUnfinalizedRoomMembershipsForDeletion :one
SELECT EXISTS(
    SELECT 1
    FROM room_members
    WHERE room_id=sqlc.arg(room_id)::text
);

-- name: AcquireRoomMutationFence :exec
SELECT pg_advisory_xact_lock_shared(
    hashtextextended('room-mutation|' || sqlc.arg(room_id)::text,0)
);

-- name: GetActiveRoomForMutation :one
SELECT id
FROM rooms
WHERE id=sqlc.arg(room_id)::text
  AND deletion_started_at IS NULL
  AND deleted_at IS NULL;

-- name: FinalizeRoomDeletion :one
UPDATE rooms
SET deleted_at=sqlc.arg(deleted_at)::timestamptz,
    deleted_by_actor_id=deletion_started_by_actor_id,
    updated_at=sqlc.arg(deleted_at)::timestamptz
WHERE id=sqlc.arg(room_id)::text
  AND deletion_started_at IS NOT NULL
  AND deleted_at IS NULL
  AND NOT EXISTS(
      SELECT 1
      FROM room_members
      WHERE room_id=sqlc.arg(room_id)::text
  )
RETURNING id;

-- name: GetRoomMemberForUpdate :one
SELECT membership.room_id,membership.tenant_id,membership.actor_id,membership.role,
       membership.added_by_actor_id,membership.joined_at,membership.updated_at,
       membership.membership_epoch_id,
       member.kind AS actor_kind,member.display_name AS actor_display_name,
       adder.kind AS adder_kind,adder.display_name AS adder_display_name
FROM room_members membership
JOIN actors member ON member.id=membership.actor_id AND member.tenant_id=membership.tenant_id
JOIN actors adder ON adder.id=membership.added_by_actor_id AND adder.tenant_id=membership.tenant_id
WHERE membership.room_id=$1 AND membership.actor_id=$2
FOR UPDATE OF membership;

-- name: ListRoomMembersForUpdateByPairs :many
SELECT membership.room_id,membership.tenant_id,membership.actor_id,membership.role,
       membership.added_by_actor_id,membership.joined_at,membership.updated_at,
       membership.membership_epoch_id,
       member.kind AS actor_kind,member.display_name AS actor_display_name,
       adder.kind AS adder_kind,adder.display_name AS adder_display_name
FROM (
    SELECT unnest(sqlc.arg(room_ids)::text[]) AS room_id,
           unnest(sqlc.arg(actor_ids)::text[]) AS actor_id
) pair
JOIN room_members membership
  ON membership.tenant_id=sqlc.arg(tenant_id)::text
 AND membership.room_id=pair.room_id
 AND membership.actor_id=pair.actor_id
JOIN actors member ON member.id=membership.actor_id AND member.tenant_id=membership.tenant_id
JOIN actors adder ON adder.id=membership.added_by_actor_id AND adder.tenant_id=membership.tenant_id
ORDER BY membership.room_id, membership.actor_id
FOR UPDATE OF membership;

-- name: GetRoomMemberForNoKeyUpdate :one
SELECT membership.room_id,membership.tenant_id,membership.actor_id,membership.role,
       membership.added_by_actor_id,membership.joined_at,membership.updated_at,
       membership.membership_epoch_id,
       member.kind AS actor_kind,member.display_name AS actor_display_name,
       adder.kind AS adder_kind,adder.display_name AS adder_display_name
FROM room_members membership
JOIN actors member ON member.id=membership.actor_id AND member.tenant_id=membership.tenant_id
JOIN actors adder ON adder.id=membership.added_by_actor_id AND adder.tenant_id=membership.tenant_id
WHERE membership.room_id=$1 AND membership.actor_id=$2
FOR NO KEY UPDATE OF membership;

-- name: GetRoomActorMember :one
SELECT actor.id,actor.tenant_id,actor.kind,actor.display_name,actor.account_id,actor.handle,actor.created_at
FROM active_room_members membership
JOIN actors actor ON actor.id=membership.actor_id AND actor.tenant_id=membership.tenant_id
WHERE membership.room_id=$1 AND membership.actor_id=$2
FOR KEY SHARE OF membership;

-- name: ListRoomMembersForAccount :many
-- Keep authorization separate from the member projection. Flattening both active
-- membership views with all Actor joins makes custom-plan search dominate this read.
WITH authorized_room AS MATERIALIZED (
    SELECT room.id,room.tenant_id
    FROM rooms room
    JOIN actors caller ON caller.tenant_id=room.tenant_id
      AND caller.account_id=sqlc.arg(account_id)::text AND caller.kind='human'
    JOIN active_room_members caller_membership
      ON caller_membership.room_id=room.id AND caller_membership.actor_id=caller.id
    WHERE room.id=collaboration_membership_room_id(sqlc.arg(room_id)::text)
      AND room.deleted_at IS NULL
      AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
)
SELECT membership.room_id,membership.tenant_id,membership.actor_id,membership.role,
       membership.added_by_actor_id,membership.joined_at,membership.updated_at,
       member.kind AS actor_kind,member.display_name AS actor_display_name,
       adder.kind AS adder_kind,adder.display_name AS adder_display_name
FROM authorized_room
JOIN active_room_members membership ON membership.room_id=authorized_room.id
  AND membership.tenant_id=authorized_room.tenant_id
JOIN actors member ON member.id=membership.actor_id AND member.tenant_id=membership.tenant_id
JOIN actors adder ON adder.id=membership.added_by_actor_id AND adder.tenant_id=membership.tenant_id
WHERE sqlc.arg(cursor)::text='' OR (membership.joined_at,membership.actor_id)>(
    SELECT joined_at,actor_id FROM active_room_members
    WHERE room_id=authorized_room.id AND actor_id=sqlc.arg(cursor)::text
)
ORDER BY membership.joined_at,membership.actor_id
LIMIT sqlc.arg(page_limit)::int;

-- name: CountRoomOwners :one
SELECT count(*) FROM active_room_members WHERE room_id=$1 AND role='owner';

-- name: CreateMessage :one
-- clock_timestamp keeps Messages written in one transaction in write order.
-- Contexts and attachments arrive already validated, in their order.
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, card_context_message_id, message_kind, delivery_mode, local_run_id, notice, card_title, card_kind, created_at,
                     reply_to_message_id, context_message_ids, attachments, fired_routine_id, fired_routine_instruction, human_waiting, continues, external_trigger, external_non_owner, mention_everyone, runtime_directives, cancel_goal)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce(nullif(sqlc.arg(delivery_mode)::text,''),'queue'), $9, sqlc.narg(notice)::jsonb, sqlc.narg(card_title), sqlc.narg(card_kind), clock_timestamp(),
        sqlc.narg(reply_to_message_id), coalesce(sqlc.narg(context_message_ids)::text[],'{}'),
        coalesce(sqlc.narg(attachments)::jsonb,'[]'::jsonb), sqlc.narg(fired_routine_id), sqlc.narg(fired_routine_instruction),
        sqlc.arg(human_waiting)::boolean, sqlc.arg(continues)::boolean, sqlc.arg(external_trigger)::boolean, sqlc.arg(external_non_owner)::boolean, sqlc.arg(mention_everyone)::boolean,
        sqlc.narg(runtime_directives)::jsonb, sqlc.arg(cancel_goal)::boolean)
RETURNING id, tenant_id, room_id, author_actor_id, body, segments,
          card_context_message_id, message_kind, delivery_mode, created_at, local_run_id, card_title, mention_everyone, runtime_directives, cancel_goal;

-- name: CanHumanSteerRoomInbox :one
-- Reports whether caller_actor_id may submit delivery_mode='steer' in inbox_id
-- of collaboration room_id. Room owners and 1:1 Direct Room humans retain
-- steer privilege; other members may steer only when targeting a sponsored
-- Agent or their own active running Run on the exact same Inbox, and never
-- when an unauthorized running Run serves that Inbox.
WITH target_contexts AS (
    SELECT ctx.context_key, ctx.agent_actor_id
    FROM agent_execution_contexts ctx
    JOIN active_room_members agent_member
      ON agent_member.room_id = ctx.room_id
     AND agent_member.tenant_id = ctx.tenant_id
     AND agent_member.actor_id = ctx.agent_actor_id
     AND agent_member.membership_epoch_id = ctx.membership_epoch_id
    WHERE ctx.tenant_id = sqlc.arg(tenant_id)::text
      AND ctx.context_kind = 'meta'
      AND ctx.room_id = sqlc.arg(room_id)::text
      AND ctx.terminal_reason IS NULL
      AND (
          cardinality(sqlc.arg(mentioned_agent_ids)::text[]) = 0
          OR ctx.agent_actor_id = ANY(sqlc.arg(mentioned_agent_ids)::text[])
      )
),
matching_running AS (
    SELECT ctx.context_key, run.run_id
    FROM target_contexts ctx
    JOIN agent_local_runs run
      ON run.context_key = ctx.context_key
     AND run.status = 'running'
     AND NOT run.cancellation_requested
    WHERE agent_local_run_matches_inbox(run.run_id, sqlc.arg(inbox_id)::text)
)
SELECT (
    EXISTS (
        SELECT 1
        FROM active_room_members member
        WHERE member.room_id = sqlc.arg(room_id)::text
          AND member.tenant_id = sqlc.arg(tenant_id)::text
          AND member.actor_id = sqlc.arg(caller_actor_id)::text
          AND member.role = 'owner'
    )
    OR EXISTS (
        SELECT 1
        FROM rooms direct_room
        WHERE direct_room.id = sqlc.arg(room_id)::text
          AND direct_room.tenant_id = sqlc.arg(tenant_id)::text
          AND direct_room.direct_human_actor_id = sqlc.arg(caller_actor_id)::text
    )
    OR (
        EXISTS (
            SELECT 1
            FROM target_contexts ctx
            JOIN agent_registrations reg
              ON reg.actor_id = ctx.agent_actor_id
             AND reg.tenant_id = sqlc.arg(tenant_id)::text
             AND reg.status = 'active'
             AND (
                 reg.created_by_actor_id = sqlc.arg(caller_actor_id)::text
                 OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = sqlc.arg(caller_actor_id)::text)
             )
        )
        AND NOT EXISTS (
            SELECT 1
            FROM matching_running mr
            WHERE NOT agent_actor_can_steer_run(
                sqlc.arg(tenant_id)::text,
                mr.context_key,
                mr.run_id,
                sqlc.arg(caller_actor_id)::text
            )
        )
    )
    OR (
        EXISTS (SELECT 1 FROM matching_running)
        AND NOT EXISTS (
            SELECT 1
            FROM matching_running mr
            WHERE NOT agent_actor_can_steer_run(
                sqlc.arg(tenant_id)::text,
                mr.context_key,
                mr.run_id,
                sqlc.arg(caller_actor_id)::text
            )
        )
    )
)::boolean;

-- A Run an Agent request names owns the Message only while it runs, belongs
-- to the author and shows its status in the Message's collaboration Room.
-- name: ResolveMessageRunClaim :one
SELECT run.run_id
FROM agent_local_runs run
JOIN agent_execution_contexts context ON context.context_key=run.context_key
WHERE run.run_id=sqlc.arg(run_id)::text AND run.status='running'
  AND context.tenant_id=sqlc.arg(tenant_id)::text
  AND context.agent_actor_id=sqlc.arg(agent_actor_id)::text
  AND collaboration_membership_room_id(run.status_room_id)=collaboration_membership_room_id(sqlc.arg(room_id)::text);

-- name: GetMessageForAccount :one
SELECT m.id, m.tenant_id, m.room_id, m.room_seq, m.author_actor_id, m.body, m.segments,
       m.card_context_message_id, m.message_kind, m.delivery_mode, m.notice, m.card_title, m.card_kind,
       m.created_at,
       m.reply_to_message_id, m.mention_everyone, m.continues, m.runtime_directives, m.cancel_goal,
       (card.message_id IS NOT NULL)::boolean AS has_card,
       author.kind AS author_kind,author.display_name AS author_display_name,
       author.account_id AS author_account_id,author.handle AS author_handle,
       author.created_at AS author_created_at
FROM messages m
JOIN rooms r ON r.id=m.room_id
JOIN actors author ON author.id=m.author_actor_id AND author.tenant_id=m.tenant_id
LEFT JOIN message_cards card ON card.message_id=m.id
WHERE m.id=$1 AND m.room_id=$2
  AND m.message_kind NOT IN ('agent_runtime','task_terminal_notice')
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
  AND EXISTS (
      SELECT 1 FROM actors caller
      JOIN active_room_members membership
        ON membership.actor_id=caller.id
       AND membership.room_id=collaboration_membership_room_id(r.id)
      WHERE caller.tenant_id=r.tenant_id AND caller.account_id=$3 AND caller.kind='human'
        AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
        -- After leaving, only Messages up to the Room's frozen position, as in the Message list.
        AND (room_actor_participating(r.id,caller.id) OR EXISTS (
          SELECT 1 FROM room_member_states frozen JOIN room_events saved ON saved.room_id=frozen.room_id
          WHERE frozen.room_id=r.id AND frozen.actor_id=caller.id
            AND frozen.participation_epoch_id=membership.membership_epoch_id
            AND frozen.left_at IS NOT NULL AND saved.resource_id=m.id AND saved.event_type='message.created'
            AND saved.room_seq<=frozen.left_room_seq
        ))
  );

-- name: ListMessagesForRoomAccount :many
WITH message_page AS (
  SELECT m.id
  FROM messages m
  JOIN rooms r ON r.id=m.room_id
  WHERE m.room_id=sqlc.arg(room_id)::text
    AND m.message_kind NOT IN ('agent_runtime','task_terminal_notice')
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
    AND EXISTS (
        SELECT 1 FROM actors caller
        JOIN active_room_members membership
          ON membership.actor_id=caller.id
         AND membership.room_id=collaboration_membership_room_id(r.id)
        WHERE caller.tenant_id=r.tenant_id AND caller.account_id=sqlc.arg(account_id)::text AND caller.kind='human'
          AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
          AND (room_actor_participating(r.id,caller.id) OR EXISTS (
            SELECT 1 FROM room_member_states frozen JOIN room_events saved ON saved.room_id=frozen.room_id
            WHERE frozen.room_id=r.id AND frozen.actor_id=caller.id
              AND frozen.participation_epoch_id=membership.membership_epoch_id
              AND frozen.left_at IS NOT NULL AND saved.resource_id=m.id AND saved.event_type='message.created'
              AND saved.room_seq<=frozen.left_room_seq
          ))
    )
    AND (sqlc.arg(cursor)::text = '' OR (m.created_at, m.id) < (
        SELECT created_at, id FROM messages WHERE id=sqlc.arg(cursor)::text AND room_id=sqlc.arg(room_id)::text
    ))
  ORDER BY m.created_at DESC, m.id DESC
  LIMIT sqlc.arg(page_limit)::int
)
SELECT m.id, m.tenant_id, m.room_id, m.room_seq, m.author_actor_id, m.body, m.segments,
       m.card_context_message_id, m.message_kind, m.delivery_mode, m.notice, m.card_title, m.card_kind,
       m.created_at,
       m.reply_to_message_id, m.mention_everyone, m.continues, m.runtime_directives, m.cancel_goal,
       (card.message_id IS NOT NULL)::boolean AS has_card,
       author.kind AS author_kind,author.display_name AS author_display_name,
       author.account_id AS author_account_id,author.handle AS author_handle,
       author.created_at AS author_created_at
FROM message_page page
JOIN messages m ON m.id=page.id
JOIN actors author ON author.id=m.author_actor_id AND author.tenant_id=m.tenant_id
LEFT JOIN message_cards card ON card.message_id=m.id
ORDER BY m.created_at, m.id;

-- name: LockRoomDocumentMessageReference :one
SELECT document.id
FROM documents document
JOIN document_context_bindings binding
  ON binding.tenant_id=document.tenant_id AND binding.document_id=document.id
 AND binding.binding_kind='room'
 AND binding.room_id=collaboration_membership_room_id(sqlc.arg(room_id)::text)
 AND binding.status='active'
JOIN rooms room ON room.id=binding.room_id AND room.tenant_id=binding.tenant_id
WHERE document.id=sqlc.arg(document_id)::text
  AND document.tenant_id=sqlc.arg(tenant_id)::text
  AND document.status='active'
  AND room.deletion_started_at IS NULL
FOR SHARE OF document,binding,room;

-- name: HumanRoomNameTaken :one
SELECT EXISTS(
  SELECT 1 FROM rooms room
  JOIN active_room_members member
    ON member.room_id=room.id AND member.actor_id=sqlc.arg(actor_id)::text
  WHERE room.tenant_id=sqlc.arg(tenant_id)::text AND room.deleted_at IS NULL
    AND lower(btrim(room.name))=sqlc.arg(normalized_name)::text
)::boolean;

-- name: GetActiveRoomDocumentBindingID :one
SELECT id FROM document_context_bindings
WHERE tenant_id=sqlc.arg(tenant_id)::text AND document_id=sqlc.arg(document_id)::text
  AND binding_kind='room' AND room_id=sqlc.arg(room_id)::text AND status='active';

-- name: ListRoutineMessageNames :many
-- Routine provenance is projected only into Human Message responses. A
-- one-shot follow-up the replying Agent scheduled for itself carries no label:
-- its created event names that Agent, it is not a template Routine, and its
-- row is cadence 'once' or already gone.
WITH output_runs AS (
    SELECT message.id AS message_id,message.local_run_id AS run_id
    FROM messages message
    WHERE message.room_id=sqlc.arg(room_id)::text AND message.id=ANY(sqlc.arg(message_ids)::text[])
      AND message.local_run_id IS NOT NULL
),
routine_sources AS (
    SELECT output.message_id,fired.resource_id AS routine_id,fired.room_seq AS fired_seq,
           fired.payload->>'routine_name' AS routine_name
    FROM output_runs output
    JOIN messages reply ON reply.id=output.message_id
    JOIN agent_local_run_inputs relation
      ON relation.run_id=output.run_id AND relation.relation='initial'
    JOIN agent_runtime_inputs input
      ON input.context_key=relation.context_key AND input.input_id=relation.input_id
    JOIN LATERAL (
      SELECT jsonb_array_elements_text(
        CASE WHEN input.source_kind='inbox'
          AND jsonb_typeof(input.payload->'invocationMessageIds')='array'
          THEN input.payload->'invocationMessageIds'
          ELSE '[]'::jsonb END) AS id
    ) source_ref ON true
    JOIN messages source ON source.id=source_ref.id
      AND source.room_id=sqlc.arg(room_id)::text AND source.message_kind='agent_runtime'
      AND source.mentioned_actor_ids<>'{}'
    JOIN room_events fired ON fired.tenant_id=source.tenant_id
      AND fired.room_id=source.room_id AND fired.room_seq=source.room_seq+1
      AND fired.event_type='routine.changed'
      AND fired.payload->>'change_kind'='fired'
    LEFT JOIN room_reminders routine ON routine.id=fired.resource_id
      AND routine.tenant_id=fired.tenant_id AND routine.room_id=fired.room_id
    WHERE NOT (
      routine.template_routine_key IS NULL
      AND (routine.id IS NULL OR routine.cadence_kind='once')
      AND EXISTS (
        SELECT 1 FROM room_events created
        WHERE created.room_id=fired.room_id AND created.room_seq<fired.room_seq
          AND created.tenant_id=fired.tenant_id AND created.resource_id=fired.resource_id
          AND created.event_type='routine.changed'
          AND created.payload->>'change_kind'='created'
          AND created.actor_id=reply.author_actor_id
      )
    )
)
SELECT message_id::text AS message_id,
       ((array_agg(routine_name ORDER BY fired_seq DESC)
         FILTER (WHERE routine_name IS NOT NULL))[1])::text AS routine_name
FROM routine_sources
GROUP BY message_id
HAVING count(DISTINCT routine_id)=1 AND count(routine_name)>0;

-- name: ListMessageReplyTelemetry :many
-- Human-only inference telemetry projected onto the single global final
-- non-continuing conversation reply of each Agent Run (across parent Room and
-- Threads), using only run-time snapshots from usage.updated and
-- agent_local_runs (never current agent_registrations).
WITH requested AS (
    SELECT message.id AS message_id,
           message.local_run_id AS run_id
    FROM messages message
    LEFT JOIN message_cards card
      ON card.message_id = message.id
    WHERE message.room_id = sqlc.arg(room_id)::text
      AND message.id = ANY(sqlc.arg(message_ids)::text[])
      AND message.message_kind = 'conversation'
      AND message.continues = false
      AND card.message_id IS NULL
      AND message.local_run_id IS NOT NULL
),
latest_reply_per_run AS (
    SELECT DISTINCT ON (candidate.local_run_id)
           candidate.local_run_id AS run_id,
           candidate.id AS final_message_id
    FROM messages candidate
    LEFT JOIN message_cards card
      ON card.message_id = candidate.id
    WHERE candidate.local_run_id IN (SELECT DISTINCT run_id FROM requested)
      AND candidate.message_kind = 'conversation'
      AND candidate.continues = false
      AND card.message_id IS NULL
    ORDER BY candidate.local_run_id,
             candidate.created_at DESC,
             candidate.room_seq DESC NULLS LAST,
             candidate.id DESC
)
SELECT req.message_id::text AS message_id,
       req.run_id::text AS run_id,
       run.status::text AS run_status,
       run.created_at AS run_created_at,
       run.started_at AS run_started_at,
       run.finished_at AS run_finished_at,
       run.usage AS run_usage,
       latest_usage.payload AS usage_event_payload
FROM requested req
JOIN latest_reply_per_run winner
  ON winner.run_id = req.run_id
 AND winner.final_message_id = req.message_id
JOIN agent_local_runs run
  ON run.run_id = req.run_id
LEFT JOIN LATERAL (
    SELECT event.payload
    FROM agent_runtime_status_events event
    WHERE event.local_run_id = req.run_id
      AND event.event_type = 'usage.updated'
    ORDER BY event.event_ordinal DESC
    LIMIT 1
) latest_usage ON true;

-- name: HasMessageByID :one
SELECT EXISTS(
    SELECT 1
    FROM messages
    WHERE id=sqlc.arg(id)::text
);

-- name: HasRoomConversationMessages :one
SELECT EXISTS(
    SELECT 1
    FROM messages
    WHERE tenant_id=sqlc.arg(tenant_id)::text
      AND room_id=sqlc.arg(room_id)::text
      AND message_kind='conversation'
);
