-- Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

-- name: ResolveGalleryHumanActor :one
SELECT actor.id
FROM actors actor
WHERE actor.account_id = sqlc.arg(account_id)::text
  AND actor.tenant_id = sqlc.arg(tenant_id)::text
  AND actor.kind = 'human';

-- name: ListLibraryGalleryImages :many
WITH accessible_images AS (
    SELECT DISTINCT ON (v.id)
        v.id AS document_version_id,
        d.id AS document_id,
        m.id AS message_id,
        m.room_id AS room_id,
        COALESCE(parent_room.name, r.name)::text AS room_name,
        COALESCE(r.parent_room_id, '')::text AS parent_room_id,
        COALESCE(NULLIF(v.filename, ''), d.title)::text AS filename,
        lower(split_part(v.media_type, ';', 1))::text AS media_type,
        v.size_bytes,
        v.sha256,
        v.image_width,
        v.image_height,
        CASE
            WHEN d.owner_actor_kind = 'agent' OR author.kind = 'agent' THEN 'generated'
            ELSE 'uploaded'
        END::text AS origin,
        author.id AS author_actor_id,
        author.kind AS author_actor_kind,
        author.display_name AS author_display_name,
        m.created_at AS created_at
    FROM messages m
    JOIN rooms r
      ON r.id = m.room_id
     AND r.tenant_id = m.tenant_id
     AND r.deletion_started_at IS NULL
     AND r.deleted_at IS NULL
    LEFT JOIN rooms parent_room
      ON parent_room.id = r.parent_room_id
     AND parent_room.tenant_id = r.tenant_id
    JOIN active_room_members arm
      ON arm.room_id = collaboration_membership_room_id(r.id)
     AND arm.tenant_id = m.tenant_id
     AND arm.actor_id = sqlc.arg(actor_id)::text
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) WITH ORDINALITY item(value, ordinality)
    JOIN documents d
      ON d.id = item.value->>'document_id'
     AND d.tenant_id = m.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    JOIN document_versions v
      ON v.id = item.value->>'document_version_id'
     AND v.tenant_id = m.tenant_id
     AND v.document_id = d.id
    JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
      ON access.tenant_id = m.tenant_id
     AND access.can_read
    LEFT JOIN gallery_hidden_items hidden
      ON hidden.account_id = sqlc.arg(account_id)::text
     AND hidden.tenant_id = m.tenant_id
     AND hidden.document_version_id = v.id
    WHERE m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND (
          r.parent_room_id IS NULL
          OR (parent_room.id IS NOT NULL AND parent_room.deletion_started_at IS NULL AND parent_room.deleted_at IS NULL)
      )
      AND (
          (NOT sqlc.arg(hidden_only)::boolean AND hidden.document_version_id IS NULL)
          OR (sqlc.arg(hidden_only)::boolean AND hidden.document_version_id IS NOT NULL)
      )
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = d.id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = v.id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(room_id_filter)::text = ''
          OR m.room_id = sqlc.arg(room_id_filter)::text
          OR r.parent_room_id = sqlc.arg(room_id_filter)::text
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (d.owner_actor_kind = 'agent' OR author.kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND d.owner_actor_kind <> 'agent'
              AND author.kind <> 'agent'
          )
      )
      AND (
          sqlc.arg(search_pattern)::text = ''
          OR v.filename ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR d.title ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR r.name ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR COALESCE(parent_room.name, '') ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
      )
    ORDER BY v.id, m.created_at DESC, m.id DESC
)
SELECT
    document_version_id,
    document_id,
    message_id,
    room_id,
    room_name,
    parent_room_id,
    filename,
    media_type,
    size_bytes,
    sha256,
    image_width,
    image_height,
    origin,
    author_actor_id,
    author_actor_kind,
    author_display_name,
    created_at
