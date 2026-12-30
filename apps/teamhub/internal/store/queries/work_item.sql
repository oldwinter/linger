-- name: AllocateTenantWorkItemNumber :one
-- A Space's Work Item numbers live on its Human's Account row (the first
-- Human when tests add a peer); the row lock keeps them gapless and unique.
UPDATE accounts
SET work_item_last_number = work_item_last_number + 1
WHERE id = (
    SELECT human.account_id FROM actors human
    WHERE human.tenant_id = sqlc.arg(tenant_id)::text AND human.kind = 'human'
      AND human.account_id IS NOT NULL
    ORDER BY human.created_at, human.id
    LIMIT 1
)
RETURNING work_item_last_number;

-- name: CreateWorkItem :one
INSERT INTO work_items(
    id, tenant_id, number, kind, title, description, priority, state,
    resolution, version, created_by_actor_id, updated_by_actor_id, external_links, goal_id,
    parent_work_item_id, deliverables_json
)
VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', NULL, 1, $8, $8, sqlc.arg(external_links)::jsonb, sqlc.narg(goal_id)::text, sqlc.narg(parent_work_item_id)::text, sqlc.arg(deliverables_json)::jsonb)
RETURNING id, tenant_id, number, kind, title, description, priority, state, resolution, version,
          created_by_actor_id, updated_by_actor_id, archived_at, created_at, updated_at,
          task_source_key, task_execution_generation, task_execution_status,
          task_execution_revision, task_execution_reason_code, task_desired_control,
          task_control_revision, task_control_settled_revision, task_control_outcome,
          task_control_source_kind, task_control_source_id, task_control_requested_by_actor_id,
          task_control_requested_at, task_control_payload,
          task_execution_updated_at, task_next_reconcile_at, task_worker_id,
          task_lease_token_hash, task_lease_generation, task_lease_expires_at, quiet,
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id,
          parent_work_item_id, deliverables_json, waiting_watchdog_notified_at;

-- name: GetWorkItemForHuman :one
SELECT wi.id, wi.tenant_id, wi.number, wi.kind, wi.title, wi.description, wi.priority,
       wi.state, wi.resolution, wi.version, wi.created_by_actor_id, wi.updated_by_actor_id,
       wi.archived_at, wi.created_at, wi.updated_at,
       wi.task_source_key, wi.task_execution_generation, wi.task_execution_status,
       wi.task_execution_revision, wi.task_execution_reason_code, wi.task_desired_control,
       wi.task_control_revision, wi.task_control_settled_revision, wi.task_control_outcome,
       wi.task_control_source_kind, wi.task_control_source_id, wi.task_control_requested_by_actor_id,
       wi.task_control_requested_at, wi.task_control_payload,
       wi.task_execution_updated_at, wi.task_next_reconcile_at, wi.task_worker_id,
       wi.task_lease_token_hash, wi.task_lease_generation, wi.task_lease_expires_at, wi.quiet,
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id,
       wi.parent_work_item_id, wi.deliverables_json, wi.waiting_watchdog_notified_at
FROM work_items wi
WHERE wi.id=sqlc.arg(id)::text
  AND EXISTS (
      SELECT 1 FROM actors caller
      WHERE caller.tenant_id=wi.tenant_id
        AND caller.account_id=sqlc.arg(account_id)::text
        AND caller.kind='human'
        AND NOT EXISTS (
            SELECT 1 FROM enterprise_memberships em
            WHERE em.tenant_id=caller.tenant_id AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id=caller.id OR (caller.account_id IS NOT NULL AND em.account_id=caller.account_id))
        )
        AND (
            wi.kind <> 'task'
            OR wi.created_by_actor_id=caller.id
            OR EXISTS (
                SELECT 1 FROM work_item_assignments task_assignment
                WHERE task_assignment.work_item_id=wi.id
                  AND task_assignment.tenant_id=wi.tenant_id
                  AND task_assignment.actor_id=caller.id
            )
            OR EXISTS (
                SELECT 1
                FROM work_item_room_links task_link
                JOIN rooms task_room
                  ON task_room.id=task_link.room_id AND task_room.tenant_id=wi.tenant_id
                 AND task_room.deleted_at IS NULL AND task_room.deletion_started_at IS NULL
                 AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id=caller.id)
                JOIN rooms task_access_room
                  ON task_access_room.id=COALESCE(task_room.parent_room_id, task_room.id)
                 AND task_access_room.tenant_id=wi.tenant_id AND task_access_room.parent_room_id IS NULL
                 AND task_access_room.deleted_at IS NULL AND task_access_room.deletion_started_at IS NULL
                 AND (task_access_room.side_chat_kind <> 'btw' OR task_access_room.owner_human_actor_id=caller.id)
                JOIN active_room_members task_membership
                  ON task_membership.room_id=task_access_room.id
                 AND task_membership.tenant_id=wi.tenant_id
                 AND task_membership.actor_id=caller.id
                WHERE task_link.work_item_id=wi.id
                  AND task_link.tenant_id=wi.tenant_id
                  AND task_link.link_type IN ('origin', 'work')
                  AND room_actor_participating(task_access_room.id, caller.id)
            )
            OR EXISTS (
                SELECT 1
                FROM agent_registrations task_registration
                WHERE task_registration.actor_id=wi.created_by_actor_id
                  AND task_registration.tenant_id=wi.tenant_id
                  AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id)=caller.id
            )
            OR EXISTS (
                SELECT 1
                FROM work_item_assignments task_sponsored_assignment
                JOIN agent_registrations task_registration
                  ON task_registration.actor_id=task_sponsored_assignment.actor_id
                 AND task_registration.tenant_id=wi.tenant_id
                WHERE task_sponsored_assignment.work_item_id=wi.id
                  AND task_sponsored_assignment.tenant_id=wi.tenant_id
                  AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id)=caller.id
            )
        )
  );

-- name: GetWorkItemForHumanForUpdate :one
SELECT wi.id, wi.tenant_id, wi.number, wi.kind, wi.title, wi.description, wi.priority,
       wi.state, wi.resolution, wi.version, wi.created_by_actor_id, wi.updated_by_actor_id,
       wi.archived_at, wi.created_at, wi.updated_at,
       wi.task_source_key, wi.task_execution_generation, wi.task_execution_status,
       wi.task_execution_revision, wi.task_execution_reason_code, wi.task_desired_control,
       wi.task_control_revision, wi.task_control_settled_revision, wi.task_control_outcome,
       wi.task_control_source_kind, wi.task_control_source_id, wi.task_control_requested_by_actor_id,
       wi.task_control_requested_at, wi.task_control_payload,
       wi.task_execution_updated_at, wi.task_next_reconcile_at, wi.task_worker_id,
       wi.task_lease_token_hash, wi.task_lease_generation, wi.task_lease_expires_at, wi.quiet,
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id,
       wi.parent_work_item_id, wi.deliverables_json, wi.waiting_watchdog_notified_at
