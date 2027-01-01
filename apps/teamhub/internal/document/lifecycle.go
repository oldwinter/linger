package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"

	"github.com/jackc/pgx/v5"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type TrashDocumentInput struct {
	AccountID, DocumentID, TenantID string
}

type RestoreDocumentInput struct {
	AccountID, DocumentID, TenantID string
}

// Trash moves a Document to the trash in one transaction: the status, the
// suspended Bindings and the new permission count commit together, and the Runtime closes the open connections after commit.
// Trashing a trashed Document changes nothing.
func (s *Service) Trash(ctx context.Context, input TrashDocumentInput) error {
	if input.AccountID == "" || input.DocumentID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.DocumentID) ||
		invalidDocumentText(input.TenantID) || (input.TenantID != "" && !validOpaqueID(input.TenantID)) {
		return ErrInvalidInput
	}
	// A serialization failure aborts the entire transaction. Retry with a new
	// snapshot so the authorization check and the trash stay atomic.
	const attempts = 3
	for attempt := 0; ; attempt++ {
		err := s.trashOnce(ctx, input)
		if err == nil || !isRetryableDocumentTransactionError(err) || attempt == attempts-1 || ctx.Err() != nil {
			return err
		}
	}
}

func (s *Service) trashOnce(ctx context.Context, input TrashDocumentInput) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := trashDocumentTx(ctx, tx, input); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Both single and batch deletions must revoke access and enqueue the
// disconnection in the transaction that changes the Document status.
func trashDocumentTx(ctx context.Context, tx pgx.Tx, input TrashDocumentInput) error {
	tenantID, actorID, documentStatus, err := lockTrashRequester(ctx, tx, input.AccountID, input.DocumentID, input.TenantID)
	if err != nil {
		return err
	}
	if documentStatus == "active" {
		if err := trashDocumentInTx(ctx, tx, tenantID, input.DocumentID, actorID); err != nil {
			return err
		}
	}
	return nil
}

func trashDocumentInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, actorID string,
) error {
	commandID := idgen.New("document_lifecycle")
	updated, err := tx.Exec(ctx, `UPDATE documents SET status='trashed',
		trashed_at=GREATEST(clock_timestamp(),updated_at,COALESCE(trashed_at+interval '1 microsecond','-infinity'::timestamptz)),
		updated_at=GREATEST(clock_timestamp(),updated_at,COALESCE(trashed_at+interval '1 microsecond','-infinity'::timestamptz))
		WHERE id=$1 AND tenant_id=$2 AND status='active'`, documentID, tenantID)
	if err != nil {
		return err
	}
	if updated.RowsAffected() != 1 {
		return ErrConflict
	}
	if err := appendLifecycleEvent(ctx, tx, tenantID, documentID, actorID,
		commandID, "lifecycle_operation", "document.access_invalidated"); err != nil {
		return err
	}
	// Every token signed before the trash is stale, so a restore reopens
	// connections only under the access that is current then.
	if err := incrementPermissionCount(ctx, tx, documentID); err != nil {
		return err
	}
	if err := suspendDocumentBindingsForTrash(
		ctx, tx, tenantID, documentID, actorID, commandID,
	); err != nil {
		return err
	}
	if err := appendLifecycleEvent(ctx, tx, tenantID, documentID, actorID,
		commandID, "lifecycle_operation", "document.trashed"); err != nil {
		return err
	}
	return insertRuntimeDisconnect(ctx, tx, documentID, "")
}

func suspendDocumentBindingsForTrash(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, initiatedByActorID, commandID string,
) error {
	updated, err := tx.Exec(ctx, `UPDATE document_context_bindings
		SET status='suspended',access_epoch=access_epoch+1,updated_at=clock_timestamp()
		WHERE tenant_id=$1 AND document_id=$2 AND status='active'`, tenantID, documentID)
	if err != nil {
		return err
	}
	if updated.RowsAffected() == 0 {
		return nil
	}
	return AppendBindingUpdatedEvents(
		ctx, tx, tenantID, initiatedByActorID, commandID, []string{documentID},
	)
}

