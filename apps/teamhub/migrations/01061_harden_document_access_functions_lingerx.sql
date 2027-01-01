-- +goose Up
-- Harden harden public.resolve_human_document_access_v2,
-- public.resolve_human_documents_access_v2, and
-- public.resolve_agent_document_access_v2 to enforce:
-- 1. Active root-Room resolution (access_room = COALESCE(room.parent_room_id,
--    room.id) with access_room.parent_room_id IS NULL), non-deleted and
--    non-deleting rooms, /btw owner isolation, and active room_actor_participating
--    (including owning Human active membership and non-left status for AnotherMe
--    and personal agents).
-- 2. Active enterprise_memberships enforcement (excluding suspended, offboarded,
--    and non-active members by both actor_id and account_id, plus computer owner
--    for agents) while preserving non-enterprise workspaces unaffected.
-- 3. Withdrawn-queued-attachment room-binding suppression
--    (withdrawn_upload_bindings / suppressed_room_bindings / room_standalone: /
--    room_message_attachment: / room_removed: semantics).
-- 4. Full preservation of trailing capture-linked document isolation
--    (departed shared-room creators, rejoin starting-event floor, hidden_at IS
--    NULL, and all three capture_sessions partial index selections).

-- Support O(1) detection of canceled queued inbox notifications during
-- document access resolution without scanning unrelated runtime inputs.
CREATE INDEX IF NOT EXISTS agent_runtime_inputs_canceled_inbox_idx
    ON public.agent_runtime_inputs (source_message_id)
    WHERE source_kind = 'inbox'
      AND source_message_id IS NOT NULL
      AND selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb;

-- 1. Harden public.resolve_human_document_access_v2.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)
RETURNS TABLE(
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE sql STABLE
    AS $$
WITH target_doc AS MATERIALIZED (
    SELECT document.id,
           document.tenant_id,
           document.owner_actor_id,
           document.owner_actor_kind,
           document.created_at,
           document.updated_at,
           principal.id AS actor_id,
           principal.kind AS actor_kind,
           principal.display_name AS actor_display_name,
           principal.account_id AS actor_account_id
    FROM documents document
    JOIN public.actors principal
      ON principal.account_id = p_account_id
     AND principal.kind = 'human'
     AND principal.tenant_id = document.tenant_id
     AND NOT EXISTS (
         SELECT 1
         FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND em.actor_id = principal.id
           AND em.status <> 'active'
     )
     AND NOT EXISTS (
         SELECT 1
         FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND principal.account_id IS NOT NULL
           AND em.account_id = principal.account_id
           AND em.status <> 'active'
     )
    WHERE document.id = p_document_id
      AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM public.agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox'
      AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN public.agent_runtime_inputs rem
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
           td.owner_actor_kind,
           m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN public.messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN public.rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    JOIN public.document_context_bindings b
      ON b.tenant_id = td.tenant_id
     AND b.document_id = td.id
     AND b.binding_kind = 'room'
     AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
), withdrawn_upload_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms upload_room
      ON upload_room.tenant_id = wcb.tenant_id
     AND (upload_room.id = wcb.room_id OR upload_room.parent_room_id = wcb.room_id)
    JOIN public.room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = upload_room.id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
), kept_withdrawn_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms sr
      ON sr.tenant_id = wcb.tenant_id
     AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN public.messages vm
      ON vm.tenant_id = wcb.tenant_id
     AND vm.room_id = sr.id
     AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated'
     AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events rev
      ON rev.tenant_id = de.tenant_id
     AND rev.document_id = de.document_id
     AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated'
              AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created'
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN public.document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id
     AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated'
     AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id
     AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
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
SELECT document.tenant_id,
       document.actor_id,
       document.actor_kind,
       document.actor_display_name,
       true,
       NOT target.read_only AND effective.role IN ('owner', 'manager', 'editor'),
       NOT target.read_only AND effective.role IN ('owner', 'manager'),
       true,
       CASE WHEN target.read_only THEN 'viewer' ELSE effective.role END,
       CASE WHEN document.owner_actor_id = document.actor_id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', document.actor_id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END
FROM target_doc document
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM public.agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id
              AND reg.tenant_id = document.tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = document.actor_id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_direct_collaborators collab
            WHERE collab.document_id = document.id
              AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = document.actor_id
              AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_context_bindings binding
            LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
            JOIN public.rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = binding.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.actor_id)
            JOIN public.active_room_members member
              ON member.room_id = access_room.id
             AND member.tenant_id = binding.tenant_id
             AND member.actor_id = document.actor_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'room'
              AND srb.binding_id IS NULL
              AND public.room_actor_participating(access_room.id, document.actor_id)
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = document.actor_id
                  OR EXISTS (SELECT 1 FROM public.work_item_assignments assignment
                      WHERE assignment.work_item_id = item.id
                        AND assignment.tenant_id = item.tenant_id
                        AND assignment.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_description_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_comment_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_access_grants grant_row
                      WHERE grant_row.work_item_id = item.id
                        AND grant_row.tenant_id = item.tenant_id
                        AND grant_row.actor_id = document.actor_id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM public.document_context_bindings binding
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = document.actor_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT CASE granted.role_rank
        WHEN 4 THEN 'owner'
        WHEN 3 THEN 'manager'
        WHEN 2 THEN 'editor'
        WHEN 1 THEN 'viewer'
    END AS role
) effective
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM public.document_context_bindings page
        WHERE page.document_id = document.id
          AND page.tenant_id = document.tenant_id
          AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE granted.role_rank > 0
  AND NOT EXISTS (
      SELECT 1
      FROM (
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.transcript_document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.source_audio_document_id = document.id
            AND cap.tenant_id = document.tenant_id
      ) cap
      WHERE NOT (
          cap.hidden_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = document.tenant_id
                AND em.actor_id = document.actor_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = document.tenant_id
                AND document.actor_account_id IS NOT NULL
                AND em.account_id = document.actor_account_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND EXISTS (
              SELECT 1
              FROM public.rooms cap_room
              JOIN public.rooms cap_access_room
                ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
               AND cap_access_room.tenant_id = cap_room.tenant_id
               AND cap_access_room.parent_room_id IS NULL
               AND cap_access_room.deleted_at IS NULL
               AND cap_access_room.deletion_started_at IS NULL
               AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = document.actor_id)
              WHERE cap_room.id = cap.room_id
                AND cap_room.tenant_id = cap.tenant_id
                AND cap_room.deleted_at IS NULL
                AND cap_room.deletion_started_at IS NULL
                AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = document.actor_id)
                AND (
                    (
                        cap.created_by_actor_id = document.actor_id
                        AND (
                            cap_access_room.direct_human_actor_id = document.actor_id
                            OR cap_access_room.channel_human_actor_id = document.actor_id
                            OR (
                                cap_access_room.side_chat_kind = 'btw'
                                AND cap_access_room.owner_human_actor_id = document.actor_id
                            )
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM public.room_member_states departed_personal
                            WHERE departed_personal.room_id = cap_access_room.id
                              AND departed_personal.actor_id = document.actor_id
                              AND departed_personal.left_at IS NOT NULL
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM public.room_members active_personal
                                  WHERE active_personal.tenant_id = cap.tenant_id
                                    AND active_personal.room_id = cap_access_room.id
                                    AND active_personal.actor_id = document.actor_id
                                    AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                              )
                        )
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_members membership
                        LEFT JOIN public.room_membership_event_floors parent_floor
                          ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                         AND parent_floor.room_id = cap_access_room.id
                        LEFT JOIN public.room_membership_event_floors room_floor
                          ON room_floor.membership_epoch_id = membership.membership_epoch_id
                         AND room_floor.room_id = cap_room.id
                        WHERE membership.tenant_id = cap.tenant_id
                          AND membership.room_id = cap_access_room.id
                          AND membership.actor_id = document.actor_id
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.room_member_states departed
                              WHERE departed.room_id = membership.room_id
                                AND departed.actor_id = membership.actor_id
                                AND departed.participation_epoch_id = membership.membership_epoch_id
                                AND departed.left_at IS NOT NULL
                          )
                          AND (
                              (
                                  COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                  AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                              )
                              OR (
                                  NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_member_states prior_departure
                                      WHERE prior_departure.room_id = membership.room_id
                                        AND prior_departure.actor_id = membership.actor_id
                                        AND prior_departure.left_at IS NOT NULL
                                        AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_removed
                                      WHERE prior_removed.room_id = membership.room_id
                                        AND prior_removed.tenant_id = membership.tenant_id
                                        AND prior_removed.event_type = 'room.member.removed'
                                        AND prior_removed.resource_id = membership.actor_id
                                        AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_left
                                      WHERE prior_left.room_id = membership.room_id
                                        AND prior_left.tenant_id = membership.tenant_id
                                        AND prior_left.event_type = 'room.participation.changed'
                                        AND prior_left.resource_id = membership.actor_id
                                        AND prior_left.payload ->> 'status' = 'left'
                                        AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_added
                                      WHERE prior_added.room_id = membership.room_id
                                        AND prior_added.tenant_id = membership.tenant_id
                                        AND prior_added.event_type = 'room.member.added'
                                        AND prior_added.resource_id = membership.actor_id
                                      OFFSET 1
                                      LIMIT 1
                                  )
                              )
                              OR (
                                  CASE
                                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                          COALESCE(
                                              (
                                                  SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                  FROM public.room_events cap_ev
                                                  WHERE cap_ev.room_id = cap.room_id
                                                    AND cap_ev.tenant_id = cap.tenant_id
                                                    AND cap_ev.event_type = 'capture.session.changed'
                                                    AND cap_ev.payload ->> 'status' = 'starting'
                                                    AND cap_ev.resource_id = cap.id
                                                  ORDER BY cap_ev.room_seq ASC
                                                  LIMIT 1
                                              ),
                                              cap.created_at >= membership.joined_at
                                          )
                                      ELSE
                                          cap.created_at >= membership.joined_at
                                  END
                              )
                          )
                    )
                )
          )
      )
  )
