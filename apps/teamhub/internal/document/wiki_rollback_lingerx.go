package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
)

const (
	wikiRollbackOperation       = "document.wiki.version.rollback"
	wikiRollbackInvocationFmt   = "wiki_rollback_v%d"
	wikiRollbackMinIdemKeyBytes = 8
	wikiRollbackMaxIdemKeyBytes = 128
)

var (
	wikiRollbackInvocationPattern     = regexp.MustCompile(`^wiki_rollback_v([1-9][0-9]*)$`)
	wikiRollbackIdempotencyKeyPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`)
)

// ErrWikiRefreshInProgress reports that a Personal Wiki has a staging refresh
// or queued follow-up running and cannot accept a concurrent page rollback.
var ErrWikiRefreshInProgress = errors.New("Personal Wiki refresh is in progress")

// WikiVersionConflictError reports that the Document's current Version no
// longer matches the caller's expected_current_version_id.
type WikiVersionConflictError struct {
	CurrentVersionID     string
	CurrentVersionNumber int
}

// Error formats the optimistic-lock conflict message.
func (e *WikiVersionConflictError) Error() string {
	return fmt.Sprintf("Document current Version changed to v%d (%s)", e.CurrentVersionNumber, e.CurrentVersionID)
}

// Unwrap allows callers to match WikiVersionConflictError with ErrVersionConflict.
func (e *WikiVersionConflictError) Unwrap() error { return ErrVersionConflict }

// WikiRollbackStatus names the outcome of a Personal Wiki Document Version rollback.
type WikiRollbackStatus string

const (
	// WikiRollbackRestored indicates a new immutable Version was appended reusing
	// the target Version's stored Markdown object.
	WikiRollbackRestored WikiRollbackStatus = "restored"
	// WikiRollbackAlreadyCurrent indicates the target Version is already current
	// or has identical SHA-256 content, so no new Version row was appended.
	WikiRollbackAlreadyCurrent WikiRollbackStatus = "already_current"
)

// RollbackWikiDocumentVersionInput carries the caller identity, target Wiki
// Document Version, optimistic lock guard, and idempotency key for a rollback.
type RollbackWikiDocumentVersionInput struct {
	AccountID                string
	TenantID                 string
	DocumentID               string
	TargetVersionID          string
	ExpectedCurrentVersionID string
	IdempotencyKey           string
}

// RollbackWikiDocumentVersionResult is the committed outcome of rolling back a
// Personal Wiki page Document to an earlier Version.
type RollbackWikiDocumentVersionResult struct {
	Status                    WikiRollbackStatus `json:"status"`
	Version                   Version            `json:"version"`
	RestoredFromVersionID     string             `json:"restored_from_version_id"`
	RestoredFromVersionNumber int                `json:"restored_from_version_number"`
	WikiRevisionID            string             `json:"wiki_revision_id"`
	Replayed                  bool               `json:"-"`
}

// FormatWikiRollbackSourceInvocationID builds the canonical provenance tag
// stored in document_versions.source_invocation_id for a rolled-back Version.
func FormatWikiRollbackSourceInvocationID(targetVersionNumber int) (string, error) {
	if targetVersionNumber < 1 {
		return "", ErrInvalidInput
	}
	return fmt.Sprintf(wikiRollbackInvocationFmt, targetVersionNumber), nil
}

// ParseWikiRollbackSourceInvocationID extracts the restored-from Version number
// from a canonical rollback provenance tag.
func ParseWikiRollbackSourceInvocationID(value string) (int, bool) {
	matches := wikiRollbackInvocationPattern.FindStringSubmatch(strings.TrimSpace(value))
	if len(matches) != 2 {
		return 0, false
	}
	versionNumber, err := strconv.Atoi(matches[1])
	if err != nil || versionNumber < 1 {
		return 0, false
	}
	return versionNumber, true
}

// RollbackWikiDocumentVersion losslessly rolls back an active Personal Wiki
// page Document to one of its historical Versions, protected by optimistic
// locking, staging-refresh exclusion, and Idempotency-Key replay.
func (s *Service) RollbackWikiDocumentVersion(
	ctx context.Context,
	input RollbackWikiDocumentVersionInput,
) (RollbackWikiDocumentVersionResult, error) {
	if err := validateRollbackWikiInput(input); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if s == nil || s.pool == nil {
		return RollbackWikiDocumentVersionResult{}, ErrInvalidInput
	}
	if s.objects == nil {
		return RollbackWikiDocumentVersionResult{}, ErrObjectStoreUnavailable
	}
	requestHash := wikiRollbackRequestHash(input)
	var result RollbackWikiDocumentVersionResult
	err := retryWikiTransaction(ctx, func() error {
		var attemptErr error
		result, attemptErr = s.rollbackWikiDocumentVersionOnce(ctx, input, requestHash)
		return attemptErr
	})
	return result, err
}

func validateRollbackWikiInput(input RollbackWikiDocumentVersionInput) error {
	if !isValidWikiRollbackIdentifier(input.AccountID) ||
		!isValidWikiRollbackIdentifier(input.TenantID) ||
		!isValidWikiRollbackIdentifier(input.DocumentID) ||
		!isValidWikiRollbackIdentifier(input.TargetVersionID) ||
		!isValidWikiRollbackIdentifier(input.ExpectedCurrentVersionID) ||
		!isValidWikiRollbackIdempotencyKey(input.IdempotencyKey) {
		return ErrInvalidInput
	}
	return nil
}

func isValidWikiRollbackIdempotencyKey(key string) bool {
	if len(key) < wikiRollbackMinIdemKeyBytes || len(key) > wikiRollbackMaxIdemKeyBytes {
		return false
	}
	return wikiRollbackIdempotencyKeyPattern.MatchString(key)
}

func isValidWikiRollbackIdentifier(value string) bool {
	if value == "" || !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) || !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}

func wikiRollbackRequestHash(input RollbackWikiDocumentVersionInput) [sha256.Size]byte {
	// Length-prefix every field so arbitrary bytes (including NUL) cannot shift
	// boundaries across adjacent fields.
	hasher := sha256.New()
	writeWikiRollbackHashField(hasher, wikiRollbackOperation)
	writeWikiRollbackHashField(hasher, input.TenantID)
	writeWikiRollbackHashField(hasher, input.DocumentID)
	writeWikiRollbackHashField(hasher, input.TargetVersionID)
	writeWikiRollbackHashField(hasher, input.ExpectedCurrentVersionID)
	var sum [sha256.Size]byte
	hasher.Sum(sum[:0])
	return sum
}

func writeWikiRollbackHashField(w io.Writer, value string) {
	var length [8]byte
	binary.BigEndian.PutUint64(length[:], uint64(len(value)))
	_, _ = w.Write(length[:])
	_, _ = io.WriteString(w, value)
}

func legacyWikiRollbackRequestHash(input RollbackWikiDocumentVersionInput) [sha256.Size]byte {
	parts := []string{
		input.TenantID,
		input.DocumentID,
		input.TargetVersionID,
		input.ExpectedCurrentVersionID,
	}
	return sha256.Sum256([]byte(strings.Join(parts, "\x00")))
}

func wikiRollbackRequestHashMatches(
	storedHash []byte,
	input RollbackWikiDocumentVersionInput,
	canonicalHash [sha256.Size]byte,
) bool {
	if bytes.Equal(storedHash, canonicalHash[:]) {
		return true
	}
	// Accept the legacy NUL-joined digest only for validated NUL-free inputs so
	// rolling-upgrade retries replay cleanly without reintroducing delimiter
	// collisions.
	if validateRollbackWikiInput(input) != nil {
		return false
	}
	legacyHash := legacyWikiRollbackRequestHash(input)
	return bytes.Equal(storedHash, legacyHash[:])
}

type lockedWikiForRollback struct {
	ID                  string
	CurrentRevisionID   string
	PublishedGeneration int64
}

type wikiVersionRow struct {
	Version   Version
	ObjectKey string
}

func (s *Service) rollbackWikiDocumentVersionOnce(
	ctx context.Context,
	input RollbackWikiDocumentVersionInput,
	requestHash [sha256.Size]byte,
) (RollbackWikiDocumentVersionResult, error) {
	// Use ReadCommitted so every query executed after acquiring
	// personal_wikis FOR UPDATE observes the latest committed staging refresh
	// and pending wiki.refresh_followup River jobs from any concurrent refresh
	// transaction that held the row lock.
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Canonical lock order:
	// 1) idempotency.Lock -> 2) personal_wikis FOR UPDATE -> 3) documents FOR UPDATE -> 4) lockArtifactObjectTx.
	idemKey := idempotency.AccountKey(input.AccountID, wikiRollbackOperation, input.IdempotencyKey)
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	_, actorID, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if replay, found, replayErr := lookupWikiRollbackReplayTx(ctx, tx, idemKey, input, requestHash); replayErr != nil || found {
		if replayErr != nil {
			return RollbackWikiDocumentVersionResult{}, replayErr
		}
		if err := tx.Commit(ctx); err != nil {
			return RollbackWikiDocumentVersionResult{}, err
		}
		return replay, nil
	}

	wiki, err := lockPersonalWikiForRollbackTx(ctx, tx, input.TenantID, actorID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	refreshActive, err := hasActiveWikiRefreshTx(ctx, tx, input.TenantID, wiki.ID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if refreshActive {
		return RollbackWikiDocumentVersionResult{}, ErrWikiRefreshInProgress
	}

	currentVersionID, err := lockWikiPageDocumentForRollbackTx(ctx, tx, input.TenantID, wiki.ID, input.DocumentID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	currentRow, err := loadWikiDocumentVersionTx(ctx, tx, input.TenantID, input.DocumentID, currentVersionID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	targetRow, err := loadWikiDocumentVersionTx(ctx, tx, input.TenantID, input.DocumentID, input.TargetVersionID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	if currentRow.Version.ID != input.ExpectedCurrentVersionID {
		return RollbackWikiDocumentVersionResult{}, &WikiVersionConflictError{
			CurrentVersionID:     currentRow.Version.ID,
			CurrentVersionNumber: currentRow.Version.VersionNumber,
		}
	}

	if err := lockArtifactObjectTx(ctx, tx, targetRow.ObjectKey); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if err := verifyWikiRollbackObject(ctx, s.objects, targetRow); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	if targetRow.Version.ID == currentRow.Version.ID || targetRow.Version.SHA256 == currentRow.Version.SHA256 {
		result := RollbackWikiDocumentVersionResult{
			Status:                    WikiRollbackAlreadyCurrent,
			Version:                   currentRow.Version,
			RestoredFromVersionID:     targetRow.Version.ID,
			RestoredFromVersionNumber: targetRow.Version.VersionNumber,
			WikiRevisionID:            wiki.CurrentRevisionID,
		}
		if err := saveWikiRollbackReplayTx(ctx, tx, idemKey, requestHash, result, http.StatusOK); err != nil {
			return RollbackWikiDocumentVersionResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return RollbackWikiDocumentVersionResult{}, err
		}
		return result, nil
	}

	result, err := commitWikiRollbackAppendTx(ctx, tx, input, actorID, wiki, currentRow.Version, targetRow)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if err := saveWikiRollbackReplayTx(ctx, tx, idemKey, requestHash, result, http.StatusCreated); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	return result, nil
}

func hasActiveWikiRefreshTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, wikiID string,
) (bool, error) {
	var active bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM document_wiki_refreshes refresh
		WHERE refresh.wiki_id=$1 AND refresh.tenant_id=$2
		  AND (refresh.status='staging' OR `+wikiRefreshFollowupPendingSQL+`)
	)`, wikiID, tenantID).Scan(&active)
	return active, err
}

func lockPersonalWikiForRollbackTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, actorID string,
) (lockedWikiForRollback, error) {
	var wiki lockedWikiForRollback
	err := tx.QueryRow(ctx, `SELECT id, coalesce(current_revision_id,''), published_generation
		FROM personal_wikis
		WHERE tenant_id=$1 AND owner_actor_id=$2 AND deleted_at IS NULL
		FOR UPDATE`, tenantID, actorID).Scan(&wiki.ID, &wiki.CurrentRevisionID, &wiki.PublishedGeneration)
	if errors.Is(err, pgx.ErrNoRows) || wiki.CurrentRevisionID == "" {
		return lockedWikiForRollback{}, ErrNotFound
	}
	if err != nil {
		return lockedWikiForRollback{}, err
	}
	return wiki, nil
}

func lockWikiPageDocumentForRollbackTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, wikiID, documentID string,
) (string, error) {
	var currentVersionID *string
	err := tx.QueryRow(ctx, `SELECT document.current_version_id
		FROM documents document
		JOIN document_wiki_pages page
		  ON page.document_id=document.id AND page.tenant_id=document.tenant_id AND page.wiki_id=$3
		JOIN document_context_bindings binding
		  ON binding.document_id=document.id AND binding.tenant_id=document.tenant_id
		 AND binding.wiki_id=$3 AND binding.binding_kind='wiki_page' AND binding.status='active'
		WHERE document.id=$1 AND document.tenant_id=$2 AND document.status='active'
		FOR UPDATE OF document`, documentID, tenantID, wikiID).Scan(&currentVersionID)
	if errors.Is(err, pgx.ErrNoRows) || currentVersionID == nil || *currentVersionID == "" {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	return *currentVersionID, nil
}

func loadWikiDocumentVersionTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, documentID, versionID string,
) (wikiVersionRow, error) {
	var row wikiVersionRow
	err := tx.QueryRow(ctx, `SELECT version.id,version.document_id,version.version_number,
		version.filename,version.representation_format,version.media_type,version.size_bytes,
		version.sha256,version.content_object_id,version.source,version.source_revision_id,
		version.base_version_id,version.source_invocation_id,
		COALESCE(version.exporter_schema_version,0),version.created_at,
		actor.id,actor.tenant_id,actor.kind,actor.display_name
		FROM document_versions version
		JOIN actors actor ON actor.id=version.created_by_actor_id AND actor.tenant_id=version.tenant_id
		WHERE version.id=$1 AND version.tenant_id=$2 AND version.document_id=$3`,
		versionID, tenantID, documentID).Scan(
		&row.Version.ID, &row.Version.DocumentID, &row.Version.VersionNumber,
		&row.Version.Filename, &row.Version.RepresentationFormat, &row.Version.MediaType,
		&row.Version.SizeBytes, &row.Version.SHA256, &row.ObjectKey, &row.Version.Source,
		&row.Version.SourceRevisionID, &row.Version.BaseVersionID, &row.Version.SourceInvocationID,
		&row.Version.ExporterSchemaVersion, &row.Version.CreatedAt,
		&row.Version.CreatedBy.ID, &row.Version.CreatedBy.TenantID,
		&row.Version.CreatedBy.Kind, &row.Version.CreatedBy.DisplayName,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return wikiVersionRow{}, ErrNotFound
	}
	if err != nil {
		return wikiVersionRow{}, err
	}
	return row, nil
}

