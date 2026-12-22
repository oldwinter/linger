package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReloadAndWaitLoadedRejectsStaleLoadedWhenReloadFailsAsynchronously(t *testing.T) {
	fake := newFakeTool(t)
	// Model starts in "loaded" state BEFORE reload is triggered.
	fake.write("status.json", status(model(testModel, "loaded")))

	library := newEnsureLibrary(t, fake, 5*time.Second)
	library.progressInterval = time.Hour
	library.Refresh(context.Background())
	if err := library.awaitSettled(context.Background()); err != nil {
		t.Fatal(err)
	}

	gate := filepath.Join(fake.state, "reload-fail-hold")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	release := func() { _ = os.Remove(gate) }
	t.Cleanup(release)

	failedModel := model(testModel, "failed")
	failedModel["error"] = map[string]any{
		"code":   "ENGINE_START_FAILED",
		"detail": "reloaded engine crashed during startup",
	}
	failedSnap, _ := json.Marshal(status(failedModel))
	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: errorLine(testModel, "ENGINE_START_FAILED", ""), WaitFile: "reload-fail-hold"},
		},
		Exit:        1,
		StatusAfter: failedSnap,
	})

	done := make(chan error, 1)
	go func() {
		done <- library.ReloadAndWaitLoaded(context.Background(), testModel, 5*time.Second)
	}()

	waitFor(t, "reload job started", func() bool {
		return len(callsWithPrefix(fake, "load ")) == 1
	})

	// Must NOT accept the stale pre-reload "loaded" snapshot while the reload job is still running.
	select {
	case err := <-done:
		t.Fatalf("ReloadAndWaitLoaded returned early (%v) on stale pre-reload loaded snapshot", err)
	case <-time.After(120 * time.Millisecond):
	}

	release()
	err := <-done
	if err == nil {
		t.Fatal("ReloadAndWaitLoaded succeeded despite asynchronous reload failure")
	}
	if code := loadCode(err); code != "ENGINE_START_FAILED" {
		t.Fatalf("loadCode = %q, want ENGINE_START_FAILED (err=%v)", code, err)
	}
}

func TestReloadAndWaitLoadedWaitsForFreshPostReloadLoaded(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))

	library := newEnsureLibrary(t, fake, 5*time.Second)
	library.progressInterval = time.Hour
	library.Refresh(context.Background())
	if err := library.awaitSettled(context.Background()); err != nil {
		t.Fatal(err)
	}

	release := holdLoad(t, fake)

	done := make(chan error, 1)
	go func() {
		done <- library.ReloadAndWaitLoaded(context.Background(), testModel, 5*time.Second)
	}()

	waitFor(t, "reload job started", func() bool {
		return len(callsWithPrefix(fake, "load ")) == 1
	})

	// Must stay blocked while reload job is in flight despite stale pre-reload "loaded".
	select {
	case err := <-done:
		t.Fatalf("ReloadAndWaitLoaded returned early (%v) before reload job settled", err)
	case <-time.After(120 * time.Millisecond):
	}

	release()
	if err := <-done; err != nil {
		t.Fatalf("ReloadAndWaitLoaded after fresh loaded = %v, want nil", err)
	}
}
