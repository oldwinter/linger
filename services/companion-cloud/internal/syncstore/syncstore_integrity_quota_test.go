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
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

type hookedBlobStore struct {
	storage.BlobStore
	mu       sync.Mutex
	onPut    func(ctx context.Context, key string, data []byte) error
	onDelete func(ctx context.Context, key string) error
}

func (h *hookedBlobStore) Put(ctx context.Context, key string, data []byte) error {
	h.mu.Lock()
	cb := h.onPut
	h.mu.Unlock()
	if cb != nil {
		return cb(ctx, key, data)
	}
	return h.BlobStore.Put(ctx, key, data)
}

func (h *hookedBlobStore) Delete(ctx context.Context, key string) error {
	h.mu.Lock()
	cb := h.onDelete
	h.mu.Unlock()
	if cb != nil {
		return cb(ctx, key)
	}
	return h.BlobStore.Delete(ctx, key)
}

type syncTestEnv struct {
	db       *storage.DB
	syncSvc  *Service
	authSvc  *auth.Service
	blobRoot string
	driver   storage.Driver
}

func testPostgresURL() string {
	for _, envKey := range []string{"COMPANION_CLOUD_TEST_PG_URL", "TEST_POSTGRES_URL", "DATABASE_URL"} {
		v := strings.TrimSpace(os.Getenv(envKey))
		lower := strings.ToLower(v)
		if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
			return v
		}
	}
	return ""
}

func forEachSyncBackend(t *testing.T, storageQuota int64, fn func(t *testing.T, env *syncTestEnv)) {
	t.Helper()
	t.Run("sqlite", func(t *testing.T) {
		env := newSyncTestEnvWithDriver(t, storage.DriverSQLite, "", storageQuota)
		fn(t, env)
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := testPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		env := newSyncTestEnvWithDriver(t, storage.DriverPostgres, pgURL, storageQuota)
		fn(t, env)
	})
}

func newSyncTestEnvWithDriver(t *testing.T, driver storage.Driver, pgURL string, storageQuota int64) *syncTestEnv {
	t.Helper()
	ctx := context.Background()
	root := t.TempDir()
	blobRoot := filepath.Join(root, "blobs")

	var dsn string
	if driver == storage.DriverPostgres {
		dsn = pgURL
	} else {
		dsn = "sqlite://" + filepath.Join(root, "companion.db")
	}

	db, err := storage.Open(ctx, dsn)
	if err != nil {
		t.Fatalf("open %s: %v", driver, err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate %s: %v", driver, err)
	}

	blobs, err := storage.NewLocalBlobStore(blobRoot)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	if storageQuota >= 0 {
		q := cfg.Quotas[config.PlanFree]
		q.StorageQuotaBytes = storageQuota
		cfg.Quotas[config.PlanFree] = q
	}
	authSvc := auth.NewService(db, cfg)
	authSvc.SetScryptCostForTest(128)
	syncSvc := NewService(db, blobs, cfg)

	return &syncTestEnv{
		db:       db,
		syncSvc:  syncSvc,
		authSvc:  authSvc,
		blobRoot: blobRoot,
		driver:   driver,
	}
}

func registerUserAndVault(t *testing.T, env *syncTestEnv, tag string) (*auth.AuthResponse, string) {
	t.Helper()
	ctx := context.Background()
	randSuffix, err := randomHexID("")
	if err != nil {
		t.Fatalf("random suffix: %v", err)
	}
	email := fmt.Sprintf("%s-%s@example.test", tag, randSuffix)
	reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
		Email:    email,
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register %s: %v", email, err)
	}
	vaultID := fmt.Sprintf("vault_%s_%s", tag, randSuffix[:12])
	if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultID, VaultHeaderRequest{
		HeaderVersion:        1,
		WrappedVMKPassphrase: "wrapped-pass",
		WrappedVMKRecovery:   "wrapped-rec",
		KeyCheck:             "key-check",
	}); err != nil {
		t.Fatalf("put header %s: %v", vaultID, err)
	}
	return reg, vaultID
}

// defaultTestVaultHeaderBytes matches the persisted byte length of the header
// written by registerUserAndVault ("{}" + "wrapped-pass" + "wrapped-rec" + "key-check").
const defaultTestVaultHeaderBytes int64 = 2 + 12 + 11 + 9

func warmDBPool(ctx context.Context, db *storage.DB, conns int) {
	if db.Driver() != storage.DriverPostgres {
		return
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < conns; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			var one int
			_ = db.QueryRow(ctx, `SELECT 1`).Scan(&one)
		}()
	}
	close(start)
	wg.Wait()
}

func countFilesUnder(t *testing.T, dir string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if errors.Is(walkErr, os.ErrNotExist) {
				return nil
			}
			return walkErr
		}
		if !d.IsDir() {
			rel, relErr := filepath.Rel(dir, path)
			if relErr != nil {
				return relErr
			}
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", dir, err)
	}
	return files
}

func totalUserStorageBytes(t *testing.T, ctx context.Context, db *storage.DB, userID string) int64 {
	t.Helper()
	var vaultBytes, blobBytes, commitBytes, snapBytes int64
	if err := db.QueryRow(ctx, vaultHeaderBytesQuery(db.Driver()), userID).Scan(&vaultBytes); err != nil {
		t.Fatalf("sum sync_vaults: %v", err)
	}
	if err := db.QueryRow(ctx, `SELECT COALESCE(SUM(size_bytes), 0) FROM sync_blobs WHERE user_id = ?`, userID).Scan(&blobBytes); err != nil {
		t.Fatalf("sum sync_blobs: %v", err)
	}
	if err := db.QueryRow(ctx,
		`SELECT COALESCE(SUM(c.size_bytes), 0)
		 FROM sync_commits c
		 JOIN sync_vaults v ON v.vault_id = c.vault_id
		 WHERE v.user_id = ?`, userID,
	).Scan(&commitBytes); err != nil {
		t.Fatalf("sum sync_commits: %v", err)
	}
	if err := db.QueryRow(ctx, `SELECT COALESCE(SUM(size_bytes), 0) FROM sync_snapshots WHERE user_id = ?`, userID).Scan(&snapBytes); err != nil {
		t.Fatalf("sum sync_snapshots: %v", err)
	}
	return vaultBytes + blobBytes + commitBytes + snapBytes
}

