package state

import (
	"encoding/json"
	"errors"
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
	"github.com/oldwinter/linger/mobile/internal/config"
)

func TestRetractedQuotePrefixStrippingParity(t *testing.T) {
	t.Parallel()

	q1 := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> Secret alpha"}
	q2 := InlineQuote{MessageID: "msg_2", Text: "> Bob:\n> Keep beta"}

	// 1. Single withdrawn prefix preserves user text verbatim.
	body := q1.Text + "\n\nMy own reply"
	cleaned, kept, stripped := CleanQuotePrefixes(body, []InlineQuote{q1}, map[string]bool{"msg_1": true})
	if !stripped || cleaned != "My own reply" || len(kept) != 0 {
		t.Fatalf("single strip: stripped=%v cleaned=%q kept=%+v", stripped, cleaned, kept)
	}

	// 2. Single newline separator is also stripped cleanly.
	cleaned, kept, stripped = CleanQuotePrefixes(q1.Text+"\nFollowup", []InlineQuote{q1}, map[string]bool{"msg_1": true})
	if !stripped || cleaned != "Followup" || len(kept) != 0 {
		t.Fatalf("single-newline strip: stripped=%v cleaned=%q kept=%+v", stripped, cleaned, kept)
	}

	// 3. Stacked quotes remove only the withdrawn prefix and preserve surviving quote + user text.
	stacked := q1.Text + "\n\n" + q2.Text + "\n\nCombined thought"
	cleaned, kept, stripped = CleanQuotePrefixes(stacked, []InlineQuote{q1, q2}, map[string]bool{"msg_1": true})
	if !stripped || cleaned != q2.Text+"\n\nCombined thought" || len(kept) != 1 || kept[0].MessageID != "msg_2" {
		t.Fatalf("stacked strip: stripped=%v cleaned=%q kept=%+v", stripped, cleaned, kept)
	}

	// 4. Ordinary user Markdown blockquote without provenance is NEVER stripped.
	manual := "> User typed manual quote\n\nStill mine"
	cleaned, kept, stripped = CleanQuotePrefixes(manual, []InlineQuote{q1}, map[string]bool{"msg_1": true})
	if stripped || cleaned != manual || len(kept) != 0 {
		t.Fatalf("manual markdown must remain intact: stripped=%v cleaned=%q kept=%+v", stripped, cleaned, kept)
	}

	// 5. Pure-quote draft becomes empty and clears reply_to_id.
	nextDraft, nextMeta, bodyChanged, replyCleared := CleanDraftForRetracted(
		q1.Text,
		RoomDraftMeta{ReplyToID: "msg_1", InlineQuotes: []InlineQuote{q1}},
		map[string]bool{"msg_1": true},
	)
	if !bodyChanged || !replyCleared || nextDraft != "" || nextMeta.ReplyToID != "" || len(nextMeta.InlineQuotes) != 0 {
		t.Fatalf("pure-quote draft cleanup failed: draft=%q meta=%+v bodyChanged=%v replyCleared=%v", nextDraft, nextMeta, bodyChanged, replyCleared)
	}

	// 6. Outbox pure-quote payload without attachments marks shouldDrop=true; with attachment stays sendable.
	pureOutbox := messageOutboxPayload{
		CreateMessageRequest: api.CreateMessageRequest{
			RawMessage:        q1.Text,
			Segments:          []api.MessageSegment{{Type: "text", Content: q1.Text}},
			ContextMessageIDs: []string{"msg_1"},
		},
		InlineQuotes: []InlineQuote{q1},
	}
	_, changed, shouldDrop := CleanOutboxPayloadForRetracted(pureOutbox, map[string]bool{"msg_1": true})
	if !changed || !shouldDrop {
		t.Fatalf("expected pure-quote outbox dropped: changed=%v shouldDrop=%v", changed, shouldDrop)
	}

	withAttachment := pureOutbox
	withAttachment.AttachmentUploadIDs = []string{"up_1"}
	cleanedPl, changed, shouldDrop := CleanOutboxPayloadForRetracted(withAttachment, map[string]bool{"msg_1": true})
	if !changed || shouldDrop || cleanedPl.RawMessage != "" || len(cleanedPl.ContextMessageIDs) != 0 || len(cleanedPl.AttachmentUploadIDs) != 1 {
		t.Fatalf("attachment outbox should stay sendable without retracted quote: pl=%+v changed=%v drop=%v", cleanedPl, changed, shouldDrop)
	}
}

