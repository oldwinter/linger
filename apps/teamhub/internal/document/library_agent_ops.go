package document

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// LibraryTrashAgentIdempotencyOperation returns the shared idempotency
// operation namespace across Tier B (move, restore) and Tier C (purge) Agent
// Library Trash mutations inside one Tenant so cross-tier operation_id reuse
// fails closed with HTTP 409 idempotency_conflict.
func LibraryTrashAgentIdempotencyOperation(tenantID string) string {
	return "agentLibraryTrash:" + tenantID
}

// VersionConflictError wraps ErrVersionConflict with the fresh live state
// version observed by TeamHub when optimistic concurrency failed.
type VersionConflictError struct {
	CurrentStateVersion string
}

func (e *VersionConflictError) Error() string { return ErrVersionConflict.Error() }
func (e *VersionConflictError) Unwrap() error { return ErrVersionConflict }

// NormalizeUniqueDocumentIDs validates 1..MaxBatchDocumentIDs opaque Document
// IDs, rejects duplicates or invalid IDs, and returns a deterministically
// sorted copy.
func NormalizeUniqueDocumentIDs(ids []string) ([]string, error) {
	if len(ids) == 0 || len(ids) > MaxBatchDocumentIDs {
		return nil, ErrInvalidInput
	}
	seen := make(map[string]struct{}, len(ids))
	sorted := make([]string, 0, len(ids))
	for _, id := range ids {
		if !validOpaqueID(id) {
			return nil, ErrInvalidInput
		}
		if _, dup := seen[id]; dup {
			return nil, ErrInvalidInput
		}
		seen[id] = struct{}{}
		sorted = append(sorted, id)
	}
	slices.Sort(sorted)
	return sorted, nil
}

// PlanMoveLibraryDocumentsToTrashInput specifies a read-only dry-run inspection
// for moving 1..200 Tenant-pinned Documents to Trash.
type PlanMoveLibraryDocumentsToTrashInput struct {
	AccountID   string
	TenantID    string
	DocumentIDs []string
}

// LibraryTrashMovePlanTarget describes one accessible Document targeted by a
// soft-trash plan.
type LibraryTrashMovePlanTarget struct {
	DocumentID string
	Title      string
	Status     string
}

// LibraryTrashMovePlan reports the read-only dry-run impact and deterministic
// optimistic-concurrency state version for moving Documents to Trash.
type LibraryTrashMovePlan struct {
	EligibleCount       int
	AlreadyTrashedCount int
	UnavailableCount    int
	StateVersion        string
	Targets             []LibraryTrashMovePlanTarget
}

// MoveAgentLibraryDocumentsToTrashInput specifies an atomic Tenant-pinned
// soft-trash mutation with optimistic concurrency and transactional idempotency.
type MoveAgentLibraryDocumentsToTrashInput struct {
	AccountID               string
	TenantID                string
	AgentActorID            string
	OwnerActorID            string
	DocumentIDs             []string
	HasExpectedStateVersion bool
	ExpectedStateVersion    string
	OperationID             string
}

// MoveAgentLibraryDocumentsToTrashResult reports newly trashed IDs, already
// trashed no-op IDs, uniform failures, and post-mutation state version for an
// Agent soft-trash call.
type MoveAgentLibraryDocumentsToTrashResult struct {
	Succeeded      []string            `json:"succeeded"`
	AlreadyTrashed []string            `json:"already_trashed"`
	Failed         []BatchTrashFailure `json:"failed"`
	StateVersion   string              `json:"state_version"`
}

// InspectLibraryTrashRestoreInput identifies one Tenant-pinned Document to
// inspect for restoration from Trash.
type InspectLibraryTrashRestoreInput struct {
	AccountID  string
	TenantID   string
	DocumentID string
}

// LibraryTrashRestorePlan describes the current lifecycle state and state
// version of one Document targeted for restore.
type LibraryTrashRestorePlan struct {
	DocumentID   string
	Title        string
	Status       string
	StateVersion string
}