func verifyWikiRollbackObject(ctx context.Context, objects artifactstore.ObjectStore, target wikiVersionRow) error {
	if objects == nil {
		return ErrObjectStoreUnavailable
	}
	object, err := objects.Head(ctx, target.ObjectKey)
	if errors.Is(err, os.ErrNotExist) {
		return ErrNotFound
	}
	if err != nil {
		return errors.Join(ErrObjectStoreUnavailable, err)
	}
	wantSHA, err := hex.DecodeString(target.Version.SHA256)
	if err != nil || object.Key != target.ObjectKey || object.Size != target.Version.SizeBytes ||
		!bytes.Equal(object.SHA256[:], wantSHA) {
		return ErrObjectStoreUnavailable
	}
	return nil
}

func commitWikiRollbackAppendTx(
	ctx context.Context,
	tx pgx.Tx,
	input RollbackWikiDocumentVersionInput,
	actorID string,
	wiki lockedWikiForRollback,
	currentVersion Version,
	targetRow wikiVersionRow,
) (RollbackWikiDocumentVersionResult, error) {
	newVersionNumber := currentVersion.VersionNumber + 1
	newVersionID := stableCreateID("document_version_wiki_rollback_", input.DocumentID, input.IdempotencyKey)
	sourceInvocationID, err := FormatWikiRollbackSourceInvocationID(targetRow.Version.VersionNumber)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO document_versions(
		id,tenant_id,document_id,version_number,filename,representation_format,media_type,
		size_bytes,sha256,content_object_id,source,created_by_actor_id,base_version_id,source_invocation_id
	) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'wiki_page',$11,$12,$13)`,
		newVersionID, input.TenantID, input.DocumentID, newVersionNumber,
		targetRow.Version.Filename, targetRow.Version.RepresentationFormat, targetRow.Version.MediaType,
		targetRow.Version.SizeBytes, targetRow.Version.SHA256, targetRow.ObjectKey,
		actorID, targetRow.Version.ID, sourceInvocationID,
	); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	command, err := tx.Exec(ctx, `UPDATE documents
		SET current_version_id=$2,updated_at=GREATEST(updated_at,clock_timestamp())
		WHERE id=$1 AND tenant_id=$3 AND current_version_id=$4 AND status='active'`,
		input.DocumentID, newVersionID, input.TenantID, currentVersion.ID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	if command.RowsAffected() != 1 {
		return RollbackWikiDocumentVersionResult{}, ErrVersionConflict
	}

	newWikiRevisionID := stableCreateID("document_wiki_revision_rollback_", wiki.ID, input.IdempotencyKey)
	if _, err := tx.Exec(ctx, `UPDATE personal_wikis
		SET current_revision_id=$2,published_generation=published_generation+1,
		    published_at=clock_timestamp(),updated_at=clock_timestamp()
		WHERE id=$1 AND tenant_id=$3 AND deleted_at IS NULL`,
		wiki.ID, newWikiRevisionID, input.TenantID); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	if err := appendLifecycleEvent(
		ctx, tx, input.TenantID, input.DocumentID, actorID,
		newVersionID, "document_version", "document.version_created",
	); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	if err := jobs.InsertTx(ctx, tx, PersonalWikiGraphUpdateArgs{
		TenantID:       input.TenantID,
		WikiID:         wiki.ID,
		OwnerActorID:   actorID,
		WikiRevisionID: newWikiRevisionID,
	}, nil); err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}

	createdVersion, err := getVersionTx(ctx, tx, newVersionID)
	if err != nil {
		return RollbackWikiDocumentVersionResult{}, err
	}
	return RollbackWikiDocumentVersionResult{
		Status:                    WikiRollbackRestored,
		Version:                   createdVersion,
		RestoredFromVersionID:     targetRow.Version.ID,
		RestoredFromVersionNumber: targetRow.Version.VersionNumber,
		WikiRevisionID:            newWikiRevisionID,
	}, nil
}

func lookupWikiRollbackReplayTx(
	ctx context.Context,
	tx pgx.Tx,
	idemKey idempotency.Key,
	input RollbackWikiDocumentVersionInput,
	requestHash [sha256.Size]byte,
) (RollbackWikiDocumentVersionResult, bool, error) {
	record, storedHash, found, err := idempotency.Stored(ctx, tx, idemKey)
	if err != nil || !found {
		return RollbackWikiDocumentVersionResult{}, false, err
	}
	if !wikiRollbackRequestHashMatches(storedHash, input, requestHash) {
		return RollbackWikiDocumentVersionResult{}, false, ErrIdempotencyConflict
	}
	// Verify caller still has an active non-suspended human actor in the tenant
	// without re-requiring the document or wiki binding to remain active, so
	// retries after page retirement or trash still replay the committed receipt.
	if _, _, err := personalTreePrincipal(ctx, tx, input.AccountID, input.TenantID); err != nil {
		return RollbackWikiDocumentVersionResult{}, true, err
	}
	var result RollbackWikiDocumentVersionResult
	if err := json.Unmarshal(record.Body, &result); err != nil {
		return RollbackWikiDocumentVersionResult{}, true, err
	}
	result.Replayed = true
	return result, true, nil
}

func saveWikiRollbackReplayTx(
	ctx context.Context,
	tx pgx.Tx,
	idemKey idempotency.Key,
	requestHash [sha256.Size]byte,
	result RollbackWikiDocumentVersionResult,
	status int,
) error {
	body, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return idempotency.Save(ctx, tx, idemKey, requestHash[:], idempotency.Record{
		ResourceID: result.Version.ID,
		Status:     status,
		Body:       body,
	})
}