FROM accessible_images
WHERE (
    NOT sqlc.arg(has_cursor)::boolean
    OR (created_at, document_version_id) < (sqlc.arg(cursor_created_at)::timestamptz, sqlc.arg(cursor_version_id)::text)
)
ORDER BY created_at DESC, document_version_id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: CountLibraryGalleryImages :one
WITH accessible_images AS (
    SELECT DISTINCT v.id AS document_version_id
    FROM messages m
    JOIN rooms r
      ON r.id = m.room_id
     AND r.tenant_id = m.tenant_id
     AND r.deletion_started_at IS NULL
     AND r.deleted_at IS NULL
    LEFT JOIN rooms parent_room
      ON parent_room.id = r.parent_room_id
     AND parent_room.tenant_id = r.tenant_id
    JOIN active_room_members arm
      ON arm.room_id = collaboration_membership_room_id(r.id)
     AND arm.tenant_id = m.tenant_id
     AND arm.actor_id = sqlc.arg(actor_id)::text
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    JOIN documents d
      ON d.id = item.value->>'document_id'
     AND d.tenant_id = m.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    JOIN document_versions v
      ON v.id = item.value->>'document_version_id'
     AND v.tenant_id = m.tenant_id
     AND v.document_id = d.id
    JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
      ON access.tenant_id = m.tenant_id
     AND access.can_read
    LEFT JOIN gallery_hidden_items hidden
      ON hidden.account_id = sqlc.arg(account_id)::text
     AND hidden.tenant_id = m.tenant_id
     AND hidden.document_version_id = v.id
    WHERE m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND (
          r.parent_room_id IS NULL
          OR (parent_room.id IS NOT NULL AND parent_room.deletion_started_at IS NULL AND parent_room.deleted_at IS NULL)
      )
      AND (
          (NOT sqlc.arg(hidden_only)::boolean AND hidden.document_version_id IS NULL)
          OR (sqlc.arg(hidden_only)::boolean AND hidden.document_version_id IS NOT NULL)
      )
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = d.id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = v.id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(room_id_filter)::text = ''
          OR m.room_id = sqlc.arg(room_id_filter)::text
          OR r.parent_room_id = sqlc.arg(room_id_filter)::text
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (d.owner_actor_kind = 'agent' OR author.kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND d.owner_actor_kind <> 'agent'
              AND author.kind <> 'agent'
          )
      )
      AND (
          sqlc.arg(search_pattern)::text = ''
          OR v.filename ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR d.title ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR r.name ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR COALESCE(parent_room.name, '') ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
      )
)
SELECT count(*)::bigint FROM accessible_images;

-- name: ListLibraryGalleryRooms :many
WITH accessible_room_images AS (
    SELECT DISTINCT ON (v.id)
        COALESCE(r.parent_room_id, r.id)::text AS room_id,
        COALESCE(parent_room.name, r.name)::text AS room_name,
        v.id AS document_version_id,
        m.created_at AS created_at
    FROM messages m
    JOIN rooms r
      ON r.id = m.room_id
     AND r.tenant_id = m.tenant_id
     AND r.deletion_started_at IS NULL
     AND r.deleted_at IS NULL
    LEFT JOIN rooms parent_room
      ON parent_room.id = r.parent_room_id
     AND parent_room.tenant_id = r.tenant_id
    JOIN active_room_members arm
      ON arm.room_id = collaboration_membership_room_id(r.id)
     AND arm.tenant_id = m.tenant_id
     AND arm.actor_id = sqlc.arg(actor_id)::text
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    JOIN documents d
      ON d.id = item.value->>'document_id'
     AND d.tenant_id = m.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    JOIN document_versions v
      ON v.id = item.value->>'document_version_id'
     AND v.tenant_id = m.tenant_id
     AND v.document_id = d.id
    JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
      ON access.tenant_id = m.tenant_id
     AND access.can_read
    LEFT JOIN gallery_hidden_items hidden
      ON hidden.account_id = sqlc.arg(account_id)::text
     AND hidden.tenant_id = m.tenant_id
     AND hidden.document_version_id = v.id
    WHERE m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND (
          r.parent_room_id IS NULL
          OR (parent_room.id IS NOT NULL AND parent_room.deletion_started_at IS NULL AND parent_room.deleted_at IS NULL)
      )
      AND (
          (NOT sqlc.arg(hidden_only)::boolean AND hidden.document_version_id IS NULL)
          OR (sqlc.arg(hidden_only)::boolean AND hidden.document_version_id IS NOT NULL)
      )
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = d.id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = v.id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (d.owner_actor_kind = 'agent' OR author.kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND d.owner_actor_kind <> 'agent'
              AND author.kind <> 'agent'
          )
      )
    ORDER BY v.id, m.created_at DESC, m.id DESC
)
SELECT
    room_id,
    room_name,
    count(*)::bigint AS image_count