FROM work_items wi
WHERE wi.id=sqlc.arg(id)::text
  AND EXISTS (
      SELECT 1 FROM actors caller
      WHERE caller.tenant_id=wi.tenant_id
        AND caller.account_id=sqlc.arg(account_id)::text
        AND caller.kind='human'
        AND NOT EXISTS (
            SELECT 1 FROM enterprise_memberships em
            WHERE em.tenant_id=caller.tenant_id AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id=caller.id OR (caller.account_id IS NOT NULL AND em.account_id=caller.account_id))
        )
        AND (
            wi.kind <> 'task'
            OR wi.created_by_actor_id=caller.id
            OR EXISTS (
                SELECT 1 FROM work_item_assignments task_assignment
                WHERE task_assignment.work_item_id=wi.id
                  AND task_assignment.tenant_id=wi.tenant_id
                  AND task_assignment.actor_id=caller.id
            )
            OR EXISTS (
                SELECT 1
                FROM work_item_room_links task_link
                JOIN rooms task_room
                  ON task_room.id=task_link.room_id AND task_room.tenant_id=wi.tenant_id
                 AND task_room.deleted_at IS NULL AND task_room.deletion_started_at IS NULL
                 AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id=caller.id)
                JOIN rooms task_access_room
                  ON task_access_room.id=COALESCE(task_room.parent_room_id, task_room.id)
                 AND task_access_room.tenant_id=wi.tenant_id AND task_access_room.parent_room_id IS NULL
                 AND task_access_room.deleted_at IS NULL AND task_access_room.deletion_started_at IS NULL
                 AND (task_access_room.side_chat_kind <> 'btw' OR task_access_room.owner_human_actor_id=caller.id)
                JOIN active_room_members task_membership
                  ON task_membership.room_id=task_access_room.id
                 AND task_membership.tenant_id=wi.tenant_id
                 AND task_membership.actor_id=caller.id
                WHERE task_link.work_item_id=wi.id
                  AND task_link.tenant_id=wi.tenant_id
                  AND task_link.link_type IN ('origin', 'work')
                  AND room_actor_participating(task_access_room.id, caller.id)
            )
            OR EXISTS (
                SELECT 1
                FROM agent_registrations task_registration
                WHERE task_registration.actor_id=wi.created_by_actor_id
                  AND task_registration.tenant_id=wi.tenant_id
                  AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id)=caller.id
            )
            OR EXISTS (
                SELECT 1
                FROM work_item_assignments task_sponsored_assignment
                JOIN agent_registrations task_registration
                  ON task_registration.actor_id=task_sponsored_assignment.actor_id
                 AND task_registration.tenant_id=wi.tenant_id
                WHERE task_sponsored_assignment.work_item_id=wi.id
                  AND task_sponsored_assignment.tenant_id=wi.tenant_id
                  AND COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id)=caller.id
            )
        )
  )
FOR NO KEY UPDATE OF wi;

-- name: ListWorkItemsForHuman :many
WITH caller AS MATERIALIZED (
    SELECT id, tenant_id
    FROM actors
    WHERE tenant_id=sqlc.arg(tenant_id)::text
      AND account_id=sqlc.arg(account_id)::text
      AND kind='human'
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id=actors.tenant_id AND em.status IN ('suspended', 'offboarded')
            AND (em.actor_id=actors.id OR (actors.account_id IS NOT NULL AND em.account_id=actors.account_id))
      )
),
owned_agents AS MATERIALIZED (
    SELECT registration.actor_id
    FROM caller
    JOIN agent_registrations registration
      ON registration.tenant_id=caller.tenant_id
     AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id
)
SELECT wi.id, wi.tenant_id, wi.number, wi.kind, wi.title, wi.description, wi.priority,
       wi.state, wi.resolution, wi.version, wi.created_by_actor_id, wi.updated_by_actor_id,
       wi.archived_at, wi.created_at, wi.updated_at,
       wi.task_source_key, wi.task_execution_generation, wi.task_execution_status,
       wi.task_execution_revision, wi.task_execution_reason_code, wi.task_desired_control,
       wi.task_control_revision, wi.task_control_settled_revision, wi.task_control_outcome,
       wi.task_control_source_kind, wi.task_control_source_id, wi.task_control_requested_by_actor_id,
       wi.task_control_requested_at, wi.task_control_payload,
       wi.task_execution_updated_at, wi.task_next_reconcile_at, wi.task_worker_id,
       wi.task_lease_token_hash, wi.task_lease_generation, wi.task_lease_expires_at, wi.quiet,
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id,
       wi.parent_work_item_id, wi.deliverables_json, wi.waiting_watchdog_notified_at
