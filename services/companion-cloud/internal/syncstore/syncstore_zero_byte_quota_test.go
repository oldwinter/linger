package syncstore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func TestP1_2_ZeroByteAndSmallBlobQuotaHardening(t *testing.T) {
	// Quota 4096B (same scale as chaos repro). Verify:
	// 1) 0-byte PutBlob fails closed with ErrEmptyBlob / HTTP 400 at both 0% and 100% quota (0 rows, 0 disk files).
	// 2) 1-byte PutBlob bills full row metadata (size + vault_id + blob_id + storage_key) so amplification is <= 1x quota.
	// 3) Exact 100% quota preserves idempotent dedup (200) and conflict detection (409) while blocking 1-byte new blobs (402).
	const quotaBytes int64 = 4096
	forEachSyncBackend(t, quotaBytes, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		reg, vaultID := registerUserAndVault(t, env, "p12_zblob")

		mux := http.NewServeMux()
		env.syncSvc.RegisterRoutes(mux, env.authSvc)

		putHTTP := func(blobID string, body []byte) *httptest.ResponseRecorder {
			t.Helper()
			req := httptest.NewRequest(http.MethodPut, "/v1/sync/vaults/"+vaultID+"/blobs/"+blobID, bytes.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			return rec
		}

		// 1. At 0% blob usage: 0-byte PutBlob MUST fail with ErrEmptyBlob / HTTP 400 EMPTY_BLOB.
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "zero_initial", []byte{}); !errors.Is(err, ErrEmptyBlob) {
			t.Fatalf("0-byte PutBlob at 0%% usage err = %v, want ErrEmptyBlob", err)
		}
		recEmpty := putHTTP("zero_http_initial", nil)
		if recEmpty.Code != http.StatusBadRequest {
			t.Fatalf("HTTP 0-byte PutBlob status = %d, want 400 (body=%s)", recEmpty.Code, recEmpty.Body.String())
		}
		var emptyEnv struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(recEmpty.Body.Bytes(), &emptyEnv); err != nil || emptyEnv.Code != "EMPTY_BLOB" {
			t.Fatalf("unexpected 400 EMPTY_BLOB payload: %s (%v)", recEmpty.Body.String(), err)
		}

		// 2. Fill vault to exact 100.00% quota with one committed blob.
		fillMeta := blobRowMetadataBytes(vaultID, "blob_fill")
		fillPayloadLen := int(quotaBytes - defaultTestVaultHeaderBytes - fillMeta)
		if fillPayloadLen <= 0 {
			t.Fatalf("invalid fillPayloadLen %d", fillPayloadLen)
		}
		fillPayload := bytes.Repeat([]byte("F"), fillPayloadLen)
		fillRes, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "blob_fill", fillPayload)
		if err != nil || fillRes.Deduplicated || fillRes.SizeBytes != int64(fillPayloadLen) {
			t.Fatalf("seed fill blob = (%+v, %v), want SizeBytes=%d", fillRes, err, fillPayloadLen)
		}
		if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != quotaBytes {
			t.Fatalf("billed usage after exact fill = %d, want %d", used, quotaBytes)
		}

		// 3. At 100% quota: 50 consecutive 0-byte PutBlob attempts with 128-char IDs ALL fail with ErrEmptyBlob, 0 writes.
		for i := 0; i < 50; i++ {
			id := strings.Repeat("z", 122) + fmt.Sprintf("_%05d", i)
			if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, id, []byte{}); !errors.Is(err, ErrEmptyBlob) {
				t.Fatalf("0-byte PutBlob #%d at 100%% quota err = %v, want ErrEmptyBlob", i, err)
			}
		}
		// 0-byte upload against an EXISTING blob ID also returns ErrEmptyBlob (never alters committed blob).
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "blob_fill", []byte{}); !errors.Is(err, ErrEmptyBlob) {
			t.Fatalf("0-byte PutBlob on existing blob err = %v, want ErrEmptyBlob", err)
		}

		// 4. At 100% quota: 1-byte new blob fails with ErrStorageQuotaExceeded / HTTP 402 and writes 0 disk files.
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "blob_one_byte", []byte("x")); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("1-byte PutBlob at 100%% quota err = %v, want ErrStorageQuotaExceeded", err)
		}
		rec402 := putHTTP("blob_one_byte_http", []byte("x"))
		if rec402.Code != http.StatusPaymentRequired {
			t.Fatalf("HTTP 1-byte PutBlob at 100%% quota status = %d, want 402 (body=%s)", rec402.Code, rec402.Body.String())
		}

		// 5. At 100% quota: idempotent retry of existing blob STILL succeeds (Deduplicated: true / HTTP 200),
		// and conflicting payload STILL fails with ErrBlobConflict / HTTP 409!
		dupRes, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "blob_fill", fillPayload)
		if err != nil || !dupRes.Deduplicated || dupRes.SizeBytes != int64(fillPayloadLen) {
			t.Fatalf("idempotent retry at 100%% quota = (%+v, %v), want Deduplicated=true", dupRes, err)
		}
		recDup := putHTTP("blob_fill", fillPayload)
		if recDup.Code != http.StatusOK {
			t.Fatalf("HTTP idempotent retry at 100%% quota status = %d, want 200", recDup.Code)
		}
		recConflict := putHTTP("blob_fill", []byte("conflict"))
		if recConflict.Code != http.StatusConflict {
			t.Fatalf("HTTP conflicting payload at 100%% quota status = %d, want 409", recConflict.Code)
		}

		// Verify strictly 1 row in sync_blobs and strictly 1 file on disk (0 orphans).
		var rowCount int
		if err := env.db.QueryRow(ctx, `SELECT COUNT(*) FROM sync_blobs WHERE user_id = ?`, reg.User.ID).Scan(&rowCount); err != nil {
			t.Fatalf("count sync_blobs: %v", err)
		}
		vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
		if rowCount != 1 || len(vaultFiles) != 1 {
			t.Fatalf("rows=%d files=%d, want 1/1 (zero leaks)", rowCount, len(vaultFiles))
		}
	})
}

