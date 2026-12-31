-- Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

-- name: ResolveGalleryHumanActor :one
SELECT actor.id
FROM actors actor
WHERE actor.account_id = sqlc.arg(account_id)::text
  AND actor.tenant_id = sqlc.arg(tenant_id)::text
  AND actor.kind = 'human'
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = actor.tenant_id
        AND em.status <> 'active'
        AND (
            em.actor_id = actor.id
            OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
        )
  );

-- name: ListLibraryGalleryImages :many
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id,
        access_room.name AS root_room_name
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT
        prr.root_room_id AS room_id,
        prr.root_room_name AS raw_room_name,
        prr.root_room_id::text AS group_room_id,
        prr.root_room_name::text AS display_room_name,
        ''::text AS parent_room_id,
        ''::text AS parent_room_name
    FROM participating_root_rooms prr
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR prr.root_room_id = sqlc.arg(room_id_filter)::text
    UNION ALL
    SELECT
        child.id AS room_id,
        child.name AS raw_room_name,
        prr.root_room_id::text AS group_room_id,
        prr.root_room_name::text AS display_room_name,
        prr.root_room_id::text AS parent_room_id,
        prr.root_room_name::text AS parent_room_name
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR child.id = sqlc.arg(room_id_filter)::text
       OR child.parent_room_id = sqlc.arg(room_id_filter)::text
),
hidden_versions AS MATERIALIZED (
    SELECT hidden.document_version_id
    FROM gallery_hidden_items hidden
    WHERE hidden.account_id = sqlc.arg(account_id)::text
      AND hidden.tenant_id = sqlc.arg(tenant_id)::text
),
message_attachments AS MATERIALIZED (
    SELECT
        m.id AS message_id,
        m.tenant_id,
        m.room_id,
        ar.raw_room_name,
        ar.group_room_id,
        ar.display_room_name,
        ar.parent_room_id,
        ar.parent_room_name,
        m.created_at,
        m.segments,
        author.id AS author_actor_id,
        author.kind AS author_actor_kind,
        author.display_name AS author_display_name,
        item.value->>'document_id' AS document_id,
        item.value->>'document_version_id' AS document_version_id
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    WHERE (NOT sqlc.arg(hidden_only)::boolean OR EXISTS (SELECT 1 FROM hidden_versions))
      AND m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
),
filtered_versions AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        v.document_id,
        v.filename,
        lower(split_part(v.media_type, ';', 1))::text AS media_type,
        v.size_bytes,
        v.sha256,
        v.image_width,
        v.image_height,
        d.title AS document_title,
        d.owner_actor_id AS document_owner_actor_id,
        d.owner_actor_kind AS document_owner_actor_kind
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    LEFT JOIN hidden_versions hv
      ON hv.document_version_id = v.id
    WHERE (NOT sqlc.arg(hidden_only)::boolean OR EXISTS (SELECT 1 FROM hidden_versions))
      AND v.tenant_id = sqlc.arg(tenant_id)::text
      AND (
          (NOT sqlc.arg(hidden_only)::boolean AND hv.document_version_id IS NULL)
          OR (sqlc.arg(hidden_only)::boolean AND hv.document_version_id IS NOT NULL)
      )
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
),
candidate_rows AS MATERIALIZED (
    SELECT DISTINCT ON (fv.document_version_id)
        fv.document_version_id,
        fv.document_id,
        (
            fv.document_owner_actor_id = p.id
            OR (
                fv.document_owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = fv.document_owner_actor_id
                )
            )
        ) AS is_directly_accessible,
        ma.message_id,
        ma.room_id,
        ma.group_room_id,
        ma.display_room_name AS room_name,
        ma.parent_room_id,
        COALESCE(NULLIF(fv.filename, ''), fv.document_title)::text AS filename,
        fv.media_type,
        fv.size_bytes,
        fv.sha256,
        fv.image_width,
        fv.image_height,
        CASE
            WHEN fv.document_owner_actor_kind = 'agent' OR ma.author_actor_kind = 'agent' THEN 'generated'
            ELSE 'uploaded'
        END::text AS origin,
        ma.author_actor_id,
        ma.author_actor_kind,
        ma.author_display_name,
        ma.created_at
    FROM message_attachments ma
    JOIN principal p ON true
    JOIN filtered_versions fv
      ON fv.document_version_id = ma.document_version_id
     AND fv.document_id = ma.document_id
    WHERE EXISTS (
          SELECT 1
          FROM jsonb_array_elements(ma.segments) segment(value)
          WHERE segment.value->>'document_id' = fv.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = fv.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (fv.document_owner_actor_kind = 'agent' OR ma.author_actor_kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND fv.document_owner_actor_kind <> 'agent'
              AND ma.author_actor_kind <> 'agent'
          )
      )
      AND (
          sqlc.arg(search_pattern)::text = ''
          OR fv.filename ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR fv.document_title ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR ma.raw_room_name ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR ma.parent_room_name ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
      )
    ORDER BY fv.document_version_id, ma.created_at DESC, ma.message_id DESC
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT cr.document_id
    FROM candidate_rows cr
    WHERE NOT cr.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
),
accessible_images AS (
    SELECT cr.*
    FROM candidate_rows cr
    WHERE cr.is_directly_accessible
       OR EXISTS (
           SELECT 1
           FROM granted_unchecked_docs gud
           WHERE gud.document_id = cr.document_id
       )
),
paged AS (
    SELECT
        ai.document_version_id,
        ai.document_id,
        ai.message_id,
        ai.room_id,
        ai.room_name,
        ai.parent_room_id,
        ai.filename,
        ai.media_type,
        ai.size_bytes,
        ai.sha256,
        ai.image_width,
        ai.image_height,
        ai.origin,
        ai.author_actor_id,
        ai.author_actor_kind,
        ai.author_display_name,
        ai.created_at
    FROM accessible_images ai
    WHERE (
        NOT sqlc.arg(has_cursor)::boolean
        OR (ai.created_at, ai.document_version_id) < (sqlc.arg(cursor_created_at)::timestamptz, sqlc.arg(cursor_version_id)::text)
    )
    ORDER BY ai.created_at DESC, ai.document_version_id DESC
    LIMIT sqlc.arg(page_limit)::int
),
numbered_page AS (
    SELECT
        paged.*,
        row_number() OVER (ORDER BY paged.created_at DESC, paged.document_version_id DESC) AS row_num
    FROM paged
)
SELECT
    numbered_page.document_version_id,
    numbered_page.document_id,
    numbered_page.message_id,
    numbered_page.room_id,
    numbered_page.room_name,
    numbered_page.parent_room_id,
    numbered_page.filename,
    numbered_page.media_type,
    numbered_page.size_bytes,
    numbered_page.sha256,
    numbered_page.image_width,
    numbered_page.image_height,
    numbered_page.origin,
    numbered_page.author_actor_id,
    numbered_page.author_actor_kind,
    numbered_page.author_display_name,
    numbered_page.created_at,
    CASE
        WHEN numbered_page.row_num = 1 THEN (SELECT count(*)::bigint FROM accessible_images)
        ELSE 0::bigint
    END::bigint AS total_count,
    CASE
        WHEN numbered_page.row_num = 1 AND sqlc.arg(include_rooms)::boolean THEN COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'room_id', room_summary.group_room_id,
                        'room_name', room_summary.room_name,
                        'image_count', room_summary.image_count
                    )
                    ORDER BY room_summary.latest_created_at DESC, room_summary.group_room_id ASC
                )
                FROM (
                    SELECT
                        ai.group_room_id,
                        ai.room_name,
                        count(*)::bigint AS image_count,
                        max(ai.created_at) AS latest_created_at
                    FROM accessible_images ai
                    GROUP BY ai.group_room_id, ai.room_name
                ) room_summary
            ),
            '[]'::jsonb
        )
        ELSE '[]'::jsonb
    END::jsonb AS rooms_json
