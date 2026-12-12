-- name: CreateWorkItemRoomLink :one
INSERT INTO work_item_room_links(
    work_item_id, tenant_id, link_type, room_id, origin_message_id, linked_by_actor_id
)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING work_item_id, tenant_id, link_type, room_id, origin_message_id,
          linked_by_actor_id, created_at;

-- name: GetWorkItemRoomLink :one
SELECT work_item_id, tenant_id, link_type, room_id, origin_message_id,
       linked_by_actor_id, created_at
FROM work_item_room_links
WHERE work_item_id=$1 AND link_type=$2;

-- name: ListWorkItemRoomLinksByItems :many
SELECT work_item_id, tenant_id, link_type, room_id, origin_message_id,
       linked_by_actor_id, created_at
FROM work_item_room_links
WHERE work_item_id=ANY(sqlc.arg(work_item_ids)::text[])
ORDER BY work_item_id, link_type;

-- name: CreateWorkItemRoomActivity :one
INSERT INTO work_item_activities(
    id, work_item_id, tenant_id, kind, actor_id, room_id
)
VALUES ($1, $2, $3, 'work_room_created', $4, $5)
RETURNING id, work_item_id, tenant_id, kind, actor_id, from_state, to_state,
          target_actor_id, comment_id, room_id, details, occurred_at;

-- name: GetWorkItemForRouting :one
SELECT id, tenant_id, kind, title, archived_at
FROM work_items
WHERE id = sqlc.arg(work_item_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: CanAccountAccessWorkItemForRouting :one
SELECT EXISTS (
    SELECT 1
    FROM work_items item
    JOIN actors caller
      ON caller.tenant_id = item.tenant_id
     AND caller.account_id = sqlc.arg(account_id)::text
     AND caller.kind = 'human'
    WHERE item.id = sqlc.arg(work_item_id)::text
      AND item.tenant_id = sqlc.arg(tenant_id)::text
      AND (
        item.created_by_actor_id = caller.id
        OR item.assignee_actor_id = caller.id
        OR NOT EXISTS (
          SELECT 1
          FROM work_item_room_links any_link
          WHERE any_link.work_item_id = item.id
            AND any_link.tenant_id = item.tenant_id
        )
        OR EXISTS (
          SELECT 1
          FROM work_item_room_links link
          JOIN active_room_members member
            ON member.room_id = link.room_id
           AND member.tenant_id = link.tenant_id
           AND member.actor_id = caller.id
          WHERE link.work_item_id = item.id
            AND link.tenant_id = item.tenant_id
        )
      )
)::boolean;

-- name: ListActiveWorkItemBoundRooms :many
SELECT link.work_item_id,
       link.link_type,
       link.room_id,
       link.created_at,
       item.kind AS work_item_kind,
       coalesce(room.side_chat_of_room_id, '')::text AS side_chat_of_room_id,
       coalesce(room.side_chat_kind, '')::text AS side_chat_kind,
       room.archived_at
FROM work_item_room_links link
JOIN work_items item
  ON item.id = link.work_item_id
 AND item.tenant_id = link.tenant_id
JOIN rooms room
  ON room.id = link.room_id
 AND room.tenant_id = link.tenant_id
WHERE link.tenant_id = sqlc.arg(tenant_id)::text
  AND link.work_item_id = sqlc.arg(work_item_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
ORDER BY link.created_at ASC, link.room_id ASC;

-- name: ListActiveWorkItemBoundRoomsForAgent :many
SELECT link.work_item_id,
       link.link_type,
       link.room_id,
       link.created_at,
       item.kind AS work_item_kind,
       coalesce(room.side_chat_of_room_id, '')::text AS side_chat_of_room_id,
       coalesce(room.side_chat_kind, '')::text AS side_chat_kind,
       room.archived_at
FROM work_item_room_links link
JOIN work_items item
  ON item.id = link.work_item_id
 AND item.tenant_id = link.tenant_id
JOIN rooms room
  ON room.id = link.room_id
 AND room.tenant_id = link.tenant_id
JOIN active_room_members member
  ON member.room_id = room.id
 AND member.tenant_id = room.tenant_id
 AND member.actor_id = sqlc.arg(agent_actor_id)::text
WHERE link.tenant_id = sqlc.arg(tenant_id)::text
  AND link.work_item_id = sqlc.arg(work_item_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
ORDER BY link.created_at ASC, link.room_id ASC;