FROM work_items wi
JOIN caller ON caller.tenant_id=wi.tenant_id
WHERE wi.tenant_id=sqlc.arg(tenant_id)::text
  AND (
      sqlc.arg(scope_filter)::text <> 'personal'
      OR wi.created_by_actor_id=caller.id
      OR EXISTS (
          SELECT 1 FROM work_item_assignments direct_assignment
          WHERE direct_assignment.work_item_id=wi.id
            AND direct_assignment.actor_id=caller.id
      )
      OR EXISTS (
          SELECT 1 FROM message_cards card
          WHERE card.work_item_id=wi.id
            AND card.decision_owner_actor_id=caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM owned_agents oa
          WHERE oa.actor_id=wi.created_by_actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments sponsored_assignment
          JOIN owned_agents oa
            ON oa.actor_id=sponsored_assignment.actor_id
          WHERE sponsored_assignment.work_item_id=wi.id
            AND sponsored_assignment.tenant_id=wi.tenant_id
      )
  )
  AND (
      wi.kind <> 'task'
      OR wi.created_by_actor_id=caller.id
      OR EXISTS (
          SELECT 1 FROM work_item_assignments task_assignment
          WHERE task_assignment.work_item_id=wi.id
            AND task_assignment.tenant_id=wi.tenant_id
            AND task_assignment.actor_id=caller.id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_room_links task_link
          JOIN rooms task_room
            ON task_room.id=task_link.room_id AND task_room.tenant_id=wi.tenant_id
           AND task_room.deleted_at IS NULL AND task_room.deletion_started_at IS NULL
           AND (task_room.side_chat_kind <> 'btw' OR task_room.owner_human_actor_id=caller.id)
          JOIN rooms task_access_room
            ON task_access_room.id=COALESCE(task_room.parent_room_id, task_room.id)
           AND task_access_room.tenant_id=wi.tenant_id AND task_access_room.parent_room_id IS NULL
           AND task_access_room.deleted_at IS NULL AND task_access_room.deletion_started_at IS NULL
           AND (task_access_room.side_chat_kind <> 'btw' OR task_access_room.owner_human_actor_id=caller.id)
          JOIN active_room_members task_membership
            ON task_membership.room_id=task_access_room.id
           AND task_membership.tenant_id=wi.tenant_id
           AND task_membership.actor_id=caller.id
          WHERE task_link.work_item_id=wi.id
            AND task_link.tenant_id=wi.tenant_id
            AND task_link.link_type IN ('origin', 'work')
            AND room_actor_participating(task_access_room.id, caller.id)
      )
      OR EXISTS (
          SELECT 1
          FROM owned_agents oa
          WHERE oa.actor_id=wi.created_by_actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM work_item_assignments task_sponsored_assignment
          JOIN owned_agents oa
            ON oa.actor_id=task_sponsored_assignment.actor_id
          WHERE task_sponsored_assignment.work_item_id=wi.id
            AND task_sponsored_assignment.tenant_id=wi.tenant_id
      )
  )
  AND (sqlc.arg(kind_filter)::text = '' OR wi.kind=sqlc.arg(kind_filter)::text)
  AND (sqlc.arg(state_filter)::text = '' OR wi.state=sqlc.arg(state_filter)::text)
  AND (sqlc.arg(priority_filter)::text = '' OR wi.priority=sqlc.arg(priority_filter)::text)
  AND (sqlc.arg(execution_status_filter)::text = ''
       OR wi.task_execution_status=sqlc.arg(execution_status_filter)::text)
  AND (NOT sqlc.arg(has_pending_control_filter)::boolean
       OR ((wi.task_control_revision > wi.task_control_settled_revision)
           = sqlc.arg(pending_control_filter)::boolean))
  AND (
      sqlc.arg(assignee_actor_id)::text = '' OR EXISTS (
          SELECT 1 FROM work_item_assignments assignment
          WHERE assignment.work_item_id=wi.id
            AND assignment.actor_id=sqlc.arg(assignee_actor_id)::text
      )
  )
  AND (
      sqlc.arg(origin_room_id)::text = '' OR EXISTS (
          SELECT 1 FROM work_item_room_links link
          WHERE link.work_item_id=wi.id
            AND link.link_type='origin'
            AND link.room_id=sqlc.arg(origin_room_id)::text
      )
  )
  AND (
      sqlc.arg(work_room_id)::text = '' OR EXISTS (
          SELECT 1 FROM work_item_room_links link
          WHERE link.work_item_id=wi.id
            AND link.link_type='work'
            AND link.room_id=sqlc.arg(work_room_id)::text
      )
  )
  AND (sqlc.arg(goal_id_filter)::text = '' OR wi.goal_id=sqlc.arg(goal_id_filter)::text)
  AND (sqlc.arg(include_archived)::boolean OR wi.archived_at IS NULL)
  AND (
      NOT sqlc.arg(has_cursor)::boolean OR
      (wi.updated_at, wi.id) < (sqlc.arg(cursor_updated_at)::timestamptz, sqlc.arg(cursor_id)::text)
  )
ORDER BY wi.updated_at DESC, wi.id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: UpdateWorkItemMetadata :one
UPDATE work_items
SET title=sqlc.arg(title),
    description=sqlc.arg(description),
    priority=sqlc.arg(priority),
    wait_reason=sqlc.narg(wait_reason),
    wake_source=sqlc.narg(wake_source),
    snoozed_until=sqlc.narg(snoozed_until),
    external_links=sqlc.arg(external_links)::jsonb,
    goal_id=sqlc.narg(goal_id)::text,
    parent_work_item_id=sqlc.narg(parent_work_item_id)::text,
    deliverables_json=sqlc.arg(deliverables_json)::jsonb,
    updated_by_actor_id=sqlc.arg(updated_by_actor_id),
    version=version+1,
    updated_at=now()
WHERE id=sqlc.arg(id)::text AND tenant_id=sqlc.arg(tenant_id)::text
RETURNING id, tenant_id, number, kind, title, description, priority, state, resolution, version,
          created_by_actor_id, updated_by_actor_id, archived_at, created_at, updated_at,
          task_source_key, task_execution_generation, task_execution_status,
          task_execution_revision, task_execution_reason_code, task_desired_control,
          task_control_revision, task_control_settled_revision, task_control_outcome,
          task_control_source_kind, task_control_source_id, task_control_requested_by_actor_id,
          task_control_requested_at, task_control_payload,
          task_execution_updated_at, task_next_reconcile_at, task_worker_id,
          task_lease_token_hash, task_lease_generation, task_lease_expires_at, quiet,
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id,
          parent_work_item_id, deliverables_json, waiting_watchdog_notified_at;

-- name: TransitionWorkItem :one
UPDATE work_items
SET state=sqlc.arg(state),
    resolution=sqlc.narg(resolution),
    wait_reason=sqlc.narg(wait_reason),
    wake_source=sqlc.narg(wake_source),
    snoozed_until=NULL,
    waiting_watchdog_notified_at=NULL,
    updated_by_actor_id=sqlc.arg(updated_by_actor_id),
    version=version+1,
    updated_at=now()
WHERE id=sqlc.arg(id)::text AND tenant_id=sqlc.arg(tenant_id)::text
RETURNING id, tenant_id, number, kind, title, description, priority, state, resolution, version,
          created_by_actor_id, updated_by_actor_id, archived_at, created_at, updated_at,
          task_source_key, task_execution_generation, task_execution_status,
          task_execution_revision, task_execution_reason_code, task_desired_control,
          task_control_revision, task_control_settled_revision, task_control_outcome,
          task_control_source_kind, task_control_source_id, task_control_requested_by_actor_id,
          task_control_requested_at, task_control_payload,
          task_execution_updated_at, task_next_reconcile_at, task_worker_id,
          task_lease_token_hash, task_lease_generation, task_lease_expires_at, quiet,
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id,
          parent_work_item_id, deliverables_json, waiting_watchdog_notified_at;

