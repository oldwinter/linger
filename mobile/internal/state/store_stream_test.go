package state

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
)

func TestApplyRealtimeStateDeduplicatesIdenticalReconnectNotifications(t *testing.T) {
	t.Parallel()
	var notifyCount atomic.Int32
	store := NewAppStore(Options{
		ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:     t.TempDir(),
		OnNotify: func() {
			notifyCount.Add(1)
		},
	})
	defer store.Close()

	ctx := context.Background()
	gen := store.connGen

	// First transition into StateReconnecting notifies once.
	connRefused := errors.New("dial tcp 127.0.0.1:48210: connection refused")
	if !store.applyRealtimeState(ctx, gen, realtime.StateReconnecting, connRefused) {
		t.Fatal("expected initial StateReconnecting transition to report changed=true")
	}
	if got := notifyCount.Load(); got != 1 {
		t.Fatalf("notify count = %d, want 1", got)
	}

	// Repeated identical reconnect backoff errors must NOT trigger redundant UI repaints.
	for i := 0; i < 4; i++ {
		if store.applyRealtimeState(ctx, gen, realtime.StateReconnecting, errors.New("dial tcp 127.0.0.1:48210: connection refused")) {
			t.Fatalf("iteration %d: expected duplicate StateReconnecting error to report changed=false", i)
		}
	}
	if got := notifyCount.Load(); got != 1 {
		t.Fatalf("notify count after duplicate reconnect errors = %d, want 1", got)
	}

	// A materially different error updates transientError and notifies once.
	if !store.applyRealtimeState(ctx, gen, realtime.StateReconnecting, errors.New("i/o timeout")) {
		t.Fatal("expected changed reconnect error to report changed=true")
	}
	if got := notifyCount.Load(); got != 2 {
		t.Fatalf("notify count after changed error = %d, want 2", got)
	}

	// Stale generation callbacks are ignored completely.
	if store.applyRealtimeState(ctx, gen+99, realtime.StateExpired, nil) {
		t.Fatal("expected stale generation callback to be ignored")
	}
	if got := notifyCount.Load(); got != 2 {
		t.Fatalf("notify count after stale gen = %d, want 2", got)
	}

	// Transitioning to StateConnected notifies once; duplicate StateConnected does not.
	if !store.applyRealtimeState(ctx, gen, realtime.StateConnected, nil) {
		t.Fatal("expected StateConnected transition to report changed=true")
	}
	if got := notifyCount.Load(); got != 3 {
		t.Fatalf("notify count after StateConnected = %d, want 3", got)
	}
	if store.applyRealtimeState(ctx, gen, realtime.StateConnected, nil) {
		t.Fatal("expected duplicate StateConnected to report changed=false")
	}
	if got := notifyCount.Load(); got != 3 {
		t.Fatalf("notify count after duplicate StateConnected = %d, want 3", got)
	}
}
