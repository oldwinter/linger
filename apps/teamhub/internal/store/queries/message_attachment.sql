-- name: GetAccessibleVersionObjectKey :one
-- Enforces active enterprise membership (dual-path actor_id and account_id),
-- active root-Room participation, non-deleting / non-orphan /btw isolation,
-- and withdrawn-queued-attachment exclusion on Room-derived download grants.
WITH target_version AS MATERIALIZED (
    SELECT version.id,
           version.tenant_id,
           version.document_id,
           version.content_object_id
    FROM document_versions version
    JOIN actors caller
      ON caller.id = sqlc.arg(actor_id)::text
     AND caller.tenant_id = version.tenant_id
    WHERE version.id = sqlc.arg(version_id)::text
      AND version.document_id = sqlc.arg(document_id)::text
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id = caller.tenant_id
            AND em.actor_id = caller.id
            AND em.status IN ('suspended', 'offboarded')
      )
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id = caller.tenant_id
            AND caller.account_id IS NOT NULL
            AND em.account_id = caller.account_id
            AND em.status IN ('suspended', 'offboarded')
      )
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_version)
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
           b.updated_at AS binding_updated_at,
           m.id AS message_id,
           m.room_id AS message_room_id,
           m.created_at AS message_created_at,
           m.room_seq AS message_room_seq
    FROM target_version tv
    JOIN withdrawn_message_ids wmi ON true
    JOIN messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = tv.tenant_id
     AND (
         (m.attachments <> '[]'::jsonb
          AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', tv.document_id)))
         OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', tv.document_id))
     )
    JOIN rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    JOIN document_context_bindings b
      ON b.tenant_id = tv.tenant_id
     AND b.document_id = tv.document_id
     AND b.binding_kind = 'room'
     AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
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
    WHERE wcb.role = 'viewer' AND wcb.binding_updated_at > wcb.message_created_at
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type IN ('document.created', 'document.binding_updated')
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN room_events pub
      ON pub.tenant_id = wcb.tenant_id
     AND pub.room_id = wcb.message_room_id
     AND pub.room_seq = wcb.message_room_seq
    LEFT JOIN room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = wcb.message_room_id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
     AND upload_evt.occurred_at = pub.occurred_at
    WHERE wcb.binding_updated_at < wcb.message_created_at
      AND upload_evt.event_id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
)
SELECT tv.content_object_id
FROM target_version tv
WHERE (
    sqlc.arg(has_independent_grant)::boolean
    OR EXISTS (
      SELECT 1
      FROM unnest(sqlc.arg(member_room_ids)::text[]) AS member(room_id)
      JOIN document_context_bindings binding
        ON binding.tenant_id = tv.tenant_id
       AND binding.document_id = tv.document_id
       AND binding.binding_kind = 'room'
       AND binding.room_id = member.room_id
       AND binding.status = 'active'
      JOIN rooms room
        ON room.id = binding.room_id
       AND room.tenant_id = tv.tenant_id
       AND room.deleted_at IS NULL
       AND room.deletion_started_at IS NULL
       AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = sqlc.arg(actor_id)::text)
      JOIN rooms access_room
        ON access_room.id = COALESCE(room.parent_room_id, room.id)
       AND access_room.tenant_id = tv.tenant_id
       AND access_room.deleted_at IS NULL
       AND access_room.deletion_started_at IS NULL
       AND access_room.parent_room_id IS NULL
       AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = sqlc.arg(actor_id)::text)
      JOIN active_room_members membership
        ON membership.room_id = access_room.id
       AND membership.tenant_id = tv.tenant_id
       AND membership.actor_id = sqlc.arg(actor_id)::text
      LEFT JOIN suppressed_room_bindings srb
        ON srb.binding_id = binding.id
      WHERE srb.binding_id IS NULL
        AND room_actor_participating(access_room.id, sqlc.arg(actor_id)::text) IS TRUE
    )
    OR EXISTS (
      SELECT 1 FROM document_direct_collaborators collaborator
      WHERE collaborator.document_id = tv.document_id
        AND collaborator.tenant_id = tv.tenant_id
        AND collaborator.target_actor_id = sqlc.arg(actor_id)::text
        AND collaborator.status = 'active'
    )
  );

