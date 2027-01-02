package document

import (
	"context"
	"errors"
	"strconv"

	"github.com/jackc/pgx/v5"
)

func (s *Service) removeFromRoomOnce(
	ctx context.Context,
	input RemoveRoomBindingInput,
) (RoomBindingResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return RoomBindingResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// Canonical lock order:
	// 1. documents row lock (FOR KEY SHARE),
	// 2. lock_document_event_scopes advisory lock,
	// 3. document_context_bindings row lock (FOR UPDATE).
	var tenantID string
	err = tx.QueryRow(ctx, `SELECT tenant_id
		FROM documents
		WHERE id=$1 AND status='active'
		FOR KEY SHARE`, input.DocumentID).Scan(&tenantID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return RoomBindingResult{}, ErrNotFound
		}
		return RoomBindingResult{}, err
	}
	if err := Lock(ctx, tx, []string{input.DocumentID}); err != nil {
		return RoomBindingResult{}, err
	}
	var result RoomBindingResult
	var oldStatus string
	result.DocumentID, result.RoomID, result.Status = input.DocumentID, input.RoomID, "suspended"
	err = tx.QueryRow(ctx, `SELECT binding.id,binding.role,binding.status,binding.access_epoch
		FROM document_context_bindings binding
		WHERE binding.tenant_id=$1
		  AND binding.document_id=$2
		  AND binding.binding_kind='room'
		  AND binding.room_id=$3
		  AND binding.status='active'
		FOR UPDATE OF binding`, tenantID, input.DocumentID, input.RoomID).Scan(
		&result.BindingID, &result.Role, &oldStatus, &result.Version,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return RoomBindingResult{}, ErrNotFound
		}
		return RoomBindingResult{}, err
	}
	access, err := resolveAccessV2(ctx, tx, input.AccountID, input.DocumentID)
	if errors.Is(err, pgx.ErrNoRows) {
		return RoomBindingResult{}, ErrNotFound
	}
	if err != nil || !canBindDocumentForAccess(access) {
		if err != nil {
			return RoomBindingResult{}, err
		}
		return RoomBindingResult{}, ErrNotFound
	}
	actorID, err := resolveActiveHumanActorTx(ctx, tx, input.AccountID, tenantID)
	if err != nil {
		return RoomBindingResult{}, err
	}
	if result.Version != input.ExpectedVersion {
		return RoomBindingResult{}, ErrVersionConflict
	}
	oldVersion := result.Version
	result.Version++
	command, err := tx.Exec(ctx, `UPDATE document_context_bindings
		SET status='suspended',access_epoch=access_epoch+1,updated_at=clock_timestamp()
		WHERE id=$1 AND tenant_id=$2 AND status='active' AND access_epoch=$3`,
		result.BindingID, tenantID, oldVersion)
	if err != nil {
		return RoomBindingResult{}, err
	}
	if command.RowsAffected() != 1 {
		return RoomBindingResult{}, ErrVersionConflict
	}
	if err := invalidateBindingAccess(ctx, tx, tenantID, input.DocumentID, "room", input.RoomID); err != nil {
		return RoomBindingResult{}, err
	}
	resourceID := roomRemovedBindingResourcePrefix + input.RoomID + "|" + stableCreateID("document_binding_remove_", result.BindingID, strconv.FormatInt(result.Version, 10))
	if err := AppendBindingUpdatedEvents(
		ctx, tx, tenantID, actorID, resourceID, []string{input.DocumentID},
	); err != nil {
		return RoomBindingResult{}, err
	}
	return result, tx.Commit(ctx)
}

func bindInTransaction(ctx context.Context, tx pgx.Tx, input bindingCommandInput) (string, error) {
	tenantID, actorID, contextID, err := resolveBindingAuthority(ctx, tx, input)
	if err != nil {
		return "", err
	}
	if err := Lock(ctx, tx, []string{input.documentID}); err != nil {
		return "", err
	}
	bindingID := stableCreateID("document_binding_", input.documentID, input.kind, contextID)
	changed, err := upsertTypedBinding(ctx, tx, tenantID, input.documentID, bindingID, input.kind, contextID, "editor")
	if err != nil || !changed {
		return bindingID, err
	}
	if err := invalidateBindingAccess(
		ctx, tx, tenantID, input.documentID, input.kind, contextID,
	); err != nil {
		return "", err
	}
	return bindingID, AppendBindingUpdatedEvents(
		ctx, tx, tenantID, actorID, bindingID, []string{input.documentID},
	)
}

func upsertTypedBinding(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, bindingID, kind, contextID, role string,
) (bool, error) {
	var roomID, workItemID, wikiID any
	switch kind {
	case "room":
		roomID = contextID
	case "task":
		workItemID = contextID
	case "wiki_source":
		wikiID = contextID
	}
	var status string
	err := tx.QueryRow(ctx, `SELECT status FROM document_context_bindings
		WHERE id=$1 AND tenant_id=$2 AND document_id=$3 FOR UPDATE`,
		bindingID, tenantID, documentID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		_, err = tx.Exec(ctx, `INSERT INTO document_context_bindings(
			id,tenant_id,document_id,binding_kind,room_id,work_item_id,wiki_id,status,role
		) VALUES($1,$2,$3,$4,$5,$6,$7,'active',$8)`, bindingID, tenantID, documentID,
			kind, roomID, workItemID, wikiID, role)
		return err == nil, err
	}
	if err != nil {
		return false, err
	}
	if status == "active" {
		return false, nil
	}
	command, err := tx.Exec(ctx, `UPDATE document_context_bindings
		SET status='active',role=$4,access_epoch=access_epoch+1,updated_at=clock_timestamp()
		WHERE id=$1 AND tenant_id=$2 AND document_id=$3 AND status='suspended'`,
		bindingID, tenantID, documentID, role)
	return err == nil && command.RowsAffected() == 1, err
}