func TestPutBlob4A_ConcurrentOverwriteConflictAndIdempotentDedup(t *testing.T) {
	forEachSyncBackend(t, 1024*1024, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()

		t.Run("concurrent_different_length_conflict", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4a_diff_len")
			orig := bytes.Repeat([]byte("A"), 68)
			corrupt := []byte("CORRUPTED_SHORT")

			inner := env.syncSvc.blobs
			t.Cleanup(func() { env.syncSvc.blobs = inner })

			var putCount atomic.Int32
			bothInPut := make(chan struct{})
			releaseB := make(chan struct{})
			env.syncSvc.blobs = &hookedBlobStore{
				BlobStore: inner,
				onPut: func(ctx context.Context, key string, data []byte) error {
					if putCount.Add(1) == 2 {
						close(bothInPut)
					}
					<-bothInPut
					if bytes.Equal(data, corrupt) {
						<-releaseB
					}
					return inner.Put(ctx, key, data)
				},
			}

			var (
				wg         sync.WaitGroup
				resA, resB *PutBlobResult
				errA, errB error
			)
			wg.Add(2)
			go func() {
				defer wg.Done()
				resA, errA = env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_shared_1", orig)
				close(releaseB)
			}()
			go func() {
				defer wg.Done()
				resB, errB = env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_shared_1", corrupt)
			}()
			wg.Wait()

			if errA != nil || resA == nil || resA.Deduplicated || resA.SizeBytes != int64(len(orig)) {
				t.Fatalf("expected winner A to succeed cleanly, got resA=%+v errA=%v", resA, errA)
			}
			if !errors.Is(errB, ErrBlobConflict) || resB != nil {
				t.Fatalf("expected conflicting upload B to fail with ErrBlobConflict, got resB=%+v errB=%v", resB, errB)
			}

			statSize, err := env.syncSvc.StatBlob(ctx, reg.User.ID, vaultID, "blob_shared_1")
			if err != nil || statSize != int64(len(orig)) {
				t.Fatalf("StatBlob = %d, %v; want %d", statSize, err, len(orig))
			}
			gotBytes, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, "blob_shared_1")
			if err != nil || !bytes.Equal(gotBytes, orig) {
				t.Fatalf("GetBlob mismatch: len=%d err=%v (want exact orig len=%d)", len(gotBytes), err, len(orig))
			}

			vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
			if len(vaultFiles) != 1 {
				t.Fatalf("expected exactly 1 committed blob file (zero orphans), found %d: %v", len(vaultFiles), vaultFiles)
			}
		})

		t.Run("concurrent_same_length_different_bytes_conflict", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4a_same_len")
			orig := bytes.Repeat([]byte("A"), 68)
			tampered := bytes.Repeat([]byte("A"), 67)
			tampered = append(tampered, 'B')

			inner := env.syncSvc.blobs
			t.Cleanup(func() { env.syncSvc.blobs = inner })

			var putCount atomic.Int32
			bothWrote := make(chan struct{})
			env.syncSvc.blobs = &hookedBlobStore{
				BlobStore: inner,
				onPut: func(ctx context.Context, key string, data []byte) error {
					if err := inner.Put(ctx, key, data); err != nil {
						return err
					}
					if putCount.Add(1) == 2 {
						close(bothWrote)
					}
					<-bothWrote
					return nil
				},
			}

			var (
				wg         sync.WaitGroup
				resA, resB *PutBlobResult
				errA, errB error
			)
			wg.Add(2)
			go func() {
				defer wg.Done()
				resA, errA = env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_same_len", orig)
			}()
			go func() {
				defer wg.Done()
				resB, errB = env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_same_len", tampered)
			}()
			wg.Wait()

			var (
				winnerPayload []byte
				winnerRes     *PutBlobResult
				loserErr      error
			)
			switch {
			case errA == nil && errors.Is(errB, ErrBlobConflict):
				winnerPayload, winnerRes, loserErr = orig, resA, errB
			case errB == nil && errors.Is(errA, ErrBlobConflict):
				winnerPayload, winnerRes, loserErr = tampered, resB, errA
			default:
				t.Fatalf("expected exactly one winner and one ErrBlobConflict, got A=(%+v, %v) B=(%+v, %v)", resA, errA, resB, errB)
			}
			if winnerRes.Deduplicated || winnerRes.SizeBytes != int64(len(winnerPayload)) || !errors.Is(loserErr, ErrBlobConflict) {
				t.Fatalf("unexpected race outcome: winner=%+v loserErr=%v", winnerRes, loserErr)
			}
			gotBytes, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, "blob_same_len")
			if err != nil || !bytes.Equal(gotBytes, winnerPayload) {
				t.Fatalf("committed bytes altered: err=%v got=%q", err, gotBytes)
			}
			vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
			if len(vaultFiles) != 1 {
				t.Fatalf("expected 1 blob file after same-length conflict, found %d: %v", len(vaultFiles), vaultFiles)
			}
		})

		t.Run("concurrent_identical_bytes_dedup_cleans_orphan", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4a_dedup")
			payload := bytes.Repeat([]byte("D"), 68)

			inner := env.syncSvc.blobs
			t.Cleanup(func() { env.syncSvc.blobs = inner })

			var putCount atomic.Int32
			bothWrote := make(chan struct{})
			env.syncSvc.blobs = &hookedBlobStore{
				BlobStore: inner,
				onPut: func(ctx context.Context, key string, data []byte) error {
					if err := inner.Put(ctx, key, data); err != nil {
						return err
					}
					if putCount.Add(1) == 2 {
						close(bothWrote)
					}
					<-bothWrote
					return nil
				},
			}

			var (
				wg         sync.WaitGroup
				resA, resB *PutBlobResult
				errA, errB error
			)
			wg.Add(2)
			go func() {
				defer wg.Done()
				resA, errA = env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_dup_1", payload)
			}()
			go func() {
				defer wg.Done()
				resB, errB = env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_dup_1", payload)
			}()
			wg.Wait()

			if errA != nil || errB != nil {
				t.Fatalf("identical concurrent PutBlob errors: errA=%v errB=%v", errA, errB)
			}
			if resA.Deduplicated == resB.Deduplicated {
				t.Fatalf("expected exactly one created and one deduplicated result, got A=%+v B=%+v", resA, resB)
			}
			if resA.SizeBytes != int64(len(payload)) || resB.SizeBytes != int64(len(payload)) {
				t.Fatalf("unexpected sizes: A=%+v B=%+v", resA, resB)
			}
			got, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, "blob_dup_1")
			if err != nil || !bytes.Equal(got, payload) {
				t.Fatalf("GetBlob after concurrent dedup: len=%d err=%v", len(got), err)
			}
			vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
			if len(vaultFiles) != 1 {
				t.Fatalf("expected 1 blob file (unused duplicate attempt cleaned up), found %d: %v", len(vaultFiles), vaultFiles)
			}
			if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != defaultTestVaultHeaderBytes+int64(len(payload)) {
				t.Fatalf("storage usage = %d, want %d", used, defaultTestVaultHeaderBytes+int64(len(payload)))
			}
		})
	})

	// Retry at 100% quota must deduplicate identical bytes and return ErrBlobConflict for mismatched bytes.
	forEachSyncBackend(t, defaultTestVaultHeaderBytes+68, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		reg, vaultID := registerUserAndVault(t, env, "4a_full_quota")
		payload := bytes.Repeat([]byte("Q"), 68)

		res1, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_full", payload)
		if err != nil || res1.Deduplicated {
			t.Fatalf("initial put at exact quota: res=%+v err=%v", res1, err)
		}
		resDup, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_full", payload)
		if err != nil || !resDup.Deduplicated || resDup.SizeBytes != 68 {
			t.Fatalf("idempotent retry at 100%% quota should deduplicate, got res=%+v err=%v", resDup, err)
		}
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_full", bytes.Repeat([]byte("Z"), 68)); !errors.Is(err, ErrBlobConflict) {
			t.Fatalf("mismatched same-size retry at 100%% quota err = %v, want ErrBlobConflict", err)
		}
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_full", []byte("short")); !errors.Is(err, ErrBlobConflict) {
			t.Fatalf("mismatched different-size retry at 100%% quota err = %v, want ErrBlobConflict", err)
		}
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_new", []byte("x")); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("new blob at 100%% quota err = %v, want ErrStorageQuotaExceeded", err)
		}
	})
}

