package store_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type seededImageDoc struct {
	docID    string
	verID    string
	filename string
	sha256   string
}

func (fx *withdrawnLeakFixture) seedRoomImageDocument(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	roomID, docID, verID, ownerActorID, filename string,
	createdAt time.Time,
) seededImageDoc {
	t.Helper()
	sum := sha256.Sum256([]byte(docID + ":" + verID + ":" + filename))
	digest := hex.EncodeToString(sum[:])
	fx.exec(t, ctx, pool, `
INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status, created_at, updated_at)
VALUES ($1, $2, $3, 'binary', $4, 'human', $4, 'human', 'active', $5, $5)`,
		docID, fx.tenantID, filename, ownerActorID, createdAt)
	fx.exec(t, ctx, pool, `
INSERT INTO document_versions(
  id, tenant_id, document_id, version_number, filename, representation_format, media_type,
  size_bytes, sha256, content_object_id, source, created_by_actor_id, image_width, image_height, created_at
) VALUES ($1, $2, $3, 1, $4, 'binary', 'image/png', 1024, $5, $6, 'ordinary_upload', $7, 320, 240, $8)`,
		verID, fx.tenantID, docID, filename, digest, "obj_"+verID, ownerActorID, createdAt)
	fx.exec(t, ctx, pool, `UPDATE documents SET current_version_id=$2 WHERE id=$1 AND tenant_id=$3`, docID, verID, fx.tenantID)
	fx.exec(t, ctx, pool, `
INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status, role, created_at, updated_at)
VALUES ($1, $2, $3, 'room', $4, 'active', 'editor', $5, $5)`,
		"bind_"+docID+"_"+roomID, fx.tenantID, docID, roomID, createdAt)
	return seededImageDoc{docID: docID, verID: verID, filename: filename, sha256: digest}
}

