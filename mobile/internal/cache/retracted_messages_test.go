package cache

import (
	"context"
	"errors"
	"fmt"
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

func TestDeleteMessagesEmptyOrWhitespaceRoomIDScrubsSiblingsAndLatestMessage(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name   string
		roomID string
		memory bool
	}{
		{name: "SQLiteEmptyRoomID", roomID: "", memory: false},
		{name: "SQLiteWhitespaceRoomID", roomID: "   \t ", memory: false},
		{name: "MemoryEmptyRoomID", roomID: "", memory: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			dbPath := ":memory:"
			if !tc.memory {
				dbPath = filepath.Join(t.TempDir(), "empty-room-scrub.sqlite")
			}

			st, err := Open(ctx, dbPath)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}

			baseTime := time.Date(2026, 12, 30, 2, 0, 0, 0, time.UTC)
			seq1 := int64(1)
			seq2 := int64(2)
			seq3 := int64(3)
			replyRef := "m_secret"
			msgs := []api.Message{
				{
					ID:         "m_base",
					RoomID:     "room_alpha",
					RoomSeq:    &seq1,
					Author:     api.ActorRef{ID: "act_a", DisplayName: "Alice"},
					RawMessage: "Baseline visible message",
					CreatedAt:  baseTime,
				},
				{
					ID:         "m_secret",
					RoomID:     "room_alpha",
					RoomSeq:    &seq2,
					Author:     api.ActorRef{ID: "act_b", DisplayName: "Bob"},
					RawMessage: "SUPER_SECRET_WITHDRAWN",
					CreatedAt:  baseTime.Add(time.Minute),
				},
				{
					ID:               "m_sibling",
					RoomID:           "room_alpha",
					RoomSeq:          &seq3,
					Author:           api.ActorRef{ID: "act_a", DisplayName: "Alice"},
					RawMessage:       "Reply quoting retracted text",
					ReplyToMessageID: &replyRef,
					ContextMessages: []api.MessageContextPreview{
						{MessageID: "m_secret", Author: api.ActorRef{ID: "act_b", DisplayName: "Bob"}, RawMessage: "SUPER_SECRET_WITHDRAWN"},
						{MessageID: "m_base", Author: api.ActorRef{ID: "act_a", DisplayName: "Alice"}, RawMessage: "Baseline visible message"},
					},
					CreatedAt: baseTime.Add(2 * time.Minute),
				},
			}
			if err := st.UpsertMessages(ctx, msgs); err != nil {
				t.Fatalf("UpsertMessages: %v", err)
			}
			if err := st.UpsertRooms(ctx, []api.RoomListItem{
				{
					ID:       "room_alpha",
					TenantID: "ten_1",
					Name:     "Alpha",
					LatestMessage: &api.LatestMessageSummary{
						ID:         "m_secret",
						RoomSeq:    2,
						RawMessage: "SUPER_SECRET_WITHDRAWN",
						Author:     api.ActorRef{ID: "act_b", DisplayName: "Bob"},
						CreatedAt:  baseTime.Add(time.Minute),
					},
				},
			}); err != nil {
				t.Fatalf("UpsertRooms: %v", err)
			}

			if err := st.DeleteMessages(ctx, tc.roomID, []string{"m_secret"}); err != nil {
				t.Fatalf("DeleteMessages(%q): %v", tc.roomID, err)
			}

			verifyStore := st
			if !tc.memory {
				if err := st.Close(); err != nil {
					t.Fatalf("Close: %v", err)
				}
				reopened, err := Open(ctx, dbPath)
				if err != nil {
					t.Fatalf("Reopen: %v", err)
				}
				defer reopened.Close()
				verifyStore = reopened
			} else {
				defer st.Close()
			}

			gotMsgs, err := verifyStore.ListMessages(ctx, "room_alpha", 50)
			if err != nil {
				t.Fatalf("ListMessages: %v", err)
			}
			if len(gotMsgs) != 2 {
				t.Fatalf("expected 2 surviving messages, got %d (%+v)", len(gotMsgs), gotMsgs)
			}
			for _, m := range gotMsgs {
				if m.ID == "m_secret" || strings.Contains(m.RawMessage, "SUPER_SECRET_WITHDRAWN") {
					t.Fatalf("retracted message survived: %+v", m)
				}
				if m.ID == "m_sibling" {
					if m.ReplyToMessageID != nil && *m.ReplyToMessageID != "" {
						t.Fatalf("expected reply_to_message_id cleared, got %q", *m.ReplyToMessageID)
					}
					if len(m.ContextMessages) != 1 || m.ContextMessages[0].MessageID != "m_base" {
						t.Fatalf("expected retracted context preview stripped, got %+v", m.ContextMessages)
					}
					for _, preview := range m.ContextMessages {
						if strings.Contains(preview.RawMessage, "SUPER_SECRET_WITHDRAWN") {
							t.Fatalf("retracted plaintext survived in context_messages: %+v", preview)
						}
					}
				}
			}

			gotRooms, err := verifyStore.ListRooms(ctx, "ten_1")
			if err != nil {
				t.Fatalf("ListRooms: %v", err)
			}
			if len(gotRooms) != 1 || gotRooms[0].LatestMessage == nil {
				t.Fatalf("expected room LatestMessage rolled back to surviving message, got %+v", gotRooms)
			}
			if gotRooms[0].LatestMessage.ID != "m_sibling" || strings.Contains(gotRooms[0].LatestMessage.RawMessage, "SUPER_SECRET_WITHDRAWN") {
				t.Fatalf("room LatestMessage leaked retracted secret: %+v", gotRooms[0].LatestMessage)
			}

			hits, err := verifyStore.Search(ctx, "SUPER_SECRET_WITHDRAWN", 10)
			if err != nil {
				t.Fatalf("Search: %v", err)
			}
			if len(hits) != 0 {
				t.Fatalf("expected 0 FTS hits for retracted plaintext, got %+v", hits)
			}
		})
	}
}

