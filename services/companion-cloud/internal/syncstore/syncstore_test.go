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
	authSvc.SetScryptCostForTest(128)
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
	t.Parallel()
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
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultID, VaultHeaderRequest{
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
	t.Parallel()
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
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultID, VaultHeaderRequest{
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
	t.Parallel()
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
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultID, VaultHeaderRequest{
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

func TestSnapshotExpiryUsesInstantsAcrossOffsets(t *testing.T) {
	ctx := t.Context()
	svc, authSvc, _, _ := setupSyncTestEnv(t, 0)
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return now })
	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email: "offsets@example.com", Password: "strong-password-123",
	})
	if err != nil {
		t.Fatal(err)
	}
	uid := reg.User.ID
	for _, vault := range []string{"vault_one", "vault_two"} {
		if _, err := svc.PutHeader(ctx, uid, reg.User.Plan, vault, VaultHeaderRequest{WrappedVMKPassphrase: "w", KeyCheck: "k"}); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			id     string
			expiry any
			active bool
		}{
			{"past", "2026-12-13T17:59:59.999999999+08:00", false},
			{"equal", "2026-12-13T18:00:00+08:00", false},
			{"future", "2026-12-13T05:00:01-05:00", true},
			{"nano", "2026-12-13T10:00:00.000000001Z", true},
			{"permanent", nil, true},
		} {
			id := vault + "_" + tc.id
			if _, err := svc.db.Exec(ctx, `INSERT INTO sync_snapshots
				(snapshot_id, vault_id, user_id, server_seq, commit_id, manifest_ciphertext_b64, size_bytes, created_at, expires_at)
				VALUES (?, ?, ?, 1, 'cmt', 'data', 4, ?, ?)`, id, vault, uid, now.Format(time.RFC3339Nano), tc.expiry); err != nil {
				t.Fatal(err)
			}
			got, err := svc.GetSnapshot(ctx, uid, vault, id)
			if tc.active && (err != nil || got == nil) || !tc.active && !errors.Is(err, ErrSnapshotNotFound) {
				t.Errorf("GetSnapshot(%s) active=%t, err=%v", id, tc.active, err)
			}
		}
		list, err := svc.ListSnapshots(ctx, uid, vault)
		if err != nil || len(list) != 3 {
			t.Errorf("ListSnapshots(%s) count=%d, err=%v", vault, len(list), err)
		}
		for _, snap := range list {
			if snap.SnapshotID == vault+"_past" || snap.SnapshotID == vault+"_equal" {
				t.Errorf("listed expired snapshot %s", snap.SnapshotID)
			}
		}
	}
	for _, scope := range []string{"vault_one", ""} {
		if n, err := svc.PruneExpiredSnapshots(ctx, scope); err != nil || n != 2 {
			t.Fatalf("prune %q: count=%d err=%v", scope, n, err)
		}
	}
	for _, vault := range []string{"vault_one", "vault_two"} {
		for _, suffix := range []string{"_future", "_nano", "_permanent"} {
			if _, err := svc.GetSnapshot(ctx, uid, vault, vault+suffix); err != nil {
				t.Errorf("lost active snapshot %s%s: %v", vault, suffix, err)
			}
		}
	}
}

func TestListVaultsDiscoveryAndIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	syncSvc, authSvc, _, _ := setupSyncTestEnv(t, 10*1024*1024)
	baseNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	syncSvc.SetClock(func() time.Time { return baseNow })

	var (
		userA, userB *auth.AuthResponse
		errA, errB   error
		regWG        sync.WaitGroup
	)
	regWG.Add(2)
	go func() {
		defer regWG.Done()
		userA, errA = authSvc.Register(ctx, auth.RegisterRequest{
			Email:    "vault-owner-a@example.com",
			Password: "strong-password-123",
		})
	}()
	go func() {
		defer regWG.Done()
		userB, errB = authSvc.Register(ctx, auth.RegisterRequest{
			Email:    "vault-owner-b@example.com",
			Password: "strong-password-456",
		})
	}()
	regWG.Wait()
	if errA != nil {
		t.Fatalf("register user A: %v", errA)
	}
	if errB != nil {
		t.Fatalf("register user B: %v", errB)
	}

	mux := http.NewServeMux()
	syncSvc.RegisterRoutes(mux, authSvc)

	getVaults := func(token string) []VaultSummary {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/v1/sync/vaults", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /v1/sync/vaults status = %d, body = %s", rec.Code, rec.Body.String())
		}
		var payload struct {
			Vaults []VaultSummary `json:"vaults"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode vaults: %v", err)
		}
		return payload.Vaults
	}

	if got := getVaults(userA.AccessToken); len(got) != 0 {
		t.Fatalf("initial vaults = %+v, want empty", got)
	}

	// User A creates two vaults; vault_active gets a commit so it sorts first.
	if _, err := syncSvc.PutHeader(ctx, userA.User.ID, userA.User.Plan, "cmpv_empty_01", VaultHeaderRequest{
		WrappedVMKRecovery: "wrapped-empty",
		KeyCheck:           "tag-empty",
	}); err != nil {
		t.Fatalf("put header empty: %v", err)
	}
	syncSvc.SetClock(func() time.Time { return baseNow.Add(time.Minute) })
	if _, err := syncSvc.PutHeader(ctx, userA.User.ID, userA.User.Plan, "cmpv_active_02", VaultHeaderRequest{
		WrappedVMKRecovery: "wrapped-active",
		KeyCheck:           "tag-active",
	}); err != nil {
		t.Fatalf("put header active: %v", err)
	}
	if _, _, err := syncSvc.AppendCommit(ctx, userA.User.ID, userA.User.Plan, userA.Device.ID, "cmpv_active_02", AppendCommitRequest{
		ExpectedParentCommitID: "",
		CommitID:               "cmt_active_1",
		CiphertextCommit:       "Y210MQ",
	}); err != nil {
		t.Fatalf("append commit: %v", err)
	}

	// User B creates its own vault -> strict isolation across users.
	if _, err := syncSvc.PutHeader(ctx, userB.User.ID, userB.User.Plan, "cmpv_user_b", VaultHeaderRequest{
		WrappedVMKRecovery: "wrapped-b",
		KeyCheck:           "tag-b",
	}); err != nil {
		t.Fatalf("put header user B: %v", err)
	}

	vaultsA := getVaults(userA.AccessToken)
	if len(vaultsA) != 2 {
		t.Fatalf("user A vaults len = %d, want 2: %+v", len(vaultsA), vaultsA)
	}
	if vaultsA[0].VaultID != "cmpv_active_02" || vaultsA[0].HeadServerSeq != 1 || vaultsA[0].HeadCommitID != "cmt_active_1" {
		t.Fatalf("primary vault = %+v, want cmpv_active_02 with seq=1", vaultsA[0])
	}
	if vaultsA[1].VaultID != "cmpv_empty_01" {
		t.Fatalf("secondary vault = %+v, want cmpv_empty_01", vaultsA[1])
	}

	vaultsB := getVaults(userB.AccessToken)
	if len(vaultsB) != 1 || vaultsB[0].VaultID != "cmpv_user_b" {
		t.Fatalf("user B vaults = %+v, want only cmpv_user_b", vaultsB)
	}
}

func TestAppendCommitBillsBlobRefsAndGetSnapshotEnforcesExpiry(t *testing.T) {
	ctx := context.Background()
	syncSvc, authSvc, _, _ := setupSyncTestEnv(t, 1024)
	baseNow := time.Date(2026, 12, 27, 1, 0, 0, 0, time.UTC)
	syncSvc.SetClock(func() time.Time { return baseNow })

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "chaos-sync@example.com",
		Password: "strong-password-123",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	vaultID := "vault_quota_exp_01"
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultID, VaultHeaderRequest{
		HeaderVersion:        1,
		WrappedVMKPassphrase: "w",
		WrappedVMKRecovery:   "r",
		KeyCheck:             "k",
	}); err != nil {
		t.Fatalf("put header: %v", err)
	}

	// 1. Oversized/malformed blob_ref entry must be rejected (never persisted unvalidated).
	if _, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
		ExpectedParentCommitID: "",
		CommitID:               "cmt_bad_ref",
		CiphertextCommit:       "AAAA",
		BlobRefs:               []string{strings.Repeat("a", 1024*1024)},
	}); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("expected ErrInvalidIdentifier for 1 MiB blob_ref, got %v", err)
	}

	// 2. Valid blob_refs whose serialized blob_refs_json exceeds the 1024B quota must fail with ErrStorageQuotaExceeded.
	largeValidRefs := make([]string, 30)
	for i := range largeValidRefs {
		largeValidRefs[i] = strings.Repeat("b", 60) + string(rune('a'+(i%26))) + string(rune('0'+(i/26)))
	}
	if _, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
		ExpectedParentCommitID: "",
		CommitID:               "cmt_refs_over_quota",
		CiphertextCommit:       "AAAA",
		BlobRefs:               largeValidRefs,
	}); !errors.Is(err, ErrStorageQuotaExceeded) {
		t.Fatalf("expected ErrStorageQuotaExceeded for valid blob_refs exceeding quota, got %v", err)
	}

	// 3. Valid small commit bills blob_refs_json bytes into SizeBytes.
	rec, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
		ExpectedParentCommitID: "",
		CommitID:               "cmt_small_1",
		CiphertextCommit:       "AAAA",
		BlobRefs:               []string{"blob_ref_0001", "blob_ref_0002"},
	})
	if err != nil {
		t.Fatalf("append small commit: %v", err)
	}
	wantMinSize := int64(len("AAAA") + len(`["blob_ref_0001","blob_ref_0002"]`))
	if rec.SizeBytes < wantMinSize {
		t.Fatalf("commit SizeBytes = %d, want >= %d (must bill blob_refs_json)", rec.SizeBytes, wantMinSize)
	}

	// 4. GetSnapshot must enforce expires_at > now consistently with ListSnapshots (even before PruneExpiredSnapshots runs).
	snap, err := syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
		ServerSeq:          1,
		CommitID:           "cmt_small_1",
		ManifestCiphertext: "secret-manifest",
	})
	if err != nil {
		t.Fatalf("create snapshot: %v", err)
	}
	if got, err := syncSvc.GetSnapshot(ctx, reg.User.ID, vaultID, snap.SnapshotID); err != nil || got.ManifestCiphertext != "secret-manifest" {
		t.Fatalf("active GetSnapshot failed: got=%+v err=%v", got, err)
	}

	// Advance clock +30 days past free plan's 7-day retention without pruning.
	syncSvc.SetClock(func() time.Time { return baseNow.Add(30 * 24 * time.Hour) })
	listed, err := syncSvc.ListSnapshots(ctx, reg.User.ID, vaultID)
	if err != nil || len(listed) != 0 {
		t.Fatalf("ListSnapshots after +30d = %d (%v), want 0", len(listed), err)
	}
	if got, err := syncSvc.GetSnapshot(ctx, reg.User.ID, vaultID, snap.SnapshotID); !errors.Is(err, ErrSnapshotNotFound) {
		t.Fatalf("expired GetSnapshot returned got=%+v err=%v, want ErrSnapshotNotFound", got, err)
	}
}
