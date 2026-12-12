package state

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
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
					w.Header().Set("Retry-After", "1")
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
	// The server provided a one-second Retry-After. The next explicit
	// refresh must retry once, without a background retry loop.
	time.Sleep(time.Second)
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
