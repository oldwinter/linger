package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

func TestR2_P1_1_And_P1_6_RetractScrubsSQLiteRoomPreviewAndContextMessagesAcrossReopen(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "r2_p1_1_6.sqlite")
	cs, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}

	baseTime := time.Date(2026, 12, 30, 1, 0, 0, 0, time.UTC)
	store, _ := newTestStore(nil)
	seq1, seq2, seq3 := int64(1), int64(2), int64(3)
	replyID := "msg_secret"
	msgs := []api.Message{
		{
			ID:         "msg_keep",
			RoomID:     "room_priv",
			RoomSeq:    &seq1,
			Author:     api.ActorRef{ID: "act_a", DisplayName: "Alice"},
			RawMessage: "Safe baseline",
			CreatedAt:  baseTime,
		},
		{
			ID:         "msg_secret",
			RoomID:     "room_priv",
			RoomSeq:    &seq2,
			Author:     api.ActorRef{ID: "act_b", DisplayName: "Bob"},
			RawMessage: "SECRET_TOKEN_P1_1_6",
			CreatedAt:  baseTime.Add(time.Minute),
		},
		{
			ID:               "msg_child",
			RoomID:           "room_priv",
			RoomSeq:          &seq3,
			Author:           api.ActorRef{ID: "act_a", DisplayName: "Alice"},
			RawMessage:       "Public child reply",
			ReplyToMessageID: &replyID,
			ContextMessages: []api.MessageContextPreview{
				{MessageID: "msg_secret", Author: api.ActorRef{ID: "act_b", DisplayName: "Bob"}, RawMessage: "SECRET_TOKEN_P1_1_6"},
			},
			CreatedAt: baseTime.Add(2 * time.Minute),
		},
	}
	rooms := []api.RoomListItem{
		{
			ID:       "room_priv",
			TenantID: "ten_1",
			Name:     "Priv",
			LatestMessage: &api.LatestMessageSummary{
				ID:         "msg_secret",
				RoomSeq:    2,
				RawMessage: "SECRET_TOKEN_P1_1_6",
				Author:     api.ActorRef{ID: "act_b", DisplayName: "Bob"},
				CreatedAt:  baseTime.Add(time.Minute),
			},
		},
	}
	if err := cs.UpsertMessages(ctx, msgs); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	if err := cs.UpsertRooms(ctx, rooms); err != nil {
		t.Fatalf("UpsertRooms: %v", err)
	}

	store.mu.Lock()
	store.cacheStore = cs
	store.tenantID = "ten_1"
	store.rooms = append([]api.RoomListItem(nil), rooms...)
	store.roomMessages["room_priv"] = append([]api.Message(nil), msgs...)
	store.mu.Unlock()

	ev := store.RetractRoomMessage(ctx, "room_priv", "msg_secret")
	if ev.CacheScrubError != "" {
		t.Fatalf("unexpected cache scrub error: %s", ev.CacheScrubError)
	}
	store.Close()

	// Reopen SQLite independently and verify zero secret plaintext remains anywhere.
	reopened, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("reopen cache: %v", err)
	}
	defer reopened.Close()

	gotRooms, err := reopened.ListRooms(ctx, "ten_1")
	if err != nil || len(gotRooms) != 1 || gotRooms[0].LatestMessage == nil {
		t.Fatalf("reopened ListRooms: rooms=%+v err=%v", gotRooms, err)
	}
	if gotRooms[0].LatestMessage.ID != "msg_child" || strings.Contains(gotRooms[0].LatestMessage.RawMessage, "SECRET_TOKEN_P1_1_6") {
		t.Fatalf("SQLite rooms.payload_json leaked retracted preview: %+v", gotRooms[0].LatestMessage)
	}
	gotMsgs, err := reopened.ListMessages(ctx, "room_priv", 50)
	if err != nil || len(gotMsgs) != 2 {
		t.Fatalf("reopened ListMessages: len=%d err=%v", len(gotMsgs), err)
	}
	for _, m := range gotMsgs {
		if m.ID == "msg_secret" || strings.Contains(m.RawMessage, "SECRET_TOKEN_P1_1_6") {
			t.Fatalf("retracted message survived in SQLite: %+v", m)
		}
		if m.ID == "msg_child" && (m.ReplyToMessageID != nil || len(m.ContextMessages) != 0) {
			t.Fatalf("surviving message retained withdrawn context preview in SQLite: %+v", m)
		}
	}
	hits, err := reopened.Search(ctx, "SECRET_TOKEN_P1_1_6", 10)
	if err != nil || len(hits) != 0 {
		t.Fatalf("expected 0 FTS hits after scrub, got %+v err=%v", hits, err)
	}
}

