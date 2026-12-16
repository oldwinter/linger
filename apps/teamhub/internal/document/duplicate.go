package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

type DuplicateDocumentInput struct {
	AccountID, DocumentID string
	TargetFolderID        *string
}

type DuplicateDocumentResult struct {
	Document Document
}

// Duplicate copies a Document into the caller's tree; each call makes a new copy.
// Source metadata is read in a short read-only snapshot, object copies and
// Runtime import run outside any database transaction, and the new rows are
// written in a short serializable commit transaction.
func (s *Service) Duplicate(ctx context.Context, input DuplicateDocumentInput) (DuplicateDocumentResult, error) {
	if input.AccountID == "" || input.DocumentID == "" || invalidDocumentText(input.AccountID) || invalidDocumentText(input.DocumentID) ||
		(input.TargetFolderID != nil && invalidDocumentText(*input.TargetFolderID)) {
		return DuplicateDocumentResult{}, ErrInvalidInput
	}
	snapshot, err := s.loadDuplicateSnapshot(ctx, input)
	if err != nil {
		return DuplicateDocumentResult{}, err
	}
	resultID := idgen.New("document")
	provenanceID := stableCreateID("document_duplicate_", resultID, input.DocumentID)

	committed := false
	createdObjectKeys := []string{}
	defer func() {
		if !committed && s.objects != nil {
			for _, key := range createdObjectKeys {
				_ = artifactstore.DeleteDetached(ctx, s.objects, key)
			}
		}
	}()

	var prepared preparedNativeDuplicate
	if snapshot.source.Format == "blocknote" {
		var keys []string
		prepared, keys, err = s.prepareNativeDuplicate(ctx, snapshot, resultID, provenanceID)
		createdObjectKeys = append(createdObjectKeys, keys...)
		if err != nil {
			return DuplicateDocumentResult{}, err
		}
	}

	var value Document
	if err := retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		var commitErr error
		value, commitErr = s.commitDuplicate(ctx, input, snapshot, resultID, provenanceID, prepared)
		return commitErr
	}); err != nil {
		return DuplicateDocumentResult{}, err
	}
	committed = true
	return DuplicateDocumentResult{Document: value}, nil
}

