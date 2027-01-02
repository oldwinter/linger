package document

import (
	"context"
	"errors"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type bindingAccessActor struct {
	actorID string
	owner   bool
}

// CanReadInTx applies the read rule of Get without loading the Document by
// delegating to the strict Human Document access query.
func CanReadInTx(ctx context.Context, tx pgx.Tx, accountID, documentID string) (bool, error) {
	if tx == nil || accountID == "" || documentID == "" {
		return false, ErrInvalidInput
	}
	access, err := resolve_human_document_access_v2(ctx, tx, accountID, documentID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return access.CanRead, nil
}

// resolve_human_document_access_v2 delegates to ResolveHumanDocumentAccessV2Strict
// so CanReadInTx enforces root-room participation, side-chat ownership, and
// active enterprise membership without modifying database migrations.
func resolve_human_document_access_v2(
	ctx context.Context,
	tx pgx.Tx,
	accountID, documentID string,
) (store.ResolveHumanDocumentAccessV2StrictRow, error) {
	return store.New(tx).ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
		AccountID:  accountID,
		DocumentID: documentID,
	})
}

// LockTaskBoundDocuments takes the advisory Document locks for every Document
// bound to a Work Item. Work Item writes that also take delivery Accounts call
// it before those Account locks.
func LockTaskBoundDocuments(ctx context.Context, tx pgx.Tx, tenantID, workItemID string) error {
	_, err := lockTaskBoundDocumentIDs(ctx, tx, tenantID, workItemID)
	return err
}

func lockTaskBoundDocumentIDs(ctx context.Context, tx pgx.Tx, tenantID, workItemID string) ([]string, error) {
	rows, err := tx.Query(ctx, `SELECT binding.document_id
		FROM document_context_bindings binding
		WHERE binding.tenant_id=$1 AND binding.binding_kind='task' AND binding.work_item_id=$2`,
		tenantID, workItemID)
	if err != nil {
		return nil, err
	}
	documentIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if err := Lock(ctx, tx, documentIDs); err != nil {
		return nil, err
	}
	return documentIDs, nil
}

