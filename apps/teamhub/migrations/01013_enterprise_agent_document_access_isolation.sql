-- +goose Up
-- Enforce strict per-human and per-agent document isolation in multi-human
-- Enterprise tenants:
-- 1. Restrict public.resolve_agent_document_access_v2 (and therefore
--    public.document_comment_agent_readable, ListAgentFiles, agent asset APIs,
--    and agent semantic mutation) so an Agent can only access documents owned
--    by itself, its effective human owner, sibling Agents with the same
--    effective human owner, or documents explicitly shared via direct
--    collaborator grants, active Room/Task bindings, or its owner's Wiki.
-- 2. Resolve an Agent's effective human owner via
--    COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id)
--    so an administrator who provisioned another employee's AnotherMe does not
--    inherit access to that employee's AnotherMe documents (#1398).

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
$$;
-- +goose StatementEnd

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

-- +goose Down

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(p_agent_management_id text, p_document_id text) RETURNS TABLE(tenant_id text, actor_id text, content_role text, can_read boolean, can_write boolean, can_comment boolean)
    LANGUAGE sql STABLE
    AS $$
WITH principal AS (
    SELECT registration.tenant_id,registration.actor_id
    FROM agent_registrations registration
    WHERE registration.agent_management_id=p_agent_management_id AND registration.status='active'
), target AS (
    SELECT document.tenant_id,principal.actor_id,
      CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM document_context_bindings page
          WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
            AND page.binding_kind='wiki_page') THEN 'owner'
        WHEN EXISTS (
          SELECT 1 FROM document_context_bindings binding
          JOIN document_wiki_refreshes refresh ON refresh.wiki_id=binding.wiki_id
            AND refresh.tenant_id=binding.tenant_id
            AND refresh.generator_agent_actor_id=principal.actor_id
            AND refresh.status='staging'
          JOIN personal_wikis wiki ON wiki.id=binding.wiki_id AND wiki.tenant_id=binding.tenant_id
            AND wiki.deleted_at IS NULL
          WHERE binding.document_id=document.id AND binding.tenant_id=document.tenant_id
            AND binding.status='active' AND binding.binding_kind='wiki_page'
            AND binding.role<>'viewer') THEN 'editor'
        ELSE 'viewer'
      END AS role
    FROM documents document JOIN principal ON principal.tenant_id=document.tenant_id
    WHERE document.id=p_document_id AND document.status='active'
)
SELECT target.tenant_id,target.actor_id,target.role,true,target.role<>'viewer',true
FROM target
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
