-- name: GetRoomAgentMessageAuthority :one
SELECT room.id AS room_id,room.tenant_id,
       actor.id AS agent_id,actor.kind AS agent_kind,actor.display_name AS agent_display_name,
       actor.account_id AS agent_account_id,actor.handle AS agent_handle,actor.created_at AS agent_created_at,
       COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)::text AS agent_sponsor_actor_id
FROM rooms room
JOIN rooms access_room
  ON access_room.id=COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id=room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN room_members membership
  ON membership.room_id=access_room.id
 AND membership.tenant_id=room.tenant_id
JOIN actors actor
  ON actor.id=membership.actor_id
 AND actor.tenant_id=membership.tenant_id
 AND actor.kind='agent'
JOIN agent_registrations registration
  ON registration.actor_id=actor.id
 AND registration.tenant_id=actor.tenant_id
 AND registration.status='active'
WHERE room.id=sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
  AND registration.agent_management_id=sqlc.arg(agent_management_id)::text
  AND room_actor_participating(access_room.id, actor.id)
  AND (
      room.side_chat_kind <> 'btw'
      OR (
          membership.room_id = room.id
          AND (registration.agent_type <> 'anotherme' OR room.owner_human_actor_id = registration.represented_human_actor_id)
      )
  )
  AND (
      access_room.side_chat_kind <> 'btw'
      OR registration.agent_type <> 'anotherme'
      OR access_room.owner_human_actor_id = registration.represented_human_actor_id
  )
  AND (
      registration.agent_type <> 'anotherme'
      OR (
          registration.represented_human_actor_id IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM active_room_members owner_member
              WHERE owner_member.room_id=access_room.id
                AND owner_member.tenant_id=room.tenant_id
                AND owner_member.actor_id=registration.represented_human_actor_id
          )
          AND room_actor_participating(access_room.id, registration.represented_human_actor_id)
      )
  )
  AND (
      registration.visibility_scope <> 'sponsor'
      OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) IS NULL
      OR room_actor_participating(
          access_room.id,
          COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
      )
  )
FOR KEY SHARE OF room,membership,actor,registration;

