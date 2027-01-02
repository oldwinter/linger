package document

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// RevokeEnterpriseMemberDocumentAccessTx atomically invalidates every active
// Document accessible to a suspended or offboarded enterprise member (and
// their owned, represented, sponsored, or computer-hosted Agents) inside the
// caller's transaction: it acquires Document advisory locks in sorted
// document_id ASC order, appends document.access_invalidated events,
// increments document_permission_counts.permission_count so previously signed
// collaboration credentials fail on reconnect, and enqueues
// document.runtime_disconnect River jobs for every affected (document, actor)
// pair.
func RevokeEnterpriseMemberDocumentAccessTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, memberAccountID, memberActorID, initiatedByAccountID string,
) error {
	if tx == nil || tenantID == "" || (memberAccountID == "" && memberActorID == "") {
		return nil
	}
	humanActorIDs, err := resolveEnterpriseHumanActorIDsTx(ctx, tx, tenantID, memberAccountID, memberActorID)
	if err != nil {
		return err
	}
	if len(humanActorIDs) == 0 {
		return nil
	}
	initiatedByActorID := humanActorIDs[0]
	if initiatedByAccountID != "" {
		if adminActorID, err := resolveEnterpriseHumanActorIDTx(ctx, tx, tenantID, initiatedByAccountID, ""); err != nil {
			return err
		} else if adminActorID != "" {
			initiatedByActorID = adminActorID
		}
	}

	affectedActorIDs, err := collectEnterpriseAffectedActorIDsTx(ctx, tx, tenantID, humanActorIDs)
	if err != nil {
		return err
	}
	pairs, err := listAccessibleDocumentActorPairsTx(ctx, tx, tenantID, affectedActorIDs)
	if err != nil {
		return err
	}
	return revokeDocumentActorPairsTx(ctx, tx, tenantID, initiatedByActorID, pairs, nil)
}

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

func revokeDocumentActorPairsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, initiatedByActorID string,
	pairs []documentActorPair,
	extraLockDocIDs []string,
) error {
	if len(pairs) == 0 && len(extraLockDocIDs) == 0 {
		return nil
	}
	candidateDocIDs := make([]string, 0, len(pairs)+len(extraLockDocIDs))
	pairDocSet := make(map[string]struct{}, len(pairs))
	for _, pair := range pairs {
		if pair.documentID == "" {
			continue
		}
		candidateDocIDs = append(candidateDocIDs, pair.documentID)
		pairDocSet[pair.documentID] = struct{}{}
	}
	candidateDocIDs = append(candidateDocIDs, extraLockDocIDs...)
	candidateDocIDs = sortedUniqueNonEmpty(candidateDocIDs)
	if len(candidateDocIDs) == 0 {
		return nil
	}
	// Acquire FOR KEY SHARE row locks on Documents in deterministic
	// document_id ASC order before advisory Document locks so concurrent
	// lifecycle mutations (FOR UPDATE -> lock_document_event_scopes) cannot
	// invert lock order against document_events FK checks.
	docRows, err := tx.Query(ctx, `SELECT id, status
		FROM documents
		WHERE tenant_id = $1
		  AND id = ANY($2::text[])
		ORDER BY id ASC
		FOR KEY SHARE`, tenantID, candidateDocIDs)
	if err != nil {
		return err
	}
	allLockedIDs := make([]string, 0, len(candidateDocIDs))
	activePairDocIDs := make([]string, 0, len(pairDocSet))
	activePairSet := make(map[string]struct{}, len(pairDocSet))
	for docRows.Next() {
		var docID, status string
		if scanErr := docRows.Scan(&docID, &status); scanErr != nil {
			docRows.Close()
			return scanErr
		}
		allLockedIDs = append(allLockedIDs, docID)
		if status == "active" {
			if _, inPairs := pairDocSet[docID]; inPairs {
				activePairDocIDs = append(activePairDocIDs, docID)
				activePairSet[docID] = struct{}{}
			}
		}
	}
	if err := docRows.Err(); err != nil {
		docRows.Close()
		return err
	}
	docRows.Close()
	if len(allLockedIDs) == 0 {
		return nil
	}
	if err := Lock(ctx, tx, allLockedIDs); err != nil {
		return err
	}
	if len(activePairDocIDs) == 0 {
		return nil
	}
	var transactionID string
	if err := tx.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&transactionID); err != nil {
		return err
	}
	if err := appendAccessInvalidatedEventsBatch(
		ctx, tx, tenantID, initiatedByActorID, transactionID, activePairDocIDs,
	); err != nil {
		return err
	}
	if err := incrementPermissionCountsBatch(ctx, tx, activePairDocIDs); err != nil {
		return err
	}
	for _, pair := range pairs {
		if _, ok := activePairSet[pair.documentID]; !ok {
			continue
		}
		if err := insertRuntimeDisconnectWithTxID(
			ctx, tx, pair.documentID, pair.actorID, transactionID,
		); err != nil {
			return err
		}
	}
	return nil
}

func resolveEnterpriseHumanActorIDsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, accountID, actorID string,
) ([]string, error) {
	resolved := make([]string, 0, 2)
	if actorID != "" {
		var matched string
		err := tx.QueryRow(ctx, `SELECT id
			FROM actors
			WHERE id = $1 AND tenant_id = $2 AND kind = 'human'`,
			actorID, tenantID).Scan(&matched)
		if err == nil {
			resolved = append(resolved, matched)
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
	}
	if accountID != "" {
		rows, err := tx.Query(ctx, `SELECT id
			FROM actors
			WHERE tenant_id = $1 AND account_id = $2 AND kind = 'human'
			ORDER BY id ASC`, tenantID, accountID)
		if err != nil {
			return nil, err
		}
		accountActorIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return nil, err
		}
		resolved = append(resolved, accountActorIDs...)
	}
	return sortedUniqueNonEmpty(resolved), nil
}

func resolveEnterpriseHumanActorIDTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, accountID, actorID string,
) (string, error) {
	if actorID != "" {
		var resolved string
		err := tx.QueryRow(ctx, `SELECT id
			FROM actors
			WHERE id = $1 AND tenant_id = $2 AND kind = 'human'`,
			actorID, tenantID).Scan(&resolved)
		if err == nil {
			return resolved, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
	}
	if accountID == "" {
		return "", nil
	}
	var resolved string
	err := tx.QueryRow(ctx, `SELECT id
		FROM actors
		WHERE tenant_id = $1 AND account_id = $2 AND kind = 'human'
		ORDER BY id ASC
		LIMIT 1`, tenantID, accountID).Scan(&resolved)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return resolved, nil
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

func listAccessibleDocumentActorPairsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	actorIDs []string,
) ([]documentActorPair, error) {
	rows, err := tx.Query(ctx, `WITH RECURSIVE target_actors AS MATERIALIZED (
		SELECT actor_id
		FROM unnest($2::text[]) AS t(actor_id)
	),
	member_rooms AS (
		SELECT rm.room_id AS id, rm.tenant_id, rm.actor_id, 0 AS depth, ARRAY[rm.room_id] AS visited
		FROM target_actors ta
		JOIN active_room_members rm
		  ON rm.actor_id = ta.actor_id
		 AND rm.tenant_id = $1
		JOIN rooms root_room
		  ON root_room.id = rm.room_id
		 AND root_room.tenant_id = $1
		 AND root_room.deleted_at IS NULL
		UNION ALL
		SELECT child.id, child.tenant_id, mr.actor_id, mr.depth + 1, mr.visited || child.id
		FROM member_rooms mr
		JOIN rooms child
		  ON child.parent_room_id = mr.id
		 AND child.tenant_id = mr.tenant_id
		 AND child.deleted_at IS NULL
		WHERE mr.depth < 16
		  AND NOT (child.id = ANY(mr.visited))
	),
	accessible_pairs AS (
		SELECT d.id AS document_id, ta.actor_id
		FROM target_actors ta
		JOIN documents d
		  ON d.owner_actor_id = ta.actor_id
		 AND d.tenant_id = $1
		 AND d.status = 'active'
		UNION
		SELECT d.id AS document_id, ag.actor_id
		FROM target_actors owner_ta
		JOIN documents d
		  ON d.owner_actor_id = owner_ta.actor_id
		 AND d.tenant_id = $1
		 AND d.status = 'active'
		JOIN target_actors ag
		  ON ag.actor_id <> owner_ta.actor_id
		UNION
		SELECT d.id AS document_id, ta.actor_id
		FROM target_actors ta
		JOIN agent_registrations ag
		  ON ag.actor_id = ta.actor_id
		 AND ag.tenant_id = $1
		JOIN documents d
		  ON d.tenant_id = $1
		 AND d.status = 'active'
		 AND d.owner_actor_id IN (
		     ag.created_by_actor_id,
		     ag.user_artifact_owner_actor_id,
		     ag.represented_human_actor_id
		 )
		UNION
		SELECT d.id AS document_id, ta.actor_id
		FROM target_actors ta
		JOIN agent_registrations ag
		  ON ag.actor_id = ta.actor_id
		 AND ag.tenant_id = $1
		JOIN agent_registrations sibling_reg
		  ON sibling_reg.tenant_id = $1
		 AND COALESCE(sibling_reg.user_artifact_owner_actor_id,
		              sibling_reg.represented_human_actor_id,
		              sibling_reg.created_by_actor_id)
		   = COALESCE(ag.user_artifact_owner_actor_id,
		              ag.represented_human_actor_id,
		              ag.created_by_actor_id)
		JOIN documents d
		  ON d.tenant_id = $1
		 AND d.status = 'active'
		 AND d.owner_actor_kind = 'agent'
		 AND d.owner_actor_id = sibling_reg.actor_id
		UNION
		SELECT c.document_id, c.target_actor_id AS actor_id
		FROM target_actors ta
		JOIN document_direct_collaborators c
		  ON c.target_actor_id = ta.actor_id
		 AND c.tenant_id = $1
		 AND c.status = 'active'
		JOIN documents d
		  ON d.id = c.document_id
		 AND d.tenant_id = $1
		 AND d.status = 'active'
		UNION
		SELECT b.document_id, mr.actor_id
		FROM member_rooms mr
		JOIN document_context_bindings b
		  ON b.room_id = mr.id
		 AND b.tenant_id = $1
		 AND b.binding_kind = 'room'
		 AND b.status = 'active'
		JOIN documents d
		  ON d.id = b.document_id
		 AND d.tenant_id = $1
		 AND d.status = 'active'
		UNION
		SELECT b.document_id, w.owner_actor_id AS actor_id
		FROM target_actors ta
		JOIN personal_wikis w
		  ON w.owner_actor_id = ta.actor_id
		 AND w.tenant_id = $1
		 AND w.deleted_at IS NULL
		JOIN document_context_bindings b
		  ON b.wiki_id = w.id
		 AND b.tenant_id = $1
		 AND b.binding_kind IN ('wiki_source', 'wiki_page')
		 AND b.status = 'active'
		JOIN documents d
		  ON d.id = b.document_id
		 AND d.tenant_id = $1
		 AND d.status = 'active'
		UNION
		SELECT b.document_id, task_actor.actor_id
		FROM (
			SELECT wi.id AS work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_items wi
			  ON wi.created_by_actor_id = ta.actor_id
			 AND wi.tenant_id = $1
			 AND wi.archived_at IS NULL
			UNION
			SELECT a.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_assignments a
			  ON a.actor_id = ta.actor_id
			 AND a.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = a.work_item_id
			 AND wi.tenant_id = $1
			 AND wi.archived_at IS NULL
			UNION
			SELECT r.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_description_references r
			  ON r.actor_id = ta.actor_id
			 AND r.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = r.work_item_id
			 AND wi.tenant_id = $1
			 AND wi.archived_at IS NULL
			UNION
			SELECT r.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_comment_references r
			  ON r.actor_id = ta.actor_id
			 AND r.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = r.work_item_id
			 AND wi.tenant_id = $1
			 AND wi.archived_at IS NULL
			UNION
			SELECT g.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_access_grants g
			  ON g.actor_id = ta.actor_id
			 AND g.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = g.work_item_id
			 AND wi.tenant_id = $1
			 AND wi.archived_at IS NULL
		) task_actor
		JOIN document_context_bindings b
		  ON b.work_item_id = task_actor.work_item_id
		 AND b.tenant_id = $1
		 AND b.binding_kind = 'task'
		 AND b.status = 'active'
		JOIN documents d
		  ON d.id = b.document_id
		 AND d.tenant_id = $1
		 AND d.status = 'active'
	)
	SELECT document_id, actor_id
	FROM accessible_pairs
	ORDER BY document_id ASC, actor_id ASC`, tenantID, actorIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pairs := make([]documentActorPair, 0)
	for rows.Next() {
		var pair documentActorPair
		if err := rows.Scan(&pair.documentID, &pair.actorID); err != nil {
			return nil, err
		}
		pairs = append(pairs, pair)
	}
	return pairs, rows.Err()
}