-- name: SetWorkItemArchived :one
UPDATE work_items
SET archived_at=CASE WHEN sqlc.arg(archived)::boolean THEN now() ELSE NULL END,
    updated_by_actor_id=sqlc.arg(updated_by_actor_id),
    version=version+1,
    updated_at=now()
WHERE id=sqlc.arg(id)::text AND tenant_id=sqlc.arg(tenant_id)::text
RETURNING id, tenant_id, number, kind, title, description, priority, state, resolution, version,
          created_by_actor_id, updated_by_actor_id, archived_at, created_at, updated_at,
          task_source_key, task_execution_generation, task_execution_status,
          task_execution_revision, task_execution_reason_code, task_desired_control,
          task_control_revision, task_control_settled_revision, task_control_outcome,
          task_control_source_kind, task_control_source_id, task_control_requested_by_actor_id,
          task_control_requested_at, task_control_payload,
          task_execution_updated_at, task_next_reconcile_at, task_worker_id,
          task_lease_token_hash, task_lease_generation, task_lease_expires_at, quiet,
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id,
          parent_work_item_id, deliverables_json, waiting_watchdog_notified_at;

-- name: UpdateDelegatedTaskStateAndLinks :one
UPDATE work_items
SET state=sqlc.arg(state)::text,
    resolution=sqlc.narg(resolution)::text,
    wait_reason=sqlc.narg(wait_reason)::text,
    wake_source=sqlc.narg(wake_source)::text,
    snoozed_until=CASE WHEN state<>sqlc.arg(state)::text THEN NULL ELSE snoozed_until END,
    waiting_watchdog_notified_at=CASE WHEN state<>sqlc.arg(state)::text THEN NULL ELSE waiting_watchdog_notified_at END,
    external_links=sqlc.arg(external_links)::jsonb,
    updated_by_actor_id=sqlc.arg(updated_by_actor_id)::text,
    version=version+1,
    updated_at=now()
WHERE id=sqlc.arg(id)::text AND tenant_id=sqlc.arg(tenant_id)::text
RETURNING state, wait_reason, wake_source, external_links;

-- name: TouchWorkItem :exec
UPDATE work_items
SET updated_by_actor_id=$3, updated_at=now()
WHERE id=$1 AND tenant_id=$2;

-- name: DeleteWorkItemDescriptionReferences :exec
DELETE FROM work_item_description_references WHERE work_item_id=$1;

-- name: CreateWorkItemDescriptionReference :exec
INSERT INTO work_item_description_references(work_item_id, tenant_id, actor_id, ordinal)
VALUES ($1, $2, $3, $4);

-- name: ListWorkItemDescriptionReferencesByItems :many
SELECT work_item_id, tenant_id, actor_id, ordinal, created_at
FROM work_item_description_references
WHERE work_item_id = ANY(sqlc.arg(work_item_ids)::text[])
ORDER BY work_item_id, ordinal;

-- name: GetWorkItemAssignment :one
SELECT work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at
FROM work_item_assignments
WHERE work_item_id=$1 AND actor_id=$2;

-- name: CreateWorkItemAssignment :one
INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id)
VALUES ($1, $2, $3, $4)
RETURNING work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at;

-- name: DeleteWorkItemAssignment :execrows
DELETE FROM work_item_assignments WHERE work_item_id=$1 AND actor_id=$2;

-- name: ListWorkItemAssignmentsByItems :many
SELECT work_item_id, tenant_id, actor_id, assigned_by_actor_id, assigned_at
FROM work_item_assignments
WHERE work_item_id = ANY(sqlc.arg(work_item_ids)::text[])
ORDER BY work_item_id, assigned_at, actor_id;

-- name: WorkItemHasArchivedAssignedAgent :one
SELECT EXISTS(
  SELECT 1
  FROM work_item_assignments assignment
  JOIN agent_registrations reg
    ON reg.actor_id = assignment.actor_id
   AND reg.tenant_id = assignment.tenant_id
  WHERE assignment.work_item_id = sqlc.arg(work_item_id)::text
    AND assignment.tenant_id = sqlc.arg(tenant_id)::text
    AND reg.status = 'archived'
)::boolean;

-- name: GetWorkItemAccessGrant :one
SELECT work_item_id, tenant_id, actor_id, granted_by_actor_id, granted_at
FROM work_item_access_grants
WHERE work_item_id=$1 AND actor_id=$2;

-- name: CreateWorkItemAccessGrant :one
INSERT INTO work_item_access_grants(work_item_id, tenant_id, actor_id, granted_by_actor_id)
VALUES ($1, $2, $3, $4)
RETURNING work_item_id, tenant_id, actor_id, granted_by_actor_id, granted_at;

-- name: DeleteWorkItemAccessGrant :execrows
DELETE FROM work_item_access_grants WHERE work_item_id=$1 AND actor_id=$2;

-- name: ListWorkItemAccessGrantsByItems :many
SELECT work_item_id, tenant_id, actor_id, granted_by_actor_id, granted_at
FROM work_item_access_grants
WHERE work_item_id = ANY(sqlc.arg(work_item_ids)::text[])
ORDER BY work_item_id, granted_at, actor_id;

-- name: ListActorsByTenantIDs :many
SELECT id, tenant_id, kind, display_name, account_id, handle, created_at
FROM actors
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND id = ANY(sqlc.arg(actor_ids)::text[])
ORDER BY id;

