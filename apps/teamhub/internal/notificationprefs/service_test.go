package notificationprefs

import (
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestServicePersistsAcrossRestartAndDefaultsFalse(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := New(Config{StorageRoot: dir, Logger: logger})

	got, err := svc.Get("acc_1")
	if err != nil {
		t.Fatalf("Get default: %v", err)
	}
	if got.SubsessionCompletionNotifications {
		t.Fatalf("default SubsessionCompletionNotifications = true, want false")
	}
	if svc.SubsessionCompletionNotificationsEnabled("acc_1") {
		t.Fatalf("unset default SubsessionCompletionNotificationsEnabled = true, want false")
	}

	saved, err := svc.Update("acc_1", Preferences{SubsessionCompletionNotifications: true})
	if err != nil {
		t.Fatalf("Update true: %v", err)
	}
	if !saved.SubsessionCompletionNotifications {
		t.Fatalf("saved SubsessionCompletionNotifications = false, want true")
	}

	// Simulate a full server restart with a brand new Service instance.
	restarted := New(Config{StorageRoot: dir, Logger: logger})
	afterRestart, err := restarted.Get("acc_1")
	if err != nil {
		t.Fatalf("Get after restart: %v", err)
	}
	if !afterRestart.SubsessionCompletionNotifications {
		t.Fatalf("after restart SubsessionCompletionNotifications = false, want true")
	}
	if !restarted.SubsessionCompletionNotificationsEnabled("acc_1") {
		t.Fatalf("SubsessionCompletionNotificationsEnabled = false, want true")
	}
	if restarted.SubsessionCompletionNotificationsEnabled("acc_other") {
		t.Fatalf("unrelated account leaked true preference")
	}

	// Toggle back off and confirm restart persistence.
	if _, err := restarted.Update("acc_1", Preferences{SubsessionCompletionNotifications: false}); err != nil {
		t.Fatalf("Update false: %v", err)
	}
	restartedAgain := New(Config{StorageRoot: dir, Logger: logger})
	if restartedAgain.SubsessionCompletionNotificationsEnabled("acc_1") {
		t.Fatalf("after toggle off + restart, got true, want false")
	}
}

func TestServiceCorruptAndReadErrorsFailOpenWithoutCachingError(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := New(Config{StorageRoot: dir, Logger: logger})

	// 1. Corrupt JSON file returns ErrCorrupt from Get and FAILS OPEN (true)
	//    for dispatch policy so notifications are never silently swallowed.
	corruptPath := filepath.Join(dir, accountFilename("acc_corrupt"))
	if err := os.WriteFile(corruptPath, []byte("{not-json"), 0o600); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}
	if _, err := svc.Get("acc_corrupt"); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("Get corrupt file err = %v, want ErrCorrupt", err)
	}
	if !svc.SubsessionCompletionNotificationsEnabled("acc_corrupt") {
		t.Fatalf("corrupt file failed closed (false), want fail-open (true)")
	}

	// Error state must NOT be stuck in cache: repairing via Update or external
	// write immediately restores normal quiet behavior.
	if _, err := svc.Update("acc_corrupt", Preferences{SubsessionCompletionNotifications: false}); err != nil {
		t.Fatalf("Update to repair corrupt file: %v", err)
	}
	if svc.SubsessionCompletionNotificationsEnabled("acc_corrupt") {
		t.Fatalf("after repair to false, got true, want false")
	}

	// 2. Non-regular / symlink target returns ErrInvalid and FAILS OPEN (true).
	symlinkPath := filepath.Join(dir, accountFilename("acc_symlink"))
	if err := os.Symlink("/etc/hosts", symlinkPath); err != nil {
		t.Fatalf("create symlink: %v", err)
	}
	if _, err := svc.Get("acc_symlink"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Get symlink err = %v, want ErrInvalid", err)
	}
	if !svc.SubsessionCompletionNotificationsEnabled("acc_symlink") {
		t.Fatalf("symlink error failed closed (false), want fail-open (true)")
	}

	// 3. Unreadable file (IO error) FAILS OPEN (true) even if previously cached as false.
	if _, err := svc.Update("acc_io", Preferences{SubsessionCompletionNotifications: false}); err != nil {
		t.Fatalf("seed acc_io: %v", err)
	}
	if svc.SubsessionCompletionNotificationsEnabled("acc_io") {
		t.Fatalf("seeded acc_io = true, want false")
	}
	ioPath := filepath.Join(dir, accountFilename("acc_io"))
	// Replace regular file with a directory of the same name to force a read error
	// deterministically (works even when tests run as root).
	if err := os.Remove(ioPath); err != nil {
		t.Fatalf("remove acc_io file: %v", err)
	}
	if err := os.Mkdir(ioPath, 0o700); err != nil {
		t.Fatalf("mkdir acc_io: %v", err)
	}
	if _, err := svc.Get("acc_io"); err == nil {
		t.Fatalf("Get directory-backed pref file succeeded, want error")
	}
	if !svc.SubsessionCompletionNotificationsEnabled("acc_io") {
		t.Fatalf("IO/type error failed closed (false), want fail-open (true)")
	}

	// Recovering the path back to missing restores clean default false.
	if err := os.Remove(ioPath); err != nil {
		t.Fatalf("remove acc_io dir: %v", err)
	}
	if svc.SubsessionCompletionNotificationsEnabled("acc_io") {
		t.Fatalf("after removing broken dir, missing file should default false")
	}

	// 4. Nil service fails open consistently with Get returning ErrUnavailable.
	var nilSvc *Service
	if !nilSvc.SubsessionCompletionNotificationsEnabled("acc_nil") {
		t.Fatalf("nil service failed closed (false), want fail-open (true)")
	}
}

