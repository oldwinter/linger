package uiruntime

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func assertNoStrayHintsTempFiles(t *testing.T, wsDir string) {
	t.Helper()
	entries, err := os.ReadDir(wsDir)
	if err != nil {
		t.Fatalf("ReadDir(%s): %v", wsDir, err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatalf("unexpected stray temp file %q in %s", entry.Name(), wsDir)
		}
	}
}

func TestCUAHintsStore_RenameRetryRecoveryExhaustionAndSafety(t *testing.T) {
	t.Parallel()

	errTransient := errors.New("simulated transient sharing violation")
	errFatal := errors.New("simulated fatal io error")

	t.Run("recovers_after_transient_errors_with_bounded_backoff", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		store := NewCUAHintsStore(wsDir)
		wantDelays := []time.Duration{
			2 * time.Millisecond,
			4 * time.Millisecond,
			8 * time.Millisecond,
		}
		var slept []time.Duration
		attempts := 0
		store.retryBackoffs = wantDelays
		store.isRetryableErr = func(err error) bool { return errors.Is(err, errTransient) }
		store.sleepFn = func(d time.Duration) { slept = append(slept, d) }
		store.renameInRoot = func(r *os.Root, oldName, newName string) error {
			attempts++
			if attempts <= 2 {
				return errTransient
			}
			return r.Rename(oldName, newName)
		}

		saved, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Quarterly",
			ConciseHint:        "Click Export CSV",
		}, nil)
		if err != nil {
			t.Fatalf("Remember failed despite transient recovery: %v", err)
		}
		if saved.ID == "" {
			t.Fatalf("expected non-empty saved ID")
		}
		if attempts != 3 {
			t.Fatalf("attempts = %d, want 3", attempts)
		}
		if !slices.Equal(slept, wantDelays[:2]) {
			t.Fatalf("backoff delays = %v, want %v", slept, wantDelays[:2])
		}
		assertCUAHintsFilePrivatePermissions(t, filepath.Join(wsDir, CUAHintsFileName))
		assertNoStrayHintsTempFiles(t, wsDir)

		hints, listErr := store.List()
		if listErr != nil || len(hints) != 1 || hints[0].ID != saved.ID {
			t.Fatalf("List after recovery = %+v, err=%v", hints, listErr)
		}
	})

	t.Run("exhausts_bounded_retries_and_preserves_prior_file", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		store := NewCUAHintsStore(wsDir)
		initial, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Quarterly",
			ConciseHint:        "Initial saved hint",
		}, nil)
		if err != nil {
			t.Fatalf("initial Remember failed: %v", err)
		}

		wantDelays := []time.Duration{
			1 * time.Millisecond,
			2 * time.Millisecond,
			4 * time.Millisecond,
		}
		var slept []time.Duration
		attempts := 0
		store.retryBackoffs = wantDelays
		store.isRetryableErr = func(err error) bool { return errors.Is(err, errTransient) }
		store.sleepFn = func(d time.Duration) { slept = append(slept, d) }
		store.renameInRoot = func(_ *os.Root, _, _ string) error {
			attempts++
			return errTransient
		}

		_, err = store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Quarterly",
			ConciseHint:        "Second hint blocked",
		}, nil)
		if !errors.Is(err, errTransient) {
			t.Fatalf("expected exhausted transient error, got %v", err)
		}
		if attempts != len(wantDelays)+1 {
			t.Fatalf("attempts = %d, want %d", attempts, len(wantDelays)+1)
		}
		if !slices.Equal(slept, wantDelays) {
			t.Fatalf("backoff delays = %v, want %v", slept, wantDelays)
		}
		assertNoStrayHintsTempFiles(t, wsDir)

		hints, listErr := store.List()
		if listErr != nil || len(hints) != 1 || hints[0].ID != initial.ID {
			t.Fatalf("expected original hint preserved after failure, got %+v err=%v", hints, listErr)
		}
	})

	t.Run("does_not_retry_non_transient_error", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		store := NewCUAHintsStore(wsDir)
		attempts := 0
		sleeps := 0
		store.retryBackoffs = []time.Duration{time.Millisecond, 2 * time.Millisecond}
		store.isRetryableErr = func(err error) bool { return errors.Is(err, errTransient) }
		store.sleepFn = func(time.Duration) { sleeps++ }
		store.renameInRoot = func(_ *os.Root, _, _ string) error {
			attempts++
			return errFatal
		}

		_, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Quarterly",
			ConciseHint:        "Non-retryable write",
		}, nil)
		if !errors.Is(err, errFatal) {
			t.Fatalf("expected errFatal, got %v", err)
		}
		if attempts != 1 || sleeps != 0 {
			t.Fatalf("non-transient error retried: attempts=%d sleeps=%d, want 1 and 0", attempts, sleeps)
		}
		assertNoStrayHintsTempFiles(t, wsDir)
	})

	t.Run("aborts_if_target_swapped_to_symlink_during_retry_backoff", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("unprivileged symlink creation requires Developer Mode on Windows")
		}
		wsDir := t.TempDir()
		outsideFile := filepath.Join(t.TempDir(), "escape.json")
		if err := os.WriteFile(outsideFile, []byte(`{"version":1,"hints":[]}`), 0o600); err != nil {
			t.Fatal(err)
		}

		store := NewCUAHintsStore(wsDir)
		attempts := 0
		store.retryBackoffs = []time.Duration{time.Millisecond, time.Millisecond}
		store.isRetryableErr = func(err error) bool { return errors.Is(err, errTransient) }
		store.sleepFn = func(time.Duration) {
			// Simulate an attacker placing a symlink at .linger-cua-hints.json
			// while the store backs off before retrying Rename.
			_ = os.Symlink(outsideFile, filepath.Join(wsDir, CUAHintsFileName))
		}
		store.renameInRoot = func(r *os.Root, oldName, newName string) error {
			attempts++
			if attempts == 1 {
				return errTransient
			}
			return r.Rename(oldName, newName)
		}

		_, err := store.Remember(CUAHintEntry{
			AppBundleID:        "com.acme.bi",
			WindowTitlePattern: "Quarterly",
			ConciseHint:        "Should abort on symlink swap",
		}, nil)
		if !errors.Is(err, ErrCUAHintUnsafePath) {
			t.Fatalf("expected ErrCUAHintUnsafePath on symlink swap during backoff, got %v", err)
		}
		if attempts != 1 {
			t.Fatalf("expected rename not to run after symlink swap, got %d attempts", attempts)
		}
		assertNoStrayHintsTempFiles(t, wsDir)
	})

	t.Run("concurrent_remember_with_retry_hooks_is_race_free", func(t *testing.T) {
		t.Parallel()
		wsDir := t.TempDir()
		const workers = 6
		var wg sync.WaitGroup
		errCh := make(chan error, workers)
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				store := NewCUAHintsStore(wsDir)
				tries := 0
				store.retryBackoffs = []time.Duration{time.Millisecond, time.Millisecond}
				store.isRetryableErr = func(err error) bool { return errors.Is(err, errTransient) }
				store.sleepFn = func(time.Duration) {}
				store.renameInRoot = func(r *os.Root, oldName, newName string) error {
					tries++
					if tries == 1 {
						return errTransient
					}
					return r.Rename(oldName, newName)
				}
				_, err := store.Remember(CUAHintEntry{
					AppBundleID:        "com.acme.bi",
					WindowTitlePattern: "Panel-" + string(rune('A'+idx)),
					ConciseHint:        "Click toolbar button " + string(rune('A'+idx)),
				}, nil)
				if err != nil {
					errCh <- err
				}
			}(i)
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatalf("concurrent Remember failed: %v", err)
		}
		assertCUAHintsFilePrivatePermissions(t, filepath.Join(wsDir, CUAHintsFileName))
		assertNoStrayHintsTempFiles(t, wsDir)
		hints, err := NewCUAHintsStore(wsDir).List()
		if err != nil || len(hints) != workers {
			t.Fatalf("expected %d hints after concurrent writes, got len=%d err=%v", workers, len(hints), err)
		}
	})
}