func TestR2_P1_2_StaleCacheWriteNeverResurrectsWithdrawnMessageOrFTS(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "r2_p1_2.sqlite")
	cs, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}

	baseTime := time.Date(2026, 12, 30, 1, 0, 0, 0, time.UTC)
	seq1, seq2 := int64(1), int64(2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.MessagePage{
			Items: []api.Message{
				{ID: "msg_keep", RoomID: "room_race", RoomSeq: &seq1, RawMessage: "Keep visible", CreatedAt: baseTime},
				{ID: "msg_secret", RoomID: "room_race", RoomSeq: &seq2, RawMessage: "STALE_RESURRECT_SECRET", CreatedAt: baseTime.Add(time.Minute)},
			},
			SnapshotRoomSeq: 2,
		})
	}))
	defer srv.Close()

	store, _ := newTestStore(nil)
	defer store.Close()

	hookEntered := make(chan struct{})
	releaseHook := make(chan struct{})
	var hookOnce sync.Once

	client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
	if err != nil {
		t.Fatalf("api.NewClient: %v", err)
	}
	store.mu.Lock()
	store.client = client
	store.cacheStore = cs
	store.tenantID = "ten_1"
	store.online = true
	store.testBeforeCacheUpsert = func(roomID string) {
		if roomID == "room_race" {
			hookOnce.Do(func() { close(hookEntered) })
			<-releaseHook
		}
	}
	store.mu.Unlock()

	loadDone := make(chan error, 1)
	go func() {
		loadDone <- store.LoadRoomMessages(ctx, "room_race", false)
	}()

	select {
	case <-hookEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for LoadRoomMessages to reach cache upsert barrier")
	}

	// Complete retraction while stale cache write is paused.
	store.RetractRoomMessage(ctx, "room_race", "msg_secret")
	close(releaseHook)

	if err := <-loadDone; err != nil {
		t.Fatalf("LoadRoomMessages: %v", err)
	}

	// Verify stale page did NOT resurrect msg_secret in SQLite or FTS.
	gotMsgs, err := cs.ListMessages(ctx, "room_race", 50)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	for _, m := range gotMsgs {
		if m.ID == "msg_secret" || strings.Contains(m.RawMessage, "STALE_RESURRECT_SECRET") {
			t.Fatalf("stale cache write resurrected withdrawn message: %+v", m)
		}
	}
	hits, err := cs.Search(ctx, "STALE_RESURRECT_SECRET", 10)
	if err != nil || len(hits) != 0 {
		t.Fatalf("stale cache write resurrected FTS row: %+v err=%v", hits, err)
	}

	// Also verify concurrent embedder overlap (writer already holding cacheWriteMu.RLock
	// when RetractRoomMessage runs exclusive Lock).
	var blockEmbed atomic.Bool
	embedStarted := make(chan struct{})
	releaseEmbed := make(chan struct{})
	var embedOnce sync.Once
	cs.SetEmbedder("p1-2-embed-race", func(string) []float32 {
		if blockEmbed.Swap(false) {
			embedOnce.Do(func() { close(embedStarted) })
			<-releaseEmbed
		}
		return []float32{1, 0}
	})
	store.mu.Lock()
	store.testBeforeCacheUpsert = nil
	session := store.outboxSessionLocked()
	store.mu.Unlock()

	seq3 := int64(3)
	msg3 := api.Message{ID: "msg_secret_2", RoomID: "room_race", RoomSeq: &seq3, RawMessage: "EMBED_RACE_SECRET", CreatedAt: baseTime.Add(2 * time.Minute)}
	blockEmbed.Store(true)
	writeDone := make(chan error, 1)
	go func() {
		writeDone <- store.writeRoomMessagesToCache(ctx, session, cs, "room_race", []api.Message{msg3})
	}()
	select {
	case <-embedStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for embedder barrier")
	}

	retractDone := make(chan RetractedMessageEvent, 1)
	go func() {
		retractDone <- store.RetractRoomMessage(ctx, "room_race", "msg_secret_2")
	}()
	time.Sleep(25 * time.Millisecond)
	close(releaseEmbed)

	if err := <-writeDone; err != nil {
		t.Fatalf("writeRoomMessagesToCache: %v", err)
	}
	<-retractDone

	gotMsgs2, err := cs.ListMessages(ctx, "room_race", 50)
	if err != nil {
		t.Fatalf("ListMessages after embed race: %v", err)
	}
	for _, m := range gotMsgs2 {
		if m.ID == "msg_secret_2" || strings.Contains(m.RawMessage, "EMBED_RACE_SECRET") {
			t.Fatalf("concurrent RLock write resurrected msg_secret_2 after exclusive scrub: %+v", m)
		}
	}
	hits2, err := cs.Search(ctx, "EMBED_RACE_SECRET", 10)
	if err != nil || len(hits2) != 0 {
		t.Fatalf("concurrent RLock write resurrected FTS row: %+v err=%v", hits2, err)
	}
}

