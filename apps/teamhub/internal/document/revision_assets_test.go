package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
)

type assetFakeRows struct {
	pgx.Rows
	values [][]any
	index  int
	err    error
	closed bool
}

func (r *assetFakeRows) Close()     { r.closed = true }
func (r *assetFakeRows) Err() error { return r.err }
func (r *assetFakeRows) Next() bool { return r.index < len(r.values) }
func (r *assetFakeRows) Scan(dest ...any) error {
	row := r.values[r.index]
	if len(dest) != len(row) {
		return fmt.Errorf("assetFakeRows: got %d destinations for %d values", len(dest), len(row))
	}
	for i, val := range row {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	r.index++
	return nil
}

type storedAssetRecord struct {
	id        string
	tenantID  string
	docID     string
	filename  string
	mediaType string
	sha256    string
	sizeBytes int64
	objectID  string
}

type fakeDocumentAssetQuerier struct {
	mu          sync.Mutex
	calls       int
	chunkSizes  []int
	assets      map[string]storedAssetRecord
	failOnCall  int
	failErr     error
	rowsErrCall int
	rowsErr     error
	openedRows  []*assetFakeRows
}

func (q *fakeDocumentAssetQuerier) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	q.mu.Lock()
	q.calls++
	callNum := q.calls
	if q.failOnCall == callNum && q.failErr != nil {
		err := q.failErr
		q.mu.Unlock()
		return nil, err
	}

	var tenantID, docID string
	var ids []string
	var mode string
	switch {
	case strings.Contains(sql, "content_object_id"):
		mode = "duplicate"
		tenantID = args[0].(string)
		docID = args[1].(string)
		ids = args[2].([]string)
	case strings.Contains(sql, "filename"):
		mode = "export"
		tenantID = args[0].(string)
		docID = args[1].(string)
		ids = args[2].([]string)
	default:
		mode = "verify"
		docID = args[0].(string)
		ids = args[1].([]string)
	}
	q.chunkSizes = append(q.chunkSizes, len(ids))

	rows := make([][]any, 0, len(ids))
	for _, id := range ids {
		rec, ok := q.assets[id]
		if !ok || rec.docID != docID || (mode != "verify" && rec.tenantID != tenantID) {
			continue
		}
		switch mode {
		case "export":
			rows = append(rows, []any{rec.id, rec.filename, rec.mediaType, rec.sha256, rec.sizeBytes})
		case "duplicate":
			rows = append(rows, []any{rec.id, rec.filename, rec.mediaType, rec.sha256, rec.sizeBytes, rec.objectID})
		case "verify":
			rows = append(rows, []any{rec.id, rec.sha256, rec.sizeBytes})
		}
	}
	res := &assetFakeRows{values: rows}
	if q.rowsErrCall == callNum && q.rowsErr != nil {
		res.err = q.rowsErr
	}
	q.openedRows = append(q.openedRows, res)
	q.mu.Unlock()
	return res, nil
}

func testAssetDigest(seed string) string {
	sum := sha256.Sum256([]byte(seed))
	return hex.EncodeToString(sum[:])
}