func TestPutBlob4B_QuotaRollbackNeverDeletesCommittedBlob(t *testing.T) {
	forEachSyncBackend(t, defaultTestVaultHeaderBytes+100, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()

		t.Run("quota_rollback_preserves_concurrent_committed_blob", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4b_rollback")
			inner := env.syncSvc.blobs
			t.Cleanup(func() { env.syncSvc.blobs = inner })

			var (
				u1Key          string
				u2Key          string
				keyMu          sync.Mutex
				u1PutDone      = make(chan struct{})
				u1ResumeToTx   = make(chan struct{})
				u1AtDelete     = make(chan struct{})
				u1ResumeDelete = make(chan struct{})
			)
			env.syncSvc.blobs = &hookedBlobStore{
				BlobStore: inner,
				onPut: func(ctx context.Context, key string, data []byte) error {
					if err := inner.Put(ctx, key, data); err != nil {
						return err
					}
					switch len(data) {
					case 80:
						keyMu.Lock()
						u1Key = key
						keyMu.Unlock()
						close(u1PutDone)
						<-u1ResumeToTx
					case 30:
						keyMu.Lock()
						u2Key = key
						keyMu.Unlock()
					}
					return nil
				},
				onDelete: func(ctx context.Context, key string) error {
					close(u1AtDelete)
					<-u1ResumeDelete
					return inner.Delete(ctx, key)
				},
			}

			var (
				u1Err error
				wg    sync.WaitGroup
			)
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, u1Err = env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_target", bytes.Repeat([]byte("X"), 80))
			}()

			// Wait until Upload 1 wrote its exclusive attempt key, then consume 40B quota so Upload 1 fails inside WithTx.
			<-u1PutDone
			if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_filler", bytes.Repeat([]byte("F"), 40)); err != nil {
				t.Fatalf("put filler: %v", err)
			}
			close(u1ResumeToTx)

			// Pause Upload 1 right before rollback Delete, commit valid 30B Upload 2 under the SAME (vaultID, blobID).
			<-u1AtDelete
			u2Payload := bytes.Repeat([]byte("V"), 30)
			res2, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_target", u2Payload)
			if err != nil || res2.Deduplicated || res2.SizeBytes != 30 {
				t.Fatalf("put u2: res=%+v err=%v", res2, err)
			}
			close(u1ResumeDelete)
			wg.Wait()

			if !errors.Is(u1Err, ErrStorageQuotaExceeded) {
				t.Fatalf("u1 err = %v, want ErrStorageQuotaExceeded", u1Err)
			}

			missing, err := env.syncSvc.MissingBlobs(ctx, reg.User.ID, vaultID, []string{"blob_target"})
			if err != nil || len(missing.Missing) != 0 || len(missing.Present) != 1 {
				t.Fatalf("MissingBlobs = %+v, err=%v", missing, err)
			}
			statSize, err := env.syncSvc.StatBlob(ctx, reg.User.ID, vaultID, "blob_target")
			if err != nil || statSize != 30 {
				t.Fatalf("StatBlob = %d, %v; want 30", statSize, err)
			}
			got, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, "blob_target")
			if err != nil || !bytes.Equal(got, u2Payload) {
				t.Fatalf("GetBlob after u1 rollback: err=%v len=%d (want exact 30B u2Payload)", err, len(got))
			}

			keyMu.Lock()
			k1, k2 := u1Key, u2Key
			keyMu.Unlock()
			if k1 == "" || k2 == "" || k1 == k2 {
				t.Fatalf("expected distinct attempt keys, got u1=%q u2=%q", k1, k2)
			}
			if exists, err := inner.Exists(ctx, k1); err != nil || exists {
				t.Fatalf("u1 orphan key still exists: exists=%v err=%v", exists, err)
			}
			if exists, err := inner.Exists(ctx, k2); err != nil || !exists {
				t.Fatalf("u2 committed key missing: exists=%v err=%v", exists, err)
			}
			vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
			if len(vaultFiles) != 2 {
				t.Fatalf("expected exactly 2 committed blob files (filler + target), found %d: %v", len(vaultFiles), vaultFiles)
			}
		})

		t.Run("canceled_context_cleans_uncommitted_attempt_key", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4b_cancel")
			inner := env.syncSvc.blobs
			t.Cleanup(func() { env.syncSvc.blobs = inner })

			reqCtx, cancel := context.WithCancel(ctx)
			defer cancel()

			var (
				attemptKey   string
				cleanupValid atomic.Bool
			)
			env.syncSvc.blobs = &hookedBlobStore{
				BlobStore: inner,
				onPut: func(ctx context.Context, key string, data []byte) error {
					if err := inner.Put(ctx, key, data); err != nil {
						return err
					}
					attemptKey = key
					cancel()
					return nil
				},
				onDelete: func(delCtx context.Context, key string) error {
					if deadline, ok := delCtx.Deadline(); ok && delCtx.Err() == nil && time.Until(deadline) <= blobCleanupTimeout+time.Second {
						cleanupValid.Store(true)
					}
					return inner.Delete(delCtx, key)
				},
			}

			_, err := env.syncSvc.PutBlob(reqCtx, reg.User.ID, reg.User.Plan, vaultID, "blob_canceled", bytes.Repeat([]byte("C"), 40))
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("expected context.Canceled, got %v", err)
			}
			if !cleanupValid.Load() {
				t.Fatal("expected rollback cleanup to run with active bounded context.WithoutCancel")
			}
			if attemptKey == "" {
				t.Fatal("expected attemptKey to be recorded")
			}
			if exists, err := inner.Exists(ctx, attemptKey); err != nil || exists {
				t.Fatalf("canceled upload attempt key leaked: exists=%v err=%v", exists, err)
			}
		})
	})
}

