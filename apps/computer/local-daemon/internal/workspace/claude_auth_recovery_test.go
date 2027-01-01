package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const hostClaudeFixture = `{"claudeAiOauth":{"accessToken":"host","refreshToken":"host-refresh","expiresAt":4102444800000}}`
const refreshedClaudeFixture = `{"claudeAiOauth":{"accessToken":"refreshed","refreshToken":"new-refresh","expiresAt":4102448400000}}`

func TestClaudeReconcilesNativeKeychainAndHostRelogin(t *testing.T) {
	for _, scenario := range []struct {
		name, scoped, want string
		remove             bool
	}{
		{"empty OAuth shadows file", `{"claudeAiOauth":{"accessToken":"","refreshToken":"","expiresAt":0}}`, hostClaudeFixture, true},
		{"expired OAuth shadows file", `{"claudeAiOauth":{"accessToken":"expired","expiresAt":1}}`, hostClaudeFixture, true},
		{"newer native refresh", refreshedClaudeFixture, refreshedClaudeFixture, false},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			root := t.TempDir()
			entries := map[string][]byte{"": []byte(hostClaudeFixture), root: []byte(scenario.scoped)}
			stubClaudeKeychainEntries(t, entries)
			configure := func() {
				t.Helper()
				if err := configureClaudeCredentials(t.Context(), root, map[string]string{"HOME": t.TempDir()}, nil); err != nil {
					t.Fatal(err)
				}
			}
			configure()
			body, err := os.ReadFile(filepath.Join(root, ".credentials.json"))
			if err != nil || string(body) != scenario.want {
				t.Fatalf("wrong projected credential: %v", err)
			}
			if _, exists := entries[root]; exists == scenario.remove {
				t.Fatal("incorrect scoped Keychain reconciliation")
			}
			// The next Host login has an earlier expiry than the retained native refresh.
			// Its identity still must become authoritative for the existing Context.
			entries[""] = []byte(strings.Replace(hostClaudeFixture, "host", "relogin", -1))
			entries[root] = []byte(refreshedClaudeFixture)
			configure()
			body, err = os.ReadFile(filepath.Join(root, ".credentials.json"))
			if err != nil || string(body) != string(entries[""]) {
				t.Fatal("relogin did not replace existing Context credentials")
			}
			if _, exists := entries[root]; exists {
				t.Fatal("relogin left a stale Keychain shadow")
			}
		})
	}
}

