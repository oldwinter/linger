-- name: ResolveHumanDocumentAccessV2Strict :one
-- ResolveHumanDocumentAccessV2Strict computes a Human account's effective
-- access to one active Document with root-Room participation, non-deleting,
-- non-orphan, /btw owner isolation, active enterprise membership, and
-- withdrawn-queued-attachment room-binding exclusion enforced.
WITH target_doc AS MATERIALIZED (
    SELECT document.id, document.tenant_id, document.owner_actor_id, document.owner_actor_kind,
           document.created_at, document.updated_at, principal.id AS actor_id
    FROM documents document
    JOIN actors principal
      ON principal.account_id = sqlc.arg(account_id)::text
     AND principal.kind = 'human'
     AND principal.tenant_id = document.tenant_id
     AND NOT EXISTS (
         SELECT 1 FROM enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id AND em.actor_id = principal.id
           AND em.status IN ('suspended', 'offboarded')
     )
     AND NOT EXISTS (
         SELECT 1 FROM enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id AND principal.account_id IS NOT NULL
           AND em.account_id = principal.account_id
           AND em.status IN ('suspended', 'offboarded')
     )
    WHERE document.id = sqlc.arg(document_id)::text AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox' AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN agent_runtime_inputs rem
      ON rem.source_kind = 'inbox' AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id, b.tenant_id, b.room_id, b.document_id, b.role, b.access_epoch,
           b.updated_at AS binding_updated_at, m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN messages m
      ON m.id = wmi.message_id AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN rooms mr ON mr.id = m.room_id AND mr.tenant_id = m.tenant_id
    JOIN document_context_bindings b
      ON b.tenant_id = td.tenant_id AND b.document_id = td.id
     AND b.binding_kind = 'room' AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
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
    JOIN rooms sr ON sr.tenant_id = wcb.tenant_id AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN messages vm
      ON vm.tenant_id = wcb.tenant_id AND vm.room_id = sr.id AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated' AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN document_events rev
      ON rev.tenant_id = de.tenant_id AND rev.document_id = de.document_id AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated' AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN documents d ON d.id = wcb.document_id AND d.tenant_id = wcb.tenant_id
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated' AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR d.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL AND msg_bind.id IS NULL AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
), linked_captures AS MATERIALIZED (
    SELECT td.id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.transcript_document_id = td.id AND cap.tenant_id = td.tenant_id
    UNION
    SELECT td.id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.document_id = td.id AND cap.tenant_id = td.tenant_id
    UNION
    SELECT td.id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.source_audio_document_id = td.id AND cap.tenant_id = td.tenant_id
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
SELECT document.tenant_id,
       document.actor_id,
       true::boolean AS can_read,
       ((NOT target.read_only) AND granted.role_rank >= 2)::boolean AS can_write,
       ((NOT target.read_only) AND granted.role_rank >= 3)::boolean AS can_manage,
       true::boolean AS can_comment,
       CASE
           WHEN target.read_only THEN 'viewer'
           WHEN granted.role_rank = 4 THEN 'owner'
           WHEN granted.role_rank = 3 THEN 'manager'
           WHEN granted.role_rank = 2 THEN 'editor'
           ELSE 'viewer'
       END::text AS content_role,
       CASE WHEN document.owner_actor_id = document.actor_id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', document.actor_id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END::jsonb AS access_sources
FROM target_doc document
LEFT JOIN blocked_capture_docs bcd ON bcd.document_id = document.id
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id AND reg.tenant_id = document.tenant_id
              AND COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id) = document.actor_id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_direct_collaborators collab
            WHERE collab.document_id = document.id AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = document.actor_id AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
            JOIN rooms room
              ON room.id = binding.room_id AND room.tenant_id = binding.tenant_id
             AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.actor_id)
            JOIN rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = binding.tenant_id
             AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
             AND access_room.parent_room_id IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.actor_id)
            JOIN active_room_members member
              ON member.room_id = access_room.id AND member.tenant_id = binding.tenant_id
             AND member.actor_id = document.actor_id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind = 'room'
              AND srb.binding_id IS NULL
              AND room_actor_participating(access_room.id, document.actor_id)
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN work_items item ON item.id = binding.work_item_id AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = document.actor_id
                  OR EXISTS (SELECT 1 FROM work_item_assignments a WHERE a.work_item_id = item.id AND a.tenant_id = item.tenant_id AND a.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM work_item_description_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM work_item_comment_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM work_item_access_grants g WHERE g.work_item_id = item.id AND g.tenant_id = item.tenant_id AND g.actor_id = document.actor_id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN personal_wikis wiki
              ON wiki.id = binding.wiki_id AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL AND wiki.owner_actor_id = document.actor_id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM document_context_bindings page
        WHERE page.document_id = document.id AND page.tenant_id = document.tenant_id AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE granted.role_rank > 0
  AND bcd.document_id IS NULL;

-- name: GetEffectiveDocumentForHuman :one
-- GetEffectiveDocumentForHuman loads one active Document and its recomputed
-- effective capabilities for an active Human account while enforcing root-Room
-- participation, non-deleting, non-orphan, /btw isolation, active enterprise
-- membership, and withdrawn-queued-attachment room-binding exclusion.
WITH target_doc AS MATERIALIZED (
    SELECT document.id, document.tenant_id, document.title, document.format,
           document.native_representation_format, document.status,
           document.created_at, document.updated_at,
           document.owner_actor_id, document.owner_actor_kind, document.creator_actor_id,
           document.current_version_id, principal.id AS actor_id
    FROM documents document
    JOIN actors principal
      ON principal.account_id = sqlc.arg(account_id)::text
     AND principal.kind = 'human'
     AND principal.tenant_id = document.tenant_id
     AND NOT EXISTS (
         SELECT 1 FROM enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id AND em.actor_id = principal.id
           AND em.status IN ('suspended', 'offboarded')
     )
     AND NOT EXISTS (
         SELECT 1 FROM enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id AND principal.account_id IS NOT NULL
           AND em.account_id = principal.account_id
           AND em.status IN ('suspended', 'offboarded')
     )
    WHERE document.id = sqlc.arg(document_id)::text AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox' AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN agent_runtime_inputs rem
      ON rem.source_kind = 'inbox' AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id, b.tenant_id, b.room_id, b.document_id, b.role, b.access_epoch,
           b.updated_at AS binding_updated_at, m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN messages m
      ON m.id = wmi.message_id AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN rooms mr ON mr.id = m.room_id AND mr.tenant_id = m.tenant_id
    JOIN document_context_bindings b
      ON b.tenant_id = td.tenant_id AND b.document_id = td.id
     AND b.binding_kind = 'room' AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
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
    JOIN rooms sr ON sr.tenant_id = wcb.tenant_id AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN messages vm
      ON vm.tenant_id = wcb.tenant_id AND vm.room_id = sr.id AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated' AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN document_events rev
      ON rev.tenant_id = de.tenant_id AND rev.document_id = de.document_id AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated' AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN documents d ON d.id = wcb.document_id AND d.tenant_id = wcb.tenant_id
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated' AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR d.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL AND msg_bind.id IS NULL AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
), linked_captures AS MATERIALIZED (
    SELECT td.id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.transcript_document_id = td.id AND cap.tenant_id = td.tenant_id
    UNION
    SELECT td.id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.document_id = td.id AND cap.tenant_id = td.tenant_id
    UNION
    SELECT td.id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.source_audio_document_id = td.id AND cap.tenant_id = td.tenant_id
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
SELECT document.id, document.tenant_id, document.title, document.format,
       CASE WHEN document.format = 'blocknote'
            THEN coalesce(document.native_representation_format, 'markdown')
            ELSE document.format END::text AS representation_format,
       document.status, document.created_at,
       GREATEST(document.updated_at, COALESCE(body.updated_at, document.updated_at))::timestamptz AS effective_updated_at,
       owner.id AS owner_id, owner.kind AS owner_kind, owner.display_name AS owner_display_name,
       creator.id AS creator_id, creator.kind AS creator_kind, creator.display_name AS creator_display_name,
       version.id AS current_version_id, version.version_number AS current_version_number, version.sha256 AS current_version_sha256,
       ((NOT target.read_only) AND granted.role_rank >= 3)::boolean AS can_manage,
       ((NOT target.read_only) AND granted.role_rank >= 2)::boolean AS can_write,
       true::boolean AS can_comment,
       (body.document_id IS NOT NULL)::boolean AS draft_available,
       CASE
           WHEN target.read_only THEN 'viewer'
           WHEN granted.role_rank = 4 THEN 'owner'
           WHEN granted.role_rank = 3 THEN 'manager'
           WHEN granted.role_rank = 2 THEN 'editor'
           ELSE 'viewer'
       END::text AS content_role,
       CASE WHEN document.owner_actor_id = document.actor_id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', document.actor_id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END::jsonb AS access_sources,
       EXISTS(SELECT 1 FROM document_context_bindings WHERE document_id = document.id
              AND tenant_id = document.tenant_id AND binding_kind = 'wiki_page' AND status = 'active')::boolean AS is_active_wiki_page,
       target.read_only::boolean AS has_any_wiki_page_binding,
       (document.owner_actor_id = document.actor_id
        OR (document.owner_actor_kind = 'agent'
            AND EXISTS (SELECT 1 FROM agent_registrations reg
                        WHERE reg.actor_id = document.owner_actor_id AND reg.tenant_id = document.tenant_id
                          AND COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id) = document.actor_id)))::boolean AS is_effective_owner,
       EXISTS(SELECT 1
              FROM document_context_bindings binding
              JOIN personal_wikis wiki ON wiki.id = binding.wiki_id AND wiki.tenant_id = binding.tenant_id
              JOIN document_wiki_pages page ON page.document_id = binding.document_id AND page.tenant_id = binding.tenant_id AND page.wiki_id = wiki.id
              WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
                AND binding.binding_kind = 'wiki_page' AND binding.status = 'active'
                AND wiki.owner_actor_id = document.actor_id AND wiki.deleted_at IS NULL
                AND coalesce(wiki.current_revision_id, '') <> '')::boolean AS can_rollback_wiki_version,
       (
           COALESCE(version.size_bytes, octet_length(body.state)::bigint, 0)
           + COALESCE((SELECT SUM(a.size_bytes)::bigint FROM document_assets a
                       WHERE a.document_id = document.id AND a.tenant_id = document.tenant_id
                         AND a.status IN ('stored', 'available')), 0)
       )::bigint AS size_bytes,
       document.actor_id AS current_actor_id,
       clock_timestamp()::timestamptz AS read_at
FROM target_doc document
LEFT JOIN blocked_capture_docs bcd ON bcd.document_id = document.id
JOIN actors owner ON owner.id = document.owner_actor_id AND owner.tenant_id = document.tenant_id
JOIN actors creator ON creator.id = document.creator_actor_id AND creator.tenant_id = document.tenant_id
LEFT JOIN document_versions version ON version.id = document.current_version_id AND version.tenant_id = document.tenant_id
LEFT JOIN document_bodies body ON body.document_id = document.id
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id AND reg.tenant_id = document.tenant_id
              AND COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id) = document.actor_id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_direct_collaborators collab
            WHERE collab.document_id = document.id AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = document.actor_id AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
            JOIN rooms room
              ON room.id = binding.room_id AND room.tenant_id = binding.tenant_id
             AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.actor_id)
            JOIN rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = binding.tenant_id
             AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
             AND access_room.parent_room_id IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.actor_id)
            JOIN active_room_members member
              ON member.room_id = access_room.id AND member.tenant_id = binding.tenant_id
             AND member.actor_id = document.actor_id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind = 'room'
              AND srb.binding_id IS NULL
              AND room_actor_participating(access_room.id, document.actor_id)
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN work_items item ON item.id = binding.work_item_id AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = document.actor_id
                  OR EXISTS (SELECT 1 FROM work_item_assignments a WHERE a.work_item_id = item.id AND a.tenant_id = item.tenant_id AND a.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM work_item_description_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM work_item_comment_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM work_item_access_grants g WHERE g.work_item_id = item.id AND g.tenant_id = item.tenant_id AND g.actor_id = document.actor_id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN personal_wikis wiki
              ON wiki.id = binding.wiki_id AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL AND wiki.owner_actor_id = document.actor_id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM document_context_bindings page
        WHERE page.document_id = document.id AND page.tenant_id = document.tenant_id AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE granted.role_rank > 0
  AND bcd.document_id IS NULL;

-- name: GetEffectiveDocumentsForHuman :many
-- GetEffectiveDocumentsForHuman hydrates a page of active Documents in input
-- order using strict root-Room participation, non-deleting, non-orphan, /btw,
-- active enterprise membership, and withdrawn-queued-attachment exclusion.
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id AND em.actor_id = actor.id
            AND em.status IN ('suspended', 'offboarded')
      )
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id AND actor.account_id IS NOT NULL
            AND em.account_id = actor.account_id
            AND em.status IN ('suspended', 'offboarded')
      )
), owned_agents AS MATERIALIZED (
    SELECT reg.actor_id, reg.tenant_id
    FROM principal
    JOIN agent_registrations reg
      ON reg.tenant_id = principal.tenant_id
     AND COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id) = principal.id
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM principal)
      AND ari.source_kind = 'inbox' AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN agent_runtime_inputs rem
      ON rem.source_kind = 'inbox' AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id, b.tenant_id, b.room_id, b.document_id, b.role, b.access_epoch,
           b.updated_at AS binding_updated_at, m.id AS message_id,
           m.created_at AS message_created_at
    FROM principal p
    JOIN withdrawn_message_ids wmi ON true
    JOIN messages m ON m.id = wmi.message_id AND m.tenant_id = p.tenant_id
    JOIN rooms mr ON mr.id = m.room_id AND mr.tenant_id = m.tenant_id
    CROSS JOIN LATERAL (
        SELECT elem->>'document_id' AS document_id
        FROM jsonb_array_elements(m.attachments) elem
        WHERE m.attachments <> '[]'::jsonb AND COALESCE(elem->>'document_id', '') <> ''
        UNION
        SELECT seg->>'document_id' AS document_id
        FROM jsonb_array_elements(m.segments) seg
        WHERE COALESCE(seg->>'document_id', '') <> ''
    ) doc_ref
    JOIN document_context_bindings b
      ON b.tenant_id = p.tenant_id AND b.document_id = doc_ref.document_id
     AND b.document_id = ANY(sqlc.arg(document_ids)::text[])
     AND b.binding_kind = 'room' AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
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
    JOIN rooms sr ON sr.tenant_id = wcb.tenant_id AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN messages vm
      ON vm.tenant_id = wcb.tenant_id AND vm.room_id = sr.id AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated' AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN document_events rev
      ON rev.tenant_id = de.tenant_id AND rev.document_id = de.document_id AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated' AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN documents d ON d.id = wcb.document_id AND d.tenant_id = wcb.tenant_id
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated' AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR d.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL AND msg_bind.id IS NULL AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
), linked_captures AS MATERIALIZED (
    SELECT cap.transcript_document_id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, p.id AS actor_id
    FROM principal p
    JOIN public.capture_sessions cap
      ON cap.tenant_id = p.tenant_id AND cap.transcript_document_id = ANY(sqlc.arg(document_ids)::text[])
    UNION
    SELECT cap.document_id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, p.id AS actor_id
    FROM principal p
    JOIN public.capture_sessions cap
      ON cap.tenant_id = p.tenant_id AND cap.document_id = ANY(sqlc.arg(document_ids)::text[])
    UNION
    SELECT cap.source_audio_document_id AS document_id, cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, p.id AS actor_id
    FROM principal p
    JOIN public.capture_sessions cap
      ON cap.tenant_id = p.tenant_id AND cap.source_audio_document_id = ANY(sqlc.arg(document_ids)::text[])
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
SELECT document.id, document.tenant_id, document.title, document.format,
       CASE WHEN document.format = 'blocknote'
            THEN coalesce(document.native_representation_format, 'markdown')
            ELSE document.format END::text AS representation_format,
       document.status, document.created_at,
       GREATEST(document.updated_at, COALESCE(body.updated_at, document.updated_at))::timestamptz AS effective_updated_at,
       owner.id AS owner_id, owner.kind AS owner_kind, owner.display_name AS owner_display_name,
       creator.id AS creator_id, creator.kind AS creator_kind, creator.display_name AS creator_display_name,
       version.id AS current_version_id, version.version_number AS current_version_number, version.sha256 AS current_version_sha256,
       ((NOT target.read_only) AND granted.role_rank >= 3)::boolean AS can_manage,
       ((NOT target.read_only) AND granted.role_rank >= 2)::boolean AS can_write,
       true::boolean AS can_comment,
       (body.document_id IS NOT NULL)::boolean AS draft_available,
       CASE
           WHEN target.read_only THEN 'viewer'
           WHEN granted.role_rank = 4 THEN 'owner'
           WHEN granted.role_rank = 3 THEN 'manager'
           WHEN granted.role_rank = 2 THEN 'editor'
           ELSE 'viewer'
       END::text AS content_role,
       CASE WHEN document.owner_actor_id = principal.id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', principal.id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END::jsonb AS access_sources,
       EXISTS(SELECT 1 FROM document_context_bindings WHERE document_id = document.id
              AND tenant_id = document.tenant_id AND binding_kind = 'wiki_page' AND status = 'active')::boolean AS is_active_wiki_page,
       target.read_only::boolean AS has_any_wiki_page_binding,
       (document.owner_actor_id = principal.id
        OR (document.owner_actor_kind = 'agent'
            AND EXISTS (SELECT 1 FROM owned_agents oa
                        WHERE oa.actor_id = document.owner_actor_id AND oa.tenant_id = document.tenant_id)))::boolean AS is_effective_owner,
       EXISTS(SELECT 1
              FROM document_context_bindings binding
              JOIN personal_wikis wiki ON wiki.id = binding.wiki_id AND wiki.tenant_id = binding.tenant_id
              JOIN document_wiki_pages page ON page.document_id = binding.document_id AND page.tenant_id = binding.tenant_id AND page.wiki_id = wiki.id
              WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
                AND binding.binding_kind = 'wiki_page' AND binding.status = 'active'
                AND wiki.owner_actor_id = principal.id AND wiki.deleted_at IS NULL
                AND coalesce(wiki.current_revision_id, '') <> '')::boolean AS can_rollback_wiki_version,
       (
           COALESCE(version.size_bytes, octet_length(body.state)::bigint, 0)
           + COALESCE((SELECT SUM(a.size_bytes)::bigint FROM document_assets a
                       WHERE a.document_id = document.id AND a.tenant_id = document.tenant_id
                         AND a.status IN ('stored', 'available')), 0)
       )::bigint AS size_bytes,
       principal.id AS current_actor_id,
       clock_timestamp()::timestamptz AS read_at
FROM unnest(sqlc.arg(document_ids)::text[]) WITH ORDINALITY AS requested(id, ord)
JOIN documents document ON document.id = requested.id AND document.status = 'active'
LEFT JOIN blocked_capture_docs bcd ON bcd.document_id = document.id
JOIN principal ON principal.tenant_id = document.tenant_id
JOIN actors owner ON owner.id = document.owner_actor_id AND owner.tenant_id = document.tenant_id
JOIN actors creator ON creator.id = document.creator_actor_id AND creator.tenant_id = document.tenant_id
LEFT JOIN document_versions version ON version.id = document.current_version_id AND version.tenant_id = document.tenant_id
LEFT JOIN document_bodies body ON body.document_id = document.id
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = principal.id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM owned_agents oa WHERE oa.actor_id = document.owner_actor_id AND oa.tenant_id = document.tenant_id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_direct_collaborators collab
            WHERE collab.document_id = document.id AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = principal.id AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
            JOIN rooms room
              ON room.id = binding.room_id AND room.tenant_id = binding.tenant_id
             AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = principal.id)
            JOIN rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = binding.tenant_id
             AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
             AND access_room.parent_room_id IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = principal.id)
            JOIN active_room_members member
              ON member.room_id = access_room.id AND member.tenant_id = binding.tenant_id
             AND member.actor_id = principal.id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind = 'room'
              AND srb.binding_id IS NULL
              AND room_actor_participating(access_room.id, principal.id)
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN work_items item ON item.id = binding.work_item_id AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = principal.id
                  OR EXISTS (SELECT 1 FROM work_item_assignments a WHERE a.work_item_id = item.id AND a.tenant_id = item.tenant_id AND a.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_description_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_comment_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_access_grants g WHERE g.work_item_id = item.id AND g.tenant_id = item.tenant_id AND g.actor_id = principal.id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN personal_wikis wiki
              ON wiki.id = binding.wiki_id AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL AND wiki.owner_actor_id = principal.id
            WHERE binding.document_id = document.id AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active' AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM document_context_bindings page
        WHERE page.document_id = document.id AND page.tenant_id = document.tenant_id AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE granted.role_rank > 0
  AND bcd.document_id IS NULL
ORDER BY requested.ord;

-- name: ListDocumentSourcesForHuman :many
-- ListDocumentSourcesForHuman returns the authorized Room, Task, and Personal
-- Wiki provenance bindings visible to an active Human account.
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id AND em.actor_id = actor.id
            AND em.status IN ('suspended', 'offboarded')
      )
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id AND actor.account_id IS NOT NULL
            AND em.account_id = actor.account_id
            AND em.status IN ('suspended', 'offboarded')
      )
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM principal)
      AND ari.source_kind = 'inbox' AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN agent_runtime_inputs rem
      ON rem.source_kind = 'inbox' AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id, b.tenant_id, b.room_id, b.document_id, b.role, b.access_epoch,
           b.updated_at AS binding_updated_at, m.id AS message_id,
           m.created_at AS message_created_at
    FROM principal p
    JOIN withdrawn_message_ids wmi ON true
    JOIN messages m ON m.id = wmi.message_id AND m.tenant_id = p.tenant_id
    JOIN rooms mr ON mr.id = m.room_id AND mr.tenant_id = m.tenant_id
    CROSS JOIN LATERAL (
        SELECT elem->>'document_id' AS document_id
        FROM jsonb_array_elements(m.attachments) elem
        WHERE m.attachments <> '[]'::jsonb AND COALESCE(elem->>'document_id', '') <> ''
        UNION
        SELECT seg->>'document_id' AS document_id
        FROM jsonb_array_elements(m.segments) seg
        WHERE COALESCE(seg->>'document_id', '') <> ''
    ) doc_ref
    JOIN document_context_bindings b
      ON b.tenant_id = p.tenant_id AND b.document_id = doc_ref.document_id
     AND b.document_id = ANY(sqlc.arg(document_ids)::text[])
     AND b.binding_kind = 'room' AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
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
    JOIN rooms sr ON sr.tenant_id = wcb.tenant_id AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN messages vm
      ON vm.tenant_id = wcb.tenant_id AND vm.room_id = sr.id AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated' AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN document_events rev
      ON rev.tenant_id = de.tenant_id AND rev.document_id = de.document_id AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated' AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN documents d ON d.id = wcb.document_id AND d.tenant_id = wcb.tenant_id
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated' AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR d.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL AND msg_bind.id IS NULL AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
)
SELECT binding.document_id,
       binding.binding_kind,
       COALESCE(binding.room_id, binding.work_item_id, binding.wiki_id)::text AS context_id,
       COALESCE(room.name, item.title, 'Personal Wiki')::text AS label,
       COALESCE(wiki_page.page_key, '')::text AS page_key
