package collaboration

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestHistoryCardPresentationDoesNotPublishActionSecrets(t *testing.T) {
	t.Parallel()
	raw := json.RawMessage(`{"intent":"connection_requested","title":"Connect","description":"Public description","status":"pending","authorization_url":"https://provider.example?secret=private","provider_state":"private","run_input":"private","task_input":"private"}`)
	card := historyCardPresentation(raw)
	encoded, err := json.Marshal(card)
	if err != nil {
		t.Fatal(err)
	}
	if card.Title != "Connect" || card.Description != "Public description" || strings.Contains(string(encoded), "private") {
		t.Fatalf("unsafe presentation: %s", encoded)
	}
	if safeHistoryImage("image/svg+xml") || safeHistoryImage("text/html") || !safeHistoryImage("image/png") {
		t.Fatal("active content must not be published as an image")
	}
}

type fakeHistoryArtifacts struct {
	artifactstore.ObjectStore
	objects map[string][]byte
}

func (a *fakeHistoryArtifacts) Open(_ context.Context, key string) (io.ReadCloser, error) {
	data, ok := a.objects[key]
	if !ok {
		return nil, errors.New("missing artifact: " + key)
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}

type recordedHistoryAsset struct {
	ID        string
	MediaType string
	Content   []byte
}

type recordedHistoryMsg struct {
	Position     int64
	MessageID    string
	Presentation string
}

type historyBatchFakeDB struct {
	mu                  sync.Mutex
	queryCounts         map[string]int
	docVersionArgLens   []int
	pages               [][][]any
	pageCursor          int
	attachmentsByMsg    map[string][]store.ListMessageAttachmentsRow
	docVersionsByTenant map[string]map[string]string // tenantID -> versionID -> objectKey
	cardsByTenant       map[string]map[string]store.MessageCard
	decisionsByTenant   map[string]map[string]store.ListDecisionsByTenantMessagesRow
	actorsByTenant      map[string]map[string]store.Actor
	avatars             map[string]string // tenantID+"|"+actorID -> avatar
	insertedAssets      []recordedHistoryAsset
	insertedMessages    []recordedHistoryMsg
}

func (db *historyBatchFakeDB) record(sql string) string {
	name := "unknown"
	if after, ok := strings.CutPrefix(sql, "-- name: "); ok {
		name, _, _ = strings.Cut(after, " ")
	}
	db.mu.Lock()
	defer db.mu.Unlock()
	if db.queryCounts == nil {
		db.queryCounts = make(map[string]int)
	}
	db.queryCounts[name]++
	return name
}

func (db *historyBatchFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	name := db.record(sql)
	db.mu.Lock()
	defer db.mu.Unlock()
	switch name {
	case "CreateRoomHistoryShareAssets":
		ids := args[1].([]string)
		mediaTypes := args[2].([]string)
		contents := args[3].([][]byte)
		for i := range ids {
			db.insertedAssets = append(db.insertedAssets, recordedHistoryAsset{
				ID:        ids[i],
				MediaType: mediaTypes[i],
				Content:   append([]byte(nil), contents[i]...),
			})
		}
		return pgconn.NewCommandTag(fmt.Sprintf("INSERT 0 %d", len(ids))), nil

	case "CreateRoomHistoryShareMessages":
		positions := args[1].([]int64)
		msgIDs := args[2].([]string)
		presentations := args[3].([]string)
		for i := range positions {
			db.insertedMessages = append(db.insertedMessages, recordedHistoryMsg{
				Position:     positions[i],
				MessageID:    msgIDs[i],
				Presentation: presentations[i],
			})
		}
		return pgconn.NewCommandTag(fmt.Sprintf("INSERT 0 %d", len(positions))), nil

	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec %q", name)
	}
}

func (db *historyBatchFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	name := db.record(sql)
	switch name {
	case "GetHumanActorAvatarImage":
		tenantID, actorID := args[0].(string), args[1].(string)
		if avatar, ok := db.avatars[tenantID+"|"+actorID]; ok {
			return fakeRow{values: []any{avatar}}
		}
		return fakeRow{err: pgx.ErrNoRows}
	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow %q", name)}
	}
}

func (db *historyBatchFakeDB) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	name := db.record(sql)
	switch name {
	case "ListMessagesForRoomAccount":
		db.mu.Lock()
		idx := db.pageCursor
		db.pageCursor++
		db.mu.Unlock()
		if idx >= len(db.pages) {
			return &fakeRows{}, nil
		}
		return &fakeRows{values: db.pages[idx]}, nil

	case "ListMessageAttachments":
		ids := args[0].([]string)
		rows := make([][]any, 0)
		for _, id := range ids {
			for _, f := range db.attachmentsByMsg[id] {
				rows = append(rows, []any{
					f.ID, f.MessageID, f.TenantID, f.DocumentID, f.DocumentVersionID,
					f.SourceRoomID, f.Filename, f.MediaType, f.SizeBytes, f.Sha256, f.Available,
				})
			}
		}
		return &fakeRows{values: rows}, nil

	case "ListDocumentVersionContentObjectIDsByTenant":
		tenantID, ids := args[0].(string), args[1].([]string)
		db.mu.Lock()
		db.docVersionArgLens = append(db.docVersionArgLens, len(ids))
		db.mu.Unlock()
		versions := db.docVersionsByTenant[tenantID]
		rows := make([][]any, 0, len(ids))
		for _, id := range ids {
			if objKey, ok := versions[id]; ok {
				rows = append(rows, []any{id, objKey})
			}
		}
		return &fakeRows{values: rows}, nil

	case "ListMessageCardsByTenant":
		tenantID, ids := args[0].(string), args[1].([]string)
		cards := db.cardsByTenant[tenantID]
		rows := make([][]any, 0)
		for _, id := range ids {
			if c, ok := cards[id]; ok {
				rows = append(rows, []any{
					c.MessageID, c.TenantID, c.RoomID, c.WorkItemID,
					c.DecisionOwnerActorID, c.CardType, c.Intent, c.Version, c.CreatedAt, c.UpdatedAt,
				})
			}
		}
		return &fakeRows{values: rows}, nil

	case "ListDecisionsByTenantMessages":
		tenantID, ids := args[0].(string), args[1].([]string)
		decisions := db.decisionsByTenant[tenantID]
		rows := make([][]any, 0)
		for _, id := range ids {
			if d, ok := decisions[id]; ok {
				rows = append(rows, []any{
					d.ID, d.TenantID, d.RoomID, d.MessageID, d.Kind,
					d.RequestedByActorID, d.DeciderActorID, d.AlterEgoTaskID,
					d.Status, d.Request, d.View, d.Answer, d.Result,
					d.ExpiresAt, d.DecidedAt, d.DecidedByActorID,
					d.FinishedAt, d.CreatedAt, d.HasScreenshot,
				})
			}
		}
		return &fakeRows{values: rows}, nil

	case "ListActorsByTenantIDs":
		tenantID, ids := args[0].(string), args[1].([]string)
		actors := db.actorsByTenant[tenantID]
		rows := make([][]any, 0)
		for _, id := range ids {
			if a, ok := actors[id]; ok {
				rows = append(rows, []any{
					a.ID, a.TenantID, a.Kind, a.DisplayName, a.AccountID, a.Handle, a.CreatedAt,
				})
			}
		}
		return &fakeRows{values: rows}, nil

	default:
		return nil, fmt.Errorf("unexpected Query %q", name)
	}
}

