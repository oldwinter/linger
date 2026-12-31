-- name: InsertDocumentPublicationGroup :exec
INSERT INTO document_publication_groups (
    id, tenant_id, room_id, root_path, created_by_actor_id
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(room_id)::text,
    sqlc.arg(root_path)::text,
    sqlc.arg(created_by_actor_id)::text
);

-- name: InsertDocumentPublicationGroupItem :exec
INSERT INTO document_publication_group_items (
    publication_group_id, tenant_id, ordinal, relative_path,
    document_id, document_version_id, excerpt
) VALUES (
    sqlc.arg(publication_group_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(ordinal)::integer,
    sqlc.arg(relative_path)::text,
    sqlc.arg(document_id)::text,
    sqlc.arg(document_version_id)::text,
    sqlc.arg(excerpt)::text
);

-- name: GetAuthorizedDocumentPublicationGroup :one
SELECT g.room_id,
       g.root_path,
       (
         sqlc.arg(room_id)::text = ''
         OR EXISTS (
           SELECT 1
           FROM rooms req_room
           WHERE req_room.id = sqlc.arg(room_id)::text
             AND req_room.tenant_id = g.tenant_id
             AND req_room.deleted_at IS NULL
             AND req_room.deletion_started_at IS NULL
             AND (req_room.side_chat_kind <> 'btw' OR req_room.owner_human_actor_id = a.id)
             AND COALESCE(req_room.parent_room_id, req_room.id) = access_room.id
         )
       )::boolean AS room_matches
FROM document_publication_groups g
JOIN actors a
  ON a.account_id = sqlc.arg(account_id)::text
 AND a.tenant_id = g.tenant_id
 AND a.kind = 'human'
JOIN rooms group_room
  ON group_room.id = g.room_id
 AND group_room.tenant_id = g.tenant_id
 AND group_room.deleted_at IS NULL
 AND group_room.deletion_started_at IS NULL
 AND (group_room.side_chat_kind <> 'btw' OR group_room.owner_human_actor_id = a.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(group_room.parent_room_id, group_room.id)
 AND access_room.tenant_id = group_room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = a.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = access_room.tenant_id
 AND member.actor_id = a.id
LEFT JOIN room_member_states rms
  ON rms.room_id = access_room.id
 AND rms.actor_id = a.id
 AND rms.participation_epoch_id = member.membership_epoch_id
 AND rms.left_at IS NOT NULL
WHERE g.id = sqlc.arg(publication_group_id)::text
  AND rms.room_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM enterprise_memberships em
    WHERE em.tenant_id = a.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
  );

-- name: ListIndexedDocumentPublicationGroupItems :many
SELECT item.document_id,
       item.document_version_id,
       item.relative_path,
       v.filename,
       v.media_type,
       v.size_bytes,
       item.excerpt,
       v.content_object_id,
       v.sha256
FROM document_publication_groups g
JOIN actors a
  ON a.account_id = sqlc.arg(account_id)::text
 AND a.tenant_id = g.tenant_id
 AND a.kind = 'human'
JOIN rooms group_room
  ON group_room.id = g.room_id
 AND group_room.tenant_id = g.tenant_id
 AND group_room.deleted_at IS NULL
 AND group_room.deletion_started_at IS NULL
 AND (group_room.side_chat_kind <> 'btw' OR group_room.owner_human_actor_id = a.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(group_room.parent_room_id, group_room.id)
 AND access_room.tenant_id = group_room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = a.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = access_room.tenant_id
 AND member.actor_id = a.id
LEFT JOIN room_member_states rms
  ON rms.room_id = access_room.id
 AND rms.actor_id = a.id
 AND rms.participation_epoch_id = member.membership_epoch_id
 AND rms.left_at IS NOT NULL
JOIN document_publication_group_items item
  ON item.publication_group_id = g.id
 AND item.tenant_id = g.tenant_id
JOIN documents d
  ON d.id = item.document_id AND d.tenant_id = item.tenant_id
JOIN document_versions v
  ON v.id = item.document_version_id
 AND v.tenant_id = item.tenant_id
 AND v.document_id = item.document_id
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access ON true
WHERE g.id = sqlc.arg(publication_group_id)::text
  AND rms.room_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM enterprise_memberships em
    WHERE em.tenant_id = a.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
  )
  AND d.status = 'active'
  AND access.tenant_id = d.tenant_id
  AND access.can_read
ORDER BY item.ordinal ASC
LIMIT sqlc.arg(item_limit)::integer;

-- name: ListLegacyDocumentPublicationGroupItemsByRoom :many
SELECT DISTINCT
       d.id AS document_id,
       v.id AS document_version_id,
       v.filename,
       v.media_type,
       v.size_bytes,
       v.content_object_id,
       v.sha256,
       v.created_by_actor_id,
       v.source_invocation_id
FROM actors a
JOIN rooms req_room
  ON req_room.id = sqlc.arg(room_id)::text
 AND req_room.tenant_id = a.tenant_id
 AND req_room.deleted_at IS NULL
 AND req_room.deletion_started_at IS NULL
 AND (req_room.side_chat_kind <> 'btw' OR req_room.owner_human_actor_id = a.id)
JOIN rooms access_room
  ON access_room.id = COALESCE(req_room.parent_room_id, req_room.id)
 AND access_room.tenant_id = req_room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = a.id)
