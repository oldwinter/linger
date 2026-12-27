package integration_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Count sqlc calls on the HTTP request only, excluding transaction control,
// authentication and share-level authorization from the copy budget.
type snapshotTrace struct {
	mu    sync.Mutex
	calls map[string]int
}

func (trace *snapshotTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if ctx.Value(queryCountRequestContextKey{}) != nil {
		if sql, ok := strings.CutPrefix(data.SQL, "-- name: "); ok {
			name, _, _ := strings.Cut(sql, " ")
			trace.mu.Lock()
			trace.calls[name]++
			trace.mu.Unlock()
		}
	}
	return ctx
}

func (*snapshotTrace) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (trace *snapshotTrace) reset() map[string]int {
	trace.mu.Lock()
	defer trace.mu.Unlock()
	previous := trace.calls
	trace.calls = make(map[string]int)
	return previous
}

func seedSnapshotMessages(t *testing.T, env *testEnv, room string, n int) {
	t.Helper()
	for start := 1; start <= n; start += 500 {
		if _, err := env.pool.Exec(t.Context(), `
 INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,created_at)
 SELECT 'snapshot_'||lpad(i::text,5,'0'),'tenant_acme',$1,'actor_acme_alice','history',
 '[{"type":"text","content":"history"}]'::jsonb,'2026-01-01T00:00:00Z'
 FROM generate_series($2::int,$3::int) i`, room, start, min(start+499, n)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := env.pool.Exec(t.Context(), "ANALYZE messages"); err != nil {
		t.Fatal(err)
	}
}

func TestHistorySnapshotBudget(t *testing.T) {
	allowParallelIntegrationTest(t)
	trace := &snapshotTrace{}
	trace.reset()
	env, alice := newRoomMessageQueryCountEnv(t, trace)
	room := createPrivateRoom(t, env, alice, "Snapshot scale", "snapshot-scale")
	seedSnapshotMessages(t, env, room, 10000)
	path := "/v0/rooms/" + room + "/history-shares/create"
	trace.reset()
	status, _, body := env.request(alice, http.MethodPost, path, map[string]any{}, "")
	calls := trace.reset()
	if status != http.StatusCreated {
		t.Fatalf("share: %d %s", status, body)
	}
	var share httpapi.RoomHistoryShare
	decode(t, body, &share)
	if share.MessageCount != 10000 {
		t.Fatalf("snapshot count %d", share.MessageCount)
	}
	pages, attachments := calls["ListMessagesForRoomAccount"], calls["ListMessageAttachments"]
	avatars, inserts := calls["GetHumanActorAvatarImage"], calls["CreateRoomHistoryShareMessages"]
	t.Logf("pages=%d attachments=%d avatars=%d inserts=%d copy SQL=%d", pages, attachments, avatars, inserts, pages+attachments+avatars+inserts)
	if pages != 51 || attachments != 20 || avatars != 1 || inserts != 20 {
		t.Errorf("unexpected copy budget: %v", calls)
	}
	if n := countRows(t, env, `SELECT count(*) FROM room_history_share_messages
 WHERE share_id=$1 AND message_id='snapshot_'||lpad(position::text,5,'0')
 AND NOT (presentation ? 'avatar_image')`, share.Id); n != 10000 {
		t.Fatalf("chronological no-avatar rows: %d", n)
	}
	insertHistoryFixture(t, env, room, "too_many", "conversation", "extra")
	status, _, _ = env.request(alice, http.MethodPost, path, map[string]any{}, "")
	t.Logf("10,001 rows status=%d", status)
	if status != http.StatusRequestEntityTooLarge || countRows(t, env, "SELECT count(*) FROM room_history_shares WHERE room_id=$1", room) != 1 {
		t.Fatalf("10,001 rows must roll back the new share: status=%d", status)
	}
}

func TestHistorySnapshotVisibilityAndRollback(t *testing.T) {
	allowParallelIntegrationTest(t)
	trace := &snapshotTrace{}
	trace.reset()
	env, alice := newRoomMessageQueryCountEnv(t, trace)
	ctx := t.Context()
	room := createPrivateRoom(t, env, alice, "Snapshot visibility", "snapshot-visibility")
	path := "/v0/rooms/" + room
	seedPeerHumanActor(t, env.pool)
	seedSnapshotMessages(t, env, room, 202)
	png, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=")
	if err != nil {
		t.Fatal(err)
	}
	sent := make(map[string]string)
	for _, label := range []string{"visible", "hidden"} {
		upload := uploadMessageAttachmentWithMediaType(t, alice, env.server.URL, room, "upload-"+label, label+".png", "image/png", png)
		input := map[string]any{"raw_message": label, "segments": []map[string]string{{"type": "text", "content": label}}, "attachment_upload_ids": []string{upload.ID}}
		status, _, body := env.request(alice, http.MethodPost, path+"/messages", input, "send-"+label)
		if status != http.StatusCreated {
			t.Fatalf("message: %d %s", status, body)
		}
		var msg attachmentMessageResponse
		decode(t, body, &msg)
		sent[label] = msg.ID
	}
	// Put the visible image before the oldest page boundary. A stored attachment
	// without a visible file/card segment must never become a shared asset.
	avatar := "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	if _, err = env.pool.Exec(ctx, `
 UPDATE messages SET created_at='2025-01-01T00:00:00Z' WHERE room_id=$1 AND id=$3;
 UPDATE messages SET body='hidden',segments='[{"type":"text","content":"hidden"}]' WHERE room_id=$1 AND id=$4;
 UPDATE messages SET author_actor_id='actor_acme_bob' WHERE room_id=$1 AND id IN ('snapshot_00001','snapshot_00201');
 UPDATE accounts SET profile_avatar_image=$2 WHERE id=(SELECT account_id FROM actors WHERE id='actor_acme_bob')
 `, pgx.QueryExecModeSimpleProtocol, room, avatar, sent["visible"], sent["hidden"]); err != nil {
		t.Fatal(err)
	}
	create := path + "/history-shares/create"
	trace.reset()
	status, _, body := env.request(alice, http.MethodPost, create, map[string]any{}, "")
	calls := trace.reset()
	if status != http.StatusCreated {
		t.Fatalf("share: %d %s", status, body)
	}
	var share httpapi.RoomHistoryShare
	decode(t, body, &share)
	if share.MessageCount != 204 || calls["ListMessageAttachments"] != 1 || calls["GetHumanActorAvatarImage"] != 2 || calls["CreateRoomHistoryShareAssets"] != 1 || calls["CreateRoomHistoryShareMessages"] != 1 {
		t.Errorf("multi-page copy count=%d SQL=%v", share.MessageCount, calls)
	}
	t.Logf("messages=%d attachments=%d avatars=%d assets=%d msgBatches=%d", share.MessageCount, calls["ListMessageAttachments"], calls["GetHumanActorAvatarImage"], calls["CreateRoomHistoryShareAssets"], calls["CreateRoomHistoryShareMessages"])
	var rows []httpapi.RoomHistoryMessage
	var pages int
	for after := int64(0); ; {
		status, _, body := env.request(&http.Client{}, http.MethodPost, "/v0/shared-room-history/read", map[string]any{"token": share.Token, "after": after}, "")
		if status != http.StatusOK {
			t.Fatalf("read: %d", status)
		}
		var page httpapi.RoomHistorySnapshot
		decode(t, body, &page)
		pages++
		rows = append(rows, page.Items...)
		if page.NextAfter == 0 {
			break
		}
		if page.NextAfter <= after {
			t.Fatal("cursor did not advance")
		}
		after = page.NextAfter
	}
	t.Logf("public read pages=%d rows=%d", pages, len(rows))
	if pages < 2 || len(rows) != 204 ||
		rows[0].Id != sent["visible"] || len(rows[0].Attachments) != 1 || rows[0].Attachments[0].ImageAssetId == nil ||
		rows[203].Id != sent["hidden"] || len(rows[203].Attachments) != 0 {
		t.Fatalf("unexpected attachment visibility in %d rows", len(rows))
	}
	for i, row := range rows[1:203] {
		if row.Position != int64(i+2) || row.Id != fmt.Sprintf("snapshot_%05d", i+1) {
			t.Fatalf("order at %d: %s", i, row.Id)
		}
		if i == 0 || i == 200 {
			if row.AvatarImage == nil || *row.AvatarImage != avatar {
				t.Fatalf("missing avatar at %d", i)
			}
		} else if row.AvatarImage != nil {
			t.Fatalf("unexpected avatar at %d", i)
		}
	}
	status, _, image := env.request(&http.Client{}, http.MethodPost, "/v0/shared-room-history/asset", map[string]any{"token": share.Token, "asset_id": *rows[0].Attachments[0].ImageAssetId}, "")
	if status != http.StatusOK || !bytes.Equal(image, png) {
		t.Fatal("visible asset did not round-trip")
	}
	// Enlarge the presentation within the account column's limit. Exceed the
	// snapshot byte budget only after the first asset and many rows are written.
	if _, err = env.pool.Exec(ctx, `UPDATE accounts SET profile_avatar_image='data:image/png;base64,'||repeat('A',524260)
 WHERE id=(SELECT account_id FROM actors WHERE id='actor_acme_alice')`); err != nil {
		t.Fatal(err)
	}
	trace.reset()
	status, _, _ = env.request(alice, http.MethodPost, create, map[string]any{}, "")
	calls = trace.reset()
	t.Logf("oversize status=%d attempted assetBatches=%d messageBatches=%d", status, calls["CreateRoomHistoryShareAssets"], calls["CreateRoomHistoryShareMessages"])
	if status != http.StatusRequestEntityTooLarge || calls["CreateRoomHistoryShareAssets"] != 1 || calls["CreateRoomHistoryShareMessages"] < 1 {
		t.Fatal("expected a late size rejection")
	}
	if countRows(t, env, "SELECT count(*) FROM room_history_shares WHERE room_id=$1", room) != 1 ||
		countRows(t, env, "SELECT count(*) FROM room_history_share_messages") != 204 ||
		countRows(t, env, "SELECT count(*) FROM room_history_share_assets") != 1 {
		t.Fatal("partial share persisted after size rejection")
	}
}