FROM numbered_page
ORDER BY numbered_page.row_num ASC;

-- name: CountLibraryGalleryImages :one
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id,
        access_room.name AS root_room_name
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT
        prr.root_room_id AS room_id,
        prr.root_room_name AS raw_room_name,
        ''::text AS parent_room_name
    FROM participating_root_rooms prr
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR prr.root_room_id = sqlc.arg(room_id_filter)::text
    UNION ALL
    SELECT
        child.id AS room_id,
        child.name AS raw_room_name,
        prr.root_room_name::text AS parent_room_name
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR child.id = sqlc.arg(room_id_filter)::text
       OR child.parent_room_id = sqlc.arg(room_id_filter)::text
),
hidden_versions AS MATERIALIZED (
    SELECT hidden.document_version_id
    FROM gallery_hidden_items hidden
    WHERE hidden.account_id = sqlc.arg(account_id)::text
      AND hidden.tenant_id = sqlc.arg(tenant_id)::text
),
message_attachments AS MATERIALIZED (
    SELECT
        m.tenant_id,
        ar.raw_room_name,
        ar.parent_room_name,
        m.segments,
        author.kind AS author_actor_kind,
        item.value->>'document_id' AS document_id,
        item.value->>'document_version_id' AS document_version_id
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    WHERE (NOT sqlc.arg(hidden_only)::boolean OR EXISTS (SELECT 1 FROM hidden_versions))
      AND m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
),
filtered_versions AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        v.document_id,
        v.filename,
        d.title AS document_title,
        d.owner_actor_id AS document_owner_actor_id,
        d.owner_actor_kind AS document_owner_actor_kind
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    LEFT JOIN hidden_versions hv
      ON hv.document_version_id = v.id
    WHERE (NOT sqlc.arg(hidden_only)::boolean OR EXISTS (SELECT 1 FROM hidden_versions))
      AND v.tenant_id = sqlc.arg(tenant_id)::text
      AND (
          (NOT sqlc.arg(hidden_only)::boolean AND hv.document_version_id IS NULL)
          OR (sqlc.arg(hidden_only)::boolean AND hv.document_version_id IS NOT NULL)
      )
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
),
candidate_rows AS MATERIALIZED (
    SELECT DISTINCT
        fv.document_version_id,
        fv.document_id,
        (
            fv.document_owner_actor_id = p.id
            OR (
                fv.document_owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = fv.document_owner_actor_id
                )
            )
        ) AS is_directly_accessible
    FROM message_attachments ma
    JOIN principal p ON true
    JOIN filtered_versions fv
      ON fv.document_version_id = ma.document_version_id
     AND fv.document_id = ma.document_id
    WHERE EXISTS (
          SELECT 1
          FROM jsonb_array_elements(ma.segments) segment(value)
          WHERE segment.value->>'document_id' = fv.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = fv.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (fv.document_owner_actor_kind = 'agent' OR ma.author_actor_kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND fv.document_owner_actor_kind <> 'agent'
              AND ma.author_actor_kind <> 'agent'
          )
      )
      AND (
          sqlc.arg(search_pattern)::text = ''
          OR fv.filename ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR fv.document_title ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR ma.raw_room_name ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
          OR ma.parent_room_name ILIKE sqlc.arg(search_pattern)::text ESCAPE '\'
      )
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT cr.document_id
    FROM candidate_rows cr
    WHERE NOT cr.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
)
SELECT count(*)::bigint
FROM candidate_rows cr
WHERE cr.is_directly_accessible
   OR EXISTS (
       SELECT 1
       FROM granted_unchecked_docs gud
       WHERE gud.document_id = cr.document_id
   );

