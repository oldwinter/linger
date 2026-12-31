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
-- actively participating Room (or depth-1 Thread under a live root Room),
-- excluding Room bindings backed solely by withdrawn queued Messages.
WITH authorized_room AS MATERIALIZED (
    SELECT room.id AS room_id,
           room.tenant_id,
           access_room.id AS access_room_id,
           principal.id AS actor_id
    FROM rooms room
    JOIN actors principal
      ON principal.account_id = sqlc.arg(account_id)::text
     AND principal.kind = 'human'
     AND principal.tenant_id = room.tenant_id
     AND NOT EXISTS (
         SELECT 1 FROM enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND em.actor_id = principal.id
           AND em.status IN ('suspended', 'offboarded')
     )
     AND NOT EXISTS (
         SELECT 1 FROM enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND principal.account_id IS NOT NULL
           AND em.account_id = principal.account_id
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
      AND room_actor_participating(access_room.id, principal.id)
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM authorized_room)
      AND ari.source_kind = 'inbox'
      AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN agent_runtime_inputs rem
      ON rem.source_kind = 'inbox'
     AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id,
           b.tenant_id,
           b.room_id,
           b.document_id,
           b.role,
           b.access_epoch,
           b.updated_at AS binding_updated_at,
           m.id AS message_id,
           m.created_at AS message_created_at
    FROM authorized_room ar
    JOIN withdrawn_message_ids wmi ON true
    JOIN messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = ar.tenant_id
    JOIN rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    CROSS JOIN LATERAL (
        SELECT elem->>'document_id' AS document_id
        FROM jsonb_array_elements(m.attachments) elem
        WHERE m.attachments <> '[]'::jsonb
          AND COALESCE(elem->>'document_id', '') <> ''
        UNION
        SELECT seg->>'document_id' AS document_id
        FROM jsonb_array_elements(m.segments) seg
        WHERE COALESCE(seg->>'document_id', '') <> ''
    ) doc_ref
    JOIN document_context_bindings b
      ON b.tenant_id = ar.tenant_id
     AND b.document_id = doc_ref.document_id
     AND b.binding_kind = 'room'
     AND b.room_id = ar.room_id
     AND b.status = 'active'
     AND ar.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
), withdrawn_upload_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN rooms upload_room
      ON upload_room.tenant_id = wcb.tenant_id
     AND (upload_room.id = wcb.room_id OR upload_room.parent_room_id = wcb.room_id)
    JOIN room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = upload_room.id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
), kept_withdrawn_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN rooms scope_room
      ON scope_room.tenant_id = wcb.tenant_id
     AND (scope_room.id = wcb.room_id OR scope_room.parent_room_id = wcb.room_id)
    JOIN messages vm
      ON vm.tenant_id = wcb.tenant_id
     AND vm.room_id = scope_room.id
     AND vm.id <> wcb.message_id
     AND (
         (vm.attachments <> '[]'::jsonb
          AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
         OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id))
     )
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated'
     AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN document_events rev
      ON rev.tenant_id = de.tenant_id
     AND rev.document_id = de.document_id
     AND rev.sequence > de.sequence
     AND (
         rev.event_type = 'document.trashed'
         OR (
             rev.event_type = 'document.binding_updated'
             AND rev.resource_kind = 'binding_context'
             AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')
         )
     )
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN documents d
      ON d.id = wcb.document_id
     AND d.tenant_id = wcb.tenant_id
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created'
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub
      ON wub.binding_id = wcb.binding_id
    LEFT JOIN document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id
     AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated'
     AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id
     AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR d.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL
      AND msg_bind.id IS NULL
      AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
)
SELECT document.id,
       GREATEST(document.updated_at, COALESCE(body.updated_at, document.updated_at))::timestamptz AS sort_time
FROM authorized_room ar
JOIN document_context_bindings binding
  ON binding.tenant_id = ar.tenant_id
 AND binding.binding_kind = 'room'
 AND binding.room_id = ar.room_id
 AND binding.status = 'active'
LEFT JOIN suppressed_room_bindings srb
  ON srb.binding_id = binding.id
JOIN documents document
  ON document.id = binding.document_id
 AND document.tenant_id = binding.tenant_id
 AND document.status = 'active'
LEFT JOIN document_bodies body
  ON body.document_id = document.id
WHERE srb.binding_id IS NULL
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