func TestR2_P1_3_InFlightOutboxDrainRaceAbortsPureQuoteAndSanitizesMixed(t *testing.T) {
	t.Parallel()

	t.Run("pure-quote-aborts-with-zero-post", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "p1_3_pure.sqlite"))
		if err != nil {
			t.Fatalf("cache.Open: %v", err)
		}
		getEntered := make(chan struct{})
		releaseGet := make(chan struct{})
		var getOnce sync.Once
		var postCount atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.Method {
			case http.MethodGet:
				getOnce.Do(func() { close(getEntered) })
				select {
				case <-releaseGet:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{ID: "msg_secret", RoomID: "room_a", RawMessage: "SECRET"})
			case http.MethodPost:
				postCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{ID: "msg_sent", RoomID: "room_a", RawMessage: "leaked"})
			}
		}))
		defer srv.Close()

		store, _ := newTestStore(nil)
		defer store.Close()
		client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("api.NewClient: %v", err)
		}
		store.mu.Lock()
		store.client = client
		store.cacheStore = cs
		store.tenantID = "ten_1"
		store.online = true
		store.mu.Unlock()

		quote := InlineQuote{MessageID: "msg_secret", Text: "> Alice:\n> SECRET"}
		pl := messageOutboxPayload{
			TenantID: "ten_1",
			CreateMessageRequest: api.CreateMessageRequest{
				RawMessage:        quote.Text,
				Segments:          []api.MessageSegment{{Type: "text", Content: quote.Text}},
				ContextMessageIDs: []string{"msg_secret"},
			},
			InlineQuotes: []InlineQuote{quote},
		}
		if err := cs.EnqueueOutbox(ctx, "idem_pure_race", "message.create", "room_a", pl); err != nil {
			t.Fatalf("EnqueueOutbox: %v", err)
		}

		drainDone := make(chan struct{})
		go func() {
			_, _ = store.DrainMessageOutbox(ctx)
			close(drainDone)
		}()

		select {
		case <-getEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for outbox preflight GET")
		}

		store.RetractRoomMessage(ctx, "room_a", "msg_secret")
		close(releaseGet)
		<-drainDone

		if got := postCount.Load(); got != 0 {
			t.Fatalf("expected 0 POST requests for withdrawn pure-quote outbox item, got %d", got)
		}
		rows, err := cs.ListOutbox(ctx)
		if err != nil || len(rows) != 0 {
			t.Fatalf("expected pure-quote outbox item removed, got %+v err=%v", rows, err)
		}
	})

	t.Run("mixed-quote-posts-only-clean-user-text", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "p1_3_mixed.sqlite"))
		if err != nil {
			t.Fatalf("cache.Open: %v", err)
		}
		getEntered := make(chan struct{})
		releaseGet := make(chan struct{})
		var getOnce sync.Once
		var postedMu sync.Mutex
		var postedBodies []string

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.Method {
			case http.MethodGet:
				getOnce.Do(func() { close(getEntered) })
				select {
				case <-releaseGet:
				case <-r.Context().Done():
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{ID: "msg_secret", RoomID: "room_a", RawMessage: "SECRET"})
			case http.MethodPost:
				raw, _ := io.ReadAll(r.Body)
				postedMu.Lock()
				postedBodies = append(postedBodies, string(raw))
				postedMu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{ID: "msg_sent_clean", RoomID: "room_a", RawMessage: "Keep user text"})
			}
		}))
		defer srv.Close()

		store, _ := newTestStore(nil)
		defer store.Close()
		client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("api.NewClient: %v", err)
		}
		store.mu.Lock()
		store.client = client
		store.cacheStore = cs
		store.tenantID = "ten_1"
		store.online = true
		store.mu.Unlock()

		quote := InlineQuote{MessageID: "msg_secret", Text: "> Alice:\n> SECRET_MIXED"}
		pl := messageOutboxPayload{
			TenantID: "ten_1",
			CreateMessageRequest: api.CreateMessageRequest{
				RawMessage:        quote.Text + "\n\nKeep user text",
				Segments:          []api.MessageSegment{{Type: "text", Content: quote.Text + "\n\nKeep user text"}},
				ContextMessageIDs: []string{"msg_secret"},
			},
			InlineQuotes: []InlineQuote{quote},
		}
		if err := cs.EnqueueOutbox(ctx, "idem_mixed_race", "message.create", "room_a", pl); err != nil {
			t.Fatalf("EnqueueOutbox: %v", err)
		}

		drainDone := make(chan int, 1)
		go func() {
			sent, _ := store.DrainMessageOutbox(ctx)
			drainDone <- sent
		}()

		select {
		case <-getEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for mixed outbox preflight GET")
		}

		store.RetractRoomMessage(ctx, "room_a", "msg_secret")
		close(releaseGet)
		sent := <-drainDone

		postedMu.Lock()
		bodies := append([]string(nil), postedBodies...)
		postedMu.Unlock()
		if sent != 1 || len(bodies) != 1 {
			t.Fatalf("expected 1 clean POST for rewritten mixed outbox item, sent=%d bodies=%v", sent, bodies)
		}
		if strings.Contains(bodies[0], "SECRET_MIXED") || !strings.Contains(bodies[0], "Keep user text") {
			t.Fatalf("posted mixed payload leaked secret or dropped user text: %s", bodies[0])
		}
	})
}