FROM document_context_bindings binding
JOIN principal ON principal.tenant_id = binding.tenant_id
LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
LEFT JOIN rooms room ON room.id = binding.room_id AND room.tenant_id = binding.tenant_id
LEFT JOIN rooms access_room ON access_room.id = COALESCE(room.parent_room_id, room.id) AND access_room.tenant_id = binding.tenant_id
LEFT JOIN work_items item ON item.id = binding.work_item_id AND item.tenant_id = binding.tenant_id
LEFT JOIN personal_wikis wiki ON wiki.id = binding.wiki_id AND wiki.tenant_id = binding.tenant_id
LEFT JOIN document_wiki_pages wiki_page ON wiki_page.wiki_id = binding.wiki_id AND wiki_page.tenant_id = binding.tenant_id AND wiki_page.document_id = binding.document_id
WHERE binding.document_id = ANY(sqlc.arg(document_ids)::text[])
  AND binding.status = 'active'
  AND (
      (binding.binding_kind = 'room'
       AND srb.binding_id IS NULL
       AND room.id IS NOT NULL AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
       AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = principal.id)
       AND access_room.id IS NOT NULL AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
       AND access_room.parent_room_id IS NULL
       AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = principal.id)
       AND EXISTS (
           SELECT 1 FROM active_room_members member
           WHERE member.room_id = access_room.id AND member.tenant_id = binding.tenant_id AND member.actor_id = principal.id
       )
       AND room_actor_participating(access_room.id, principal.id))
      OR (binding.binding_kind = 'task'
       AND item.id IS NOT NULL
       AND (
           item.created_by_actor_id = principal.id
           OR EXISTS (SELECT 1 FROM work_item_assignments a WHERE a.work_item_id = item.id AND a.tenant_id = item.tenant_id AND a.actor_id = principal.id)
           OR EXISTS (SELECT 1 FROM work_item_description_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = principal.id)
           OR EXISTS (SELECT 1 FROM work_item_comment_references r WHERE r.work_item_id = item.id AND r.tenant_id = item.tenant_id AND r.actor_id = principal.id)
           OR EXISTS (SELECT 1 FROM work_item_access_grants g WHERE g.work_item_id = item.id AND g.tenant_id = item.tenant_id AND g.actor_id = principal.id)
       ))
      OR (binding.binding_kind IN ('wiki_source', 'wiki_page')
       AND wiki.deleted_at IS NULL AND wiki.owner_actor_id = principal.id)
  )
