package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

const documentAssetBatchSize = 500

type documentAssetQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func uniqueNonEmptyAssetIDs(ids []string) []string {
	if len(ids) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func loadRevisionExportAssets(
	ctx context.Context,
	q documentAssetQuerier,
	tenantID, documentID string,
	manifest []HistoryAsset,
) ([]ExportAsset, error) {
	if len(manifest) == 0 {
		return []ExportAsset{}, nil
	}
	sorted := slices.Clone(manifest)
	slices.SortFunc(sorted, func(left, right HistoryAsset) int {
		return strings.Compare(left.AssetID, right.AssetID)
	})
	rawIDs := make([]string, len(sorted))
	for i, item := range sorted {
		rawIDs[i] = item.AssetID
	}
	uniqueIDs := uniqueNonEmptyAssetIDs(rawIDs)
	byID := make(map[string]ExportAsset, len(uniqueIDs))
	for start := 0; start < len(uniqueIDs); start += documentAssetBatchSize {
		end := min(start+documentAssetBatchSize, len(uniqueIDs))
		if err := fetchExportAssetChunk(ctx, q, tenantID, documentID, uniqueIDs[start:end], byID); err != nil {
			return nil, err
		}
	}
	assets := make([]ExportAsset, 0, len(sorted))
	for _, item := range sorted {
		found, ok := byID[item.AssetID]
		if !ok || found.SHA256 != item.SHA256 || found.SizeBytes != item.SizeBytes {
			return nil, ErrRevisionUnavailable
		}
		assets = append(assets, found)
	}
	return assets, nil
}

func fetchExportAssetChunk(
	ctx context.Context,
	q documentAssetQuerier,
	tenantID, documentID string,
	assetIDs []string,
	dest map[string]ExportAsset,
) error {
	rows, err := q.Query(ctx, `SELECT id,filename,media_type,sha256,size_bytes
		FROM document_assets
		WHERE tenant_id=$1 AND document_id=$2 AND status='available' AND id=ANY($3::text[])`,
		tenantID, documentID, assetIDs)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var asset ExportAsset
		if err := rows.Scan(&asset.ID, &asset.Filename, &asset.MediaType, &asset.SHA256, &asset.SizeBytes); err != nil {
			return err
		}
		dest[asset.ID] = asset
	}
	return rows.Err()
}

func loadDuplicateSourceAssets(
	ctx context.Context,
	q documentAssetQuerier,
	tenantID, documentID string,
	entries []duplicateAssetManifestEntry,
) ([]duplicateSourceAsset, error) {
	if len(entries) == 0 {
		return []duplicateSourceAsset{}, nil
	}
	rawIDs := make([]string, len(entries))
	for i, entry := range entries {
		rawIDs[i] = entry.AssetID
	}
	uniqueIDs := uniqueNonEmptyAssetIDs(rawIDs)
	byID := make(map[string]duplicateSourceAsset, len(uniqueIDs))
	for start := 0; start < len(uniqueIDs); start += documentAssetBatchSize {
		end := min(start+documentAssetBatchSize, len(uniqueIDs))
		if err := fetchDuplicateSourceAssetChunk(ctx, q, tenantID, documentID, uniqueIDs[start:end], byID); err != nil {
			return nil, err
		}
	}
	assets := make([]duplicateSourceAsset, 0, len(entries))
	for _, entry := range entries {
		item, ok := byID[entry.AssetID]
		if !ok || item.sha256 != entry.SHA256 || item.sizeBytes != entry.SizeBytes {
			return nil, ErrRevisionUnavailable
		}
		digestBytes, err := hex.DecodeString(item.sha256)
		if err != nil || len(digestBytes) != sha256.Size {
			return nil, ErrRevisionUnavailable
		}
		copy(item.expectedDigest[:], digestBytes)
		assets = append(assets, item)
	}
	return assets, nil
}

func fetchDuplicateSourceAssetChunk(
	ctx context.Context,
	q documentAssetQuerier,
	tenantID, documentID string,
	assetIDs []string,
	dest map[string]duplicateSourceAsset,
) error {
	rows, err := q.Query(ctx, `SELECT id,filename,media_type,sha256,size_bytes,content_object_id
		FROM document_assets
		WHERE tenant_id=$1 AND document_id=$2 AND status='available' AND id=ANY($3::text[])`,
		tenantID, documentID, assetIDs)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var item duplicateSourceAsset
		if err := rows.Scan(
			&item.assetID, &item.filename, &item.mediaType, &item.sha256, &item.sizeBytes, &item.sourceObjectID,
		); err != nil {
			return err
		}
		dest[item.assetID] = item
	}
	return rows.Err()
}

type verifiedHistoryAssetRow struct {
	sha256    string
	sizeBytes int64
}

func verifyHistoryAssetsWithQuerier(
	ctx context.Context,
	q documentAssetQuerier,
	documentID string,
	manifest []HistoryAsset,
) error {
	if len(manifest) == 0 {
		return nil
	}
	rawIDs := make([]string, len(manifest))
	for i, asset := range manifest {
		rawIDs[i] = asset.AssetID
	}
	uniqueIDs := uniqueNonEmptyAssetIDs(rawIDs)
	byID := make(map[string]verifiedHistoryAssetRow, len(uniqueIDs))
	for start := 0; start < len(uniqueIDs); start += documentAssetBatchSize {
		end := min(start+documentAssetBatchSize, len(uniqueIDs))
		if err := fetchHistoryAssetVerificationChunk(ctx, q, documentID, uniqueIDs[start:end], byID); err != nil {
			return err
		}
	}
	for _, asset := range manifest {
		found, ok := byID[asset.AssetID]
		if !ok || found.sha256 != asset.SHA256 || found.sizeBytes != asset.SizeBytes {
			return ErrRevisionUnavailable
		}
	}
	return nil
}

func fetchHistoryAssetVerificationChunk(
	ctx context.Context,
	q documentAssetQuerier,
	documentID string,
	assetIDs []string,
	dest map[string]verifiedHistoryAssetRow,
) error {
	rows, err := q.Query(ctx, `SELECT id,sha256,size_bytes
		FROM document_assets
		WHERE document_id=$1 AND status='available' AND id=ANY($2::text[])`,
		documentID, assetIDs)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var row verifiedHistoryAssetRow
		if err := rows.Scan(&id, &row.sha256, &row.sizeBytes); err != nil {
			return err
		}
		dest[id] = row
	}
	return rows.Err()
}