func makeHistoryMessageRow(id, tenantID, authorID, authorKind, kind, body string, hasCard bool) []any {
	row := make([]any, 25)
	row[0] = id
	row[1] = tenantID
	row[2] = "room_1"
	row[3] = pgtype.Int8{Int64: 1, Valid: true}
	row[4] = authorID
	row[5] = body
	row[6] = []byte(fmt.Sprintf(`[{"type":"text","content":%q}]`, body))
	row[8] = kind
	row[9] = "queue"
	row[13] = pgtype.Timestamptz{Time: time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC), Valid: true}
	row[15] = false
	row[16] = false
	row[18] = false
	row[19] = hasCard
	row[20] = authorKind
	row[21] = "Author " + authorID
	return row
}

func TestCopyRoomHistory_MultiChunkBatchingCardsAssetsDedupAndFidelity(t *testing.T) {
	t.Parallel()

	const totalConversation = 1150 // > 2 full 500-row chunks -> 3 chunks (500 + 500 + 150)
	const noticeCount = 10
	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02}
	ts := pgtype.Timestamptz{Time: time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC), Valid: true}

	allRows := make([][]any, 0, totalConversation+noticeCount)
	db := &historyBatchFakeDB{
		attachmentsByMsg: make(map[string][]store.ListMessageAttachmentsRow),
		docVersionsByTenant: map[string]map[string]string{
			"ten_1": {
				"ver_shared_a": "obj_img_a",
				"ver_shared_b": "obj_img_b",
			},
			"ten_other": {
				"ver_other_tenant": "obj_other_secret",
			},
		},
		cardsByTenant: map[string]map[string]store.MessageCard{
			"ten_1":     {},
			"ten_other": {},
		},
		decisionsByTenant: map[string]map[string]store.ListDecisionsByTenantMessagesRow{
			"ten_1":     {},
			"ten_other": {},
		},
		actorsByTenant: map[string]map[string]store.Actor{
			"ten_1": {
				"actor_human": {ID: "actor_human", TenantID: "ten_1", Kind: "human", DisplayName: "Alice", CreatedAt: ts},
				"actor_agent": {ID: "actor_agent", TenantID: "ten_1", Kind: "agent", DisplayName: "Helper", CreatedAt: ts},
			},
		},
		avatars: map[string]string{
			"ten_1|actor_human": "data:image/png;base64,AAAA",
		},
	}

	expectedAssets := 0
	for i := range totalConversation {
		msgID := fmt.Sprintf("msg_%04d", i+1)
		hasCard := i%25 == 0 // 46 card messages spanning all 3 chunks
		authorID, authorKind := "actor_human", "human"
		if i%2 == 1 {
			authorID, authorKind = "actor_agent", "agent"
		}
		allRows = append(allRows, makeHistoryMessageRow(msgID, "ten_1", authorID, authorKind, "conversation", "body-"+msgID, hasCard))

		if hasCard {
			switch i {
			case 25:
				// Missing card row in message_cards: must be omitted cleanly without error.
			case 50:
				// Card exists ONLY in another tenant: must be omitted (strict tenant isolation).
				db.cardsByTenant["ten_other"][msgID] = store.MessageCard{
					MessageID: msgID, TenantID: "ten_other", RoomID: "room_other",
					DecisionOwnerActorID: "actor_human", CardType: "decision", Intent: "decision_requested", Version: 1,
				}
			default:
				db.cardsByTenant["ten_1"][msgID] = store.MessageCard{
					MessageID: msgID, TenantID: "ten_1", RoomID: "room_1",
					DecisionOwnerActorID: "actor_human", CardType: "decision", Intent: "decision_requested", Version: 1,
					CreatedAt: ts, UpdatedAt: ts,
				}
				db.decisionsByTenant["ten_1"][msgID] = store.ListDecisionsByTenantMessagesRow{
					ID:                 "dec_" + msgID,
					TenantID:           "ten_1",
					RoomID:             "room_1",
					MessageID:          msgID,
					Kind:               "connector_write",
					RequestedByActorID: "actor_agent",
					DeciderActorID:     "actor_human",
					Status:             "pending",
					Request:            []byte(`{}`),
					View:               []byte(fmt.Sprintf(`{"title":"Card %04d","summary":"Approve %04d"}`, i+1, i+1)),
					CreatedAt:          ts,
				}
			}
		}

		// Attach deduplicated image versions across all 3 chunks + a non-image PDF + an unavailable image.
		if i%10 == 0 {
			verID := "ver_shared_a"
			if (i/10)%2 == 1 {
				verID = "ver_shared_b"
			}
			db.attachmentsByMsg[msgID] = append(db.attachmentsByMsg[msgID],
				store.ListMessageAttachmentsRow{
					ID: "att_img_" + msgID, MessageID: msgID, TenantID: "ten_1",
					DocumentID: "doc_1", DocumentVersionID: verID,
					Filename: "pic.png", MediaType: "image/png",
					SizeBytes: int64(len(pngBytes)), Available: true,
				},
				store.ListMessageAttachmentsRow{
					ID: "att_pdf_" + msgID, MessageID: msgID, TenantID: "ten_1",
					DocumentID: "doc_2", DocumentVersionID: "ver_pdf_unused",
					Filename: "spec.pdf", MediaType: "application/pdf",
					SizeBytes: 1234, Available: true,
				},
				store.ListMessageAttachmentsRow{
					ID: "att_unavail_" + msgID, MessageID: msgID, TenantID: "ten_1",
					DocumentID: "doc_3", DocumentVersionID: "ver_unavail",
					Filename: "deleted.png", MediaType: "image/png",
					SizeBytes: 99, Available: false,
				},
			)
			expectedAssets++
		}
		if i < noticeCount {
			allRows = append(allRows, makeHistoryMessageRow(fmt.Sprintf("notice_%02d", i), "ten_1", "actor_human", "human", "room_notice", "notice", false))
		}
	}

	// Build reverse-chronological 200-row pages (newest page first, rows ascending within each page).
	for end := len(allRows); end > 0; end -= historyPageSize {
		start := max(0, end-historyPageSize)
		db.pages = append(db.pages, allRows[start:end])
	}

	artifacts := &fakeHistoryArtifacts{
		objects: map[string][]byte{
			"obj_img_a": pngBytes,
			"obj_img_b": pngBytes,
		},
	}
	svc := &Service{queries: store.New(db), artifacts: artifacts}
	count, err := svc.copyRoomHistory(context.Background(), store.New(db), "acc_1", "room_1", "share_multi")
	if err != nil {
		t.Fatalf("copyRoomHistory: %v", err)
	}
	if count != totalConversation || len(db.insertedMessages) != totalConversation {
		t.Fatalf("count=%d inserted=%d want %d", count, len(db.insertedMessages), totalConversation)
	}
	if len(db.insertedAssets) != expectedAssets {
		t.Fatalf("insertedAssets=%d want %d", len(db.insertedAssets), expectedAssets)
	}

	// Assert O(M / 500) SQL round-trips across 3 chunks (ZERO per-message / per-asset N+1!).
	wantCounts := map[string]int{
		"ListMessageAttachments":                      3,
		"ListMessageCardsByTenant":                    3,
		"ListDecisionsByTenantMessages":               3,
		"ListActorsByTenantIDs":                       3,
		"ListDocumentVersionContentObjectIDsByTenant": 3,
		"CreateRoomHistoryShareAssets":                3, // flushed alongside each 500-message batch + final
		"CreateRoomHistoryShareMessages":              3,
		"GetHumanActorAvatarImage":                    1, // cached across 1,150 messages
	}
	for queryName, want := range wantCounts {
		if got := db.queryCounts[queryName]; got != want {
			t.Fatalf("query %s called %d times, want %d; all=%v", queryName, got, want, db.queryCounts)
		}
	}
	// Document version IDs were deduplicated within each chunk (2 unique IDs per chunk, not 50!).
	for chunkIdx, argLen := range db.docVersionArgLens {
		if argLen != 2 {
			t.Fatalf("chunk %d document version batch size = %d, want 2 deduplicated IDs", chunkIdx, argLen)
		}
	}

	// Spot-check exact chronological ordering, positions, cards, missing/cross-tenant card omission, avatars, and attachments.
	for idx, rec := range db.insertedMessages {
		wantPos := int64(idx + 1)
		wantID := fmt.Sprintf("msg_%04d", idx+1)
		if rec.Position != wantPos || rec.MessageID != wantID {
			t.Fatalf("msg[%d] pos=%d id=%s want pos=%d id=%s", idx, rec.Position, rec.MessageID, wantPos, wantID)
		}
		if idx == 0 || idx == 25 || idx == 50 || idx == 500 || idx == 1149 {
			var parsed historyMessage
			if err := json.Unmarshal([]byte(rec.Presentation), &parsed); err != nil {
				t.Fatalf("unmarshal msg[%d]: %v", idx, err)
			}
			if idx == 0 {
				if parsed.Card == nil || parsed.Card.Title != "Card 0001" || parsed.Card.Status != "pending" {
					t.Fatalf("msg_0001 card = %+v", parsed.Card)
				}
				if parsed.AvatarImage != "data:image/png;base64,AAAA" {
					t.Fatalf("msg_0001 avatar = %q", parsed.AvatarImage)
				}
				if len(parsed.Attachments) != 3 || parsed.Attachments[0].ImageAssetID != "att_img_msg_0001" ||
					parsed.Attachments[1].ImageAssetID != "" || parsed.Attachments[2].ImageAssetID != "" {
					t.Fatalf("msg_0001 attachments = %+v", parsed.Attachments)
				}
			}
			if idx == 25 && parsed.Card != nil {
				t.Fatalf("missing card at msg_0026 should be nil, got %+v", parsed.Card)
			}
			if idx == 50 && parsed.Card != nil {
				t.Fatalf("cross-tenant card at msg_0051 leaked: %+v", parsed.Card)
			}
			if idx == 500 && (parsed.Card == nil || parsed.Card.Title != "Card 0501") {
				t.Fatalf("chunk-2 boundary card at msg_0501 = %+v", parsed.Card)
			}
		}
	}
}

