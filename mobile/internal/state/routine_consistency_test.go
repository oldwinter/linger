package state

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func routineIDs(rows []api.Routine) []string {
	var ids []string
	for _, row := range rows {
		ids = append(ids, row.ID)
	}
	slices.Sort(ids)
	return ids
}

func TestRoutineDirectoryChanges(t *testing.T) {
	t.Parallel()
	var changed atomic.Bool
	var requests atomic.Int32
	f := newRoomFeed(t, 2, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/tenants/ten_1/rooms" && changed.Load() {
			_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: []api.RoomListItem{{ID: "room_general", TenantID: "ten_1"}, {ID: "room_3", TenantID: "ten_1"}}})
			return true
		}
		if !strings.HasSuffix(r.URL.Path, "/routines") {
			return false
		}
		requests.Add(1)
		id := strings.Split(r.URL.Path, "/")[3]
		_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: id, RoomID: id}, {ID: "shared", RoomID: id}}})
		return true
	})
	f.connected(t)
	requests.Store(0)
	changed.Store(true)
	f.PushSSE(testutil.SSEFrame{Event: "resource.invalidated", Data: `{"resource":"directory","tenant_id":"ten_1"}`})
	f.flush(t)
	snap := f.store.Snapshot()
	cached, err := f.store.Cache().ListRoutines(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	online, offline := routineIDs(snap.Routines), routineIDs(cached)
	t.Logf("directory online=%v cache=%v requests=%d", online, offline, requests.Load())
	want := []string{"room_3", "room_general", "shared"}
	if len(snap.Rooms) != 2 || snap.Rooms[1].ID != "room_3" || !slices.Equal(online, want) || !slices.Equal(offline, want) || requests.Load() != 1 {
		t.Fatal("expected only the newly joined room to load and the departed room to disappear")
	}
}

// Exercise both sides of the read boundary on a single ordered SSE stream.
// A replay before the GET is covered. A second change after it starts is not.
func TestRoutineReplayReadBoundary(t *testing.T) {
	t.Parallel()
	var requests, revision atomic.Int32
	var gate atomic.Bool
	directory, read := make(chan struct{}), make(chan struct{})
	allowDirectory, allowRead := make(chan struct{}), make(chan struct{})
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/rooms") && gate.Swap(false) {
			close(directory)
			select {
			case <-allowDirectory:
			case <-r.Context().Done():
				return true
			}
		}
		if !strings.HasSuffix(r.URL.Path, "/routines") {
			return false
		}
		rev := revision.Load()
		if requests.Add(1) == 2 {
			close(read)
			select {
			case <-allowRead:
			case <-r.Context().Done():
				return true
			}
		}
		_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: "demo", RoomID: "room_general", Revision: int64(rev)}}})
		return true
	})
	f.connected(t)
	cursor := f.store.Snapshot().StreamCursors["room_general"]
	gate.Store(true)
	f.PushSSE(testutil.SSEFrame{Event: "stream.resync", Data: `{"reason":"hints_lost"}`})
	send := func(seq int32) {
		revision.Store(seq)
		data, _ := json.Marshal(api.RoomEventEnvelope{RoomID: "room_general", RoomSeq: cursor + int64(seq), EventType: "routine.changed"})
		f.PushSSE(testutil.SSEFrame{Event: "room.event", Data: string(data)})
		awaitRoom(t, "pending change", func() bool {
			f.store.mu.RLock()
			defer f.store.mu.RUnlock()
			return f.store.pendingRoutines["room_general"]
		})
	}
	select {
	case <-directory:
	case <-time.After(3 * time.Second):
		t.Fatal("no directory request")
	}
	send(1)
	close(allowDirectory)
	select {
	case <-read:
	case <-time.After(3 * time.Second):
		t.Fatal("no first read")
	}
	f.store.mu.RLock()
	pending := f.store.pendingRoutines["room_general"]
	f.store.mu.RUnlock()
	if pending {
		close(allowRead)
		t.Fatal("hint queued before read was not absorbed")
	}
	send(2)
	close(allowRead)
	f.flush(t)
	rows := f.store.Snapshot().Routines
	if len(rows) != 1 || rows[0].Revision != 2 || requests.Load() != 3 {
		t.Fatalf("missing late update: %+v requests=%d", rows, requests.Load())
	}
}

