-- name: CreateWorkItemRoomLink :one
INSERT INTO work_item_room_links(
    work_item_id, tenant_id, link_type, room_id, origin_message_id, linked_by_actor_id
)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING work_item_id, tenant_id, link_type, room_id, origin_message_id,
          linked_by_actor_id, created_at;

-- name: GetWorkItemRoomLink :one
SELECT work_item_id, tenant_id, link_type, room_id, origin_message_id,
       linked_by_actor_id, created_at
FROM work_item_room_links
WHERE work_item_id=$1 AND link_type=$2;

-- name: ListWorkItemRoomLinksByItems :many
SELECT work_item_id, tenant_id, link_type, room_id, origin_message_id,
       linked_by_actor_id, created_at
FROM work_item_room_links
WHERE work_item_id=ANY(sqlc.arg(work_item_ids)::text[])
ORDER BY work_item_id, link_type;

-- name: CreateWorkItemRoomActivity :one
INSERT INTO work_item_activities(
    id, work_item_id, tenant_id, kind, actor_id, room_id
)
VALUES ($1, $2, $3, 'work_room_created', $4, $5)
RETURNING id, work_item_id, tenant_id, kind, actor_id, from_state, to_state,
          target_actor_id, comment_id, room_id, details, occurred_at;

-- name: GetWorkItemForRouting :one
SELECT id, tenant_id, kind, title, archived_at
FROM work_items
WHERE id = sqlc.arg(work_item_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: GetParticipatingRoomForWorkItems :one
-- Resolves a live, non-deleting Room (or Thread whose root Room is live and
-- non-deleting) in which the signed-in Human actively participates.
SELECT r.id,
       r.tenant_id,
       r.direct_human_actor_id,
       r.direct_agent_actor_id,
       caller.id AS caller_actor_id
FROM rooms r
JOIN actors caller
  ON caller.tenant_id = r.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = caller.tenant_id
       AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(r.parent_room_id, r.id)
 AND access_room.tenant_id = r.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = r.tenant_id
 AND membership.actor_id = caller.id
WHERE r.id = sqlc.arg(room_id)::text
  AND r.deleted_at IS NULL
  AND r.deletion_started_at IS NULL
  AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
  AND room_actor_participating(access_room.id, caller.id);

-- name: GetParticipatingOriginRoomActorMember :one
-- Resolves a live, non-deleting origin Room (or depth-1 Thread whose root
-- Room is live and non-deleting) in which the actor actively participates.
-- Human callers must hold an active enterprise membership and own any /btw
-- private side-chat; Agent callers may participate in /btw side-chats where
-- they are an active member.
SELECT actor.id,
       actor.tenant_id,
       actor.kind,
       actor.display_name,
       actor.account_id,
       actor.handle,
       actor.created_at
FROM rooms room
JOIN actors actor
  ON actor.id = sqlc.arg(actor_id)::text
 AND actor.tenant_id = room.tenant_id
 AND (
     actor.kind <> 'human'
     OR NOT EXISTS (
         SELECT 1
         FROM enterprise_memberships em
         WHERE em.tenant_id = actor.tenant_id
           AND (em.actor_id = actor.id OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id))
           AND em.status IN ('suspended', 'offboarded')
     )
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (
     access_room.side_chat_kind <> 'btw'
     OR actor.kind = 'agent'
     OR access_room.owner_human_actor_id = actor.id
 )
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = room.tenant_id
 AND membership.actor_id = actor.id
WHERE room.id = sqlc.arg(room_id)::text
  AND room.tenant_id = sqlc.arg(tenant_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (
      room.side_chat_kind <> 'btw'
      OR actor.kind = 'agent'
      OR room.owner_human_actor_id = actor.id
  )
  AND room_actor_participating(access_room.id, actor.id)
FOR KEY SHARE OF membership;

-- name: CanAccountAccessWorkItemForRouting :one
SELECT EXISTS (
    SELECT 1
    FROM work_items item
    JOIN actors caller
      ON caller.tenant_id = item.tenant_id
     AND caller.account_id = sqlc.arg(account_id)::text
     AND caller.kind = 'human'
     AND NOT EXISTS (
         SELECT 1
         FROM enterprise_memberships em
         WHERE em.tenant_id = caller.tenant_id
           AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
           AND em.status IN ('suspended', 'offboarded')
     )
    WHERE item.id = sqlc.arg(work_item_id)::text
      AND item.tenant_id = sqlc.arg(tenant_id)::text
      AND (
        item.created_by_actor_id = caller.id
        OR EXISTS (
          SELECT 1
          FROM work_item_assignments assignment
          WHERE assignment.work_item_id = item.id
            AND assignment.tenant_id = item.tenant_id
            AND assignment.actor_id = caller.id
        )
        OR EXISTS (
          SELECT 1
          FROM agent_registrations registration
          WHERE registration.actor_id = item.created_by_actor_id
            AND registration.tenant_id = item.tenant_id
            AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
        )
        OR EXISTS (
          SELECT 1
          FROM work_item_assignments sponsored_assignment
          JOIN agent_registrations registration
            ON registration.actor_id = sponsored_assignment.actor_id
           AND registration.tenant_id = item.tenant_id
          WHERE sponsored_assignment.work_item_id = item.id
            AND sponsored_assignment.tenant_id = item.tenant_id
            AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
        )
        OR (
          item.kind <> 'task'
          AND NOT EXISTS (
            SELECT 1
            FROM work_item_room_links any_link
            WHERE any_link.work_item_id = item.id
              AND any_link.tenant_id = item.tenant_id
          )
        )
        OR EXISTS (
          SELECT 1
          FROM work_item_room_links link
          JOIN rooms room
            ON room.id = link.room_id
           AND room.tenant_id = link.tenant_id
           AND room.deleted_at IS NULL
           AND room.deletion_started_at IS NULL
           AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
          JOIN rooms access_room
            ON access_room.id = COALESCE(room.parent_room_id, room.id)
           AND access_room.tenant_id = link.tenant_id
           AND access_room.deleted_at IS NULL
           AND access_room.deletion_started_at IS NULL
           AND access_room.parent_room_id IS NULL
           AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = caller.id)
          JOIN active_room_members member
            ON member.room_id = access_room.id
           AND member.tenant_id = link.tenant_id
           AND member.actor_id = caller.id
          WHERE link.work_item_id = item.id
            AND link.tenant_id = item.tenant_id
            AND room_actor_participating(access_room.id, caller.id)
        )
      )
)::boolean;

-- name: ListActiveWorkItemBoundRooms :many
SELECT link.work_item_id,
       link.link_type,
       link.room_id,
       link.created_at,
       item.kind AS work_item_kind,
       coalesce(room.side_chat_of_room_id, '')::text AS side_chat_of_room_id,
       coalesce(room.side_chat_kind, '')::text AS side_chat_kind,
       room.archived_at
FROM work_item_room_links link
JOIN work_items item
  ON item.id = link.work_item_id
 AND item.tenant_id = link.tenant_id
JOIN rooms room
  ON room.id = link.room_id
 AND room.tenant_id = link.tenant_id
WHERE link.tenant_id = sqlc.arg(tenant_id)::text
  AND link.work_item_id = sqlc.arg(work_item_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
ORDER BY link.created_at ASC, link.room_id ASC;

-- name: ListActiveWorkItemBoundRoomsForAgent :many
SELECT link.work_item_id,
       link.link_type,
       link.room_id,
       link.created_at,
       item.kind AS work_item_kind,
       coalesce(room.side_chat_of_room_id, '')::text AS side_chat_of_room_id,
       coalesce(room.side_chat_kind, '')::text AS side_chat_kind,
       room.archived_at
FROM work_item_room_links link
JOIN work_items item
  ON item.id = link.work_item_id
 AND item.tenant_id = link.tenant_id
JOIN rooms room
  ON room.id = link.room_id
 AND room.tenant_id = link.tenant_id
JOIN active_room_members member
  ON member.room_id = room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = sqlc.arg(agent_actor_id)::text
WHERE link.tenant_id = sqlc.arg(tenant_id)::text
  AND link.work_item_id = sqlc.arg(work_item_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
ORDER BY link.created_at ASC, link.room_id ASC;
