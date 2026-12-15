-- +goose Up
-- Enforce strict per-human ownership and explicit sharing boundaries in
-- multi-human Enterprise tenants instead of granting same-tenant owner access
-- to every human member (#1398).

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
              AND (
                  reg.created_by_actor_id = principal.id
                  OR reg.represented_human_actor_id = principal.id
                  OR reg.user_artifact_owner_actor_id = principal.id
              )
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
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_expiry(
    p_account_id text,
    p_document_id text,
    p_access_mode text
) RETURNS TABLE(has_access boolean, expires_at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1
    FROM public.resolve_human_document_access_v2(p_account_id, p_document_id) access
    WHERE (p_access_mode = 'read' AND access.can_read)
       OR (p_access_mode = 'comment' AND access.can_comment)
       OR (p_access_mode = 'write' AND access.can_write)
       OR (p_access_mode = 'manage' AND access.can_manage)
       OR (p_access_mode NOT IN ('read', 'comment', 'write', 'manage') AND access.can_write)
), NULL::timestamptz
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(p_actor_id text, p_tenant_id text, p_document_id text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1
    FROM actors principal
    CROSS JOIN LATERAL public.resolve_human_document_access_v2(principal.account_id, p_document_id) access
    WHERE principal.id = p_actor_id
      AND principal.tenant_id = p_tenant_id
      AND principal.kind = 'human'
      AND principal.account_id IS NOT NULL
      AND access.tenant_id = p_tenant_id
      AND access.can_read
)
$$;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(p_actor_id text, p_tenant_id text, p_document_id text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1 FROM actors principal
    JOIN documents document ON document.id=p_document_id AND document.tenant_id=principal.tenant_id
      AND document.status='active'
    WHERE principal.id=p_actor_id AND principal.tenant_id=p_tenant_id AND principal.kind='human'
)
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_expiry(p_account_id text, p_document_id text, p_access_mode text) RETURNS TABLE(has_access boolean, expires_at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1 FROM documents document
    JOIN actors principal ON principal.account_id=p_account_id AND principal.kind='human'
      AND principal.tenant_id=document.tenant_id
    WHERE document.id=p_document_id AND document.status='active'
      AND (p_access_mode IN ('read','comment') OR NOT EXISTS (
        SELECT 1 FROM document_context_bindings page
        WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
          AND page.binding_kind='wiki_page'))
), NULL::timestamptz
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text) RETURNS TABLE(tenant_id text, actor_id text, actor_kind text, actor_display_name text, can_read boolean, can_write boolean, can_manage boolean, can_comment boolean, content_role text, access_sources jsonb)
    LANGUAGE sql STABLE
    AS $$
SELECT principal.tenant_id,principal.id,principal.kind,principal.display_name,
       true,NOT target.read_only,NOT target.read_only,true,
       CASE WHEN target.read_only THEN 'viewer' ELSE 'owner' END,
       CASE WHEN document.owner_actor_id=principal.id THEN jsonb_build_array(jsonb_build_object(
         'schema_version',2,'source_id','owner:'||document.id,
         'source_version',1,'source_kind','owner','status','active','role','owner',
         'grantor_actor_id',document.owner_actor_id,
         'target',jsonb_build_object('kind','human','id',principal.id),
         'provenance',jsonb_build_object('schema_version',2,'kind','owner'),
         'created_at',document.created_at,'updated_at',document.updated_at))
       ELSE '[]'::jsonb END
FROM documents document
JOIN actors principal ON principal.account_id=p_account_id AND principal.kind='human'
  AND principal.tenant_id=document.tenant_id
CROSS JOIN LATERAL (SELECT EXISTS (
    SELECT 1 FROM document_context_bindings page
    WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
      AND page.binding_kind='wiki_page') AS read_only) target
WHERE document.id=p_document_id AND document.status='active'
$$;
-- +goose StatementEnd
