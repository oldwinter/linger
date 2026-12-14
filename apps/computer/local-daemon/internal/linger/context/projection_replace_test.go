package lingercontext

import (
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
		sleep:       func(d time.Duration) { sleeps = append(sleeps, d) },
	}

	if err := root.WriteFile("turn1.tmp", []byte("token-1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceProjectionFileWithRetry("turn1.tmp", "token", ops); err != nil {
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
	if err := replaceProjectionFileWithRetry("turn2.tmp", "token", ops); err != nil {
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
		sleep: func(d time.Duration) { sleeps = append(sleeps, d) },
	}

	if err := replaceProjectionFileWithRetry("turn2.tmp", "token", ops); err != nil {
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
		sleep:       func(d time.Duration) { sleeps = append(sleeps, d) },
	}

	err = replaceProjectionFileWithRetry("turn2.tmp", "token", ops)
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
	if len(chmodModes) != 2 || chmodModes[0] != 0o600 || chmodModes[1].Perm() != 0o400 {
		t.Fatalf("expected chmod 0600 then restore 0400, got %v", chmodModes)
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
		sleep:       func(time.Duration) { sleepCalls++ },
	}

	err = replaceProjectionFileWithRetry("turn2.tmp", "token", ops)
	if !errors.Is(err, errUnexpected) {
		t.Fatalf("got %v, want %v", err, errUnexpected)
	}
	if renameAttempts != 1 || sleepCalls != 0 {
		t.Fatalf("non-transient error retried: attempts=%d sleeps=%d", renameAttempts, sleepCalls)
	}
}
