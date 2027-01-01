package syncstore

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

var (
	ErrVaultNotFound        = errors.New("vault not found")
	ErrVaultForbidden       = errors.New("vault belongs to another account")
	ErrVaultHeaderTooLarge  = errors.New("vault header exceeds maximum size")
	ErrVaultLimitReached    = errors.New("maximum vault count reached for account")
	ErrBlobNotFound         = errors.New("blob not found")
	ErrBlobConflict         = errors.New("blob already exists with different content")
	ErrBlobTooLarge         = errors.New("blob exceeds maximum object size")
	ErrEmptyBlob            = errors.New("blob payload must not be empty")
	ErrStorageQuotaExceeded = errors.New("storage quota exceeded")
	ErrSnapshotNotFound     = errors.New("snapshot not found")
	ErrInvalidIdentifier    = errors.New("invalid identifier")
)

// CommitConflictError carries the current head and missing commits when a CAS
// commit fails expected_parent_commit_id matching.
type CommitConflictError struct {
	HeadCommitID  string         `json:"head_commit_id"`
	HeadServerSeq int64          `json:"head_server_seq"`
	Commits       []CommitRecord `json:"commits"`
}

func (e *CommitConflictError) Error() string {
	return "expected parent commit does not match vault head"
}

// QuotaExceededError includes usage and plan ceiling details.
type QuotaExceededError struct {
	UsedBytes      int64 `json:"used_bytes"`
	QuotaBytes     int64 `json:"quota_bytes"`
	RequestedBytes int64 `json:"requested_bytes"`
}

func (e *QuotaExceededError) Error() string {
	return ErrStorageQuotaExceeded.Error()
}

func (e *QuotaExceededError) Unwrap() error {
	return ErrStorageQuotaExceeded
}

// VaultHeaderRequest stores zero-knowledge wrapped master key metadata.
type VaultHeaderRequest struct {
	HeaderVersion        int             `json:"header_version"`
	KDFParams            json.RawMessage `json:"kdf_params"`
	WrappedVMKPassphrase string          `json:"wrapped_vmk_passphrase"`
	WrappedVMKRecovery   string          `json:"wrapped_vmk_recovery"`
	KeyCheck             string          `json:"key_check"`
}

// VaultHeader represents persisted E2EE vault key-wrapping metadata.
type VaultHeader struct {
	VaultID              string          `json:"vault_id"`
	HeaderVersion        int             `json:"header_version"`
	KDFParams            json.RawMessage `json:"kdf_params"`
	WrappedVMKPassphrase string          `json:"wrapped_vmk_passphrase"`
	WrappedVMKRecovery   string          `json:"wrapped_vmk_recovery"`
	KeyCheck             string          `json:"key_check"`
	HeadServerSeq        int64           `json:"head_server_seq"`
	HeadCommitID         string          `json:"head_commit_id"`
	CreatedAt            string          `json:"created_at"`
	UpdatedAt            string          `json:"updated_at"`
}

// VaultSummary describes one initialized E2EE vault owned by the caller so a
// second device can discover its primary vault_id without guessing.
type VaultSummary struct {
	VaultID       string `json:"vault_id"`
	HeaderVersion int    `json:"header_version"`
	HeadServerSeq int64  `json:"head_server_seq"`
	HeadCommitID  string `json:"head_commit_id"`
	CreatedAt     string `json:"created_at"`
	UpdatedAt     string `json:"updated_at"`
}

// MissingBlobsRequest queries which blob IDs are absent from a vault.
type MissingBlobsRequest struct {
	BlobIDs []string `json:"blob_ids"`
}

// MissingBlobsResponse partitions queried blob IDs into missing and present sets.
type MissingBlobsResponse struct {
	Missing []string `json:"missing"`
	Present []string `json:"present"`
}

// PutBlobResult reports blob upload and deduplication outcome.
type PutBlobResult struct {
	VaultID      string `json:"vault_id"`
	BlobID       string `json:"blob_id"`
	SizeBytes    int64  `json:"size_bytes"`
	Deduplicated bool   `json:"deduplicated"`
}

// AppendCommitRequest submits an encrypted commit with CAS parent expectation.
type AppendCommitRequest struct {
	ExpectedParentCommitID string          `json:"expected_parent_commit_id"`
	CommitID               string          `json:"commit_id"`
	DeviceID               string          `json:"device_id"`
	CiphertextCommit       string          `json:"ciphertext_commit"`
	Ciphertext             string          `json:"ciphertext,omitempty"`
	BlobRefs               []string        `json:"blob_refs,omitempty"`
	SnapshotMeta           json.RawMessage `json:"snapshot_meta,omitempty"`
}

// CommitRecord represents one persisted encrypted commit in sequence order.
type CommitRecord struct {
	VaultID          string          `json:"vault_id"`
	ServerSeq        int64           `json:"server_seq"`
	CommitID         string          `json:"commit_id"`
	ParentCommitID   string          `json:"parent_commit_id"`
	DeviceID         string          `json:"device_id"`
	CiphertextCommit string          `json:"ciphertext_commit"`
	BlobRefs         []string        `json:"blob_refs"`
	SnapshotMeta     json.RawMessage `json:"snapshot_meta,omitempty"`
	SizeBytes        int64           `json:"size_bytes"`
	CreatedAt        string          `json:"created_at"`
}

// ListCommitsResponse returns commits after a cursor sequence number.
type ListCommitsResponse struct {
	VaultID       string         `json:"vault_id"`
	HeadServerSeq int64          `json:"head_server_seq"`
	HeadCommitID  string         `json:"head_commit_id"`
	Commits       []CommitRecord `json:"commits"`
	HasMore       bool           `json:"has_more"`
}

// CreateSnapshotRequest records an opaque encrypted time-machine snapshot manifest.
type CreateSnapshotRequest struct {
	ServerSeq          int64  `json:"server_seq"`
	CommitID           string `json:"commit_id"`
	ManifestCiphertext string `json:"manifest_ciphertext"`
}

// SnapshotRecord represents one time-machine manifest entry.
type SnapshotRecord struct {
	SnapshotID         string          `json:"snapshot_id"`
	VaultID            string          `json:"vault_id"`
	ServerSeq          int64           `json:"server_seq"`
	CommitID           string          `json:"commit_id"`
	ParentCommitID     string          `json:"parent_commit_id,omitempty"`
	DeviceID           string          `json:"device_id,omitempty"`
	CiphertextCommit   string          `json:"ciphertext_commit,omitempty"`
	SnapshotMeta       json.RawMessage `json:"snapshot_meta,omitempty"`
	ManifestCiphertext string          `json:"manifest_ciphertext"`
	SizeBytes          int64           `json:"size_bytes"`
	CreatedAt          string          `json:"created_at"`
	ExpiresAt          string          `json:"expires_at,omitempty"`
}

// Service implements zero-knowledge E2EE vault storage, deduplicated blob
// persistence, CAS commit sequencing, and snapshot retention.
type Service struct {
	db    *storage.DB
	blobs storage.BlobStore
	cfg   config.Config
	now   func() time.Time
}