func TestRoutineTenantIsolationAndRetry(t *testing.T) {
	t.Parallel()
	var second atomic.Bool
	var status, calls atomic.Int32
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		tenant, name := "ten_1", "evergreen"
		if second.Load() {
			tenant, name = "ten_2", "deciduous"
		}
		switch {
		case r.URL.Path == "/v0/tenants":
			_ = json.NewEncoder(w).Encode(api.TenantList{Items: []api.Tenant{{ID: tenant}}})
		case strings.HasSuffix(r.URL.Path, "/rooms"):
			_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: []api.RoomListItem{{ID: "room_general", TenantID: tenant}}})
		case strings.HasSuffix(r.URL.Path, "/routines"):
			calls.Add(1)
			if code := status.Load(); code != 0 {
				if code == 429 {
					w.Header().Set("Retry-After", "60")
				}
				w.WriteHeader(int(code))
				return true
			}
			_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: "same", RoomID: "room_general", Name: name}}})
		default:
			return false
		}
		return true
	})
	f.connected(t)
	ctx := t.Context()
	check := func(want, absent string) {
		t.Helper()
		if err := f.store.RefreshActiveHost(ctx); err != nil {
			t.Fatal(err)
		}
		rows := f.store.Snapshot().Routines
		if len(rows) != 1 || rows[0].Name != want {
			t.Fatalf("wanted %q got %+v", want, rows)
		}
		hits, err := f.store.Cache().Search(ctx, absent, 10)
		if err != nil || len(hits) != 0 {
			t.Fatalf("other tenant in search: %+v %v", hits, err)
		}
	}
	second.Store(true)
	check("deciduous", "evergreen")
	second.Store(false)
	status.Store(503)
	check("evergreen", "deciduous")
	status.Store(429)
	check("evergreen", "deciduous")
	before := calls.Load()
	status.Store(403)
	if err := f.store.RefreshRoutines(ctx); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != before || len(f.store.Snapshot().Routines) != 1 {
		t.Fatal("retried inside Retry-After window")
	}
	// The server provided a 60-second Retry-After so the suppression window
	// cannot expire under CI CPU pressure. Verify the deadline is in the
	// future, advance it past expiry, and confirm the next explicit refresh
	// retries once without a background retry loop.
	session := f.store.routineSession
	session.mu.Lock()
	retry := session.retry["room_general"]
	if retry == nil || !retry.RetryAfter.After(time.Now()) {
		session.mu.Unlock()
		t.Fatalf("expected active future Retry-After deadline, got %+v", retry)
	}
	retry.RetryAfter = time.Now().Add(-time.Millisecond)
	session.mu.Unlock()
	if err := f.store.RefreshRoutines(ctx); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != before+1 || len(f.store.Snapshot().Routines) != 0 {
		t.Fatal("unexpected retry fan-out")
	}
	second.Store(true)
	status.Store(503)
	check("deciduous", "evergreen")
	second.Store(false)
	if err := f.store.RefreshActiveHost(ctx); err != nil {
		t.Fatal(err)
	}
	if len(f.store.Snapshot().Routines) != 0 {
		t.Fatal("revoked tenant data returned on transient failure")
	}
}