ORDER BY binding.document_id, binding.binding_kind, COALESCE(binding.room_id, binding.work_item_id, binding.wiki_id);

-- name: LockDocumentForHumanTrash :one
SELECT document.tenant_id, actor.id AS actor_id, document.status, document.owner_actor_id
FROM documents document
JOIN actors actor ON actor.tenant_id = document.tenant_id
 AND actor.account_id = sqlc.arg(account_id)::text AND actor.kind = 'human'
 AND NOT EXISTS (
     SELECT 1 FROM enterprise_memberships em
     WHERE em.tenant_id = actor.tenant_id AND em.status <> 'active'
       AND em.actor_id = actor.id
 )
 AND NOT EXISTS (
     SELECT 1 FROM enterprise_memberships em
     WHERE em.tenant_id = actor.tenant_id AND em.status <> 'active'
       AND actor.account_id IS NOT NULL AND em.account_id = actor.account_id
 )
WHERE document.id = sqlc.arg(document_id)::text
  AND (sqlc.arg(pinned_tenant_id)::text = '' OR document.tenant_id = sqlc.arg(pinned_tenant_id)::text)
  AND document.purged_at IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM document_context_bindings p
      WHERE p.document_id = document.id AND p.tenant_id = document.tenant_id AND p.binding_kind = 'wiki_page'
  )