-- name: CreateWorkItemActivity :one
INSERT INTO work_item_activities(
    id, work_item_id, tenant_id, kind, actor_id, from_state, to_state, target_actor_id
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
RETURNING id, work_item_id, tenant_id, kind, actor_id, from_state, to_state,
          target_actor_id, comment_id, room_id, details, occurred_at;

-- name: CreateWorkItemMandateActivity :exec
INSERT INTO work_item_activities(id, work_item_id, tenant_id, kind, actor_id, details)
VALUES (sqlc.arg(id)::text, sqlc.arg(work_item_id)::text, sqlc.arg(tenant_id)::text, 'mandate_recorded',
        sqlc.arg(actor_id)::text, sqlc.arg(details)::jsonb);

-- name: ListWorkItemMandatesByItems :many
SELECT activity.work_item_id, activity.details, activity.occurred_at,
       NOT proactive_mandate_in_force(activity.tenant_id, activity.details->>'owner_actor_id',
                                      activity.details->>'rule_id', activity.details->>'strength') AS revoked
FROM work_item_activities activity
WHERE activity.kind = 'mandate_recorded' AND activity.work_item_id = ANY(sqlc.arg(work_item_ids)::text[]);

-- name: GetOwnedActiveAgentForRoomWorkItems :one
SELECT agent.id
FROM agent_registrations registration
JOIN actors agent
  ON agent.id = registration.actor_id
 AND agent.tenant_id = registration.tenant_id
WHERE registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.status = 'active'
  AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = sqlc.arg(human_actor_id)::text
  AND agent.kind = 'agent';

-- name: ListWorkItemsForRoom :many
-- Collect disjoint room-link and peer-assignment candidate IDs once, then pick
-- PK lookups for <=500 candidates or a Hash Semi Join for hot Rooms so generic
-- plans never probe work_items_pkey per row on large Rooms.
WITH caller AS MATERIALIZED (
    SELECT a.id FROM actors a
    JOIN rooms r
      ON r.tenant_id = a.tenant_id AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
     AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = a.id)
    JOIN rooms access_room
      ON access_room.id = COALESCE(r.parent_room_id, r.id) AND access_room.tenant_id = a.tenant_id
     AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL AND access_room.parent_room_id IS NULL
    JOIN active_room_members membership
      ON membership.room_id = access_room.id AND membership.tenant_id = a.tenant_id AND membership.actor_id = a.id
    WHERE a.tenant_id = sqlc.arg(tenant_id)::text AND a.account_id = sqlc.arg(account_id)::text AND a.kind = 'human'
      AND r.id = sqlc.arg(room_id)::text AND room_actor_participating(access_room.id, a.id)
      AND NOT EXISTS (
          SELECT 1 FROM enterprise_memberships em
          WHERE em.tenant_id = a.tenant_id AND em.status IN ('suspended', 'offboarded')
            AND (em.actor_id = a.id OR (a.account_id IS NOT NULL AND em.account_id = a.account_id))
      )
),
room_link_ids AS MATERIALIZED (
    SELECT link.work_item_id FROM caller
    JOIN work_item_room_links link
      ON link.room_id = sqlc.arg(room_id)::text AND link.tenant_id = sqlc.arg(tenant_id)::text AND link.link_type = 'origin'
    UNION ALL
    SELECT link.work_item_id FROM caller
    JOIN work_item_room_links link
      ON link.room_id = sqlc.arg(room_id)::text AND link.tenant_id = sqlc.arg(tenant_id)::text AND link.link_type = 'work'
    WHERE NOT EXISTS (
        SELECT 1 FROM work_item_room_links origin_link
        WHERE origin_link.work_item_id = link.work_item_id AND origin_link.link_type = 'origin'
          AND origin_link.tenant_id = sqlc.arg(tenant_id)::text AND origin_link.room_id = sqlc.arg(room_id)::text
    )
),
candidate_ids AS MATERIALIZED (
    SELECT work_item_id FROM room_link_ids
    UNION ALL
    SELECT assignment.work_item_id FROM caller
    JOIN actors peer
      ON peer.id = sqlc.arg(peer_actor_id)::text AND peer.tenant_id = sqlc.arg(tenant_id)::text AND peer.kind = 'agent'
    JOIN agent_registrations registration
      ON registration.actor_id = peer.id AND registration.tenant_id = sqlc.arg(tenant_id)::text
     AND registration.status = 'active'
     AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
    JOIN work_item_assignments assignment
      ON assignment.actor_id = peer.id AND assignment.tenant_id = sqlc.arg(tenant_id)::text
    WHERE sqlc.arg(peer_actor_id)::text <> ''
      AND NOT EXISTS (SELECT 1 FROM room_link_ids rl WHERE rl.work_item_id = assignment.work_item_id)
),
candidate_probe AS MATERIALIZED (
    SELECT (count(*) <= 500) AS is_small FROM (SELECT 1 FROM candidate_ids LIMIT 501) s
)
SELECT page.id, page.tenant_id, page.number, page.kind, page.title, page.description, page.priority,
       page.state, page.resolution, page.version, page.created_by_actor_id, page.updated_by_actor_id,
       page.archived_at, page.created_at, page.updated_at, page.task_source_key, page.task_execution_generation,
       page.task_execution_status, page.task_execution_revision, page.task_execution_reason_code,
       page.task_desired_control, page.task_control_revision, page.task_control_settled_revision,
       page.task_control_outcome, page.task_control_source_kind, page.task_control_source_id,
       page.task_control_requested_by_actor_id, page.task_control_requested_at, page.task_control_payload,
       page.task_execution_updated_at, page.task_next_reconcile_at, page.task_worker_id,
       page.task_lease_token_hash, page.task_lease_generation, page.task_lease_expires_at, page.quiet,
       page.wait_reason, page.wake_source, page.snoozed_until, page.external_links, page.external_taint,
       page.goal_id, page.parent_work_item_id, page.deliverables_json, page.waiting_watchdog_notified_at