func TestR2_P1_4_InFlightOnlineSendRaceCancelsAndNeverCachesQuote(t *testing.T) {
	t.Parallel()

	t.Run("retract-before-post-aborts-zero-post", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "p1_4_before.sqlite"))
		if err != nil {
			t.Fatalf("cache.Open: %v", err)
		}
		var postCount atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			postCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{ID: "msg_leaked", RoomID: "room_a", RawMessage: "leaked"})
		}))
		defer srv.Close()

		store, _ := newTestStore(nil)
		defer store.Close()

		hookEntered := make(chan struct{})
		releaseHook := make(chan struct{})
		var hookOnce sync.Once
		client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("api.NewClient: %v", err)
		}
		store.mu.Lock()
		store.client = client
		store.cacheStore = cs
		store.tenantID = "ten_1"
		store.online = true
		store.testBeforeOnlineMessagePost = func(roomID string) {
			if roomID == "room_a" {
				hookOnce.Do(func() { close(hookEntered) })
				<-releaseHook
			}
		}
		store.mu.Unlock()

		quote := InlineQuote{MessageID: "msg_secret", Text: "> Alice:\n> ONLINE_SECRET"}
		replyID := "msg_secret"
		errCh := make(chan error, 1)
		go func() {
			_, sendErr := store.SendMessageWithOptions(ctx, "room_a", quote.Text, &replyID, nil, SendMessageOptions{
				InlineQuotes: []InlineQuote{quote},
			})
			errCh <- sendErr
		}()

		select {
		case <-hookEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for pre-POST barrier")
		}
		store.RetractRoomMessage(ctx, "room_a", "msg_secret")
		close(releaseHook)

		sendErr := <-errCh
		if !errors.Is(sendErr, ErrQuotedMessageWithdrawn) {
			t.Fatalf("expected ErrQuotedMessageWithdrawn, got %v", sendErr)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("expected 0 POST requests when retracted before POST, got %d", got)
		}
	})

	t.Run("retract-during-http-post-cancels-and-never-caches", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "p1_4_inflight.sqlite"))
		if err != nil {
			t.Fatalf("cache.Open: %v", err)
		}
		postEntered := make(chan struct{})
		postCanceled := make(chan struct{})
		var enterOnce, cancelOnce sync.Once
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.MessagePage{Items: nil, SnapshotRoomSeq: 1})
				return
			}
			_, _ = io.ReadAll(r.Body)
			enterOnce.Do(func() { close(postEntered) })
			<-r.Context().Done()
			cancelOnce.Do(func() { close(postCanceled) })
		}))
		defer srv.Close()

		store, _ := newTestStore(nil)
		defer store.Close()
		client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("api.NewClient: %v", err)
		}
		store.mu.Lock()
		store.client = client
		store.cacheStore = cs
		store.tenantID = "ten_1"
		store.online = true
		store.mu.Unlock()

		quote := InlineQuote{MessageID: "msg_secret", Text: "> Alice:\n> INFLIGHT_SECRET"}
		replyID := "msg_secret"
		errCh := make(chan error, 1)
		go func() {
			_, sendErr := store.SendMessageWithOptions(ctx, "room_a", quote.Text+"\n\nKeep", &replyID, nil, SendMessageOptions{
				InlineQuotes: []InlineQuote{quote},
			})
			errCh <- sendErr
		}()

		select {
		case <-postEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for HTTP POST entry")
		}

		store.RetractRoomMessage(ctx, "room_a", "msg_secret")

		select {
		case <-postCanceled:
		case <-time.After(5 * time.Second):
			t.Fatal("expected in-flight online POST context to be canceled by RetractRoomMessage")
		}

		sendErr := <-errCh
		if !errors.Is(sendErr, ErrQuotedMessageWithdrawn) {
			t.Fatalf("expected ErrQuotedMessageWithdrawn, got %v", sendErr)
		}
		if msgs, _ := store.RoomMessages("room_a"); len(msgs) != 0 {
			t.Fatalf("expected 0 cached RAM messages for canceled quote send, got %+v", msgs)
		}
		cached, err := cs.ListMessages(ctx, "room_a", 50)
		if err != nil || len(cached) != 0 {
			t.Fatalf("expected 0 cached SQLite messages for canceled quote send, got %+v err=%v", cached, err)
		}
	})

	t.Run("retract-after-201-flushed-reconciles-via-catchup", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "p1_4_201_catchup.sqlite"))
		if err != nil {
			t.Fatalf("cache.Open: %v", err)
		}
		postFlushed := make(chan struct{})
		var flushOnce sync.Once
		var catchupGets atomic.Int32
		seq5 := int64(5)
		baseTime := time.Date(2026, 12, 30, 2, 0, 0, 0, time.UTC)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost {
				_, _ = io.ReadAll(r.Body)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				flushOnce.Do(func() { close(postFlushed) })
				<-r.Context().Done()
				return
			}
			if r.Method == http.MethodGet {
				catchupGets.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.MessagePage{
					Items: []api.Message{
						{
							ID:         "msg_server_accepted",
							RoomID:     "room_a",
							RoomSeq:    &seq5,
							Author:     api.ActorRef{ID: "act_me", DisplayName: "Me"},
							RawMessage: "Server accepted clean message",
							CreatedAt:  baseTime,
						},
					},
					SnapshotRoomSeq: 5,
				})
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		defer srv.Close()

		notifyCh := make(chan struct{}, 4)
		store, _ := newTestStore(func() {
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		})
		defer store.Close()
		client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("api.NewClient: %v", err)
		}
		store.mu.Lock()
		store.client = client
		store.cacheStore = cs
		store.tenantID = "ten_1"
		store.online = true
		store.mu.Unlock()

		quote := InlineQuote{MessageID: "msg_secret", Text: "> Alice:\n> SECRET_201"}
		replyID := "msg_secret"
		errCh := make(chan error, 1)
		go func() {
			_, sendErr := store.SendMessageWithOptions(ctx, "room_a", quote.Text+"\n\nKeep", &replyID, nil, SendMessageOptions{
				InlineQuotes: []InlineQuote{quote},
			})
			errCh <- sendErr
		}()

		select {
		case <-postFlushed:
		case <-ctx.Done():
			t.Fatal("timed out waiting for POST 201 flush")
		}

		store.RetractRoomMessage(ctx, "room_a", "msg_secret")
		sendErr := <-errCh
		if !errors.Is(sendErr, ErrQuotedMessageWithdrawn) {
			t.Fatalf("expected ErrQuotedMessageWithdrawn, got %v", sendErr)
		}

		// readRoomBodies updates RAM, writes SQLite via writeRoomMessagesToCache,
		// and then invokes s.notify(); wait for notification so SQLite has committed.
		for {
			msgs, _ := store.RoomMessages("room_a")
			cached, cErr := cs.ListMessages(ctx, "room_a", 50)
			if catchupGets.Load() >= 1 &&
				len(msgs) == 1 && msgs[0].ID == "msg_server_accepted" &&
				cErr == nil && len(cached) == 1 && cached[0].ID == "msg_server_accepted" {
				break
			}
			select {
			case <-notifyCh:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for catchup reconciliation (gets=%d ram=%+v cached=%+v err=%v)",
					catchupGets.Load(), msgs, cached, cErr)
			}
		}
		if got := catchupGets.Load(); got < 1 {
			t.Fatalf("expected unconditional catchup GET after canceled POST retraction, got %d", got)
		}
		msgs, _ := store.RoomMessages("room_a")
		if len(msgs) != 1 || msgs[0].ID != "msg_server_accepted" {
			t.Fatalf("expected RAM reconciled with server-accepted message, got %+v", msgs)
		}
		cached, err := cs.ListMessages(ctx, "room_a", 50)
		if err != nil || len(cached) != 1 || cached[0].ID != "msg_server_accepted" {
			t.Fatalf("expected SQLite reconciled with server-accepted message, got %+v err=%v", cached, err)
		}
	})
}