func TestP1_2_OneByteBlobAmplificationBoundedAndLegacyZeroByteRowBilled(t *testing.T) {
	const quotaBytes int64 = 4096
	forEachSyncBackend(t, quotaBytes, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()

		t.Run("one_byte_128B_id_spam_strictly_bounded", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "p12_amp")

			accepted := 0
			rejected := 0
			for i := 0; i < 64; i++ {
				id := strings.Repeat("a", 122) + fmt.Sprintf("_%05d", i) // exact 128B blob_id
				res, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, id, []byte("1"))
				switch {
				case err == nil:
					accepted++
					if res.SizeBytes != 1 {
						t.Fatalf("1-byte PutBlob SizeBytes = %d, want 1", res.SizeBytes)
					}
					if statSz, sErr := env.syncSvc.StatBlob(ctx, reg.User.ID, vaultID, id); sErr != nil || statSz != 1 {
						t.Fatalf("StatBlob(%s) = (%d, %v), want 1", id, statSz, sErr)
					}
				case errors.Is(err, ErrStorageQuotaExceeded):
					rejected++
				default:
					t.Fatalf("1-byte PutBlob #%d unexpected err: %v", i, err)
				}
			}

			// Each 1-byte blob with 128B blob_id + ~25B vault_id bills ~470B -> <= 9 rows in 4096B quota (not 4096 rows!).
			used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID)
			if accepted == 0 || accepted > 12 || rejected == 0 {
				t.Fatalf("1-byte spam accepted=%d rejected=%d (want 1..12 accepted and remaining rejected)", accepted, rejected)
			}
			if used > quotaBytes {
				t.Fatalf("total billed bytes = %d > quota %d", used, quotaBytes)
			}
			vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
			if len(vaultFiles) != accepted {
				t.Fatalf("disk files = %d != accepted rows %d (orphan leak)", len(vaultFiles), accepted)
			}
		})

		t.Run("legacy_zero_byte_row_counted_in_quota_without_migration", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "p12_legacy0")
			legacyBlobID := strings.Repeat("l", 128)
			legacyKey := "sync-blobs/" + strings.Repeat("k", 250)
			if _, err := env.db.Exec(ctx,
				`INSERT INTO sync_blobs (vault_id, blob_id, user_id, size_bytes, storage_key, created_at)
				 VALUES (?, ?, ?, 0, ?, '2026-12-01T00:00:00Z')`,
				vaultID, legacyBlobID, reg.User.ID, legacyKey,
			); err != nil {
				t.Fatalf("seed legacy 0-byte sync_blobs row: %v", err)
			}

			wantLegacyUsed := defaultTestVaultHeaderBytes + int64(len(vaultID)+len(legacyBlobID)+len(legacyKey))
			if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != wantLegacyUsed {
				t.Fatalf("legacy 0-byte row billed usage = %d, want %d", used, wantLegacyUsed)
			}
			// Remaining quota cannot accept a blob that would exceed quotaBytes when combined with the legacy 0-byte row's metadata.
			oversize := bytes.Repeat([]byte("O"), int(quotaBytes-wantLegacyUsed)+1)
			if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "b_over", oversize); !errors.Is(err, ErrStorageQuotaExceeded) {
				t.Fatalf("blob exceeding quota with legacy 0-byte row err = %v, want ErrStorageQuotaExceeded", err)
			}
		})
	})
}

