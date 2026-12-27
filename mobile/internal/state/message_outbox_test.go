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

func TestSendMessageWithOptionsPreserveDraftAndStableClientMessageID(t *testing.T) {
	ctx := t.Context()
	store, _ := newTestStore(nil)
	defer store.Close()

	var capturedIdempotencyKeys []string
	var keyMu = make(chan struct{}, 1)
	keyMu <- struct{}{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-keyMu
		capturedIdempotencyKeys = append(capturedIdempotencyKeys, r.Header.Get("Idempotency-Key"))
		keyMu <- struct{}{}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"msg_1","room_id":"room_a"}`))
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

	// 1. Online inline reply with PreserveDraft=true + stable ClientMessageID keeps Go room draft intact.
	store.SetDraftFor(ctx, "room_a", "unsent composer text")
	if _, err := store.SendMessageWithOptions(ctx, "room_a", "quick reply", nil, nil, SendMessageOptions{
		PreserveDraft:   true,
		ClientMessageID: "notif_deadbeef01",
	}); err != nil {
		t.Fatalf("online SendMessageWithOptions failed: %v", err)
	}
	if got := store.GetDraft("room_a"); got != "unsent composer text" {
		t.Fatalf("expected room draft preserved on online PreserveDraft=true, got %q", got)
	}
	<-keyMu
	gotOnlineKeys := slices.Clone(capturedIdempotencyKeys)
	keyMu <- struct{}{}
	if len(gotOnlineKeys) != 1 || gotOnlineKeys[0] != "notif_deadbeef01" {
		t.Fatalf("expected Idempotency-Key notif_deadbeef01, got %v", gotOnlineKeys)
	}

	// 2. Offline inline reply with PreserveDraft=true + stable ClientMessageID preserves draft and enqueues exact key.
	store.SetOnline(false)
	if _, err := store.SendMessageWithOptions(ctx, "room_a", "offline reply", nil, nil, SendMessageOptions{
		PreserveDraft:   true,
		ClientMessageID: "notif_offline_key_2",
	}); err != nil {
		t.Fatalf("offline SendMessageWithOptions failed: %v", err)
	}
	if got := store.GetDraft("room_a"); got != "unsent composer text" {
		t.Fatalf("expected room draft preserved on offline PreserveDraft=true, got %q", got)
	}
	rows, err := store.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].IdempotencyKey != "notif_offline_key_2" {
		t.Fatalf("expected outbox IdempotencyKey notif_offline_key_2, got %+v", rows)
	}

	// 3. Standard SendMessage (PreserveDraft=false) still clears the Go room draft as before.
	store.mu.Lock()
	store.online = true
	store.mu.Unlock()
	if _, err := store.SendMessage(ctx, "room_a", "composer send", nil, nil); err != nil {
		t.Fatalf("standard SendMessage failed: %v", err)
	}
	if got := store.GetDraft("room_a"); got != "" {
		t.Fatalf("expected standard SendMessage to clear room draft, got %q", got)
	}

	// 4. Invalid clientMessageId with control characters is rejected.
	if _, err := store.SendMessageWithOptions(ctx, "room_a", "bad key", nil, nil, SendMessageOptions{
		ClientMessageID: "bad\r\nkey",
	}); err == nil {
		t.Fatalf("expected error for invalid client_message_id with CRLF")
	}
}