func TestClaudeOperationWaitsForAnInFlightAuthCheck(t *testing.T) {
	root := t.TempDir()
	stubClaudeKeychain(t, hostClaudeFixture)
	identity := RuntimeHomeIdentity{TenantID: "t", OwnerActorID: "u", AgentID: "a", ScopeID: "s", ProviderType: "claude"}
	home, err := PrepareClaudeRuntimeHome(t.Context(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home.Path, ".claude"), 0700); err != nil {
		t.Fatal(err)
	}
	_ = home.Close()
	entered, release := make(chan struct{}), make(chan struct{})
	checked := make(chan error, 1)
	environment := map[string]string{"HOME": t.TempDir()}
	go func() {
		checked <- VisitClaudeAuthEnvironments(t.Context(), root, environment, func(string) error { return nil }, func(map[string]string) error {
			close(entered)
			<-release
			return nil
		})
	}()
	<-entered
	admitted := make(chan error, 1)
	go func() {
		next, err := PrepareClaudeRuntimeHome(t.Context(), root, identity)
		if next != nil {
			_ = next.Close()
		}
		admitted <- err
	}()
	select {
	case err := <-admitted:
		close(release)
		<-checked
		t.Fatalf("auth check caused premature Operation admission: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	if err := <-checked; err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-admitted:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("Operation did not resume after authentication check")
	}
}

func TestClaudeScopedKeychainDeletionFailureDoesNotRecordRecovery(t *testing.T) {
	root := t.TempDir()
	entries := map[string][]byte{"": []byte(hostClaudeFixture), root: []byte(`{"claudeAiOauth":{"expiresAt":0}}`)}
	stubClaudeKeychainEntries(t, entries)
	claudeKeychainRemove = func(context.Context, string) error { return errors.New("fixture access denied") }
	err := configureClaudeCredentials(t.Context(), root, map[string]string{"HOME": t.TempDir()}, nil)
	if err == nil {
		t.Fatal("failed cleanup was silently accepted")
	}
	if _, err := os.Stat(filepath.Join(root, ".linger-auth-source.sha256")); !os.IsNotExist(err) {
		t.Fatal("failed recovery committed source generation")
	}
}

func TestClaudeProbeReleasesNativeKeychain(t *testing.T) {
	entries := map[string][]byte{"": []byte(hostClaudeFixture)}
	stubClaudeKeychainEntries(t, entries)
	prepared, release, err := ClaudeProbeEnvironment(t.Context(), map[string]string{"HOME": t.TempDir()}, "")
	if err != nil {
		t.Fatal(err)
	}
	root := prepared["CLAUDE_CONFIG_DIR"]
	entries[root] = []byte(refreshedClaudeFixture)
	if err := release(); err != nil {
		t.Fatalf("release failed: %v", err)
	}
	if _, exists := entries[root]; exists {
		t.Fatal("probe leaked a native Keychain login")
	}
}

func TestClaudeProbeReleasesNativeKeychainEvenAfterContextCancel(t *testing.T) {
	var mu sync.Mutex
	entries := map[string][]byte{"": []byte(hostClaudeFixture)}
	removed := make(chan string, 1)
	previousRead, previousRemove := claudeKeychainRead, claudeKeychainRemove
	claudeKeychainRead = func(_ context.Context, root string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		return entries[root], nil
	}
	claudeKeychainRemove = func(ctx context.Context, root string) error {
		if root == "" {
			return errors.New("attempted to delete Host login")
		}
		// Delay slightly to prove caller cancellation returns before detached
		// cleanup finishes, while detached cleanup still removes the entry.
		select {
		case <-time.After(150 * time.Millisecond):
		case <-ctx.Done():
			return ctx.Err()
		}
		mu.Lock()
		delete(entries, root)
		mu.Unlock()
		removed <- root
		return nil
	}
	t.Cleanup(func() {
		claudeKeychainCleanupWG.Wait()
		claudeKeychainRead, claudeKeychainRemove = previousRead, previousRemove
	})

	ctx, cancel := context.WithCancel(t.Context())
	prepared, release, err := ClaudeProbeEnvironment(ctx, map[string]string{"HOME": t.TempDir()}, "")
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	root := prepared["CLAUDE_CONFIG_DIR"]
	mu.Lock()
	entries[root] = []byte(refreshedClaudeFixture)
	mu.Unlock()

	cancel()
	started := time.Now()
	if err := release(); !errors.Is(err, context.Canceled) {
		t.Fatalf("release after cancel err = %v, want context.Canceled", err)
	}
	if elapsed := time.Since(started); elapsed >= 100*time.Millisecond {
		t.Fatalf("release after cancel blocked for %v instead of returning promptly", elapsed)
	}
	if _, err := os.Stat(filepath.Dir(root)); !os.IsNotExist(err) {
		t.Fatalf("probe temp dir was not removed immediately: %v", err)
	}
	select {
	case deleted := <-removed:
		if deleted != root {
			t.Fatalf("detached cleanup removed %q, want %q", deleted, root)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("detached cleanup never removed synthetic scoped Keychain entry")
	}
	claudeKeychainCleanupWG.Wait()
	mu.Lock()
	_, exists := entries[root]
	mu.Unlock()
	if exists {
		t.Fatal("scoped Keychain entry still present after detached cleanup")
	}
	if used := len(claudeProbeCleanupSlots); used != 0 {
		t.Fatalf("cleanup slot leaked after detached cleanup: len=%d", used)
	}
}

func TestClaudeProbeDetachedCleanupConcurrencyIsBounded(t *testing.T) {
	var (
		mu             sync.Mutex
		entries        = map[string][]byte{"": []byte(hostClaudeFixture)}
		readCount      atomic.Int32
		activeCleanups atomic.Int32
		maxActive      atomic.Int32
		releaseCleanup = make(chan struct{})
		cleanupEntered = make(chan struct{}, 64)
	)
	previousRead, previousRemove := claudeKeychainRead, claudeKeychainRemove
	claudeKeychainRead = func(_ context.Context, root string) ([]byte, error) {
		readCount.Add(1)
		mu.Lock()
		defer mu.Unlock()
		return entries[root], nil
	}
	claudeKeychainRemove = func(ctx context.Context, root string) error {
		if root == "" {
			return errors.New("attempted to delete Host login")
		}
		current := activeCleanups.Add(1)
		for {
			seen := maxActive.Load()
			if current <= seen || maxActive.CompareAndSwap(seen, current) {
				break
			}
		}
		defer activeCleanups.Add(-1)
		cleanupEntered <- struct{}{}
		select {
		case <-releaseCleanup:
		case <-ctx.Done():
			return ctx.Err()
		}
		mu.Lock()
		delete(entries, root)
		mu.Unlock()
		return nil
	}
	var workersWG sync.WaitGroup
	t.Cleanup(func() {
		select {
		case <-releaseCleanup:
		default:
			close(releaseCleanup)
		}
		workersWG.Wait()
		WaitForClaudeKeychainCleanup()
		claudeKeychainRead, claudeKeychainRemove = previousRead, previousRemove
	})

	const totalProbes = 32
	homeDir := t.TempDir()
	tempBase := filepath.Join(t.TempDir(), "probe-base")
	errCh := make(chan error, totalProbes)

	for range totalProbes {
		workersWG.Add(1)
		go func() {
			defer workersWG.Done()
			probeCtx, cancel := context.WithCancel(t.Context())
			prepared, release, err := ClaudeProbeEnvironment(probeCtx, map[string]string{"HOME": homeDir}, tempBase)
			if err != nil {
				cancel()
				errCh <- fmt.Errorf("ClaudeProbeEnvironment: %w", err)
				return
			}
			configRoot := prepared["CLAUDE_CONFIG_DIR"]
			mu.Lock()
			entries[configRoot] = []byte(refreshedClaudeFixture)
			mu.Unlock()
			cancel()
			if relErr := release(); !errors.Is(relErr, context.Canceled) {
				errCh <- fmt.Errorf("release after cancel = %w, want context.Canceled", relErr)
				return
			}
			if _, statErr := os.Stat(filepath.Dir(configRoot)); !os.IsNotExist(statErr) {
				errCh <- fmt.Errorf("probe dir %q survived release: %w", filepath.Dir(configRoot), statErr)
			}
		}()
	}

	// Wait until all fixed cleanup slots are occupied by blocked detached cleanups.
	for range maxConcurrentClaudeProbeCleanupSlots {
		select {
		case <-cleanupEntered:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for %d detached cleanups to start (active=%d)", maxConcurrentClaudeProbeCleanupSlots, activeCleanups.Load())
		}
	}
	if peak := maxActive.Load(); peak != maxConcurrentClaudeProbeCleanupSlots {
		t.Fatalf("concurrent detached cleanups peak = %d, want exactly %d", peak, maxConcurrentClaudeProbeCleanupSlots)
	}

	// While all slots are occupied, a new caller whose context expires must fail
	// promptly BEFORE touching temp dirs or Keychain.
	readsBeforeOverflow := readCount.Load()
	overflowBase := filepath.Join(t.TempDir(), "overflow-base")
	overflowCtx, overflowCancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer overflowCancel()
	overflowStarted := time.Now()
	if _, _, err := ClaudeProbeEnvironment(overflowCtx, map[string]string{"HOME": homeDir}, overflowBase); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("saturated ClaudeProbeEnvironment err = %v, want context.DeadlineExceeded", err)
	}
	if elapsed := time.Since(overflowStarted); elapsed >= 500*time.Millisecond {
		t.Fatalf("saturated ClaudeProbeEnvironment blocked for %v past 50ms deadline", elapsed)
	}
	if _, err := os.Stat(overflowBase); !os.IsNotExist(err) {
		t.Fatalf("saturated ClaudeProbeEnvironment created overflow temp base before acquiring slot: %v", err)
	}
	if gotReads := readCount.Load(); gotReads != readsBeforeOverflow {
		t.Fatalf("saturated ClaudeProbeEnvironment touched Keychain (%d reads -> %d)", readsBeforeOverflow, gotReads)
	}

	// Release blocked cleanups and verify all 32 probes drain cleanly without
	// exceeding the semaphore bound or leaking any slot or Keychain entry.
	close(releaseCleanup)
	workersWG.Wait()
	close(errCh)
	for err := range errCh {
		t.Error(err)
	}
	WaitForClaudeKeychainCleanup()

	if peak := maxActive.Load(); peak > maxConcurrentClaudeProbeCleanupSlots {
		t.Fatalf("concurrent detached cleanups exceeded cap: peak=%d cap=%d", peak, maxConcurrentClaudeProbeCleanupSlots)
	}
	mu.Lock()
	remaining := len(entries)
	mu.Unlock()
	if remaining != 1 {
		t.Fatalf("remaining Keychain entries = %d, want 1 (host only)", remaining)
	}
	if used := len(claudeProbeCleanupSlots); used != 0 {
		t.Fatalf("cleanup slots leaked after draining 32 probes: len=%d", used)
	}
}

func TestClaudeProbeRetriesInternalKeychainDeleteTimeoutOnce(t *testing.T) {
	var (
		mu             sync.Mutex
		entries        = map[string][]byte{"": []byte(hostClaudeFixture)}
		deleteAttempts atomic.Int32
	)
	previousRead, previousRemove := claudeKeychainRead, claudeKeychainRemove
	claudeKeychainRead = func(_ context.Context, root string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		return entries[root], nil
	}
	claudeKeychainRemove = func(_ context.Context, root string) error {
		if root == "" {
			return errors.New("attempted to delete Host login")
		}
		attempt := deleteAttempts.Add(1)
		if attempt == 1 {
			return context.DeadlineExceeded
		}
		mu.Lock()
		delete(entries, root)
		mu.Unlock()
		return nil
	}
	t.Cleanup(func() {
		WaitForClaudeKeychainCleanup()
		claudeKeychainRead, claudeKeychainRemove = previousRead, previousRemove
	})

	liveCtx, liveCancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer liveCancel()
	prepared, release, err := ClaudeProbeEnvironment(liveCtx, map[string]string{"HOME": t.TempDir()}, "")
	if err != nil {
		t.Fatalf("ClaudeProbeEnvironment setup: %v", err)
	}
	configRoot := prepared["CLAUDE_CONFIG_DIR"]
	mu.Lock()
	entries[configRoot] = []byte(refreshedClaudeFixture)
	mu.Unlock()

	if err := release(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("release() on internal Keychain timeout err = %v, want context.DeadlineExceeded", err)
	}
	if _, err := os.Stat(filepath.Dir(configRoot)); !os.IsNotExist(err) {
		t.Fatalf("probe temp dir leaked after internal Keychain timeout: %v", err)
	}

	WaitForClaudeKeychainCleanup()
	if attempts := deleteAttempts.Load(); attempts != 2 {
		t.Fatalf("deleteAttempts = %d, want 2 (1 timed-out sync + 1 bounded retry)", attempts)
	}
	mu.Lock()
	_, stillPresent := entries[configRoot]
	mu.Unlock()
	if stillPresent {
		t.Fatal("scoped Keychain entry survived bounded retry after internal deletion timeout")
	}
	if used := len(claudeProbeCleanupSlots); used != 0 {
		t.Fatalf("cleanup slot leaked after internal timeout retry: len=%d", used)
	}
}

func TestClaudeProbeReleaseReportsContextCancelDuringRemoveRoot(t *testing.T) {
	t.Run("cancel_mid_removeRoot_returns_and_caches_ctx_err", func(t *testing.T) {
		var (
			mu      sync.Mutex
			entries = map[string][]byte{"": []byte(hostClaudeFixture)}
		)
		previousRead, previousRemove, previousTempRoot := claudeKeychainRead, claudeKeychainRemove, claudeProbeTempRoot
		claudeKeychainRead = func(_ context.Context, root string) ([]byte, error) {
			mu.Lock()
			defer mu.Unlock()
			return entries[root], nil
		}
		claudeKeychainRemove = func(_ context.Context, root string) error {
			mu.Lock()
			delete(entries, root)
			mu.Unlock()
			return nil
		}

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		claudeProbeTempRoot = func(baseDir, prefix string) (string, func() error, error) {
			dir, origRemove, err := previousTempRoot(baseDir, prefix)
			if err != nil {
				return "", nil, err
			}
			wrappedRemove := func() error {
				// Simulate cancellation arriving mid-directory removal after
				// synchronous Keychain cleanup already succeeded.
				cancel()
				return origRemove()
			}
			return dir, wrappedRemove, nil
		}
		t.Cleanup(func() {
			WaitForClaudeKeychainCleanup()
			claudeKeychainRead, claudeKeychainRemove, claudeProbeTempRoot = previousRead, previousRemove, previousTempRoot
		})

		prepared, release, err := ClaudeProbeEnvironment(ctx, map[string]string{"HOME": t.TempDir()}, "")
		if err != nil {
			t.Fatalf("ClaudeProbeEnvironment setup: %v", err)
		}
		probeDir := filepath.Dir(prepared["CLAUDE_CONFIG_DIR"])
		for i := range 32 {
			if err := os.WriteFile(filepath.Join(probeDir, fmt.Sprintf("extra-%02d.tmp", i)), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		if err := release(); !errors.Is(err, context.Canceled) {
			t.Fatalf("first release() after mid-removeRoot cancel err = %v, want context.Canceled", err)
		}
		if err := release(); !errors.Is(err, context.Canceled) {
			t.Fatalf("second cached release() after mid-removeRoot cancel err = %v, want context.Canceled", err)
		}
		if _, err := os.Stat(probeDir); !os.IsNotExist(err) {
			t.Fatalf("probe dir %q was not cleanly removed: %v", probeDir, err)
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slot leaked after mid-removeRoot cancel: len=%d", used)
		}
	})

	t.Run("cancel_mid_removeRoot_still_schedules_detached_keychain_cleanup_if_sync_delete_failed", func(t *testing.T) {
		var (
			mu             sync.Mutex
			entries        = map[string][]byte{"": []byte(hostClaudeFixture)}
			deleteAttempts atomic.Int32
		)
		previousRead, previousRemove, previousTempRoot := claudeKeychainRead, claudeKeychainRemove, claudeProbeTempRoot
		claudeKeychainRead = func(_ context.Context, root string) ([]byte, error) {
			mu.Lock()
			defer mu.Unlock()
			return entries[root], nil
		}
		claudeKeychainRemove = func(_ context.Context, root string) error {
			if deleteAttempts.Add(1) == 1 {
				return errors.New("transient keychain lock error")
			}
			mu.Lock()
			delete(entries, root)
			mu.Unlock()
			return nil
		}

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		claudeProbeTempRoot = func(baseDir, prefix string) (string, func() error, error) {
			dir, origRemove, err := previousTempRoot(baseDir, prefix)
			if err != nil {
				return "", nil, err
			}
			return dir, func() error {
				cancel()
				return origRemove()
			}, nil
		}
		t.Cleanup(func() {
			WaitForClaudeKeychainCleanup()
			claudeKeychainRead, claudeKeychainRemove, claudeProbeTempRoot = previousRead, previousRemove, previousTempRoot
		})

		prepared, release, err := ClaudeProbeEnvironment(ctx, map[string]string{"HOME": t.TempDir()}, "")
		if err != nil {
			t.Fatalf("ClaudeProbeEnvironment setup: %v", err)
		}
		configRoot := prepared["CLAUDE_CONFIG_DIR"]
		mu.Lock()
		entries[configRoot] = []byte(refreshedClaudeFixture)
		mu.Unlock()

		if err := release(); err == nil {
			t.Fatal("release() returned nil after sync delete failure and mid-removeRoot cancel")
		}
		WaitForClaudeKeychainCleanup()
		if attempts := deleteAttempts.Load(); attempts != 2 {
			t.Fatalf("deleteAttempts = %d, want 2 (sync failure + detached cleanup)", attempts)
		}
		mu.Lock()
		_, stillPresent := entries[configRoot]
		mu.Unlock()
		if stillPresent {
			t.Fatal("scoped Keychain entry leaked after mid-removeRoot cancel")
		}
		if _, err := os.Stat(filepath.Dir(configRoot)); !os.IsNotExist(err) {
			t.Fatalf("probe dir leaked: %v", err)
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slot leaked: len=%d", used)
		}
	})
}

type panicErrContext struct {
	context.Context
	panicOnCall int32
	armed       *atomic.Bool
	calls       atomic.Int32
}

func (c *panicErrContext) Err() error {
	n := c.calls.Add(1)
	if (c.panicOnCall > 0 && n == c.panicOnCall) || (c.armed != nil && c.armed.Load()) {
		panic("synthetic ctx.Err() panic")
	}
	return c.Context.Err()
}

func TestClaudeProbeContextPanicNeverLeaksCleanupSlots(t *testing.T) {
	stubClaudeKeychain(t, hostClaudeFixture)
	mustPanic := func(t *testing.T, label string, fn func()) {
		t.Helper()
		recovered := false
		func() {
			defer func() {
				if recover() != nil {
					recovered = true
				}
			}()
			fn()
		}()
		if !recovered {
			t.Fatalf("%s: expected panic", label)
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("%s: cleanup slot leaked after recovered panic: len=%d", label, used)
		}
	}
	assertNormalProbeSucceeds := func(t *testing.T, homeDir, tempBase string) {
		t.Helper()
		okCtx, okCancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer okCancel()
		prepared, release, err := ClaudeProbeEnvironment(okCtx, map[string]string{"HOME": homeDir}, tempBase)
		if err != nil {
			t.Fatalf("normal 50ms caller after recovered panics failed: %v", err)
		}
		if err := release(); err != nil {
			t.Fatalf("normal caller release failed: %v", err)
		}
		if _, err := os.Stat(filepath.Dir(prepared["CLAUDE_CONFIG_DIR"])); !os.IsNotExist(err) {
			t.Fatalf("normal caller probe dir leaked: %v", err)
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slot leaked after normal caller: len=%d", used)
		}
	}

	t.Run("recovered_second_err_panic_in_acquireContextLock_never_exhausts_slots", func(t *testing.T) {
		homeDir, tempBase := t.TempDir(), filepath.Join(t.TempDir(), "panic-acquire-base")
		for i := range maxConcurrentClaudeProbeCleanupSlots + 4 {
			mustPanic(t, fmt.Sprintf("acquireContextLock iter %d", i), func() {
				_, _, _ = ClaudeProbeEnvironment(&panicErrContext{Context: t.Context(), panicOnCall: 2}, map[string]string{"HOME": homeDir}, tempBase)
			})
		}
		assertNormalProbeSucceeds(t, homeDir, tempBase)
	})

	t.Run("recovered_panics_during_setup_and_release_ctx_err_never_leak_slots", func(t *testing.T) {
		homeDir, tempBase := t.TempDir(), filepath.Join(t.TempDir(), "panic-release-base")
		for i := range maxConcurrentClaudeProbeCleanupSlots + 2 {
			mustPanic(t, fmt.Sprintf("setup iter %d", i), func() {
				_, _, _ = ClaudeProbeEnvironment(&panicErrContext{Context: t.Context(), panicOnCall: 3}, map[string]string{"HOME": homeDir}, tempBase)
			})
		}
		for i := range maxConcurrentClaudeProbeCleanupSlots + 2 {
			var armed atomic.Bool
			_, release, err := ClaudeProbeEnvironment(&panicErrContext{Context: t.Context(), armed: &armed}, map[string]string{"HOME": homeDir}, tempBase)
			if err != nil {
				t.Fatalf("release-entry iter %d setup: %v", i, err)
			}
			armed.Store(true)
			mustPanic(t, fmt.Sprintf("release-entry iter %d", i), func() { _ = release() })
		}
		previousTempRoot := claudeProbeTempRoot
		t.Cleanup(func() { claudeProbeTempRoot = previousTempRoot })
		for i := range maxConcurrentClaudeProbeCleanupSlots + 2 {
			var armed atomic.Bool
			claudeProbeTempRoot = func(baseDir, prefix string) (string, func() error, error) {
				dir, origRemove, err := previousTempRoot(baseDir, prefix)
				if err != nil {
					return "", nil, err
				}
				return dir, func() error { armed.Store(true); return origRemove() }, nil
			}
			_, release, err := ClaudeProbeEnvironment(&panicErrContext{Context: t.Context(), armed: &armed}, map[string]string{"HOME": homeDir}, tempBase)
			if err != nil {
				t.Fatalf("post-removeRoot iter %d setup: %v", i, err)
			}
			mustPanic(t, fmt.Sprintf("post-removeRoot iter %d", i), func() { _ = release() })
		}
		claudeProbeTempRoot = previousTempRoot
		if entries, err := os.ReadDir(tempBase); err != nil && !os.IsNotExist(err) {
			t.Fatalf("read tempBase: %v", err)
		} else if len(entries) != 0 {
			t.Fatalf("temp dirs leaked after recovered panics: %v", entries)
		}
		assertNormalProbeSucceeds(t, homeDir, tempBase)
	})
}

type syntheticKeychainTimeoutError struct{ message string }

func (e *syntheticKeychainTimeoutError) Error() string { return e.message }
func (e *syntheticKeychainTimeoutError) Timeout() bool { return true }

func TestClaudeProbeNormalizesNonContextKeychainTimeoutErrors(t *testing.T) {
	cases := []struct {
		name        string
		firstErr    error
		checkOrigin func(t *testing.T, err error)
	}{
		{
			name:     "os_err_deadline_exceeded",
			firstErr: os.ErrDeadlineExceeded,
			checkOrigin: func(t *testing.T, err error) {
				if !errors.Is(err, os.ErrDeadlineExceeded) {
					t.Fatalf("release err %v lost os.ErrDeadlineExceeded", err)
				}
			},
		},
		{
			name:     "bare_timeout_interface_error",
			firstErr: &syntheticKeychainTimeoutError{message: "bare keychain i/o timeout"},
			checkOrigin: func(t *testing.T, err error) {
				var target *syntheticKeychainTimeoutError
				if !errors.As(err, &target) || target.message != "bare keychain i/o timeout" {
					t.Fatalf("release err %v lost bare Timeout() error", err)
				}
			},
		},
		{
			name:     "wrapped_timeout_interface_error",
			firstErr: fmt.Errorf("keychain delete stalled: %w", &syntheticKeychainTimeoutError{message: "wrapped keychain i/o timeout"}),
			checkOrigin: func(t *testing.T, err error) {
				var target *syntheticKeychainTimeoutError
				if !errors.As(err, &target) || target.message != "wrapped keychain i/o timeout" {
					t.Fatalf("release err %v lost wrapped Timeout() error", err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var (
				mu             sync.Mutex
				entries        = map[string][]byte{"": []byte(hostClaudeFixture)}
				deleteAttempts atomic.Int32
			)
			restore := SetClaudeKeychainHooksForTest(
				func(_ context.Context, root string) ([]byte, error) {
					mu.Lock()
					defer mu.Unlock()
					return entries[root], nil
				},
				func(_ context.Context, root string) error {
					if deleteAttempts.Add(1) == 1 {
						return tc.firstErr
					}
					mu.Lock()
					delete(entries, root)
					mu.Unlock()
					return nil
				},
			)
			t.Cleanup(restore)

			liveCtx, liveCancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer liveCancel()
			prepared, release, err := ClaudeProbeEnvironment(liveCtx, map[string]string{"HOME": t.TempDir()}, "")
			if err != nil {
				t.Fatalf("ClaudeProbeEnvironment setup: %v", err)
			}
			configRoot := prepared["CLAUDE_CONFIG_DIR"]
			mu.Lock()
			entries[configRoot] = []byte(refreshedClaudeFixture)
			mu.Unlock()

			relErr := release()
			if !errors.Is(relErr, context.DeadlineExceeded) {
				t.Fatalf("release() err = %v, want errors.Is(context.DeadlineExceeded)", relErr)
			}
			tc.checkOrigin(t, relErr)
			if cachedErr := release(); !errors.Is(cachedErr, context.DeadlineExceeded) {
				t.Fatalf("cached release() err = %v, want errors.Is(context.DeadlineExceeded)", cachedErr)
			}
			if _, err := os.Stat(filepath.Dir(configRoot)); !os.IsNotExist(err) {
				t.Fatalf("probe dir leaked: %v", err)
			}
			WaitForClaudeKeychainCleanup()
			if attempts := deleteAttempts.Load(); attempts != 2 {
				t.Fatalf("deleteAttempts = %d, want 2 (1 timed-out sync + 1 bounded retry)", attempts)
			}
			mu.Lock()
			_, stillPresent := entries[configRoot]
			mu.Unlock()
			if stillPresent || len(claudeProbeCleanupSlots) != 0 {
				t.Fatalf("post-retry state leaked: entryPresent=%v slots=%d", stillPresent, len(claudeProbeCleanupSlots))
			}
		})
	}

	t.Run("preserves_both_timeout_and_removeRoot_error", func(t *testing.T) {
		rootErr := errors.New("synthetic removeRoot failure")
		previousTempRoot := claudeProbeTempRoot
		var attempts atomic.Int32
		restore := SetClaudeKeychainHooksForTest(
			func(context.Context, string) ([]byte, error) { return []byte(hostClaudeFixture), nil },
			func(context.Context, string) error {
				if attempts.Add(1) == 1 {
					return os.ErrDeadlineExceeded
				}
				return nil
			},
		)
		claudeProbeTempRoot = func(baseDir, prefix string) (string, func() error, error) {
			dir, origRemove, err := previousTempRoot(baseDir, prefix)
			if err != nil {
				return "", nil, err
			}
			return dir, func() error { _ = origRemove(); return rootErr }, nil
		}
		t.Cleanup(func() {
			restore()
			claudeProbeTempRoot = previousTempRoot
		})

		_, release, err := ClaudeProbeEnvironment(t.Context(), map[string]string{"HOME": t.TempDir()}, "")
		if err != nil {
			t.Fatalf("ClaudeProbeEnvironment setup: %v", err)
		}
		relErr := release()
		if !errors.Is(relErr, context.DeadlineExceeded) || !errors.Is(relErr, os.ErrDeadlineExceeded) || !errors.Is(relErr, rootErr) {
			t.Fatalf("release() err = %v, want DeadlineExceeded + os.ErrDeadlineExceeded + rootErr", relErr)
		}
		WaitForClaudeKeychainCleanup()
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slot leaked: len=%d", used)
		}
	})
}

func TestClaudeConfiguredSourceUsesItsOwnKeychain(t *testing.T) {
	source, root := t.TempDir(), t.TempDir()
	entries := map[string][]byte{"": []byte(refreshedClaudeFixture), source: []byte(hostClaudeFixture)}
	stubClaudeKeychainEntries(t, entries)
	if err := configureClaudeCredentials(t.Context(), root, map[string]string{"HOME": t.TempDir(), "CLAUDE_CONFIG_DIR": source}, nil); err != nil {
		t.Fatal(err)
	}
	body, _ := os.ReadFile(filepath.Join(root, ".credentials.json"))
	if string(body) != hostClaudeFixture {
		t.Fatal("configured source borrowed another login")
	}
}

func TestClaudeAuthMonitorRepairsIdleHomesAndLeavesActiveHomes(t *testing.T) {
	root := t.TempDir()
	entries := map[string][]byte{"": []byte(hostClaudeFixture)}
	stubClaudeKeychainEntries(t, entries)
	identity := RuntimeHomeIdentity{TenantID: "t", OwnerActorID: "u", AgentID: "a", ScopeID: "s", ProviderType: "claude"}
	home, err := PrepareClaudeRuntimeHome(t.Context(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(home.Path, ".claude")
	if err := os.MkdirAll(config, 0700); err != nil {
		t.Fatal(err)
	}
	entries[config] = []byte(`{"claudeAiOauth":{"expiresAt":0}}`)
	count := 0
	visit := func(env map[string]string) error {
		count++
		if env["CLAUDE_CONFIG_DIR"] != config {
			t.Fatal("probed wrong Context")
		}
		return nil
	}
	if err := VisitClaudeAuthEnvironments(t.Context(), root, map[string]string{"HOME": t.TempDir()}, func(string) error { return nil }, visit); err != nil {
		t.Fatal(err)
	}
	if count != 0 || entries[config] == nil {
		t.Fatal("monitor touched active Context")
	}
	_ = home.Close()
	if err := VisitClaudeAuthEnvironments(t.Context(), root, map[string]string{"HOME": t.TempDir()}, func(string) error { return nil }, visit); err != nil {
		t.Fatal(err)
	}
	if count != 1 || entries[config] != nil {
		t.Fatal("idle Context was not repaired and probed")
	}
}

func TestClaudeAuthCheckCostDoesNotGrowWithIdleHomes(t *testing.T) {
	root := t.TempDir()
	stubClaudeKeychain(t, hostClaudeFixture)
	identity := RuntimeHomeIdentity{TenantID: "t", OwnerActorID: "u", AgentID: "a", ProviderType: "claude"}
	var newest string
	for index := range 150 {
		identity.ScopeID = fmt.Sprintf("scope-%d", index)
		home, err := PrepareClaudeRuntimeHome(t.Context(), root, identity)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(home.Path, ".claude"), 0700); err != nil {
			t.Fatal(err)
		}
		used := time.Now().Add(time.Duration(index-150) * time.Hour)
		if err := os.Chtimes(home.Path, used, used); err != nil {
			t.Fatal(err)
		}
		newest = home.Path
		_ = home.Close()
	}
	var visited []string
	visit := func(environment map[string]string) error {
		visited = append(visited, environment["CLAUDE_CONFIG_DIR"])
		return nil
	}
	if err := VisitClaudeAuthEnvironments(t.Context(), root, map[string]string{"HOME": t.TempDir()}, func(string) error { return nil }, visit); err != nil {
		t.Fatal(err)
	}
	// Every home holds the same projected login, so one probe covers them.
	if len(visited) != 1 || visited[0] != filepath.Join(newest, ".claude") {
		t.Fatalf("visited %v, want only the most recently used home", visited)
	}
	reconciled, err := filepath.Glob(filepath.Join(root, "claude", "*", ".claude", ".credentials.json"))
	if err != nil || len(reconciled) != claudeAuthCheckHomes {
		t.Fatalf("reconciled %d homes, want %d: %v", len(reconciled), claudeAuthCheckHomes, err)
	}
}

func TestVisitClaudeAuthEnvironmentsCanceledScanDoesNotBlockBehindActiveScan(t *testing.T) {
	root := t.TempDir()
	stubClaudeKeychain(t, hostClaudeFixture)
	identity := RuntimeHomeIdentity{TenantID: "t", OwnerActorID: "u", AgentID: "a", ScopeID: "s", ProviderType: "claude"}
	home, err := PrepareClaudeRuntimeHome(t.Context(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home.Path, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	_ = home.Close()

	entered := make(chan struct{})
	release := make(chan struct{})
	firstDone := make(chan error, 1)
	environment := map[string]string{"HOME": t.TempDir()}
	go func() {
		firstDone <- VisitClaudeAuthEnvironments(t.Context(), root, environment, func(string) error { return nil }, func(map[string]string) error {
			close(entered)
			<-release
			return nil
		})
	}()
	<-entered
	defer func() {
		close(release)
		if firstErr := <-firstDone; firstErr != nil {
			t.Errorf("active scan failed: %v", firstErr)
		}
	}()

	// A second scan whose deadline expires while the first scan holds the
	// shared lock must abort promptly instead of blocking behind the active scan.
	timeoutCtx, timeoutCancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer timeoutCancel()
	started := time.Now()
	err = VisitClaudeAuthEnvironments(timeoutCtx, root, environment, func(string) error { return nil }, func(map[string]string) error {
		t.Fatal("timed-out scan entered visit callback while active scan held lock")
		return nil
	})
	elapsed := time.Since(started)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timed-out scan err = %v, want context.DeadlineExceeded", err)
	}
	if elapsed >= 500*time.Millisecond {
		t.Fatalf("timed-out scan blocked for %v behind active scan", elapsed)
	}

	// An explicitly canceled scan aborts promptly as well.
	cancelCtx, cancel := context.WithCancel(t.Context())
	cancelDone := make(chan error, 1)
	cancelStarted := time.Now()
	go func() {
		cancelDone <- VisitClaudeAuthEnvironments(cancelCtx, root, environment, func(string) error { return nil }, func(map[string]string) error {
			return errors.New("canceled scan entered visit callback while active scan held lock")
		})
	}()
	time.Sleep(25 * time.Millisecond)
	cancel()
	if cancelErr := <-cancelDone; !errors.Is(cancelErr, context.Canceled) {
		t.Fatalf("canceled scan err = %v, want context.Canceled", cancelErr)
	}
	if cancelElapsed := time.Since(cancelStarted); cancelElapsed >= 500*time.Millisecond {
		t.Fatalf("canceled scan blocked for %v behind active scan", cancelElapsed)
	}

	// A canceled Operation home preparation also aborts promptly instead of
	// blocking behind the in-flight authentication check.
	opCtx, opCancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer opCancel()
	opStarted := time.Now()
	if opHome, opErr := PrepareClaudeRuntimeHome(opCtx, root, identity); !errors.Is(opErr, context.DeadlineExceeded) || opHome != nil {
		if opHome != nil {
			_ = opHome.Close()
		}
		t.Fatalf("canceled PrepareClaudeRuntimeHome = (%v, %v), want (nil, context.DeadlineExceeded)", opHome, opErr)
	}
	if opElapsed := time.Since(opStarted); opElapsed >= 500*time.Millisecond {
		t.Fatalf("canceled PrepareClaudeRuntimeHome blocked for %v behind active scan", opElapsed)
	}
}