// Restore makes a trashed Document active again for its owner. Revoked access
// stays revoked. Restoring an active Document changes nothing.
func (s *Service) Restore(ctx context.Context, input RestoreDocumentInput) error {
	if input.AccountID == "" || input.DocumentID == "" ||
		invalidDocumentText(input.AccountID) || invalidDocumentText(input.DocumentID) ||
		invalidDocumentText(input.TenantID) || (input.TenantID != "" && !validOpaqueID(input.TenantID)) {
		return ErrInvalidInput
	}
	return normalizeDocumentTransactionError(retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		return s.restoreOnce(ctx, input)
	}))
}

func normalizeDocumentTransactionError(err error) error {
	if isRetryableDocumentTransactionError(err) {
		return ErrConflict
	}
	return err
}

func (s *Service) restoreOnce(ctx context.Context, input RestoreDocumentInput) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tenantID, actorID, ownerActorID, documentStatus, err := lockLifecycleOwner(ctx, tx, input.AccountID, input.DocumentID, input.TenantID)
	if err != nil {
		return err
	}
	if documentStatus == "trashed" {
		if err := restoreDocumentInTx(ctx, tx, tenantID, actorID, ownerActorID, input.DocumentID); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func restoreDocumentInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, actorID, ownerActorID, documentID string,
) error {
	updated, err := tx.Exec(ctx, `UPDATE documents SET status='active',restored_at=GREATEST(updated_at,clock_timestamp()),
		updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=$1 AND tenant_id=$2 AND status='trashed' AND purged_at IS NULL`, documentID, tenantID)
	if err != nil {
		return err
	}
	if updated.RowsAffected() != 1 {
		return ErrConflict
	}
	// Reparent any placement pointing to a deleted folder back to root so
	// restored Documents never become orphaned or fail tree checks.
	if _, err := tx.Exec(ctx, `UPDATE document_placements p
		SET parent_id=NULL, updated_at=clock_timestamp()
		WHERE p.document_id=$1 AND p.tenant_id=$2 AND p.deleted_at IS NULL
		  AND p.parent_id IS NOT NULL
		  AND NOT EXISTS (
		      SELECT 1 FROM document_placements parent
		      WHERE parent.id=p.parent_id AND parent.tenant_id=p.tenant_id
		        AND parent.deleted_at IS NULL AND parent.node_kind='folder'
		  )`, documentID, tenantID); err != nil {
		return err
	}
	if ownerActorID == actorID {
		isCaptureLinked, err := store.New(tx).IsCaptureLinkedDocument(ctx, store.IsCaptureLinkedDocumentParams{
			DocumentID: documentID,
			TenantID:   tenantID,
		})
		if err != nil {
			return err
		}
		if !isCaptureLinked {
			var hasPersonalPlacement bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(
				SELECT 1 FROM document_placements
				WHERE tenant_id=$1 AND scope_kind='personal' AND owner_human_actor_id=$2
				  AND node_kind='document' AND document_id=$3 AND deleted_at IS NULL
			)`, tenantID, actorID, documentID).Scan(&hasPersonalPlacement); err != nil {
				return err
			}
			if !hasPersonalPlacement {
				if err := insertPersonalDocumentPlacement(ctx, tx, tenantID, actorID, documentID, nil); err != nil {
					return err
				}
			}
		}
	}
	commandID := idgen.New("document_lifecycle")
	return appendLifecycleEvent(ctx, tx, tenantID, documentID, actorID,
		commandID, "lifecycle_operation", "document.restored")
}

func lockTrashRequester(ctx context.Context, tx pgx.Tx, accountID, documentID, pinnedTenantID string) (tenantID, actorID, status string, err error) {
	queries := store.New(tx)
	row, err := queries.LockDocumentForHumanTrash(ctx, store.LockDocumentForHumanTrashParams{
		DocumentID:     documentID,
		AccountID:      accountID,
		PinnedTenantID: pinnedTenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", "", ErrNotFound
	}
	if err != nil {
		return "", "", "", err
	}
	if row.Status == "active" {
		access, err := queries.ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
			AccountID:  accountID,
			DocumentID: documentID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", "", ErrNotFound
		}
		if err != nil {
			return "", "", "", err
		}
		if access.ContentRole != "owner" && access.ContentRole != "manager" {
			return "", "", "", ErrNotFound
		}
	} else {
		if row.OwnerActorID != row.ActorID {
			return "", "", "", ErrNotFound
		}
		blocked, err := queries.IsCaptureDocumentBlockedForHuman(ctx, store.IsCaptureDocumentBlockedForHumanParams{
			AccountID:      accountID,
			DocumentID:     documentID,
			PinnedTenantID: pinnedTenantID,
		})
		if err != nil {
			return "", "", "", err
		}
		if blocked {
			return "", "", "", ErrNotFound
		}
	}
	return row.TenantID, row.ActorID, row.Status, nil
}

func lockLifecycleOwner(
	ctx context.Context,
	tx pgx.Tx,
	accountID, documentID, pinnedTenantID string,
) (tenantID, actorID, ownerActorID, status string, err error) {
	err = tx.QueryRow(ctx, `SELECT document.tenant_id,principal.id,document.owner_actor_id,document.status
		FROM documents document
		JOIN actors principal ON principal.tenant_id=document.tenant_id AND principal.account_id=$2 AND principal.kind='human'
		WHERE document.id=$1 AND ($3::text = '' OR document.tenant_id=$3) AND document.purged_at IS NULL
		  AND NOT EXISTS (
		      SELECT 1 FROM enterprise_memberships em
		      WHERE em.tenant_id=principal.tenant_id
		        AND em.actor_id=principal.id
		        AND em.status <> 'active'
		  )
		  AND NOT EXISTS (
		      SELECT 1 FROM enterprise_memberships em
		      WHERE em.tenant_id=principal.tenant_id
		        AND principal.account_id IS NOT NULL
		        AND em.account_id=principal.account_id
		        AND em.status <> 'active'
		  )
		  AND `+effectiveDocumentOwnerSQL+`
		FOR UPDATE OF document`, documentID, accountID, pinnedTenantID).Scan(&tenantID, &actorID, &ownerActorID, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", "", "", ErrNotFound
	}
	if err != nil {
		return "", "", "", "", err
	}
	blocked, blockErr := store.New(tx).IsCaptureDocumentBlockedForHuman(ctx, store.IsCaptureDocumentBlockedForHumanParams{
		AccountID:      accountID,
		DocumentID:     documentID,
		PinnedTenantID: pinnedTenantID,
	})
	if blockErr != nil {
		return "", "", "", "", blockErr
	}
	if blocked {
		return "", "", "", "", ErrNotFound
	}
	return tenantID, actorID, ownerActorID, status, nil
}

func appendLifecycleEvent(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, actorID, operationID, resourceKind, eventType string,
) error {
	eventID := stableLifecycleID("document_event_", operationID, eventType)
	return appendDocumentEvent(
		ctx, tx, tenantID, documentID, actorID, eventID, resourceKind, operationID, eventType,
	)
}

func appendDocumentEvent(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, actorID, eventID, resourceKind, resourceID, eventType string,
) error {
	_, err := tx.Exec(ctx, `INSERT INTO document_events(
		id,tenant_id,document_id,event_type,actor_id,resource_kind,resource_id,projection_version,occurred_at
	) VALUES($1,$2,$3,
		$4,$5,$6,$7,1,GREATEST(clock_timestamp(),(SELECT updated_at FROM documents WHERE id=$3)))
		ON CONFLICT (id) DO NOTHING`,
		eventID, tenantID, documentID, eventType, actorID, resourceKind, resourceID)
	return err
}

func stableLifecycleID(prefix, left, right string) string {
	hash := sha256.Sum256([]byte(left + "\x00" + right))
	return prefix + hex.EncodeToString(hash[:16])
}