-- name: ListMessageAttachments :many
-- Only attachments shown by a file or Document card segment; HTML fragment
-- attachments stay hidden. Materializing attachment rows first lets the
-- planner prune empty-attachment messages via messages_with_attachments_id_idx
-- and join documents/document_versions by primary key instead of repeated scans.
WITH attachment_items AS MATERIALIZED (
    SELECT message.id AS message_id,
           message.tenant_id,
           item.ordinality,
           item.value AS item_value,
           (item.value->>'document_id')::text AS document_id,
           (item.value->>'document_version_id')::text AS document_version_id
    FROM messages message
    CROSS JOIN LATERAL jsonb_array_elements(message.attachments) WITH ORDINALITY item(value,ordinality)
    WHERE message.id=ANY(sqlc.arg(message_ids)::text[])
      AND message.attachments<>'[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(message.segments) segment(value)
          WHERE segment.value->>'document_id'=item.value->>'document_id'
            AND (
              (segment.value->>'type'='file'
                AND segment.value->>'document_version_id'=item.value->>'document_version_id')
              OR (segment.value->>'type'='document'
                AND segment.value->>'presentation'='card')
            )
      )
)
SELECT (ai.item_value->>'id')::text AS id,ai.message_id,ai.tenant_id,
       ai.document_id,
       ai.document_version_id,
       source.room_id AS source_room_id,
       COALESCE(
           version.filename,
           CASE WHEN jsonb_typeof(ai.item_value->'filename') = 'string' THEN NULLIF(ai.item_value->>'filename','') END,
           document.title
       )::text AS filename,
       COALESCE(
           version.media_type,
           CASE WHEN jsonb_typeof(ai.item_value->'media_type') = 'string' THEN NULLIF(ai.item_value->>'media_type','') END,
           'application/octet-stream'
       )::text AS media_type,
       COALESCE(
           version.size_bytes,
           CASE
               WHEN jsonb_typeof(ai.item_value->'size_bytes') = 'number'
                AND (ai.item_value->>'size_bytes') ~ '^[0-9]+$'
                AND (ai.item_value->>'size_bytes')::numeric <= 9223372036854775807
               THEN (ai.item_value->>'size_bytes')::bigint
               ELSE 0::bigint
           END
       )::bigint AS size_bytes,
       COALESCE(
           version.sha256,
           CASE
               WHEN jsonb_typeof(ai.item_value->'sha256') = 'string'
                AND (ai.item_value->>'sha256') ~ '^[a-f0-9]{64}$'
               THEN (ai.item_value->>'sha256')::text
               ELSE repeat('0', 64)
           END
       )::text AS sha256,
       (document.status='active' AND document.purged_at IS NULL AND version.id IS NOT NULL)::boolean AS available
FROM attachment_items ai
JOIN documents document
  ON document.id=ai.document_id AND document.tenant_id=ai.tenant_id
LEFT JOIN document_versions version
  ON version.id=ai.document_version_id
 AND version.tenant_id=ai.tenant_id
 AND version.document_id=ai.document_id
LEFT JOIN LATERAL (
    SELECT binding.room_id
    FROM document_context_bindings binding
    WHERE binding.tenant_id=ai.tenant_id
      AND binding.document_id=document.id
      AND binding.status='active' AND binding.binding_kind='room'
    ORDER BY binding.created_at,binding.id
    LIMIT 1
) source ON true
WHERE version.id IS NOT NULL OR document.purged_at IS NOT NULL
ORDER BY array_position(sqlc.arg(message_ids)::text[],ai.message_id),ai.ordinality;

-- name: GetMessageAttachmentDocumentVersions :many
SELECT version.id,version.document_id,binding.room_id AS source_room_id,
       version.filename,version.media_type,
       version.size_bytes,version.sha256
FROM document_versions version
JOIN documents document
  ON document.id=version.document_id AND document.tenant_id=version.tenant_id
JOIN document_context_bindings binding
  ON binding.document_id=version.document_id AND binding.tenant_id=version.tenant_id
 AND binding.binding_kind='room' AND binding.room_id=sqlc.arg(room_id)::text
 AND binding.status='active'
WHERE version.id=ANY(sqlc.arg(ids)::text[])
  AND version.tenant_id=sqlc.arg(tenant_id)::text
  AND document.status='active'
ORDER BY array_position(sqlc.arg(ids)::text[],version.id);

-- name: LockCurrentMessageFileDocumentVersions :many
SELECT document.id AS document_id,version.id AS document_version_id,
       version.filename,version.media_type
FROM documents document
JOIN document_context_bindings binding
  ON binding.document_id=document.id AND binding.tenant_id=document.tenant_id
 AND binding.binding_kind='room'
 AND binding.room_id=collaboration_membership_room_id(sqlc.arg(room_id)::text)
 AND binding.status='active'
JOIN rooms room
  ON room.id=binding.room_id AND room.tenant_id=binding.tenant_id
JOIN document_versions version
  ON version.id=document.current_version_id
 AND version.tenant_id=document.tenant_id AND version.document_id=document.id
WHERE document.id=ANY(sqlc.arg(document_ids)::text[])
  AND document.tenant_id=sqlc.arg(tenant_id)::text
  AND document.status='active' AND room.deletion_started_at IS NULL
ORDER BY array_position(sqlc.arg(document_ids)::text[],document.id)
FOR SHARE OF document,binding,room,version;

-- name: GetAuthorizedMessageContextDocumentVersions :many
SELECT version.id,version.document_id,NULL::text AS source_room_id,
       version.filename,version.media_type,
       version.size_bytes,version.sha256
FROM document_versions version
JOIN documents document
  ON document.id=version.document_id AND document.tenant_id=version.tenant_id
JOIN resolve_human_document_access_v2(sqlc.arg(account_id)::text,version.document_id) access
  ON access.tenant_id=version.tenant_id AND access.can_read
WHERE version.id=ANY(sqlc.arg(ids)::text[])
  AND version.tenant_id=sqlc.arg(tenant_id)::text
  AND document.status='active'
ORDER BY array_position(sqlc.arg(ids)::text[],version.id);

-- name: LockMessageAttachmentUpload :exec
-- Orders a send, a cancellation and the expiry job for one upload.
SELECT pg_advisory_xact_lock(hashtextextended('message-attachment-upload|'||sqlc.arg(object_key)::text, 0));

-- name: DocumentExists :one
SELECT EXISTS(SELECT 1 FROM documents WHERE id=sqlc.arg(id)::text)::boolean;