// RestoreAgentLibraryTrashInput specifies an atomic Tenant-pinned restore
// mutation with optimistic concurrency and transactional idempotency.
type RestoreAgentLibraryTrashInput struct {
	AccountID               string
	TenantID                string
	AgentActorID            string
	OwnerActorID            string
	DocumentID              string
	HasExpectedStateVersion bool
	ExpectedStateVersion    string
	OperationID             string
}

// RestoreAgentLibraryTrashResult reports whether the Document transitioned from
// trashed to active and its post-mutation state version.
type RestoreAgentLibraryTrashResult struct {
	DocumentID   string `json:"document_id"`
	Restored     bool   `json:"restored"`
	StateVersion string `json:"state_version"`
}

type libraryTrashMoveDocRow struct {
	ID         string
	TenantID   string
	ActorID    string
	Status     string
	Title      string
	UpdatedAt  time.Time
	Accessible bool
}

func computeLibraryTrashMoveStateVersion(accountID, tenantID string, rows []libraryTrashMoveDocRow) string {
	var b strings.Builder
	b.WriteString("ltrashv1:move\x00")
	b.WriteString(tenantID)
	b.WriteByte('\x00')
	b.WriteString(accountID)
	for _, row := range rows {
		b.WriteByte('\x00')
		b.WriteString(row.ID)
		b.WriteByte('|')
		if !row.Accessible {
			b.WriteString("unavailable|0")
			continue
		}
		b.WriteString(row.Status)
		b.WriteByte('|')
		b.WriteString(strconv.FormatInt(row.UpdatedAt.UTC().UnixMicro(), 10))
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "ltrashv1:" + hex.EncodeToString(sum[:])
}

func computeLibraryTrashRestoreStateVersion(accountID, tenantID, documentID, status string, updatedAt time.Time) string {
	var b strings.Builder
	b.WriteString("ltrashv1:restore\x00")
	b.WriteString(tenantID)
	b.WriteByte('\x00')
	b.WriteString(accountID)
	b.WriteByte('\x00')
	b.WriteString(documentID)
	b.WriteByte('|')
	b.WriteString(status)
	b.WriteByte('|')
	b.WriteString(strconv.FormatInt(updatedAt.UTC().UnixMicro(), 10))
	sum := sha256.Sum256([]byte(b.String()))
	return "ltrashv1:" + hex.EncodeToString(sum[:])
}

func inspectTrashMoveDocumentTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, documentID string,
	forUpdate bool,
) (libraryTrashMoveDocRow, error) {
	principal, hasPrincipal := agentcredential.PrincipalFromContext(ctx)
	if hasPrincipal {
		if principal.TenantID != tenantID || !principal.AllowsDocumentTarget(documentID) || principal.IsReadOnlySweep() {
			return libraryTrashMoveDocRow{ID: documentID}, nil
		}
	}
	query := `SELECT document.tenant_id, principal.id, (` + effectiveDocumentOwnerSQL + `)::boolean,
		document.status, document.title, document.updated_at
		FROM documents document
		JOIN actors principal ON principal.tenant_id=document.tenant_id AND principal.account_id=$2 AND principal.kind='human'
		WHERE document.id=$1 AND document.tenant_id=$3 AND document.purged_at IS NULL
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
		  AND NOT EXISTS (
		      SELECT 1 FROM document_context_bindings page
		      WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
		        AND page.binding_kind='wiki_page'
		  )`
	if forUpdate {
		query += ` FOR UPDATE OF document`
	}
	row := libraryTrashMoveDocRow{ID: documentID}
	var isEffectiveOwner bool
	err := tx.QueryRow(ctx, query, documentID, accountID, tenantID).Scan(
		&row.TenantID, &row.ActorID, &isEffectiveOwner, &row.Status, &row.Title, &row.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return row, nil
	}
	if err != nil {
		return libraryTrashMoveDocRow{}, err
	}
	if row.Status == "active" {
		access, accessErr := store.New(tx).ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
			AccountID:  accountID,
			DocumentID: documentID,
		})
		if errors.Is(accessErr, pgx.ErrNoRows) {
			return libraryTrashMoveDocRow{ID: documentID}, nil
		}
		if accessErr != nil {
			return libraryTrashMoveDocRow{}, accessErr
		}
		if access.ContentRole != "owner" && access.ContentRole != "manager" {
			return libraryTrashMoveDocRow{ID: documentID}, nil
		}
		if hasPrincipal {
			var agentRole string
			agentErr := tx.QueryRow(ctx, `SELECT content_role
				FROM resolve_agent_document_access_v2($1, $2)
				WHERE tenant_id = $3 AND actor_id = $4 AND can_read`,
				principal.AgentID, documentID, tenantID, principal.AgentActorID,
			).Scan(&agentRole)
			if errors.Is(agentErr, pgx.ErrNoRows) {
				return libraryTrashMoveDocRow{ID: documentID}, nil
			}
			if agentErr != nil {
				return libraryTrashMoveDocRow{}, agentErr
			}
			if agentRole != "owner" && agentRole != "manager" {
				return libraryTrashMoveDocRow{ID: documentID}, nil
			}
		}
	} else {
		if !isEffectiveOwner {
			return libraryTrashMoveDocRow{ID: documentID}, nil
		}
		blocked, blockErr := store.New(tx).IsCaptureDocumentBlockedForHuman(ctx, store.IsCaptureDocumentBlockedForHumanParams{
			AccountID:      accountID,
			DocumentID:     documentID,
			PinnedTenantID: tenantID,
		})
		if blockErr != nil {
			return libraryTrashMoveDocRow{}, blockErr
		}
		if blocked {
			return libraryTrashMoveDocRow{ID: documentID}, nil
		}
	}
	row.Accessible = true
	return row, nil
}

func inspectTrashRestoreDocumentTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, documentID string,
	forUpdate bool,
) (actorID, ownerActorID, status, title string, updatedAt time.Time, err error) {
	if principal, ok := agentcredential.PrincipalFromContext(ctx); ok {
		if principal.TenantID != tenantID || !principal.AllowsDocumentTarget(documentID) || principal.IsReadOnlySweep() {
			return "", "", "", "", time.Time{}, ErrNotFound
		}
	}
	query := `SELECT principal.id, document.owner_actor_id, document.status, document.title, document.updated_at
		FROM documents document
		JOIN actors principal ON principal.tenant_id=document.tenant_id AND principal.account_id=$2 AND principal.kind='human'
		WHERE document.id=$1 AND document.tenant_id=$3 AND document.purged_at IS NULL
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
		  AND ` + effectiveDocumentOwnerSQL
	if forUpdate {
		query += ` FOR UPDATE OF document`
	}
	err = tx.QueryRow(ctx, query, documentID, accountID, tenantID).Scan(
		&actorID, &ownerActorID, &status, &title, &updatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", "", "", time.Time{}, ErrNotFound
	}
	if err != nil {
		return "", "", "", "", time.Time{}, err
	}
	blocked, blockErr := store.New(tx).IsCaptureDocumentBlockedForHuman(ctx, store.IsCaptureDocumentBlockedForHumanParams{
		AccountID:      accountID,
		DocumentID:     documentID,
		PinnedTenantID: tenantID,
	})
	if blockErr != nil {
		return "", "", "", "", time.Time{}, blockErr
	}
	if blocked {
		return "", "", "", "", time.Time{}, ErrNotFound
	}
	return
}