// NewService constructs a syncstore Service.
func NewService(db *storage.DB, blobs storage.BlobStore, cfg config.Config) *Service {
	return &Service{
		db:    db,
		blobs: blobs,
		cfg:   cfg,
		now:   func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the service clock for deterministic retention tests.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

// PutHeader creates or updates a vault's zero-knowledge wrapped-key header.
func (s *Service) PutHeader(ctx context.Context, userID, userPlan, vaultID string, req VaultHeaderRequest) (*VaultHeader, error) {
	if !isSafeID(vaultID) {
		return nil, fmt.Errorf("%w: vault_id", ErrInvalidIdentifier)
	}
	wrappedPass := strings.TrimSpace(req.WrappedVMKPassphrase)
	wrappedRec := strings.TrimSpace(req.WrappedVMKRecovery)
	keyCheck := strings.TrimSpace(req.KeyCheck)
	if (wrappedPass == "" && wrappedRec == "") || keyCheck == "" {
		return nil, errors.New("wrapped_vmk_passphrase or wrapped_vmk_recovery and key_check are required")
	}
	headerVersion := req.HeaderVersion
	if headerVersion <= 0 {
		headerVersion = 1
	}
	kdfJSON := strings.TrimSpace(string(req.KDFParams))
	if kdfJSON == "" {
		kdfJSON = "{}"
	}
	if !json.Valid([]byte(kdfJSON)) {
		return nil, errors.New("kdf_params must be valid JSON")
	}
	newHeaderBytes := vaultHeaderByteSize(kdfJSON, wrappedPass, wrappedRec, keyCheck)
	if newHeaderBytes > maxVaultHeaderBytes {
		return nil, ErrVaultHeaderTooLarge
	}

	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	var out *VaultHeader
	err := s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		var (
			ownerID        string
			latestSeq      int64
			latestCommitID string
			createdAt      string
			oldKDFJSON     string
			oldWrappedPass string
			oldWrappedRec  string
			oldKeyCheck    string
		)
		err := tx.QueryRow(ctx,
			`SELECT user_id, latest_seq, latest_commit_id, created_at,
			        kdf_params_json, wrapped_vmk_passphrase, wrapped_vmk_recovery, key_check
			 FROM sync_vaults
			 WHERE vault_id = ?`+tx.ForUpdateSuffix(),
			vaultID,
		).Scan(
			&ownerID, &latestSeq, &latestCommitID, &createdAt,
			&oldKDFJSON, &oldWrappedPass, &oldWrappedRec, &oldKeyCheck,
		)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			var vaultCount int
			if err := tx.QueryRow(ctx,
				`SELECT COUNT(*) FROM sync_vaults WHERE user_id = ?`,
				userID,
			).Scan(&vaultCount); err != nil {
				return err
			}
			if vaultCount >= maxVaultsPerUser {
				return ErrVaultLimitReached
			}
			if err := s.checkStorageQuota(ctx, tx, userID, userPlan, newHeaderBytes); err != nil {
				return err
			}
			createdAt = nowStr
			if _, err := tx.Exec(ctx,
				`INSERT INTO sync_vaults (
					vault_id, user_id, header_version, kdf_params_json,
					wrapped_vmk_passphrase, wrapped_vmk_recovery, key_check,
					latest_seq, latest_commit_id, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)`,
				vaultID, userID, headerVersion, kdfJSON,
				wrappedPass, wrappedRec, keyCheck,
				createdAt, nowStr,
			); err != nil {
				if storage.IsUniqueViolation(err) {
					return ErrVaultForbidden
				}
				return err
			}
		case err != nil:
			return err
		default:
			if ownerID != userID {
				return ErrVaultForbidden
			}
			oldHeaderBytes := vaultHeaderByteSize(oldKDFJSON, oldWrappedPass, oldWrappedRec, oldKeyCheck)
			if delta := newHeaderBytes - oldHeaderBytes; delta > 0 {
				if err := s.checkStorageQuota(ctx, tx, userID, userPlan, delta); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(ctx,
				`UPDATE sync_vaults
				 SET header_version = ?, kdf_params_json = ?,
				     wrapped_vmk_passphrase = ?, wrapped_vmk_recovery = ?,
				     key_check = ?, updated_at = ?
				 WHERE vault_id = ?`,
				headerVersion, kdfJSON,
				wrappedPass, wrappedRec,
				keyCheck, nowStr, vaultID,
			); err != nil {
				return err
			}
		}

		out = &VaultHeader{
			VaultID:              vaultID,
			HeaderVersion:        headerVersion,
			KDFParams:            json.RawMessage(kdfJSON),
			WrappedVMKPassphrase: wrappedPass,
			WrappedVMKRecovery:   wrappedRec,
			KeyCheck:             keyCheck,
			HeadServerSeq:        latestSeq,
			HeadCommitID:         latestCommitID,
			CreatedAt:            createdAt,
			UpdatedAt:            nowStr,
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// GetHeader retrieves a vault header owned by userID.
func (s *Service) GetHeader(ctx context.Context, userID, vaultID string) (*VaultHeader, error) {
	if !isSafeID(vaultID) {
		return nil, fmt.Errorf("%w: vault_id", ErrInvalidIdentifier)
	}
	var (
		ownerID string
		kdfJSON string
		hdr     VaultHeader
	)
	err := s.db.QueryRow(ctx,
		`SELECT vault_id, user_id, header_version, kdf_params_json,
		        wrapped_vmk_passphrase, wrapped_vmk_recovery, key_check,
		        latest_seq, latest_commit_id, created_at, updated_at
		 FROM sync_vaults
		 WHERE vault_id = ?`,
		vaultID,
	).Scan(
		&hdr.VaultID, &ownerID, &hdr.HeaderVersion, &kdfJSON,
		&hdr.WrappedVMKPassphrase, &hdr.WrappedVMKRecovery, &hdr.KeyCheck,
		&hdr.HeadServerSeq, &hdr.HeadCommitID, &hdr.CreatedAt, &hdr.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrVaultNotFound
		}
		return nil, err
	}
	if ownerID != userID {
		return nil, ErrVaultNotFound
	}
	hdr.KDFParams = json.RawMessage(kdfJSON)
	return &hdr, nil
}

// ListVaults returns all initialized E2EE vaults owned by userID ordered by
// most active/recently updated first.
func (s *Service) ListVaults(ctx context.Context, userID string) ([]VaultSummary, error) {
	rows, err := s.db.Query(ctx,
		`SELECT vault_id, header_version, latest_seq, latest_commit_id, created_at, updated_at
		 FROM sync_vaults
		 WHERE user_id = ?
		 ORDER BY latest_seq DESC, updated_at DESC, vault_id ASC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []VaultSummary{}
	for rows.Next() {
		var item VaultSummary
		if err := rows.Scan(
			&item.VaultID, &item.HeaderVersion, &item.HeadServerSeq,
			&item.HeadCommitID, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

const (
	missingBlobsChunkSize = 500
	maxCommitBlobRefs     = 2000

	// maxVaultHeaderBytes caps the total persisted byte length of a vault's
	// E2EE key-wrapping metadata (kdf_params + wrapped_vmk_passphrase +
	// wrapped_vmk_recovery + key_check).
	maxVaultHeaderBytes     int64 = 16 * 1024
	maxVaultHeaderJSONBytes int64 = 32 * 1024

	// maxVaultsPerUser bounds how many E2EE vaults one account may create.
	maxVaultsPerUser = 32
)

func buildMissingBlobsQuery(count int) string {
	var b strings.Builder
	b.Grow(68 + count*2)
	b.WriteString(`SELECT blob_id FROM sync_blobs WHERE vault_id = ? AND blob_id IN (`)
	for i := 0; i < count; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('?')
	}
	b.WriteByte(')')
	return b.String()
}

// MissingBlobs reports which blob IDs are not yet stored in vaultID.
func (s *Service) MissingBlobs(ctx context.Context, userID, vaultID string, blobIDs []string) (*MissingBlobsResponse, error) {
	if err := s.assertVaultOwner(ctx, userID, vaultID); err != nil {
		return nil, err
	}
	if len(blobIDs) > 2000 {
		return nil, errors.New("blob_ids batch exceeds maximum of 2000")
	}

	uniqueIDs := make([]string, 0, len(blobIDs))
	seen := make(map[string]struct{}, len(blobIDs))
	for _, raw := range blobIDs {
		id := strings.TrimSpace(raw)
		if !isSafeID(id) {
			return nil, fmt.Errorf("%w: blob_id %q", ErrInvalidIdentifier, raw)
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		uniqueIDs = append(uniqueIDs, id)
	}

	missing := make([]string, 0, len(uniqueIDs))
	present := make([]string, 0, len(uniqueIDs))
	if len(uniqueIDs) == 0 {
		return &MissingBlobsResponse{Missing: missing, Present: present}, nil
	}

	presentSet := make(map[string]struct{}, len(uniqueIDs))
	args := make([]any, 0, missingBlobsChunkSize+1)
	for start := 0; start < len(uniqueIDs); start += missingBlobsChunkSize {
		end := start + missingBlobsChunkSize
		if end > len(uniqueIDs) {
			end = len(uniqueIDs)
		}
		chunk := uniqueIDs[start:end]
		args = args[:0]
		args = append(args, vaultID)
		for _, id := range chunk {
			args = append(args, id)
		}

		rows, err := s.db.Query(ctx, buildMissingBlobsQuery(len(chunk)), args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var blobID string
			if scanErr := rows.Scan(&blobID); scanErr != nil {
				_ = rows.Close()
				return nil, scanErr
			}
			presentSet[blobID] = struct{}{}
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}

	for _, id := range uniqueIDs {
		if _, ok := presentSet[id]; ok {
			present = append(present, id)
		} else {
			missing = append(missing, id)
		}
	}
	return &MissingBlobsResponse{Missing: missing, Present: present}, nil
}

// PutBlob stores opaque encrypted blob bytes with deduplication and per-plan
// storage quota enforcement. Each attempt writes to a unique per-call storage
// key outside the database transaction so concurrent or failing uploads can
// never overwrite or delete a committed blob.
func (s *Service) PutBlob(ctx context.Context, userID, userPlan, vaultID, blobID string, data []byte) (*PutBlobResult, error) {
	if !isSafeID(vaultID) || !isSafeID(blobID) {
		return nil, ErrInvalidIdentifier
	}
	size := int64(len(data))
	if size == 0 {
		return nil, ErrEmptyBlob
	}
	if size > s.cfg.MaxBlobBytes {
		return nil, ErrBlobTooLarge
	}
	if err := s.assertVaultOwner(ctx, userID, vaultID); err != nil {
		return nil, err
	}

	dataHash := sha256Hex(data)

	// Fast path: verify against an already-committed blob without creating a
	// new object or failing quota on idempotent retries.
	if dupRes, found, err := s.checkExistingBlob(ctx, userID, vaultID, blobID, size, dataHash, data); found || err != nil {
		return dupRes, err
	}

	attemptKey, err := blobAttemptStorageKey(userID, vaultID, blobID, dataHash)
	if err != nil {
		return nil, fmt.Errorf("generate blob storage key: %w", err)
	}
	billedBytes, billedOverflow := blobQuotaBytes(size, vaultID, blobID, attemptKey)
	if billedOverflow {
		quota := s.cfg.QuotaFor(userPlan)
		if quota.StorageQuotaBytes >= 0 {
			return nil, &QuotaExceededError{
				QuotaBytes:     quota.StorageQuotaBytes,
				RequestedBytes: math.MaxInt64,
			}
		}
	}

	// Best-effort pre-write quota check before writing bytes to disk/S3. If a
	// concurrent writer committed this exact blob right after the fast path,
	// re-check the existing row so idempotent retries still succeed at 100%
	// quota and conflicting payloads fail with ErrBlobConflict.
	if err := s.checkStorageQuota(ctx, nil, userID, userPlan, billedBytes); err != nil {
		if errors.Is(err, ErrStorageQuotaExceeded) {
			if dupRes, found, dupErr := s.checkExistingBlob(ctx, userID, vaultID, blobID, size, dataHash, data); found || dupErr != nil {
				return dupRes, dupErr
			}
		}
		return nil, err
	}

	if err := s.blobs.Put(ctx, attemptKey, data); err != nil {
		return nil, fmt.Errorf("persist blob: %w", err)
	}

	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	inserted := false
	deduplicated := false
	resultSize := size
	var legacyVerifyKey string

	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		if err := assertVaultOwnerTx(ctx, tx, userID, vaultID); err != nil {
			return err
		}
		var (
			existingSize int64
			existingKey  string
		)
		qErr := tx.QueryRow(ctx,
			`SELECT size_bytes, storage_key FROM sync_blobs WHERE vault_id = ? AND blob_id = ?`,
			vaultID, blobID,
		).Scan(&existingSize, &existingKey)
		if qErr == nil {
			if existingSize != size {
				return ErrBlobConflict
			}
			if existingHash, ok := parseBlobContentHash(existingKey, userID, vaultID, blobID); ok {
				if subtle.ConstantTimeCompare([]byte(existingHash), []byte(dataHash)) != 1 {
					return ErrBlobConflict
				}
				deduplicated = true
				resultSize = existingSize
				return nil
			}
			// Legacy row without embedded content digest: verify bytes after
			// releasing DB locks so storage I/O never runs inside the transaction.
			legacyVerifyKey = existingKey
			resultSize = existingSize
			return nil
		}
		if !errors.Is(qErr, sql.ErrNoRows) {
			return qErr
		}
		if err := s.checkStorageQuota(ctx, tx, userID, userPlan, billedBytes); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO sync_blobs (vault_id, blob_id, user_id, size_bytes, storage_key, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			vaultID, blobID, userID, size, attemptKey, nowStr,
		); err != nil {
			return err
		}
		inserted = true
		return nil
	})
	if err != nil {
		s.cleanupUncommittedBlob(ctx, attemptKey)
		return nil, err
	}
	if !inserted {
		s.cleanupUncommittedBlob(ctx, attemptKey)
		if legacyVerifyKey != "" {
			if err := s.verifyLegacyBlobBytes(ctx, legacyVerifyKey, data); err != nil {
				return nil, err
			}
			deduplicated = true
		}
		return &PutBlobResult{
			VaultID:      vaultID,
			BlobID:       blobID,
			SizeBytes:    resultSize,
			Deduplicated: deduplicated,
		}, nil
	}

	return &PutBlobResult{
		VaultID:      vaultID,
		BlobID:       blobID,
		SizeBytes:    resultSize,
		Deduplicated: false,
	}, nil
}

// GetBlob retrieves raw encrypted blob bytes for vaultID/blobID.
func (s *Service) GetBlob(ctx context.Context, userID, vaultID, blobID string) ([]byte, error) {
	if !isSafeID(vaultID) || !isSafeID(blobID) {
		return nil, ErrInvalidIdentifier
	}
	if err := s.assertVaultOwner(ctx, userID, vaultID); err != nil {
		return nil, err
	}
	var storageKey string
	err := s.db.QueryRow(ctx,
		`SELECT storage_key FROM sync_blobs WHERE vault_id = ? AND blob_id = ?`,
		vaultID, blobID,
	).Scan(&storageKey)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrBlobNotFound
		}
		return nil, err
	}
	data, err := s.blobs.Get(ctx, storageKey)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			return nil, ErrBlobNotFound
		}
		return nil, err
	}
	return data, nil
}

// StatBlob returns the stored byte length of a vault blob.
func (s *Service) StatBlob(ctx context.Context, userID, vaultID, blobID string) (int64, error) {
	if !isSafeID(vaultID) || !isSafeID(blobID) {
		return 0, ErrInvalidIdentifier
	}
	if err := s.assertVaultOwner(ctx, userID, vaultID); err != nil {
		return 0, err
	}
	var size int64
	err := s.db.QueryRow(ctx,
		`SELECT size_bytes FROM sync_blobs WHERE vault_id = ? AND blob_id = ?`,
		vaultID, blobID,
	).Scan(&size)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0, ErrBlobNotFound
		}
		return 0, err
	}
	return size, nil
}

// AppendCommit appends an encrypted commit using strict CAS validation against
// vault.latest_commit_id and DB-enforced unique (vault_id, server_seq).
func (s *Service) AppendCommit(ctx context.Context, userID, userPlan, defaultDeviceID, vaultID string, req AppendCommitRequest) (*CommitRecord, bool, error) {
	if !isSafeID(vaultID) {
		return nil, false, fmt.Errorf("%w: vault_id", ErrInvalidIdentifier)
	}
	commitID := strings.TrimSpace(req.CommitID)
	if !isSafeID(commitID) {
		return nil, false, fmt.Errorf("%w: commit_id", ErrInvalidIdentifier)
	}
	expectedParent := strings.TrimSpace(req.ExpectedParentCommitID)
	if expectedParent != "" && !isSafeID(expectedParent) {
		return nil, false, fmt.Errorf("%w: expected_parent_commit_id", ErrInvalidIdentifier)
	}
	ciphertext := strings.TrimSpace(req.CiphertextCommit)
	if ciphertext == "" {
		ciphertext = strings.TrimSpace(req.Ciphertext)
	}
	if ciphertext == "" {
		return nil, false, errors.New("ciphertext_commit is required")
	}
	deviceID := strings.TrimSpace(req.DeviceID)
	if deviceID == "" {
		deviceID = strings.TrimSpace(defaultDeviceID)
	}
	if !isSafeID(deviceID) {
		return nil, false, fmt.Errorf("%w: device_id", ErrInvalidIdentifier)
	}
	if len(req.BlobRefs) > maxCommitBlobRefs {
		return nil, false, fmt.Errorf("%w: blob_refs exceeds maximum of %d", ErrInvalidIdentifier, maxCommitBlobRefs)
	}
	blobRefs := make([]string, 0, len(req.BlobRefs))
	for _, rawRef := range req.BlobRefs {
		ref := strings.TrimSpace(rawRef)
		if !isSafeID(ref) {
			return nil, false, fmt.Errorf("%w: blob_ref", ErrInvalidIdentifier)
		}
		blobRefs = append(blobRefs, ref)
	}
	blobRefsBytes, err := json.Marshal(blobRefs)
	if err != nil {
		return nil, false, err
	}
	snapshotMetaStr := strings.TrimSpace(string(req.SnapshotMeta))
	if snapshotMetaStr == "null" {
		snapshotMetaStr = ""
	}
	if snapshotMetaStr != "" && !json.Valid([]byte(snapshotMetaStr)) {
		return nil, false, errors.New("snapshot_meta must be valid JSON")
	}

	now := s.now().UTC()
	nowStr := now.Format(time.RFC3339Nano)
	commitSize := int64(len(ciphertext)) + int64(len(snapshotMetaStr)) + int64(len(blobRefsBytes)) +
		int64(len(deviceID)) + int64(len(commitID)) + int64(len(expectedParent))
	// Attached snapshot metadata is also stored as a sync_snapshots row, so bill
	// both rows against the user's quota inside the serialized transaction.
	snapSize := int64(0)
	if snapshotMetaStr != "" {
		snapSize = int64(len(snapshotMetaStr)) + int64(len(commitID))
	}
	quotaBytes := commitSize + snapSize

	var (
		record     *CommitRecord
		idempotent bool
	)
	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		var (
			latestSeq      int64
			latestCommitID string
		)
		err := tx.QueryRow(ctx,
			`SELECT latest_seq, latest_commit_id
			 FROM sync_vaults
			 WHERE vault_id = ? AND user_id = ?`+tx.ForUpdateSuffix(),
			vaultID, userID,
		).Scan(&latestSeq, &latestCommitID)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrVaultNotFound
			}
			return err
		}

		// Check idempotent retry for the same commit_id.
		existing, found, err := loadCommitByIDTx(ctx, tx, vaultID, commitID)
		if err != nil {
			return err
		}
		if found {
			if existing.ParentCommitID == expectedParent && existing.CiphertextCommit == ciphertext {
				record = existing
				idempotent = true
				return nil
			}
			missing, err := loadMissingCommitsTx(ctx, tx, vaultID, expectedParent)
			if err != nil {
				return err
			}
			return &CommitConflictError{
				HeadCommitID:  latestCommitID,
				HeadServerSeq: latestSeq,
				Commits:       missing,
			}
		}

		// CAS parent check: expected_parent_commit_id must match current vault head.
		if latestCommitID != expectedParent {
			missing, err := loadMissingCommitsTx(ctx, tx, vaultID, expectedParent)
			if err != nil {
				return err
			}
			return &CommitConflictError{
				HeadCommitID:  latestCommitID,
				HeadServerSeq: latestSeq,
				Commits:       missing,
			}
		}

		if err := s.checkStorageQuota(ctx, tx, userID, userPlan, quotaBytes); err != nil {
			return err
		}

		nextSeq := latestSeq + 1
		if _, err := tx.Exec(ctx,
			`INSERT INTO sync_commits (
				vault_id, server_seq, commit_id, parent_commit_id, device_id,
				ciphertext_b64, blob_refs_json, snapshot_meta_json, size_bytes, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			vaultID, nextSeq, commitID, expectedParent, deviceID,
			ciphertext, string(blobRefsBytes), snapshotMetaStr, commitSize, nowStr,
		); err != nil {
			if storage.IsUniqueViolation(err) {
				missing, listErr := loadMissingCommitsTx(ctx, tx, vaultID, expectedParent)
				if listErr != nil {
					return listErr
				}
				return &CommitConflictError{
					HeadCommitID:  latestCommitID,
					HeadServerSeq: latestSeq,
					Commits:       missing,
				}
			}
			return err
		}

		if _, err := tx.Exec(ctx,
			`UPDATE sync_vaults
			 SET latest_seq = ?, latest_commit_id = ?, updated_at = ?
			 WHERE vault_id = ?`,
			nextSeq, commitID, nowStr, vaultID,
		); err != nil {
			return err
		}

		// Record snapshot timeline metadata if attached to the commit.
		if snapshotMetaStr != "" {
			snapID, err := randomHexID("snp_")
			if err != nil {
				return err
			}
			var expiresVal any
			if exp := s.snapshotExpiry(userPlan, now); exp != nil {
				expiresVal = exp.Format(time.RFC3339Nano)
			}
			if _, err := tx.Exec(ctx,
				`INSERT INTO sync_snapshots (
					snapshot_id, vault_id, user_id, server_seq, commit_id,
					manifest_ciphertext_b64, size_bytes, created_at, expires_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				snapID, vaultID, userID, nextSeq, commitID,
				snapshotMetaStr, snapSize, nowStr, expiresVal,
			); err != nil {
				return err
			}
		}

		rec := &CommitRecord{
			VaultID:          vaultID,
			ServerSeq:        nextSeq,
			CommitID:         commitID,
			ParentCommitID:   expectedParent,
			DeviceID:         deviceID,
			CiphertextCommit: ciphertext,
			BlobRefs:         blobRefs,
			SizeBytes:        commitSize,
			CreatedAt:        nowStr,
		}
		if snapshotMetaStr != "" {
			rec.SnapshotMeta = json.RawMessage(snapshotMetaStr)
		}
		record = rec
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	return record, idempotent, nil
}

// ListCommits returns commits strictly after afterSeq in ascending server_seq order.
func (s *Service) ListCommits(ctx context.Context, userID, vaultID string, afterSeq int64, limit int) (*ListCommitsResponse, error) {
	if !isSafeID(vaultID) {
		return nil, ErrInvalidIdentifier
	}
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	var (
		ownerID        string
		latestSeq      int64
		latestCommitID string
	)
	err := s.db.QueryRow(ctx,
		`SELECT user_id, latest_seq, latest_commit_id FROM sync_vaults WHERE vault_id = ?`,
		vaultID,
	).Scan(&ownerID, &latestSeq, &latestCommitID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrVaultNotFound
		}
		return nil, err
	}
	if ownerID != userID {
		return nil, ErrVaultNotFound
	}

	rows, err := s.db.Query(ctx,
		`SELECT vault_id, server_seq, commit_id, parent_commit_id, device_id,
		        ciphertext_b64, blob_refs_json, snapshot_meta_json, size_bytes, created_at
		 FROM sync_commits
		 WHERE vault_id = ? AND server_seq > ?
		 ORDER BY server_seq ASC
		 LIMIT ?`,
		vaultID, afterSeq, limit+1,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	commits, err := scanCommitRows(rows)
	if err != nil {
		return nil, err
	}
	hasMore := false
	if len(commits) > limit {
		hasMore = true
		commits = commits[:limit]
	}
	return &ListCommitsResponse{
		VaultID:       vaultID,
		HeadServerSeq: latestSeq,
		HeadCommitID:  latestCommitID,
		Commits:       commits,
		HasMore:       hasMore,
	}, nil
}

// CreateSnapshot appends an encrypted snapshot manifest to the vault timeline.
func (s *Service) CreateSnapshot(ctx context.Context, userID, userPlan, vaultID string, req CreateSnapshotRequest) (*SnapshotRecord, error) {
	if !isSafeID(vaultID) {
		return nil, fmt.Errorf("%w: vault_id", ErrInvalidIdentifier)
	}
	commitID := strings.TrimSpace(req.CommitID)
	if !isSafeID(commitID) {
		return nil, fmt.Errorf("%w: commit_id", ErrInvalidIdentifier)
	}
	if req.ServerSeq < 0 {
		return nil, errors.New("server_seq must be non-negative")
	}
	manifestCiphertext := strings.TrimSpace(req.ManifestCiphertext)
	if manifestCiphertext == "" {
		return nil, errors.New("manifest_ciphertext is required")
	}
	size := int64(len(manifestCiphertext)) + int64(len(commitID))
	snapID, err := randomHexID("snp_")
	if err != nil {
		return nil, err
	}
	now := s.now().UTC()
	nowStr := now.Format(time.RFC3339Nano)
	var expiresVal any
	var expiresStr string
	if exp := s.snapshotExpiry(userPlan, now); exp != nil {
		expiresStr = exp.Format(time.RFC3339Nano)
		expiresVal = expiresStr
	}

	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		if err := assertVaultOwnerTx(ctx, tx, userID, vaultID); err != nil {
			return err
		}
		if err := s.checkStorageQuota(ctx, tx, userID, userPlan, size); err != nil {
			return err
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO sync_snapshots (
				snapshot_id, vault_id, user_id, server_seq, commit_id,
				manifest_ciphertext_b64, size_bytes, created_at, expires_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			snapID, vaultID, userID, req.ServerSeq, commitID,
			manifestCiphertext, size, nowStr, expiresVal,
		)
		return err
	})
	if err != nil {
		return nil, err
	}

	return &SnapshotRecord{
		SnapshotID:         snapID,
		VaultID:            vaultID,
		ServerSeq:          req.ServerSeq,
		CommitID:           commitID,
		ManifestCiphertext: manifestCiphertext,
		SizeBytes:          size,
		CreatedAt:          nowStr,
		ExpiresAt:          expiresStr,
	}, nil
}

// RFC3339 offsets and fractional seconds do not sort chronologically as text.
// Keep unparseable rows for recovery but never serve them as active snapshots.
func snapshotExpired(value string, now time.Time) (bool, error) {
	expiry, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return false, err
	}
	return !expiry.UTC().After(now), nil
}

// ListSnapshots returns non-expired time-machine snapshots ordered newest first.
func (s *Service) ListSnapshots(ctx context.Context, userID, vaultID string) ([]SnapshotRecord, error) {
	if err := s.assertVaultOwner(ctx, userID, vaultID); err != nil {
		return nil, err
	}
	now := s.now().UTC()
	rows, err := s.db.Query(ctx,
		`SELECT s.snapshot_id, s.vault_id, s.server_seq, s.commit_id,
		        s.manifest_ciphertext_b64, s.size_bytes, s.created_at, s.expires_at,
		        c.parent_commit_id, c.device_id, c.ciphertext_b64, c.snapshot_meta_json
		 FROM sync_snapshots s
		 LEFT JOIN sync_commits c ON c.vault_id = s.vault_id AND c.commit_id = s.commit_id
		 WHERE s.vault_id = ?
		 ORDER BY s.server_seq DESC, s.created_at DESC`,
		vaultID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []SnapshotRecord{}
	for rows.Next() {
		var (
			rec          SnapshotRecord
			expires      sql.NullString
			parentID     sql.NullString
			deviceID     sql.NullString
			ciphertext   sql.NullString
			snapshotMeta sql.NullString
		)
		if err := rows.Scan(
			&rec.SnapshotID, &rec.VaultID, &rec.ServerSeq, &rec.CommitID,
			&rec.ManifestCiphertext, &rec.SizeBytes, &rec.CreatedAt, &expires,
			&parentID, &deviceID, &ciphertext, &snapshotMeta,
		); err != nil {
			return nil, err
		}
		if expires.Valid {
			if expired, err := snapshotExpired(expires.String, now); err != nil || expired {
				continue
			}
			rec.ExpiresAt = expires.String
		}
		if parentID.Valid {
			rec.ParentCommitID = parentID.String
		}
		if deviceID.Valid {
			rec.DeviceID = deviceID.String
		}
		if ciphertext.Valid {
			rec.CiphertextCommit = ciphertext.String
		}
		if snapshotMeta.Valid && strings.TrimSpace(snapshotMeta.String) != "" && json.Valid([]byte(snapshotMeta.String)) {
			rec.SnapshotMeta = json.RawMessage(snapshotMeta.String)
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// GetSnapshot returns a single non-expired encrypted snapshot manifest by ID.
func (s *Service) GetSnapshot(ctx context.Context, userID, vaultID, snapshotID string) (*SnapshotRecord, error) {
	if !isSafeID(snapshotID) {
		return nil, fmt.Errorf("%w: snapshot_id", ErrInvalidIdentifier)
	}
	if err := s.assertVaultOwner(ctx, userID, vaultID); err != nil {
		return nil, err
	}
	now := s.now().UTC()
	var (
		rec          SnapshotRecord
		expires      sql.NullString
		parentID     sql.NullString
		deviceID     sql.NullString
		ciphertext   sql.NullString
		snapshotMeta sql.NullString
	)
	err := s.db.QueryRow(ctx,
		`SELECT s.snapshot_id, s.vault_id, s.server_seq, s.commit_id,
		        s.manifest_ciphertext_b64, s.size_bytes, s.created_at, s.expires_at,
		        c.parent_commit_id, c.device_id, c.ciphertext_b64, c.snapshot_meta_json
		 FROM sync_snapshots s
		 LEFT JOIN sync_commits c ON c.vault_id = s.vault_id AND c.commit_id = s.commit_id
		 WHERE s.vault_id = ? AND s.snapshot_id = ?`,
		vaultID, snapshotID,
	).Scan(
		&rec.SnapshotID, &rec.VaultID, &rec.ServerSeq, &rec.CommitID,
		&rec.ManifestCiphertext, &rec.SizeBytes, &rec.CreatedAt, &expires,
		&parentID, &deviceID, &ciphertext, &snapshotMeta,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrSnapshotNotFound
		}
		return nil, err
	}
	if expires.Valid {
		if expired, err := snapshotExpired(expires.String, now); err != nil || expired {
			return nil, ErrSnapshotNotFound
		}
		rec.ExpiresAt = expires.String
	}
	if parentID.Valid {
		rec.ParentCommitID = parentID.String
	}
	if deviceID.Valid {
		rec.DeviceID = deviceID.String
	}
	if ciphertext.Valid {
		rec.CiphertextCommit = ciphertext.String
	}
	if snapshotMeta.Valid && strings.TrimSpace(snapshotMeta.String) != "" && json.Valid([]byte(snapshotMeta.String)) {
		rec.SnapshotMeta = json.RawMessage(snapshotMeta.String)
	}
	return &rec, nil
}

// PruneExpiredSnapshots deletes snapshots whose retention window has passed.
// If vaultID is empty, prunes across all vaults.
func (s *Service) PruneExpiredSnapshots(ctx context.Context, vaultID string) (int64, error) {
	now := s.now().UTC()
	query := `SELECT snapshot_id, expires_at FROM sync_snapshots WHERE expires_at IS NOT NULL`
	var args []any
	if vaultID != "" {
		query += " AND vault_id = ?"
		args = append(args, vaultID)
	}
	var pruned int64
	err := s.db.WithTx(ctx, func(tx *storage.Tx) error {
		rows, err := tx.Query(ctx, query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		type candidate struct{ id, expiry string }
		var obsolete []candidate
		for rows.Next() {
			var row candidate
			if err := rows.Scan(&row.id, &row.expiry); err != nil {
				return err
			}
			if expired, err := snapshotExpired(row.expiry, now); err == nil && expired {
				obsolete = append(obsolete, row)
			}
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for _, row := range obsolete {
			res, err := tx.Exec(ctx, `DELETE FROM sync_snapshots WHERE snapshot_id = ? AND expires_at = ?`, row.id, row.expiry)
			if err != nil {
				return err
			}
			n, err := res.RowsAffected()
			if err != nil {
				return err
			}
			pruned += n
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return pruned, nil
}

// RegisterRoutes attaches all /v1/sync/vaults/* endpoints to mux.
func (s *Service) RegisterRoutes(mux *http.ServeMux, authSvc *auth.Service) {
	mux.HandleFunc("GET /v1/sync/vaults", authSvc.RequireAuth(s.handleListVaults))
	mux.HandleFunc("PUT /v1/sync/vaults/{vault_id}/header", authSvc.RequireAuth(s.handlePutHeader))
	mux.HandleFunc("GET /v1/sync/vaults/{vault_id}/header", authSvc.RequireAuth(s.handleGetHeader))
	mux.HandleFunc("POST /v1/sync/vaults/{vault_id}/blobs/missing", authSvc.RequireAuth(s.handleMissingBlobs))
	mux.HandleFunc("PUT /v1/sync/vaults/{vault_id}/blobs/{blob_id}", authSvc.RequireAuth(s.handlePutBlob))
	mux.HandleFunc("GET /v1/sync/vaults/{vault_id}/blobs/{blob_id}", authSvc.RequireAuth(s.handleGetBlob))
	mux.HandleFunc("HEAD /v1/sync/vaults/{vault_id}/blobs/{blob_id}", authSvc.RequireAuth(s.handleHeadBlob))
	mux.HandleFunc("POST /v1/sync/vaults/{vault_id}/commits", authSvc.RequireAuth(s.handleAppendCommit))
	mux.HandleFunc("GET /v1/sync/vaults/{vault_id}/commits", authSvc.RequireAuth(s.handleListCommits))
	mux.HandleFunc("GET /v1/sync/vaults/{vault_id}/snapshots", authSvc.RequireAuth(s.handleListSnapshots))
	mux.HandleFunc("POST /v1/sync/vaults/{vault_id}/snapshots", authSvc.RequireAuth(s.handleCreateSnapshot))
	mux.HandleFunc("GET /v1/sync/vaults/{vault_id}/snapshots/{snapshot_id}", authSvc.RequireAuth(s.handleGetSnapshot))
	mux.HandleFunc("POST /v1/sync/vaults/{vault_id}/snapshots/prune", authSvc.RequireAuth(s.handlePruneSnapshots))
}

func (s *Service) handleListVaults(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	vaults, err := s.ListVaults(r.Context(), p.UserID)
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"vaults": vaults})
}

func (s *Service) handlePutHeader(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req VaultHeaderRequest
	if err := httpx.DecodeJSON(r, maxVaultHeaderJSONBytes, &req); err != nil {
		if errors.Is(err, httpx.ErrBodyTooLarge) {
			httpx.WriteError(w, http.StatusRequestEntityTooLarge, "VAULT_HEADER_TOO_LARGE", ErrVaultHeaderTooLarge.Error())
			return
		}
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	hdr, err := s.PutHeader(r.Context(), p.UserID, p.Plan, r.PathValue("vault_id"), req)
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, hdr)
}

func (s *Service) handleGetHeader(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	hdr, err := s.GetHeader(r.Context(), p.UserID, r.PathValue("vault_id"))
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, hdr)
}

func (s *Service) handleMissingBlobs(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req MissingBlobsRequest
	if err := httpx.DecodeJSON(r, 512*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	res, err := s.MissingBlobs(r.Context(), p.UserID, r.PathValue("vault_id"), req.BlobIDs)
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (s *Service) handlePutBlob(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	limited := io.LimitReader(r.Body, s.cfg.MaxBlobBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", "failed to read blob payload")
		return
	}
	if int64(len(data)) > s.cfg.MaxBlobBytes {
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "BLOB_TOO_LARGE", "blob exceeds maximum object size")
		return
	}
	res, err := s.PutBlob(r.Context(), p.UserID, p.Plan, r.PathValue("vault_id"), r.PathValue("blob_id"), data)
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	status := http.StatusCreated
	if res.Deduplicated {
		status = http.StatusOK
	}
	httpx.WriteJSON(w, status, res)
}

func (s *Service) handleGetBlob(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	data, err := s.GetBlob(r.Context(), p.UserID, r.PathValue("vault_id"), r.PathValue("blob_id"))
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, immutable")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data) //nolint:gosec // encrypted application/octet-stream blob served with nosniff
}

func (s *Service) handleHeadBlob(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.PrincipalFromContext(r.Context())
	if !ok {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	size, err := s.StatBlob(r.Context(), p.UserID, r.PathValue("vault_id"), r.PathValue("blob_id"))
	if err != nil {
		if errors.Is(err, ErrBlobNotFound) || errors.Is(err, ErrVaultNotFound) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.WriteHeader(http.StatusOK)
}

func (s *Service) handleAppendCommit(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req AppendCommitRequest
	if err := httpx.DecodeJSON(r, 8*1024*1024, &req); err != nil {
		if errors.Is(err, httpx.ErrBodyTooLarge) {
			httpx.WriteError(w, http.StatusRequestEntityTooLarge, "COMMIT_TOO_LARGE", err.Error())
			return
		}
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	rec, idempotent, err := s.AppendCommit(r.Context(), p.UserID, p.Plan, p.DeviceID, r.PathValue("vault_id"), req)
	if err != nil {
		var conflict *CommitConflictError
		if errors.As(err, &conflict) {
			httpx.WriteJSON(w, http.StatusConflict, map[string]any{
				"code": "COMMIT_CONFLICT",
				"error": httpx.ErrorBody{
					Code:    "COMMIT_CONFLICT",
					Message: conflict.Error(),
				},
				"head_commit_id":  conflict.HeadCommitID,
				"head_server_seq": conflict.HeadServerSeq,
				"commits":         conflict.Commits,
			})
			return
		}
		s.writeSyncError(w, err)
		return
	}
	status := http.StatusCreated
	if idempotent {
		status = http.StatusOK
	}
	httpx.WriteJSON(w, status, rec)
}

func (s *Service) handleListCommits(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var afterSeq int64
	if raw := strings.TrimSpace(r.URL.Query().Get("after_seq")); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || v < 0 {
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_AFTER_SEQ", "after_seq must be a non-negative integer")
			return
		}
		afterSeq = v
	}
	limit := 200
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v <= 0 {
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_LIMIT", "limit must be positive")
			return
		}
		limit = v
	}
	res, err := s.ListCommits(r.Context(), p.UserID, r.PathValue("vault_id"), afterSeq, limit)
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (s *Service) handleListSnapshots(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	snaps, err := s.ListSnapshots(r.Context(), p.UserID, r.PathValue("vault_id"))
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"snapshots": snaps})
}

func (s *Service) handleCreateSnapshot(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req CreateSnapshotRequest
	if err := httpx.DecodeJSON(r, 4*1024*1024, &req); err != nil {
		if errors.Is(err, httpx.ErrBodyTooLarge) {
			httpx.WriteError(w, http.StatusRequestEntityTooLarge, "SNAPSHOT_TOO_LARGE", err.Error())
			return
		}
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	rec, err := s.CreateSnapshot(r.Context(), p.UserID, p.Plan, r.PathValue("vault_id"), req)
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, rec)
}

func (s *Service) handleGetSnapshot(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	rec, err := s.GetSnapshot(r.Context(), p.UserID, r.PathValue("vault_id"), r.PathValue("snapshot_id"))
	if err != nil {
		s.writeSyncError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, rec)
}

func (s *Service) handlePruneSnapshots(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	vaultID := r.PathValue("vault_id")
	if err := s.assertVaultOwner(r.Context(), p.UserID, vaultID); err != nil {
		s.writeSyncError(w, err)
		return
	}
	pruned, err := s.PruneExpiredSnapshots(r.Context(), vaultID)
	if err != nil {
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "prune failed")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"pruned": pruned})
}

func (s *Service) writeSyncError(w http.ResponseWriter, err error) {
	var quotaErr *QuotaExceededError
	if errors.As(err, &quotaErr) {
		httpx.WriteJSON(w, http.StatusPaymentRequired, map[string]any{
			"code": "STORAGE_QUOTA_EXCEEDED",
			"error": httpx.ErrorBody{
				Code:    "STORAGE_QUOTA_EXCEEDED",
				Message: quotaErr.Error(),
			},
			"used_bytes":      quotaErr.UsedBytes,
			"quota_bytes":     quotaErr.QuotaBytes,
			"requested_bytes": quotaErr.RequestedBytes,
		})
		return
	}
	switch {
	case errors.Is(err, ErrVaultNotFound):
		httpx.WriteError(w, http.StatusNotFound, "VAULT_NOT_FOUND", err.Error())
	case errors.Is(err, ErrVaultForbidden):
		httpx.WriteError(w, http.StatusForbidden, "VAULT_FORBIDDEN", err.Error())
	case errors.Is(err, ErrVaultHeaderTooLarge):
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "VAULT_HEADER_TOO_LARGE", err.Error())
	case errors.Is(err, ErrVaultLimitReached):
		httpx.WriteError(w, http.StatusTooManyRequests, "VAULT_LIMIT_REACHED", err.Error())
	case errors.Is(err, ErrBlobNotFound):
		httpx.WriteError(w, http.StatusNotFound, "BLOB_NOT_FOUND", err.Error())
	case errors.Is(err, ErrBlobConflict):
		httpx.WriteError(w, http.StatusConflict, "BLOB_CONFLICT", err.Error())
	case errors.Is(err, ErrSnapshotNotFound):
		httpx.WriteError(w, http.StatusNotFound, "SNAPSHOT_NOT_FOUND", err.Error())
	case errors.Is(err, ErrBlobTooLarge):
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "BLOB_TOO_LARGE", err.Error())
	case errors.Is(err, ErrEmptyBlob):
		httpx.WriteError(w, http.StatusBadRequest, "EMPTY_BLOB", err.Error())
	case errors.Is(err, ErrInvalidIdentifier):
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_IDENTIFIER", err.Error())
	default:
		httpx.WriteError(w, http.StatusBadRequest, "SYNC_ERROR", err.Error())
	}
}

func (s *Service) assertVaultOwner(ctx context.Context, userID, vaultID string) error {
	if !isSafeID(vaultID) {
		return fmt.Errorf("%w: vault_id", ErrInvalidIdentifier)
	}
	var ownerID string
	err := s.db.QueryRow(ctx, `SELECT user_id FROM sync_vaults WHERE vault_id = ?`, vaultID).Scan(&ownerID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrVaultNotFound
		}
		return err
	}
	if ownerID != userID {
		return ErrVaultNotFound
	}
	return nil
}

func assertVaultOwnerTx(ctx context.Context, tx *storage.Tx, userID, vaultID string) error {
	if !isSafeID(vaultID) {
		return fmt.Errorf("%w: vault_id", ErrInvalidIdentifier)
	}
	var ownerID string
	err := tx.QueryRow(ctx, `SELECT user_id FROM sync_vaults WHERE vault_id = ?`, vaultID).Scan(&ownerID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrVaultNotFound
		}
		return err
	}
	if ownerID != userID {
		return ErrVaultNotFound
	}
	return nil
}

// lockUserForQuotaTx serializes per-user sync storage quota checks and inserts
// across concurrent writers (PutHeader, PutBlob, AppendCommit, CreateSnapshot).
// Callers always acquire users before sync_vaults and child sync_* rows to
// prevent deadlocks on PostgreSQL while keeping SQLite single-writer
// transactions clean.
func lockUserForQuotaTx(ctx context.Context, tx *storage.Tx, userID string) error {
	var lockedID string
	err := tx.QueryRow(ctx,
		`SELECT id FROM users WHERE id = ?`+tx.ForUpdateSuffix(),
		userID,
	).Scan(&lockedID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrVaultNotFound
		}
		return err
	}
	return nil
}

func vaultHeaderByteSize(kdfJSON, wrappedPass, wrappedRec, keyCheck string) int64 {
	return int64(len(kdfJSON)) + int64(len(wrappedPass)) + int64(len(wrappedRec)) + int64(len(keyCheck))
}

func vaultHeaderBytesQuery(driver storage.Driver) string {
	if driver == storage.DriverPostgres {
		return `SELECT COALESCE(SUM(
			OCTET_LENGTH(kdf_params_json) +
			OCTET_LENGTH(wrapped_vmk_passphrase) +
			OCTET_LENGTH(wrapped_vmk_recovery) +
			OCTET_LENGTH(key_check)
		), 0) FROM sync_vaults WHERE user_id = ?`
	}
	return `SELECT COALESCE(SUM(
		LENGTH(CAST(kdf_params_json AS BLOB)) +
		LENGTH(CAST(wrapped_vmk_passphrase AS BLOB)) +
		LENGTH(CAST(wrapped_vmk_recovery AS BLOB)) +
		LENGTH(CAST(key_check AS BLOB))
	), 0) FROM sync_vaults WHERE user_id = ?`
}

func blobQuotaBytes(sizeBytes int64, vaultID, blobID, storageKey string) (int64, bool) {
	return sumNonNegativeInt64(
		sizeBytes,
		int64(len(vaultID)),
		int64(len(blobID)),
		int64(len(storageKey)),
	)
}

func blobBytesQuery(driver storage.Driver) string {
	if driver == storage.DriverPostgres {
		return `SELECT COALESCE(SUM(
			size_bytes +
			OCTET_LENGTH(vault_id) +
			OCTET_LENGTH(blob_id) +
			OCTET_LENGTH(storage_key)
		), 0) FROM sync_blobs WHERE user_id = ?`
	}
	return `SELECT COALESCE(SUM(
		size_bytes +
		LENGTH(CAST(vault_id AS BLOB)) +
		LENGTH(CAST(blob_id AS BLOB)) +
		LENGTH(CAST(storage_key AS BLOB))
	), 0) FROM sync_blobs WHERE user_id = ?`
}

func sumNonNegativeInt64(values ...int64) (int64, bool) {
	var total int64
	for _, v := range values {
		if v < 0 || v > math.MaxInt64-total {
			return math.MaxInt64, true
		}
		total += v
	}
	return total, false
}

func (s *Service) checkStorageQuota(ctx context.Context, tx *storage.Tx, userID, userPlan string, additionalBytes int64) error {
	quota := s.cfg.QuotaFor(userPlan)
	if quota.StorageQuotaBytes < 0 {
		return nil
	}
	if additionalBytes < 0 {
		return errors.New("invalid storage size")
	}
	driver := s.db.Driver()
	if tx != nil {
		driver = tx.Driver()
	}
	var vaultBytes, blobBytes, commitBytes, snapBytes int64
	queryRow := func(q string, args ...any) *sql.Row {
		if tx != nil {
			return tx.QueryRow(ctx, q, args...)
		}
		return s.db.QueryRow(ctx, q, args...)
	}
	if err := queryRow(vaultHeaderBytesQuery(driver), userID).Scan(&vaultBytes); err != nil {
		return err
	}
	if err := queryRow(blobBytesQuery(driver), userID).Scan(&blobBytes); err != nil {
		return err
	}
	if err := queryRow(
		`SELECT COALESCE(SUM(c.size_bytes), 0)
		 FROM sync_commits c
		 JOIN sync_vaults v ON v.vault_id = c.vault_id
		 WHERE v.user_id = ?`, userID,
	).Scan(&commitBytes); err != nil {
		return err
	}
	if err := queryRow(`SELECT COALESCE(SUM(size_bytes), 0) FROM sync_snapshots WHERE user_id = ?`, userID).Scan(&snapBytes); err != nil {
		return err
	}
	used, overflow := sumNonNegativeInt64(vaultBytes, blobBytes, commitBytes, snapBytes)
	if overflow || used > quota.StorageQuotaBytes || additionalBytes > quota.StorageQuotaBytes-used {
		return &QuotaExceededError{
			UsedBytes:      used,
			QuotaBytes:     quota.StorageQuotaBytes,
			RequestedBytes: additionalBytes,
		}
	}
	return nil
}

const blobCleanupTimeout = 10 * time.Second

func (s *Service) cleanupUncommittedBlob(ctx context.Context, attemptKey string) {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), blobCleanupTimeout)
	defer cancel()
	_ = s.blobs.Delete(cleanupCtx, attemptKey)
}

func (s *Service) checkExistingBlob(ctx context.Context, userID, vaultID, blobID string, size int64, dataHash string, data []byte) (*PutBlobResult, bool, error) {
	var (
		existingSize int64
		existingKey  string
	)
	err := s.db.QueryRow(ctx,
		`SELECT size_bytes, storage_key FROM sync_blobs WHERE vault_id = ? AND blob_id = ?`,
		vaultID, blobID,
	).Scan(&existingSize, &existingKey)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if existingSize != size {
		return nil, true, ErrBlobConflict
	}
	if existingHash, ok := parseBlobContentHash(existingKey, userID, vaultID, blobID); ok {
		if subtle.ConstantTimeCompare([]byte(existingHash), []byte(dataHash)) != 1 {
			return nil, true, ErrBlobConflict
		}
		return &PutBlobResult{
			VaultID:      vaultID,
			BlobID:       blobID,
			SizeBytes:    existingSize,
			Deduplicated: true,
		}, true, nil
	}
	if err := s.verifyLegacyBlobBytes(ctx, existingKey, data); err != nil {
		return nil, true, err
	}
	return &PutBlobResult{
		VaultID:      vaultID,
		BlobID:       blobID,
		SizeBytes:    existingSize,
		Deduplicated: true,
	}, true, nil
}

func (s *Service) verifyLegacyBlobBytes(ctx context.Context, storageKey string, data []byte) error {
	existingBytes, err := s.blobs.Get(ctx, storageKey)
	if err != nil {
		return fmt.Errorf("verify existing blob content: %w", err)
	}
	if len(existingBytes) != len(data) {
		return ErrBlobConflict
	}
	existingSum := sha256.Sum256(existingBytes)
	incomingSum := sha256.Sum256(data)
	if subtle.ConstantTimeCompare(existingSum[:], incomingSum[:]) != 1 {
		return ErrBlobConflict
	}
	return nil
}

func (s *Service) snapshotExpiry(userPlan string, now time.Time) *time.Time {
	quota := s.cfg.QuotaFor(userPlan)
	if quota.HistoryDays < 0 {
		return nil
	}
	days := quota.HistoryDays
	if days == 0 {
		days = 7
	}
	t := now.UTC().Add(time.Duration(days) * 24 * time.Hour)
	return &t
}

func loadCommitByIDTx(ctx context.Context, tx *storage.Tx, vaultID, commitID string) (*CommitRecord, bool, error) {
	var (
		rec             CommitRecord
		blobRefsJSON    string
		snapshotMetaStr string
	)
	err := tx.QueryRow(ctx,
		`SELECT vault_id, server_seq, commit_id, parent_commit_id, device_id,
		        ciphertext_b64, blob_refs_json, snapshot_meta_json, size_bytes, created_at
		 FROM sync_commits
		 WHERE vault_id = ? AND commit_id = ?`,
		vaultID, commitID,
	).Scan(
		&rec.VaultID, &rec.ServerSeq, &rec.CommitID, &rec.ParentCommitID, &rec.DeviceID,
		&rec.CiphertextCommit, &blobRefsJSON, &snapshotMetaStr, &rec.SizeBytes, &rec.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, nil
		}
		return nil, false, err
	}
	_ = json.Unmarshal([]byte(blobRefsJSON), &rec.BlobRefs)
	if rec.BlobRefs == nil {
		rec.BlobRefs = []string{}
	}
	if snapshotMetaStr != "" {
		rec.SnapshotMeta = json.RawMessage(snapshotMetaStr)
	}
	return &rec, true, nil
}

func loadMissingCommitsTx(ctx context.Context, tx *storage.Tx, vaultID, expectedParentCommitID string) ([]CommitRecord, error) {
	var afterSeq int64
	if strings.TrimSpace(expectedParentCommitID) != "" {
		var parentSeq int64
		err := tx.QueryRow(ctx,
			`SELECT server_seq FROM sync_commits WHERE vault_id = ? AND commit_id = ?`,
			vaultID, expectedParentCommitID,
		).Scan(&parentSeq)
		if err == nil {
			afterSeq = parentSeq
		}
	}
	rows, err := tx.Query(ctx,
		`SELECT vault_id, server_seq, commit_id, parent_commit_id, device_id,
		        ciphertext_b64, blob_refs_json, snapshot_meta_json, size_bytes, created_at
		 FROM sync_commits
		 WHERE vault_id = ? AND server_seq > ?
		 ORDER BY server_seq ASC`,
		vaultID, afterSeq,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanCommitRows(rows)
}

func scanCommitRows(rows *sql.Rows) ([]CommitRecord, error) {
	commits := []CommitRecord{}
	for rows.Next() {
		var (
			rec             CommitRecord
			blobRefsJSON    string
			snapshotMetaStr string
		)
		if err := rows.Scan(
			&rec.VaultID, &rec.ServerSeq, &rec.CommitID, &rec.ParentCommitID, &rec.DeviceID,
			&rec.CiphertextCommit, &blobRefsJSON, &snapshotMetaStr, &rec.SizeBytes, &rec.CreatedAt,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(blobRefsJSON), &rec.BlobRefs)
		if rec.BlobRefs == nil {
			rec.BlobRefs = []string{}
		}
		if snapshotMetaStr != "" {
			rec.SnapshotMeta = json.RawMessage(snapshotMetaStr)
		}
		commits = append(commits, rec)
	}
	return commits, rows.Err()
}

func userStorageScope(userID string) string {
	sum := sha256.Sum256([]byte(userID))
	return hex.EncodeToString(sum[:16])
}

func blobStoragePrefix(blobID string) string {
	if len(blobID) > 2 {
		return blobID[:2]
	}
	return blobID
}

func blobAttemptPrefix(userID, vaultID, blobID string) string {
	return "sync-blobs/" + userStorageScope(userID) + "/" + vaultID + "/" + blobStoragePrefix(blobID) + "/" + blobID + "."
}

func blobAttemptStorageKey(userID, vaultID, blobID, dataHash string) (string, error) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return blobAttemptPrefix(userID, vaultID, blobID) + dataHash + "." + hex.EncodeToString(nonce), nil
}

func parseBlobContentHash(storageKey, userID, vaultID, blobID string) (string, bool) {
	prefix := blobAttemptPrefix(userID, vaultID, blobID)
	if !strings.HasPrefix(storageKey, prefix) {
		return "", false
	}
	rest := strings.TrimPrefix(storageKey, prefix)
	// Format: <64 lowercase hex sha256>.<32 lowercase hex attempt nonce>
	if len(rest) != 64+1+32 || rest[64] != '.' {
		return "", false
	}
	hashHex := rest[:64]
	nonceHex := rest[65:]
	if !isLowerHex(hashHex) || !isLowerHex(nonceHex) {
		return "", false
	}
	return hashHex, true
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') {
			continue
		}
		return false
	}
	return len(s) > 0
}

func isSafeID(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			continue
		}
		return false
	}
	return true
}

func randomHexID(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}
