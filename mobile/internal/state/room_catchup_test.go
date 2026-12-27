package state

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type roomFeed struct {
	*testutil.FakeServer
	store   *AppStore
	peer    *api.Client
	streams chan []string
	reads   atomic.Int32
}

func newRoomFeed(t *testing.T, count int, intercept func(http.ResponseWriter, *http.Request) bool) *roomFeed {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	for i := 2; i <= count; i++ {
		srv.Rooms = append(srv.Rooms, api.RoomListItem{ID: fmt.Sprintf("room_%d", i), TenantID: srv.TenantID})
	}
	if count == realtime.MaxRoomCursors {
		// The 51st room already exists but is outside the first list page.
		seq := int64(1)
		srv.MessagesByRoom["room_51"] = []api.Message{{ID: "msg_1", RoomID: "room_51", RoomSeq: &seq, RawMessage: "before connect"}}
	}
	s, _ := newTestStore(nil)
	s.dataDir = t.TempDir()
	t.Cleanup(s.Close)
	peer, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, Mode: api.AuthModeCompanion, Token: srv.ValidToken, AllowPlainHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	f := &roomFeed{FakeServer: srv, store: s, peer: peer, streams: make(chan []string, 4)}
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodGet {
			return false
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/inbox/needs-you"):
			// A modern host never scans the first twelve rooms on list refresh.
			_ = json.NewEncoder(w).Encode(api.NeedsYouInboxResponse{})
			return true
		case r.URL.Path == "/v0/events":
			select {
			case f.streams <- r.URL.Query()["room"]:
			case <-r.Context().Done():
			}
		case strings.HasSuffix(r.URL.Path, "/messages"):
			f.reads.Add(1)
		}
		return intercept != nil && intercept(w, r)
	})
	if err := s.ConfigurePreviewHost(t.Context(), srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	return f
}