func TestP1_2_ConcurrentZeroByteSmallAndNormalPutBlobStorm(t *testing.T) {
	// Quota allows ~3 small/normal blobs (headers + ~900B headroom).
	// Fire 24 concurrent writers (8 x 0-byte, 8 x 1-byte, 8 x 60-byte) on SQLite + PG17.
	const quotaBytes int64 = 1000
	forEachSyncBackend(t, quotaBytes, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		warmDBPool(ctx, env.db, 20)
		reg, vaultID := registerUserAndVault(t, env, "p12_storm")

		const perClass = 8
		start := make(chan struct{})
		var (
			emptyErrs atomic.Int32
			okWrites  atomic.Int32
			quotaErrs atomic.Int32
			wg        sync.WaitGroup
		)

		for i := 0; i < perClass; i++ {
			wg.Add(3)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, fmt.Sprintf("z_%02d", idx), []byte{})
				if errors.Is(err, ErrEmptyBlob) {
					emptyErrs.Add(1)
				} else {
					t.Errorf("0-byte storm %d err = %v, want ErrEmptyBlob", idx, err)
				}
			}(i)

			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, fmt.Sprintf("s_%02d", idx), []byte("1"))
				switch {
				case err == nil:
					okWrites.Add(1)
				case errors.Is(err, ErrStorageQuotaExceeded):
					quotaErrs.Add(1)
				default:
					t.Errorf("1-byte storm %d unexpected err: %v", idx, err)
				}
			}(i)

			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, fmt.Sprintf("n_%02d", idx), bytes.Repeat([]byte("N"), 60))
				switch {
				case err == nil:
					okWrites.Add(1)
				case errors.Is(err, ErrStorageQuotaExceeded):
					quotaErrs.Add(1)
				default:
					t.Errorf("60-byte storm %d unexpected err: %v", idx, err)
				}
			}(i)
		}

		close(start)
		wg.Wait()

		if emptyErrs.Load() != perClass {
			t.Fatalf("0-byte emptyErrs = %d, want %d", emptyErrs.Load(), perClass)
		}
		if okWrites.Load() == 0 || quotaErrs.Load() == 0 {
			t.Fatalf("expected both committed writes and quota rejections, got ok=%d quotaErrs=%d", okWrites.Load(), quotaErrs.Load())
		}
		used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID)
		if used > quotaBytes {
			t.Fatalf("storm exceeded quota: used=%d > %d", used, quotaBytes)
		}
		var rowCount int
		if err := env.db.QueryRow(ctx, `SELECT COUNT(*) FROM sync_blobs WHERE user_id = ?`, reg.User.ID).Scan(&rowCount); err != nil {
			t.Fatalf("count sync_blobs: %v", err)
		}
		vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
		if int32(rowCount) != okWrites.Load() || len(vaultFiles) != rowCount {
			t.Fatalf("rows=%d files=%d okWrites=%d (must all match with 0 orphans)", rowCount, len(vaultFiles), okWrites.Load())
		}
	})
}

