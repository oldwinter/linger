package document

import (
	"context"
	"crypto/sha256"
	"errors"
	"sort"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type BindDocumentToRoomInput struct {
	AccountID, DocumentID, RoomID string
}

type BindDocumentToWorkItemInput struct {
	AccountID, DocumentID, WorkItemID, IdempotencyKey string
}

type BindDocumentToPersonalWikiInput struct {
	AccountID, DocumentID, TenantID string
}

type BindDocumentResult struct {
	Document Document
	Replayed bool
}

// EnsureRoomBindingsInTransactionInput names the command that binds the
// Documents. IdempotencyKey identifies that command; its binding events derive
// their ID from it.
type EnsureRoomBindingsInTransactionInput struct {
	AccountID, TenantID, RoomID, InitiatedByActorID, IdempotencyKey, Role string
	DocumentIDs                                                           []string
}

type RoomBindingResult struct {
	BindingID  string `json:"binding_id"`
	DocumentID string `json:"document_id"`
	RoomID     string `json:"room_id"`
	Role       string `json:"role"`
	Status     string `json:"status"`
	Version    int64  `json:"version"`
}

type RemoveRoomBindingInput struct {
	AccountID, DocumentID, RoomID string
	ExpectedVersion               int64
}

type roomBindingOrigin uint8

const (
	roomBindingOriginMessageAttachment roomBindingOrigin = iota
	roomBindingOriginStandalone
)

const (
	roomStandaloneBindingResourcePrefix        = "room_standalone:"
	roomMessageAttachmentBindingResourcePrefix = "room_message_attachment:"
	roomRemovedBindingResourcePrefix           = "room_removed:"
)

// BindToRoom binds a Document to a Room the caller is in; binding an already
// bound Document changes nothing.
func (s *Service) BindToRoom(ctx context.Context, input BindDocumentToRoomInput) (BindDocumentResult, error) {
	if input.AccountID == "" || input.DocumentID == "" || input.RoomID == "" {
		return BindDocumentResult{}, ErrInvalidInput
	}
	var result BindDocumentResult
	err := normalizeDocumentTransactionError(retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		var attemptErr error
		result, attemptErr = s.bindToRoomOnce(ctx, input)
		return attemptErr
	}))
	if err != nil {
		return BindDocumentResult{}, err
	}
	return result, nil
}

func (s *Service) bindToRoomOnce(ctx context.Context, input BindDocumentToRoomInput) (BindDocumentResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return BindDocumentResult{}, err
	}
	defer tx.Rollback(ctx)
	value, err := get(ctx, tx, input.AccountID, input.DocumentID)
	if err != nil {
		return BindDocumentResult{}, err
	}
	actorID, err := store.New(tx).GetParticipatingHumanActorForRoomDocumentBinding(ctx, store.GetParticipatingHumanActorForRoomDocumentBindingParams{
		AccountID: input.AccountID,
		TenantID:  value.TenantID,
		RoomID:    input.RoomID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return BindDocumentResult{}, ErrNotFound
		}
		return BindDocumentResult{}, err
	}
	if _, err := ensureRoomBindingsInTransaction(ctx, tx, EnsureRoomBindingsInTransactionInput{AccountID: input.AccountID, TenantID: value.TenantID, RoomID: input.RoomID, InitiatedByActorID: actorID, IdempotencyKey: idgen.New("document_binding_command"), Role: "viewer", DocumentIDs: []string{input.DocumentID}}, nil, roomBindingOriginStandalone); err != nil {
		return BindDocumentResult{}, err
	}
	value, err = get(ctx, tx, input.AccountID, input.DocumentID)
	if err != nil {
		return BindDocumentResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return BindDocumentResult{}, err
	}
	return BindDocumentResult{Document: value}, nil
}

// EnsureRoomBindingsInTransaction creates or restores the minimum Room
// collaborator sources required by one Message command. Active stronger
// Bindings are reused without downgrade.
func EnsureRoomBindingsInTransaction(
	ctx context.Context,
	tx pgx.Tx,
	input EnsureRoomBindingsInTransactionInput,
) ([]RoomBindingResult, error) {
	return ensureRoomBindingsInTransaction(ctx, tx, input, nil, roomBindingOriginMessageAttachment)
}

