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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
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

// MoveAgentLibraryDocumentsToTrashResult reports succeeded IDs, uniform
// failures, and post-mutation state version for an Agent soft-trash call.
type MoveAgentLibraryDocumentsToTrashResult struct {
	Succeeded    []string            `json:"succeeded"`
	Failed       []BatchTrashFailure `json:"failed"`
	StateVersion string              `json:"state_version"`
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

// PlanPurgeTrashInput selects either all Tenant Trash or 1..200 specific
// Document IDs for read-only purge preflight and TOCTOU verification.
type PlanPurgeTrashInput struct {
	AccountID   string
	TenantID    string
	PurgeAll    bool
	DocumentIDs []string
}

// PurgeTrashPlanTarget describes one trashed Document matched by PlanPurgeTrash.
type PurgeTrashPlanTarget struct {
	DocumentID string
	Title      string
	SizeBytes  int64
	TrashedAt  time.Time
	Eligible   bool
}

// PurgeTrashPlan summarizes eligible vs protected trashed Documents,
// reclaimable bytes, and the canonical state version for purge confirmation.
type PurgeTrashPlan struct {
	PurgeAll         bool
	TotalMatched     int
	EligibleCount    int
	ProtectedCount   int
	MissingCount     int
	ReclaimableBytes int64
	LogicalBytes     int64
	StateVersion     string
	Targets          []PurgeTrashPlanTarget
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

func computeSelectivePurgeStateVersion(entries []trashSnapshotEntry) string {
	var b strings.Builder
	for i, entry := range entries {
		if i > 0 {
			b.WriteByte(',')
		}
		utc := entry.TrashedAt.UTC()
		b.WriteString(entry.ID)
		b.WriteByte('@')
		b.WriteString(utc.Format("20060102150405"))
		fmt.Fprintf(&b, "%06d", utc.Nanosecond()/1000)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "lpurgev1:" + hex.EncodeToString(sum[:])
}

func inspectTrashMoveDocumentTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, documentID string,
	forUpdate bool,
) (libraryTrashMoveDocRow, error) {
	query := `SELECT document.tenant_id, actor.id, document.status, document.title, document.updated_at
		FROM documents document
		JOIN actors actor ON actor.tenant_id=document.tenant_id AND actor.account_id=$2 AND actor.kind='human'
		LEFT JOIN LATERAL resolve_human_document_access_v2($2, document.id) access ON true
		WHERE document.id=$1 AND document.tenant_id=$3 AND document.purged_at IS NULL
		  AND NOT EXISTS (
		      SELECT 1 FROM enterprise_memberships em
		      WHERE em.tenant_id=actor.tenant_id
		        AND em.account_id=actor.account_id
		        AND em.status IN ('suspended', 'offboarded')
		  )
		  AND (document.owner_actor_id=actor.id OR access.content_role IN ('owner','manager'))
		  AND NOT EXISTS (
		      SELECT 1 FROM document_context_bindings page
		      WHERE page.document_id=document.id AND page.tenant_id=document.tenant_id
		        AND page.binding_kind='wiki_page'
		  )`
	if forUpdate {
		query += ` FOR UPDATE OF document`
	}
	row := libraryTrashMoveDocRow{ID: documentID}
	err := tx.QueryRow(ctx, query, documentID, accountID, tenantID).Scan(
		&row.TenantID, &row.ActorID, &row.Status, &row.Title, &row.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return row, nil
	}
	if err != nil {
		return libraryTrashMoveDocRow{}, err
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
	query := `SELECT principal.id, document.owner_actor_id, document.status, document.title, document.updated_at
		FROM documents document
		JOIN actors principal ON principal.tenant_id=document.tenant_id AND principal.account_id=$2 AND principal.kind='human'
		WHERE document.id=$1 AND document.tenant_id=$3 AND document.purged_at IS NULL
		  AND NOT EXISTS (
		      SELECT 1 FROM enterprise_memberships em
		      WHERE em.tenant_id=principal.tenant_id
		        AND em.account_id=principal.account_id
		        AND em.status IN ('suspended', 'offboarded')
		  )
		  AND ` + effectiveDocumentOwnerSQL
	if forUpdate {
		query += ` FOR UPDATE OF document`
	}
	err = tx.QueryRow(ctx, query, documentID, accountID, tenantID).Scan(
		&actorID, &ownerActorID, &status, &title, &updatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		err = ErrNotFound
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
		Succeeded: make([]string, 0, accessibleCount),
		Failed:    make([]BatchTrashFailure, 0, len(sortedIDs)-accessibleCount),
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
		}
		result.Succeeded = append(result.Succeeded, row.ID)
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

// PlanPurgeTrash inspects Tenant-pinned trashed Documents owned by the Human
// (or their Agents), classifies eligible vs protected entries via
// documentPurgeEligiblePredicateSQL, computes deduplicated reclaimable bytes,
// and returns the canonical anti-TOCTOU state version token.
func (s *Service) PlanPurgeTrash(ctx context.Context, input PlanPurgeTrashInput) (PurgeTrashPlan, error) {
	if s == nil || s.pool == nil ||
		input.AccountID == "" || invalidDocumentText(input.AccountID) ||
		!validOpaqueID(input.TenantID) {
		return PurgeTrashPlan{}, ErrInvalidInput
	}
	var sortedIDs []string
	switch {
	case input.PurgeAll:
		if len(input.DocumentIDs) > 0 {
			return PurgeTrashPlan{}, ErrInvalidInput
		}
	default:
		var err error
		sortedIDs, err = NormalizeUniqueDocumentIDs(input.DocumentIDs)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return PurgeTrashPlan{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tenantID, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return PurgeTrashPlan{}, err
	}

	if input.PurgeAll {
		summary, err := queryTrashSummaryTx(ctx, tx, actorID, tenantID)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
		plan := PurgeTrashPlan{
			PurgeAll:         true,
			TotalMatched:     summary.TotalCount,
			ReclaimableBytes: summary.ReclaimableBytes,
			LogicalBytes:     summary.LogicalBytes,
			StateVersion:     summary.SnapshotToken,
			Targets:          make([]PurgeTrashPlanTarget, 0),
		}
		if err := tx.QueryRow(ctx, `
			WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id),
			trashed AS (
				SELECT document.id, document.tenant_id
				FROM documents document
				CROSS JOIN principal
				WHERE document.tenant_id=principal.tenant_id
				  AND document.status='trashed' AND document.purged_at IS NULL
				  AND `+effectiveDocumentOwnerSQL+`
			)
			SELECT COUNT(*) FILTER (WHERE `+documentPurgeEligiblePredicateSQL+`)::int,
			       COUNT(*) FILTER (WHERE NOT (`+documentPurgeEligiblePredicateSQL+`))::int
			FROM trashed d
		`, actorID, tenantID).Scan(&plan.EligibleCount, &plan.ProtectedCount); err != nil {
			return PurgeTrashPlan{}, err
		}
		sampleRows, err := tx.Query(ctx, `
			WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id)
			SELECT d.id, d.title, d.size_bytes, d.trashed_at, (`+documentPurgeEligiblePredicateSQL+`) AS eligible
			FROM (
				SELECT document.id, document.tenant_id, document.title,
				       `+trashDocumentSizeBytesExprSQL+` AS size_bytes,
				       COALESCE(document.trashed_at, document.updated_at) AS trashed_at
				FROM documents document
				CROSS JOIN principal
				WHERE document.tenant_id=principal.tenant_id
				  AND document.status='trashed' AND document.purged_at IS NULL
				  AND `+effectiveDocumentOwnerSQL+`
				ORDER BY COALESCE(document.trashed_at, document.updated_at) DESC, document.id DESC
				LIMIT 10
			) d
		`, actorID, tenantID)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
		defer sampleRows.Close()
		for sampleRows.Next() {
			var t PurgeTrashPlanTarget
			if err := sampleRows.Scan(&t.DocumentID, &t.Title, &t.SizeBytes, &t.TrashedAt, &t.Eligible); err != nil {
				return PurgeTrashPlan{}, err
			}
			t.TrashedAt = t.TrashedAt.UTC().Truncate(time.Microsecond)
			plan.Targets = append(plan.Targets, t)
		}
		if err := sampleRows.Err(); err != nil {
			return PurgeTrashPlan{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return PurgeTrashPlan{}, err
		}
		return plan, nil
	}

	rows, err := tx.Query(ctx, `
		WITH principal AS (SELECT $1::text AS id, $2::text AS tenant_id)
		SELECT d.id, d.title, d.size_bytes, d.trashed_at, (`+documentPurgeEligiblePredicateSQL+`) AS eligible
		FROM (
			SELECT document.id, document.tenant_id, document.title,
			       `+trashDocumentSizeBytesExprSQL+` AS size_bytes,
			       COALESCE(document.trashed_at, document.updated_at) AS trashed_at
			FROM documents document
			CROSS JOIN principal
			WHERE document.tenant_id=principal.tenant_id
			  AND document.id=ANY($3::text[])
			  AND document.status='trashed' AND document.purged_at IS NULL
			  AND `+effectiveDocumentOwnerSQL+`
			ORDER BY document.id ASC
		) d
	`, actorID, tenantID, sortedIDs)
	if err != nil {
		return PurgeTrashPlan{}, err
	}
	defer rows.Close()

	plan := PurgeTrashPlan{
		PurgeAll: false,
		Targets:  make([]PurgeTrashPlanTarget, 0, len(sortedIDs)),
	}
	snapshotEntries := make([]trashSnapshotEntry, 0, len(sortedIDs))
	eligibleIDs := make([]string, 0, len(sortedIDs))
	for rows.Next() {
		var t PurgeTrashPlanTarget
		if err := rows.Scan(&t.DocumentID, &t.Title, &t.SizeBytes, &t.TrashedAt, &t.Eligible); err != nil {
			return PurgeTrashPlan{}, err
		}
		t.TrashedAt = t.TrashedAt.UTC().Truncate(time.Microsecond)
		plan.Targets = append(plan.Targets, t)
		plan.LogicalBytes += t.SizeBytes
		snapshotEntries = append(snapshotEntries, trashSnapshotEntry{ID: t.DocumentID, TrashedAt: t.TrashedAt})
		if t.Eligible {
			plan.EligibleCount++
			eligibleIDs = append(eligibleIDs, t.DocumentID)
		} else {
			plan.ProtectedCount++
		}
	}
	if err := rows.Err(); err != nil {
		return PurgeTrashPlan{}, err
	}
	plan.TotalMatched = len(plan.Targets)
	plan.MissingCount = len(sortedIDs) - len(plan.Targets)
	plan.StateVersion = computeSelectivePurgeStateVersion(snapshotEntries)

	if len(eligibleIDs) > 0 {
		reclaimable, err := querySelectiveTrashReclaimableBytesTx(ctx, tx, tenantID, eligibleIDs)
		if err != nil {
			return PurgeTrashPlan{}, err
		}
		plan.ReclaimableBytes = reclaimable
	}
	if err := tx.Commit(ctx); err != nil {
		return PurgeTrashPlan{}, err
	}
	return plan, nil
}

func querySelectiveTrashReclaimableBytesTx(ctx context.Context, tx pgx.Tx, tenantID string, eligibleIDs []string) (int64, error) {
	var bytes int64
	err := tx.QueryRow(ctx, `
		WITH reclaimable_docs AS (
			SELECT unnest($2::text[]) AS id, $1::text AS tenant_id
		), trash_objects AS (
			SELECT key, MAX(size_bytes)::bigint AS size_bytes
			FROM (
				SELECT v.content_object_id AS key, v.size_bytes
				FROM document_versions v
				JOIN reclaimable_docs td ON td.id=v.document_id AND td.tenant_id=v.tenant_id
				UNION ALL
				SELECT a.content_object_id AS key, a.size_bytes
				FROM document_assets a
				JOIN reclaimable_docs td ON td.id=a.document_id AND td.tenant_id=a.tenant_id
				WHERE a.status IN ('stored', 'available')
				UNION ALL
				SELECT p.content_object_id AS key, p.size_bytes
				FROM document_latest_projections p
				JOIN reclaimable_docs td ON td.id=p.document_id AND td.tenant_id=p.tenant_id
			) raw_obj
			WHERE key <> ''
			GROUP BY key
		), reclaimable_objects AS (
			SELECT o.size_bytes
			FROM trash_objects o
			WHERE NOT EXISTS (
				SELECT 1 FROM document_versions v
				WHERE v.content_object_id=o.key
				  AND NOT EXISTS (SELECT 1 FROM reclaimable_docs td WHERE td.id=v.document_id AND td.tenant_id=v.tenant_id)
			)
			  AND NOT EXISTS (
				SELECT 1 FROM document_assets a
				WHERE a.content_object_id=o.key
				  AND NOT EXISTS (SELECT 1 FROM reclaimable_docs td WHERE td.id=a.document_id AND td.tenant_id=a.tenant_id)
			)
			  AND NOT EXISTS (
				SELECT 1 FROM document_latest_projections p
				WHERE p.content_object_id=o.key
				  AND NOT EXISTS (SELECT 1 FROM reclaimable_docs td WHERE td.id=p.document_id AND td.tenant_id=p.tenant_id)
			)
			  AND NOT EXISTS (SELECT 1 FROM capture_media_outputs m WHERE m.object_key=o.key)
			  AND NOT EXISTS (SELECT 1 FROM voice_media_epochs e WHERE e.playlist_object_key=o.key)
			  AND NOT EXISTS (
				SELECT 1 FROM skill_manifests sm, jsonb_array_elements(sm.files) AS f
				WHERE f->>'object_key'=o.key
			)
		)
		SELECT COALESCE((SELECT SUM(size_bytes)::bigint FROM reclaimable_objects), 0)
		     + COALESCE((SELECT SUM(octet_length(b.state)::bigint)
		                 FROM document_bodies b
		                 JOIN reclaimable_docs td ON td.id=b.document_id), 0)
	`, tenantID, eligibleIDs).Scan(&bytes)
	if err != nil {
		return 0, err
	}
	return bytes, nil
}