JOIN active_room_members member
  ON member.room_id = access_room.id
 AND member.tenant_id = access_room.tenant_id
 AND member.actor_id = a.id
LEFT JOIN room_member_states rms
  ON rms.room_id = access_room.id
 AND rms.actor_id = a.id
 AND rms.participation_epoch_id = member.membership_epoch_id
 AND rms.left_at IS NOT NULL
JOIN document_context_bindings b
  ON b.tenant_id = a.tenant_id
 AND b.binding_kind = 'room'
 AND b.status = 'active'
 AND b.room_id IN (req_room.id, access_room.id)
JOIN documents d
  ON d.id = b.document_id AND d.tenant_id = b.tenant_id
JOIN document_versions v
  ON v.document_id = d.id AND v.tenant_id = d.tenant_id AND v.version_number = 1
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access ON true
WHERE a.account_id = sqlc.arg(account_id)::text
  AND a.kind = 'human'
  AND rms.room_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM enterprise_memberships em
    WHERE em.tenant_id = a.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
  )
  AND d.status = 'active'
  AND access.tenant_id = d.tenant_id
  AND access.can_read
  AND v.source = 'agent_publication'
  AND v.source_invocation_id LIKE 'message-tree:%'
  AND NOT EXISTS (
    SELECT 1
    FROM document_publication_group_items pgi
    WHERE pgi.tenant_id = d.tenant_id
      AND pgi.document_id = d.id
      AND pgi.document_version_id = v.id
  );

-- name: ListLegacyDocumentPublicationGroupItemsByAccount :many
SELECT d.id AS document_id,
       v.id AS document_version_id,
       v.filename,
       v.media_type,
       v.size_bytes,
       v.content_object_id,
       v.sha256,
       v.created_by_actor_id,
       v.source_invocation_id
FROM actors a
JOIN documents d
  ON d.tenant_id = a.tenant_id
JOIN document_versions v
  ON v.document_id = d.id AND v.tenant_id = d.tenant_id AND v.version_number = 1
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access ON true
WHERE a.account_id = sqlc.arg(account_id)::text
  AND a.kind = 'human'
  AND NOT EXISTS (
    SELECT 1 FROM enterprise_memberships em
    WHERE em.tenant_id = a.tenant_id
      AND em.status <> 'active'
      AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
  )
  AND d.status = 'active'
  AND access.tenant_id = d.tenant_id
  AND access.can_read
  AND v.source = 'agent_publication'
  AND v.source_invocation_id LIKE 'message-tree:%'
  AND NOT EXISTS (
    SELECT 1
    FROM document_publication_group_items pgi
    WHERE pgi.tenant_id = d.tenant_id
      AND pgi.document_id = d.id
      AND pgi.document_version_id = v.id
  );
