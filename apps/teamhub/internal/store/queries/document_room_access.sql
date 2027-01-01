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
), room_bound_docs AS MATERIALIZED (
    SELECT DISTINCT binding.document_id, ar.tenant_id, ar.actor_id
    FROM authorized_room ar
    JOIN document_context_bindings binding
      ON binding.tenant_id = ar.tenant_id
     AND binding.binding_kind = 'room'
     AND binding.room_id = ar.room_id
     AND binding.status = 'active'
    LEFT JOIN suppressed_room_bindings srb
      ON srb.binding_id = binding.id
    WHERE srb.binding_id IS NULL
), linked_captures AS MATERIALIZED (
    SELECT rbd.document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, rbd.actor_id
    FROM room_bound_docs rbd
    JOIN public.capture_sessions cap
      ON cap.transcript_document_id = rbd.document_id AND cap.tenant_id = rbd.tenant_id
    UNION
    SELECT rbd.document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, rbd.actor_id
    FROM room_bound_docs rbd
    JOIN public.capture_sessions cap
      ON cap.document_id = rbd.document_id AND cap.tenant_id = rbd.tenant_id
    UNION
    SELECT rbd.document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, rbd.actor_id
    FROM room_bound_docs rbd
    JOIN public.capture_sessions cap
      ON cap.source_audio_document_id = rbd.document_id AND cap.tenant_id = rbd.tenant_id
), capture_rooms AS MATERIALIZED (
    SELECT lc.document_id, lc.capture_id, lc.tenant_id, lc.room_id, lc.actor_id,
           lc.created_at, access_room.id AS access_room_id,
           (
               lc.created_by_actor_id = lc.actor_id
               AND (
                   access_room.direct_human_actor_id = lc.actor_id
                   OR access_room.channel_human_actor_id = lc.actor_id
                   OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = lc.actor_id)
               )
           ) AS is_personal_creator,
           membership.membership_epoch_id, membership.joined_at,
           COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
           COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq,
           parent_floor.updated_at AS parent_floor_updated_at,
           room_floor.updated_at AS room_floor_updated_at
    FROM linked_captures lc
    JOIN public.rooms room
      ON room.id = lc.room_id AND room.tenant_id = lc.tenant_id
     AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
     AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = lc.actor_id)
    JOIN public.rooms access_room
      ON access_room.id = COALESCE(room.parent_room_id, room.id)
     AND access_room.tenant_id = room.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = lc.actor_id)
    LEFT JOIN public.room_members membership
      ON membership.tenant_id = lc.tenant_id AND membership.room_id = access_room.id AND membership.actor_id = lc.actor_id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id AND parent_floor.room_id = access_room.id
    LEFT JOIN public.room_membership_event_floors room_floor
      ON room_floor.membership_epoch_id = membership.membership_epoch_id AND room_floor.room_id = room.id
    WHERE lc.hidden_at IS NULL
), capture_departed_personal AS (
    SELECT DISTINCT cr.access_room_id
    FROM capture_rooms cr
    JOIN public.room_member_states dp
      ON dp.room_id = cr.access_room_id AND dp.actor_id = cr.actor_id AND dp.left_at IS NOT NULL
    WHERE cr.is_personal_creator
      AND (cr.membership_epoch_id IS NULL OR dp.participation_epoch_id IS NULL OR cr.membership_epoch_id = dp.participation_epoch_id)
), capture_departed_member AS (
    SELECT DISTINCT cr.access_room_id
    FROM capture_rooms cr
    JOIN public.room_member_states dep
      ON dep.room_id = cr.access_room_id AND dep.actor_id = cr.actor_id
     AND dep.participation_epoch_id = cr.membership_epoch_id AND dep.left_at IS NOT NULL
    WHERE cr.membership_epoch_id IS NOT NULL
), capture_rejoin_rooms AS (
    SELECT DISTINCT cr.access_room_id
    FROM capture_rooms cr
    JOIN public.room_member_states prior_dep
      ON prior_dep.room_id = cr.access_room_id AND prior_dep.actor_id = cr.actor_id
     AND prior_dep.left_at IS NOT NULL AND prior_dep.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id
    WHERE cr.membership_epoch_id IS NOT NULL AND (cr.parent_floor_seq > 0 OR cr.room_floor_seq > 0 OR cr.parent_floor_updated_at IS NOT NULL OR cr.room_floor_updated_at IS NOT NULL)
    UNION
    SELECT DISTINCT cr.access_room_id
    FROM capture_rooms cr
    JOIN public.room_events prior_rem
      ON prior_rem.room_id = cr.access_room_id AND prior_rem.tenant_id = cr.tenant_id
     AND prior_rem.event_type = 'room.member.removed' AND prior_rem.resource_id = cr.actor_id
     AND prior_rem.room_seq <= cr.parent_floor_seq
    WHERE cr.membership_epoch_id IS NOT NULL AND (cr.parent_floor_seq > 0 OR cr.room_floor_seq > 0 OR cr.parent_floor_updated_at IS NOT NULL OR cr.room_floor_updated_at IS NOT NULL)
    UNION
    SELECT DISTINCT cr.access_room_id
    FROM capture_rooms cr
    JOIN public.room_events prior_left
      ON prior_left.room_id = cr.access_room_id AND prior_left.tenant_id = cr.tenant_id
     AND prior_left.event_type = 'room.participation.changed' AND prior_left.resource_id = cr.actor_id
     AND prior_left.payload ->> 'status' = 'left' AND prior_left.room_seq <= cr.parent_floor_seq
    WHERE cr.membership_epoch_id IS NOT NULL AND (cr.parent_floor_seq > 0 OR cr.room_floor_seq > 0 OR cr.parent_floor_updated_at IS NOT NULL OR cr.room_floor_updated_at IS NOT NULL)
    UNION
    SELECT cr.access_room_id
    FROM (
        SELECT DISTINCT access_room_id, tenant_id, actor_id
        FROM capture_rooms
        WHERE membership_epoch_id IS NOT NULL AND (parent_floor_seq > 0 OR room_floor_seq > 0 OR parent_floor_updated_at IS NOT NULL OR room_floor_updated_at IS NOT NULL)
    ) cr
    JOIN public.room_events prior_add
      ON prior_add.room_id = cr.access_room_id AND prior_add.tenant_id = cr.tenant_id
     AND prior_add.event_type = 'room.member.added' AND prior_add.resource_id = cr.actor_id
    GROUP BY cr.access_room_id
    HAVING COUNT(*) > 1
), capture_rejoin_timestamps AS (
    SELECT cr.access_room_id,
           MAX(rejoin_ev.occurred_at) AS rejoin_event_at
    FROM (
        SELECT DISTINCT access_room_id, tenant_id, actor_id, parent_floor_seq
        FROM capture_rooms
        WHERE membership_epoch_id IS NOT NULL
          AND (parent_floor_seq > 0 OR room_floor_seq > 0 OR parent_floor_updated_at IS NOT NULL OR room_floor_updated_at IS NOT NULL)
    ) cr
    JOIN public.room_events rejoin_ev
      ON rejoin_ev.room_id = cr.access_room_id
     AND rejoin_ev.tenant_id = cr.tenant_id
     AND rejoin_ev.resource_id = cr.actor_id
     AND rejoin_ev.room_seq <= cr.parent_floor_seq
     AND (
         (rejoin_ev.event_type = 'room.participation.changed' AND rejoin_ev.payload ->> 'status' IN ('left', 'joined'))
         OR rejoin_ev.event_type = 'room.member.removed'
         OR rejoin_ev.event_type = 'room.member.added'
     )
    GROUP BY cr.access_room_id
), capture_starting_seq AS (
    SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
    FROM (
        SELECT DISTINCT capture_id, room_id, tenant_id
        FROM capture_rooms
        WHERE membership_epoch_id IS NOT NULL AND room_floor_seq > 0
    ) cr
    JOIN public.room_events cap_ev
      ON cap_ev.room_id = cr.room_id AND cap_ev.tenant_id = cr.tenant_id
     AND cap_ev.event_type = 'capture.session.changed' AND cap_ev.payload ->> 'status' = 'starting'
     AND cap_ev.resource_id = cr.capture_id
    GROUP BY cr.capture_id
), allowed_captures AS (
    SELECT cr.document_id, cr.capture_id
    FROM capture_rooms cr
    LEFT JOIN capture_departed_personal cdp ON cdp.access_room_id = cr.access_room_id
    LEFT JOIN capture_departed_member cdm ON cdm.access_room_id = cr.access_room_id
    LEFT JOIN capture_rejoin_rooms crr ON crr.access_room_id = cr.access_room_id
    LEFT JOIN capture_rejoin_timestamps crt ON crt.access_room_id = cr.access_room_id
    LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
    WHERE (cr.is_personal_creator AND cdp.access_room_id IS NULL)
       OR (
           cr.membership_epoch_id IS NOT NULL AND cdm.access_room_id IS NULL
           AND (
               (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0 AND cr.parent_floor_updated_at IS NULL AND cr.room_floor_updated_at IS NULL)
               OR (cr.parent_floor_updated_at IS NULL AND cr.room_floor_updated_at IS NULL AND crr.access_room_id IS NULL)
               OR (
                   CASE
                       WHEN cr.room_floor_seq > 0 THEN
                           CASE
                               WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                               ELSE cr.created_at >= GREATEST(
                                   cr.joined_at,
                                   COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                                   COALESCE(cr.room_floor_updated_at, cr.joined_at),
                                   COALESCE(crt.rejoin_event_at, cr.joined_at)
                               )
                           END
                       ELSE cr.created_at >= GREATEST(
                           cr.joined_at,
                           COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                           COALESCE(cr.room_floor_updated_at, cr.joined_at),
                           COALESCE(crt.rejoin_event_at, cr.joined_at)
                       )
                   END
               )
           )
       )
), blocked_capture_docs AS (
    SELECT DISTINCT lc.document_id
    FROM linked_captures lc
    LEFT JOIN allowed_captures ac ON ac.document_id = lc.document_id AND ac.capture_id = lc.capture_id
    WHERE ac.capture_id IS NULL
)
SELECT document.id,
       GREATEST(document.updated_at, COALESCE(body.updated_at, document.updated_at))::timestamptz AS sort_time
FROM room_bound_docs rbd
LEFT JOIN blocked_capture_docs bcd
  ON bcd.document_id = rbd.document_id
JOIN documents document
  ON document.id = rbd.document_id
 AND document.tenant_id = rbd.tenant_id
 AND document.status = 'active'
LEFT JOIN document_bodies body
  ON body.document_id = document.id
WHERE bcd.document_id IS NULL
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