FROM (
    (
        SELECT wi.*,
               CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
                    WHEN wi.state IN ('in_progress', 'waiting') THEN 1
                    WHEN wi.state = 'open' THEN 2 ELSE 3 END AS sort_rank
        FROM candidate_ids c
        CROSS JOIN LATERAL (
            SELECT wi.* FROM work_items wi
            WHERE wi.id = c.work_item_id AND wi.tenant_id = sqlc.arg(tenant_id)::text
              AND (sqlc.arg(include_archived)::boolean OR wi.archived_at IS NULL)
              AND (NOT sqlc.arg(has_cursor)::boolean OR (
                  CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
                       WHEN wi.state IN ('in_progress', 'waiting') THEN 1 WHEN wi.state = 'open' THEN 2 ELSE 3 END > sqlc.arg(cursor_rank)::int
                  OR (CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
                           WHEN wi.state IN ('in_progress', 'waiting') THEN 1 WHEN wi.state = 'open' THEN 2 ELSE 3 END = sqlc.arg(cursor_rank)::int
                      AND (wi.updated_at, wi.id) < (sqlc.arg(cursor_updated_at)::timestamptz, sqlc.arg(cursor_id)::text))))
        ) wi
        WHERE (SELECT is_small FROM candidate_probe)
        ORDER BY sort_rank ASC, wi.updated_at DESC, wi.id DESC
        LIMIT sqlc.arg(page_limit)::int
    )
    UNION ALL
    (
        SELECT wi.*,
               CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
                    WHEN wi.state IN ('in_progress', 'waiting') THEN 1
                    WHEN wi.state = 'open' THEN 2 ELSE 3 END AS sort_rank
        FROM work_items wi
        WHERE NOT (SELECT is_small FROM candidate_probe)
          AND wi.tenant_id = sqlc.arg(tenant_id)::text
          AND (sqlc.arg(include_archived)::boolean OR wi.archived_at IS NULL)
          AND EXISTS (SELECT 1 FROM candidate_ids c WHERE c.work_item_id = (wi.id || ''))
          AND (NOT sqlc.arg(has_cursor)::boolean OR (
              CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
                   WHEN wi.state IN ('in_progress', 'waiting') THEN 1 WHEN wi.state = 'open' THEN 2 ELSE 3 END > sqlc.arg(cursor_rank)::int
              OR (CASE WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
                       WHEN wi.state IN ('in_progress', 'waiting') THEN 1 WHEN wi.state = 'open' THEN 2 ELSE 3 END = sqlc.arg(cursor_rank)::int
                  AND (wi.updated_at, wi.id) < (sqlc.arg(cursor_updated_at)::timestamptz, sqlc.arg(cursor_id)::text))))
        ORDER BY sort_rank ASC, wi.updated_at DESC, wi.id DESC
        LIMIT sqlc.arg(page_limit)::int
    )
) page
ORDER BY page.sort_rank ASC, page.updated_at DESC, page.id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: ListVisibleRoomDisplayNamesForHuman :many
SELECT r.id,
       CASE
           WHEN r.direct_agent_actor_id IS NOT NULL THEN COALESCE(NULLIF(BTRIM(peer.display_name), ''), NULLIF(BTRIM(r.name), ''), '')
           ELSE COALESCE(NULLIF(BTRIM(r.name), ''), NULLIF(BTRIM(access_room.name), ''), '')
       END::text AS display_name
FROM rooms r
JOIN actors caller
  ON caller.tenant_id = r.tenant_id AND caller.account_id = sqlc.arg(account_id)::text AND caller.kind = 'human'
 AND NOT EXISTS (
     SELECT 1 FROM enterprise_memberships em
     WHERE em.tenant_id = caller.tenant_id AND em.status IN ('suspended', 'offboarded')
       AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
 )
JOIN rooms access_room
  ON access_room.id = COALESCE(r.parent_room_id, r.id) AND access_room.tenant_id = r.tenant_id
 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL AND access_room.parent_room_id IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id AND membership.tenant_id = r.tenant_id AND membership.actor_id = caller.id
LEFT JOIN actors peer
  ON peer.id = r.direct_agent_actor_id AND peer.tenant_id = r.tenant_id
WHERE r.tenant_id = sqlc.arg(tenant_id)::text AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
  AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
  AND room_actor_participating(access_room.id, caller.id)
  AND r.id = ANY(sqlc.arg(room_ids)::text[]);

-- name: ListWorkItemAssigneeDirectRooms :many
SELECT DISTINCT direct.id
FROM work_item_assignments assignment
JOIN agent_registrations registration
  ON registration.actor_id = assignment.actor_id
 AND registration.tenant_id = assignment.tenant_id
 AND registration.status = 'active'
JOIN rooms direct
  ON direct.tenant_id = assignment.tenant_id
 AND direct.direct_agent_actor_id = assignment.actor_id
 AND direct.direct_human_actor_id = COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
 AND direct.deletion_started_at IS NULL
 AND direct.deleted_at IS NULL
JOIN active_room_members member
  ON member.room_id = direct.id
 AND member.tenant_id = direct.tenant_id
 AND member.actor_id = direct.direct_agent_actor_id
WHERE assignment.work_item_id = sqlc.arg(work_item_id)::text
  AND assignment.tenant_id = sqlc.arg(tenant_id)::text
ORDER BY direct.id;

-- name: GetAgentSponsorDirectRoom :one
SELECT direct.id
FROM agent_registrations registration
JOIN rooms direct
  ON direct.tenant_id = registration.tenant_id
 AND direct.direct_agent_actor_id = registration.actor_id
 AND direct.direct_human_actor_id = COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
 AND direct.deletion_started_at IS NULL
 AND direct.deleted_at IS NULL
JOIN active_room_members member
  ON member.room_id = direct.id
 AND member.tenant_id = direct.tenant_id
 AND member.actor_id = direct.direct_agent_actor_id
WHERE registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.status = 'active';

-- name: LockWorkItemDeliveryRoomsWithDirect :exec
SELECT id FROM rooms
WHERE tenant_id = sqlc.arg(tenant_id)::text AND (
  id = sqlc.arg(origin_room_id)::text
  OR id = ANY(sqlc.arg(extra_room_ids)::text[])
  OR id IN (
    SELECT room_id FROM message_cards
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND work_item_id = sqlc.arg(work_item_id)::text
    UNION
    SELECT room_id FROM work_item_room_links
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND work_item_id = sqlc.arg(work_item_id)::text
    UNION
    SELECT direct.id
    FROM work_item_assignments assignment
    JOIN agent_registrations registration
      ON registration.actor_id = assignment.actor_id
     AND registration.tenant_id = assignment.tenant_id
     AND registration.status = 'active'
    JOIN rooms direct
      ON direct.tenant_id = assignment.tenant_id
     AND direct.direct_agent_actor_id = assignment.actor_id
     AND direct.direct_human_actor_id = COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
     AND direct.deletion_started_at IS NULL
     AND direct.deleted_at IS NULL
    JOIN active_room_members member
      ON member.room_id = direct.id
     AND member.tenant_id = direct.tenant_id
     AND member.actor_id = direct.direct_agent_actor_id
    WHERE assignment.work_item_id = sqlc.arg(work_item_id)::text
      AND assignment.tenant_id = sqlc.arg(tenant_id)::text
  )
)
ORDER BY id FOR NO KEY UPDATE;

-- name: LockWorkItemHierarchy :exec
SELECT pg_advisory_xact_lock(
    hashtextextended('work_item_hierarchy:' || sqlc.arg(tenant_id)::text, 0)
);

-- name: GetWorkItemParentRow :one
SELECT id, tenant_id, number, title, state, parent_work_item_id, archived_at
FROM work_items
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: ListWorkItemAncestorIDs :many
WITH RECURSIVE ancestors(id, parent_work_item_id, depth, visited) AS (
    SELECT wi.id, wi.parent_work_item_id, 1, ARRAY[wi.id]
    FROM work_items wi
    WHERE wi.id = sqlc.arg(start_id)::text
      AND wi.tenant_id = sqlc.arg(tenant_id)::text
    UNION ALL
    SELECT parent.id, parent.parent_work_item_id, a.depth + 1, array_append(a.visited, parent.id)
    FROM work_items parent
    JOIN ancestors a ON a.parent_work_item_id = parent.id
    WHERE parent.tenant_id = sqlc.arg(tenant_id)::text
      AND a.depth < 32
      AND NOT (parent.id = ANY(a.visited))
)
SELECT id::text AS id FROM ancestors ORDER BY depth ASC;

