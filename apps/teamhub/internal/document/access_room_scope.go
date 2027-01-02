package document

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// LockActiveDocuments acquires FOR KEY SHARE Document row locks in
// deterministic document_id ASC order and then takes advisory Document event
// locks so callers never invert lock order against lifecycle mutations
// (FOR UPDATE OF documents -> lock_document_event_scopes).
func LockActiveDocuments(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	documentIDs []string,
) error {
	uniqueDocs := sortedUniqueNonEmpty(documentIDs)
	if len(uniqueDocs) == 0 {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT id
		FROM documents
		WHERE tenant_id = $1
		  AND id = ANY($2::text[])
		ORDER BY id
		FOR KEY SHARE`, tenantID, uniqueDocs)
	if err != nil {
		return err
	}
	if _, err := pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
		return err
	}
	return Lock(ctx, tx, uniqueDocs)
}

// LockRoomScopeBoundDocuments takes FOR KEY SHARE Document row locks and
// advisory Document locks in deterministic order for every Document bound to
// any root Room in roomIDs or any of their descendant Threads (bounded to
// depth 16, cycle-safe). Callers must acquire delivery Room locks first.
func LockRoomScopeBoundDocuments(
	ctx context.Context,
	tx pgx.Tx,
	tenantID string,
	roomIDs []string,
) error {
	uniqueRooms := sortedUniqueNonEmpty(roomIDs)
	if len(uniqueRooms) == 0 {
		return nil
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
	SELECT document.id
	FROM documents document
	WHERE document.tenant_id = $1
	  AND document.id IN (
	      SELECT binding.document_id
	      FROM descendant_rooms room
	      JOIN document_context_bindings binding
	        ON binding.room_id = room.id
	       AND binding.tenant_id = room.tenant_id
	       AND binding.binding_kind = 'room'
	  )
	ORDER BY document.id
	FOR KEY SHARE OF document`, tenantID, uniqueRooms)
	if err != nil {
		return err
	}
	documentIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return Lock(ctx, tx, documentIDs)
}

// RecomputeRoomMemberRevocationAccess invalidates the actor's access to every
// active Document bound to roomID or any of its descendant Threads (bounded to
// depth 16, cycle-safe) whose authority may change when Room membership or
// active participation is revoked.
func RecomputeRoomMemberRevocationAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, roomID, actorID, initiatedByActorID string,
) error {
	rows, err := tx.Query(ctx, `WITH RECURSIVE descendant_rooms AS (
		SELECT r.id, r.tenant_id, 0 AS depth, ARRAY[r.id] AS visited
		FROM rooms r
		WHERE r.tenant_id = $1
		  AND r.id = $2
		UNION ALL
		SELECT child.id, child.tenant_id, dr.depth + 1, dr.visited || child.id
		FROM descendant_rooms dr
		JOIN rooms child
		  ON child.parent_room_id = dr.id
		 AND child.tenant_id = dr.tenant_id
		WHERE dr.depth < 16
		  AND NOT (child.id = ANY(dr.visited))
	)
	SELECT document.id
	FROM documents document
	WHERE document.tenant_id = $1
	  AND document.status = 'active'
	  AND EXISTS (
	      SELECT 1
	      FROM descendant_rooms room
	      JOIN document_context_bindings binding
	        ON binding.room_id = room.id
	       AND binding.tenant_id = room.tenant_id
	      WHERE binding.tenant_id = $1
	        AND binding.document_id = document.id
	        AND binding.binding_kind = 'room'
	        AND binding.status = 'active'
	  )
	ORDER BY document.id
	FOR KEY SHARE OF document`, tenantID, roomID)
	if err != nil {
		return err
	}
	documentIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return invalidateDocumentsActorsAccess(ctx, tx, tenantID, documentIDs, []string{actorID}, initiatedByActorID)
}

// RecomputeRoomMemberAdmissionAccess invalidates a newly active or rejoined
// member's access to every active Document bound to roomID or any live
// descendant Thread under roomID (bounded to depth 16, cycle-safe).
func RecomputeRoomMemberAdmissionAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, roomID, actorID, initiatedByActorID string,
) error {
	rows, err := tx.Query(ctx, `WITH RECURSIVE descendant_rooms AS (
		SELECT r.id, r.tenant_id, 0 AS depth, ARRAY[r.id] AS visited
		FROM rooms r
		WHERE r.tenant_id = $1
		  AND r.id = $2
		  AND r.parent_room_id IS NULL
		  AND r.deleted_at IS NULL
		  AND r.deletion_started_at IS NULL
		UNION ALL
		SELECT child.id, child.tenant_id, dr.depth + 1, dr.visited || child.id
		FROM descendant_rooms dr
		JOIN rooms child
		  ON child.parent_room_id = dr.id
		 AND child.tenant_id = dr.tenant_id
		 AND child.deleted_at IS NULL
		 AND child.deletion_started_at IS NULL
		WHERE dr.depth < 16
		  AND NOT (child.id = ANY(dr.visited))
	)
	SELECT document.id
	FROM documents document
	WHERE document.tenant_id = $1
	  AND document.status = 'active'
	  AND EXISTS (
	      SELECT 1
	      FROM descendant_rooms room
	      JOIN document_context_bindings binding
	        ON binding.room_id = room.id
	       AND binding.tenant_id = room.tenant_id
	      WHERE binding.tenant_id = $1
	        AND binding.document_id = document.id
	        AND binding.binding_kind = 'room'
	        AND binding.status = 'active'
	  )
	ORDER BY document.id
	FOR KEY SHARE OF document`, tenantID, roomID)
	if err != nil {
		return err
	}
	documentIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return invalidateDocumentsActorsAccess(ctx, tx, tenantID, documentIDs, []string{actorID}, initiatedByActorID)
}