// PlanMoveLibraryDocumentsToTrash inspects 1..200 Tenant-pinned Documents
// without mutating state or recording idempotency keys.
func (s *Service) PlanMoveLibraryDocumentsToTrash(
	ctx context.Context,
	input PlanMoveLibraryDocumentsToTrashInput,
) (LibraryTrashMovePlan, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) {
		return LibraryTrashMovePlan{}, ErrInvalidInput
	}
	sortedIDs, err := NormalizeUniqueDocumentIDs(input.DocumentIDs)
	if err != nil {
		return LibraryTrashMovePlan{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return LibraryTrashMovePlan{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows := make([]libraryTrashMoveDocRow, 0, len(sortedIDs))
	targets := make([]LibraryTrashMovePlanTarget, 0, len(sortedIDs))
	var eligibleCount, alreadyTrashedCount, unavailableCount int
	for _, docID := range sortedIDs {
		row, err := inspectTrashMoveDocumentTx(ctx, tx, input.AccountID, input.TenantID, docID, false)
		if err != nil {
			return LibraryTrashMovePlan{}, err
		}
		rows = append(rows, row)
		if !row.Accessible {
			unavailableCount++
			continue
		}
		targets = append(targets, LibraryTrashMovePlanTarget{
			DocumentID: row.ID,
			Title:      row.Title,
			Status:     row.Status,
		})
		if row.Status == "active" {
			eligibleCount++
		} else {
			alreadyTrashedCount++
		}
	}
	if len(targets) == 0 {
		return LibraryTrashMovePlan{}, ErrNotFound
	}
	if err := tx.Commit(ctx); err != nil {
		return LibraryTrashMovePlan{}, err
	}
	return LibraryTrashMovePlan{
		EligibleCount:       eligibleCount,
		AlreadyTrashedCount: alreadyTrashedCount,
		UnavailableCount:    unavailableCount,
		StateVersion:        computeLibraryTrashMoveStateVersion(input.AccountID, input.TenantID, rows),
		Targets:             targets,
	}, nil
}

// MoveAgentLibraryDocumentsToTrash executes replay lookup, optimistic-locking
// verification, Tenant-pinned soft-trash mutations, and transactional
// idempotency persistence in one atomic database transaction.
func (s *Service) MoveAgentLibraryDocumentsToTrash(
	ctx context.Context,
	input MoveAgentLibraryDocumentsToTrashInput,
) (MoveAgentLibraryDocumentsToTrashResult, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) ||
		invalidDocumentText(input.AgentActorID) || invalidDocumentText(input.OwnerActorID) ||
		invalidDocumentText(input.OperationID) || invalidDocumentText(input.ExpectedStateVersion) {
		return MoveAgentLibraryDocumentsToTrashResult{}, ErrInvalidInput
	}
	sortedIDs, err := NormalizeUniqueDocumentIDs(input.DocumentIDs)
	if err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	var res MoveAgentLibraryDocumentsToTrashResult
	err = normalizeDocumentTransactionError(retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		var onceErr error
		res, onceErr = s.moveAgentLibraryDocumentsToTrashOnce(ctx, input, sortedIDs)
		return onceErr
	}))
	if err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	return res, nil
}

