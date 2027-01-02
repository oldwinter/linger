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
-- Authorize the requested Room once, probe document_bindings_room_list_idx per
-- Room (avoiding tenant-wide scans on document_context_bindings), filter legacy
-- unindexed v1 agent_publication rows before access checks, and dispatch access
-- resolution via a hybrid gate (<= 64 inlined single-doc SQL to avoid PL/pgSQL
-- custom-plan re-plan overhead; > 64 single set-based batch call).
WITH authorized_room AS MATERIALIZED (
  SELECT a.tenant_id,
         req_room.id AS req_room_id,
         access_room.id AS access_room_id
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
  WHERE a.account_id = sqlc.arg(account_id)::text
    AND a.kind = 'human'
    AND rms.room_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM enterprise_memberships em
      WHERE em.tenant_id = a.tenant_id
        AND em.status <> 'active'
        AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
    )
),
bound_docs AS MATERIALIZED (
  SELECT ar.tenant_id, b.document_id
  FROM authorized_room ar
  JOIN document_context_bindings b
    ON b.room_id = ar.req_room_id
   AND b.binding_kind = 'room'
   AND b.status = 'active'
  UNION
  SELECT ar.tenant_id, b.document_id
  FROM authorized_room ar
  JOIN document_context_bindings b
    ON b.room_id = ar.access_room_id
   AND b.binding_kind = 'room'
   AND b.status = 'active'
  WHERE ar.access_room_id <> ar.req_room_id
),
raw_candidates AS MATERIALIZED (
  SELECT v.document_id,
         v.tenant_id,
         v.id AS document_version_id,
         v.filename,
         v.media_type,
         v.size_bytes,
         v.content_object_id,
         v.sha256,
         v.created_by_actor_id,
         v.source_invocation_id
  FROM bound_docs bd
  JOIN LATERAL (
    SELECT v.document_id,
           v.tenant_id,
           v.id,
           v.filename,
           v.media_type,
           v.size_bytes,
           v.content_object_id,
           v.sha256,
           v.created_by_actor_id,
           v.source_invocation_id
    FROM document_versions v
    WHERE v.document_id = bd.document_id
      AND v.tenant_id = bd.tenant_id
      AND v.version_number = 1
      AND v.source = 'agent_publication'
      AND v.source_invocation_id LIKE 'message-tree:%'
    LIMIT 1
  ) v ON true
),
unindexed_candidates AS MATERIALIZED (
  SELECT rc.document_id,
         rc.tenant_id,
         rc.document_version_id,
         rc.filename,
         rc.media_type,
         rc.size_bytes,
         rc.content_object_id,
         rc.sha256,
         rc.created_by_actor_id,
         rc.source_invocation_id
  FROM raw_candidates rc
  WHERE NOT EXISTS (
    SELECT 1
    FROM document_publication_group_items pgi
    WHERE pgi.tenant_id = rc.tenant_id
      AND pgi.document_id = rc.document_id
      AND pgi.document_version_id = rc.document_version_id
  )
),
candidates AS MATERIALIZED (
  SELECT uc.document_id,
         uc.tenant_id,
         uc.document_version_id,
         uc.filename,
         uc.media_type,
         uc.size_bytes,
         uc.content_object_id,
         uc.sha256,
         uc.created_by_actor_id,
         uc.source_invocation_id
  FROM unindexed_candidates uc
  JOIN LATERAL (
    SELECT 1
    FROM documents d
    WHERE d.id = uc.document_id
      AND d.tenant_id = uc.tenant_id
      AND d.status = 'active'
    LIMIT 1
  ) active_doc ON true
),
candidate_summary AS MATERIALIZED (
  SELECT count(*) AS cnt,
         array_agg(c.document_id) AS ids
  FROM candidates c
)
SELECT c.document_id,
       c.document_version_id,
       c.filename,
       c.media_type,
       c.size_bytes,
       c.content_object_id,
       c.sha256,
       c.created_by_actor_id,
       c.source_invocation_id
FROM (
  SELECT c.document_id,
         c.tenant_id,
         c.document_version_id,
         c.filename,
         c.media_type,
         c.size_bytes,
         c.content_object_id,
         c.sha256,
         c.created_by_actor_id,
         c.source_invocation_id
  FROM candidates c
  WHERE (SELECT cs.cnt BETWEEN 1 AND 64 FROM candidate_summary cs)
  LIMIT 64
) c
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, c.document_id) access ON true
WHERE access.tenant_id = c.tenant_id
  AND access.can_read
UNION ALL
SELECT c.document_id,
       c.document_version_id,
       c.filename,
       c.media_type,
       c.size_bytes,
       c.content_object_id,
       c.sha256,
       c.created_by_actor_id,
       c.source_invocation_id
FROM candidate_summary cs
CROSS JOIN LATERAL resolve_human_documents_access_v2(sqlc.arg(account_id)::text, cs.ids) access
JOIN candidates c
  ON c.document_id = access.document_id
 AND c.tenant_id = access.tenant_id
WHERE (SELECT cs2.cnt > 64 FROM candidate_summary cs2)
  AND cs.cnt > 64
  AND access.can_read;

