package document

import (
	"context"
	"errors"
	"sort"

	"github.com/jackc/pgx/v5"
)

type tenantActorGroup struct {
	tenantID string
	actorIDs []string
}

type lockedDocumentRow struct {
	documentID string
	tenantID   string
}

// RevokeTenantAccountsDocumentCollaborationTx atomically invalidates every
// active Document accessible to any Human Actor belonging to accountIDs inside
// the caller's transaction. It acquires FOR KEY SHARE Document row locks in
// global document_id ASC order before advisory Document event locks, appends
// document.access_invalidated events, increments
// document_permission_counts.permission_count so previously signed stateless
// collaboration credentials fail verification, and enqueues deduplicated
// document.runtime_disconnect River jobs for every affected (document, actor)
// pair.
func RevokeTenantAccountsDocumentCollaborationTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	accountIDs []string,
	initiatedByAccountID string,
) error {
	uniqueAccounts := sortedUniqueNonEmpty(accountIDs)
	if tx == nil || len(uniqueAccounts) == 0 {
		return nil
	}

	groups, err := resolveHumanActorsByAccountIDsTx(ctx, tx, uniqueAccounts)
	if err != nil {
		return err
	}
	if len(groups) == 0 {
		return nil
	}

	allPairs := make([]documentActorPair, 0)
	for _, group := range groups {
		pairs, listErr := listHumanAccessibleDocumentActorPairsTx(ctx, tx, group.tenantID, group.actorIDs)
		if listErr != nil {
			return listErr
		}
		allPairs = append(allPairs, pairs...)
	}
	if len(allPairs) == 0 {
		return nil
	}

	dedupedPairs, candidateDocIDs := dedupeSortedDocumentActorPairs(allPairs)

	// Acquire FOR KEY SHARE row locks on active Documents in canonical global
	// document_id ASC order before advisory Document event locks so concurrent
	// lifecycle or metadata writes (FOR UPDATE -> lock_document_event_scopes)
	// can never invert lock order and trigger 40P01 deadlocks.
	lockedDocs, err := lockActiveDocumentsForKeyShareTx(ctx, tx, candidateDocIDs)
	if err != nil {
		return err
	}
	if len(lockedDocs) == 0 {
		return nil
	}

	allLockedDocIDs := make([]string, 0, len(lockedDocs))
	lockedSet := make(map[string]struct{}, len(lockedDocs))
	docsByTenant := make(map[string][]string, len(groups))
	for _, doc := range lockedDocs {
		allLockedDocIDs = append(allLockedDocIDs, doc.documentID)
		lockedSet[doc.documentID] = struct{}{}
		docsByTenant[doc.tenantID] = append(docsByTenant[doc.tenantID], doc.documentID)
	}

	if err := Lock(ctx, tx, allLockedDocIDs); err != nil {
		return err
	}

	var transactionID string
	if err := tx.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&transactionID); err != nil {
		return err
	}

	if err := appendTenantAccessInvalidatedEventsTx(
		ctx, tx, tenantID, initiatedByAccountID, transactionID, groups, docsByTenant,
	); err != nil {
		return err
	}

	if err := incrementPermissionCountsBatch(ctx, tx, allLockedDocIDs); err != nil {
		return err
	}

	for _, pair := range dedupedPairs {
		if _, ok := lockedSet[pair.documentID]; !ok {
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

func dedupeSortedDocumentActorPairs(allPairs []documentActorPair) ([]documentActorPair, []string) {
	sort.Slice(allPairs, func(i, j int) bool {
		if allPairs[i].documentID != allPairs[j].documentID {
			return allPairs[i].documentID < allPairs[j].documentID
		}
		return allPairs[i].actorID < allPairs[j].actorID
	})
	dedupedPairs := allPairs[:0]
	for _, pair := range allPairs {
		if len(dedupedPairs) > 0 && dedupedPairs[len(dedupedPairs)-1] == pair {
			continue
		}
		dedupedPairs = append(dedupedPairs, pair)
	}
	candidateDocIDs := make([]string, 0, len(dedupedPairs))
	for _, pair := range dedupedPairs {
		if len(candidateDocIDs) == 0 || candidateDocIDs[len(candidateDocIDs)-1] != pair.documentID {
			candidateDocIDs = append(candidateDocIDs, pair.documentID)
		}
	}
	return dedupedPairs, candidateDocIDs
}

func appendTenantAccessInvalidatedEventsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, initiatedByAccountID, transactionID string,
	groups []tenantActorGroup,
	docsByTenant map[string][]string,
) error {
	fallbackActorByTenant := make(map[string]string, len(groups))
	for _, group := range groups {
		if len(group.actorIDs) > 0 {
			fallbackActorByTenant[group.tenantID] = group.actorIDs[0]
		}
	}

	adminActorID := ""
	adminTenantID := ""
	if initiatedByAccountID != "" {
		var err error
		adminActorID, adminTenantID, err = resolveHumanActorByAccountIDTx(ctx, tx, initiatedByAccountID)
		if err != nil {
			return err
		}
	}

	tenantOrder := make([]string, 0, len(docsByTenant))
	for tid := range docsByTenant {
		tenantOrder = append(tenantOrder, tid)
	}
	sort.Strings(tenantOrder)
	for _, groupTenantID := range tenantOrder {
		initiatedByActorID := fallbackActorByTenant[groupTenantID]
		if adminActorID != "" && adminTenantID == groupTenantID {
			initiatedByActorID = adminActorID
		}
		if initiatedByActorID == "" && tenantID == groupTenantID && adminActorID != "" {
			initiatedByActorID = adminActorID
		}
		if initiatedByActorID == "" {
			continue
		}
		if err := appendAccessInvalidatedEventsBatch(
			ctx, tx, groupTenantID, initiatedByActorID, transactionID, docsByTenant[groupTenantID],
		); err != nil {
			return err
		}
	}
	return nil
}

func resolveHumanActorByAccountIDTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID string,
) (actorID, tenantID string, err error) {
	err = tx.QueryRow(ctx, `SELECT id, tenant_id
		FROM actors
		WHERE account_id = $1
		  AND kind = 'human'`, accountID).Scan(&actorID, &tenantID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	return actorID, tenantID, nil
}

func resolveHumanActorsByAccountIDsTx(
	ctx context.Context,
	tx pgx.Tx,
	accountIDs []string,
) ([]tenantActorGroup, error) {
	rows, err := tx.Query(ctx, `SELECT id, tenant_id
		FROM actors
		WHERE account_id = ANY($1::text[])
		  AND kind = 'human'
		ORDER BY tenant_id ASC, id ASC`, accountIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	groups := make([]tenantActorGroup, 0)
	for rows.Next() {
		var actorID, tid string
		if err := rows.Scan(&actorID, &tid); err != nil {
			return nil, err
		}
		if len(groups) == 0 || groups[len(groups)-1].tenantID != tid {
			groups = append(groups, tenantActorGroup{
				tenantID: tid,
				actorIDs: []string{actorID},
			})
			continue
		}
		groups[len(groups)-1].actorIDs = append(groups[len(groups)-1].actorIDs, actorID)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return groups, nil
}

func lockActiveDocumentsForKeyShareTx(
	ctx context.Context,
	tx pgx.Tx,
	candidateDocIDs []string,
) ([]lockedDocumentRow, error) {
	rows, err := tx.Query(ctx, `SELECT id, tenant_id
		FROM documents
		WHERE id = ANY($1::text[])
		  AND status = 'active'
		  AND format = 'blocknote'
		ORDER BY id ASC
		FOR KEY SHARE`, candidateDocIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	locked := make([]lockedDocumentRow, 0, len(candidateDocIDs))
	for rows.Next() {
		var row lockedDocumentRow
		if err := rows.Scan(&row.documentID, &row.tenantID); err != nil {
			return nil, err
		}
		locked = append(locked, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return locked, nil
}

const listHumanAccessibleDocumentActorPairsSQL = `WITH RECURSIVE target_actors AS MATERIALIZED (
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
		 AND d.format = 'blocknote'
		UNION
		SELECT d.id AS document_id, ta.actor_id
		FROM target_actors ta
		JOIN agent_registrations reg
		  ON reg.tenant_id = $1
		 AND (
		     reg.user_artifact_owner_actor_id = ta.actor_id
		     OR reg.represented_human_actor_id = ta.actor_id
		     OR reg.created_by_actor_id = ta.actor_id
		 )
		JOIN documents d
		  ON d.owner_actor_id = reg.actor_id
		 AND d.owner_actor_kind = 'agent'
		 AND d.tenant_id = $1
		 AND d.status = 'active'
		 AND d.format = 'blocknote'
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
		 AND d.format = 'blocknote'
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
		 AND d.format = 'blocknote'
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
		 AND d.format = 'blocknote'
		UNION
		SELECT b.document_id, task_actor.actor_id
		FROM (
			SELECT wi.id AS work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_items wi
			  ON wi.created_by_actor_id = ta.actor_id
			 AND wi.tenant_id = $1
			UNION
			SELECT a.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_assignments a
			  ON a.actor_id = ta.actor_id
			 AND a.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = a.work_item_id
			 AND wi.tenant_id = $1
			UNION
			SELECT r.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_description_references r
			  ON r.actor_id = ta.actor_id
			 AND r.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = r.work_item_id
			 AND wi.tenant_id = $1
			UNION
			SELECT r.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_comment_references r
			  ON r.actor_id = ta.actor_id
			 AND r.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = r.work_item_id
			 AND wi.tenant_id = $1
			UNION
			SELECT g.work_item_id, ta.actor_id
			FROM target_actors ta
			JOIN work_item_access_grants g
			  ON g.actor_id = ta.actor_id
			 AND g.tenant_id = $1
			JOIN work_items wi
			  ON wi.id = g.work_item_id
			 AND wi.tenant_id = $1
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
		 AND d.format = 'blocknote'
	)
	SELECT document_id, actor_id
	FROM accessible_pairs
	ORDER BY document_id ASC, actor_id ASC`

func listHumanAccessibleDocumentActorPairsTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	humanActorIDs []string,
) ([]documentActorPair, error) {
	rows, err := tx.Query(ctx, listHumanAccessibleDocumentActorPairsSQL, tenantID, humanActorIDs)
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