func TestQuota4C_ConcurrentSerializationStrictEnforcement(t *testing.T) {
	forEachSyncBackend(t, defaultTestVaultHeaderBytes+100, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		warmDBPool(ctx, env.db, 16)

		t.Run("concurrent_create_snapshot", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4c_snap")
			const workers = 12
			start := make(chan struct{})
			var (
				succeeded atomic.Int32
				quotaErrs atomic.Int32
				wg        sync.WaitGroup
			)
			for i := 0; i < workers; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					<-start
					_, err := env.syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
						ServerSeq:          int64(idx + 1),
						CommitID:           fmt.Sprintf("cmt_snap_%02d", idx),
						ManifestCiphertext: strings.Repeat("M", 60),
					})
					switch {
					case err == nil:
						succeeded.Add(1)
					case errors.Is(err, ErrStorageQuotaExceeded):
						quotaErrs.Add(1)
					default:
						t.Errorf("worker %d unexpected error: %v", idx, err)
					}
				}(i)
			}
			close(start)
			wg.Wait()

			wantUsed := defaultTestVaultHeaderBytes + int64(len("cmt_snap_00")+60)
			used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID)
			if succeeded.Load() != 1 || quotaErrs.Load() != workers-1 || used != wantUsed {
				t.Fatalf("CreateSnapshot race: succeeded=%d quotaErrs=%d used=%d (want 1/%d/%d)", succeeded.Load(), quotaErrs.Load(), used, workers-1, wantUsed)
			}
		})

		t.Run("concurrent_put_blob", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4c_blob")
			const workers = 12
			start := make(chan struct{})
			var (
				succeeded atomic.Int32
				quotaErrs atomic.Int32
				wg        sync.WaitGroup
			)
			for i := 0; i < workers; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					<-start
					payload := bytes.Repeat([]byte{byte('a' + idx)}, 60)
					_, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, fmt.Sprintf("blob_%02d", idx), payload)
					switch {
					case err == nil:
						succeeded.Add(1)
					case errors.Is(err, ErrStorageQuotaExceeded):
						quotaErrs.Add(1)
					default:
						t.Errorf("blob worker %d unexpected error: %v", idx, err)
					}
				}(i)
			}
			close(start)
			wg.Wait()

			wantUsed := defaultTestVaultHeaderBytes + 60
			used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID)
			if succeeded.Load() != 1 || quotaErrs.Load() != workers-1 || used != wantUsed {
				t.Fatalf("PutBlob race: succeeded=%d quotaErrs=%d used=%d (want 1/%d/%d)", succeeded.Load(), quotaErrs.Load(), used, workers-1, wantUsed)
			}
			vaultFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID), vaultID))
			if len(vaultFiles) != 1 {
				t.Fatalf("expected exactly 1 committed blob file (all rejected attempt keys cleaned up), found %d: %v", len(vaultFiles), vaultFiles)
			}
		})

		t.Run("append_commit_with_snapshot_meta_bills_both_rows", func(t *testing.T) {
			reg, vaultID := registerUserAndVault(t, env, "4c_cmt_snapmeta")
			// Commit ciphertext (10B) + blob_refs ("[]", 2B) + device_id + commit_id + snapshot_meta (50B)
			// PLUS sync_snapshots row exceeds the remaining 100B quota!
			meta := json.RawMessage(`{"note":"` + strings.Repeat("S", 39) + `"}`) // 50 bytes
			_, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
				ExpectedParentCommitID: "",
				CommitID:               "cmt_meta_over",
				CiphertextCommit:       strings.Repeat("A", 10),
				SnapshotMeta:           meta,
			})
			if !errors.Is(err, ErrStorageQuotaExceeded) {
				t.Fatalf("expected ErrStorageQuotaExceeded when commit+snapshot_meta exceeds quota, got %v", err)
			}
			if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != defaultTestVaultHeaderBytes {
				t.Fatalf("usage after rejected commit = %d, want %d", used, defaultTestVaultHeaderBytes)
			}
		})
	})

	// Multi-vault AppendCommit concurrency: 10 vault headers (34B + 9*4B = 70B) + 140B headroom = 210B quota;
	// each commit (~95B including device_id + commit_id) fits once, never twice.
	forEachSyncBackend(t, defaultTestVaultHeaderBytes+9*4+140, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		warmDBPool(ctx, env.db, 16)
		const quotaLimit = defaultTestVaultHeaderBytes + 9*4 + 140

		t.Run("concurrent_append_commit_multi_vault", func(t *testing.T) {
			reg, vault0 := registerUserAndVault(t, env, "4c_cmt")
			const workers = 10
			vaults := make([]string, workers)
			vaults[0] = vault0
			for i := 1; i < workers; i++ {
				vid := fmt.Sprintf("%s_extra_%d", vault0, i)
				if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vid, VaultHeaderRequest{
					WrappedVMKPassphrase: "w",
					KeyCheck:             "k",
				}); err != nil {
					t.Fatalf("put header %s: %v", vid, err)
				}
				vaults[i] = vid
			}

			start := make(chan struct{})
			var (
				succeeded atomic.Int32
				quotaErrs atomic.Int32
				wg        sync.WaitGroup
			)
			for i := 0; i < workers; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					<-start
					_, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaults[idx], AppendCommitRequest{
						ExpectedParentCommitID: "",
						CommitID:               fmt.Sprintf("cmt_%d", idx),
						CiphertextCommit:       strings.Repeat("C", 60),
					})
					switch {
					case err == nil:
						succeeded.Add(1)
					case errors.Is(err, ErrStorageQuotaExceeded):
						quotaErrs.Add(1)
					default:
						t.Errorf("commit worker %d unexpected error: %v", idx, err)
					}
				}(i)
			}
			close(start)
			wg.Wait()

			used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID)
			if succeeded.Load() != 1 || quotaErrs.Load() != workers-1 || used > quotaLimit {
				t.Fatalf("AppendCommit race: succeeded=%d quotaErrs=%d used=%d (want 1/%d and <=%d)", succeeded.Load(), quotaErrs.Load(), used, workers-1, quotaLimit)
			}
		})
	})

	// Mixed concurrent PutBlob + CreateSnapshot + AppendCommit across multiple vaults of the same user.
	const mixedHeaderBytes = defaultTestVaultHeaderBytes + 4
	const mixedQuota = mixedHeaderBytes + 150
	forEachSyncBackend(t, mixedQuota, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		warmDBPool(ctx, env.db, 20)

		reg, vaultA := registerUserAndVault(t, env, "4c_mixed")
		vaultB := vaultA + "_b"
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultB, VaultHeaderRequest{
			WrappedVMKPassphrase: "w",
			KeyCheck:             "k",
		}); err != nil {
			t.Fatalf("put header vaultB: %v", err)
		}

		const perKind = 5
		start := make(chan struct{})
		var (
			blobOK   atomic.Int32
			snapOK   atomic.Int32
			commitOK atomic.Int32
			wg       sync.WaitGroup
		)

		for i := 0; i < perKind; i++ {
			vid := vaultA
			if i%2 == 1 {
				vid = vaultB
			}
			wg.Add(3)
			go func(idx int, targetVault string) {
				defer wg.Done()
				<-start
				_, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, targetVault, fmt.Sprintf("mix_blob_%d", idx), bytes.Repeat([]byte("B"), 50))
				if err == nil {
					blobOK.Add(1)
				} else if !errors.Is(err, ErrStorageQuotaExceeded) {
					t.Errorf("mixed PutBlob %d unexpected err: %v", idx, err)
				}
			}(i, vid)

			go func(idx int, targetVault string) {
				defer wg.Done()
				<-start
				_, err := env.syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, targetVault, CreateSnapshotRequest{
					ServerSeq:          int64(idx + 1),
					CommitID:           fmt.Sprintf("mix_snap_cmt_%d", idx),
					ManifestCiphertext: strings.Repeat("S", 50),
				})
				if err == nil {
					snapOK.Add(1)
				} else if !errors.Is(err, ErrStorageQuotaExceeded) {
					t.Errorf("mixed CreateSnapshot %d unexpected err: %v", idx, err)
				}
			}(i, vid)

			go func(idx int, targetVault string) {
				defer wg.Done()
				<-start
				_, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, targetVault, AppendCommitRequest{
					ExpectedParentCommitID: "",
					CommitID:               fmt.Sprintf("mix_cmt_%d", idx),
					CiphertextCommit:       strings.Repeat("K", 48), // +2B "[]" + ids
				})
				var conflict *CommitConflictError
				switch {
				case err == nil:
					commitOK.Add(1)
				case errors.Is(err, ErrStorageQuotaExceeded), errors.As(err, &conflict):
				default:
					t.Errorf("mixed AppendCommit %d unexpected err: %v", idx, err)
				}
			}(i, vid)
		}
		close(start)
		wg.Wait()

		used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID)
		if used > mixedQuota {
			t.Fatalf("mixed concurrent writers bypassed %dB quota: used=%d (blobOK=%d snapOK=%d commitOK=%d)", mixedQuota, used, blobOK.Load(), snapOK.Load(), commitOK.Load())
		}
		if used <= mixedHeaderBytes {
			t.Fatalf("expected at least one mixed concurrent writer to succeed beyond %dB headers, got used=%d", mixedHeaderBytes, used)
		}
		userBlobFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs", userStorageScope(reg.User.ID)))
		if int32(len(userBlobFiles)) != blobOK.Load() {
			t.Fatalf("blob file count = %d, want %d (zero leaked orphan attempt files)", len(userBlobFiles), blobOK.Load())
		}
	})
}