func TestLoadRevisionExportAssetsBatchesSortsAndChunks(t *testing.T) {
	t.Parallel()

	t.Run("empty manifest issues zero queries", func(t *testing.T) {
		q := &fakeDocumentAssetQuerier{}
		got, err := loadRevisionExportAssets(t.Context(), q, "ten_1", "doc_1", nil)
		if err != nil || got == nil || len(got) != 0 {
			t.Fatalf("got=%#v err=%v", got, err)
		}
		if q.calls != 0 {
			t.Fatalf("calls = %d, want 0", q.calls)
		}
	})

	t.Run("fetches unsorted manifest in one batch and returns sorted ExportAssets", func(t *testing.T) {
		assets := map[string]storedAssetRecord{
			"asset_c": {id: "asset_c", tenantID: "ten_1", docID: "doc_1", filename: "c.png", mediaType: "image/png", sha256: testAssetDigest("c"), sizeBytes: 30},
			"asset_a": {id: "asset_a", tenantID: "ten_1", docID: "doc_1", filename: "a.png", mediaType: "image/png", sha256: testAssetDigest("a"), sizeBytes: 10},
			"asset_b": {id: "asset_b", tenantID: "ten_1", docID: "doc_1", filename: "b.png", mediaType: "image/png", sha256: testAssetDigest("b"), sizeBytes: 20},
		}
		manifest := []HistoryAsset{
			{AssetID: "asset_c", SHA256: assets["asset_c"].sha256, SizeBytes: 30},
			{AssetID: "asset_a", SHA256: assets["asset_a"].sha256, SizeBytes: 10},
			{AssetID: "asset_b", SHA256: assets["asset_b"].sha256, SizeBytes: 20},
		}
		q := &fakeDocumentAssetQuerier{assets: assets}
		got, err := loadRevisionExportAssets(t.Context(), q, "ten_1", "doc_1", manifest)
		if err != nil {
			t.Fatalf("err = %v", err)
		}
		if q.calls != 1 {
			t.Fatalf("calls = %d, want 1", q.calls)
		}
		if len(got) != 3 || got[0].ID != "asset_a" || got[1].ID != "asset_b" || got[2].ID != "asset_c" {
			t.Fatalf("unexpected sorted assets: %+v", got)
		}
		// Must fail closed on sha256 mismatch, size mismatch, or tenant mismatch.
		badDigest := slices.Clone(manifest)
		badDigest[1].SHA256 = testAssetDigest("tampered")
		if _, err := loadRevisionExportAssets(t.Context(), q, "ten_1", "doc_1", badDigest); !errors.Is(err, ErrRevisionUnavailable) {
			t.Fatalf("sha256 mismatch err=%v want ErrRevisionUnavailable", err)
		}
		if _, err := loadRevisionExportAssets(t.Context(), q, "ten_other", "doc_1", manifest); !errors.Is(err, ErrRevisionUnavailable) {
			t.Fatalf("tenant mismatch err=%v want ErrRevisionUnavailable", err)
		}
	})

	t.Run("over 500 assets chunks cleanly and propagates chunk-2 query and rows errors", func(t *testing.T) {
		const total = documentAssetBatchSize + 5
		assets := make(map[string]storedAssetRecord, total)
		manifest := make([]HistoryAsset, total)
		for i := range total {
			id := fmt.Sprintf("asset_%04d", i)
			digest := testAssetDigest(id)
			assets[id] = storedAssetRecord{
				id: id, tenantID: "ten_1", docID: "doc_1",
				filename: id + ".bin", mediaType: "application/octet-stream",
				sha256: digest, sizeBytes: int64(i + 1),
			}
			manifest[i] = HistoryAsset{AssetID: id, SHA256: digest, SizeBytes: int64(i + 1)}
		}
		q := &fakeDocumentAssetQuerier{assets: assets}
		got, err := loadRevisionExportAssets(t.Context(), q, "ten_1", "doc_1", manifest)
		if err != nil || len(got) != total {
			t.Fatalf("len=%d err=%v, want %d nil", len(got), err, total)
		}
		wantChunks := []int{documentAssetBatchSize, 5}
		if !slices.Equal(q.chunkSizes, wantChunks) {
			t.Fatalf("chunks=%v want=%v", q.chunkSizes, wantChunks)
		}
		for i, r := range q.openedRows {
			if !r.closed {
				t.Fatalf("chunk %d rows were not closed", i)
			}
		}

		chunk2Err := errors.New("export chunk 2 failed")
		qErr := &fakeDocumentAssetQuerier{assets: assets, failOnCall: 2, failErr: chunk2Err}
		if _, err := loadRevisionExportAssets(t.Context(), qErr, "ten_1", "doc_1", manifest); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 query err=%v want=%v", err, chunk2Err)
		}

		rowsErr := errors.New("export chunk 2 rows err")
		qRowsErr := &fakeDocumentAssetQuerier{assets: assets, rowsErrCall: 2, rowsErr: rowsErr}
		if _, err := loadRevisionExportAssets(t.Context(), qRowsErr, "ten_1", "doc_1", manifest); !errors.Is(err, rowsErr) {
			t.Fatalf("chunk-2 rows err=%v want=%v", err, rowsErr)
		}
	})
}

