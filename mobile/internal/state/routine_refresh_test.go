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
	t.Parallel()
	var calls, active, peak, revision atomic.Int32
	revision.Store(1)
	f := newRoomFeed(t, 20, func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasSuffix(r.URL.Path, "/routines") {
			return false
		}
		calls.Add(1)
		n := active.Add(1)
		defer active.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		time.Sleep(time.Millisecond)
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
		if len(f.store.Snapshot().Routines) != 21 {
			t.Fatalf("expected 21 unique routines, got %d", len(f.store.Snapshot().Routines))
		}
	}
	f.connected(t)
	check("connect", 20)
	if err := f.store.RefreshActiveHost(t.Context()); err != nil {
		t.Fatal(err)
	}
	check("full refresh", 20)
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
	check("lost hints", 20)
	f.store.SetOnline(false)
	awaitRoom(t, "offline", func() bool { return f.store.Snapshot().SSEState == realtime.StatePaused })
	revision.Store(3)
	f.store.SetOnline(true)
	f.connected(t)
	check("reconnect", 20)
	for _, rt := range f.store.Snapshot().Routines {
		if rt.Revision != 3 && rt.ID != "shared" {
			t.Fatalf("missed while disconnected: %+v", rt)
		}
	}
}

func TestF11SlowFetchRoutineForEditDoesNotRollbackOrRevive(t *testing.T) {
	t.Parallel()
	var revision atomic.Int32
	var deleted atomic.Bool
	var pauseNextEditRead atomic.Bool
	editReadStarted := make(chan struct{}, 2)
	releaseEditRead := make(chan struct{}, 2)
	revision.Store(1)

	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasSuffix(r.URL.Path, "/routines") {
			return false
		}
		if deleted.Load() {
			_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{}})
			return true
		}
		rev := int64(revision.Load())
		if pauseNextEditRead.CompareAndSwap(true, false) {
			editReadStarted <- struct{}{}
			<-releaseEditRead
		}
		items := []api.Routine{{
			ID:          "rt_race",
			RoomID:      "room_general",
			Name:        "Rev " + string(rune('0'+rev)),
			Instruction: "Run",
			Enabled:     true,
			Revision:    rev,
			Cadence:     json.RawMessage(`{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"webhook","wait_event_key":"wh_0123456789abcdef0123456789abcdef"}`),
		}}
		_ = json.NewEncoder(w).Encode(api.RoutineList{Items: items})
		return true
	})
	f.connected(t)

	client := f.store.Client()
	if client == nil {
		t.Fatal("expected connected client")
	}

	// Case A: Slow edit read observes revision 1 while concurrent refresh advances cache to revision 2.
	pauseNextEditRead.Store(true)
	type fetchOut struct {
		rt    api.Routine
		found bool
		err   error
	}
	doneUpdate := make(chan fetchOut, 1)
	go func() {
		rt, found, err := f.store.FetchRoutineForEdit(t.Context(), client, "room_general", "rt_race")
		doneUpdate <- fetchOut{rt: rt, found: found, err: err}
	}()

	<-editReadStarted
	// Advance server to revision 2 and refresh cache before slow edit read returns.
	revision.Store(2)
	if err := f.store.RefreshRoutines(t.Context()); err != nil {
		t.Fatalf("RefreshRoutines rev 2: %v", err)
	}
	releaseEditRead <- struct{}{}

	resA := <-doneUpdate
	if resA.err != nil || !resA.found || resA.rt.Revision != 1 {
		t.Fatalf("expected transient edit read rev 1, got %+v", resA)
	}
	// Transient live owner return MUST preserve raw webhook key in memory.
	if !strings.Contains(string(resA.rt.Cadence), "wh_0123456789abcdef0123456789abcdef") {
		t.Fatalf("expected live unmasked owner routine, got %s", string(resA.rt.Cadence))
	}
	// Cache (both in-memory snapshot and SQLite) MUST remain at revision 2 (no rollback).
	snapA := f.store.Snapshot().Routines
	if len(snapA) != 1 || snapA[0].Revision != 2 {
		t.Fatalf("slow FetchRoutineForEdit rolled back in-memory snapshot: %+v", snapA)
	}
	if cs := f.store.Cache(); cs != nil {
		cached, err := cs.ListRoutines(t.Context())
		if err != nil || len(cached) != 1 || cached[0].Revision != 2 {
			t.Fatalf("slow FetchRoutineForEdit rolled back SQLite routines table: %+v err=%v", cached, err)
		}
		pages, err := cs.RoutinePages(t.Context(), f.store.Snapshot().TenantID)
		if err != nil || len(pages["room_general"]) != 1 || pages["room_general"][0].Revision != 2 {
			t.Fatalf("slow FetchRoutineForEdit rolled back SQLite routine_pages: %+v err=%v", pages, err)
		}
	}

	// Case B: Slow edit read observes revision 2 while concurrent delete removes the routine.
	pauseNextEditRead.Store(true)
	doneDelete := make(chan fetchOut, 1)
	go func() {
		rt, found, err := f.store.FetchRoutineForEdit(t.Context(), client, "room_general", "rt_race")
		doneDelete <- fetchOut{rt: rt, found: found, err: err}
	}()

	<-editReadStarted
	deleted.Store(true)
	f.store.ApplyRoutineChange(t.Context(), client, "rt_race", nil)
	releaseEditRead <- struct{}{}

	resB := <-doneDelete
	if resB.err != nil || !resB.found {
		t.Fatalf("expected transient edit read before delete, got %+v", resB)
	}
	// Cache MUST NOT revive the deleted row in snapshot or SQLite.
	if snapB := f.store.Snapshot().Routines; len(snapB) != 0 {
		t.Fatalf("slow FetchRoutineForEdit revived deleted routine in snapshot: %+v", snapB)
	}
	if cs := f.store.Cache(); cs != nil {
		cached, err := cs.ListRoutines(t.Context())
		if err != nil || len(cached) != 0 {
			t.Fatalf("slow FetchRoutineForEdit revived deleted routine in SQLite routines: %+v err=%v", cached, err)
		}
		pages, err := cs.RoutinePages(t.Context(), f.store.Snapshot().TenantID)
		if err != nil || len(pages["room_general"]) != 0 {
			t.Fatalf("slow FetchRoutineForEdit revived deleted routine in SQLite routine_pages: %+v err=%v", pages, err)
		}
	}
}