func TestDeleteMessagesEmptyRoomIDMultiRoomAndChunkedAtomic(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "multi-room.sqlite")

	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	baseTime := time.Date(2026, 12, 30, 3, 0, 0, 0, time.UTC)
	seq1 := int64(1)
	seq2 := int64(2)
	refA := "m_a_secret"
	refB := "m_b_secret"
	refC := "m_c_keep"

	if err := st.UpsertMessages(ctx, []api.Message{
		{ID: "m_a_secret", RoomID: "room_a", RoomSeq: &seq1, Author: api.ActorRef{ID: "u1", DisplayName: "Ann"}, RawMessage: "SECRET_ROOM_A", CreatedAt: baseTime},
		{
			ID:               "m_a_reply",
			RoomID:           "room_a",
			RoomSeq:          &seq2,
			Author:           api.ActorRef{ID: "u2", DisplayName: "Ben"},
			RawMessage:       "Room A survivor",
			ReplyToMessageID: &refA,
			ContextMessages:  []api.MessageContextPreview{{MessageID: "m_a_secret", RawMessage: "SECRET_ROOM_A"}},
			CreatedAt:        baseTime.Add(time.Minute),
		},
		{ID: "m_b_secret", RoomID: "room_b", RoomSeq: &seq1, Author: api.ActorRef{ID: "u1", DisplayName: "Ann"}, RawMessage: "SECRET_ROOM_B", CreatedAt: baseTime},
		{
			ID:               "m_b_reply",
			RoomID:           "room_b",
			RoomSeq:          &seq2,
			Author:           api.ActorRef{ID: "u2", DisplayName: "Ben"},
			RawMessage:       "Room B survivor",
			ReplyToMessageID: &refB,
			ContextMessages:  []api.MessageContextPreview{{MessageID: "m_b_secret", RawMessage: "SECRET_ROOM_B"}},
			CreatedAt:        baseTime.Add(time.Minute),
		},
		{ID: "m_c_keep", RoomID: "room_c", RoomSeq: &seq1, Author: api.ActorRef{ID: "u3", DisplayName: "Cara"}, RawMessage: "UNTOUCHED_ROOM_C", CreatedAt: baseTime},
		{
			ID:               "m_c_reply",
			RoomID:           "room_c",
			RoomSeq:          &seq2,
			Author:           api.ActorRef{ID: "u3", DisplayName: "Cara"},
			RawMessage:       "Room C reply",
			ReplyToMessageID: &refC,
			ContextMessages:  []api.MessageContextPreview{{MessageID: "m_c_keep", RawMessage: "UNTOUCHED_ROOM_C"}},
			CreatedAt:        baseTime.Add(time.Minute),
		},
	}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	if err := st.UpsertRooms(ctx, []api.RoomListItem{
		{ID: "room_a", TenantID: "ten_1", Name: "Room A", LatestMessage: &api.LatestMessageSummary{ID: "m_a_secret", RoomSeq: 1, RawMessage: "SECRET_ROOM_A"}},
		{ID: "room_b", TenantID: "ten_1", Name: "Room B", LatestMessage: &api.LatestMessageSummary{ID: "m_b_secret", RoomSeq: 1, RawMessage: "SECRET_ROOM_B"}},
		{ID: "room_c", TenantID: "ten_1", Name: "Room C", LatestMessage: &api.LatestMessageSummary{ID: "m_c_keep", RoomSeq: 1, RawMessage: "UNTOUCHED_ROOM_C"}},
	}); err != nil {
		t.Fatalf("UpsertRooms: %v", err)
	}

	// Include >500 IDs to exercise chunked SQLite IN(...) parameter binding.
	deleteIDs := make([]string, 0, retractedIDQueryChunkSize+20)
	deleteIDs = append(deleteIDs, "m_a_secret")
	for i := 0; i < retractedIDQueryChunkSize+18; i++ {
		deleteIDs = append(deleteIDs, fmt.Sprintf("m_pad_%04d", i))
	}
	deleteIDs = append(deleteIDs, "m_b_secret")

	if err := st.DeleteMessages(ctx, "", deleteIDs); err != nil {
		t.Fatalf("DeleteMessages multi-room: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	reopened, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Reopen: %v", err)
	}
	defer reopened.Close()

	for _, check := range []struct {
		roomID     string
		survivorID string
		secret     string
	}{
		{roomID: "room_a", survivorID: "m_a_reply", secret: "SECRET_ROOM_A"},
		{roomID: "room_b", survivorID: "m_b_reply", secret: "SECRET_ROOM_B"},
	} {
		msgs, err := reopened.ListMessages(ctx, check.roomID, 50)
		if err != nil || len(msgs) != 1 || msgs[0].ID != check.survivorID {
			t.Fatalf("%s: expected only %s, got %+v err=%v", check.roomID, check.survivorID, msgs, err)
		}
		if msgs[0].ReplyToMessageID != nil || len(msgs[0].ContextMessages) != 0 {
			t.Fatalf("%s: sibling quote not scrubbed: %+v", check.roomID, msgs[0])
		}
		hits, err := reopened.Search(ctx, check.secret, 10)
		if err != nil || len(hits) != 0 {
			t.Fatalf("%s: expected 0 FTS hits for %s, got %+v err=%v", check.roomID, check.secret, hits, err)
		}
	}

	roomsByID := map[string]api.RoomListItem{}
	rooms, err := reopened.ListRooms(ctx, "ten_1")
	if err != nil {
		t.Fatalf("ListRooms: %v", err)
	}
	for _, rm := range rooms {
		roomsByID[rm.ID] = rm
	}
	if roomsByID["room_a"].LatestMessage == nil || roomsByID["room_a"].LatestMessage.ID != "m_a_reply" {
		t.Fatalf("room_a LatestMessage not rolled back: %+v", roomsByID["room_a"].LatestMessage)
	}
	if roomsByID["room_b"].LatestMessage == nil || roomsByID["room_b"].LatestMessage.ID != "m_b_reply" {
		t.Fatalf("room_b LatestMessage not rolled back: %+v", roomsByID["room_b"].LatestMessage)
	}
	if roomsByID["room_c"].LatestMessage == nil || roomsByID["room_c"].LatestMessage.ID != "m_c_keep" {
		t.Fatalf("unrelated room_c mutated: %+v", roomsByID["room_c"].LatestMessage)
	}
	msgsC, err := reopened.ListMessages(ctx, "room_c", 50)
	if err != nil || len(msgsC) != 2 || msgsC[1].ReplyToMessageID == nil || *msgsC[1].ReplyToMessageID != "m_c_keep" {
		t.Fatalf("unrelated room_c messages mutated: %+v err=%v", msgsC, err)
	}
}