func TestExtractRetractedMessageIDsIgnoresRedactedEventPlaceholder(t *testing.T) {
	t.Parallel()

	placeholder := api.RoomEventEnvelope{
		EventID:    "evt_100",
		RoomID:     "room_a",
		EventType:  "message.hidden",
		ResourceID: "evt_100",
		Payload:    json.RawMessage(`{"kind":"message.hidden"}`),
	}
	if !IsRetractionRoomEvent(placeholder) {
		t.Fatal("expected message.hidden placeholder to be recognized as retraction event")
	}
	if ids := ExtractRetractedMessageIDs(placeholder); len(ids) != 0 {
		t.Fatalf("placeholder resource_id == event_id must not be mistaken for a message ID, got %v", ids)
	}

	explicit := api.RoomEventEnvelope{
		EventID:    "evt_101",
		RoomID:     "room_a",
		EventType:  "message.withdrawn",
		ResourceID: "msg_42",
		Payload:    json.RawMessage(`{"message_id":"msg_42","hidden_message_ids":["msg_43"]}`),
	}
	ids := ExtractRetractedMessageIDs(explicit)
	if len(ids) != 2 || ids[0] != "msg_42" || ids[1] != "msg_43" {
		t.Fatalf("unexpected extracted IDs: %v", ids)
	}
}