func TestLoadDuplicateSourceAssetsBatchesPreservesOrderAndChunks(t *testing.T) {
	t.Parallel()
	const total = documentAssetBatchSize + 5
	assets := make(map[string]storedAssetRecord, total)
	entries := make([]duplicateAssetManifestEntry, total)
	for i := range total {
		// Reverse order ensures we prove original entry order is preserved.
		idx := total - 1 - i
		id := fmt.Sprintf("dup_asset_%04d", idx)
		digest := testAssetDigest(id)
		assets[id] = storedAssetRecord{
			id: id, tenantID: "ten_1", docID: "doc_1",
			filename: id + ".png", mediaType: "image/png",
			sha256: digest, sizeBytes: int64(idx + 10), objectID: "obj_" + id,
		}
		entries[i] = duplicateAssetManifestEntry{AssetID: id, SHA256: digest, SizeBytes: int64(idx + 10)}
	}

	q := &fakeDocumentAssetQuerier{assets: assets}
	got, err := loadDuplicateSourceAssets(t.Context(), q, "ten_1", "doc_1", entries)
	if err != nil || len(got) != total {
		t.Fatalf("len=%d err=%v, want %d nil", len(got), err, total)
	}
	if got[0].assetID != entries[0].AssetID || got[total-1].assetID != entries[total-1].AssetID {
		t.Fatalf("order was not preserved: first=%s last=%s", got[0].assetID, got[total-1].assetID)
	}
	if !slices.Equal(q.chunkSizes, []int{documentAssetBatchSize, 5}) {
		t.Fatalf("chunks=%v want=[500 5]", q.chunkSizes)
	}

	// Missing asset fails closed with ErrRevisionUnavailable.
	delete(assets, entries[total-1].AssetID)
	if _, err := loadDuplicateSourceAssets(t.Context(), q, "ten_1", "doc_1", entries); !errors.Is(err, ErrRevisionUnavailable) {
		t.Fatalf("missing asset err=%v want ErrRevisionUnavailable", err)
	}

	// Chunk-2 DB error propagates.
	chunk2Err := errors.New("duplicate chunk 2 failed")
	qErr := &fakeDocumentAssetQuerier{assets: assets, failOnCall: 2, failErr: chunk2Err}
	if _, err := loadDuplicateSourceAssets(t.Context(), qErr, "ten_1", "doc_1", entries); !errors.Is(err, chunk2Err) {
		t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
	}
}

func TestVerifyHistoryAssetsBatchesAndChunks(t *testing.T) {
	t.Parallel()

	t.Run("empty manifest issues zero queries", func(t *testing.T) {
		q := &fakeDocumentAssetQuerier{}
		if err := verifyHistoryAssetsWithQuerier(t.Context(), q, "doc_1", nil); err != nil {
			t.Fatalf("err = %v", err)
		}
		if q.calls != 0 {
			t.Fatalf("calls = %d, want 0", q.calls)
		}
	})

	t.Run("over 500 assets chunks cleanly, rejects mismatches, and propagates chunk-2 error", func(t *testing.T) {
		const total = documentAssetBatchSize + 5
		assets := make(map[string]storedAssetRecord, total)
		manifest := make([]HistoryAsset, total)
		for i := range total {
			id := fmt.Sprintf("hist_asset_%04d", i)
			digest := testAssetDigest(id)
			assets[id] = storedAssetRecord{id: id, docID: "doc_1", sha256: digest, sizeBytes: int64(i + 1)}
			manifest[i] = HistoryAsset{AssetID: id, SHA256: digest, SizeBytes: int64(i + 1)}
		}
		q := &fakeDocumentAssetQuerier{assets: assets}
		if err := verifyHistoryAssetsWithQuerier(t.Context(), q, "doc_1", manifest); err != nil {
			t.Fatalf("err = %v", err)
		}
		if !slices.Equal(q.chunkSizes, []int{documentAssetBatchSize, 5}) {
			t.Fatalf("chunks=%v want=[500 5]", q.chunkSizes)
		}

		// Wrong size in chunk 2 must return ErrRevisionUnavailable.
		badManifest := slices.Clone(manifest)
		badManifest[total-1].SizeBytes++
		if err := verifyHistoryAssetsWithQuerier(t.Context(), q, "doc_1", badManifest); !errors.Is(err, ErrRevisionUnavailable) {
			t.Fatalf("size mismatch err=%v want ErrRevisionUnavailable", err)
		}

		chunk2Err := errors.New("history verify chunk 2 failed")
		qErr := &fakeDocumentAssetQuerier{assets: assets, failOnCall: 2, failErr: chunk2Err}
		if err := verifyHistoryAssetsWithQuerier(t.Context(), qErr, "doc_1", manifest); !errors.Is(err, chunk2Err) {
			t.Fatalf("chunk-2 err=%v want=%v", err, chunk2Err)
		}
	})
}