func TestDeleteMessagesEmptyRoomIDOrphanReferenceDefense(t *testing.T) {
	t.Parallel()

	for _, memory := range []bool{false, true} {
		name := "SQLite"
		if memory {
			name = "Memory"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			dbPath := ":memory:"
			if !memory {
				dbPath = filepath.Join(t.TempDir(), "orphan-ref.sqlite")
			}

			st, err := Open(ctx, dbPath)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}

			baseTime := time.Date(2026, 12, 30, 4, 0, 0, 0, time.UTC)
			seq1 := int64(1)
			ghostRef := "m_ghost"

			// m_ghost, m_ghost_room_only, and m_ghost_ctx_only are absent from messages
			// to test orphan-reference scrubbing across rooms and sibling quotes.
			if err := st.UpsertMessages(ctx, []api.Message{
				{
					ID:               "m_orphan_sibling",
					RoomID:           "room_orphan",
					RoomSeq:          &seq1,
					Author:           api.ActorRef{ID: "u1", DisplayName: "Alice"},
					RawMessage:       "Follow-up referencing ghost",
					ReplyToMessageID: &ghostRef,
					ContextMessages: []api.MessageContextPreview{
						{MessageID: "m_ghost", Author: api.ActorRef{ID: "u2", DisplayName: "Bob"}, RawMessage: "GHOST_SECRET_PLAINTEXT"},
					},
					CreatedAt: baseTime,
				},
				{
					ID:         "m_ctx_only_sibling",
					RoomID:     "room_ctx_only",
					RoomSeq:    &seq1,
					Author:     api.ActorRef{ID: "u1", DisplayName: "Alice"},
					RawMessage: "Context quote without reply_to",
					ContextMessages: []api.MessageContextPreview{
						{MessageID: "m_ghost_ctx_only", Author: api.ActorRef{ID: "u2", DisplayName: "Bob"}, RawMessage: "GHOST_CTX_ONLY_SECRET"},
					},
					CreatedAt: baseTime,
				},
			}); err != nil {
				t.Fatalf("UpsertMessages: %v", err)
			}
			if err := st.UpsertRooms(ctx, []api.RoomListItem{
				{
					ID:       "room_orphan",
					TenantID: "ten_1",
					Name:     "Orphan Room",
					LatestMessage: &api.LatestMessageSummary{
						ID:         "m_ghost",
						RoomSeq:    0,
						RawMessage: "GHOST_SECRET_PLAINTEXT",
					},
				},
				{
					ID:       "room_latest_only",
					TenantID: "ten_1",
					Name:     "Latest Only Room",
					LatestMessage: &api.LatestMessageSummary{
						ID:         "m_ghost_room_only",
						RoomSeq:    5,
						RawMessage: "GHOST_LATEST_ONLY_SECRET",
					},
				},
			}); err != nil {
				t.Fatalf("UpsertRooms: %v", err)
			}

			if err := st.DeleteMessages(ctx, "", []string{"m_ghost", "m_ghost_room_only", "m_ghost_ctx_only"}); err != nil {
				t.Fatalf("DeleteMessages orphan: %v", err)
			}

			verifyStore := st
			if !memory {
				if err := st.Close(); err != nil {
					t.Fatalf("Close: %v", err)
				}
				reopened, err := Open(ctx, dbPath)
				if err != nil {
					t.Fatalf("Reopen: %v", err)
				}
				defer reopened.Close()
				verifyStore = reopened
			} else {
				defer st.Close()
			}

			orphanMsgs, err := verifyStore.ListMessages(ctx, "room_orphan", 50)
			if err != nil || len(orphanMsgs) != 1 {
				t.Fatalf("room_orphan messages: %+v err=%v", orphanMsgs, err)
			}
			if orphanMsgs[0].ReplyToMessageID != nil || len(orphanMsgs[0].ContextMessages) != 0 {
				t.Fatalf("room_orphan sibling was not scrubbed: %+v", orphanMsgs[0])
			}

			ctxOnlyMsgs, err := verifyStore.ListMessages(ctx, "room_ctx_only", 50)
			if err != nil || len(ctxOnlyMsgs) != 1 {
				t.Fatalf("room_ctx_only messages: %+v err=%v", ctxOnlyMsgs, err)
			}
			if len(ctxOnlyMsgs[0].ContextMessages) != 0 {
				t.Fatalf("room_ctx_only context_messages not scrubbed: %+v", ctxOnlyMsgs[0])
			}

			roomsByID := map[string]api.RoomListItem{}
			rooms, err := verifyStore.ListRooms(ctx, "ten_1")
			if err != nil {
				t.Fatalf("ListRooms: %v", err)
			}
			for _, rm := range rooms {
				roomsByID[rm.ID] = rm
			}
			if roomsByID["room_orphan"].LatestMessage == nil || roomsByID["room_orphan"].LatestMessage.ID != "m_orphan_sibling" ||
				strings.Contains(roomsByID["room_orphan"].LatestMessage.RawMessage, "GHOST_SECRET_PLAINTEXT") {
				t.Fatalf("room_orphan LatestMessage not scrubbed: %+v", roomsByID["room_orphan"].LatestMessage)
			}
			if roomsByID["room_latest_only"].LatestMessage != nil {
				t.Fatalf("room_latest_only LatestMessage expected nil, got %+v", roomsByID["room_latest_only"].LatestMessage)
			}
		})
	}
}