func awaitRoom(t *testing.T, what string, ready func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		if ready() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func (f *roomFeed) connected(t *testing.T) []string {
	t.Helper()
	select {
	case rooms := <-f.streams:
		awaitRoom(t, "connected stream", func() bool { return f.store.Snapshot().SSEState == realtime.StateConnected })
		f.flush(t)
		return rooms
	case <-time.After(3 * time.Second):
		t.Fatal("no SSE request")
		return nil
	}
}

func (f *roomFeed) flush(t *testing.T) {
	t.Helper()
	// The comment follows every queued frame on the same connection.
	before := time.Now()
	f.PushSSE(testutil.SSEFrame{Comment: "barrier"})
	awaitRoom(t, "SSE barrier", func() bool {
		f.store.mu.RLock()
		defer f.store.mu.RUnlock()
		return f.store.lastHB.After(before) && !f.store.refreshRunning
	})
}

func (f *roomFeed) open(t *testing.T, id string) {
	t.Helper()
	if err := f.store.LoadRoomMessages(t.Context(), id, false); err != nil {
		t.Fatal(err)
	}
}

func (f *roomFeed) send(t *testing.T, id string) int64 {
	t.Helper()
	m, err := f.peer.CreateMessage(t.Context(), id, api.CreateMessageRequest{RawMessage: "from peer"}, "")
	if err != nil {
		t.Fatal(err)
	}
	return *m.RoomSeq
}

func (f *roomFeed) invalidate(id string, seq int64) {
	data, _ := json.Marshal(realtime.ResourceInvalidation{Resource: "room", TenantID: f.TenantID, ID: id, RoomSeq: seq})
	f.PushSSE(testutil.SSEFrame{Event: "resource.invalidated", Data: string(data)})
}

func (f *roomFeed) expectBodies(t *testing.T, id string, n int) {
	t.Helper()
	awaitRoom(t, fmt.Sprintf("%d messages in %s without reopening", n, id), func() bool {
		msgs, _ := f.store.RoomMessages(id)
		return len(msgs) == n && msgs[n-1].RawMessage == "from peer"
	})
	msgs, _ := f.store.RoomMessages(id)
	for i, m := range msgs {
		if m.RoomSeq == nil || *m.RoomSeq != int64(i+1) || m.RoomID != id {
			t.Fatalf("message %d out of sequence: %+v", i, m)
		}
	}
}

func TestRoomCatchupInvalidationOnly(t *testing.T) {
	t.Parallel()
	for _, n := range []int{1, realtime.MaxRoomCursors} {
		t.Run(fmt.Sprintf("room_%d", n+1), func(t *testing.T) {
			f := newRoomFeed(t, n, nil)
			subscribed := f.connected(t)
			id, want := "room_51", 2
			if n == 1 {
				room, err := f.peer.CreateRoom(t.Context(), f.TenantID, "New room", "", nil)
				if err != nil {
					t.Fatal(err)
				}
				id, want = room.ID, 1
			}
			if len(subscribed) != n || slices.ContainsFunc(subscribed, func(cursor string) bool { return strings.HasPrefix(cursor, id+":") }) {
				t.Fatalf("unexpected initial subscriptions: %v", subscribed)
			}
			f.open(t, id)
			f.invalidate(id, f.send(t, id))
			f.expectBodies(t, id, want)
			f.flush(t)
			if len(f.streams) != 0 || len(f.store.Snapshot().StreamCursors) != min(n+1, realtime.MaxRoomCursors) || f.reads.Load() != 2 {
				t.Fatalf("extra streams=%d cursors=%v GETs=%d", len(f.streams), f.store.Snapshot().StreamCursors, f.reads.Load())
			}
		})
	}
}

func TestRoomCatchupCoalescesWhileListAdvances(t *testing.T) {
	t.Parallel()
	var seq atomic.Int64
	seq.Store(2)
	var gets atomic.Int32
	release := make(chan struct{})
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/tenants/ten_1/rooms":
			_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: []api.RoomListItem{{ID: "room_general", LatestRoomSeq: seq.Load()}}})
			return true
		case "/v0/rooms/room_general/messages":
			if gets.Add(1) == 2 {
				select {
				case <-release:
				case <-r.Context().Done():
				}
				_ = json.NewEncoder(w).Encode(api.MessagePage{SnapshotRoomSeq: 3})
				return true
			}
		}
		return false
	})
	f.connected(t)
	const id = "room_general"
	f.open(t, id)
	f.invalidate(id, f.send(t, id))
	awaitRoom(t, "first targeted read", func() bool { return gets.Load() >= 2 })
	seq.Store(f.send(t, id))
	for range 12 {
		f.invalidate(id, 4)
	}
	f.invalidate("room_not_open", 20)
	f.flush(t)
	if err := f.store.RefreshActiveHost(t.Context()); err != nil {
		t.Fatal(err)
	}
	snap := f.store.Snapshot()
	if snap.Rooms[0].LatestRoomSeq != 4 || snap.StreamCursors[id] != 2 || f.reads.Load() != 2 {
		t.Fatalf("before release: list=%d cursor=%d GETs=%d", snap.Rooms[0].LatestRoomSeq, snap.StreamCursors[id], f.reads.Load())
	}
	close(release)
	f.expectBodies(t, id, 4)
	f.invalidate(id, 4)
	f.flush(t)
	if f.reads.Load() != 3 {
		t.Fatalf("got %d GETs, want open, in-flight and one trailing read", f.reads.Load())
	}
}

