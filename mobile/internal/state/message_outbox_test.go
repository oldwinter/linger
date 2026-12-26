package state

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

func TestMessageOutboxStopsStaleDrain(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, _ := newTestStore(nil)
	defer store.Close()
	var posts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v0/rooms/room/messages" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		if posts.Add(1) == 1 {
			// Lose reachability during a successful send, before its ACK.
			store.SetOnline(false)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"msg","room_id":"room"}`))
	}))
	defer srv.Close()
	var err error
	store.client, err = api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	store.cacheStore, err = cache.Open(ctx, filepath.Join(t.TempDir(), "cache.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	queue := func() []cache.OutboxItem {
		t.Helper()
		rows, err := store.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}

	// Pause startup between taking the online snapshot and listing the queue.
	startup := store.OutboxSession()
	store.SetOnline(false)
	if _, err := store.SendMessage(ctx, "room", "first", nil, nil); err != nil {
		t.Fatal(err)
	}
	before := queue()
	if len(before) != 1 || before[0].Attempts != 0 {
		t.Fatalf("expected one unattempted message, got %+v", before)
	}
	checkStopped := func(session OutboxSession) {
		t.Helper()
		sent, err := store.drainMessageOutbox(ctx, session)
		after := queue()
		if err != nil || sent != 0 || posts.Load() != 0 || !slices.Equal(after, before) || len(store.HelperRecoveredDrafts()) != 0 {
			t.Fatalf("stale drain: sent=%d posts=%d queue=%+v err=%v", sent, posts.Load(), after, err)
		}
	}
	// Restore synchronously without launching a competing reconnect drain.
	restore := func() {
		store.mu.Lock()
		store.online = true
		store.mu.Unlock()
	}
	checkStopped(startup)
	restore()
	checkStopped(startup)
	previous := store.OutboxSession()
	store.connGen++
	now := time.Now()
	store.rooms = []api.RoomListItem{{ID: "room", ArchivedAt: &now}}
	checkStopped(previous)
	store.rooms = nil

	store.SetOnline(false)
	if _, err := store.SendMessage(ctx, "room", "second", nil, nil); err != nil {
		t.Fatal(err)
	}
	batch := queue()
	restore()
	sent, err := store.DrainMessageOutbox(ctx)
	if err != nil || sent != 1 || posts.Load() != 1 || len(batch) != 2 || !slices.Equal(queue(), batch[1:]) {
		t.Fatalf("interrupted batch: sent=%d posts=%d queue=%+v err=%v", sent, posts.Load(), queue(), err)
	}
	restore()
	sent, err = store.DrainMessageOutbox(ctx)
	if err != nil || sent != 1 || posts.Load() != 2 || len(queue()) != 0 {
		t.Fatalf("resumed batch: sent=%d posts=%d queue=%+v err=%v", sent, posts.Load(), queue(), err)
	}
}