func TestDeleteMessagesEmptyRoomIDRollsBackAtomicallyOnError(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "rollback.sqlite")

	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	baseTime := time.Date(2026, 12, 30, 5, 0, 0, 0, time.UTC)
	seq1 := int64(1)
	seq2 := int64(2)
	refA := "m_a"
	refB := "m_b"
	if err := st.UpsertMessages(ctx, []api.Message{
		{ID: "m_a", RoomID: "room_a", RoomSeq: &seq1, Author: api.ActorRef{ID: "u1", DisplayName: "A"}, RawMessage: "ROLLBACK_SECRET_A", CreatedAt: baseTime},
		{ID: "m_a_sib", RoomID: "room_a", RoomSeq: &seq2, Author: api.ActorRef{ID: "u2", DisplayName: "B"}, RawMessage: "Sib A", ReplyToMessageID: &refA, ContextMessages: []api.MessageContextPreview{{MessageID: "m_a", RawMessage: "ROLLBACK_SECRET_A"}}, CreatedAt: baseTime.Add(time.Minute)},
		{ID: "m_b", RoomID: "room_b", RoomSeq: &seq1, Author: api.ActorRef{ID: "u1", DisplayName: "A"}, RawMessage: "ROLLBACK_SECRET_B", CreatedAt: baseTime},
		{ID: "m_b_sib", RoomID: "room_b", RoomSeq: &seq2, Author: api.ActorRef{ID: "u2", DisplayName: "B"}, RawMessage: "Sib B", ReplyToMessageID: &refB, ContextMessages: []api.MessageContextPreview{{MessageID: "m_b", RawMessage: "ROLLBACK_SECRET_B"}}, CreatedAt: baseTime.Add(time.Minute)},
	}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	if err := st.UpsertRooms(ctx, []api.RoomListItem{
		{ID: "room_a", TenantID: "ten_1", Name: "Room A", LatestMessage: &api.LatestMessageSummary{ID: "m_a", RoomSeq: 1, RawMessage: "ROLLBACK_SECRET_A"}},
		{ID: "room_b", TenantID: "ten_1", Name: "Room B", LatestMessage: &api.LatestMessageSummary{ID: "m_b", RoomSeq: 1, RawMessage: "ROLLBACK_SECRET_B"}},
	}); err != nil {
		t.Fatalf("UpsertRooms: %v", err)
	}

	// Inject a mid-transaction failure while scrubbing the second room (sorted order: room_a then room_b).
	if err := st.db.Execute(ctx, `CREATE TRIGGER fail_room_b_scrub BEFORE UPDATE ON rooms WHEN NEW.room_id = 'room_b' BEGIN SELECT RAISE(ABORT, 'injected_room_b_failure'); END`); err != nil {
		t.Fatalf("CREATE TRIGGER: %v", err)
	}

	err = st.DeleteMessages(ctx, "", []string{"m_a", "m_b"})
	if err == nil || !strings.Contains(err.Error(), "injected_room_b_failure") {
		t.Fatalf("expected injected trigger failure, got %v", err)
	}

	// Verify room_a was completely rolled back along with room_b and both message rows.
	msgsA, err := st.ListMessages(ctx, "room_a", 50)
	if err != nil || len(msgsA) != 2 {
		t.Fatalf("expected room_a messages intact after rollback, got %+v err=%v", msgsA, err)
	}
	if msgsA[1].ReplyToMessageID == nil || *msgsA[1].ReplyToMessageID != "m_a" || len(msgsA[1].ContextMessages) != 1 {
		t.Fatalf("room_a sibling was partially mutated before rollback: %+v", msgsA[1])
	}
	rooms, err := st.ListRooms(ctx, "ten_1")
	if err != nil || len(rooms) != 2 {
		t.Fatalf("ListRooms: %+v err=%v", rooms, err)
	}
	for _, rm := range rooms {
		if rm.ID == "room_a" && (rm.LatestMessage == nil || rm.LatestMessage.ID != "m_a") {
			t.Fatalf("room_a LatestMessage was partially mutated before rollback: %+v", rm.LatestMessage)
		}
		if rm.ID == "room_b" && (rm.LatestMessage == nil || rm.LatestMessage.ID != "m_b") {
			t.Fatalf("room_b LatestMessage was partially mutated before rollback: %+v", rm.LatestMessage)
		}
	}
}

