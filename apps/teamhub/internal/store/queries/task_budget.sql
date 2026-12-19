-- name: TaskBudgetOwner :one
-- Only the original Sponsor who still owns the Work Room can control a budget.
SELECT actor.id
FROM work_item_room_links link
JOIN active_room_members member ON member.room_id=link.room_id AND member.tenant_id=link.tenant_id
    AND member.actor_id=link.linked_by_actor_id AND member.role='owner'
JOIN actors actor ON actor.id=member.actor_id AND actor.tenant_id=member.tenant_id
JOIN rooms room ON room.id=link.room_id AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
WHERE link.work_item_id=sqlc.arg(task_id)::text AND link.link_type='work'
    AND actor.kind='human' AND actor.account_id=sqlc.arg(account_id)::text;

-- name: ListTaskBudgetTree :many
-- A delegation can originate in another Task's Work Room. Also honor
-- explicit Task hierarchy links. UNION deduplicates both paths and cycles.
WITH RECURSIVE owned AS (
    SELECT item.id, item.parent_work_item_id, work.room_id, origin.room_id AS origin_id
    FROM work_items item
    JOIN work_item_room_links work ON work.work_item_id=item.id AND work.link_type='work'
      AND work.linked_by_actor_id=sqlc.arg(owner_actor_id)::text
    JOIN active_room_members member ON member.room_id=work.room_id AND member.actor_id=work.linked_by_actor_id
      AND member.tenant_id=item.tenant_id AND member.role='owner'
    LEFT JOIN work_item_room_links origin ON origin.work_item_id=item.id AND origin.link_type='origin'
    WHERE item.tenant_id=sqlc.arg(tenant_id)::text AND item.task_execution_generation IS NOT NULL
), tree(id,room_id) AS (
    SELECT o.id,o.room_id FROM owned o WHERE o.id=sqlc.arg(task_id)::text
    UNION
    SELECT child.id,child.room_id FROM owned child JOIN tree parent
      ON child.parent_work_item_id=parent.id OR child.origin_id=parent.room_id
)
SELECT DISTINCT tree.id::text AS task_id FROM tree ORDER BY task_id;

-- name: GetTaskBudget :one
SELECT b.* FROM task_budgets b JOIN task_budget_members m USING(root_task_id,tenant_id)
WHERE m.task_id=$1;

-- name: LockTaskBudget :one
SELECT b.* FROM task_budgets b JOIN task_budget_members m USING(root_task_id,tenant_id)
WHERE m.task_id=$1 FOR UPDATE OF b;

-- name: TaskBudgetParentRoom :one
SELECT work_item_id FROM work_item_room_links
WHERE link_type='work' AND tenant_id=$1 AND room_id=$2;

-- name: ListTaskBudgetMembers :many
SELECT task_id FROM task_budget_members WHERE root_task_id=$1 ORDER BY task_id;

-- name: LockTaskBudgetItems :many
SELECT id FROM work_items WHERE id=ANY(sqlc.arg(ids)::text[]) AND tenant_id=sqlc.arg(tenant_id)::text
ORDER BY id FOR UPDATE;

-- name: CreateTaskBudget :one
INSERT INTO task_budgets(root_task_id, tenant_id, owner_actor_id, unit, ceiling)
VALUES($1,$2,$3,$4,$5) RETURNING *;

-- name: ChangeTaskBudget :one
UPDATE task_budgets SET ceiling=$2, ended=$3, revision=revision+1
WHERE root_task_id=$1 AND revision=$4 AND NOT ended RETURNING *;

-- name: BindTaskBudgetMembers :execrows
INSERT INTO task_budget_members(task_id, tenant_id, root_task_id)
SELECT id,tenant_id,sqlc.arg(root_task_id)::text FROM work_items
WHERE id=ANY(sqlc.arg(ids)::text[]) AND tenant_id=sqlc.arg(tenant_id)::text
ON CONFLICT (task_id) DO NOTHING;

-- name: ListTaskBudgetUsage :many
-- The Run ledger has one value per operation ID. Joining via execution
-- contexts (never effect observations) counts a steered Run only once.
SELECT item.id, item.number,
       (m.paused_at IS NOT NULL AND item.task_execution_status='running')::boolean AS paused,
       COALESCE(run.run_id,'')::text AS run_id, COALESCE(run.status,'')::text AS run_status,
       COALESCE(run.usage,'{}'::jsonb)::jsonb AS usage,
       COALESCE(run.estimated_context_breakdown,'{}'::jsonb)::jsonb AS estimate,
       GREATEST(0, floor(extract(epoch FROM
          (COALESCE(run.finished_at,statement_timestamp()) - run.started_at))*1000))::bigint AS elapsed_ms
FROM work_items item
LEFT JOIN task_budget_members m ON m.task_id=item.id
LEFT JOIN agent_execution_contexts ctx ON ctx.tenant_id=item.tenant_id AND ctx.task_id=item.id AND ctx.context_kind='alter_ego'
LEFT JOIN agent_local_runs run ON run.context_key=ctx.context_key
WHERE item.id=ANY(sqlc.arg(ids)::text[]) AND item.tenant_id=sqlc.arg(tenant_id)::text
ORDER BY item.number,run.run_id;

-- name: ParkTaskForBudget :one
UPDATE task_budget_members m
SET paused_at=clock_timestamp(),paused_attempt_id=a.id
FROM task_attempts a
WHERE m.task_id=sqlc.arg(task_id)::text AND a.task_id=m.task_id
  AND a.generation=sqlc.arg(generation)::bigint AND a.status='running'
RETURNING m.task_id;

-- name: ClearTaskBudgetPause :one
WITH resumed AS (
    UPDATE task_attempts a
    SET deadline_at=a.deadline_at+(clock_timestamp()-m.paused_at)
    FROM task_budget_members m
    WHERE m.task_id=sqlc.arg(task_id)::text AND a.id=m.paused_attempt_id
      AND a.task_id=m.task_id AND a.status='running'
    RETURNING a.id
)
UPDATE task_budget_members SET paused_at=NULL,paused_attempt_id=NULL
WHERE task_id=sqlc.arg(task_id)::text AND paused_at IS NOT NULL
RETURNING EXISTS(SELECT 1 FROM resumed)::boolean AS resume;

-- name: TaskBudgetCandidates :many
-- Same-Room delegations do not imply a hierarchy. The Sponsor must opt in
-- individually before their initial budget can include these Tasks.
SELECT item.id,item.number,item.title
FROM work_item_room_links origin
JOIN work_item_room_links sibling ON sibling.room_id=origin.room_id AND sibling.link_type='origin'
JOIN work_items item ON item.id=sibling.work_item_id AND item.tenant_id=origin.tenant_id
JOIN work_item_room_links work ON work.work_item_id=item.id AND work.link_type='work'
JOIN active_room_members member ON member.room_id=work.room_id AND member.actor_id=work.linked_by_actor_id
    AND member.tenant_id=item.tenant_id AND member.role='owner'
JOIN rooms room ON room.id=work.room_id AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
WHERE origin.work_item_id=sqlc.arg(task_id)::text AND origin.link_type='origin'
    AND item.archived_at IS NULL AND item.task_execution_status IN ('running','waiting_for_approval')
    AND work.linked_by_actor_id=sqlc.arg(owner_actor_id)::text
    AND item.external_taint IS NULL
    AND NOT (item.id=ANY(sqlc.arg(excluded)::text[]))
    AND NOT EXISTS (SELECT 1 FROM task_budget_members m WHERE m.task_id=item.id)
ORDER BY item.number DESC LIMIT 16;