type duplicateAssetManifestEntry struct {
	AssetID   string `json:"asset_id"`
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"size_bytes"`
}

type duplicateSourceAsset struct {
	assetID        string
	filename       string
	mediaType      string
	sha256         string
	sizeBytes      int64
	sourceObjectID string
	expectedDigest [sha256.Size]byte
}

type duplicateSnapshot struct {
	source               Document
	sourceRevisionID     string
	stateVector          []byte
	fullStateFingerprint string
	stateBytes           []byte
	stateBytesSHA256     string
	assetManifest        []byte
	threadManifest       []string
	assets               []duplicateAssetManifestEntry
	sourceAssets         []duplicateSourceAsset
}

type preparedDuplicateAsset struct {
	targetAssetID  string
	filename       string
	mediaType      string
	sha256         string
	sizeBytes      int64
	targetObjectID string
}

type preparedNativeDuplicate struct {
	sourceRevisionID     string
	stateVector          []byte
	fullStateFingerprint string
	stateBytes           []byte
	stateBytesSHA256     string
	assetManifest        []byte
	assetIDs             []string
	threadManifest       []string
	assets               []preparedDuplicateAsset
}

func (s *Service) loadDuplicateSnapshot(ctx context.Context, input DuplicateDocumentInput) (duplicateSnapshot, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return duplicateSnapshot{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	source, err := get(ctx, tx, input.AccountID, input.DocumentID)
	if err != nil || !source.Capabilities.Duplicate || source.Status != "active" {
		if err == nil {
			err = ErrNotFound
		}
		return duplicateSnapshot{}, err
	}
	actorID, err := resolveActiveHumanActorTx(ctx, tx, input.AccountID, source.TenantID)
	if err != nil {
		return duplicateSnapshot{}, err
	}
	if input.TargetFolderID != nil {
		var folderID string
		err := tx.QueryRow(ctx, `SELECT placement.id
			FROM document_placements placement
			JOIN actors actor ON actor.id=placement.owner_human_actor_id
			 AND actor.tenant_id=placement.tenant_id AND actor.account_id=$1
			WHERE placement.id=$2 AND placement.tenant_id=$3
			  AND placement.owner_human_actor_id=$4 AND placement.scope_kind='personal'
			  AND placement.node_kind='folder' AND placement.deleted_at IS NULL`,
			input.AccountID, *input.TargetFolderID, source.TenantID, actorID).Scan(&folderID)
		if errors.Is(err, pgx.ErrNoRows) {
			return duplicateSnapshot{}, ErrNotFound
		}
		if err != nil {
			return duplicateSnapshot{}, err
		}
	}
	snapshot := duplicateSnapshot{source: source}
	if source.Format == "blocknote" {
		sourceRevisionID, err := bodyRevisionTx(ctx, tx, source.ID)
		if errors.Is(err, ErrNotFound) {
			return duplicateSnapshot{}, ErrRevisionUnavailable
		}
		if err != nil {
			return duplicateSnapshot{}, err
		}
		var stateStatus string
		err = tx.QueryRow(ctx, `SELECT state_vector,full_state_fingerprint,state_status,state_bytes,
			state_bytes_sha256,asset_manifest,thread_manifest
			FROM document_revisions WHERE id=$1`, sourceRevisionID).Scan(
			&snapshot.stateVector, &snapshot.fullStateFingerprint, &stateStatus,
			&snapshot.stateBytes, &snapshot.stateBytesSHA256,
			&snapshot.assetManifest, &snapshot.threadManifest,
		)
		if err != nil {
			return duplicateSnapshot{}, err
		}
		digest := sha256.Sum256(snapshot.stateBytes)
		if stateStatus != "available" || len(snapshot.stateBytes) == 0 ||
			hex.EncodeToString(digest[:]) != snapshot.stateBytesSHA256 {
			return duplicateSnapshot{}, ErrRevisionUnavailable
		}
		if json.Unmarshal(snapshot.assetManifest, &snapshot.assets) != nil {
			return duplicateSnapshot{}, ErrRevisionUnavailable
		}
		snapshot.sourceRevisionID = sourceRevisionID
		if len(snapshot.assets) != 0 || len(snapshot.threadManifest) != 0 {
			if s.runtime == nil {
				return duplicateSnapshot{}, ErrRuntimeUnavailable
			}
			if s.objects == nil {
				return duplicateSnapshot{}, ErrObjectStoreUnavailable
			}
			snapshot.sourceAssets = make([]duplicateSourceAsset, 0, len(snapshot.assets))
			for _, entry := range snapshot.assets {
				var item duplicateSourceAsset
				item.assetID = entry.AssetID
				err := tx.QueryRow(ctx, `SELECT filename,media_type,sha256,size_bytes,content_object_id
					FROM document_assets WHERE id=$1 AND tenant_id=$2 AND document_id=$3
					AND status='available'`, entry.AssetID, source.TenantID, source.ID).Scan(
					&item.filename, &item.mediaType, &item.sha256, &item.sizeBytes, &item.sourceObjectID,
				)
				if errors.Is(err, pgx.ErrNoRows) {
					return duplicateSnapshot{}, ErrRevisionUnavailable
				}
				if err != nil {
					return duplicateSnapshot{}, err
				}
				if item.sha256 != entry.SHA256 || item.sizeBytes != entry.SizeBytes {
					return duplicateSnapshot{}, ErrRevisionUnavailable
				}
				digestBytes, err := hex.DecodeString(item.sha256)
				if err != nil || len(digestBytes) != sha256.Size {
					return duplicateSnapshot{}, ErrRevisionUnavailable
				}
				copy(item.expectedDigest[:], digestBytes)
				snapshot.sourceAssets = append(snapshot.sourceAssets, item)
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return duplicateSnapshot{}, err
	}
	return snapshot, nil
}

func (s *Service) prepareNativeDuplicate(
	ctx context.Context,
	snapshot duplicateSnapshot,
	resultID, provenanceID string,
) (preparedNativeDuplicate, []string, error) {
	createdObjectKeys := []string{}
	resultStateBytes, resultStateBytesSHA := snapshot.stateBytes, snapshot.stateBytesSHA256
	resultStateVector, resultFingerprint := snapshot.stateVector, snapshot.fullStateFingerprint
	resultAssetManifest := snapshot.assetManifest
	resultThreadManifest := snapshot.threadManifest
	resultAssetIDs := make([]string, len(snapshot.assets))
	for index := range snapshot.assets {
		resultAssetIDs[index] = snapshot.assets[index].AssetID
	}
	var preparedAssets []preparedDuplicateAsset
	if len(snapshot.assets) != 0 || len(snapshot.threadManifest) != 0 {
		if s.runtime == nil {
			return preparedNativeDuplicate{}, nil, ErrRuntimeUnavailable
		}
		mappings, targetManifest, assets, objectKeys, copyErr := s.copyDuplicateAssetObjects(
			ctx, resultID, snapshot.sourceAssets,
		)
		createdObjectKeys = append(createdObjectKeys, objectKeys...)
		if copyErr != nil {
			return preparedNativeDuplicate{}, createdObjectKeys, copyErr
		}
		preparedAssets = assets
		runtimeResult, runtimeErr := s.runtime.Import(ctx, ImportRequest{
			OperationID: provenanceID, SourceKind: importDocumentState,
			SourceBytes: snapshot.stateBytes, AssetMappings: mappings,
		})
		if runtimeErr != nil {
			return preparedNativeDuplicate{}, createdObjectKeys, fmt.Errorf("%w: %v", ErrRuntimeUnavailable, runtimeErr) //nolint:errorlint // inner store errors such as ErrTooLarge must not preempt the unavailable mapping
		}
		targetAssetIDs := make([]string, len(mappings))
		for index := range mappings {
			targetAssetIDs[index] = mappings[index].TargetAssetID
		}
		slices.Sort(targetAssetIDs)
		resultDigest := sha256.Sum256(runtimeResult.StateBytes)
		if len(runtimeResult.StateBytes) == 0 ||
			hex.EncodeToString(resultDigest[:]) != runtimeResult.StateBytesSHA256 ||
			runtimeResult.FullStateFingerprint != runtimeResult.StateBytesSHA256 ||
			runtimeResult.StateHashVersion != 1 || len(runtimeResult.StateVector) == 0 ||
			!slices.Equal(runtimeResult.CompleteAssetIDs, targetAssetIDs) ||
			len(runtimeResult.CompleteThreadIDs) != 0 {
			return preparedNativeDuplicate{}, createdObjectKeys, ErrRevisionUnavailable
		}
		resultStateBytes, resultStateBytesSHA = runtimeResult.StateBytes, runtimeResult.StateBytesSHA256
		resultStateVector, resultFingerprint = runtimeResult.StateVector, runtimeResult.FullStateFingerprint
		resultAssetManifest = targetManifest
		resultAssetIDs = targetAssetIDs
		resultThreadManifest = []string{}
	}
	if err := requireStateBundleBudget(
		resultStateBytes,
		resultStateVector,
		resultAssetIDs,
		resultThreadManifest,
	); err != nil {
		return preparedNativeDuplicate{}, createdObjectKeys, err
	}
	return preparedNativeDuplicate{
		sourceRevisionID:     snapshot.sourceRevisionID,
		stateVector:          resultStateVector,
		fullStateFingerprint: resultFingerprint,
		stateBytes:           resultStateBytes,
		stateBytesSHA256:     resultStateBytesSHA,
		assetManifest:        resultAssetManifest,
		assetIDs:             resultAssetIDs,
		threadManifest:       resultThreadManifest,
		assets:               preparedAssets,
	}, createdObjectKeys, nil
}

func (s *Service) copyDuplicateAssetObjects(
	ctx context.Context,
	resultID string,
	sourceAssets []duplicateSourceAsset,
) ([]DuplicateAssetMapping, []byte, []preparedDuplicateAsset, []string, error) {
	if s.objects == nil {
		return nil, nil, nil, nil, ErrObjectStoreUnavailable
	}
	mappings := make([]DuplicateAssetMapping, 0, len(sourceAssets))
	targetManifest := make([]duplicateAssetManifestEntry, 0, len(sourceAssets))
	preparedAssets := make([]preparedDuplicateAsset, 0, len(sourceAssets))
	createdObjectKeys := []string{}
	for _, entry := range sourceAssets {
		sourceReader, err := s.objects.Open(ctx, entry.sourceObjectID)
		if err != nil {
			return nil, nil, nil, createdObjectKeys, fmt.Errorf("%w: %v", ErrObjectStoreUnavailable, err) //nolint:errorlint // inner store errors such as ErrTooLarge must not preempt the unavailable mapping
		}
		targetAssetID := stableCreateID("document_asset_", resultID, entry.assetID)
		targetObjectDigest := sha256.Sum256([]byte("document-duplicate-object\x00" + targetAssetID))
		targetObjectID := "object_" + hex.EncodeToString(targetObjectDigest[:16])
		_, replayed, putErr := s.objects.PutIfAbsent(
			ctx, targetObjectID, sourceReader, entry.sizeBytes, entry.expectedDigest,
		)
		closeErr := sourceReader.Close()
		if putErr != nil || closeErr != nil {
			if putErr == nil {
				putErr = closeErr
			}
			return nil, nil, nil, createdObjectKeys, fmt.Errorf("%w: %v", ErrObjectStoreUnavailable, putErr) //nolint:errorlint // inner store errors such as ErrTooLarge must not preempt the unavailable mapping
		}
		if !replayed {
			createdObjectKeys = append(createdObjectKeys, targetObjectID)
		}
		preparedAssets = append(preparedAssets, preparedDuplicateAsset{
			targetAssetID:  targetAssetID,
			filename:       entry.filename,
			mediaType:      entry.mediaType,
			sha256:         entry.sha256,
			sizeBytes:      entry.sizeBytes,
			targetObjectID: targetObjectID,
		})
		mappings = append(mappings, DuplicateAssetMapping{SourceAssetID: entry.assetID, TargetAssetID: targetAssetID})
		targetManifest = append(targetManifest, duplicateAssetManifestEntry{
			AssetID: targetAssetID, SHA256: entry.sha256, SizeBytes: entry.sizeBytes,
		})
	}
	slices.SortFunc(mappings, func(left, right DuplicateAssetMapping) int {
		return strings.Compare(left.SourceAssetID, right.SourceAssetID)
	})
	slices.SortFunc(targetManifest, func(left, right duplicateAssetManifestEntry) int {
		return strings.Compare(left.AssetID, right.AssetID)
	})
	encoded, err := json.Marshal(targetManifest)
	return mappings, encoded, preparedAssets, createdObjectKeys, err
}

func (s *Service) commitDuplicate(
	ctx context.Context,
	input DuplicateDocumentInput,
	snapshot duplicateSnapshot,
	resultID, provenanceID string,
	prepared preparedNativeDuplicate,
) (Document, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
	if err != nil {
		return Document{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	source, err := get(ctx, tx, input.AccountID, input.DocumentID)
	if err != nil || !source.Capabilities.Duplicate || source.Status != "active" {
		if err == nil {
			err = ErrNotFound
		}
		return Document{}, err
	}
	if source.Format != snapshot.source.Format {
		return Document{}, ErrConflict
	}
	actorID, err := resolveActiveHumanActorTx(ctx, tx, input.AccountID, source.TenantID)
	if err != nil {
		return Document{}, err
	}
	if err := lockDuplicateTargetFolder(
		ctx, tx, input.AccountID, source.TenantID, actorID, input.TargetFolderID,
	); err != nil {
		return Document{}, err
	}
	title, err := allocateDuplicateTitle(
		ctx, tx, source.TenantID, actorID, input.TargetFolderID, source.Title,
	)
	if err != nil {
		return Document{}, err
	}
	if err := tx.QueryRow(ctx, `SELECT id FROM documents WHERE id=$1 AND tenant_id=$2
		AND status='active' FOR SHARE`, input.DocumentID, source.TenantID).Scan(&source.ID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Document{}, ErrNotFound
		}
		return Document{}, err
	}
	placementID := stableCreateID("document_placement_", actorID, resultID)
	var nativeRepresentationFormat any
	if source.Format == "blocknote" {
		nativeRepresentationFormat = snapshot.source.RepresentationFormat
	}
	if _, err := tx.Exec(ctx, `INSERT INTO documents(
		id,tenant_id,title,format,native_representation_format,owner_actor_id,owner_actor_kind,creator_actor_id,
		creator_actor_kind,status
	) VALUES($1,$2,$3,$4,$5,$6,'human',$6,'human','active')`, resultID, source.TenantID,
		title, source.Format, nativeRepresentationFormat, actorID); err != nil {
		return Document{}, err
	}
	if source.Format == "blocknote" {
		if err := insertNativeDuplicateTx(ctx, tx, source.TenantID, resultID, actorID, prepared); err != nil {
			return Document{}, err
		}
	} else if err := duplicateOrdinaryVersion(ctx, tx, source, resultID, actorID); err != nil {
		return Document{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO document_placements(
		id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,parent_id,sort_key
	) VALUES($1,$2,'personal',$3,'document',$4,$5,$4)`, placementID, source.TenantID,
		actorID, resultID, input.TargetFolderID); err != nil {
		return Document{}, err
	}
	if err := appendLifecycleEvent(
		ctx, tx, source.TenantID, resultID, actorID, provenanceID, "duplicate_provenance", "document.created",
	); err != nil {
		return Document{}, err
	}
	value, err := get(ctx, tx, input.AccountID, resultID)
	if err != nil {
		return Document{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Document{}, err
	}
	return value, nil
}

func insertNativeDuplicateTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, resultID, actorID string,
	prepared preparedNativeDuplicate,
) error {
	for _, asset := range prepared.assets {
		if _, err := tx.Exec(ctx, `INSERT INTO document_assets(
			id,tenant_id,document_id,filename,media_type,sha256,size_bytes,content_object_id,status
		) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'available')`, asset.targetAssetID, tenantID,
			resultID, asset.filename, asset.mediaType, asset.sha256, asset.sizeBytes, asset.targetObjectID); err != nil {
			return err
		}
	}
	revisionID := stableCreateID("document_revision_duplicate_", resultID, prepared.sourceRevisionID)
	if _, err := tx.Exec(ctx, `INSERT INTO document_revisions(
		id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
		state_status,state_bytes,state_bytes_sha256,asset_manifest,thread_manifest,created_by_actor_id
	) VALUES($1,$2,$3,0,$4,$5,'available',$6,$7,$8,$9,$10)`,
		revisionID, tenantID, resultID, prepared.stateVector, prepared.fullStateFingerprint,
		prepared.stateBytes, prepared.stateBytesSHA256, prepared.assetManifest, prepared.threadManifest, actorID); err != nil {
		return err
	}
	return insertBodyTx(ctx, tx, resultID, prepared.stateBytes, prepared.stateVector,
		prepared.assetIDs, prepared.threadManifest, actorID)
}

