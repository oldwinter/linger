package lingercontext

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func TestReplaceProjectionFileWithRetryFirstTurnCreateAndSecondTurnOverwrite(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	var sleeps []time.Duration
	var chmodCalls int
	ops := projectionReplaceOps{
		stat: root.Stat,
		chmod: func(name string, mode os.FileMode) error {
			chmodCalls++
			return chmodOpened(root, name, mode)
		},
		rename:      root.Rename,
		isRetryable: func(error) bool { return false },
		delays:      []time.Duration{time.Millisecond, 2 * time.Millisecond},
		sleep: func(_ context.Context, d time.Duration) error {
			sleeps = append(sleeps, d)
			return nil
		},
	}

	if err := root.WriteFile("turn1.tmp", []byte("token-1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceProjectionFileWithRetry(t.Context(), "turn1.tmp", "token", ops); err != nil {
		t.Fatalf("turn 1 replace failed: %v", err)
	}
	if chmodCalls != 0 {
		t.Fatalf("turn 1 create should not chmod missing target, got %d chmod calls", chmodCalls)
	}
	got, err := root.ReadFile("token")
	if err != nil || string(got) != "token-1\n" {
		t.Fatalf("turn 1 content = %q, err = %v", got, err)
	}

	if err := root.WriteFile("turn2.tmp", []byte("token-2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceProjectionFileWithRetry(t.Context(), "turn2.tmp", "token", ops); err != nil {
		t.Fatalf("turn 2 overwrite failed: %v", err)
	}
	if chmodCalls != 1 {
		t.Fatalf("turn 2 overwrite should chmod existing target once, got %d", chmodCalls)
	}
	if len(sleeps) != 0 {
		t.Fatalf("unexpected retries without transient errors: %v", sleeps)
	}
	got, err = root.ReadFile("token")
	if err != nil || string(got) != "token-2\n" {
		t.Fatalf("turn 2 content = %q, err = %v", got, err)
	}
}

func TestReplaceProjectionFileWithRetryRecoversFromTransientLockConflicts(t *testing.T) {
	errSharing := errors.New("sharing violation")
	errAccess := errors.New("access denied")
	isTransient := func(err error) bool {
		return errors.Is(err, errSharing) || errors.Is(err, errAccess)
	}

	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	if err := root.WriteFile("token", []byte("turn1\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile("turn2.tmp", []byte("turn2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	chmodAttempts := 0
	renameAttempts := 0
	var sleeps []time.Duration
	ops := projectionReplaceOps{
		stat: root.Stat,
		chmod: func(name string, mode os.FileMode) error {
			chmodAttempts++
			if chmodAttempts == 1 {
				return errAccess
			}
			return chmodOpened(root, name, mode)
		},
		rename: func(source, target string) error {
			renameAttempts++
			if renameAttempts <= 2 {
				return errSharing
			}
			return root.Rename(source, target)
		},
		isRetryable: isTransient,
		delays: []time.Duration{
			10 * time.Millisecond,
			20 * time.Millisecond,
			40 * time.Millisecond,
		},
		sleep: func(_ context.Context, d time.Duration) error {
			sleeps = append(sleeps, d)
			return nil
		},
	}

	if err := replaceProjectionFileWithRetry(t.Context(), "turn2.tmp", "token", ops); err != nil {
		t.Fatalf("expected retry recovery, got: %v", err)
	}
	if chmodAttempts != 2 || renameAttempts != 3 {
		t.Fatalf("attempts = (chmod:%d, rename:%d), want (2, 3)", chmodAttempts, renameAttempts)
	}
	if len(sleeps) != 3 {
		t.Fatalf("sleeps = %v, want 3 backoff sleeps", sleeps)
	}
	got, err := root.ReadFile("token")
	if err != nil || string(got) != "turn2\n" {
		t.Fatalf("overwritten content = %q, err = %v", got, err)
	}
}

func TestReplaceProjectionFileWithRetryReturnsClearErrorWhenRetriesExhaustedAndRestoresMode(t *testing.T) {
	errSharing := errors.New("sharing violation")
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	if err := root.WriteFile("token", []byte("turn1\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	initialInfo, err := root.Stat("token")
	if err != nil {
		t.Fatal(err)
	}
	if initialInfo.Mode().Perm()&0o222 != 0 {
		t.Fatalf("expected read-only initial mode, got %04o", initialInfo.Mode().Perm())
	}
	if err := root.WriteFile("turn2.tmp", []byte("turn2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var chmodModes []os.FileMode
	renameAttempts := 0
	var sleeps []time.Duration
	ops := projectionReplaceOps{
		stat: root.Stat,
		chmod: func(name string, mode os.FileMode) error {
			chmodModes = append(chmodModes, mode)
			return chmodOpened(root, name, mode)
		},
		rename: func(string, string) error {
			renameAttempts++
			return errSharing
		},
		isRetryable: func(err error) bool { return errors.Is(err, errSharing) },
		delays:      []time.Duration{10 * time.Millisecond, 20 * time.Millisecond},
		sleep: func(_ context.Context, d time.Duration) error {
			sleeps = append(sleeps, d)
			return nil
		},
	}

	err = replaceProjectionFileWithRetry(t.Context(), "turn2.tmp", "token", ops)
	if err == nil {
		t.Fatal("expected error after exhausting retries")
	}
	if !errors.Is(err, errSharing) {
		t.Fatalf("error %v does not wrap %v", err, errSharing)
	}
	if !strings.Contains(err.Error(), "after 3 attempts") {
		t.Fatalf("error %q did not report attempt count", err.Error())
	}
	if renameAttempts != 3 || len(sleeps) != 2 {
		t.Fatalf("renameAttempts=%d sleeps=%d, want 3 and 2", renameAttempts, len(sleeps))
	}
	if len(chmodModes) != 2 || chmodModes[0] != 0o600 || chmodModes[1] != initialInfo.Mode() {
		t.Fatalf("expected chmod 0600 then restore %04o, got %v", initialInfo.Mode().Perm(), chmodModes)
	}
	restoredInfo, statErr := root.Stat("token")
	if statErr != nil || restoredInfo.Mode().Perm() != initialInfo.Mode().Perm() || restoredInfo.Mode().Perm()&0o222 != 0 {
		t.Fatalf("restored mode = %v (err=%v), want read-only %04o", restoredInfo, statErr, initialInfo.Mode().Perm())
	}
	got, readErr := root.ReadFile("token")
	if readErr != nil || string(got) != "turn1\n" {
		t.Fatalf("original file corrupted: %q, err=%v", got, readErr)
	}
}

func TestReplaceProjectionFileWithRetryDoesNotRetryNonTransientError(t *testing.T) {
	errUnexpected := errors.New("cross-device link")
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	if err := root.WriteFile("token", []byte("turn1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile("turn2.tmp", []byte("turn2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	renameAttempts := 0
	sleepCalls := 0
	ops := projectionReplaceOps{
		stat:  root.Stat,
		chmod: func(name string, mode os.FileMode) error { return chmodOpened(root, name, mode) },
		rename: func(string, string) error {
			renameAttempts++
			return errUnexpected
		},
		isRetryable: func(error) bool { return false },
		delays:      []time.Duration{10 * time.Millisecond, 20 * time.Millisecond},
		sleep: func(context.Context, time.Duration) error {
			sleepCalls++
			return nil
		},
	}

	err = replaceProjectionFileWithRetry(t.Context(), "turn2.tmp", "token", ops)
	if !errors.Is(err, errUnexpected) {
		t.Fatalf("got %v, want %v", err, errUnexpected)
	}
	if renameAttempts != 1 || sleepCalls != 0 {
		t.Fatalf("non-transient error retried: attempts=%d sleeps=%d", renameAttempts, sleepCalls)
	}
}

func TestReplaceProjectionFileWithRetryHonorsContextCancellationAndSharedBudget(t *testing.T) {
	errSharing := errors.New("sharing violation")
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.WriteFile("token", []byte("turn1\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile("turn2.tmp", []byte("turn2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("context cancellation aborts backoff immediately", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		renameAttempts := 0
		sleepCalls := 0
		ops := projectionReplaceOps{
			stat:  root.Stat,
			chmod: func(name string, mode os.FileMode) error { return chmodOpened(root, name, mode) },
			rename: func(string, string) error {
				renameAttempts++
				return errSharing
			},
			isRetryable: func(err error) bool { return errors.Is(err, errSharing) },
			delays:      []time.Duration{50 * time.Millisecond, 100 * time.Millisecond, 200 * time.Millisecond},
			sleep: func(waitCtx context.Context, _ time.Duration) error {
				sleepCalls++
				cancel()
				return waitCtx.Err()
			},
		}
		err := replaceProjectionFileWithRetry(ctx, "turn2.tmp", "token", ops)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("got %v, want context.Canceled", err)
		}
		if renameAttempts != 1 || sleepCalls != 1 {
			t.Fatalf("expected immediate stop on cancel, got renameAttempts=%d sleepCalls=%d", renameAttempts, sleepCalls)
		}
	})

	t.Run("shared maxTotalWait bounds cumulative wait across stat, chmod, and rename", func(t *testing.T) {
		statAttempts := 0
		chmodAttempts := 0
		renameAttempts := 0
		var totalWait time.Duration
		ops := projectionReplaceOps{
			stat: func(name string) (os.FileInfo, error) {
				statAttempts++
				if statAttempts <= 2 {
					return nil, errSharing
				}
				return root.Stat(name)
			},
			chmod: func(name string, mode os.FileMode) error {
				chmodAttempts++
				if chmodAttempts == 1 {
					return errSharing
				}
				return chmodOpened(root, name, mode)
			},
			rename: func(string, string) error {
				renameAttempts++
				return errSharing
			},
			isRetryable:  func(err error) bool { return errors.Is(err, errSharing) },
			delays:       []time.Duration{40 * time.Millisecond, 80 * time.Millisecond, 120 * time.Millisecond, 200 * time.Millisecond},
			maxTotalWait: 180 * time.Millisecond,
			sleep: func(_ context.Context, d time.Duration) error {
				totalWait += d
				return nil
			},
		}
		err := replaceProjectionFileWithRetry(t.Context(), "turn2.tmp", "token", ops)
		if !errors.Is(err, errSharing) || !strings.Contains(err.Error(), "retry budget exhausted") {
			t.Fatalf("got %v, want retry budget exhausted wrapping sharing violation", err)
		}
		if totalWait > 180*time.Millisecond {
			t.Fatalf("totalWait = %v exceeded maxTotalWait 180ms", totalWait)
		}
	})
}

func TestReplaceProjectionFileWithRetryRetriesRollbackChmodAndReportsFailure(t *testing.T) {
	errSharing := errors.New("sharing violation")
	errRollback := errors.New("rollback access denied")
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.WriteFile("token", []byte("turn1\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile("turn2.tmp", []byte("turn2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rollbackAttempts := 0
	ops := projectionReplaceOps{
		stat: root.Stat,
		chmod: func(name string, mode os.FileMode) error {
			if mode == 0o600 {
				return chmodOpened(root, name, mode)
			}
			rollbackAttempts++
			return errRollback
		},
		rename:         func(string, string) error { return errSharing },
		isRetryable:    func(err error) bool { return errors.Is(err, errSharing) || errors.Is(err, errRollback) },
		delays:         []time.Duration{time.Millisecond},
		rollbackDelays: []time.Duration{time.Millisecond, 2 * time.Millisecond},
		sleep:          func(context.Context, time.Duration) error { return nil },
	}

	err = replaceProjectionFileWithRetry(t.Context(), "turn2.tmp", "token", ops)
	if !errors.Is(err, errSharing) || !errors.Is(err, errRollback) {
		t.Fatalf("got %v, want joined rename and rollback errors", err)
	}
	if rollbackAttempts != 3 {
		t.Fatalf("rollbackAttempts = %d, want 3 bounded attempts", rollbackAttempts)
	}
}

func TestRemoveTemporaryFileWithRetryRetriesAndReportsCleanupError(t *testing.T) {
	errSharing := errors.New("sharing violation")

	t.Run("recovers from transient remove lock", func(t *testing.T) {
		attempts := 0
		err := removeTemporaryFileWithRetry(t.Context(), ".teamhub/cli/.publish-abc", temporaryRemoveOps{
			remove: func(string) error {
				attempts++
				if attempts < 3 {
					return errSharing
				}
				return nil
			},
			isRetryable:  func(err error) bool { return errors.Is(err, errSharing) },
			delays:       []time.Duration{time.Millisecond, 2 * time.Millisecond},
			maxTotalWait: 10 * time.Millisecond,
			sleep:        func(context.Context, time.Duration) error { return nil },
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if attempts != 3 {
			t.Fatalf("attempts = %d, want 3", attempts)
		}
	})

	t.Run("surfaces cleanup failure when retries exhausted", func(t *testing.T) {
		attempts := 0
		err := removeTemporaryFileWithRetry(t.Context(), ".teamhub/cli/.publish-abc", temporaryRemoveOps{
			remove: func(string) error {
				attempts++
				return errSharing
			},
			isRetryable:  func(err error) bool { return errors.Is(err, errSharing) },
			delays:       []time.Duration{time.Millisecond, 2 * time.Millisecond},
			maxTotalWait: 10 * time.Millisecond,
			sleep:        func(context.Context, time.Duration) error { return nil },
		})
		if !errors.Is(err, errSharing) {
			t.Fatalf("got %v, want %v", err, errSharing)
		}
		if attempts != 3 {
			t.Fatalf("attempts = %d, want 3", attempts)
		}
	})
}