-- name: ListWorkItemSummariesByIDs :many
SELECT id, number, title, state, resolution
FROM work_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND id = ANY(sqlc.arg(work_item_ids)::text[])
ORDER BY number ASC, id ASC;

-- name: ListVisibleWorkItemSummariesByIDsForAgent :many
SELECT wi.id, wi.number, wi.title, wi.state, wi.resolution
FROM work_items wi
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.id = ANY(sqlc.arg(work_item_ids)::text[])
  AND (
      wi.created_by_actor_id = sqlc.arg(agent_actor_id)::text OR
      EXISTS (SELECT 1 FROM work_item_assignments a WHERE a.work_item_id = wi.id AND a.tenant_id = wi.tenant_id AND a.actor_id = sqlc.arg(agent_actor_id)::text) OR
      EXISTS (SELECT 1 FROM work_item_description_references r WHERE r.work_item_id = wi.id AND r.tenant_id = wi.tenant_id AND r.actor_id = sqlc.arg(agent_actor_id)::text) OR
      EXISTS (SELECT 1 FROM work_item_comment_references r WHERE r.work_item_id = wi.id AND r.tenant_id = wi.tenant_id AND r.actor_id = sqlc.arg(agent_actor_id)::text) OR
      EXISTS (SELECT 1 FROM work_item_access_grants g WHERE g.work_item_id = wi.id AND g.tenant_id = wi.tenant_id AND g.actor_id = sqlc.arg(agent_actor_id)::text)
  )
ORDER BY wi.number ASC, wi.id ASC;

-- name: ListChildWorkItemSummariesByParents :many
SELECT parent_work_item_id::text AS parent_work_item_id, id, number, title, state, resolution
FROM work_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND parent_work_item_id = ANY(sqlc.arg(parent_ids)::text[])
  AND archived_at IS NULL
ORDER BY number ASC, id ASC;

-- name: ListVisibleChildWorkItemSummariesByParentsForAgent :many
SELECT wi.parent_work_item_id::text AS parent_work_item_id, wi.id, wi.number, wi.title, wi.state, wi.resolution
FROM work_items wi
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.parent_work_item_id = ANY(sqlc.arg(parent_ids)::text[])
  AND wi.archived_at IS NULL
  AND (
      wi.created_by_actor_id = sqlc.arg(agent_actor_id)::text OR
      EXISTS (SELECT 1 FROM work_item_assignments a WHERE a.work_item_id = wi.id AND a.tenant_id = wi.tenant_id AND a.actor_id = sqlc.arg(agent_actor_id)::text) OR
      EXISTS (SELECT 1 FROM work_item_description_references r WHERE r.work_item_id = wi.id AND r.tenant_id = wi.tenant_id AND r.actor_id = sqlc.arg(agent_actor_id)::text) OR
      EXISTS (SELECT 1 FROM work_item_comment_references r WHERE r.work_item_id = wi.id AND r.tenant_id = wi.tenant_id AND r.actor_id = sqlc.arg(agent_actor_id)::text) OR
      EXISTS (SELECT 1 FROM work_item_access_grants g WHERE g.work_item_id = wi.id AND g.tenant_id = wi.tenant_id AND g.actor_id = sqlc.arg(agent_actor_id)::text)
  )
ORDER BY wi.number ASC, wi.id ASC;

-- name: ListOpenBlockingDecisionsForWorkItem :many
SELECT DISTINCT d.id, d.kind, d.status, d.room_id
FROM decisions d
LEFT JOIN message_cards mc
  ON mc.message_id = d.message_id
 AND mc.tenant_id = d.tenant_id
WHERE d.tenant_id = sqlc.arg(tenant_id)::text
  AND d.status IN ('pending', 'authorizing')
  AND (d.expires_at IS NULL OR d.expires_at > now())
  AND (
      d.alter_ego_task_id = sqlc.arg(work_item_id)::text
      OR mc.work_item_id = sqlc.arg(work_item_id)::text
  )
ORDER BY d.id ASC;

-- name: ListUnresolvedChildWorkItems :many
SELECT id, number, title, state
FROM work_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND parent_work_item_id = sqlc.arg(parent_work_item_id)::text
  AND archived_at IS NULL
  AND state <> 'resolved'
ORDER BY number ASC, id ASC;