-- name: ListLibraryGalleryRooms :many
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id,
        access_room.name AS root_room_name
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT
        prr.root_room_id AS room_id,
        prr.root_room_id::text AS group_room_id,
        prr.root_room_name::text AS display_room_name
    FROM participating_root_rooms prr
    UNION ALL
    SELECT
        child.id AS room_id,
        prr.root_room_id::text AS group_room_id,
        prr.root_room_name::text AS display_room_name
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
hidden_versions AS MATERIALIZED (
    SELECT hidden.document_version_id
    FROM gallery_hidden_items hidden
    WHERE hidden.account_id = sqlc.arg(account_id)::text
      AND hidden.tenant_id = sqlc.arg(tenant_id)::text
),
message_attachments AS MATERIALIZED (
    SELECT
        m.id AS message_id,
        m.tenant_id,
        ar.group_room_id,
        ar.display_room_name,
        m.created_at,
        m.segments,
        author.kind AS author_actor_kind,
        item.value->>'document_id' AS document_id,
        item.value->>'document_version_id' AS document_version_id
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    WHERE (NOT sqlc.arg(hidden_only)::boolean OR EXISTS (SELECT 1 FROM hidden_versions))
      AND m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
),
filtered_versions AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        v.document_id,
        d.owner_actor_id AS document_owner_actor_id,
        d.owner_actor_kind AS document_owner_actor_kind
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    LEFT JOIN hidden_versions hv
      ON hv.document_version_id = v.id
    WHERE (NOT sqlc.arg(hidden_only)::boolean OR EXISTS (SELECT 1 FROM hidden_versions))
      AND v.tenant_id = sqlc.arg(tenant_id)::text
      AND (
          (NOT sqlc.arg(hidden_only)::boolean AND hv.document_version_id IS NULL)
          OR (sqlc.arg(hidden_only)::boolean AND hv.document_version_id IS NOT NULL)
      )
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
),
candidate_rows AS MATERIALIZED (
    SELECT DISTINCT ON (fv.document_version_id)
        ma.group_room_id AS room_id,
        ma.display_room_name AS room_name,
        fv.document_version_id,
        fv.document_id,
        (
            fv.document_owner_actor_id = p.id
            OR (
                fv.document_owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = fv.document_owner_actor_id
                )
            )
        ) AS is_directly_accessible,
        ma.created_at
    FROM message_attachments ma
    JOIN principal p ON true
    JOIN filtered_versions fv
      ON fv.document_version_id = ma.document_version_id
     AND fv.document_id = ma.document_id
    WHERE EXISTS (
          SELECT 1
          FROM jsonb_array_elements(ma.segments) segment(value)
          WHERE segment.value->>'document_id' = fv.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = fv.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (fv.document_owner_actor_kind = 'agent' OR ma.author_actor_kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND fv.document_owner_actor_kind <> 'agent'
              AND ma.author_actor_kind <> 'agent'
          )
      )
    ORDER BY fv.document_version_id, ma.created_at DESC, ma.message_id DESC
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT cr.document_id
    FROM candidate_rows cr
    WHERE NOT cr.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
)
SELECT
    cr.room_id,
    cr.room_name,
    count(*)::bigint AS image_count
FROM candidate_rows cr
WHERE cr.is_directly_accessible
   OR EXISTS (
       SELECT 1
       FROM granted_unchecked_docs gud
       WHERE gud.document_id = cr.document_id
   )
GROUP BY cr.room_id, cr.room_name
ORDER BY max(cr.created_at) DESC, cr.room_id ASC;