func TestR2_P1_5_PersistedDraftQuoteProvenanceStrippedAfterRelaunch(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "r2_p1_5_relaunch.sqlite")

	// Session 1: Stage quoted draft and close store cleanly.
	cs1, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open #1: %v", err)
	}
	store1, _ := newTestStore(nil)
	store1.mu.Lock()
	store1.cacheStore = cs1
	store1.mu.Unlock()

	quote := InlineQuote{MessageID: "msg_secret", Text: "> Alice:\n> RELAUNCH_SECRET"}
	store1.SetDraftWithMetaFor(ctx, "room_r", quote.Text+"\n\nKeep after relaunch", "msg_secret", []InlineQuote{quote})
	store1.Close()

	// Session 2: Brand new AppStore with empty RAM hydrated from same SQLite cache.
	cs2, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open #2: %v", err)
	}
	store2, _ := newTestStore(nil)
	store2.mu.Lock()
	store2.cacheStore = cs2
	store2.mu.Unlock()
	store2.hydrateFromCache(ctx, cs2, "ten_1")

	if got := store2.GetDraft("room_r"); !strings.Contains(got, "RELAUNCH_SECRET") {
		t.Fatalf("expected persisted draft hydrated on relaunch, got %q", got)
	}
	if meta := store2.GetDraftMeta("room_r"); meta.ReplyToID != "msg_secret" || len(meta.InlineQuotes) != 1 {
		t.Fatalf("expected persisted quote provenance hydrated on relaunch, got %+v", meta)
	}

	ev := store2.RetractRoomMessage(ctx, "room_r", "msg_secret")
	if !ev.DraftCleared || !ev.DraftReplyCleared || ev.DraftText != "Keep after relaunch" {
		t.Fatalf("expected relaunched draft cleanly stripped, got ev=%+v", ev)
	}
	if got := store2.GetDraft("room_r"); got != "Keep after relaunch" {
		t.Fatalf("expected RAM draft stripped to Keep after relaunch, got %q", got)
	}
	store2.Close()

	// Session 3: Verify stripped state persisted in SQLite.
	cs3, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open #3: %v", err)
	}
	defer cs3.Close()
	rawDrafts, err := cs3.ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta: %v", err)
	}
	if strings.Contains(rawDrafts["room_r"], "RELAUNCH_SECRET") || !strings.Contains(rawDrafts["room_r"], "Keep after relaunch") {
		t.Fatalf("expected persisted SQLite draft scrubbed, got %q", rawDrafts["room_r"])
	}
}