func TestMessageHiddenSSEScrubsTimelinePinsDraftsCacheAndOutbox(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, _ := newTestStore(nil)
	defer store.Close()

	cs, err := cache.Open(ctx, filepath.Join(t.TempDir(), "cache.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	store.cacheStore = cs
	store.tenantID = "ten_1"

	seq1, seq2 := int64(1), int64(2)
	m1 := api.Message{ID: "msg_1", TenantID: "ten_1", RoomID: "room_a", RoomSeq: &seq1, RawMessage: "Public keep", CreatedAt: time.Now().UTC()}
	m2 := api.Message{ID: "msg_2", TenantID: "ten_1", RoomID: "room_a", RoomSeq: &seq2, RawMessage: "Secret retracted payload", CreatedAt: time.Now().UTC()}
	if err := cs.UpsertMessages(ctx, []api.Message{m1, m2}); err != nil {
		t.Fatal(err)
	}

	store.mu.Lock()
	store.rooms = []api.RoomListItem{{
		ID:            "room_a",
		TenantID:      "ten_1",
		Name:          "Alpha",
		LatestMessage: latestMessageSummaryFrom(m2),
	}}
	store.roomMessages["room_a"] = []api.Message{m1, m2}
	store.roomPins["room_a"] = []api.Message{m1, m2}
	store.mu.Unlock()

	quote := InlineQuote{MessageID: "msg_2", Text: "> Secret retracted payload"}
	store.SetDraftWithMetaFor(ctx, "room_a", quote.Text+"\n\nMy surviving note", "msg_2", []InlineQuote{quote})

	// Enqueue two offline outbox messages: one mixed (survives cleaned), one pure-quote (dropped).
	store.SetOnline(false)
	replyID := "msg_2"
	if _, err := store.SendMessageWithOptions(ctx, "room_a", quote.Text+"\n\nKeep queued text", &replyID, nil, SendMessageOptions{
		PreserveDraft: true,
		InlineQuotes:  []InlineQuote{quote},
	}); err != nil {
		t.Fatalf("enqueue mixed outbox: %v", err)
	}
	if _, err := store.SendMessageWithOptions(ctx, "room_a", quote.Text, &replyID, nil, SendMessageOptions{
		PreserveDraft: true,
		InlineQuotes:  []InlineQuote{quote},
	}); err != nil {
		t.Fatalf("enqueue pure-quote outbox: %v", err)
	}

	var mu sync.Mutex
	var events []RetractedMessageEvent
	store.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})

	// Deliver live SSE message.hidden event for msg_2.
	store.handleLiveRoomEvent(ctx, store.connGen, api.RoomEventEnvelope{
		EventID:   "evt_hide_2",
		TenantID:  "ten_1",
		RoomID:    "room_a",
		RoomSeq:   3,
		EventType: "message.hidden",
		Payload:   json.RawMessage(`{"message_id":"msg_2"}`),
	})

	// 1. Timeline & LatestMessage scrubbed.
	msgs, _ := store.RoomMessages("room_a")
	if len(msgs) != 1 || msgs[0].ID != "msg_1" {
		t.Fatalf("expected only msg_1 in timeline, got %+v", msgs)
	}
	snap := store.Snapshot()
	if snap.Rooms[0].LatestMessage == nil || snap.Rooms[0].LatestMessage.ID != "msg_1" {
		t.Fatalf("expected LatestMessage rolled back to msg_1, got %+v", snap.Rooms[0].LatestMessage)
	}

	// 2. Pinned messages scrubbed.
	pins := store.RoomPins("room_a")
	if len(pins) != 1 || pins[0].ID != "msg_1" {
		t.Fatalf("expected msg_2 scrubbed from pins, got %+v", pins)
	}

	// 3. Draft stripped of retracted quote while preserving user's own note, and reply target cleared.
	if got := store.GetDraft("room_a"); got != "My surviving note" {
		t.Fatalf("expected draft cleaned to %q, got %q", "My surviving note", got)
	}
	if meta := store.GetDraftMeta("room_a"); meta.ReplyToID != "" || len(meta.InlineQuotes) != 0 {
		t.Fatalf("expected draft meta cleared, got %+v", meta)
	}

	// 4. SQLite messages & FTS5 search scrubbed.
	cached, err := cs.ListMessages(ctx, "room_a", 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(cached) != 1 || cached[0].ID != "msg_1" {
		t.Fatalf("expected msg_2 deleted from SQLite cache, got %+v", cached)
	}
	hits, err := cs.Search(ctx, "Secret", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 0 {
		t.Fatalf("expected FTS5 search to return 0 hits for retracted text, got %+v", hits)
	}

	// 5. Outbox sanitized: pure-quote row dropped, mixed row rewritten with zero leaked quote text.
	outbox, err := cs.ListOutboxByKind(ctx, "message.create")
	if err != nil {
		t.Fatal(err)
	}
	if len(outbox) != 1 {
		t.Fatalf("expected 1 surviving outbox row (pure-quote dropped), got %d: %+v", len(outbox), outbox)
	}
	var pl messageOutboxPayload
	if err := json.Unmarshal([]byte(outbox[0].PayloadJSON), &pl); err != nil {
		t.Fatal(err)
	}
	if pl.RawMessage != "Keep queued text" || len(pl.ContextMessageIDs) != 0 || len(pl.InlineQuotes) != 0 {
		t.Fatalf("expected sanitized outbox payload, got %+v", pl)
	}
	if strings.Contains(outbox[0].PayloadJSON, "Secret retracted payload") {
		t.Fatalf("retracted plaintext leaked in outbox JSON: %s", outbox[0].PayloadJSON)
	}

	// 6. RetractedMessageEvent callback received accurate counts.
	mu.Lock()
	defer mu.Unlock()
	if len(events) != 1 || !events[0].DraftCleared || !events[0].DraftReplyCleared || events[0].OutboxUpdatedCount != 1 || events[0].OutboxDroppedCount != 1 || events[0].PinsRemovedCount != 1 || events[0].TimelineRemovedCount != 1 {
		t.Fatalf("unexpected retracted event: %+v", events)
	}
}

func TestOutboxDrainPreFlightVerifiesQuotedMessagesAndRespectsTransientErrors(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, _ := newTestStore(nil)
	defer store.Close()

	var msgStatus atomic.Int32
	msgStatus.Store(http.StatusServiceUnavailable)
	var postedBodies []string
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_a/messages/msg_q":
			w.WriteHeader(int(msgStatus.Load()))
			if msgStatus.Load() == http.StatusNotFound {
				_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"message not found"}}`))
			}
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_a/messages":
			var req api.CreateMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			postedBodies = append(postedBodies, req.RawMessage)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"msg_sent","room_id":"room_a","raw_message":"` + req.RawMessage + `"}`))
			return
		default:
			w.WriteHeader(http.StatusNotFound)
		}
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

	quote := InlineQuote{MessageID: "msg_q", Text: "> Confidential line"}
	replyID := "msg_q"
	store.SetOnline(false)
	if _, err := store.SendMessageWithOptions(ctx, "room_a", quote.Text+"\n\nClean body", &replyID, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{quote},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SendMessageWithOptions(ctx, "room_a", quote.Text, &replyID, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{quote},
	}); err != nil {
		t.Fatal(err)
	}

	// Restore online flag without firing background drain so we test deterministically.
	store.mu.Lock()
	store.online = true
	store.mu.Unlock()

	// 1. Transient 503 must NOT revoke or strip the queued messages.
	sent, err := store.DrainMessageOutbox(ctx)
	if err == nil || sent != 0 {
		t.Fatalf("expected transient error on 503 without sending, got sent=%d err=%v", sent, err)
	}
	rows, err := store.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || !strings.Contains(rows[0].PayloadJSON, "Confidential line") {
		t.Fatalf("transient 503 must leave outbox rows intact, got %+v", rows)
	}

	// 2. Authoritative 404 strips retracted quote from mixed item (sends ONLY "Clean body") and drops pure-quote item.
	msgStatus.Store(http.StatusNotFound)
	sent, err = store.DrainMessageOutbox(ctx)
	if !errors.Is(err, cache.ErrPermanentOutboxFailure) || !strings.Contains(err.Error(), ErrQuotedMessageWithdrawn.Error()) {
		t.Fatalf("expected permanent ErrQuotedMessageWithdrawn for dropped pure-quote item, got err=%v", err)
	}
	if sent != 1 {
		t.Fatalf("expected exactly 1 clean message delivered and 1 pure-quote dropped, got sent=%d", sent)
	}
	rows, err = store.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 0 {
		t.Fatalf("expected empty outbox after drain, got %+v", rows)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(postedBodies) != 1 || postedBodies[0] != "Clean body" {
		t.Fatalf("expected server to receive only cleaned text, got %v", postedBodies)
	}
}