func TestCopyRoomHistory_CrossTenantDocumentVersionAndErrorHandling(t *testing.T) {
	t.Parallel()

	t.Run("cross-tenant or missing document version fails with pgx.ErrNoRows", func(t *testing.T) {
		t.Parallel()
		db := &historyBatchFakeDB{
			pages: [][][]any{{
				makeHistoryMessageRow("msg_1", "ten_1", "actor_1", "human", "conversation", "hi", false),
			}},
			attachmentsByMsg: map[string][]store.ListMessageAttachmentsRow{
				"msg_1": {{
					ID: "att_1", MessageID: "msg_1", TenantID: "ten_1",
					DocumentID: "doc_other", DocumentVersionID: "ver_other_tenant",
					Filename: "secret.png", MediaType: "image/png", SizeBytes: 4, Available: true,
				}},
			},
			docVersionsByTenant: map[string]map[string]string{
				"ten_other": {"ver_other_tenant": "obj_secret"},
			},
		}
		svc := &Service{queries: store.New(db), artifacts: &fakeHistoryArtifacts{objects: map[string][]byte{"obj_secret": []byte("1234")}}}
		if _, err := svc.copyRoomHistory(context.Background(), store.New(db), "acc_1", "room_1", "share_xtenant"); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("cross-tenant document version err = %v, want pgx.ErrNoRows", err)
		}
		if len(db.insertedAssets) != 0 || len(db.insertedMessages) != 0 {
			t.Fatal("cross-tenant rejection must not write assets or messages")
		}
	})

	t.Run("negative attachment size fails before version lookup", func(t *testing.T) {
		t.Parallel()
		db := &historyBatchFakeDB{
			pages: [][][]any{{
				makeHistoryMessageRow("msg_1", "ten_1", "actor_1", "human", "conversation", "hi", false),
			}},
			attachmentsByMsg: map[string][]store.ListMessageAttachmentsRow{
				"msg_1": {{
					ID: "att_neg", MessageID: "msg_1", TenantID: "ten_1",
					DocumentID: "doc_1", DocumentVersionID: "ver_1",
					Filename: "bad.png", MediaType: "image/png", SizeBytes: -1, Available: true,
				}},
			},
		}
		svc := &Service{queries: store.New(db), artifacts: &fakeHistoryArtifacts{}}
		if _, err := svc.copyRoomHistory(context.Background(), store.New(db), "acc_1", "room_1", "share_neg"); err == nil || !strings.Contains(err.Error(), "image content size is invalid") {
			t.Fatalf("negative size err = %v", err)
		}
		if got := db.queryCounts["ListDocumentVersionContentObjectIDsByTenant"]; got != 0 {
			t.Fatalf("expected 0 version lookups on negative size, got %d", got)
		}
	})

	t.Run("notice-only room short-circuits with zero batch queries", func(t *testing.T) {
		t.Parallel()
		db := &historyBatchFakeDB{
			pages: [][][]any{{
				makeHistoryMessageRow("notice_1", "ten_1", "actor_1", "human", "room_notice", "joined", false),
			}},
		}
		svc := &Service{queries: store.New(db)}
		count, err := svc.copyRoomHistory(context.Background(), store.New(db), "acc_1", "room_1", "share_empty")
		if err != nil || count != 0 {
			t.Fatalf("count=%d err=%v want 0, nil", count, err)
		}
		if db.queryCounts["ListMessageAttachments"] != 0 || db.queryCounts["CreateRoomHistoryShareMessages"] != 0 {
			t.Fatalf("unexpected queries for notice-only room: %v", db.queryCounts)
		}
	})
}
