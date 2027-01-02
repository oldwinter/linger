//go:build !windows

package provider

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestAntigravityLKGCacheUnixFIFOSymlinkAndReadOnlyDirFallback(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("fifo_executable_fails_closed_without_blocking", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		fifo := filepath.Join(root, "agy")
		if err := unix.Mkfifo(fifo, 0o600); err != nil {
			t.Fatalf("unix.Mkfifo: %v", err)
		}
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

		done := make(chan bool, 1)
		go func() {
			done <- cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: fifo,
				Version:        "1.6.4",
				AccountKeyHash: "acct-hash-alice",
				Models:         sampleEightAntigravityModels(),
			})
		}()
		select {
		case saved := <-done:
			if saved {
				t.Fatal("SaveFromDiagnostic accepted FIFO executable")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("SaveFromDiagnostic blocked on FIFO executable")
		}
	})

	t.Run("symlink_cache_file_or_symlink_state_dir_fails_closed_without_touching_sentinel", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		sentinel := filepath.Join(root, "sentinel.json")
		const sentinelBody = `{"schema_version":1,"entries":{"antigravity":{"key":{"runtime_type":"antigravity","canonical_executable":"/bin/agy","version":"1.6.4","account_key_hash":"acct-a"},"models":[{"id":"m1","label":"M1"}],"observed_at":"2026-12-30T12:00:00Z","expires_at":"2026-12-31T12:00:00Z"}}}`
		if err := os.WriteFile(sentinel, []byte(sentinelBody), 0o600); err != nil {
			t.Fatal(err)
		}

		// 1. Symlinked runtime-catalog-lkg.json file fails closed on loadFromDisk and SaveFromDiagnostic.
		stateDir := filepath.Join(root, "state-file-link")
		if err := os.MkdirAll(stateDir, 0o700); err != nil {
			t.Fatal(err)
		}
		cacheLink := filepath.Join(stateDir, RuntimeCatalogLKGFilename)
		if err := os.Symlink(sentinel, cacheLink); err != nil {
			t.Fatal(err)
		}

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if snap, ok := cache.Snapshot("antigravity"); ok {
			t.Fatalf("loadFromDisk loaded through symlinked cache file: %+v", snap)
		}
		if got, err := os.ReadFile(sentinel); err != nil || string(got) != sentinelBody {
			t.Fatalf("sentinel was modified during symlink loadFromDisk: got=%q err=%v", string(got), err)
		}
		if cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: filepath.Join(root, "agy-missing"),
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("SaveFromDiagnostic succeeded against symlinked cache file")
		}
		if got, err := os.ReadFile(sentinel); err != nil || string(got) != sentinelBody {
			t.Fatalf("sentinel was modified during symlink SaveFromDiagnostic: got=%q err=%v", string(got), err)
		}

		// 2. Symlinked stateDir fails closed on loadFromDisk without following symlink.
		realDir := filepath.Join(root, "real-state-dir")
		if err := os.MkdirAll(realDir, 0o700); err != nil {
			t.Fatal(err)
		}
		realCacheFile := filepath.Join(realDir, RuntimeCatalogLKGFilename)
		if err := os.WriteFile(realCacheFile, []byte(sentinelBody), 0o600); err != nil {
			t.Fatal(err)
		}
		linkStateDir := filepath.Join(root, "link-state-dir")
		if err := os.Symlink(realDir, linkStateDir); err != nil {
			t.Fatal(err)
		}
		linkedCache := NewAntigravityLKGCacheWithClock(linkStateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if snap, ok := linkedCache.Snapshot("antigravity"); ok {
			t.Fatalf("loadFromDisk loaded through symlinked stateDir: %+v", snap)
		}
		if got, err := os.ReadFile(realCacheFile); err != nil || string(got) != sentinelBody {
			t.Fatalf("real cache file behind symlink stateDir was modified: got=%q err=%v", string(got), err)
		}
	})

	t.Run("read_only_parent_dir_purges_via_in_place_empty_v1_overwrite", func(t *testing.T) {
		t.Parallel()
		if os.Geteuid() == 0 {
			t.Skip("root bypasses 0500 directory unlink restrictions")
		}
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "agy-missing")
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("failed to seed Alice LKG")
		}

		// Lock directory to 0500 so unlink/rename fail while file remains 0600 writable.
		if err := os.Chmod(stateDir, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(stateDir, 0o700) })

		cache.Invalidate("antigravity")
		reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if snap, ok := reloaded.Snapshot("antigravity"); ok {
			t.Fatalf("read-only dir Invalidate allowed restart resurrection of Alice: %+v", snap)
		}
	})
}