func (fx *withdrawnLeakFixture) publishImageMessage(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	roomID, msgID, authorID, body string,
	img seededImageDoc,
	createdAt time.Time,
	mentions []string,
) int64 {
	t.Helper()
	fx.seq[roomID]++
	seq := fx.seq[roomID]
	if mentions == nil {
		mentions = []string{}
	}
	segmentsJSON, err := json.Marshal([]map[string]any{
		{"type": "text", "content": body},
		{
			"type":                "file",
			"content":             img.filename,
			"document_id":         img.docID,
			"document_version_id": img.verID,
		},
	})
	if err != nil {
		t.Fatalf("marshal segments: %v", err)
	}
	attachmentsJSON, err := json.Marshal([]map[string]any{{
		"id":                  "att_" + msgID,
		"document_id":         img.docID,
		"document_version_id": img.verID,
		"filename":            img.filename,
		"media_type":          "image/png",
		"size_bytes":          1024,
		"sha256":              img.sha256,
	}})
	if err != nil {
		t.Fatalf("marshal attachments: %v", err)
	}
	fx.exec(t, ctx, pool, `UPDATE rooms SET next_room_seq=$2 WHERE id=$1`, roomID, seq)
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments, message_kind, created_at)
VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, 'conversation', $8)`,
		msgID, fx.tenantID, roomID, authorID, body, segmentsJSON, attachmentsJSON, createdAt)
	fx.exec(t, ctx, pool, `
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
VALUES ($1, $2, $3, $4, 'message.created', $5, $6, jsonb_build_object('kind','message.created','message',jsonb_build_object('id',$6::text,'raw_message',$7::text)), $8)`,
		"evt_"+msgID, fx.tenantID, roomID, seq, authorID, msgID, body, createdAt)
	fx.exec(t, ctx, pool, `UPDATE messages SET room_seq=$2, mentioned_actor_ids=$3 WHERE id=$1`, msgID, seq, mentions)
	return seq
}

func TestWithdrawnQueuedMessageExcludedFromGalleryAndAttachmentsPostgres(t *testing.T) {
	t.Parallel()
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()
	q := store.New(pool)
	fx := newWithdrawnLeakFixture(t, ctx, pool)

	const (
		roomMain    = "room_w3321_main"
		roomSoleImg = "room_w3321_sole_img"
		roomPartial = "room_w3321_partial"
	)
	t0930 := time.Date(2026, 12, 29, 9, 30, 0, 0, time.UTC)
	t1000 := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	t1100 := time.Date(2026, 12, 29, 11, 0, 0, 0, time.UTC)
	t1130 := time.Date(2026, 12, 29, 11, 30, 0, 0, time.UTC)
	t1200 := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	t1215 := time.Date(2026, 12, 29, 12, 15, 0, 0, time.UTC)

	fx.createRoom(t, ctx, pool, roomMain, "Gallery Main Room", fx.actAlice, fx.actBob, fx.actAgA)
	fx.createRoom(t, ctx, pool, roomSoleImg, "Sole Withdrawn Image Room", fx.actAlice, fx.actBob, fx.actAgA)
	fx.createRoom(t, ctx, pool, roomPartial, "Partial Cancel Image Room", fx.actAlice, fx.actBob, fx.actAgA, fx.actAgB)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_3321_main", fx.actAgA, roomMain, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_3321_sole", fx.actAgA, roomSoleImg, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_3321_part", fx.actAgA, roomPartial, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxB+"_3321_part", fx.actAgB, roomPartial, "collaboration")

	imgNormal := fx.seedRoomImageDocument(t, ctx, pool, roomMain, "doc_w3321_norm", "ver_w3321_norm", fx.actAlice, "VISIBLE_NORMAL_PHOTO.png", t1000)
	imgStandalone := fx.seedRoomImageDocument(t, ctx, pool, roomMain, "doc_w3321_standalone", "ver_w3321_standalone", fx.actAlice, "STANDALONE_NON_MESSAGE_DOC.png", t1000)
	imgDual := fx.seedRoomImageDocument(t, ctx, pool, roomMain, "doc_w3321_dual", "ver_w3321_dual", fx.actAlice, "DUAL_ATTACHED_PHOTO.png", t0930)
	imgActiveQueued := fx.seedRoomImageDocument(t, ctx, pool, roomMain, "doc_w3321_active_q", "ver_w3321_active_q", fx.actAlice, "ACTIVE_QUEUED_PHOTO.png", t1100)
	imgWithdrawn := fx.seedRoomImageDocument(t, ctx, pool, roomMain, "doc_w3321_secret", "ver_w3321_secret", fx.actAlice, "SECRET_WITHDRAWN_PHOTO.png", t1200)
	imgHiddenWithdrawn := fx.seedRoomImageDocument(t, ctx, pool, roomSoleImg, "doc_w3321_hidden_sec", "ver_w3321_hidden_sec", fx.actAlice, "SECRET_HIDDEN_PHOTO.png", t1200)
	imgPartial := fx.seedRoomImageDocument(t, ctx, pool, roomPartial, "doc_w3321_partial", "ver_w3321_partial", fx.actAlice, "PARTIAL_CANCEL_PHOTO.png", t1130)

	// Dual-attached image: first in normal msg_dual_norm (09:30Z), then also in withdrawn msg_dual_withdrawn (12:15Z).
	fx.publishImageMessage(t, ctx, pool, roomMain, "msg_w3321_dual_norm", fx.actAlice, "dual visible", imgDual, t0930, nil)
	fx.publishImageMessage(t, ctx, pool, roomMain, "msg_w3321_norm", fx.actAlice, "normal photo", imgNormal, t1000, nil)
	fx.publishImageMessage(t, ctx, pool, roomMain, "msg_w3321_active_q", fx.actAlice, "active queued photo", imgActiveQueued, t1100, []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_3321_main", "in_3321_active_q", roomMain, "msg_w3321_active_q")

	// Withdrawn queued messages with image attachments.
	fx.publishImageMessage(t, ctx, pool, roomMain, "msg_w3321_secret", fx.actAlice, "secret withdrawn photo", imgWithdrawn, t1200, []string{fx.actBob, fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_3321_main", "in_3321_secret", roomMain, "msg_w3321_secret")
	fx.publishImageMessage(t, ctx, pool, roomMain, "msg_w3321_dual_withdrawn", fx.actAlice, "dual withdrawn", imgDual, t1215, []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_3321_main", "in_3321_dual_w", roomMain, "msg_w3321_dual_withdrawn")

	// Sole image room: soft-hide BEFORE withdrawing so we verify hidden/restore queries exclude it after withdrawal.
	fx.publishImageMessage(t, ctx, pool, roomSoleImg, "msg_w3321_sole_secret", fx.actAlice, "sole secret", imgHiddenWithdrawn, t1200, []string{fx.actBob, fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_3321_sole", "in_3321_sole", roomSoleImg, "msg_w3321_sole_secret")
	for _, acc := range []string{fx.accAlice, fx.accBob} {
		if err := q.HideLibraryGalleryItem(ctx, store.HideLibraryGalleryItemParams{
			AccountID: acc, TenantID: fx.tenantID, DocumentVersionID: imgHiddenWithdrawn.verID,
		}); err != nil {
			t.Fatalf("pre-withdrawal hide(%s): %v", acc, err)
		}
	}

	// Partial cancel in multi-agent room: only Beta canceled -> must remain visible in gallery and attachments.
	fx.publishImageMessage(t, ctx, pool, roomPartial, "msg_w3321_partial", fx.actAlice, "partial cancel", imgPartial, t1130, []string{fx.actAgA, fx.actAgB})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_3321_part", "in_3321_part_a", roomPartial, "msg_w3321_partial")
	fx.queueInboxInput(t, ctx, pool, fx.ctxB+"_3321_part", "in_3321_part_b", roomPartial, "msg_w3321_partial")

	// Withdraw the 3 withdrawn messages cleanly via official MarkQueuedInboxInputCanceled + RemoveWithdrawnMessageReferences.
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomMain, "msg_w3321_secret")
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomMain, "msg_w3321_dual_withdrawn")
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomSoleImg, "msg_w3321_sole_secret")
	if changed, err := q.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: fx.ctxB + "_3321_part", InputID: "in_3321_part_b",
	}); err != nil || changed != 1 {
		t.Fatalf("partial cancel Beta: changed=%d err=%v", changed, err)
	}

	wantVisibleVerIDs := []string{imgActiveQueued.verID, imgDual.verID, imgNormal.verID, imgPartial.verID}
	slices.Sort(wantVisibleVerIDs)

	// Verify ALL 10 library_gallery.sql queries for BOTH Bob and Alice.
	for _, viewer := range []struct {
		name  string
		accID string
		actID string
	}{
		{"bob", fx.accBob, fx.actBob},
		{"alice", fx.accAlice, fx.actAlice},
	} {
		// 1. ListLibraryGalleryImages (visible + hidden_only)
		visibleRows, err := q.ListLibraryGalleryImages(ctx, store.ListLibraryGalleryImagesParams{
			IncludeRooms: true, AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID,
			OriginFilter: "all", PageLimit: 50,
		})
		if err != nil {
			t.Fatalf("ListLibraryGalleryImages(%s): %v", viewer.name, err)
		}
		var gotVerIDs []string
		for _, row := range visibleRows {
			if row.DocumentVersionID == imgWithdrawn.verID || row.DocumentVersionID == imgHiddenWithdrawn.verID ||
				row.MessageID == "msg_w3321_secret" || row.MessageID == "msg_w3321_dual_withdrawn" || row.MessageID == "msg_w3321_sole_secret" {
				t.Fatalf("ListLibraryGalleryImages(%s) leaked withdrawn item: %+v", viewer.name, row)
			}
			if row.DocumentVersionID == imgDual.verID && row.MessageID != "msg_w3321_dual_norm" {
				t.Fatalf("ListLibraryGalleryImages(%s) dual image attributed to %s, want msg_w3321_dual_norm", viewer.name, row.MessageID)
			}
			gotVerIDs = append(gotVerIDs, row.DocumentVersionID)
		}
		slices.Sort(gotVerIDs)
		if !slices.Equal(gotVerIDs, wantVisibleVerIDs) {
			t.Fatalf("ListLibraryGalleryImages(%s) versions=%v, want %v", viewer.name, gotVerIDs, wantVisibleVerIDs)
		}
		if visibleRows[0].TotalCount != int64(len(wantVisibleVerIDs)) {
			t.Fatalf("ListLibraryGalleryImages(%s) total_count=%d, want %d", viewer.name, visibleRows[0].TotalCount, len(wantVisibleVerIDs))
		}

		hiddenRows, err := q.ListLibraryGalleryImages(ctx, store.ListLibraryGalleryImagesParams{
			IncludeRooms: true, AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID,
			HiddenOnly: true, OriginFilter: "all", PageLimit: 50,
		})
		if err != nil || len(hiddenRows) != 0 {
			t.Fatalf("ListLibraryGalleryImages(%s, hidden_only) = %+v err=%v, want empty", viewer.name, hiddenRows, err)
		}

		// 2. CountLibraryGalleryImages (visible + hidden_only)
		visCount, err := q.CountLibraryGalleryImages(ctx, store.CountLibraryGalleryImagesParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID, OriginFilter: "all",
		})
		if err != nil || visCount != int64(len(wantVisibleVerIDs)) {
			t.Fatalf("CountLibraryGalleryImages(%s)=%d err=%v, want %d", viewer.name, visCount, err, len(wantVisibleVerIDs))
		}
		hidListCount, err := q.CountLibraryGalleryImages(ctx, store.CountLibraryGalleryImagesParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID, HiddenOnly: true, OriginFilter: "all",
		})
		if err != nil || hidListCount != 0 {
			t.Fatalf("CountLibraryGalleryImages(%s, hidden_only)=%d err=%v, want 0", viewer.name, hidListCount, err)
		}

		// 3. ListLibraryGalleryRooms (sole withdrawn room excluded; main room count = 3, partial = 1)
		rooms, err := q.ListLibraryGalleryRooms(ctx, store.ListLibraryGalleryRoomsParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID, OriginFilter: "all",
		})
		if err != nil {
			t.Fatalf("ListLibraryGalleryRooms(%s): %v", viewer.name, err)
		}
		roomCounts := make(map[string]int64, len(rooms))
		for _, r := range rooms {
			roomCounts[r.RoomID] = r.ImageCount
		}
		if _, leaked := roomCounts[roomSoleImg]; leaked {
			t.Fatalf("ListLibraryGalleryRooms(%s) leaked sole withdrawn room: %+v", viewer.name, rooms)
		}
		if roomCounts[roomMain] != 3 || roomCounts[roomPartial] != 1 {
			t.Fatalf("ListLibraryGalleryRooms(%s) counts=%+v, want main=3 partial=1", viewer.name, roomCounts)
		}

		// 4. GetLibraryGalleryItemState (withdrawn-only returns ErrNoRows; legitimate & dual return row)
		for _, verID := range []string{imgWithdrawn.verID, imgHiddenWithdrawn.verID} {
			if _, err := q.GetLibraryGalleryItemState(ctx, store.GetLibraryGalleryItemStateParams{
				AccountID: viewer.accID, ActorID: viewer.actID, TenantID: fx.tenantID, DocumentVersionID: verID,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("GetLibraryGalleryItemState(%s, %s) err=%v, want pgx.ErrNoRows", viewer.name, verID, err)
			}
		}
		for _, verID := range wantVisibleVerIDs {
			if state, err := q.GetLibraryGalleryItemState(ctx, store.GetLibraryGalleryItemStateParams{
				AccountID: viewer.accID, ActorID: viewer.actID, TenantID: fx.tenantID, DocumentVersionID: verID,
			}); err != nil || state.DocumentVersionID != verID {
				t.Fatalf("GetLibraryGalleryItemState(%s, %s) = %+v err=%v", viewer.name, verID, state, err)
			}
		}

		// 5. CountLibraryGalleryHiddenImages -> 0 (pre-withdrawal hidden withdrawn image excluded)
		hidCount, err := q.CountLibraryGalleryHiddenImages(ctx, store.CountLibraryGalleryHiddenImagesParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID,
		})
		if err != nil || hidCount != 0 {
			t.Fatalf("CountLibraryGalleryHiddenImages(%s)=%d err=%v, want 0", viewer.name, hidCount, err)
		}

		// 6. CanRestoreGalleryDocumentVersion -> false for withdrawn-only, true for normal
		for _, verID := range []string{imgWithdrawn.verID, imgHiddenWithdrawn.verID} {
			canRestore, err := q.CanRestoreGalleryDocumentVersion(ctx, store.CanRestoreGalleryDocumentVersionParams{
				AccountID: viewer.accID, ActorID: viewer.actID, TenantID: fx.tenantID, DocumentVersionID: verID,
			})
			if err != nil || canRestore {
				t.Fatalf("CanRestoreGalleryDocumentVersion(%s, %s)=%v err=%v, want false", viewer.name, verID, canRestore, err)
			}
		}
		if canRestore, err := q.CanRestoreGalleryDocumentVersion(ctx, store.CanRestoreGalleryDocumentVersionParams{
			AccountID: viewer.accID, ActorID: viewer.actID, TenantID: fx.tenantID, DocumentVersionID: imgNormal.verID,
		}); err != nil || !canRestore {
			t.Fatalf("CanRestoreGalleryDocumentVersion(%s, normal)=%v err=%v, want true", viewer.name, canRestore, err)
		}

		// 7 & 10. ListRestorableLibraryGalleryVersionIDs & RestoreAllLibraryGalleryItems -> 0
		restorableIDs, err := q.ListRestorableLibraryGalleryVersionIDs(ctx, store.ListRestorableLibraryGalleryVersionIDsParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID,
		})
		if err != nil || len(restorableIDs) != 0 {
			t.Fatalf("ListRestorableLibraryGalleryVersionIDs(%s)=%v err=%v, want empty", viewer.name, restorableIDs, err)
		}
		restored, err := q.RestoreAllLibraryGalleryItems(ctx, store.RestoreAllLibraryGalleryItemsParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID,
		})
		if err != nil || restored != 0 {
			t.Fatalf("RestoreAllLibraryGalleryItems(%s)=%d err=%v, want 0", viewer.name, restored, err)
		}

		// 8 & 9. ListClearableLibraryGalleryVersionIDs & ClearLibraryGalleryItems -> exclude withdrawn-only
		clearableIDs, err := q.ListClearableLibraryGalleryVersionIDs(ctx, store.ListClearableLibraryGalleryVersionIDsParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID, OriginFilter: "all",
		})
		if err != nil {
			t.Fatalf("ListClearableLibraryGalleryVersionIDs(%s): %v", viewer.name, err)
		}
		slices.Sort(clearableIDs)
		if !slices.Equal(clearableIDs, wantVisibleVerIDs) {
			t.Fatalf("ListClearableLibraryGalleryVersionIDs(%s)=%v, want %v", viewer.name, clearableIDs, wantVisibleVerIDs)
		}
		cleared, err := q.ClearLibraryGalleryItems(ctx, store.ClearLibraryGalleryItemsParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID, OriginFilter: "all",
		})
		if err != nil || cleared != int64(len(wantVisibleVerIDs)) {
			t.Fatalf("ClearLibraryGalleryItems(%s)=%d err=%v, want %d", viewer.name, cleared, err, len(wantVisibleVerIDs))
		}
		// Clean up clear tombstones for the viewer and verify RestoreAll restores only the legitimate items.
		restoredAfterClear, err := q.RestoreAllLibraryGalleryItems(ctx, store.RestoreAllLibraryGalleryItemsParams{
			AccountID: viewer.accID, TenantID: fx.tenantID, ActorID: viewer.actID,
		})
		if err != nil || restoredAfterClear != int64(len(wantVisibleVerIDs)) {
			t.Fatalf("RestoreAllLibraryGalleryItems after clear(%s)=%d err=%v, want %d", viewer.name, restoredAfterClear, err, len(wantVisibleVerIDs))
		}
	}

	// Verify standalone non-message-bound document binding stays intact and active.
	var standaloneActive int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM document_context_bindings WHERE document_id=$1 AND room_id=$2 AND status='active'`, imgStandalone.docID, roomMain).Scan(&standaloneActive); err != nil || standaloneActive != 1 {
		t.Fatalf("standalone document binding active=%d err=%v, want 1", standaloneActive, err)
	}

	// Verify ListMessageAttachments excludes withdrawn queued messages while keeping normal, active queued, and partial-cancel messages.
	attRows, err := q.ListMessageAttachments(ctx, []string{
		"msg_w3321_norm",
		"msg_w3321_active_q",
		"msg_w3321_partial",
		"msg_w3321_secret",
		"msg_w3321_dual_withdrawn",
		"msg_w3321_sole_secret",
	})
	if err != nil {
		t.Fatalf("ListMessageAttachments: %v", err)
	}
	var attMsgIDs []string
	for _, row := range attRows {
		if !row.Available {
			t.Fatalf("expected available=true for attachment %+v", row)
		}
		attMsgIDs = append(attMsgIDs, row.MessageID)
	}
	wantAttMsgIDs := []string{"msg_w3321_norm", "msg_w3321_active_q", "msg_w3321_partial"}
	if !slices.Equal(attMsgIDs, wantAttMsgIDs) {
		t.Fatalf("ListMessageAttachments message_ids=%v, want %v", attMsgIDs, wantAttMsgIDs)
	}
}