FROM accessible_room_images
GROUP BY room_id, room_name
ORDER BY max(created_at) DESC, room_id ASC;

-- name: CanHideGalleryDocumentVersion :one
SELECT (
    EXISTS (
        SELECT 1
        FROM document_versions v
        JOIN documents d
          ON d.id = v.document_id
         AND d.tenant_id = v.tenant_id
        JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
          ON access.tenant_id = v.tenant_id
         AND access.can_read
        WHERE v.id = sqlc.arg(document_version_id)::text
          AND v.tenant_id = sqlc.arg(tenant_id)::text
    )
    OR EXISTS (
        SELECT 1
        FROM gallery_hidden_items hidden
        WHERE hidden.account_id = sqlc.arg(account_id)::text
          AND hidden.tenant_id = sqlc.arg(tenant_id)::text
          AND hidden.document_version_id = sqlc.arg(document_version_id)::text
    )
)::boolean;

-- name: HideLibraryGalleryItem :exec
INSERT INTO gallery_hidden_items (account_id, tenant_id, document_version_id)
VALUES (
    sqlc.arg(account_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(document_version_id)::text
)
ON CONFLICT (account_id, tenant_id, document_version_id) DO NOTHING;

-- name: CountLibraryGalleryHiddenImages :one
SELECT count(DISTINCT v.id)::bigint
FROM gallery_hidden_items hidden
JOIN document_versions v
  ON v.id = hidden.document_version_id
 AND v.tenant_id = hidden.tenant_id
JOIN documents d
  ON d.id = v.document_id
 AND d.tenant_id = v.tenant_id
 AND d.status = 'active'
 AND d.purged_at IS NULL
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
  ON access.tenant_id = v.tenant_id
 AND access.can_read
WHERE hidden.account_id = sqlc.arg(account_id)::text
  AND hidden.tenant_id = sqlc.arg(tenant_id)::text
  AND lower(split_part(v.media_type, ';', 1)) IN (
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
      'image/avif'
  )
  AND lower(v.filename) NOT LIKE '%.svg'
  AND EXISTS (
      SELECT 1
      FROM messages m
      JOIN rooms r
        ON r.id = m.room_id
       AND r.tenant_id = m.tenant_id
       AND r.deletion_started_at IS NULL
       AND r.deleted_at IS NULL
      LEFT JOIN rooms parent_room
        ON parent_room.id = r.parent_room_id
       AND parent_room.tenant_id = r.tenant_id
      JOIN active_room_members arm
        ON arm.room_id = collaboration_membership_room_id(r.id)
       AND arm.tenant_id = m.tenant_id
       AND arm.actor_id = sqlc.arg(actor_id)::text
      JOIN actors author
        ON author.id = m.author_actor_id
       AND author.tenant_id = m.tenant_id
      WHERE m.tenant_id = v.tenant_id
        AND m.message_kind = 'conversation'
        AND m.attachments <> '[]'::jsonb
        AND (
            r.parent_room_id IS NULL
            OR (parent_room.id IS NOT NULL AND parent_room.deletion_started_at IS NULL AND parent_room.deleted_at IS NULL)
        )
        AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(m.attachments) item(value)
            WHERE item.value->>'document_id' = d.id
              AND item.value->>'document_version_id' = v.id
        )
        AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(m.segments) segment(value)
            WHERE segment.value->>'document_id' = d.id
              AND (
                  (segment.value->>'type' = 'file'
                   AND segment.value->>'document_version_id' = v.id)
                  OR (segment.value->>'type' = 'document'
                      AND segment.value->>'presentation' = 'card')
              )
        )
  );