func TestR2_P1_7_QuoteHardeningCRLFEditedBlockquoteReplyOnlyAndNegativeControl(t *testing.T) {
	t.Parallel()

	// 1. CRLF normalization.
	q := InlineQuote{MessageID: "msg_secret", Text: "> Alice:\n> SECRET"}
	crlfDraft := "> Alice:\r\n> SECRET\r\n\r\nKeep CRLF"
	cleaned, kept, stripped := CleanQuotePrefixes(crlfDraft, []InlineQuote{q}, map[string]bool{"msg_secret": true})
	if !stripped || cleaned != "Keep CRLF" || len(kept) != 0 {
		t.Fatalf("CRLF strip failed: stripped=%v cleaned=%q kept=%+v", stripped, cleaned, kept)
	}

	// 2. Minor edit inside quoted blockquote retains provenance and strips on withdrawal.
	editedDraft := "> Alice:\n> SECRET!\n\nKeep edited"
	active := FilterActiveInlineQuotes(editedDraft, []InlineQuote{q})
	if len(active) != 1 || active[0].MessageID != "msg_secret" || active[0].SourceText != q.Text {
		t.Fatalf("expected edited quote to retain provenance, got %+v", active)
	}
	cleanedEdit, keptEdit, strippedEdit := CleanQuotePrefixes(editedDraft, active, map[string]bool{"msg_secret": true})
	if !strippedEdit || cleanedEdit != "Keep edited" || len(keptEdit) != 0 {
		t.Fatalf("edited quote strip failed: stripped=%v cleaned=%q kept=%+v", strippedEdit, cleanedEdit, keptEdit)
	}

	spacedDraft := "> Alice:\n> S E C R E T\n\nKeep"
	spacedActive := FilterActiveInlineQuotes(spacedDraft, []InlineQuote{q})
	if len(spacedActive) != 1 || spacedActive[0].MessageID != "msg_secret" {
		t.Fatalf("expected whitespace-edited quote to retain provenance, got %+v", spacedActive)
	}
	cleanedSpaced, keptSpaced, strippedSpaced := CleanQuotePrefixes(spacedDraft, []InlineQuote{q}, map[string]bool{"msg_secret": true})
	if !strippedSpaced || cleanedSpaced != "Keep" || len(keptSpaced) != 0 {
		t.Fatalf("Repro A whitespace-edited quote failed: stripped=%v cleaned=%q kept=%+v", strippedSpaced, cleanedSpaced, keptSpaced)
	}

	unrelatedDraft := "> Alice:\n> Secretariat budget\n\nKeep"
	if unrelatedActive := FilterActiveInlineQuotes(unrelatedDraft, []InlineQuote{q}); len(unrelatedActive) != 0 {
		t.Fatalf("expected unrelated Secretariat budget to drop provenance, got %+v", unrelatedActive)
	}
	cleanedUnrelated, keptUnrelated, strippedUnrelated := CleanQuotePrefixes(unrelatedDraft, []InlineQuote{q}, map[string]bool{"msg_secret": true})
	if strippedUnrelated || cleanedUnrelated != unrelatedDraft || len(keptUnrelated) != 0 {
		t.Fatalf("Repro B unrelated quote must NOT be stripped: stripped=%v cleaned=%q kept=%+v", strippedUnrelated, cleanedUnrelated, keptUnrelated)
	}

	cleanedToken, _, strippedToken := CleanQuotePrefixes("> Alice:\n> SECRET note\n\nKeep", []InlineQuote{q}, map[string]bool{"msg_secret": true})
	if !strippedToken || cleanedToken != "Keep" {
		t.Fatalf("whole-token edited quote failed: stripped=%v cleaned=%q", strippedToken, cleanedToken)
	}
	cleanedTypo, _, strippedTypo := CleanQuotePrefixes("> Alice:\n> SECRE\n\nKeep", []InlineQuote{q}, map[string]bool{"msg_secret": true})
	if !strippedTypo || cleanedTypo != "Keep" {
		t.Fatalf("single-edit typo quote failed: stripped=%v cleaned=%q", strippedTypo, cleanedTypo)
	}
	otherAuthor := "> Bob:\n> SECRET\n\nKeep"
	cleanedOther, _, strippedOther := CleanQuotePrefixes(otherAuthor, []InlineQuote{q}, map[string]bool{"msg_secret": true})
	if strippedOther || cleanedOther != otherAuthor {
		t.Fatalf("different-author quote must not match Alice provenance: stripped=%v cleaned=%q", strippedOther, cleanedOther)
	}

	shortQuote := InlineQuote{MessageID: "msg_short", Text: "> A"}
	shortOther := "> B\n\nKeep"
	cleanedShortOther, _, strippedShortOther := CleanQuotePrefixes(shortOther, []InlineQuote{shortQuote}, map[string]bool{"msg_short": true})
	if strippedShortOther || cleanedShortOther != shortOther {
		t.Fatalf("short provenance > A must not fuzzily strip > B: stripped=%v cleaned=%q", strippedShortOther, cleanedShortOther)
	}
	cleanedShortExact, _, strippedShortExact := CleanQuotePrefixes("> A!\n\nKeep", []InlineQuote{shortQuote}, map[string]bool{"msg_short": true})
	if !strippedShortExact || cleanedShortExact != "Keep" {
		t.Fatalf("short provenance > A must strip compact-equal > A!: stripped=%v cleaned=%q", strippedShortExact, cleanedShortExact)
	}

	hugeBody := strings.Repeat("a", 20000)
	hugeQuote := InlineQuote{MessageID: "msg_huge", Text: "> Alice:\n> " + hugeBody}
	hugeEdited := "> Alice:\n> " + strings.Repeat("a", 19999) + "b\n\nKeep"
	startHuge := time.Now()
	cleanedHugeEdited, _, strippedHugeEdited := CleanQuotePrefixes(hugeEdited, []InlineQuote{hugeQuote}, map[string]bool{"msg_huge": true})
	if elapsed := time.Since(startHuge); elapsed > 2*time.Second {
		t.Fatalf("oversized fuzzy guard took too long: %v", elapsed)
	}
	if strippedHugeEdited || cleanedHugeEdited != hugeEdited {
		t.Fatalf("oversized 1-diff quote must skip quadratic DP: stripped=%v", strippedHugeEdited)
	}
	if d := boundedLevenshtein([]rune(hugeBody), []rune(strings.Repeat("a", 19999)+"b"), 10); d != 11 {
		t.Fatalf("expected boundedLevenshtein to reject >512 runes immediately with maxDist+1, got %d", d)
	}
	hugeExact := hugeQuote.Text + "\n\nKeep"
	cleanedHugeExact, _, strippedHugeExact := CleanQuotePrefixes(hugeExact, []InlineQuote{hugeQuote}, map[string]bool{"msg_huge": true})
	if !strippedHugeExact || cleanedHugeExact != "Keep" {
		t.Fatalf("exact 20000-rune quote must still strip in linear time: stripped=%v cleaned=%q", strippedHugeExact, cleanedHugeExact)
	}

	// 3. Same-author second quote must NOT be stripped when user already deleted first quote.
	qFirst := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> First alpha"}
	qSecond := InlineQuote{MessageID: "msg_2", Text: "> Alice:\n> Second beta"}
	onlySecondDraft := "> Alice:\n> Second beta\n\nKeep second"
	cleanedSecond, keptSecond, strippedSecond := CleanQuotePrefixes(onlySecondDraft, []InlineQuote{qFirst, qSecond}, map[string]bool{"msg_1": true})
	if strippedSecond || cleanedSecond != onlySecondDraft || len(keptSecond) != 1 || keptSecond[0].MessageID != "msg_2" {
		t.Fatalf("same-author second quote should stay untouched: stripped=%v cleaned=%q kept=%+v", strippedSecond, cleanedSecond, keptSecond)
	}

	// 4. Reply-only metadata (ReplyToID == msg_secret, empty InlineQuotes):
	//    (a) Leading blockquote IS stripped; user text preserved.
	replyBlock, metaBlock, bodyCh, replyCh := CleanDraftForRetracted(
		"> Alice:\r\n> SECRET\r\n\r\nKeep reply body",
		RoomDraftMeta{ReplyToID: "msg_secret"},
		map[string]bool{"msg_secret": true},
	)
	if !bodyCh || !replyCh || replyBlock != "Keep reply body" || metaBlock.ReplyToID != "" {
		t.Fatalf("reply-only leading blockquote strip failed: body=%q meta=%+v bodyCh=%v replyCh=%v", replyBlock, metaBlock, bodyCh, replyCh)
	}
	//    (b) Plain-text reply (no leading ">") preserves text untouched and clears ReplyToID.
	replyPlain, metaPlain, plainBodyCh, plainReplyCh := CleanDraftForRetracted(
		"Just a normal reply",
		RoomDraftMeta{ReplyToID: "msg_secret"},
		map[string]bool{"msg_secret": true},
	)
	if plainBodyCh || !plainReplyCh || replyPlain != "Just a normal reply" || metaPlain.ReplyToID != "" {
		t.Fatalf("reply-only plain text must stay intact: body=%q meta=%+v bodyCh=%v replyCh=%v", replyPlain, metaPlain, plainBodyCh, plainReplyCh)
	}

	// 5. Negative control: ordinary unprovenanced user Markdown MUST remain 100% untouched.
	manualDraft := "> my own note\n\nKeep"
	manualOut, manualMeta, manualBodyCh, manualReplyCh := CleanDraftForRetracted(
		manualDraft,
		RoomDraftMeta{},
		map[string]bool{"msg_secret": true},
	)
	if manualBodyCh || manualReplyCh || manualOut != manualDraft || manualMeta.ReplyToID != "" {
		t.Fatalf("negative control unprovenanced Markdown modified: body=%q bodyCh=%v replyCh=%v", manualOut, manualBodyCh, manualReplyCh)
	}
}

