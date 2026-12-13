package syncstore

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func setupSyncTestEnv(t *testing.T, storageQuota int64) (*Service, *auth.Service, string, string) {
	t.Helper()
	ctx := context.Background()
	root := t.TempDir()
	dbPath := filepath.Join(root, "companion.db")
	blobRoot := filepath.Join(root, "blobs")

	db, err := storage.Open(ctx, "sqlite://"+dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	blobs, err := storage.NewLocalBlobStore(blobRoot)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	if storageQuota > 0 {
		q := cfg.Quotas[config.PlanFree]
		q.StorageQuotaBytes = storageQuota
		cfg.Quotas[config.PlanFree] = q
	}
	authSvc := auth.NewService(db, cfg)
	syncSvc := NewService(db, blobs, cfg)
	return syncSvc, authSvc, dbPath, blobRoot
}

func encryptAESGCM(t *testing.T, key, plaintext []byte) []byte {
	t.Helper()
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatalf("new cipher: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("new gcm: %v", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		t.Fatalf("rand nonce: %v", err)
	}
	return gcm.Seal(nonce, nonce, plaintext, nil)
}

func TestZeroPlaintextInSQLiteAndBlobDisk(t *testing.T) {
	ctx := context.Background()
	syncSvc, authSvc, dbPath, blobRoot := setupSyncTestEnv(t, 10*1024*1024)

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "zk@example.com",
		Password: "zero-knowledge-password",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	vmk := make([]byte, 32)
	if _, err := rand.Read(vmk); err != nil {
		t.Fatalf("rand vmk: %v", err)
	}

	secretNotePlaintext := []byte("TOP_SECRET_JOURNAL_CANARY_8842_NEVER_STORE_IN_PLAINTEXT")
	secretCommitPlaintext := []byte("COMMIT_DIFF_CANARY_9917_CONFIDENTIAL_MEMORY_ENTRY")

	wrappedVMK := encryptAESGCM(t, vmk, []byte("vmk-payload"))
	encryptedBlob := encryptAESGCM(t, vmk, secretNotePlaintext)
	encryptedCommit := encryptAESGCM(t, vmk, secretCommitPlaintext)
	encryptedSnap := encryptAESGCM(t, vmk, []byte("SNAPSHOT_MANIFEST_CANARY_7731"))

	vaultID := "vault_zk_01"
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, vaultID, VaultHeaderRequest{
		HeaderVersion:        1,
		KDFParams:            json.RawMessage(`{"alg":"argon2id","m":65536,"t":3,"p":1}`),
		WrappedVMKPassphrase: base64.RawURLEncoding.EncodeToString(wrappedVMK),
		WrappedVMKRecovery:   base64.RawURLEncoding.EncodeToString(wrappedVMK),
		KeyCheck:             base64.RawURLEncoding.EncodeToString(encryptAESGCM(t, vmk, []byte("check"))),
	}); err != nil {
		t.Fatalf("put header: %v", err)
	}

	if _, err := syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "blob_a1", encryptedBlob); err != nil {
		t.Fatalf("put blob: %v", err)
	}
	if _, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, reg.User.Plan, reg.Device.ID, vaultID, AppendCommitRequest{
		ExpectedParentCommitID: "",
		CommitID:               "cmt_1",
		DeviceID:               reg.Device.ID,
		CiphertextCommit:       base64.RawURLEncoding.EncodeToString(encryptedCommit),
		BlobRefs:               []string{"blob_a1"},
		SnapshotMeta:           json.RawMessage(`{"ciphertext":"` + base64.RawURLEncoding.EncodeToString(encryptedSnap) + `"}`),
	}); err != nil {
		t.Fatalf("append commit: %v", err)
	}

	// Flush WAL checkpoint so all pages are also materialized in the SQLite file.
	if _, err := syncSvc.db.Exec(ctx, `PRAGMA wal_checkpoint(TRUNCATE);`); err != nil {
		t.Fatalf("wal checkpoint: %v", err)
	}

	canaries := [][]byte{
		[]byte("TOP_SECRET_JOURNAL_CANARY_8842"),
		[]byte("COMMIT_DIFF_CANARY_9917"),
		[]byte("SNAPSHOT_MANIFEST_CANARY_7731"),
	}

	// Scan SQLite DB file and any WAL/SHM sidecars.
	for _, suffix := range []string{"", "-wal", "-shm"} {
		data, err := os.ReadFile(dbPath + suffix)
		if err != nil {
			continue
		}
		for _, canary := range canaries {
			if bytes.Contains(data, canary) {
				t.Fatalf("found plaintext canary %q inside sqlite file %s", canary, dbPath+suffix)
			}
		}
	}

	// Scan every blob file on disk.
	blobFileCount := 0
	err = filepath.WalkDir(blobRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		blobFileCount++
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, canary := range canaries {
			if bytes.Contains(data, canary) {
				t.Fatalf("found plaintext canary %q inside blob file %s", canary, path)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk blob dir: %v", err)
	}
	if blobFileCount == 0 {
		t.Fatal("expected at least one encrypted blob file on disk")
	}
}

func TestCASConcurrencyConflictRetryMergeAndQuota(t *testing.T) {
	ctx := context.Background()
	syncSvc, authSvc, _, _ := setupSyncTestEnv(t, 2048)

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "cas@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	vaultID := "vault_cas_01"
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, vaultID, VaultHeaderRequest{
		HeaderVersion:        1,
		WrappedVMKPassphrase: "wrapped-pass",
		WrappedVMKRecovery:   "wrapped-rec",
		KeyCheck:             "check-tag",
	}); err != nil {
		t.Fatalf("put header: %v", err)
	}

	// Deduplication + missing blobs check.
	if _, err := syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "b1", bytes.Repeat([]byte{0xab}, 512)); err != nil {
		t.Fatalf("put b1: %v", err)
	}
	resDup, err := syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "b1", bytes.Repeat([]byte{0xab}, 512))
	if err != nil || !resDup.Deduplicated {
		t.Fatalf("expected deduplicated put, got %+v, %v", resDup, err)
	}
	missingRes, err := syncSvc.MissingBlobs(ctx, reg.User.ID, vaultID, []string{"b1", "b2", "b3"})
	if err != nil || len(missingRes.Missing) != 2 || len(missingRes.Present) != 1 {
		t.Fatalf("unexpected missing blobs response: %+v, %v", missingRes, err)
	}

	// Quota exceeded check (2048 byte cap; 512 used; adding 1600 must fail with ErrStorageQuotaExceeded).
	if _, err := syncSvc.PutBlob(ctx, reg.User.ID, reg.User.Plan, vaultID, "b_big", bytes.Repeat([]byte{0xcd}, 1600)); !errors.Is(err, ErrStorageQuotaExceeded) {
		t.Fatalf("expected ErrStorageQuotaExceeded, got %v", err)
	}

	// Initial commit cmt_1 succeeds at server_seq=1.
	c1, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, reg.User.Plan, reg.Device.ID, vaultID, AppendCommitRequest{
		ExpectedParentCommitID: "",
		CommitID:               "cmt_1",
		CiphertextCommit:       "Y210MQ",
	})
	if err != nil || c1.ServerSeq != 1 {
		t.Fatalf("append cmt_1: %+v, %v", c1, err)
	}

	// Concurrent race: 2 devices try to commit with parent cmt_1 simultaneously.
	// Strictly 1 wins at server_seq=2; the loser gets CommitConflictError with head_commit_id and missing commits.
	var (
		wg        sync.WaitGroup
		winners   atomic.Int32
		conflicts atomic.Int32
		loserErr  *CommitConflictError
		errMu     sync.Mutex
		start     = make(chan struct{})
	)
	for _, cid := range []string{"cmt_2a", "cmt_2b"} {
		wg.Add(1)
		go func(commitID string) {
			defer wg.Done()
			<-start
			rec, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, reg.User.Plan, reg.Device.ID, vaultID, AppendCommitRequest{
				ExpectedParentCommitID: "cmt_1",
				CommitID:               commitID,
				CiphertextCommit:       "Y210Mg",
			})
			if err == nil && rec.ServerSeq == 2 {
				winners.Add(1)
				return
			}
			var conflict *CommitConflictError
			if errors.As(err, &conflict) {
				conflicts.Add(1)
				errMu.Lock()
				loserErr = conflict
				errMu.Unlock()
				return
			}
			t.Errorf("unexpected commit race outcome for %s: %v", commitID, err)
		}(cid)
	}
	close(start)
	wg.Wait()

	if winners.Load() != 1 || conflicts.Load() != 1 {
		t.Fatalf("race winners=%d conflicts=%d, want 1/1", winners.Load(), conflicts.Load())
	}
	if loserErr == nil || loserErr.HeadServerSeq != 2 || len(loserErr.Commits) != 1 || loserErr.Commits[0].ServerSeq != 2 {
		t.Fatalf("conflict payload missing head or delta commits: %+v", loserErr)
	}

	// Loser retries merged commit referencing conflict.HeadCommitID -> succeeds at server_seq=3!
	c3, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, reg.User.Plan, reg.Device.ID, vaultID, AppendCommitRequest{
		ExpectedParentCommitID: loserErr.HeadCommitID,
		CommitID:               "cmt_3_merged",
		CiphertextCommit:       "Y210Mw",
	})
	if err != nil || c3.ServerSeq != 3 {
		t.Fatalf("retry merged commit failed: %+v, %v", c3, err)
	}
}

