package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

// errAgentOrphanGuardMissing signals that a concurrent attempt cleared a
// pre-registered document_purge_object_gc guard row before this transaction
// locked the object keys; CreateAgentDocument rolls back and retries from
// pre-registration so PutIfAbsent never runs without a durable GC guard row.
var errAgentOrphanGuardMissing = errors.New("agent asset orphan guard row missing")

// agentDocumentAsset is one embedded image of an Agent's Markdown, stored
// under an Asset ID derived from the creation command.
type agentDocumentAsset struct {
	Plan     PlanAssetInput
	Contents []byte
}

// planAgentDocumentAssets names the embedded images of an Agent's Markdown and
// returns the import that places them. The IDs derive from the creation
// command, so a retry names the same Assets.
func (s *Service) planAgentDocumentAssets(commandID, documentID, markdown string, prepared Import,
) (ImportRequest, []agentDocumentAsset, error) {
	request := ImportRequest{
		OperationID: agentImportID(commandID), SourceKind: importMarkdown,
		SourceBytes: []byte(markdown),
	}
	if len(prepared.Assets) == 0 {
		return request, nil, nil
	}
	ids := make(map[string]string, len(prepared.Assets))
	assets := make([]agentDocumentAsset, 0, len(prepared.Assets))
	for _, asset := range prepared.Assets {
		assetID := stableCreateID("document_asset_", commandID, asset.Key)
		plan := PlanAssetInput{DocumentID: documentID, Filename: asset.Filename, MediaType: asset.MediaType,
			SHA256: asset.SHA256, SizeBytes: int64(len(asset.Contents)), IdempotencyKey: assetID}
		if !s.validAssetPlanPayload(plan) {
			return request, nil, ErrInvalidInput
		}
		ids[asset.Key] = assetID
		assets = append(assets, agentDocumentAsset{Plan: plan, Contents: asset.Contents})
		request.AllowedAssetIDs = append(request.AllowedAssetIDs, assetID)
	}
	rewritten, err := prepared.Rewrite(ids)
	if err != nil {
		return request, nil, markdownError(err)
	}
	request.SourceBytes = rewritten
	slices.Sort(request.AllowedAssetIDs)
	return request, assets, nil
}