FOR UPDATE OF document;

-- name: IsCaptureLinkedDocument :one
SELECT (
    EXISTS (
        SELECT 1 FROM public.capture_sessions cap
        WHERE cap.transcript_document_id = sqlc.arg(document_id)::text
          AND cap.tenant_id = sqlc.arg(tenant_id)::text
    )
    OR EXISTS (
        SELECT 1 FROM public.capture_sessions cap
        WHERE cap.document_id = sqlc.arg(document_id)::text
          AND cap.tenant_id = sqlc.arg(tenant_id)::text
    )
    OR EXISTS (
        SELECT 1 FROM public.capture_sessions cap
        WHERE cap.source_audio_document_id = sqlc.arg(document_id)::text
          AND cap.tenant_id = sqlc.arg(tenant_id)::text
    )
)::boolean AS is_capture_linked;

-- name: IsCaptureDocumentBlockedForHuman :one
-- IsCaptureDocumentBlockedForHuman returns true iff the Document (active or
-- trashed) is linked to at least one capture_sessions row that the Human does
-- not pass canonical capture isolation for. Non-capture Documents return false.
WITH target_doc AS MATERIALIZED (
    SELECT document.id, document.tenant_id, principal.id AS actor_id
    FROM public.documents document
    JOIN public.actors principal
      ON principal.account_id = sqlc.arg(account_id)::text
     AND principal.kind = 'human'
     AND principal.tenant_id = document.tenant_id
     AND NOT EXISTS (
         SELECT 1 FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id AND em.actor_id = principal.id
           AND em.status <> 'active'
     )
     AND NOT EXISTS (
         SELECT 1 FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id AND principal.account_id IS NOT NULL
           AND em.account_id = principal.account_id
           AND em.status <> 'active'
     )
    WHERE document.id = sqlc.arg(document_id)::text
      AND (sqlc.arg(pinned_tenant_id)::text = '' OR document.tenant_id = sqlc.arg(pinned_tenant_id)::text)
), linked_captures AS MATERIALIZED (
    SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.transcript_document_id = td.id AND cap.tenant_id = td.tenant_id
    UNION
    SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.document_id = td.id AND cap.tenant_id = td.tenant_id
    UNION
    SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
           cap.created_by_actor_id, cap.created_at, cap.hidden_at, td.actor_id
    FROM target_doc td
    JOIN public.capture_sessions cap
      ON cap.source_audio_document_id = td.id AND cap.tenant_id = td.tenant_id
), capture_rooms AS MATERIALIZED (
    SELECT lc.capture_id, lc.tenant_id, lc.room_id, lc.actor_id,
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
    SELECT cr.capture_id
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
)
SELECT (
    NOT EXISTS (SELECT 1 FROM target_doc)
    OR EXISTS (
        SELECT 1
        FROM linked_captures lc
        LEFT JOIN allowed_captures ac ON ac.capture_id = lc.capture_id
        WHERE ac.capture_id IS NULL
    )
)::boolean AS is_blocked;