func duplicateOrdinaryVersion(
	ctx context.Context,
	tx pgx.Tx,
	source Document,
	resultID, actorID string,
) error {
	if source.CurrentVersion == nil {
		return ErrRevisionUnavailable
	}
	var sourceVersionID, filename, representationFormat, mediaType, sha, contentObjectID string
	var sizeBytes int64
	err := tx.QueryRow(ctx, `SELECT version.id,version.filename,version.representation_format,
		version.media_type,version.size_bytes,version.sha256,version.content_object_id
		FROM document_versions version JOIN documents document
		 ON document.current_version_id=version.id AND document.tenant_id=version.tenant_id
		 AND document.id=version.document_id
		WHERE document.id=$1 AND document.tenant_id=$2 FOR SHARE OF version`,
		source.ID, source.TenantID).Scan(&sourceVersionID, &filename, &representationFormat,
		&mediaType, &sizeBytes, &sha, &contentObjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrRevisionUnavailable
	}
	if err != nil {
		return err
	}
	versionID := stableCreateID("document_version_duplicate_", resultID, sourceVersionID)
	if _, err := tx.Exec(ctx, `INSERT INTO document_versions(
		id,tenant_id,document_id,version_number,filename,representation_format,media_type,
		size_bytes,sha256,content_object_id,source,created_by_actor_id
	) VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,$9,'ordinary_upload',$10)`, versionID,
		source.TenantID, resultID, filename, representationFormat, mediaType, sizeBytes, sha,
		contentObjectID, actorID); err != nil {
		return err
	}
	if command, err := tx.Exec(ctx, `UPDATE documents SET current_version_id=$2,
		updated_at=GREATEST(updated_at,clock_timestamp()) WHERE id=$1 AND tenant_id=$3 AND current_version_id IS NULL`,
		resultID, versionID, source.TenantID); err != nil {
		return err
	} else if command.RowsAffected() != 1 {
		return ErrVersionConflict
	}
	return nil
}

