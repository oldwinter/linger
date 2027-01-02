package opscanvas

import (
	"context"
	"fmt"
)

// AuthorizeHandoffEndpoints verifies live tenant, account, and actor
// authorization for the requested handoff endpoints directly by ID without
// canvas display-window recency cutoffs (such as recentDoneWindow) or LIMIT
// truncation. Missing, deleted, archived-task, or unauthorized endpoints return
// false; database errors are propagated so callers fail closed.
func (r *postgresReader) AuthorizeHandoffEndpoints(
	ctx context.Context,
	scope Scope,
	endpoints []HandoffEndpoint,
) (map[string]bool, error) {
	if err := validateScope(scope); err != nil {
		return nil, err
	}
	unique := dedupeHandoffEndpoints(endpoints)
	authorized := make(map[string]bool, len(unique))
	for _, ep := range unique {
		authorized[ep.CanonicalNodeID()] = false
	}
	if r == nil || r.pool == nil || len(unique) == 0 {
		return authorized, nil
	}

	lookupCtx, cancel := withBoundedInLockLookupTimeout(ctx)
	defer cancel()

	var roomIDs, agentIDs, taskIDs []string
	for _, ep := range unique {
		switch ep.Kind {
		case HandoffEndpointKindRoom:
			if ep.ValidSource() {
				roomIDs = append(roomIDs, ep.ID)
			}
		case HandoffEndpointKindAgent:
			if ep.ValidSource() {
				agentIDs = append(agentIDs, ep.ID)
			}
		case HandoffEndpointKindTask:
			if ep.ValidSource() {
				taskIDs = append(taskIDs, ep.ID)
			}
		}
	}

	if len(roomIDs) > 0 {
		if err := lookupCtx.Err(); err != nil {
			return nil, fmt.Errorf("authorize ops canvas rooms by id: %w", err)
		}
		if err := r.authorizeRoomsByID(lookupCtx, scope, roomIDs, authorized); err != nil {
			return nil, fmt.Errorf("authorize ops canvas rooms by id: %w", err)
		}
	}
	if len(agentIDs) > 0 {
		if err := lookupCtx.Err(); err != nil {
			return nil, fmt.Errorf("authorize ops canvas agents by id: %w", err)
		}
		if err := r.authorizeAgentsByID(lookupCtx, scope, agentIDs, authorized); err != nil {
			return nil, fmt.Errorf("authorize ops canvas agents by id: %w", err)
		}
	}
	if len(taskIDs) > 0 {
		if err := lookupCtx.Err(); err != nil {
			return nil, fmt.Errorf("authorize ops canvas tasks by id: %w", err)
		}
		if err := r.authorizeTasksByID(lookupCtx, scope, taskIDs, authorized); err != nil {
			return nil, fmt.Errorf("authorize ops canvas tasks by id: %w", err)
		}
	}
	return authorized, nil
}

func (r *postgresReader) authorizeRoomsByID(
	ctx context.Context,
	scope Scope,
	roomIDs []string,
	authorized map[string]bool,
) error {
	const query = `
SELECT rm.id
FROM rooms rm
JOIN actors caller
  ON caller.tenant_id = rm.tenant_id
 AND caller.id = $3
 AND caller.account_id = $2
 AND caller.kind = 'human'
JOIN rooms access_room
  ON access_room.id = COALESCE(rm.parent_room_id, rm.id)
 AND access_room.tenant_id = rm.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = rm.tenant_id
 AND membership.actor_id = caller.id
WHERE rm.tenant_id = $1
  AND rm.id = ANY($4::text[])
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND (
      coalesce(rm.side_chat_kind, '') <> 'btw'
      OR rm.owner_human_actor_id = caller.id
  )
  AND (
      coalesce(access_room.side_chat_kind, '') <> 'btw'
      OR access_room.owner_human_actor_id = caller.id
  )
  AND room_actor_participating(access_room.id, caller.id)
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.actor_id = caller.id
        AND em.status <> 'active'
  )
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND caller.account_id IS NOT NULL
        AND em.account_id = caller.account_id
        AND em.status <> 'active'
  )`

	lookupCtx, cancel := withBoundedInLockLookupTimeout(ctx)
	defer cancel()

	rows, err := r.pool.Query(lookupCtx, query, scope.TenantID, scope.AccountID, scope.HumanActorID, nonNilSlice(roomIDs))
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		authorized[RoomNodeID(id)] = true
	}
	return rows.Err()
}