-- name: CanRestoreGalleryDocumentVersion :one
SELECT EXISTS (
    SELECT 1
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
      ON access.tenant_id = v.tenant_id
     AND access.can_read
    WHERE v.id = sqlc.arg(document_version_id)::text
      AND v.tenant_id = sqlc.arg(tenant_id)::text
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
      AND EXISTS (
          SELECT 1
          FROM messages m
          JOIN rooms r
            ON r.id = m.room_id
           AND r.tenant_id = m.tenant_id
           AND r.deletion_started_at IS NULL
           AND r.deleted_at IS NULL
          LEFT JOIN rooms parent_room
            ON parent_room.id = r.parent_room_id
           AND parent_room.tenant_id = r.tenant_id
          JOIN active_room_members arm
            ON arm.room_id = collaboration_membership_room_id(r.id)
           AND arm.tenant_id = m.tenant_id
           AND arm.actor_id = sqlc.arg(actor_id)::text
          JOIN actors author
            ON author.id = m.author_actor_id
           AND author.tenant_id = m.tenant_id
          WHERE m.tenant_id = v.tenant_id
            AND m.message_kind = 'conversation'
            AND m.attachments <> '[]'::jsonb
            AND (
                r.parent_room_id IS NULL
                OR (parent_room.id IS NOT NULL AND parent_room.deletion_started_at IS NULL AND parent_room.deleted_at IS NULL)
            )
            AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements(m.attachments) item(value)
                WHERE item.value->>'document_id' = d.id
                  AND item.value->>'document_version_id' = v.id
            )
            AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements(m.segments) segment(value)
                WHERE segment.value->>'document_id' = d.id
                  AND (
                      (segment.value->>'type' = 'file'
                       AND segment.value->>'document_version_id' = v.id)
                      OR (segment.value->>'type' = 'document'
                          AND segment.value->>'presentation' = 'card')
                  )
            )
      )
)::boolean;

-- name: RestoreLibraryGalleryItem :execrows
DELETE FROM gallery_hidden_items
WHERE account_id = sqlc.arg(account_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND document_version_id = sqlc.arg(document_version_id)::text;

-- name: RestoreAllLibraryGalleryItems :one
WITH deleted AS (
    DELETE FROM gallery_hidden_items hidden
    WHERE hidden.account_id = sqlc.arg(account_id)::text
      AND hidden.tenant_id = sqlc.arg(tenant_id)::text
    RETURNING hidden.document_version_id
)
SELECT count(DISTINCT v.id)::bigint
FROM deleted del
JOIN document_versions v
  ON v.id = del.document_version_id
 AND v.tenant_id = sqlc.arg(tenant_id)::text
JOIN documents d
  ON d.id = v.document_id
 AND d.tenant_id = v.tenant_id
 AND d.status = 'active'
 AND d.purged_at IS NULL
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
  ON access.tenant_id = v.tenant_id
 AND access.can_read
WHERE lower(split_part(v.media_type, ';', 1)) IN (
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/avif'
)
  AND lower(v.filename) NOT LIKE '%.svg'
  AND EXISTS (
      SELECT 1
      FROM messages m
      JOIN rooms r
        ON r.id = m.room_id
       AND r.tenant_id = m.tenant_id
       AND r.deletion_started_at IS NULL
       AND r.deleted_at IS NULL
      LEFT JOIN rooms parent_room
        ON parent_room.id = r.parent_room_id
       AND parent_room.tenant_id = r.tenant_id
      JOIN active_room_members arm
        ON arm.room_id = collaboration_membership_room_id(r.id)
       AND arm.tenant_id = m.tenant_id
       AND arm.actor_id = sqlc.arg(actor_id)::text
      JOIN actors author
        ON author.id = m.author_actor_id
       AND author.tenant_id = m.tenant_id
      WHERE m.tenant_id = v.tenant_id
        AND m.message_kind = 'conversation'
        AND m.attachments <> '[]'::jsonb
        AND (
            r.parent_room_id IS NULL
            OR (parent_room.id IS NOT NULL AND parent_room.deletion_started_at IS NULL AND parent_room.deleted_at IS NULL)
        )
        AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(m.attachments) item(value)
            WHERE item.value->>'document_id' = d.id
              AND item.value->>'document_version_id' = v.id
        )
        AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(m.segments) segment(value)
            WHERE segment.value->>'document_id' = d.id
              AND (
                  (segment.value->>'type' = 'file'
                   AND segment.value->>'document_version_id' = v.id)
                  OR (segment.value->>'type' = 'document'
                      AND segment.value->>'presentation' = 'card')
              )
        )
  );