// RecomputeTaskActorAccess invalidates the actor's access to every active
// Document bound to a Work Item after that Actor's Task authority changes.
func RecomputeTaskActorAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, workItemID, actorID, initiatedByActorID string,
) error {
	boundIDs, err := lockTaskBoundDocumentIDs(ctx, tx, tenantID, workItemID)
	if err != nil || len(boundIDs) == 0 {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT document.id
		FROM document_context_bindings binding
		JOIN documents document ON document.id=binding.document_id
		 AND document.tenant_id=binding.tenant_id
		WHERE binding.tenant_id=$1 AND binding.binding_kind='task'
		 AND binding.work_item_id=$2 AND binding.status='active' AND document.status='active'
		ORDER BY document.id
		FOR KEY SHARE OF binding,document`, tenantID, workItemID)
	if err != nil {
		return err
	}
	documentIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return invalidateDocumentsActorsAccess(ctx, tx, tenantID, documentIDs, []string{actorID}, initiatedByActorID)
}

// RecomputeTaskAllActorAccess invalidates the access of every Actor whose
// access to a Task-bound Document can change with Work Item lifecycle.
func RecomputeTaskAllActorAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, workItemID, initiatedByActorID string,
) error {
	boundIDs, err := lockTaskBoundDocumentIDs(ctx, tx, tenantID, workItemID)
	if err != nil || len(boundIDs) == 0 {
		return err
	}
	docRows, err := tx.Query(ctx, `SELECT document.id,document.owner_actor_id
		FROM document_context_bindings binding
		JOIN documents document ON document.id=binding.document_id
		 AND document.tenant_id=binding.tenant_id
		WHERE binding.tenant_id=$1 AND binding.binding_kind='task'
		 AND binding.work_item_id=$2 AND binding.status='active' AND document.status='active'
		ORDER BY document.id
		FOR KEY SHARE OF binding,document`, tenantID, workItemID)
	if err != nil {
		return err
	}
	documentIDs := make([]string, 0)
	actorIDs := make([]string, 0)
	for docRows.Next() {
		var documentID, ownerActorID string
		if err := docRows.Scan(&documentID, &ownerActorID); err != nil {
			docRows.Close()
			return err
		}
		documentIDs = append(documentIDs, documentID)
		actorIDs = append(actorIDs, ownerActorID)
	}
	if err := docRows.Err(); err != nil {
		docRows.Close()
		return err
	}
	docRows.Close()
	if len(documentIDs) == 0 {
		return nil
	}
	actorRows, err := tx.Query(ctx, `WITH task_actors AS (
		SELECT item.created_by_actor_id AS actor_id
		FROM work_items item
		JOIN actors agent ON agent.id=item.created_by_actor_id AND agent.tenant_id=item.tenant_id
		 AND agent.kind='agent'
		WHERE item.id=$2 AND item.tenant_id=$1
		UNION
		SELECT assignment.actor_id
		FROM work_item_assignments assignment
		JOIN actors agent ON agent.id=assignment.actor_id AND agent.tenant_id=assignment.tenant_id
		 AND agent.kind='agent'
		WHERE assignment.work_item_id=$2 AND assignment.tenant_id=$1
		UNION
		SELECT reference.actor_id
		FROM work_item_description_references reference
		JOIN actors agent ON agent.id=reference.actor_id AND agent.tenant_id=reference.tenant_id
		 AND agent.kind='agent'
		WHERE reference.work_item_id=$2 AND reference.tenant_id=$1
		UNION
		SELECT reference.actor_id
		FROM work_item_comment_references reference
		JOIN actors agent ON agent.id=reference.actor_id AND agent.tenant_id=reference.tenant_id
		 AND agent.kind='agent'
		WHERE reference.work_item_id=$2 AND reference.tenant_id=$1
		UNION
		SELECT grant_row.actor_id
		FROM work_item_access_grants grant_row
		JOIN actors agent ON agent.id=grant_row.actor_id AND agent.tenant_id=grant_row.tenant_id
		 AND agent.kind='agent'
		WHERE grant_row.work_item_id=$2 AND grant_row.tenant_id=$1
	)
	SELECT actor_id FROM task_actors ORDER BY actor_id`, tenantID, workItemID)
	if err != nil {
		return err
	}
	taskActorIDs, err := pgx.CollectRows(actorRows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	actorIDs = append(actorIDs, taskActorIDs...)
	return invalidateDocumentsActorsAccess(ctx, tx, tenantID, documentIDs, actorIDs, initiatedByActorID)
}

// RecomputeWikiAllActorAccess invalidates the access of every Actor whose
// access can change when a Personal Wiki is deleted.
func RecomputeWikiAllActorAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, wikiID, initiatedByActorID string,
) error {
	rows, err := tx.Query(ctx, `WITH bound_documents AS MATERIALIZED (
			SELECT DISTINCT document.id,document.owner_actor_id
			FROM document_context_bindings binding
			JOIN documents document ON document.id=binding.document_id
			 AND document.tenant_id=binding.tenant_id
			WHERE binding.tenant_id=$1 AND binding.wiki_id=$2
			 AND binding.binding_kind IN ('wiki_source','wiki_page')
			 AND document.status='active'
		)
		SELECT id,owner_actor_id FROM bound_documents ORDER BY id,owner_actor_id`, tenantID, wikiID)
	if err != nil {
		return err
	}
	type affectedAccess struct {
		documentID string
		actorID    string
	}
	affected := make([]affectedAccess, 0)
	for rows.Next() {
		var access affectedAccess
		if err := rows.Scan(&access.documentID, &access.actorID); err != nil {
			rows.Close()
			return err
		}
		affected = append(affected, access)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, access := range affected {
		if err := invalidateActorAccess(
			ctx, tx, tenantID, access.documentID, access.actorID, initiatedByActorID,
		); err != nil {
			return err
		}
	}
	return nil
}

// AppendBindingUpdatedEvents records one aggregate invalidation for each
// Document whose existing Binding changed in the enclosing transaction.
func AppendBindingUpdatedEvents(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, initiatedByActorID, resourceID string,
	documentIDs []string,
) error {
	sortedDocumentIDs := append([]string(nil), documentIDs...)
	sort.Strings(sortedDocumentIDs)
	previousDocumentID := ""
	for _, documentID := range sortedDocumentIDs {
		if documentID == "" || documentID == previousDocumentID {
			continue
		}
		previousDocumentID = documentID
		eventID := stableCreateID("document_binding_event_", documentID, resourceID)
		if err := appendDocumentEvent(
			ctx, tx, tenantID, documentID, initiatedByActorID, eventID,
			"binding_context", resourceID, "document.binding_updated",
		); err != nil {
			return err
		}
	}
	return nil
}

type actorAccess struct {
	CanRead, CanWrite bool
}

// invalidateActorAccess records that an Actor's access to a Document may have
// changed. It increments the Document's permission count, so every connection
// token signed before stops opening connections, and tells clients to refetch.
// When the Actor can no longer write, the Runtime also closes the Actor's open
// connections after commit, and they reopen under the current access.
func invalidateActorAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, actorID, initiatedByActorID string,
) error {
	return invalidateDocumentsActorsAccess(
		ctx, tx, tenantID, []string{documentID}, []string{actorID}, initiatedByActorID,
	)
}

type documentActorPair struct {
	documentID string
	actorID    string
}

// invalidateDocumentsActorsAccess batches access invalidation across all
// deduplicated (documentID, actorID) combinations in constant SQL roundtrips:
// one txid lookup, one lifecycle-event batch insert per document, one
// permission-count batch update per document, and one set-based write-access
// check across all pairs.
func invalidateDocumentsActorsAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	documentIDs, actorIDs []string,
	initiatedByActorID string,
) error {
	docs := sortedUniqueNonEmpty(documentIDs)
	actors := sortedUniqueNonEmpty(actorIDs)
	if len(docs) == 0 || len(actors) == 0 {
		return nil
	}
	if err := Lock(ctx, tx, docs); err != nil {
		return err
	}
	var transactionID string
	if err := tx.QueryRow(ctx, `SELECT txid_current()::text`).Scan(&transactionID); err != nil {
		return err
	}
	if err := appendAccessInvalidatedEventsBatch(
		ctx, tx, tenantID, initiatedByActorID, transactionID, docs,
	); err != nil {
		return err
	}
	if err := incrementPermissionCountsBatch(ctx, tx, docs); err != nil {
		return err
	}
	disconnects, err := actorsWithoutWriteAccess(ctx, tx, tenantID, docs, actors)
	if err != nil {
		return err
	}
	for _, pair := range disconnects {
		if err := insertRuntimeDisconnectWithTxID(
			ctx, tx, pair.documentID, pair.actorID, transactionID,
		); err != nil {
			return err
		}
	}
	return nil
}

func sortedUniqueNonEmpty(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	sorted := append([]string(nil), values...)
	sort.Strings(sorted)
	unique := sorted[:0]
	for _, value := range sorted {
		if value == "" || (len(unique) > 0 && unique[len(unique)-1] == value) {
			continue
		}
		unique = append(unique, value)
	}
	return unique
}

func appendAccessInvalidatedEventsBatch(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, actorID, transactionID string,
	documentIDs []string,
) error {
	eventIDs := make([]string, len(documentIDs))
	resourceIDs := make([]string, len(documentIDs))
	for i, documentID := range documentIDs {
		operationID := stableCreateID("document_access_", documentID, transactionID)
		resourceIDs[i] = operationID
		eventIDs[i] = stableLifecycleID("document_event_", operationID, "document.access_invalidated")
	}
	_, err := tx.Exec(ctx, `INSERT INTO document_events(
		id,tenant_id,document_id,event_type,actor_id,resource_kind,resource_id,projection_version,occurred_at
	)
	SELECT input.event_id,$1,input.document_id,'document.access_invalidated',$2,
	       'access_epoch',input.resource_id,1,GREATEST(clock_timestamp(),document.updated_at)
	FROM unnest($3::text[],$4::text[],$5::text[]) WITH ORDINALITY AS input(document_id,event_id,resource_id,ord)
	JOIN documents document ON document.id=input.document_id
	ORDER BY input.ord
	ON CONFLICT (id) DO NOTHING`,
		tenantID, actorID, documentIDs, eventIDs, resourceIDs)
	return err
}

func incrementPermissionCountsBatch(ctx context.Context, tx pgx.Tx, documentIDs []string) error {
	_, err := tx.Exec(ctx, `UPDATE document_permission_counts counts
		SET permission_count=counts.permission_count+1
		FROM (SELECT id FROM unnest($1::text[]) AS id ORDER BY id) ordered
		WHERE counts.document_id=ordered.id`, documentIDs)
	return err
}

// activeAgentHostPredicateSQL denies Document access to revoked/archived Agents
// and to Agents hosted on a local_computer whose owner has a non-active
// enterprise membership (matching actor_id or account_id).
const activeAgentHostPredicateSQL = `
		  AND (ag.actor_id IS NULL OR ag.status = 'active')
		  AND (
		      ag.computer_id IS NULL
		      OR NOT EXISTS (
		          SELECT 1
		          FROM local_computers lc
		          JOIN actors comp_owner
		            ON comp_owner.id = lc.owner_actor_id
		           AND comp_owner.tenant_id = lc.owner_tenant_id
		          JOIN enterprise_memberships em
		            ON em.tenant_id = lc.owner_tenant_id
		           AND em.status <> 'active'
		           AND (em.actor_id = comp_owner.id OR (comp_owner.account_id IS NOT NULL AND em.account_id = comp_owner.account_id))
		          WHERE lc.computer_id = ag.computer_id
		            AND lc.owner_tenant_id = a.tenant_id
		      )
		  )`

// actorsWithoutWriteAccess evaluates the exact same five write-access sources
// as currentActorAccess across the full Cartesian set of (documentIDs x actorIDs)
// in one query, returning only the pairs that no longer hold write access.
func actorsWithoutWriteAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	documentIDs, actorIDs []string,
) ([]documentActorPair, error) {
	rows, err := tx.Query(ctx, `WITH target_docs AS (
		SELECT DISTINCT id AS document_id FROM unnest($2::text[]) AS t(id)
	), target_actors AS (
		SELECT DISTINCT t.id AS actor_id
		FROM unnest($3::text[]) AS t(id)
		JOIN actors a ON a.id=t.id AND a.tenant_id=$1
		LEFT JOIN agent_registrations ag
		  ON ag.actor_id=a.id AND ag.tenant_id=a.tenant_id
		LEFT JOIN actors ag_owner
		  ON ag_owner.id=COALESCE(ag.represented_human_actor_id, ag.user_artifact_owner_actor_id, ag.created_by_actor_id)
		 AND ag_owner.tenant_id=a.tenant_id
		 AND ag_owner.kind='human'
		WHERE (
		      a.kind <> 'human'
		      OR NOT EXISTS (
		          SELECT 1 FROM enterprise_memberships em
		          WHERE em.tenant_id=a.tenant_id AND em.status <> 'active'
		            AND (em.actor_id=a.id OR (a.account_id IS NOT NULL AND em.account_id=a.account_id))
		      )
		  )
		  AND (
		      ag_owner.id IS NULL
		      OR NOT EXISTS (
		          SELECT 1 FROM enterprise_memberships em
		          WHERE em.tenant_id=ag_owner.tenant_id AND em.status <> 'active'
		            AND (em.actor_id=ag_owner.id OR (ag_owner.account_id IS NOT NULL AND em.account_id=ag_owner.account_id))
		      )
		  )`+activeAgentHostPredicateSQL+`
	), all_requested_actors AS (
		SELECT DISTINCT id AS actor_id FROM unnest($3::text[]) AS t(id)
	), doc_state AS (
		SELECT document.id AS document_id,
		       document.tenant_id,
		       document.owner_actor_id,
		       document.owner_actor_kind,
		       EXISTS(SELECT 1 FROM document_context_bindings binding
		         WHERE binding.document_id=document.id AND binding.tenant_id=document.tenant_id
		           AND binding.binding_kind='wiki_page') AS is_wiki_page
		FROM target_docs target
		JOIN documents document
		  ON document.id=target.document_id AND document.tenant_id=$1 AND document.status='active'
	), task_items AS (
		SELECT doc.document_id,
		       doc.is_wiki_page,
		       binding.role AS binding_role,
		       item.id AS work_item_id,
		       item.tenant_id,
		       item.created_by_actor_id,
		       item.archived_at IS NULL AND item.state<>'resolved' AS open
		FROM doc_state doc
		JOIN document_context_bindings binding
		  ON binding.document_id=doc.document_id AND binding.tenant_id=doc.tenant_id
		 AND binding.status='active' AND binding.binding_kind='task'
		JOIN work_items item
		  ON item.id=binding.work_item_id AND item.tenant_id=binding.tenant_id
	), writable_pairs AS (
		SELECT doc.document_id,target.actor_id
		FROM doc_state doc
		JOIN target_actors target ON target.actor_id=doc.owner_actor_id
		WHERE NOT doc.is_wiki_page
		UNION
		SELECT doc.document_id,target.actor_id
		FROM doc_state doc
		JOIN target_actors target ON true
		JOIN actors human
		  ON human.id=target.actor_id AND human.tenant_id=doc.tenant_id AND human.kind='human'
		JOIN agent_registrations owner_reg
		  ON owner_reg.actor_id=doc.owner_actor_id AND owner_reg.tenant_id=doc.tenant_id
		 AND COALESCE(owner_reg.user_artifact_owner_actor_id,
		              owner_reg.represented_human_actor_id,
		              owner_reg.created_by_actor_id)=human.id
		WHERE NOT doc.is_wiki_page AND doc.owner_actor_kind='agent'
		UNION
		SELECT doc.document_id,target.actor_id
		FROM doc_state doc
		JOIN target_actors target ON true
		JOIN agent_registrations registration
		  ON registration.actor_id=target.actor_id AND registration.tenant_id=doc.tenant_id
		 AND registration.status='active'
		WHERE NOT doc.is_wiki_page
		  AND COALESCE(registration.user_artifact_owner_actor_id,
		               registration.represented_human_actor_id,
		               registration.created_by_actor_id) IS NOT NULL
		  AND (
		      doc.owner_actor_id=COALESCE(registration.user_artifact_owner_actor_id,
		                                  registration.represented_human_actor_id,
		                                  registration.created_by_actor_id)
		      OR (doc.owner_actor_kind='agent' AND EXISTS (
		          SELECT 1 FROM agent_registrations owner_reg
		          WHERE owner_reg.actor_id=doc.owner_actor_id AND owner_reg.tenant_id=doc.tenant_id
		            AND COALESCE(owner_reg.user_artifact_owner_actor_id,
		                         owner_reg.represented_human_actor_id,
		                         owner_reg.created_by_actor_id)
		              = COALESCE(registration.user_artifact_owner_actor_id,
		                         registration.represented_human_actor_id,
		                         registration.created_by_actor_id)
		      ))
		  )
		UNION
		SELECT doc.document_id,target.actor_id
		FROM doc_state doc
		JOIN document_direct_collaborators collaborator
		  ON collaborator.document_id=doc.document_id AND collaborator.tenant_id=doc.tenant_id
		 AND collaborator.status='active' AND collaborator.role IN ('editor','manager')
		JOIN target_actors target ON target.actor_id=collaborator.target_actor_id
		WHERE NOT doc.is_wiki_page
		UNION
		SELECT doc.document_id,target.actor_id
		FROM doc_state doc
		JOIN document_context_bindings binding
		  ON binding.document_id=doc.document_id AND binding.tenant_id=doc.tenant_id
		 AND binding.status='active' AND binding.binding_kind='room'
		 AND binding.role IN ('editor','manager')
		JOIN rooms room
		  ON room.id=binding.room_id AND room.tenant_id=binding.tenant_id
		 AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
		JOIN rooms access_room
		  ON access_room.id=COALESCE(room.parent_room_id, room.id) AND access_room.tenant_id=binding.tenant_id
		 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
		 AND access_room.parent_room_id IS NULL
		JOIN active_room_members member
		  ON member.room_id=access_room.id AND member.tenant_id=binding.tenant_id
		JOIN target_actors target ON target.actor_id=member.actor_id
		JOIN actors member_actor ON member_actor.id=target.actor_id AND member_actor.tenant_id=doc.tenant_id
		LEFT JOIN agent_registrations member_reg
		  ON member_reg.actor_id=member_actor.id AND member_reg.tenant_id=member_actor.tenant_id
		WHERE NOT doc.is_wiki_page
		  AND (room.side_chat_kind <> 'btw' OR member_actor.kind='agent' OR room.owner_human_actor_id=member_actor.id)
		  AND (access_room.side_chat_kind <> 'btw' OR member_actor.kind='agent' OR access_room.owner_human_actor_id=member_actor.id)
		  AND room_actor_participating(access_room.id, target.actor_id)
		  AND (
		      member_reg.actor_id IS NULL
		      OR member_reg.agent_type <> 'anotherme'
		      OR member_reg.represented_human_actor_id IS NULL
		      OR (
		          (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id=member_reg.represented_human_actor_id)
		          AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id=member_reg.represented_human_actor_id)
		          AND EXISTS (
		              SELECT 1 FROM active_room_members owner_member
		              WHERE owner_member.room_id=access_room.id AND owner_member.tenant_id=access_room.tenant_id
		                AND owner_member.actor_id=member_reg.represented_human_actor_id
		          )
		          AND room_actor_participating(access_room.id, member_reg.represented_human_actor_id)
		      )
		  )
		  AND (member_actor.kind <> 'human' OR NOT EXISTS (
		      SELECT 1 FROM enterprise_memberships em
		      WHERE em.tenant_id=member_actor.tenant_id AND em.status <> 'active'
		        AND (em.actor_id=member_actor.id OR (member_actor.account_id IS NOT NULL AND em.account_id=member_actor.account_id))
		  ))
		UNION
		SELECT doc.document_id,target.actor_id
		FROM doc_state doc
		JOIN document_context_bindings binding
		  ON binding.document_id=doc.document_id AND binding.tenant_id=doc.tenant_id
		 AND binding.status='active' AND binding.binding_kind='wiki_source'
		JOIN personal_wikis wiki
		  ON wiki.id=binding.wiki_id AND wiki.tenant_id=binding.tenant_id
		 AND wiki.deleted_at IS NULL
		JOIN target_actors target ON target.actor_id=wiki.owner_actor_id
		WHERE NOT doc.is_wiki_page
		UNION
		SELECT item.document_id,target.actor_id
		FROM task_items item
		JOIN target_actors target ON true
		JOIN actors participant
		  ON participant.id=target.actor_id AND participant.tenant_id=item.tenant_id
		WHERE NOT item.is_wiki_page
		  AND ((participant.kind='agent' AND item.open)
		       OR (participant.kind='human' AND item.binding_role IN ('editor','manager')))
		  AND (
		      item.created_by_actor_id=target.actor_id
		      OR EXISTS (SELECT 1 FROM work_item_assignments assignment
		        WHERE assignment.work_item_id=item.work_item_id AND assignment.tenant_id=item.tenant_id
		          AND assignment.actor_id=target.actor_id)
		      OR EXISTS (SELECT 1 FROM work_item_description_references reference
		        WHERE reference.work_item_id=item.work_item_id AND reference.tenant_id=item.tenant_id
		          AND reference.actor_id=target.actor_id)
		      OR EXISTS (SELECT 1 FROM work_item_comment_references reference
		        WHERE reference.work_item_id=item.work_item_id AND reference.tenant_id=item.tenant_id
		          AND reference.actor_id=target.actor_id)
		      OR EXISTS (SELECT 1 FROM work_item_access_grants grant_row
		        WHERE grant_row.work_item_id=item.work_item_id AND grant_row.tenant_id=item.tenant_id
		          AND grant_row.actor_id=target.actor_id)
		  )
	)
	SELECT doc.document_id,actor.actor_id
	FROM target_docs doc
	CROSS JOIN all_requested_actors actor
	LEFT JOIN writable_pairs writable
	  ON writable.document_id=doc.document_id AND writable.actor_id=actor.actor_id
	WHERE writable.document_id IS NULL
	ORDER BY doc.document_id,actor.actor_id`, tenantID, documentIDs, actorIDs)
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

// incrementPermissionCount makes every connection token of the Document stale.
// Callers take it after the Document advisory lock (the event they append
// takes it), so the count row is the last lock of a permission change.
func incrementPermissionCount(ctx context.Context, tx pgx.Tx, documentID string) error {
	_, err := tx.Exec(ctx, `UPDATE document_permission_counts SET permission_count=permission_count+1
		WHERE document_id=$1`, documentID)
	return err
}

// currentActorAccess derives the Actor's current Document capabilities from
// explicit ownership, sponsor-owned Agent ownership, direct shares, active
// Room/Wiki Context Bindings, and Task participation.
func currentActorAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, actorID string,
) (actorAccess, error) {
	// Only settlement writes a Wiki page: owning one, as its generator does,
	// and a Wiki page binding both give read access only. Other active
	// Documents require explicit ownership, sponsor relationship, direct share,
	// active Room/Wiki binding, or Work Item participation.
	var access actorAccess
	err := tx.QueryRow(ctx, `WITH active_actor AS (
		SELECT a.id, a.tenant_id, a.kind
		FROM actors a
		LEFT JOIN agent_registrations ag
		  ON ag.actor_id=a.id AND ag.tenant_id=a.tenant_id
		LEFT JOIN actors ag_owner
		  ON ag_owner.id=COALESCE(ag.represented_human_actor_id, ag.user_artifact_owner_actor_id, ag.created_by_actor_id)
		 AND ag_owner.tenant_id=a.tenant_id
		 AND ag_owner.kind='human'
		WHERE a.id=$3 AND a.tenant_id=$2
		  AND (
		      a.kind <> 'human'
		      OR NOT EXISTS (
		          SELECT 1 FROM enterprise_memberships em
		          WHERE em.tenant_id=a.tenant_id AND em.status <> 'active'
		            AND (em.actor_id=a.id OR (a.account_id IS NOT NULL AND em.account_id=a.account_id))
		      )
		  )
		  AND (
		      ag_owner.id IS NULL
		      OR NOT EXISTS (
		          SELECT 1 FROM enterprise_memberships em
		          WHERE em.tenant_id=ag_owner.tenant_id AND em.status <> 'active'
		            AND (em.actor_id=ag_owner.id OR (ag_owner.account_id IS NOT NULL AND em.account_id=ag_owner.account_id))
		      )
		  )`+activeAgentHostPredicateSQL+`
	), wiki_page AS (
		SELECT EXISTS(SELECT 1 FROM document_context_bindings binding
		  WHERE binding.document_id=$1 AND binding.tenant_id=$2
		    AND binding.binding_kind='wiki_page') AS value
	), task_items AS (
		SELECT item.id,item.tenant_id,item.created_by_actor_id,binding.role AS binding_role,
		       item.archived_at IS NULL AND item.state<>'resolved' AS open
		FROM document_context_bindings binding
		JOIN documents document ON document.id=binding.document_id
		 AND document.tenant_id=binding.tenant_id AND document.status='active'
		JOIN work_items item ON item.id=binding.work_item_id AND item.tenant_id=binding.tenant_id
		WHERE binding.document_id=$1 AND binding.tenant_id=$2 AND binding.status='active'
		 AND binding.binding_kind='task'
	), sources AS (
		SELECT true AS can_read,NOT wiki_page.value AS can_write
		FROM documents document CROSS JOIN wiki_page
		WHERE document.id=$1 AND document.tenant_id=$2 AND document.status='active'
		 AND document.owner_actor_id=$3
		UNION ALL
		SELECT true,NOT wiki_page.value
		FROM documents document CROSS JOIN wiki_page
		JOIN actors human ON human.id=$3 AND human.tenant_id=document.tenant_id AND human.kind='human'
		JOIN agent_registrations owner_reg
		  ON owner_reg.actor_id=document.owner_actor_id
		 AND owner_reg.tenant_id=document.tenant_id
		 AND COALESCE(owner_reg.user_artifact_owner_actor_id,
		              owner_reg.represented_human_actor_id,
		              owner_reg.created_by_actor_id)=human.id
		WHERE document.id=$1 AND document.tenant_id=$2 AND document.status='active'
		 AND document.owner_actor_kind='agent'
		UNION ALL
		SELECT true,NOT wiki_page.value
		FROM documents document CROSS JOIN wiki_page
		JOIN agent_registrations registration ON registration.actor_id=$3
		 AND registration.tenant_id=document.tenant_id AND registration.status='active'
		WHERE document.id=$1 AND document.tenant_id=$2 AND document.status='active'
		 AND COALESCE(registration.user_artifact_owner_actor_id,
		              registration.represented_human_actor_id,
		              registration.created_by_actor_id) IS NOT NULL
		 AND (
		     document.owner_actor_id=COALESCE(registration.user_artifact_owner_actor_id,
		                                      registration.represented_human_actor_id,
		                                      registration.created_by_actor_id)
		     OR (document.owner_actor_kind='agent' AND EXISTS (
		         SELECT 1 FROM agent_registrations owner_reg
		         WHERE owner_reg.actor_id=document.owner_actor_id
		           AND owner_reg.tenant_id=document.tenant_id
		           AND COALESCE(owner_reg.user_artifact_owner_actor_id,
		                        owner_reg.represented_human_actor_id,
		                        owner_reg.created_by_actor_id)
		             = COALESCE(registration.user_artifact_owner_actor_id,
		                        registration.represented_human_actor_id,
		                        registration.created_by_actor_id)
		     ))
		 )
		UNION ALL
		SELECT true,collaborator.role IN ('editor','manager') AND NOT wiki_page.value
		FROM document_direct_collaborators collaborator CROSS JOIN wiki_page
		JOIN documents document ON document.id=collaborator.document_id
		 AND document.tenant_id=collaborator.tenant_id AND document.status='active'
		WHERE collaborator.document_id=$1 AND collaborator.tenant_id=$2
		 AND collaborator.target_actor_id=$3 AND collaborator.status='active'
		UNION ALL
		SELECT true,binding.role IN ('editor','manager') AND NOT wiki_page.value
		FROM document_context_bindings binding CROSS JOIN wiki_page
		JOIN documents document ON document.id=binding.document_id
		 AND document.tenant_id=binding.tenant_id AND document.status='active'
		JOIN actors member_actor ON member_actor.id=$3 AND member_actor.tenant_id=binding.tenant_id
		JOIN rooms room ON room.id=binding.room_id AND room.tenant_id=binding.tenant_id
		 AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
		 AND (room.side_chat_kind <> 'btw' OR member_actor.kind='agent' OR room.owner_human_actor_id=member_actor.id)
		JOIN rooms access_room ON access_room.id=COALESCE(room.parent_room_id, room.id)
		 AND access_room.tenant_id=binding.tenant_id
		 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
		 AND access_room.parent_room_id IS NULL
		 AND (access_room.side_chat_kind <> 'btw' OR member_actor.kind='agent' OR access_room.owner_human_actor_id=member_actor.id)
		JOIN active_room_members member ON member.room_id=access_room.id
		 AND member.tenant_id=binding.tenant_id AND member.actor_id=$3
		LEFT JOIN agent_registrations member_reg
		  ON member_reg.actor_id=member_actor.id AND member_reg.tenant_id=member_actor.tenant_id
		WHERE binding.document_id=$1 AND binding.tenant_id=$2 AND binding.status='active'
		 AND binding.binding_kind='room'
		 AND room_actor_participating(access_room.id, $3)
		 AND (
		     member_reg.actor_id IS NULL
		     OR member_reg.agent_type <> 'anotherme'
		     OR member_reg.represented_human_actor_id IS NULL
		     OR (
		         (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id=member_reg.represented_human_actor_id)
		         AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id=member_reg.represented_human_actor_id)
		         AND EXISTS (
		             SELECT 1 FROM active_room_members owner_member
		             WHERE owner_member.room_id=access_room.id AND owner_member.tenant_id=access_room.tenant_id
		               AND owner_member.actor_id=member_reg.represented_human_actor_id
		         )
		         AND room_actor_participating(access_room.id, member_reg.represented_human_actor_id)
		     )
		 )
		 AND (member_actor.kind <> 'human' OR NOT EXISTS (
		     SELECT 1 FROM enterprise_memberships em
		     WHERE em.tenant_id=member_actor.tenant_id AND em.status <> 'active'
		       AND (em.actor_id=member_actor.id OR (member_actor.account_id IS NOT NULL AND em.account_id=member_actor.account_id))
		 ))
		UNION ALL
		SELECT true,binding.binding_kind='wiki_source' AND NOT wiki_page.value
		FROM document_context_bindings binding CROSS JOIN wiki_page
		JOIN documents document ON document.id=binding.document_id
		 AND document.tenant_id=binding.tenant_id AND document.status='active'
		JOIN personal_wikis wiki ON wiki.id=binding.wiki_id
		 AND wiki.tenant_id=binding.tenant_id AND wiki.deleted_at IS NULL
		 AND wiki.owner_actor_id=$3
		WHERE binding.document_id=$1 AND binding.tenant_id=$2 AND binding.status='active'
		 AND binding.binding_kind IN ('wiki_source','wiki_page')
		UNION ALL
		SELECT true,
		       ((participant.kind='agent' AND item.open)
		        OR (participant.kind='human' AND item.binding_role IN ('editor','manager')))
		       AND NOT wiki_page.value
		FROM task_items item CROSS JOIN wiki_page
		JOIN actors participant ON participant.id=$3 AND participant.tenant_id=item.tenant_id
		WHERE item.created_by_actor_id=$3
		 OR EXISTS (SELECT 1 FROM work_item_assignments assignment
		   WHERE assignment.work_item_id=item.id AND assignment.tenant_id=item.tenant_id
		    AND assignment.actor_id=$3)
		 OR EXISTS (SELECT 1 FROM work_item_description_references reference
		   WHERE reference.work_item_id=item.id AND reference.tenant_id=item.tenant_id
		    AND reference.actor_id=$3)
		 OR EXISTS (SELECT 1 FROM work_item_comment_references reference
		   WHERE reference.work_item_id=item.id AND reference.tenant_id=item.tenant_id
		    AND reference.actor_id=$3)
		 OR EXISTS (SELECT 1 FROM work_item_access_grants grant_row
		   WHERE grant_row.work_item_id=item.id AND grant_row.tenant_id=item.tenant_id
		    AND grant_row.actor_id=$3)
	)
	SELECT coalesce(bool_or(sources.can_read),false),coalesce(bool_or(sources.can_write),false)
	FROM active_actor JOIN sources ON true`,
		documentID, tenantID, actorID).Scan(&access.CanRead, &access.CanWrite)
	return access, err
}

// invalidateBindingAccess invalidates the access of every Actor that a changed
// Binding may grant or take away. For Room bindings, contextID may be a root
// Room, a child Thread, or a deeper nested Thread; the recursive room_chain
// resolves the effective membership root Room so non-owner root-Room members
// always receive permission invalidation and runtime disconnect jobs.
func invalidateBindingAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, bindingKind, contextID string,
) error {
	rows, err := tx.Query(ctx, `WITH RECURSIVE room_chain AS (
		SELECT r.id, r.tenant_id, r.parent_room_id, r.deletion_started_at, 0 AS depth, ARRAY[r.id] AS visited
		FROM rooms r
		WHERE $4='room' AND r.id=$3 AND r.tenant_id=$2
		UNION ALL
		SELECT parent.id, parent.tenant_id, parent.parent_room_id, parent.deletion_started_at, c.depth+1, c.visited || parent.id
		FROM room_chain c
		JOIN rooms parent
		  ON parent.id=c.parent_room_id
		 AND parent.tenant_id=c.tenant_id
		 AND parent.deleted_at IS NULL
		WHERE c.parent_room_id IS NOT NULL
		  AND c.depth < 16
		  AND NOT (parent.id = ANY(c.visited))
	),
	membership_room AS (
		SELECT id AS room_id, tenant_id
		FROM room_chain
		WHERE parent_room_id IS NULL
		  AND deletion_started_at IS NULL
		LIMIT 1
	),
	sources AS (
		SELECT owner_actor_id AS actor_id
		FROM documents WHERE id=$1 AND tenant_id=$2
		UNION
		SELECT member.actor_id
		FROM membership_room mr
		JOIN active_room_members member
		  ON member.room_id=mr.room_id
		 AND member.tenant_id=mr.tenant_id
		UNION
		SELECT item.created_by_actor_id
		FROM work_items item
		JOIN actors agent ON agent.id=item.created_by_actor_id AND agent.tenant_id=item.tenant_id
		 AND agent.kind='agent'
		WHERE $4='task' AND item.id=$3 AND item.tenant_id=$2
		 AND item.archived_at IS NULL AND item.state<>'resolved'
		UNION
		SELECT assignment.actor_id
		FROM work_item_assignments assignment
		JOIN work_items item ON item.id=assignment.work_item_id AND item.tenant_id=assignment.tenant_id
		JOIN actors agent ON agent.id=assignment.actor_id AND agent.tenant_id=assignment.tenant_id
		 AND agent.kind='agent'
		WHERE $4='task' AND assignment.work_item_id=$3 AND assignment.tenant_id=$2
		 AND item.archived_at IS NULL AND item.state<>'resolved'
		UNION
		SELECT reference.actor_id
		FROM work_item_description_references reference
		JOIN work_items item ON item.id=reference.work_item_id AND item.tenant_id=reference.tenant_id
		JOIN actors agent ON agent.id=reference.actor_id AND agent.tenant_id=reference.tenant_id
		 AND agent.kind='agent'
		WHERE $4='task' AND reference.work_item_id=$3 AND reference.tenant_id=$2
		 AND item.archived_at IS NULL AND item.state<>'resolved'
		UNION
		SELECT reference.actor_id
		FROM work_item_comment_references reference
		JOIN work_items item ON item.id=reference.work_item_id AND item.tenant_id=reference.tenant_id
		JOIN actors agent ON agent.id=reference.actor_id AND agent.tenant_id=reference.tenant_id
		 AND agent.kind='agent'
		WHERE $4='task' AND reference.work_item_id=$3 AND reference.tenant_id=$2
		 AND item.archived_at IS NULL AND item.state<>'resolved'
		UNION
		SELECT grant_row.actor_id
		FROM work_item_access_grants grant_row
		JOIN work_items item ON item.id=grant_row.work_item_id AND item.tenant_id=grant_row.tenant_id
		JOIN actors agent ON agent.id=grant_row.actor_id AND agent.tenant_id=grant_row.tenant_id
		 AND agent.kind='agent'
		WHERE $4='task' AND grant_row.work_item_id=$3 AND grant_row.tenant_id=$2
		 AND item.archived_at IS NULL AND item.state<>'resolved'
	)
	SELECT DISTINCT sources.actor_id,sources.actor_id=document.owner_actor_id
	FROM documents document JOIN sources ON true
	WHERE document.id=$1 AND document.tenant_id=$2 AND document.status='active'
	ORDER BY sources.actor_id`, documentID, tenantID, contextID, bindingKind)
	if err != nil {
		return err
	}
	accesses := make([]bindingAccessActor, 0)
	for rows.Next() {
		var actorID string
		var owner bool
		if err := rows.Scan(&actorID, &owner); err != nil {
			rows.Close()
			return err
		}
		accesses = append(accesses, bindingAccessActor{actorID: actorID, owner: owner})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	initiatedByActorID := ""
	for _, access := range accesses {
		if access.owner {
			initiatedByActorID = access.actorID
			break
		}
	}
	if initiatedByActorID == "" {
		return ErrNotFound
	}
	actorIDs := make([]string, len(accesses))
	for i, access := range accesses {
		actorIDs[i] = access.actorID
	}
	return invalidateDocumentsActorsAccess(
		ctx, tx, tenantID, []string{documentID}, actorIDs, initiatedByActorID,
	)
}

// MaxDocumentTitleCharacters is the Document title bound its contract states as
// maxLength: the database check counts characters too.
const MaxDocumentTitleCharacters = 255

// ValidDocumentTitle reports whether a title is one the contract allows: one to
// MaxDocumentTitleCharacters characters of valid UTF-8, the unit its maxLength
// states. A CJK title of 255 characters is 765 bytes and still fits.
func ValidDocumentTitle(title string) bool {
	return validCharacterLength(title, MaxDocumentTitleCharacters)
}

func invalidDocumentText(text string) bool {
	return !utf8.ValidString(text) || strings.ContainsRune(text, '\x00')
}

// validCharacterLength reports whether text is one to max characters of valid
// UTF-8, the unit a contract's maxLength states.
func validCharacterLength(text string, limit int) bool {
	if invalidDocumentText(text) {
		return false
	}
	count := utf8.RuneCountInString(text)
	return count >= 1 && count <= limit
}

// maxFolderNameCharacters is the folder name bound the contract states as
// maxLength and the placements check enforces with length(), which counts
// characters: a CJK folder name of 255 characters is 765 bytes and still fits.
const maxFolderNameCharacters = 255

// validFolderName reports whether a folder name is one to
// maxFolderNameCharacters characters of valid UTF-8.
func validFolderName(name string) bool {
	return validCharacterLength(name, maxFolderNameCharacters)
}

// folderUpdateNameValid reports whether an update's optional name is one to
// write: an empty name is a move without a rename, which must stay allowed.
func folderUpdateNameValid(name string) bool {
	return name == "" || validFolderName(name)
}

// canBindDocumentForAccess reports whether the Human may bind the Document
// to another Context or list it in the shareable view. Only the Document's
// content owner may.
func canBindDocumentForAccess(access *AccessEnvelopeV2) bool {
	return access != nil && access.ContentRole == "owner"
}