func ensureRoomBindingsInTransaction(ctx context.Context, tx pgx.Tx, input EnsureRoomBindingsInTransactionInput,
	reviewedAccess *AccessEnvelopeV2, origin roomBindingOrigin,
) ([]RoomBindingResult, error) {
	if tx == nil || input.AccountID == "" || input.TenantID == "" || input.RoomID == "" ||
		input.InitiatedByActorID == "" || len(input.IdempotencyKey) < 8 ||
		len(input.IdempotencyKey) > 128 || !oneOf(input.Role, "viewer", "editor", "manager") {
		return nil, ErrInvalidInput
	}
	documentIDs := append([]string(nil), input.DocumentIDs...)
	sort.Strings(documentIDs)
	documentIDs = compactUniqueStrings(documentIDs)
	if len(documentIDs) == 0 {
		return []RoomBindingResult{}, nil
	}
	if _, err := store.New(tx).LockParticipatingHumanActorForRoomBindings(ctx, store.LockParticipatingHumanActorForRoomBindingsParams{
		ActorID:   input.InitiatedByActorID,
		TenantID:  input.TenantID,
		AccountID: input.AccountID,
		RoomID:    input.RoomID,
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if reviewedAccess != nil {
				return nil, errRoomCreationSharingForbidden
			}
			return nil, ErrNotFound
		}
		return nil, err
	}

	// Enforce canonical lock order (documents FOR KEY SHARE in id ASC ->
	// lock_document_event_scopes -> document_context_bindings FOR UPDATE)
	// before mutating any Room binding row.
	docRows, err := tx.Query(ctx, `SELECT id
		FROM documents
		WHERE tenant_id = $1
		  AND id = ANY($2::text[])
		  AND status = 'active'
		ORDER BY id ASC
		FOR KEY SHARE`, input.TenantID, documentIDs)
	if err != nil {
		return nil, err
	}
	lockedActiveDocIDs, err := pgx.CollectRows(docRows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if err := Lock(ctx, tx, lockedActiveDocIDs); err != nil {
		return nil, err
	}

	results := make([]RoomBindingResult, 0, len(documentIDs))
	eventDocumentIDs := make([]string, 0, len(documentIDs))
	for _, documentID := range documentIDs {
		result, changed, recordEvent, err := ensureRoomBinding(ctx, tx, input, documentID, reviewedAccess, origin)
		if err != nil {
			return nil, err
		}
		results = append(results, result)
		if recordEvent {
			eventDocumentIDs = append(eventDocumentIDs, documentID)
		}
		if !changed {
			continue
		}
		if err := invalidateBindingAccess(
			ctx, tx, input.TenantID, documentID, "room", input.RoomID,
		); err != nil {
			return nil, err
		}
	}
	if len(eventDocumentIDs) > 0 {
		prefix := roomMessageAttachmentBindingResourcePrefix
		if origin == roomBindingOriginStandalone {
			prefix = roomStandaloneBindingResourcePrefix
		}
		resourceID := prefix + input.RoomID + "|" + stableCreateID(
			"document_binding_command_", input.InitiatedByActorID, input.IdempotencyKey,
		)
		if err := AppendBindingUpdatedEvents(
			ctx, tx, input.TenantID, input.InitiatedByActorID, resourceID, eventDocumentIDs,
		); err != nil {
			return nil, err
		}
	}
	return results, nil
}

func ensureRoomBinding(
	ctx context.Context,
	tx pgx.Tx,
	input EnsureRoomBindingsInTransactionInput,
	documentID string,
	reviewedAccess *AccessEnvelopeV2,
	origin roomBindingOrigin,
) (RoomBindingResult, bool, bool, error) {
	var result RoomBindingResult
	err := tx.QueryRow(ctx, `SELECT id,role,status,access_epoch
		FROM document_context_bindings
		WHERE tenant_id=$1 AND document_id=$2 AND binding_kind='room' AND room_id=$3
		ORDER BY status='active' DESC,updated_at DESC,id LIMIT 1 FOR UPDATE`,
		input.TenantID, documentID, input.RoomID).Scan(
		&result.BindingID, &result.Role, &result.Status, &result.Version,
	)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return RoomBindingResult{}, false, false, err
	}
	access := reviewedAccess
	var accessErr error
	if access == nil {
		strictRow, strictErr := store.New(tx).ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
			AccountID:  input.AccountID,
			DocumentID: documentID,
		})
		if strictErr != nil {
			accessErr = strictErr
		} else if strictRow.TenantID != input.TenantID || !strictRow.CanRead {
			accessErr = pgx.ErrNoRows
		} else {
			access, accessErr = hydrateAccessV2(documentAccessProjection{
				role:        strictRow.ContentRole,
				sourcesJSON: strictRow.AccessSources,
			})
		}
	}
	if accessErr != nil {
		if !errors.Is(accessErr, pgx.ErrNoRows) {
			return RoomBindingResult{}, false, false, accessErr
		}
		if reviewedAccess != nil {
			return RoomBindingResult{}, false, false, errRoomCreationSharingForbidden
		}
		return RoomBindingResult{}, false, false, ErrNotFound
	}
	if result.Status == "active" {
		if origin == roomBindingOriginMessageAttachment && reviewedAccess == nil {
			// Non-owner Room members may reference an existing active binding only
			// when this exact Room binding is authorized and not suppressed as a
			// withdrawn queued attachment.
			if !canBindDocumentForAccess(access) {
				sources, srcErr := store.New(tx).ListDocumentSourcesForHuman(ctx, store.ListDocumentSourcesForHumanParams{
					AccountID:   input.AccountID,
					DocumentIds: []string{documentID},
				})
				if srcErr != nil {
					return RoomBindingResult{}, false, false, srcErr
				}
				authorizedInRoom := false
				for _, src := range sources {
					if src.DocumentID == documentID && src.BindingKind == "room" && src.ContextID == input.RoomID {
						authorizedInRoom = true
						break
					}
				}
				if !authorizedInRoom {
					return RoomBindingResult{}, false, false, ErrNotFound
				}
			}
			result.DocumentID, result.RoomID = documentID, input.RoomID
			return result, false, false, nil
		}
		if !canBindDocumentForAccess(access) {
			if reviewedAccess != nil {
				return RoomBindingResult{}, false, false, errRoomCreationSharingForbidden
			}
			return RoomBindingResult{}, false, false, ErrNotFound
		}
		result.DocumentID, result.RoomID = documentID, input.RoomID
		if origin == roomBindingOriginStandalone && result.Role != "viewer" {
			hasStandalone, provErr := hasActiveStandaloneRoomProvenance(ctx, tx, input.TenantID, documentID, input.RoomID)
			if provErr != nil {
				return RoomBindingResult{}, false, false, provErr
			}
			if !hasStandalone {
				return result, false, true, nil
			}
		}
		return result, false, false, nil
	}
	if !canBindDocumentForAccess(access) {
		if reviewedAccess != nil {
			return RoomBindingResult{}, false, false, errRoomCreationSharingForbidden
		}
		return RoomBindingResult{}, false, false, ErrNotFound
	}
	var admittedDocumentID string
	if err := tx.QueryRow(ctx, `SELECT id FROM documents
		WHERE id=$1 AND tenant_id=$2 AND status='active' FOR KEY SHARE`,
		documentID, input.TenantID).Scan(&admittedDocumentID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if reviewedAccess != nil {
				return RoomBindingResult{}, false, false, errRoomCreationSharingForbidden
			}
			return RoomBindingResult{}, false, false, ErrNotFound
		}
		return RoomBindingResult{}, false, false, err
	}
	if result.BindingID == "" {
		result = RoomBindingResult{
			BindingID:  stableCreateID("document_binding_", documentID, "room", input.RoomID),
			DocumentID: documentID, RoomID: input.RoomID, Role: input.Role,
			Status: "active", Version: 1,
		}
		if _, err := tx.Exec(ctx, `INSERT INTO document_context_bindings(
			id,tenant_id,document_id,binding_kind,room_id,status,role
		) VALUES($1,$2,$3,'room',$4,'active',$5)`, result.BindingID, input.TenantID,
			documentID, input.RoomID, input.Role); err != nil {
			return RoomBindingResult{}, false, false, err
		}
		return result, true, true, nil
	}
	oldVersion := result.Version
	result.DocumentID, result.RoomID, result.Role, result.Status = documentID, input.RoomID, input.Role, "active"
	result.Version++
	command, err := tx.Exec(ctx, `UPDATE document_context_bindings
		SET status='active',role=$4,access_epoch=access_epoch+1,updated_at=clock_timestamp()
		WHERE id=$1 AND tenant_id=$2 AND access_epoch=$3 AND status='suspended'`,
		result.BindingID, input.TenantID, oldVersion, input.Role)
	if err != nil {
		return RoomBindingResult{}, false, false, err
	}
	if command.RowsAffected() != 1 {
		return RoomBindingResult{}, false, false, ErrVersionConflict
	}
	return result, true, true, nil
}