func TestMemoryDBRunTxRollsBackAtomicallyOnPanic(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	st, err := Open(ctx, ":memory:")
	if err != nil {
		t.Fatalf("Open(:memory:): %v", err)
	}
	defer st.Close()
	st.SetEmbedder("test-embed", func(string) []float32 { return []float32{0.5, 0.5, 0.5, 0.5} })

	baseTime := time.Date(2026, 12, 30, 6, 0, 0, 0, time.UTC)
	seq1 := int64(1)
	if err := st.UpsertMessages(ctx, []api.Message{
		{
			ID:         "m_keep",
			RoomID:     "room_panic",
			RoomSeq:    &seq1,
			Author:     api.ActorRef{ID: "u1", DisplayName: "Alice"},
			RawMessage: "PANIC_ROLLBACK_BASELINE",
			CreatedAt:  baseTime,
		},
	}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	if err := st.UpsertRooms(ctx, []api.RoomListItem{
		{
			ID:       "room_panic",
			TenantID: "ten_1",
			Name:     "Original Room Name",
			LatestMessage: &api.LatestMessageSummary{
				ID:         "m_keep",
				RoomSeq:    1,
				RawMessage: "PANIC_ROLLBACK_BASELINE",
			},
			UpdatedAt: baseTime,
		},
	}); err != nil {
		t.Fatalf("UpsertRooms: %v", err)
	}
	if err := st.SaveRoomDraftMeta(ctx, "room_panic", map[string]string{"text": "unsent draft"}); err != nil {
		t.Fatalf("SaveRoomDraftMeta: %v", err)
	}

	statsBefore, err := st.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats before: %v", err)
	}

	memDB, ok := st.db.(*memoryDB)
	if !ok {
		t.Fatalf("expected *memoryDB for :memory:, got %T", st.db)
	}

	var recovered any
	func() {
		defer func() {
			recovered = recover()
		}()
		_ = memDB.runTx(ctx, func(tx txSession) error {
			if err := tx.Execute(ctx, `DELETE FROM messages WHERE message_id = ?`, "m_keep"); err != nil {
				return err
			}
			if err := tx.Execute(ctx, `DELETE FROM search_fts WHERE entity_type='message' AND entity_id=?`, "m_keep"); err != nil {
				return err
			}
			if err := tx.Execute(ctx, `DELETE FROM entity_embeddings WHERE entity_type='message' AND entity_id = ?`, "m_keep"); err != nil {
				return err
			}
			if err := tx.Execute(ctx, `DELETE FROM room_draft_meta WHERE room_id = ?`, "room_panic"); err != nil {
				return err
			}
			if err := tx.Execute(
				ctx,
				`INSERT INTO rooms(room_id, tenant_id, name, kind, latest_room_seq, read_through_room_seq, unread_count, payload_json, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(room_id) DO UPDATE SET name=excluded.name, payload_json=excluded.payload_json`,
				"room_panic", "ten_1", "Corrupted Name", "group", int64(1), int64(0), int64(0), `{"id":"room_panic","tenant_id":"ten_1","name":"Corrupted Name"}`, baseTime.UTC().Format(time.RFC3339Nano),
			); err != nil {
				return err
			}
			// Confirm the mutation took effect inside the transaction prior to panicking.
			rows, err := tx.Query(ctx, `SELECT payload_json FROM messages WHERE room_id = ?`, "room_panic")
			if err != nil {
				return err
			}
			if len(rows.Values) != 0 {
				t.Fatalf("expected in-tx message deletion before panic, got %d rows", len(rows.Values))
			}
			panic("boom")
		})
	}()

	if recovered != "boom" {
		t.Fatalf("expected panic %q to propagate, got %v", "boom", recovered)
	}

	// Verify mutex was unlocked and every mutated table rolled back cleanly.
	msgsAfter, err := st.ListMessages(ctx, "room_panic", 50)
	if err != nil || len(msgsAfter) != 1 || msgsAfter[0].ID != "m_keep" || msgsAfter[0].RawMessage != "PANIC_ROLLBACK_BASELINE" {
		t.Fatalf("messages not rolled back after panic: %+v err=%v", msgsAfter, err)
	}
	roomsAfter, err := st.ListRooms(ctx, "ten_1")
	if err != nil || len(roomsAfter) != 1 || roomsAfter[0].Name != "Original Room Name" ||
		roomsAfter[0].LatestMessage == nil || roomsAfter[0].LatestMessage.ID != "m_keep" {
		t.Fatalf("rooms not rolled back after panic: %+v err=%v", roomsAfter, err)
	}
	hitsAfter, err := st.Search(ctx, "PANIC_ROLLBACK_BASELINE", 10)
	if err != nil || len(hitsAfter) != 1 || hitsAfter[0].EntityID != "m_keep" {
		t.Fatalf("search_fts not rolled back after panic: %+v err=%v", hitsAfter, err)
	}
	draftsAfter, err := st.ListRoomDraftMeta(ctx)
	if err != nil || !strings.Contains(draftsAfter["room_panic"], "unsent draft") {
		t.Fatalf("room_draft_meta not rolled back after panic: %+v err=%v", draftsAfter, err)
	}
	statsAfter, err := st.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats after: %v", err)
	}
	if statsAfter != statsBefore {
		t.Fatalf("CacheStats diverged after panic rollback: got %+v, want %+v", statsAfter, statsBefore)
	}
}