func (r *postgresReader) authorizeAgentsByID(
	ctx context.Context,
	scope Scope,
	agentIDs []string,
	authorized map[string]bool,
) error {
	const query = `
SELECT reg.actor_id
FROM agent_registrations reg
JOIN actors agent
  ON agent.id = reg.actor_id
 AND agent.tenant_id = reg.tenant_id
JOIN actors caller
  ON caller.tenant_id = reg.tenant_id
 AND caller.id = $3
 AND caller.account_id = $2
 AND caller.kind = 'human'
WHERE reg.tenant_id = $1
  AND reg.actor_id = ANY($4::text[])
  AND reg.status = 'active'
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.actor_id = caller.id
        AND em.status <> 'active'
  )
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND caller.account_id IS NOT NULL
        AND em.account_id = caller.account_id
        AND em.status <> 'active'
  )
  AND (
      reg.visibility_scope = 'workspace'
      OR reg.created_by_actor_id = caller.id
      OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = caller.id)
      OR EXISTS (
          SELECT 1
          FROM active_room_members caller_membership
          JOIN rooms shared_room
            ON shared_room.id = caller_membership.room_id
           AND shared_room.tenant_id = reg.tenant_id
           AND shared_room.parent_room_id IS NULL
           AND shared_room.deleted_at IS NULL
           AND shared_room.deletion_started_at IS NULL
           AND (
               coalesce(shared_room.side_chat_kind, '') <> 'btw'
               OR shared_room.owner_human_actor_id = caller.id
           )
          JOIN active_room_members agent_membership
            ON agent_membership.room_id = shared_room.id
           AND agent_membership.tenant_id = reg.tenant_id
           AND agent_membership.actor_id = reg.actor_id
          WHERE caller_membership.actor_id = caller.id
            AND caller_membership.tenant_id = reg.tenant_id
            AND room_actor_participating(shared_room.id, caller.id)
            AND room_actor_participating(shared_room.id, reg.actor_id)
            AND (
                reg.agent_type <> 'anotherme'
                OR reg.represented_human_actor_id IS NULL
                OR room_actor_participating(shared_room.id, reg.represented_human_actor_id)
            )
      )
  )`

	lookupCtx, cancel := withBoundedInLockLookupTimeout(ctx)
	defer cancel()

	rows, err := r.pool.Query(lookupCtx, query, scope.TenantID, scope.AccountID, scope.HumanActorID, nonNilSlice(agentIDs))
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var actorID string
		if err := rows.Scan(&actorID); err != nil {
			return err
		}
		authorized[AgentNodeID(actorID)] = true
	}
	return rows.Err()
}

func (r *postgresReader) authorizeTasksByID(
	ctx context.Context,
	scope Scope,
	taskIDs []string,
	authorized map[string]bool,
) error {
	query := `
WITH authorized_agents AS (
    SELECT reg.actor_id
    FROM agent_registrations reg
    JOIN actors agent
      ON agent.id = reg.actor_id
     AND agent.tenant_id = reg.tenant_id
    JOIN actors caller
      ON caller.tenant_id = reg.tenant_id
     AND caller.id = $3
     AND caller.account_id = $2
     AND caller.kind = 'human'
    WHERE reg.tenant_id = $1
      AND reg.status = 'active'
      AND reg.agent_type IN ('general', 'anotherme')
      AND (
          reg.created_by_actor_id = caller.id
          OR reg.user_artifact_owner_actor_id = caller.id
          OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = caller.id)
          OR (reg.agent_type = 'general' AND reg.visibility_scope = 'workspace')
      )
),
auth_agent_ids AS (
    SELECT coalesce(array_agg(actor_id), '{}'::text[]) AS ids
    FROM authorized_agents
)
SELECT wi.id
FROM work_items wi
JOIN actors caller
  ON caller.tenant_id = wi.tenant_id
 AND caller.id = $3
 AND caller.account_id = $2
 AND caller.kind = 'human'
CROSS JOIN auth_agent_ids
WHERE wi.tenant_id = $1
  AND wi.id = ANY($4::text[])
  AND wi.archived_at IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.actor_id = caller.id
        AND em.status <> 'active'
  )
  AND NOT EXISTS (
      SELECT 1
      FROM enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND caller.account_id IS NOT NULL
        AND em.account_id = caller.account_id
        AND em.status <> 'active'
  )
  AND ` + taskVisibilitySQL("wi", "caller.id", "auth_agent_ids.ids")

	lookupCtx, cancel := withBoundedInLockLookupTimeout(ctx)
	defer cancel()

	rows, err := r.pool.Query(lookupCtx, query, scope.TenantID, scope.AccountID, scope.HumanActorID, nonNilSlice(taskIDs))
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		authorized[TaskNodeID(id)] = true
	}
	return rows.Err()
}
