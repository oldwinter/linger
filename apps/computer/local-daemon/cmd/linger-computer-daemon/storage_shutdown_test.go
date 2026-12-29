package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

type recordingStorageLifecycle struct {
	mu                     sync.Mutex
	events                 []string
	reclaimStopEntered     chan struct{}
	reclaimStopRelease     <-chan struct{}
	panicOnStopDropWatcher bool
}

func (r *recordingStorageLifecycle) record(event string) {
	r.mu.Lock()
	r.events = append(r.events, event)
	r.mu.Unlock()
}

func (r *recordingStorageLifecycle) snapshot() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.events...)
}

func (r *recordingStorageLifecycle) StartHistoryReclaimAutoHygiene(context.Context) {
	r.record("start_reclaim")
}

func (r *recordingStorageLifecycle) StopHistoryReclaimAutoHygiene() {
	r.record("stop_reclaim_begin")
	if r.reclaimStopEntered != nil {
		close(r.reclaimStopEntered)
	}
	if r.reclaimStopRelease != nil {
		<-r.reclaimStopRelease
	}
	r.record("stop_reclaim_done")
}

func (r *recordingStorageLifecycle) StartDropWatcher(context.Context) {
	r.record("start_drop")
}

func (r *recordingStorageLifecycle) StopDropWatcher() {
	r.record("stop_drop")
	if r.panicOnStopDropWatcher {
		panic("injected stop_drop panic")
	}
}

func TestStartDaemonStorageBackgroundTasksLIFOOrderAndDrain(t *testing.T) {
	t.Parallel()

	// Nil receiver must return a safe no-op cleanup.
	noop := startDaemonStorageBackgroundTasks(t.Context(), nil)
	noop()
	noop()

	entered := make(chan struct{})
	release := make(chan struct{})
	rec := &recordingStorageLifecycle{
		reclaimStopEntered: entered,
		reclaimStopRelease: release,
	}

	stop := startDaemonStorageBackgroundTasks(t.Context(), rec)
	wantStart := []string{"start_reclaim", "start_drop"}
	if got := rec.snapshot(); !slices.Equal(got, wantStart) {
		t.Fatalf("start order = %v, want %v", got, wantStart)
	}

	stopDone := make(chan struct{})
	go func() {
		defer close(stopDone)
		stop()
	}()

	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("StopHistoryReclaimAutoHygiene was not called during cleanup")
	}
	select {
	case <-stopDone:
		t.Fatal("cleanup returned before StopHistoryReclaimAutoHygiene finished draining")
	default:
	}

	close(release)
	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup did not return after StopHistoryReclaimAutoHygiene finished")
	}

	// Idempotent second call must not invoke stop hooks again.
	stop()

	wantAll := []string{
		"start_reclaim",
		"start_drop",
		"stop_drop",
		"stop_reclaim_begin",
		"stop_reclaim_done",
	}
	if got := rec.snapshot(); !slices.Equal(got, wantAll) {
		t.Fatalf("lifecycle sequence = %v, want %v", got, wantAll)
	}
}

func TestStartDaemonStorageBackgroundTasksDrainsReclaimEvenIfDropStopPanics(t *testing.T) {
	t.Parallel()
	rec := &recordingStorageLifecycle{panicOnStopDropWatcher: true}
	stop := startDaemonStorageBackgroundTasks(t.Context(), rec)

	var recovered any
	func() {
		defer func() { recovered = recover() }()
		stop()
	}()
	if recovered == nil {
		t.Fatal("expected injected StopDropWatcher panic to propagate after defer ran")
	}
	want := []string{
		"start_reclaim",
		"start_drop",
		"stop_drop",
		"stop_reclaim_begin",
		"stop_reclaim_done",
	}
	if got := rec.snapshot(); !slices.Equal(got, want) {
		t.Fatalf("lifecycle sequence after panic = %v, want %v", got, want)
	}
}

func TestStartDaemonStorageBackgroundTasksRealServiceDrainsBeforeViewsClose(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	views, err := lingercontext.OpenViewStore(
		filepath.Join(stateDir, "context-views.sqlite"),
		filepath.Join(stateDir, "context-views"),
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}

	var order []string
	func() {
		defer func() {
			order = append(order, "views_close")
			_ = views.Close()
		}()
		svc := newDaemonStorageManager(
			computerconfig.Config{
				StateDirectory:                stateDir,
				AssistantWorkspacesInstanceID: "inst-shutdown-drain",
			},
			"",
			homeDir,
			views,
			func() *daemon.Daemon { return nil },
			func() *localtools.Manager { return nil },
		)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		stopTasks := startDaemonStorageBackgroundTasks(ctx, svc)
		defer func() {
			stopTasks()
			order = append(order, "storage_background_stopped")
		}()
	}()

	want := []string{"storage_background_stopped", "views_close"}
	if !slices.Equal(order, want) {
		t.Fatalf("shutdown defer order = %v, want %v", order, want)
	}
}