-- name: GetLibraryGalleryItemState :one
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
target_version AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        d.id AS document_id,
        COALESCE(NULLIF(v.filename, ''), d.title)::text AS filename,
        d.tenant_id,
        d.owner_actor_id,
        d.owner_actor_kind
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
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
),
accessible_target AS MATERIALIZED (
    SELECT
        tv.document_version_id,
        tv.document_id,
        tv.filename,
        tv.tenant_id
    FROM target_version tv
    JOIN principal p
      ON p.tenant_id = tv.tenant_id
    WHERE tv.owner_actor_id = p.id
       OR (
           tv.owner_actor_kind = 'agent'
           AND EXISTS (
               SELECT 1
               FROM agent_registrations reg
               WHERE reg.actor_id = tv.owner_actor_id
                 AND reg.tenant_id = tv.tenant_id
                 AND COALESCE(
                     reg.user_artifact_owner_actor_id,
                     reg.represented_human_actor_id,
                     reg.created_by_actor_id
                 ) = p.id
           )
       )
       OR EXISTS (
           SELECT 1
           FROM document_direct_collaborators collab
           WHERE collab.document_id = tv.document_id
             AND collab.tenant_id = tv.tenant_id
             AND collab.target_actor_id = p.id
             AND collab.status = 'active'
       )
       OR EXISTS (
           SELECT 1
           FROM document_context_bindings binding
           JOIN rooms room
             ON room.id = binding.room_id
            AND room.tenant_id = binding.tenant_id
            AND room.deleted_at IS NULL
            AND room.deletion_started_at IS NULL
            AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = p.id)
           JOIN rooms access_room
             ON access_room.id = COALESCE(room.parent_room_id, room.id)
            AND access_room.tenant_id = binding.tenant_id
            AND access_room.parent_room_id IS NULL
            AND access_room.deleted_at IS NULL
            AND access_room.deletion_started_at IS NULL
            AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
           JOIN active_room_members member
             ON member.room_id = access_room.id
            AND member.tenant_id = binding.tenant_id
            AND member.actor_id = p.id
           LEFT JOIN room_member_states rms
             ON rms.room_id = access_room.id
            AND rms.actor_id = p.id
            AND rms.participation_epoch_id = member.membership_epoch_id
            AND rms.left_at IS NOT NULL
           WHERE binding.document_id = tv.document_id
             AND binding.tenant_id = tv.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
             AND rms.room_id IS NULL
       )
       OR EXISTS (
           SELECT 1
           FROM document_context_bindings binding
           JOIN work_items item
             ON item.id = binding.work_item_id
            AND item.tenant_id = binding.tenant_id
           WHERE binding.document_id = tv.document_id
             AND binding.tenant_id = tv.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'
             AND (
                 item.created_by_actor_id = p.id
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_assignments assignment
                     WHERE assignment.work_item_id = item.id
                       AND assignment.tenant_id = item.tenant_id
                       AND assignment.actor_id = p.id
                 )
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_description_references reference
                     WHERE reference.work_item_id = item.id
                       AND reference.tenant_id = item.tenant_id
                       AND reference.actor_id = p.id
                 )
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_comment_references reference
                     WHERE reference.work_item_id = item.id
                       AND reference.tenant_id = item.tenant_id
                       AND reference.actor_id = p.id
                 )
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_access_grants grant_row
                     WHERE grant_row.work_item_id = item.id
                       AND grant_row.tenant_id = item.tenant_id
                       AND grant_row.actor_id = p.id
                 )
             )
       )
       OR EXISTS (
           SELECT 1
           FROM document_context_bindings binding
           JOIN personal_wikis wiki
             ON wiki.id = binding.wiki_id
            AND wiki.tenant_id = binding.tenant_id
            AND wiki.deleted_at IS NULL
            AND wiki.owner_actor_id = p.id
           WHERE binding.document_id = tv.document_id
             AND binding.tenant_id = tv.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
       )
)
SELECT
    at.document_version_id,
    at.document_id,
    at.filename,
    EXISTS (
        SELECT 1
        FROM gallery_hidden_items hidden
        WHERE hidden.account_id = sqlc.arg(account_id)::text
          AND hidden.tenant_id = at.tenant_id
          AND hidden.document_version_id = at.document_version_id
    )::boolean AS is_hidden
FROM accessible_target at
WHERE EXISTS (
    SELECT 1
    FROM messages m
    JOIN principal p
      ON p.tenant_id = m.tenant_id
     AND p.id = sqlc.arg(actor_id)::text
    JOIN rooms r
      ON r.id = m.room_id
     AND r.tenant_id = m.tenant_id
     AND r.deletion_started_at IS NULL
     AND r.deleted_at IS NULL
     AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = p.id)
    JOIN rooms access_room
      ON access_room.id = COALESCE(r.parent_room_id, r.id)
     AND access_room.tenant_id = r.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deletion_started_at IS NULL
     AND access_room.deleted_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    JOIN active_room_members arm
      ON arm.room_id = access_room.id
     AND arm.tenant_id = m.tenant_id
     AND arm.actor_id = p.id
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    WHERE m.tenant_id = at.tenant_id
      AND rms.room_id IS NULL
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.attachments) item(value)
          WHERE item.value->>'document_id' = at.document_id
            AND item.value->>'document_version_id' = at.document_version_id
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = at.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = at.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
);

-- name: GetLibraryGalleryAccessibleRoomName :one
SELECT access_room.name::text AS room_name
FROM rooms r
JOIN rooms access_room
  ON access_room.id = COALESCE(r.parent_room_id, r.id)
 AND access_room.tenant_id = r.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deletion_started_at IS NULL
 AND access_room.deleted_at IS NULL
JOIN active_room_members arm
  ON arm.room_id = access_room.id
 AND arm.tenant_id = r.tenant_id
 AND arm.actor_id = sqlc.arg(actor_id)::text
JOIN actors actor
  ON actor.id = arm.actor_id
 AND actor.tenant_id = arm.tenant_id
 AND actor.kind = 'human'
LEFT JOIN room_member_states rms
  ON rms.room_id = access_room.id
 AND rms.actor_id = actor.id
 AND rms.participation_epoch_id = arm.membership_epoch_id
 AND rms.left_at IS NOT NULL
WHERE r.id = sqlc.arg(room_id)::text
  AND r.tenant_id = sqlc.arg(tenant_id)::text
  AND r.deletion_started_at IS NULL
  AND r.deleted_at IS NULL
  AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = actor.id)
  AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = actor.id)
  AND rms.room_id IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = actor.tenant_id
        AND em.status <> 'active'
        AND (
            em.actor_id = actor.id
            OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
        )
  );