// preRegisterAgentAssetOrphanGuards atomically inserts delayed GC guard rows
// for all embedded assets in one SQL statement BEFORE BeginTx(Serializable),
// returning ONLY the candidates newly inserted by this call. Because all keys
// register in a single statement, partial multi-asset pre-registration cannot
// strand uncompensated rows, and the subsequent Serializable snapshot is
// guaranteed to observe the inserted rows.
func (s *Service) preRegisterAgentAssetOrphanGuards(ctx context.Context, assets []agentDocumentAsset) ([]purgeObjectCandidate, error) {
	if len(assets) == 0 || s.pool == nil {
		return nil, nil
	}
	if s.objects == nil {
		return nil, ErrObjectStoreUnavailable
	}
	dedup := make(map[string]int64, len(assets))
	for _, asset := range assets {
		objectKey := assetObjectID(asset.Plan.IdempotencyKey)
		if objectKey == "" {
			continue
		}
		size := int64(len(asset.Contents))
		if existing, ok := dedup[objectKey]; !ok || size > existing {
			dedup[objectKey] = size
		}
	}
	if len(dedup) == 0 {
		return nil, nil
	}
	keys := make([]string, 0, len(dedup))
	for key := range dedup {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	sizes := make([]int64, len(keys))
	for i, key := range keys {
		sizes[i] = dedup[key]
	}
	rows, err := s.pool.Query(ctx, `
		INSERT INTO document_purge_object_gc (object_key, expected_size_bytes, enqueued_at, next_attempt_at)
		SELECT t.object_key, t.expected_size_bytes, clock_timestamp(), clock_timestamp() + interval '1 minute'
		FROM unnest($1::text[], $2::bigint[]) AS t(object_key, expected_size_bytes)
		ON CONFLICT (object_key) DO NOTHING
		RETURNING object_key, expected_size_bytes
	`, keys, sizes)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	inserted := make([]purgeObjectCandidate, 0, len(keys))
	for rows.Next() {
		var c purgeObjectCandidate
		if scanErr := rows.Scan(&c.Key, &c.Size); scanErr != nil {
			return nil, scanErr
		}
		inserted = append(inserted, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	slices.SortFunc(inserted, func(a, b purgeObjectCandidate) int {
		if a.Key < b.Key {
			return -1
		}
		if a.Key > b.Key {
			return 1
		}
		return 0
	})
	return inserted, nil
}

// mergePurgeObjectCandidates returns the sorted, deduplicated union of two
// candidate lists, keeping the larger expected size on duplicate keys.
func mergePurgeObjectCandidates(a, b []purgeObjectCandidate) []purgeObjectCandidate {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	merged := make(map[string]int64, len(a)+len(b))
	for _, c := range a {
		if c.Key == "" {
			continue
		}
		if prev, ok := merged[c.Key]; !ok || c.Size > prev {
			merged[c.Key] = c.Size
		}
	}
	for _, c := range b {
		if c.Key == "" {
			continue
		}
		if prev, ok := merged[c.Key]; !ok || c.Size > prev {
			merged[c.Key] = c.Size
		}
	}
	out := make([]purgeObjectCandidate, 0, len(merged))
	for k, sz := range merged {
		out = append(out, purgeObjectCandidate{Key: k, Size: sz})
	}
	slices.SortFunc(out, func(x, y purgeObjectCandidate) int {
		if x.Key < y.Key {
			return -1
		}
		if x.Key > y.Key {
			return 1
		}
		return 0
	})
	return out
}

func purgeCandidateKeys(candidates []purgeObjectCandidate) []string {
	if len(candidates) == 0 {
		return nil
	}
	keys := make([]string, 0, len(candidates))
	for _, c := range candidates {
		if c.Key != "" {
			keys = append(keys, c.Key)
		}
	}
	return keys
}

// storeAgentDocumentAssetsTx acquires canonical artifact-object advisory locks
// inside the committing creation transaction (after idempotency replay checks
// have already passed), verifies under FOR UPDATE that every asset's
// pre-registered document_purge_object_gc guard row still exists, and only then
// writes each embedded image before DB asset rows commit. Returning
// errAgentOrphanGuardMissing before any PutIfAbsent lets CreateAgentDocument
// roll back and retry from pre-registration if a concurrent failed attempt
// cleared the guard rows.
func (s *Service) storeAgentDocumentAssetsTx(ctx context.Context, tx pgx.Tx, assets []agentDocumentAsset) ([]purgeObjectCandidate, error) {
	if len(assets) == 0 {
		return nil, nil
	}
	if s.objects == nil {
		return nil, ErrObjectStoreUnavailable
	}
	ordered := make([]agentDocumentAsset, len(assets))
	copy(ordered, assets)
	slices.SortFunc(ordered, func(a, b agentDocumentAsset) int {
		ka, kb := assetObjectID(a.Plan.IdempotencyKey), assetObjectID(b.Plan.IdempotencyKey)
		if ka < kb {
			return -1
		}
		if ka > kb {
			return 1
		}
		return 0
	})
	requiredKeys := make([]string, 0, len(ordered))
	for _, asset := range ordered {
		objectKey := assetObjectID(asset.Plan.IdempotencyKey)
		if len(requiredKeys) == 0 || requiredKeys[len(requiredKeys)-1] != objectKey {
			requiredKeys = append(requiredKeys, objectKey)
		}
	}
	for _, objectKey := range requiredKeys {
		if err := lockArtifactObjectTx(ctx, tx, objectKey); err != nil {
			return nil, err
		}
	}
	rows, err := tx.Query(ctx, `
		SELECT object_key
		FROM document_purge_object_gc
		WHERE object_key = ANY($1)
		ORDER BY object_key ASC
		FOR UPDATE
	`, requiredKeys)
	if err != nil {
		return nil, err
	}
	foundCount := 0
	for rows.Next() {
		var key string
		if scanErr := rows.Scan(&key); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		foundCount++
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if foundCount != len(requiredKeys) {
		return nil, errAgentOrphanGuardMissing
	}
	written := make([]purgeObjectCandidate, 0, len(ordered))
	for _, asset := range ordered {
		objectKey := assetObjectID(asset.Plan.IdempotencyKey)
		expected := sha256.Sum256(asset.Contents)
		obj, _, err := s.objects.PutIfAbsent(ctx, objectKey,
			bytes.NewReader(asset.Contents), int64(len(asset.Contents)), expected)
		if errors.Is(err, artifactstore.ErrObjectConflict) {
			return written, ErrAssetQuarantined
		}
		if err != nil {
			return written, err
		}
		written = append(written, purgeObjectCandidate{Key: obj.Key, Size: obj.Size})
	}
	return written, nil
}

// insertAgentDocumentAssets admits and records the stored images the imported
// state references and returns the Revision Asset manifest.
func (s *Service) insertAgentDocumentAssets(ctx context.Context, tx pgx.Tx,
	tenantID, agentActorID, documentID string, assets []agentDocumentAsset, assetIDs []string,
) ([]byte, error) {
	if len(assetIDs) == 0 {
		return []byte("[]"), nil
	}
	stored := make([]string, 0, len(assets))
	for _, asset := range assets {
		stored = append(stored, asset.Plan.IdempotencyKey)
	}
	slices.Sort(stored)
	if !slices.Equal(stored, assetIDs) {
		return nil, ErrAssetUnavailable
	}
	for _, item := range assets {
		asset := item.Plan
		if err := s.admitAsset(ctx, tx, tenantID, asset); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO document_assets
			(id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,
			status,stored_at,available_at)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'available',clock_timestamp(),clock_timestamp())`,
			asset.IdempotencyKey, tenantID, documentID, agentActorID, asset.Filename, asset.MediaType,
			asset.SHA256, asset.SizeBytes, assetObjectID(asset.IdempotencyKey)); err != nil {
			return nil, err
		}
	}
	return s.restoreAssetManifest(ctx, tx, tenantID, documentID, assetIDs)
}
