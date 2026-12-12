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
    resolution, version, created_by_actor_id, updated_by_actor_id, external_links, goal_id
)
VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', NULL, 1, $8, $8, sqlc.arg(external_links)::jsonb, sqlc.narg(goal_id)::text)
RETURNING id, tenant_id, number, kind, title, description, priority, state, resolution, version,
          created_by_actor_id, updated_by_actor_id, archived_at, created_at, updated_at,
          task_source_key, task_execution_generation, task_execution_status,
          task_execution_revision, task_execution_reason_code, task_desired_control,
          task_control_revision, task_control_settled_revision, task_control_outcome,
          task_control_source_kind, task_control_source_id, task_control_requested_by_actor_id,
          task_control_requested_at, task_control_payload,
          task_execution_updated_at, task_next_reconcile_at, task_worker_id,
          task_lease_token_hash, task_lease_generation, task_lease_expires_at, quiet,
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id;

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
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id
FROM work_items wi
WHERE wi.id=sqlc.arg(id)::text
  AND EXISTS (
      SELECT 1 FROM actors caller
      WHERE caller.tenant_id=wi.tenant_id
        AND caller.account_id=sqlc.arg(account_id)::text
        AND caller.kind='human'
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
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id
FROM work_items wi
WHERE wi.id=sqlc.arg(id)::text
  AND EXISTS (
      SELECT 1 FROM actors caller
      WHERE caller.tenant_id=wi.tenant_id
        AND caller.account_id=sqlc.arg(account_id)::text
        AND caller.kind='human'
  )
FOR UPDATE OF wi;

-- name: ListWorkItemsForHuman :many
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
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id
FROM work_items wi
WHERE wi.tenant_id=sqlc.arg(tenant_id)::text
  AND EXISTS (
      SELECT 1 FROM actors caller
      WHERE caller.tenant_id=wi.tenant_id
        AND caller.account_id=sqlc.arg(account_id)::text
        AND caller.kind='human'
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
                FROM work_item_assignments sponsored_assignment
                JOIN agent_registrations registration
                  ON registration.actor_id=sponsored_assignment.actor_id
                 AND registration.tenant_id=wi.tenant_id
                WHERE sponsored_assignment.work_item_id=wi.id
                  AND registration.created_by_actor_id=caller.id
            )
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
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id;

-- name: TransitionWorkItem :one
UPDATE work_items
SET state=sqlc.arg(state),
    resolution=sqlc.narg(resolution),
    wait_reason=sqlc.narg(wait_reason),
    wake_source=sqlc.narg(wake_source),
    snoozed_until=NULL,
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
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id;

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
          wait_reason, wake_source, snoozed_until, external_links, external_taint, goal_id;

-- name: UpdateDelegatedTaskStateAndLinks :one
UPDATE work_items
SET state=sqlc.arg(state)::text,
    resolution=sqlc.narg(resolution)::text,
    wait_reason=sqlc.narg(wait_reason)::text,
    wake_source=sqlc.narg(wake_source)::text,
    snoozed_until=CASE WHEN state<>sqlc.arg(state)::text THEN NULL ELSE snoozed_until END,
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
  AND registration.created_by_actor_id = sqlc.arg(human_actor_id)::text
  AND agent.kind = 'agent';

-- name: ListWorkItemsForRoom :many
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
       wi.wait_reason, wi.wake_source, wi.snoozed_until, wi.external_links, wi.external_taint, wi.goal_id
FROM work_items wi
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND (sqlc.arg(include_archived)::boolean OR wi.archived_at IS NULL)
  AND EXISTS (
      SELECT 1 FROM actors caller
      WHERE caller.tenant_id = wi.tenant_id
        AND caller.account_id = sqlc.arg(account_id)::text
        AND caller.kind = 'human'
        AND (
            EXISTS (
                SELECT 1 FROM work_item_room_links link
                WHERE link.work_item_id = wi.id
                  AND link.tenant_id = wi.tenant_id
                  AND link.link_type IN ('origin', 'work')
                  AND link.room_id = sqlc.arg(room_id)::text
            )
            OR (
                sqlc.arg(peer_actor_id)::text <> ''
                AND EXISTS (
                    SELECT 1 FROM work_item_assignments assignment
                    JOIN actors peer
                      ON peer.id = assignment.actor_id
                     AND peer.tenant_id = wi.tenant_id
                     AND peer.kind = 'agent'
                    JOIN agent_registrations registration
                      ON registration.actor_id = assignment.actor_id
                     AND registration.tenant_id = wi.tenant_id
                     AND registration.status = 'active'
                     AND registration.created_by_actor_id = caller.id
                    WHERE assignment.work_item_id = wi.id
                      AND assignment.tenant_id = wi.tenant_id
                      AND assignment.actor_id = sqlc.arg(peer_actor_id)::text
                )
            )
        )
  )
  AND (
      NOT sqlc.arg(has_cursor)::boolean
      OR (
          CASE
              WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
              WHEN wi.state IN ('in_progress', 'waiting') THEN 1
              WHEN wi.state = 'open' THEN 2
              ELSE 3
          END > sqlc.arg(cursor_rank)::int
          OR (
              CASE
                  WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
                  WHEN wi.state IN ('in_progress', 'waiting') THEN 1
                  WHEN wi.state = 'open' THEN 2
                  ELSE 3
              END = sqlc.arg(cursor_rank)::int
              AND (wi.updated_at, wi.id) < (sqlc.arg(cursor_updated_at)::timestamptz, sqlc.arg(cursor_id)::text)
          )
      )
  )
ORDER BY
  CASE
      WHEN wi.task_execution_status IN ('running', 'waiting_for_approval') THEN 0
      WHEN wi.state IN ('in_progress', 'waiting') THEN 1
      WHEN wi.state = 'open' THEN 2
      ELSE 3
  END ASC,
  wi.updated_at DESC,
  wi.id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: ListVisibleRoomDisplayNamesForHuman :many
SELECT r.id,
       CASE
           WHEN r.direct_agent_actor_id IS NOT NULL THEN COALESCE(NULLIF(BTRIM(peer.display_name), ''), NULLIF(BTRIM(r.name), ''), '')
           ELSE COALESCE(NULLIF(BTRIM(r.name), ''), NULLIF(BTRIM(access_room.name), ''), '')
       END::text AS display_name
FROM rooms r
JOIN actors caller
  ON caller.tenant_id = r.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN rooms access_room
  ON access_room.id = COALESCE(r.parent_room_id, r.id)
 AND access_room.deleted_at IS NULL
JOIN room_members membership
  ON membership.room_id = access_room.id
 AND membership.actor_id = caller.id
LEFT JOIN actors peer
  ON peer.id = r.direct_agent_actor_id
 AND peer.tenant_id = r.tenant_id
WHERE r.tenant_id = sqlc.arg(tenant_id)::text
  AND r.deleted_at IS NULL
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
 AND direct.direct_human_actor_id = registration.created_by_actor_id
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
 AND direct.direct_human_actor_id = registration.created_by_actor_id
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
     AND direct.direct_human_actor_id = registration.created_by_actor_id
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