func TestRetractedMessageNeverResurrectsOnStaleRefreshAndRespectsPaginationWindow(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, _ := newTestStore(nil)
	defer store.Close()

	seq1, seq2, seq3 := int64(1), int64(2), int64(3)
	m1 := api.Message{ID: "msg_1", RoomID: "room_a", RoomSeq: &seq1, RawMessage: "Older paged out"}
	m2 := api.Message{ID: "msg_2", RoomID: "room_a", RoomSeq: &seq2, RawMessage: "Will be withdrawn"}
	m3 := api.Message{ID: "msg_3", RoomID: "room_a", RoomSeq: &seq3, RawMessage: "Latest visible"}

	store.mu.Lock()
	store.roomMessages["room_a"] = []api.Message{m1, m2, m3}
	store.mu.Unlock()

	// 1. Paginated page (HasMore=true starting at seq 2) MUST NOT mark seq 1 as withdrawn.
	store.mu.Lock()
	applied, confirmed, inferred, _ := store.applyRoomBodyLocked("room_a", api.MessagePage{
		Items:           []api.Message{m2, m3},
		Page:            api.PageMeta{HasMore: true},
		SnapshotRoomSeq: 3,
	}, true)
	store.mu.Unlock()
	if !applied || len(confirmed) != 0 || len(inferred) != 0 {
		t.Fatalf("paged-out message must not be treated as retracted: applied=%v confirmed=%v inferred=%v", applied, confirmed, inferred)
	}

	// 2. Explicit retraction of msg_2 permanently prevents resurrection from stale refresh, pagination, or upsert.
	store.RetractRoomMessage(ctx, "room_a", "msg_2")

	store.mu.Lock()
	store.upsertRoomMessageLocked("room_a", m2)
	store.prependRoomHistoryLocked("room_a", api.MessagePage{Items: []api.Message{m2}})
	store.applyRoomBodyLocked("room_a", api.MessagePage{
		Items:           []api.Message{m1, m2, m3},
		Page:            api.PageMeta{HasMore: false},
		SnapshotRoomSeq: 4,
	}, false)
	store.mu.Unlock()

	msgs, _ := store.RoomMessages("room_a")
	for _, m := range msgs {
		if m.ID == "msg_2" {
			t.Fatalf("retracted message msg_2 resurrected in timeline: %+v", msgs)
		}
	}

	// 3. Direct send referencing tombstoned pure quote is rejected with ErrQuotedMessageWithdrawn.
	quote := InlineQuote{MessageID: "msg_2", Text: "> Will be withdrawn"}
	replyID := "msg_2"
	_, err := store.SendMessageWithOptions(ctx, "room_a", quote.Text, &replyID, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{quote},
	})
	if !errors.Is(err, ErrQuotedMessageWithdrawn) {
		t.Fatalf("expected ErrQuotedMessageWithdrawn, got %v", err)
	}
}

