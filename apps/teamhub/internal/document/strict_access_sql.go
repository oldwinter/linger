package document

// strictHumanGrantedCTEsSQL builds `participating_root_rooms`,
// `participating_rooms`, `suppressed_room_bindings`, `owned_agents`,
// `visible_tasks`, and `granted(document_id, role_rank)` for an
// already-declared `principal(id, tenant_id, account_id)` CTE with zero
// correlated SubPlans. It enforces active root-Room participation, depth-1
// non-deleting Threads, /btw owner isolation, and withdrawn-queued-attachment
// room-binding exclusion across Search and Storage Summary.
const strictHumanGrantedCTEsSQL = `
	participating_root_rooms AS MATERIALIZED (
		SELECT access_room.id AS root_room_id,
		       access_room.tenant_id,
		       access_room.name AS root_room_name
		FROM principal p
		JOIN active_room_members member
		  ON member.actor_id = p.id
		 AND member.tenant_id = p.tenant_id
		JOIN rooms access_room
		  ON access_room.id = member.room_id
		 AND access_room.tenant_id = p.tenant_id
		 AND access_room.deleted_at IS NULL
		 AND access_room.deletion_started_at IS NULL
		 AND access_room.parent_room_id IS NULL
		 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
		LEFT JOIN room_member_states rms
		  ON rms.room_id = access_room.id
		 AND rms.actor_id = p.id
		 AND rms.participation_epoch_id = member.membership_epoch_id
		 AND rms.left_at IS NOT NULL
		WHERE rms.room_id IS NULL
	),
	participating_rooms AS MATERIALIZED (
		SELECT prr.root_room_id AS room_id,
		       prr.tenant_id,
		       prr.root_room_name AS room_name
		FROM participating_root_rooms prr
		UNION ALL
		SELECT child.id AS room_id,
		       child.tenant_id,
		       child.name AS room_name
		FROM participating_root_rooms prr
		JOIN principal p
		  ON p.tenant_id = prr.tenant_id
		JOIN rooms child
		  ON child.parent_room_id = prr.root_room_id
		 AND child.tenant_id = prr.tenant_id
		 AND child.deleted_at IS NULL
		 AND child.deletion_started_at IS NULL
		 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
	),
	canceled_inbox_candidates AS MATERIALIZED (
		SELECT DISTINCT ari.source_message_id AS message_id
		FROM agent_runtime_inputs ari
		WHERE EXISTS (SELECT 1 FROM participating_rooms)
		  AND ari.source_kind = 'inbox'
		  AND ari.source_message_id IS NOT NULL
		  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
	),
	withdrawn_message_ids AS MATERIALIZED (
		SELECT c.message_id
		FROM canceled_inbox_candidates c
		LEFT JOIN agent_runtime_inputs rem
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
		       m.id AS message_id,
		       m.created_at AS message_created_at
		FROM principal p
		JOIN withdrawn_message_ids wmi ON true
		JOIN messages m
		  ON m.id = wmi.message_id
		 AND m.tenant_id = p.tenant_id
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
		  ON b.tenant_id = p.tenant_id
		 AND b.document_id = doc_ref.document_id
		 AND b.binding_kind = 'room'
		 AND b.status = 'active'
		 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
		ORDER BY b.id, m.created_at ASC, m.id ASC
	),
	withdrawn_upload_bindings AS MATERIALIZED (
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
	),
	kept_withdrawn_bindings AS MATERIALIZED (
		SELECT DISTINCT wcb.binding_id
		FROM withdrawn_candidate_bindings wcb
		JOIN rooms sr
		  ON sr.tenant_id = wcb.tenant_id
		 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
		JOIN messages vm
		  ON vm.tenant_id = wcb.tenant_id
		 AND vm.room_id = sr.id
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
	),
	suppressed_room_binding_ids AS MATERIALIZED (
		SELECT COALESCE(array_agg(wcb.binding_id), '{}'::text[]) AS ids
		FROM withdrawn_candidate_bindings wcb
		LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
		WHERE kb.binding_id IS NULL
	),
	owned_agents AS MATERIALIZED (
		SELECT reg.actor_id, reg.tenant_id
		FROM principal p
		JOIN agent_registrations reg
		  ON reg.tenant_id = p.tenant_id
		 AND COALESCE(
		     reg.user_artifact_owner_actor_id,
		     reg.represented_human_actor_id,
		     reg.created_by_actor_id
		 ) = p.id
	),
	visible_tasks AS MATERIALIZED (
		SELECT assignment.work_item_id, assignment.tenant_id
		FROM principal p
		JOIN work_item_assignments assignment
		  ON assignment.actor_id = p.id
		 AND assignment.tenant_id = p.tenant_id
		UNION
		SELECT reference.work_item_id, reference.tenant_id
		FROM principal p
		JOIN work_item_description_references reference
		  ON reference.actor_id = p.id
		 AND reference.tenant_id = p.tenant_id
		UNION
		SELECT reference.work_item_id, reference.tenant_id
		FROM principal p
		JOIN work_item_comment_references reference
		  ON reference.actor_id = p.id
		 AND reference.tenant_id = p.tenant_id
		UNION
		SELECT grant_row.work_item_id, grant_row.tenant_id
		FROM principal p
		JOIN work_item_access_grants grant_row
		  ON grant_row.actor_id = p.id
		 AND grant_row.tenant_id = p.tenant_id
	),
	raw_grants AS (
		SELECT d.id AS document_id, 4 AS role_rank
		FROM principal p
		JOIN documents d
		  ON d.tenant_id = p.tenant_id
		 AND d.owner_actor_id = p.id
		 AND d.status = 'active'
		UNION ALL
		SELECT d.id AS document_id, 4 AS role_rank
		FROM owned_agents oa
		JOIN documents d
		  ON d.tenant_id = oa.tenant_id
		 AND d.owner_actor_id = oa.actor_id
		 AND d.status = 'active'
		 AND d.owner_actor_kind = 'agent'
		UNION ALL
		SELECT collab.document_id,
		       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
		FROM principal p
		JOIN document_direct_collaborators collab
		  ON collab.target_actor_id = p.id
		 AND collab.tenant_id = p.tenant_id
		 AND collab.status = 'active'
		UNION ALL
		SELECT binding.document_id,
		       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
		FROM participating_rooms pr
		JOIN suppressed_room_binding_ids srb ON true
		JOIN document_context_bindings binding
		  ON binding.room_id = pr.room_id
		 AND binding.tenant_id = pr.tenant_id
		 AND binding.status = 'active'
		 AND binding.binding_kind = 'room'
		WHERE NOT (binding.id = ANY(srb.ids))
		UNION ALL
		SELECT binding.document_id,
		       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
		FROM principal p
		JOIN work_items item
		  ON item.tenant_id = p.tenant_id
		 AND item.created_by_actor_id = p.id
		JOIN document_context_bindings binding
		  ON binding.work_item_id = item.id
		 AND binding.tenant_id = item.tenant_id
		 AND binding.status = 'active'
		 AND binding.binding_kind = 'task'
		UNION ALL
		SELECT binding.document_id,
		       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
		FROM visible_tasks vt
		JOIN work_items item
		  ON item.id = vt.work_item_id
		 AND item.tenant_id = vt.tenant_id
		JOIN document_context_bindings binding
		  ON binding.work_item_id = item.id
		 AND binding.tenant_id = item.tenant_id
		 AND binding.status = 'active'
		 AND binding.binding_kind = 'task'
		UNION ALL
		SELECT binding.document_id,
		       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
		FROM principal p
		JOIN personal_wikis wiki
		  ON wiki.tenant_id = p.tenant_id
		 AND wiki.owner_actor_id = p.id
		 AND wiki.deleted_at IS NULL
		JOIN document_context_bindings binding
		  ON binding.wiki_id = wiki.id
		 AND binding.tenant_id = wiki.tenant_id
		 AND binding.status = 'active'
		 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
	),
	granted AS MATERIALIZED (
		SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
		FROM raw_grants rg
		GROUP BY rg.document_id
	)`
