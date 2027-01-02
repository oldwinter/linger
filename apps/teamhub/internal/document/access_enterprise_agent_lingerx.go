package document

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// RevokeDeletedAgentDocumentAccessTx atomically invalidates every active
// Document accessible to a deleted Agent (including direct collaborators,
// Agent-owned, sponsor/owner personal, sibling-Agent, task-bound, wiki-bound,
// and Room/nested-Thread-bound Documents) in canonical lock order
// (documents FOR KEY SHARE ORDER BY id ASC -> lock_document_event_scopes),
// increments document_permission_counts, appends document.access_invalidated
// events, and enqueues document.runtime_disconnect River jobs. Callers must
// acquire delivery Room locks for scopeRoomIDs before calling this helper.
func RevokeDeletedAgentDocumentAccessTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentActorID, initiatedByActorID string,
	scopeRoomIDs []string,
) error {
	if tx == nil || tenantID == "" || agentActorID == "" {
		return nil
	}
	if initiatedByActorID == "" {
		initiatedByActorID = agentActorID
	}
	pairs, err := listAccessibleDocumentActorPairsTx(ctx, tx, tenantID, []string{agentActorID})
	if err != nil {
		return err
	}
	extraLockDocIDs, err := listRoomScopeBoundDocumentIDsTx(ctx, tx, tenantID, scopeRoomIDs)
	if err != nil {
		return err
	}
	return revokeDocumentActorPairsTx(ctx, tx, tenantID, initiatedByActorID, pairs, extraLockDocIDs)
}

func listRoomScopeBoundDocumentIDsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	roomIDs []string,
) ([]string, error) {
	uniqueRooms := sortedUniqueNonEmpty(roomIDs)
	if len(uniqueRooms) == 0 {
		return nil, nil
	}
	rows, err := tx.Query(ctx, `WITH RECURSIVE descendant_rooms AS (
		SELECT r.id, r.tenant_id, 0 AS depth, ARRAY[r.id] AS visited
		FROM rooms r
		WHERE r.tenant_id = $1
		  AND r.id = ANY($2::text[])
		UNION ALL
		SELECT child.id, child.tenant_id, dr.depth + 1, dr.visited || child.id
		FROM descendant_rooms dr
		JOIN rooms child
		  ON child.parent_room_id = dr.id
		 AND child.tenant_id = dr.tenant_id
		WHERE dr.depth < 16
		  AND NOT (child.id = ANY(dr.visited))
	)
	SELECT DISTINCT binding.document_id
	FROM descendant_rooms room
	JOIN document_context_bindings binding
	  ON binding.room_id = room.id
	 AND binding.tenant_id = room.tenant_id
	 AND binding.binding_kind = 'room'
	ORDER BY binding.document_id ASC`, tenantID, uniqueRooms)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func collectEnterpriseAffectedActorIDsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	humanActorIDs []string,
) ([]string, error) {
	rows, err := tx.Query(ctx, `SELECT reg.actor_id
		FROM agent_registrations reg
		WHERE reg.tenant_id = $1
		  AND (
		      reg.created_by_actor_id = ANY($2::text[])
		      OR reg.represented_human_actor_id = ANY($2::text[])
		      OR reg.user_artifact_owner_actor_id = ANY($2::text[])
		      OR reg.computer_id IN (
		          SELECT lc.computer_id
		          FROM local_computers lc
		          WHERE lc.owner_tenant_id = $1
		            AND lc.owner_actor_id = ANY($2::text[])
		      )
		  )
		ORDER BY reg.actor_id`, tenantID, humanActorIDs)
	if err != nil {
		return nil, err
	}
	agentActorIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	combined := make([]string, 0, len(humanActorIDs)+len(agentActorIDs))
	combined = append(combined, humanActorIDs...)
	combined = append(combined, agentActorIDs...)
	return sortedUniqueNonEmpty(combined), nil
}