-- name: HideLibraryGalleryItem :exec
INSERT INTO gallery_hidden_items (account_id, tenant_id, document_version_id)
SELECT
    sqlc.arg(account_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(document_version_id)::text
WHERE EXISTS (
    SELECT 1
    FROM actors actor
    WHERE actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.account_id = sqlc.arg(account_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
)
ON CONFLICT (account_id, tenant_id, document_version_id) DO NOTHING;

-- name: CountLibraryGalleryHiddenImages :one
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
hidden_candidates AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        d.id AS document_id,
        (
            d.owner_actor_id = p.id
            OR (
                d.owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = d.owner_actor_id
                )
            )
        ) AS is_directly_accessible
    FROM gallery_hidden_items hidden
    JOIN principal p
      ON p.tenant_id = hidden.tenant_id
    JOIN document_versions v
      ON v.id = hidden.document_version_id
     AND v.tenant_id = hidden.tenant_id
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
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
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE EXISTS (SELECT 1 FROM hidden_candidates)
      AND p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    UNION ALL
    SELECT child.id AS room_id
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
matched_hidden AS MATERIALIZED (
    SELECT DISTINCT
        hc.document_version_id,
        hc.document_id,
        hc.is_directly_accessible
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    JOIN hidden_candidates hc
      ON hc.document_id = item.value->>'document_id'
     AND hc.document_version_id = item.value->>'document_version_id'
    WHERE EXISTS (SELECT 1 FROM hidden_candidates)
      AND m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = hc.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = hc.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT mh.document_id
    FROM matched_hidden mh
    WHERE NOT mh.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
)
SELECT count(*)::bigint
FROM matched_hidden mh
WHERE mh.is_directly_accessible
   OR EXISTS (
       SELECT 1
       FROM granted_unchecked_docs gud
       WHERE gud.document_id = mh.document_id
   );

-- name: CanRestoreGalleryDocumentVersion :one
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
target_version AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        d.id AS document_id,
        d.tenant_id,
        d.owner_actor_id,
        d.owner_actor_kind
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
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
),
accessible_target AS MATERIALIZED (
    SELECT tv.document_version_id, tv.document_id, tv.tenant_id
    FROM target_version tv
    JOIN principal p
      ON p.tenant_id = tv.tenant_id
    WHERE tv.owner_actor_id = p.id
       OR (
           tv.owner_actor_kind = 'agent'
           AND EXISTS (
               SELECT 1
               FROM agent_registrations reg
               WHERE reg.actor_id = tv.owner_actor_id
                 AND reg.tenant_id = tv.tenant_id
                 AND COALESCE(
                     reg.user_artifact_owner_actor_id,
                     reg.represented_human_actor_id,
                     reg.created_by_actor_id
                 ) = p.id
           )
       )
       OR EXISTS (
           SELECT 1
           FROM document_direct_collaborators collab
           WHERE collab.document_id = tv.document_id
             AND collab.tenant_id = tv.tenant_id
             AND collab.target_actor_id = p.id
             AND collab.status = 'active'
       )
       OR EXISTS (
           SELECT 1
           FROM document_context_bindings binding
           JOIN rooms room
             ON room.id = binding.room_id
            AND room.tenant_id = binding.tenant_id
            AND room.deleted_at IS NULL
            AND room.deletion_started_at IS NULL
            AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = p.id)
           JOIN rooms access_room
             ON access_room.id = COALESCE(room.parent_room_id, room.id)
            AND access_room.tenant_id = binding.tenant_id
            AND access_room.parent_room_id IS NULL
            AND access_room.deleted_at IS NULL
            AND access_room.deletion_started_at IS NULL
            AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
           JOIN active_room_members member
             ON member.room_id = access_room.id
            AND member.tenant_id = binding.tenant_id
            AND member.actor_id = p.id
           LEFT JOIN room_member_states rms
             ON rms.room_id = access_room.id
            AND rms.actor_id = p.id
            AND rms.participation_epoch_id = member.membership_epoch_id
            AND rms.left_at IS NOT NULL
           WHERE binding.document_id = tv.document_id
             AND binding.tenant_id = tv.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
             AND rms.room_id IS NULL
       )
       OR EXISTS (
           SELECT 1
           FROM document_context_bindings binding
           JOIN work_items item
             ON item.id = binding.work_item_id
            AND item.tenant_id = binding.tenant_id
           WHERE binding.document_id = tv.document_id
             AND binding.tenant_id = tv.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'
             AND (
                 item.created_by_actor_id = p.id
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_assignments assignment
                     WHERE assignment.work_item_id = item.id
                       AND assignment.tenant_id = item.tenant_id
                       AND assignment.actor_id = p.id
                 )
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_description_references reference
                     WHERE reference.work_item_id = item.id
                       AND reference.tenant_id = item.tenant_id
                       AND reference.actor_id = p.id
                 )
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_comment_references reference
                     WHERE reference.work_item_id = item.id
                       AND reference.tenant_id = item.tenant_id
                       AND reference.actor_id = p.id
                 )
                 OR EXISTS (
                     SELECT 1
                     FROM work_item_access_grants grant_row
                     WHERE grant_row.work_item_id = item.id
                       AND grant_row.tenant_id = item.tenant_id
                       AND grant_row.actor_id = p.id
                 )
             )
       )
       OR EXISTS (
           SELECT 1
           FROM document_context_bindings binding
           JOIN personal_wikis wiki
             ON wiki.id = binding.wiki_id
            AND wiki.tenant_id = binding.tenant_id
            AND wiki.deleted_at IS NULL
            AND wiki.owner_actor_id = p.id
           WHERE binding.document_id = tv.document_id
             AND binding.tenant_id = tv.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
       )
)
SELECT EXISTS (
    SELECT 1
    FROM accessible_target at
    JOIN messages m
      ON m.tenant_id = at.tenant_id
     AND m.message_kind = 'conversation'
     AND m.attachments <> '[]'::jsonb
     AND NOT EXISTS (
         SELECT 1 FROM agent_runtime_inputs withdrawn
         WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
           AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
           AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
     )
    JOIN principal p
      ON p.tenant_id = m.tenant_id
     AND p.id = sqlc.arg(actor_id)::text
    JOIN rooms r
      ON r.id = m.room_id
     AND r.tenant_id = m.tenant_id
     AND r.deletion_started_at IS NULL
     AND r.deleted_at IS NULL
     AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = p.id)
    JOIN rooms access_room
      ON access_room.id = COALESCE(r.parent_room_id, r.id)
     AND access_room.tenant_id = r.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deletion_started_at IS NULL
     AND access_room.deleted_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    JOIN active_room_members arm
      ON arm.room_id = access_room.id
     AND arm.tenant_id = m.tenant_id
     AND arm.actor_id = p.id
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    WHERE rms.room_id IS NULL
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.attachments) item(value)
          WHERE item.value->>'document_id' = at.document_id
            AND item.value->>'document_version_id' = at.document_version_id
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = at.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = at.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
)::boolean;