func hasActiveStandaloneRoomProvenance(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, roomID string,
) (bool, error) {
	var exists bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1
		FROM document_events de
		WHERE de.tenant_id=$1
		  AND de.document_id=$2
		  AND de.event_type='document.binding_updated'
		  AND de.resource_kind='binding_context'
		  AND de.resource_id LIKE ($3 || '|%')
		  AND NOT EXISTS (
		      SELECT 1
		      FROM document_events rev
		      WHERE rev.tenant_id=de.tenant_id
		        AND rev.document_id=de.document_id
		        AND rev.sequence > de.sequence
		        AND (
		            rev.event_type='document.trashed'
		            OR (
		                rev.event_type='document.binding_updated'
		                AND rev.resource_kind='binding_context'
		                AND rev.resource_id LIKE ($4 || '|%')
		            )
		        )
		  )
	)`, tenantID, documentID, roomStandaloneBindingResourcePrefix+roomID, roomRemovedBindingResourcePrefix+roomID).Scan(&exists)
	return exists, err
}

func (s *Service) RemoveFromRoom(
	ctx context.Context,
	input RemoveRoomBindingInput,
) (RoomBindingResult, error) {
	if input.AccountID == "" || input.DocumentID == "" || input.RoomID == "" ||
		input.ExpectedVersion < 1 {
		return RoomBindingResult{}, ErrInvalidInput
	}
	var result RoomBindingResult
	err := normalizeDocumentTransactionError(retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		var attemptErr error
		result, attemptErr = s.removeFromRoomOnce(ctx, input)
		return attemptErr
	}))
	if err != nil {
		return RoomBindingResult{}, err
	}
	return result, nil
}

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

func compactUniqueStrings(values []string) []string {
	result := values[:0]
	for _, value := range values {
		if value == "" || (len(result) > 0 && result[len(result)-1] == value) {
			continue
		}
		result = append(result, value)
	}
	return result
}

func (s *Service) BindToWorkItem(ctx context.Context, input BindDocumentToWorkItemInput) (BindDocumentResult, error) {
	return s.bindToContext(ctx, s.pool, bindingCommandInput{
		accountID: input.AccountID, documentID: input.DocumentID, contextID: input.WorkItemID,
		idempotencyKey: input.IdempotencyKey, kind: "task", operation: "document.bind.task",
	})
}

// BindToPersonalWiki adds a Document to the caller's Wiki sources; binding a
// bound source changes nothing.
func (s *Service) BindToPersonalWiki(ctx context.Context, input BindDocumentToPersonalWikiInput) (BindDocumentResult, error) {
	return s.bindToPersonalWiki(ctx, s.pool, input)
}

func (s *Service) bindToPersonalWiki(
	ctx context.Context,
	starter transactionStarter,
	input BindDocumentToPersonalWikiInput,
) (BindDocumentResult, error) {
	return s.bindToContext(ctx, starter, bindingCommandInput{
		accountID: input.AccountID, documentID: input.DocumentID, tenantID: input.TenantID,
		kind: "wiki_source", operation: "document.bind.wiki",
	})
}

// bindingCommandInput is one binding command. A Work Item binding carries the
// caller's Idempotency-Key; a Wiki source binding carries none.
type bindingCommandInput struct {
	accountID, documentID, contextID, tenantID, idempotencyKey, kind, operation string
}

// transactionStarter opens a binding's transaction: the pool, or a session
// that already holds a lock the binding must run under.
type transactionStarter interface {
	BeginTx(context.Context, pgx.TxOptions) (pgx.Tx, error)
}

func (s *Service) bindToContext(ctx context.Context, starter transactionStarter, input bindingCommandInput) (BindDocumentResult, error) {
	if input.accountID == "" || input.documentID == "" ||
		len(input.idempotencyKey) > 128 || input.operation == "" ||
		(input.kind != "task" && input.kind != "wiki_source") ||
		(input.kind == "wiki_source" && (input.tenantID == "" || input.contextID != "")) ||
		(input.kind != "wiki_source" && (input.contextID == "" || input.tenantID != "")) {
		return BindDocumentResult{}, ErrInvalidInput
	}
	requestHash := bindingRequestHash(input)
	tx, err := starter.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return BindDocumentResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := idempotency.Lock(ctx, tx, idempotency.AccountKey(input.accountID, input.operation, input.idempotencyKey)); err != nil {
		return BindDocumentResult{}, err
	}
	if result, found, err := lookupBindingReplay(ctx, tx, input, requestHash); err != nil || found {
		if err != nil {
			return BindDocumentResult{}, err
		}
		return result, tx.Commit(ctx)
	}
	bindingID, err := bindInTransaction(ctx, tx, input)
	if err != nil {
		return BindDocumentResult{}, err
	}
	if err := idempotency.Save(ctx, tx, idempotency.AccountKey(input.accountID, input.operation, input.idempotencyKey), requestHash[:], idempotency.Record{ResourceID: bindingID, Status: 200, Body: []byte{}}); err != nil {
		return BindDocumentResult{}, err
	}
	value, err := get(ctx, tx, input.accountID, input.documentID)
	if err != nil {
		return BindDocumentResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return BindDocumentResult{}, err
	}
	return BindDocumentResult{Document: value}, nil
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

func resolveBindingAuthority(
	ctx context.Context,
	tx pgx.Tx,
	input bindingCommandInput,
) (string, string, string, error) {
	queries := store.New(tx)
	owner, err := queries.LockActiveDocumentOwnerForBinding(ctx, store.LockActiveDocumentOwnerForBindingParams{
		AccountID:  input.accountID,
		DocumentID: input.documentID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", "", ErrNotFound
	}
	if err != nil {
		return "", "", "", err
	}
	tenantID, actorID := owner.TenantID, owner.ActorID
	contextID := input.contextID
	switch input.kind {
	case "task":
		contextID, err = queries.LockVisibleWorkItemForDocumentBinding(ctx, store.LockVisibleWorkItemForDocumentBindingParams{
			WorkItemID: input.contextID,
			TenantID:   tenantID,
			ActorID:    actorID,
		})
	case "wiki_source":
		if input.tenantID != tenantID {
			return "", "", "", ErrNotFound
		}
		// Binding a Human's first source creates the Wiki root.
		contextID, err = EnsurePersonalWikiRoot(ctx, tx, tenantID, actorID)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", "", ErrNotFound
	}
	return tenantID, actorID, contextID, err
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

func lookupBindingReplay(
	ctx context.Context,
	tx pgx.Tx,
	input bindingCommandInput,
	requestHash [sha256.Size]byte,
) (BindDocumentResult, bool, error) {
	_, found, err := lookupCommandRecord(ctx, tx, input.accountID, input.operation, input.idempotencyKey, requestHash[:])
	if err != nil || !found {
		return BindDocumentResult{}, false, err
	}
	value, err := get(ctx, tx, input.accountID, input.documentID)
	return BindDocumentResult{Document: value, Replayed: true}, true, err
}

func bindingRequestHash(input bindingCommandInput) [sha256.Size]byte {
	return sha256.Sum256([]byte(input.documentID + "\x00" + input.kind + "\x00" + input.contextID + "\x00" + input.tenantID))
}