-- name: ListLegacyDocumentPublicationGroupItemsByAccount :many
-- Filter unindexed legacy v1 agent_publication candidates before access checks
-- (with a <= 200 active-document small-tenant indexed fast path to avoid full
-- multi-tenant document_versions scans), then dispatch access resolution via a
-- hybrid gate (<= 64 inlined single-doc SQL capped with LIMIT 64 to prevent
-- JIT cost inflation; > 64 single set-based resolve_human_documents_access_v2).
WITH caller AS MATERIALIZED (
  SELECT a.id,
         a.tenant_id
  FROM actors a
  WHERE a.account_id = sqlc.arg(account_id)::text
    AND a.kind = 'human'
    AND NOT EXISTS (
      SELECT 1 FROM enterprise_memberships em
      WHERE em.tenant_id = a.tenant_id
        AND em.status <> 'active'
        AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
    )
),
tenant_doc_probe AS MATERIALIZED (
  SELECT d.id, d.tenant_id
  FROM caller a
  JOIN LATERAL (
    SELECT d.id, d.tenant_id
    FROM documents d
    WHERE d.tenant_id = a.tenant_id
      AND d.status = 'active'
    ORDER BY d.owner_actor_id, d.id
    LIMIT 201
  ) d ON true
),
tenant_size AS MATERIALIZED (
  SELECT (count(*) > 200) AS is_large_tenant
  FROM tenant_doc_probe
),
candidates AS MATERIALIZED (
  SELECT d.id AS document_id,
         d.tenant_id,
         v.id AS document_version_id,
         v.filename,
         v.media_type,
         v.size_bytes,
         v.content_object_id,
         v.sha256,
         v.created_by_actor_id,
         v.source_invocation_id
  FROM tenant_doc_probe d
  JOIN LATERAL (
    SELECT v.id,
           v.filename,
           v.media_type,
           v.size_bytes,
           v.content_object_id,
           v.sha256,
           v.created_by_actor_id,
           v.source_invocation_id
    FROM document_versions v
    WHERE v.document_id = d.id
      AND v.tenant_id = d.tenant_id
      AND v.version_number = 1
      AND v.source = 'agent_publication'
      AND v.source_invocation_id LIKE 'message-tree:%'
    LIMIT 1
  ) v ON true
  WHERE (SELECT NOT ts.is_large_tenant FROM tenant_size ts)
    AND NOT EXISTS (
      SELECT 1
      FROM document_publication_group_items pgi
      WHERE pgi.tenant_id = d.tenant_id
        AND pgi.document_id = d.id
        AND pgi.document_version_id = v.id
    )
  UNION ALL
  SELECT d.id AS document_id,
         d.tenant_id,
         v.id AS document_version_id,
         v.filename,
         v.media_type,
         v.size_bytes,
         v.content_object_id,
         v.sha256,
         v.created_by_actor_id,
         v.source_invocation_id
  FROM caller a
  JOIN documents d
    ON d.tenant_id = a.tenant_id
   AND d.status = 'active'
  JOIN document_versions v
    ON v.document_id = d.id
   AND v.tenant_id = d.tenant_id
   AND v.version_number = 1
  WHERE (SELECT ts.is_large_tenant FROM tenant_size ts)
    AND v.source = 'agent_publication'
    AND v.source_invocation_id LIKE 'message-tree:%'
    AND NOT EXISTS (
      SELECT 1
      FROM document_publication_group_items pgi
      WHERE pgi.tenant_id = d.tenant_id
        AND pgi.document_id = d.id
        AND pgi.document_version_id = v.id
    )
),
candidate_summary AS MATERIALIZED (
  SELECT count(*) AS cnt,
         array_agg(c.document_id) AS ids
  FROM candidates c
)
SELECT c.document_id,
       c.document_version_id,
       c.filename,
       c.media_type,
       c.size_bytes,
       c.content_object_id,
       c.sha256,
       c.created_by_actor_id,
       c.source_invocation_id
FROM (
  SELECT c.document_id,
         c.tenant_id,
         c.document_version_id,
         c.filename,
         c.media_type,
         c.size_bytes,
         c.content_object_id,
         c.sha256,
         c.created_by_actor_id,
         c.source_invocation_id
  FROM candidates c
  WHERE (SELECT cs.cnt BETWEEN 1 AND 64 FROM candidate_summary cs)
  LIMIT 64
) c
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, c.document_id) access ON true
WHERE access.tenant_id = c.tenant_id
  AND access.can_read
UNION ALL
SELECT c.document_id,
       c.document_version_id,
       c.filename,
       c.media_type,
       c.size_bytes,
       c.content_object_id,
       c.sha256,
       c.created_by_actor_id,
       c.source_invocation_id
FROM candidate_summary cs
CROSS JOIN LATERAL resolve_human_documents_access_v2(sqlc.arg(account_id)::text, cs.ids) access
JOIN candidates c
  ON c.document_id = access.document_id
 AND c.tenant_id = access.tenant_id
WHERE (SELECT cs2.cnt > 64 FROM candidate_summary cs2)
  AND cs.cnt > 64
  AND access.can_read;