-- name: RestoreLibraryGalleryItem :execrows
DELETE FROM gallery_hidden_items
WHERE account_id = sqlc.arg(account_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND document_version_id = sqlc.arg(document_version_id)::text
  AND EXISTS (
      SELECT 1
      FROM actors actor
      WHERE actor.tenant_id = gallery_hidden_items.tenant_id
        AND actor.account_id = gallery_hidden_items.account_id
        AND actor.kind = 'human'
        AND NOT EXISTS (
            SELECT 1
            FROM enterprise_memberships em
            WHERE em.tenant_id = actor.tenant_id
              AND em.status <> 'active'
              AND (
                  em.actor_id = actor.id
                  OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
              )
        )
  );

-- name: RestoreAllLibraryGalleryItems :one
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
hidden_candidates AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        d.id AS document_id,
        (
            d.owner_actor_id = p.id
            OR (
                d.owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = d.owner_actor_id
                )
            )
        ) AS is_directly_accessible
    FROM gallery_hidden_items hidden
    JOIN principal p
      ON p.tenant_id = hidden.tenant_id
    JOIN document_versions v
      ON v.id = hidden.document_version_id
     AND v.tenant_id = hidden.tenant_id
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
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
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE EXISTS (SELECT 1 FROM hidden_candidates)
      AND p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    UNION ALL
    SELECT child.id AS room_id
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
matched_hidden AS MATERIALIZED (
    SELECT DISTINCT
        hc.document_version_id,
        hc.document_id,
        hc.is_directly_accessible
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    JOIN hidden_candidates hc
      ON hc.document_id = item.value->>'document_id'
     AND hc.document_version_id = item.value->>'document_version_id'
    WHERE EXISTS (SELECT 1 FROM hidden_candidates)
      AND m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = hc.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = hc.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT mh.document_id
    FROM matched_hidden mh
    WHERE NOT mh.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
),
restorable_versions AS MATERIALIZED (
    SELECT mh.document_version_id
    FROM matched_hidden mh
    WHERE mh.is_directly_accessible
       OR EXISTS (
           SELECT 1
           FROM granted_unchecked_docs gud
           WHERE gud.document_id = mh.document_id
       )
),
deleted AS (
    DELETE FROM gallery_hidden_items hidden
    USING restorable_versions rv
    WHERE hidden.account_id = sqlc.arg(account_id)::text
      AND hidden.tenant_id = sqlc.arg(tenant_id)::text
      AND hidden.document_version_id = rv.document_version_id
    RETURNING hidden.document_version_id
)
SELECT count(*)::bigint
FROM deleted;

-- name: ClearLibraryGalleryItems :execrows
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id,
        access_room.name AS root_room_name
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR prr.root_room_id = sqlc.arg(room_id_filter)::text
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR child.id = sqlc.arg(room_id_filter)::text
       OR child.parent_room_id = sqlc.arg(room_id_filter)::text
),
hidden_versions AS MATERIALIZED (
    SELECT hidden.document_version_id
    FROM gallery_hidden_items hidden
    WHERE hidden.account_id = sqlc.arg(account_id)::text
      AND hidden.tenant_id = sqlc.arg(tenant_id)::text
),
message_attachments AS MATERIALIZED (
    SELECT
        m.tenant_id,
        m.segments,
        author.kind AS author_actor_kind,
        item.value->>'document_id' AS document_id,
        item.value->>'document_version_id' AS document_version_id
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    WHERE m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
),
filtered_versions AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        v.document_id,
        d.owner_actor_id AS document_owner_actor_id,
        d.owner_actor_kind AS document_owner_actor_kind
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    LEFT JOIN hidden_versions hv
      ON hv.document_version_id = v.id
    WHERE v.tenant_id = sqlc.arg(tenant_id)::text
      AND hv.document_version_id IS NULL
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
),
candidate_rows AS MATERIALIZED (
    SELECT DISTINCT
        fv.document_version_id,
        fv.document_id,
        (
            fv.document_owner_actor_id = p.id
            OR (
                fv.document_owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = fv.document_owner_actor_id
                )
            )
        ) AS is_directly_accessible
    FROM message_attachments ma
    JOIN principal p ON true
    JOIN filtered_versions fv
      ON fv.document_version_id = ma.document_version_id
     AND fv.document_id = ma.document_id
    WHERE EXISTS (
          SELECT 1
          FROM jsonb_array_elements(ma.segments) segment(value)
          WHERE segment.value->>'document_id' = fv.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = fv.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (fv.document_owner_actor_kind = 'agent' OR ma.author_actor_kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND fv.document_owner_actor_kind <> 'agent'
              AND ma.author_actor_kind <> 'agent'
          )
      )
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT cr.document_id
    FROM candidate_rows cr
    WHERE NOT cr.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
)
INSERT INTO gallery_hidden_items (account_id, tenant_id, document_version_id)
SELECT
    sqlc.arg(account_id)::text,
    sqlc.arg(tenant_id)::text,
    cr.document_version_id
