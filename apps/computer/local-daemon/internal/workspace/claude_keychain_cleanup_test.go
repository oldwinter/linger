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

type falseTimeoutWrapperError struct {
	err error
}

func (e *falseTimeoutWrapperError) Error() string { return "wrapper: " + e.err.Error() }
func (e *falseTimeoutWrapperError) Timeout() bool { return false }
func (e *falseTimeoutWrapperError) Unwrap() error { return e.err }

type cyclicWrapperError struct {
	next error
}

func (e *cyclicWrapperError) Error() string { return "cycle" }
func (e *cyclicWrapperError) Unwrap() error { return e.next }

func TestClaudeKeychainHooksForTestConcurrentAndOutOfOrderRestore(t *testing.T) {
	t.Run("out_of_order_and_partial_restores_expose_latest_remaining_override", func(t *testing.T) {
		var baseReadCalled, baseRemoveCalled atomic.Int32
		restoreBase := SetClaudeKeychainHooksForTest(
			func(context.Context, string) ([]byte, error) {
				baseReadCalled.Add(1)
				return []byte("base"), nil
			},
			func(context.Context, string) error {
				baseRemoveCalled.Add(1)
				return nil
			},
		)
		defer restoreBase()

		makeHooks := func(label string) (func(context.Context, string) ([]byte, error), func(context.Context, string) error) {
			return func(context.Context, string) ([]byte, error) { return []byte(label), nil },
				func(context.Context, string) error { return errors.New(label) }
		}
		readA, removeA := makeHooks("A")
		readB, removeB := makeHooks("B")
		readC, removeC := makeHooks("C")

		restoreA := SetClaudeKeychainHooksForTest(readA, removeA)
		restoreB := SetClaudeKeychainHooksForTest(readB, removeB)
		restoreC := SetClaudeKeychainHooksForTest(readC, removeC)

		assertActive := func(wantRead, wantRemove string) {
			t.Helper()
			r, d := snapshotClaudeKeychainHooks()
			gotRead, err := r(t.Context(), "")
			if err != nil || string(gotRead) != wantRead {
				t.Fatalf("active read hook = (%q, %v), want %q", string(gotRead), err, wantRead)
			}
			gotErr := d(t.Context(), "scoped")
			if wantRemove == "" {
				if gotErr != nil {
					t.Fatalf("active remove hook err = %v, want nil", gotErr)
				}
			} else if gotErr == nil || gotErr.Error() != wantRemove {
				t.Fatalf("active remove hook err = %v, want %q", gotErr, wantRemove)
			}
		}

		assertActive("C", "C")
		// Out-of-order restore of B (called twice for idempotency) must leave C active.
		restoreB()
		restoreB()
		assertActive("C", "C")
		// Restoring C must reveal A (not B and not base).
		restoreC()
		assertActive("A", "A")
		// Partial override D replaces only removeFn; restoring A leaves base read + D remove.
		_, removeD := makeHooks("D")
		restoreD := SetClaudeKeychainHooksForTest(nil, removeD)
		assertActive("A", "D")
		restoreA()
		assertActive("base", "D")
		restoreD()
		assertActive("base", "")
		if baseReadCalled.Load() == 0 || baseRemoveCalled.Load() == 0 {
			t.Fatalf("base hooks were not reached after restoring all overrides: read=%d remove=%d", baseReadCalled.Load(), baseRemoveCalled.Load())
		}
	})

	t.Run("concurrent_overrides_and_probes_are_race_free_and_atomic", func(t *testing.T) {
		homeDir := t.TempDir()
		tempBase := filepath.Join(t.TempDir(), "concurrent-hooks-base")
		makeCred := func(token string) []byte {
			return []byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"refreshToken":"r","expiresAt":4102444800000}}`, token))
		}
		// Keep a base override active for the entire stress run so probes never
		// touch the real host macOS Keychain when worker overrides pop.
		restoreBase := SetClaudeKeychainHooksForTest(
			func(_ context.Context, root string) ([]byte, error) {
				if root == "" {
					return makeCred("token-base"), nil
				}
				return nil, nil
			},
			func(_ context.Context, configRoot string) error {
				raw, err := os.ReadFile(filepath.Join(configRoot, ".credentials.json"))
				if err == nil && !strings.Contains(string(raw), "token-base") {
					return fmt.Errorf("torn hook pair on base remove: got %q", string(raw))
				}
				return nil
			},
		)

		var (
			workersWG sync.WaitGroup
			errCh     = make(chan error, 128)
		)
		t.Cleanup(func() {
			workersWG.Wait()
			WaitForClaudeKeychainCleanup()
			restoreBase()
		})

		// 12 goroutines install and restore hook pairs out of order concurrently.
		for g := range 12 {
			workersWG.Add(1)
			go func(gid int) {
				defer workersWG.Done()
				var restores []func()
				for step := range 8 {
					token := fmt.Sprintf("token-%d-%d", gid, step)
					cred := makeCred(token)
					restores = append(restores, SetClaudeKeychainHooksForTest(
						func(_ context.Context, root string) ([]byte, error) {
							if root == "" {
								return cred, nil
							}
							return nil, nil
						},
						func(_ context.Context, configRoot string) error {
							raw, err := os.ReadFile(filepath.Join(configRoot, ".credentials.json"))
							if err == nil && !strings.Contains(string(raw), token) {
								return fmt.Errorf("torn hook pair for %s: saw %q", token, string(raw))
							}
							return nil
						},
					))
					if len(restores) >= 3 {
						// Restore middle element out of order.
						restores[1]()
						restores = append(restores[:1], restores[2:]...)
					}
				}
				for _, r := range restores {
					r()
				}
			}(g)
		}

		// 12 goroutines run active probes (both sync release and canceled detached release).
		for p := range 12 {
			workersWG.Add(1)
			go func(pid int) {
				defer workersWG.Done()
				for iter := range 6 {
					ctx, cancel := context.WithCancel(t.Context())
					_, release, err := ClaudeProbeEnvironment(ctx, map[string]string{"HOME": homeDir}, tempBase)
					if err != nil {
						cancel()
						errCh <- fmt.Errorf("probe %d/%d setup: %w", pid, iter, err)
						return
					}
					if iter%2 == 1 {
						cancel()
						if relErr := release(); !errors.Is(relErr, context.Canceled) {
							errCh <- fmt.Errorf("probe %d/%d canceled release: %w", pid, iter, relErr)
							return
						}
					} else {
						if relErr := release(); relErr != nil {
							cancel()
							errCh <- fmt.Errorf("probe %d/%d sync release: %w", pid, iter, relErr)
							return
						}
						cancel()
					}
				}
			}(p)
		}

		workersWG.Wait()
		WaitForClaudeKeychainCleanup()
		close(errCh)
		for err := range errCh {
			t.Error(err)
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slots leaked after concurrent hook stress: len=%d", used)
		}
	})
}

func TestClaudeKeychainTimeoutErrorTraversesFalseTimeoutWrappers(t *testing.T) {
	innerTimeout := &syntheticKeychainTimeoutError{message: "nested keychain timeout"}
	pathWrapped := &os.PathError{
		Op:   "remove",
		Path: "x",
		Err:  fmt.Errorf("wrap: %w", innerTimeout),
	}
	if pathWrapped.Timeout() {
		t.Fatal("expected *os.PathError wrapping fmt.Errorf to report Timeout() == false")
	}
	joinedWrapped := errors.Join(
		errors.New("non-timeout first error"),
		&falseTimeoutWrapperError{err: fmt.Errorf("outer: %w", pathWrapped)},
	)
	if !isClaudeKeychainTimeoutError(pathWrapped) {
		t.Fatal("isClaudeKeychainTimeoutError missed timeout nested behind *os.PathError")
	}
	if !isClaudeKeychainTimeoutError(joinedWrapped) {
		t.Fatal("isClaudeKeychainTimeoutError missed timeout nested inside errors.Join + false Timeout() wrappers")
	}

	cycleA := &cyclicWrapperError{}
	cycleB := &cyclicWrapperError{next: cycleA}
	cycleA.next = cycleB
	if isClaudeKeychainTimeoutError(cycleA) {
		t.Fatal("cyclic non-timeout error graph falsely reported timeout")
	}

	// Verify end-to-end ClaudeProbeEnvironment release normalizes *os.PathError
	// wrapping fmt.Errorf(timeout) to context.DeadlineExceeded and runs 2 deletes.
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
				return pathWrapped
			}
			mu.Lock()
			delete(entries, root)
			mu.Unlock()
			return nil
		},
	)
	t.Cleanup(func() {
		WaitForClaudeKeychainCleanup()
		restore()
	})

	prepared, release, err := ClaudeProbeEnvironment(t.Context(), map[string]string{"HOME": t.TempDir()}, "")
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
	var gotPathErr *os.PathError
	if !errors.As(relErr, &gotPathErr) {
		t.Fatalf("release() err = %v, lost original *os.PathError", relErr)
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
}

func TestClaudeProbePanickingRemoveRootNeverLeaksTempDirsOrSlots(t *testing.T) {
	restoreHooks := SetClaudeKeychainHooksForTest(
		func(context.Context, string) ([]byte, error) { return []byte(hostClaudeFixture), nil },
		func(context.Context, string) error { return nil },
	)
	t.Cleanup(func() {
		WaitForClaudeKeychainCleanup()
		restoreHooks()
	})

	recoverPanic := func(t *testing.T, label string, fn func()) {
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

	assertCleanAndUsable := func(t *testing.T, homeDir, tempBase string) {
		t.Helper()
		if entries, err := os.ReadDir(tempBase); err != nil && !os.IsNotExist(err) {
			t.Fatalf("read tempBase: %v", err)
		} else if len(entries) != 0 {
			t.Fatalf("tempBase leaked directories on disk: %v", entries)
		}
		okCtx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		prepared, release, err := ClaudeProbeEnvironment(okCtx, map[string]string{"HOME": homeDir}, tempBase)
		if err != nil {
			t.Fatalf("immediate 50ms normal caller failed: %v", err)
		}
		if err := release(); err != nil {
			t.Fatalf("normal caller release failed: %v", err)
		}
		if _, err := os.Stat(filepath.Dir(prepared["CLAUDE_CONFIG_DIR"])); !os.IsNotExist(err) {
			t.Fatalf("normal caller dir leaked: %v", err)
		}
		if used := len(claudeProbeCleanupSlots); used != 0 {
			t.Fatalf("cleanup slot leaked after normal caller: len=%d", used)
		}
	}

	installPanickingRemoveRoot := func(t *testing.T) {
		t.Helper()
		previousTempRoot := claudeProbeTempRoot
		claudeProbeTempRoot = func(baseDir, prefix string) (string, func() error, error) {
			dir, _, err := previousTempRoot(baseDir, prefix)
			if err != nil {
				return "", nil, err
			}
			return dir, func() error {
				panic("synthetic removeRoot panic")
			}, nil
		}
		t.Cleanup(func() { claudeProbeTempRoot = previousTempRoot })
	}

	t.Run("panicking_first_removeRoot_cleans_dir_and_releases_slot", func(t *testing.T) {
		installPanickingRemoveRoot(t)
		homeDir, tempBase := t.TempDir(), filepath.Join(t.TempDir(), "panic-remove-1")
		for i := range maxConcurrentClaudeProbeCleanupSlots + 2 {
			_, release, err := ClaudeProbeEnvironment(t.Context(), map[string]string{"HOME": homeDir}, tempBase)
			if err != nil {
				t.Fatalf("iter %d setup: %v", i, err)
			}
			recoverPanic(t, fmt.Sprintf("removeRoot panic iter %d", i), func() { _ = release() })
		}
		// Restore normal tempRoot before verifying the immediate normal caller.
		claudeProbeTempRoot = PrivateTempRoot
		assertCleanAndUsable(t, homeDir, tempBase)
	})

	t.Run("entry_ctx_err_panic_with_panicking_removeRoot_cleans_dir_and_releases_slot", func(t *testing.T) {
		installPanickingRemoveRoot(t)
		homeDir, tempBase := t.TempDir(), filepath.Join(t.TempDir(), "panic-remove-2")
		for i := range maxConcurrentClaudeProbeCleanupSlots + 2 {
			var armed atomic.Bool
			_, release, err := ClaudeProbeEnvironment(&panicErrContext{Context: t.Context(), armed: &armed}, map[string]string{"HOME": homeDir}, tempBase)
			if err != nil {
				t.Fatalf("iter %d setup: %v", i, err)
			}
			armed.Store(true)
			recoverPanic(t, fmt.Sprintf("entry ctx.Err + panicking removeRoot iter %d", i), func() { _ = release() })
		}
		claudeProbeTempRoot = PrivateTempRoot
		assertCleanAndUsable(t, homeDir, tempBase)
	})

	t.Run("setup_panic_with_panicking_removeRoot_cleans_dir_and_releases_slot", func(t *testing.T) {
		installPanickingRemoveRoot(t)
		homeDir, tempBase := t.TempDir(), filepath.Join(t.TempDir(), "panic-remove-3")
		for i := range maxConcurrentClaudeProbeCleanupSlots + 2 {
			recoverPanic(t, fmt.Sprintf("setup panic + panicking removeRoot iter %d", i), func() {
				_, _, _ = ClaudeProbeEnvironment(&panicErrContext{Context: t.Context(), panicOnCall: 3}, map[string]string{"HOME": homeDir}, tempBase)
			})
		}
		claudeProbeTempRoot = PrivateTempRoot
		assertCleanAndUsable(t, homeDir, tempBase)
	})
}
