package cache

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestScrubRetractedRoomDataAtomicAcrossReopen(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "cache.sqlite")

	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	baseTime := time.Date(2026, 12, 30, 1, 0, 0, 0, time.UTC)
	seq1 := int64(1)
	seq2 := int64(2)
	seq3 := int64(3)
	replyRef := "msg_secret"
	msgs := []api.Message{
		{
			ID:         "msg_keep_1",
			RoomID:     "room_1",
			RoomSeq:    &seq1,
			Author:     api.ActorRef{ID: "act_a", DisplayName: "Alice"},
			RawMessage: "Public baseline note",
			CreatedAt:  baseTime,
		},
		{
			ID:         "msg_secret",
			RoomID:     "room_1",
			RoomSeq:    &seq2,
			Author:     api.ActorRef{ID: "act_b", DisplayName: "Bob"},
			RawMessage: "TOP_SECRET_ALPHA_999",
			CreatedAt:  baseTime.Add(time.Minute),
		},
		{
			ID:               "msg_reply",
			RoomID:           "room_1",
			RoomSeq:          &seq3,
			Author:           api.ActorRef{ID: "act_a", DisplayName: "Alice"},
			RawMessage:       "Followup referencing secret",
			ReplyToMessageID: &replyRef,
			ContextMessages: []api.MessageContextPreview{
				{MessageID: "msg_secret", Author: api.ActorRef{ID: "act_b", DisplayName: "Bob"}, RawMessage: "TOP_SECRET_ALPHA_999"},
				{MessageID: "msg_keep_1", Author: api.ActorRef{ID: "act_a", DisplayName: "Alice"}, RawMessage: "Public baseline note"},
			},
			CreatedAt: baseTime.Add(2 * time.Minute),
		},
	}
	if err := st.UpsertMessages(ctx, msgs); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	rooms := []api.RoomListItem{
		{
			ID:       "room_1",
			TenantID: "ten_1",
			Name:     "Engineering",
			LatestMessage: &api.LatestMessageSummary{
				ID:         "msg_secret",
				RoomSeq:    2,
				RawMessage: "TOP_SECRET_ALPHA_999",
				Author:     api.ActorRef{ID: "act_b", DisplayName: "Bob"},
				CreatedAt:  baseTime.Add(time.Minute),
			},
		},
	}
	if err := st.UpsertRooms(ctx, rooms); err != nil {
		t.Fatalf("UpsertRooms: %v", err)
	}

	// Scrub atomically even when updatedRoom == nil (cache must self-heal room preview from surviving messages).
	if err := st.ScrubRetractedRoomData(ctx, "room_1", []string{"msg_secret"}, nil); err != nil {
		t.Fatalf("ScrubRetractedRoomData: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Reopen from disk to prove zero retracted plaintext survives in SQLite.
	reopened, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Reopen: %v", err)
	}
	defer reopened.Close()

	gotMsgs, err := reopened.ListMessages(ctx, "room_1", 50)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(gotMsgs) != 2 {
		t.Fatalf("expected 2 surviving messages after scrub, got %d", len(gotMsgs))
	}
	for _, m := range gotMsgs {
		if m.ID == "msg_secret" || strings.Contains(m.RawMessage, "TOP_SECRET_ALPHA_999") {
			t.Fatalf("retracted message survived in SQLite: %+v", m)
		}
		if m.ID == "msg_reply" {
			if m.ReplyToMessageID != nil {
				t.Fatalf("expected ReplyToMessageID cleared on surviving reply, got %q", *m.ReplyToMessageID)
			}
			if len(m.ContextMessages) != 1 || m.ContextMessages[0].MessageID != "msg_keep_1" {
				t.Fatalf("expected withdrawn context_message stripped, got %+v", m.ContextMessages)
			}
			if strings.Contains(m.ContextMessages[0].RawMessage, "TOP_SECRET_ALPHA_999") {
				t.Fatalf("retracted plaintext survived in context_messages: %+v", m.ContextMessages)
			}
		}
	}

	hits, err := reopened.Search(ctx, "TOP_SECRET_ALPHA_999", 10)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(hits) != 0 {
		t.Fatalf("expected 0 FTS hits for retracted plaintext, got %+v", hits)
	}

	gotRooms, err := reopened.ListRooms(ctx, "ten_1")
	if err != nil {
		t.Fatalf("ListRooms: %v", err)
	}
	if len(gotRooms) != 1 || gotRooms[0].LatestMessage == nil {
		t.Fatalf("expected room preview rolled back to newest surviving message, got %+v", gotRooms)
	}
	if gotRooms[0].LatestMessage.ID != "msg_reply" || strings.Contains(gotRooms[0].LatestMessage.RawMessage, "TOP_SECRET_ALPHA_999") {
		t.Fatalf("expected room latest_message rolled back to msg_reply, got %+v", gotRooms[0].LatestMessage)
	}

	// Scrubbing all remaining messages clears rooms.payload_json latest_message to nil.
	if err := reopened.ScrubRetractedRoomData(ctx, "room_1", []string{"msg_reply", "msg_keep_1"}, nil); err != nil {
		t.Fatalf("ScrubRetractedRoomData all: %v", err)
	}
	gotRoomsAfter, err := reopened.ListRooms(ctx, "ten_1")
	if err != nil {
		t.Fatalf("ListRooms after empty: %v", err)
	}
	if len(gotRoomsAfter) != 1 || gotRoomsAfter[0].LatestMessage != nil {
		t.Fatalf("expected latest_message nil when no surviving messages remain, got %+v", gotRoomsAfter)
	}
}