func TestRoutinePartialDirectory(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"reconnect", "hints_lost", "manual"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			var partial atomic.Bool
			var reads, retained, revoked, unavailable atomic.Int32
			f := newRoomFeed(t, 5, func(w http.ResponseWriter, r *http.Request) bool {
				if r.URL.Path == "/v0/tenants/ten_1/rooms" && partial.Load() {
					cursor := "more"
					_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: []api.RoomListItem{{ID: "room_general", TenantID: "ten_1"}}, Page: api.PageMeta{HasMore: true, NextCursor: &cursor}})
					return true
				}
				if !strings.HasSuffix(r.URL.Path, "/routines") {
					return false
				}
				reads.Add(1)
				var items []api.Routine
				switch r.URL.Path {
				case "/v0/rooms/room_general/routines":
					items = []api.Routine{{ID: "shared", RoomID: "room_2", Name: "allowed", Revision: 1}}
				case "/v0/rooms/room_2/routines":
					if partial.Load() {
						revoked.Add(1)
						w.WriteHeader(403)
						return true
					}
					items = []api.Routine{{ID: "private", RoomID: "room_2", Name: "departed"}, {ID: "shared", RoomID: "room_2", Name: "expired", Revision: 2}}
				case "/v0/rooms/room_3/routines":
					revision := int64(1)
					if partial.Load() {
						retained.Add(1)
						revision = 2
					}
					items = []api.Routine{{ID: "valid", RoomID: "room_3", Revision: revision}}
				case "/v0/rooms/room_5/routines":
					if partial.Load() {
						unavailable.Add(1)
						w.WriteHeader(http.StatusServiceUnavailable)
						return true
					}
					items = []api.Routine{{ID: "waiting", RoomID: "room_5", Revision: 1}}
				}
				_ = json.NewEncoder(w).Encode(api.RoutineList{Items: items})
				return true
			})
			f.connected(t)
			if len(f.store.Snapshot().Routines) != 4 {
				t.Fatal("bad initial fixture")
			}
			if mode == "reconnect" {
				f.store.SetOnline(false)
				awaitRoom(t, "offline", func() bool { return f.store.Snapshot().SSEState == realtime.StatePaused })
			}
			partial.Store(true)
			if mode == "manual" {
				f.PushSSE(testutil.SSEFrame{Event: "resource.invalidated", Data: `{"resource":"document","id":"doc"}`})
				f.flush(t)
			}
			reads.Store(0)
			switch mode {
			case "reconnect":
				f.store.SetOnline(true)
				f.connected(t)
			case "hints_lost":
				f.PushSSE(testutil.SSEFrame{Event: "stream.resync", Data: `{"reason":"hints_lost"}`})
				f.flush(t)
			case "manual":
				if err := f.store.RefreshRoutines(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			snap := f.store.Snapshot()
			t.Logf("reads=%d revoked=%d retained=%d routines=%v", reads.Load(), revoked.Load(), retained.Load(), routineIDs(snap.Routines))
			if len(snap.Rooms) != 1 || reads.Load() != 4 || retained.Load() != 1 || revoked.Load() != 1 || unavailable.Load() != 1 {
				t.Error("expected one GET for the visible Room and each populated off-page source")
			}
			if !slices.Equal(routineIDs(snap.Routines), []string{"shared", "valid", "waiting"}) || snap.Routines[0].Name != "allowed" || snap.Routines[1].Revision != 2 {
				t.Fatal("wrong visible sources after refresh")
			}
			if hits, err := f.store.Cache().Search(t.Context(), "departed", 10); err != nil || len(hits) != 0 {
				t.Fatalf("revoked search results: %v %v", hits, err)
			}
		})
	}
}

func TestRoutineRetryAfterBound(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		status int
		header string
		want   time.Duration
	}{
		{"seconds", 429, "4294967295", time.Hour},
		{"http-date", 503, "Fri, 31 Dec 9999 23:59:59 GMT", time.Hour},
		{"normal", 429, "60", time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
				if !strings.HasSuffix(r.URL.Path, "/routines") {
					return false
				}
				if calls.Add(1) == 1 {
					_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: "saved", RoomID: "room_general"}}})
					return true
				}
				w.Header().Set("Retry-After", tc.header)
				w.WriteHeader(tc.status)
				return true
			})
			f.connected(t)
			pull := func() time.Time {
				t.Helper()
				if err := f.store.RefreshRoutines(t.Context()); err != nil {
					t.Fatal(err)
				}
				session := f.store.routineSession
				session.mu.Lock()
				defer session.mu.Unlock()
				retry := session.retry["room_general"]
				if retry == nil {
					t.Fatal("missing retry deadline")
				}
				return retry.RetryAfter
			}
			start := time.Now()
			until := pull()
			t.Logf("HTTP %d Retry-After %q effective delay %v", tc.status, tc.header, until.Sub(start))
			if until.Before(start.Add(tc.want)) || until.After(time.Now().Add(tc.want)) {
				t.Fatalf("expected retry delay %v", tc.want)
			}
			if !pull().Equal(until) || calls.Load() != 2 || len(f.store.Snapshot().Routines) != 1 {
				t.Fatal("suppressed refresh changed the deadline, sent another GET or lost cached data")
			}
		})
	}
}