-- name: ClearLibraryGalleryItems :execrows
INSERT INTO gallery_hidden_items (account_id, tenant_id, document_version_id)
SELECT DISTINCT
    sqlc.arg(account_id)::text,
    sqlc.arg(tenant_id)::text,
    v.id
FROM messages m
JOIN rooms r
  ON r.id = m.room_id
 AND r.tenant_id = m.tenant_id
 AND r.deletion_started_at IS NULL
 AND r.deleted_at IS NULL
LEFT JOIN rooms parent_room
  ON parent_room.id = r.parent_room_id
 AND parent_room.tenant_id = r.tenant_id
JOIN active_room_members arm
  ON arm.room_id = collaboration_membership_room_id(r.id)
 AND arm.tenant_id = m.tenant_id
 AND arm.actor_id = sqlc.arg(actor_id)::text
JOIN actors author
  ON author.id = m.author_actor_id
 AND author.tenant_id = m.tenant_id
CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
JOIN documents d
  ON d.id = item.value->>'document_id'
 AND d.tenant_id = m.tenant_id
 AND d.status = 'active'
 AND d.purged_at IS NULL
JOIN document_versions v
  ON v.id = item.value->>'document_version_id'
 AND v.tenant_id = m.tenant_id
 AND v.document_id = d.id
JOIN LATERAL resolve_human_document_access_v2(sqlc.arg(account_id)::text, d.id) access
  ON access.tenant_id = m.tenant_id
 AND access.can_read
LEFT JOIN gallery_hidden_items hidden
  ON hidden.account_id = sqlc.arg(account_id)::text
 AND hidden.tenant_id = m.tenant_id
 AND hidden.document_version_id = v.id
WHERE m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.message_kind = 'conversation'
  AND m.attachments <> '[]'::jsonb
  AND (
      r.parent_room_id IS NULL
      OR (parent_room.id IS NOT NULL AND parent_room.deletion_started_at IS NULL AND parent_room.deleted_at IS NULL)
  )
  AND hidden.document_version_id IS NULL
  AND lower(split_part(v.media_type, ';', 1)) IN (
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
      'image/avif'
  )
  AND lower(v.filename) NOT LIKE '%.svg'
  AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(m.segments) segment(value)
      WHERE segment.value->>'document_id' = d.id
        AND (
            (segment.value->>'type' = 'file'
             AND segment.value->>'document_version_id' = v.id)
            OR (segment.value->>'type' = 'document'
                AND segment.value->>'presentation' = 'card')
        )
  )
  AND (
      sqlc.arg(room_id_filter)::text = ''
      OR m.room_id = sqlc.arg(room_id_filter)::text
      OR r.parent_room_id = sqlc.arg(room_id_filter)::text
  )
  AND (
      sqlc.arg(origin_filter)::text = 'all'
      OR (
          sqlc.arg(origin_filter)::text = 'generated'
          AND (d.owner_actor_kind = 'agent' OR author.kind = 'agent')
      )
      OR (
          sqlc.arg(origin_filter)::text = 'uploaded'
          AND d.owner_actor_kind <> 'agent'
          AND author.kind <> 'agent'
      )
  )
ON CONFLICT (account_id, tenant_id, document_version_id) DO NOTHING;