func TestRoomDraftMetaPersistenceAndGetOutboxItem(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "drafts.sqlite")

	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	type sampleDraft struct {
		Text      string `json:"text"`
		ReplyToID string `json:"reply_to_id"`
	}
	if err := st.SaveRoomDraftMeta(ctx, "room_d", sampleDraft{Text: "> Alice:\n> Secret", ReplyToID: "msg_s"}); err != nil {
		t.Fatalf("SaveRoomDraftMeta: %v", err)
	}
	if err := st.EnqueueOutbox(ctx, "idem_1", "message.create", "room_d", map[string]string{"raw_message": "hello"}); err != nil {
		t.Fatalf("EnqueueOutbox: %v", err)
	}
	items, err := st.ListOutbox(ctx)
	if err != nil || len(items) != 1 {
		t.Fatalf("ListOutbox: len=%d err=%v", len(items), err)
	}
	itemID := items[0].ID
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	reopened, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Reopen: %v", err)
	}
	defer reopened.Close()

	drafts, err := reopened.ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta: %v", err)
	}
	if !strings.Contains(drafts["room_d"], "msg_s") {
		t.Fatalf("expected persisted draft meta after reopen, got %+v", drafts)
	}
	if err := reopened.DeleteRoomDraftMeta(ctx, "room_d"); err != nil {
		t.Fatalf("DeleteRoomDraftMeta: %v", err)
	}
	draftsAfter, err := reopened.ListRoomDraftMeta(ctx)
	if err != nil || len(draftsAfter) != 0 {
		t.Fatalf("expected empty draft meta after delete, got %+v err=%v", draftsAfter, err)
	}

	gotItem, ok, err := reopened.GetOutboxItem(ctx, itemID)
	if err != nil || !ok || !strings.Contains(gotItem.PayloadJSON, "hello") {
		t.Fatalf("GetOutboxItem: ok=%v item=%+v err=%v", ok, gotItem, err)
	}
	if err := reopened.AckOutbox(ctx, itemID); err != nil {
		t.Fatalf("AckOutbox: %v", err)
	}
	_, ok, err = reopened.GetOutboxItem(ctx, itemID)
	if err != nil || ok {
		t.Fatalf("expected GetOutboxItem ok=false after ack, got ok=%v err=%v", ok, err)
	}
}

type failAckDB struct {
	DB
	failAck atomic.Bool
	ackErr  error
}

func (f *failAckDB) Execute(ctx context.Context, sql string, args ...any) error {
	if f.failAck.Load() && strings.Contains(sql, "DELETE FROM outbox_queue") {
		return f.ackErr
	}
	return f.DB.Execute(ctx, sql, args...)
}