type cancelOnPutBlobStore struct {
	storage.BlobStore
	mu    sync.Mutex
	onPut func(key string)
}

func (c *cancelOnPutBlobStore) Put(ctx context.Context, key string, data []byte) error {
	if err := c.BlobStore.Put(ctx, key, data); err != nil {
		return err
	}
	c.mu.Lock()
	cb := c.onPut
	c.mu.Unlock()
	if cb != nil {
		cb(key)
	}
	return nil
}

func TestP1_2_SyncStoreFailedPutBlobPrunesEmptyPrefixDirs(t *testing.T) {
	const quotaBytes int64 = 4096
	forEachSyncBackend(t, quotaBytes, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		reg, vaultID := registerUserAndVault(t, env, "p12_syncprune")

		// Commit one live blob under prefix "aa".
		liveData := bytes.Repeat([]byte("L"), 80)
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "aa_live", liveData); err != nil {
			t.Fatalf("put live blob: %v", err)
		}

		// Wrap BlobStore so Put writes the file + prefix dirs to disk, then cancels ctx
		// before WithTx commits, deterministically driving cleanupUncommittedBlob -> Delete.
		hooked := &cancelOnPutBlobStore{BlobStore: env.syncSvc.blobs}
		env.syncSvc.blobs = hooked

		for _, bid := range []string{"zz_fail_1", "yy_fail_2", "aa_fail_3"} {
			attemptCtx, cancel := context.WithCancel(ctx)
			var writtenKey string
			hooked.mu.Lock()
			hooked.onPut = func(key string) {
				writtenKey = key
				cancel()
			}
			hooked.mu.Unlock()
			_, err := env.syncSvc.PutBlob(attemptCtx, reg.User.ID, config.PlanFree, vaultID, bid, bytes.Repeat([]byte("X"), 64))
			cancel()
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("PutBlob(%s) err = %v, want context.Canceled", bid, err)
			}
			if writtenKey == "" {
				t.Fatalf("expected PutBlob(%s) to write attempt blob before rollback", bid)
			}
		}

		vaultRoot := filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID)
		var emptyDirs []string
		if err := filepath.WalkDir(vaultRoot, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				if errors.Is(walkErr, os.ErrNotExist) {
					return nil
				}
				return walkErr
			}
			if d.IsDir() {
				entries, readErr := os.ReadDir(p)
				if readErr != nil {
					return readErr
				}
				if len(entries) == 0 {
					rel, _ := filepath.Rel(vaultRoot, p)
					emptyDirs = append(emptyDirs, filepath.ToSlash(rel))
				}
			}
			return nil
		}); err != nil {
			t.Fatalf("walk vault root: %v", err)
		}
		if len(emptyDirs) != 0 {
			t.Fatalf("failed PutBlob rollbacks leaked empty sync-blobs dirs: %v", emptyDirs)
		}

		// Verify live sibling blob in prefix "aa" is 100% intact.
		got, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, "aa_live")
		if err != nil || !bytes.Equal(got, liveData) {
			t.Fatalf("live sibling blob corrupted after sibling rollback prune: err=%v len=%d", err, len(got))
		}
	})
}