func TestWithdrawnQueuedMessageExcludedFromQuietWakeAndRemainingSurfacesPostgres(t *testing.T) {
	t.Parallel()
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()
	q := store.New(pool)
	fx := newWithdrawnLeakFixture(t, ctx, pool)

	t1000 := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	t1030 := time.Date(2026, 12, 29, 10, 30, 0, 0, time.UTC)
	t1100 := time.Date(2026, 12, 29, 11, 0, 0, 0, time.UTC)
	t1130 := time.Date(2026, 12, 29, 11, 30, 0, 0, time.UTC)
	t1200 := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)

	const (
		roomQWMain     = "room_w3321_qw_main"
		roomQWSole     = "room_w3321_qw_sole"
		roomQWOver32   = "room_w3321_qw_over32"
		roomQWFallback = "room_w3321_qw_fallback"
		roomQWActive   = "room_w3321_qw_active"
		roomQWPartial  = "room_w3321_qw_partial"
		roomParent     = "room_w3321_thr_parent"
		roomThread     = "room_w3321_thr_child"
	)

	// 1. QuietWake: normal 10:00Z + withdrawn 12:00Z -> returns 10:00Z.
	fx.createRoom(t, ctx, pool, roomQWMain, "QW Main", fx.actAlice, fx.actBob, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_qw_main", fx.actAgA, roomQWMain, "collaboration")
	fx.publishMessage(t, ctx, pool, roomQWMain, "msg_qw_norm", fx.actAlice, "normal 10:00", t1000, nil)
	fx.publishMessage(t, ctx, pool, roomQWMain, "msg_qw_withdrawn", fx.actAlice, "withdrawn 12:00", t1200, []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_qw_main", "in_qw_w", roomQWMain, "msg_qw_withdrawn")
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomQWMain, "msg_qw_withdrawn")

	gotMain, err := q.GetRoomLastConversationAt(ctx, roomQWMain)
	if err != nil || !gotMain.Valid || gotMain.InfinityModifier != pgtype.Finite || !gotMain.Time.Equal(t1000) {
		t.Fatalf("GetRoomLastConversationAt(roomQWMain)=%+v err=%v, want %v", gotMain, err, t1000)
	}

	// 2. QuietWake: sole withdrawn queued message -> returns -infinity (empty/zero quiet wait).
	fx.createRoom(t, ctx, pool, roomQWSole, "QW Sole", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_qw_sole", fx.actAgA, roomQWSole, "collaboration")
	fx.publishMessage(t, ctx, pool, roomQWSole, "msg_qw_sole_w", fx.actAlice, "only withdrawn", t1200, []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_qw_sole", "in_qw_sole_w", roomQWSole, "msg_qw_sole_w")
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomQWSole, "msg_qw_sole_w")

	gotSole, err := q.GetRoomLastConversationAt(ctx, roomQWSole)
	if err != nil || !gotSole.Valid || gotSole.InfinityModifier != pgtype.NegativeInfinity {
		t.Fatalf("GetRoomLastConversationAt(roomQWSole)=%+v err=%v, want -infinity", gotSole, err)
	}

	// 3. QuietWake: normal 10:00Z + 35 withdrawn queued messages (exceeding LIMIT 32 recent probe) -> still returns 10:00Z.
	fx.createRoom(t, ctx, pool, roomQWOver32, "QW Over32", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_qw_o32", fx.actAgA, roomQWOver32, "collaboration")
	fx.publishMessage(t, ctx, pool, roomQWOver32, "msg_qw_o32_norm", fx.actAlice, "baseline 10:00", t1000, nil)
	for i := range 35 {
		msgID := fmt.Sprintf("msg_qw_o32_w_%02d", i)
		inID := fmt.Sprintf("in_qw_o32_w_%02d", i)
		fx.publishMessage(t, ctx, pool, roomQWOver32, msgID, fx.actAlice, "withdrawn burst", t1100.Add(time.Duration(i)*time.Second), []string{fx.actAgA})
		fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_qw_o32", inID, roomQWOver32, msgID)
		fx.withdrawQueuedMessage(t, ctx, pool, q, roomQWOver32, msgID)
	}
	gotO32, err := q.GetRoomLastConversationAt(ctx, roomQWOver32)
	if err != nil || !gotO32.Valid || gotO32.InfinityModifier != pgtype.Finite || !gotO32.Time.Equal(t1000) {
		t.Fatalf("GetRoomLastConversationAt(roomQWOver32)=%+v err=%v, want %v", gotO32, err, t1000)
	}

	// 4. QuietWake fallback path (room_conv + floor_conv + excluded):
	//    normal 10:00Z + withdrawn queued 10:30Z + proactive wake reply 11:00Z -> returns 10:00Z.
	fx.createRoom(t, ctx, pool, roomQWFallback, "QW Fallback", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_qw_fb", fx.actAgA, roomQWFallback, "collaboration")
	fx.publishMessage(t, ctx, pool, roomQWFallback, "msg_qw_fb_norm", fx.actAlice, "baseline 10:00", t1000, nil)
	fx.publishMessage(t, ctx, pool, roomQWFallback, "msg_qw_fb_w", fx.actAlice, "withdrawn 10:30", t1030, []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_qw_fb", "in_qw_fb_w", roomQWFallback, "msg_qw_fb_w")
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomQWFallback, "msg_qw_fb_w")

	// Seed delivered proactive wake + agent wake reply at 11:00Z so resolved_tip is NULL and floor_conv runs.
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
VALUES ('msg_qw_fb_wake_trig', $1, $2, $3, 'wake trigger', '[{"type":"text","content":"wake"}]'::jsonb, 'agent_runtime', $4)`,
		fx.tenantID, roomQWFallback, fx.actAlice, t1100.Add(-5*time.Second))
	fx.exec(t, ctx, pool, `
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
VALUES ('pwake_qw_fb', $1, $2, $3, $4, 'check in', 'review', $5, 'msg_qw_fb_wake_trig', $5)`,
		fx.tenantID, roomQWFallback, fx.actAlice, fx.actAgA, t1100.Add(-5*time.Second))
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_qw_fb', $1, 'succeeded', '{"type":"succeeded"}'::jsonb, $2, $2, $2, $2, 1, $3)`,
		fx.ctxA+"_qw_fb", t1100, roomQWFallback)
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_qw_fb", "in_qw_fb_wake", roomQWFallback, "msg_qw_fb_wake_trig")
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_qw_fb', $1, 'in_qw_fb_wake', 'initial', 1, $2)`, fx.ctxA+"_qw_fb", t1100.Add(-3*time.Second))
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_qw_fb_reply', $1, $2, $3, 'proactive reply', '[{"type":"text","content":"proactive reply"}]'::jsonb, 'conversation', 'run_qw_fb', $4)`,
		fx.tenantID, roomQWFallback, fx.actAgA, t1100)

	gotFallback, err := q.GetRoomLastConversationAt(ctx, roomQWFallback)
	if err != nil || !gotFallback.Valid || gotFallback.InfinityModifier != pgtype.Finite || !gotFallback.Time.Equal(t1000) {
		t.Fatalf("GetRoomLastConversationAt(roomQWFallback)=%+v err=%v, want %v", gotFallback, err, t1000)
	}

	// 5. QuietWake non-regression: active queued (non-canceled) and partially-canceled messages still advance timestamp.
	fx.createRoom(t, ctx, pool, roomQWActive, "QW Active", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_qw_act", fx.actAgA, roomQWActive, "collaboration")
	fx.publishMessage(t, ctx, pool, roomQWActive, "msg_qw_act_norm", fx.actAlice, "norm", t1000, nil)
	fx.publishMessage(t, ctx, pool, roomQWActive, "msg_qw_act_q", fx.actAlice, "active queued", t1100, []string{fx.actAgA})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_qw_act", "in_qw_act_q", roomQWActive, "msg_qw_act_q")
	if gotAct, err := q.GetRoomLastConversationAt(ctx, roomQWActive); err != nil || !gotAct.Time.Equal(t1100) {
		t.Fatalf("GetRoomLastConversationAt(roomQWActive)=%+v err=%v, want %v", gotAct, err, t1100)
	}

	fx.createRoom(t, ctx, pool, roomQWPartial, "QW Partial", fx.actAlice, fx.actAgA, fx.actAgB)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_qw_part", fx.actAgA, roomQWPartial, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxB+"_qw_part", fx.actAgB, roomQWPartial, "collaboration")
	fx.publishMessage(t, ctx, pool, roomQWPartial, "msg_qw_part_norm", fx.actAlice, "norm", t1000, nil)
	fx.publishMessage(t, ctx, pool, roomQWPartial, "msg_qw_part_q", fx.actAlice, "partial", t1130, []string{fx.actAgA, fx.actAgB})
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_qw_part", "in_qw_part_a", roomQWPartial, "msg_qw_part_q")
	fx.queueInboxInput(t, ctx, pool, fx.ctxB+"_qw_part", "in_qw_part_b", roomQWPartial, "msg_qw_part_q")
	if changed, err := q.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: fx.ctxB + "_qw_part", InputID: "in_qw_part_b",
	}); err != nil || changed != 1 {
		t.Fatalf("partial cancel qw Beta: changed=%d err=%v", changed, err)
	}
	if gotPart, err := q.GetRoomLastConversationAt(ctx, roomQWPartial); err != nil || !gotPart.Time.Equal(t1130) {
		t.Fatalf("GetRoomLastConversationAt(roomQWPartial)=%+v err=%v, want %v", gotPart, err, t1130)
	}

	// 6. Additional audited surfaces: LookAround watermark, Thread participant/access queries,
	//    ListVisibleAgentHistoryThreads, ListSkillRehearsalSources, and ListRoomQueuedMessagesForAccount.
	fx.createRoom(t, ctx, pool, roomParent, "Thread Audit Parent", fx.actAlice, fx.actBob, fx.actAgA, fx.actAgB)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_thr", fx.actAgA, roomParent, "collaboration")
	fx.ensureContext(t, ctx, pool, fx.ctxB+"_thr", fx.actAgB, roomParent, "collaboration")
	fx.publishMessage(t, ctx, pool, roomParent, "msg_thr_root", fx.actAlice, "root", t1000, nil)
	fx.exec(t, ctx, pool, `
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, next_room_seq)
VALUES ($1, $2, 'Audit Thread', $3, $4, 'msg_thr_root', 1)`, roomThread, fx.tenantID, fx.actAlice, roomParent)
	fx.seq[roomThread] = 1
	// Only withdrawn thread message mentions Bob and Agent Beta -> neither may appear as thread member or get thread access!
	fx.publishMessage(t, ctx, pool, roomThread, "msg_thr_withdrawn", fx.actAlice, "@Bob @Beta secret", t1200, []string{fx.actBob, fx.actAgB})
	fx.queueInboxInput(t, ctx, pool, fx.ctxB+"_thr", "in_thr_w", roomThread, "msg_thr_withdrawn")
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomThread, "msg_thr_withdrawn")

	// ListAgentContextReadRoomMembers must return only root author Alice (not Bob or Agent Beta).
	members, err := q.ListAgentContextReadRoomMembers(ctx, store.ListAgentContextReadRoomMembersParams{
		TenantID: fx.tenantID, RoomID: roomThread,
	})
	if err != nil {
		t.Fatalf("ListAgentContextReadRoomMembers: %v", err)
	}
	for _, m := range members {
		if m.ActorID == fx.actBob || m.ActorID == fx.actAgB {
			t.Fatalf("ListAgentContextReadRoomMembers leaked withdrawn thread participant: %+v", members)
		}
	}

	// GetAgentSendMessageThreadRoom & GetAgentRuntimeThreadInboxParentRoom must deny Agent Beta.
	if _, err := q.GetAgentSendMessageThreadRoom(ctx, store.GetAgentSendMessageThreadRoomParams{
		ThreadID: roomThread, TenantID: fx.tenantID, AgentActorID: fx.actAgB,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetAgentSendMessageThreadRoom(withdrawn-only mention) err=%v, want pgx.ErrNoRows", err)
	}
	if _, err := q.GetAgentRuntimeThreadInboxParentRoom(ctx, store.GetAgentRuntimeThreadInboxParentRoomParams{
		ThreadID: roomThread, TenantID: fx.tenantID, AgentActorID: fx.actAgB,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetAgentRuntimeThreadInboxParentRoom(withdrawn-only mention) err=%v, want pgx.ErrNoRows", err)
	}

	// ListVisibleAgentHistoryThreads must exclude withdrawn message ID while mapping visible root.
	links, err := q.ListVisibleAgentHistoryThreads(ctx, store.ListVisibleAgentHistoryThreadsParams{
		TenantID: fx.tenantID, ActorID: fx.actAgA, MessageIds: []string{"msg_thr_root", "msg_thr_withdrawn"},
	})
	if err != nil || len(links) != 1 || links[0].MessageID != "msg_thr_root" || links[0].ThreadID != roomThread {
		t.Fatalf("ListVisibleAgentHistoryThreads=%+v err=%v, want only msg_thr_root->%s", links, err, roomThread)
	}

	// GetAgentLookAroundTeamHubWatermark for Agent Beta (in roomQWPartial + roomParent) must ignore a withdrawn message in roomParent at t1200.
	fx.publishMessage(t, ctx, pool, roomParent, "msg_parent_withdrawn", fx.actAlice, "@Beta withdrawn parent", t1200, []string{fx.actAgB})
	fx.queueInboxInput(t, ctx, pool, fx.ctxB+"_thr", "in_parent_w", roomParent, "msg_parent_withdrawn")
	fx.withdrawQueuedMessage(t, ctx, pool, q, roomParent, "msg_parent_withdrawn")
	wm, err := q.GetAgentLookAroundTeamHubWatermark(ctx, store.GetAgentLookAroundTeamHubWatermarkParams{
		TenantID: fx.tenantID, AgentActorID: fx.actAgB,
	})
	if err != nil {
		t.Fatalf("GetAgentLookAroundTeamHubWatermark: %v", err)
	}
	if !wm.LatestMessageAt.Time.Equal(t1130) || wm.RoomMessageCount != 3 {
		t.Fatalf("GetAgentLookAroundTeamHubWatermark=%+v, want latest=%v count=3", wm, t1130)
	}

	// ListSkillRehearsalSources must exclude a withdrawn message even if an old run_input references it.
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_reh_3321', $1, 'canceled', '{"type":"canceled"}'::jsonb, $2, $2, $2, $2, 1, $3)`,
		fx.ctxA+"_qw_main", t1200, roomQWMain)
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_reh_3321', $1, 'in_qw_w', 'initial', 1, $2)`, fx.ctxA+"_qw_main", t1200)
	rehearsalRows, err := q.ListSkillRehearsalSources(ctx, store.ListSkillRehearsalSourcesParams{
		TenantID: fx.tenantID, ActorID: fx.actAlice, AgentID: fx.actAgA,
	})
	if err != nil {
		t.Fatalf("ListSkillRehearsalSources: %v", err)
	}
	for _, r := range rehearsalRows {
		if r.MessageID == "msg_qw_withdrawn" {
			t.Fatalf("ListSkillRehearsalSources leaked withdrawn message: %+v", r)
		}
	}

	// ListRoomQueuedMessagesForAccount must exclude canceled inbox input even without a room_agent_message_cancellations row.
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, attempt_count, status_room_id)
VALUES ('run_queued_3321', $1, 'queued', $2, $2, 0, $3)`,
		fx.ctxA+"_qw_sole", t1200, roomQWSole)
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_queued_3321', $1, 'in_qw_sole_w', 'initial', 1, $2)`, fx.ctxA+"_qw_sole", t1200)
	queuedRows, err := q.ListRoomQueuedMessagesForAccount(ctx, store.ListRoomQueuedMessagesForAccountParams{
		AccountID: fx.accAlice, RoomID: roomQWSole,
	})
	if err != nil || len(queuedRows) != 0 {
		t.Fatalf("ListRoomQueuedMessagesForAccount=%+v err=%v, want empty", queuedRows, err)
	}
}