$$;
-- +goose StatementEnd

-- 2. Harden public.resolve_human_documents_access_v2 with zero-SubPlan active
-- enterprise membership gating, root-Room participation, /btw isolation,
-- withdrawn-queued-attachment suppression, and 01060 capture isolation
-- across all three branches (NULL, <=200, >200).
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(
    p_account_id text,
    p_document_ids text[] DEFAULT NULL
)
RETURNS TABLE(
    document_id text,
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE plpgsql STABLE ROWS 500
    AS $$
DECLARE
    v_actor_id text;
    v_tenant_id text;
    v_actor_kind text;
    v_actor_display_name text;
    v_candidate_count integer;
    v_has_canceled_inbox boolean;
    v_has_captures boolean;
BEGIN
    IF p_account_id IS NULL OR p_account_id = '' THEN
        RETURN;
    END IF;

    IF p_document_ids IS NOT NULL THEN
        v_candidate_count := cardinality(p_document_ids);
        IF v_candidate_count = 0 THEN
            RETURN;
        END IF;
    END IF;

    SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name,
           (canceled_inbox.present IS NOT NULL),
           (tenant_captures_present.present IS NOT NULL)
    INTO v_actor_id, v_tenant_id, v_actor_kind, v_actor_display_name, v_has_canceled_inbox, v_has_captures
    FROM public.actors actor
    LEFT JOIN public.enterprise_memberships em_actor
      ON em_actor.tenant_id = actor.tenant_id
     AND em_actor.actor_id = actor.id
     AND em_actor.status <> 'active'
    LEFT JOIN public.enterprise_memberships em_acct
      ON em_acct.tenant_id = actor.tenant_id
     AND em_acct.account_id = actor.account_id
     AND em_acct.status <> 'active'
    LEFT JOIN (
        SELECT true AS present
        FROM public.agent_runtime_inputs ari
        WHERE ari.source_kind = 'inbox'
          AND ari.source_message_id IS NOT NULL
          AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
        LIMIT 1
    ) canceled_inbox ON true
    LEFT JOIN LATERAL (
        SELECT true AS present
        FROM public.capture_sessions cs
        WHERE cs.tenant_id = actor.tenant_id
        LIMIT 1
    ) tenant_captures_present ON true
    WHERE actor.account_id = p_account_id
      AND actor.kind = 'human'
      AND em_actor.id IS NULL
      AND em_acct.id IS NULL
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF p_document_ids IS NULL THEN
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM participating_rooms)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.id)
                       b.id AS binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.updated_at AS binding_updated_at,
                       d.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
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
                JOIN public.document_context_bindings b
                  ON b.tenant_id = v_tenant_id
                 AND b.document_id = doc_ref.document_id
                 AND b.binding_kind = 'room'
                 AND b.status = 'active'
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                JOIN participating_rooms pr
                  ON pr.room_id = b.room_id
                JOIN public.documents d
                  ON d.id = b.document_id
                 AND d.tenant_id = b.tenant_id
                ORDER BY b.id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = binding.id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                           OR NOT (
                               COALESCE(cms.had_prior_departure, false)
                               OR COALESCE(cre.had_prior_exit, false)
                               OR COALESCE(cre.had_multi_add, false)
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= cr.joined_at
                                       END
                                   ELSE cr.created_at >= cr.joined_at
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    ELSIF v_candidate_count <= 200 THEN
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH candidate_docs AS MATERIALIZED (
                SELECT d.id,
                       d.tenant_id,
                       d.owner_actor_id,
                       d.owner_actor_kind,
                       d.created_at,
                       d.updated_at
                FROM (
                    SELECT DISTINCT req_id
                    FROM unnest(p_document_ids) AS req(req_id)
                    WHERE req_id IS NOT NULL
                ) req
                JOIN public.documents d
                  ON d.id = req.req_id
                 AND d.tenant_id = v_tenant_id
                 AND d.status = 'active'
            ),
            candidate_room_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       d.owner_actor_kind,
                       binding.id AS binding_id,
                       binding.tenant_id,
                       binding.room_id,
                       binding.role,
                       binding.access_epoch,
                       binding.updated_at AS binding_updated_at
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.actor_id = v_actor_id
                 AND member.tenant_id = binding.tenant_id
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE d.owner_actor_id <> v_actor_id
                  AND rms.room_id IS NULL
            ),
            candidate_task_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       binding.work_item_id,
                       binding.tenant_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'
                WHERE d.owner_actor_id <> v_actor_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                WHERE d.owner_actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                JOIN public.agent_registrations reg
                  ON reg.actor_id = d.owner_actor_id
                 AND reg.tenant_id = d.tenant_id
                WHERE d.owner_actor_id <> v_actor_id
                  AND d.owner_actor_kind = 'agent'
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_direct_collaborators collab
                  ON collab.document_id = d.id
                 AND collab.target_actor_id = v_actor_id
                 AND collab.tenant_id = d.tenant_id
                 AND collab.status = 'active'
                WHERE d.owner_actor_id <> v_actor_id

                UNION ALL

                SELECT crb.document_id,
                       CASE crb.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_room_bindings crb

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                WHERE item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_assignments assignment
                  ON assignment.work_item_id = item.id
                 AND assignment.tenant_id = item.tenant_id
                 AND assignment.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_description_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_comment_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_access_grants grant_row
                  ON grant_row.work_item_id = item.id
                 AND grant_row.tenant_id = item.tenant_id
                 AND grant_row.actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND wiki.owner_actor_id = v_actor_id
                WHERE d.owner_actor_id <> v_actor_id
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
                  AND page.document_id = ANY(p_document_ids)
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN candidate_docs d
              ON d.id = g.document_id
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH candidate_docs AS MATERIALIZED (
                SELECT d.id,
                       d.tenant_id,
                       d.owner_actor_id,
                       d.owner_actor_kind,
                       d.created_at,
                       d.updated_at
                FROM (
                    SELECT DISTINCT req_id
                    FROM unnest(p_document_ids) AS req(req_id)
                    WHERE req_id IS NOT NULL
                ) req
                JOIN public.documents d
                  ON d.id = req.req_id
                 AND d.tenant_id = v_tenant_id
                 AND d.status = 'active'
            ),
            candidate_room_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       d.owner_actor_kind,
                       binding.id AS binding_id,
                       binding.tenant_id,
                       binding.room_id,
                       binding.role,
                       binding.access_epoch,
                       binding.updated_at AS binding_updated_at
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.actor_id = v_actor_id
                 AND member.tenant_id = binding.tenant_id
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE d.owner_actor_id <> v_actor_id
                  AND rms.room_id IS NULL
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM candidate_room_bindings)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.binding_id)
                       b.binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.binding_updated_at,
                       b.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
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
                JOIN candidate_room_bindings b
                  ON b.document_id = doc_ref.document_id
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                ORDER BY b.binding_id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            candidate_task_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       binding.work_item_id,
                       binding.tenant_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'
                WHERE d.owner_actor_id <> v_actor_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                WHERE d.owner_actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                JOIN public.agent_registrations reg
                  ON reg.actor_id = d.owner_actor_id
                 AND reg.tenant_id = d.tenant_id
                WHERE d.owner_actor_id <> v_actor_id
                  AND d.owner_actor_kind = 'agent'
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_direct_collaborators collab
                  ON collab.document_id = d.id
                 AND collab.target_actor_id = v_actor_id
                 AND collab.tenant_id = d.tenant_id
                 AND collab.status = 'active'
                WHERE d.owner_actor_id <> v_actor_id

                UNION ALL

                SELECT crb.document_id,
                       CASE crb.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_room_bindings crb
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = crb.binding_id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                WHERE item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_assignments assignment
                  ON assignment.work_item_id = item.id
                 AND assignment.tenant_id = item.tenant_id
                 AND assignment.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_description_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_comment_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_access_grants grant_row
                  ON grant_row.work_item_id = item.id
                 AND grant_row.tenant_id = item.tenant_id
                 AND grant_row.actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND wiki.owner_actor_id = v_actor_id
                WHERE d.owner_actor_id <> v_actor_id
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
                  AND (
                      cap.transcript_document_id = ANY(p_document_ids)
                      OR cap.document_id = ANY(p_document_ids)
                      OR cap.source_audio_document_id = ANY(p_document_ids)
                  )
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                           OR NOT (
                               COALESCE(cms.had_prior_departure, false)
                               OR COALESCE(cre.had_prior_exit, false)
                               OR COALESCE(cre.had_multi_add, false)
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= cr.joined_at
                                       END
                                   ELSE cr.created_at >= cr.joined_at
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
                  AND page.document_id = ANY(p_document_ids)
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN candidate_docs d
              ON d.id = g.document_id
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    ELSE
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH requested_ids AS (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ),
            owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                JOIN requested_ids req ON req.req_id = rg.document_id
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH requested_ids AS (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ),
            owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM participating_rooms)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.id)
                       b.id AS binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.updated_at AS binding_updated_at,
                       d.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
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
                JOIN public.document_context_bindings b
                  ON b.tenant_id = v_tenant_id
                 AND b.document_id = doc_ref.document_id
                 AND b.binding_kind = 'room'
                 AND b.status = 'active'
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                JOIN participating_rooms pr
                  ON pr.room_id = b.room_id
                JOIN public.documents d
                  ON d.id = b.document_id
                 AND d.tenant_id = b.tenant_id
                ORDER BY b.id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = binding.id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                JOIN requested_ids req ON req.req_id = rg.document_id
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                           OR NOT (
                               COALESCE(cms.had_prior_departure, false)
                               OR COALESCE(cre.had_prior_exit, false)
                               OR COALESCE(cre.had_multi_add, false)
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= cr.joined_at
                                       END
                                   ELSE cr.created_at >= cr.joined_at
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    END IF;
END;
$$;
-- +goose StatementEnd

-- 3. Harden public.resolve_agent_document_access_v2 with active
-- enterprise_memberships, root-Room resolution, non-deleted/non-deleting room
-- guards, /btw ownership, active room_actor_participating (including AnotherMe
-- owning Human active membership and non-left status), withdrawn-queued-
-- attachment suppression, and capture-linked document isolation.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(
    p_agent_management_id text,
    p_document_id text
) RETURNS TABLE(
    tenant_id text,
    actor_id text,
    content_role text,
    can_read boolean,
    can_write boolean,
    can_comment boolean
)
    LANGUAGE sql STABLE
    AS $$
WITH principal AS MATERIALIZED (
    SELECT registration.tenant_id,
           registration.actor_id,
           registration.agent_type,
           registration.visibility_scope,
           registration.represented_human_actor_id,
           COALESCE(
               registration.user_artifact_owner_actor_id,
               registration.represented_human_actor_id,
               registration.created_by_actor_id
           ) AS owner_human_id
    FROM public.agent_registrations registration
    WHERE registration.agent_management_id = p_agent_management_id
      AND registration.status = 'active'
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = registration.tenant_id
            AND em.actor_id IN (
                registration.created_by_actor_id,
                registration.represented_human_actor_id,
                registration.user_artifact_owner_actor_id
            )
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.actors owner_actor
          JOIN public.enterprise_memberships em
            ON em.tenant_id = owner_actor.tenant_id
           AND em.account_id = owner_actor.account_id
          WHERE owner_actor.tenant_id = registration.tenant_id
            AND owner_actor.id IN (
                registration.created_by_actor_id,
                registration.represented_human_actor_id,
                registration.user_artifact_owner_actor_id
            )
            AND owner_actor.account_id IS NOT NULL
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.local_computers lc
          JOIN public.enterprise_memberships em
            ON em.tenant_id = lc.owner_tenant_id
           AND em.actor_id = lc.owner_actor_id
          WHERE lc.computer_id = registration.computer_id
            AND lc.owner_tenant_id = registration.tenant_id
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.local_computers lc
          JOIN public.actors comp_owner
            ON comp_owner.tenant_id = lc.owner_tenant_id
           AND comp_owner.id = lc.owner_actor_id
          JOIN public.enterprise_memberships em
            ON em.tenant_id = comp_owner.tenant_id
           AND em.account_id = comp_owner.account_id
          WHERE lc.computer_id = registration.computer_id
            AND lc.owner_tenant_id = registration.tenant_id
            AND comp_owner.account_id IS NOT NULL
            AND em.status <> 'active'
      )
), target_doc AS MATERIALIZED (
    SELECT document.id,
           document.tenant_id,
           document.owner_actor_id,
           document.owner_actor_kind,
           principal.actor_id,
           principal.agent_type,
           principal.visibility_scope,
           principal.represented_human_actor_id,
           principal.owner_human_id
    FROM public.documents document
    JOIN principal
      ON principal.tenant_id = document.tenant_id
    WHERE document.id = p_document_id
      AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM public.agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox'
      AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN public.agent_runtime_inputs rem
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
           td.owner_actor_kind,
           m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN public.messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN public.rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    JOIN public.document_context_bindings b
      ON b.tenant_id = td.tenant_id
     AND b.document_id = td.id
     AND b.binding_kind = 'room'
     AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
), withdrawn_upload_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms upload_room
      ON upload_room.tenant_id = wcb.tenant_id
     AND (upload_room.id = wcb.room_id OR upload_room.parent_room_id = wcb.room_id)
    JOIN public.room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = upload_room.id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
), kept_withdrawn_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms sr
      ON sr.tenant_id = wcb.tenant_id
     AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN public.messages vm
      ON vm.tenant_id = wcb.tenant_id
     AND vm.room_id = sr.id
     AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated'
     AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events rev
      ON rev.tenant_id = de.tenant_id
     AND rev.document_id = de.document_id
     AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated'
              AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created'
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN public.document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id
     AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated'
     AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id
     AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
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
), evaluated AS (
    SELECT document.tenant_id,
           document.actor_id,
           granted.role_rank,
           wiki_state.is_wiki_page,
           wiki_state.is_staging_generator
    FROM target_doc document
    CROSS JOIN LATERAL (
        SELECT GREATEST(
            CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
            CASE WHEN document.owner_human_id IS NOT NULL AND (
                document.owner_actor_id = document.owner_human_id
                OR (
                    document.owner_actor_kind = 'agent'
                    AND EXISTS (
                        SELECT 1 FROM public.agent_registrations owner_reg
                        WHERE owner_reg.actor_id = document.owner_actor_id
                          AND owner_reg.tenant_id = document.tenant_id
                          AND COALESCE(
                              owner_reg.user_artifact_owner_actor_id,
                              owner_reg.represented_human_actor_id,
                              owner_reg.created_by_actor_id
                          ) = document.owner_human_id
                    )
                )
            ) THEN 4 ELSE 0 END,
            COALESCE((
                SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_direct_collaborators collab
                WHERE collab.document_id = document.id
                  AND collab.tenant_id = document.tenant_id
                  AND collab.status = 'active'
                  AND (
                      collab.target_actor_id = document.actor_id
                      OR (document.owner_human_id IS NOT NULL AND collab.target_actor_id = document.owner_human_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_context_bindings binding
                LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.tenant_id = binding.tenant_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'room'
                  AND srb.binding_id IS NULL
                  AND public.room_actor_participating(access_room.id, document.actor_id)
                  AND (
                      (
                          member.actor_id = document.actor_id
                          AND (
                              room.side_chat_kind <> 'btw'
                              OR (
                                  member.room_id = room.id
                                  AND (document.agent_type <> 'anotherme' OR room.owner_human_actor_id = document.represented_human_actor_id)
                              )
                          )
                          AND (
                              access_room.side_chat_kind <> 'btw'
                              OR document.agent_type <> 'anotherme'
                              OR access_room.owner_human_actor_id = document.represented_human_actor_id
                          )
                          AND (
                              document.agent_type <> 'anotherme'
                              OR (
                                  EXISTS (
                                      SELECT 1
                                      FROM public.active_room_members owner_member
                                      WHERE owner_member.room_id = access_room.id
                                        AND owner_member.tenant_id = binding.tenant_id
                                        AND owner_member.actor_id = document.represented_human_actor_id
                                  )
                                  AND public.room_actor_participating(access_room.id, document.represented_human_actor_id)
                              )
                          )
                          AND (
                              document.visibility_scope <> 'sponsor'
                              OR document.owner_human_id IS NULL
                              OR public.room_actor_participating(access_room.id, document.owner_human_id)
                          )
                      )
                      OR (
                          document.owner_human_id IS NOT NULL
                          AND member.actor_id = document.owner_human_id
                          AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.owner_human_id)
                          AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.owner_human_id)
                          AND public.room_actor_participating(access_room.id, document.owner_human_id)
                      )
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND (
                      item.created_by_actor_id = document.actor_id
                      OR (document.owner_human_id IS NOT NULL AND item.created_by_actor_id = document.owner_human_id)
                      OR EXISTS (SELECT 1 FROM public.work_item_assignments assignment
                          WHERE assignment.work_item_id = item.id
                            AND assignment.tenant_id = item.tenant_id
                            AND (assignment.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND assignment.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_description_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND reference.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_comment_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND reference.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_access_grants grant_row
                          WHERE grant_row.work_item_id = item.id
                            AND grant_row.tenant_id = item.tenant_id
                            AND (grant_row.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND grant_row.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.task_execution_participants participant
                          WHERE participant.task_id = item.id
                            AND participant.tenant_id = item.tenant_id
                            AND participant.generation = item.task_execution_generation
                            AND participant.actor_id = document.actor_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
                FROM public.document_context_bindings binding
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND document.owner_human_id IS NOT NULL
                 AND wiki.owner_actor_id = document.owner_human_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            ), 0)
        ) AS role_rank
    ) granted
    CROSS JOIN LATERAL (
        SELECT EXISTS (
            SELECT 1 FROM public.document_context_bindings page
            WHERE page.document_id = document.id
              AND page.tenant_id = document.tenant_id
              AND page.binding_kind = 'wiki_page'
        ) AS is_wiki_page,
        EXISTS (
            SELECT 1 FROM public.document_context_bindings binding
            JOIN public.document_wiki_refreshes refresh
              ON refresh.wiki_id = binding.wiki_id
             AND refresh.tenant_id = binding.tenant_id
             AND refresh.generator_agent_actor_id = document.actor_id
             AND refresh.status = 'staging'
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'wiki_page'
              AND binding.role <> 'viewer'
        ) AS is_staging_generator
    ) wiki_state
    WHERE (granted.role_rank > 0 OR wiki_state.is_staging_generator)
      AND NOT EXISTS (
          SELECT 1
          FROM (
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.transcript_document_id = document.id
                AND cap.tenant_id = document.tenant_id
              UNION
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.document_id = document.id
                AND cap.tenant_id = document.tenant_id
              UNION
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.source_audio_document_id = document.id
                AND cap.tenant_id = document.tenant_id
          ) cap
          WHERE NOT (
              cap.hidden_at IS NULL
              AND EXISTS (
                  SELECT 1
                  FROM public.rooms cap_room
                  JOIN public.rooms cap_access_room
                    ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
                   AND cap_access_room.tenant_id = cap_room.tenant_id
                   AND cap_access_room.parent_room_id IS NULL
                   AND cap_access_room.deleted_at IS NULL
                   AND cap_access_room.deletion_started_at IS NULL
                  WHERE cap_room.id = cap.room_id
                    AND cap_room.tenant_id = cap.tenant_id
                    AND cap_room.deleted_at IS NULL
                    AND cap_room.deletion_started_at IS NULL
                    AND (
                        (
                            document.agent_type <> 'anotherme'
                            AND EXISTS (
                                SELECT 1
                                FROM public.active_room_members agent_mem
                                WHERE agent_mem.tenant_id = cap.tenant_id
                                  AND agent_mem.room_id = cap_access_room.id
                                  AND agent_mem.actor_id = document.actor_id
                            )
                            AND public.room_actor_participating(cap_access_room.id, document.actor_id)
                            AND (
                                cap_room.side_chat_kind <> 'btw'
                                OR cap_access_room.id = cap_room.id
                            )
                            AND (
                                document.visibility_scope <> 'sponsor'
                                OR document.owner_human_id IS NULL
                                OR public.room_actor_participating(cap_access_room.id, document.owner_human_id)
                            )
                        )
                        OR (
                            document.owner_human_id IS NOT NULL
                            AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = document.owner_human_id)
                            AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = document.owner_human_id)
                            AND (
                                (
                                    cap.created_by_actor_id = document.owner_human_id
                                    AND (
                                        cap_access_room.direct_human_actor_id = document.owner_human_id
                                        OR cap_access_room.channel_human_actor_id = document.owner_human_id
                                        OR (
                                            cap_access_room.side_chat_kind = 'btw'
                                            AND cap_access_room.owner_human_actor_id = document.owner_human_id
                                        )
                                    )
                                    AND NOT EXISTS (
                                        SELECT 1
                                        FROM public.room_member_states departed_personal
                                        WHERE departed_personal.room_id = cap_access_room.id
                                          AND departed_personal.actor_id = document.owner_human_id
                                          AND departed_personal.left_at IS NOT NULL
                                          AND NOT EXISTS (
                                              SELECT 1
                                              FROM public.room_members active_personal
                                              WHERE active_personal.tenant_id = cap.tenant_id
                                                AND active_personal.room_id = cap_access_room.id
                                                AND active_personal.actor_id = document.owner_human_id
                                                AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                                          )
                                    )
                                )
                                OR EXISTS (
                                    SELECT 1
                                    FROM public.room_members membership
                                    LEFT JOIN public.room_membership_event_floors parent_floor
                                      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                                     AND parent_floor.room_id = cap_access_room.id
                                    LEFT JOIN public.room_membership_event_floors room_floor
                                      ON room_floor.membership_epoch_id = membership.membership_epoch_id
                                     AND room_floor.room_id = cap_room.id
                                    WHERE membership.tenant_id = cap.tenant_id
                                      AND membership.room_id = cap_access_room.id
                                      AND membership.actor_id = document.owner_human_id
                                      AND NOT EXISTS (
                                          SELECT 1
                                          FROM public.room_member_states departed
                                          WHERE departed.room_id = membership.room_id
                                            AND departed.actor_id = membership.actor_id
                                            AND departed.participation_epoch_id = membership.membership_epoch_id
                                            AND departed.left_at IS NOT NULL
                                      )
                                      AND (
                                          (
                                              COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                              AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                                          )
                                          OR (
                                              NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_member_states prior_departure
                                                  WHERE prior_departure.room_id = membership.room_id
                                                    AND prior_departure.actor_id = membership.actor_id
                                                    AND prior_departure.left_at IS NOT NULL
                                                    AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_removed
                                                  WHERE prior_removed.room_id = membership.room_id
                                                    AND prior_removed.tenant_id = membership.tenant_id
                                                    AND prior_removed.event_type = 'room.member.removed'
                                                    AND prior_removed.resource_id = membership.actor_id
                                                    AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_left
                                                  WHERE prior_left.room_id = membership.room_id
                                                    AND prior_left.tenant_id = membership.tenant_id
                                                    AND prior_left.event_type = 'room.participation.changed'
                                                    AND prior_left.resource_id = membership.actor_id
                                                    AND prior_left.payload ->> 'status' = 'left'
                                                    AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_added
                                                  WHERE prior_added.room_id = membership.room_id
                                                    AND prior_added.tenant_id = membership.tenant_id
                                                    AND prior_added.event_type = 'room.member.added'
                                                    AND prior_added.resource_id = membership.actor_id
                                                  OFFSET 1
                                                  LIMIT 1
                                              )
                                          )
                                          OR (
                                              CASE
                                                  WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                                      COALESCE(
                                                          (
                                                              SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                              FROM public.room_events cap_ev
                                                              WHERE cap_ev.room_id = cap.room_id
                                                                AND cap_ev.tenant_id = cap.tenant_id
                                                                AND cap_ev.event_type = 'capture.session.changed'
                                                                AND cap_ev.payload ->> 'status' = 'starting'
                                                                AND cap_ev.resource_id = cap.id
                                                              ORDER BY cap_ev.room_seq ASC
                                                              LIMIT 1
                                                          ),
                                                          cap.created_at >= membership.joined_at
                                                      )
                                                  ELSE
                                                      cap.created_at >= membership.joined_at
                                              END
                                          )
                                      )
                                )
                            )
                        )
                    )
              )
          )
      )
), resolved AS (
    SELECT evaluated.tenant_id,
           evaluated.actor_id,
           CASE
               WHEN evaluated.is_wiki_page AND evaluated.is_staging_generator THEN 'editor'
               WHEN evaluated.is_wiki_page THEN 'viewer'
               WHEN evaluated.role_rank = 4 THEN 'owner'
               WHEN evaluated.role_rank = 3 THEN 'manager'
               WHEN evaluated.role_rank = 2 THEN 'editor'
               ELSE 'viewer'
           END AS role
    FROM evaluated
)
SELECT resolved.tenant_id,
       resolved.actor_id,
       resolved.role,
       true,
       resolved.role <> 'viewer',
       true
FROM resolved
$$;
-- +goose StatementEnd

-- +goose Down

DROP INDEX IF EXISTS public.agent_runtime_inputs_canceled_inbox_idx;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(
    p_agent_management_id text,
    p_document_id text
) RETURNS TABLE(
    tenant_id text,
    actor_id text,
    content_role text,
    can_read boolean,
    can_write boolean,
    can_comment boolean
)
    LANGUAGE sql STABLE
    AS $$
WITH principal AS (
    SELECT registration.tenant_id,
           registration.actor_id,
           COALESCE(
               registration.user_artifact_owner_actor_id,
               registration.represented_human_actor_id,
               registration.created_by_actor_id
           ) AS owner_human_id
    FROM agent_registrations registration
    WHERE registration.agent_management_id = p_agent_management_id
      AND registration.status = 'active'
), evaluated AS (
    SELECT document.tenant_id,
           principal.actor_id,
           granted.role_rank,
           wiki_state.is_wiki_page,
           wiki_state.is_staging_generator
    FROM documents document
    JOIN principal
      ON principal.tenant_id = document.tenant_id
    CROSS JOIN LATERAL (
        SELECT GREATEST(
            CASE WHEN document.owner_actor_id = principal.actor_id THEN 4 ELSE 0 END,
            CASE WHEN principal.owner_human_id IS NOT NULL AND (
                document.owner_actor_id = principal.owner_human_id
                OR (
                    document.owner_actor_kind = 'agent'
                    AND EXISTS (
                        SELECT 1 FROM agent_registrations owner_reg
                        WHERE owner_reg.actor_id = document.owner_actor_id
                          AND owner_reg.tenant_id = document.tenant_id
                          AND COALESCE(
                              owner_reg.user_artifact_owner_actor_id,
                              owner_reg.represented_human_actor_id,
                              owner_reg.created_by_actor_id
                          ) = principal.owner_human_id
                    )
                )
            ) THEN 4 ELSE 0 END,
            COALESCE((
                SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM document_direct_collaborators collab
                WHERE collab.document_id = document.id
                  AND collab.tenant_id = document.tenant_id
                  AND collab.status = 'active'
                  AND (
                      collab.target_actor_id = principal.actor_id
                      OR (principal.owner_human_id IS NOT NULL AND collab.target_actor_id = principal.owner_human_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM document_context_bindings binding
                JOIN rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deletion_started_at IS NULL
                JOIN active_room_members member
                  ON member.room_id = binding.room_id
                 AND member.tenant_id = binding.tenant_id
                 AND (
                     member.actor_id = principal.actor_id
                     OR (principal.owner_human_id IS NOT NULL AND member.actor_id = principal.owner_human_id)
                 )
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'room'
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM document_context_bindings binding
                JOIN work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND (
                      item.created_by_actor_id = principal.actor_id
                      OR (principal.owner_human_id IS NOT NULL AND item.created_by_actor_id = principal.owner_human_id)
                      OR EXISTS (SELECT 1 FROM work_item_assignments assignment
                          WHERE assignment.work_item_id = item.id
                            AND assignment.tenant_id = item.tenant_id
                            AND (assignment.actor_id = principal.actor_id
                                 OR (principal.owner_human_id IS NOT NULL AND assignment.actor_id = principal.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM work_item_description_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = principal.actor_id
                                 OR (principal.owner_human_id IS NOT NULL AND reference.actor_id = principal.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM work_item_comment_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = principal.actor_id
                                 OR (principal.owner_human_id IS NOT NULL AND reference.actor_id = principal.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM work_item_access_grants grant_row
                          WHERE grant_row.work_item_id = item.id
                            AND grant_row.tenant_id = item.tenant_id
                            AND (grant_row.actor_id = principal.actor_id
                                 OR (principal.owner_human_id IS NOT NULL AND grant_row.actor_id = principal.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM task_execution_participants participant
                          WHERE participant.task_id = item.id
                            AND participant.tenant_id = item.tenant_id
                            AND participant.generation = item.task_execution_generation
                            AND participant.actor_id = principal.actor_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
                FROM document_context_bindings binding
                JOIN personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND principal.owner_human_id IS NOT NULL
                 AND wiki.owner_actor_id = principal.owner_human_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            ), 0)
        ) AS role_rank
    ) granted
    CROSS JOIN LATERAL (
        SELECT EXISTS (
            SELECT 1 FROM document_context_bindings page
            WHERE page.document_id = document.id
              AND page.tenant_id = document.tenant_id
              AND page.binding_kind = 'wiki_page'
        ) AS is_wiki_page,
        EXISTS (
            SELECT 1 FROM document_context_bindings binding
            JOIN document_wiki_refreshes refresh
              ON refresh.wiki_id = binding.wiki_id
             AND refresh.tenant_id = binding.tenant_id
             AND refresh.generator_agent_actor_id = principal.actor_id
             AND refresh.status = 'staging'
            JOIN personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'wiki_page'
              AND binding.role <> 'viewer'
        ) AS is_staging_generator
    ) wiki_state
    WHERE document.id = p_document_id
      AND document.status = 'active'
      AND (granted.role_rank > 0 OR wiki_state.is_staging_generator)
), resolved AS (
    SELECT evaluated.tenant_id,
           evaluated.actor_id,
           CASE
               WHEN evaluated.is_wiki_page AND evaluated.is_staging_generator THEN 'editor'
               WHEN evaluated.is_wiki_page THEN 'viewer'
               WHEN evaluated.role_rank = 4 THEN 'owner'
               WHEN evaluated.role_rank = 3 THEN 'manager'
               WHEN evaluated.role_rank = 2 THEN 'editor'
               ELSE 'viewer'
           END AS role
    FROM evaluated
)
SELECT resolved.tenant_id,
       resolved.actor_id,
       resolved.role,
       true,
       resolved.role <> 'viewer',
       true
FROM resolved
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(
    p_account_id text,
    p_document_ids text[] DEFAULT NULL
)
RETURNS TABLE(
    document_id text,
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE plpgsql STABLE ROWS 500
    AS $$
DECLARE
    v_actor_id text;
    v_tenant_id text;
    v_actor_kind text;
    v_actor_display_name text;
    v_candidate_count integer;
BEGIN
    IF p_account_id IS NULL OR p_account_id = '' THEN
        RETURN;
    END IF;

    IF p_document_ids IS NOT NULL THEN
        v_candidate_count := cardinality(p_document_ids);
        IF v_candidate_count = 0 THEN
            RETURN;
        END IF;
    END IF;

    SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name
    INTO v_actor_id, v_tenant_id, v_actor_kind, v_actor_display_name
    FROM public.actors actor
    WHERE actor.account_id = p_account_id
      AND actor.kind = 'human';

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF p_document_ids IS NULL THEN
        RETURN QUERY
        WITH owned_agents AS (
            SELECT reg.actor_id
            FROM public.agent_registrations reg
            WHERE reg.tenant_id = v_tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id
        ),
        accessible_tasks AS (
            SELECT assignment.work_item_id
            FROM public.work_item_assignments assignment
            WHERE assignment.actor_id = v_actor_id
              AND assignment.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_description_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_comment_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT grant_row.work_item_id
            FROM public.work_item_access_grants grant_row
            WHERE grant_row.actor_id = v_actor_id
              AND grant_row.tenant_id = v_tenant_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM public.documents d
            WHERE d.tenant_id = v_tenant_id
              AND d.owner_actor_id = v_actor_id
              AND d.status = 'active'

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM owned_agents oa
            JOIN public.documents d
              ON d.tenant_id = v_tenant_id
             AND d.owner_actor_id = oa.actor_id
             AND d.status = 'active'
             AND d.owner_actor_kind = 'agent'

            UNION ALL

            SELECT collab.document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_direct_collaborators collab
            WHERE collab.target_actor_id = v_actor_id
              AND collab.tenant_id = v_tenant_id
              AND collab.status = 'active'

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.active_room_members member
            JOIN public.rooms room
              ON room.id = member.room_id
             AND room.tenant_id = member.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN public.document_context_bindings binding
              ON binding.room_id = member.room_id
             AND binding.tenant_id = member.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            WHERE member.actor_id = v_actor_id
              AND member.tenant_id = v_tenant_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.tenant_id = v_tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM accessible_tasks ta
            JOIN public.work_items item
              ON item.id = ta.work_item_id
             AND item.tenant_id = v_tenant_id
            JOIN public.document_context_bindings binding
              ON binding.work_item_id = item.id
             AND binding.tenant_id = item.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'

            UNION ALL

            SELECT binding.document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM public.personal_wikis wiki
            JOIN public.document_context_bindings binding
              ON binding.wiki_id = wiki.id
             AND binding.tenant_id = wiki.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            WHERE wiki.tenant_id = v_tenant_id
              AND wiki.owner_actor_id = v_actor_id
              AND wiki.deleted_at IS NULL
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            GROUP BY rg.document_id
        ),
        tenant_captures AS MATERIALIZED (
            SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                   cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                   cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
            FROM public.capture_sessions cap
            WHERE cap.tenant_id = v_tenant_id
        ),
        capture_enterprise_blocked AS MATERIALIZED (
            SELECT true AS blocked
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = v_tenant_id
              AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id = v_actor_id OR em.account_id = p_account_id)
            LIMIT 1
        ),
        capture_rooms AS MATERIALIZED (
            SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                   tc.created_at, access_room.id AS access_room_id,
                   (
                       tc.created_by_actor_id = v_actor_id
                       AND (
                           access_room.direct_human_actor_id = v_actor_id
                           OR access_room.channel_human_actor_id = v_actor_id
                           OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                       )
                   ) AS is_personal_creator,
                   membership.membership_epoch_id,
                   membership.joined_at,
                   COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                   COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
            FROM tenant_captures tc
            LEFT JOIN capture_enterprise_blocked eb ON true
            JOIN public.rooms room
              ON room.id = tc.room_id
             AND room.tenant_id = tc.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = room.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
            LEFT JOIN public.room_members membership
              ON membership.tenant_id = tc.tenant_id
             AND membership.room_id = access_room.id
             AND membership.actor_id = v_actor_id
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE tc.hidden_at IS NULL
              AND eb.blocked IS NULL
        ),
        capture_member_states AS (
            SELECT rms.room_id,
                   bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
            FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
            JOIN public.room_member_states rms
              ON rms.room_id = cr.access_room_id
             AND rms.actor_id = v_actor_id
            GROUP BY rms.room_id
        ),
        capture_rejoin_events AS (
            SELECT ev.room_id,
                   bool_or(
                       (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                       OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                   ) AS had_prior_exit,
                   COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
            FROM (
                SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
            ) cr
            JOIN public.room_events ev
              ON ev.room_id = cr.access_room_id
             AND ev.tenant_id = cr.tenant_id
             AND ev.resource_id = v_actor_id
             AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
            GROUP BY ev.room_id
        ),
        capture_starting_seq AS (
            SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
            FROM (
                SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND cr0.room_floor_seq > 0
            ) cr
            JOIN public.room_events cap_ev
              ON cap_ev.room_id = cr.room_id
             AND cap_ev.tenant_id = cr.tenant_id
             AND cap_ev.event_type = 'capture.session.changed'
             AND cap_ev.payload ->> 'status' = 'starting'
             AND cap_ev.resource_id = cr.capture_id
            GROUP BY cr.capture_id
        ),
        allowed_captures AS (
            SELECT cr.capture_id
            FROM capture_rooms cr
            LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
            LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
            LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
            WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
               OR (
                   cr.membership_epoch_id IS NOT NULL
                   AND NOT COALESCE(cms.departed_member, false)
                   AND (
                       (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                       OR NOT (
                           COALESCE(cms.had_prior_departure, false)
                           OR COALESCE(cre.had_prior_exit, false)
                           OR COALESCE(cre.had_multi_add, false)
                       )
                       OR (
                           CASE
                               WHEN cr.room_floor_seq > 0 THEN
                                   CASE
                                       WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                       ELSE cr.created_at >= cr.joined_at
                                   END
                               ELSE cr.created_at >= cr.joined_at
                           END
                       )
                   )
               )
        ),
        blocked_capture_docs AS (
            SELECT DISTINCT doc_ids.document_id
            FROM tenant_captures tc
            LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
            CROSS JOIN LATERAL (
                VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
            ) AS doc_ids(document_id)
            WHERE ac.capture_id IS NULL
              AND doc_ids.document_id IS NOT NULL
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN public.documents d
          ON d.id = g.document_id
         AND d.tenant_id = v_tenant_id
         AND d.status = 'active'
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id
        LEFT JOIN blocked_capture_docs bcd
          ON bcd.document_id = d.id
        WHERE bcd.document_id IS NULL;
    ELSIF v_candidate_count <= 200 THEN
        RETURN QUERY
        WITH candidate_docs AS MATERIALIZED (
            SELECT d.id,
                   d.tenant_id,
                   d.owner_actor_id,
                   d.owner_actor_kind,
                   d.created_at,
                   d.updated_at
            FROM (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ) req
            JOIN public.documents d
              ON d.id = req.req_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
        ),
        candidate_task_bindings AS MATERIALIZED (
            SELECT d.id AS document_id,
                   binding.work_item_id,
                   binding.tenant_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'
            WHERE d.owner_actor_id <> v_actor_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM candidate_docs d
            WHERE d.owner_actor_id = v_actor_id

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM candidate_docs d
            JOIN public.agent_registrations reg
              ON reg.actor_id = d.owner_actor_id
             AND reg.tenant_id = d.tenant_id
            WHERE d.owner_actor_id <> v_actor_id
              AND d.owner_actor_kind = 'agent'
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_direct_collaborators collab
              ON collab.document_id = d.id
             AND collab.target_actor_id = v_actor_id
             AND collab.tenant_id = d.tenant_id
             AND collab.status = 'active'
            WHERE d.owner_actor_id <> v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            JOIN public.active_room_members member
              ON member.room_id = binding.room_id
             AND member.actor_id = v_actor_id
             AND member.tenant_id = binding.tenant_id
            JOIN public.rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deletion_started_at IS NULL
            WHERE d.owner_actor_id <> v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            WHERE item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_assignments assignment
              ON assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_description_references reference
              ON reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_comment_references reference
              ON reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_access_grants grant_row
              ON grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = v_actor_id
            WHERE d.owner_actor_id <> v_actor_id
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            GROUP BY rg.document_id
        ),
        tenant_captures AS MATERIALIZED (
            SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                   cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                   cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
            FROM public.capture_sessions cap
            WHERE cap.tenant_id = v_tenant_id
              AND (
                  cap.transcript_document_id = ANY(p_document_ids)
                  OR cap.document_id = ANY(p_document_ids)
                  OR cap.source_audio_document_id = ANY(p_document_ids)
              )
        ),
        capture_enterprise_blocked AS MATERIALIZED (
            SELECT true AS blocked
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = v_tenant_id
              AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id = v_actor_id OR em.account_id = p_account_id)
            LIMIT 1
        ),
        capture_rooms AS MATERIALIZED (
            SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                   tc.created_at, access_room.id AS access_room_id,
                   (
                       tc.created_by_actor_id = v_actor_id
                       AND (
                           access_room.direct_human_actor_id = v_actor_id
                           OR access_room.channel_human_actor_id = v_actor_id
                           OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                       )
                   ) AS is_personal_creator,
                   membership.membership_epoch_id,
                   membership.joined_at,
                   COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                   COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
            FROM tenant_captures tc
            LEFT JOIN capture_enterprise_blocked eb ON true
            JOIN public.rooms room
              ON room.id = tc.room_id
             AND room.tenant_id = tc.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = room.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
            LEFT JOIN public.room_members membership
              ON membership.tenant_id = tc.tenant_id
             AND membership.room_id = access_room.id
             AND membership.actor_id = v_actor_id
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE tc.hidden_at IS NULL
              AND eb.blocked IS NULL
        ),
        capture_member_states AS (
            SELECT rms.room_id,
                   bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
            FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
            JOIN public.room_member_states rms
              ON rms.room_id = cr.access_room_id
             AND rms.actor_id = v_actor_id
            GROUP BY rms.room_id
        ),
        capture_rejoin_events AS (
            SELECT ev.room_id,
                   bool_or(
                       (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                       OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                   ) AS had_prior_exit,
                   COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
            FROM (
                SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
            ) cr
            JOIN public.room_events ev
              ON ev.room_id = cr.access_room_id
             AND ev.tenant_id = cr.tenant_id
             AND ev.resource_id = v_actor_id
             AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
            GROUP BY ev.room_id
        ),
        capture_starting_seq AS (
            SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
            FROM (
                SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND cr0.room_floor_seq > 0
            ) cr
            JOIN public.room_events cap_ev
              ON cap_ev.room_id = cr.room_id
             AND cap_ev.tenant_id = cr.tenant_id
             AND cap_ev.event_type = 'capture.session.changed'
             AND cap_ev.payload ->> 'status' = 'starting'
             AND cap_ev.resource_id = cr.capture_id
            GROUP BY cr.capture_id
        ),
        allowed_captures AS (
            SELECT cr.capture_id
            FROM capture_rooms cr
            LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
            LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
            LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
            WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
               OR (
                   cr.membership_epoch_id IS NOT NULL
                   AND NOT COALESCE(cms.departed_member, false)
                   AND (
                       (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                       OR NOT (
                           COALESCE(cms.had_prior_departure, false)
                           OR COALESCE(cre.had_prior_exit, false)
                           OR COALESCE(cre.had_multi_add, false)
                       )
                       OR (
                           CASE
                               WHEN cr.room_floor_seq > 0 THEN
                                   CASE
                                       WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                       ELSE cr.created_at >= cr.joined_at
                                   END
                               ELSE cr.created_at >= cr.joined_at
                           END
                       )
                   )
               )
        ),
        blocked_capture_docs AS (
            SELECT DISTINCT doc_ids.document_id
            FROM tenant_captures tc
            LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
            CROSS JOIN LATERAL (
                VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
            ) AS doc_ids(document_id)
            WHERE ac.capture_id IS NULL
              AND doc_ids.document_id IS NOT NULL
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
              AND page.document_id = ANY(p_document_ids)
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN candidate_docs d
          ON d.id = g.document_id
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id
        LEFT JOIN blocked_capture_docs bcd
          ON bcd.document_id = d.id
        WHERE bcd.document_id IS NULL;
    ELSE
        RETURN QUERY
        WITH requested_ids AS (
            SELECT DISTINCT req_id
            FROM unnest(p_document_ids) AS req(req_id)
            WHERE req_id IS NOT NULL
        ),
        owned_agents AS (
            SELECT reg.actor_id
            FROM public.agent_registrations reg
            WHERE reg.tenant_id = v_tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id
        ),
        accessible_tasks AS (
            SELECT assignment.work_item_id
            FROM public.work_item_assignments assignment
            WHERE assignment.actor_id = v_actor_id
              AND assignment.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_description_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_comment_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT grant_row.work_item_id
            FROM public.work_item_access_grants grant_row
            WHERE grant_row.actor_id = v_actor_id
              AND grant_row.tenant_id = v_tenant_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM public.documents d
            WHERE d.tenant_id = v_tenant_id
              AND d.owner_actor_id = v_actor_id
              AND d.status = 'active'

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM owned_agents oa
            JOIN public.documents d
              ON d.tenant_id = v_tenant_id
             AND d.owner_actor_id = oa.actor_id
             AND d.status = 'active'
             AND d.owner_actor_kind = 'agent'

            UNION ALL

            SELECT collab.document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_direct_collaborators collab
            WHERE collab.target_actor_id = v_actor_id
              AND collab.tenant_id = v_tenant_id
              AND collab.status = 'active'

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.active_room_members member
            JOIN public.rooms room
              ON room.id = member.room_id
             AND room.tenant_id = member.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN public.document_context_bindings binding
              ON binding.room_id = member.room_id
             AND binding.tenant_id = member.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            WHERE member.actor_id = v_actor_id
              AND member.tenant_id = v_tenant_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.tenant_id = v_tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM accessible_tasks ta
            JOIN public.work_items item
              ON item.id = ta.work_item_id
             AND item.tenant_id = v_tenant_id
            JOIN public.document_context_bindings binding
              ON binding.work_item_id = item.id
             AND binding.tenant_id = item.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'

            UNION ALL

            SELECT binding.document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM public.personal_wikis wiki
            JOIN public.document_context_bindings binding
              ON binding.wiki_id = wiki.id
             AND binding.tenant_id = wiki.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            WHERE wiki.tenant_id = v_tenant_id
              AND wiki.owner_actor_id = v_actor_id
              AND wiki.deleted_at IS NULL
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            JOIN requested_ids req ON req.req_id = rg.document_id
            GROUP BY rg.document_id
        ),
        tenant_captures AS MATERIALIZED (
            SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                   cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                   cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
            FROM public.capture_sessions cap
            WHERE cap.tenant_id = v_tenant_id
        ),
        capture_enterprise_blocked AS MATERIALIZED (
            SELECT true AS blocked
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = v_tenant_id
              AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id = v_actor_id OR em.account_id = p_account_id)
            LIMIT 1
        ),
        capture_rooms AS MATERIALIZED (
            SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                   tc.created_at, access_room.id AS access_room_id,
                   (
                       tc.created_by_actor_id = v_actor_id
                       AND (
                           access_room.direct_human_actor_id = v_actor_id
                           OR access_room.channel_human_actor_id = v_actor_id
                           OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                       )
                   ) AS is_personal_creator,
                   membership.membership_epoch_id,
                   membership.joined_at,
                   COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                   COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
            FROM tenant_captures tc
            LEFT JOIN capture_enterprise_blocked eb ON true
            JOIN public.rooms room
              ON room.id = tc.room_id
             AND room.tenant_id = tc.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = room.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
            LEFT JOIN public.room_members membership
              ON membership.tenant_id = tc.tenant_id
             AND membership.room_id = access_room.id
             AND membership.actor_id = v_actor_id
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE tc.hidden_at IS NULL
              AND eb.blocked IS NULL
        ),
        capture_member_states AS (
            SELECT rms.room_id,
                   bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
            FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
            JOIN public.room_member_states rms
              ON rms.room_id = cr.access_room_id
             AND rms.actor_id = v_actor_id
            GROUP BY rms.room_id
        ),
        capture_rejoin_events AS (
            SELECT ev.room_id,
                   bool_or(
                       (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                       OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                   ) AS had_prior_exit,
                   COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
            FROM (
                SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
            ) cr
            JOIN public.room_events ev
              ON ev.room_id = cr.access_room_id
             AND ev.tenant_id = cr.tenant_id
             AND ev.resource_id = v_actor_id
             AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
            GROUP BY ev.room_id
        ),
        capture_starting_seq AS (
            SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
            FROM (
                SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND cr0.room_floor_seq > 0
            ) cr
            JOIN public.room_events cap_ev
              ON cap_ev.room_id = cr.room_id
             AND cap_ev.tenant_id = cr.tenant_id
             AND cap_ev.event_type = 'capture.session.changed'
             AND cap_ev.payload ->> 'status' = 'starting'
             AND cap_ev.resource_id = cr.capture_id
            GROUP BY cr.capture_id
        ),
        allowed_captures AS (
            SELECT cr.capture_id
            FROM capture_rooms cr
            LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
            LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
            LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
            WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
               OR (
                   cr.membership_epoch_id IS NOT NULL
                   AND NOT COALESCE(cms.departed_member, false)
                   AND (
                       (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                       OR NOT (
                           COALESCE(cms.had_prior_departure, false)
                           OR COALESCE(cre.had_prior_exit, false)
                           OR COALESCE(cre.had_multi_add, false)
                       )
                       OR (
                           CASE
                               WHEN cr.room_floor_seq > 0 THEN
                                   CASE
                                       WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                       ELSE cr.created_at >= cr.joined_at
                                   END
                               ELSE cr.created_at >= cr.joined_at
                           END
                       )
                   )
               )
        ),
        blocked_capture_docs AS (
            SELECT DISTINCT doc_ids.document_id
            FROM tenant_captures tc
            LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
            CROSS JOIN LATERAL (
                VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
            ) AS doc_ids(document_id)
            WHERE ac.capture_id IS NULL
              AND doc_ids.document_id IS NOT NULL
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN public.documents d
          ON d.id = g.document_id
         AND d.tenant_id = v_tenant_id
         AND d.status = 'active'
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id
        LEFT JOIN blocked_capture_docs bcd
          ON bcd.document_id = d.id
        WHERE bcd.document_id IS NULL;
    END IF;
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)
RETURNS TABLE(
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE sql STABLE
    AS $$
SELECT principal.tenant_id,
       principal.id,
       principal.kind,
       principal.display_name,
       true,
       NOT target.read_only AND effective.role IN ('owner', 'manager', 'editor'),
       NOT target.read_only AND effective.role IN ('owner', 'manager'),
       true,
       CASE WHEN target.read_only THEN 'viewer' ELSE effective.role END,
       CASE WHEN document.owner_actor_id = principal.id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', principal.id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END
FROM documents document
JOIN actors principal
  ON principal.account_id = p_account_id
 AND principal.kind = 'human'
 AND principal.tenant_id = document.tenant_id
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = principal.id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id
              AND reg.tenant_id = document.tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = principal.id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_direct_collaborators collab
            WHERE collab.document_id = document.id
              AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = principal.id
              AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN active_room_members member
              ON member.room_id = binding.room_id
             AND member.tenant_id = binding.tenant_id
             AND member.actor_id = principal.id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'room'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = principal.id
                  OR EXISTS (SELECT 1 FROM work_item_assignments assignment
                      WHERE assignment.work_item_id = item.id
                        AND assignment.tenant_id = item.tenant_id
                        AND assignment.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_description_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_comment_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_access_grants grant_row
                      WHERE grant_row.work_item_id = item.id
                        AND grant_row.tenant_id = item.tenant_id
                        AND grant_row.actor_id = principal.id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = principal.id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT CASE granted.role_rank
        WHEN 4 THEN 'owner'
        WHEN 3 THEN 'manager'
        WHEN 2 THEN 'editor'
        WHEN 1 THEN 'viewer'
    END AS role
) effective
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM document_context_bindings page
        WHERE page.document_id = document.id
          AND page.tenant_id = document.tenant_id
          AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE document.id = p_document_id
  AND document.status = 'active'
  AND granted.role_rank > 0
  AND NOT EXISTS (
      SELECT 1
      FROM (
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.transcript_document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.source_audio_document_id = document.id
            AND cap.tenant_id = document.tenant_id
      ) cap
      WHERE NOT (
          cap.hidden_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = principal.tenant_id
                AND em.actor_id = principal.id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = principal.tenant_id
                AND principal.account_id IS NOT NULL
                AND em.account_id = principal.account_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND EXISTS (
              SELECT 1
              FROM public.rooms cap_room
              JOIN public.rooms cap_access_room
                ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
               AND cap_access_room.tenant_id = cap_room.tenant_id
               AND cap_access_room.parent_room_id IS NULL
               AND cap_access_room.deleted_at IS NULL
               AND cap_access_room.deletion_started_at IS NULL
               AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = principal.id)
              WHERE cap_room.id = cap.room_id
                AND cap_room.tenant_id = cap.tenant_id
                AND cap_room.deleted_at IS NULL
                AND cap_room.deletion_started_at IS NULL
                AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = principal.id)
                AND (
                    (
                        cap.created_by_actor_id = principal.id
                        AND (
                            cap_access_room.direct_human_actor_id = principal.id
                            OR cap_access_room.channel_human_actor_id = principal.id
                            OR (
                                cap_access_room.side_chat_kind = 'btw'
                                AND cap_access_room.owner_human_actor_id = principal.id
                            )
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM public.room_member_states departed_personal
                            WHERE departed_personal.room_id = cap_access_room.id
                              AND departed_personal.actor_id = principal.id
                              AND departed_personal.left_at IS NOT NULL
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM public.room_members active_personal
                                  WHERE active_personal.tenant_id = cap.tenant_id
                                    AND active_personal.room_id = cap_access_room.id
                                    AND active_personal.actor_id = principal.id
                                    AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                              )
                        )
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_members membership
                        LEFT JOIN public.room_membership_event_floors parent_floor
                          ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                         AND parent_floor.room_id = cap_access_room.id
                        LEFT JOIN public.room_membership_event_floors room_floor
                          ON room_floor.membership_epoch_id = membership.membership_epoch_id
                         AND room_floor.room_id = cap_room.id
                        WHERE membership.tenant_id = cap.tenant_id
                          AND membership.room_id = cap_access_room.id
                          AND membership.actor_id = principal.id
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.room_member_states departed
                              WHERE departed.room_id = membership.room_id
                                AND departed.actor_id = membership.actor_id
                                AND departed.participation_epoch_id = membership.membership_epoch_id
                                AND departed.left_at IS NOT NULL
                          )
                          AND (
                              (
                                  COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                  AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                              )
                              OR (
                                  NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_member_states prior_departure
                                      WHERE prior_departure.room_id = membership.room_id
                                        AND prior_departure.actor_id = membership.actor_id
                                        AND prior_departure.left_at IS NOT NULL
                                        AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_removed
                                      WHERE prior_removed.room_id = membership.room_id
                                        AND prior_removed.tenant_id = membership.tenant_id
                                        AND prior_removed.event_type = 'room.member.removed'
                                        AND prior_removed.resource_id = membership.actor_id
                                        AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_left
                                      WHERE prior_left.room_id = membership.room_id
                                        AND prior_left.tenant_id = membership.tenant_id
                                        AND prior_left.event_type = 'room.participation.changed'
                                        AND prior_left.resource_id = membership.actor_id
                                        AND prior_left.payload ->> 'status' = 'left'
                                        AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_added
                                      WHERE prior_added.room_id = membership.room_id
                                        AND prior_added.tenant_id = membership.tenant_id
                                        AND prior_added.event_type = 'room.member.added'
                                        AND prior_added.resource_id = membership.actor_id
                                      OFFSET 1
                                      LIMIT 1
                                  )
                              )
                              OR (
                                  CASE
                                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                          COALESCE(
                                              (
                                                  SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                  FROM public.room_events cap_ev
                                                  WHERE cap_ev.room_id = cap.room_id
                                                    AND cap_ev.tenant_id = cap.tenant_id
                                                    AND cap_ev.event_type = 'capture.session.changed'
                                                    AND cap_ev.payload ->> 'status' = 'starting'
                                                    AND cap_ev.resource_id = cap.id
                                                  ORDER BY cap_ev.room_seq ASC
                                                  LIMIT 1
                                              ),
                                              cap.created_at >= membership.joined_at
                                          )
                                      ELSE
                                          cap.created_at >= membership.joined_at
                                  END
                              )
                          )
                    )
                )
          )
      )
  )
$$;
-- +goose StatementEnd
