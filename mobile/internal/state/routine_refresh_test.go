package state

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestRoutineRefreshScope(t *testing.T) {
	var calls, active, peak, revision atomic.Int32
	revision.Store(1)
	f := newRoomFeed(t, 50, func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasSuffix(r.URL.Path, "/routines") {
			return false
		}
		calls.Add(1)
		n := active.Add(1)
		defer active.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		time.Sleep(5 * time.Millisecond)
		room := strings.Split(r.URL.Path, "/")[3]
		items := []api.Routine{{ID: room, RoomID: room, Revision: int64(revision.Load())}, {ID: "shared", RoomID: "room_general"}}
		_ = json.NewEncoder(w).Encode(api.RoutineList{Items: items})
		return true
	})
	check := func(label string, want int32) {
		t.Helper()
		n, p := calls.Swap(0), peak.Swap(0)
		t.Logf("%s requests=%d peak=%d", label, n, p)
		if n != want || p > 4 {
			t.Errorf("%s: want %d requests, peak <= 4", label, want)
		}
		if len(f.store.Snapshot().Routines) != 51 {
			t.Fatalf("expected 51 unique routines, got %d", len(f.store.Snapshot().Routines))
		}
	}
	f.connected(t)
	check("connect", 50)
	if err := f.store.RefreshActiveHost(t.Context()); err != nil {
		t.Fatal(err)
	}
	check("full refresh", 50)
	f.PushSSE(testutil.SSEFrame{Event: "resource.invalidated", Data: `{"resource":"document","id":"doc1"}`})
	f.flush(t)
	check("document", 0)
	revision.Store(2)
	f.invalidate("room_2", 1)
	f.flush(t)
	check("one room", 1)
	for _, rt := range f.store.Snapshot().Routines {
		if rt.ID == "room_2" && rt.Revision != 2 || rt.ID == "room_3" && rt.Revision != 1 {
			t.Errorf("untargeted change: %+v", rt)
		}
	}
	f.PushSSE(testutil.SSEFrame{Event: "room.event", Data: `{"event_type":"routine.changed","room_id":"room_3","room_seq":1}`})
	f.flush(t)
	check("routine.changed", 1)
	f.PushSSE(testutil.SSEFrame{Event: "stream.resync", Data: `{"reason":"hints_lost"}`})
	f.flush(t)
	check("lost hints", 50)
	f.store.SetOnline(false)
	awaitRoom(t, "offline", func() bool { return f.store.Snapshot().SSEState == realtime.StatePaused })
	revision.Store(3)
	f.store.SetOnline(true)
	f.connected(t)
	check("reconnect", 50)
	for _, rt := range f.store.Snapshot().Routines {
		if rt.Revision != 3 && rt.ID != "shared" {
			t.Fatalf("missed while disconnected: %+v", rt)
		}
	}
}
