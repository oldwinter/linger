package corebridge

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestWorkRoutineSnapshot(t *testing.T) {
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	for i := 2; i <= 50; i++ {
		srv.Rooms = append(srv.Rooms, api.RoomListItem{ID: fmt.Sprintf("room_%d", i), TenantID: srv.TenantID})
	}
	var count, active, peak atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/events" {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, ": connected\n\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return true
		}
		if r.URL.Path == "/v0/routines/room_2" && r.Method == "DELETE" {
			w.WriteHeader(http.StatusNoContent)
			return true
		}
		if !strings.HasSuffix(r.URL.Path, "/routines") {
			return false
		}
		count.Add(1)
		n := active.Add(1)
		defer active.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		time.Sleep(10 * time.Millisecond)
		room := strings.Split(r.URL.Path, "/")[3]
		_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: room, RoomID: room}}})
		return true
	})
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir()})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	check := func(label string, want int32) {
		n, p := count.Swap(0), peak.Swap(0)
		t.Logf("%s requests=%d peak=%d", label, n, p)
		if n != want || p > 4 {
			t.Errorf("want %d requests and peak <= 4", want)
		}
	}
	check("legacy host full refresh", 50)
	for _, tc := range []struct {
		label    string
		payload  any
		requests int32
		size     int
	}{{"work open", nil, 0, 50}, {"dirty", nil, 0, 50}, {"manual", map[string]bool{"refresh": true}, 50, 50}, {"filtered", map[string]string{"room_id": "room_2"}, 1, 1}} {
		got := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", tc.payload)
		check(tc.label, tc.requests)
		if len(got.Items) != tc.size {
			t.Fatalf("unexpected routine count %d", len(got.Items))
		}
	}
	dispatchWorkTestAction[map[string]any](t, rt, "work.routine.delete", map[string]string{"routine_id": "room_2"})
	wait := func(ready func() bool) {
		t.Helper()
		for deadline := time.Now().Add(4 * time.Second); !ready(); {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for legacy stream")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	wait(func() bool { return rt.store.Snapshot().SSEState == realtime.StateConnected })
	rt.store.SetOnline(false)
	wait(func() bool { return rt.store.Snapshot().SSEState == realtime.StatePaused })
	offline := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", nil)
	if len(offline.Items) != 49 || !offline.Offline || len(rt.store.Snapshot().Routines) != 49 {
		t.Fatalf("stale offline routines: %d", len(offline.Items))
	}
	rt.store.SetOnline(true)
	wait(func() bool { return len(rt.store.Snapshot().Routines) == 50 })
	check("legacy reconnect without resync", 50)
}