FROM candidate_rows cr
WHERE cr.is_directly_accessible
   OR EXISTS (
       SELECT 1
       FROM granted_unchecked_docs gud
       WHERE gud.document_id = cr.document_id
   )
ON CONFLICT (account_id, tenant_id, document_version_id) DO NOTHING;

-- name: ListClearableLibraryGalleryVersionIDs :many
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id,
        access_room.name AS root_room_name
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR prr.root_room_id = sqlc.arg(room_id_filter)::text
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE sqlc.arg(room_id_filter)::text = ''
       OR child.id = sqlc.arg(room_id_filter)::text
       OR child.parent_room_id = sqlc.arg(room_id_filter)::text
),
hidden_versions AS MATERIALIZED (
    SELECT hidden.document_version_id
    FROM gallery_hidden_items hidden
    WHERE hidden.account_id = sqlc.arg(account_id)::text
      AND hidden.tenant_id = sqlc.arg(tenant_id)::text
),
message_attachments AS MATERIALIZED (
    SELECT
        m.tenant_id,
        m.segments,
        author.kind AS author_actor_kind,
        item.value->>'document_id' AS document_id,
        item.value->>'document_version_id' AS document_version_id
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    WHERE m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
),
filtered_versions AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        v.document_id,
        d.owner_actor_id AS document_owner_actor_id,
        d.owner_actor_kind AS document_owner_actor_kind
    FROM document_versions v
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
    LEFT JOIN hidden_versions hv
      ON hv.document_version_id = v.id
    WHERE v.tenant_id = sqlc.arg(tenant_id)::text
      AND hv.document_version_id IS NULL
      AND lower(split_part(v.media_type, ';', 1)) IN (
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/avif'
      )
      AND lower(v.filename) NOT LIKE '%.svg'
),
candidate_rows AS MATERIALIZED (
    SELECT DISTINCT
        fv.document_version_id,
        fv.document_id,
        (
            fv.document_owner_actor_id = p.id
            OR (
                fv.document_owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = fv.document_owner_actor_id
                )
            )
        ) AS is_directly_accessible
    FROM message_attachments ma
    JOIN principal p ON true
    JOIN filtered_versions fv
      ON fv.document_version_id = ma.document_version_id
     AND fv.document_id = ma.document_id
    WHERE EXISTS (
          SELECT 1
          FROM jsonb_array_elements(ma.segments) segment(value)
          WHERE segment.value->>'document_id' = fv.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = fv.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
      AND (
          sqlc.arg(origin_filter)::text = 'all'
          OR (
              sqlc.arg(origin_filter)::text = 'generated'
              AND (fv.document_owner_actor_kind = 'agent' OR ma.author_actor_kind = 'agent')
          )
          OR (
              sqlc.arg(origin_filter)::text = 'uploaded'
              AND fv.document_owner_actor_kind <> 'agent'
              AND ma.author_actor_kind <> 'agent'
          )
      )
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT cr.document_id
    FROM candidate_rows cr
    WHERE NOT cr.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
)
SELECT cr.document_version_id
FROM candidate_rows cr
WHERE cr.is_directly_accessible
   OR EXISTS (
       SELECT 1
       FROM granted_unchecked_docs gud
       WHERE gud.document_id = cr.document_id
   )
ORDER BY cr.document_version_id ASC;

