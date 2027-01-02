package document

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// LockRoomScopeBoundDocuments takes FOR KEY SHARE Document row locks and
// advisory Document locks in deterministic order for every active Document
// bound to any root Room in roomIDs or any of their child Threads. Callers
// must acquire delivery Room locks first.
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
	rows, err := tx.Query(ctx, `SELECT document.id
		FROM documents document
		WHERE document.tenant_id = $1
		  AND document.status = 'active'
		  AND document.id IN (
		      SELECT binding.document_id
		      FROM rooms room
		      JOIN document_context_bindings binding
		        ON binding.room_id = room.id
		       AND binding.tenant_id = room.tenant_id
		       AND binding.binding_kind = 'room'
		       AND binding.status = 'active'
		      WHERE room.tenant_id = $1
		        AND (room.id = ANY($2::text[]) OR room.parent_room_id = ANY($2::text[]))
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
// active Document bound to roomID or any of its child Threads whose authority
// may change when Room membership or active participation is revoked.
func RecomputeRoomMemberRevocationAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, roomID, actorID, initiatedByActorID string,
) error {
	rows, err := tx.Query(ctx, `SELECT document.id
		FROM documents document
		WHERE document.tenant_id = $1
		  AND document.status = 'active'
		  AND EXISTS (
		      SELECT 1
		      FROM document_context_bindings binding
		      JOIN rooms room
		        ON room.id = binding.room_id
		       AND room.tenant_id = binding.tenant_id
		      WHERE binding.tenant_id = $1
		        AND binding.document_id = document.id
		        AND binding.binding_kind = 'room'
		        AND binding.status = 'active'
		        AND (room.id = $2 OR room.parent_room_id = $2)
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
// member's access to every active Document bound to roomID or any live child
// Thread under roomID.
func RecomputeRoomMemberAdmissionAccess(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, roomID, actorID, initiatedByActorID string,
) error {
	rows, err := tx.Query(ctx, `SELECT DISTINCT binding.document_id
		FROM document_context_bindings binding
		JOIN documents document
		  ON document.id = binding.document_id
		 AND document.tenant_id = binding.tenant_id
		 AND document.status = 'active'
		JOIN rooms room
		  ON room.id = binding.room_id
		 AND room.tenant_id = binding.tenant_id
		 AND room.deleted_at IS NULL
		 AND room.deletion_started_at IS NULL
		JOIN rooms access_room
		  ON access_room.id = COALESCE(room.parent_room_id, room.id)
		 AND access_room.tenant_id = room.tenant_id
		 AND access_room.parent_room_id IS NULL
		 AND access_room.deleted_at IS NULL
		 AND access_room.deletion_started_at IS NULL
		WHERE binding.tenant_id = $1
		  AND binding.binding_kind = 'room'
		  AND binding.status = 'active'
		  AND (room.id = $2 OR room.parent_room_id = $2)
		ORDER BY binding.document_id`, tenantID, roomID)
	if err != nil {
		return err
	}
	documentIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return invalidateDocumentsActorsAccess(ctx, tx, tenantID, documentIDs, []string{actorID}, initiatedByActorID)
}
