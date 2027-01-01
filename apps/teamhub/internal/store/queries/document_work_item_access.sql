-- name: LockActiveDocumentOwnerForBinding :one
-- LockActiveDocumentOwnerForBinding locks an active Document owned by an
-- active (non-suspended, non-offboarded) Human account for binding mutations.
SELECT document.tenant_id,
       owner.id AS actor_id
FROM documents document
JOIN actors owner
  ON owner.id = document.owner_actor_id
 AND owner.tenant_id = document.tenant_id
 AND owner.kind = 'human'
 AND owner.account_id = sqlc.arg(account_id)::text
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = owner.tenant_id
       AND (em.actor_id = owner.id OR (owner.account_id IS NOT NULL AND em.account_id = owner.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
WHERE document.id = sqlc.arg(document_id)::text
  AND document.status = 'active'
FOR NO KEY UPDATE OF document;

-- name: LockVisibleWorkItemForDocumentBinding :one
-- LockVisibleWorkItemForDocumentBinding locks an open, non-archived Work Item
-- visible to the Human actor (matching GetWorkItemForHuman task, Room, and
-- effective AnotherMe ownership isolation) for Document binding.
SELECT item.id
FROM work_items item
WHERE item.id = sqlc.arg(work_item_id)::text
  AND item.tenant_id = sqlc.arg(tenant_id)::text
  AND item.archived_at IS NULL
  AND item.state <> 'resolved'
  AND (
      item.kind <> 'task'
      OR item.created_by_actor_id = sqlc.arg(actor_id)::text
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_assignment
          WHERE task_assignment.work_item_id = item.id
            AND task_assignment.tenant_id = item.tenant_id
            AND task_assignment.actor_id = sqlc.arg(actor_id)::text
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links task_link
          JOIN rooms task_room
            ON task_room.id = task_link.room_id
           AND task_room.tenant_id = item.tenant_id
           AND task_room.deleted_at IS NULL
           AND task_room.deletion_started_at IS NULL
           AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id = sqlc.arg(actor_id)::text)
          JOIN rooms task_access_room
            ON task_access_room.id = COALESCE(task_room.parent_room_id, task_room.id)
           AND task_access_room.tenant_id = item.tenant_id
           AND task_access_room.deleted_at IS NULL
           AND task_access_room.deletion_started_at IS NULL
           AND task_access_room.parent_room_id IS NULL
          JOIN active_room_members task_membership
            ON task_membership.room_id = task_access_room.id
           AND task_membership.tenant_id = item.tenant_id
           AND task_membership.actor_id = sqlc.arg(actor_id)::text
          WHERE task_link.work_item_id = item.id
            AND task_link.tenant_id = item.tenant_id
            AND task_link.link_type IN ('origin', 'work')
            AND room_actor_participating(task_access_room.id, sqlc.arg(actor_id)::text)
      )
      OR EXISTS (
          SELECT 1
          FROM agent_registrations task_registration
          WHERE task_registration.actor_id = item.created_by_actor_id
            AND task_registration.tenant_id = item.tenant_id
            AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = sqlc.arg(actor_id)::text
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_sponsored_assignment
          JOIN agent_registrations task_registration
            ON task_registration.actor_id = task_sponsored_assignment.actor_id
           AND task_registration.tenant_id = item.tenant_id
          WHERE task_sponsored_assignment.work_item_id = item.id
            AND task_sponsored_assignment.tenant_id = item.tenant_id
            AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = sqlc.arg(actor_id)::text
      )
  )
FOR SHARE OF item;

-- name: LockVisibleWorkItemForDocumentUpload :one
-- LockVisibleWorkItemForDocumentUpload resolves and locks an open,
-- non-archived Work Item visible to an active (non-suspended, non-offboarded)
-- Human account for Document upload.
SELECT item.tenant_id,
       actor.id AS actor_id,
       item.id AS work_item_id
FROM work_items item
JOIN actors actor
  ON actor.tenant_id = item.tenant_id
 AND actor.account_id = sqlc.arg(account_id)::text
 AND actor.kind = 'human'
 AND NOT EXISTS (
     SELECT 1
     FROM enterprise_memberships em
     WHERE em.tenant_id = actor.tenant_id
       AND (em.actor_id = actor.id OR (actor.account_id IS NOT NULL AND em.account_id = actor.account_id))
       AND em.status IN ('suspended', 'offboarded')
 )
WHERE item.id = sqlc.arg(work_item_id)::text
  AND item.archived_at IS NULL
  AND item.state <> 'resolved'
  AND (
      item.kind <> 'task'
      OR item.created_by_actor_id = actor.id
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_assignment
          WHERE task_assignment.work_item_id = item.id
            AND task_assignment.tenant_id = item.tenant_id
            AND task_assignment.actor_id = actor.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links task_link
          JOIN rooms task_room
            ON task_room.id = task_link.room_id
           AND task_room.tenant_id = item.tenant_id
           AND task_room.deleted_at IS NULL
           AND task_room.deletion_started_at IS NULL
           AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id = actor.id)
          JOIN rooms task_access_room
            ON task_access_room.id = COALESCE(task_room.parent_room_id, task_room.id)
           AND task_access_room.tenant_id = item.tenant_id
           AND task_access_room.deleted_at IS NULL
           AND task_access_room.deletion_started_at IS NULL
           AND task_access_room.parent_room_id IS NULL
          JOIN active_room_members task_membership
            ON task_membership.room_id = task_access_room.id
           AND task_membership.tenant_id = item.tenant_id
           AND task_membership.actor_id = actor.id
          WHERE task_link.work_item_id = item.id
            AND task_link.tenant_id = item.tenant_id
            AND task_link.link_type IN ('origin', 'work')
            AND room_actor_participating(task_access_room.id, actor.id)
      )
      OR EXISTS (
          SELECT 1
          FROM agent_registrations task_registration
          WHERE task_registration.actor_id = item.created_by_actor_id
            AND task_registration.tenant_id = item.tenant_id
            AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = actor.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_sponsored_assignment
          JOIN agent_registrations task_registration
            ON task_registration.actor_id = task_sponsored_assignment.actor_id
           AND task_registration.tenant_id = item.tenant_id
          WHERE task_sponsored_assignment.work_item_id = item.id
            AND task_sponsored_assignment.tenant_id = item.tenant_id
            AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id) = actor.id
      )
  )
FOR KEY SHARE OF item;