-- name: ListRestorableLibraryGalleryVersionIDs :many
WITH principal AS MATERIALIZED (
    SELECT actor.id, actor.tenant_id
    FROM actors actor
    WHERE actor.account_id = sqlc.arg(account_id)::text
      AND actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
),
owned_agent_actors AS MATERIALIZED (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN principal p
      ON reg.tenant_id = p.tenant_id
    WHERE COALESCE(
        reg.user_artifact_owner_actor_id,
        reg.represented_human_actor_id,
        reg.created_by_actor_id
    ) = p.id
),
hidden_candidates AS MATERIALIZED (
    SELECT
        v.id AS document_version_id,
        d.id AS document_id,
        (
            d.owner_actor_id = p.id
            OR (
                d.owner_actor_kind = 'agent'
                AND EXISTS (
                    SELECT 1
                    FROM owned_agent_actors oa
                    WHERE oa.actor_id = d.owner_actor_id
                )
            )
        ) AS is_directly_accessible
    FROM gallery_hidden_items hidden
    JOIN principal p
      ON p.tenant_id = hidden.tenant_id
    JOIN document_versions v
      ON v.id = hidden.document_version_id
     AND v.tenant_id = hidden.tenant_id
    JOIN documents d
      ON d.id = v.document_id
     AND d.tenant_id = v.tenant_id
     AND d.status = 'active'
     AND d.purged_at IS NULL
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
),
participating_root_rooms AS MATERIALIZED (
    SELECT
        access_room.id AS root_room_id,
        access_room.tenant_id
    FROM principal p
    JOIN active_room_members arm
      ON arm.tenant_id = p.tenant_id
     AND arm.actor_id = p.id
    JOIN rooms access_room
      ON access_room.id = arm.room_id
     AND access_room.tenant_id = p.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = p.id)
    LEFT JOIN room_member_states rms
      ON rms.room_id = access_room.id
     AND rms.actor_id = p.id
     AND rms.participation_epoch_id = arm.membership_epoch_id
     AND rms.left_at IS NOT NULL
    WHERE EXISTS (SELECT 1 FROM hidden_candidates)
      AND p.id = sqlc.arg(actor_id)::text
      AND rms.room_id IS NULL
),
accessible_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    UNION ALL
    SELECT child.id AS room_id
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
matched_hidden AS MATERIALIZED (
    SELECT DISTINCT
        hc.document_version_id,
        hc.document_id,
        hc.is_directly_accessible
    FROM messages m
    JOIN accessible_rooms ar
      ON ar.room_id = m.room_id
    JOIN actors author
      ON author.id = m.author_actor_id
     AND author.tenant_id = m.tenant_id
    CROSS JOIN LATERAL jsonb_array_elements(m.attachments) item(value)
    JOIN hidden_candidates hc
      ON hc.document_id = item.value->>'document_id'
     AND hc.document_version_id = item.value->>'document_version_id'
    WHERE EXISTS (SELECT 1 FROM hidden_candidates)
      AND m.tenant_id = sqlc.arg(tenant_id)::text
      AND m.message_kind = 'conversation'
      AND m.attachments <> '[]'::jsonb
      AND NOT EXISTS (
          SELECT 1 FROM agent_runtime_inputs withdrawn
          WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
            AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
      )
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(m.segments) segment(value)
          WHERE segment.value->>'document_id' = hc.document_id
            AND (
                (segment.value->>'type' = 'file'
                 AND segment.value->>'document_version_id' = hc.document_version_id)
                OR (segment.value->>'type' = 'document'
                    AND segment.value->>'presentation' = 'card')
            )
      )
),
unchecked_docs AS MATERIALIZED (
    SELECT DISTINCT mh.document_id
    FROM matched_hidden mh
    WHERE NOT mh.is_directly_accessible
),
principal_member_rooms AS MATERIALIZED (
    SELECT prr.root_room_id AS room_id
    FROM participating_root_rooms prr
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
    UNION ALL
    SELECT child.id AS room_id
    FROM participating_root_rooms prr
    JOIN principal p
      ON p.tenant_id = prr.tenant_id
    JOIN rooms child
      ON child.parent_room_id = prr.root_room_id
     AND child.tenant_id = prr.tenant_id
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = p.id)
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
),
principal_direct_collaborators AS MATERIALIZED (
    SELECT collab.document_id
    FROM document_direct_collaborators collab
    JOIN principal p
      ON collab.tenant_id = p.tenant_id
     AND collab.target_actor_id = p.id
    WHERE EXISTS (SELECT 1 FROM unchecked_docs)
      AND collab.status = 'active'
),
granted_unchecked_docs AS MATERIALIZED (
    SELECT collab.document_id
    FROM unchecked_docs ud
    JOIN principal_direct_collaborators collab
      ON collab.document_id = ud.document_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'room'
    JOIN principal_member_rooms pmr
      ON pmr.room_id = binding.room_id
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.status = 'active'
     AND binding.binding_kind = 'task'
    JOIN work_items item
      ON item.id = binding.work_item_id
     AND item.tenant_id = binding.tenant_id
    WHERE item.created_by_actor_id = p.id
       OR EXISTS (
           SELECT 1
           FROM work_item_assignments assignment
           WHERE assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_description_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_comment_references reference
           WHERE reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = p.id
       )
       OR EXISTS (
           SELECT 1
           FROM work_item_access_grants grant_row
           WHERE grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = p.id
       )
    UNION
    SELECT binding.document_id
    FROM unchecked_docs ud
    JOIN principal p ON true
    JOIN personal_wikis wiki
      ON wiki.tenant_id = p.tenant_id
     AND wiki.owner_actor_id = p.id
     AND wiki.deleted_at IS NULL
    JOIN document_context_bindings binding
      ON binding.document_id = ud.document_id
     AND binding.tenant_id = p.tenant_id
     AND binding.wiki_id = wiki.id
     AND binding.status = 'active'
     AND binding.binding_kind IN ('wiki_source', 'wiki_page')
)
SELECT mh.document_version_id
FROM matched_hidden mh
WHERE mh.is_directly_accessible
   OR EXISTS (
       SELECT 1
       FROM granted_unchecked_docs gud
       WHERE gud.document_id = mh.document_id
   )
ORDER BY mh.document_version_id ASC;

-- name: HideLibraryGalleryItemsByID :execrows
INSERT INTO gallery_hidden_items (account_id, tenant_id, document_version_id)
SELECT
    sqlc.arg(account_id)::text,
    sqlc.arg(tenant_id)::text,
    version_id
FROM unnest(sqlc.arg(document_version_ids)::text[]) AS version_id
WHERE EXISTS (
    SELECT 1
    FROM actors actor
    WHERE actor.tenant_id = sqlc.arg(tenant_id)::text
      AND actor.account_id = sqlc.arg(account_id)::text
      AND actor.kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actor.tenant_id
            AND em.status <> 'active'
            AND (
                em.actor_id = actor.id
                OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
            )
      )
)
ON CONFLICT (account_id, tenant_id, document_version_id) DO NOTHING;

-- name: RestoreLibraryGalleryItemsByID :execrows
DELETE FROM gallery_hidden_items
WHERE account_id = sqlc.arg(account_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND document_version_id = ANY(sqlc.arg(document_version_ids)::text[])
  AND EXISTS (
      SELECT 1
      FROM actors actor
      WHERE actor.tenant_id = gallery_hidden_items.tenant_id
        AND actor.account_id = gallery_hidden_items.account_id
        AND actor.kind = 'human'
        AND NOT EXISTS (
            SELECT 1
            FROM enterprise_memberships em
            WHERE em.tenant_id = actor.tenant_id
              AND em.status <> 'active'
              AND (
                  em.actor_id = actor.id
                  OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id)
              )
        )
  );