func TestRoomCatchupReconnectGap(t *testing.T) {
	t.Parallel()
	const id = "room_general"
	var latest atomic.Int64
	latest.Store(2)
	var backfilled atomic.Bool
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/tenants/ten_1/rooms":
			_ = json.NewEncoder(w).Encode(api.RoomListPage{Items: []api.RoomListItem{{ID: id, LatestRoomSeq: latest.Load()}}})
			return true
		case "/v0/rooms/room_general/events":
			backfilled.Store(r.URL.Query().Get("after") == "2")
		}
		return false
	})
	f.connected(t)
	f.open(t, id)
	f.store.SetSuspended(true)
	awaitRoom(t, "paused stream", func() bool { return f.store.Snapshot().SSEState == realtime.StatePaused })
	var ev api.RoomEventEnvelope
	for range 3 {
		ev = api.RoomEventEnvelope{RoomID: id, RoomSeq: f.send(t, id), EventType: "message.created"}
		f.AppendRoomEvent(ev, false)
	}
	latest.Store(5)
	if err := f.store.RefreshActiveHost(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.store.SetSuspended(false)
	if got := f.connected(t); !slices.Equal(got, []string{id + ":2"}) {
		t.Fatalf("reconnect used %v, want last applied sequence 2", got)
	}
	data, _ := json.Marshal(ev)
	for range 2 {
		f.PushSSE(testutil.SSEFrame{Event: "room.event", Data: string(data)})
	}
	f.flush(t)
	f.expectBodies(t, id, 5)
	if !backfilled.Load() || f.store.Snapshot().StreamCursors[id] != 5 {
		t.Fatal("missing event backfill from sequence 2")
	}
}

func TestRoomCatchupLateResponse(t *testing.T) {
	t.Parallel()
	started, release := make(chan struct{}), make(chan struct{})
	var gets atomic.Int32
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/rooms/room_general/messages" || gets.Add(1) != 1 {
			return false
		}
		close(started)
		select {
		case <-release:
		case <-r.Context().Done():
		}
		_ = json.NewEncoder(w).Encode(api.MessagePage{SnapshotRoomSeq: 2})
		return true
	})
	f.connected(t)
	const id = "room_general"
	done := make(chan error, 1)
	go func() { done <- f.store.LoadRoomMessages(t.Context(), id, false) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("no request for first room")
	}
	f.open(t, "room_b")
	f.send(t, id)
	f.open(t, id)
	close(release)
	<-done
	f.expectBodies(t, id, 3)
	f.open(t, "room_b")
	f.invalidate(id, 4)
	f.invalidate("room_b", f.send(t, "room_b"))
	f.flush(t)
	f.expectBodies(t, "room_b", 1)
	if gets.Load() != 2 {
		t.Fatalf("inactive room was refetched %d times", gets.Load()-2)
	}
}

func TestRoomCatchupGapFromEmptyRoom(t *testing.T) {
	t.Parallel()
	f := newRoomFeed(t, 1, nil)
	f.connected(t)
	const id = "room_empty"
	f.open(t, id)
	f.AppendRoomEvent(api.RoomEventEnvelope{RoomID: id, RoomSeq: f.send(t, id), EventType: "message.created"}, false)
	// Only the second, non-message event makes it to the stream.
	f.AppendRoomEvent(api.RoomEventEnvelope{RoomID: id, RoomSeq: 2, EventType: "agent_run.status_changed"}, true)
	f.flush(t)
	f.expectBodies(t, id, 1)
}

func TestRoomCatchupSpansPages(t *testing.T) {
	t.Parallel()
	const id = "room_general"
	var gets atomic.Int32
	f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/rooms/room_general/messages" || gets.Add(1) == 1 {
			return false
		}
		page := api.MessagePage{SnapshotRoomSeq: 53}
		start, end := 1, 3
		if r.URL.Query().Get("cursor") == "" {
			start, end = 4, 53
			next := "msg_4"
			page.Page = api.PageMeta{HasMore: true, NextCursor: &next}
		}
		for i := start; i <= end; i++ {
			seq := int64(i)
			page.Items = append(page.Items, api.Message{ID: fmt.Sprintf("msg_%d", i), RoomID: id, RoomSeq: &seq, RawMessage: "from peer"})
		}
		_ = json.NewEncoder(w).Encode(page)
		return true
	})
	f.connected(t)
	f.open(t, id)
	f.PushSSE(testutil.SSEFrame{Event: "stream.resync", Data: `{"reason":"hints_lost"}`})
	f.expectBodies(t, id, 53)
	if _, more := f.store.RoomMessages(id); more || gets.Load() != 3 {
		t.Fatalf("hasMore=%v, GETs=%d, want complete history after two catch-up pages", more, gets.Load())
	}
}
