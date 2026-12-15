package localvault

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestVaultStoreNoOpSyncSkipsSQLiteWriteTx(t *testing.T) {
	base := t.TempDir()
	vaultDir := filepath.Join(base, "vault")
	if err := os.MkdirAll(vaultDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 50; i++ {
		body := fmt.Sprintf("# Note %d\n\nBody text with [[note-%02d]] #topic%d\n", i, (i+1)%50, i%5)
		if err := os.WriteFile(filepath.Join(vaultDir, fmt.Sprintf("note-%02d.md", i)), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	dbPath := filepath.Join(base, "index.db")
	store, err := OpenVaultStore(dbPath, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	ctx := context.Background()
	first, err := store.Sync(ctx, "v1", "TestVault", vaultDir, true)
	if err != nil {
		t.Fatal(err)
	}
	if first.NoteCount != 50 || first.FilesIndexed != 50 {
		t.Fatalf("initial sync = %+v", first)
	}

	// Open a second read handle to observe PRAGMA data_version changes.
	observer, err := OpenVaultStore(dbPath, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	defer observer.Close()
	var versionBefore int64
	if err := observer.db.QueryRowContext(ctx, `PRAGMA data_version`).Scan(&versionBefore); err != nil {
		t.Fatal(err)
	}

	now = now.Add(30 * time.Second)
	noop, err := store.Sync(ctx, "v1", "TestVault", vaultDir, false)
	if err != nil {
		t.Fatal(err)
	}
	if noop.FilesIndexed != 0 || noop.FilesRemoved != 0 || noop.NoteCount != 50 || noop.ChunkCount != first.ChunkCount {
		t.Fatalf("unexpected no-op sync result = %+v", noop)
	}
	var versionAfter int64
	if err := observer.db.QueryRowContext(ctx, `PRAGMA data_version`).Scan(&versionAfter); err != nil {
		t.Fatal(err)
	}
	if versionAfter != versionBefore {
		t.Fatalf("no-op sync wrote to SQLite: PRAGMA data_version changed %d -> %d", versionBefore, versionAfter)
	}

	// Concurrent Search during Sync under -race must succeed cleanly.
	rec := VaultRecord{VaultID: "v1", VaultName: "TestVault", RootPath: vaultDir}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 10; i++ {
			if _, err := store.Sync(ctx, "v1", "TestVault", vaultDir, false); err != nil {
				t.Errorf("concurrent Sync %d: %v", i, err)
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			hits, err := store.Search(ctx, rec, SearchRequest{Query: "Body text"}, 10)
			if err != nil || len(hits) == 0 {
				t.Errorf("concurrent Search %d: hits=%d err=%v", i, len(hits), err)
			}
		}
	}()
	wg.Wait()
}

func BenchmarkLocalVaultNoOpSync(b *testing.B) {
	base := b.TempDir()
	vaultDir := filepath.Join(base, "vault")
	if err := os.MkdirAll(vaultDir, 0o700); err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 400; i++ {
		sub := filepath.Join(vaultDir, fmt.Sprintf("folder-%02d", i%10))
		if err := os.MkdirAll(sub, 0o700); err != nil {
			b.Fatal(err)
		}
		notePath := filepath.Join(sub, fmt.Sprintf("note-%04d.md", i))
		body := fmt.Sprintf("# Note %d\n\nSome content referencing [[note-%04d]] #tag%d\n", i, (i+1)%400, i%20)
		if err := os.WriteFile(notePath, []byte(body), 0o600); err != nil {
			b.Fatal(err)
		}
	}
	store, err := OpenVaultStore(filepath.Join(base, "index.db"), nil)
	if err != nil {
		b.Fatal(err)
	}
	defer store.Close()

	ctx := context.Background()
	if _, err := store.Sync(ctx, "v1", "BenchVault", vaultDir, true); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := store.Sync(ctx, "v1", "BenchVault", vaultDir, false)
		if err != nil {
			b.Fatal(err)
		}
		if res.FilesIndexed != 0 || res.FilesRemoved != 0 {
			b.Fatalf("expected no-op sync, got indexed=%d removed=%d", res.FilesIndexed, res.FilesRemoved)
		}
	}
}
