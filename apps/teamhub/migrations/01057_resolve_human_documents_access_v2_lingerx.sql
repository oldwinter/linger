-- +goose Up
-- Set-based human document access resolver for multi-row queries.
-- Leaves single-row public.resolve_human_document_access_v2 untouched while
-- providing exact semantic parity across all six access branches using existing
-- inverted indexes and avoiding SQL-function inlining / LLVM JIT overhead.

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
        -- Full accessible set via inverted joins over existing indexes.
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
            -- Direct human ownership (documents_agent_list_owner_idx).
            SELECT d.id AS document_id, 4 AS role_rank
            FROM public.documents d
            WHERE d.tenant_id = v_tenant_id
              AND d.owner_actor_id = v_actor_id
              AND d.status = 'active'

            UNION ALL

            -- Effective human ownership of agent-owned documents (documents_agent_list_owner_idx).
            SELECT d.id AS document_id, 4 AS role_rank
            FROM owned_agents oa
            JOIN public.documents d
              ON d.tenant_id = v_tenant_id
             AND d.owner_actor_id = oa.actor_id
             AND d.status = 'active'
             AND d.owner_actor_kind = 'agent'

            UNION ALL

            -- Direct collaborator grants (document_direct_collaborators_target_idx).
            SELECT collab.document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_direct_collaborators collab
            WHERE collab.target_actor_id = v_actor_id
              AND collab.tenant_id = v_tenant_id
              AND collab.status = 'active'

            UNION ALL

            -- Active Room bindings (room_members_actor_room_idx + document_bindings_room_list_idx).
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

            -- Task bindings where principal created the work item.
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

            -- Task bindings via assignment, description/comment reference, or access grant
            -- (work_item_*_actor_idx + document_bindings_task_list_idx).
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

            -- Personal Wiki bindings (personal_wikis_active_owner_key + document_bindings_wiki_list_idx).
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
    ELSIF v_candidate_count <= 200 THEN
        -- Small candidate set: probe directly by document_id using unique/primary indexes.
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
        -- Large candidate set: invert from principal and intersect with requested IDs.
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
    END IF;
END;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP FUNCTION IF EXISTS public.resolve_human_documents_access_v2(text, text[]);
-- +goose StatementEnd
