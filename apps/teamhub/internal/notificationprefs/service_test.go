package notificationprefs

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestServicePersistsAcrossRestartAndDefaultsFalse(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	svc := New(Config{StorageRoot: dir})

	got, err := svc.Get("acc_1")
	if err != nil {
		t.Fatalf("Get default: %v", err)
	}
	if got.SubsessionCompletionNotifications {
		t.Fatalf("default SubsessionCompletionNotifications = true, want false")
	}

	saved, err := svc.Update("acc_1", Preferences{SubsessionCompletionNotifications: true})
	if err != nil {
		t.Fatalf("Update true: %v", err)
	}
	if !saved.SubsessionCompletionNotifications {
		t.Fatalf("saved SubsessionCompletionNotifications = false, want true")
	}

	// Simulate a full server restart with a brand new Service instance.
	restarted := New(Config{StorageRoot: dir})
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
	restartedAgain := New(Config{StorageRoot: dir})
	if restartedAgain.SubsessionCompletionNotificationsEnabled("acc_1") {
		t.Fatalf("after toggle off + restart, got true, want false")
	}
}

func TestServiceCorruptFileRecoversToDefaultAndConcurrentAccess(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	corruptPath := filepath.Join(dir, accountFilename("acc_corrupt"))
	if err := os.WriteFile(corruptPath, []byte("{not-json"), 0o600); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}

	svc := New(Config{StorageRoot: dir})
	got, err := svc.Get("acc_corrupt")
	if err != nil {
		t.Fatalf("Get corrupt file: %v", err)
	}
	if got.SubsessionCompletionNotifications {
		t.Fatalf("corrupt file recovered to true, want false")
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		enabled := i%2 == 0
		go func(v bool) {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				_, _ = svc.Update("acc_race", Preferences{SubsessionCompletionNotifications: v})
				_ = svc.SubsessionCompletionNotificationsEnabled("acc_race")
			}
		}(enabled)
	}
	wg.Wait()
}