func TestPutBlobLegacyStorageKeyBackwardCompatibility(t *testing.T) {
	forEachSyncBackend(t, 1024*1024, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		reg, vaultID := registerUserAndVault(t, env, "legacy_compat")
		blobID := "legacy_blob_01"
		legacyKey := "sync/" + vaultID + "/le/" + blobID
		legacyPayload := []byte("legacy-e2ee-ciphertext-payload-v1")

		// Seed pre-existing legacy storage object and DB row.
		if err := env.syncSvc.blobs.Put(ctx, legacyKey, legacyPayload); err != nil {
			t.Fatalf("seed legacy blob file: %v", err)
		}
		if _, err := env.db.Exec(ctx,
			`INSERT INTO sync_blobs (vault_id, blob_id, user_id, size_bytes, storage_key, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			vaultID, blobID, reg.User.ID, int64(len(legacyPayload)), legacyKey, "2026-12-01T00:00:00Z",
		); err != nil {
			t.Fatalf("seed legacy sync_blobs row: %v", err)
		}

		// GetBlob and StatBlob read legacy storage_key seamlessly.
		got, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, blobID)
		if err != nil || !bytes.Equal(got, legacyPayload) {
			t.Fatalf("GetBlob legacy = (%q, %v)", got, err)
		}
		sz, err := env.syncSvc.StatBlob(ctx, reg.User.ID, vaultID, blobID)
		if err != nil || sz != int64(len(legacyPayload)) {
			t.Fatalf("StatBlob legacy = (%d, %v)", sz, err)
		}

		// PutBlob with identical bytes deduplicates against legacy row without creating new objects.
		resDup, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, blobID, legacyPayload)
		if err != nil || !resDup.Deduplicated || resDup.SizeBytes != int64(len(legacyPayload)) {
			t.Fatalf("PutBlob identical on legacy row = (%+v, %v)", resDup, err)
		}

		// PutBlob with different bytes (both different length and same length) fails with ErrBlobConflict.
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, blobID, []byte("short")); !errors.Is(err, ErrBlobConflict) {
			t.Fatalf("PutBlob different length on legacy row = %v, want ErrBlobConflict", err)
		}
		sameLenDiff := bytes.Repeat([]byte("Z"), len(legacyPayload))
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, blobID, sameLenDiff); !errors.Is(err, ErrBlobConflict) {
			t.Fatalf("PutBlob same length different bytes on legacy row = %v, want ErrBlobConflict", err)
		}

		// Legacy file must remain 100% intact and zero new objects created under sync-blobs/.
		gotAfter, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, blobID)
		if err != nil || !bytes.Equal(gotAfter, legacyPayload) {
			t.Fatalf("legacy blob corrupted: (%q, %v)", gotAfter, err)
		}
		if newFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs")); len(newFiles) != 0 {
			t.Fatalf("expected 0 new files under sync-blobs for legacy fast-path checks, got %v", newFiles)
		}

		// Concurrent race where a legacy row appears between fast-path and WithTx.
		raceBlobID := "legacy_race_02"
		raceLegacyKey := "sync/" + vaultID + "/le/" + raceBlobID
		racePayload := []byte("legacy-race-ciphertext-payload-02")
		inner := env.syncSvc.blobs
		t.Cleanup(func() { env.syncSvc.blobs = inner })

		var injected atomic.Bool
		env.syncSvc.blobs = &hookedBlobStore{
			BlobStore: inner,
			onPut: func(ctx context.Context, key string, data []byte) error {
				if err := inner.Put(ctx, key, data); err != nil {
					return err
				}
				if injected.CompareAndSwap(false, true) {
					if err := inner.Put(ctx, raceLegacyKey, racePayload); err != nil {
						return err
					}
					if _, err := env.db.Exec(ctx,
						`INSERT INTO sync_blobs (vault_id, blob_id, user_id, size_bytes, storage_key, created_at)
						 VALUES (?, ?, ?, ?, ?, ?)`,
						vaultID, raceBlobID, reg.User.ID, int64(len(racePayload)), raceLegacyKey, "2026-12-01T00:00:00Z",
					); err != nil {
						return err
					}
				}
				return nil
			},
		}

		// First attempt races with different same-length bytes -> ErrBlobConflict and attempt key cleaned up.
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, raceBlobID, bytes.Repeat([]byte("M"), len(racePayload))); !errors.Is(err, ErrBlobConflict) {
			t.Fatalf("legacy race conflict = %v, want ErrBlobConflict", err)
		}
		if newFiles := countFilesUnder(t, filepath.Join(env.blobRoot, "sync-blobs")); len(newFiles) != 0 {
			t.Fatalf("expected 0 leaked attempt files after legacy race conflict, got %v", newFiles)
		}
		// Identical bytes against that same legacy row -> Deduplicated: true.
		resRaceDup, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, raceBlobID, racePayload)
		if err != nil || !resRaceDup.Deduplicated {
			t.Fatalf("legacy race identical dedup = (%+v, %v)", resRaceDup, err)
		}

		// Legacy rows cascade cleanly on vault deletion and legacy storage objects remain deletable.
		if _, err := env.db.Exec(ctx, `DELETE FROM sync_vaults WHERE vault_id = ?`, vaultID); err != nil {
			t.Fatalf("delete vault: %v", err)
		}
		if _, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, blobID); !errors.Is(err, ErrVaultNotFound) {
			t.Fatalf("GetBlob after vault delete = %v, want ErrVaultNotFound", err)
		}
		if err := inner.Delete(ctx, legacyKey); err != nil {
			t.Fatalf("delete legacy storage object: %v", err)
		}
		if exists, err := inner.Exists(ctx, legacyKey); err != nil || exists {
			t.Fatalf("legacy storage object still exists after delete: exists=%v err=%v", exists, err)
		}
	})
}

func TestPutBlobS3BackendIntegrityAndRollback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	var (
		mu      sync.Mutex
		objects = map[string][]byte{}
		puts    int
		deletes int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodPut:
			var buf bytes.Buffer
			_, _ = buf.ReadFrom(r.Body)
			objects[r.URL.Path] = buf.Bytes()
			puts++
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			data, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			delete(objects, r.URL.Path)
			deletes++
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	s3Store, err := storage.NewS3BlobStore(config.S3Config{
		Endpoint:        srv.URL,
		Region:          "auto",
		Bucket:          "sync-bucket",
		Prefix:          "env",
		AccessKeyID:     "ak",
		SecretAccessKey: "sk",
		ForcePathStyle:  true,
	}, srv.Client())
	if err != nil {
		t.Fatalf("new s3 store: %v", err)
	}

	env := newSyncTestEnvWithDriver(t, storage.DriverSQLite, "", 100)
	env.syncSvc.blobs = s3Store
	reg, vaultID := registerUserAndVault(t, env, "s3_integrity")

	payload := bytes.Repeat([]byte("S"), 60)
	res1, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "s3_blob_1", payload)
	if err != nil || res1.Deduplicated {
		t.Fatalf("s3 initial put: res=%+v err=%v", res1, err)
	}

	// Identical retry deduplicates without an extra S3 PUT.
	resDup, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "s3_blob_1", payload)
	if err != nil || !resDup.Deduplicated {
		t.Fatalf("s3 dedup put: res=%+v err=%v", resDup, err)
	}
	mu.Lock()
	putsAfterDup := puts
	mu.Unlock()
	if putsAfterDup != 1 {
		t.Fatalf("expected 1 S3 PUT after fast-path dedup, got %d", putsAfterDup)
	}

	// Conflicting upload returns ErrBlobConflict and leaves the single S3 object untouched.
	if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "s3_blob_1", bytes.Repeat([]byte("X"), 60)); !errors.Is(err, ErrBlobConflict) {
		t.Fatalf("s3 conflict put err = %v, want ErrBlobConflict", err)
	}

	// Over-quota upload fails and never leaves an orphan S3 object.
	if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "s3_blob_2", bytes.Repeat([]byte("O"), 60)); !errors.Is(err, ErrStorageQuotaExceeded) {
		t.Fatalf("s3 quota put err = %v, want ErrStorageQuotaExceeded", err)
	}

	got, err := env.syncSvc.GetBlob(ctx, reg.User.ID, vaultID, "s3_blob_1")
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("s3 GetBlob mismatch: len=%d err=%v", len(got), err)
	}
	mu.Lock()
	objCount := len(objects)
	mu.Unlock()
	if objCount != 1 {
		t.Fatalf("expected exactly 1 object in S3 bucket, got %d", objCount)
	}
}

func TestPutBlobTenantIsolationHTTP409AndFailClosed(t *testing.T) {
	forEachSyncBackend(t, 200, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		userA, vaultA := registerUserAndVault(t, env, "iso_a")
		userB, vaultB := registerUserAndVault(t, env, "iso_b")

		mux := http.NewServeMux()
		env.syncSvc.RegisterRoutes(mux, env.authSvc)

		putHTTP := func(token, vaultID, blobID string, body []byte) *httptest.ResponseRecorder {
			t.Helper()
			req := httptest.NewRequest(http.MethodPut, "/v1/sync/vaults/"+vaultID+"/blobs/"+blobID, bytes.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+token)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			return rec
		}

		payload := bytes.Repeat([]byte("E"), 120)

		// 1. User A initial upload -> 201 Created.
		r1 := putHTTP(userA.AccessToken, vaultA, "shared_id", payload)
		if r1.Code != http.StatusCreated {
			t.Fatalf("initial PUT status = %d, want 201 (body=%s)", r1.Code, r1.Body.String())
		}

		// 2. User A identical retry -> 200 OK (deduplicated).
		r2 := putHTTP(userA.AccessToken, vaultA, "shared_id", payload)
		if r2.Code != http.StatusOK {
			t.Fatalf("idempotent PUT status = %d, want 200 (body=%s)", r2.Code, r2.Body.String())
		}

		// 3. User A conflicting payload (different length & same length) -> 409 Conflict BLOB_CONFLICT.
		for _, conflictBody := range [][]byte{[]byte("short-tamper"), bytes.Repeat([]byte("T"), 120)} {
			rc := putHTTP(userA.AccessToken, vaultA, "shared_id", conflictBody)
			if rc.Code != http.StatusConflict {
				t.Fatalf("conflict PUT status = %d, want 409 (body=%s)", rc.Code, rc.Body.String())
			}
			var errEnv struct {
				Code  string `json:"code"`
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rc.Body.Bytes(), &errEnv); err != nil {
				t.Fatalf("decode 409 body: %v", err)
			}
			if errEnv.Code != "BLOB_CONFLICT" || errEnv.Error.Code != "BLOB_CONFLICT" {
				t.Fatalf("unexpected 409 code payload: %+v", errEnv)
			}
		}

		// 4. User B uploads IDENTICAL blob_id & payload into vaultB -> 201 Created with disjoint tenant key & quota.
		rB := putHTTP(userB.AccessToken, vaultB, "shared_id", payload)
		if rB.Code != http.StatusCreated {
			t.Fatalf("User B PUT status = %d, want 201 (body=%s)", rB.Code, rB.Body.String())
		}
		var keyA, keyB string
		if err := env.db.QueryRow(ctx, `SELECT storage_key FROM sync_blobs WHERE vault_id = ? AND blob_id = ?`, vaultA, "shared_id").Scan(&keyA); err != nil {
			t.Fatalf("query keyA: %v", err)
		}
		if err := env.db.QueryRow(ctx, `SELECT storage_key FROM sync_blobs WHERE vault_id = ? AND blob_id = ?`, vaultB, "shared_id").Scan(&keyB); err != nil {
			t.Fatalf("query keyB: %v", err)
		}
		if keyA == keyB || !strings.HasPrefix(keyA, "sync-blobs/"+userStorageScope(userA.User.ID)+"/") || !strings.HasPrefix(keyB, "sync-blobs/"+userStorageScope(userB.User.ID)+"/") {
			t.Fatalf("tenant key isolation violated: keyA=%q keyB=%q", keyA, keyB)
		}

		// 5. Cross-tenant probe: User B attempting to touch User A's vault fails closed with 404.
		rCross := putHTTP(userB.AccessToken, vaultA, "shared_id", []byte("cross-tenant-overwrite"))
		if rCross.Code != http.StatusNotFound {
			t.Fatalf("cross-tenant PUT status = %d, want 404 (body=%s)", rCross.Code, rCross.Body.String())
		}
		if _, err := env.syncSvc.CreateSnapshot(ctx, userB.User.ID, config.PlanFree, vaultA, CreateSnapshotRequest{
			ServerSeq: 1, CommitID: "c1", ManifestCiphertext: "x",
		}); !errors.Is(err, ErrVaultNotFound) {
			t.Fatalf("cross-tenant CreateSnapshot err = %v, want ErrVaultNotFound", err)
		}
		if _, _, err := env.syncSvc.AppendCommit(ctx, userB.User.ID, config.PlanFree, userB.Device.ID, vaultA, AppendCommitRequest{
			CommitID: "c1", CiphertextCommit: "x",
		}); !errors.Is(err, ErrVaultNotFound) {
			t.Fatalf("cross-tenant AppendCommit err = %v, want ErrVaultNotFound", err)
		}

		// 6. Missing/deleted user fails closed on every write path.
		if _, err := env.syncSvc.PutBlob(ctx, "usr_nonexistent", config.PlanFree, vaultA, "b_ghost", []byte("x")); !errors.Is(err, ErrVaultNotFound) {
			t.Fatalf("missing user PutBlob err = %v, want ErrVaultNotFound", err)
		}
		if _, err := env.syncSvc.CreateSnapshot(ctx, "usr_nonexistent", config.PlanFree, vaultA, CreateSnapshotRequest{
			ServerSeq: 1, CommitID: "c1", ManifestCiphertext: "x",
		}); !errors.Is(err, ErrVaultNotFound) {
			t.Fatalf("missing user CreateSnapshot err = %v, want ErrVaultNotFound", err)
		}
		if _, _, err := env.syncSvc.AppendCommit(ctx, "usr_nonexistent", config.PlanFree, "dev_ghost", vaultA, AppendCommitRequest{
			CommitID: "c1", CiphertextCommit: "x",
		}); !errors.Is(err, ErrVaultNotFound) {
			t.Fatalf("missing user AppendCommit err = %v, want ErrVaultNotFound", err)
		}

		// 7. User A's committed ciphertext and HEAD Content-Length remain completely intact.
		headReq := httptest.NewRequest(http.MethodHead, "/v1/sync/vaults/"+vaultA+"/blobs/shared_id", nil)
		headReq.Header.Set("Authorization", "Bearer "+userA.AccessToken)
		headRec := httptest.NewRecorder()
		mux.ServeHTTP(headRec, headReq)
		if headRec.Code != http.StatusOK || headRec.Header().Get("Content-Length") != "120" {
			t.Fatalf("HEAD status=%d Content-Length=%q, want 200 / 120", headRec.Code, headRec.Header().Get("Content-Length"))
		}
		getReq := httptest.NewRequest(http.MethodGet, "/v1/sync/vaults/"+vaultA+"/blobs/shared_id", nil)
		getReq.Header.Set("Authorization", "Bearer "+userA.AccessToken)
		getRec := httptest.NewRecorder()
		mux.ServeHTTP(getRec, getReq)
		if getRec.Code != http.StatusOK || !bytes.Equal(getRec.Body.Bytes(), payload) {
			t.Fatalf("GET after conflicts status=%d len=%d", getRec.Code, getRec.Body.Len())
		}

		// 8. Closed DB (simulated lock/query failure) must fail closed on every quota writer.
		if err := env.db.Close(); err != nil {
			t.Fatalf("close db: %v", err)
		}
		if _, err := env.syncSvc.PutBlob(ctx, userA.User.ID, config.PlanFree, vaultA, "b_closed", []byte("x")); err == nil {
			t.Fatal("expected PutBlob on closed DB to fail closed")
		}
		if _, err := env.syncSvc.CreateSnapshot(ctx, userA.User.ID, config.PlanFree, vaultA, CreateSnapshotRequest{
			ServerSeq: 9, CommitID: "c_closed", ManifestCiphertext: "x",
		}); err == nil {
			t.Fatal("expected CreateSnapshot on closed DB to fail closed")
		}
		if _, _, err := env.syncSvc.AppendCommit(ctx, userA.User.ID, config.PlanFree, userA.Device.ID, vaultA, AppendCommitRequest{
			CommitID: "c_closed", CiphertextCommit: "x",
		}); err == nil {
			t.Fatal("expected AppendCommit on closed DB to fail closed")
		}
	})
}