func TestWithdrawnQueuedMessageQuietWakeOver32WithdrawnPostgres(t *testing.T) {
	t.Parallel()
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()
	q := store.New(pool)
	fx := newWithdrawnLeakFixture(t, ctx, pool)

	t0859 := time.Date(2026, 12, 29, 8, 59, 0, 0, time.UTC)
	t0900 := time.Date(2026, 12, 29, 9, 0, 0, 0, time.UTC)
	t1000 := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	t1030 := time.Date(2026, 12, 29, 10, 30, 0, 0, time.UTC)
	t1100 := time.Date(2026, 12, 29, 11, 0, 0, 0, time.UTC)

	seedWithdrawnTail := func(roomID, ctxKey string, count int, start time.Time) {
		t.Helper()
		for i := range count {
			msgID := fmt.Sprintf("msg_%s_w_%02d", roomID, i)
			inID := fmt.Sprintf("in_%s_w_%02d", roomID, i)
			fx.publishMessage(t, ctx, pool, roomID, msgID, fx.actAlice, "withdrawn tail", start.Add(time.Duration(i)*time.Second), []string{fx.actAgA})
			fx.queueInboxInput(t, ctx, pool, ctxKey, inID, roomID, msgID)
			fx.withdrawQueuedMessage(t, ctx, pool, q, roomID, msgID)
		}
	}
	seedOlderRuntime := func(roomID string, count int, start time.Time) {
		t.Helper()
		fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT format('msg_%s_rt_%s', $2::text, lpad(i::text, 4, '0')), $1, $2::text, $3, 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime',
       $4::timestamptz + (i * interval '1 second')
FROM generate_series(0, $5::int - 1) i`, fx.tenantID, roomID, fx.actAlice, start, count)
	}
	assertLastAt := func(roomID string, want time.Time, wantNegInf bool) {
		t.Helper()
		got, err := q.GetRoomLastConversationAt(ctx, roomID)
		if err != nil {
			t.Fatalf("GetRoomLastConversationAt(%s): %v", roomID, err)
		}
		if wantNegInf {
			if !got.Valid || got.InfinityModifier != pgtype.NegativeInfinity {
				t.Fatalf("GetRoomLastConversationAt(%s)=%+v, want -infinity", roomID, got)
			}
			return
		}
		if !got.Valid || got.InfinityModifier != pgtype.Finite || !got.Time.Equal(want) {
			t.Fatalf("GetRoomLastConversationAt(%s)=%+v, want %v", roomID, got, want)
		}
	}

	// 1a. 1 visible human conversation (10:00Z) + 32 newer withdrawn queued messages (11:00Z..11:31Z).
	const r1a = "room_w3321_o32_1a"
	fx.createRoom(t, ctx, pool, r1a, "O32 1a", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_"+r1a, fx.actAgA, r1a, "collaboration")
	fx.publishMessage(t, ctx, pool, r1a, "msg_o32_1a_vis", fx.actAlice, "visible human", t1000, nil)
	seedWithdrawnTail(r1a, fx.ctxA+"_"+r1a, 32, t1100)
	assertLastAt(r1a, t1000, false)

	// 1b. 1 visible non-wake agent conversation (10:00Z, local_run_id set) + 32 newer withdrawn queued messages.
	const r1b = "room_w3321_o32_1b"
	fx.createRoom(t, ctx, pool, r1b, "O32 1b", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_"+r1b, fx.actAgA, r1b, "collaboration")
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_o32_1b', $1, 'succeeded', '{"type":"succeeded"}'::jsonb, $2, $2, $2, $2, 1, $3)`, fx.ctxA+"_"+r1b, t1000, r1b)
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_o32_1b_vis', $1, $2, $3, 'non-wake agent', '[{"type":"text","content":"ok"}]'::jsonb, 'conversation', 'run_o32_1b', $4)`,
		fx.tenantID, r1b, fx.actAgA, t1000)
	seedWithdrawnTail(r1b, fx.ctxA+"_"+r1b, 32, t1100)
	assertLastAt(r1b, t1000, false)

	// 1c. Same non-wake agent conversation with an unrelated delivered wake (forces candidate_runs/excluded path).
	const r1c = "room_w3321_o32_1c"
	fx.createRoom(t, ctx, pool, r1c, "O32 1c", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_"+r1c, fx.actAgA, r1c, "collaboration")
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
VALUES ('msg_o32_1c_wtrig', $1, $2, $3, 'unrelated wake', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', $4)`,
		fx.tenantID, r1c, fx.actAlice, t0900)
	fx.exec(t, ctx, pool, `
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
VALUES ('pw_o32_1c', $1, $2, $3, $4, 'w', 'review', $5, 'msg_o32_1c_wtrig', $5)`,
		fx.tenantID, r1c, fx.actAlice, fx.actAgA, t0900)
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_o32_1c', $1, 'succeeded', '{"type":"succeeded"}'::jsonb, $2, $2, $2, $2, 1, $3)`, fx.ctxA+"_"+r1c, t1000, r1c)
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_o32_1c_vis', $1, $2, $3, 'non-wake agent', '[{"type":"text","content":"ok"}]'::jsonb, 'conversation', 'run_o32_1c', $4)`,
		fx.tenantID, r1c, fx.actAgA, t1000)
	seedWithdrawnTail(r1c, fx.ctxA+"_"+r1c, 32, t1100)
	assertLastAt(r1c, t1000, false)

	// 2a. 32 older non-conversation messages (09:00Z..09:31Z) + 1 visible human (10:00Z) + 32 newer withdrawn (11:00Z..11:31Z).
	const r2a = "room_w3321_o32_2a"
	fx.createRoom(t, ctx, pool, r2a, "O32 2a", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_"+r2a, fx.actAgA, r2a, "collaboration")
	seedOlderRuntime(r2a, 32, t0900)
	fx.publishMessage(t, ctx, pool, r2a, "msg_o32_2a_vis", fx.actAlice, "visible human", t1000, nil)
	seedWithdrawnTail(r2a, fx.ctxA+"_"+r2a, 32, t1100)
	assertLastAt(r2a, t1000, false)

	// 2b. 32 older non-conversation messages + 1 visible non-wake agent (with unrelated wake) + 32 newer withdrawn.
	const r2b = "room_w3321_o32_2b"
	fx.createRoom(t, ctx, pool, r2b, "O32 2b", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_"+r2b, fx.actAgA, r2b, "collaboration")
	seedOlderRuntime(r2b, 32, t0900)
	fx.exec(t, ctx, pool, `
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
VALUES ('pw_o32_2b', $1, $2, $3, $4, 'w', 'review', $5, 'msg_room_w3321_o32_2b_rt_0000', $5)`,
		fx.tenantID, r2b, fx.actAlice, fx.actAgA, t0900)
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_o32_2b', $1, 'succeeded', '{"type":"succeeded"}'::jsonb, $2, $2, $2, $2, 1, $3)`, fx.ctxA+"_"+r2b, t1000, r2b)
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_o32_2b_vis', $1, $2, $3, 'non-wake agent', '[{"type":"text","content":"ok"}]'::jsonb, 'conversation', 'run_o32_2b', $4)`,
		fx.tenantID, r2b, fx.actAgA, t1000)
	seedWithdrawnTail(r2b, fx.ctxA+"_"+r2b, 32, t1100)
	assertLastAt(r2b, t1000, false)

	// 3. 32 older non-conversation messages + 1 visible human (10:00Z) + 1 wake-excluded agent reply (10:30Z) + 32 newer withdrawn.
	const r3 = "room_w3321_o32_3"
	fx.createRoom(t, ctx, pool, r3, "O32 3", fx.actAlice, fx.actAgA)
	fx.ensureContext(t, ctx, pool, fx.ctxA+"_"+r3, fx.actAgA, r3, "collaboration")
	seedOlderRuntime(r3, 32, t0900)
	fx.publishMessage(t, ctx, pool, r3, "msg_o32_3_vis", fx.actAlice, "visible human", t1000, nil)
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
VALUES ('msg_o32_3_wtrig', $1, $2, $3, 'wake trig', '[{"type":"text","content":"w"}]'::jsonb, 'agent_runtime', $4)`,
		fx.tenantID, r3, fx.actAlice, t1030.Add(-5*time.Second))
	fx.exec(t, ctx, pool, `
INSERT INTO proactive_pending_wakes(id, tenant_id, room_id, author_actor_id, agent_actor_id, body, source, delivered_at, message_id, created_at)
VALUES ('pw_o32_3', $1, $2, $3, $4, 'w', 'review', $5, 'msg_o32_3_wtrig', $5)`,
		fx.tenantID, r3, fx.actAlice, fx.actAgA, t1030.Add(-5*time.Second))
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id)
VALUES ('run_o32_3', $1, 'succeeded', '{"type":"succeeded"}'::jsonb, $2, $2, $2, $2, 1, $3)`, fx.ctxA+"_"+r3, t1030, r3)
	fx.queueInboxInput(t, ctx, pool, fx.ctxA+"_"+r3, "in_o32_3_w", r3, "msg_o32_3_wtrig")
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_run_inputs(run_id, context_key, input_id, relation, ordinal, created_at)
VALUES ('run_o32_3', $1, 'in_o32_3_w', 'initial', 1, $2)`, fx.ctxA+"_"+r3, t1030.Add(-3*time.Second))
	fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, local_run_id, created_at)
VALUES ('msg_o32_3_wreply', $1, $2, $3, 'wake reply', '[{"type":"text","content":"reply"}]'::jsonb, 'conversation', 'run_o32_3', $4)`,
		fx.tenantID, r3, fx.actAgA, t1030)
	seedWithdrawnTail(r3, fx.ctxA+"_"+r3, 32, t1100)
	assertLastAt(r3, t1000, false)

	// 4. Planner regression guard: 7,000 interleaved agent_runtime rows + 32 newer withdrawn queued messages
	//    (with 1 visible human at 08:59Z, and with 0 visible conversations) must avoid backward-scanning all 7,000 runtime rows.
	const r4One = "room_w3321_o32_7k_1vis"
	const r4Zero = "room_w3321_o32_7k_0vis"
	for _, rm := range []string{r4One, r4Zero} {
		fx.createRoom(t, ctx, pool, rm, rm, fx.actAlice, fx.actAgA)
		fx.ensureContext(t, ctx, pool, fx.ctxA+"_"+rm, fx.actAgA, rm, "collaboration")
		if rm == r4One {
			fx.publishMessage(t, ctx, pool, rm, "msg_"+rm+"_vis", fx.actAlice, "early visible", t0859, nil)
		}
		fx.exec(t, ctx, pool, `
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
SELECT format('msg_%s_rt_%s', $2::text, lpad(i::text, 4, '0')), $1, $2::text, $3, 'rt', '[{"type":"text","content":"rt"}]'::jsonb, 'agent_runtime',
       $4::timestamptz + (((i * 7919) % 7000) * interval '1 second')
FROM generate_series(1, 7000) i`, fx.tenantID, rm, fx.actAlice, t0900)
		seedWithdrawnTail(rm, fx.ctxA+"_"+rm, 32, t1100)
	}
	fx.exec(t, ctx, pool, `ANALYZE messages, agent_runtime_inputs`)
	assertLastAt(r4One, t0859, false)
	assertLastAt(r4Zero, time.Time{}, true)

	spy := &quietWakeSQLSpy{}
	if _, err := store.New(spy).GetRoomLastConversationAt(ctx, r4One); err != nil {
		t.Fatalf("spy GetRoomLastConversationAt: %v", err)
	}
	for _, rm := range []string{r4One, r4Zero} {
		var raw string
		if err := pool.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+spy.sql, rm).Scan(&raw); err != nil {
			t.Fatalf("EXPLAIN GetRoomLastConversationAt(%s): %v", rm, err)
		}
		var env []struct {
			Plan quietWakePlanNode `json:"Plan"`
		}
		if err := json.Unmarshal([]byte(raw), &env); err != nil || len(env) == 0 {
			t.Fatalf("unmarshal EXPLAIN(%s): %v", rm, err)
		}
		buffers := env[0].Plan.SharedHitBlks + env[0].Plan.SharedReadBlks
		t.Logf("EXPLAIN GetRoomLastConversationAt(%s): buffers=%d", rm, buffers)
		if buffers > 1200 {
			t.Fatalf("GetRoomLastConversationAt(%s) scanned interleaved runtime history: buffers=%d > 1200", rm, buffers)
		}
	}
}