func TestSnapshotTimelineAndRetentionPrune(t *testing.T) {
	ctx := context.Background()
	syncSvc, authSvc, _, _ := setupSyncTestEnv(t, 10*1024*1024)
	baseNow := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	syncSvc.SetClock(func() time.Time { return baseNow })

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "snap@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	vaultID := "vault_snap_01"
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, vaultID, VaultHeaderRequest{
		WrappedVMKPassphrase: "w",
		KeyCheck:             "k",
	}); err != nil {
		t.Fatalf("put header: %v", err)
	}

	if _, err := syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
		ServerSeq:          1,
		CommitID:           "cmt_1",
		ManifestCiphertext: "ZW5jX3NuYXBfMQ",
	}); err != nil {
		t.Fatalf("create snapshot: %v", err)
	}

	snaps, err := syncSvc.ListSnapshots(ctx, reg.User.ID, vaultID)
	if err != nil || len(snaps) != 1 {
		t.Fatalf("expected 1 active snapshot, got %d (%v)", len(snaps), err)
	}

	// Advance past free plan's 7-day retention window -> prune deletes it.
	syncSvc.SetClock(func() time.Time { return baseNow.Add(8 * 24 * time.Hour) })
	pruned, err := syncSvc.PruneExpiredSnapshots(ctx, vaultID)
	if err != nil || pruned != 1 {
		t.Fatalf("pruned = %d, %v; want 1", pruned, err)
	}
	snaps, err = syncSvc.ListSnapshots(ctx, reg.User.ID, vaultID)
	if err != nil || len(snaps) != 0 {
		t.Fatalf("expected 0 snapshots after prune, got %d (%v)", len(snaps), err)
	}
}
