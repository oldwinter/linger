package state_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestAppStoreStudioSnapshotTimelapseDisconnectAndSSEDebounce(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	var notifies atomic.Int32
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore:           cfgStore,
		DataDir:               t.TempDir(),
		OnNotify:              func() { notifies.Add(1) },
		StudioRefreshDebounce: 40 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// 1. Initial connect populates StudioSnapshot via RefreshActiveHost.
	snap := store.Snapshot()
	if snap.StudioSnapshot == nil || len(snap.StudioSnapshot.Agents) < 4 {
		t.Fatalf("expected StudioSnapshot hydrated on connect, got %+v", snap.StudioSnapshot)
	}
	if snap.StudioLastSyncedAt.IsZero() {
		t.Fatal("expected non-zero StudioLastSyncedAt")
	}

	// 2. Explicit RefreshStudioSnapshot mutates state and invokes Notify().
	beforeNotify := notifies.Load()
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.Snapshot.StudioLighting = api.StudioLightingNightQuotaWait
	})
	if err := store.RefreshStudioSnapshot(context.Background()); err != nil {
		t.Fatalf("RefreshStudioSnapshot: %v", err)
	}
	if notifies.Load() <= beforeNotify {
		t.Fatal("expected RefreshStudioSnapshot to invoke Notify")
	}
	if got := store.Snapshot().StudioSnapshot.StudioLighting; got != api.StudioLightingNightQuotaWait {
		t.Fatalf("StudioLighting = %q, want night_quota_wait", got)
	}

	// 3. RefreshStudioTimelapse defaults to redacted=true, and supports explicit unredact=true.
	if err := store.RefreshStudioTimelapse(context.Background(), false); err != nil {
		t.Fatalf("RefreshStudioTimelapse(redacted): %v", err)
	}
	tlSnap := store.Snapshot()
	if tlSnap.StudioTimelapse == nil || !tlSnap.StudioTimelapse.Redacted || tlSnap.StudioTimelapseUnavailable {
		t.Fatalf("expected redacted timelapse in snapshot, got %+v", tlSnap.StudioTimelapse)
	}
	if err := store.RefreshStudioTimelapse(context.Background(), true); err != nil {
		t.Fatalf("RefreshStudioTimelapse(unredacted): %v", err)
	}
	if store.Snapshot().StudioTimelapse.Redacted {
		t.Fatal("expected unredacted timelapse after RefreshStudioTimelapse(true)")
	}
	queries := srv.SnapshotStudioTimelapseQueries()
	if len(queries) < 2 || !strings.Contains(queries[0], "redact=true") || !strings.Contains(queries[1], "redact=false") {
		t.Fatalf("unexpected timelapse queries: %v", queries)
	}

	// 4. HTTP 404 on timelapse marks StudioTimelapseUnavailable without setting a hard error banner.
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.FailTimelapseStatus = http.StatusNotFound
	})
	err = store.RefreshStudioTimelapse(context.Background(), false)
	if !errors.Is(err, api.ErrStudioTimelapseUnavailable) {
		t.Fatalf("expected ErrStudioTimelapseUnavailable, got %v", err)
	}
	snap404 := store.Snapshot()
	if !snap404.StudioTimelapseUnavailable || snap404.StudioTimelapse != nil || snap404.StudioTimelapseErr != "" {
		t.Fatalf("unexpected 404 timelapse state: unavailable=%v tl=%v err=%q",
			snap404.StudioTimelapseUnavailable, snap404.StudioTimelapse, snap404.StudioTimelapseErr)
	}

	// 5. SSE run/card burst triggers a debounced RefreshStudioSnapshot.
	if !srv.WaitSSESubscribers(1, 3*time.Second) {
		t.Fatal("timed out waiting for SSE subscriber to connect before burst")
	}
	srv.ConfigureStudio(func(st *testutil.StudioServerState) {
		st.Snapshot.StudioLighting = api.StudioLightingDay
	})
	beforeReqs := srv.SnapshotStudioRequests()
	for i := 0; i < 3; i++ {
		ev := api.RoomEventEnvelope{
			EventID:    "evt_studio_burst",
			TenantID:   srv.TenantID,
			RoomID:     "room_general",
			RoomSeq:    int64(10 + i),
			EventType:  "agent_run.status_changed",
			OccurredAt: time.Now().UTC(),
			Payload:    json.RawMessage(`{"run_id":"run_1","status":"active","event_ordinal":3}`),
		}
		raw, _ := json.Marshal(ev)
		srv.PushSSE(testutil.SSEFrame{Event: "room.event", Data: string(raw)})
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if srv.SnapshotStudioRequests() > beforeReqs && store.Snapshot().StudioSnapshot.StudioLighting == api.StudioLightingDay {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if store.Snapshot().StudioSnapshot.StudioLighting != api.StudioLightingDay {
		t.Fatalf("expected debounced SSE studio refresh to update StudioLighting to day (reqs before=%d after=%d)",
			beforeReqs, srv.SnapshotStudioRequests())
	}

	// 6. Disconnect resets all Studio snapshot & timelapse state cleanly (never leaks across hosts).
	store.Disconnect()
	afterDisc := store.Snapshot()
	if afterDisc.StudioSnapshot != nil || afterDisc.StudioTimelapse != nil ||
		afterDisc.StudioTimelapseUnavailable || afterDisc.StudioErr != "" || !afterDisc.StudioLastSyncedAt.IsZero() {
		t.Fatalf("expected Disconnect to clear all Studio state, got %+v", afterDisc)
	}
}