func (s *Service) moveAgentLibraryDocumentsToTrashOnce(
	ctx context.Context,
	input MoveAgentLibraryDocumentsToTrashInput,
	sortedIDs []string,
) (MoveAgentLibraryDocumentsToTrashResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	idemKey := idempotency.AccountKey(input.AccountID, LibraryTrashAgentIdempotencyOperation(input.TenantID), input.OperationID)
	reqHash := idempotency.HashRequest(struct {
		Version                 string   `json:"v"`
		Action                  string   `json:"action"`
		TenantID                string   `json:"tenant_id"`
		AgentActorID            string   `json:"agent_actor_id"`
		OwnerActorID            string   `json:"owner_actor_id"`
		DocumentIDs             []string `json:"document_ids"`
		HasExpectedStateVersion bool     `json:"has_expected_state_version"`
		ExpectedStateVersion    string   `json:"expected_state_version"`
	}{
		Version:                 "ltrash_op_v1",
		Action:                  "library_trash_move",
		TenantID:                input.TenantID,
		AgentActorID:            input.AgentActorID,
		OwnerActorID:            input.OwnerActorID,
		DocumentIDs:             sortedIDs,
		HasExpectedStateVersion: input.HasExpectedStateVersion,
		ExpectedStateVersion:    input.ExpectedStateVersion,
	})
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	if principal, ok := agentcredential.PrincipalFromContext(ctx); ok {
		if principal.TenantID != input.TenantID || agentcredential.RevalidateInTx(ctx, tx, principal) != nil {
			return MoveAgentLibraryDocumentsToTrashResult{}, ErrNotFound
		}
	}
	if _, _, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID); err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
		return MoveAgentLibraryDocumentsToTrashResult{}, ErrIdempotencyConflict
	} else if err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	} else if found {
		var saved MoveAgentLibraryDocumentsToTrashResult
		if err := json.Unmarshal(replay.Body, &saved); err != nil {
			return MoveAgentLibraryDocumentsToTrashResult{}, fmt.Errorf("decode library trash move replay: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return MoveAgentLibraryDocumentsToTrashResult{}, err
		}
		return saved, nil
	}

	rows := make([]libraryTrashMoveDocRow, 0, len(sortedIDs))
	accessibleCount := 0
	for _, docID := range sortedIDs {
		row, err := inspectTrashMoveDocumentTx(ctx, tx, input.AccountID, input.TenantID, docID, true)
		if err != nil {
			return MoveAgentLibraryDocumentsToTrashResult{}, err
		}
		rows = append(rows, row)
		if row.Accessible {
			accessibleCount++
		}
	}
	if accessibleCount == 0 {
		return MoveAgentLibraryDocumentsToTrashResult{}, ErrNotFound
	}
	currentVersion := computeLibraryTrashMoveStateVersion(input.AccountID, input.TenantID, rows)
	if input.ExpectedStateVersion != "" && subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(currentVersion)) != 1 {
		return MoveAgentLibraryDocumentsToTrashResult{}, &VersionConflictError{CurrentStateVersion: currentVersion}
	}

	result := MoveAgentLibraryDocumentsToTrashResult{
		Succeeded:      make([]string, 0, accessibleCount),
		AlreadyTrashed: make([]string, 0),
		Failed:         make([]BatchTrashFailure, 0, len(sortedIDs)-accessibleCount),
	}
	for i := range rows {
		row := &rows[i]
		if !row.Accessible {
			result.Failed = append(result.Failed, BatchTrashFailure{
				DocumentID: row.ID,
				Code:       "NOT_FOUND",
				Message:    "Document was not found or cannot be deleted",
			})
			continue
		}
		if row.Status == "active" {
			if err := trashDocumentInTx(ctx, tx, row.TenantID, row.ID, row.ActorID); err != nil {
				return MoveAgentLibraryDocumentsToTrashResult{}, err
			}
			if err := tx.QueryRow(ctx, `SELECT status, updated_at FROM documents WHERE id=$1 AND tenant_id=$2`, row.ID, row.TenantID).Scan(&row.Status, &row.UpdatedAt); err != nil {
				return MoveAgentLibraryDocumentsToTrashResult{}, err
			}
			result.Succeeded = append(result.Succeeded, row.ID)
			continue
		}
		result.AlreadyTrashed = append(result.AlreadyTrashed, row.ID)
	}
	result.StateVersion = computeLibraryTrashMoveStateVersion(input.AccountID, input.TenantID, rows)

	body, err := json.Marshal(result)
	if err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
		ResourceID: sortedIDs[0],
		Status:     http.StatusOK,
		Body:       body,
	}); err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return MoveAgentLibraryDocumentsToTrashResult{}, err
	}
	return result, nil
}

// InspectLibraryTrashRestoreDocument reads one Tenant-pinned owned Document's
// lifecycle status and deterministic state version without mutating state.
func (s *Service) InspectLibraryTrashRestoreDocument(
	ctx context.Context,
	input InspectLibraryTrashRestoreInput,
) (LibraryTrashRestorePlan, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) || !validOpaqueID(input.DocumentID) {
		return LibraryTrashRestorePlan{}, ErrInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return LibraryTrashRestorePlan{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	_, _, status, title, updatedAt, err := inspectTrashRestoreDocumentTx(ctx, tx, input.AccountID, input.TenantID, input.DocumentID, false)
	if err != nil {
		return LibraryTrashRestorePlan{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return LibraryTrashRestorePlan{}, err
	}
	return LibraryTrashRestorePlan{
		DocumentID:   input.DocumentID,
		Title:        title,
		Status:       status,
		StateVersion: computeLibraryTrashRestoreStateVersion(input.AccountID, input.TenantID, input.DocumentID, status, updatedAt),
	}, nil
}

// RestoreAgentLibraryTrashDocument executes replay lookup, optimistic-locking
// verification, Tenant-pinned restore, and transactional idempotency
// persistence in one atomic database transaction.
func (s *Service) RestoreAgentLibraryTrashDocument(
	ctx context.Context,
	input RestoreAgentLibraryTrashInput,
) (RestoreAgentLibraryTrashResult, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) || !validOpaqueID(input.DocumentID) ||
		invalidDocumentText(input.AgentActorID) || invalidDocumentText(input.OwnerActorID) ||
		invalidDocumentText(input.OperationID) || invalidDocumentText(input.ExpectedStateVersion) {
		return RestoreAgentLibraryTrashResult{}, ErrInvalidInput
	}
	var res RestoreAgentLibraryTrashResult
	err := normalizeDocumentTransactionError(retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		var onceErr error
		res, onceErr = s.restoreAgentLibraryTrashDocumentOnce(ctx, input)
		return onceErr
	}))
	if err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	return res, nil
}