func TestRetractionStrictlyIsolatedAcrossWorkspacesAndRaceSafe(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := NewAppStore(Options{ConfigStore: cfg})
	defer store.Close()

	// Bind Workspace A (gen 1) and set draft + quote for room_shared / msg_shared.
	store.mu.Lock()
	store.workspaceScope = "ws_a"
	store.workspaceGen = 1
	store.connGen = 1
	store.identityHostID = "host_a"
	store.tenantID = "ten_a"
	store.mu.Unlock()
	_ = cfg.UpsertHost(config.HostProfile{ID: "host_a", Name: "Host A", AccountID: "acct_a", TenantID: "ten_a", Mode: config.HostModeDirect, PrimaryURL: "http://127.0.0.1:1"})
	_ = cfg.SetActiveHost("host_a")
	if h, ok := cfg.ActiveHost(); ok {
		store.mu.Lock()
		store.workspaceScope = config.WorkspaceScope(h, h.AccountID, h.TenantID)
		store.profileAddedAt = h.AddedAt
		store.mu.Unlock()
	}

	sessionA := store.OutboxSession()
	q := InlineQuote{MessageID: "msg_shared", Text: "> Shared quote"}
	store.SetDraftWithMetaFor(ctx, "room_shared", q.Text+"\n\nDraft A", "msg_shared", []InlineQuote{q})

	// Switch to Workspace B (gen 2) with identical room_shared / msg_shared draft.
	store.mu.Lock()
	store.resetWorkspaceLocked()
	store.workspaceGen = 2
	store.connGen = 2
	store.identityHostID = "host_b"
	store.tenantID = "ten_b"
	store.mu.Unlock()
	_ = cfg.UpsertHost(config.HostProfile{ID: "host_b", Name: "Host B", AccountID: "acct_b", TenantID: "ten_b", Mode: config.HostModeDirect, PrimaryURL: "http://127.0.0.1:2"})
	_ = cfg.SetActiveHost("host_b")
	if h, ok := cfg.ActiveHost(); ok {
		store.mu.Lock()
		store.workspaceScope = config.WorkspaceScope(h, h.AccountID, h.TenantID)
		store.profileAddedAt = h.AddedAt
		store.mu.Unlock()
	}
	store.SetDraftWithMetaFor(ctx, "room_shared", q.Text+"\n\nDraft B", "msg_shared", []InlineQuote{q})

	// Stale retraction belonging to Workspace A MUST NOT touch Workspace B!
	ev := store.applyRetractionsForSession(ctx, sessionA, "room_shared", []string{"msg_shared"}, true)
	if ev.DraftCleared || ev.DraftReplyCleared || ev.RoomID != "" {
		t.Fatalf("stale Workspace A retraction leaked into Workspace B: %+v", ev)
	}
	if got := store.GetDraft("room_shared"); got != q.Text+"\n\nDraft B" {
		t.Fatalf("Workspace B draft was corrupted by Workspace A retraction: got %q", got)
	}
	if meta := store.GetDraftMeta("room_shared"); meta.ReplyToID != "msg_shared" || len(meta.InlineQuotes) != 1 {
		t.Fatalf("Workspace B draft meta was corrupted: %+v", meta)
	}

	// Concurrent retraction + draft edits in Workspace B must be race-free.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			store.SetDraftWithMetaFor(ctx, "room_shared", q.Text+"\n\nConcurrent B", "msg_shared", []InlineQuote{q})
		}()
		go func() {
			defer wg.Done()
			store.RetractRoomMessage(ctx, "room_shared", "msg_shared")
		}()
	}
	wg.Wait()
	if got := store.GetDraft("room_shared"); strings.Contains(got, "Shared quote") {
		t.Fatalf("retracted quote text survived concurrent retraction: %q", got)
	}
	if meta := store.GetDraftMeta("room_shared"); meta.ReplyToID != "" {
		t.Fatalf("retracted reply_to_id survived concurrent retraction: %+v", meta)
	}
}