func lockDuplicateTargetFolder(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, actorID string,
	targetFolderID *string,
) error {
	lockKey := actorID + "|document-duplicate-root"
	if targetFolderID != nil {
		lockKey = actorID + "|document-duplicate-folder|" + *targetFolderID
		var folderID string
		err := tx.QueryRow(ctx, `SELECT placement.id
			FROM document_placements placement
			JOIN actors actor ON actor.id=placement.owner_human_actor_id
			 AND actor.tenant_id=placement.tenant_id AND actor.account_id=$1
			WHERE placement.id=$2 AND placement.tenant_id=$3
			  AND placement.owner_human_actor_id=$4 AND placement.scope_kind='personal'
			  AND placement.node_kind='folder' AND placement.deleted_at IS NULL
			FOR UPDATE OF placement`, accountID, *targetFolderID, tenantID, actorID).Scan(&folderID)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, lockKey)
	return err
}

func allocateDuplicateTitle(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, actorID string,
	targetFolderID *string,
	sourceTitle string,
) (string, error) {
	rows, err := tx.Query(ctx, `SELECT document.title
		FROM document_placements placement
		JOIN documents document ON document.id=placement.document_id
		 AND document.tenant_id=placement.tenant_id AND document.status='active'
		WHERE placement.tenant_id=$1 AND placement.owner_human_actor_id=$2
		  AND placement.scope_kind='personal' AND placement.node_kind='document'
		  AND placement.deleted_at IS NULL AND placement.parent_id IS NOT DISTINCT FROM $3::text`,
		tenantID, actorID, targetFolderID)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	existing := map[string]struct{}{}
	for rows.Next() {
		var title string
		if err := rows.Scan(&title); err != nil {
			return "", err
		}
		existing[title] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	for copyNumber := 1; copyNumber < 1_000_000; copyNumber++ {
		candidate := duplicateTitle(sourceTitle, copyNumber)
		if _, found := existing[candidate]; !found {
			return candidate, nil
		}
	}
	return "", ErrConflict
}

func duplicateTitle(source string, copyNumber int) string {
	suffix := " copy"
	if copyNumber > 1 {
		suffix += fmt.Sprintf(" %d", copyNumber)
	}
	prefix := strings.TrimSpace(source)
	extension := ""
	if extensionStart := strings.LastIndex(prefix, "."); extensionStart > 0 && extensionStart < len(prefix)-1 {
		candidate := prefix[extensionStart:]
		if len(candidate) <= 32 && !strings.ContainsAny(candidate, " \t\r\n/\\") {
			extension = candidate
			prefix = prefix[:extensionStart]
		}
	}
	maximumPrefixBytes := 255 - len(suffix) - len(extension)
	for len(prefix) > maximumPrefixBytes {
		_, size := utf8.DecodeLastRuneInString(prefix)
		if size == 0 {
			break
		}
		prefix = prefix[:len(prefix)-size]
	}
	return prefix + suffix + extension
}
