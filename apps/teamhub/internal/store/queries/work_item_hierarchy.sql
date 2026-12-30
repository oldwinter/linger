-- name: GetWorkItemSubtreeMaxDepth :one
WITH RECURSIVE subtree(id, depth, visited) AS (
    SELECT wi.id, 1, ARRAY[wi.id]
    FROM work_items wi
    WHERE wi.id = sqlc.arg(root_id)::text
      AND wi.tenant_id = sqlc.arg(tenant_id)::text
    UNION ALL
    SELECT child.id, s.depth + 1, array_append(s.visited, child.id)
    FROM work_items child
    JOIN subtree s
      ON child.parent_work_item_id = s.id
    WHERE child.tenant_id = sqlc.arg(tenant_id)::text
      AND child.parent_work_item_id IS NOT NULL
      AND s.depth <= 32
      AND NOT (child.id = ANY(s.visited))
)
SELECT COALESCE(MAX(depth), 0)::int AS max_depth FROM subtree;

-- name: ListVisibleWorkItemSummariesByIDsForHuman :many
WITH caller AS MATERIALIZED (
    SELECT id, tenant_id
    FROM actors
    WHERE id = sqlc.arg(human_actor_id)::text
      AND tenant_id = sqlc.arg(tenant_id)::text
      AND kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actors.tenant_id
            AND (em.actor_id = actors.id OR (actors.account_id IS NOT NULL AND em.account_id = actors.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
),
owned_agents AS MATERIALIZED (
    SELECT task_registration.actor_id
    FROM caller
    JOIN agent_registrations task_registration
      ON task_registration.tenant_id = caller.tenant_id
     AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = caller.id
)
SELECT wi.id, wi.number, wi.title, wi.state, wi.resolution
FROM work_items wi
JOIN caller ON caller.tenant_id = wi.tenant_id
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.id = ANY(sqlc.arg(work_item_ids)::text[])
  AND (
      wi.kind <> 'task'
      OR wi.created_by_actor_id = caller.id
      OR EXISTS (
          SELECT 1 FROM work_item_assignments task_assignment
          WHERE task_assignment.work_item_id = wi.id
            AND task_assignment.tenant_id = wi.tenant_id
            AND task_assignment.actor_id = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links task_link
          JOIN rooms task_room
            ON task_room.id = task_link.room_id
           AND task_room.tenant_id = wi.tenant_id
           AND task_room.deleted_at IS NULL
           AND task_room.deletion_started_at IS NULL
           AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id = caller.id)
          JOIN rooms task_access_room
            ON task_access_room.id = COALESCE(task_room.parent_room_id, task_room.id)
           AND task_access_room.tenant_id = wi.tenant_id
           AND task_access_room.deleted_at IS NULL
           AND task_access_room.deletion_started_at IS NULL
           AND task_access_room.parent_room_id IS NULL
           AND (task_access_room.side_chat_kind <> 'btw' OR task_access_room.owner_human_actor_id = caller.id)
          JOIN active_room_members task_membership
            ON task_membership.room_id = task_access_room.id
           AND task_membership.tenant_id = wi.tenant_id
           AND task_membership.actor_id = caller.id
          WHERE task_link.work_item_id = wi.id
            AND task_link.tenant_id = wi.tenant_id
            AND task_link.link_type IN ('origin', 'work')
            AND room_actor_participating(task_access_room.id, caller.id)
      )
      OR EXISTS (
          SELECT 1
          FROM owned_agents oa
          WHERE oa.actor_id = wi.created_by_actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_sponsored_assignment
          JOIN owned_agents oa
            ON oa.actor_id = task_sponsored_assignment.actor_id
          WHERE task_sponsored_assignment.work_item_id = wi.id
            AND task_sponsored_assignment.tenant_id = wi.tenant_id
      )
  )
ORDER BY wi.number ASC, wi.id ASC;

-- name: ListVisibleChildWorkItemSummariesByParentsForHuman :many
WITH caller AS MATERIALIZED (
    SELECT id, tenant_id
    FROM actors
    WHERE id = sqlc.arg(human_actor_id)::text
      AND tenant_id = sqlc.arg(tenant_id)::text
      AND kind = 'human'
      AND NOT EXISTS (
          SELECT 1
          FROM enterprise_memberships em
          WHERE em.tenant_id = actors.tenant_id
            AND (em.actor_id = actors.id OR (actors.account_id IS NOT NULL AND em.account_id = actors.account_id))
            AND em.status IN ('suspended', 'offboarded')
      )
),
owned_agents AS MATERIALIZED (
    SELECT task_registration.actor_id
    FROM caller
    JOIN agent_registrations task_registration
      ON task_registration.tenant_id = caller.tenant_id
     AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = caller.id
)
SELECT wi.parent_work_item_id::text AS parent_work_item_id, wi.id, wi.number, wi.title, wi.state, wi.resolution
FROM work_items wi
JOIN caller ON caller.tenant_id = wi.tenant_id
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.parent_work_item_id = ANY(sqlc.arg(parent_ids)::text[])
  AND wi.parent_work_item_id IS NOT NULL
  AND wi.archived_at IS NULL
  AND (
      wi.kind <> 'task'
      OR wi.created_by_actor_id = caller.id
      OR EXISTS (
          SELECT 1 FROM work_item_assignments task_assignment
          WHERE task_assignment.work_item_id = wi.id
            AND task_assignment.tenant_id = wi.tenant_id
            AND task_assignment.actor_id = caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links task_link
          JOIN rooms task_room
            ON task_room.id = task_link.room_id
           AND task_room.tenant_id = wi.tenant_id
           AND task_room.deleted_at IS NULL
           AND task_room.deletion_started_at IS NULL
           AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id = caller.id)
          JOIN rooms task_access_room
            ON task_access_room.id = COALESCE(task_room.parent_room_id, task_room.id)
           AND task_access_room.tenant_id = wi.tenant_id
           AND task_access_room.deleted_at IS NULL
           AND task_access_room.deletion_started_at IS NULL
           AND task_access_room.parent_room_id IS NULL
           AND (task_access_room.side_chat_kind <> 'btw' OR task_access_room.owner_human_actor_id = caller.id)
          JOIN active_room_members task_membership
            ON task_membership.room_id = task_access_room.id
           AND task_membership.tenant_id = wi.tenant_id
           AND task_membership.actor_id = caller.id
          WHERE task_link.work_item_id = wi.id
            AND task_link.tenant_id = wi.tenant_id
            AND task_link.link_type IN ('origin', 'work')
            AND room_actor_participating(task_access_room.id, caller.id)
      )
      OR EXISTS (
          SELECT 1
          FROM owned_agents oa
          WHERE oa.actor_id = wi.created_by_actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_sponsored_assignment
          JOIN owned_agents oa
            ON oa.actor_id = task_sponsored_assignment.actor_id
          WHERE task_sponsored_assignment.work_item_id = wi.id
            AND task_sponsored_assignment.tenant_id = wi.tenant_id
      )
  )
ORDER BY wi.number ASC, wi.id ASC;