func TestRoutineTenantAuthority(t *testing.T) {
	t.Parallel()
	var step atomic.Int32
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/me":
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "same"}})
		case "/v0/tenants":
			switch step.Load() {
			case 0:
				_ = json.NewEncoder(w).Encode(api.TenantList{Items: []api.Tenant{{ID: "ten_1"}}})
			case 1:
				w.WriteHeader(http.StatusServiceUnavailable)
			case 2:
				_ = json.NewEncoder(w).Encode(api.TenantList{})
			case 3:
				w.WriteHeader(http.StatusForbidden)
			}
		case "/v0/rooms/room_general/routines":
			_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: "saved", RoomID: "room_general"}}})
		default:
			return false
		}
		return true
	})
	f.connected(t)
	step.Store(1)
	if err := f.store.RefreshActiveHost(t.Context()); err == nil {
		t.Error("expected a failed tenant lookup without an actor to report an error")
	}
	host, _ := f.store.cfg.ActiveHost()
	if host.TenantID != "ten_1" || len(f.store.Snapshot().Routines) != 1 {
		t.Error("an unavailable tenant lookup cleared the last verified tenant")
	}
	for _, tc := range []struct {
		step    int32
		tenant  string
		rows    int
		wantErr bool
	}{{2, "", 0, false}, {0, "ten_1", 1, false}, {3, "", 0, true}} {
		step.Store(tc.step)
		err := f.store.RefreshActiveHost(t.Context())
		if tc.wantErr && err == nil {
			t.Fatalf("step %d: expected tenant access error", tc.step)
		}
		if tc.step == 3 {
			var apiErr *api.APIError
			if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusForbidden {
				t.Fatalf("step %d: got %T %v, want HTTP 403 APIError", tc.step, err, err)
			}
		}
		if !tc.wantErr && err != nil {
			t.Fatal(err)
		}
		host, _ = f.store.cfg.ActiveHost()
		rows := f.store.Snapshot().Routines
		if host.TenantID != tc.tenant || len(rows) != tc.rows {
			t.Fatalf("step %d: tenant %q, rows %d", tc.step, host.TenantID, len(rows))
		}
	}
}

func TestRoutineLateIdentity(t *testing.T) {
	t.Parallel()
	var hold atomic.Bool
	started, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() {
		releaseOnce.Do(func() { close(release) })
	}
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/me" && hold.Swap(false) {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return true
			}
		}
		return false
	})
	f.connected(t)
	cfg := f.store.cfg
	other := config.HostProfile{ID: "next", PrimaryURL: "https://next.invalid", AccountID: "other", TenantID: "ten_2"}
	if err := cfg.UpsertHost(other); err != nil {
		t.Fatal(err)
	}
	hold.Store(true)
	done := make(chan error, 1)
	var refreshWG sync.WaitGroup
	refreshWG.Add(1)
	t.Cleanup(func() {
		unblock()
		refreshWG.Wait()
	})
	go func() {
		defer refreshWG.Done()
		done <- f.store.RefreshActiveHost(t.Context())
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		unblock()
		t.Fatal("missing identity read")
	}
	// Pairing selects the new profile before ConnectHost replaces the client.
	err := cfg.SetActiveHost(other.ID)
	unblock()
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Errorf("expected stale refresh cancellation, got %v", err)
	}
	saved, _ := cfg.ActiveHost()
	if saved.AccountID != other.AccountID || saved.TenantID != other.TenantID {
		t.Errorf("late identity changed the new profile to %q / %q", saved.AccountID, saved.TenantID)
	}
}