-- name: CreateWorkItemActivityWithDetails :one
INSERT INTO work_item_activities(
    id, work_item_id, tenant_id, kind, actor_id, from_state, to_state, target_actor_id, details
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(work_item_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(kind)::text,
    sqlc.arg(actor_id)::text,
    sqlc.narg(from_state)::text,
    sqlc.narg(to_state)::text,
    sqlc.narg(target_actor_id)::text,
    sqlc.arg(details)::jsonb
)
RETURNING id, work_item_id, tenant_id, kind, actor_id, from_state, to_state,
          target_actor_id, comment_id, room_id, details, occurred_at;

-- name: WorkItemDatabaseNow :one
SELECT now()::timestamptz;

-- name: ListStrandedWaitingWorkItemsForWatchdog :many
-- Stream due waiting Work Items in index order and split reminder anti-joins so
-- direct work_item_id lookups and partial once_wait indexes replace tenant-wide
-- cross-filtering while leaving lazy CTEs unexecuted when no item is due.
WITH active_work_item_snoozes AS MATERIALIZED (
    SELECT DISTINCT s.tenant_id, s.item_id
    FROM needs_you_inbox_snoozes s
    WHERE sqlc.arg(cutoff)::timestamptz IS NOT NULL
      AND s.item_kind = 'work_item'
      AND s.snoozed_until > sqlc.arg(now)::timestamptz
),
active_once_wait_reminders AS MATERIALIZED (
    SELECT rr.tenant_id, rr.room_id, rr.wait_event_source, rr.wait_event_key
    FROM room_reminders rr
    WHERE rr.cadence_kind = 'once_wait' AND rr.enabled AND rr.work_item_id IS NULL
      AND (rr.next_run_at IS NULL OR rr.next_run_at > sqlc.arg(now)::timestamptz)
)
SELECT wi.id, wi.tenant_id, wi.number, wi.title, wi.wait_reason, wi.wake_source,
       wi.created_by_actor_id, wi.updated_at
FROM work_items wi
WHERE wi.archived_at IS NULL
  AND wi.state = 'waiting'
  AND wi.waiting_watchdog_notified_at IS NULL
  AND wi.updated_at <= sqlc.arg(cutoff)::timestamptz
  AND (wi.snoozed_until IS NULL OR wi.snoozed_until <= sqlc.arg(now)::timestamptz)
  AND COALESCE(wi.wake_source, '') <> 'quota_reset'
  AND NOT EXISTS (
      SELECT 1 FROM active_work_item_snoozes s
      WHERE s.tenant_id = wi.tenant_id AND s.item_id = wi.id
  )
  AND NOT EXISTS (
      SELECT 1 FROM room_reminders rr
      WHERE rr.tenant_id = wi.tenant_id AND rr.work_item_id = wi.id AND rr.enabled
        AND (rr.next_run_at IS NULL OR rr.next_run_at > sqlc.arg(now)::timestamptz)
  )
  AND NOT EXISTS (
      SELECT 1 FROM active_once_wait_reminders rr
      WHERE rr.tenant_id = wi.tenant_id AND rr.wait_event_key = wi.id
  )
  AND (
      wi.wake_source IS NULL
      OR NOT EXISTS (
          SELECT 1 FROM active_once_wait_reminders rr
          WHERE rr.tenant_id = wi.tenant_id
            AND (
                rr.wait_event_source = wi.wake_source
                OR rr.wait_event_key = wi.wake_source
                OR (COALESCE(rr.wait_event_source, '') || ':' || COALESCE(rr.wait_event_key, '')) = wi.wake_source
            )
            AND EXISTS (
                SELECT 1 FROM work_item_room_links link
                WHERE link.work_item_id = wi.id AND link.tenant_id = wi.tenant_id AND link.room_id = rr.room_id
            )
      )
  )
ORDER BY wi.updated_at ASC, wi.id ASC
LIMIT sqlc.arg(batch_limit)::int;

-- name: LockWorkItemForWaitingWatchdog :one
SELECT wi.id, wi.tenant_id, wi.number, wi.kind, wi.title, wi.description, wi.priority,
       wi.state, wi.resolution, wi.version, wi.created_by_actor_id, wi.updated_by_actor_id,
       wi.archived_at, wi.created_at, wi.updated_at,
       wi.task_source_key, wi.task_execution_generation, wi.task_execution_status,
       wi.task_execution_revision, wi.task_execution_reason_code, wi.task_desired_control,
       wi.task_control_revision, wi.task_control_settled_revision, wi.task_control_outcome,
       wi.task_control_source_kind, wi.task_control_source_id, wi.task_control_requested_by_actor_id,
       wi.task_control_requested_at, wi.task_control_payload,
       wi.task_execution_updated_at, wi.task_next_reconcile_at, wi.task_worker_id,
       wi.task_lease_token_hash, wi.task_lease_generation, wi.task_lease_expires_at, wi.quiet,
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id,
       wi.parent_work_item_id, wi.deliverables_json, wi.waiting_watchdog_notified_at
FROM work_items wi
WHERE wi.id = sqlc.arg(id)::text
FOR UPDATE OF wi;

-- name: MarkWorkItemWaitingWatchdogNotified :one
UPDATE work_items
SET waiting_watchdog_notified_at = sqlc.arg(notified_at)::timestamptz,
    updated_at = sqlc.arg(notified_at)::timestamptz,
    version = version + 1
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND state = 'waiting'
  AND archived_at IS NULL
  AND waiting_watchdog_notified_at IS NULL
RETURNING id, tenant_id, number, kind, title, description, priority, state, resolution, version,
          created_by_actor_id, updated_by_actor_id, archived_at, created_at, updated_at,
          task_source_key, task_execution_generation, task_execution_status,
          task_execution_revision, task_execution_reason_code, task_desired_control,
          task_control_revision, task_control_settled_revision, task_control_outcome,
          task_control_source_kind, task_control_source_id, task_control_requested_by_actor_id,
          task_control_requested_at, task_control_payload,
          task_execution_updated_at, task_next_reconcile_at, task_worker_id,
          task_lease_token_hash, task_lease_generation, task_lease_expires_at, quiet,
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id,
          parent_work_item_id, deliverables_json, waiting_watchdog_notified_at;

-- name: GetWorkItemWatchdogAgentTarget :one
-- Finds an active owning Agent (preferring an assigned active Agent, then the
-- creator if active Agent) along with its sponsor Human actor and direct Room.
SELECT agent.id AS agent_actor_id,
       agent.display_name AS agent_display_name,
       sponsor.id AS sponsor_actor_id,
       sponsor.display_name AS sponsor_display_name,
       COALESCE(direct.id, '')::text AS direct_room_id
FROM work_items wi
JOIN agent_registrations reg
  ON reg.tenant_id = wi.tenant_id
 AND reg.status = 'active'
 AND (
     reg.actor_id = wi.created_by_actor_id
     OR EXISTS (
         SELECT 1 FROM work_item_assignments a
         WHERE a.work_item_id = wi.id
           AND a.tenant_id = wi.tenant_id
           AND a.actor_id = reg.actor_id
     )
 )
JOIN actors agent
  ON agent.id = reg.actor_id
 AND agent.tenant_id = reg.tenant_id
 AND agent.kind = 'agent'
JOIN actors sponsor
  ON sponsor.id = COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id)
 AND sponsor.tenant_id = reg.tenant_id
 AND sponsor.kind = 'human'
LEFT JOIN rooms direct
  ON direct.tenant_id = reg.tenant_id
 AND direct.direct_agent_actor_id = reg.actor_id
 AND direct.direct_human_actor_id = COALESCE(reg.user_artifact_owner_actor_id, reg.represented_human_actor_id, reg.created_by_actor_id)
 AND direct.deletion_started_at IS NULL
 AND direct.deleted_at IS NULL
 AND direct.archived_at IS NULL
WHERE wi.id = sqlc.arg(work_item_id)::text
  AND wi.tenant_id = sqlc.arg(tenant_id)::text
ORDER BY
    EXISTS (
        SELECT 1 FROM work_item_assignments a
        WHERE a.work_item_id = wi.id
          AND a.tenant_id = wi.tenant_id
          AND a.actor_id = reg.actor_id
    ) DESC,
    agent.id ASC
LIMIT 1;