func TestDrainOutboxFilteredWithAckFiresOnlyAfterAckSucceeds(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	injectedAckErr := errors.New("sqlite ack write failed")
	var wrapped *failAckDB
	baseOpener := NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		wrapped = &failAckDB{DB: db, ackErr: injectedAckErr}
		return wrapped, nil
	}

	st, err := OpenWith(ctx, filepath.Join(t.TempDir(), "ack.sqlite"), opener)
	if err != nil {
		t.Fatalf("OpenWith: %v", err)
	}
	defer st.Close()

	if err := st.EnqueueOutbox(ctx, "key_ack_1", "message.create", "room_1", map[string]string{"text": "one"}); err != nil {
		t.Fatalf("EnqueueOutbox: %v", err)
	}
	items, err := st.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("ListOutboxByKind: len=%d err=%v", len(items), err)
	}
	itemID := items[0].ID

	var acked []int64
	recordAck := func(item OutboxItem) { acked = append(acked, item.ID) }

	if _, err := st.DrainOutboxFilteredWithAck(ctx, "message.create", nil, func(context.Context, OutboxItem) error {
		return ErrSkipOutboxItem
	}, recordAck); err != nil {
		t.Fatalf("skip drain: %v", err)
	}
	if len(acked) != 0 {
		t.Fatalf("ErrSkipOutboxItem must not fire onAck, got %v", acked)
	}

	transientErr := errors.New("temporary 503")
	if _, err := st.DrainOutboxFilteredWithAck(ctx, "message.create", nil, func(context.Context, OutboxItem) error {
		return transientErr
	}, recordAck); !errors.Is(err, transientErr) {
		t.Fatalf("expected transientErr, got %v", err)
	}
	if len(acked) != 0 {
		t.Fatalf("retryable error before exhaustion must not fire onAck, got %v", acked)
	}

	for _, mode := range []string{"success", "permanent", "exhausted"} {
		if mode == "exhausted" {
			for i := 0; i < MaxOutboxAttempts-2; i++ {
				if err := st.MarkOutboxAttempt(ctx, itemID, "retry"); err != nil {
					t.Fatalf("MarkOutboxAttempt: %v", err)
				}
			}
		}
		cancelCtx, cancel := context.WithCancel(ctx)
		_, drainErr := st.DrainOutboxFilteredWithAck(cancelCtx, "message.create", nil, func(context.Context, OutboxItem) error {
			cancel()
			switch mode {
			case "permanent":
				return PermanentOutboxError(errors.New("permanent"))
			case "exhausted":
				return errors.New("final retry failure")
			default:
				return nil
			}
		}, recordAck)
		if !errors.Is(drainErr, context.Canceled) {
			t.Fatalf("mode=%s: expected context.Canceled before AckOutbox, got %v", mode, drainErr)
		}
		if len(acked) != 0 {
			t.Fatalf("mode=%s: canceled AckOutbox must not fire onAck, got %v", mode, acked)
		}
		if _, exists, gErr := st.GetOutboxItem(ctx, itemID); gErr != nil || !exists {
			t.Fatalf("mode=%s: expected SQLite row intact after canceled AckOutbox (exists=%v err=%v)", mode, exists, gErr)
		}
	}

	wrapped.failAck.Store(true)
	_, err = st.DrainOutboxFilteredWithAck(ctx, "message.create", nil, func(context.Context, OutboxItem) error {
		return nil
	}, recordAck)
	if !errors.Is(err, injectedAckErr) {
		t.Fatalf("expected injectedAckErr, got %v", err)
	}
	if len(acked) != 0 {
		t.Fatalf("failed AckOutbox must not fire onAck, got %v", acked)
	}
	if _, exists, gErr := st.GetOutboxItem(ctx, itemID); gErr != nil || !exists {
		t.Fatalf("expected SQLite row intact after failed AckOutbox (exists=%v err=%v)", exists, gErr)
	}

	wrapped.failAck.Store(false)
	sent, err := st.DrainOutboxFilteredWithAck(ctx, "message.create", nil, func(context.Context, OutboxItem) error {
		return nil
	}, recordAck)
	if err != nil || sent != 1 {
		t.Fatalf("expected clean ack drain: sent=%d err=%v", sent, err)
	}
	if len(acked) != 1 || acked[0] != itemID {
		t.Fatalf("expected onAck([%d]), got %v", itemID, acked)
	}
	if _, exists, gErr := st.GetOutboxItem(ctx, itemID); gErr != nil || exists {
		t.Fatalf("expected SQLite row deleted after ack (exists=%v err=%v)", exists, gErr)
	}
}