func TestRetractedMessagesTableSQLiteAndMemoryParity(t *testing.T) {
	t.Parallel()

	drivers := []struct {
		name   string
		openFn func(t *testing.T, ctx context.Context) (*Store, func())
	}{
		{
			name: "sqlite",
			openFn: func(t *testing.T, ctx context.Context) (*Store, func()) {
				dbPath := filepath.Join(t.TempDir(), "retracted_tombstones.sqlite")
				st, err := OpenWith(ctx, dbPath, NewFastTestOpener())
				if err != nil {
					t.Fatalf("OpenWith sqlite: %v", err)
				}
				return st, func() { _ = st.Close() }
			},
		},
		{
			name: "memory",
			openFn: func(t *testing.T, ctx context.Context) (*Store, func()) {
				st, err := Open(ctx, ":memory:")
				if err != nil {
					t.Fatalf("Open memory: %v", err)
				}
				return st, func() { _ = st.Close() }
			},
		},
	}

	for _, drv := range drivers {
		t.Run(drv.name, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			st, cleanup := drv.openFn(t, ctx)
			defer cleanup()

			// Fresh store with no retracted_messages table yet must list empty without error.
			empty, err := st.ListRetractedMessageIDs(ctx)
			if err != nil || len(empty) != 0 {
				t.Fatalf("ListRetractedMessageIDs on fresh DB = (%+v, %v), want empty nil err", empty, err)
			}
			// Deleting when table does not exist yet must be a clean no-op.
			if err := st.DeleteRetractedMessages(ctx, "room_a", []string{"msg_missing"}); err != nil {
				t.Fatalf("DeleteRetractedMessages on fresh DB: %v", err)
			}

			// Record 513 IDs (> 500 chunk size) plus duplicates and verify idempotent INSERT OR IGNORE.
			const batchSize = 513
			batch := make([]string, 0, batchSize+2)
			for i := range batchSize {
				batch = append(batch, fmt.Sprintf("msg_%04d", i+1))
			}
			batch = append(batch, "msg_0001", "  ")
			if err := st.RecordRetractedMessages(ctx, "room_a", batch); err != nil {
				t.Fatalf("RecordRetractedMessages first: %v", err)
			}
			if err := st.RecordRetractedMessages(ctx, "room_a", []string{"msg_0001", "msg_0513"}); err != nil {
				t.Fatalf("RecordRetractedMessages idempotent repeat: %v", err)
			}
			if err := st.RecordRetractedMessages(ctx, "room_b", []string{"msg_b1"}); err != nil {
				t.Fatalf("RecordRetractedMessages room_b: %v", err)
			}

			listed, err := st.ListRetractedMessageIDs(ctx)
			if err != nil {
				t.Fatalf("ListRetractedMessageIDs: %v", err)
			}
			if len(listed["room_a"]) != batchSize {
				t.Fatalf("room_a retracted count = %d, want %d", len(listed["room_a"]), batchSize)
			}
			if listed["room_a"][0] != "msg_0001" || listed["room_a"][batchSize-1] != "msg_0513" {
				t.Fatalf("unexpected room_a boundary IDs: first=%q last=%q", listed["room_a"][0], listed["room_a"][batchSize-1])
			}
			if len(listed["room_b"]) != 1 || listed["room_b"][0] != "msg_b1" {
				t.Fatalf("unexpected room_b IDs: %+v", listed["room_b"])
			}

			// Chunked DELETE of all 513 IDs in room_a must leave room_b untouched.
			if err := st.DeleteRetractedMessages(ctx, "room_a", listed["room_a"]); err != nil {
				t.Fatalf("DeleteRetractedMessages 513 IDs: %v", err)
			}
			afterDelA, err := st.ListRetractedMessageIDs(ctx)
			if err != nil {
				t.Fatalf("ListRetractedMessageIDs after delete room_a: %v", err)
			}
			if len(afterDelA["room_a"]) != 0 {
				t.Fatalf("expected 0 room_a tombstones after delete, got %d", len(afterDelA["room_a"]))
			}
			if len(afterDelA["room_b"]) != 1 || afterDelA["room_b"][0] != "msg_b1" {
				t.Fatalf("room_b tombstones unexpectedly changed: %+v", afterDelA["room_b"])
			}

			if err := st.DeleteRetractedMessages(ctx, "room_b", []string{"msg_b1"}); err != nil {
				t.Fatalf("DeleteRetractedMessages room_b: %v", err)
			}
			finalList, err := st.ListRetractedMessageIDs(ctx)
			if err != nil || len(finalList) != 0 {
				t.Fatalf("expected empty tombstones after full cleanup, got (%+v, %v)", finalList, err)
			}
		})
	}
}