func TestServiceCacheRefreshesOnExternalWriteStatChangeAndTTL(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	var nowUnixNano atomic.Int64
	base := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	nowUnixNano.Store(base.UnixNano())
	clock := func() time.Time { return time.Unix(0, nowUnixNano.Load()).UTC() }

	svcA := New(Config{StorageRoot: dir, Logger: logger, CacheTTL: 2 * time.Second, Now: clock})
	svcB := New(Config{StorageRoot: dir, Logger: logger, CacheTTL: 2 * time.Second, Now: clock})

	// Warm svcA cache with default (missing file -> false).
	if svcA.SubsessionCompletionNotificationsEnabled("acc_ext") {
		t.Fatalf("initial acc_ext = true, want false")
	}

	// External instance svcB updates to true -> svcA detects file existence
	// change via stat immediately without waiting for TTL.
	if _, err := svcB.Update("acc_ext", Preferences{SubsessionCompletionNotifications: true}); err != nil {
		t.Fatalf("svcB Update true: %v", err)
	}
	if !svcA.SubsessionCompletionNotificationsEnabled("acc_ext") {
		t.Fatalf("svcA kept stale false after external creation, want true")
	}

	// External instance svcB flips back to false (size also changes: "true" vs "false").
	if _, err := svcB.Update("acc_ext", Preferences{SubsessionCompletionNotifications: false}); err != nil {
		t.Fatalf("svcB Update false: %v", err)
	}
	if svcA.SubsessionCompletionNotificationsEnabled("acc_ext") {
		t.Fatalf("svcA kept stale true after external update, want false")
	}

	// Even if a same-size, same-mtime rewrite happened on a coarse-timestamp FS,
	// advancing past CacheTTL forces a reload.
	filePath := filepath.Join(dir, accountFilename("acc_ext"))
	origStat, err := os.Stat(filePath)
	if err != nil {
		t.Fatalf("stat pref file: %v", err)
	}
	// Craft an equal-length JSON payload with true (pad one space vs "false").
	sameLenTrue := `{"version": 1,"preferences": {"subsession_completion_notifications": true}}`
	rawFalse, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatalf("read false file: %v", err)
	}
	// Pad sameLenTrue with trailing spaces to match exact byte size of rawFalse.
	for len(sameLenTrue) < len(rawFalse) {
		sameLenTrue += " "
	}
	if err := os.WriteFile(filePath, []byte(sameLenTrue[:len(rawFalse)]), 0o600); err != nil {
		t.Fatalf("write same-len true: %v", err)
	}
	if err := os.Chtimes(filePath, origStat.ModTime(), origStat.ModTime()); err != nil {
		t.Fatalf("restore mtime: %v", err)
	}

	// Advance clock past CacheTTL -> svcA reloads from disk.
	nowUnixNano.Store(base.Add(3 * time.Second).UnixNano())
	if !svcA.SubsessionCompletionNotificationsEnabled("acc_ext") {
		t.Fatalf("after TTL expiry, svcA did not reload updated file")
	}
}

func TestServiceConcurrentReadWriteRaceSafety(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := New(Config{StorageRoot: dir, Logger: logger, CacheTTL: 5 * time.Millisecond})

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		enabled := i%2 == 0
		go func(v bool) {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				_, _ = svc.Update("acc_race", Preferences{SubsessionCompletionNotifications: v})
				_ = svc.SubsessionCompletionNotificationsEnabled("acc_race")
				_, _ = svc.Get("acc_race")
			}
		}(enabled)
	}
	wg.Wait()
}