func TestR2_P2_1_CacheScrubErrorSurfacedAndRetriedAutomatically(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "r2_p2_1.sqlite")
	cs, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	seq1 := int64(1)
	if err := cs.UpsertMessages(ctx, []api.Message{{ID: "msg_secret", RoomID: "room_err", RoomSeq: &seq1, RawMessage: "RETRY_SECRET", CreatedAt: time.Date(2026, 12, 30, 1, 0, 0, 0, time.UTC)}}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	// Close DB handle to force deterministic cache scrub error.
	if err := cs.Close(); err != nil {
		t.Fatalf("Close to inject fault: %v", err)
	}

	store, _ := newTestStore(nil)
	defer store.Close()
	store.mu.Lock()
	store.cacheStore = cs
	store.tenantID = "ten_1"
	store.mu.Unlock()

	ev := store.RetractRoomMessage(ctx, "room_err", "msg_secret")
	if ev.CacheScrubError == "" {
		t.Fatal("expected CacheScrubError surfaced when SQLite scrub fails")
	}
	if got := store.PendingCacheScrubCount(); got != 1 {
		t.Fatalf("expected 1 queued pending cache scrub, got %d", got)
	}

	// Reopen healthy cache on the same file and verify RetryPendingCacheScrubs cleans it.
	healthy, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("reopen healthy cache: %v", err)
	}
	store.mu.Lock()
	store.cacheStore = healthy
	store.mu.Unlock()

	if err := store.RetryPendingCacheScrubs(ctx); err != nil {
		t.Fatalf("RetryPendingCacheScrubs: %v", err)
	}
	if got := store.PendingCacheScrubCount(); got != 0 {
		t.Fatalf("expected pending cache scrubs drained to 0, got %d", got)
	}
	remaining, err := healthy.ListMessages(ctx, "room_err", 50)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected msg_secret scrubbed after retry, got %+v err=%v", remaining, err)
	}
}

