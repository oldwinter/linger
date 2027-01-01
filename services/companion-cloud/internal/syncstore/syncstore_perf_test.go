package syncstore

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func setupSyncBenchEnv(tb testing.TB) (*Service, *auth.Service) {
	tb.Helper()
	ctx := context.Background()
	root := tb.TempDir()
	dbPath := filepath.Join(root, "companion.db")
	blobRoot := filepath.Join(root, "blobs")

	db, err := storage.Open(ctx, "sqlite://"+dbPath)
	if err != nil {
		tb.Fatalf("open sqlite: %v", err)
	}
	tb.Cleanup(func() { _ = db.Close() })
	if err := db.Migrate(ctx); err != nil {
		tb.Fatalf("migrate: %v", err)
	}
	blobs, err := storage.NewLocalBlobStore(blobRoot)
	if err != nil {
		tb.Fatalf("new local blob store: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeSelfHosted
	authSvc := auth.NewService(db, cfg)
	syncSvc := NewService(db, blobs, cfg)
	return syncSvc, authSvc
}

func TestMissingBlobs2000OrderPreservationAndDeduplication(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	syncSvc, authSvc := setupSyncBenchEnv(t)

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "order-sync@example.com",
		Password: "order-password-1234",
	})
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	const vaultID = "vault_order_01"
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultID, VaultHeaderRequest{
		HeaderVersion:        1,
		WrappedVMKPassphrase: "wrapped-pass",
		WrappedVMKRecovery:   "wrapped-rec",
		KeyCheck:             "key-check",
	}); err != nil {
		t.Fatalf("put header: %v", err)
	}

	// Build 2000 input IDs in deliberately scrambled order with duplicates and whitespace.
	// Seed every 3rd unique ID in sync_blobs.
	const totalInput = 2000
	input := make([]string, 0, totalInput)
	var wantPresent, wantMissing []string
	seeded := make(map[string]bool)
	seen := make(map[string]bool)

	for i := 0; i < totalInput; i++ {
		idx := (i * 797) % 1600 // deterministic scramble creating ~400 duplicates across chunks
		id := fmt.Sprintf("blob_%04d_ord", idx)
		raw := id
		if i%11 == 0 {
			raw = "  " + id + "  "
		}
		input = append(input, raw)
		if seen[id] {
			continue
		}
		seen[id] = true
		if idx%3 == 0 {
			seeded[id] = true
			wantPresent = append(wantPresent, id)
		} else {
			wantMissing = append(wantMissing, id)
		}
	}

	if err := syncSvc.db.WithTx(ctx, func(tx *storage.Tx) error {
		for id := range seeded {
			if _, err := tx.Exec(ctx,
				`INSERT INTO sync_blobs (vault_id, blob_id, user_id, size_bytes, storage_key, created_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
				vaultID, id, reg.User.ID, 64, vaultID+"/"+id, "2026-12-15T00:00:00Z",
			); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("seed blobs: %v", err)
	}

	res, err := syncSvc.MissingBlobs(ctx, reg.User.ID, vaultID, input)
	if err != nil {
		t.Fatalf("MissingBlobs 2000: %v", err)
	}
	if !slices.Equal(res.Present, wantPresent) {
		t.Fatalf("Present order/contents mismatch: got len=%d want len=%d", len(res.Present), len(wantPresent))
	}
	if !slices.Equal(res.Missing, wantMissing) {
		t.Fatalf("Missing order/contents mismatch: got len=%d want len=%d", len(res.Missing), len(wantMissing))
	}

	// Empty list returns non-nil empty slices.
	emptyRes, err := syncSvc.MissingBlobs(ctx, reg.User.ID, vaultID, []string{})
	if err != nil || emptyRes.Missing == nil || emptyRes.Present == nil || len(emptyRes.Missing) != 0 || len(emptyRes.Present) != 0 {
		t.Fatalf("unexpected empty MissingBlobs result: %+v, err=%v", emptyRes, err)
	}

	// Invalid ID fails fast with ErrInvalidIdentifier.
	if _, err := syncSvc.MissingBlobs(ctx, reg.User.ID, vaultID, []string{"blob_0000_ord", "../bad"}); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("expected ErrInvalidIdentifier, got %v", err)
	}

	// Exceeding 2000 IDs is rejected.
	if _, err := syncSvc.MissingBlobs(ctx, reg.User.ID, vaultID, make([]string, 2001)); err == nil {
		t.Fatal("expected error for >2000 blob_ids")
	}
}

func BenchmarkMissingBlobs2000(b *testing.B) {
	ctx := context.Background()
	syncSvc, authSvc := setupSyncBenchEnv(b)

	reg, err := authSvc.Register(ctx, auth.RegisterRequest{
		Email:    "bench-sync@example.com",
		Password: "bench-password-1234",
	})
	if err != nil {
		b.Fatalf("register: %v", err)
	}
	const vaultID = "vault_bench_01"
	if _, err := syncSvc.PutHeader(ctx, reg.User.ID, reg.User.Plan, vaultID, VaultHeaderRequest{
		HeaderVersion:        1,
		WrappedVMKPassphrase: "wrapped-pass",
		WrappedVMKRecovery:   "wrapped-rec",
		KeyCheck:             "key-check",
	}); err != nil {
		b.Fatalf("put header: %v", err)
	}

	const total = 2000
	blobIDs := make([]string, total)
	if err := syncSvc.db.WithTx(ctx, func(tx *storage.Tx) error {
		for i := 0; i < total; i++ {
			id := fmt.Sprintf("blob_%04d_aabbccdd", i)
			blobIDs[i] = id
			if i%2 == 0 {
				if _, err := tx.Exec(ctx,
					`INSERT INTO sync_blobs (vault_id, blob_id, user_id, size_bytes, storage_key, created_at)
					 VALUES (?, ?, ?, ?, ?, ?)`,
					vaultID, id, reg.User.ID, 128, "vault_bench_01/"+id, "2026-12-15T00:00:00Z",
				); err != nil {
					return err
				}
			}
		}
		return nil
	}); err != nil {
		b.Fatalf("seed blobs: %v", err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := syncSvc.MissingBlobs(ctx, reg.User.ID, vaultID, blobIDs)
		if err != nil {
			b.Fatalf("MissingBlobs: %v", err)
		}
		if len(res.Present) != 1000 || len(res.Missing) != 1000 {
			b.Fatalf("unexpected split: present=%d missing=%d", len(res.Present), len(res.Missing))
		}
	}
}
