package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReloadAndWaitLoadedRejectsStaleLoadedWhenReloadFailsAsynchronously(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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

func TestReloadAndWaitLoadedFailsClosedWhenReloadExitsErrorAndStatusStaysLoaded(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	// Model starts "loaded" and status.json STAYS "loaded" even when the reload
	// job emits ENGINE_START_FAILED and exits non-zero (exit 1).
	fake.write("status.json", status(model(testModel, "loaded")))

	library := newEnsureLibrary(t, fake, 5*time.Second)
	library.progressInterval = time.Hour
	library.Refresh(context.Background())
	if err := library.awaitSettled(context.Background()); err != nil {
		t.Fatal(err)
	}

	gate := filepath.Join(fake.state, "reload-unchanged-loaded-hold")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	release := func() { _ = os.Remove(gate) }
	t.Cleanup(release)

	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: errorLine(testModel, "ENGINE_START_FAILED", ""), WaitFile: "reload-unchanged-loaded-hold"},
		},
		Exit:        1,
		StatusAfter: nil, // status.json deliberately remains "loaded"
	})

	done := make(chan error, 1)
	go func() {
		done <- library.ReloadAndWaitLoaded(context.Background(), testModel, 5*time.Second)
	}()

	waitFor(t, "reload job started", func() bool {
		return len(callsWithPrefix(fake, "load ")) == 1
	})

	select {
	case err := <-done:
		t.Fatalf("ReloadAndWaitLoaded returned early (%v) before reload job exited", err)
	case <-time.After(120 * time.Millisecond):
	}

	release()
	err := <-done
	if err == nil {
		t.Fatal("ReloadAndWaitLoaded succeeded despite ENGINE_START_FAILED (exit 1) with unchanged loaded status")
	}
	if code := loadCode(err); code != "ENGINE_START_FAILED" {
		t.Fatalf("loadCode = %q, want ENGINE_START_FAILED (err=%v)", code, err)
	}
}

func TestReloadAndWaitLoadedFailsClosedOnNonZeroExitWithoutErrorEventAndStatusStaysLoaded(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))

	library := newEnsureLibrary(t, fake, 5*time.Second)
	library.progressInterval = time.Hour
	library.Refresh(context.Background())
	if err := library.awaitSettled(context.Background()); err != nil {
		t.Fatal(err)
	}

	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
		},
		Exit:        1,
		StatusAfter: nil, // status.json remains "loaded" and no error event emitted
	})

	err := library.ReloadAndWaitLoaded(context.Background(), testModel, 5*time.Second)
	if err == nil {
		t.Fatal("ReloadAndWaitLoaded succeeded despite non-zero exit without result event")
	}
	if code := loadCode(err); code != CodeToolFailed {
		t.Fatalf("loadCode = %q, want %q (err=%v)", code, CodeToolFailed, err)
	}
}

func TestReloadAndWaitLoadedFailsClosedOnResultOkFalseWithUnchangedLoaded(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	// Model starts "loaded" and status.json STAYS "loaded" even though the
	// reload job ends with a terminal result event reporting ok:false (exit 0).
	fake.write("status.json", status(model(testModel, "loaded")))

	library := newEnsureLibrary(t, fake, 5*time.Second)
	library.progressInterval = time.Hour
	library.Refresh(context.Background())
	if err := library.awaitSettled(context.Background()); err != nil {
		t.Fatal(err)
	}

	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: json.RawMessage(fmt.Sprintf(`{"schema":"localmodels.library-event/v1","event":"result","ok":false,"code":"ENGINE_START_FAILED","model":{"id":%q}}`, testModel))},
		},
		Exit:        0,
		StatusAfter: nil, // status.json deliberately remains "loaded"
	})

	err := library.ReloadAndWaitLoaded(context.Background(), testModel, 5*time.Second)
	if err == nil {
		t.Fatal("ReloadAndWaitLoaded succeeded despite result ok:false (exit 0) with unchanged loaded status")
	}
	if code := loadCode(err); code != "ENGINE_START_FAILED" {
		t.Fatalf("loadCode = %q, want ENGINE_START_FAILED (err=%v)", code, err)
	}
}

func TestReloadAndWaitLoadedFailsClosedOnResultForWrongModelWithUnchangedLoaded(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	// Model starts "loaded" and status.json STAYS "loaded" even though the
	// reload job ends with ok:true for a DIFFERENT model (exit 0).
	fake.write("status.json", status(model(testModel, "loaded")))

	library := newEnsureLibrary(t, fake, 5*time.Second)
	library.progressInterval = time.Hour
	library.Refresh(context.Background())
	if err := library.awaitSettled(context.Background()); err != nil {
		t.Fatal(err)
	}

	fake.script("load", fakeScript{
		Lines: []fakeLine{
			{Line: progressLine(testModel, "load", 0, 2)},
			{Line: resultLine("another-model")},
		},
		Exit:        0,
		StatusAfter: nil, // status.json deliberately remains "loaded"
	})

	err := library.ReloadAndWaitLoaded(context.Background(), testModel, 5*time.Second)
	if err == nil {
		t.Fatal("ReloadAndWaitLoaded succeeded despite result for wrong model (exit 0) with unchanged loaded status")
	}
	if code := loadCode(err); code != CodeLoadFailed {
		t.Fatalf("loadCode = %q, want %q (err=%v)", code, CodeLoadFailed, err)
	}
}