func TestR2_P2_2_RetractionTombstonesBoundedMemoryGrowth(t *testing.T) {
	t.Parallel()
	store, _ := newTestStore(nil)
	defer store.Close()

	store.mu.Lock()
	for i := 0; i < 600; i++ {
		store.recordRetractedIDLocked("room_cap", fmt.Sprintf("msg_%04d", i))
	}
	perRoomCount := len(store.retractedMessages["room_cap"])
	hasOldest := store.retractedMessages["room_cap"]["msg_0000"]
	hasNewest := store.retractedMessages["room_cap"]["msg_0599"]
	store.mu.Unlock()

	if perRoomCount != maxRetractedPerRoom {
		t.Fatalf("expected per-room tombstones capped at %d, got %d", maxRetractedPerRoom, perRoomCount)
	}
	if hasOldest || !hasNewest {
		t.Fatalf("expected FIFO eviction (oldest=false newest=true), got oldest=%v newest=%v", hasOldest, hasNewest)
	}

	// Now push 500 tombstones across 10 rooms (5000 total) and assert workspace cap.
	store.mu.Lock()
	for r := 0; r < 10; r++ {
		rid := fmt.Sprintf("room_ws_%d", r)
		for i := 0; i < 500; i++ {
			store.recordRetractedIDLocked(rid, fmt.Sprintf("m_%d_%04d", r, i))
		}
	}
	total := 0
	for _, set := range store.retractedMessages {
		total += len(set)
	}
	trackedTotal := store.retractedTotal
	store.mu.Unlock()

	if total > maxRetractedPerWorkspace || trackedTotal > maxRetractedPerWorkspace {
		t.Fatalf("expected workspace tombstones <= %d, got actual=%d tracked=%d", maxRetractedPerWorkspace, total, trackedTotal)
	}
}

func TestR2_P2_3_RoomCatchupPreservesTargetAndRetriesOnTransientError(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	var attempts atomic.Int32
	seq7 := int64(7)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		if n == 1 {
			http.Error(w, "temporary unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.MessagePage{
			Items: []api.Message{
				{ID: "msg_recovered", RoomID: "room_retry", RoomSeq: &seq7, RawMessage: "Recovered after 503", CreatedAt: time.Date(2026, 12, 30, 1, 5, 0, 0, time.UTC)},
			},
			SnapshotRoomSeq: 7,
		})
	}))
	defer srv.Close()

	store, _ := newTestStore(nil)
	defer store.Close()

	client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
	if err != nil {
		t.Fatalf("api.NewClient: %v", err)
	}
	store.mu.Lock()
	store.client = client
	store.tenantID = "ten_1"
	store.connGen = 1
	store.roomCatchupRetryBaseDelay = 10 * time.Millisecond
	store.queueRoomBodyLocked(ctx, 1, "room_retry", 7)
	store.mu.Unlock()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := store.RoomMessages("room_retry")
		if len(msgs) == 1 && msgs[0].ID == "msg_recovered" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	msgs, _ := store.RoomMessages("room_retry")
	if len(msgs) != 1 || msgs[0].ID != "msg_recovered" {
		t.Fatalf("expected room catchup retry to recover msg_recovered, got %+v (attempts=%d)", msgs, attempts.Load())
	}
	if attempts.Load() < 2 {
		t.Fatalf("expected >= 2 HTTP attempts proving retry occurred, got %d", attempts.Load())
	}
}