func (s *Service) restoreAgentLibraryTrashDocumentOnce(
	ctx context.Context,
	input RestoreAgentLibraryTrashInput,
) (RestoreAgentLibraryTrashResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	idemKey := idempotency.AccountKey(input.AccountID, LibraryTrashAgentIdempotencyOperation(input.TenantID), input.OperationID)
	reqHash := idempotency.HashRequest(struct {
		Version                 string `json:"v"`
		Action                  string `json:"action"`
		TenantID                string `json:"tenant_id"`
		AgentActorID            string `json:"agent_actor_id"`
		OwnerActorID            string `json:"owner_actor_id"`
		DocumentID              string `json:"document_id"`
		HasExpectedStateVersion bool   `json:"has_expected_state_version"`
		ExpectedStateVersion    string `json:"expected_state_version"`
	}{
		Version:                 "ltrash_op_v1",
		Action:                  "library_trash_restore",
		TenantID:                input.TenantID,
		AgentActorID:            input.AgentActorID,
		OwnerActorID:            input.OwnerActorID,
		DocumentID:              input.DocumentID,
		HasExpectedStateVersion: input.HasExpectedStateVersion,
		ExpectedStateVersion:    input.ExpectedStateVersion,
	})
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	if principal, ok := agentcredential.PrincipalFromContext(ctx); ok {
		if principal.TenantID != input.TenantID || agentcredential.RevalidateInTx(ctx, tx, principal) != nil {
			return RestoreAgentLibraryTrashResult{}, ErrNotFound
		}
	}
	if _, _, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID); err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
		return RestoreAgentLibraryTrashResult{}, ErrIdempotencyConflict
	} else if err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	} else if found {
		var saved RestoreAgentLibraryTrashResult
		if err := json.Unmarshal(replay.Body, &saved); err != nil {
			return RestoreAgentLibraryTrashResult{}, fmt.Errorf("decode library trash restore replay: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return RestoreAgentLibraryTrashResult{}, err
		}
		return saved, nil
	}

	actorID, ownerActorID, status, _, updatedAt, err := inspectTrashRestoreDocumentTx(ctx, tx, input.AccountID, input.TenantID, input.DocumentID, true)
	if err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	currentVersion := computeLibraryTrashRestoreStateVersion(input.AccountID, input.TenantID, input.DocumentID, status, updatedAt)
	if input.ExpectedStateVersion != "" && subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(currentVersion)) != 1 {
		return RestoreAgentLibraryTrashResult{}, &VersionConflictError{CurrentStateVersion: currentVersion}
	}

	restored := false
	if status == "trashed" {
		if err := restoreDocumentInTx(ctx, tx, input.TenantID, actorID, ownerActorID, input.DocumentID); err != nil {
			return RestoreAgentLibraryTrashResult{}, err
		}
		if err := tx.QueryRow(ctx, `SELECT status, updated_at FROM documents WHERE id=$1 AND tenant_id=$2`, input.DocumentID, input.TenantID).Scan(&status, &updatedAt); err != nil {
			return RestoreAgentLibraryTrashResult{}, err
		}
		restored = true
	}

	result := RestoreAgentLibraryTrashResult{
		DocumentID:   input.DocumentID,
		Restored:     restored,
		StateVersion: computeLibraryTrashRestoreStateVersion(input.AccountID, input.TenantID, input.DocumentID, status, updatedAt),
	}
	body, err := json.Marshal(result)
	if err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
		ResourceID: input.DocumentID,
		Status:     http.StatusOK,
		Body:       body,
	}); err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return RestoreAgentLibraryTrashResult{}, err
	}
	return result, nil
}
