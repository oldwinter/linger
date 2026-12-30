-- name: LockParticipatingRoomForDocumentUpload :one
-- LockParticipatingRoomForDocumentUpload resolves and locks a live,
-- non-deleting Room (or depth-1 Thread under a live root Room) in which an
-- active (non-suspended, non-offboarded) Human actively participates for
-- Document upload.
SELECT room.tenant_id,
       actor.id AS actor_id,
       room.id AS room_id
FROM rooms room
JOIN actors actor
  ON actor.tenant_id = room.tenant_id
 AND actor.account_id = sqlc.arg(account_id)::text
 AND actor.kind = 'human'
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = actor.tenant_id
       AND (em.actor_id = actor.id OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = actor.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = actor.id
WHERE room.id = sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = actor.id)
  AND room_actor_participating(access_room.id, actor.id)
FOR KEY SHARE OF room, access_room, member;

-- name: GetParticipatingHumanActorForRoomDocumentBinding :one
-- GetParticipatingHumanActorForRoomDocumentBinding verifies an active
-- (non-suspended, non-offboarded) Human actively participates in a live,
-- non-deleting Room (or depth-1 Thread under a live root Room) before binding
-- a Document to that Room.
SELECT actor.id
FROM rooms room
JOIN actors actor
  ON actor.tenant_id = room.tenant_id
 AND actor.account_id = sqlc.arg(account_id)::text
 AND actor.kind = 'human'
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = actor.tenant_id
       AND (em.actor_id = actor.id OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = actor.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = actor.id
WHERE room.id = sqlc.arg(room_id)::text
  AND room.tenant_id = sqlc.arg(tenant_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = actor.id)
  AND room_actor_participating(access_room.id, actor.id);

-- name: LockParticipatingHumanActorForRoomBindings :one
-- LockParticipatingHumanActorForRoomBindings locks the actor, active root-Room
-- membership, target Room, and root access Room while ensuring room-binding
-- mutations only succeed for actively participating non-suspended Humans.
SELECT actor.id
FROM actors actor
JOIN rooms room
  ON room.id = sqlc.arg(room_id)::text
 AND room.tenant_id = actor.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = actor.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = actor.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = actor.id)
JOIN active_room_members member
  ON member.actor_id = actor.id
 AND member.tenant_id = actor.tenant_id
 AND member.room_id = access_room.id
WHERE actor.id = sqlc.arg(actor_id)::text
  AND actor.tenant_id = sqlc.arg(tenant_id)::text
  AND actor.account_id = sqlc.arg(account_id)::text
  AND actor.kind = 'human'
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = actor.tenant_id
        AND (em.actor_id = actor.id OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id))
        AND em.status IN ('suspended', 'offboarded')
  )
  AND room_actor_participating(access_room.id, actor.id)
FOR SHARE OF actor, member, room, access_room;

-- name: GetParticipatingRoomForDocumentCreate :one
-- GetParticipatingRoomForDocumentCreate resolves the Tenant and Human actor
-- for creating a native Document inside an actively participating live Room.
SELECT room.tenant_id,
       actor.id AS actor_id
FROM rooms room
JOIN actors actor
  ON actor.tenant_id = room.tenant_id
 AND actor.account_id = sqlc.arg(account_id)::text
 AND actor.kind = 'human'
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = actor.tenant_id
       AND (em.actor_id = actor.id OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = actor.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = actor.id
WHERE room.id = sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = actor.id)
  AND room_actor_participating(access_room.id, actor.id);

-- name: GetParticipatingRoomForDocumentList :one
-- GetParticipatingRoomForDocumentList verifies the signed-in Human actively
-- participates in a live, non-deleting Room (or depth-1 Thread) before listing
-- its bound Documents.
SELECT room.id
FROM rooms room
JOIN actors principal
  ON principal.account_id = sqlc.arg(account_id)::text
 AND principal.kind = 'human'
 AND principal.tenant_id = room.tenant_id
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = principal.tenant_id
       AND (em.actor_id = principal.id OR (principal.account_id IS NOT NULL AND em.account_id = principal.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = principal.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = principal.id
WHERE room.id = sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = principal.id)
  AND room_actor_participating(access_room.id, principal.id);

-- name: ListRoomDocumentIDsForHuman :many
-- ListRoomDocumentIDsForHuman lists active Documents bound to a live,
-- actively participating Room (or depth-1 Thread under a live root Room).
SELECT document.id,
       GREATEST(document.updated_at, COALESCE(body.updated_at, document.updated_at))::timestamptz AS sort_time
FROM rooms room
JOIN actors principal
  ON principal.account_id = sqlc.arg(account_id)::text
 AND principal.kind = 'human'
 AND principal.tenant_id = room.tenant_id
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = principal.tenant_id
       AND (em.actor_id = principal.id OR (principal.account_id IS NOT NULL AND em.account_id = principal.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = principal.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = principal.id
JOIN document_context_bindings binding
  ON binding.tenant_id = room.tenant_id
 AND binding.binding_kind = 'room'
 AND binding.room_id = room.id
 AND binding.status = 'active'
JOIN documents document
  ON document.id = binding.document_id
 AND document.tenant_id = binding.tenant_id
 AND document.status = 'active'
LEFT JOIN document_bodies body
  ON body.document_id = document.id
WHERE room.id = sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = principal.id)
  AND room_actor_participating(access_room.id, principal.id)
  AND (
      NOT sqlc.arg(has_cursor)::boolean
      OR (GREATEST(document.updated_at, COALESCE(body.updated_at, document.updated_at)), document.id)
         < (sqlc.arg(cursor_updated_at)::timestamptz, sqlc.arg(cursor_id)::text)
  )
ORDER BY GREATEST(document.updated_at, COALESCE(body.updated_at, document.updated_at)) DESC, document.id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: GetParticipatingHumanActorForMessageAttachment :one
-- GetParticipatingHumanActorForMessageAttachment verifies an active Human
-- participates in a live, non-deleting Room (or depth-1 Thread) before creating
-- a message attachment Document bound to that Room.
SELECT actor.id
FROM actors actor
JOIN rooms room
  ON room.id = sqlc.arg(room_id)::text
 AND room.tenant_id = actor.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = actor.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = actor.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.parent_room_id IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = actor.id)
JOIN active_room_members member
  ON member.actor_id = actor.id
 AND member.tenant_id = actor.tenant_id
 AND member.room_id = access_room.id
WHERE actor.id = sqlc.arg(actor_id)::text
  AND actor.tenant_id = sqlc.arg(tenant_id)::text
  AND actor.kind = 'human'
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = actor.tenant_id
        AND (em.actor_id = actor.id OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id))
        AND em.status IN ('suspended', 'offboarded')
  )
  AND room_actor_participating(access_room.id, actor.id);
